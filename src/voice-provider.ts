// Provider-side voice logic: reacts to tts_request / stt_request by calling the
// injected synthesize/transcribe functions (the provider's configured upstream)
// and streaming chunked audio / text back to the requester. Network I/O is
// injected so this can be unit-tested without mistlib or real fetch.
//
// Ported from tc-translate/src/lib/mistllm/voice-provider.ts, with the size
// and concurrency limits made overridable via options.

import { ERROR_CODE_UNSUPPORTED_SERVICE } from "./protocol.js";
import {
  isTtsSpeed, isTtsResponseFormat, isValidTtsExtra, isValidSttExtra, isValidSttContentType,
  isTtsTextWithinLimit, MAX_TTS_TEXT_CHARS_DEVELOP, MAX_STT_RAW_CHUNK_BYTES, MAX_STT_RESPONSE_BYTES,
} from "./protocol.js";
import {
  MAX_TTS_AUDIO_BYTES, MAX_STT_INPUT_BYTES, VOICE_RAW_CHUNK_BYTES, sttResultToText,
  type TtsOptions, type SttOptions, type SttResult,
} from "./voice-consumer.js";
import type { ProtocolMessage, SttRequestMsg, TtsRequestMsg } from "./protocol.js";
import type { ProviderLogEntry, ProviderUsageRecord } from "./provider.js";
import { base64ToBytesStrict, bytesToBase64 } from "./base64.js";
import { MistaiError } from "./errors.js";
import { isAuthenticatedPeer, senderAccount, type MessageSender } from "./session/peer.js";

export type SendFn = (toId: string, msg: ProtocolMessage) => void;
export type SynthesizeFn = (
  text: string,
  model: string | undefined,
  voice: string | undefined,
  lang: string | undefined,
  options?: TtsOptions,
) => Promise<{ blob: Blob; mime: string }>;
export type TranscribeFn = (
  audio: Blob,
  mime: string,
  model: string | undefined,
  fileName: string | undefined,
  extra?: SttOptions["extra"],
) => Promise<string | SttResult>;

// Peers are untrusted, so cap what a single (malicious or crashing) consumer can
// make the provider buffer: total audio per upload, and concurrent uploads.
export const MAX_AUDIO_BASE64_CHARS = Math.ceil(MAX_STT_INPUT_BYTES / 3) * 4;
export const MAX_CONCURRENT_STT_STREAMS = 32;
export const MAX_STT_STREAMS_PER_PEER = 4;
export const MAX_TOTAL_STT_BYTES = 64 * 1024 * 1024;
export const STT_BUFFER_IDLE_MS = 60_000;
export const MAX_CONCURRENT_INFERENCE = 8;
export const MAX_INFERENCE_PER_PEER = 2;
export const MAX_ADVERTISED_VOICES = 64;
export const TTS_UPSTREAM_TIMEOUT_MS = 600_000;
export const STT_UPSTREAM_TIMEOUT_MS = 300_000;

/** Share one limiter with chat/other voice instances for a provider-wide inference cap. */
export interface VoiceInferenceLimiter {
  tryAcquire(peerId: string): (() => void) | undefined;
}

export function createVoiceInferenceLimiter(): VoiceInferenceLimiter {
  let active = 0;
  const peers = new Map<string, number>();
  return {
    tryAcquire(peerId) {
      const count = peers.get(peerId) ?? 0;
      if (active >= MAX_CONCURRENT_INFERENCE || count >= MAX_INFERENCE_PER_PEER) return undefined;
      active++;
      peers.set(peerId, count + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active--;
        const remaining = (peers.get(peerId) ?? 1) - 1;
        if (remaining === 0) peers.delete(peerId);
        else peers.set(peerId, remaining);
      };
    },
  };
}

/** Resolved upstream target, not a model id supplied by an untrusted peer. */
export interface VoiceUpstreamConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/** Build the /audio/speech JSON after the host has resolved model, voice and speed. */
export function buildTtsUpstreamBody(
  model: string,
  input: string,
  voice?: string,
  options: TtsOptions = {},
): Record<string, unknown> {
  if (!model.trim() || !input) throw new MistaiError("REQUEST_REJECTED", "TTS requires a model and non-empty input.");
  if (!isTtsTextWithinLimit(input, MAX_TTS_TEXT_CHARS_DEVELOP)) {
    throw new MistaiError("TTS_TEXT_TOO_LONG", "TTS input exceeds the 10000-character limit.");
  }
  if (options.speed !== undefined && !isTtsSpeed(options.speed)) {
    throw new MistaiError("REQUEST_REJECTED", "TTS speed must be between 0.25 and 4.0.");
  }
  if (options.extra !== undefined && !isValidTtsExtra(options.extra)) {
    throw new MistaiError("REQUEST_REJECTED", "Invalid or oversized TTS extra fields.");
  }
  // Use the serialized JSON values, just as they would arrive over the wire.
  const extra: Record<string, unknown> = options.extra === undefined
    ? {} : JSON.parse(JSON.stringify(options.extra));
  const reserved = new Set(["model", "input", "voice", "response_format", "speed"]);
  const extensionVoice = extra.voice;
  const objectVoice = extensionVoice !== null && typeof extensionVoice === "object" && !Array.isArray(extensionVoice);
  return {
    ...Object.fromEntries(Object.entries(extra).filter(([key]) => !reserved.has(key))),
    model, input,
    response_format: options.responseFormat ?? (Object.hasOwn(extra, "response_format") ? extra.response_format : "mp3"),
    ...(objectVoice ? { voice: extensionVoice } : voice ? { voice } : {}),
    ...(options.speed !== undefined ? { speed: options.speed } : {}),
  };
}

function sttFilename(mime: string): string {
  const extensions: Record<string, string> = {
    "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/aac": "aac", "audio/flac": "flac",
    "audio/wav": "wav", "audio/x-wav": "wav", "audio/webm": "webm", "audio/mp4": "m4a", "audio/m4a": "m4a",
  };
  return `audio.${Object.hasOwn(extensions, mime) ? extensions[mime] : "bin"}`;
}

/** Preserve ordering and duplicate extra fields after the resolved model and audio part. */
export function buildSttUpstreamForm(
  model: string,
  audio: Blob,
  mime: string,
  fileName?: string,
  extra: NonNullable<SttOptions["extra"]> = [],
): FormData {
  if (!model.trim() || audio.size === 0) throw new MistaiError("REQUEST_REJECTED", "STT requires a model and non-empty audio.");
  if (audio.size > MAX_STT_INPUT_BYTES) throw new MistaiError("REQUEST_TOO_LARGE", "STT audio exceeded the maximum allowed size.");
  if (!isValidSttExtra(extra)) throw new MistaiError("REQUEST_REJECTED", "Invalid or oversized STT extra fields.");
  const form = new FormData();
  form.append("model", model);
  form.append("file", audio.type === mime ? audio : audio.slice(0, audio.size, mime),
    (fileName ?? sttFilename(mime)).replace(/[\r\n"\\/]+/g, "_").slice(0, 255));
  for (const [name, value] of extra) form.append(name, value);
  return form;
}

/** Read a successful response with a hard byte limit before allocating its full body. */
async function readBoundedVoiceBody(response: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw new MistaiError("UPSTREAM_BAD_RESPONSE", "Voice upstream response exceeded the maximum allowed size.");
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new MistaiError("UPSTREAM_BAD_RESPONSE", "Voice upstream response exceeded the maximum allowed size.");
      }
      if (value.length) parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { body.set(part, offset); offset += part.length; }
  return body;
}

async function readVoiceErrorPrefix(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const bytes = new Uint8Array(8 * 1024);
  let size = 0;
  try {
    while (size < bytes.length) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, bytes.length - size);
      bytes.set(part, size);
      size += part.length;
    }
    if (size === bytes.length) await reader.cancel();
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(bytes.subarray(0, size));
}

async function withVoiceUpstreamTimeout<T>(
  timeoutMs: number, call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await call(controller.signal);
  } catch (err) {
    if (err instanceof MistaiError) throw err;
    throw new MistaiError("UPSTREAM_REQUEST_FAILED", controller.signal.aborted ? "Voice upstream request timed out." : "Voice upstream unavailable.");
  } finally {
    clearTimeout(timer);
  }
}

/** HTTP adapter for a resolved TTS target; usable by room-provider / openai. */
export async function synthesizeVoiceUpstream(
  target: VoiceUpstreamConfig, input: string, voice?: string, options: TtsOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<{ blob: Blob; mime: string }> {
  const body = buildTtsUpstreamBody(target.model, input, voice, options);
  const url = `${target.baseUrl.replace(/\/+$/, "")}/audio/speech`;
  // A response_format rejection alone is safe to retry without that hint (mistl tts.rs).
  for (;;) {
    const result = await withVoiceUpstreamTimeout(TTS_UPSTREAM_TIMEOUT_MS, async signal => {
      const response = await fetchFn(url, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${target.apiKey}` },
        body: JSON.stringify(body), signal,
      });
      if (!response.ok) {
        const detail = await readVoiceErrorPrefix(response);
        if ([400, 422].includes(response.status) && Object.hasOwn(body, "response_format") &&
            detail.toLowerCase().includes("response_format")) return null;
        throw new MistaiError("UPSTREAM_HTTP_ERROR", `upstream error (status ${response.status})`, { status: response.status });
      }
      const bytes = await readBoundedVoiceBody(response, MAX_TTS_AUDIO_BYTES);
      if (!bytes.length) throw new MistaiError("UPSTREAM_BAD_RESPONSE", "TTS upstream returned an empty audio body.");
      const mime = response.headers.get("content-type")?.trim() || "application/octet-stream";
      return { blob: new Blob([bytes], { type: mime }), mime };
    });
    if (result !== null) return result;
    delete body.response_format;
  }
}

/** HTTP adapter returns raw transcription bytes for either legacy or raw wire replies. */
export async function transcribeVoiceUpstream(
  target: VoiceUpstreamConfig, audio: Blob, mime: string, fileName?: string,
  extra: NonNullable<SttOptions["extra"]> = [], fetchFn: typeof fetch = fetch,
): Promise<Extract<SttResult, { body: Uint8Array }>> {
  const form = buildSttUpstreamForm(target.model, audio, mime, fileName, extra);
  return withVoiceUpstreamTimeout(STT_UPSTREAM_TIMEOUT_MS, async signal => {
    const response = await fetchFn(`${target.baseUrl.replace(/\/+$/, "")}/audio/transcriptions`, {
      method: "POST", headers: { Authorization: `Bearer ${target.apiKey}` }, body: form, signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new MistaiError("UPSTREAM_HTTP_ERROR", `upstream error (status ${response.status})`, { status: response.status });
    }
    const body = await readBoundedVoiceBody(response, MAX_STT_RESPONSE_BYTES);
    const type = response.headers.get("content-type");
    return { body, contentType: isValidSttContentType(type) ? type : "application/octet-stream" };
  });
}

/** Which voice capability an incoming request needed. */
export type VoiceServiceKind = "tts" | "stt";

/**
 * Sends a `voice_error` with `code: ERROR_CODE_UNSUPPORTED_SERVICE` for a
 * tts_request/stt_request this peer cannot answer at all (no synthesize/
 * transcribe endpoint configured for that specific service). Exported so
 * hosts — the preact `useNetworkProvider` hook, or an app driving the wire
 * protocol directly (e.g. tc-note) — can reject voice traffic immediately
 * instead of silently dropping it; also reused internally below when a
 * VoiceProviderService exists but only one of the two upstream functions is
 * actually configured.
 */
export function rejectVoiceRequest(send: SendFn, fromId: string, requestId: string, service: VoiceServiceKind): void {
  send(fromId, {
    v: 1,
    type: "voice_error",
    id: requestId,
    message: `this provider does not support ${service}`,
    code: ERROR_CODE_UNSUPPORTED_SERVICE,
  });
}

export interface VoiceProviderOptions {
  onRequestLog?: (entry: ProviderLogEntry) => void;
  /** Admission after validation and limiter acquisition. Decide on `sender`;
   * `fromId` is what it states. Returns an optional
   * completion recorder (TTS: zero characters; STT: generated text). */
  authorize?: (fromId: string, service: VoiceServiceKind, sender: MessageSender) => void | ProviderUsageRecord | Promise<void | ProviderUsageRecord>;
  /** Optional additional encoded-size cap, in addition to the 25 MiB raw cap. */
  maxAudioBase64Chars?: number;
  /** Max concurrently buffered STT uploads. Defaults to {@link MAX_CONCURRENT_STT_STREAMS}. */
  maxConcurrentSttStreams?: number;
  /** Optionally lower the total raw STT buffer budget (hard cap 64 MiB). */
  maxTotalSttBytes?: number;
  /** Optional shared limiter for all remote inference, including chat. */
  inferenceLimiter?: VoiceInferenceLimiter;
}

interface IncomingStt {
  fromId: string;
  account: string;
  parts: Uint8Array<ArrayBuffer>[];
  size: number;
  encodedSize: number;
  nextSeq: number;
  lastUpdate: number;
  mime: string;
  model?: string;
  fileName?: string;
  extra?: SttOptions["extra"];
}

export class VoiceProviderService {
  private readonly incomingStt = new Map<string, IncomingStt>();
  private readonly send: SendFn;
  private readonly synthesize: SynthesizeFn;
  private readonly transcribe: TranscribeFn;
  private readonly options: VoiceProviderOptions;
  private readonly maxAudioBase64Chars: number;
  private readonly maxConcurrentSttStreams: number;
  private readonly maxTotalSttBytes: number;
  private readonly inferenceLimiter: VoiceInferenceLimiter;
  private totalSttBytes = 0;

  constructor(send: SendFn, synthesize: SynthesizeFn, transcribe: TranscribeFn, options: VoiceProviderOptions = {}) {
    this.send = send;
    this.synthesize = synthesize;
    this.transcribe = transcribe;
    this.options = options;
    this.maxAudioBase64Chars = options.maxAudioBase64Chars ?? Infinity;
    const streams = options.maxConcurrentSttStreams ?? MAX_CONCURRENT_STT_STREAMS;
    const totalBytes = options.maxTotalSttBytes ?? MAX_TOTAL_STT_BYTES;
    this.maxConcurrentSttStreams = Number.isFinite(streams) ? Math.min(streams, MAX_CONCURRENT_STT_STREAMS) : MAX_CONCURRENT_STT_STREAMS;
    this.maxTotalSttBytes = Number.isFinite(totalBytes) ? Math.min(totalBytes, MAX_TOTAL_STT_BYTES) : MAX_TOTAL_STT_BYTES;
    this.inferenceLimiter = options.inferenceLimiter ?? createVoiceInferenceLimiter();
  }

  /** Handles a raw incoming protocol message. No-ops for anything but tts_request / stt_request. */
  async handleMessage(fromId: string, msg: ProtocolMessage, sender: MessageSender = fromId): Promise<void> {
    if (msg.type === "tts_request") {
      await this.handleTts(fromId, msg, sender);
    } else if (msg.type === "stt_request") {
      await this.handleStt(fromId, msg, sender);
    }
  }

  /** Discards any partially-received STT uploads from a peer that has disconnected. */
  dropPeer(fromId: string): void {
    for (const [id, entry] of this.incomingStt) {
      if (entry.fromId === fromId) this.removeStt(id);
    }
  }

  private log(entry: ProviderLogEntry): void {
    this.options.onRequestLog?.(entry);
  }

  private removeStt(key: string): void {
    const entry = this.incomingStt.get(key);
    if (entry) {
      this.totalSttBytes -= entry.size;
      this.incomingStt.delete(key);
    }
  }

  private sweepStt(now: number): void {
    for (const [key, entry] of this.incomingStt) {
      if (now - entry.lastUpdate >= STT_BUFFER_IDLE_MS) this.removeStt(key);
    }
  }

  private voiceError(fromId: string, id: string, message: string, code?: string): void {
    this.send(fromId, { v: 1, type: "voice_error", id, message, ...(code !== undefined ? { code } : {}) });
  }

  private authorize(fromId: string, id: string, service: VoiceServiceKind, sender: MessageSender): { record?: ProviderUsageRecord } | undefined | Promise<{ record?: ProviderUsageRecord } | undefined> {
    const denied = (err: unknown) => {
      this.voiceError(fromId, id, err instanceof MistaiError ? err.message : "Access denied", err instanceof MistaiError ? err.remoteCode ?? "forbidden" : "forbidden");
      return undefined;
    };
    try {
      const admission = this.options.authorize?.(fromId, service, sender);
      if (typeof admission === "function") return { record: admission };
      if (admission === undefined) return {};
      return Promise.resolve(admission).then(record => ({ record: typeof record === "function" ? record : undefined }), denied);
    } catch (err) {
      return denied(err);
    }
  }

  private async handleTts(fromId: string, msg: TtsRequestMsg, sender: MessageSender): Promise<void> {
    const account = senderAccount(sender);
    const requester = { fromId, ...(isAuthenticatedPeer(sender) ? { did: sender.did } : {}) };
    if (!isTtsTextWithinLimit(msg.text, MAX_TTS_TEXT_CHARS_DEVELOP)) {
      this.voiceError(fromId, msg.id, "TTS text is too long.", "request_too_large");
      return;
    }
    if (msg.extra !== undefined && !isValidTtsExtra(msg.extra)) {
      this.voiceError(fromId, msg.id, "Invalid or oversized TTS extra fields.", "request_rejected");
      return;
    }
    const release = this.inferenceLimiter.tryAcquire(account);
    if (!release) {
      this.voiceError(fromId, msg.id, "Too many concurrent inference requests.");
      return;
    }
    const startedAt = Date.now();
    const model = msg.model ?? "tts";
    let recordUsage: ProviderUsageRecord | undefined;
    try {
      if (this.options.authorize) {
        const pending = this.authorize(fromId, msg.id, "tts", sender);
        const admission = pending instanceof Promise ? await pending : pending;
        if (!admission) return;
        recordUsage = admission.record;
      }
      this.log({ id: msg.id, ...requester, model, status: "started", startedAt, charCount: [...msg.text].length });
      const { blob, mime } = await this.synthesize(msg.text, msg.model, msg.voice, msg.lang, {
        ...(isTtsSpeed(msg.speed) ? { speed: msg.speed } : {}),
        ...(isTtsResponseFormat(msg.response_format) ? { responseFormat: msg.response_format } : {}),
        ...(msg.extra !== undefined ? { extra: msg.extra } : {}),
      });
      if (blob.size > MAX_TTS_AUDIO_BYTES) throw new Error("TTS audio exceeded the maximum allowed size.");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const count = Math.max(1, Math.ceil(bytes.length / VOICE_RAW_CHUNK_BYTES));
      for (let index = 0; index < count; index++) {
        const start = index * VOICE_RAW_CHUNK_BYTES;
        this.send(fromId, {
          v: 1,
          type: "tts_response",
          id: msg.id,
          seq: index,
          data: bytesToBase64(bytes.subarray(start, start + VOICE_RAW_CHUNK_BYTES)),
          last: index === count - 1,
          mime,
        });
      }
      this.log({ id: msg.id, ...requester, model, status: "done", startedAt, charCount: blob.size });
    } catch (err) {
      // The injected synthesize() throws this specific error when the host
      // (e.g. useNetworkProvider) was constructed without a TTS endpoint —
      // surface it as a capability mismatch, not a generic upstream failure.
      if (err instanceof MistaiError && err.code === "ENDPOINT_NOT_CONFIGURED") {
        rejectVoiceRequest(this.send, fromId, msg.id, "tts");
        this.log({ id: msg.id, ...requester, model, status: "error", startedAt, charCount: 0, detail: ERROR_CODE_UNSUPPORTED_SERVICE });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.voiceError(fromId, msg.id, message, err instanceof MistaiError ? err.remoteCode : undefined);
      this.log({ id: msg.id, ...requester, model, status: "error", startedAt, charCount: 0, detail: message });
    } finally {
      try { recordUsage?.(0); } catch { /* Host recorder failure. */ } finally { release(); }
    }
  }

  private async handleStt(fromId: string, msg: SttRequestMsg, sender: MessageSender): Promise<void> {
    const now = Date.now();
    this.sweepStt(now);
    // Uploads of the peer and of anyone naming it stay apart.
    const account = senderAccount(sender);
    const requester = { fromId, ...(isAuthenticatedPeer(sender) ? { did: sender.did } : {}) };
    const key = JSON.stringify([account, msg.id]);
    if (msg.extra !== undefined && (msg.seq !== 0 || !isValidSttExtra(msg.extra))) {
      this.removeStt(key);
      this.voiceError(fromId, msg.id, "Invalid or oversized STT extra fields.", "request_rejected");
      return;
    }
    let entry = this.incomingStt.get(key);
    if (msg.seq !== (entry?.nextSeq ?? 0)) {
      this.removeStt(key);
      this.voiceError(fromId, msg.id, "STT audio chunk arrived out of order");
      return;
    }
    if (!entry) {
      let peerCount = 0;
      for (const buffered of this.incomingStt.values()) if (buffered.account === account) peerCount++;
      if (this.incomingStt.size >= this.maxConcurrentSttStreams || peerCount >= MAX_STT_STREAMS_PER_PEER) {
        this.voiceError(fromId, msg.id, "Too many concurrent STT uploads.");
        return;
      }
      entry = { fromId, account, parts: [], size: 0, encodedSize: 0, nextSeq: 0, lastUpdate: now, mime: msg.mime, model: msg.model, fileName: msg.fileName, extra: msg.extra };
      this.incomingStt.set(key, entry);
    }
    entry.encodedSize += msg.data.length;
    if (entry.encodedSize > this.maxAudioBase64Chars || msg.data.length > MAX_AUDIO_BASE64_CHARS) {
      this.removeStt(key);
      this.voiceError(fromId, msg.id, "STT audio exceeded the maximum allowed size.");
      return;
    }
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = base64ToBytesStrict(msg.data);
    } catch {
      this.removeStt(key);
      this.voiceError(fromId, msg.id, "Invalid STT audio chunk encoding.");
      return;
    }
    if (entry.size + bytes.length > MAX_STT_INPUT_BYTES) {
      this.removeStt(key);
      this.voiceError(fromId, msg.id, "STT audio exceeded the maximum allowed size.");
      return;
    }
    if (this.totalSttBytes + bytes.length > this.maxTotalSttBytes) {
      this.removeStt(key);
      this.voiceError(fromId, msg.id, "Too many concurrent STT uploads.");
      return;
    }
    entry.size += bytes.length;
    this.totalSttBytes += bytes.length;
    if (bytes.length) entry.parts.push(bytes);
    entry.lastUpdate = now;
    entry.nextSeq += 1;
    if (!msg.last) return;

    this.removeStt(key);
    const release = this.inferenceLimiter.tryAcquire(account);
    if (!release) {
      this.voiceError(fromId, msg.id, "Too many concurrent inference requests.");
      return;
    }
    const startedAt = Date.now();
    const model = entry.model ?? "stt";
    let recordUsage: ProviderUsageRecord | undefined;
    let outputChars = 0;
    try {
      if (this.options.authorize) {
        const pending = this.authorize(fromId, msg.id, "stt", sender);
        const admission = pending instanceof Promise ? await pending : pending;
        if (!admission) return;
        recordUsage = admission.record;
      }
      this.log({ id: msg.id, ...requester, model, status: "started", startedAt, charCount: 0 });
      const audio = new Blob(entry.parts, { type: entry.mime });
      if (recordUsage) outputChars = Number.MAX_SAFE_INTEGER;
      const output = entry.extra === undefined
        ? await this.transcribe(audio, entry.mime, entry.model, entry.fileName)
        : await this.transcribe(audio, entry.mime, entry.model, entry.fileName, entry.extra);
      const result = typeof output === "string" ? { text: output } : output;
      if (recordUsage) {
        try {
          if ("body" in result && result.body.length > MAX_STT_RESPONSE_BYTES) throw new Error("Oversized STT response");
          const mime = "body" in result ? result.contentType.split(";", 1)[0].trim().toLowerCase() : "";
          const text = "body" in result && entry.extra !== undefined && (mime.startsWith("text/") || mime === "application/x-subrip")
            ? new TextDecoder("utf-8", { fatal: true }).decode(result.body) : sttResultToText(result);
          let count = 0;
          for (const _ of text) count++;
          outputChars = count;
        } catch { /* Keep unknown output fail-closed. */ }
      }
      const charCount = this.sendSttResponse(fromId, msg.id, result, entry.extra !== undefined);
      this.log({ id: msg.id, ...requester, model, status: "done", startedAt, charCount });
    } catch (err) {
      // Same capability-mismatch special case as handleTts, for the
      // transcribe() side (e.g. synthesize configured but transcribe isn't).
      if (err instanceof MistaiError && err.code === "ENDPOINT_NOT_CONFIGURED") {
        rejectVoiceRequest(this.send, fromId, msg.id, "stt");
        this.log({ id: msg.id, ...requester, model, status: "error", startedAt, charCount: 0, detail: ERROR_CODE_UNSUPPORTED_SERVICE });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.voiceError(fromId, msg.id, message, err instanceof MistaiError ? err.remoteCode : undefined);
      this.log({ id: msg.id, ...requester, model, status: "error", startedAt, charCount: 0, detail: message });
    } finally {
      try { recordUsage?.(outputChars); } catch { /* Host recorder failure. */ } finally { release(); }
    }
  }

  private sendSttResponse(fromId: string, id: string, result: SttResult, rawResponse: boolean): number {
    if ("body" in result) {
      if (result.body.length > MAX_STT_RESPONSE_BYTES || !isValidSttContentType(result.contentType)) {
        throw new Error("Invalid or oversized STT response.");
      }
      if (rawResponse) {
        const count = Math.max(1, Math.ceil(result.body.length / MAX_STT_RAW_CHUNK_BYTES));
        for (let seq = 0; seq < count; seq++) {
          const start = seq * MAX_STT_RAW_CHUNK_BYTES;
          this.send(fromId, {
            v: 1, type: "stt_response", id, text: "",
            raw: {
              seq, data: bytesToBase64(result.body.subarray(start, start + MAX_STT_RAW_CHUNK_BYTES)),
              last: seq === count - 1, contentType: result.contentType,
            },
          });
        }
        return result.body.length;
      }
    }
    const text = sttResultToText(result);
    if (new TextEncoder().encode(text).length > MAX_STT_RESPONSE_BYTES) throw new Error("Oversized STT response.");
    this.send(fromId, { v: 1, type: "stt_response", id, text });
    return text.length;
  }
}

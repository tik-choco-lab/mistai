// Consumer-side voice logic: sends tts_request / stt_request and correlates the
// chunked audio responses back to the originating request by id. Non-streaming
// single-shot (unlike ConsumerService). Network I/O is injected for testability.
//
// Ported from tc-translate/src/lib/mistllm/voice-consumer.ts, with the timeout
// and size limits made overridable via options.

import type { ProtocolMessage, TtsRequestMsg, SttRequestMsg, SttRawResult } from "./protocol.js";
import {
  isTtsSpeed, isTtsResponseFormat, isTtsTextWithinLimit, isValidTtsExtra, isValidSttExtra,
  createSttRawAssembler, DEFAULT_TTS_TEXT_CHARS, MAX_TTS_TEXT_CHARS_DEVELOP, MAX_STT_RESPONSE_BYTES,
} from "./protocol.js";
import { randomId } from "./id.js";
import { base64ToBytesStrict, bytesToBase64 } from "./base64.js";
import { MistaiError } from "./errors.js";

export type SendFn = (toId: string, msg: ProtocolMessage) => void;

export interface TtsOptions {
  speed?: number;
  responseFormat?: string;
  extra?: Record<string, unknown>;
}
export interface TtsRequestParams extends TtsOptions {
  text: string;
  model?: string;
  voice?: string;
  lang?: string;
}

export interface SttOptions {
  model?: string;
  fileName?: string;
  /** Ordered multipart text fields. Presence, including [], opts into raw responses. */
  extra?: [string, string][];
}

export type SttResult = SttRawResult | { text: string };

/** Adapt the upstream JSON or a legacy provider's text to the original string API. */
export function sttResultToText(result: SttResult): string {
  if ("text" in result) return result.text;
  try {
    const json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result.body));
    if (typeof json?.text === "string") return json.text;
  } catch { /* Non-JSON output needs requestSttRaw(). */ }
  throw new MistaiError("UPSTREAM_BAD_RESPONSE", 'STT response missing a string "text" field; use requestSttRaw() for non-JSON output.');
}

// A request must complete within this window; otherwise it's rejected so callers
// (and their UI state) never hang forever if a provider vanishes mid-response.
export const REQUEST_TIMEOUT_MS = 120_000;
// Raw byte ceilings, matching mistl.
export const MAX_TTS_AUDIO_BYTES = 32 * 1024 * 1024;
export const MAX_STT_INPUT_BYTES = 25 * 1024 * 1024;
export const MAX_AUDIO_BASE64_CHARS = Math.ceil(MAX_TTS_AUDIO_BYTES / 3) * 4;
export const MAX_TTS_TEXT_CHARS = DEFAULT_TTS_TEXT_CHARS;
export const MAX_PENDING_VOICE_REQUESTS = 8;
export const VOICE_RAW_CHUNK_BYTES = 9 * 1024;
export const STT_FIRST_EXTRA_CHUNK_BYTES = 3 * 1024;

export interface VoiceConsumerOptions {
  /** Per-request completion window. Defaults to {@link REQUEST_TIMEOUT_MS}. */
  requestTimeoutMs?: number;
  /** Override the common request timeout separately for TTS or STT. */
  ttsRequestTimeoutMs?: number;
  sttRequestTimeoutMs?: number;
  /** Optional additional encoded-size cap; raw audio is always capped at 32 MiB. */
  maxAudioBase64Chars?: number;
  /** Max TTS Unicode code points (default 4096, opt into up to 10000). */
  maxTtsTextChars?: number;
}

interface PendingTts {
  /** Which provider this request was sent to, so a disconnect can reject just its requests. */
  providerId: string;
  mime: string;
  parts: Uint8Array<ArrayBuffer>[];
  size: number;
  encodedSize: number;
  nextSeq: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (blob: Blob) => void;
  reject: (err: Error) => void;
}

interface PendingStt {
  /** Which provider this request was sent to, so a disconnect can reject just its requests. */
  providerId: string;
  timer: ReturnType<typeof setTimeout>;
  rawAssembler?: ReturnType<typeof createSttRawAssembler>;
  resolve: (result: SttResult) => void;
  reject: (err: Error) => void;
}

export class VoiceConsumerService {
  private readonly ttsPending = new Map<string, PendingTts>();
  private readonly sttPending = new Map<string, PendingStt>();
  private readonly send: SendFn;
  private readonly ttsRequestTimeoutMs: number;
  private readonly sttRequestTimeoutMs: number;
  private readonly maxAudioBase64Chars: number;
  private readonly maxTtsTextChars: number;

  constructor(send: SendFn, options: VoiceConsumerOptions = {}) {
    this.send = send;
    this.ttsRequestTimeoutMs = options.ttsRequestTimeoutMs ?? options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.sttRequestTimeoutMs = options.sttRequestTimeoutMs ?? options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.maxAudioBase64Chars = options.maxAudioBase64Chars ?? Infinity;
    const maxChars = options.maxTtsTextChars ?? MAX_TTS_TEXT_CHARS;
    this.maxTtsTextChars = Number.isFinite(maxChars) ? Math.min(maxChars, MAX_TTS_TEXT_CHARS_DEVELOP) : MAX_TTS_TEXT_CHARS;
  }

  private isBusy(): boolean {
    return this.ttsPending.size + this.sttPending.size >= MAX_PENDING_VOICE_REQUESTS;
  }

  /** Requests speech synthesis from `providerId`; resolves with the assembled audio Blob. */
  requestTts(providerId: string, params: TtsRequestParams): Promise<Blob> {
    if (!isTtsTextWithinLimit(params.text, this.maxTtsTextChars)) {
      return Promise.reject(new MistaiError("TTS_TEXT_TOO_LONG", "TTS text is too long to send over the network in one message."));
    }
    if (params.extra !== undefined && !isValidTtsExtra(params.extra)) {
      return Promise.reject(new MistaiError("REQUEST_REJECTED", "Invalid or oversized TTS extra fields."));
    }
    if (this.isBusy()) return Promise.reject(new MistaiError("REQUEST_REJECTED", "Too many pending voice requests."));
    const id = randomId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.ttsPending.delete(id)) reject(new MistaiError("TTS_TIMEOUT", "TTS request timed out."));
      }, this.ttsRequestTimeoutMs);
      this.ttsPending.set(id, { providerId, mime: "audio/mpeg", parts: [], size: 0, encodedSize: 0, nextSeq: 0, timer, resolve, reject });
      const req: TtsRequestMsg = { v: 1, type: "tts_request", id, text: params.text };
      try {
        this.send(providerId, {
          ...req,
          ...(params.model && params.model !== "network-auto" ? { model: params.model } : {}),
          ...(params.voice ? { voice: params.voice } : {}),
          ...(params.lang ? { lang: params.lang } : {}),
          ...(isTtsSpeed(params.speed) ? { speed: params.speed } : {}),
          ...(isTtsResponseFormat(params.responseFormat) ? { response_format: params.responseFormat } : {}),
          ...(params.extra !== undefined ? { extra: params.extra } : {}),
        });
      } catch (err) {
        this.ttsPending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  /** Sends `audio` to `providerId` for transcription; resolves with the recognized text. */
  async requestStt(providerId: string, audio: Blob, params: SttOptions = {}): Promise<string> {
    return sttResultToText(await this.sendStt(providerId, audio, params));
  }

  /** Opts into raw upstream responses, but also accepts text-only legacy providers. */
  requestSttRaw(providerId: string, audio: Blob, params: SttOptions = {}): Promise<SttResult> {
    return this.sendStt(providerId, audio, { ...params, extra: params.extra === undefined ? [] : params.extra });
  }

  private async sendStt(providerId: string, audio: Blob, params: SttOptions): Promise<SttResult> {
    if (audio.size > MAX_STT_INPUT_BYTES) {
      throw new MistaiError("REQUEST_TOO_LARGE", "STT audio exceeded the maximum allowed size.");
    }
    if (params.extra !== undefined && !isValidSttExtra(params.extra)) {
      throw new MistaiError("REQUEST_REJECTED", "Invalid or oversized STT extra fields.");
    }
    if (this.isBusy()) throw new MistaiError("REQUEST_REJECTED", "Too many pending voice requests.");
    const id = randomId();
    const mime = audio.type || "audio/webm";
    // Snapshot mutable request metadata before reading the Blob asynchronously.
    const extra = params.extra?.map(([name, value]): [string, string] => [name, value]);
    const { model, fileName } = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.sttPending.delete(id)) reject(new MistaiError("STT_TIMEOUT", "STT request timed out."));
      }, this.sttRequestTimeoutMs);
      this.sttPending.set(id, { providerId, timer, resolve, reject });
      void (async () => {
        const bytes = new Uint8Array(await audio.arrayBuffer());
        if (!this.sttPending.has(id)) return;
        let start = 0;
        let index = 0;
        do {
          const chunkSize = index === 0 && extra?.length ? STT_FIRST_EXTRA_CHUNK_BYTES : VOICE_RAW_CHUNK_BYTES;
          const end = Math.min(start + chunkSize, bytes.length);
          const base: SttRequestMsg = {
            v: 1,
            type: "stt_request",
            id,
            seq: index,
            data: bytesToBase64(bytes.subarray(start, end)),
            last: end === bytes.length,
            mime,
          };
          const withMeta = index === 0 ? {
            ...base,
            ...(model && model !== "network-auto" ? { model } : {}),
            ...(fileName ? { fileName } : {}),
            ...(extra !== undefined ? { extra } : {}),
          } : base;
          this.send(providerId, withMeta);
          start = end;
          index++;
        } while (start < bytes.length && this.sttPending.has(id));
      })().catch(err => {
        this.sttPending.delete(id);
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  /** Rejects every in-flight request, e.g. when tearing down the whole session. */
  rejectAll(err: Error): void {
    for (const entry of this.ttsPending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.ttsPending.clear();
    for (const entry of this.sttPending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.sttPending.clear();
  }

  /**
   * Rejects only the in-flight requests sent to `providerId`, e.g. when that
   * one provider disconnects — requests to other providers are left intact.
   */
  rejectByProvider(providerId: string, err: Error): void {
    for (const [id, entry] of [...this.ttsPending.entries()]) {
      if (entry.providerId !== providerId) continue;
      this.ttsPending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    for (const [id, entry] of [...this.sttPending.entries()]) {
      if (entry.providerId !== providerId) continue;
      this.sttPending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  /** Feeds an incoming protocol message into request correlation. No-ops for unrelated types. */
  handleMessage(fromId: string, msg: ProtocolMessage): void;
  /** @deprecated Network hosts should supply the sender id to verify response provenance. */
  handleMessage(msg: ProtocolMessage): void;
  handleMessage(fromOrMsg: string | ProtocolMessage, message?: ProtocolMessage): void {
    const fromId = typeof fromOrMsg === "string" ? fromOrMsg : undefined;
    const msg = typeof fromOrMsg === "string" ? message! : fromOrMsg;
    if (msg.type === "tts_response") {
      const entry = this.ttsPending.get(msg.id);
      if (!entry || (fromId !== undefined && fromId !== entry.providerId)) return;
      if (msg.seq < entry.nextSeq) return; // duplicate delivery
      if (msg.seq !== entry.nextSeq) {
        this.ttsPending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.reject(new MistaiError("TTS_OUT_OF_ORDER", "TTS audio chunk arrived out of order."));
        return;
      }
      if (entry.nextSeq === 0) entry.mime = msg.mime; // keep first-chunk MIME for existing callers
      entry.encodedSize += msg.data.length;
      if (entry.encodedSize > this.maxAudioBase64Chars || msg.data.length > 16 * 1024) {
        this.ttsPending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.reject(new MistaiError("TTS_AUDIO_TOO_LARGE", "TTS audio exceeded the maximum allowed size."));
        return;
      }
      try {
        const bytes = base64ToBytesStrict(msg.data);
        entry.size += bytes.length;
        if (entry.size > MAX_TTS_AUDIO_BYTES) throw new MistaiError("TTS_AUDIO_TOO_LARGE", "TTS audio exceeded the maximum allowed size.");
        if (bytes.length) entry.parts.push(bytes);
      } catch (err) {
        this.ttsPending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.reject(err instanceof MistaiError ? err : new MistaiError("TTS_DECODE_FAILED", err instanceof Error ? err.message : "Failed to decode TTS audio."));
        return;
      }
      entry.nextSeq += 1;
      if (msg.last) {
        this.ttsPending.delete(msg.id);
        clearTimeout(entry.timer);
        try {
          entry.resolve(new Blob(entry.parts, { type: entry.mime }));
        } catch (err) {
          entry.reject(new MistaiError("TTS_DECODE_FAILED", err instanceof Error ? err.message : "Failed to decode TTS audio."));
        }
      }
      return;
    }
    if (msg.type === "stt_response") {
      const entry = this.sttPending.get(msg.id);
      if (!entry || (fromId !== undefined && fromId !== entry.providerId)) return;
      try {
        if (new TextEncoder().encode(msg.text).length > MAX_STT_RESPONSE_BYTES) throw new Error("Oversized STT response");
        let result: SttResult;
        if (msg.raw !== undefined) {
          entry.rawAssembler ??= createSttRawAssembler();
          const raw = entry.rawAssembler.push(msg.raw);
          if (!raw) return;
          result = raw;
        } else {
          if (entry.rawAssembler) throw new Error("Inconsistent STT response: text after raw chunks");
          result = { text: msg.text };
        }
        this.sttPending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(result);
      } catch (err) {
        this.sttPending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.reject(new MistaiError("UPSTREAM_BAD_RESPONSE", err instanceof Error ? err.message : String(err)));
      }
      return;
    }
    if (msg.type === "voice_error") {
      const tts = this.ttsPending.get(msg.id);
      if (tts && (fromId === undefined || fromId === tts.providerId)) {
        this.ttsPending.delete(msg.id);
        clearTimeout(tts.timer);
        tts.reject(MistaiError.fromRemote(msg.message, msg.code));
        return;
      }
      const stt = this.sttPending.get(msg.id);
      if (stt && (fromId === undefined || fromId === stt.providerId)) {
        this.sttPending.delete(msg.id);
        clearTimeout(stt.timer);
        stt.reject(MistaiError.fromRemote(msg.message, msg.code));
      }
    }
  }
}

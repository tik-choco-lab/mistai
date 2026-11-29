// Wire protocol (v: 1) for LLM requests/responses exchanged over the mist
// network. Peers are untrusted, so decode() validates shape before anything
// downstream touches the payload.
//
// Unified from tc-mistllm/src/lib/protocol.ts (source of truth for the base
// wire format, incl. raft_message) and tc-translate/src/lib/mistllm/protocol.ts
// (voice extensions), plus the provider_hello.models extension from
// tc-pdf-viewer/src/services/mistllm.js.

import { base64ToBytesStrict } from "./base64.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** OpenAI tool_calls array, passed through verbatim (assistant turns). */
  tool_calls?: unknown[];
  /** Id of the call answered by a tool turn. */
  tool_call_id?: string;
}

/** The wire validates only the outer JSON shapes; the upstream owns the tool schema. */
export interface ToolOptions {
  tools?: unknown[];
  tool_choice?: string | Record<string, unknown>;
}

/** Optional trailing options for streaming chat APIs. Calls arrive once, fully merged. */
export interface ToolCallOptions extends ToolOptions {
  onToolCalls?: (calls: unknown[]) => void;
}

export const MAX_TOOLS = 128;
export const MAX_TOOLS_BYTES = 256 * 1024;
export const MAX_TOOL_CALLS = 128;

/** Even an empty, explicitly present tool array requires the capability on v1. */
export function requestUsesTools(messages: ChatMessage[], options: ToolOptions): boolean {
  return options.tools !== undefined || options.tool_choice !== undefined ||
    messages.some(m => m.role === "tool" || m.tool_calls !== undefined || m.tool_call_id !== undefined);
}

export interface LlmRequestMsg extends ToolOptions {
  v: 1;
  type: "llm_request";
  id: string;
  messages: ChatMessage[];
  model?: string;
  /** Optional task effort; unknown strings pass through and older providers ignore it. */
  reasoning_effort?: string;
}

export interface LlmResponseChunkMsg {
  v: 1;
  type: "llm_response_chunk";
  id: string;
  delta: string;
  /** 0-based, per-request, monotonically increasing. Absent means legacy/unordered delivery. */
  seq?: number;
}

export interface LlmResponseDoneMsg {
  v: 1;
  type: "llm_response_done";
  id: string;
  content?: string;
  /** Complete OpenAI tool_calls array; never sent as a partial chunk. */
  tool_calls?: unknown[];
}

export interface LlmErrorMsg {
  v: 1;
  type: "llm_error";
  id: string;
  message: string;
  /**
   * Optional, backward-compatible machine-readable reason, including unknown
   * future codes. See ERROR_CODE_* for known wire values.
   */
  code?: string;
}

/**
 * Service names a provider can announce in `provider_hello.services`.
 * The wire field stays `string[]` so future service names pass through;
 * consumers should match against these known names and ignore the rest.
 */
export type KnownService = "chat" | "tts" | "stt" | "embedding" | "oai" | "tools"
  | "oai_chat" | "oai_responses" | "oai_completions" | "oai_multipart";

/** provider_hello.services marker for tool calling on llm_request. */
export const TOOLS_SERVICE = "tools";

/** provider_hello.services marker: this peer will tunnel OpenAI-compatible HTTP requests (see oai_* below). */
export const OAI_TUNNEL_SERVICE = "oai";
export const OAI_CHAT_SERVICE = "oai_chat";
export const OAI_RESPONSES_SERVICE = "oai_responses";
export const OAI_COMPLETIONS_SERVICE = "oai_completions";
export const OAI_MULTIPART_SERVICE = "oai_multipart";

/**
 * What a `provider_hello` without `services` means: peers predating the
 * extension are all chat providers (voice-capable peers must announce it).
 */
export const DEFAULT_PROVIDER_SERVICES: readonly string[] = ["chat"];

/** Known `code` value for capability-mismatch `llm_error` / `voice_error`. */
export const ERROR_CODE_UNSUPPORTED_SERVICE = "unsupported_service";
export const ERROR_CODE_MODEL_NOT_SHARED = "model_not_shared";
export const ERROR_CODE_FORBIDDEN = "forbidden";
export const ERROR_CODE_USAGE_LIMIT_EXCEEDED = "usage_limit_exceeded";
export const ERROR_CODE_UNSUPPORTED_PATH = "unsupported_path";
export const ERROR_CODE_REQUEST_REJECTED = "request_rejected";
export const ERROR_CODE_REQUEST_TOO_LARGE = "request_too_large";

/** What a shared model produces and whether its use may incur charges. */
export interface ModelInfo {
  kind?: string;
  metered?: boolean;
}

export interface ProviderHelloMsg {
  v: 1;
  type: "provider_hello";
  /**
   * Optional, backward-compatible extension: model ids the provider's
   * upstream offers. Older peers omit it; consumers treat absence as
   * "unknown list".
   */
  models?: string[];
  /**
   * Optional, backward-compatible extension: which services this provider
   * answers (see KnownService; unknown names pass through). Absence means
   * `DEFAULT_PROVIDER_SERVICES` (legacy chat-only peer) — see helloServices().
   */
  services?: string[];
  /**
   * Optional, backward-compatible extension: TTS voice names this provider's
   * upstream accepts (a catalog advertisement, meaningful only alongside
   * `services` including `"tts"`). Each entry is an opaque string passed
   * straight through to `tts_request.voice` — unlike `models`, there's no
   * label/id split here since the provider forwards the value verbatim
   * upstream. Absent when the provider couldn't determine its own voice list.
   */
  voices?: string[];
  /** Optional metadata keyed by shared model id; kind is an open set. */
  modelInfo?: Record<string, ModelInfo>;
}

/** Resolves the effective service list of a hello, applying the legacy default. */
export function helloServices(msg: ProviderHelloMsg): readonly string[] {
  return msg.services ?? DEFAULT_PROVIDER_SERVICES;
}

export interface ConsumerHelloMsg {
  v: 1;
  type: "consumer_hello";
}

/**
 * Carries one opaque, already-serialized `mistlib_consensus_core::RaftMessage`
 * (base64-encoded bincode bytes) between scheduler-enabled consumer nodes.
 * Only the Rust CLI's scheduler.rs decodes `payload` — this side just
 * transports it unchanged, matching cli/src/protocol.rs's `RaftMessage`.
 */
export interface RaftMessageMsg {
  v: 1;
  type: "raft_message";
  payload: string;
}

export interface TtsRequestMsg {
  v: 1;
  type: "tts_request";
  id: string;
  text: string;
  model?: string;
  voice?: string;
  /**
   * Optional, backward-compatible extension: a BCP-47 language tag hinting
   * the upstream's target language for synthesis. Purely advisory — a
   * provider that doesn't understand it ignores it. A non-string value
   * just drops the field rather than rejecting the whole
   * message, same as provider_hello's optional extensions.
   */
  lang?: string;
  /** Optional finite playback speed hint, 0.25..4.0. */
  speed?: number;
  /** Requested container; consumers must use tts_response.mime for the real type. */
  response_format?: string;
  /** Bounded upstream-specific JSON object; absence is equivalent to {}. */
  extra?: Record<string, unknown>;
}

/** Audio flows provider->consumer in ordered chunks; `last` marks the final one. */
export interface TtsResponseMsg {
  v: 1;
  type: "tts_response";
  id: string;
  seq: number;
  data: string; // base64 sub-chunk
  last: boolean;
  mime: string;
}

/** Audio flows consumer->provider in ordered chunks; metadata rides on seq 0. */
export interface SttRequestMsg {
  v: 1;
  type: "stt_request";
  id: string;
  seq: number;
  data: string; // base64 sub-chunk
  last: boolean;
  mime: string;
  model?: string;
  fileName?: string;
  /** Ordered multipart text fields; explicit [] also opts into a raw response. */
  extra?: [string, string][];
}

/** Individually base64-encoded opaque upstream transcription response chunk. */
export interface SttRawChunk {
  seq: number;
  data: string;
  last: boolean;
  contentType: string;
}

export interface SttResponseMsg {
  v: 1;
  type: "stt_response";
  id: string;
  text: string;
  raw?: SttRawChunk;
}

/** Shared error for both tts_* and stt_* request correlation. */
export interface VoiceErrorMsg {
  v: 1;
  type: "voice_error";
  id: string;
  message: string;
  /** Optional machine-readable reason; see LlmErrorMsg.code. */
  code?: string;
}

// Tunnels an OpenAI-compatible HTTP request/response pair over a mist room:
// a consumer sends path+method+body, a provider peer forwards it to its own
// upstream (with its own API key, never the consumer's) and relays the
// response back. Bodies are carried as base64 chunks so anything survives
// the JSON wire envelope; request/response metadata (path, method, status,
// contentType) rides on the seq 0 chunk only, mirroring stt_request's
// `model`/`fileName` convention above. See ./tunnel.ts for the client/
// provider logic built on this wire shape.
//
// Ported from tc-translate/src/lib/p2p/protocol.ts, where it was an
// app-level extension decoded by a separate decodeExtended(); now native so
// every consumer of this library's decode() understands it for free.
export interface OaiRequestMsg {
  v: 1;
  type: "oai_request";
  id: string;
  seq: number;
  last: boolean;
  /** Base64 chunk of the UTF-8 request body; may be '' for an empty/no body. */
  data: string;
  // The following ride on seq 0 only.
  path?: string;
  method?: string;
  contentType?: string;
}

export interface OaiResponseMsg {
  v: 1;
  type: "oai_response";
  id: string;
  seq: number;
  last: boolean;
  /** Base64 chunk of the UTF-8 response body; may be '' for an empty body. */
  data: string;
  // The following ride on seq 0 only.
  status?: number;
  contentType?: string;
}

/** Correlates to the request `id`; sent instead of any oai_response chunks. */
export interface OaiErrorMsg {
  v: 1;
  type: "oai_error";
  id: string;
  message: string;
  /** Optional machine-readable reason, e.g. "unsupported_path" | "request_rejected" | "request_too_large". */
  code?: string;
}

export type ProtocolMessage =
  | LlmRequestMsg
  | LlmResponseChunkMsg
  | LlmResponseDoneMsg
  | LlmErrorMsg
  | ProviderHelloMsg
  | ConsumerHelloMsg
  | RaftMessageMsg
  | TtsRequestMsg
  | TtsResponseMsg
  | SttRequestMsg
  | SttResponseMsg
  | VoiceErrorMsg
  | OaiRequestMsg
  | OaiResponseMsg
  | OaiErrorMsg;

const MESSAGE_TYPES = new Set([
  "llm_request",
  "llm_response_chunk",
  "llm_response_done",
  "llm_error",
  "provider_hello",
  "consumer_hello",
  "raft_message",
  "tts_request",
  "tts_response",
  "stt_request",
  "stt_response",
  "voice_error",
  "oai_request",
  "oai_response",
  "oai_error",
]);

const ROLES = new Set(["system", "user", "assistant", "tool"]);

/** Use the main-compatible limit unless the caller opts into develop's limit. */
export const DEFAULT_TTS_TEXT_CHARS = 4096;
export const MAX_TTS_TEXT_CHARS_DEVELOP = 10000;
export const MAX_VOICE_EXTRA_BYTES = 8 * 1024;
export const MAX_STT_EXTRA_FIELDS = 64;
export const MAX_STT_RESPONSE_BYTES = 1024 * 1024;
export const MAX_STT_RAW_CHUNK_BYTES = 9 * 1024;

/** Count Unicode code points, not UTF-16 code units or grapheme clusters. */
export function isTtsTextWithinLimit(text: string, maxChars = DEFAULT_TTS_TEXT_CHARS): boolean {
  let count = 0;
  for (const _ of text) {
    if (++count > maxChars) return false;
  }
  return true;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function withinVoiceExtraCap(value: unknown, root: "{" | "["): boolean {
  try {
    const json = JSON.stringify(value);
    return json !== undefined && json.startsWith(root) && utf8Length(json) <= MAX_VOICE_EXTRA_BYTES;
  } catch {
    return false;
  }
}

export function isValidTtsExtra(value: unknown): value is Record<string, unknown> {
  return isObject(value) && withinVoiceExtraCap(value, "{");
}

export function isValidSttExtra(value: unknown): value is [string, string][] {
  if (!Array.isArray(value) || value.length > MAX_STT_EXTRA_FIELDS) return false;
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2 || !isNonEmptyString(pair[0]) ||
        pair[0] === "model" || pair[0] === "file" || typeof pair[1] !== "string") return false;
  }
  return withinVoiceExtraCap(value, "[");
}

export function isValidSttContentType(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && value.trim().length > 0 &&
    !/[^\x20-\x7e]/.test(value);
}

function decodeSttRawChunk(value: unknown): SttRawChunk | null {
  if (!isObject(value) || !isValidSeq(value.seq) || typeof value.data !== "string" ||
      utf8Length(value.data) > Math.ceil(MAX_STT_RAW_CHUNK_BYTES / 3) * 4 ||
      typeof value.last !== "boolean" || !isValidSttContentType(value.contentType)) return null;
  return { seq: value.seq, data: value.data, last: value.last, contentType: value.contentType };
}

function decodeModelInfo(value: unknown): Record<string, ModelInfo> | undefined {
  if (!isObject(value)) return undefined;
  const entries: [string, ModelInfo][] = [];
  for (const [model, raw] of Object.entries(value)) {
    if (model.length === 0 || utf8Length(model) > 512 || !isObject(raw)) continue;
    const info: ModelInfo = {};
    if (typeof raw.kind === "string" && raw.kind.length >= 1 && raw.kind.length <= 32 &&
        !/[^a-z0-9_]/.test(raw.kind)) info.kind = raw.kind;
    // False is the default, and never needs a wire field.
    if (raw.metered === true) info.metered = true;
    entries.push([model, info]);
  }
  // Opaque model ids (including "__proto__") are ordinary own properties.
  return Object.fromEntries(entries);
}

/** First valid kind in node-id order wins; metered is true if any provider says so. */
export function mergeModelInfo(entries: readonly {
  nodeId: string;
  modelInfo?: Readonly<Record<string, ModelInfo>>;
}[]): Record<string, ModelInfo> {
  const merged = new Map<string, ModelInfo>();
  const sorted = [...entries].sort((a, b) => a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0);
  for (const entry of sorted) {
    for (const [model, info] of Object.entries(decodeModelInfo(entry.modelInfo) ?? {})) {
      let existing = merged.get(model);
      if (!existing) merged.set(model, existing = {});
      if (existing.kind === undefined && info.kind !== undefined) existing.kind = info.kind;
      if (info.metered === true) existing.metered = true;
    }
  }
  return Object.fromEntries(merged);
}

export interface SttRawResult {
  body: Uint8Array<ArrayBuffer>;
  contentType: string;
}

/** One assembler per request. Does not perform I/O, correlation or timeouts. */
export function createSttRawAssembler(): {
  /** Returns null until last; throws on an invalid chunk or after completion/failure. */
  push(chunk: SttRawChunk): SttRawResult | null;
} {
  let nextSeq = 0;
  let contentType: string | undefined;
  let size = 0;
  let closed = false;
  const parts: Uint8Array[] = [];
  return {
    push(chunk) {
      if (closed) throw new Error("STT raw assembler is closed");
      try {
        if (!decodeSttRawChunk(chunk) || chunk.seq !== nextSeq ||
            (contentType !== undefined && chunk.contentType !== contentType)) {
          throw new Error("Invalid or inconsistent STT raw chunk");
        }
        const bytes = base64ToBytesStrict(chunk.data);
        if (bytes.length > MAX_STT_RAW_CHUNK_BYTES || size + bytes.length > MAX_STT_RESPONSE_BYTES ||
            (bytes.length === 0 && !chunk.last)) {
          throw new Error("Invalid or oversized STT raw response");
        }
        contentType = chunk.contentType;
        nextSeq++;
        size += bytes.length;
        parts.push(bytes);
        if (!chunk.last) return null;

        const body = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) {
          body.set(part, offset);
          offset += part.length;
        }
        parts.length = 0;
        closed = true;
        return { body, contentType };
      } catch (error) {
        parts.length = 0;
        closed = true;
        throw error;
      }
    },
  };
}

/** Validates optional speech hints independently, for both wire and local callers. */
export function isTtsSpeed(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0.25 && value <= 4;
}
export function isTtsResponseFormat(value: unknown): value is string {
  return typeof value === 'string' && ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'].includes(value);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function isValidSeq(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function isChatMessage(v: unknown): v is ChatMessage {
  if (typeof v !== "object" || v === null) return false;
  const m = v as Record<string, unknown>;
  return typeof m.role === "string" && ROLES.has(m.role) && typeof m.content === "string" &&
    (m.tool_calls === undefined || Array.isArray(m.tool_calls)) &&
    (m.tool_call_id === undefined || typeof m.tool_call_id === "string");
}

/** Encodes a protocol message to a JSON UTF-8 byte payload for sendMessage(). */
export function encode(msg: ProtocolMessage): Uint8Array {
  let wire = msg;
  if (msg.type === "provider_hello" && msg.modelInfo !== undefined) {
    const info = decodeModelInfo(msg.modelInfo);
    wire = { ...msg, modelInfo: info && Object.keys(info).length > 0 ? info : undefined };
  } else if (msg.type === "tts_request") {
    wire = {
      ...msg,
      speed: isTtsSpeed(msg.speed) ? msg.speed : undefined,
      response_format: isTtsResponseFormat(msg.response_format) ? msg.response_format : undefined,
      extra: isObject(msg.extra) && Object.keys(msg.extra).length === 0 ? undefined : msg.extra,
    };
  }
  return new TextEncoder().encode(JSON.stringify(wire));
}

/**
 * Decodes and validates bytes/text received from a peer. Returns null for
 * anything that doesn't match the expected shape — callers must never trust
 * peer-supplied data.
 */
export function decode(data: Uint8Array | string): ProtocolMessage | null {
  let text: string;
  if (typeof data === "string") {
    text = data;
  } else {
    try {
      text = new TextDecoder().decode(data);
    } catch {
      return null;
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null) return null;
  const m = parsed as Record<string, unknown>;

  if (m.v !== 1) return null;
  if (typeof m.type !== "string" || !MESSAGE_TYPES.has(m.type)) return null;

  switch (m.type) {
    case "provider_hello": {
      // `models` / `services` are backward-compatible optional extensions.
      // An invalid value drops just that field rather than rejecting the
      // whole message, so a misbehaving/future peer can't take down provider
      // discovery over an optional extension. Non-string entries are filtered.
      const hello: ProviderHelloMsg = { v: 1, type: "provider_hello" };
      if (Array.isArray(m.models)) {
        hello.models = m.models.filter(isNonEmptyString);
      }
      if (Array.isArray(m.services)) {
        hello.services = m.services.filter(isNonEmptyString);
      }
      if (Array.isArray(m.voices)) {
        hello.voices = m.voices.filter(isNonEmptyString);
      }
      const modelInfo = decodeModelInfo(m.modelInfo);
      if (modelInfo !== undefined) hello.modelInfo = modelInfo;
      return hello;
    }
    case "consumer_hello":
      return { v: 1, type: "consumer_hello" };
    case "llm_request": {
      if (!isNonEmptyString(m.id)) return null;
      if (!Array.isArray(m.messages) || m.messages.length === 0) return null;
      if (!m.messages.every(isChatMessage)) return null;
      if (m.model !== undefined && typeof m.model !== "string") return null;
      if (m.reasoning_effort !== undefined && typeof m.reasoning_effort !== "string") return null;
      if (m.tools !== undefined && !Array.isArray(m.tools)) return null;
      if (m.tool_choice !== undefined && typeof m.tool_choice !== "string" &&
          (typeof m.tool_choice !== "object" || m.tool_choice === null || Array.isArray(m.tool_choice))) return null;
      const req: LlmRequestMsg = {
        v: 1,
        type: "llm_request",
        id: m.id,
        messages: m.messages as ChatMessage[],
      };
      return {
        ...req,
        ...(m.model !== undefined ? { model: m.model as string } : {}),
        ...(typeof m.reasoning_effort === "string" ? { reasoning_effort: m.reasoning_effort } : {}),
        ...(m.tools !== undefined ? { tools: m.tools } : {}),
        ...(m.tool_choice !== undefined ? { tool_choice: m.tool_choice as string | Record<string, unknown> } : {}),
      };
    }
    case "llm_response_chunk": {
      if (!isNonEmptyString(m.id)) return null;
      if (typeof m.delta !== "string") return null;
      if (m.seq !== undefined && !isValidSeq(m.seq)) return null;
      const chunk: LlmResponseChunkMsg = { v: 1, type: "llm_response_chunk", id: m.id, delta: m.delta };
      return m.seq !== undefined ? { ...chunk, seq: m.seq } : chunk;
    }
    case "llm_response_done": {
      if (!isNonEmptyString(m.id)) return null;
      if (m.content !== undefined && typeof m.content !== "string") return null;
      if (m.tool_calls !== undefined && !Array.isArray(m.tool_calls)) return null;
      const done: LlmResponseDoneMsg = { v: 1, type: "llm_response_done", id: m.id };
      return {
        ...done,
        ...(m.content !== undefined ? { content: m.content as string } : {}),
        ...(m.tool_calls !== undefined ? { tool_calls: m.tool_calls } : {}),
      };
    }
    case "llm_error": {
      if (!isNonEmptyString(m.id)) return null;
      if (typeof m.message !== "string") return null;
      // `code` is an optional extension: an invalid value drops the field,
      // never the error itself (losing the error would be worse).
      const err: LlmErrorMsg = { v: 1, type: "llm_error", id: m.id, message: m.message };
      return typeof m.code === "string" ? { ...err, code: m.code } : err;
    }
    case "raft_message": {
      if (!isNonEmptyString(m.payload)) return null;
      return { v: 1, type: "raft_message", payload: m.payload };
    }
    case "tts_request": {
      if (!isNonEmptyString(m.id)) return null;
      if (typeof m.text !== "string") return null;
      if (m.model !== undefined && typeof m.model !== "string") return null;
      if (m.voice !== undefined && typeof m.voice !== "string") return null;
      if (m.extra !== undefined && !isValidTtsExtra(m.extra)) return null;
      const req: TtsRequestMsg = { v: 1, type: "tts_request", id: m.id, text: m.text };
      return {
        ...req,
        ...(m.model !== undefined ? { model: m.model as string } : {}),
        ...(m.voice !== undefined ? { voice: m.voice as string } : {}),
        ...(typeof m.lang === "string" ? { lang: m.lang } : {}),
        ...(isTtsSpeed(m.speed) ? { speed: m.speed } : {}),
        ...(isTtsResponseFormat(m.response_format) ? { response_format: m.response_format } : {}),
        ...(m.extra !== undefined ? { extra: m.extra } : {}),
      };
    }
    case "tts_response": {
      if (!isNonEmptyString(m.id)) return null;
      if (!isValidSeq(m.seq)) return null;
      if (typeof m.data !== "string") return null;
      if (typeof m.last !== "boolean") return null;
      if (!isNonEmptyString(m.mime)) return null;
      return { v: 1, type: "tts_response", id: m.id, seq: m.seq, data: m.data, last: m.last, mime: m.mime };
    }
    case "stt_request": {
      if (!isNonEmptyString(m.id)) return null;
      if (!isValidSeq(m.seq)) return null;
      if (typeof m.data !== "string") return null;
      if (typeof m.last !== "boolean") return null;
      if (!isNonEmptyString(m.mime)) return null;
      if (m.model !== undefined && typeof m.model !== "string") return null;
      if (m.fileName !== undefined && typeof m.fileName !== "string") return null;
      if (m.extra !== undefined && (m.seq !== 0 || !isValidSttExtra(m.extra))) return null;
      const req: SttRequestMsg = { v: 1, type: "stt_request", id: m.id, seq: m.seq, data: m.data, last: m.last, mime: m.mime };
      return {
        ...req,
        ...(m.model !== undefined ? { model: m.model as string } : {}),
        ...(m.fileName !== undefined ? { fileName: m.fileName as string } : {}),
        ...(m.extra !== undefined ? { extra: m.extra } : {}),
      };
    }
    case "stt_response": {
      if (!isNonEmptyString(m.id)) return null;
      if (typeof m.text !== "string" || utf8Length(m.text) > MAX_STT_RESPONSE_BYTES) return null;
      const res: SttResponseMsg = { v: 1, type: "stt_response", id: m.id, text: m.text };
      if (m.raw !== undefined) {
        const raw = decodeSttRawChunk(m.raw);
        if (!raw) return null;
        res.raw = raw;
      }
      return res;
    }
    case "voice_error": {
      if (!isNonEmptyString(m.id)) return null;
      if (typeof m.message !== "string") return null;
      const err: VoiceErrorMsg = { v: 1, type: "voice_error", id: m.id, message: m.message };
      return typeof m.code === "string" ? { ...err, code: m.code } : err;
    }
    case "oai_request": {
      if (!isNonEmptyString(m.id)) return null;
      if (!isValidSeq(m.seq)) return null;
      if (typeof m.data !== "string") return null;
      if (typeof m.last !== "boolean") return null;
      if (m.path !== undefined && typeof m.path !== "string") return null;
      if (m.method !== undefined && typeof m.method !== "string") return null;
      if (m.contentType !== undefined && typeof m.contentType !== "string") return null;
      const req: OaiRequestMsg = { v: 1, type: "oai_request", id: m.id, seq: m.seq, last: m.last, data: m.data };
      return {
        ...req,
        ...(m.path !== undefined ? { path: m.path as string } : {}),
        ...(m.method !== undefined ? { method: m.method as string } : {}),
        ...(m.contentType !== undefined ? { contentType: m.contentType as string } : {}),
      };
    }
    case "oai_response": {
      if (!isNonEmptyString(m.id)) return null;
      if (!isValidSeq(m.seq)) return null;
      if (typeof m.data !== "string") return null;
      if (typeof m.last !== "boolean") return null;
      if (m.status !== undefined && (!isValidSeq(m.status) || m.status > 65535)) return null;
      if (m.contentType !== undefined && typeof m.contentType !== "string") return null;
      const res: OaiResponseMsg = { v: 1, type: "oai_response", id: m.id, seq: m.seq, last: m.last, data: m.data };
      return {
        ...res,
        ...(m.status !== undefined ? { status: m.status as number } : {}),
        ...(m.contentType !== undefined ? { contentType: m.contentType as string } : {}),
      };
    }
    case "oai_error": {
      if (!isNonEmptyString(m.id)) return null;
      if (typeof m.message !== "string") return null;
      if (m.code !== undefined && typeof m.code !== "string") return null;
      const err: OaiErrorMsg = { v: 1, type: "oai_error", id: m.id, message: m.message };
      return typeof m.code === "string" ? { ...err, code: m.code } : err;
    }
    default:
      return null;
  }
}

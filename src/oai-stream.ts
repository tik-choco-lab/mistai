// Opt-in incremental OAI v1 replies (mistl develop: src/ai/oai_tunnel.rs).
// Transport owns peer/source validation, request routing and remote oai_error.
import { base64ToBytesStrict, bytesToBase64 } from "./base64.js";
import { MAX_OAI_BASE64_CHARS, MAX_OAI_SEQ } from "./oai-chunks.js";
import type { OaiResponseMsg } from "./protocol.js";

export type OaiResponseChunk = OaiResponseMsg;
export const OAI_STREAM_CONTENT_TYPE = "application/json; mistl-stream=1";
export const OAI_STREAM_MAX_CHUNK_BYTES = 9 * 1024;
export const OAI_STREAM_MAX_SEQ = 65_536;
export const OAI_STREAM_MAX_BYTES = 18 * 1024 * 1024;
export const OAI_STREAM_IDLE_TIMEOUT_MS = 30_000;
export const OAI_STREAM_TOTAL_TIMEOUT_MS = 120_000;

export type OaiStreamService = "oai_chat" | "oai_responses" | "oai_completions";

export interface OaiStreamRequest {
  method?: string;
  path: string;
  /** JSON text, UTF-8 bytes or an already parsed JSON object. */
  body?: string | Uint8Array | Record<string, unknown>;
  contentType?: string;
  services?: readonly string[];
}

function serviceForPath(path: string): OaiStreamService | undefined {
  switch (path) {
    case "/chat/completions": return "oai_chat";
    case "/responses": return "oai_responses";
    case "/completions": return "oai_completions";
  }
}

function mimeType(contentType: string): string {
  return contentType.split(";", 1)[0].trim().toLowerCase();
}

function wantsStream(request: OaiStreamRequest): boolean {
  if ((request.method ?? "POST") !== "POST" || !serviceForPath(request.path) ||
      mimeType(request.contentType ?? "application/json") !== "application/json") return false;
  try {
    let body: unknown = request.body;
    if (body instanceof Uint8Array) body = new TextDecoder("utf-8", { fatal: true }).decode(body);
    if (typeof body === "string") body = JSON.parse(body);
    return typeof body === "object" && body !== null && !Array.isArray(body) &&
      Object.hasOwn(body, "stream") && (body as Record<string, unknown>).stream === true;
  } catch {
    return false;
  }
}

/** Negotiate only with a peer advertising the service for this exact endpoint. */
export function shouldOptInOaiStream(request: OaiStreamRequest): boolean {
  const service = serviceForPath(request.path);
  return service !== undefined && request.services?.includes(service) === true && wantsStream(request);
}

/** Use on seq=0 only. Never leak the opt-in marker to a legacy peer. */
export function oaiStreamRequestContentType(request: OaiStreamRequest): string {
  if (shouldOptInOaiStream(request)) return OAI_STREAM_CONTENT_TYPE;
  return request.contentType === OAI_STREAM_CONTENT_TYPE ? "application/json" :
    request.contentType ?? "application/json";
}

/** Provider-side check after assembling the request and reading seq=0 metadata. */
export function isOaiStreamRequest(request: OaiStreamRequest): boolean {
  return request.contentType === OAI_STREAM_CONTENT_TYPE && wantsStream(request);
}

/** mistl develop src/ai/chat_proxy.rs:68-73 (parameters and case are ignored). */
export function isOaiSseContentType(contentType: string): boolean {
  return mimeType(contentType) === "text/event-stream";
}

export interface OaiStreamMetadata {
  status: number;
  contentType: string;
}

export interface OaiStreamTimers {
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export interface OaiStreamReceiverOptions {
  id: string;
  timers?: OaiStreamTimers;
  /** Transport may translate receiver errors into its public error type. */
  mapError?: (error: unknown) => unknown;
}

export interface OaiStreamReceiver {
  /** Accept only chunks from the selected provider (checked by transport). */
  push(chunk: OaiResponseChunk): void;
  stream: ReadableStream<Uint8Array>;
  /** Resolves on seq=0, including for a non-SSE upstream reply. */
  metadata: Promise<OaiStreamMetadata>;
  /** Settles when all wire chunks arrive, or on error/cancellation; for cleanup. */
  completion: Promise<void>;
  abort(reason?: unknown): void;
}

export type OaiStreamErrorCode = "request_too_large" | "request_rejected" | "timeout" | "aborted";

export class OaiStreamError extends Error {
  constructor(readonly code: OaiStreamErrorCode, message: string = code) {
    super(message);
    this.name = "OaiStreamError";
  }
}

const defaultTimers: OaiStreamTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: handle => clearTimeout(handle),
};

function responseMetadata(chunk: Partial<OaiStreamMetadata>, defaultType = "application/json"): OaiStreamMetadata {
  const status = chunk.status === undefined ? 200 : chunk.status;
  const contentType = chunk.contentType === undefined ? defaultType : chunk.contentType;
  if (!Number.isInteger(status) || status < 0 || status > 65_535 || typeof contentType !== "string") {
    throw new OaiStreamError("request_rejected", "Invalid OAI response metadata");
  }
  if (new TextEncoder().encode(contentType).length > 256) {
    throw new OaiStreamError("request_too_large", "OAI content type too large");
  }
  return { status, contentType };
}

/**
 * One response per receiver. SSE bytes are delivered as soon as their sequence
 * becomes contiguous. Non-SSE v1 replies are assembled as whole-body base64,
 * not independent frames, and delivered as one buffer.
 */
export function createOaiStreamReceiver({ id, timers = defaultTimers, mapError }: OaiStreamReceiverOptions): OaiStreamReceiver {
  interface Part { data: string; bytes?: Uint8Array }
  const pending = new Map<number, Part>();
  const buffered: string[] = [];
  let next = 0;
  let highest = -1;
  let lastSeq: number | undefined;
  let totalBytes = 0;
  let totalChars = 0;
  let sse: boolean | undefined;
  let settled = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let resolveMetadata!: (metadata: OaiStreamMetadata) => void;
  let rejectMetadata!: (reason: unknown) => void;
  let resolveCompletion!: () => void;
  let rejectCompletion!: (reason: unknown) => void;

  const metadata = new Promise<OaiStreamMetadata>((resolve, reject) => {
    resolveMetadata = resolve;
    rejectMetadata = reject;
  });
  const completion = new Promise<void>((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });
  // Both promises remain rejectable to callers, even if they attach listeners
  // only after an early wire error, timeout or consumer cancellation.
  void metadata.catch(() => {});
  void completion.catch(() => {});

  function cleanup(): void {
    settled = true;
    if (idleTimer !== undefined) timers.clearTimeout(idleTimer);
    if (totalTimer !== undefined) timers.clearTimeout(totalTimer);
    pending.clear();
    buffered.length = 0;
  }

  function abort(reason: unknown = new OaiStreamError("aborted", "OAI response aborted")): void {
    if (settled) return;
    if (mapError) reason = mapError(reason);
    cleanup();
    rejectMetadata(reason);
    rejectCompletion(reason);
    controller.error(reason);
  }

  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    cancel(reason) { abort(reason); },
  });

  function resetIdle(): void {
    if (idleTimer !== undefined) timers.clearTimeout(idleTimer);
    idleTimer = timers.setTimeout(() => abort(new OaiStreamError("timeout", "OAI response stalled")),
      OAI_STREAM_IDLE_TIMEOUT_MS);
  }

  totalTimer = timers.setTimeout(() => abort(new OaiStreamError("timeout", "OAI response timed out")),
    OAI_STREAM_TOTAL_TIMEOUT_MS);

  function decodePart(part: Part): void {
    try { part.bytes = base64ToBytesStrict(part.data); }
    catch { throw new OaiStreamError("request_rejected", "Invalid OAI response base64"); }
    totalBytes += part.bytes.length;
    if (part.bytes.length > OAI_STREAM_MAX_CHUNK_BYTES || totalBytes > OAI_STREAM_MAX_BYTES)
      throw new OaiStreamError("request_too_large");
    part.data = "";
  }

  function push(chunk: OaiResponseChunk): void {
    if (settled || chunk.id !== id) return;
    try {
      const { seq, last, data } = chunk;
      if (chunk.v !== 1 || chunk.type !== "oai_response" || !Number.isSafeInteger(seq) || seq < 0 ||
          typeof last !== "boolean" || typeof data !== "string") {
        throw new OaiStreamError("request_rejected", "Invalid OAI response chunk");
      }
      if (seq > OAI_STREAM_MAX_SEQ || data.length > OAI_STREAM_MAX_CHUNK_BYTES / 3 * 4) {
        throw new OaiStreamError("request_too_large");
      }
      // First copy wins, including seq=0 metadata and the last flag.
      if (seq < next || pending.has(seq)) return;
      if ((lastSeq !== undefined && (seq > lastSeq || (last && seq !== lastSeq))) ||
          (last && highest > seq)) {
        throw new OaiStreamError("request_rejected", "Conflicting OAI response end sequence");
      }
      if (last) {
        lastSeq = seq;
      }
      const meta = seq === 0 ? responseMetadata(chunk) : undefined;
      totalChars += data.length;
      // Before metadata arrives, bound either encoding; SSE may have padding
      // in every frame, unlike a normal whole-body base64 transfer.
      if (totalChars > MAX_OAI_BASE64_CHARS + 4 * (OAI_STREAM_MAX_SEQ + 1))
        throw new OaiStreamError("request_too_large");
      if (meta) {
        sse = isOaiSseContentType(meta.contentType);
        if (sse) for (const part of pending.values()) decodePart(part);
      }
      if (sse === false && (Math.max(highest, seq) > MAX_OAI_SEQ || totalChars > MAX_OAI_BASE64_CHARS))
        throw new OaiStreamError("request_too_large");
      // Our encoder emits an empty terminator, but mistl also accepts data
      // on the final SSE chunk. Deliver that data before closing the stream.

      highest = Math.max(highest, seq);
      const received: Part = { data };
      if (sse) decodePart(received);
      pending.set(seq, received);

      const previous = next;
      while (pending.has(next)) {
        const part = pending.get(next)!;
        pending.delete(next++);
        if (sse) { if (part.bytes!.length) controller.enqueue(part.bytes!); }
        else buffered.push(part.data);
      }
      if (lastSeq !== undefined && next > lastSeq) {
        if (!sse) {
          let bytes: Uint8Array;
          try { bytes = base64ToBytesStrict(buffered.join("")); }
          catch { throw new OaiStreamError("request_rejected", "Invalid OAI response base64"); }
          if (bytes.length) controller.enqueue(bytes);
        }
        if (meta) resolveMetadata(meta);
        cleanup();
        controller.close();
        resolveCompletion();
      } else {
        if (meta) resolveMetadata(meta);
        if (next > previous) {
          // Only a contiguous response advances the idle deadline. Before
          // seq=0, only the absolute deadline applies.
          resetIdle();
        }
      }
    } catch (reason) {
      abort(reason);
    }
  }

  return { push, stream, metadata, completion, abort };
}

export interface EncodeOaiStreamOptions extends Partial<OaiStreamMetadata> {
  id: string;
  /** Raw bytes per wire chunk (1..9216). Defaults to 9 KiB. */
  maxChunk?: number;
}

/** SSE only. For non-SSE use the normal buffered response encoder (Task E). */
export async function* encodeOaiStream(
  readable: ReadableStream<Uint8Array>, options: EncodeOaiStreamOptions,
): AsyncIterable<OaiResponseChunk> {
  const { id, maxChunk = OAI_STREAM_MAX_CHUNK_BYTES } = options;
  if (!Number.isSafeInteger(maxChunk) || maxChunk < 1 || maxChunk > OAI_STREAM_MAX_CHUNK_BYTES) {
    throw new RangeError("Invalid OAI stream chunk size");
  }
  const meta = responseMetadata(options, "text/event-stream");
  if (!isOaiSseContentType(meta.contentType)) throw new OaiStreamError("request_rejected", "Not an SSE response");
  const reader = readable.getReader();
  let seq = 0;
  let totalBytes = 0;
  let eof = false;
  const message = (data: string, last: boolean): OaiResponseChunk => ({
    v: 1, type: "oai_response", id, seq, data, last, ...(seq === 0 ? meta : {}),
  });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) { eof = true; break; }
      totalBytes += value.length;
      if (totalBytes > OAI_STREAM_MAX_BYTES) throw new OaiStreamError("request_too_large");
      for (let at = 0; at < value.length; at += maxChunk) {
        // Reserve seq=65536 for the empty terminator (mistl:803-820).
        if (seq >= OAI_STREAM_MAX_SEQ) throw new OaiStreamError("request_too_large");
        yield message(bytesToBase64(value.subarray(at, at + maxChunk)), false);
        seq++;
      }
    }
    yield message("", true);
  } finally {
    if (!eof) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

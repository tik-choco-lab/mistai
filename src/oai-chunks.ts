// Normal buffered OAI v1 transfers (not independently encoded SSE chunks).
import { base64ToBytesStrict, bytesToBase64Large, chunkBase64 } from "./base64.js";

export const OAI_CHUNK_SIZE = 12 * 1024;
export const MAX_OAI_BASE64_CHARS = 24 * 1024 * 1024;
export const MAX_OAI_BYTES = MAX_OAI_BASE64_CHARS / 4 * 3;
export const MAX_OAI_SEQ = MAX_OAI_BASE64_CHARS / OAI_CHUNK_SIZE;

export type OaiMethod = "GET" | "POST" | "DELETE";
export interface OaiRequestMetadata {
  path: string;
  method: OaiMethod;
  contentType: string;
}
/** Unvalidated wire fields, so ProtocolMessage.OaiRequestMsg is assignable. */
export interface OaiRequestMetadataInput {
  path?: string;
  method?: string;
  contentType?: string;
}
export interface OaiResponseMetadata {
  status: number;
  contentType: string;
}

interface ChunkFields {
  v: 1;
  id: string;
  seq: number;
  last: boolean;
  data: string;
}
export type OaiRequestChunk = ChunkFields & { type: "oai_request" } & OaiRequestMetadataInput;
export type OaiResponseChunk = ChunkFields & { type: "oai_response" } & Partial<OaiResponseMetadata>;
export type OaiChunk = OaiRequestChunk | OaiResponseChunk;
export type OaiChunkMetadata = OaiRequestMetadata | OaiResponseMetadata;

export type OaiAssembled = { id: string; body: Uint8Array<ArrayBuffer> } & (
  { type: "oai_request"; metadata: OaiRequestMetadata } |
  { type: "oai_response"; metadata: OaiResponseMetadata }
);

export type OaiChunkErrorCode = "request_too_large" | "request_rejected";
export class OaiChunkError extends Error {
  constructor(readonly code: OaiChunkErrorCode, message: string = code) {
    super(message);
    this.name = "OaiChunkError";
  }
}

const encoder = new TextEncoder();
function checkedString(value: unknown, max: number, fallback?: string): string {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string") throw new OaiChunkError("request_rejected");
  if (value.length > max || encoder.encode(value).length > max) throw new OaiChunkError("request_too_large");
  return value;
}

export function validateOaiId(id: string): void {
  if (!checkedString(id, 256)) throw new OaiChunkError("request_rejected");
}

export function normalizeOaiRequestMetadata(meta: OaiRequestMetadataInput = {}): OaiRequestMetadata {
  const path = checkedString(meta.path, 256, "");
  const method = checkedString(meta.method, 16, "POST");
  const contentType = checkedString(meta.contentType, 256, "application/json");
  if (method !== "GET" && method !== "POST" && method !== "DELETE") {
    throw new OaiChunkError("request_rejected");
  }
  return { path, method, contentType };
}

export function normalizeOaiResponseMetadata(meta: Partial<OaiResponseMetadata> = {}): OaiResponseMetadata {
  const contentType = checkedString(meta.contentType, 256, "application/json");
  const status = meta.status === undefined ? 200 : meta.status;
  if (!Number.isInteger(status) || status < 0 || status > 65535) throw new OaiChunkError("request_rejected");
  return { status, contentType };
}

/** Encode the entire buffer, then divide the standard base64 into wire chunks. */
export function splitOaiBody(body: Uint8Array): string[] {
  if (body.length > MAX_OAI_BYTES) throw new OaiChunkError("request_too_large");
  return chunkBase64(bytesToBase64Large(body), OAI_CHUNK_SIZE);
}

export function createOaiRequestChunks(id: string, body: Uint8Array, meta: OaiRequestMetadataInput = {}): OaiRequestChunk[] {
  validateOaiId(id);
  const metadata = normalizeOaiRequestMetadata(meta);
  // mistl sends an empty body for GET and DELETE, even if the caller supplies one.
  const parts = splitOaiBody(metadata.method === "POST" ? body : new Uint8Array(0));
  return parts.map((data, seq) => ({ v: 1, type: "oai_request", id, seq, last: seq === parts.length - 1, data,
    ...(seq === 0 ? metadata : {}) }));
}

export function createOaiResponseChunks(id: string, body: Uint8Array, meta: Partial<OaiResponseMetadata> = {}): OaiResponseChunk[] {
  validateOaiId(id);
  const metadata = normalizeOaiResponseMetadata(meta);
  const parts = splitOaiBody(body);
  return parts.map((data, seq) => ({ v: 1, type: "oai_response", id, seq, last: seq === parts.length - 1, data,
    ...(seq === 0 ? metadata : {}) }));
}

export interface OaiAssemblyOptions {
  maxBuffers?: number;
  maxPerPeer?: number;
  maxTotalChars?: number;
  maxBodyChars?: number;
  idleTimeoutMs?: number;
  now?: () => number;
}

export const OAI_ASSEMBLY_DEFAULTS = {
  maxBuffers: 32, maxPerPeer: 4, maxTotalChars: 48 * 1024 * 1024,
  maxBodyChars: MAX_OAI_BASE64_CHARS, idleTimeoutMs: 120_000,
} as const;

interface PendingAssembly {
  peer: string;
  id: string;
  type: OaiChunk["type"];
  at: number;
  parts: Map<number, string>;
  last?: number;
  chars: number;
  metadata?: OaiChunkMetadata;
}

/** Incomplete transfers keyed by sender, direction and request ID. Call expire()
 * from a transport timer if eager cleanup is needed; push also expires idle entries.
 * Completed IDs are removed; the transport owns active-request/replay tracking.
 */
export class OaiChunkAssembler {
  private readonly pending = new Map<string, PendingAssembly>();
  private readonly limits: Required<Omit<OaiAssemblyOptions, "now">>;
  private readonly now: () => number;
  private chars = 0;

  constructor(options: OaiAssemblyOptions = {}) {
    this.limits = {
      maxBuffers: options.maxBuffers ?? OAI_ASSEMBLY_DEFAULTS.maxBuffers,
      maxPerPeer: options.maxPerPeer ?? OAI_ASSEMBLY_DEFAULTS.maxPerPeer,
      maxTotalChars: options.maxTotalChars ?? OAI_ASSEMBLY_DEFAULTS.maxTotalChars,
      maxBodyChars: options.maxBodyChars ?? OAI_ASSEMBLY_DEFAULTS.maxBodyChars,
      idleTimeoutMs: options.idleTimeoutMs ?? OAI_ASSEMBLY_DEFAULTS.idleTimeoutMs,
    };
    for (const limit of Object.values(this.limits)) {
      if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Invalid OAI assembly limit");
    }
    this.limits.maxBodyChars = Math.min(this.limits.maxBodyChars, MAX_OAI_BASE64_CHARS);
    this.now = options.now ?? (() => performance.now());
  }

  get size(): number { return this.pending.size; }
  get totalChars(): number { return this.chars; }

  private remove(key: string): boolean {
    const entry = this.pending.get(key);
    if (!entry) return false;
    this.chars -= entry.chars;
    return this.pending.delete(key);
  }

  expire(now = this.now()): number {
    let removed = 0;
    for (const [key, entry] of this.pending) {
      if (now - entry.at >= this.limits.idleTimeoutMs) {
        this.remove(key);
        removed++;
      }
    }
    return removed;
  }

  drop(peer: string, id: string, type: OaiChunk["type"]): boolean {
    return this.remove(JSON.stringify([peer, type, id]));
  }

  dropPeer(peer: string): void {
    for (const [key, entry] of this.pending) if (entry.peer === peer) this.remove(key);
  }

  clear(): void {
    this.pending.clear();
    this.chars = 0;
  }

  push(peer: string, chunk: OaiChunk): OaiAssembled | undefined {
    if (chunk.v !== 1 || (chunk.type !== "oai_request" && chunk.type !== "oai_response")) {
      throw new OaiChunkError("request_rejected");
    }
    validateOaiId(chunk.id);
    // Provider checks metadata sizes even on nonzero sequences (mistl:537-549).
    if (chunk.type === "oai_request") {
      checkedString(chunk.path, 256, "");
      checkedString(chunk.method, 16, "POST");
    } else if (chunk.status !== undefined && (!Number.isInteger(chunk.status) || chunk.status < 0 || chunk.status > 65535)) {
      throw new OaiChunkError("request_rejected");
    }
    checkedString(chunk.contentType, 256, "application/json");
    const now = this.now();
    this.expire(now);
    const key = JSON.stringify([peer, chunk.type, chunk.id]);
    let entry = this.pending.get(key);
    try {
      const { seq, last, data } = chunk;
      if (!Number.isSafeInteger(seq) || seq < 0 || typeof last !== "boolean" || typeof data !== "string") {
        throw new OaiChunkError("request_rejected");
      }
      if ((!entry && (this.size >= this.limits.maxBuffers ||
          [...this.pending.values()].filter(p => p.peer === peer).length >= this.limits.maxPerPeer)) ||
          this.chars + data.length > this.limits.maxTotalChars) {
        throw new OaiChunkError("request_rejected", "Too many pending OAI transfers");
      }
      if (seq > MAX_OAI_SEQ || data.length > OAI_CHUNK_SIZE || /[^\x00-\x7f]/.test(data)) {
        throw new OaiChunkError("request_too_large");
      }
      if (!entry) {
        entry = { peer, id: chunk.id, type: chunk.type, at: now, parts: new Map(), chars: 0 };
        this.pending.set(key, entry);
      }
      entry.at = now;
      // First copy wins, including its metadata and last flag.
      if (entry.parts.has(seq)) return undefined;
      if (entry.chars + data.length > this.limits.maxBodyChars) throw new OaiChunkError("request_too_large");
      if ((entry.last !== undefined && (seq > entry.last || (last && seq !== entry.last))) ||
          (last && [...entry.parts.keys()].some(n => n > seq))) {
        throw new OaiChunkError("request_rejected");
      }
      if (seq === 0) {
        entry.metadata = chunk.type === "oai_request" ? normalizeOaiRequestMetadata(chunk) : normalizeOaiResponseMetadata(chunk);
      }
      if (last) entry.last = seq;
      entry.parts.set(seq, data);
      entry.chars += data.length;
      this.chars += data.length;
      if (entry.last === undefined || entry.parts.size !== entry.last + 1) return undefined;
      const parts = Array.from({ length: entry.last + 1 }, (_, n) => entry!.parts.get(n)!);
      this.remove(key);
      let body: Uint8Array<ArrayBuffer>;
      try { body = base64ToBytesStrict(parts.join("")); }
      catch { throw new OaiChunkError("request_rejected", "Failed to decode OAI body"); }
      return entry.type === "oai_request"
        ? { id: entry.id, type: entry.type, body, metadata: entry.metadata as OaiRequestMetadata }
        : { id: entry.id, type: entry.type, body, metadata: entry.metadata as OaiResponseMetadata };
    } catch (error) {
      this.remove(key);
      throw error;
    }
  }
}

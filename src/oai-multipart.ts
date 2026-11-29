// Byte-oriented multipart parsing and routing field replacement. Never decode
// the entire body as text or reconstruct an existing upload to change its model.
import { bytesToBase64Large } from "./base64.js";
import { MAX_OAI_BYTES } from "./oai-chunks.js";

const MAX_CONTENT_TYPE = 256;
const MAX_PART_HEADERS = 16 * 1024;
const MAX_PARTS = 1024;
const MAX_MODEL_BYTES = 64 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const control = /[\x00-\x1f\x7f-\x9f]/;
const trim = (s: string): string => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
const trimStart = (s: string): string => s.replace(/^\p{White_Space}+/u, "");

export class OaiMultipartError extends Error {
  readonly code: "request_too_large" | "request_rejected";
  constructor(message = "invalid multipart form") {
    super(message);
    this.name = "OaiMultipartError";
    this.code = message === "request_too_large" ? "request_too_large" : "request_rejected";
  }
}
function invalid(message?: string): never { throw new OaiMultipartError(message); }
function checkCap(length: number, cap = MAX_OAI_BYTES): void {
  if (!Number.isSafeInteger(cap) || cap < 0) throw new RangeError("Invalid multipart cap");
  if (length > Math.min(cap, MAX_OAI_BYTES)) invalid("request_too_large");
}
function decode(bytes: Uint8Array, message?: string): string {
  try { return decoder.decode(bytes); } catch { return invalid(message); }
}

type Parameter = readonly [string, string];
function params(rest: string): Parameter[] {
  const out: Parameter[] = [];
  while (trim(rest)) {
    rest = trimStart(rest);
    if (!rest.startsWith(";") || out.length >= 64) invalid();
    rest = trimStart(rest.slice(1));
    const eq = rest.indexOf("=");
    if (eq < 0) invalid();
    const key = trim(rest.slice(0, eq));
    if (!key || /[^A-Za-z0-9_*-]/.test(key)) invalid();
    const value = trimStart(rest.slice(eq + 1));
    if (value.startsWith('"')) {
      let decoded = "";
      let end = -1;
      for (let i = 1; i < value.length; i++) {
        if (value[i] === "\\") {
          if (++i === value.length) invalid();
          decoded += value[i];
        } else if (value[i] === '"') { end = i; break; }
        else decoded += value[i];
      }
      if (end < 0) invalid();
      out.push([key, decoded]);
      rest = value.slice(end + 1);
    } else {
      const semicolon = value.indexOf(";");
      const end = semicolon === -1 ? value.length : semicolon;
      const token = trim(value.slice(0, end));
      if (!token || control.test(token) || /["\p{White_Space}]/u.test(token)) invalid();
      out.push([key, token]);
      rest = value.slice(end);
    }
  }
  return out;
}
function uniqueParam(parameters: readonly Parameter[], key: string): string | undefined {
  const values = parameters.filter(([k]) => k.toLowerCase() === key);
  if (values.length > 1) invalid();
  return values[0]?.[1];
}

export function isMultipart(contentType: string): boolean {
  return trim(contentType.split(";", 1)[0]).toLowerCase() === "multipart/form-data";
}
function validateBoundary(boundary: string): string {
  if (!boundary || boundary.length > 70 || boundary.endsWith(" ") || /[^A-Za-z0-9'()+_,.\/:=? -]/.test(boundary)) invalid();
  return boundary;
}

/** Strict room-tunnel Content-Type parser (mistl multipart.rs:81-113). */
export function multipartBoundary(contentType: string): string {
  if (encoder.encode(contentType).length > MAX_CONTENT_TYPE || /[\x00-\x08\x0a-\x1f\x7f]/.test(contentType)) invalid();
  const end = contentType.indexOf(";");
  if (end < 0 || !isMultipart(contentType)) invalid();
  const boundary = uniqueParam(params(contentType.slice(end)), "boundary");
  if (boundary === undefined) invalid();
  return validateBoundary(boundary);
}

function startsAt(body: Uint8Array, needle: Uint8Array, at: number): boolean {
  if (at + needle.length > body.length) return false;
  for (let n = 0; n < needle.length; n++) if (body[at + n] !== needle[n]) return false;
  return true;
}
function find(body: Uint8Array, needle: Uint8Array, at: number, limit = body.length): number {
  while (at + needle.length <= limit) {
    const candidate = body.indexOf(needle[0], at);
    if (candidate < 0 || candidate + needle.length > limit) return -1;
    if (startsAt(body, needle, candidate)) return candidate;
    at = candidate + 1;
  }
  return -1;
}
const crlf = encoder.encode("\r\n");
const headerEnd = encoder.encode("\r\n\r\n");
const closingMarker = encoder.encode("--");

function delimiterTail(body: Uint8Array, at: number): { next: number; closing: boolean } | undefined {
  const closing = startsAt(body, closingMarker, at);
  if (closing) at += 2;
  while (body[at] === 0x20 || body[at] === 0x09) at++;
  if (startsAt(body, crlf, at)) return { next: at + 2, closing };
  if (closing && at === body.length) return { next: at, closing };
  return undefined;
}
function nextDelimiter(body: Uint8Array, marker: Uint8Array, at: number): { start: number; next: number; closing: boolean } | undefined {
  for (;;) {
    const start = find(body, marker, at);
    if (start < 0) return undefined;
    const tail = delimiterTail(body, start + marker.length);
    if (tail) return { start, ...tail };
    at = start + 1;
  }
}

export interface OaiMultipartPart {
  name: string;
  fileName?: string;
  contentType?: string;
  bytes: Uint8Array;
}
export interface ParsedOaiMultipartPart extends OaiMultipartPart {
  /** Original headers, excluding the terminating blank line. */
  readonly headers: string;
  readonly payloadStart: number;
  readonly payloadEnd: number;
}
export interface OaiMultipartForm {
  readonly boundary: string;
  readonly body: Uint8Array;
  readonly parts: readonly ParsedOaiMultipartPart[];
  readonly model?: string;
  readonly modelPart?: ParsedOaiMultipartPart;
}

function partHeaders(headers: string): { name: string; fileName?: string; contentType?: string; isModel: boolean } {
  let disposition: string | undefined;
  let contentType: string | undefined;
  let transferEncoding = false;
  for (const line of headers.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) invalid();
    const rawKey = line.slice(0, colon);
    if (!rawKey || /[^A-Za-z0-9-]/.test(rawKey)) invalid();
    const key = rawKey.toLowerCase();
    const value = trim(line.slice(colon + 1));
    if (key === "content-disposition") {
      if (disposition !== undefined) invalid();
      disposition = value;
    } else if (key === "content-type") {
      if (contentType !== undefined) invalid();
      contentType = value;
    } else if (key === "content-transfer-encoding") transferEncoding = true;
  }
  if (disposition === undefined) invalid();
  const semi = disposition.indexOf(";");
  if (semi < 0 || trim(disposition.slice(0, semi)).toLowerCase() !== "form-data") invalid();
  const parameters = params(disposition.slice(semi));
  const name = uniqueParam(parameters, "name");
  if (name === undefined || uniqueParam(parameters, "name*") !== undefined) invalid();
  const isModel = name === "model";
  // Only model routing requires unique filename/filename* params; other
  // headers are retained verbatim rather than normalized or interpreted.
  const fileName = isModel ? uniqueParam(parameters, "filename") : parameters.find(([k]) => k.toLowerCase() === "filename")?.[1];
  if (isModel && (fileName !== undefined || uniqueParam(parameters, "filename*") !== undefined || transferEncoding ||
      (contentType !== undefined && trim(contentType.split(";", 1)[0]).toLowerCase() !== "text/plain"))) {
    invalid("model must be a text part");
  }
  return { name, fileName, contentType, isModel };
}

/** Parts are views into body; the caller must not mutate it while using the form. */
export function parseMultipart(body: Uint8Array, contentType: string): OaiMultipartForm {
  checkCap(body.length);
  const boundary = multipartBoundary(contentType);
  const marker = encoder.encode(`\r\n--${boundary}`);
  let delimiter = startsAt(body, marker.subarray(2), 0)
    ? delimiterTail(body, marker.length - 2)
    : nextDelimiter(body, marker, 0);
  if (!delimiter) invalid();
  const parts: ParsedOaiMultipartPart[] = [];
  let model: string | undefined;
  let modelPart: ParsedOaiMultipartPart | undefined;
  while (!delimiter.closing) {
    if (parts.length >= MAX_PARTS) invalid("too many multipart parts");
    const at = delimiter.next;
    const headEnd = find(body, headerEnd, at, Math.min(body.length, at + MAX_PART_HEADERS + 4));
    if (headEnd < 0) invalid();
    const payloadStart = headEnd + 4;
    const next = nextDelimiter(body, marker, payloadStart);
    if (!next) invalid();
    const payloadEnd = next.start;
    const headers = decode(body.subarray(at, headEnd));
    const { isModel, ...fields } = partHeaders(headers);
    const bytes = body.subarray(payloadStart, payloadEnd);
    const part = { ...fields, bytes, headers, payloadStart, payloadEnd };
    if (isModel) {
      if (modelPart) invalid("duplicate multipart model");
      if (bytes.length > MAX_MODEL_BYTES) invalid("invalid multipart model");
      const value = decode(bytes);
      if (control.test(value)) invalid("invalid multipart model");
      modelPart = part;
      model = trim(value) ? value : undefined;
    }
    parts.push(part);
    delimiter = next;
  }
  return { boundary, body, parts, model, modelPart };
}

/** Only the model's payload bytes are replaced, including when its length changes. */
export function rewriteMultipartModel(form: OaiMultipartForm, model: string, cap = MAX_OAI_BYTES): Uint8Array<ArrayBuffer> {
  const part = form.modelPart;
  if (!part) invalid("model is required");
  const replacement = encoder.encode(model);
  if (!trim(model) || replacement.length > MAX_MODEL_BYTES || control.test(model)) invalid("invalid resolved model");
  checkCap(form.body.length - part.bytes.length + replacement.length, cap);
  const rewritten = new Uint8Array(form.body.length - part.bytes.length + replacement.length);
  rewritten.set(form.body.subarray(0, part.payloadStart));
  rewritten.set(replacement, part.payloadStart);
  rewritten.set(form.body.subarray(part.payloadEnd), part.payloadStart + replacement.length);
  return rewritten;
}

function quoted(value: string): string {
  if (control.test(value)) invalid();
  return `"${value.replace(/["\\]/g, "\\$&")}"`;
}

/** Build a new upload, retaining part order, duplicate non-model names and
 * exact payload bytes. Choose a different boundary if it collides with data.
 */
export function buildMultipart(parts: readonly OaiMultipartPart[], boundary: string): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  validateBoundary(boundary);
  if (parts.length > MAX_PARTS) invalid("too many multipart parts");
  const contentType = `multipart/form-data; boundary=${quoted(boundary)}`;
  const segments: Uint8Array[] = [];
  let length = 0;
  function append(segment: Uint8Array): void {
    length += segment.length;
    checkCap(length);
    segments.push(segment);
  }
  for (const part of parts) {
    let headers = `--${boundary}\r\nContent-Disposition: form-data; name=${quoted(part.name)}`;
    if (part.fileName !== undefined) headers += `; filename=${quoted(part.fileName)}`;
    if (part.contentType !== undefined) {
      if (/[\r\n\x00]/.test(part.contentType)) invalid();
      headers += `\r\nContent-Type: ${part.contentType}`;
    }
    append(encoder.encode(`${headers}\r\n\r\n`));
    append(part.bytes);
    append(crlf);
  }
  append(encoder.encode(`--${boundary}--\r\n`));
  const body = new Uint8Array(length);
  let at = 0;
  for (const segment of segments) { body.set(segment, at); at += segment.length; }
  // Reject ambiguous delimiter lines, malformed headers, or invalid model parts.
  const parsed = parseMultipart(body, contentType);
  if (parsed.parts.length !== parts.length || parsed.parts.some((part, i) => part.bytes.length !== parts[i].bytes.length)) invalid();
  return { body, contentType };
}

export type LegacyMultipartPath = "/images/edits" | "/videos" | "/music";

/** Legacy JSON adapter (mistl api_server.rs:1477-1546), restricted to
 * image edits and video/music creation. JSON output is also room-cap checked.
 */
export function legacyMultipartJson(path: string, body: Uint8Array, contentType: string): Uint8Array<ArrayBuffer> {
  if (path !== "/images/edits" && path !== "/videos" && path !== "/music") invalid("unsupported multipart fallback");
  const media = path !== "/images/edits";
  const form = parseMultipart(body, contentType);
  const stringFields = new Set(["keep_alive", "model", "output_format", "response_format", "user", ...(media ? ["prompt", "size", "seconds"] : ["background"])]);
  const names = new Set<string>();
  const fields: string[] = [];
  let length = 2; // surrounding braces
  for (const part of form.parts) {
    if (!part.name) continue; // legacy parser skips explicitly unnamed parts
    if (names.has(part.name)) invalid("duplicate multipart field");
    names.add(part.name);
    const key = `${JSON.stringify(part.name)}:`;
    const overhead = encoder.encode(key).length + (fields.length ? 1 : 0);
    let value: string;
    if ((!media && part.name === "image") || (media && part.fileName !== undefined)) {
      const mime = part.contentType || (media ? "application/octet-stream" : "image/png");
      const prefix = JSON.stringify(`data:${mime};base64,`);
      // Base64 cannot introduce JSON escapes. Reject before allocating a
      // potentially over-cap encoded payload, accounting for its JSON keys and quotes.
      checkCap(length + overhead + encoder.encode(prefix).length + 4 * Math.ceil(part.bytes.length / 3));
      value = `${prefix.slice(0, -1)}${bytesToBase64Large(part.bytes)}"`;
    } else {
      if (part.bytes.length > MAX_MODEL_BYTES) invalid("multipart field too large");
      const text = decode(part.bytes, "invalid multipart text");
      value = JSON.stringify(text);
      if (!stringFields.has(part.name)) {
        try {
          const literal: unknown = JSON.parse(text);
          // Keep number lexemes intact (e.g. integer seeds beyond JS precision).
          if (typeof literal === "boolean" || (typeof literal === "number" && Number.isFinite(literal))) {
            value = text.trim();
          }
        } catch { /* Not a numeric/boolean JSON literal: retain as text. */ }
      }
    }
    const entry = `${key}${value}`;
    length += overhead + encoder.encode(value).length;
    checkCap(length);
    fields.push(entry);
  }
  if (!media && !names.has("image")) invalid("image is required");
  return encoder.encode(`{${fields.join(",")}}`);
}

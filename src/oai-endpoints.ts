// Transport-independent endpoint policy, based on mistl develop:
// src/ai/endpoints.rs and src/ai/oai_tunnel.rs.

export type OaiFamily = "models" | "chat" | "responses" | "completions" | "systemone"
  | "embeddings" | "moderations" | "audio_translations" | "images" | "videos"
  | "music" | "3d" | "game" | "motion";
export type OaiJobFamily = "videos" | "music" | "3d";
export type OaiJobOperation = "list" | "status" | "delete" | "content";
export type OaiService = "oai" | "oai_chat" | "oai_responses" | "oai_completions" | "oai_multipart";
export type OaiMethod = "GET" | "POST" | "DELETE";
export type OaiBodyKind = "none" | "json" | "multipart" | "json-or-multipart";
export type OaiEndpointError = "UNSUPPORTED_PATH" | "REQUEST_REJECTED" | "REQUEST_TOO_LARGE"
  | "NOT_FOUND" | "MISSING_REQUIRED_PARAMETER";

const MiB = 1024 * 1024;
export const OAI_MAX_TUNNEL_BYTES = 18 * MiB;
export const OAI_MAX_BODY_BYTES = 10 * MiB;
export const OAI_MAX_JSON_BODY_BYTES = 2 * MiB;
export const OAI_MAX_GEN3D_MULTIPART_BYTES = 20 * MiB + 128 * 1024;
export const OAI_MAX_GEN3D_JSON_BYTES = Math.floor(20 * MiB / 3) * 4 + 128 * 1024;
export const OAI_MAX_IMAGE_MULTIPART_BYTES = 32 * MiB + 128 * 1024;
export const OAI_MAX_IMAGE_JSON_BYTES = Math.floor(32 * MiB / 3) * 4 + 128 * 1024;
export const OAI_CONTENT_WINDOW_BYTES = 8 * MiB;
export const OAI_STANDARD_TIMEOUT_MS = 120_000;

export interface OaiEndpointPolicy {
  allowed: true;
  method: OaiMethod;
  /** Original wire path (no /v1); do not drop range when sending to a peer. */
  path: string;
  /** Upstream path: strips range, preserves variant and the motion clips query. */
  upstreamPath: string;
  family: OaiFamily;
  requiredService: OaiService;
  requiresModel: boolean;
  /** Embeddings require an explicit model at the HTTP relay, not on the legacy tunnel. */
  requiresRelayModel: boolean;
  bodyKind: OaiBodyKind;
  /** HTTP endpoint table caps, before the independent 18 MiB tunnel cap. */
  jsonMaxBytes: number;
  multipartMaxBytes?: number;
  /** True for the game/3D HTTP routes; raw multipart is not sent over the room. */
  httpMultipartConversion: boolean;
  legacyMultipartFallback: boolean;
  timeoutMs: number;
  jobFamily?: OaiJobFamily;
  jobOperation?: OaiJobOperation;
  jobId?: string;
  createsJob: boolean;
  /** Inclusive u64 byte offsets; bigint avoids rounding large offsets. */
  range?: readonly [bigint, bigint];
  variant?: string;
  catalogModel?: string;
}

export interface OaiEndpointRejection {
  allowed: false;
  code: OaiEndpointError;
  status: number;
}
export type OaiEndpointResult = OaiEndpointPolicy | OaiEndpointRejection;

interface Endpoint {
  path: string;
  family: OaiFamily;
  method: "GET" | "POST";
  model?: "explicit" | "relay" | "catalog";
  service?: OaiService;
  json?: number;
  multipart?: number;
  raw?: boolean;
  timeout?: number;
  jobs?: OaiJobFamily;
}

// endpoints.rs:148-213. Local-only endpoints are deliberately not listed.
const ENDPOINTS: readonly Endpoint[] = [
  { path: "/models", family: "models", method: "GET" },
  { path: "/chat/completions", family: "chat", method: "POST", service: "oai_chat" },
  { path: "/completions", family: "completions", method: "POST", model: "explicit", service: "oai_completions" },
  { path: "/responses", family: "responses", method: "POST", model: "explicit", service: "oai_responses" },
  { path: "/systemone", family: "systemone", method: "POST" },
  { path: "/embeddings", family: "embeddings", method: "POST", model: "relay" },
  { path: "/moderations", family: "moderations", method: "POST", model: "explicit" },
  { path: "/audio/translations", family: "audio_translations", method: "POST", model: "explicit", multipart: OAI_MAX_BODY_BYTES, raw: true },
  { path: "/images/edits", family: "images", method: "POST", model: "explicit", json: OAI_MAX_IMAGE_JSON_BYTES, multipart: OAI_MAX_IMAGE_MULTIPART_BYTES, raw: true, timeout: 600_000 },
  { path: "/images/variations", family: "images", method: "POST", model: "explicit", multipart: OAI_MAX_IMAGE_MULTIPART_BYTES, raw: true, timeout: 600_000 },
  { path: "/images/generations", family: "images", method: "POST", model: "explicit", json: OAI_MAX_IMAGE_JSON_BYTES, timeout: 600_000 },
  { path: "/game/act", family: "game", method: "POST", model: "explicit", json: OAI_MAX_IMAGE_JSON_BYTES, multipart: OAI_MAX_IMAGE_MULTIPART_BYTES },
  { path: "/motion/inbetween", family: "motion", method: "POST", model: "explicit", timeout: 300_000 },
  { path: "/motion/clips", family: "motion", method: "GET", model: "catalog", timeout: 300_000 },
  { path: "/motion/skeletons/", family: "motion", method: "GET", model: "catalog", timeout: 300_000 },
  { path: "/3d/generations", family: "3d", method: "POST", model: "explicit", json: OAI_MAX_GEN3D_JSON_BYTES, multipart: OAI_MAX_GEN3D_MULTIPART_BYTES, timeout: 2_100_000, jobs: "3d" },
  { path: "/videos", family: "videos", method: "POST", model: "explicit", json: OAI_MAX_IMAGE_JSON_BYTES, multipart: OAI_MAX_IMAGE_MULTIPART_BYTES, raw: true, timeout: 300_000, jobs: "videos" },
  { path: "/music", family: "music", method: "POST", model: "explicit", json: OAI_MAX_IMAGE_JSON_BYTES, multipart: OAI_MAX_IMAGE_MULTIPART_BYTES, raw: true, timeout: 300_000, jobs: "music" },
];

const reject = (code: OaiEndpointError, status = 400): OaiEndpointRejection => ({ allowed: false, code, status });
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const U64_MAX = (1n << 64n) - 1n;

export function validOaiJobId(family: OaiJobFamily, id: string): boolean {
  return family === "3d" ? /^gen3d_[0-9a-f]{32}$/u.test(id) && id.length === 38
    : id.length >= 1 && id.length <= 128 && !/[^A-Za-z0-9_-]/u.test(id);
}

export function oaiJobFamilyPath(family: OaiJobFamily): string {
  return family === "3d" ? "/3d/generations" : `/${family}`;
}

function parseRange(value: string): readonly [bigint, bigint] | undefined {
  const parts = value.split("-");
  if (parts.length !== 2 || parts.some(s => !s || /[^0-9]/u.test(s))) return undefined;
  const [start, end] = parts.map(s => BigInt(s));
  if (end > U64_MAX || end < start || end - start >= BigInt(OAI_CONTENT_WINDOW_BYTES)) return undefined;
  return [start, end];
}

function percentDecode(value: string): string | undefined {
  try { return decodeURIComponent(value); } catch { return undefined; }
}

// oai_tunnel.rs:105-148. Clips permits other query fields and forwards them verbatim.
function motionModel(path: string): string | OaiEndpointRejection {
  // Forwarded as received, but URL parsers drop tabs and newlines: "mo<TAB>del=b" would become a second model.
  if (/[\x00-\x1f\x7f]/u.test(path)) return reject("REQUEST_REJECTED");
  const prefix = "/motion/skeletons/";
  if (path.startsWith(prefix)) {
    // They also read "\" as "/", trim spaces and cut at "#", which would name another upstream path.
    if (/[\\# ]/u.test(path)) return reject("REQUEST_REJECTED");
    const model = percentDecode(path.slice(prefix.length));
    return model && model.trim() && !model.includes("/") && model !== "." && model !== ".."
      ? model : reject("REQUEST_REJECTED");
  }
  const i = path.indexOf("?");
  if (i < 0) return reject("MISSING_REQUIRED_PARAMETER");
  const query = path.slice(i + 1);
  if (query.includes("#")) return reject("REQUEST_REJECTED");
  const models = query.split("&").flatMap(pair => {
    const eq = pair.indexOf("=");
    const key = eq < 0 ? pair : pair.slice(0, eq);
    return percentDecode(key) === "model" ? [eq < 0 ? "" : pair.slice(eq + 1)] : [];
  });
  if (models.length === 0) return reject("MISSING_REQUIRED_PARAMETER");
  if (models.length !== 1) return reject("REQUEST_REJECTED");
  const model = percentDecode(models[0].replace(/\+/g, " "));
  if (model === undefined) return reject("REQUEST_REJECTED");
  return model.trim() ? model : reject("MISSING_REQUIRED_PARAMETER");
}

/** Strict wire-relative lookup. No URL normalization, percent-decoding of job ids,
 * /v1 stripping, or case folding of methods: these change mistl's allowlist. */
export function resolveOaiEndpoint(method: string, path: string): OaiEndpointResult {
  if (encoder.encode(path).length > 256 || encoder.encode(method).length > 16) return reject("REQUEST_TOO_LARGE", 413);
  const q = path.indexOf("?");
  const bare = q < 0 ? path : path.slice(0, q);
  const query = q < 0 ? undefined : path.slice(q + 1);
  const endpoint = ENDPOINTS.find(e => e.path === bare
    || (e.jobs !== undefined && bare.startsWith(e.path + "/"))
    || (e.path === "/motion/skeletons/" && bare.startsWith(e.path)));
  if (!endpoint) return reject(query === undefined ? "UNSUPPORTED_PATH" : "REQUEST_REJECTED", query === undefined ? 404 : 400);

  let jobOperation: OaiJobOperation | undefined;
  let jobId: string | undefined;
  let range: OaiEndpointPolicy["range"];
  let variant: string | undefined;
  let upstreamPath = bare;
  let catalogModel: string | undefined;
  if (endpoint.jobs) {
    // split_range runs before 3D id/method validation, but media_job_allowed
    // runs before split_range (oai_tunnel.rs:832-846).
    if (endpoint.jobs === "3d" && query !== undefined) {
      const tail = bare.slice(endpoint.path.length + 1);
      if (!tail.endsWith("/content") || !validOaiJobId("3d", tail.slice(0, -"/content".length))) return reject("REQUEST_REJECTED");
      if (!query.startsWith("range=") || !parseRange(query.slice(6))) return reject("REQUEST_REJECTED");
    }
    if (bare === endpoint.path) {
      if (method === "GET") jobOperation = "list";
      else if (method !== "POST") return reject(endpoint.jobs === "3d" ? "REQUEST_REJECTED" : "NOT_FOUND", endpoint.jobs === "3d" ? 400 : 404);
    } else {
      const tail = bare.slice(endpoint.path.length + 1);
      const content = tail.endsWith("/content");
      jobId = content ? tail.slice(0, -"/content".length) : tail;
      if (!validOaiJobId(endpoint.jobs, jobId)) return reject("NOT_FOUND", 404);
      if (method === "GET") jobOperation = content ? "content" : "status";
      else if (method === "DELETE" && !content) jobOperation = "delete";
      else return reject(endpoint.jobs === "3d" ? "REQUEST_REJECTED" : "NOT_FOUND", endpoint.jobs === "3d" ? 400 : 404);
    }
    if (query !== undefined) {
      if (jobOperation !== "content") return reject("REQUEST_REJECTED");
      for (const pair of query.split("&")) {
        if (pair.startsWith("range=") && range === undefined) {
          range = parseRange(pair.slice(6));
          if (!range) return reject("REQUEST_REJECTED");
        } else if (endpoint.jobs !== "3d" && pair.startsWith("variant=") && variant === undefined) {
          const v = pair.slice(8);
          if (v.length < 1 || v.length > 32 || /[^a-z0-9_]/u.test(v)) return reject("REQUEST_REJECTED");
          variant = v;
        } else return reject("REQUEST_REJECTED");
      }
      if (variant !== undefined) upstreamPath += `?variant=${variant}`;
    }
  } else {
    if (query !== undefined && endpoint.path !== "/motion/clips") return reject("REQUEST_REJECTED");
    if (method !== endpoint.method) return reject("REQUEST_REJECTED");
    if (endpoint.model === "catalog") {
      const model = motionModel(path);
      if (typeof model !== "string") return model;
      catalogModel = model;
      upstreamPath = path;
    }
  }

  const post = method === "POST";
  const raw = post && endpoint.raw === true;
  const multipartOnly = raw && endpoint.json === undefined;
  const requiresModel = !jobOperation && (endpoint.model === "explicit" || endpoint.model === "catalog");
  return {
    allowed: true, method: method as OaiMethod, path, upstreamPath, family: endpoint.family,
    requiredService: multipartOnly ? "oai_multipart" : endpoint.service ?? "oai",
    requiresModel, requiresRelayModel: requiresModel || (!jobOperation && endpoint.model === "relay"),
    bodyKind: !post ? "none" : multipartOnly ? "multipart" : raw ? "json-or-multipart" : "json",
    jsonMaxBytes: post ? (multipartOnly ? 0 : endpoint.json ?? OAI_MAX_JSON_BODY_BYTES) : OAI_MAX_JSON_BODY_BYTES,
    multipartMaxBytes: post ? endpoint.multipart : undefined,
    httpMultipartConversion: post && endpoint.multipart !== undefined && !raw,
    legacyMultipartFallback: raw && !multipartOnly,
    timeoutMs: jobOperation === "content" ? 300_000 : jobOperation ? OAI_STANDARD_TIMEOUT_MS : endpoint.timeout ?? OAI_STANDARD_TIMEOUT_MS,
    jobFamily: endpoint.jobs, jobOperation, jobId, createsJob: post && endpoint.jobs !== undefined,
    range, variant, catalogModel,
  };
}

export function isOaiMultipart(contentType: string): boolean {
  return contentType.split(";", 1)[0].trim().toLowerCase() === "multipart/form-data";
}

/** The primary service for the actual encoding (legacy multipart conversion
 * may instead select an oai peer, as determined by routeOaiProviders). */
export function oaiRequiredService(policy: OaiEndpointPolicy, contentType = "application/json"): OaiService {
  return isOaiMultipart(contentType) && (policy.bodyKind === "multipart" || policy.bodyKind === "json-or-multipart")
    ? "oai_multipart" : policy.requiredService;
}

/** Table limit intersected with room limit. A body format not supported on the wire has cap 0.
 * Direct v1 JSON dispatch in mistl only enforces MAX_BYTES, not the HTTP table's
 * smaller caps: use surface='direct-tunnel' for provider-side wire validation. */
export function oaiRequestMaxBytes(policy: OaiEndpointPolicy, contentType = "application/json", surface: "relay" | "direct-tunnel" = "relay"): number {
  if (policy.bodyKind === "none") return 0;
  if (isOaiMultipart(contentType)) {
    if (policy.bodyKind !== "multipart" && policy.bodyKind !== "json-or-multipart") return 0;
    return Math.min(policy.multipartMaxBytes ?? 0, OAI_MAX_TUNNEL_BYTES);
  }
  if (policy.bodyKind === "multipart") return 0;
  return surface === "direct-tunnel" ? OAI_MAX_TUNNEL_BYTES : Math.min(policy.jsonMaxBytes, OAI_MAX_TUNNEL_BYTES);
}

/** 3D background:true uses the standard deadline, unlike synchronous creation. */
export function oaiDeadlineMs(policy: OaiEndpointPolicy, body?: unknown): number {
  if (policy.family === "3d" && policy.createsJob) {
    try {
      if (body instanceof Uint8Array) body = decoder.decode(body);
      if (typeof body === "string") body = JSON.parse(body);
    } catch { /* Invalid JSON retains the default synchronous deadline. */ }
  }
  return policy.family === "3d" && policy.createsJob && object(body)?.background === true
    ? OAI_STANDARD_TIMEOUT_MS : policy.timeoutMs;
}

/** Rebuild the skeleton path using the resolved upstream model. Other paths
 * retain split_range's output, including the original clips query. */
export function oaiUpstreamPath(policy: OaiEndpointPolicy, resolvedModel?: string): string {
  if (!policy.path.startsWith("/motion/skeletons/") || resolvedModel === undefined) return policy.upstreamPath;
  if (!resolvedModel || resolvedModel === "." || resolvedModel === "..") throw new Error("REQUEST_REJECTED");
  return "/motion/skeletons/" + encodeURIComponent(resolvedModel).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export type OaiModelResult = { ok: true; model?: string } | { ok: false; code: OaiEndpointError; status: number };

/** Extracts the model used for routing. Strings/bytes are JSON or multipart wire bodies;
 * an already parsed JSON object is also accepted. Never reserializes the input body. */
export function extractOaiModel(policy: OaiEndpointPolicy, body?: unknown, contentType = "application/json"): OaiModelResult {
  const failure = (code: OaiEndpointError, status = 400): OaiModelResult => ({ ok: false, code, status });
  if (encoder.encode(contentType).length > 256) return failure("REQUEST_TOO_LARGE", 413);
  if (policy.catalogModel !== undefined) return { ok: true, model: policy.catalogModel };
  if (policy.bodyKind === "none") return { ok: true };
  let model: unknown;
  if (isOaiMultipart(contentType)) {
    if (policy.bodyKind !== "multipart" && policy.bodyKind !== "json-or-multipart") return failure("REQUEST_REJECTED");
    const bytes = body instanceof Uint8Array ? body : typeof body === "string" ? encoder.encode(body) : undefined;
    if (!bytes) return failure("REQUEST_REJECTED");
    if (bytes.length > oaiRequestMaxBytes(policy, contentType)) return failure("REQUEST_TOO_LARGE", 413);
    try { model = multipartModel(bytes, contentType); } catch { return failure("REQUEST_REJECTED"); }
  } else {
    if (policy.bodyKind === "multipart") return failure("REQUEST_REJECTED");
    try {
      if (!contentType.toLowerCase().includes("json")) return failure("REQUEST_REJECTED");
      const rawBytes = body instanceof Uint8Array ? body.length : typeof body === "string" ? encoder.encode(body).length : undefined;
      if (rawBytes !== undefined && rawBytes > OAI_MAX_TUNNEL_BYTES) return failure("REQUEST_TOO_LARGE", 413);
      if (body instanceof Uint8Array) body = decoder.decode(body);
      if (typeof body === "string") {
        body = body.length ? JSON.parse(body) : undefined;
      }
    } catch { return failure("REQUEST_REJECTED"); }
    const parsed = object(body);
    if (!parsed) return failure("REQUEST_REJECTED");
    model = parsed.model;
  }
  if (typeof model === "string" && model.trim()) return { ok: true, model };
  return policy.requiresModel ? failure("MISSING_REQUIRED_PARAMETER") : { ok: true };
}

// Minimal byte-oriented model inspector (mistl multipart.rs:15-257). Kept local
// to avoid depending on the separately developed multipart forwarding adapter.
function invalid(): never { throw new Error("invalid multipart form"); }
function params(rest: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let count = 0;
  while (rest.trim()) {
    rest = rest.trimStart();
    if (!rest.startsWith(";") || count++ >= 64) invalid();
    rest = rest.slice(1).trimStart();
    const eq = rest.indexOf("=");
    if (eq < 0) invalid();
    const key = rest.slice(0, eq).trim().toLowerCase();
    if (!key || /[^a-z0-9_*-]/u.test(key)) invalid();
    rest = rest.slice(eq + 1).trimStart();
    let value = "";
    if (rest.startsWith('"')) {
      let i = 1;
      for (; i < rest.length && rest[i] !== '"'; i++) {
        if (rest[i] === "\\") i++;
        if (i >= rest.length) invalid();
        value += rest[i];
      }
      if (i === rest.length) invalid();
      rest = rest.slice(i + 1);
    } else {
      const end = rest.indexOf(";");
      value = (end < 0 ? rest : rest.slice(0, end)).trim();
      if (!value || /[\p{Cc}\s"]/u.test(value)) invalid();
      rest = end < 0 ? "" : rest.slice(end);
    }
    const values = out.get(key) ?? [];
    values.push(value);
    out.set(key, values);
  }
  return out;
}

function unique(p: Map<string, string[]>, key: string): string | undefined {
  const values = p.get(key);
  if (values && values.length !== 1) invalid();
  return values?.[0];
}

function isModelPart(headers: Uint8Array): boolean {
  let disposition: string | undefined;
  let contentType: string | undefined;
  let transfer = false;
  for (const line of decoder.decode(headers).split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon < 1) invalid();
    const key = line.slice(0, colon).toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (/[^a-z0-9-]/u.test(key)) invalid();
    if (key === "content-disposition") {
      if (disposition !== undefined) invalid();
      disposition = value;
    } else if (key === "content-type") {
      if (contentType !== undefined) invalid();
      contentType = value;
    } else if (key === "content-transfer-encoding") transfer = true;
  }
  if (disposition === undefined) invalid();
  const end = disposition.indexOf(";");
  if (end < 0 || disposition.slice(0, end).trim().toLowerCase() !== "form-data") invalid();
  const p = params(disposition.slice(end));
  const name = unique(p, "name");
  if (name === undefined || unique(p, "name*") !== undefined) invalid();
  if (name !== "model") return false;
  if (unique(p, "filename") !== undefined || unique(p, "filename*") !== undefined || transfer
    || (contentType !== undefined && contentType.split(";", 1)[0].trim().toLowerCase() !== "text/plain")) invalid();
  return true;
}

function startsAt(body: Uint8Array, needle: Uint8Array, at: number): boolean {
  return at + needle.length <= body.length && needle.every((b, i) => body[at + i] === b);
}

function find(body: Uint8Array, needle: Uint8Array, at: number, end = body.length): number {
  for (let i = body.indexOf(needle[0], at); i !== -1 && i + needle.length <= end; i = body.indexOf(needle[0], i + 1)) {
    if (startsAt(body, needle, i)) return i;
  }
  return -1;
}

function multipartModel(body: Uint8Array, contentType: string): string | undefined {
  if (/[\x00-\x08\x0a-\x1f\x7f]/u.test(contentType)) invalid();
  const semi = contentType.indexOf(";");
  if (semi < 0) invalid();
  const boundary = unique(params(contentType.slice(semi)), "boundary");
  if (!boundary || boundary.length > 70 || boundary.endsWith(" ") || /[^A-Za-z0-9'()+_,.\/:=? -]/u.test(boundary)) invalid();
  const marker = encoder.encode(`\r\n--${boundary}`);
  const headerEnd = encoder.encode("\r\n\r\n");
  function tail(at: number): { next: number; closing: boolean } | undefined {
    const closing = body[at] === 45 && body[at + 1] === 45;
    if (closing) at += 2;
    while (body[at] === 32 || body[at] === 9) at++;
    if (body[at] === 13 && body[at + 1] === 10) return { next: at + 2, closing };
    if (closing && at === body.length) return { next: at, closing };
    return undefined;
  }
  function nextDelimiter(at: number): { start: number; next: number; closing: boolean } {
    for (let i = find(body, marker, at); i !== -1; i = find(body, marker, i + 1)) {
      const parsed = tail(i + marker.length);
      if (parsed) return { start: i, ...parsed };
    }
    return invalid();
  }
  let delimiter = startsAt(body, marker.subarray(2), 0) ? tail(marker.length - 2) : nextDelimiter(0);
  if (!delimiter) invalid();
  let model: string | undefined;
  for (let n = 0; !delimiter.closing; n++) {
    if (n >= 1024) invalid();
    const at = delimiter.next;
    const end = find(body, headerEnd, at, Math.min(body.length, at + 16 * 1024 + 4));
    if (end < 0) invalid();
    const payload = end + 4;
    const next = nextDelimiter(payload);
    if (isModelPart(body.subarray(at, end))) {
      if (model !== undefined || next.start - payload > 64 * 1024) invalid();
      model = decoder.decode(body.subarray(payload, next.start));
      if (/\p{Cc}/u.test(model)) invalid();
    }
    delimiter = next;
  }
  return model?.trim() ? model : undefined;
}

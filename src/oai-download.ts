// Content-range helpers for buffered OAI tunnel replies (no Content-Range header).
export const OAI_CONTENT_WINDOW = 8 * 1024 * 1024;

export type OaiDownloadFamily = "3d" | "videos" | "music";
export interface OaiByteRange { start: number; end: number }
export interface OaiContentPath {
  family: OaiDownloadFamily;
  id: string;
  variant?: string;
  range?: OaiByteRange;
}
export interface OaiDownloadResponse { status: number; contentType: string; body: Uint8Array }
export type OaiFetchWindow = (start: number, end: number) => Promise<OaiDownloadResponse>;
export interface OaiDownloadOptions {
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  /** Rejected fetchWindow promises represent network/relay failures by default.
   * A transport that also throws terminal errors can exclude them here. */
  isRetryableError?: (error: unknown) => boolean;
}

export class OaiDownloadError extends Error {
  constructor(message: string, readonly response?: OaiDownloadResponse, options?: ErrorOptions) {
    super(message, options);
    this.name = "OaiDownloadError";
  }
  get status(): number | undefined { return this.response?.status; }
}

function rejected(): never { throw new OaiDownloadError("request_rejected"); }

export function validateOaiRange(start: number, end: number): OaiByteRange {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start ||
      end - start >= OAI_CONTENT_WINDOW) rejected();
  return { start, end };
}

export function parseOaiRange(value: string): OaiByteRange {
  const parts = value.split("-");
  if (parts.length !== 2 || parts.some(p => !p || /[^0-9]/.test(p))) rejected();
  // Rust accepts u64; JS cannot safely represent all such offsets.
  return validateOaiRange(Number(parts[0]), Number(parts[1]));
}

export function validateOaiVariant(variant: string): string {
  if (variant.length === 0 || variant.length > 32 || /[^a-z0-9_]/.test(variant)) rejected();
  return variant;
}

function bareContentPath(family: OaiDownloadFamily, id: string): string {
  if (family === "3d") {
    if (id.length !== 38 || !id.startsWith("gen3d_") || /[^0-9a-f]/.test(id.slice(6))) rejected();
    return `/3d/generations/${id}/content`;
  }
  if ((family !== "videos" && family !== "music") || !id || id.length > 128 || /[^A-Za-z0-9_-]/.test(id)) rejected();
  return `/${family}/${id}/content`;
}

export function buildOaiContentPath(family: OaiDownloadFamily, id: string, options: { variant?: string; range?: OaiByteRange } = {}): string {
  const path = bareContentPath(family, id);
  const query: string[] = [];
  if (options.variant !== undefined) {
    if (family === "3d") rejected();
    query.push(`variant=${validateOaiVariant(options.variant)}`);
  }
  if (options.range !== undefined) {
    const { start, end } = validateOaiRange(options.range.start, options.range.end);
    query.push(`range=${start}-${end}`);
  }
  return query.length ? `${path}?${query.join("&")}` : path;
}

/** Only the three content routes accept range; variant is a token, not a URL-decoded value. */
export function parseOaiContentPath(path: string): OaiContentPath {
  const question = path.indexOf("?");
  const bare = question === -1 ? path : path.slice(0, question);
  const parts = bare.split("/");
  let family: OaiDownloadFamily;
  let id: string;
  if (parts.length === 5 && parts[0] === "" && parts[1] === "3d" && parts[2] === "generations" && parts[4] === "content") {
    family = "3d"; id = parts[3];
  } else if (parts.length === 4 && parts[0] === "" && (parts[1] === "videos" || parts[1] === "music") && parts[3] === "content") {
    family = parts[1]; id = parts[2];
  } else rejected();
  bareContentPath(family, id);
  const result: OaiContentPath = { family, id };
  if (question === -1) return result;
  for (const pair of path.slice(question + 1).split("&")) {
    if (pair.startsWith("variant=") && family !== "3d" && result.variant === undefined) {
      result.variant = validateOaiVariant(pair.slice(8));
    } else if (pair.startsWith("range=") && result.range === undefined) {
      result.range = parseOaiRange(pair.slice(6));
    } else rejected();
  }
  return result;
}

/** Like mistl split_range: remove the range but preserve a media variant.
 * Non-content paths without queries and the separate motion/clips query are
 * passed through. Download callers should use parseOaiContentPath instead.
 */
export function splitOaiRange(path: string): { path: string; range?: OaiByteRange } {
  if (!path.includes("?") || path.split("?", 1)[0] === "/motion/clips") return { path };
  const parsed = parseOaiContentPath(path);
  return { path: buildOaiContentPath(parsed.family, parsed.id, { variant: parsed.variant }), range: parsed.range };
}

export function oaiWindowPath(path: string, start: number, end: number): string {
  const parsed = parseOaiContentPath(path);
  if (parsed.range !== undefined) rejected();
  return buildOaiContentPath(parsed.family, parsed.id, { variant: parsed.variant, range: validateOaiRange(start, end) });
}

/** Lazy plan; totalBytes must be known and safely representable. */
export function* planOaiDownload(totalBytes: number): IterableIterator<OaiByteRange> {
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) rejected();
  for (let start = 0; start < totalBytes;) {
    const length = Math.min(OAI_CONTENT_WINDOW, totalBytes - start);
    yield { start, end: start + length - 1 };
    start += length;
  }
}

type WindowDecision = { body: Uint8Array; done: boolean } | { retry: OaiDownloadError };
/** Stop a caller's wait without cancelling the underlying shared operation. */
export function abortableOaiWait<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (settled) return false;
      settled = true;
      signal.removeEventListener("abort", abort);
      return true;
    };
    const abort = () => { if (cleanup()) reject(signal.reason); };
    promise.then(value => { if (cleanup()) resolve(value); }, error => { if (cleanup()) reject(error); });
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export function oaiSleep(ms: number, signal?: AbortSignal, sleep?: (ms: number) => Promise<void>): Promise<void> {
  signal?.throwIfAborted();
  if (sleep) return abortableOaiWait(sleep(ms), signal);
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
    const abort = () => { cleanup(); reject(signal?.reason); };
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function requestWindow(fetchWindow: OaiFetchWindow, start: number, end: number,
  validate: (r: OaiDownloadResponse) => WindowDecision, options: OaiDownloadOptions): Promise<{ body: Uint8Array; done: boolean }> {
  validateOaiRange(start, end);
  for (let attempt = 1; ; attempt++) {
    options.signal?.throwIfAborted();
    let error: OaiDownloadError | undefined;
    let response: OaiDownloadResponse | undefined;
    try { response = await abortableOaiWait(fetchWindow(start, end), options.signal); }
    catch (cause) {
      options.signal?.throwIfAborted();
      if (options.isRetryableError && !options.isRetryableError(cause)) throw cause;
      error = new OaiDownloadError("Content window relay failed", undefined, { cause });
    }
    options.signal?.throwIfAborted();
    if (response !== undefined) {
      if (response.status >= 500 && response.status < 600) {
        error = new OaiDownloadError(`Content window returned HTTP ${response.status}`, response);
      } else {
        const result = validate(response); // terminal validation failures are never retried
        if (!("retry" in result)) return result;
        error = result.retry;
      }
    }
    if (attempt === 3) throw error ?? new OaiDownloadError("Content window relay failed");
    await oaiSleep(attempt * 1000, options.signal, options.sleep);
  }
}

const invalidStatus = (r: OaiDownloadResponse): OaiDownloadError => new OaiDownloadError(`Invalid content window status: HTTP ${r.status}`, r);
const invalidLength = (r: OaiDownloadResponse, expected: number): OaiDownloadError =>
  new OaiDownloadError(`Invalid content window length: expected ${expected}, received ${r.body.length}`, r);

/** Known-length 3D content; each window must match exactly before being yielded. */
export async function* downloadOai3d(totalBytes: number, fetchWindow: OaiFetchWindow, options: OaiDownloadOptions = {}): AsyncIterableIterator<Uint8Array> {
  options.signal?.throwIfAborted();
  for (const { start, end } of planOaiDownload(totalBytes)) {
    const result = await requestWindow(fetchWindow, start, end, r => {
      if (r.status !== 206 && r.status !== 200) throw invalidStatus(r);
      const expected = end - start + 1;
      // mistl retries an exact-length mismatch (including an oversized 3D window).
      if (r.body.length !== expected) return { retry: invalidLength(r, expected) };
      if (r.status === 200 && (start !== 0 || end !== totalBytes - 1)) throw invalidStatus(r);
      return { body: r.body, done: end === totalBytes - 1 };
    }, options);
    options.signal?.throwIfAborted();
    yield result.body;
    options.signal?.throwIfAborted();
  }
}

/** Unknown-length video/music: short 206 or 416 ends the stream; a first
 * 200 is the entire content. A later 200 or oversized 206 is terminal.
 */
export async function* downloadOaiMedia(fetchWindow: OaiFetchWindow, options: OaiDownloadOptions = {}): AsyncIterableIterator<Uint8Array> {
  // mistl develop src/ai/api_server.rs:185-214 (JobContent::open): the first
  // window is fetched once, never retried; a non-200/206 reply (404, 409, 416,
  // 5xx...) is the upstream's answer and surfaces as-is on the error.
  options.signal?.throwIfAborted();
  validateOaiRange(0, OAI_CONTENT_WINDOW - 1);
  let first: OaiDownloadResponse;
  try { first = await abortableOaiWait(fetchWindow(0, OAI_CONTENT_WINDOW - 1), options.signal); }
  catch (cause) {
    options.signal?.throwIfAborted();
    if (options.isRetryableError && !options.isRetryableError(cause)) throw cause;
    throw new OaiDownloadError("Content window relay failed", undefined, { cause });
  }
  options.signal?.throwIfAborted();
  if (first.status !== 200 && first.status !== 206) throw invalidStatus(first);
  if (first.status === 206 && first.body.length > OAI_CONTENT_WINDOW) throw invalidLength(first, OAI_CONTENT_WINDOW);
  if (first.body.length > 0) yield first.body;
  options.signal?.throwIfAborted();
  if (first.status === 200 || first.body.length < OAI_CONTENT_WINDOW) return;
  let start = first.body.length;
  for (;;) {
    const end = start + OAI_CONTENT_WINDOW - 1;
    const result = await requestWindow(fetchWindow, start, end, r => {
      // Later windows: api_server.rs:234-242 — 416 is EOF, anything else but 206 is terminal.
      if (r.status === 416) return { body: new Uint8Array(0), done: true };
      if (r.status !== 206) throw invalidStatus(r);
      if (r.body.length > OAI_CONTENT_WINDOW) throw invalidLength(r, OAI_CONTENT_WINDOW);
      return { body: r.body, done: r.body.length < OAI_CONTENT_WINDOW };
    }, options);
    options.signal?.throwIfAborted();
    if (result.body.length > 0) yield result.body;
    options.signal?.throwIfAborted();
    if (result.done) return;
    start += result.body.length;
  }
}

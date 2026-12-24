// Room-scoped OpenAI-compatible HTTP relay over native v1 oai_* messages.
import { MistaiError, isAuthorizationError } from "./errors.js";
import { base64ToBytesStrict, bytesToBase64Large } from "./base64.js";
import { randomId } from "./id.js";
import { DiscoveryRetry } from "./discovery-retry.js";
import { Network, type MistNodeLike, type PeerAuthOptions } from "./node.js";
import { helloServices, type OaiErrorMsg, type OaiResponseMsg, type ProtocolMessage } from "./protocol.js";
import {
  createOaiRequestChunks, createOaiResponseChunks, OaiChunkAssembler, OaiChunkError,
  MAX_OAI_BYTES, normalizeOaiRequestMetadata, type OaiRequestMetadata, type OaiMethod,
} from "./oai-chunks.js";
import {
  resolveOaiEndpoint, extractOaiModel, oaiRequestMaxBytes, oaiDeadlineMs, oaiUpstreamPath,
  oaiJobFamilyPath, validOaiJobId, type OaiEndpointPolicy, type OaiEndpointError, type OaiJobFamily,
} from "./oai-endpoints.js";
import { routeOaiProviders, type OaiRoutingPeer, type OaiRoutingCandidate, type OaiRoutingError } from "./oai-routing.js";
import { OaiJobPinStore, OaiJobBindingStore, relativizeOai3dJobUrls, extractOaiJobId, type JobHandle } from "./oai-jobs.js";
import { isMultipart, parseMultipart, rewriteMultipartModel, legacyMultipartJson, OaiMultipartError } from "./oai-multipart.js";
import { buildOaiContentPath, oaiWindowPath, downloadOai3d, downloadOaiMedia, abortableOaiWait, oaiSleep, type OaiDownloadOptions } from "./oai-download.js";
import {
  createOaiStreamReceiver, encodeOaiStream, isOaiStreamRequest, isOaiSseContentType,
  shouldOptInOaiStream, OAI_STREAM_CONTENT_TYPE, OaiStreamError,
} from "./oai-stream.js";
import { createVoiceInferenceLimiter, type VoiceInferenceLimiter } from "./voice-provider.js";
import type { ProviderUsageRecord } from "./provider.js";
import { isAuthenticatedPeer, senderAccount, type MessageSender } from "./session/peer.js";
import { parseSse } from "./sse.js";
import { sendChatWithCompat } from "./provider-compat.js";

export { OAI_CHUNK_SIZE, MAX_OAI_BASE64_CHARS } from "./oai-chunks.js";
export type { JobHandle } from "./oai-jobs.js";
export const OAI_REQUEST_TIMEOUT_MS = 120_000;
export const OAI_PROVIDER_WAIT_TIMEOUT_MS = 10_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true });
const disconnected = () => new MistaiError("PROVIDER_DISCONNECTED", "Connection to the provider was lost.");
const timedOut = () => new MistaiError("REQUEST_TIMEOUT", "OAI tunnel request timed out.");
const asObject = (body: unknown): Record<string, unknown> | undefined =>
  body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
const encodeJson = (body: unknown): Uint8Array<ArrayBuffer> => encoder.encode(JSON.stringify(body));
const jsonReply = (status: number, body: unknown): OaiBinaryResponse => ({ status, contentType: "application/json", body: encodeJson(body) });
const httpError = (status: number, code: string, message = code): OaiBinaryResponse =>
  jsonReply(status, { error: { message, code } });
const notFound = () => httpError(404, "not_found", "Job not found");
const missingModel = () => httpError(400, "missing_required_parameter", "model is required");
const tooLarge = () => httpError(502, "response_too_large", "Upstream response exceeds the tunnel limit");
function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** The input has already passed JSON.parse and is a top-level object. Keep
 * untouched members' raw JSON (including large integer lexemes and key order).
 * Collapse repeated rewritten fields so the resolved model is unambiguous. */
function rewriteJsonFields(text: string, fields: ReadonlyMap<string, unknown>, remove: ReadonlySet<string> = new Set()): string {
  if (!fields.size && !remove.size) return text;
  let at = 0;
  const skipSpace = () => { while (/\s/.test(text[at] ?? "")) at++; };
  const skipString = () => {
    at++; // opening quote
    while (text[at] !== '"') { if (text[at] === "\\") at++; at++; }
    at++;
  };
  skipSpace(); at++; skipSpace();
  const seen = new Set<string>();
  const members: string[] = [];
  while (text[at] !== "}") {
    const keyStart = at;
    skipString();
    const key: string = JSON.parse(text.slice(keyStart, at));
    skipSpace(); at++; skipSpace();
    const valueStart = at;
    let depth = 0;
    while (at < text.length) {
      const ch = text[at];
      if (ch === '"') { skipString(); continue; }
      if (depth === 0 && (ch === "," || ch === "}")) break;
      if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") depth--;
      at++;
    }
    if (remove.has(key)) { /* Explicitly omit the field. */ }
    else if (!fields.has(key)) members.push(JSON.stringify(key) + ":" + text.slice(valueStart, at).trimEnd());
    else if (!seen.has(key)) {
      members.push(JSON.stringify(key) + ":" + JSON.stringify(fields.get(key)));
      seen.add(key);
    }
    if (text[at] === ",") { at++; skipSpace(); }
  }
  for (const [key, value] of fields) if (!seen.has(key) && !remove.has(key)) members.push(JSON.stringify(key) + ":" + JSON.stringify(value));
  return "{" + members.join(",") + "}";
}

export interface OaiTunnelClientOptions {
  createNode: (nodeId: string) => MistNodeLike;
  nodeId?: string;
  nodeIdStorageKey: string;
  /** Optional DID authentication and signed capabilities, as in ConsumerClient. */
  peerAuth?: PeerAuthOptions;
  /** Maximum time to wait for a matching provider announcement. */
  providerWaitTimeoutMs?: number;
  /** Override the endpoint-specific completion deadline (defaults to policy). */
  requestTimeoutMs?: number;
}

export interface OaiTunnelRequestInit {
  path: string;
  method?: OaiMethod;
  contentType?: string;
  body?: string;
  /** Optional routing hint; must agree with the model in the actual request. */
  model?: string;
  /** Select a particular eligible peer. Job follow-ups still require their pin. */
  providerId?: string;
  /** Reject the legacy unknown-model fallback when an explicit model is requested. */
  strictModel?: boolean;
  /** Stop this call locally without disconnecting other callers or deleting a job. */
  signal?: AbortSignal;
}
export interface OaiBinaryRequestInit extends Omit<OaiTunnelRequestInit, "body"> {
  body?: string | Uint8Array;
}
// Local synthetic replies and aggregated lists need not have a single provider.
export interface OaiTunnelResponse { status: number; contentType: string; body: string; providerId?: string }
export interface OaiBinaryResponse { status: number; contentType: string; body: Uint8Array; providerId?: string }
export interface OaiStreamResponse { status: number; contentType: string; body: ReadableStream<Uint8Array>; providerId?: string }

/** The shared error-code union does not yet include MODEL_NOT_FOUND. */
export class OaiModelNotFoundError extends Error {
  readonly code = "MODEL_NOT_FOUND";
  constructor(readonly model?: string) {
    super(model ? "No provider shares model " + model + "." : "No provider shares the requested model.");
    this.name = "OaiModelNotFoundError";
  }
}

function endpointError(code: OaiEndpointError): MistaiError {
  const mapped = code === "MISSING_REQUIRED_PARAMETER" || code === "NOT_FOUND" ? "REQUEST_REJECTED" : code;
  return new MistaiError(mapped, code.toLowerCase(), { code: code.toLowerCase() });
}
function routingError(code: OaiRoutingError, model?: string): Error {
  if (code === "MODEL_NOT_FOUND") return new OaiModelNotFoundError(model);
  if (code === "PROVIDER_NOT_FOUND") return new MistaiError(code, "No provider found on the LLM Network.");
  return new MistaiError(code === "MISSING_REQUIRED_PARAMETER" ? "REQUEST_REJECTED" : code,
    code.toLowerCase(), { routingCode: code });
}
function localRequestError(error: unknown): Error {
  if (error instanceof OaiChunkError || error instanceof OaiMultipartError)
    return new MistaiError(error.code === "request_too_large" ? "REQUEST_TOO_LARGE" : "REQUEST_REJECTED", error.message);
  return error instanceof MistaiError || error instanceof OaiModelNotFoundError ? error :
    new MistaiError("REQUEST_REJECTED", messageOf(error, "Invalid OAI request"));
}

interface PreparedRequest {
  policy: OaiEndpointPolicy;
  meta: OaiRequestMetadata;
  body: Uint8Array;
  model?: string;
  providerId?: string;
  strictModel?: boolean;
  signal?: AbortSignal;
}
type Preparation = { request: PreparedRequest } | { response: OaiBinaryResponse };
function prepareRequest(req: OaiBinaryRequestInit): Preparation {
  try {
    const meta = normalizeOaiRequestMetadata(req);
    const policy = resolveOaiEndpoint(meta.method, meta.path);
    if (!policy.allowed) {
      if (policy.code === "NOT_FOUND") return { response: notFound() };
      if (policy.code === "MISSING_REQUIRED_PARAMETER") return { response: missingModel() };
      throw endpointError(policy.code);
    }
    const input = meta.method !== "POST" ? new Uint8Array(0) :
      typeof req.body === "string" ? encoder.encode(req.body) : req.body ?? encoder.encode("{}");
    if (input.length > MAX_OAI_BYTES) throw new MistaiError("REQUEST_TOO_LARGE", "Request exceeded the tunnel limit.");
    // Snapshot caller-owned bytes before asynchronous provider discovery.
    const body = input === req.body ? new Uint8Array(input) : input;
    const model = extractOaiModel(policy, body, meta.contentType);
    if (!model.ok) {
      if (model.code === "MISSING_REQUIRED_PARAMETER") return { response: missingModel() };
      throw endpointError(model.code);
    }
    if (body.length > oaiRequestMaxBytes(policy, meta.contentType, "direct-tunnel"))
      throw new MistaiError("REQUEST_TOO_LARGE", "Request exceeded the maximum allowed size.");
    if (model.model !== undefined && req.model !== undefined && model.model !== req.model)
      throw new MistaiError("REQUEST_REJECTED", "Routing model differs from the request model.");
    if ((policy.family === "responses" || policy.family === "completions") && model.model === "network-auto")
      return { response: missingModel() };
    return { request: { policy, meta, body, model: model.model ?? req.model, providerId: req.providerId,
      strictModel: req.strictModel, signal: req.signal } };
  } catch (error) { throw localRequestError(error); }
}

interface ProviderWaiter { check(): void; reject(error: unknown): void }
interface ClientSession {
  roomId: string;
  network: Network;
  providers: Map<string, OaiRoutingPeer>;
  /** Providers that announced themselves in their own peer session. */
  authenticated: Set<string>;
  waiters: Set<ProviderWaiter>;
  discovery: DiscoveryRetry;
  discoveryTimers: Map<string, ReturnType<typeof setTimeout>>;
  closed: boolean;
  rejectJoin?: (error: Error) => void;
}
interface PendingClientRequest {
  session: ClientSession;
  providerId: string;
  push(msg: OaiResponseMsg): void;
  reject(error: unknown): void;
}

export interface OaiDownloadJobOptions extends OaiDownloadOptions {
  variant?: string;
  /** If absent for 3D, retrieve the known byte length from the pinned status. */
  totalBytes?: number;
  /** MIME type of a successful content reply. */
  onContentType?: (contentType: string) => void;
}

/** Defaults match mistl media.rs; range windows use OAI_CONTENT_WINDOW. */
export const OAI_MEDIA_POLL_INTERVAL_MS = 5_000;
export const OAI_MEDIA_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const OAI_MEDIA_TIMEOUT_MS = 3 * 60 * 60 * 1000;
export interface OaiMediaProgress {
  job: JobHandle;
  stage: "polling" | "downloading" | "completed";
  status: Record<string, unknown>;
  progress?: number;
  bytesReceived: number;
}
export interface OaiMediaRequestOptions extends OaiDownloadOptions {
  providerId?: string;
  /** Defaults to true for high-level media jobs. */
  strictModel?: boolean;
  pollIntervalMs?: number;
  maxBytes?: number;
  timeoutMs?: number;
  variant?: string;
  /** Called as soon as a job is created (including its pinned handle). */
  onProgress?: (progress: OaiMediaProgress) => void;
}
export interface OaiMediaResult {
  job: JobHandle;
  providerId: string;
  status: Record<string, unknown>;
  body: Uint8Array;
  contentType: string;
}

function mediaStatus(response: OaiBinaryResponse): Record<string, unknown> {
  let body: Record<string, unknown> | undefined;
  try { body = asObject(JSON.parse(strictDecoder.decode(response.body))); } catch { /* handled below */ }
  if (response.status < 200 || response.status >= 300) {
    const message = asObject(body?.error)?.message;
    throw new MistaiError("UPSTREAM_HTTP_ERROR", typeof message === "string" ? message : `Provider returned HTTP ${response.status}`, { status: response.status });
  }
  if (!body) throw new MistaiError("UPSTREAM_BAD_RESPONSE", "Invalid media job response");
  return body;
}

export class OaiTunnelClient {
  private session: ClientSession | null = null;
  private joining: { roomId: string; promise: Promise<ClientSession> } | null = null;
  private joiningSession: ClientSession | null = null;
  private readonly pending = new Map<string, PendingClientRequest>();
  private readonly pins = new OaiJobPinStore();

  constructor(private readonly options: OaiTunnelClientOptions) {}

  async request(roomId: string, req: OaiTunnelRequestInit): Promise<OaiTunnelResponse> {
    const response = await this.requestBytes(roomId, req);
    return { ...response, body: decoder.decode(response.body) };
  }

  /** Buffered v1 transfer, retaining HTTP status, MIME type and exact bytes. */
  async requestBytes(roomId: string, req: OaiBinaryRequestInit): Promise<OaiBinaryResponse> {
    req.signal?.throwIfAborted();
    roomId = this.roomId(roomId);
    const prepared = prepareRequest(req);
    if ("response" in prepared) return prepared.response;
    const request = prepared.request;
    const { policy } = request;
    // Buffered callers never negotiate incremental encoding.
    if (request.meta.contentType === OAI_STREAM_CONTENT_TYPE) request.meta.contentType = "application/json";
    if (policy.jobFamily && policy.jobOperation) {
      if (policy.jobOperation === "list") return this.listPinned(roomId, request, policy.jobFamily);
      const pin = this.pins.lookup(roomId, policy.jobFamily, policy.jobId!);
      if (!pin.ok || (req.providerId !== undefined && req.providerId !== pin.value.providerId)) return notFound();
      const session = await abortableOaiWait(this.ensureSession(roomId), req.signal);
      await this.waitForPinned(session, pin.value.providerId, req.signal);
      const response = await this.sendBuffered(session, pin.value.providerId, request);
      this.pins.forgetAfterResponse(roomId, policy.jobFamily, policy.jobId!, policy.method, response.status);
      if (response.status === 404 || (policy.method === "DELETE" && response.status >= 200 && response.status < 300))
        this.pins.forget(roomId, policy.jobFamily, policy.jobId!);
      return response;
    }
    const session = await abortableOaiWait(this.ensureSession(roomId), req.signal);
    const candidate = await this.waitForCandidate(session, request, false);
    const outgoing = this.forCandidate(request, candidate);
    const result = await this.sendBuffered(session, candidate.peer.nodeId, outgoing);
    if (policy.createsJob && policy.jobFamily)
      this.pins.rememberCreation(roomId, policy.jobFamily, result, candidate.peer.nodeId);
    return result;
  }

  /** Explicit opt-in to streaming; an old oai-only peer is never sent the marker. */
  async requestStream(roomId: string, req: OaiBinaryRequestInit): Promise<OaiStreamResponse> {
    req.signal?.throwIfAborted();
    roomId = this.roomId(roomId);
    const prepared = prepareRequest(req);
    if ("response" in prepared) {
      const { body, ...meta } = prepared.response;
      return { ...meta, body: new ReadableStream({ start(c) { c.enqueue(body); c.close(); } }) };
    }
    const request = prepared.request;
    const streamReq = { ...request.meta, body: request.body, services: [request.policy.requiredService] };
    if (!shouldOptInOaiStream(streamReq))
      throw new MistaiError("REQUEST_REJECTED", "Streaming requires stream:true on a supported JSON endpoint.");
    request.meta.contentType = OAI_STREAM_CONTENT_TYPE;
    const session = await abortableOaiWait(this.ensureSession(roomId), req.signal);
    const candidate = await this.waitForCandidate(session, request, true);
    req.signal?.throwIfAborted();
    const id = randomId();
    const chunks = createOaiRequestChunks(id, request.body, request.meta);
    const receiver = createOaiStreamReceiver({ id, mapError: error => error instanceof OaiStreamError
      ? error.code === "timeout" ? timedOut() : new MistaiError("UPSTREAM_BAD_RESPONSE", error.message)
      : error });
    const entry: PendingClientRequest = { session, providerId: candidate.peer.nodeId,
      push: msg => receiver.push(msg), reject: error => receiver.abort(error) };
    const timer = this.options.requestTimeoutMs === undefined ? undefined :
      setTimeout(() => receiver.abort(timedOut()), this.options.requestTimeoutMs);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (timer !== undefined) clearTimeout(timer);
      this.pending.delete(id);
      req.signal?.removeEventListener("abort", abort);
    };
    const abort = () => { finish(); receiver.abort(req.signal?.reason); };
    void receiver.completion.then(finish, finish);
    this.pending.set(id, entry);
    req.signal?.addEventListener("abort", abort, { once: true });
    try { this.transmit(session, entry.providerId, chunks); }
    catch (error) { entry.reject(localRequestError(error)); }
    return { ...await receiver.metadata, body: receiver.stream, providerId: entry.providerId };
  }

  generateImage(roomId: string, body: Record<string, unknown>, providerId?: string): Promise<OaiBinaryResponse> {
    return this.requestBytes(roomId, { path: "/images/generations", body: JSON.stringify(body), providerId });
  }

  async createMediaJob(roomId: string, family: OaiJobFamily, req: Omit<OaiBinaryRequestInit, "path" | "method">):
    Promise<{ response: OaiBinaryResponse; job?: JobHandle }> {
    const response = await this.requestBytes(roomId, { ...req, path: oaiJobFamilyPath(family), method: "POST" });
    const id = extractOaiJobId(family, response);
    const pin = id === undefined ? undefined : this.pins.lookup(roomId.trim(), family, id);
    return { response, job: pin?.ok && pin.value.providerId === response.providerId ? pin.value : undefined };
  }

  /** Create, poll and download a music/video job, always using its original provider.
   * Abort stops local work only. To cancel the remote job explicitly, call
   * deleteJob with the handle provided by onProgress (using a fresh signal).
   * No automatic POST retry or DELETE is performed. */
  async requestMedia(roomId: string, family: "music" | "videos", body: Record<string, unknown>, options: OaiMediaRequestOptions = {}): Promise<OaiMediaResult> {
    options.signal?.throwIfAborted();
    const pollInterval = options.pollIntervalMs ?? OAI_MEDIA_POLL_INTERVAL_MS;
    const maxBytes = options.maxBytes ?? OAI_MEDIA_MAX_BYTES;
    const timeout = options.timeoutMs ?? OAI_MEDIA_TIMEOUT_MS;
    if (!Number.isSafeInteger(pollInterval) || pollInterval < 0 || pollInterval > 0x7fffffff ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > OAI_MEDIA_MAX_BYTES ||
        !Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 0x7fffffff)
      throw new RangeError("Invalid media job limits");
    const controller = new AbortController();
    const signal = controller.signal;
    const abort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort(timedOut()), timeout);
    const parts: Uint8Array[] = [];
    try {
      const created = await this.createMediaJob(roomId, family, {
        body: JSON.stringify(body), providerId: options.providerId, strictModel: options.strictModel ?? true, signal,
      });
      let status = mediaStatus(created.response);
      const job = created.job;
      if (!job) throw new MistaiError("UPSTREAM_BAD_RESPONSE", "Invalid media job ID");
      let bytesReceived = 0;
      const report = (stage: OaiMediaProgress["stage"]) => {
        options.onProgress?.({ job: { ...job }, stage, status: { ...status },
          progress: typeof status.progress === "number" && Number.isFinite(status.progress) ? status.progress : undefined, bytesReceived });
        signal.throwIfAborted();
      };
      for (;;) {
        report("polling");
        if (status.status === "completed") break;
        if (status.status === "failed" || status.status === "cancelled" || status.status === "canceled") {
          const message = asObject(status.error)?.message;
          throw new MistaiError("UPSTREAM_REQUEST_FAILED", typeof message === "string" ? message : `Media job ${status.status}`);
        }
        if (status.status !== "queued" && status.status !== "in_progress")
          throw new MistaiError("UPSTREAM_BAD_RESPONSE", "Invalid media job status");
        await oaiSleep(pollInterval, signal, options.sleep);
        status = mediaStatus(await this.getJob(job, { signal }));
      }
      report("downloading");
      let contentType = "application/octet-stream";
      for await (const chunk of this.downloadJob(job, { ...options, signal, onContentType: value => { contentType = value; } })) {
        if (chunk.length > maxBytes - bytesReceived)
          throw new MistaiError("REQUEST_TOO_LARGE", "Media content exceeds the configured size limit");
        parts.push(chunk);
        bytesReceived += chunk.length;
        report("downloading");
      }
      signal.throwIfAborted();
      const result = new Uint8Array(bytesReceived);
      let offset = 0;
      for (const part of parts) { result.set(part, offset); offset += part.length; }
      report("completed");
      return { job, providerId: job.providerId, status, body: result, contentType };
    } finally {
      parts.length = 0;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
    }
  }

  requestMusic(roomId: string, body: Record<string, unknown>, options?: OaiMediaRequestOptions): Promise<OaiMediaResult> {
    return this.requestMedia(roomId, "music", body, options);
  }

  requestVideo(roomId: string, body: Record<string, unknown>, options?: OaiMediaRequestOptions): Promise<OaiMediaResult> {
    return this.requestMedia(roomId, "videos", body, options);
  }

  getJob(handle: JobHandle, options: { signal?: AbortSignal } = {}): Promise<OaiBinaryResponse> { return this.jobRequest(handle, "GET", options.signal); }
  deleteJob(handle: JobHandle, options: { signal?: AbortSignal } = {}): Promise<OaiBinaryResponse> { return this.jobRequest(handle, "DELETE", options.signal); }
  listJobs(roomId: string, family: OaiJobFamily, options: { signal?: AbortSignal } = {}): Promise<OaiBinaryResponse> {
    return this.requestBytes(roomId, { path: oaiJobFamilyPath(family), method: "GET", signal: options.signal });
  }
  private async jobRequest(handle: JobHandle, method: OaiMethod, signal?: AbortSignal): Promise<OaiBinaryResponse> {
    signal?.throwIfAborted();
    if (!validOaiJobId(handle.family, handle.id)) return notFound();
    return this.requestBytes(handle.roomId, {
      path: oaiJobFamilyPath(handle.family) + "/" + handle.id, method, providerId: handle.providerId, signal,
    });
  }

  async *downloadJob(handle: JobHandle, options: OaiDownloadJobOptions = {}): AsyncIterableIterator<Uint8Array> {
    options.signal?.throwIfAborted();
    const pin = this.pins.lookup(handle.roomId.trim(), handle.family, handle.id);
    if (!pin.ok || pin.value.providerId !== handle.providerId) throw new MistaiError("REQUEST_REJECTED", "Job not found", { status: 404 });
    const path = buildOaiContentPath(handle.family, handle.id, { variant: options.variant });
    const fetchWindow = async (start: number, end: number) => {
      const response = await this.requestBytes(handle.roomId, { method: "GET", path: oaiWindowPath(path, start, end), providerId: handle.providerId, signal: options.signal });
      if (response.status === 200 || response.status === 206) options.onContentType?.(response.contentType);
      return response;
    };
    const retryOptions: OaiDownloadOptions = {
      ...options,
      // Retry only read-only windows on transport failure, never remote denials.
      isRetryableError: error => error instanceof MistaiError &&
        (["REQUEST_TIMEOUT", "PROVIDER_DISCONNECTED", "PROVIDER_NOT_FOUND", "JOIN_FAILED"].includes(error.code)
          || error.remoteCode === "upstream_request_failed")
        && (options.isRetryableError?.(error) ?? true),
    };
    if (handle.family === "3d") {
      let bytes = options.totalBytes;
      if (bytes === undefined) {
        const status = await this.getJob(handle, options);
        if (status.status < 200 || status.status >= 300)
          throw new MistaiError("UPSTREAM_HTTP_ERROR", "Could not retrieve 3D job length", { status: status.status });
        let data: unknown;
        try { data = asObject(JSON.parse(strictDecoder.decode(status.body)))?.data; }
        catch { throw new MistaiError("UPSTREAM_BAD_RESPONSE", "3D job status is not valid JSON"); }
        bytes = Array.isArray(data) ? asObject(data[0])?.bytes as number | undefined : undefined;
      }
      if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0)
        throw new MistaiError("UPSTREAM_BAD_RESPONSE", "3D job has no valid byte length");
      yield* downloadOai3d(bytes, fetchWindow, retryOptions);
    } else yield* downloadOaiMedia(fetchWindow, retryOptions);
  }

  disconnect(): void {
    const err = disconnected();
    if (this.session) this.closeSession(this.session, err);
    if (this.joiningSession) this.closeSession(this.joiningSession, err);
    this.session = null;
    this.joining = null;
    this.joiningSession = null;
  }

  private roomId(roomId: string): string {
    const trimmed = roomId.trim();
    if (!trimmed) throw new MistaiError("NO_ROOM_ID", "LLM Network room ID is not set.");
    return trimmed;
  }

  private closeSession(session: ClientSession, error: Error): void {
    if (session.closed) return;
    session.closed = true;
    for (const timer of session.discoveryTimers.values()) clearTimeout(timer);
    session.discoveryTimers.clear();
    session.network.destroy();
    session.rejectJoin?.(error);
    session.rejectJoin = undefined;
    for (const waiter of [...session.waiters]) waiter.reject(error);
    for (const entry of [...this.pending.values()]) if (entry.session === session) entry.reject(error);
  }

  private async ensureSession(roomId: string): Promise<ClientSession> {
    if (this.session?.roomId === roomId) return this.session;
    if (this.joining?.roomId === roomId) return this.joining.promise;
    this.disconnect();
    const session: ClientSession = {
      roomId, network: null as unknown as Network, providers: new Map(), authenticated: new Set(), waiters: new Set(), discoveryTimers: new Map(), closed: false,
      discovery: new DiscoveryRetry(() => { if (!session.closed) session.network.send(null, { v: 1, type: "consumer_hello" }); }),
    };
    const auth = this.options.peerAuth;
    const discover = (peer: string, retry = false) => {
      if (session.closed) return;
      session.network.send(peer, { v: 1, type: "consumer_hello" });
      if (retry) {
        const old = session.discoveryTimers.get(peer);
        if (old !== undefined) clearTimeout(old);
        session.discoveryTimers.set(peer, setTimeout(() => {
          session.discoveryTimers.delete(peer);
          if (!session.closed && session.network.verifiedDid(peer)) discover(peer);
        }, 250));
      }
    };
    // An announcement made in the name of a peer that uses sessions may be
    // somebody else's; ask the peer itself.
    const secured = (peer: string) => {
      if (session.closed) return;
      if (session.network.usesSessions(peer) && !session.authenticated.has(peer)) session.providers.delete(peer);
      discover(peer);
    };
    const network = new Network({
      createNode: this.options.createNode, nodeId: this.options.nodeId, nodeIdStorageKey: this.options.nodeIdStorageKey,
      peerAuth: auth && {
        ...auth,
        onVerifiedChange: change => {
          if (change.did && change.room === roomId) secured(change.node);
          auth.onVerifiedChange?.(change);
        },
        onCapabilitySent: (peer, cap) => {
          discover(peer, true);
          auth.onCapabilitySent?.(peer, cap);
        },
      },
      callbacks: {
        onMessage: (fromId, msg, sender) => {
          if (session.closed) return;
          if (msg.type === "provider_hello") {
            session.authenticated[isAuthenticatedPeer(sender) ? "add" : "delete"](fromId);
            session.providers.set(fromId, { nodeId: fromId, services: helloServices(msg), models: msg.models, modelInfo: msg.modelInfo });
            // Coalesce a batch of hellos before selecting (e.g. a modern
            // multipart peer and a legacy peer both answer a broadcast).
            queueMicrotask(() => { if (!session.closed) for (const waiter of [...session.waiters]) waiter.check(); });
          } else if (msg.type === "oai_response" || msg.type === "oai_error") {
            this.handleTunnelMessage(session, fromId, msg);
          }
        },
        onPeerSecured: secured,
        onSendFailed: peer => {
          for (const entry of [...this.pending.values()])
            if (entry.session === session && entry.providerId === peer) entry.reject(disconnected());
        },
        onPeerConnected: peer => network.send(peer, { v: 1, type: "consumer_hello" }),
        onPeerDisconnected: peer => {
          const timer = session.discoveryTimers.get(peer);
          if (timer !== undefined) clearTimeout(timer);
          session.discoveryTimers.delete(peer);
          session.providers.delete(peer);
          session.authenticated.delete(peer);
          for (const entry of [...this.pending.values()])
            if (entry.session === session && entry.providerId === peer) entry.reject(disconnected());
        },
      },
    });
    session.network = network;
    this.joiningSession = session;
    const canceled = new Promise<never>((_, reject) => { session.rejectJoin = reject; });
    const promise = Promise.race([network.join(roomId), canceled]).then(() => {
      if (session.closed) throw disconnected();
      network.send(null, { v: 1, type: "consumer_hello" });
      if (session.closed) throw disconnected();
      this.session = session;
      return session;
    }).catch(error => {
      this.closeSession(session, disconnected());
      throw error instanceof MistaiError ? error : new MistaiError("JOIN_FAILED", messageOf(error, "Room join failed"));
    }).finally(() => {
      session.rejectJoin = undefined;
      if (this.joiningSession === session) { this.joining = null; this.joiningSession = null; }
    });
    this.joining = { roomId, promise };
    return promise;
  }

  private async waitFor<T>(session: ClientSession, select: () => T | undefined, failure: () => Error, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (session.closed) return Promise.reject(disconnected());
    const found = select();
    if (found !== undefined) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const release = session.discovery.hold();
      const cleanup = () => { clearTimeout(timer); release(); session.waiters.delete(waiter); signal?.removeEventListener("abort", abort); };
      const abort = () => waiter.reject(signal?.reason);
      const waiter: ProviderWaiter = {
        check: () => {
          const next = select();
          if (next !== undefined) { cleanup(); resolve(next); }
        },
        reject: error => { cleanup(); reject(error); },
      };
      const timer = setTimeout(() => waiter.reject(failure()), this.options.providerWaitTimeoutMs ?? OAI_PROVIDER_WAIT_TIMEOUT_MS);
      session.waiters.add(waiter);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  private waitForCandidate(session: ClientSession, req: PreparedRequest, streaming: boolean): Promise<OaiRoutingCandidate> {
    const route = () => routeOaiProviders([...session.providers.values()], req.policy, {
      model: req.model, providerId: req.providerId, contentType: req.meta.contentType, allowLegacyChat: !streaming, strictModel: req.strictModel,
    });
    return this.waitFor(session, () => {
      const result = route();
      return result.ok ? result.candidates[0] : undefined;
    }, () => {
      const result = route();
      return routingError(result.ok ? "PROVIDER_NOT_FOUND" : result.code, req.model);
    }, req.signal);
  }
  private waitForPinned(session: ClientSession, providerId: string, signal?: AbortSignal): Promise<string> {
    return this.waitFor(session, () => session.providers.has(providerId) ? providerId : undefined,
      () => new MistaiError("PROVIDER_NOT_FOUND", "The job's provider is unavailable."), signal);
  }

  private forCandidate(req: PreparedRequest, candidate: OaiRoutingCandidate): PreparedRequest {
    if (candidate.mode !== "legacy-multipart-json") return req;
    try {
      return { ...req, body: legacyMultipartJson(req.meta.path, req.body, req.meta.contentType),
        meta: { ...req.meta, contentType: "application/json" } };
    } catch (error) { throw localRequestError(error); }
  }

  private async listPinned(roomId: string, req: PreparedRequest, family: OaiJobFamily): Promise<OaiBinaryResponse> {
    const providers = this.pins.providersForList(roomId, family).filter(id => req.providerId === undefined || id === req.providerId);
    if (!providers.length) return jsonReply(200, { object: "list", data: [] });
    const session = await abortableOaiWait(this.ensureSession(roomId), req.signal);
    const replies: { providerId: string; status: number; body: Uint8Array }[] = [];
    let retained = 0;
    for (const providerId of providers) {
      let result: OaiBinaryResponse;
      try {
        await this.waitForPinned(session, providerId, req.signal);
        result = await this.sendBuffered(session, providerId, req);
      } catch (error) {
        req.signal?.throwIfAborted();
        if (session.closed || isAuthorizationError(error)) throw error;
        continue; // aggregate other bound providers, not failover of a job
      }
      if (result.status < 200 || result.status >= 300) continue;
      retained += result.body.length;
      if (retained > MAX_OAI_BYTES) return tooLarge();
      replies.push({ ...result, providerId });
    }
    const reply = jsonReply(200, this.pins.mergeLists(roomId, family, replies));
    return reply.body.length <= MAX_OAI_BYTES ? reply : tooLarge();
  }

  private transmit(session: ClientSession, providerId: string, chunks: readonly ProtocolMessage[]): void {
    if (session.closed || !session.providers.has(providerId)) throw disconnected();
    try { for (const msg of chunks) session.network.send(providerId, msg); }
    catch { throw disconnected(); }
  }

  private async sendBuffered(session: ClientSession, providerId: string, req: PreparedRequest): Promise<OaiBinaryResponse> {
    req.signal?.throwIfAborted();
    const id = randomId();
    const chunks = createOaiRequestChunks(id, req.body, req.meta);
    const assembler = new OaiChunkAssembler();
    return new Promise((resolve, reject) => {
      const cleanup = () => { this.pending.delete(id); assembler.clear(); clearTimeout(timer); req.signal?.removeEventListener("abort", abort); };
      const abort = () => entry.reject(req.signal?.reason);
      const entry: PendingClientRequest = {
        session, providerId,
        push: msg => {
          try {
            // Older mistai defaults missing response MIME to octet-stream.
            const assembled = assembler.push(providerId, msg.seq === 0 ? { ...msg, contentType: msg.contentType ?? "application/octet-stream" } : msg);
            if (assembled?.type === "oai_response") { cleanup(); resolve({ ...assembled.metadata, body: assembled.body, providerId }); }
          } catch (error) {
            entry.reject(new MistaiError("UPSTREAM_BAD_RESPONSE", messageOf(error, "Invalid OAI response")));
          }
        },
        reject: error => { cleanup(); reject(error); },
      };
      const timer = setTimeout(() => entry.reject(timedOut()),
        this.options.requestTimeoutMs ?? oaiDeadlineMs(req.policy, req.body));
      this.pending.set(id, entry);
      req.signal?.addEventListener("abort", abort, { once: true });
      try { this.transmit(session, providerId, chunks); }
      catch (error) { entry.reject(localRequestError(error)); }
    });
  }

  private handleTunnelMessage(session: ClientSession, fromId: string, msg: OaiResponseMsg | OaiErrorMsg): void {
    const entry = this.pending.get(msg.id);
    if (!entry || entry.session !== session || entry.providerId !== fromId) return;
    if (msg.type === "oai_error") entry.reject(MistaiError.fromRemote(msg.message, msg.code));
    else entry.push(msg);
  }
}

// Provider: only policy-approved paths may reach the host-configured resolver.
export interface OaiUpstream {
  baseUrl: string;
  apiKey: string;
  /** Resolved upstream model, needed for raw multipart and motion catalog paths. */
  model?: string;
  /** Adapt chat completion parameters to this upstream and resend once if a
   * 400 rejects one (see provider-compat). Off for custom resolvers by default. */
  chatCompat?: boolean;
  /** Legacy host callback; when model is supplied it takes precedence. */
  rewriteBody?: (body: unknown) => unknown;
  /** Optional explicitly trusted HTTPS origins for image artifact URLs. */
  artifactOrigins?: readonly string[];
}
export interface OaiResolveContext {
  /** Node id the requester states; decide access on `sender`. */
  fromId: string;
  /** Who sent the request. Absent only when a host builds a context itself. */
  sender?: MessageSender;
  policy: OaiEndpointPolicy;
  model?: string;
  contentType: string;
  streaming: boolean;
}
/** Existing two-argument resolvers remain supported. The context is always
 * provided by the tunnel, but optional to preserve direct caller compatibility. */
export type OaiUpstreamResolver = (path: string, body: unknown, context?: OaiResolveContext) => OaiUpstream | null;
export interface OaiTunnelProviderOptions {
  fetch?: typeof fetch;
  /** Optional admission, also for pinned jobs. May return a completion recorder
   * receiving Unicode output characters (MAX_SAFE_INTEGER for unknown output). */
  authorize?: (context: OaiResolveContext) => void | ProviderUsageRecord | Promise<void | ProviderUsageRecord>;
  /** Share the host's chat/voice limiter if available. Defaults to 8 total, 2 per peer. */
  inferenceLimiter?: VoiceInferenceLimiter;
}

const UNKNOWN_OUTPUT = Number.MAX_SAFE_INTEGER;
const textOutput = (policy: OaiEndpointPolicy) =>
  ["chat", "completions", "responses", "audio_translations"].includes(policy.family);
function chars(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}
const success = (status: number) => status >= 200 && status < 300;

/** Count generated fields, never the enclosing JSON, token counts or metadata. */
function choiceChars(value: unknown, chat: boolean, delta: boolean): number {
  const choice = asObject(value);
  if (!choice) throw new Error("Invalid choice");
  if (!chat) {
    if (typeof choice.text !== "string") throw new Error("Missing completion text");
    return chars(choice.text);
  }
  const message = asObject(choice[delta ? "delta" : "message"]);
  if (!message) throw new Error("Missing chat message");
  if (Object.keys(message).some(key => !["role", "content", "refusal", "reasoning_content", "reasoning", "tool_calls", "function_call", "audio", "annotations"].includes(key)))
    throw new Error("Unknown chat message field");
  let count = 0;
  for (const key of ["content", "refusal", "reasoning_content", "reasoning"]) {
    const text = message[key];
    if (text == null) continue;
    if (typeof text !== "string") throw new Error("Unknown chat content");
    count += chars(text);
  }
  if (message.audio != null) {
    const audio = asObject(message.audio);
    if (!audio) throw new Error("Unknown chat audio output");
    if (audio.transcript != null) {
      if (typeof audio.transcript !== "string") throw new Error("Unknown audio transcript");
      count += chars(audio.transcript);
    }
  }
  if (!delta && !Object.hasOwn(message, "content") && !Object.hasOwn(message, "refusal") &&
      !Object.hasOwn(message, "tool_calls") && !Object.hasOwn(message, "function_call") && !Object.hasOwn(message, "audio") &&
      !Object.hasOwn(message, "reasoning") && !Object.hasOwn(message, "reasoning_content"))
    throw new Error("Missing chat content");
  return count;
}

function responseChars(value: unknown): number {
  const response = asObject(value);
  if (!response || !Array.isArray(response.output)) throw new Error("Missing response output");
  let count = 0;
  for (const value of response.output) {
    const item = asObject(value);
    if (!item) throw new Error("Invalid response item");
    if (item.type === "message") {
      if (!Array.isArray(item.content)) throw new Error("Missing response content");
      for (const value of item.content) {
        const part = asObject(value);
        const text = part?.type === "output_text" ? part.text : part?.type === "refusal" ? part.refusal : undefined;
        if (typeof text !== "string") throw new Error("Unknown response content");
        count += chars(text);
      }
    } else if (item.type === "reasoning") {
      for (const field of ["summary", "content"]) {
        if (item[field] === undefined || item[field] === null) continue;
        if (!Array.isArray(item[field])) throw new Error("Unknown reasoning output");
        for (const value of item[field]) {
          const part = asObject(value);
          if (typeof part?.text !== "string") throw new Error("Unknown reasoning content");
          count += chars(part.text);
        }
      }
    } else if (!["function_call", "web_search_call", "file_search_call", "computer_call", "image_generation_call", "code_interpreter_call"].includes(String(item.type))) {
      throw new Error("Unknown response item");
    }
  }
  return count;
}

/** Parse bounded SSE bytes without modifying the forwarded stream. Completion
 * snapshots are not added to deltas; malformed/incomplete output is unknown. */
async function sseOutputChars(policy: OaiEndpointPolicy, parts: Uint8Array[]): Promise<number> {
  try {
    const validation = new TextDecoder("utf-8", { fatal: true });
    for (const part of parts) validation.decode(part, { stream: true });
    validation.decode();
    let index = 0;
    const readable = new ReadableStream<Uint8Array>({ pull(controller) {
      if (index === parts.length) controller.close(); else controller.enqueue(parts[index++]);
    } });
    let count = 0, completed = false, observed = false;
    const choices = new Map<number, boolean>();
    for await (const event of parseSse(readable)) {
      if (event.data === "[DONE]") { completed = true; continue; }
      const object = asObject(JSON.parse(event.data));
      if (!object) return UNKNOWN_OUTPUT;
      if (policy.family === "responses") {
        const type = object.type ?? event.event;
        if (["response.output_text.delta", "response.refusal.delta", "response.reasoning_summary_text.delta", "response.reasoning_text.delta"].includes(String(type))) {
          if (typeof object.delta !== "string") return UNKNOWN_OUTPUT;
          count += chars(object.delta); observed = true;
        } else if (["response.completed", "response.incomplete"].includes(String(type))) {
          count = Math.max(count, responseChars(object.response)); completed = true; observed = true;
        } else if (!["response.created", "response.in_progress", "response.output_item.added", "response.output_item.done", "response.content_part.added", "response.content_part.done", "response.output_text.done", "response.refusal.done", "response.reasoning_summary_part.added", "response.reasoning_summary_part.done", "response.reasoning_summary_text.done", "response.reasoning_text.done", "response.function_call_arguments.delta", "response.function_call_arguments.done"].includes(String(type))) return UNKNOWN_OUTPUT;
      } else if (policy.family === "chat" || policy.family === "completions") {
        if (!Array.isArray(object.choices)) return UNKNOWN_OUTPUT;
        for (const choice of object.choices) {
          count += choiceChars(choice, policy.family === "chat", true);
          observed = true;
          const item = asObject(choice)!;
          if (typeof item.index === "number" && Number.isSafeInteger(item.index) && item.index >= 0) {
            choices.set(item.index, typeof item.finish_reason === "string");
          }
        }
      } else return UNKNOWN_OUTPUT;
    }
    return observed && (completed || (choices.size > 0 && [...choices.values()].every(Boolean))) ? count : UNKNOWN_OUTPUT;
  } catch { return UNKNOWN_OUTPUT; }
}

async function bufferedOutputChars(policy: OaiEndpointPolicy, reply: OaiBinaryResponse): Promise<number> {
  if (!textOutput(policy) || !success(reply.status)) return 0;
  if (isOaiSseContentType(reply.contentType)) return sseOutputChars(policy, [reply.body]);
  try {
    const mime = reply.contentType.split(";", 1)[0].trim().toLowerCase();
    const text = strictDecoder.decode(reply.body);
    const plain = mime === "text/plain" || (policy.family === "audio_translations" && (mime.startsWith("text/") || mime === "application/x-subrip"));
    if (plain && !text.trimStart().startsWith("{")) return chars(text);
    if (!plain && mime !== "application/json" && !mime.endsWith("+json")) return UNKNOWN_OUTPUT;
    const value = asObject(JSON.parse(text));
    if (!value) return UNKNOWN_OUTPUT;
    if (policy.family === "responses") return responseChars(value);
    if (policy.family === "audio_translations") return typeof value.text === "string" ? chars(value.text) : UNKNOWN_OUTPUT;
    if (!Array.isArray(value.choices) || value.choices.length === 0) return UNKNOWN_OUTPUT;
    return value.choices.reduce((sum, choice) => sum + choiceChars(choice, policy.family === "chat", false), 0);
  } catch { return UNKNOWN_OUTPUT; }
}

class OaiProviderError extends Error {
  constructor(readonly code: string, message = code) { super(message); }
}
function wireError(error: unknown): { message: string; code?: string } {
  const message = messageOf(error, "The provider rejected the request.");
  if (error instanceof OaiProviderError || error instanceof OaiChunkError || error instanceof OaiMultipartError || error instanceof OaiStreamError)
    return { message, code: error.code };
  if (error instanceof MistaiError) return {
    message, code: error.remoteCode ?? (error.code === "REMOTE_ERROR" && typeof error.details?.code === "string"
      ? error.details.code : error.code.toLowerCase()),
  };
  const recognized = ["model_not_shared", "unsupported_service", "forbidden", "usage_limit_exceeded", "unsupported_path", "request_too_large"];
  return { message, code: recognized.includes(message) ? message : "request_rejected" };
}

/** Bounded response read; don't accumulate bytes beyond the tunnel limit. */
async function readResponse(response: Response, cap = MAX_OAI_BYTES): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > cap) { await reader.cancel().catch(() => {}); return undefined; }
      parts.push(value);
    }
    const result = new Uint8Array(total);
    let at = 0;
    for (const part of parts) { result.set(part, at); at += part.length; }
    return result;
  } finally { reader.releaseLock(); }
}

export class OaiTunnelProvider {
  private readonly assembler = new OaiChunkAssembler();
  private readonly bindings = new OaiJobBindingStore<OaiUpstream>();
  private readonly active = new Map<string, { peer: string; controller: AbortController }>();
  /** Accounts of authenticated requesters by node id, to drop their chunks on disconnect. */
  private readonly accounts = new Map<string, string>();
  // Retain a small recent-completion window for reliable delivery duplicates;
  // active requests are tracked separately for their full endpoint deadline.
  private readonly completed = new Map<string, number>();
  private readonly inferenceLimiter: VoiceInferenceLimiter;
  private disposed = false;

  constructor(private readonly send: (toId: string, msg: ProtocolMessage) => void,
    private readonly resolveUpstream: OaiUpstreamResolver,
    private readonly options: OaiTunnelProviderOptions = {}) {
    this.inferenceLimiter = options.inferenceLimiter ?? createVoiceInferenceLimiter();
  }

  /**
   * Pass the `sender` from NetworkCallbacks.onMessage; without it the request
   * counts as unauthenticated. Chunks, limits and jobs belong to the sender, so
   * someone who only names a peer cannot touch that peer's.
   */
  handleMessage(fromId: string, msg: ProtocolMessage, sender: MessageSender = fromId): boolean {
    if (msg.type !== "oai_request") return false;
    if (this.disposed) return true;
    const account = senderAccount(sender);
    const key = JSON.stringify([account, msg.id]);
    if (this.active.has(key)) return true;
    const now = performance.now();
    for (const [finished, time] of this.completed) {
      if (now - time < OAI_REQUEST_TIMEOUT_MS) break;
      this.completed.delete(finished);
    }
    if (this.completed.has(key)) return true;
    try {
      if (isAuthenticatedPeer(sender)) {
        this.accounts.set(fromId, account);
        if (this.accounts.size > 1024) this.accounts.delete(this.accounts.keys().next().value!);
      }
      const assembled = this.assembler.push(account, msg);
      if (assembled?.type === "oai_request") {
        const release = this.inferenceLimiter.tryAcquire(account);
        if (!release) throw new OaiProviderError("request_rejected", "Too many concurrent OAI requests.");
        const controller = new AbortController();
        this.active.set(key, { peer: fromId, controller });
        void this.dispatch(fromId, sender, msg.id, assembled.metadata, assembled.body, controller)
          .catch(error => {
            if (this.active.get(key)?.controller !== controller) return;
            this.send(fromId, { v: 1, type: "oai_error", id: msg.id, ...wireError(error) });
          }).finally(() => {
            release();
            if (this.active.get(key)?.controller === controller) {
              this.active.delete(key);
              this.rememberCompleted(key);
            }
          });
      }
    } catch (error) {
      this.assembler.drop(account, msg.id, "oai_request");
      this.send(fromId, { v: 1, type: "oai_error", id: msg.id, ...wireError(error) });
    }
    return true;
  }

  dropPeer(peerId: string): void {
    this.assembler.dropPeer(senderAccount(peerId));
    const account = this.accounts.get(peerId);
    if (account !== undefined) this.assembler.dropPeer(account);
    this.accounts.delete(peerId);
    for (const [key, entry] of this.active) if (entry.peer === peerId) {
      this.active.delete(key);
      this.rememberCompleted(key);
      entry.controller.abort();
    }
    // Jobs live independently of a connection, until deletion or expiry.
  }

  /** Host room teardown must cancel outstanding upstream work. */
  destroy(): void {
    this.disposed = true;
    this.assembler.clear();
    this.accounts.clear();
    this.completed.clear();
    for (const entry of this.active.values()) entry.controller.abort();
    this.active.clear();
  }

  private rememberCompleted(key: string): void {
    this.completed.set(key, performance.now());
    if (this.completed.size > 4096) this.completed.delete(this.completed.keys().next().value!);
  }

  private sendBuffered(peer: string, id: string, reply: OaiBinaryResponse, signal: AbortSignal): void {
    if (signal.aborted) return;
    const bounded = reply.body.length > MAX_OAI_BYTES ? tooLarge() : reply;
    for (const msg of createOaiResponseChunks(id, bounded.body, bounded)) {
      if (signal.aborted) return;
      this.send(peer, msg);
    }
  }

  private async dispatch(peer: string, sender: MessageSender, id: string, meta: OaiRequestMetadata,
    body: Uint8Array, controller: AbortController): Promise<void> {
    const { signal } = controller;
    const account = senderAccount(sender);
    const resolved = resolveOaiEndpoint(meta.method, meta.path);
    const sendReply = (reply: OaiBinaryResponse) => this.sendBuffered(peer, id, reply, signal);
    if (!resolved.allowed) {
      if (resolved.code === "NOT_FOUND") { sendReply(notFound()); return; }
      if (resolved.code === "MISSING_REQUIRED_PARAMETER") { sendReply(missingModel()); return; }
      throw new OaiProviderError(resolved.code.toLowerCase());
    }
    const policy = resolved;
    const modelResult = extractOaiModel(policy, body, meta.contentType);
    if (!modelResult.ok) {
      if (modelResult.code === "MISSING_REQUIRED_PARAMETER") { sendReply(missingModel()); return; }
      throw new OaiProviderError(modelResult.code.toLowerCase());
    }
    if (body.length > oaiRequestMaxBytes(policy, meta.contentType, "direct-tunnel"))
      throw new OaiProviderError("request_too_large");
    const multipart = isMultipart(meta.contentType);
    const parsed = policy.method === "POST" && !multipart ? JSON.parse(strictDecoder.decode(body)) : undefined;
    const model = modelResult.model;
    const streaming = isOaiStreamRequest({ ...meta, body });
    const context: OaiResolveContext = { fromId: peer, sender, policy, model, contentType: meta.contentType, streaming };
    const admission = this.options.authorize ? await this.options.authorize(context) : undefined;
    const recordUsage = typeof admission === "function" ? admission : undefined;
    let outputChars = 0;
    const timer = setTimeout(() => controller.abort(), oaiDeadlineMs(policy, parsed));
    try {
      if (signal.aborted) return;
      let upstream: OaiUpstream | null;
      if (policy.jobFamily && policy.jobOperation) {
        if (policy.jobOperation === "list") {
          const replies: { upstream: OaiUpstream; status: number; body: Uint8Array }[] = [];
          let retained = 0;
          for (const target of this.bindings.upstreamsForList(policy.jobFamily, account)) {
            let buffered: OaiBinaryResponse;
            try {
              const reply = await this.forward(target, policy, meta, undefined, signal);
              buffered = await this.buffer(reply, policy);
            } catch (error) {
              if (signal.aborted) throw error;
              continue;
            }
            if (buffered.status < 200 || buffered.status >= 300) continue;
            retained += buffered.body.length;
            if (retained > MAX_OAI_BYTES) { sendReply(tooLarge()); return; }
            replies.push({ upstream: target, ...buffered });
          }
          sendReply(jsonReply(200, this.bindings.mergeLists(policy.jobFamily, account, replies)));
          return;
        }
        const binding = this.bindings.lookup(policy.jobFamily, policy.jobId!, account);
        if (!binding.ok) { sendReply(notFound()); return; }
        upstream = binding.value;
      } else {
        // Legacy resolvers receive parsed JSON and original path. Multipart
        // and catalog requests supply a JSON-shaped routing model.
        upstream = this.resolveUpstream(meta.path, parsed ?? (model !== undefined ? { model } : undefined), context);
      }
      if (!upstream) throw new OaiProviderError("unsupported_path", "This provider does not proxy that path.");
      let payload: string | Uint8Array<ArrayBuffer> | undefined;
      let outgoingMeta = meta;
      if (policy.method === "POST") {
        if (multipart) {
          const form = parseMultipart(body, meta.contentType);
          const rewritten = upstream.model ?? asObject(upstream.rewriteBody?.({ model }))?.model ?? form.model;
          if (typeof rewritten !== "string") throw new OaiProviderError("request_rejected", "Missing resolved multipart model");
          payload = rewriteMultipartModel(form, rewritten, oaiRequestMaxBytes(policy, meta.contentType, "direct-tunnel"));
        } else if (upstream.rewriteBody) {
          let changed = upstream.rewriteBody(parsed);
          if (upstream.model !== undefined) changed = { ...asObject(changed), model: upstream.model };
          if (streaming) changed = { ...asObject(changed), stream: true };
          payload = typeof changed === "string" ? changed : JSON.stringify(changed);
          if (payload === undefined) throw new OaiProviderError("request_rejected");
        } else {
          const fields = new Map<string, unknown>();
          if (upstream.model !== undefined || model !== undefined) fields.set("model", upstream.model ?? model);
          if (streaming) fields.set("stream", true);
          payload = rewriteJsonFields(strictDecoder.decode(body), fields);
        }
        if ((typeof payload === "string" ? encoder.encode(payload).length : payload.length) > MAX_OAI_BYTES)
          throw new OaiProviderError("request_too_large");
        if (meta.contentType === OAI_STREAM_CONTENT_TYPE) outgoingMeta = { ...meta, contentType: "application/json" };
      }
      if (recordUsage && textOutput(policy)) outputChars = UNKNOWN_OUTPUT;
      const response = upstream.chatCompat && policy.family === "chat" && typeof payload === "string"
        ? await this.forwardChat(upstream, policy, outgoingMeta, payload, signal)
        : await this.forward(upstream, policy, outgoingMeta, payload, signal);
      if (!success(response.status)) outputChars = 0;
      const contentType = response.headers.get("content-type") ?? "application/octet-stream";
      if (streaming && isOaiSseContentType(contentType) && response.body) {
        // The encoder already enforces the tunnel byte cap. Retain only text
        // streams with an active recorder; never buffer media for accounting.
        const parts = recordUsage && textOutput(policy) && success(response.status) ? [] as Uint8Array[] : undefined;
        try {
          for await (const chunk of encodeOaiStream(response.body, { id, status: response.status, contentType })) {
            if (signal.aborted) return;
            if (parts) {
              if (chunk.last) outputChars = await sseOutputChars(policy, parts);
              else parts.push(base64ToBytesStrict(chunk.data));
            }
            if (signal.aborted) return;
            this.send(peer, chunk);
          }
        } catch (error) {
          if (error instanceof OaiStreamError) throw error;
          throw new OaiProviderError("upstream_request_failed", "Upstream stream failed");
        }
        return;
      }
      let result = await this.buffer(response, policy);
      if (signal.aborted) return;
      // Match mistl's explicit format-rejection fallback, not a generic retry
      // of potentially billed generation requests.
      if (policy.family === "images" && typeof payload === "string" &&
          (result.status === 400 || result.status === 422) &&
          /response_format/i.test(new TextDecoder().decode(result.body))) {
        let request: Record<string, unknown> | undefined;
        try { request = asObject(JSON.parse(payload)); } catch { /* Non-JSON custom body. */ }
        if (request && Object.hasOwn(request, "response_format")) {
          const retry = rewriteJsonFields(payload, new Map(), new Set(["response_format"]));
          result = await this.buffer(await this.forward(upstream, policy, outgoingMeta, retry, signal), policy);
        }
      }
      if (signal.aborted) return;
      if (policy.family === "images" && asObject(parsed)?.response_format === "b64_json")
        result = await this.inlineImages(upstream, result, signal);
      if (policy.jobFamily) {
        if (policy.createsJob) {
          const createdId = extractOaiJobId(policy.jobFamily, result);
          if (createdId && !this.bindings.bind(policy.jobFamily, createdId, account, upstream))
            throw new OaiProviderError("request_rejected", "Job could not be bound to the requesting peer");
        } else if (policy.jobId)
          this.bindings.forgetAfterResponse(policy.jobFamily, policy.jobId, account, meta.method, result.status);
        if (policy.jobFamily === "3d" && policy.jobOperation !== "content" && result.status >= 200 && result.status < 300) {
          try { result = { ...result, body: encodeJson(relativizeOai3dJobUrls(JSON.parse(strictDecoder.decode(result.body)))) }; }
          catch { /* Preserve a non-JSON upstream response. */ }
        }
      }
      if (recordUsage) outputChars = await bufferedOutputChars(policy, result);
      sendReply(result);
    } finally {
      clearTimeout(timer);
      // Reporting is advisory for custom hosts, and must not turn a response
      // already sent into a second wire error.
      try { recordUsage?.(outputChars); } catch { /* Host recorder failure. */ }
    }
  }

  /** Applies parameter adaptation as member edits, so untouched raw JSON
   * (such as large integers) is forwarded byte for byte. */
  private forwardChat(upstream: OaiUpstream, policy: OaiEndpointPolicy, meta: OaiRequestMetadata,
    payload: string, signal: AbortSignal): Promise<Response> {
    let body: Record<string, unknown> | undefined;
    try { body = asObject(JSON.parse(payload)); } catch { /* Non-JSON custom body. */ }
    if (!body) return this.forward(upstream, policy, meta, payload, signal);
    const original = body;
    const model = typeof original.model === "string" ? original.model : upstream.model;
    return sendChatWithCompat(original, { baseUrl: upstream.baseUrl, model }, adapted => {
      const fields = new Map(Object.entries(adapted).filter(([key, value]) => original[key] !== value));
      const removed = new Set(Object.keys(original).filter(key => !Object.hasOwn(adapted, key)));
      return this.forward(upstream, policy, meta, rewriteJsonFields(payload, fields, removed), signal);
    });
  }

  private async forward(upstream: OaiUpstream, policy: OaiEndpointPolicy, meta: OaiRequestMetadata,
    payload: string | Uint8Array<ArrayBuffer> | undefined, signal: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {};
    if (payload !== undefined) headers["Content-Type"] = meta.contentType;
    if (upstream.apiKey.trim()) headers.Authorization = "Bearer " + upstream.apiKey;
    if (policy.range) headers.Range = "bytes=" + policy.range[0] + "-" + policy.range[1];
    const path = oaiUpstreamPath(policy, upstream.model);
    try {
      return await (this.options.fetch ?? fetch)(upstream.baseUrl.replace(/\/+$/, "") + path, {
        method: policy.method, headers, body: payload, signal, redirect: "error",
      });
    } catch {
      throw new OaiProviderError("upstream_request_failed", "Upstream request failed");
    }
  }

  private async buffer(response: Response, policy: OaiEndpointPolicy): Promise<OaiBinaryResponse> {
    let body: Uint8Array | undefined;
    try { body = await readResponse(response); }
    catch { throw new OaiProviderError("upstream_request_failed", "Failed to read the upstream response"); }
    if (body === undefined) {
      if (policy.family === "images") return tooLarge();
      throw new OaiProviderError("request_too_large", "Upstream response exceeded the tunnel limit");
    }
    return { status: response.status, contentType: response.headers.get("content-type") ?? "application/octet-stream", body };
  }

  /** Convert URL-only image replies when b64_json was requested. External
   * artifact origins must be configured by the host, never by the consumer. */
  private async inlineImages(upstream: OaiUpstream, result: OaiBinaryResponse, signal: AbortSignal): Promise<OaiBinaryResponse> {
    if (result.status < 200 || result.status >= 300) return result;
    let object: Record<string, unknown> | undefined;
    try { object = asObject(JSON.parse(strictDecoder.decode(result.body))); } catch { return result; }
    if (!object || !Array.isArray(object.data)) return result;
    const origin = new URL(upstream.baseUrl).origin;
    const allowed = new Set([origin, ...(upstream.artifactOrigins ?? [])]);
    let remaining = MAX_OAI_BYTES - result.body.length;
    const data: unknown[] = [];
    for (const item of object.data) {
      const entry = asObject(item);
      if (!entry || typeof entry.b64_json === "string" || typeof entry.url !== "string") { data.push(item); continue; }
      let b64_json: string;
      try {
        if (entry.url.startsWith("data:")) {
          const comma = entry.url.indexOf(",");
          if (comma < 0 || !entry.url.slice(0, comma).toLowerCase().endsWith(";base64")) throw new Error("Invalid data URL");
          b64_json = entry.url.slice(comma + 1);
          if (b64_json.length > remaining) return tooLarge();
          base64ToBytesStrict(b64_json); // Validate canonical standard base64.
        } else {
          const url = new URL(entry.url, upstream.baseUrl);
          if (!allowed.has(url.origin) || url.username || url.password || !["http:", "https:"].includes(url.protocol)
              || (url.origin !== origin && url.protocol !== "https:"))
            return httpError(502, "upstream_bad_response", "Image artifact origin is not configured");
          const headers: Record<string, string> = {};
          if (url.origin === origin && upstream.apiKey.trim()) headers.Authorization = "Bearer " + upstream.apiKey;
          const response = await (this.options.fetch ?? fetch)(url.toString(), { signal, headers, redirect: "error" });
          if (!response.ok) { await response.body?.cancel(); throw new Error("Image artifact fetch failed"); }
          const bytes = await readResponse(response, Math.floor(remaining / 4) * 3);
          if (bytes === undefined) return tooLarge();
          b64_json = bytesToBase64Large(bytes);
        }
      } catch { return httpError(502, "upstream_bad_response", "Image artifact fetch failed"); }
      remaining -= b64_json.length;
      const { url: _url, ...rest } = entry;
      data.push({ ...rest, b64_json });
    }
    const body = encodeJson({ ...object, data });
    return body.length > MAX_OAI_BYTES ? tooLarge() : { ...result, contentType: "application/json", body };
  }
}

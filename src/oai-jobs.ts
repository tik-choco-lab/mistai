import { OAI_MAX_TUNNEL_BYTES, oaiJobFamilyPath, validOaiJobId, type OaiJobFamily } from "./oai-endpoints.js";
export { validOaiJobId, oaiJobFamilyPath, type OaiJobFamily } from "./oai-endpoints.js";

export const OAI_JOB_LIMIT = 1024;
export const OAI_JOBS_PER_PEER = 64;
export const OAI_JOB_TTL_MS = 25 * 60 * 60 * 1000;

export interface JobHandle {
  roomId: string;
  family: OaiJobFamily;
  id: string;
  providerId: string;
}

export interface OaiJobResponse {
  status: number;
  /** Parsed JSON, JSON string, or raw UTF-8 response bytes. */
  body: unknown;
}
export type OaiJobLookup<T> = { ok: true; value: T } | { ok: false; status: 404; code: "NOT_FOUND" };
export interface OaiJobList { object: "list"; data: Record<string, unknown>[] }

const notFound = (): OaiJobLookup<never> => ({ ok: false, status: 404, code: "NOT_FOUND" });
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function parseBody(body: unknown): unknown {
  try {
    if (body instanceof Uint8Array) body = decoder.decode(body);
    return typeof body === "string" ? JSON.parse(body) : body;
  } catch { return undefined; }
}

/** Same family-aware keys as oai_tunnel.rs:80-95. */
export function oaiJobKey(family: OaiJobFamily, id: string): string | undefined {
  if (!validOaiJobId(family, id)) return undefined;
  return family === "3d" ? id : `${oaiJobFamilyPath(family)}/${id}`;
}

/** relay.rs:46-75 / oai_tunnel.rs:1027-1038. Media accepts 201 as well. */
export function extractOaiJobId(family: OaiJobFamily, response: OaiJobResponse): string | undefined {
  if (response.status !== 200 && response.status !== 202 && !(family !== "3d" && response.status === 201)) return undefined;
  const id = record(parseBody(response.body))?.id;
  return typeof id === "string" && validOaiJobId(family, id) ? id : undefined;
}

function removeAfterResponse(method: string, status: number): boolean {
  return status === 404 || (method === "DELETE" && status >= 200 && status < 300);
}

interface Timed { at: number }
function prune<T extends Timed>(entries: Map<string, T>, now: number): void {
  for (const [key, entry] of entries) if (now - entry.at >= OAI_JOB_TTL_MS) entries.delete(key);
}
function evictOldest<T extends Timed>(entries: Map<string, T>, predicate: (entry: T) => boolean = () => true): void {
  let oldest: string | undefined;
  let at = Infinity;
  for (const [key, entry] of entries) {
    if (predicate(entry) && entry.at < at) { oldest = key; at = entry.at; }
  }
  if (oldest !== undefined) entries.delete(oldest);
}

interface Pin extends Timed { handle: JobHandle }
export interface OaiProviderListReply extends OaiJobResponse { providerId: string }

/** Consumer's room-scoped relay Jobs store (relay.rs:18-80, 756-811).
 * Never use normal model discovery after a failed job lookup. */
export class OaiJobPinStore {
  private readonly pins = new Map<string, Pin>();
  constructor(private readonly now: () => number = Date.now) {}

  private key(roomId: string, family: OaiJobFamily, id: string): string {
    return JSON.stringify([roomId, oaiJobKey(family, id)]);
  }

  pin(roomId: string, family: OaiJobFamily, jobId: string, providerId: string): JobHandle | undefined {
    if (!validOaiJobId(family, jobId)) return undefined;
    const now = this.now();
    prune(this.pins, now);
    const key = this.key(roomId, family, jobId);
    const inRoom = (p: Pin) => p.handle.roomId === roomId;
    this.pins.delete(key);
    if ([...this.pins.values()].filter(inRoom).length >= OAI_JOB_LIMIT) evictOldest(this.pins, inRoom);
    const handle: JobHandle = { roomId, family, id: jobId, providerId };
    this.pins.set(key, { handle, at: now });
    return { ...handle };
  }

  rememberCreation(roomId: string, family: OaiJobFamily, response: OaiJobResponse, providerId: string): JobHandle | undefined {
    const id = extractOaiJobId(family, response);
    return id === undefined ? undefined : this.pin(roomId, family, id, providerId);
  }

  lookup(roomId: string, family: OaiJobFamily, jobId: string): OaiJobLookup<JobHandle> {
    if (!validOaiJobId(family, jobId)) return notFound();
    prune(this.pins, this.now());
    const pin = this.pins.get(this.key(roomId, family, jobId));
    return pin ? { ok: true, value: { ...pin.handle } } : notFound();
  }

  forget(roomId: string, family: OaiJobFamily, jobId: string): void {
    if (validOaiJobId(family, jobId)) this.pins.delete(this.key(roomId, family, jobId));
  }

  /** The Rust room relay forgets media pins on upstream 404 / successful delete. */
  forgetAfterResponse(roomId: string, family: OaiJobFamily, jobId: string, method: string, status: number): void {
    if (family !== "3d" && removeAfterResponse(method, status)) this.forget(roomId, family, jobId);
  }

  providersForList(roomId: string, family: OaiJobFamily): string[] {
    prune(this.pins, this.now());
    return [...new Set([...this.pins.values()].filter(p => p.handle.roomId === roomId && p.handle.family === family)
      .map(p => p.handle.providerId))].sort();
  }

  /** Consumer list fan-out goes only to providers with known bindings. Each
   * provider filters its jobs by requesting peer; merge its successful replies. */
  mergeLists(roomId: string, family: OaiJobFamily, replies: readonly OaiProviderListReply[]): OaiJobList {
    const providers = new Set(this.providersForList(roomId, family));
    const bound = replies.filter(r => providers.has(r.providerId));
    if (family !== "3d") {
      // relay.rs:273-298 bounds retained successful media replies as a whole.
      let bytes = 0;
      for (const reply of bound) {
        if (!(reply.status >= 200 && reply.status < 300)) continue;
        bytes += reply.body instanceof Uint8Array ? reply.body.length
          : encoder.encode(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body) ?? "").length;
        if (bytes > OAI_MAX_TUNNEL_BYTES) throw new Error("REQUEST_TOO_LARGE");
      }
    }
    // Rust's BTreeSet fan-out defines which duplicate wins.
    bound.sort((a, b) => a.providerId < b.providerId ? -1 : a.providerId > b.providerId ? 1 : 0);
    return mergeOaiJobLists(family, bound);
  }
}

/** The identity of an upstream for list deduplication is its base URL + API key,
 * not the model that originally created a job (oai_tunnel.rs:1124-1126). */
export interface OaiJobUpstream { baseUrl: string; apiKey?: string }
interface Binding<T> extends Timed { family: OaiJobFamily; peer: string; target: T }
export interface OaiUpstreamListReply<T> extends OaiJobResponse { upstream: T }

/** Provider job ownership. Family + id is unique across requesting peers:
 * a colliding upstream id must NOT transfer ownership, even to the same upstream. */
export class OaiJobBindingStore<T extends OaiJobUpstream> {
  private readonly bindings = new Map<string, Binding<T>>();

  constructor(private readonly now: () => number = Date.now) {}

  private sameTarget(a: T, b: T): boolean {
    return a.baseUrl === b.baseUrl && (a.apiKey ?? "") === (b.apiKey ?? "");
  }

  get size(): number { prune(this.bindings, this.now()); return this.bindings.size; }

  bind(family: OaiJobFamily, jobId: string, requestingPeer: string, upstream: T): boolean {
    const key = oaiJobKey(family, jobId);
    if (key === undefined) return false;
    const now = this.now();
    prune(this.bindings, now);
    const old = this.bindings.get(key);
    if (old && old.peer !== requestingPeer) return false;
    this.bindings.delete(key);
    const owned = (b: Binding<T>) => b.peer === requestingPeer;
    if ([...this.bindings.values()].filter(owned).length >= OAI_JOBS_PER_PEER) evictOldest(this.bindings, owned);
    if (this.bindings.size >= OAI_JOB_LIMIT) evictOldest(this.bindings);
    this.bindings.set(key, { family, peer: requestingPeer, target: { ...upstream }, at: now });
    return true;
  }

  rememberCreation(family: OaiJobFamily, response: OaiJobResponse, requestingPeer: string, upstream: T): string | undefined {
    const id = extractOaiJobId(family, response);
    return id !== undefined && this.bind(family, id, requestingPeer, upstream) ? id : undefined;
  }

  lookup(family: OaiJobFamily, jobId: string, requestingPeer: string): OaiJobLookup<T> {
    prune(this.bindings, this.now());
    const key = oaiJobKey(family, jobId);
    const binding = key === undefined ? undefined : this.bindings.get(key);
    return binding?.peer === requestingPeer ? { ok: true, value: { ...binding.target } } : notFound();
  }

  forget(family: OaiJobFamily, jobId: string, requestingPeer: string): void {
    prune(this.bindings, this.now());
    const key = oaiJobKey(family, jobId);
    if (key !== undefined && this.bindings.get(key)?.peer === requestingPeer) this.bindings.delete(key);
  }

  forgetAfterResponse(family: OaiJobFamily, jobId: string, requestingPeer: string, method: string, status: number): void {
    if (removeAfterResponse(method, status)) this.forget(family, jobId, requestingPeer);
  }

  upstreamsForList(family: OaiJobFamily, requestingPeer: string): T[] {
    prune(this.bindings, this.now());
    const targets: T[] = [];
    for (const b of this.bindings.values()) {
      if (b.family === family && b.peer === requestingPeer && !targets.some(t => this.sameTarget(t, b.target))) targets.push({ ...b.target });
    }
    return targets;
  }

  /** oai_tunnel.rs:1045-1109. Filter upstream lists by actual job ownership
   * AND upstream identity, not merely whether the upstream was used once. */
  mergeLists(family: OaiJobFamily, requestingPeer: string, replies: readonly OaiUpstreamListReply<T>[]): OaiJobList {
    prune(this.bindings, this.now());
    const data: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let bytes = 0;
    for (const reply of replies) {
      for (const job of listJobs(reply)) {
        const id = job.id;
        if (typeof id !== "string" || seen.has(id)) continue;
        const key = oaiJobKey(family, id);
        const binding = key === undefined ? undefined : this.bindings.get(key);
        if (!binding || binding.peer !== requestingPeer || !this.sameTarget(binding.target, reply.upstream)) continue;
        seen.add(id);
        const result = family === "3d" ? relativizeOai3dJobUrls(job) : job;
        bytes += encoder.encode(JSON.stringify(result)).length;
        if (bytes > OAI_MAX_TUNNEL_BYTES) throw new Error("REQUEST_TOO_LARGE");
        data.push(result);
      }
    }
    data.sort((a, b) => jobCreated(b, family) - jobCreated(a, family));
    const result: OaiJobList = { object: "list", data };
    if (encoder.encode(JSON.stringify(result)).length > OAI_MAX_TUNNEL_BYTES) throw new Error("REQUEST_TOO_LARGE");
    return result;
  }
}

function listJobs(response: OaiJobResponse): Record<string, unknown>[] {
  if (!(response.status >= 200 && response.status < 300)) return [];
  const data = record(parseBody(response.body))?.data;
  if (!Array.isArray(data)) return [];
  return data.flatMap(job => { const item = record(job); return item ? [item] : []; });
}

/** Rust job_created uses created for 3D; media prefers created_at, then created. */
export function jobCreated(job: Record<string, unknown>, family: OaiJobFamily): number {
  const timestamp = (x: unknown): number | undefined => typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : undefined;
  return (family !== "3d" ? timestamp(job.created_at) : undefined) ?? timestamp(job.created) ?? 0;
}

/** relay.rs:231-270. Caller supplies replies only from bound peers/routes. */
export function mergeOaiJobLists(family: OaiJobFamily, replies: readonly OaiJobResponse[]): OaiJobList {
  const seen = new Set<string>();
  const data: Record<string, unknown>[] = [];
  for (const reply of replies) {
    for (const job of listJobs(reply)) {
      if (typeof job.id !== "string" || !validOaiJobId(family, job.id) || seen.has(job.id)) continue;
      seen.add(job.id);
      data.push(family === "3d" ? relativizeOai3dJobUrls(job) : job);
    }
  }
  const date = (job: Record<string, unknown>) => family === "3d" && typeof job.created === "number" && Number.isSafeInteger(job.created)
    ? job.created : jobCreated(job, family);
  data.sort((a, b) => date(b) - date(a));
  return { object: "list", data };
}

/** Provider-side URL rewrite (oai_tunnel.rs:1623-1652), also usable by the
 * consumer's list merger. Existing URL keys only; keeps other fields intact.
 * Returns a new JSON value rather than mutating upstream response metadata. */
export function relativizeOai3dJobUrls<T>(body: T): T {
  const value = record(body);
  if (!value || !Array.isArray(value.data)) return body;
  if (value.object === "list") return { ...value, data: value.data.map(relativizeOai3dJobUrls) } as T;
  if (typeof value.id !== "string" || !validOaiJobId("3d", value.id)) return body;
  const url = `/3d/generations/${value.id}/content`;
  return { ...value, data: value.data.map(item => {
    const entry = record(item);
    return entry && Object.hasOwn(entry, "url") ? { ...entry, url } : item;
  }) } as T;
}

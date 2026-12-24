// mistl signed capabilities (`mistl-cap-v1`) and the present / deliver /
// revoke wrappers. Port of mistl src/authz/capability.rs, policy.rs and
// delegation.rs per .agents/mistl-follow/spec.md "Capability" /
// "Deliver / present / revoke". Transport-agnostic.
//
// A capability is a signed grant `fromId → aud` for (svc, act, res) during
// [nbf, exp), optionally restricted to provider DIDs `to` and usage `lim`.
// `prf` embeds the parent capability (with its signature); a child must be
// issued by the parent's `aud` and may only NARROW the parent — never widen
// svc/act/res/to/validity/limits. ≤3 links in total, ≤8 KiB serialized.
import {
  isMistlDid,
  isMistlSignature,
  isPlainObject,
  mistlCanonicalJson,
  parseMistlWire,
  randomHex128,
  signMistlMessage,
  utf8Length,
  verifyMistlMessage,
  type MistlSigningIdentity,
  nodeIdMatchesDid,
} from "./mistl-sign.js";

export const CAPABILITY_TYPE = "mistl-cap-v1";
export const CAP_PRESENT_TYPE = "mistl-cap-present-v1";
export const CAP_DELIVER_TYPE = "mistl-cap-deliver-v1";
export const CAP_REVOKE_TYPE = "mistl-cap-revoke-v1";
export const CAPABILITY_MAX_BYTES = 8 * 1024;
export const CAPABILITY_MAX_CHAIN = 3;
export const CAPABILITY_MAX_VALIDITY_MS = 366 * 24 * 60 * 60 * 1000;
export const CAPABILITY_NBF_SKEW_MS = 120_000;
export const CAPABILITY_MAX_TO = 8;
export const CAP_REVOKE_MAX_IDS = 64;
export const CAP_REVOKE_MAX_SKEW_MS = 120_000;
/** Wrapper allowance on top of the 8 KiB capability. */
export const CAP_WIRE_MAX_BYTES = CAPABILITY_MAX_BYTES + 128;
export const CAP_REVOKE_MAX_BYTES = CAP_WIRE_MAX_BYTES;
export const CAP_PRESENT_INTERVAL_MS = 60_000;
export const CAP_PRESENT_SPACING_MS = 1_100;
export const CAP_REVOKE_RESEND_INTERVAL_MS = 5 * 60_000;
export const CAP_MAX_HELD = 256;
export const CAP_MAX_HELD_PER_ISSUER = 16;
export const CAP_MAX_PRESENTED = 1024;
export const CAP_MAX_PER_PEER = 8;
export const CAP_MAX_ISSUED = 1024;

export type CapabilityService = "ai" | "escrow";
export type CapabilityPeriod = "day" | "month" | "total";

export interface CapabilityLimits {
  /** Defaults to "day" when omitted. */
  period?: CapabilityPeriod;
  max_requests?: number;
  max_output_chars?: number;
  max_stored_bytes?: number;
}

/** On the wire serde treats null in an optional numeric limit as absent. */
export interface CapabilityWireLimits {
  period?: CapabilityPeriod;
  max_requests?: number | null;
  max_output_chars?: number | null;
  max_stored_bytes?: number | null;
}

export interface SignedCapability {
  t: typeof CAPABILITY_TYPE;
  /** 32 lowercase hex. */
  id: string;
  /** Issuer DID. */
  fromId: string;
  /** Holder DID. */
  aud: string;
  svc: CapabilityService;
  act: string[];
  res: string;
  nbf: number;
  exp: number;
  to?: string[];
  lim?: CapabilityWireLimits;
  prf?: SignedCapability;
  signature: string;
}

// Signed capabilities contain JSON only; copies retain every signed field.
const copyCapability = (cap: SignedCapability): SignedCapability => JSON.parse(JSON.stringify(cap));

const LIMIT_KEYS = ["max_requests", "max_output_chars", "max_stored_bytes"] as const;
const PERIODS: readonly string[] = ["day", "month", "total"];
const AI_ACTIONS: readonly string[] = ["infer"];
const ESCROW_ACTIONS: readonly string[] = ["read", "write"];
const HEX32 = /^[0-9a-f]{32}$/;
const isUint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const hasForeignTag = (v: Record<string, unknown>) => ["type", "v", "kind"].some(key => Object.hasOwn(v, key));
const validRoom = (room: string) => /^[A-Za-z0-9_./:-]{1,96}$/.test(room);
export function exactCapabilityResource(resource: string): boolean {
  const i = resource.lastIndexOf("/");
  return i >= 0 && validRoom(resource.slice(0, i)) && HEX32.test(resource.slice(i + 1));
}
export function capabilityResourceCovers(parent: string, child: string): boolean {
  return parent === "*" || parent === child ||
    (parent.endsWith("/*") && child.lastIndexOf("/") >= 0 &&
      child.slice(0, child.lastIndexOf("/")) === parent.slice(0, -2));
}
function validResource(resource: string): boolean {
  return resource === "*" || (resource.endsWith("/*") && validRoom(resource.slice(0, -2))) ||
    exactCapabilityResource(resource);
}

export type CapabilityRejectReason =
  | "malformed"
  | "too_large"
  | "chain_too_long"
  | "bad_signature"
  | "issuer_mismatch"
  | "widened"
  | "validity_too_long"
  | "not_yet_valid"
  | "expired"
  | "wrong_service"
  | "wrong_action"
  | "wrong_resource"
  | "wrong_audience"
  | "wrong_recipient"
  | "untrusted_issuer"
  | "revoked";

export interface CapabilityContext {
  /** Unix ms. */
  now: number;
  /** Required service (e.g. "ai"). */
  svc?: CapabilityService;
  /** Every listed action must be granted. */
  act?: string | readonly string[];
  /** Requested resource; "*" and escrow room wildcards cover narrower resources. */
  res?: string;
  /** Holder DID — must equal the leaf `aud` (the verified peer DID). */
  aud?: string;
  /**
   * Verifying provider DID. Every link that carries `to` must list it;
   * when no link carries `to`, the provider must be the root issuer
   * unless the root is explicitly trusted. An explicit recipient does not
   * itself confer trust.
   */
  to?: string;
  /** Additional trusted roots when to is set; otherwise an explicit root allowlist. */
  trustedIssuers?: readonly string[];
  /** Locally resolved live owner DID, only applicable to an exact escrow resource. */
  resourceOwnerDid?: string;
  /** Optional local revocation lookup, checked for every link. */
  isRevoked?(link: SignedCapability): boolean;
}

export type CapabilityCheckResult =
  | { ok: true; cap: SignedCapability; rootIssuer: string; chain: SignedCapability[]; limits: CapabilityLimits | undefined }
  | { ok: false; reason: CapabilityRejectReason };

/** Structural validation of one link (no signature / chain / time checks). */
function shapeOk(cap: Record<string, unknown>): boolean {
  if (cap.t !== CAPABILITY_TYPE || hasForeignTag(cap)) return false;
  if (typeof cap.id !== "string" || !HEX32.test(cap.id)) return false;
  if (!isMistlDid(cap.fromId) || !isMistlDid(cap.aud)) return false;
  if (cap.svc !== "ai" && cap.svc !== "escrow") return false;
  if (!Array.isArray(cap.act) || cap.act.length === 0 || cap.act.length > 2 ||
    !cap.act.every((a) => (cap.svc === "ai" ? AI_ACTIONS : ESCROW_ACTIONS).includes(a))) return false;
  if (new Set(cap.act).size !== cap.act.length) return false;
  if (typeof cap.res !== "string" || !validResource(cap.res)) return false;
  if (cap.svc === "ai" && cap.res !== "*") return false;
  if (!isUint(cap.nbf) || !isUint(cap.exp) || cap.exp <= cap.nbf) return false;
  if (!isMistlSignature(cap.signature)) return false;
  if (cap.to !== undefined) {
    if (!Array.isArray(cap.to) || cap.to.length > CAPABILITY_MAX_TO) return false;
    if (!cap.to.every(isMistlDid)) return false;
  }
  if (cap.lim !== undefined) {
    if (!isPlainObject(cap.lim)) return false;
    for (const [key, value] of Object.entries(cap.lim)) {
      if (key === "period") {
        if (typeof value !== "string" || !PERIODS.includes(value)) return false;
      } else if ((LIMIT_KEYS as readonly string[]).includes(key)) {
        if (value !== null && !isUint(value)) return false;
      }
    }
  }
  if (cap.prf !== undefined && !isPlainObject(cap.prf)) return false;
  return true;
}

function periodOf(lim: CapabilityWireLimits | undefined): CapabilityPeriod {
  return lim?.period ?? "day";
}

/** True when `child` is no wider than `parent` (assumes both shape-valid). */
function narrows(child: SignedCapability, parent: SignedCapability): boolean {
  if (child.svc !== parent.svc) return false;
  if (!child.act.every((a) => parent.act.includes(a))) return false;
  if (!capabilityResourceCovers(parent.res, child.res)) return false;
  if (child.nbf < parent.nbf || child.exp > parent.exp) return false;
  if (parent.to !== undefined) {
    if (child.to === undefined || !child.to.every((d) => parent.to!.includes(d))) return false;
  }
  if (parent.lim !== undefined && LIMIT_KEYS.some(key => parent.lim?.[key] != null)) {
    if (periodOf(child.lim) !== periodOf(parent.lim)) return false;
    for (const key of LIMIT_KEYS) {
      const p = parent.lim[key];
      if (p == null) continue;
      const c = child.lim?.[key];
      if (c == null || c > p) return false;
    }
  }
  return true;
}

/** Meter the leaf's limits, after attenuation has been checked. */
function effectiveLimits(leaf: SignedCapability): CapabilityLimits | undefined {
  if (!leaf.lim) return undefined;
  const out: CapabilityLimits = { period: periodOf(leaf.lim) };
  for (const key of LIMIT_KEYS) {
    const value = leaf.lim[key];
    if (value != null) out[key] = value;
  }
  return out;
}

/** Full verification with a reason on failure. Never throws. */
export async function checkCapability(cap: unknown, ctx: CapabilityContext): Promise<CapabilityCheckResult> {
  if (!isPlainObject(cap) || !Number.isFinite(ctx.now)) return { ok: false, reason: "malformed" };
  try {
    // Reject non-JSON values and snapshot signed fields before the first
    // asynchronous signature check. Size is the compact *full* wire,
    // including every link's signature (not just the signing payload).
    cap = JSON.parse(mistlCanonicalJson(cap));
    const serialized = JSON.stringify(cap);
    if (utf8Length(serialized) > CAPABILITY_MAX_BYTES) return { ok: false, reason: "too_large" };
  } catch {
    return { ok: false, reason: "malformed" };
  }

  // leaf first
  const chain: SignedCapability[] = [];
  let cursor: unknown = cap;
  while (cursor !== undefined) {
    if (!isPlainObject(cursor)) return { ok: false, reason: "malformed" };
    if (chain.length >= CAPABILITY_MAX_CHAIN) return { ok: false, reason: "chain_too_long" };
    if (!shapeOk(cursor)) return { ok: false, reason: "malformed" };
    chain.push(cursor as unknown as SignedCapability);
    cursor = cursor.prf;
  }

  for (let i = 0; i < chain.length; i += 1) {
    const link = chain[i];
    if (link.exp - link.nbf > CAPABILITY_MAX_VALIDITY_MS) return { ok: false, reason: "validity_too_long" };
    const parent = chain[i + 1];
    if (parent) {
      if (link.fromId !== parent.aud) return { ok: false, reason: "issuer_mismatch" };
      if (!narrows(link, parent)) return { ok: false, reason: "widened" };
    }
  }

  for (const link of chain) {
    if (ctx.now + CAPABILITY_NBF_SKEW_MS < link.nbf) return { ok: false, reason: "not_yet_valid" };
    if (ctx.now >= link.exp) return { ok: false, reason: "expired" };
    if (ctx.isRevoked?.(link)) return { ok: false, reason: "revoked" };
  }

  const leaf = chain[0];
  const root = chain[chain.length - 1];
  if (ctx.svc !== undefined && leaf.svc !== ctx.svc) return { ok: false, reason: "wrong_service" };
  if (ctx.act !== undefined) {
    const wanted = typeof ctx.act === "string" ? [ctx.act] : ctx.act;
    if (!wanted.every((a) => leaf.act.includes(a))) return { ok: false, reason: "wrong_action" };
  }
  if (ctx.res !== undefined && !capabilityResourceCovers(leaf.res, ctx.res)) return { ok: false, reason: "wrong_resource" };
  if (ctx.aud !== undefined && leaf.aud !== ctx.aud) return { ok: false, reason: "wrong_audience" };
  if (ctx.to === undefined && ctx.trustedIssuers !== undefined && !ctx.trustedIssuers.includes(root.fromId)) {
    return { ok: false, reason: "untrusted_issuer" };
  }
  if (ctx.to !== undefined) {
    const restricted = chain.filter((link) => link.to !== undefined);
    const trusted = root.fromId === ctx.to || !!ctx.trustedIssuers?.includes(root.fromId) ||
      (leaf.svc === "escrow" && ctx.res !== undefined && exactCapabilityResource(ctx.res) &&
        ctx.resourceOwnerDid === root.fromId);
    if (restricted.length > 0) {
      if (!restricted.every((link) => link.to!.includes(ctx.to!))) return { ok: false, reason: "wrong_recipient" };
    } else if (!trusted) {
      return { ok: false, reason: "wrong_recipient" };
    }
    if (!trusted) return { ok: false, reason: "untrusted_issuer" };
  }

  // Signatures last (most expensive), root → leaf.
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const link = chain[i] as unknown as Record<string, unknown>;
    if (!(await verifyMistlMessage(link, chain[i].fromId))) return { ok: false, reason: "bad_signature" };
  }
  return { ok: true, cap: leaf, rootIssuer: root.fromId, chain, limits: effectiveLimits(leaf) };
}

/** Boolean form of checkCapability. */
export async function verifyCapability(cap: unknown, ctx: CapabilityContext): Promise<boolean> {
  return (await checkCapability(cap, ctx)).ok;
}

export interface IssueCapabilityOptions {
  identity: MistlSigningIdentity;
  aud: string;
  svc?: CapabilityService;
  act?: string[];
  res?: string;
  nbf: number;
  exp: number;
  to?: string[];
  lim?: CapabilityWireLimits;
  /** Parent capability; its `aud` must be `identity.did`. */
  prf?: SignedCapability;
  /** Defaults to 128-bit random hex. */
  id?: string;
}

/**
 * Issues (signs) a capability. Performs only local structural checks — run
 * checkCapability() on the result to validate the full chain.
 */
export async function issueCapability(options: IssueCapabilityOptions): Promise<SignedCapability> {
  if (options.prf && options.prf.aud !== options.identity.did) {
    throw new Error("parent capability aud must equal the issuing identity");
  }
  const fields: Record<string, unknown> = {
    t: CAPABILITY_TYPE,
    id: options.id ?? randomHex128(),
    fromId: options.identity.did,
    aud: options.aud,
    svc: options.svc ?? "ai",
    act: options.act ?? ["infer"],
    res: options.res ?? "*",
    nbf: options.nbf,
    exp: options.exp,
  };
  if (options.to !== undefined) fields.to = options.to;
  if (options.lim !== undefined) fields.lim = options.lim;
  if (options.prf !== undefined) fields.prf = options.prf;
  const signed = await signMistlMessage(options.identity, fields);
  if (!shapeOk(signed)) throw new Error("invalid capability fields");
  if (utf8Length(JSON.stringify(signed)) > CAPABILITY_MAX_BYTES) throw new Error("capability exceeds 8 KiB");
  return signed as unknown as SignedCapability;
}

// ---------------------------------------------------------------------------
// Present / deliver (unsigned wrappers around a signed cap)

export interface CapabilityPresent {
  t: typeof CAP_PRESENT_TYPE;
  cap: SignedCapability;
}
export interface CapabilityDeliver {
  t: typeof CAP_DELIVER_TYPE;
  cap: SignedCapability;
}

export function encodeCapabilityPresent(cap: SignedCapability): string {
  return JSON.stringify({ t: CAP_PRESENT_TYPE, cap });
}
export function encodeCapabilityDeliver(cap: SignedCapability): string {
  return JSON.stringify({ t: CAP_DELIVER_TYPE, cap });
}

function decodeWrapper(data: unknown, type: string): { t: string; cap: unknown } | undefined {
  const parsed = parseMistlWire(data, CAP_WIRE_MAX_BYTES);
  if (!parsed || parsed.t !== type || hasForeignTag(parsed) || !isPlainObject(parsed.cap)) return undefined;
  return { t: type, cap: parsed.cap };
}

/** Parses the wrapper only (cap is NOT verified yet). */
export function decodeCapabilityPresent(data: unknown): { t: typeof CAP_PRESENT_TYPE; cap: unknown } | undefined {
  return decodeWrapper(data, CAP_PRESENT_TYPE) as { t: typeof CAP_PRESENT_TYPE; cap: unknown } | undefined;
}
export function decodeCapabilityDeliver(data: unknown): { t: typeof CAP_DELIVER_TYPE; cap: unknown } | undefined {
  return decodeWrapper(data, CAP_DELIVER_TYPE) as { t: typeof CAP_DELIVER_TYPE; cap: unknown } | undefined;
}

/** Routing only: no trust is implied; even invalid envelopes are consumed. */
export function capabilityWireType(data: unknown): typeof CAP_PRESENT_TYPE | typeof CAP_DELIVER_TYPE | typeof CAP_REVOKE_TYPE | undefined {
  const parsed = parseMistlWire(data, 64 * 1024);
  const t = parsed?.t;
  return t === CAP_PRESENT_TYPE || t === CAP_DELIVER_TYPE || t === CAP_REVOKE_TYPE ? t : undefined;
}

/**
 * Provider side: holder → provider. `peerDid` is the sender's VERIFIED DID
 * (from PeerAuthSession); `providerDid` is ours. cap.aud must equal peerDid.
 */
export async function verifyCapabilityPresent(
  data: unknown,
  ctx: Omit<CapabilityContext, "aud" | "to"> & { peerDid: string | undefined; providerDid: string },
): Promise<CapabilityCheckResult> {
  const msg = decodeCapabilityPresent(data);
  if (!msg) return { ok: false, reason: "malformed" };
  if (!ctx.peerDid) return { ok: false, reason: "wrong_audience" };
  const { peerDid, providerDid, ...rest } = ctx;
  return checkCapability(msg.cap, { ...rest, aud: peerDid, to: providerDid });
}

/**
 * Holder side: issuer → holder. `peerDid` is the sender's verified DID and
 * must equal cap.fromId; `selfDid` must equal cap.aud. The cap itself must
 * verify (the holder presents it to its `to` / root issuer later).
 */
export async function verifyCapabilityDeliver(
  data: unknown,
  ctx: { peerDid: string | undefined; selfDid: string; now: number },
): Promise<CapabilityCheckResult> {
  const msg = decodeCapabilityDeliver(data);
  if (!msg || !isPlainObject(msg.cap)) return { ok: false, reason: "malformed" };
  if (!ctx.peerDid || msg.cap.fromId !== ctx.peerDid) return { ok: false, reason: "issuer_mismatch" };
  return checkCapability(msg.cap, { now: ctx.now, aud: ctx.selfDid });
}

// ---------------------------------------------------------------------------
// Revoke (signed)

export interface CapabilityRevoke {
  t: typeof CAP_REVOKE_TYPE;
  fromId: string;
  ids: string[];
  ts: number;
  signature: string;
}

export async function createCapabilityRevoke(options: {
  identity: MistlSigningIdentity;
  ids: string[];
  now?: number;
}): Promise<CapabilityRevoke> {
  if (options.ids.length < 1 || options.ids.length > CAP_REVOKE_MAX_IDS) throw new Error("revoke needs 1-64 ids");
  if (!options.ids.every((id) => HEX32.test(id))) throw new Error("revoke ids must be 32 lowercase hex");
  const ts = Math.floor(options.now ?? Date.now());
  if (!isUint(ts)) throw new Error("invalid revoke timestamp");
  return (await signMistlMessage(options.identity, {
    t: CAP_REVOKE_TYPE,
    fromId: options.identity.did,
    ids: [...options.ids],
    ts,
  })) as CapabilityRevoke;
}

export function encodeCapabilityRevoke(revoke: CapabilityRevoke): string {
  return JSON.stringify(revoke);
}

export function decodeCapabilityRevoke(data: unknown): Record<string, unknown> | undefined {
  const parsed = parseMistlWire(data, CAP_REVOKE_MAX_BYTES);
  return parsed && parsed.t === CAP_REVOKE_TYPE && !hasForeignTag(parsed) ? parsed : undefined;
}

/**
 * Verifies a revoke. Only revokes signed by a cap's issuer (any link's
 * fromId) should be applied to that cap — callers match `revoke.fromId`
 * against the stored caps' issuers. Returns undefined on failure.
 */
export interface CapabilityRevokeContext {
  now: number;
  /** Verified transport DID. Required for incoming network revokes. */
  peerDid: string | undefined;
  fromNode?: string;
  /** Local DID, configured issuer DIDs, or issuers of live trusted chains. */
  trustedIssuers: readonly string[];
}

export async function verifyCapabilityRevoke(data: unknown, ctx: CapabilityRevokeContext): Promise<CapabilityRevoke | undefined> {
  const msg = decodeCapabilityRevoke(data);
  if (!msg) return undefined;
  if (!isMistlDid(msg.fromId) || !isUint(msg.ts) || !Number.isFinite(ctx.now)) return undefined;
  if (msg.fromId !== ctx.peerDid || !ctx.trustedIssuers.includes(msg.fromId)) return undefined;
  if (ctx.fromNode !== undefined) {
    try {
      if (!await nodeIdMatchesDid(ctx.fromNode, msg.fromId)) return undefined;
    } catch { return undefined; }
  }
  if (Math.abs(ctx.now - msg.ts) > CAP_REVOKE_MAX_SKEW_MS) return undefined;
  const ids = msg.ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > CAP_REVOKE_MAX_IDS) return undefined;
  if (!ids.every((id) => typeof id === "string" && HEX32.test(id))) return undefined;
  if (!(await verifyMistlMessage(msg, msg.fromId))) return undefined;
  return msg as unknown as CapabilityRevoke;
}

/** True if `revoke` (verified) applies to `cap`: issuer of some link + id listed. */
export function revokeApplies(revoke: Pick<CapabilityRevoke, "fromId" | "ids">, cap: SignedCapability): boolean {
  for (let link: SignedCapability | undefined = cap; link; link = link.prf) {
    if (link.fromId === revoke.fromId && revoke.ids.includes(link.id)) return true;
  }
  return false;
}

/** Expiring issuer-scoped revocation records, including parent links. */
class CapabilityRevocationStore {
  private readonly entries = new Map<string, number>();
  constructor(private readonly now: () => number) {}

  apply(revoke: Pick<CapabilityRevoke, "fromId" | "ids">, known: readonly SignedCapability[]): void {
    this.prune();
    const now = this.now();
    for (const id of revoke.ids) {
      const key = `${revoke.fromId}\n${id}`;
      let exp = this.entries.get(key);
      for (const cap of known) {
        for (let link: SignedCapability | undefined = cap; link; link = link.prf) {
          if (link.id === id && link.fromId === revoke.fromId) exp = Math.max(exp ?? 0, link.exp);
        }
      }
      exp ??= now + CAPABILITY_MAX_VALIDITY_MS;
      if (exp <= now) continue;
      if (!this.entries.has(key) && this.entries.size >= CAP_MAX_PRESENTED * 4) {
        this.entries.delete(this.entries.keys().next().value!);
      }
      this.entries.set(key, exp);
    }
  }

  has(cap: SignedCapability): boolean {
    const now = this.now();
    for (let link: SignedCapability | undefined = cap; link; link = link.prf) {
      if ((this.entries.get(`${link.fromId}\n${link.id}`) ?? 0) > now) return true;
    }
    return false;
  }

  prune(): void {
    const now = this.now();
    for (const [key, exp] of this.entries) if (exp <= now) this.entries.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Holder-side presentation scheduler

export interface CapabilityTimers {
  now(): number;
  monotonicNow?(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const defaultCapabilityTimers: CapabilityTimers = {
  now: () => Date.now(),
  monotonicNow: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface CapabilityPresenterOptions {
  /** Our DID; held caps must have aud === selfDid. */
  selfDid: string;
  sendDirect(room: string, node: string, data: string): void | Promise<void>;
  timers?: CapabilityTimers;
  onError?(error: unknown): void;
  /** Local send completion only; mistl sends no registration ACK. */
  onPresented?(room: string, node: string, cap: SignedCapability): void;
}

interface PresentPeer {
  room: string;
  node: string;
  did: string;
  queue: SignedCapability[];
  /** Earliest time the next present may be sent. */
  nextSendAt: number;
  sendHandle?: unknown;
  refreshHandle?: unknown;
}

/** Recipients a cap should be presented to: leaf `to`, else the root issuer. */
export function capabilityRecipients(cap: SignedCapability): string[] {
  if (cap.to) return [...cap.to];
  let root = cap;
  while (root.prf) root = root.prf;
  return [root.fromId];
}

/**
 * Keeps held capabilities and presents the matching ones to each verified
 * peer: immediately on verification, then every 60 s; multiple caps for the
 * same peer are spaced 1.1 s apart (receivers rate-limit 1/s per peer).
 * Limits: held 256, per issuer 16, per peer 8 (most-recent-expiry first).
 */
export class CapabilityPresenter {
  private readonly held = new Map<string, SignedCapability>();
  private readonly peers = new Map<string, PresentPeer>();
  private readonly timers: CapabilityTimers;
  private readonly nextSendByNode = new Map<string, number>();
  private readonly revocations: CapabilityRevocationStore;
  private disposed = false;

  constructor(private readonly options: CapabilityPresenterOptions) {
    this.timers = options.timers ?? defaultCapabilityTimers;
    this.revocations = new CapabilityRevocationStore(() => this.timers.now());
  }

  get heldCapabilities(): SignedCapability[] {
    this.pruneExpired();
    return [...this.held.values()].map(copyCapability);
  }

  /**
   * Adds a cap the caller already verified (e.g. via verifyCapabilityDeliver).
   * Returns false when rejected by aud/expiry/limits.
   */
  add(cap: SignedCapability): boolean {
    if (this.disposed || cap.aud !== this.options.selfDid) return false;
    this.pruneExpired();
    if (this.timers.now() >= cap.exp || this.revocations.has(cap)) return false;
    cap = copyCapability(cap);
    const previous = this.held.get(cap.id);
    if (previous) {
      if (previous.fromId !== cap.fromId) return false;
      this.held.set(cap.id, cap);
      for (const peer of this.peers.values()) this.presentAll(peer);
      return true;
    }
    if (this.held.size >= CAP_MAX_HELD) return false;
    const sameIssuer = [...this.held.values()].filter((c) => c.fromId === cap.fromId).length;
    if (sameIssuer >= CAP_MAX_HELD_PER_ISSUER) return false;
    this.held.set(cap.id, cap);
    for (const peer of this.peers.values()) {
      if (capabilityRecipients(cap).includes(peer.did)) this.enqueue(peer, [cap]);
    }
    return true;
  }

  remove(id: string): boolean {
    return this.held.delete(id);
  }

  /** Applies a verified revoke to held caps; returns removed ids. */
  applyRevoke(revoke: Pick<CapabilityRevoke, "fromId" | "ids">): string[] {
    this.revocations.apply(revoke, [...this.held.values()]);
    const removed: string[] = [];
    for (const [id, cap] of this.held) {
      if (revokeApplies(revoke, cap)) {
        this.held.delete(id);
        removed.push(id);
      }
    }
    return removed;
  }

  /** A peer's DID verified (PeerAuthSession onVerifiedChange). */
  peerVerified(room: string, node: string, did: string): void {
    if (this.disposed) return;
    const key = `${room}\n${node}`;
    const existing = this.peers.get(key);
    if (existing && existing.did === did) return;
    if (existing) this.peerGone(room, node);
    const peer: PresentPeer = { room, node, did, queue: [], nextSendAt: this.elapsedNow() };
    this.peers.set(key, peer);
    this.presentAll(peer);
  }

  /** Peer lost / DID expired / room left. */
  peerGone(room: string, node: string): void {
    const key = `${room}\n${node}`;
    const peer = this.peers.get(key);
    if (!peer) return;
    if (peer.sendHandle !== undefined) this.timers.clearTimeout(peer.sendHandle);
    if (peer.refreshHandle !== undefined) this.timers.clearTimeout(peer.refreshHandle);
    this.peers.delete(key);
  }

  dispose(): void {
    this.disposed = true;
    for (const peer of [...this.peers.values()]) this.peerGone(peer.room, peer.node);
    this.held.clear();
  }

  /** Caps (≤8) that target `did`, longest-lived first. */
  capabilitiesFor(did: string): SignedCapability[] {
    return this.selectCapabilities(did).map(copyCapability);
  }

  private selectCapabilities(did: string): SignedCapability[] {
    this.pruneExpired();
    return [...this.held.values()]
      .filter((cap) => capabilityRecipients(cap).includes(did))
      .sort((a, b) => b.exp - a.exp)
      .slice(0, CAP_MAX_PER_PEER);
  }

  private presentAll(peer: PresentPeer): void {
    this.enqueue(peer, this.selectCapabilities(peer.did), true);
    if (peer.refreshHandle !== undefined) this.timers.clearTimeout(peer.refreshHandle);
    peer.refreshHandle = this.timers.setTimeout(() => {
      peer.refreshHandle = undefined;
      if (this.peers.get(`${peer.room}\n${peer.node}`) === peer) this.presentAll(peer);
    }, CAP_PRESENT_INTERVAL_MS);
  }

  private enqueue(peer: PresentPeer, caps: SignedCapability[], replace = false): void {
    if (replace) peer.queue = [];
    for (const cap of caps) {
      if (!peer.queue.some((c) => c.id === cap.id)) peer.queue.push(cap);
    }
    peer.queue = peer.queue.slice(0, CAP_MAX_PER_PEER);
    this.schedule(peer);
  }

  private schedule(peer: PresentPeer): void {
    if (peer.sendHandle !== undefined || peer.queue.length === 0) return;
    const now = this.elapsedNow();
    const delay = Math.max(0, peer.nextSendAt - now, (this.nextSendByNode.get(peer.node) ?? 0) - now);
    peer.sendHandle = this.timers.setTimeout(() => {
      peer.sendHandle = undefined;
      if (this.peers.get(`${peer.room}\n${peer.node}`) !== peer) return;
      if ((this.nextSendByNode.get(peer.node) ?? 0) > this.elapsedNow()) {
        this.schedule(peer);
        return;
      }
      const cap = peer.queue.shift();
      if (!cap) return;
      if (this.held.get(cap.id) === cap && this.timers.now() < cap.exp) {
        peer.nextSendAt = this.elapsedNow() + CAP_PRESENT_SPACING_MS;
        this.nextSendByNode.set(peer.node, peer.nextSendAt);
        try {
          void Promise.resolve(this.options.sendDirect(peer.room, peer.node, encodeCapabilityPresent(cap)))
            .then(() => {
              if (this.peers.get(`${peer.room}\n${peer.node}`) === peer) this.options.onPresented?.(peer.room, peer.node, copyCapability(cap));
            }).catch(e => this.options.onError?.(e));
        } catch (error) {
          this.options.onError?.(error);
        }
      }
      this.schedule(peer);
    }, delay);
  }

  private pruneExpired(): void {
    const now = this.timers.now();
    for (const [id, cap] of this.held) if (now >= cap.exp) this.held.delete(id);
    this.revocations.prune();
    const elapsed = this.elapsedNow();
    for (const [node, at] of this.nextSendByNode) if (at <= elapsed) this.nextSendByNode.delete(node);
  }

  private elapsedNow(): number { return this.timers.monotonicNow?.() ?? this.timers.now(); }
}

// ---------------------------------------------------------------------------
// Provider-side store of presented capabilities

/**
 * Stores verified presented caps keyed by transport node and grant id.
 * Limits: 1024 total, 8 per node; shared receive gate of one message/s/node.
 */
export class PresentedCapabilityStore {
  private readonly presented = new Map<string, { node: string; cap: SignedCapability }>();
  private readonly lastAt = new Map<string, number>();
  private readonly revocations: CapabilityRevocationStore;
  private readonly now: () => number;
  private readonly elapsedNow: () => number;

  constructor(now?: () => number, elapsedNow?: () => number) {
    this.now = now ?? (() => Date.now());
    this.elapsedNow = elapsedNow ?? now ?? (() => performance.now());
    this.revocations = new CapabilityRevocationStore(this.now);
  }

  get size(): number {
    this.prune();
    return this.presented.size;
  }

  /** Shared receive gate for present, deliver and revoke, keyed by transport node, not room. */
  allowReceive(node: string): boolean {
    const now = this.elapsedNow();
    for (const [k, at] of this.lastAt) if (now - at >= 1000) this.lastAt.delete(k);
    if (this.lastAt.has(node) || this.lastAt.size >= CAP_MAX_PRESENTED) return false;
    this.lastAt.set(node, now);
    return true;
  }

  /** Legacy name for the shared receive gate. */
  allowPresent(node: string): boolean { return this.allowReceive(node); }

  /** Adds a cap that passed verifyCapabilityPresent. */
  add(cap: SignedCapability, node = cap.aud): boolean {
    this.prune();
    if (cap.exp <= this.now() || this.isRevoked(cap)) return false;
    const key = JSON.stringify([node, cap.id]);
    this.presented.delete(key);
    const sameNode = [...this.presented].filter(([, entry]) => entry.node === node);
    if (sameNode.length >= CAP_MAX_PER_PEER) this.presented.delete(sameNode[0][0]);
    if (this.presented.size >= CAP_MAX_PRESENTED) {
      this.presented.delete(this.presented.keys().next().value!);
    }
    this.presented.set(key, { node, cap: copyCapability(cap) });
    return true;
  }

  /** Live caps held by `did`. */
  forHolder(did: string, node?: string): SignedCapability[] {
    this.prune();
    return [...this.presented.values()].filter(p => p.cap.aud === did && (node === undefined || p.node === node)).map(p => copyCapability(p.cap));
  }

  /** Issuers of live, already-trusted presented chains. */
  trustedChainIssuers(): string[] {
    this.prune();
    const issuers = new Set<string>();
    for (const { cap } of this.presented.values()) {
      for (let link: SignedCapability | undefined = cap; link; link = link.prf) issuers.add(link.fromId);
    }
    return [...issuers];
  }

  /** Applies a verified revoke (also blocks future presents of those ids by that issuer). */
  applyRevoke(revoke: Pick<CapabilityRevoke, "fromId" | "ids">, known: readonly SignedCapability[] = []): void {
    this.prune();
    const caps = [...known, ...[...this.presented.values()].map(p => p.cap)];
    this.revocations.apply(revoke, caps);
    this.prune();
  }

  isRevoked(cap: SignedCapability): boolean {
    return this.revocations.has(cap);
  }

  private prune(): void {
    const now = this.now();
    this.revocations.prune();
    for (const [key, { cap }] of this.presented) if (now >= cap.exp || this.isRevoked(cap)) this.presented.delete(key);
  }
}

/**
 * Local issued-capability journal and periodic revoke broadcaster.
 * Hosts can restore the issued records via add() and the revoked flag.
 */
export class IssuedCapabilityStore {
  private readonly issued = new Map<string, { cap: SignedCapability; revoked: boolean }>();
  private readonly timers: CapabilityTimers;
  private handle?: unknown;
  private waitingForRound = false;
  private running = false;
  private generation = 0;
  constructor(private readonly options: {
    identity: MistlSigningIdentity;
    broadcast(data: string): void | Promise<void>;
    timers?: CapabilityTimers;
    onError?(error: unknown): void;
  }) { this.timers = options.timers ?? defaultCapabilityTimers; }

  private prune(): void {
    for (const [id, record] of this.issued) if (record.cap.exp <= this.timers.now()) this.issued.delete(id);
  }

  get records(): Array<{ cap: SignedCapability; revoked: boolean }> {
    this.prune();
    return [...this.issued.values()].map(record => ({ cap: copyCapability(record.cap), revoked: record.revoked }));
  }

  add(cap: SignedCapability, revoked = false): boolean {
    this.prune();
    if (cap.fromId !== this.options.identity.did || cap.exp <= this.timers.now()) return false;
    const existing = this.issued.get(cap.id);
    if (!existing && this.issued.size >= CAP_MAX_ISSUED) return false;
    this.issued.set(cap.id, { cap: copyCapability(cap), revoked: revoked || !!existing?.revoked });
    return true;
  }

  isRevoked(cap: SignedCapability): boolean {
    this.prune();
    for (let link: SignedCapability | undefined = cap; link; link = link.prf) {
      if (link.fromId === this.options.identity.did && this.issued.get(link.id)?.revoked) return true;
    }
    return false;
  }

  revoke(id: string): boolean {
    this.prune();
    const record = this.issued.get(id);
    if (!record) return false;
    if (record.revoked) return true;
    record.revoked = true;
    // Wake an idle periodic loop for the new revocation.
    if (this.running && this.waitingForRound) {
      this.stop();
      this.start();
    }
    return true;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.round(++this.generation);
  }

  stop(): void {
    this.running = false;
    ++this.generation;
    if (this.handle !== undefined) this.timers.clearTimeout(this.handle);
    this.handle = undefined;
    this.waitingForRound = false;
  }

  private async round(generation: number): Promise<void> {
    const active = () => this.running && this.generation === generation;
    const elapsedNow = () => this.timers.monotonicNow?.() ?? this.timers.now();
    const started = elapsedNow();
    const ids = this.records.filter(r => r.revoked).map(r => r.cap.id);
    const send = async (offset: number): Promise<void> => {
      if (!active()) return;
      const chunk = ids.slice(offset, offset + CAP_REVOKE_MAX_IDS);
      try {
        if (chunk.length) {
          const revoke = await createCapabilityRevoke({ identity: this.options.identity, ids: chunk, now: this.timers.now() });
          if (active()) await this.options.broadcast(encodeCapabilityRevoke(revoke));
        }
      } catch (error) { this.options.onError?.(error); }
      if (!active()) return;
      const more = offset + CAP_REVOKE_MAX_IDS < ids.length;
      this.waitingForRound = !more;
      this.handle = this.timers.setTimeout(() => {
        this.handle = undefined;
        this.waitingForRound = false;
        if (more) void send(offset + CAP_REVOKE_MAX_IDS);
        else void this.round(generation);
      }, more ? CAP_PRESENT_SPACING_MS : Math.max(0, CAP_REVOKE_RESEND_INTERVAL_MS - (elapsedNow() - started)));
    };
    await send(0);
  }
}

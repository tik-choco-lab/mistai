// Grant v1 (`mist-grant`): a signed permission for one purpose. Spec:
// protocol/docs/plans/auth/grant.md, shared test vectors: auth-grant-v1.json.
// It replaces DelegationV1 and mistl-cap-v1. grant-exchange.ts sends and stores
// them for AI access; pairing, state records and renewal belong to mistseed.
import { isEd25519DidKey, verifyBytesWithDid } from "./didKey.js";
import { base64UrlUnpaddedToBytes, bytesToBase64UrlUnpadded, mistlCanonicalJson, signMistlBytes, type MistlSigningIdentity } from "./mistl-sign.js";
import { parseStrictJson, StrictJsonError, type StrictJsonReason } from "./strict-json.js";

export type GrantUse = "chat" | "profile" | "ai" | "escrow" | "tunnel" | "file-sign" | "agreement";
/** `device`: the holder is the issuer's own device. `guest`: the holder is somebody else. */
export type GrantRelation = "device" | "guest";

export interface GrantLimits {
  period: "day" | "month" | "total";
  max_requests?: number;
  max_output_chars?: number;
  max_stored_bytes?: number;
}

export interface GrantV1 {
  t: "mist-grant";
  v: 1;
  id: string;
  iss: string;
  aud: string;
  rel: GrantRelation;
  use: GrantUse;
  act: string[];
  res: string;
  nbf: number;
  exp: number;
  par: GrantV1 | null;
  to?: string[];
  lim?: GrantLimits;
  sig: string;
}

export type GrantRejectReason = StrictJsonReason | "size" | "depth" | "schema" | "unknown-purpose" | "unknown-action" | "rel" | "lifetime"
  | "time" | "audience" | "purpose" | "action" | "resource" | "verifier" | "revoked" | "attenuation" | "signature"
  | "untrusted-root" | "state-unavailable" | "state-conflict" | "state-stale" | "device-unlisted";

/** What the verifier knows from the state records of one issuer. */
export interface GrantIssuerState {
  /** Records without a number conflict; `devices` are the DIDs each one lists. */
  records: readonly { seq: number; ts: number; devices: readonly string[] }[];
  conflict: boolean;
  /** Every revocation ever seen, also from superseded or conflicting records: DID or grant id to the earliest time. */
  revokedDevices: ReadonlyMap<string, number>;
  revokedGrants: ReadonlyMap<string, number>;
  /** Set once another root succeeded this one; 0 invalidates everything it issued. */
  retiredAt: number | null;
}

export interface GrantCheck {
  /** Judged time in Unix ms. Defaults to now. */
  at?: number;
  /** `at` was proven by a timestamp authority (file signatures only). */
  timeProven?: boolean;
  /** DID proven by the peer session or by the signature. Never one looked up from a node ID. */
  holder: string;
  /** The verifier's own DID. */
  verifier: string;
  /** Must equal the purpose of the session that carried the request. */
  use: GrantUse;
  act: string;
  res: string;
  /** DIDs that may give permissions to others: usually the verifier itself. */
  trustedRoots: readonly string[];
  state?(issuer: string): GrantIssuerState | undefined;
}

export type GrantResult =
  /**
   * `person` acts, on the permission of `authority`. A chain of `device` grants
   * only tells who `person` is; check that DID against your own rules.
   * Count usage per `iss` and `id` in every link that has `lim`.
   */
  | { ok: true; holder: string; person: string; authority: string; links: readonly GrantV1[] }
  | { ok: false; reason: GrantRejectReason };

const DAY = 86_400_000;
const START_TOLERANCE = 2 * 60_000;
const STATE_SKEW = 5 * 60_000;
const MAX_BYTES = 8192;
const DOMAIN = "mist-grant/v1\n";
const LIMIT_KEYS = ["max_requests", "max_output_chars", "max_stored_bytes"] as const;
const encoder = new TextEncoder();

interface Purpose { act: readonly string[]; guest: boolean; maxMs: number; defaultMs: number; needsState?: boolean; conflictStops?: boolean; provable?: boolean }
const PURPOSES = new Map<string, Purpose>([
  ["chat", { act: ["post"], guest: false, maxMs: 14 * DAY, defaultMs: 14 * DAY }],
  ["profile", { act: ["publish"], guest: false, maxMs: 14 * DAY, defaultMs: 14 * DAY }],
  ["ai", { act: ["infer"], guest: true, maxMs: 14 * DAY, defaultMs: 7 * DAY }],
  ["escrow", { act: ["read", "write"], guest: true, maxMs: 14 * DAY, defaultMs: 7 * DAY }],
  ["tunnel", { act: ["connect", "stdio"], guest: true, maxMs: DAY, defaultMs: DAY, needsState: true, conflictStops: true }],
  ["file-sign", { act: ["sign"], guest: false, maxMs: 14 * DAY, defaultMs: 7 * DAY, conflictStops: true, provable: true }],
  ["agreement", { act: ["accept"], guest: false, maxMs: DAY, defaultMs: DAY, needsState: true, conflictStops: true, provable: true }],
]);

class Rejection extends Error { constructor(readonly reason: GrantRejectReason) { super(`grant rejected: ${reason}`); } }
function check(condition: unknown, reason: GrantRejectReason): asserts condition { if (!condition) throw new Rejection(reason); }

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isDid = (value: unknown): value is string => typeof value === "string" && isEd25519DidKey(value);
const hasKeys = (value: unknown, required: readonly string[], optional: readonly string[]): value is Fields => isObject(value) &&
  required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
const isAscending = (list: readonly string[]) => list.every((value, i) => i === 0 || list[i - 1] < value);
const isList = (value: unknown, test: (item: unknown) => boolean): value is string[] =>
  Array.isArray(value) && value.length >= 1 && value.length <= 8 && value.every(test) && isAscending(value as string[]);

function isResource(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 512) return false;
  if (value === "*") return true;
  const parts = value.split("/");
  return parts.length <= 8 && parts.every((part, i) => (part === "*" && i > 0 && i === parts.length - 1) ||
    (/^(?:[A-Za-z0-9._~:-]|%[0-9A-F]{2})+$/.test(part) &&
      [...part.matchAll(/%(..)/g)].every(([, hex]) => !/[A-Za-z0-9._~:-]/.test(String.fromCharCode(parseInt(hex, 16))))));
}

const covers = (parent: string, child: string) => parent === "*" || parent === child || (parent.endsWith("/*") && child.startsWith(parent.slice(0, -1)));

function signatureBytes(value: unknown): Uint8Array | undefined {
  const bytes = typeof value === "string" ? base64UrlUnpaddedToBytes(value) : undefined;
  return bytes?.length === 64 && bytesToBase64UrlUnpadded(bytes) === value ? bytes : undefined;
}

const isLimits = (value: unknown) => hasKeys(value, ["period"], LIMIT_KEYS) && ["day", "month", "total"].includes(value.period as string) &&
  Object.keys(value).length >= 2 && LIMIT_KEYS.every(key => !Object.hasOwn(value, key) || isTime(value[key]));

/** The grant and its parents, each valid on its own. */
function parseLinks(raw: Uint8Array): GrantV1[] {
  check(raw.length <= MAX_BYTES, "size");
  const links: GrantV1[] = [];
  for (let next: unknown = parseStrictJson(raw); links.length === 0 || next !== null;) {
    check(links.length < 3, "depth");
    const g: unknown = next;
    check(hasKeys(g, ["t", "v", "id", "iss", "aud", "rel", "use", "act", "res", "nbf", "exp", "par", "sig"], ["to", "lim"]) &&
      g.t === "mist-grant" && g.v === 1 && typeof g.id === "string" && /^[0-9a-f]{32}$/.test(g.id) &&
      isDid(g.iss) && isDid(g.aud) && g.iss !== g.aud && (g.rel === "device" || g.rel === "guest") && typeof g.use === "string" &&
      isList(g.act, item => typeof item === "string") && isResource(g.res) && isTime(g.nbf) && isTime(g.exp) && g.nbf < g.exp &&
      (g.par === null || isObject(g.par)) && signatureBytes(g.sig) &&
      (!Object.hasOwn(g, "to") || isList(g.to, isDid)) && (!Object.hasOwn(g, "lim") || isLimits(g.lim)), "schema");
    const link = g as unknown as GrantV1;
    const purpose = PURPOSES.get(link.use);
    check(purpose, "unknown-purpose");
    check(link.act.every(act => purpose.act.includes(act)), "unknown-action");
    check(link.rel === "guest" ? purpose.guest : link.par?.rel !== "device", "rel");
    check(link.exp - link.nbf <= purpose.maxMs, "lifetime");
    links.push(link);
    next = link.par;
  }
  return links;
}

function isWithin(child: GrantV1, parent: GrantV1): boolean {
  const { lim } = parent;
  return child.iss === parent.aud && child.use === parent.use && child.act.every(act => parent.act.includes(act)) && covers(parent.res, child.res) &&
    child.nbf >= parent.nbf && child.exp <= parent.exp && (!parent.to || !!child.to?.every(did => parent.to!.includes(did))) &&
    (!lim || (child.lim?.period === lim.period && LIMIT_KEYS.every(key => lim[key] === undefined || (child.lim![key] ?? Infinity) <= lim[key])));
}

function signingBytes(grant: Omit<GrantV1, "sig"> & { sig?: string }): Uint8Array {
  const { sig: _sig, ...unsigned } = grant;
  return encoder.encode(DOMAIN + mistlCanonicalJson(unsigned));
}

/**
 * The grant and its parents if every link is well formed, signed by its issuer
 * and no wider than its parent. Says nothing about time, revocation or trust:
 * use verifyGrant() to decide on a request.
 */
export async function checkGrant(raw: Uint8Array | string): Promise<GrantV1[] | undefined> {
  try {
    const links = parseLinks(typeof raw === "string" ? encoder.encode(raw) : raw);
    for (const [i, link] of links.entries()) {
      check(i + 1 === links.length || isWithin(link, links[i + 1]), "attenuation");
      check(await verifyBytesWithDid(link.iss, signingBytes(link), signatureBytes(link.sig)!), "signature");
    }
    return links;
  } catch (error) {
    if (error instanceof Rejection || error instanceof StrictJsonError) return undefined;
    throw error;
  }
}

/**
 * Checks a grant exactly as received. Without `state` nothing is known about
 * revocations: `tunnel` and `agreement` are refused, other purposes stay valid
 * until they expire.
 */
export async function verifyGrant(raw: Uint8Array | string, options: GrantCheck): Promise<GrantResult> {
  const { at = Date.now(), timeProven = false, use, trustedRoots } = options;
  try {
    const links = parseLinks(typeof raw === "string" ? encoder.encode(raw) : raw);
    const states = new Map(links.map(({ iss }) => [iss, options.state?.(iss)]));
    const purpose = PURPOSES.get(use);
    let holder = options.holder;
    for (const [i, link] of links.entries()) {
      check(at >= link.nbf - START_TOLERANCE && at < link.exp, "time");
      check(link.aud === holder, "audience");
      check(link.use === use, "purpose");
      check(link.act.includes(options.act), "action");
      check(covers(link.res, options.res), "resource");
      check(!link.to || link.to.includes(options.verifier), "verifier");
      for (const { iss } of links.slice(i)) {
        const state = states.get(iss);
        for (const time of [state?.revokedDevices.get(link.aud), state?.revokedGrants.get(link.id), state?.retiredAt]) {
          if (time !== undefined && time !== null) check(purpose!.provable && timeProven && at < time, "revoked");
        }
      }
      check(i + 1 === links.length || isWithin(link, links[i + 1]), "attenuation");
      check(await verifyBytesWithDid(link.iss, signingBytes(link), signatureBytes(link.sig)!), "signature");
      holder = link.iss;
    }
    const fromRoot = [...links].reverse();
    const authority = fromRoot[0].iss;
    check(links.every(link => link.rel === "device") || trustedRoots.includes(authority), "untrusted-root");
    for (const issuer of new Set([authority, ...fromRoot.filter(link => link.rel === "device").map(link => link.iss)])) {
      const state = states.get(issuer);
      const latest = state?.records.filter(record => record.ts <= at + STATE_SKEW).reduce<GrantIssuerState["records"][number] | undefined>(
        (best, record) => !best || record.seq > best.seq ? record : best, undefined);
      if (purpose!.needsState) check(latest, "state-unavailable");
      if (purpose!.conflictStops) check(!state?.conflict, "state-conflict");
      if (!purpose!.needsState) continue;
      check(latest!.ts >= at - DAY, "state-stale");
      check(links.every(link => link.iss !== issuer || link.rel !== "device" || latest!.devices.includes(link.aud)), "device-unlisted");
    }
    const person = fromRoot.reduce((did, link) => link.rel === "guest" ? link.aud : did, authority);
    return { ok: true, holder: options.holder, person, authority, links };
  } catch (error) {
    if (error instanceof Rejection || error instanceof StrictJsonError) return { ok: false, reason: error.reason };
    throw error;
  }
}

export interface IssueGrantOptions extends Pick<GrantV1, "aud" | "rel" | "use" | "act"> {
  /** Defaults to `*`. */
  res?: string;
  /** Start in Unix ms. Defaults to now, or the start of `par` if that is later. */
  nbf?: number;
  /** Defaults to 14 days for `chat` and `profile`, 24 hours for `tunnel` and `agreement`, 7 days for the others, but never past the end of `par`. */
  ttlMs?: number;
  par?: GrantV1;
  to?: readonly string[];
  lim?: GrantLimits;
}

/** Signs a grant. Throws if it breaks a rule that every verifier would apply. */
export async function issueGrant(identity: MistlSigningIdentity, options: IssueGrantOptions): Promise<GrantV1> {
  const { par = null, to, lim } = options;
  const nbf = options.nbf ?? Math.max(Date.now(), par?.nbf ?? 0);
  const ttl = options.ttlMs ?? PURPOSES.get(options.use)?.defaultMs ?? DAY;
  const unsigned: Omit<GrantV1, "sig"> = {
    t: "mist-grant", v: 1, id: Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join(""),
    iss: identity.did, aud: options.aud, rel: options.rel, use: options.use, act: [...options.act].sort(), res: options.res ?? "*",
    nbf, exp: options.ttlMs === undefined && par ? Math.min(nbf + ttl, par.exp) : nbf + ttl, par,
    // An inherited narrowing must be repeated, or the child would be wider than its parent.
    ...(to || par?.to ? { to: [...(to ?? par!.to!)].sort() } : {}), ...(lim || par?.lim ? { lim: { ...(lim ?? par!.lim!) } } : {}),
  };
  const grant: GrantV1 = { ...unsigned, sig: bytesToBase64UrlUnpadded(await signMistlBytes(identity, signingBytes(unsigned))) };
  const links = parseLinks(encoder.encode(mistlCanonicalJson(grant)));
  check(links.length === 1 || isWithin(links[0], links[1]), "attenuation");
  return grant;
}

/** The form to store or send. */
export function encodeGrant(grant: GrantV1): Uint8Array { return encoder.encode(mistlCanonicalJson(grant)); }

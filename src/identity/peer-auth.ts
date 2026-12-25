// mistl DID peer auth (`mistl-did-hello-v1`), transport-agnostic.
// Port of mistl src/net/peer_auth.rs + src/identity/mod.rs per
// .agents/mistl-follow/spec.md "DID hello wire" / "Handshake".
//
// Wire: UTF-8 JSON, keyed by `t` (no v/type/kind), reliable delivery,
// max 2048 bytes. Fields: t, room, node, fromId, ts, nonce, re?, signature.
// Verified DID is bound to (room, transport sender node) and expires after
// 120 s unless refreshed by a newer hello (peers broadcast every 30 s).
import {
  isMistlDid,
  isMistlSignature,
  isPlainObject,
  mistlCanonicalJson,
  nodeIdForDid,
  nodeIdMatchesDid,
  nodeIdsForDid,
  parseMistlWire,
  randomHex128,
  signMistlMessage,
  utf8Length,
  verifyMistlMessage,
  type MistlSigningIdentity,
} from "./mistl-sign.js";

export const DID_HELLO_TYPE = "mistl-did-hello-v1";
export const DID_HELLO_MAX_BYTES = 2048;
export const DID_HELLO_MAX_SKEW_MS = 120_000;
export const DID_HELLO_NONCE_MAX_BYTES = 64;
export const PEER_AUTH_BROADCAST_INTERVAL_MS = 30_000;
export const PEER_AUTH_VERIFIED_TTL_MS = 120_000;
export const PEER_AUTH_REPLY_MIN_INTERVAL_MS = 10_000;
export const PEER_AUTH_MAX_PEERS = 1024;
export const PEER_AUTH_MAX_PEERS_PER_ROOM = 256;
export const PEER_AUTH_NONCE_CACHE_SIZE = 4096;
export const PEER_AUTH_NONCE_TTL_MS = 2 * DID_HELLO_MAX_SKEW_MS;

export interface DidHello {
  t: typeof DID_HELLO_TYPE;
  room: string;
  node: string;
  fromId: string;
  ts: number;
  nonce: string;
  re: boolean;
  /** Purposes the sender runs peer sessions for. */
  ses?: unknown;
  signature: string;
  /** Unknown fields are allowed and covered by the signature. */
  [extra: string]: unknown;
}

export interface CreateDidHelloOptions {
  identity: MistlSigningIdentity;
  room: string;
  /** Local transport node id (normally `await nodeIdForDid(identity.did)`). */
  node: string;
  re: boolean;
  /** Unix ms; defaults to Date.now(). */
  now?: number;
  /** Defaults to 128-bit random as 32 lowercase hex. */
  nonce?: string;
  /** Purposes the sender runs peer sessions for. Receivers then drop its plain text for them. */
  ses?: readonly string[];
}

export async function createDidHello(options: CreateDidHelloOptions): Promise<DidHello> {
  const nonce = options.nonce ?? randomHex128();
  const nonceBytes = utf8Length(nonce);
  if (nonceBytes < 1 || nonceBytes > DID_HELLO_NONCE_MAX_BYTES) throw new Error("hello nonce must be 1-64 bytes");
  if (!isMistlDid(options.identity.did)) throw new Error("identity must be an Ed25519 did:key");
  if (options.node !== await nodeIdForDid(options.identity.did)) throw new Error("node must match identity DID");
  const ts = Math.floor(options.now ?? Date.now());
  if (!Number.isSafeInteger(ts) || ts < 0) throw new Error("invalid hello timestamp");
  const hello = (await signMistlMessage(options.identity, {
    t: DID_HELLO_TYPE,
    room: options.room,
    node: options.node,
    fromId: options.identity.did,
    ts,
    nonce,
    re: options.re,
    ...(options.ses ? { ses: [...options.ses] } : {}),
  })) as DidHello;
  if (utf8Length(mistlCanonicalJson(hello)) > DID_HELLO_MAX_BYTES) throw new Error("hello exceeds 2048 bytes");
  return hello;
}

export function encodeDidHello(hello: DidHello): string {
  return JSON.stringify(hello);
}

export type DidHelloRejectReason =
  | "malformed"
  | "too_large"
  | "wrong_type"
  | "room_mismatch"
  | "node_mismatch"
  | "bad_did"
  | "bad_ts"
  | "clock_skew"
  | "bad_nonce"
  | "bad_signature"
  | "replay"
  | "did_mismatch"
  | "full";

export type DidHelloVerifyResult =
  | { ok: true; hello: DidHello; did: string; re: boolean }
  | { ok: false; reason: DidHelloRejectReason };

export interface VerifyDidHelloContext {
  /** Room the message was received in. */
  room: string;
  /** Transport-level sender node id (NOT taken from the message). */
  fromNode: string;
  /** Unix ms. */
  now: number;
  /** Replay cache; consulted only after the signature verified. */
  nonceCache?: DidHelloNonceCache;
}

/** Routing parse limit: bigger payloads are never treated as hellos. */
const ROUTING_MAX_BYTES = 64 * 1024;

/**
 * Routing check: true when `data` is (string/bytes/object) JSON whose
 * top-level `t` is `mistl-did-hello-v1`. Oversized hellos (≤64 KiB) still
 * count so they are consumed and rejected, not forwarded to AI handlers.
 */
export function isDidHelloWire(data: unknown): boolean {
  if (isPlainObject(data)) return data.t === DID_HELLO_TYPE;
  return parseMistlWire(data, ROUTING_MAX_BYTES)?.t === DID_HELLO_TYPE;
}

/**
 * Full receive-side check. `msg` may be the raw string/bytes (size enforced
 * on the actual wire bytes) or an already-parsed object (size enforced on
 * its JSON re-serialization). Never throws.
 */
export async function checkDidHello(msg: unknown, ctx: VerifyDidHelloContext): Promise<DidHelloVerifyResult> {
  const parsed = parseMistlWire(msg, DID_HELLO_MAX_BYTES);
  if (!parsed) {
    const tooLarge =
      (typeof msg === "string" && utf8Length(msg) > DID_HELLO_MAX_BYTES) ||
      (msg instanceof Uint8Array && msg.length > DID_HELLO_MAX_BYTES) ||
      (isPlainObject(msg) && safeJsonLength(msg) > DID_HELLO_MAX_BYTES);
    return { ok: false, reason: tooLarge ? "too_large" : "malformed" };
  }
  if (parsed.t !== DID_HELLO_TYPE) return { ok: false, reason: "wrong_type" };
  if (["type", "v", "kind"].some(key => Object.hasOwn(parsed, key))) return { ok: false, reason: "malformed" };
  if (typeof parsed.room !== "string" || parsed.room !== ctx.room) return { ok: false, reason: "room_mismatch" };
  if (typeof parsed.node !== "string" || parsed.node !== ctx.fromNode) return { ok: false, reason: "node_mismatch" };
  if (!isMistlDid(parsed.fromId)) return { ok: false, reason: "bad_did" };
  try {
    if (!await nodeIdMatchesDid(ctx.fromNode, parsed.fromId)) return { ok: false, reason: "did_mismatch" };
  } catch {
    return { ok: false, reason: "bad_did" };
  }
  const ts = parsed.ts;
  if (typeof ts !== "number" || !Number.isSafeInteger(ts) || ts < 0) return { ok: false, reason: "bad_ts" };
  if (!Number.isFinite(ctx.now)) return { ok: false, reason: "clock_skew" };
  if (Math.abs(ctx.now - ts) > DID_HELLO_MAX_SKEW_MS) return { ok: false, reason: "clock_skew" };
  const nonce = parsed.nonce;
  if (typeof nonce !== "string") return { ok: false, reason: "bad_nonce" };
  const nonceBytes = utf8Length(nonce);
  if (nonceBytes < 1 || nonceBytes > DID_HELLO_NONCE_MAX_BYTES) return { ok: false, reason: "bad_nonce" };
  if (!isMistlSignature(parsed.signature)) return { ok: false, reason: "bad_signature" };
  if (!(await verifyMistlMessage(parsed, parsed.fromId))) return { ok: false, reason: "bad_signature" };
  if (ctx.nonceCache && !ctx.nonceCache.checkAndInsert(ctx.fromNode, nonce)) return { ok: false, reason: "replay" };
  // `re`: missing or wrong type → false (still signed as-is).
  const re = parsed.re === true;
  return { ok: true, hello: parsed as DidHello, did: parsed.fromId, re };
}

/** Boolean form of checkDidHello. */
export async function verifyDidHello(msg: unknown, ctx: VerifyDidHelloContext): Promise<boolean> {
  return (await checkDidHello(msg, ctx)).ok;
}

function safeJsonLength(value: unknown): number {
  try {
    return utf8Length(JSON.stringify(value));
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * Bounded FIFO of seen (node, nonce) pairs, retained for 240 seconds.
 */
export class DidHelloNonceCache {
  private readonly entries = new Map<string, number>();
  constructor(readonly capacity: number = PEER_AUTH_NONCE_CACHE_SIZE,
    private readonly now: () => number = () => performance.now()) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error("nonce cache capacity must be a positive integer");
  }

  get size(): number {
    this.prune();
    return this.entries.size;
  }

  has(node: string, nonce: string): boolean {
    this.prune();
    return this.entries.has(`${node}\n${nonce}`);
  }

  /** Inserts the pair; returns false if it was already present (replay). */
  checkAndInsert(node: string, nonce: string): boolean {
    this.prune();
    const key = `${node}\n${nonce}`;
    if (this.entries.has(key)) return false;
    this.entries.set(key, this.now());
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
    return true;
  }

  private prune(): void {
    const now = this.now();
    for (const [key, at] of this.entries) {
      if (now - at <= PEER_AUTH_NONCE_TTL_MS) break;
      this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

// ---------------------------------------------------------------------------
// Session

export interface PeerAuthTransport {
  /** Reliable direct send to one peer in a room. */
  sendDirect(room: string, node: string, data: string): void | Promise<void>;
  /** Reliable send to every peer of a room. */
  broadcast(room: string, data: string): void | Promise<void>;
}

export interface PeerAuthTimers {
  now(): number;
  /** Monotonic time for elapsed durations; legacy fake timers may omit it. */
  monotonicNow?(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const defaultPeerAuthTimers: PeerAuthTimers = {
  now: () => Date.now(),
  monotonicNow: () => performance.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export interface VerifiedPeerChange {
  room: string;
  node: string;
  /** New verified DID, or undefined when it was dropped/expired. */
  did: string | undefined;
  previousDid: string | undefined;
  reason: "verified" | "expired" | "disconnected" | "left" | "replaced";
}

export interface PeerAuthSessionOptions {
  identity: MistlSigningIdentity;
  /** Local node id; must equal what the transport reports as our sender id. */
  node: string;
  transport: PeerAuthTransport;
  /** Whether this session owns outgoing hello traffic for the room. */
  canSendHello?(room: string): boolean;
  /** Peer session purposes to announce as `ses`, read for each hello. */
  sessions?: readonly string[] | ((room: string) => readonly string[]);
  /** Every accepted hello, before the reply and onVerifiedChange. */
  onHello?(room: string, node: string, hello: DidHello): void;
  timers?: PeerAuthTimers;
  onVerifiedChange?(change: VerifiedPeerChange): void;
  /** Called on rejected hellos (diagnostics only). */
  onReject?(room: string, node: string, reason: DidHelloRejectReason): void;
  /** Called on send failures (transport errors are otherwise swallowed). */
  onError?(error: unknown): void;
  limits?: { maxPeers?: number; maxPeersPerRoom?: number; nonceCacheSize?: number };
}

interface VerifiedEntry {
  did: string;
  /** All node ids of the DID, so rules written for one form cover the other. */
  nodeIds: readonly string[];
  expiresAt: number;
}

const peerKey = (room: string, node: string) => JSON.stringify([room, node]);

/**
 * Drives the hello handshake for one local identity across many rooms.
 * The host wires transport events into joinRoom / peerConnected /
 * peerDisconnected / leaveRoom / handleMessage, and reads verifiedDid().
 */
export class PeerAuthSession {
  private readonly timers: PeerAuthTimers;
  private readonly rooms = new Set<string>();
  /** room → node → entry */
  private readonly verified = new Map<string, Map<string, VerifiedEntry>>();
  private verifiedCount = 0;
  private readonly lastReplyAt = new Map<string, number>();
  private readonly pending = new Map<string, Set<object>>();
  private readonly nonceCache: DidHelloNonceCache;
  private readonly maxPeers: number;
  private readonly maxPeersPerRoom: number;
  private intervalHandle: unknown;
  private disposed = false;

  constructor(private readonly options: PeerAuthSessionOptions) {
    if (!isMistlDid(options.identity.did)) throw new Error("PeerAuthSession identity must be an Ed25519 did:key");
    this.timers = options.timers ?? defaultPeerAuthTimers;
    this.nonceCache = new DidHelloNonceCache(options.limits?.nonceCacheSize ?? PEER_AUTH_NONCE_CACHE_SIZE, () => this.elapsedNow());
    this.maxPeers = options.limits?.maxPeers ?? PEER_AUTH_MAX_PEERS;
    this.maxPeersPerRoom = options.limits?.maxPeersPerRoom ?? PEER_AUTH_MAX_PEERS_PER_ROOM;
  }

  get did(): string {
    return this.options.identity.did;
  }

  /** Starts the 30 s broadcast / expiry sweep timer (idempotent). */
  async start(): Promise<void> {
    if (this.disposed || this.intervalHandle !== undefined) return;
    this.intervalHandle = this.timers.setInterval(() => void this.tick(), PEER_AUTH_BROADCAST_INTERVAL_MS);
    await this.tick();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.intervalHandle !== undefined) this.timers.clearInterval(this.intervalHandle);
    this.intervalHandle = undefined;
    for (const room of [...this.rooms]) this.leaveRoom(room);
  }

  /** Room joined: send `re:false` directly to each already-known peer. */
  async joinRoom(room: string, peers: readonly string[] = []): Promise<void> {
    if (this.disposed) return;
    this.rooms.add(room);
    await Promise.all(peers.map((node) => this.sendHello(room, node, false)));
  }

  /** Room left: drop every verified DID in it. */
  leaveRoom(room: string): void {
    this.rooms.delete(room);
    const map = this.verified.get(room);
    if (map) {
      for (const node of [...map.keys()]) this.drop(room, node, "left");
    }
    for (const key of [...this.lastReplyAt.keys()]) {
      if (JSON.parse(key)[0] === room) this.lastReplyAt.delete(key);
    }
    for (const key of this.pending.keys()) if (JSON.parse(key)[0] === room) this.pending.delete(key);
  }

  /** New transport connection to `node` in `room`: send `re:false`. */
  async peerConnected(room: string, node: string): Promise<void> {
    if (this.disposed || !this.rooms.has(room)) return;
    await this.sendHello(room, node, false);
  }

  /** Disconnected: drop the binding (all rooms when `room` omitted). */
  peerDisconnected(node: string, room?: string): void {
    const rooms = room === undefined ? [...this.rooms] : [room];
    for (const r of rooms) {
      this.drop(r, node, "disconnected");
      this.lastReplyAt.delete(peerKey(r, node));
      this.pending.delete(peerKey(r, node));
    }
  }

  /**
   * Feeds an incoming message. Returns false when it is not a DID hello (so
   * the host can route it elsewhere); true when it was consumed (accepted
   * or rejected).
   */
  async handleMessage(room: string, fromNode: string, data: unknown): Promise<boolean> {
    if (!isDidHelloWire(data)) return false;
    if (this.disposed || !this.rooms.has(room)) return true;
    const key = peerKey(room, fromNode);
    let pending = this.pending.get(key);
    if (!pending) this.pending.set(key, pending = new Set());
    const ticket = {};
    pending.add(ticket);
    const result = await checkDidHello(data, { room, fromNode, now: this.timers.now() });
    const nodeIds = result.ok ? await nodeIdsForDid(result.did) : [];
    if (this.pending.get(key) !== pending) return true;
    pending.delete(ticket);
    if (!pending.size) this.pending.delete(key);
    if (!result.ok) {
      this.options.onReject?.(room, fromNode, result.reason);
      return true;
    }
    if (this.disposed || !this.rooms.has(room)) return true;
    const now = this.elapsedNow();
    this.sweep();
    if (this.nonceCache.has(fromNode, result.hello.nonce)) {
      this.options.onReject?.(room, fromNode, "replay");
      return true;
    }
    const isNew = !this.verified.get(room)?.has(fromNode);
    const rejection = this.store(room, fromNode, result.did, nodeIds, now + PEER_AUTH_VERIFIED_TTL_MS);
    if (rejection) {
      this.options.onReject?.(room, fromNode, rejection);
      return true;
    }
    this.nonceCache.checkAndInsert(fromNode, result.hello.nonce);
    try { this.options.onHello?.(room, fromNode, result.hello); } catch (error) { this.options.onError?.(error); }
    if (!result.re) {
      const last = this.lastReplyAt.get(key);
      if ((last === undefined || now - last >= PEER_AUTH_REPLY_MIN_INTERVAL_MS) &&
          this.replySlotAvailable(key, now)) {
        this.lastReplyAt.set(key, now);
        await this.sendHello(room, fromNode, true);
      }
    }
    if (isNew && this.verifiedDid(room, fromNode) === result.did) {
      this.notify({ room, node: fromNode, did: result.did, previousDid: undefined, reason: "verified" });
    }
    return true;
  }

  /** Verified DID for (room, node), or undefined (expired entries are dropped). */
  verifiedDid(room: string, node: string): string | undefined {
    const entry = this.verified.get(room)?.get(node);
    if (!entry) return undefined;
    if (this.elapsedNow() > entry.expiresAt) {
      this.drop(room, node, "expired");
      return undefined;
    }
    return entry.did;
  }

  /** Every node id the verified DID may use (64-bit first), or [] when unverified. */
  verifiedNodeIds(room: string, node: string): readonly string[] {
    return this.verifiedDid(room, node) === undefined ? [] : this.verified.get(room)?.get(node)?.nodeIds ?? [];
  }

  /** Snapshot of live verified peers in a room. */
  verifiedPeers(room: string): Array<{ node: string; did: string }> {
    this.sweep();
    return [...(this.verified.get(room) ?? new Map<string, VerifiedEntry>()).entries()].map(([node, e]) => ({ node, did: e.did }));
  }

  /** Periodic work: expire stale entries and broadcast a fresh hello per room. */
  async tick(): Promise<void> {
    if (this.disposed) return;
    this.sweep();
    await Promise.all([...this.rooms].map((room) => this.broadcastHello(room)));
  }

  private async broadcastHello(room: string): Promise<void> {
    try {
      if (this.options.canSendHello?.(room) === false) return;
      const hello = await createDidHello({ identity: this.options.identity, room, node: this.options.node, re: false, now: this.timers.now(), ses: this.announcedSessions(room) });
      if (!this.disposed && this.rooms.has(room)) await this.options.transport.broadcast(room, encodeDidHello(hello));
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  private async sendHello(room: string, node: string, re: boolean): Promise<void> {
    try {
      if (this.options.canSendHello?.(room) === false) return;
      const hello = await createDidHello({ identity: this.options.identity, room, node: this.options.node, re, now: this.timers.now(), ses: this.announcedSessions(room) });
      if (!this.disposed && this.rooms.has(room)) await this.options.transport.sendDirect(room, node, encodeDidHello(hello));
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  private announcedSessions(room: string): readonly string[] | undefined {
    const { sessions } = this.options;
    return typeof sessions === "function" ? sessions(room) : sessions;
  }

  private sweep(): void {
    const now = this.elapsedNow();
    for (const [room, map] of [...this.verified]) {
      for (const [node, entry] of [...map]) {
        if (now > entry.expiresAt) this.drop(room, node, "expired");
      }
    }
  }

  private elapsedNow(): number {
    return this.timers.monotonicNow?.() ?? this.timers.now();
  }

  private store(room: string, node: string, did: string, nodeIds: readonly string[], expiresAt: number): DidHelloRejectReason | undefined {
    let map = this.verified.get(room);
    const existing = map?.get(node);
    if (existing) {
      if (existing.did !== did) return "did_mismatch";
      existing.expiresAt = expiresAt;
      return;
    }
    if (this.verifiedCount >= this.maxPeers || (map?.size ?? 0) >= this.maxPeersPerRoom) {
      this.sweep();
      map = this.verified.get(room);
      // Full: refuse new bindings rather than evicting live ones (an attacker
      // flooding fresh identities must not push out authenticated peers).
      if (this.verifiedCount >= this.maxPeers || (map?.size ?? 0) >= this.maxPeersPerRoom) return "full";
    }
    if (!map) {
      map = new Map();
      this.verified.set(room, map);
    }
    map.set(node, { did, nodeIds, expiresAt });
    this.verifiedCount += 1;
  }

  private drop(room: string, node: string, reason: VerifiedPeerChange["reason"]): void {
    const map = this.verified.get(room);
    const entry = map?.get(node);
    if (!map || !entry) return;
    map.delete(node);
    if (map.size === 0) this.verified.delete(room);
    this.verifiedCount -= 1;
    this.notify({ room, node, did: undefined, previousDid: entry.did, reason });
  }

  private replySlotAvailable(key: string, now: number): boolean {
    if (this.lastReplyAt.has(key) || this.lastReplyAt.size < PEER_AUTH_MAX_PEERS) return true;
    for (const [k, at] of this.lastReplyAt) if (now - at >= PEER_AUTH_REPLY_MIN_INTERVAL_MS) this.lastReplyAt.delete(k);
    return this.lastReplyAt.size < PEER_AUTH_MAX_PEERS;
  }

  private notify(change: VerifiedPeerChange): void {
    try {
      this.options.onVerifiedChange?.(change);
    } catch (error) {
      this.options.onError?.(error);
    }
  }
}

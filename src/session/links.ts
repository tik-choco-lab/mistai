// Session state, without a clock, timers or a transport of its own. Port of
// mistl src/net/session/links.rs; the spec is protocol docs/plans/auth/session.md.
//
// Everything arriving here is attributed to a node id the sender states
// itself. Until a handshake completes, such a frame may use up limits and
// abort the one handshake whose random id it names, nothing more. It never
// ends an established session.
import { verifyBytesWithDid } from "../identity/didKey.js";
import {
  base64UrlUnpaddedToBytes, bytesToBase64UrlUnpadded, compareUtf8, isMistlDid, isMistlSignature, isPlainObject,
  nodeIdMatchesDid, nodeIdsForDid, signMistlBytes, type MistlSigningIdentity,
} from "../identity/mistl-sign.js";
import { concatBytes, NoiseXX, RESERVED_NONCE, type NoiseCipher, type NoiseRole, type NoiseTransport } from "./noise.js";
import { createAuthenticatedPeer, type AuthenticatedPeer } from "./peer.js";

/** Part of the handshake, so a session cannot stand in for another purpose. */
export const SESSION_PURPOSES = ["tunnel", "ai", "escrow", "capability", "chat", "profile"] as const;
export type SessionPurpose = (typeof SESSION_PURPOSES)[number];

/** No JSON message starts with a zero byte, so peers without sessions ignore these frames. */
const MAGIC = Uint8Array.of(0, 0x6d, 0x73, 1);
const INIT = 1, RESPONSE = 2, FINISH = 3, ACCEPT = 4, DATA = 5, RESET = 6;
const SID_LENGTH = 16;
const HEADER_LENGTH = MAGIC.length + 1 + SID_LENGTH;
const MAX_HANDSHAKE_BODY = 2048;
const FINISH_NOISE_LENGTH = 64;
const MAX_SEALED_BINDING = 1040;

const WHOLE = 0, PART = 1;
const PART_HEADER_LENGTH = 9;
const MAX_CHUNK = 32 * 1024;
const MAX_PARTS = 256;
export const MAX_SESSION_MESSAGE = MAX_CHUNK * MAX_PARTS;
const MAX_PARTIAL_MESSAGES = 4;
const REPLAY_WINDOW = 2048n;

const HANDSHAKE_TIMEOUT_MS = 10_000;
/** After this, the next message also starts a new handshake. */
const REKEY_AFTER_MS = 30 * 60_000;
const REKEY_MESSAGES = 1n << 30n;
/** Sessions this old neither send nor receive. */
const MAX_AGE_MS = 60 * 60_000;
/** Both sides started at once if their sessions are this close together. */
const SIMULTANEOUS_MS = 10_000;

const MAX_SESSIONS_PER_LINK = 4;
const MAX_RESPONSES_PER_LINK = 4;
const MAX_RESPONSES_PER_ROOM = 64;
const MAX_RESPONSES = 256;
const MAX_LINKS_PER_ROOM = 256;
const MAX_LINKS = 1024;
const RATE_WINDOW_MS = 60_000;
const MAX_INITS_PER_LINK = 30;
const MAX_INITS = 1200;
const RESET_INTERVAL_MS = 1000;
const MAX_RESET_ENTRIES = 1024;
const MAX_FOREIGN_SIDS = 1024;

const encoder = new TextEncoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const decode = (bytes: Uint8Array) => strictDecoder.decode(bytes as Uint8Array<ArrayBuffer>);
const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

export type SessionRejectReason =
  | "frame" | "size" | "purpose" | "repeated-sid" | "handshake" | "no-handshake"
  | "decrypt" | "binding-shape" | "did" | "binding-signature" | "node-id"
  | "replay" | "part" | "field"
  /** Local limits and timeouts, which the shared vectors do not name. */
  | "limit" | "timeout";

class Rejection extends Error {
  constructor(readonly reason: SessionRejectReason) { super(reason); }
}
function check(condition: unknown, reason: SessionRejectReason): asserts condition {
  if (!condition) throw new Rejection(reason);
}
function guard<T>(reason: SessionRejectReason, run: () => T): T {
  try { return run(); } catch { throw new Rejection(reason); }
}

/** Every `frame` here goes back to the peer that sent the received one. */
export type SessionReceived =
  | { outcome: "reply"; frame: Uint8Array }
  | { outcome: "established"; purpose: SessionPurpose; peer: AuthenticatedPeer; handshakeHash: Uint8Array; frame?: Uint8Array }
  | { outcome: "message"; purpose: SessionPurpose; peer: AuthenticatedPeer; data: Uint8Array }
  | { outcome: "partial" | "reset-received" }
  /** Without a frame when the peer was told within the last second, or the session is another library's. */
  | { outcome: "reset"; frame?: Uint8Array }
  | { outcome: "dropped"; reason: SessionRejectReason };

function prologueField(value: string): Uint8Array {
  const bytes = encoder.encode(value);
  // The encoder replaces unpaired surrogates, which would make two names equal.
  check(bytes.length >= 1 && bytes.length <= 512 && decode(bytes) === value, "field");
  return bytes;
}

/** Room, both nodes, purpose and session id: a frame relayed elsewhere fails the handshake. */
export function sessionPrologue(room: string, initiator: string, responder: string, purpose: string, sid: Uint8Array): Uint8Array {
  check(initiator !== responder && sid.length === SID_LENGTH, "field");
  const parts: Uint8Array[] = [encoder.encode("mistl/peer-session\0\x01")];
  for (const value of [room, initiator, responder, purpose, hex(sid)]) {
    const bytes = prologueField(value);
    parts.push(Uint8Array.of(bytes.length >> 8, bytes.length & 255), bytes);
  }
  check((SESSION_PURPOSES as readonly string[]).includes(purpose), "purpose");
  return concatBytes(...parts);
}

function bindingMessage(role: NoiseRole, hash: Uint8Array): Uint8Array {
  return concatBytes(encoder.encode(`mistl/peer-session/v1/binding|${role}\0`), hash);
}

async function sealBinding(identity: MistlSigningIdentity, transport: NoiseTransport, role: NoiseRole): Promise<Uint8Array> {
  const sig = bytesToBase64UrlUnpadded(await signMistlBytes(identity, bindingMessage(role, transport.hash)));
  return transport.send.encrypt(0n, encoder.encode(JSON.stringify({ v: 1, did: identity.did, sig })));
}

function parseBinding(plaintext: Uint8Array): { did: string; sig: string } {
  const text = decode(plaintext);
  const value: unknown = JSON.parse(text);
  // JSON.parse keeps the last of repeated keys. All values are scalars, so
  // the colons outside strings count the keys that were really there.
  const keys = text.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length - 1;
  check(isPlainObject(value) && keys === 3 && Object.keys(value).length === 3 &&
    value.v === 1 && typeof value.did === "string" && isMistlSignature(value.sig), "binding-shape");
  return { did: value.did, sig: value.sig };
}

async function openBinding(transport: NoiseTransport, sealed: Uint8Array, role: NoiseRole, room: string, node: string): Promise<AuthenticatedPeer> {
  check(sealed.length <= MAX_SEALED_BINDING, "size");
  const plaintext = guard("decrypt", () => transport.receive.decrypt(0n, sealed));
  const { did, sig } = guard("binding-shape", () => parseBinding(plaintext));
  check(isMistlDid(did), "did");
  const valid = await verifyBytesWithDid(did, bindingMessage(role, transport.hash), base64UrlUnpaddedToBytes(sig)!).catch(() => false);
  check(valid, "binding-signature");
  check(await nodeIdMatchesDid(node, did), "node-id");
  return createAuthenticatedPeer(room, node, did, await nodeIdsForDid(did));
}

/** Encrypts and decrypts messages, in any order and at most once each. */
class SessionChannel {
  private sent = 0n;
  private newest = 0n;
  private readonly seen: (bigint | undefined)[] = new Array(Number(REPLAY_WINDOW));
  private nextPart = 0;
  private readonly parts = new Map<number, { chunks: (Uint8Array | undefined)[]; missing: number }>();

  constructor(private readonly sending: NoiseCipher, private readonly receiving: NoiseCipher) {}

  get worn(): boolean { return this.sent >= REKEY_MESSAGES; }

  /** Bodies of the DATA frames that carry `data`. */
  seal(data: Uint8Array): Uint8Array[] {
    if (data.length <= MAX_CHUNK) return [this.sealFrame(concatBytes(Uint8Array.of(WHOLE), data))];
    const count = Math.ceil(data.length / MAX_CHUNK);
    const id = this.nextPart;
    this.nextPart = (id + 1) >>> 0;
    return Array.from({ length: count }, (_, index) => {
      const header = new Uint8Array(PART_HEADER_LENGTH);
      const view = new DataView(header.buffer);
      header[0] = PART;
      view.setUint32(1, id);
      view.setUint16(5, index);
      view.setUint16(7, count);
      return this.sealFrame(concatBytes(header, data.subarray(index * MAX_CHUNK, (index + 1) * MAX_CHUNK)));
    });
  }

  private sealFrame(plaintext: Uint8Array): Uint8Array {
    // The binding used number 0.
    const body = new Uint8Array(8);
    this.sent += 1n;
    new DataView(body.buffer).setBigUint64(0, this.sent);
    return concatBytes(body, this.sending.encrypt(this.sent, plaintext));
  }

  /** The complete message, or undefined while parts are missing. */
  open(body: Uint8Array): Uint8Array | undefined {
    const number = new DataView(body.buffer, body.byteOffset, 8).getBigUint64(0);
    const slot = Number(number % REPLAY_WINDOW);
    check(number >= 1n && number < RESERVED_NONCE && this.newest - number < REPLAY_WINDOW && this.seen[slot] !== number, "replay");
    const plaintext = guard("decrypt", () => this.receiving.decrypt(number, body.subarray(8)));
    // Only an authentic frame may use up its number.
    this.seen[slot] = number;
    if (number > this.newest) this.newest = number;
    return this.assemble(plaintext);
  }

  private assemble(plaintext: Uint8Array): Uint8Array | undefined {
    if (plaintext[0] === WHOLE) {
      check(plaintext.length - 1 <= MAX_SESSION_MESSAGE, "part");
      return plaintext.subarray(1);
    }
    check(plaintext[0] === PART && plaintext.length >= PART_HEADER_LENGTH, "part");
    const view = new DataView(plaintext.buffer, plaintext.byteOffset);
    const id = view.getUint32(1), index = view.getUint16(5), count = view.getUint16(7);
    const chunk = plaintext.subarray(PART_HEADER_LENGTH);
    check(index < count && count <= MAX_PARTS && chunk.length <= MAX_CHUNK, "part");
    let partial = this.parts.get(id);
    if (partial) check(partial.chunks.length === count && partial.chunks[index] === undefined, "part");
    else {
      if (this.parts.size >= MAX_PARTIAL_MESSAGES) this.parts.delete(this.parts.keys().next().value!);
      partial = { chunks: new Array<Uint8Array | undefined>(count).fill(undefined), missing: count };
      this.parts.set(id, partial);
    }
    partial.chunks[index] = chunk;
    partial.missing -= 1;
    if (partial.missing > 0) return undefined;
    this.parts.delete(id);
    return concatBytes(...(partial.chunks as Uint8Array[]));
  }
}

interface SessionAge {
  /** Milliseconds on the caller's monotonic clock. */
  established: number;
  /** Whether this side started the handshake. */
  initiated: boolean;
  /** False once the peer may have lost it. It still receives. */
  sends: boolean;
}

/**
 * Index of the session both sides send on, or -1: the newest, or, when both
 * sides started at once, the one started by the smaller node id. `sessions`
 * is ordered oldest first.
 */
export function preferredSession(sessions: readonly SessionAge[], self: string, peer: string, now: number): number {
  const smaller = compareUtf8(self, peer) < 0;
  const last = (accept: (session: SessionAge) => boolean): number => {
    for (let i = sessions.length - 1; i >= 0; i -= 1) {
      if (sessions[i].sends && now - sessions[i].established < MAX_AGE_MS && accept(sessions[i])) return i;
    }
    return -1;
  };
  const newest = last(() => true);
  if (newest < 0 || sessions[newest].initiated === smaller) return newest;
  const rival = last(session => session.initiated === smaller && sessions[newest].established - session.established < SIMULTANEOUS_MS);
  return rival < 0 ? newest : rival;
}

interface Initiating {
  sid: string;
  started: number;
  /** Undefined while a received frame is being processed. */
  state: { waiting: "response"; noise: NoiseXX } | { waiting: "accept"; transport: NoiseTransport } | undefined;
}
interface Responding { sid: string; started: number; noise: NoiseXX }
interface Session extends SessionAge { sid: string; peer: AuthenticatedPeer; channel: SessionChannel }
interface Link {
  room: string;
  peer: string;
  purpose: SessionPurpose;
  initiating?: Initiating;
  /** Oldest first, like `sessions`. */
  responding: Responding[];
  sessions: Session[];
  inits: RateWindow;
  /** The room was left while a frame was being processed. */
  forgotten: boolean;
}

class RateWindow {
  private since: number | undefined;
  private count = 0;
  allow(now: number, max: number): boolean {
    if (!this.active(now)) { this.since = now; this.count = 0; }
    this.count += 1;
    return this.count <= max;
  }
  active(now: number): boolean { return this.since !== undefined && now - this.since < RATE_WINDOW_MS; }
}

export interface PeerSessionLinksOptions {
  identity: MistlSigningIdentity;
  /** Own node id. */
  node: string;
  /** Purposes this node answers in a room; an INIT for any other one is ignored. */
  purposes: readonly SessionPurpose[] | ((room: string) => readonly SessionPurpose[]);
  /** Tests only: source of session ids and Noise private keys. */
  randomBytes?: (length: number, use: "sid" | "static" | "ephemeral") => Uint8Array;
}

const linkKey = (room: string, peer: string, purpose: string) => JSON.stringify([room, peer, purpose]);

export function isSessionFrame(data: unknown): data is Uint8Array {
  return data instanceof Uint8Array && data.length >= MAGIC.length && MAGIC.every((byte, i) => data[i] === byte);
}

/** The session id a complete frame names. */
function frameSid(data: Uint8Array): string {
  return hex(data.subarray(MAGIC.length + 1, HEADER_LENGTH));
}

function encodeFrame(kind: number, sid: string, ...body: Uint8Array[]): Uint8Array {
  const id = Uint8Array.from({ length: SID_LENGTH }, (_, i) => Number.parseInt(sid.slice(i * 2, i * 2 + 2), 16));
  return concatBytes(MAGIC, Uint8Array.of(kind), id, ...body);
}

/** All peer sessions of one local node. `now` is a monotonic time in ms. */
export class PeerSessionLinks {
  private readonly identity: MistlSigningIdentity;
  private readonly node: string;
  private readonly purposes: (room: string) => readonly SessionPurpose[];
  private readonly randomBytes: NonNullable<PeerSessionLinksOptions["randomBytes"]>;
  /** Only the DID identifies a peer, so this key need not outlive us. */
  private readonly staticKey: Uint8Array;
  private readonly links = new Map<string, Link>();
  private readonly inits = new RateWindow();
  private readonly resets = new Map<string, number>();
  /**
   * Handshakes that are not ours: another library on this page may run sessions
   * for its own purposes on the same node, and sees the same frames. Telling
   * the peer to reset one of those would cut that library off.
   */
  private readonly foreign = new Set<string>();

  constructor(options: PeerSessionLinksOptions) {
    this.identity = options.identity;
    this.node = options.node;
    const { purposes } = options;
    this.purposes = typeof purposes === "function" ? purposes : () => purposes;
    this.randomBytes = options.randomBytes ?? (length => globalThis.crypto.getRandomValues(new Uint8Array(length)));
    this.staticKey = this.randomBytes(32, "static");
  }

  forgetRoom(room: string): void {
    for (const [key, link] of this.links) if (link.room === room) {
      link.forgotten = true;
      this.links.delete(key);
    }
  }

  /** The transport to `peer` changed, so it may have lost its keys. Sending needs a new handshake. */
  reconnected(room: string, peer: string): void {
    for (const link of this.linksOf(room, peer)) for (const session of link.sessions) session.sends = false;
  }

  /** Starts a handshake, or returns undefined while one is running. */
  initiate(room: string, peer: string, purpose: SessionPurpose, now: number): Uint8Array | undefined {
    this.prune(now);
    if (peer === this.node) throw new Error("no session with ourselves");
    const link = this.admit(room, peer, purpose);
    if (!link) throw new Error("too many peer sessions");
    if (link.initiating) return undefined;
    const id = this.randomBytes(SID_LENGTH, "sid"), sid = hex(id);
    const noise = new NoiseXX("initiator", sessionPrologue(room, this.node, peer, purpose, id), this.staticKey, this.randomBytes(32, "ephemeral"));
    const message = noise.write();
    link.initiating = { sid, started: now, state: { waiting: "response", noise } };
    const name = encoder.encode(purpose);
    return encodeFrame(INIT, sid, Uint8Array.of(name.length), name, message);
  }

  /** Gives up the running handshake so that initiate() can retry. */
  abandon(room: string, peer: string, purpose: SessionPurpose): void {
    const link = this.links.get(linkKey(room, peer, purpose));
    if (link) link.initiating = undefined;
  }

  /** The peer messages are currently sent to, if there is a usable session. */
  current(room: string, peer: string, purpose: SessionPurpose, now: number): AuthenticatedPeer | undefined {
    return this.sending(room, peer, purpose, now)?.peer;
  }

  /** Whether any session with this node id is alive, even one that no longer sends. */
  hasLiveSession(peer: string, purpose: SessionPurpose, now: number): boolean {
    for (const link of this.links.values()) {
      if (link.peer === peer && link.purpose === purpose && link.sessions.some(s => now - s.established < MAX_AGE_MS)) return true;
    }
    return false;
  }

  needsRekey(room: string, peer: string, purpose: SessionPurpose, now: number): boolean {
    const session = this.sending(room, peer, purpose, now);
    return session !== undefined && (now - session.established >= REKEY_AFTER_MS || session.channel.worn) &&
      this.links.get(linkKey(room, peer, purpose))?.initiating === undefined;
  }

  /** DATA frames for `data`, or undefined without a usable session. */
  seal(room: string, peer: string, purpose: SessionPurpose, data: Uint8Array, now: number): Uint8Array[] | undefined {
    if (data.length > MAX_SESSION_MESSAGE) throw new Error("message too large for a session");
    const session = this.sending(room, peer, purpose, now);
    return session?.channel.seal(data).map(body => encodeFrame(DATA, session.sid, body));
  }

  /**
   * Handles one frame that claims to come from `from`. Feed the frames of one
   * peer in order: wait for the result before passing the next one.
   */
  async receive(room: string, from: string, data: Uint8Array, now: number): Promise<SessionReceived> {
    try {
      check(isSessionFrame(data) && data.length >= HEADER_LENGTH && from !== this.node, "frame");
      const sid = frameSid(data);
      const body = data.subarray(HEADER_LENGTH);
      switch (data[MAGIC.length]) {
        case INIT: return this.onInit(room, from, sid, body, now);
        case RESPONSE: return await this.onResponse(room, from, sid, body, now);
        case FINISH: return await this.onFinish(room, from, sid, body, now);
        case ACCEPT: return await this.onAccept(room, from, sid, body, now);
        case DATA: return this.onData(room, from, sid, body, now);
        case RESET: return this.onReset(room, from, sid, body);
        default: throw new Rejection("frame");
      }
    } catch (error) {
      if (!(error instanceof Rejection)) throw error;
      if (error.reason === "purpose" || error.reason === "no-handshake") this.noteForeign(frameSid(data));
      return { outcome: "dropped", reason: error.reason };
    }
  }

  private noteForeign(sid: string): void {
    this.foreign.add(sid);
    if (this.foreign.size > MAX_FOREIGN_SIDS) this.foreign.delete(this.foreign.values().next().value!);
  }

  private onInit(room: string, from: string, sid: string, body: Uint8Array, now: number): SessionReceived {
    check(body.length <= MAX_HANDSHAKE_BODY, "size");
    const end = 1 + (body[0] ?? 0);
    check(body.length > 0 && end <= body.length, "frame");
    const name = body.subarray(1, end);
    const purpose = this.purposes(room).find(purpose => hex(encoder.encode(purpose)) === hex(name));
    check(purpose, "purpose");
    this.prune(now);
    // Count before the key agreement below, which is what a flood would cost.
    check(this.inits.allow(now, MAX_INITS), "limit");
    const link = this.admit(room, from, purpose);
    check(link && link.inits.allow(now, MAX_INITS_PER_LINK), "limit");
    check(![...link.responding, ...link.sessions].some(entry => entry.sid === sid) && link.initiating?.sid !== sid, "repeated-sid");
    const { noise, reply } = guard("handshake", () => {
      const id = Uint8Array.from(sid.match(/../g)!, byte => Number.parseInt(byte, 16));
      const noise = new NoiseXX("responder", sessionPrologue(room, from, this.node, purpose, id), this.staticKey, this.randomBytes(32, "ephemeral"));
      noise.read(body.subarray(end));
      return { noise, reply: noise.write() };
    });
    // Oldest first: whoever fills the table delays others, but cannot lock
    // them out for longer than it keeps sending.
    while (link.responding.length >= MAX_RESPONSES_PER_LINK) link.responding.shift();
    this.evictResponses(link => link.room === room, MAX_RESPONSES_PER_ROOM);
    this.evictResponses(() => true, MAX_RESPONSES);
    link.responding.push({ sid, started: now, noise });
    return { outcome: "reply", frame: encodeFrame(RESPONSE, sid, reply) };
  }

  private async onResponse(room: string, from: string, sid: string, body: Uint8Array, now: number): Promise<SessionReceived> {
    const link = this.linksOf(room, from).find(link => link.initiating?.sid === sid && link.initiating.state?.waiting === "response");
    const pending = link?.initiating, state = pending?.state;
    check(link && pending && state?.waiting === "response", "no-handshake");
    // Claimed: a repeated response must not disturb the next step.
    pending.state = undefined;
    return this.step(link, pending, async () => {
      check(now - pending.started < HANDSHAKE_TIMEOUT_MS, "timeout");
      const { message, transport } = guard("handshake", () => {
        state.noise.read(body);
        return { message: state.noise.write(), transport: state.noise.finish() };
      });
      const proof = await sealBinding(this.identity, transport, "initiator");
      check(link.initiating === pending && !link.forgotten, "no-handshake");
      pending.state = { waiting: "accept", transport };
      return { outcome: "reply", frame: encodeFrame(FINISH, sid, message, proof) };
    });
  }

  private async onAccept(room: string, from: string, sid: string, body: Uint8Array, now: number): Promise<SessionReceived> {
    const link = this.linksOf(room, from).find(link => link.initiating?.sid === sid && link.initiating.state?.waiting === "accept");
    const pending = link?.initiating, state = pending?.state;
    check(link && pending && state?.waiting === "accept", "no-handshake");
    pending.state = undefined;
    return this.step(link, pending, async () => {
      check(now - pending.started < HANDSHAKE_TIMEOUT_MS, "timeout");
      const peer = await openBinding(state.transport, body, "responder", room, from);
      check(link.initiating === pending, "no-handshake");
      this.establish(link, sid, peer, state.transport, true, now);
      link.initiating = undefined;
      return { outcome: "established", purpose: link.purpose, peer, handshakeHash: state.transport.hash };
    });
  }

  /** A failed step of our own handshake drops its state and keys. */
  private async step(link: Link, pending: Initiating, run: () => Promise<SessionReceived>): Promise<SessionReceived> {
    try {
      return await run();
    } catch (error) {
      if (link.initiating === pending) link.initiating = undefined;
      throw error;
    }
  }

  private async onFinish(room: string, from: string, sid: string, body: Uint8Array, now: number): Promise<SessionReceived> {
    check(body.length <= MAX_HANDSHAKE_BODY, "size");
    check(body.length >= FINISH_NOISE_LENGTH, "frame");
    const link = this.linksOf(room, from).find(link => link.responding.some(pending => pending.sid === sid));
    check(link, "no-handshake");
    // Taken out for good: whatever fails below ends this handshake.
    const [pending] = link.responding.splice(link.responding.findIndex(pending => pending.sid === sid), 1);
    check(now - pending.started < HANDSHAKE_TIMEOUT_MS, "timeout");
    const transport = guard("handshake", () => {
      pending.noise.read(body.subarray(0, FINISH_NOISE_LENGTH));
      return pending.noise.finish();
    });
    const peer = await openBinding(transport, body.subarray(FINISH_NOISE_LENGTH), "initiator", room, from);
    const proof = await sealBinding(this.identity, transport, "responder");
    this.establish(link, sid, peer, transport, false, now);
    return { outcome: "established", purpose: link.purpose, peer, handshakeHash: transport.hash, frame: encodeFrame(ACCEPT, sid, proof) };
  }

  private establish(link: Link, sid: string, peer: AuthenticatedPeer, transport: NoiseTransport, initiated: boolean, now: number): void {
    check(!link.forgotten, "no-handshake");
    // The link may have been evicted as idle while the binding was verified.
    const key = linkKey(link.room, link.peer, link.purpose);
    const registered = this.links.get(key);
    if (registered !== link) {
      check(!registered && this.makeRoom(link.room), "limit");
      this.links.set(key, link);
    }
    while (link.sessions.length >= MAX_SESSIONS_PER_LINK) link.sessions.shift();
    link.sessions.push({ sid, peer, established: now, initiated, sends: true, channel: new SessionChannel(transport.send, transport.receive) });
  }

  private onData(room: string, from: string, sid: string, body: Uint8Array, now: number): SessionReceived {
    check(body.length >= 8, "frame");
    for (const link of this.linksOf(room, from)) {
      const session = link.sessions.find(session => session.sid === sid && now - session.established < MAX_AGE_MS);
      if (!session) continue;
      const data = session.channel.open(body);
      return data ? { outcome: "message", purpose: link.purpose, peer: session.peer, data } : { outcome: "partial" };
    }
    // The sender still uses a session that we lost, e.g. in a page reload.
    return { outcome: "reset", ...(!this.foreign.has(sid) && this.allowReset(room, from, now) ? { frame: encodeFrame(RESET, sid) } : {}) };
  }

  private allowReset(room: string, from: string, now: number): boolean {
    const key = JSON.stringify([room, from]);
    for (const [entry, at] of this.resets) if (now - at >= RESET_INTERVAL_MS) this.resets.delete(entry);
    if (this.resets.has(key) || this.resets.size >= MAX_RESET_ENTRIES) return false;
    this.resets.set(key, now);
    return true;
  }

  /** Not authenticated, so it only makes the next send start a handshake. */
  private onReset(room: string, from: string, sid: string, body: Uint8Array): SessionReceived {
    check(body.length === 0, "frame");
    for (const link of this.linksOf(room, from)) for (const session of link.sessions) if (session.sid === sid) session.sends = false;
    return { outcome: "reset-received" };
  }

  private linksOf(room: string, peer: string): Link[] {
    return SESSION_PURPOSES.flatMap(purpose => this.links.get(linkKey(room, peer, purpose)) ?? []);
  }

  private sending(room: string, peer: string, purpose: SessionPurpose, now: number): Session | undefined {
    const link = this.links.get(linkKey(room, peer, purpose));
    return link?.sessions[preferredSession(link.sessions, this.node, peer, now)];
  }

  private prune(now: number): void {
    for (const [key, link] of this.links) {
      link.sessions = link.sessions.filter(session => now - session.established < MAX_AGE_MS);
      link.responding = link.responding.filter(pending => now - pending.started < HANDSHAKE_TIMEOUT_MS);
      if (link.initiating && now - link.initiating.started >= HANDSHAKE_TIMEOUT_MS) link.initiating = undefined;
      if (!link.sessions.length && !link.responding.length && !link.initiating && !link.inits.active(now)) this.links.delete(key);
    }
  }

  private admit(room: string, peer: string, purpose: SessionPurpose): Link | undefined {
    const key = linkKey(room, peer, purpose);
    let link = this.links.get(key);
    if (!link && this.makeRoom(room)) {
      link = { room, peer, purpose, responding: [], sessions: [], inits: new RateWindow(), forgotten: false };
      this.links.set(key, link);
    }
    return link;
  }

  /** Makes room for one more link, at the cost of links without a session only. */
  private makeRoom(room: string): boolean {
    let inRoom = 0;
    for (const link of this.links.values()) if (link.room === room) inRoom += 1;
    const roomFull = inRoom >= MAX_LINKS_PER_ROOM;
    if (!roomFull && this.links.size < MAX_LINKS) return true;
    for (const [key, link] of this.links) {
      if (link.sessions.length || link.initiating || (roomFull && link.room !== room)) continue;
      return this.links.delete(key);
    }
    return false;
  }

  private evictResponses(scope: (link: Link) => boolean, max: number): void {
    let count = 0;
    let oldest: Link | undefined;
    for (const link of this.links.values()) {
      if (!scope(link) || !link.responding.length) continue;
      count += link.responding.length;
      if (!oldest || link.responding[0].started < oldest.responding[0].started) oldest = link;
    }
    if (count >= max) oldest?.responding.shift();
  }
}

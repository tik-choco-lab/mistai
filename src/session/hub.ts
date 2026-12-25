// Runs the peer sessions of one local node and shares them between the network
// stacks on a page. Those stacks (consumer, provider, tunnel) are one peer on
// the wire and all see every frame, so exactly one of them may answer it.
// Port of mistl src/net/session/mod.rs.
import type { MistlSigningIdentity } from "../identity/mistl-sign.js";
import { MAX_SESSION_MESSAGE, PeerSessionLinks, SESSION_PURPOSES, type SessionPurpose } from "./links.js";
import type { AuthenticatedPeer } from "./peer.js";
import { GrantPresenter, PresentedGrantStore } from "../identity/grant-exchange.js";

/** Purposes a network stack runs sessions for unless it names others. */
export const MISTAI_SESSION_PURPOSES = ["ai", "capability"] as const satisfies readonly SessionPurpose[];

/** How long one handshake attempt may take before the next one. */
const ATTEMPT_MS = 3000;
const ATTEMPTS = 3;
/** Fail fast for this long after a peer did not answer. */
const RETRY_MS = 5000;
/** Messages held for one peer while its handshake runs. */
const MAX_QUEUED_BYTES = 32 * 1024 * 1024;
const MAX_KNOWN = 3 * 4096;

/** One network stack taking part in a room. */
export interface SessionMember {
  readonly room: string;
  /** What this stack handles. It is still told about the sessions of the others. */
  readonly purposes: readonly SessionPurpose[];
  /** Reliable direct send, or a broadcast for null. */
  sendRaw(to: string | null, data: Uint8Array): void;
  onMessage(purpose: SessionPurpose, peer: AuthenticatedPeer, data: Uint8Array): void;
  /** A handshake with `peer` finished, also when it renews a session. */
  onEstablished(purpose: SessionPurpose, peer: AuthenticatedPeer): void;
  /** `node` turned out to use sessions. What it got from us in plain text since its hello is lost. */
  onSecured(node: string, purpose: SessionPurpose, via: "hello" | "session"): void;
  /** A message could not be sent because no session came up. */
  onSendFailed(node: string, purpose: SessionPurpose, error: Error): void;
}

/** `settle` is for messages that must not go out in plain text, whose sender waits for the result. */
interface Queued { member: SessionMember; data: Uint8Array; settle?: Settle }
interface Settle { sent(): void; failed(error: Error): void }
interface Outbound { room: string; purpose: SessionPurpose; queue: Queued[]; bytes: number; canceled: boolean; done?: Promise<void> }

const hubs = new Map<string, PeerSessionHub>();
// Which peers use sessions outlives a room and its stacks, so that leaving and
// rejoining does not reopen the way back to plain text.
const knownPeers = new Map<string, Set<string>>();
/** Bound to their holder by signature, so they stay valid when the stacks rejoin. */
const presentedGrants = new Map<string, PresentedGrantStore>();

const peerKey = (room: string, node: string, purpose = "") => JSON.stringify([room, node, purpose]);
const knownKey = (node: string, purpose: SessionPurpose) => JSON.stringify([node, purpose]);
const monotonicNow = () => performance.now();
const leftRoom = () => new Error("the room was left");
/** One stack's callback must not keep the others from being told. */
const tell = (run: () => void) => { try { run(); } catch (error) { console.error("mistai: session callback failed", error); } };
const noSession = (node: string) => new Error(`no authenticated session with ${node}`);

export class PeerSessionHub {
  private readonly links: PeerSessionLinks;
  private readonly known: Set<string>;
  private readonly members: SessionMember[] = [];
  /** Nodes seen in each room, for the session copies of a broadcast. */
  private readonly present = new Map<string, Set<string>>();
  private readonly inbound = new Map<string, Promise<void>>();
  private readonly outbound = new Map<string, Outbound>();
  private readonly unanswered = new Map<string, number>();
  private readonly waiting = new Set<() => void>();
  private readonly reported = new Set<string>();
  private readonly presenters = new Map<string, GrantPresenter>();
  /** What peers presented to any stack of this node. */
  readonly presented: PresentedGrantStore;

  /** Page node ids are derived from the DID, so the id names the identity too. */
  static join(identity: MistlSigningIdentity, node: string, member: SessionMember): PeerSessionHub {
    let hub = hubs.get(node);
    if (!hub) hubs.set(node, hub = new PeerSessionHub(identity, node));
    hub.members.push(member);
    return hub;
  }

  private constructor(identity: MistlSigningIdentity, private readonly node: string) {
    this.links = new PeerSessionLinks({ identity, node, purposes: room => this.purposes(room) });
    let known = knownPeers.get(node);
    if (!known) knownPeers.set(node, known = new Set());
    this.known = known;
    let presented = presentedGrants.get(node);
    if (!presented) presentedGrants.set(node, presented = new PresentedGrantStore());
    this.presented = presented;
  }

  /** The stacks of a room present their grants together: peers limit grant messages by DID. */
  presenter(room: string): GrantPresenter {
    let presenter = this.presenters.get(room);
    if (!presenter) {
      this.presenters.set(room, presenter = new GrantPresenter((node, data) => {
        const member = this.primary(room);
        if (!member || !this.purposes(room).includes("capability") || !this.isKnown(node, "capability")) return false;
        void this.sendSecure(member, node, "capability", data).catch(error => tell(() => member.onSendFailed(node, "capability", error)));
        return true;
      }));
    }
    return presenter;
  }

  /** Nodes in `room` that use sessions for one of `purposes`. */
  nodes(room: string, purposes: readonly SessionPurpose[]): string[] {
    return [...this.present.get(room) ?? []].filter(node => purposes.some(purpose => this.isKnown(node, purpose)));
  }

  /** What the stacks in `room` handle together, announced as `ses` in the DID hello. */
  purposes(room: string): SessionPurpose[] {
    return SESSION_PURPOSES.filter(purpose => this.membersOf(room).some(member => member.purposes.includes(purpose)));
  }

  leave(member: SessionMember): void {
    const index = this.members.indexOf(member);
    if (index < 0) return;
    this.members.splice(index, 1);
    const { room } = member;
    const purposes = this.purposes(room);
    for (const [key, out] of this.outbound) {
      if (out.room !== room) continue;
      for (const entry of out.queue) if (entry.member === member) entry.settle?.failed(leftRoom());
      out.queue = out.queue.filter(entry => entry.member !== member);
      out.bytes = out.queue.reduce((sum, { data }) => sum + data.length, 0);
      if (purposes.includes(out.purpose)) continue;
      out.canceled = true;
      this.outbound.delete(key);
      for (const entry of out.queue) entry.settle?.failed(leftRoom());
    }
    this.wake();
    if (!this.members.some(other => other.room === room)) {
      this.links.forgetRoom(room);
      this.present.delete(room);
      this.presenters.delete(room);
      for (const map of [this.inbound, this.unanswered]) for (const key of map.keys()) if (JSON.parse(key)[0] === room) map.delete(key);
    }
    if (!this.members.length && hubs.get(this.node) === this) hubs.delete(this.node);
  }

  connected(member: SessionMember, node: string): void {
    if (!this.firstReport("connected", member.room, node)) return;
    this.links.reconnected(member.room, node);
    this.see(member.room, node);
    for (const purpose of SESSION_PURPOSES) this.unanswered.delete(peerKey(member.room, node, purpose));
  }

  disconnected(member: SessionMember, node: string): void {
    if (!this.firstReport("disconnected", member.room, node)) return;
    this.links.reconnected(member.room, node);
    this.present.get(member.room)?.delete(node);
  }

  /** Every stack reports the same transport event, one right after the other. */
  private firstReport(event: string, room: string, node: string): boolean {
    const key = JSON.stringify([event, room, node]);
    if (this.reported.has(key)) return false;
    this.reported.add(key);
    queueMicrotask(() => this.reported.delete(key));
    return true;
  }

  /** `node` announced `purposes` in a hello signed with its DID key. */
  announced(room: string, node: string, purposes: unknown): void {
    this.see(room, node);
    if (!Array.isArray(purposes)) return;
    for (const purpose of SESSION_PURPOSES) {
      if (purposes.slice(0, 16).includes(purpose)) this.remember(room, node, purpose, "hello");
    }
  }

  /**
   * Whether `node` proved that it uses sessions for `purpose`. Plain text in
   * its name is then somebody else's, or a downgrade. A live session counts
   * however many other peers pushed the entry out.
   */
  isKnown(node: string, purpose: SessionPurpose): boolean {
    return this.known.has(knownKey(node, purpose)) || this.links.hasLiveSession(node, purpose, monotonicNow());
  }

  /**
   * The authenticated peer that messages to `node` go to, in a session of
   * `purpose` or in any. For outbound decisions; an inbound message carries its
   * own sender.
   */
  current(room: string, node: string, only?: SessionPurpose): AuthenticatedPeer | undefined {
    for (const purpose of only ? [only] : SESSION_PURPOSES) {
      const peer = this.links.current(room, node, purpose, monotonicNow());
      if (peer) return peer;
    }
    return undefined;
  }

  /** Takes a session frame, in arrival order for each sender. */
  receive(member: SessionMember, from: string, frame: Uint8Array): void {
    if (!this.isPrimary(member)) return;
    const { room } = member;
    const key = peerKey(room, from), data = frame.slice();
    const work = (this.inbound.get(key) ?? Promise.resolve())
      .then(() => this.process(room, from, data))
      .catch(error => console.debug("mistai: peer session frame failed", error))
      .finally(() => { if (this.inbound.get(key) === work) this.inbound.delete(key); });
    this.inbound.set(key, work);
  }

  private async process(room: string, from: string, frame: Uint8Array): Promise<void> {
    if (!this.primary(room)) return;
    const received = await this.links.receive(room, from, frame, monotonicNow());
    if (!this.primary(room)) return;
    if ("frame" in received && received.frame) this.sendRaw(room, from, received.frame);
    if (received.outcome === "established") {
      this.see(room, from);
      this.unanswered.delete(peerKey(room, from, received.purpose));
      this.remember(room, from, received.purpose, "session");
      this.wake();
      for (const member of this.membersOf(room)) tell(() => member.onEstablished(received.purpose, received.peer));
    } else if (received.outcome === "message") {
      this.see(room, from);
      for (const member of this.membersOf(room)) tell(() => member.onMessage(received.purpose, received.peer, received.data));
    }
  }

  /**
   * Sends in a session, setting one up if needed. A peer that never proved to
   * use sessions gets the plain message and treats it as unverified.
   */
  send(member: SessionMember, to: string, purpose: SessionPurpose, data: Uint8Array): void {
    this.dispatch({ member, data }, to, purpose);
  }

  /** The same but never in plain text. Resolves once the message is sent, which the peer does not confirm. */
  sendSecure(member: SessionMember, to: string, purpose: SessionPurpose, data: Uint8Array): Promise<void> {
    return new Promise((sent, failed) => {
      // Copied, since the caller may go on using it while a handshake runs.
      this.dispatch({ member, data: data.slice(), settle: { sent, failed } }, to, purpose);
    });
  }

  private dispatch(entry: Queued, to: string, purpose: SessionPurpose): void {
    const { member, data, settle } = entry, { room } = member;
    if (!this.members.includes(member)) { this.fail(entry, to, purpose, leftRoom()); return; }
    const key = peerKey(room, to, purpose);
    const running = this.outbound.get(key);
    if (running) { this.enqueue(running, entry, to, purpose); return; }
    try {
      if (this.sealAndSend(room, to, purpose, data)) { settle?.sent(); return; }
    } catch (error) {
      this.fail(entry, to, purpose, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (!settle && !this.isKnown(to, purpose)) { this.sendRaw(room, to, data); return; }
    if (this.gaveUp(key)) { this.fail(entry, to, purpose); return; }
    const out: Outbound = { room, purpose, queue: [], bytes: 0, canceled: false };
    this.enqueue(out, entry, to, purpose);
    this.outbound.set(key, out);
    out.done = this.deliver(key, out, to, purpose);
  }

  /** Sets up a session without anything to send. Rejects if the peer does not answer. */
  async open(room: string, to: string, purpose: SessionPurpose): Promise<AuthenticatedPeer> {
    const usable = () => this.links.current(room, to, purpose, monotonicNow());
    const key = peerKey(room, to, purpose);
    if (!usable() && !this.gaveUp(key)) {
      let out = this.outbound.get(key);
      if (!out) {
        this.outbound.set(key, out = { room, purpose, queue: [], bytes: 0, canceled: false });
        out.done = this.deliver(key, out, to, purpose);
      }
      await out.done;
    }
    const peer = usable();
    if (!peer) throw noSession(to);
    return peer;
  }

  /** Whether the peer did not answer a moment ago. */
  private gaveUp(key: string): boolean {
    const failed = this.unanswered.get(key);
    return failed !== undefined && monotonicNow() - failed < RETRY_MS;
  }

  /**
   * Sends to the whole room: in plain text for peers without sessions, and once
   * more in its session to each peer that has them, since those ignore the
   * plain copy.
   */
  broadcast(member: SessionMember, purpose: SessionPurpose, data: Uint8Array): void {
    member.sendRaw(null, data);
    for (const node of [...this.present.get(member.room) ?? []]) {
      if (this.isKnown(node, purpose)) this.send(member, node, purpose, data);
    }
  }

  private enqueue(out: Outbound, entry: Queued, to: string, purpose: SessionPurpose): void {
    // Alone, so that it does not fail those it would wait with.
    if (entry.data.length > MAX_SESSION_MESSAGE) { this.fail(entry, to, purpose, new Error("message too large for a session")); return; }
    if (out.bytes + entry.data.length > MAX_QUEUED_BYTES) { this.fail(entry, to, purpose); return; }
    out.queue.push(entry);
    out.bytes += entry.data.length;
  }

  private async deliver(key: string, out: Outbound, to: string, purpose: SessionPurpose): Promise<void> {
    let ready = false;
    try {
      for (let attempt = 0; attempt < ATTEMPTS && !ready && !out.canceled; attempt += 1) ready = await this.establish(out, to, purpose);
      while (ready && !out.canceled && out.queue.length) {
        if (!this.sealAndSend(out.room, to, purpose, out.queue[0].data)) ready = false;
        else out.queue.shift()!.settle?.sent();
      }
    } catch (error) {
      ready = false;
      console.debug("mistai: peer session not established", error);
    }
    if (this.outbound.get(key) === out) this.outbound.delete(key);
    if (ready || out.canceled) return;
    const now = monotonicNow();
    for (const [entry, at] of this.unanswered) if (now - at >= RETRY_MS) this.unanswered.delete(entry);
    this.unanswered.set(key, now);
    const told = new Set<SessionMember>();
    for (const entry of out.queue) {
      if (!entry.settle) { if (told.has(entry.member)) continue; told.add(entry.member); }
      this.fail(entry, to, purpose);
    }
  }

  /** Runs or joins one handshake attempt. False if it did not finish in time. */
  private async establish(out: Outbound, to: string, purpose: SessionPurpose): Promise<boolean> {
    const { room } = out;
    const init = this.links.initiate(room, to, purpose, monotonicNow());
    if (init) this.sendRaw(room, to, init);
    const usable = () => this.links.current(room, to, purpose, monotonicNow()) !== undefined;
    if (!usable() && !out.canceled) {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); this.waiting.delete(look); resolve(); };
        const look = () => { if (out.canceled || usable()) done(); };
        const timer = setTimeout(done, ATTEMPT_MS);
        this.waiting.add(look);
      });
    }
    if (usable()) return true;
    if (!out.canceled) this.links.abandon(room, to, purpose);
    return false;
  }

  /** False without a usable session. */
  private sealAndSend(room: string, to: string, purpose: SessionPurpose, data: Uint8Array): boolean {
    const now = monotonicNow();
    const frames = this.links.seal(room, to, purpose, data, now);
    if (!frames) return false;
    for (const frame of frames) this.sendRaw(room, to, frame);
    if (this.links.needsRekey(room, to, purpose, now)) {
      const init = this.links.initiate(room, to, purpose, now);
      if (init) this.sendRaw(room, to, init);
    }
    return true;
  }

  private fail({ member, settle }: Queued, to: string, purpose: SessionPurpose, error = noSession(to)): void {
    if (settle) settle.failed(error);
    else tell(() => member.onSendFailed(to, purpose, error));
  }

  private remember(room: string, node: string, purpose: SessionPurpose, via: "hello" | "session"): void {
    const key = knownKey(node, purpose);
    if (this.known.has(key)) return;
    this.known.add(key);
    if (this.known.size > MAX_KNOWN) this.known.delete(this.known.values().next().value!);
    this.unanswered.delete(peerKey(room, node, purpose));
    for (const member of this.membersOf(room)) tell(() => member.onSecured(node, purpose, via));
  }

  private see(room: string, node: string): void {
    if (node === this.node || !this.primary(room)) return;
    let nodes = this.present.get(room);
    if (!nodes) this.present.set(room, nodes = new Set());
    nodes.add(node);
  }

  private wake(): void { for (const look of [...this.waiting]) look(); }
  private membersOf(room: string): SessionMember[] { return this.members.filter(member => member.room === room); }
  private primary(room: string): SessionMember | undefined { return this.members.find(member => member.room === room); }
  private isPrimary(member: SessionMember): boolean { return this.primary(member.room) === member; }
  private sendRaw(room: string, to: string, data: Uint8Array): void { this.primary(room)?.sendRaw(to, data); }
}

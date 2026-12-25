// The peer sessions of one room in the shape that mistseed's createAuthRoom()
// takes as `sessions`. The two packages only agree on this shape.
import type { SessionPurpose } from "./links.js";
import type { AuthenticatedPeer } from "./peer.js";

/** `did` is what the peer at `node` proved in its session for `purpose`. */
export interface RoomSession { readonly node: string; readonly purpose: SessionPurpose; readonly did: string }

export interface RoomSessionListener {
  /** A peer that uses sessions for one of our purposes is in the room. Only a hint to open one. */
  joined?(node: string): void;
  left?(node: string): void;
  /** A session was set up, by either side. Again after a renewal. */
  established?(session: RoomSession): void;
  /** Decrypted data in the order the peer sent it. `ai` goes to NetworkCallbacks.onMessage instead. */
  message?(session: RoomSession, data: Uint8Array): void;
}

export interface RoomSessions {
  /** Reports who is here and which sessions there are right away. What peers sent before is lost. */
  subscribe(listener: RoomSessionListener): () => void;
  /** The DID proved in the current session with `node` for exactly this purpose. */
  did(node: string, purpose: SessionPurpose): string | undefined;
  /** Sets a session up unless there is one. Rejects when the peer does not answer. */
  open(node: string, purpose: SessionPurpose): Promise<unknown>;
  /** Sends in the session for `purpose`, setting one up if needed, and never in plain text. Failures go to `peerAuth.onError`. */
  send(node: string, purpose: SessionPurpose, data: Uint8Array): void;
}

export interface RoomSessionHost {
  readonly purposes: readonly SessionPurpose[];
  did(node: string, purpose: SessionPurpose): string | undefined;
  open(node: string, purpose: SessionPurpose): Promise<unknown>;
  send(node: string, purpose: SessionPurpose, data: Uint8Array): Promise<void>;
  report(error: unknown): void;
}

const MAX_NODES = 4096;

/** Belongs to one room for good: what an app concluded there must not carry over to another one. */
export class RoomSessionView implements RoomSessions {
  private room?: string;
  private live = false;
  private readonly nodes = new Set<string>();
  private readonly listeners = new Set<RoomSessionListener>();
  constructor(private readonly host: RoomSessionHost) {}

  subscribe(listener: RoomSessionListener): () => void {
    // Its own object, so that the same listener can be added twice.
    const entry = bound(listener);
    this.listeners.add(entry);
    for (const node of [...this.nodes]) {
      this.tell(entry, l => l.joined?.(node));
      for (const purpose of this.host.purposes) {
        const did = this.did(node, purpose);
        if (did !== undefined) this.tell(entry, l => l.established?.({ node, purpose, did }));
      }
    }
    return () => { this.listeners.delete(entry); };
  }
  did(node: string, purpose: SessionPurpose): string | undefined { return this.live ? this.host.did(node, purpose) : undefined; }
  async open(node: string, purpose: SessionPurpose): Promise<unknown> {
    if (!this.live) throw notInRoom();
    return this.host.open(node, purpose);
  }
  send(node: string, purpose: SessionPurpose, data: Uint8Array): void {
    if (!this.live) { this.host.report(notInRoom()); return; }
    this.host.send(node, purpose, data).catch(error => this.host.report(error));
  }

  // Called by Network.

  entered(room: string, nodes: Iterable<string>): void {
    this.room ??= room;
    this.live = this.room === room;
    for (const node of nodes) this.joined(node);
  }
  exited(): void {
    this.live = false;
    for (const node of [...this.nodes]) this.left(node);
  }
  joined(node: string): void {
    if (!this.live || this.nodes.has(node) || this.nodes.size >= MAX_NODES) return;
    this.nodes.add(node);
    this.tellAll(l => l.joined?.(node));
  }
  left(node: string): void { if (this.nodes.delete(node)) this.tellAll(l => l.left?.(node)); }
  established(purpose: SessionPurpose, { node, did }: AuthenticatedPeer): void {
    if (!this.live) return;
    this.joined(node);
    this.tellAll(l => l.established?.({ node, purpose, did }));
  }
  message(purpose: SessionPurpose, { node, did }: AuthenticatedPeer, data: Uint8Array): void {
    if (!this.live) return;
    this.joined(node);
    this.tellAll(l => l.message?.({ node, purpose, did }, data));
  }

  private tellAll(run: (listener: RoomSessionListener) => void): void { for (const listener of [...this.listeners]) this.tell(listener, run); }
  private tell(listener: RoomSessionListener, run: (listener: RoomSessionListener) => void): void {
    if (!this.listeners.has(listener)) return;
    try { run(listener); } catch (error) { this.host.report(error); }
  }
}

const notInRoom = () => new Error("not in the room of these sessions");
const bound = (l: RoomSessionListener): RoomSessionListener => ({
  joined: node => l.joined?.(node), left: node => l.left?.(node),
  established: session => l.established?.(session), message: (session, data) => l.message?.(session, data),
});

// The other end of peer sessions for tests, plus an in-memory room in which
// anyone can state any sender, as on the real transport.
import type { DidIdentity } from "../identity/didKey.js";
import { nodeIdForDid } from "../identity/mistl-sign.js";
import { createDidHello, encodeDidHello } from "../identity/peer-auth.js";
import { EVENT_PEER_CONNECTED, EVENT_PEER_DISCONNECTED, EVENT_RAW } from "../node.js";
import { isSessionFrame, PeerSessionLinks, type SessionPurpose, type SessionReceived } from "../session/links.js";
import { MISTAI_SESSION_PURPOSES } from "../session/hub.js";
import { FakeMistNode } from "./fake-node.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A remote peer that talks to the code under test through a FakeMistNode. */
export class SessionPeer {
  readonly received: { purpose: SessionPurpose; message: Record<string, unknown> }[] = [];
  private readonly links: PeerSessionLinks;
  private work: Promise<unknown> = Promise.resolve();
  private readonly waiting = new Map<string, () => void>();

  private constructor(readonly identity: DidIdentity, readonly node: string, private readonly fake: FakeMistNode, private readonly room: string) {
    this.links = new PeerSessionLinks({ identity, node, purposes: MISTAI_SESSION_PURPOSES });
    const send = fake.sendMessage.bind(fake);
    fake.sendMessage = (toId, payload, delivery, roomId) => {
      send(toId, payload, delivery, roomId);
      if (toId === node && isSessionFrame(payload)) this.work = this.work.then(() => this.receive(payload));
    };
  }

  static async create(identity: DidIdentity, fake: FakeMistNode, room = "room", node?: string): Promise<SessionPeer> {
    return new SessionPeer(identity, node ?? await nodeIdForDid(identity.did), fake, room);
  }

  /** The signed hello, by default announcing that this peer uses sessions. */
  async hello(ses: readonly string[] | undefined = MISTAI_SESSION_PURPOSES): Promise<void> {
    const node = await nodeIdForDid(this.identity.did);
    if (node !== this.node) throw new Error("hello() supports the 64-bit node id only");
    this.emit(encodeDidHello(await createDidHello({ identity: this.identity, room: this.room, node, re: true, ses })));
  }

  async open(purpose: SessionPurpose): Promise<void> {
    const established = new Promise<void>(resolve => this.waiting.set(purpose, resolve));
    this.emit(this.links.initiate(this.room, this.fake.nodeId, purpose, performance.now())!);
    await established;
  }

  /** Sends in a session, opening one on first use. */
  async send(purpose: SessionPurpose, message: string | Uint8Array | object): Promise<void> {
    const bytes = message instanceof Uint8Array ? message : encoder.encode(typeof message === "string" ? message : JSON.stringify(message));
    if (!this.links.current(this.room, this.fake.nodeId, purpose, performance.now())) await this.open(purpose);
    for (const frame of this.links.seal(this.room, this.fake.nodeId, purpose, bytes, performance.now())!) this.emit(frame);
  }

  messages(purpose: SessionPurpose = "ai"): Record<string, unknown>[] {
    return this.received.filter(entry => entry.purpose === purpose).map(entry => entry.message);
  }

  private emit(payload: string | Uint8Array): void { this.fake.emit(EVENT_RAW, this.node, payload, this.room); }

  private async receive(frame: Uint8Array): Promise<void> {
    const result: SessionReceived = await this.links.receive(this.room, this.fake.nodeId, frame, performance.now());
    if ("frame" in result && result.frame) this.emit(result.frame);
    if (result.outcome === "established") this.waiting.get(result.purpose)?.();
    else if (result.outcome === "message") this.received.push({ purpose: result.purpose, message: JSON.parse(decoder.decode(result.data)) });
  }
}

export interface RoomFrame { from: string; to: string | null; payload: Uint8Array }

/** Delivers between FakeMistNodes. `inject` sends with a sender of the caller's choice. */
export class FakeRoom {
  readonly frames: RoomFrame[] = [];
  /** Return false to lose a frame. */
  pass: (frame: RoomFrame) => boolean = () => true;
  private readonly nodes = new Map<string, FakeMistNode>();
  constructor(readonly name = "room") {}

  /** A factory for `createNode`; the node takes part once it joined. */
  readonly createNode = (id: string): FakeMistNode => {
    const node = new FakeMistNode(id);
    const send = node.sendMessage.bind(node);
    node.sendMessage = (toId, payload, delivery, roomId) => {
      send(toId, payload, delivery, roomId);
      const frame = { from: id, to: toId ?? null, payload: payload.slice() };
      this.frames.push(frame);
      if (this.pass(frame)) this.inject(id, frame.to, frame.payload);
    };
    const leave = node.leaveRoom.bind(node);
    node.leaveRoom = roomId => { leave(roomId); if (this.nodes.get(id) === node) this.nodes.delete(id); };
    node.joinRoom = () => { this.nodes.set(id, node); };
    return node;
  };

  inject(from: string, to: string | null, payload: Uint8Array | string): void {
    for (const [id, node] of this.nodes) {
      if (id !== from && (to === null || to === id)) queueMicrotask(() => node.emit(EVENT_RAW, from, payload, this.name));
    }
  }

  /** Reports a (new) transport connection to both ends. */
  connect(a: string, b: string): void {
    this.nodes.get(a)?.emit(EVENT_PEER_CONNECTED, b, null, this.name);
    this.nodes.get(b)?.emit(EVENT_PEER_CONNECTED, a, null, this.name);
  }

  /** Tells `to` that the connection with `from` ended. */
  disconnect(from: string, to: string): void { this.nodes.get(to)?.emit(EVENT_PEER_DISCONNECTED, from, null, this.name); }

  sessionFrames(kind?: number): RoomFrame[] {
    return this.frames.filter(frame => isSessionFrame(frame.payload) && (kind === undefined || frame.payload[4] === kind));
  }
}

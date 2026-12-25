// Thin wrapper around an injected mist node: owns the node lifecycle,
// persists a random nodeId (or derives it from a DID), and exposes a typed send/receive surface for
// protocol messages. The mistlib wasm wrapper is NOT imported here — apps
// inject their own vendored `MistNode` via `createNode`, so this library
// stays transport-agnostic.
//
// Ported from tc-mistllm/src/lib/node.ts / tc-translate/src/lib/mistllm/node.ts.

import { decode, encode, type ProtocolMessage } from "./protocol.js";
import { isSharedNodeScope } from "./shared-node.js";
import { getPersistentNodeId } from "./id.js";
import { isMistlDid, nodeIdForDid, type MistlSigningIdentity } from "./identity/mistl-sign.js";
import { isSessionFrame, type SessionPurpose } from "./session/links.js";
import { MISTAI_SESSION_PURPOSES, PeerSessionHub, type SessionMember } from "./session/hub.js";
import { RoomSessionView, type RoomSessions } from "./session/room-sessions.js";
import { isAuthenticatedPeer, senderNode, type AuthenticatedPeer, type MessageSender } from "./session/peer.js";
import { isDidHelloWire, PeerAuthSession, type VerifiedPeerChange, type DidHelloRejectReason } from "./identity/peer-auth.js";
import { checkGrant, encodeGrant, verifyGrant, type GrantCheck, type GrantIssuerState, type GrantResult, type GrantV1 } from "./identity/grant.js";
import {
  decodeGrantMessage, encodeGrantMessage, GrantReceiveGate, HeldGrants, readGrant, withRevoked, type PresentedGrant, type PresentingStack,
} from "./identity/grant-exchange.js";

// Mist event/delivery constants, mirrored from the mistlib web wrapper so the
// library does not have to import it. Event codes follow the unified
// native/wasm numbering introduced in mistlib 0.7.1 (peer connected 5→2,
// disconnected 6→3); older engines are not supported.
export const EVENT_RAW = 0;
export const EVENT_PEER_CONNECTED = 2;
export const EVENT_PEER_DISCONNECTED = 3;
export const DELIVERY_RELIABLE = 0;

/** mistlib delivery methods: reliable, unreliable-ordered, unreliable, reliable-unordered. */
export type MistDelivery = 0 | 1 | 2 | 3;

/** Structural interface for the vendored mistlib `MistNode` (or any compatible transport). */
export interface MistNodeLike {
  init(): Promise<void>;
  /** Shared-node handles enforce this requirement atomically at init. */
  requireNodeId?(nodeId: string): void;
  /**
   * `roomId` is an optional 4th arg for multi-room-capable nodes (e.g. the
   * shared-node facade in ./shared-node.ts) to tag which room an event
   * happened in; single-room callers (like `Network` below) can ignore it.
   */
  onEvent(handler: (eventType: number, fromId: string, payload: unknown, roomId?: string) => void): void;
  joinRoom(roomId: string): void | Promise<void>;
  /** Optional async room readiness API exposed by mistlib's web wrapper. */
  joinRoomAsync?(roomId: string): Promise<void>;
  /**
   * Leaves a room. `roomId` is optional so single-room implementations (the
   * original shape of this interface) still satisfy it structurally; a
   * multi-room-capable node should treat an explicit `roomId` as "leave only
   * that room" and no-arg as "leave everything this handle joined".
   */
  leaveRoom(roomId?: string): void;
  sendMessage(toId: string | null | undefined, payload: Uint8Array, delivery?: MistDelivery, roomId?: string): void;
}

export interface NetworkCallbacks {
  onPeerConnected?(peerId: string): void;
  onPeerDisconnected?(peerId: string): void;
  /**
   * `fromId` is what the sender states and only serves as a reply address.
   * Decide access and limits on `sender`: an AuthenticatedPeer when the message
   * was decrypted in a peer session, the bare node id otherwise.
   */
  onMessage?(fromId: string, msg: ProtocolMessage, sender: MessageSender): void;
  /** The peer uses sessions from now on. Its earlier unverified messages may not be its own; ask again. */
  onPeerSecured?(peerId: string): void;
  /** Messages to a peer that uses sessions were given up because no session came up. */
  onSendFailed?(peerId: string, error: Error): void;
  /**
   * A session was set up or renewed for one of `peerAuth.purposes`. A stack that
   * joins a room later misses those; openSession() returns the peer either way.
   */
  onSession?(purpose: SessionPurpose, peer: AuthenticatedPeer): void;
  /**
   * What `peer` sent in a session of `purpose`, except `ai`, which goes to
   * onMessage. Never use it for another purpose. All messages of `capability`
   * come here too, although Network handles the grants in them itself.
   */
  onSessionMessage?(purpose: Exclude<SessionPurpose, "ai">, peer: AuthenticatedPeer, data: Uint8Array): void;
}

/**
 * Optional DID transport authentication with peer sessions. No identity means
 * the legacy anonymous transport.
 */
export interface PeerAuthOptions {
  identity: MistlSigningIdentity;
  /**
   * What this stack uses sessions for; defaults to `ai` and `capability`. An app
   * for chat or profiles names `chat` or `profile`, and `capability` for grants.
   */
  purposes?: readonly SessionPurpose[];
  /** Grants this node holds, which it presents to the peers that need them. */
  grants?: readonly (GrantV1 | string)[];
  /** DIDs besides our own whose `guest` grants count. */
  trustedIssuers?: readonly string[];
  /**
   * What is known from the state records of an issuer, asked for every request.
   * Without it, a grant that its issuer revoked stays valid until it expires.
   */
  state?(issuer: string): GrantIssuerState | undefined;
  /** Refuses a grant, or everything passed on from it, on this node only. */
  isRevoked?(grant: GrantV1): boolean;
  /** A signed DID hello was accepted or lapsed. For discovery and display, never for access. */
  onVerifiedChange?(change: VerifiedPeerChange): void;
  onReject?(room: string, node: string, reason: DidHelloRejectReason): void;
  /**
   * A peer issued a grant to us. Save it. Only a permission from its issuer for
   * itself (`guest`) and renewals of held grants are held already: anyone can
   * call this device theirs, and presenting that ties it to them. Pass a
   * `device` grant to addGrant() only if it comes from the person you paired with.
   */
  onGrantDelivered?(grant: GrantV1): void;
  onGrantPresented?(peerId: string, grant: GrantV1): void;
  /** Held grants were sent; the peer does not confirm them. */
  onGrantsSent?(peerId: string, grants: readonly GrantV1[]): void;
  onError?(error: unknown): void;
}

export interface NetworkOptions {
  /** Factory for the app's vendored mist node (e.g. `(id) => new MistNode(id)`). */
  createNode: (nodeId: string) => MistNodeLike;
  /** Explicit node id; with peerAuth it must match the DID-derived id, otherwise defaults to getPersistentNodeId. */
  nodeId?: string;
  /** localStorage key used by the default persistent node id. */
  nodeIdStorageKey?: string;
  callbacks?: NetworkCallbacks;
  peerAuth?: PeerAuthOptions;
}

/** Defensively coerces whatever the wrapper hands us for EVENT_RAW into decodable input. */
function coercePayload(payload: unknown): Uint8Array | string | null {
  if (payload instanceof Uint8Array) return payload;
  if (typeof payload === "string") return payload;
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  try {
    return new Uint8Array(payload as ArrayBufferLike);
  } catch {
    return null;
  }
}

/** `ses` of a hello of our own. */
function helloPurposes(data: string): readonly unknown[] {
  const { ses } = JSON.parse(data) as { ses?: unknown };
  return Array.isArray(ses) ? ses : [];
}

// mistl keeps one peer-auth state per transport node. Handles multiplexed on
// one shared node (consumer, provider, tunnel in the same room) each verify
// independently, but only the first one with a given DID sends the automatic
// handshake traffic (hellos, replies, periodic broadcasts, capability
// presentation); duplicates would trip the remote 1 msg/s capability limit.
const authSenders = new WeakMap<(nodeId: string) => MistNodeLike, Map<string, Network[]>>();

/** What a peer wants to do. `use` is the purpose of the session its request came in. */
export type GrantRequest = Pick<GrantCheck, "use" | "act" | "res">;
/** With every DID in the grant and its node ids, as in PresentedGrant. */
export type GrantAccess = Extract<GrantResult, { ok: true }> & Pick<PresentedGrant, "parties">;

type PendingMessages = Map<string, { tail: Promise<void> }>;

export class Network {
  private node: MistNodeLike | null = null;
  private readonly createNode: (nodeId: string) => MistNodeLike;
  private nodeId: string | undefined;
  private readonly explicitNodeId: string | undefined;
  private roomId: string | null = null;
  private disposed = false;
  private readonly callbacks: NetworkCallbacks;
  private readonly peerAuth?: PeerAuthOptions;
  private readonly selfDid?: string;
  private auth: PeerAuthSession | undefined;
  private sessions: { hub: PeerSessionHub; member: SessionMember; stack: PresentingStack } | undefined;
  private authStarted = false;
  private readonly purposes: readonly SessionPurpose[];
  private readonly held?: HeldGrants;
  private readonly receiveGate = new GrantReceiveGate();
  /** What the last hello to the whole room said we use sessions for. */
  private announced: readonly unknown[] = [];
  private readonly views = new Set<RoomSessionView>();
  /** Plain messages waiting for a signature check, by stated sender. */
  private readonly pending: PendingMessages = new Map();
  /** The same for messages from sessions, which nobody else can hold up. */
  private readonly securedPending: PendingMessages = new Map();
  private generation = 0;
  private initialGrants?: Promise<void>;

  constructor(options: NetworkOptions) {
    this.createNode = options.createNode;
    this.peerAuth = options.peerAuth;
    this.explicitNodeId = options.nodeId;
    this.nodeId = this.peerAuth ? undefined : options.nodeId ?? getPersistentNodeId(options.nodeIdStorageKey);
    this.callbacks = options.callbacks ?? {};
    this.purposes = [...this.peerAuth?.purposes ?? MISTAI_SESSION_PURPOSES];
    if (this.peerAuth) {
      const selfDid = this.peerAuth.identity.did;
      if (!isMistlDid(selfDid)) throw new Error("peerAuth identity must be an Ed25519 did:key");
      this.selfDid = selfDid;
      this.held = new HeldGrants(selfDid);
    }
  }

  /** Empty until resolveId()/join() resolves an opted-in DID identity. */
  get id(): string {
    return this.nodeId ?? "";
  }

  /** DID-derived id is asynchronous; call before exposing id even before join. */
  async resolveId(): Promise<string> {
    if (!this.peerAuth) return this.nodeId!;
    if (this.peerAuth.identity.did !== this.selfDid) throw new Error("peerAuth identity cannot change on an existing Network");
    if (this.nodeId !== undefined) return this.nodeId;
    const derived = await nodeIdForDid(this.selfDid);
    if (this.explicitNodeId !== undefined && this.explicitNodeId !== derived) {
      throw new Error("explicit nodeId must match the DID-derived node id");
    }
    this.nodeId = derived;
    return derived;
  }

  get currentRoomId(): string | null {
    return this.roomId;
  }

  async join(roomId: string): Promise<void> {
    if (this.disposed) return;
    this.leave();
    const generation = this.generation;
    const nodeId = this.peerAuth ? await this.resolveId() : this.id;
    if (this.disposed || generation !== this.generation) return;
    if (this.peerAuth) {
      this.initialGrants ??= this.loadInitialGrants();
      await this.initialGrants;
    }
    if (this.disposed || generation !== this.generation) return;
    const node = this.createNode(nodeId);
    if (this.peerAuth) node.requireNodeId?.(nodeId);
    await node.init();
    if (this.disposed || generation !== this.generation) {
      node.leaveRoom();
      return;
    }

    this.node = node;
    this.roomId = roomId;
    if (this.peerAuth) {
      this.auth = new PeerAuthSession({
        identity: this.peerAuth.identity, node: nodeId,
        canSendHello: room => this.isAuthSender(room),
        sessions: room => this.sessions?.hub.purposes(room) ?? this.purposes,
        onHello: (room, peer, { ses }) => {
          this.sessions?.hub.announced(room, peer, ses);
          if (Array.isArray(ses) && this.purposes.some(purpose => ses.slice(0, 16).includes(purpose))) this.eachView(view => view.joined(peer));
        },
        transport: {
          sendDirect: (room, peer, data) => this.sendAuth(room, peer, data, true),
          broadcast: (room, data) => {
            if (this.isAuthSender(room)) this.announced = helloPurposes(data);
            this.sendAuth(room, null, data, true);
          },
        },
        onVerifiedChange: change => {
          const presenter = this.sessions?.hub.presenter(change.room);
          if (change.did !== undefined) presenter?.peerVerified(change.node, change.did);
          // The other stacks of this node may stay when this one leaves.
          else if (change.reason !== "left") presenter?.peerGone(change.node);
          this.peerAuth?.onVerifiedChange?.(change);
        },
        onReject: this.peerAuth.onReject,
        onError: this.peerAuth.onError,
      });
      this.registerAuthSender(roomId);
      await this.auth.joinRoom(roomId);
      if (this.disposed || generation !== this.generation) return;
    }

    const active = () => !this.disposed && this.node === node && generation === this.generation;
    const connected = new Map<string, object>();
    if (this.peerAuth) {
      const member: SessionMember = {
        room: roomId,
        purposes: this.purposes,
        sendRaw: (to, data) => { if (active()) node.sendMessage(to, data, DELIVERY_RELIABLE, roomId); },
        onMessage: (purpose, peer, data) => {
          if (!active() || !this.purposes.includes(purpose)) return;
          if (purpose !== "ai") {
            this.guard(() => this.callbacks.onSessionMessage?.(purpose, peer, data));
            this.eachView(view => view.message(purpose, peer, data));
          }
          if (!active()) return;
          const grants = purpose === "capability" ? decodeGrantMessage(data) : undefined;
          // A request may rely on the grant that was sent right before it.
          if (grants || (purpose === "ai" && this.securedPending.has(peer.node))) {
            this.inOrder(this.securedPending, peer.node, active, async current => {
              if (grants) await this.receiveGrants(peer, grants, current);
              else this.dispatchProtocol(peer.node, data, peer);
            });
          } else if (purpose === "ai") this.dispatchProtocol(peer.node, data, peer);
        },
        onEstablished: (purpose, peer) => {
          if (!active() || !this.purposes.includes(purpose)) return;
          if (purpose === "capability") this.sessions?.hub.presenter(roomId).peerVerified(peer.node, peer.did, true);
          this.guard(() => this.callbacks.onSession?.(purpose, peer));
          this.eachView(view => view.established(purpose, peer));
        },
        onSecured: (peer, purpose, via) => {
          const did = this.helloDid(peer);
          if (active() && purpose === "capability" && via === "hello" && did) this.sessions?.hub.presenter(roomId).peerVerified(peer, did, true);
          // A first hello is about to be reported through onVerifiedChange.
          if (active() && purpose === "ai" && this.purposes.includes("ai") && (via === "session" || this.helloDid(peer))) this.callbacks.onPeerSecured?.(peer);
        },
        onSendFailed: (peer, purpose, error) => {
          if (!active()) return;
          if (purpose === "ai") this.callbacks.onSendFailed?.(peer, error);
          this.peerAuth?.onError?.(error);
        },
      };
      const hub = PeerSessionHub.join(this.peerAuth.identity, nodeId, member);
      const stack: PresentingStack = { held: this.held!, onPresented: (peer, grants) => this.guard(() => this.peerAuth?.onGrantsSent?.(peer, grants)) };
      this.sessions = { hub, member, stack };
      hub.presenter(roomId).join(stack);
      this.eachView(view => view.entered(roomId, hub.nodes(roomId, this.purposes)));
    }
    node.onEvent((eventType, fromId, payload, eventRoom) => {
      if (!active() || (eventRoom && eventRoom !== roomId)) return;
      if (eventType === EVENT_RAW) {
        const bytes = coercePayload(payload);
        if (bytes === null) return;
        if (this.sessions && isSessionFrame(bytes)) {
          this.sessions.hub.receive(this.sessions.member, fromId, bytes);
          return;
        }
        if (this.auth) {
          const hello = isDidHelloWire(bytes);
          if (hello || this.pending.has(fromId)) {
            const data = typeof bytes === "string" ? bytes : bytes.slice();
            this.inOrder(this.pending, fromId, active, async () => {
              if (hello) await this.auth?.handleMessage(roomId, fromId, data);
              else this.dispatchPlain(fromId, data);
            });
            return;
          }
        }
        this.dispatchPlain(fromId, bytes);
      } else if (eventType === EVENT_PEER_CONNECTED) {
        this.sessions?.hub.connected(this.sessions.member, fromId);
        if (this.auth) {
          const connection = {};
          connected.set(fromId, connection);
          void this.auth.peerConnected(roomId, fromId).then(() => {
            if (active() && connected.get(fromId) === connection) this.guard(() => this.callbacks.onPeerConnected?.(fromId));
          });
        } else this.callbacks.onPeerConnected?.(fromId);
      } else if (eventType === EVENT_PEER_DISCONNECTED) {
        connected.delete(fromId);
        this.pending.delete(fromId);
        this.securedPending.delete(fromId);
        this.auth?.peerDisconnected(fromId, roomId);
        this.sessions?.hub.presenter(roomId).peerGone(fromId);
        this.sessions?.hub.disconnected(this.sessions.member, fromId);
        this.eachView(view => view.left(fromId));
        this.callbacks.onPeerDisconnected?.(fromId);
      }
    });

    try {
      if (this.peerAuth && node.joinRoomAsync) await node.joinRoomAsync(roomId);
      else await node.joinRoom(roomId);
      if (active()) {
        this.authStarted = this.auth !== undefined;
        await this.auth?.start();
        if (active()) await this.announcePurposes(roomId);
      }
    } catch (error) {
      if (active()) this.leave();
      throw error;
    }
  }

  /** Preserves per-peer arrival order across asynchronous signature checks. */
  private inOrder(pending: PendingMessages, peer: string, active: () => boolean, work: (current: () => boolean) => Promise<void>): void {
    const queue = pending.get(peer) ?? { tail: Promise.resolve() };
    const current = () => active() && pending.get(peer) === queue;
    const tail = queue.tail.then(() => current() ? work(current) : undefined).catch(error => this.peerAuth?.onError?.(error));
    queue.tail = tail;
    pending.set(peer, queue);
    void tail.finally(() => {
      if (pending.get(peer) === queue && queue.tail === tail) pending.delete(peer);
    });
  }

  /** Plain text naming a peer that uses sessions is somebody else's, or a downgrade. */
  private dispatchPlain(fromId: string, bytes: Uint8Array | string): void {
    if (this.sessions?.hub.isKnown(fromId, "ai")) return;
    this.dispatchProtocol(fromId, bytes, fromId);
  }

  private dispatchProtocol(fromId: string, bytes: Uint8Array | string, sender: MessageSender): void {
    const msg = decode(bytes);
    if (msg) this.callbacks.onMessage?.(fromId, msg, sender);
  }

  private sendSecure(toId: string, purpose: SessionPurpose, data: Uint8Array): void {
    this.sessions?.hub.send(this.sessions.member, toId, purpose, data);
  }

  private sendAuth(room: string, toId: string | null, data: string, automatic = false): void {
    if (automatic && !this.isAuthSender(room)) return;
    if (this.roomId === room) this.node?.sendMessage(toId, new TextEncoder().encode(data), DELIVERY_RELIABLE, room);
  }

  private authSenderKey(room: string): string { return `${room}
${this.selfDid}`; }

  private isAuthSender(room: string): boolean {
    return !isSharedNodeScope(this.createNode) || this.authSender(room) === this;
  }

  private authSender(room: string): Network | undefined {
    return authSenders.get(this.createNode)?.get(this.authSenderKey(room))?.[0];
  }

  /** The stack that sends the hellos may have joined for fewer purposes than this one. */
  private async announcePurposes(room: string): Promise<void> {
    const sender = this.authSender(room);
    if (!sender || sender === this) return;
    // One that did not start yet will name ours too.
    if (sender.authStarted && this.purposes.some(purpose => !sender.announced.includes(purpose))) await sender.auth?.tick();
  }

  private registerAuthSender(room: string): void {
    if (!isSharedNodeScope(this.createNode)) return;
    let rooms = authSenders.get(this.createNode);
    if (!rooms) authSenders.set(this.createNode, rooms = new Map());
    const key = this.authSenderKey(room), list = rooms.get(key) ?? [];
    if (!list.includes(this)) list.push(this);
    rooms.set(key, list);
  }

  private unregisterAuthSender(room: string): void {
    const rooms = authSenders.get(this.createNode), key = this.authSenderKey(room), list = rooms?.get(key);
    if (!rooms || !list) return;
    const wasSender = list[0] === this;
    const rest = list.filter(network => network !== this);
    if (rest.length) rooms.set(key, rest); else rooms.delete(key);
    // A successor still joining the room will announce itself at startup.
    const successor = rest[0];
    if (wasSender && successor?.authStarted) {
      void successor.auth?.tick().catch(error => successor.peerAuth?.onError?.(error));
    }
  }

  /** `peer` either holds the grant and presents it, or issued it to us. */
  private async receiveGrants(peer: AuthenticatedPeer, grants: readonly string[], active: () => boolean): Promise<void> {
    if (!this.receiveGate.allow(peer.did)) return;
    for (const raw of grants) {
      const grant = await readGrant(raw);
      if (!active()) return;
      if (!grant) continue;
      const [leaf] = grant.links;
      if (leaf.aud === peer.did) {
        if (this.sessions?.hub.presented.add(grant)) this.guard(() => this.peerAuth?.onGrantPresented?.(peer.node, structuredClone(leaf)));
      } else if (leaf.iss === peer.did && leaf.aud === this.selfDid && leaf.exp > Date.now()) {
        this.held?.add(grant.links, true);
        this.guard(() => this.peerAuth?.onGrantDelivered?.(structuredClone(leaf)));
      }
    }
  }

  /** An app's callback must not keep us from the rest of the work. */
  private guard(run: () => void): void {
    try { run(); } catch (error) { this.report(error); }
  }
  private report(error: unknown): void {
    try {
      if (this.peerAuth?.onError) this.peerAuth.onError(error); else console.error("mistai:", error);
    } catch (second) { console.error("mistai: onError failed", second); }
  }
  private eachView(run: (view: RoomSessionView) => void): void { for (const view of [...this.views]) run(view); }

  /**
   * The authenticated peer that messages to `peerId` currently go to. For
   * outbound decisions and display. A node id seen in an inbound message proves
   * nothing: use the `sender` that came with that message.
   */
  sessionPeer(peerId: string): AuthenticatedPeer | undefined {
    return this.sessions?.hub.current(this.sessions.member.room, peerId);
  }

  /**
   * Sets up a session for one of `peerAuth.purposes`, or returns the peer of the
   * current one. Rejects if the peer does not answer: treat it as unverified.
   */
  async openSession(peerId: string, purpose: SessionPurpose): Promise<AuthenticatedPeer> {
    if (!this.sessions || !this.purposes.includes(purpose)) throw new Error(`no peer sessions for ${purpose}`);
    return this.sessions.hub.open(this.sessions.member.room, peerId, purpose);
  }

  /** Sends in a session of `purpose` and never in plain text. Rejects if none comes up. */
  async sendInSession(peerId: string, purpose: SessionPurpose, data: Uint8Array): Promise<void> {
    if (!this.sessions || !this.purposes.includes(purpose)) throw new Error(`no peer sessions for ${purpose}`);
    await this.sessions.hub.sendSecure(this.sessions.member, peerId, purpose, data);
  }

  /**
   * The sessions of the current room, or of the next one before join(), as
   * mistseed's createAuthRoom() takes them. They end with leave() and go on if
   * this Network joins the same room again, but not in another one. Call it
   * before join() to miss nothing. Needs `peerAuth`.
   */
  roomSessions(): RoomSessions {
    if (!this.peerAuth) throw new Error("sessions need peerAuth");
    const view = new RoomSessionView({
      purposes: this.purposes,
      did: (node, purpose) => this.peerSessions(node).did(purpose),
      open: (node, purpose) => this.openSession(node, purpose),
      send: (node, purpose, data) => this.sendInSession(node, purpose, data),
      report: error => this.report(error),
    });
    this.views.add(view);
    if (this.sessions) view.entered(this.sessions.member.room, this.sessions.hub.nodes(this.sessions.member.room, this.purposes));
    return view;
  }

  /** The DID that `peerId` proved, by purpose: the `sessions` of mistseed's createPeer(). */
  peerSessions(peerId: string): { did(purpose: SessionPurpose): string | undefined } {
    return {
      did: purpose => this.purposes.includes(purpose) ? this.sessions?.hub.current(this.sessions.member.room, peerId, purpose)?.did : undefined,
    };
  }

  /** DID of the current peer session with `peerId`; see sessionPeer(). */
  verifiedDid(peerId: string): string | undefined {
    return this.sessionPeer(peerId)?.did;
  }

  /** Every node id the DID of the current peer session may use (64-bit first), or []. */
  verifiedNodeIds(peerId: string): readonly string[] {
    return this.sessionPeer(peerId)?.nodeIds ?? [];
  }

  /**
   * DID that the peer with this node id signed a hello with. The hello says
   * nothing about who sent any other message, so never grant access on it.
   */
  helloDid(peerId: string): string | undefined {
    return this.roomId === null ? undefined : this.auth?.verifiedDid(this.roomId, peerId);
  }

  /**
   * Whether this peer uses sessions for `purpose`. Plain text naming it is then
   * somebody else's: Network drops it for `ai`, the app has to for the others.
   */
  usesSessions(peerId: string, purpose: SessionPurpose = "ai"): boolean {
    return this.sessions?.hub.isKnown(peerId, purpose) ?? false;
  }

  /** What the sender presented, or the current session peer of a node id. Not checked for a request yet. */
  presentedGrants(sender: MessageSender): PresentedGrant[] {
    const peer = isAuthenticatedPeer(sender) ? sender : this.sessionPeer(senderNode(sender));
    return peer && peer.room === this.roomId ? this.sessions?.hub.presented.forHolder(peer.did) ?? [] : [];
  }

  /**
   * The presented grants that are valid for this request now. Pass the `sender`
   * of the request; a bare node id has none. A result without a `guest` link
   * only tells who `person` is, so check that DID against your own rules. Usage
   * limits (`lim`) are up to the caller.
   */
  async peerGrants(sender: MessageSender, request: GrantRequest): Promise<GrantAccess[]> {
    if (!isAuthenticatedPeer(sender) || this.isRetired(sender.did)) return [];
    const { generation } = this;
    const valid: GrantAccess[] = [];
    for (const { raw, links, parties } of this.presentedGrants(sender)) {
      if (links[0].use !== request.use) continue;
      const result = await verifyGrant(raw, {
        use: request.use, act: request.act, res: request.res, holder: sender.did, verifier: this.selfDid!, trustedRoots: this.trustedRoots,
        state: issuer => withRevoked(this.peerAuth?.state?.(issuer), issuer, links, this.peerAuth?.isRevoked),
      });
      if (result.ok) valid.push({ ...result, parties });
    }
    if (generation !== this.generation || this.isRetired(sender.did)) return [];
    // The first ones may have ended while the others were checked.
    return valid.filter(({ person, links }) => !this.isRetired(person) && links.every(link => {
      const state = this.peerAuth?.state?.(link.iss);
      return link.exp > Date.now() && !this.isRetired(link.iss) && !state?.revokedGrants.has(link.id) && !state?.revokedDevices.has(link.aud) && !this.peerAuth?.isRevoked?.(link);
    }));
  }

  /** Whose `guest` grants count: our own DID and `peerAuth.trustedIssuers`. */
  get trustedRoots(): string[] { return this.selfDid === undefined ? [] : [this.selfDid, ...this.peerAuth?.trustedIssuers ?? []]; }

  /** Whether another key succeeded this one, so that it proves nothing any more. */
  isRetired(did: string): boolean { return (this.peerAuth?.state?.(did)?.retiredAt ?? null) !== null; }

  private async loadInitialGrants(): Promise<void> {
    for (const grant of this.peerAuth?.grants ?? []) {
      if (!await this.addGrant(grant)) this.peerAuth?.onError?.(new Error("a held grant is invalid, expired or not ours"));
    }
  }

  /** Holds a grant issued to us and presents it. False if it is not usable. */
  async addGrant(grant: GrantV1 | string): Promise<boolean> {
    const links = await checkGrant(typeof grant === "string" ? grant : encodeGrant(grant));
    return !!links && !this.disposed && !!this.held?.add(links);
  }
  /** Stops presenting a held grant. Peers that have it keep it until it expires. */
  removeGrant(id: string): boolean { return this.held?.remove(id) ?? false; }
  get heldGrants(): GrantV1[] { return this.held?.grants ?? []; }

  /** Sends a grant we issued to its holder. Rejects if it is not for this peer or no session comes up. */
  async deliverGrant(peerId: string, grant: GrantV1): Promise<void> {
    if (grant.iss !== this.selfDid) throw new Error("only the issuer delivers a grant");
    const peer = await this.openSession(peerId, "capability");
    if (peer.did !== grant.aud) throw new Error("the grant is for somebody else");
    await this.sendInSession(peerId, "capability", encodeGrantMessage([new TextDecoder().decode(encodeGrant(grant))]));
  }

  /** Sends in a peer session to every peer that uses them, in plain text to the others. */
  send(toId: string | null, msg: ProtocolMessage): void {
    if (!this.sessions) this.node?.sendMessage(toId, encode(msg), DELIVERY_RELIABLE);
    else if (toId === null) this.sessions.hub.broadcast(this.sessions.member, "ai", encode(msg));
    else this.sendSecure(toId, "ai", encode(msg));
  }

  leave(): void {
    ++this.generation;
    if (this.roomId !== null && this.auth) this.unregisterAuthSender(this.roomId);
    this.pending.clear();
    this.securedPending.clear();
    this.auth?.dispose();
    this.auth = undefined;
    this.authStarted = false;
    if (this.sessions) {
      const { hub, member, stack } = this.sessions;
      hub.presenter(member.room).leave(stack);
      hub.leave(member);
    }
    this.sessions = undefined;
    this.announced = [];
    this.node?.leaveRoom();
    this.node = null;
    this.roomId = null;
    this.eachView(view => view.exited());
  }

  destroy(): void {
    this.leave();
    this.disposed = true;
    this.views.clear();
  }
}

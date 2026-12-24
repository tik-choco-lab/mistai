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
import { isAuthenticatedPeer, senderAccount, senderNode, type AuthenticatedPeer, type MessageSender } from "./session/peer.js";
import { isDidHelloWire, PeerAuthSession, type VerifiedPeerChange, type DidHelloRejectReason } from "./identity/peer-auth.js";
import {
  CAP_DELIVER_TYPE, CAP_PRESENT_TYPE, CapabilityPresenter, IssuedCapabilityStore, PresentedCapabilityStore,
  capabilityWireType, checkCapability, decodeCapabilityPresent, encodeCapabilityDeliver, verifyCapabilityDeliver, verifyCapabilityPresent,
  verifyCapabilityRevoke, type CapabilityContext, type CapabilityCheckResult, type CapabilityService, type SignedCapability,
} from "./identity/capability.js";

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
}

/**
 * Optional DID transport authentication with peer sessions. No identity means
 * the legacy anonymous transport.
 */
export interface PeerAuthOptions {
  identity: MistlSigningIdentity;
  capabilities?: readonly SignedCapability[];
  /** Additional trusted capability roots, either common to both services or per service. */
  trustedIssuers?: readonly string[] | Partial<Record<CapabilityService, readonly string[]>>;
  /** A signed DID hello was accepted or lapsed. For discovery and display, never for access. */
  onVerifiedChange?(change: VerifiedPeerChange): void;
  onReject?(room: string, node: string, reason: DidHelloRejectReason): void;
  onCapabilityDelivered?(cap: SignedCapability): void;
  onCapabilityPresented?(peerId: string, cap: SignedCapability): void;
  /** Held cap sent locally; no remote registration ACK is implied. */
  onCapabilitySent?(peerId: string, cap: SignedCapability): void;
  onCapabilityRevoked?(ids: readonly string[]): void;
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

// mistl keeps one peer-auth state per transport node. Handles multiplexed on
// one shared node (consumer, provider, tunnel in the same room) each verify
// independently, but only the first one with a given DID sends the automatic
// handshake traffic (hellos, replies, periodic broadcasts, capability
// presentation); duplicates would trip the remote 1 msg/s capability limit.
const authSenders = new WeakMap<(nodeId: string) => MistNodeLike, Map<string, Network[]>>();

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
  private sessions: { hub: PeerSessionHub; member: SessionMember } | undefined;
  private authStarted = false;
  private readonly presenter?: CapabilityPresenter;
  private readonly issued?: IssuedCapabilityStore;
  private readonly presented = new PresentedCapabilityStore(() => Date.now(), () => performance.now());
  /** Plain messages waiting for a signature check, by stated sender. */
  private readonly pending: PendingMessages = new Map();
  /** The same for messages from sessions, which nobody else can hold up. */
  private readonly securedPending: PendingMessages = new Map();
  private generation = 0;
  private initialCapabilities?: Promise<void>;

  constructor(options: NetworkOptions) {
    this.createNode = options.createNode;
    this.peerAuth = options.peerAuth;
    this.explicitNodeId = options.nodeId;
    this.nodeId = this.peerAuth ? undefined : options.nodeId ?? getPersistentNodeId(options.nodeIdStorageKey);
    this.callbacks = options.callbacks ?? {};
    if (this.peerAuth) {
      const selfDid = this.peerAuth.identity.did;
      if (!isMistlDid(selfDid)) throw new Error("peerAuth identity must be an Ed25519 did:key");
      this.selfDid = selfDid;
      this.presenter = new CapabilityPresenter({
        selfDid, sendDirect: (room, node, data) => {
          if (this.roomId === room && this.isAuthSender(room)) this.sendSecure(node, "capability", new TextEncoder().encode(data));
        },
        onPresented: (_room, node, cap) => this.peerAuth?.onCapabilitySent?.(node, cap),
        onError: this.peerAuth.onError,
      });
      this.issued = new IssuedCapabilityStore({
        identity: this.peerAuth.identity,
        broadcast: data => { if (this.roomId !== null) this.sendAuth(this.roomId, null, data); },
        onError: this.peerAuth.onError,
      });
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
      this.initialCapabilities ??= this.loadInitialCapabilities();
      await this.initialCapabilities;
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
        sessions: MISTAI_SESSION_PURPOSES,
        onHello: (room, peer, hello) => this.sessions?.hub.announced(room, peer, hello.ses),
        transport: {
          sendDirect: (room, peer, data) => this.sendAuth(room, peer, data, true),
          broadcast: (room, data) => this.sendAuth(room, null, data, true),
        },
        onVerifiedChange: change => {
          if (change.did !== undefined) this.presenter?.peerVerified(change.room, change.node, change.did);
          else this.presenter?.peerGone(change.room, change.node);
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
        sendRaw: (to, data) => { if (active()) node.sendMessage(to, data, DELIVERY_RELIABLE, roomId); },
        onMessage: (purpose, peer, data) => {
          if (!active()) return;
          const type = purpose === "capability" ? capabilityWireType(data) : undefined;
          // A request may rely on the grant that was sent right before it.
          if (type || (purpose === "ai" && this.securedPending.has(peer.node))) {
            this.inOrder(this.securedPending, peer.node, active, async current => {
              if (type) await this.receiveCapability(peer, data, type, current);
              else this.dispatchProtocol(peer.node, data, peer);
            });
          } else if (purpose === "ai") this.dispatchProtocol(peer.node, data, peer);
        },
        onSecured: (peer, purpose, via) => {
          // A first hello is about to be reported through onVerifiedChange.
          if (active() && purpose === "ai" && (via === "session" || this.helloDid(peer))) this.callbacks.onPeerSecured?.(peer);
        },
        onSendFailed: (peer, purpose, error) => {
          if (!active()) return;
          if (purpose === "ai") this.callbacks.onSendFailed?.(peer, error);
          this.peerAuth?.onError?.(error);
        },
      };
      this.sessions = { hub: PeerSessionHub.join(this.peerAuth.identity, nodeId, member), member };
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
          const capType = capabilityWireType(bytes);
          if (hello || capType || this.pending.has(fromId)) {
            const data = typeof bytes === "string" ? bytes : bytes.slice();
            this.inOrder(this.pending, fromId, active, async current => {
              if (hello) await this.auth?.handleMessage(roomId, fromId, data);
              else if (capType) await this.receiveCapability(fromId, data, capType, current);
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
            if (active() && connected.get(fromId) === connection) this.callbacks.onPeerConnected?.(fromId);
          });
        } else this.callbacks.onPeerConnected?.(fromId);
      } else if (eventType === EVENT_PEER_DISCONNECTED) {
        connected.delete(fromId);
        this.pending.delete(fromId);
        this.securedPending.delete(fromId);
        this.auth?.peerDisconnected(fromId, roomId);
        this.sessions?.hub.disconnected(this.sessions.member, fromId);
        this.callbacks.onPeerDisconnected?.(fromId);
      }
    });

    try {
      if (this.peerAuth && node.joinRoomAsync) await node.joinRoomAsync(roomId);
      else await node.joinRoom(roomId);
      if (active()) {
        this.authStarted = this.auth !== undefined;
        await this.auth?.start();
        if (active()) this.issued?.start();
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
    if (!isSharedNodeScope(this.createNode)) return true;
    return authSenders.get(this.createNode)?.get(this.authSenderKey(room))?.[0] === this;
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

  private issuers(service?: CapabilityService): readonly string[] {
    const configured = this.peerAuth?.trustedIssuers;
    if (!configured) return [];
    if (Array.isArray(configured)) return configured as readonly string[];
    const byService = configured as Partial<Record<CapabilityService, readonly string[]>>;
    return service ? byService[service] ?? [] : [...(byService.ai ?? []), ...(byService.escrow ?? [])];
  }

  private isRevoked(cap: SignedCapability): boolean {
    return this.presented.isRevoked(cap) || !!this.issued?.isRevoked(cap);
  }

  /** Grants count only from their holder's or issuer's session. A revocation
   * is broadcast in plain text and carries its own signature. */
  private async receiveCapability(sender: MessageSender, data: Uint8Array | string,
    type: NonNullable<ReturnType<typeof capabilityWireType>>, active: () => boolean): Promise<void> {
    if (!this.peerAuth || !this.presenter || !this.presented.allowReceive(senderAccount(sender))) return;
    const fromId = senderNode(sender);
    const holds = type === CAP_PRESENT_TYPE || type === CAP_DELIVER_TYPE;
    const peerDid = isAuthenticatedPeer(sender) ? sender.did : holds ? undefined : this.helloDid(fromId);
    if (!peerDid) return;
    const selfDid = this.selfDid!;
    const now = Date.now();
    if (type === CAP_PRESENT_TYPE) {
      // Determine service only to select its trusted roots; verify every signed field afterward.
      const svc = decodeCapabilityPresent(data)?.cap as Partial<SignedCapability> | undefined;
      const service = svc?.svc;
      if (service !== "ai" && service !== "escrow") return;
      const result = await verifyCapabilityPresent(data, {
        peerDid, providerDid: selfDid, now, svc: service, trustedIssuers: this.issuers(service),
        isRevoked: cap => this.isRevoked(cap),
      });
      if (result.ok && active() && !this.isRevoked(result.cap) && this.presented.add(result.cap, fromId)) {
        this.peerAuth.onCapabilityPresented?.(fromId, result.cap);
      }
    } else if (type === CAP_DELIVER_TYPE) {
      const result = await verifyCapabilityDeliver(data, { peerDid, selfDid, now });
      if (result.ok && active() && !this.isRevoked(result.cap) && this.presenter.add(result.cap)) {
        this.peerAuth.onCapabilityDelivered?.(result.cap);
      }
    } else {
      const held = this.presenter.heldCapabilities;
      const revoke = await verifyCapabilityRevoke(data, {
        now, peerDid, fromNode: fromId,
        trustedIssuers: [selfDid, ...this.issuers(), ...this.presented.trustedChainIssuers(),
          ...held.flatMap(cap => {
            const issuers: string[] = [];
            for (let link: SignedCapability | undefined = cap; link; link = link.prf) issuers.push(link.fromId);
            return issuers;
          })],
      });
      if (revoke && active()) {
        this.presented.applyRevoke(revoke, held);
        this.presenter.applyRevoke(revoke);
        this.peerAuth.onCapabilityRevoked?.(revoke.ids);
      }
    }
  }

  /**
   * The authenticated peer that messages to `peerId` currently go to. For
   * outbound decisions and display. A node id seen in an inbound message proves
   * nothing: use the `sender` that came with that message.
   */
  sessionPeer(peerId: string): AuthenticatedPeer | undefined {
    return this.sessions?.hub.current(this.sessions.member.room, peerId);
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

  /** Whether plain text naming this peer is dropped because it uses sessions. */
  usesSessions(peerId: string): boolean {
    return this.sessions?.hub.isKnown(peerId, "ai") ?? false;
  }

  /** Live presented capabilities of the sender, or of the current session peer for a node id. */
  presentedCapabilities(sender: MessageSender): SignedCapability[] {
    const peer = isAuthenticatedPeer(sender) ? sender : this.sessionPeer(senderNode(sender));
    return peer && peer.room === this.roomId
      ? this.presented.forHolder(peer.did, peer.node).filter(cap => !this.isRevoked(cap)) : [];
  }

  /**
   * Provider request-time verification. Pass the `sender` of the request; a
   * node id is not authenticated and never has a capability. Host still applies
   * policy and usage limits.
   */
  async checkPeerCapability(sender: MessageSender, ctx: Omit<CapabilityContext, "now" | "aud" | "to" | "trustedIssuers" | "isRevoked">): Promise<CapabilityCheckResult | undefined> {
    if (!isAuthenticatedPeer(sender) || !this.peerAuth) return undefined;
    const { did } = sender;
    const generation = this.generation;
    for (const cap of this.presentedCapabilities(sender)) {
      const result = await checkCapability(cap, {
        ...ctx, now: Date.now(), aud: did, to: this.selfDid!,
        trustedIssuers: this.issuers(cap.svc), isRevoked: link => this.isRevoked(link),
      });
      if (result.ok && generation === this.generation &&
          !this.isRevoked(cap) && cap.exp > Date.now()) return result;
    }
    return undefined;
  }

  private async loadInitialCapabilities(): Promise<void> {
    for (const cap of this.peerAuth?.capabilities ?? []) {
      if (!await this.addCapability(cap)) this.peerAuth?.onError?.(new Error("invalid or unavailable held capability"));
    }
  }

  /** Import a held grant; full verification is performed before scheduling presentation. */
  async addCapability(cap: SignedCapability): Promise<boolean> {
    if (!this.peerAuth || !this.presenter || this.disposed) return false;
    const result = await checkCapability(cap, { now: Date.now(), aud: this.selfDid });
    return result.ok && !this.isRevoked(result.cap) && this.presenter.add(result.cap);
  }

  get heldCapabilities(): SignedCapability[] { return this.presenter?.heldCapabilities ?? []; }
  get issuedCapabilities(): Array<{ cap: SignedCapability; revoked: boolean }> { return this.issued?.records ?? []; }

  /** Record locally issued capabilities (including restored revoked records). */
  async addIssuedCapability(cap: SignedCapability, revoked = false): Promise<boolean> {
    if (!this.peerAuth || !this.issued || this.disposed) return false;
    const result = await checkCapability(cap, { now: Date.now() });
    if (!result.ok || this.disposed || !this.issued.add(result.cap, revoked)) return false;
    if (revoked) {
      const revoke = { fromId: result.cap.fromId, ids: [result.cap.id] };
      this.presented.applyRevoke(revoke, [result.cap]);
      this.presenter?.applyRevoke(revoke);
    }
    return true;
  }

  /** Send an issued grant directly to its holder. */
  deliverCapability(peerId: string, cap: SignedCapability): boolean {
    const record = this.issued?.records.find(r => r.cap.id === cap.id && r.cap.fromId === cap.fromId && !r.revoked);
    // The grant is of use to its holder only, so the hello is enough to pick the address.
    if (!record || (this.verifiedDid(peerId) ?? this.helloDid(peerId)) !== record.cap.aud) return false;
    this.sendSecure(peerId, "capability", new TextEncoder().encode(encodeCapabilityDeliver(record.cap)));
    return true;
  }

  revokeCapability(id: string): boolean {
    const record = this.issued?.records.find(r => r.cap.id === id);
    if (!record || !this.issued?.revoke(id)) return false;
    const revoke = { fromId: record.cap.fromId, ids: [id] };
    this.presented.applyRevoke(revoke, [record.cap]);
    this.presenter?.applyRevoke(revoke);
    return true;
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
    this.issued?.stop();
    this.sessions?.hub.leave(this.sessions.member);
    this.sessions = undefined;
    this.node?.leaveRoom();
    this.node = null;
    this.roomId = null;
  }

  destroy(): void {
    this.leave();
    this.disposed = true;
    this.presenter?.dispose();
  }
}

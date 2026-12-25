// Exchange of grants in `capability` sessions: the `grant` message of
// `mist-auth` v1 (protocol/docs/plans/auth/state.md), what this node holds and
// presents, and what its peers presented. State records are not handled here;
// NetworkCallbacks.onSessionMessage hands them to a library that keeps them.
import { checkGrant, encodeGrant, type GrantIssuerState, type GrantV1 } from "./grant.js";
import { nodeIdsForDid } from "./mistl-sign.js";
import { parseStrictJson, StrictJsonError } from "./strict-json.js";

const AUTH_MESSAGE_TAG = "mist-auth";
const MAX_MESSAGE_BYTES = 512 * 1024;
const MAX_PER_MESSAGE = 8;
const MAX_HELD = 256;
const MAX_HELD_PER_ISSUER = 16;
/** Strangers cannot use up the room for the grants an app adds itself. */
const MAX_HELD_DELIVERED = MAX_HELD / 2;
const MAX_PRESENTED = 1024;
const MAX_PRESENTED_PER_HOLDER = 16;
const MAX_PRESENTING_PEERS = 1024;
const PRESENT_INTERVAL_MS = 60_000;
const PRESENT_AGAIN_MS = 10_000;
/** mistl takes one grant message per second from each peer. */
const PRESENT_SPACING_MS = 1_100;
const RECEIVE_BURST = 4;
const RECEIVE_INTERVAL_MS = 1_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** Presented grants are kept as received, since the size limit counts those bytes. */
const encodeText = (grant: GrantV1) => decoder.decode(encodeGrant(grant));

export function encodeGrantMessage(grants: readonly string[]): Uint8Array {
  if (grants.length > MAX_PER_MESSAGE) throw new RangeError(`at most ${MAX_PER_MESSAGE} grants per message`);
  return encoder.encode(JSON.stringify({ t: AUTH_MESSAGE_TAG, v: 1, type: "grant", grants }));
}

/** The grants of a `grant` message, unchecked. Undefined for any other or malformed message. */
export function decodeGrantMessage(data: Uint8Array): string[] | undefined {
  if (data.length > MAX_MESSAGE_BYTES) return undefined;
  let message: unknown;
  try { message = parseStrictJson(data); } catch (error) {
    if (error instanceof StrictJsonError) return undefined;
    throw error;
  }
  if (typeof message !== "object" || message === null || Array.isArray(message)) return undefined;
  const { t, v, type, grants, ...unknown } = message as Record<string, unknown>;
  return t === AUTH_MESSAGE_TAG && v === 1 && type === "grant" && Object.keys(unknown).length === 0 &&
    Array.isArray(grants) && grants.length <= MAX_PER_MESSAGE && grants.every(grant => typeof grant === "string") ? grants : undefined;
}

/** Whose permission a grant and its parents pass on. */
export const grantAuthority = (links: readonly GrantV1[]): string => links[links.length - 1].iss;
/** Whether it lets somebody else act, instead of only naming the person behind a device. */
export const isGuestGrant = (links: readonly GrantV1[]): boolean => links.some(link => link.rel === "guest");
/** Signatures on files and documents are checked with those, not in a session. */
const isForSessions = ({ use }: GrantV1) => use !== "file-sign" && use !== "agreement";

interface HeldGrant { links: readonly GrantV1[]; raw: string }

/** The verifiers it names, else everybody for a device's own grant and the authority for a guest's. */
const isFor = (links: readonly GrantV1[], did: string): boolean =>
  links[0].to ? links[0].to.includes(did) : !isGuestGrant(links) || grantAuthority(links) === did;

/** The grants one network stack holds for its own DID. */
export class HeldGrants {
  private readonly held = new Map<string, HeldGrant>();
  /** Set by the presenter while the stack is in a room. */
  onAdded?: (links: readonly GrantV1[]) => void;
  constructor(private readonly selfDid: string) {}

  get grants(): GrantV1[] {
    this.prune();
    return [...this.held.values()].map(({ links }) => structuredClone(links[0]));
  }

  /**
   * Keeps a grant. One with the same scope from the same issuer is replaced if
   * it ends earlier. False if it is not usable or there are too many.
   *
   * `delivered` is for a grant that somebody sent without being asked. Presenting
   * one ties us to its issuer, so that a rule against them hits us too. Only a
   * renewal, or a permission that nobody but its issuer gets to see, is kept.
   */
  add(links: readonly GrantV1[], delivered = false): boolean {
    this.prune();
    const [grant] = links;
    if (grant.aud !== this.selfDid || grant.exp <= Date.now() || !isForSessions(grant)) return false;
    // The parent and the limits are part of the scope: two of them may differ in what they allow.
    const key = JSON.stringify([grant.iss, grant.rel, grant.use, grant.act, grant.res, grant.to ?? null, grant.lim ?? null, grant.par?.id ?? null]);
    const previous = this.held.get(key);
    if (previous && previous.links[0].id !== grant.id && previous.links[0].exp > grant.exp) return false;
    if (!previous && delivered && (grant.rel !== "guest" || links.length > 1 || grant.to || this.held.size >= MAX_HELD_DELIVERED)) return false;
    if (!previous && (this.held.size >= MAX_HELD ||
        [...this.held.values()].filter(held => held.links[0].iss === grant.iss).length >= MAX_HELD_PER_ISSUER)) return false;
    // Last in the map: the newest ones are presented first.
    this.held.delete(key);
    this.held.set(key, { links: structuredClone(links) as GrantV1[], raw: encodeText(grant) });
    this.onAdded?.(links);
    return true;
  }

  remove(id: string): boolean {
    let removed = false;
    for (const [key, { links }] of this.held) if (links[0].id === id) removed = this.held.delete(key);
    return removed;
  }

  /** What to present to `did`, oldest first. */
  presentable(did: string): HeldGrant[] {
    this.prune();
    return [...this.held.values()].filter(({ links }) => isFor(links, did));
  }

  private prune(): void {
    for (const [key, { links }] of this.held) if (links[0].exp <= Date.now()) this.held.delete(key);
  }
}

/** One stack whose grants are presented. */
export interface PresentingStack {
  held: HeldGrants;
  onPresented?(node: string, grants: readonly GrantV1[]): void;
}

interface PresentingPeer {
  did: string;
  /** Earliest time of the next message. */
  nextAt: number;
  /** When the next message is planned. */
  dueAt: number;
  /** When the last round started. */
  startedAt: number;
  /** What is left of the current round. */
  rest: HeldGrant[];
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Presents the held grants of all stacks that are one peer in a room to each
 * verified peer that may need them, and again every minute because nothing
 * acknowledges them.
 */
export class GrantPresenter {
  private readonly peers = new Map<string, PresentingPeer>();
  private readonly stacks = new Set<PresentingStack>();
  /** `send` uses a `capability` session, and returns false if this peer does not have those. */
  constructor(private readonly send: (node: string, data: Uint8Array) => boolean) {}

  join(stack: PresentingStack): void {
    this.stacks.add(stack);
    stack.held.onAdded = links => { for (const [node, peer] of this.peers) if (isFor(links, peer.did)) this.start(node, peer, 0); };
    for (const [node, peer] of this.peers) if (stack.held.presentable(peer.did).length) this.start(node, peer, 0);
  }

  /** Forgets the peers with the last stack, but no grants. */
  leave(stack: PresentingStack): void {
    if (this.stacks.delete(stack)) stack.held.onAdded = undefined;
    if (!this.stacks.size) for (const node of [...this.peers.keys()]) this.peerGone(node);
  }

  /** `node` belongs to `did`. Call again with `renewed` when it may have lost what it was sent. */
  peerVerified(node: string, did: string, renewed = false): void {
    if (!this.stacks.size) return;
    let peer = this.peers.get(node);
    if (peer?.did === did && !renewed) return;
    if (!peer) {
      if (this.peers.size >= MAX_PRESENTING_PEERS) return;
      this.peers.set(node, peer = { did, nextAt: 0, dueAt: Infinity, startedAt: -Infinity, rest: [] });
    }
    // A peer can force renewals, so they do not repeat a round that just ran.
    const again = peer.did === did ? peer.startedAt + PRESENT_AGAIN_MS : 0;
    peer.did = did;
    if (again < peer.dueAt) this.start(node, peer, again - performance.now());
  }

  peerGone(node: string): void {
    clearTimeout(this.peers.get(node)?.timer);
    this.peers.delete(node);
  }

  private start(node: string, peer: PresentingPeer, delay: number): void {
    peer.rest = [];
    this.schedule(node, peer, delay);
  }

  private schedule(node: string, peer: PresentingPeer, delay: number): void {
    clearTimeout(peer.timer);
    const wait = Math.max(delay, peer.nextAt - performance.now(), 0);
    peer.dueAt = performance.now() + wait;
    peer.timer = setTimeout(() => this.present(node, peer), wait);
  }

  private present(node: string, peer: PresentingPeer): void {
    if (!peer.rest.length) {
      const due = new Map([...this.stacks].flatMap(({ held }) => held.presentable(peer.did)).map(held => [held.raw, held]));
      // As many as a peer keeps for one holder, the newest first.
      peer.rest = [...due.values()].reverse().slice(0, MAX_PRESENTED_PER_HOLDER);
      if (peer.rest.length) peer.startedAt = performance.now();
    }
    const now = peer.rest.splice(0, MAX_PER_MESSAGE);
    let sent = false;
    if (now.length) {
      sent = this.send(node, encodeGrantMessage(now.map(({ raw }) => raw)));
      if (sent) peer.nextAt = performance.now() + PRESENT_SPACING_MS;
      else { peer.rest = []; peer.startedAt = -Infinity; }
    }
    if (this.peers.get(node) !== peer) return;
    this.schedule(node, peer, peer.rest.length ? 0 : PRESENT_INTERVAL_MS);
    if (!sent) return;
    for (const stack of [...this.stacks]) {
      const own = new Set(stack.held.presentable(peer.did).map(({ raw }) => raw));
      const grants = now.filter(({ raw }) => own.has(raw)).map(({ links }) => structuredClone(links[0]));
      if (grants.length) stack.onPresented?.(node, grants);
    }
  }
}

/** A received grant. Signed and well formed, but only verifyGrant() says whether it is valid now. */
export interface PresentedGrant {
  readonly raw: string;
  /** The grant, then its parents. */
  readonly links: readonly GrantV1[];
  /** Every DID in it, each followed by the node ids it may use (64-bit first), to match local rules. */
  readonly parties: readonly (readonly string[])[];
}

/** Limits the signature checks one peer can cause. */
export class GrantReceiveGate {
  private readonly gates = new Map<string, { tokens: number; at: number }>();

  allow(did: string): boolean {
    const now = performance.now();
    const refill = ({ tokens, at }: { tokens: number; at: number }) => Math.min(RECEIVE_BURST, tokens + (now - at) / RECEIVE_INTERVAL_MS);
    let gate = this.gates.get(did);
    if (!gate) {
      if (this.gates.size >= MAX_PRESENTED) for (const [key, other] of this.gates) if (refill(other) >= RECEIVE_BURST) this.gates.delete(key);
      if (this.gates.size >= MAX_PRESENTED) return false;
      this.gates.set(did, gate = { tokens: RECEIVE_BURST, at: now });
    }
    gate.tokens = refill(gate);
    gate.at = now;
    if (gate.tokens < 1) return false;
    gate.tokens -= 1;
    return true;
  }
}

/** What peers presented, by the DID of their session. */
export class PresentedGrantStore {
  private presented: PresentedGrant[] = [];

  /** False if it is expired. When there are too many, whoever has the most loses their oldest one. */
  add(grant: PresentedGrant): boolean {
    this.prune();
    const [leaf] = grant.links;
    if (leaf.exp <= Date.now()) return false;
    this.presented = this.presented.filter(({ links: [other] }) => other.id !== leaf.id || other.iss !== leaf.iss || other.aud !== leaf.aud);
    const own = this.forHolder(leaf.aud);
    const oldest = own.length >= MAX_PRESENTED_PER_HOLDER ? own[0] : this.presented.length >= MAX_PRESENTED ? this.oldestOfLargest() : undefined;
    if (oldest) this.presented.splice(this.presented.indexOf(oldest), 1);
    this.presented.push(grant);
    return true;
  }

  forHolder(did: string): PresentedGrant[] {
    this.prune();
    return this.presented.filter(({ links }) => links[0].aud === did);
  }

  private oldestOfLargest(): PresentedGrant {
    const counts = new Map<string, number>();
    for (const { links: [{ aud }] } of this.presented) counts.set(aud, (counts.get(aud) ?? 0) + 1);
    const most = Math.max(...counts.values());
    return this.presented.find(({ links: [{ aud }] }) => counts.get(aud) === most)!;
  }

  private prune(): void { this.presented = this.presented.filter(({ links }) => links[0].exp > Date.now()); }
}

/** Checks a received grant before it is stored. */
export async function readGrant(raw: string): Promise<PresentedGrant | undefined> {
  const links = await checkGrant(raw);
  if (!links || !isForSessions(links[0])) return undefined;
  const dids = new Set(links.flatMap(link => [link.iss, link.aud]));
  return { raw, links, parties: await Promise.all([...dids].map(async did => [did, ...await nodeIdsForDid(did)])) };
}

/** `state` with the grants that `isRevoked` names added, for verifyGrant(). */
export function withRevoked(state: GrantIssuerState | undefined, issuer: string, links: readonly GrantV1[], isRevoked?: (grant: GrantV1) => boolean): GrantIssuerState | undefined {
  const revoked = isRevoked ? links.filter(link => link.iss === issuer && isRevoked(link)) : [];
  if (!revoked.length) return state;
  const base = state ?? { records: [], conflict: false, revokedDevices: new Map(), revokedGrants: new Map(), retiredAt: null };
  return { ...base, revokedGrants: new Map([...base.revokedGrants, ...revoked.map((link): [string, number] => [link.id, 0])]) };
}

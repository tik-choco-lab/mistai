// Who sent a message, as far as this node can tell.
//
// The transport's `from` is stated by the sender, so it is only good for
// replies, routing and rate limits. Access decisions need an
// AuthenticatedPeer, which only the session layer creates, from a frame it
// decrypted.

/** The other end of an authenticated session: it holds the key of `did`. */
export interface AuthenticatedPeer {
  readonly room: string;
  /** Transport node id the session is bound to. */
  readonly node: string;
  readonly did: string;
  /** Every node id `did` may use (64-bit first), so rules for one cover the other. */
  readonly nodeIds: readonly string[];
}

/** A bare node id is a claim by the sender and is never authenticated. */
export type MessageSender = string | AuthenticatedPeer;

// Tracks the objects made here, so a look-alike built elsewhere (for example
// from parsed JSON) is not mistaken for an authenticated peer.
const genuine = new WeakSet<object>();

/** Session layer only. Not exported from the package. */
export function createAuthenticatedPeer(room: string, node: string, did: string, nodeIds: readonly string[]): AuthenticatedPeer {
  const peer = Object.freeze({ room, node, did, nodeIds: Object.freeze([...nodeIds]) });
  genuine.add(peer);
  return peer;
}

export function isAuthenticatedPeer(sender: unknown): sender is AuthenticatedPeer {
  return typeof sender === "object" && sender !== null && genuine.has(sender);
}

export function senderNode(sender: MessageSender): string {
  return typeof sender === "string" ? sender : sender.node;
}

/**
 * Key for quotas, limits and ownership. A claimed node id never shares it with
 * the peer that really has that id, and a DID has one key for all its node ids.
 */
export function senderAccount(sender: MessageSender): string {
  return isAuthenticatedPeer(sender) ? `node:${sender.nodeIds[0]}` : `unverified:${senderNode(sender)}`;
}

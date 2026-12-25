// Signed wire messages of the first format (tc-chat:post, tc-news:article, ...):
// the author's DID key signs every other field. New formats use mistseed's
// signed envelope v2.
import { isEd25519DidKey, signStringWithDidIdentity, verifyStringWithDid, type DidIdentity } from "./didKey.js";
import { stableStringify } from "./stableStringify.js";

export type ResolvedSender = {
  /** The DID whose key signed the wire. */
  id: string;
  /** The same as `id`. */
  leaf: string;
  /**
   * The wire carries a DelegationV1. It proves nothing about a person: show the
   * message under the device's own name, marked as the old format.
   */
  legacyDelegation: boolean;
};

function signingPayload(wire: Record<string, unknown>): string {
  const { signature: _signature, ...unsigned } = wire;
  return stableStringify(unsigned);
}

/** Signs every field of `fields` with `identity` and returns them with `signature`. */
export async function signWire(fields: Record<string, unknown> & { fromId: string }, identity: DidIdentity): Promise<Record<string, unknown>> {
  if (identity.did !== fields.fromId) {
    throw new Error("wire fromId does not match the local DID identity");
  }
  const { signature: _signature, ...unsigned } = fields;
  return { ...unsigned, signature: await signStringWithDidIdentity(identity, signingPayload(unsigned)) };
}

/** Whether `signature` covers every other field and was made by `fromId`. */
export async function verifyWire(
  wire: Record<string, unknown> & { fromId?: unknown; signature?: unknown },
): Promise<boolean> {
  if (typeof wire.fromId !== "string" || typeof wire.signature !== "string") return false;
  if (!isEd25519DidKey(wire.fromId)) return false;
  try {
    return await verifyStringWithDid(wire.fromId, signingPayload(wire), wire.signature);
  } catch {
    return false;
  }
}

/** The signer of a wire, or null if the signature is not valid. Never the root of a delegation. */
export async function resolveWireSender(wire: Record<string, unknown>): Promise<ResolvedSender | null> {
  if (!(await verifyWire(wire))) return null;
  const id = wire.fromId as string;
  return { id, leaf: id, legacyDelegation: wire.delegation !== undefined };
}

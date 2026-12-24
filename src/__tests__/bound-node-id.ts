import { ed25519PublicKeyFromDidKey } from "../identity/didKey.js";

/** mistlib's key-bound node id, derived independently of the code under test. */
export async function boundNodeId({ did }: { did: string }): Promise<string> {
  const input = Uint8Array.from([...new TextEncoder().encode("mistlib/node-id/v1"), 0, ...ed25519PublicKeyFromDidKey(did)!]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return `k1${[...hash.slice(0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("")}`;
}

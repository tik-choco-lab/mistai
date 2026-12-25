import { describe, expect, it } from "vitest";
import { createDidIdentity, signStringWithDidIdentity } from "../identity/didKey.js";
import { stableStringify } from "../identity/stableStringify.js";
import { resolveWireSender, signWire, verifyWire } from "../identity/wire.js";

/** A valid delegation of the old format (DelegationV1) from a throwaway root. */
async function oldDelegation(leaf: string) {
  const root = await createDidIdentity();
  const unsigned = { v: 1, root: root.did, leaf, iat: new Date().toISOString(), exp: new Date(Date.now() + 86_400_000).toISOString() };
  return { ...unsigned, sig: await signStringWithDidIdentity(root, stableStringify(unsigned)) };
}

describe("signWire / verifyWire / resolveWireSender", () => {
  it("signs for its own DID only", async () => {
    const identity = await createDidIdentity();
    await expect(signWire({ fromId: "did:key:zSomeoneElse", body: "hi" }, identity)).rejects.toThrow();
    const wire = await signWire({ fromId: identity.did, body: "hello", signature: "old" }, identity);
    expect(await verifyWire(wire)).toBe(true);
    expect(await resolveWireSender(wire)).toEqual({ id: identity.did, leaf: identity.did, legacyDelegation: false });
  });

  it("rejects a changed wire", async () => {
    const identity = await createDidIdentity();
    const wire = await signWire({ fromId: identity.did, body: "hello" }, identity);
    expect(await verifyWire({ ...wire, body: "goodbye" })).toBe(false);
    expect(await resolveWireSender({ ...wire, delegation: await oldDelegation(identity.did) })).toBeNull();
  });

  it("never names the root of an old delegation", async () => {
    const identity = await createDidIdentity();
    const wire = await signWire({ fromId: identity.did, body: "hello", delegation: await oldDelegation(identity.did) }, identity);
    expect(await resolveWireSender(wire)).toEqual({ id: identity.did, leaf: identity.did, legacyDelegation: true });
  });
});

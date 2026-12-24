import { describe, expect, it } from "vitest";
import {
  didKeyFromEd25519PublicKey,
  didKeyFromPublicKeyMultibase,
  ed25519PublicKeyFromDidKey,
  isEd25519DidKey,
  parseStoredDidIdentity,
  publicKeyMultibaseFromEd25519,
  verifyStringWithDid,
} from "../identity/didKey.js";
import { verifyDelegation } from "../identity/delegation.js";
import { isMistlDid } from "../identity/mistl-sign.js";
import { verifyWire } from "../identity/wire.js";

const P = 2n ** 255n - 19n;
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));
/** 32-byte little-endian Edwards encoding: y plus the sign bit of x. */
const encode = (y: bigint, sign: 0 | 1) => {
  let n = y | (BigInt(sign) << 255n);
  return Uint8Array.from({ length: 32 }, () => {
    const byte = Number(n & 255n);
    n >>= 8n;
    return byte;
  });
};
/** The did:key text is well-formed; only the key inside it is unacceptable. */
const rawDid = (key: Uint8Array) => `did:key:${publicKeyMultibaseFromEd25519(key)}`;

const SMALL_ORDER: Array<[string, Uint8Array]> = [
  ["order 1", encode(1n, 0)],
  ["order 2", encode(P - 1n, 0)],
  ["order 4, sign 0", encode(0n, 0)],
  ["order 4, sign 1", encode(0n, 1)],
  ["order 8, a, sign 0", fromHex("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05")],
  ["order 8, a, sign 1", fromHex("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85")],
  ["order 8, b, sign 0", fromHex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a")],
  ["order 8, b, sign 1", fromHex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa")],
];

const NON_CANONICAL: Array<[string, Uint8Array]> = [
  ["x = 0 with the sign bit, y = 1", encode(1n, 1)],
  ["x = 0 with the sign bit, y = p - 1", encode(P - 1n, 1)],
  // Every y in [p, 2^255) has a second, reduced encoding.
  ...Array.from({ length: 19 }, (_, k) => BigInt(k)).flatMap((k): Array<[string, Uint8Array]> => [
    [`y = p + ${k}, sign 0`, encode(P + k, 0)],
    [`y = p + ${k}, sign 1`, encode(P + k, 1)],
  ]),
];

// R = identity, S = 0. With the identity as public key it satisfies the
// verification equation for every message.
const CONSTANT_SIGNATURE = `AQ${"A".repeat(84)}`;

describe("weak Ed25519 public keys", () => {
  it.each([...SMALL_ORDER, ...NON_CANONICAL])("rejects %s", (_name, key) => {
    const did = rawDid(key);
    expect(isEd25519DidKey(did)).toBe(false);
    expect(isMistlDid(did)).toBe(false);
    expect(ed25519PublicKeyFromDidKey(did)).toBeUndefined();
    expect(() => didKeyFromEd25519PublicKey(key)).toThrow();
    expect(() => didKeyFromPublicKeyMultibase(did.slice("did:key:".length))).toThrow();
  });

  it("does not verify one constant signature for different payloads", async () => {
    const did = rawDid(encode(1n, 0));
    expect(await verifyStringWithDid(did, "payload one", CONSTANT_SIGNATURE)).toBe(false);
    expect(await verifyStringWithDid(did, "payload two", CONSTANT_SIGNATURE)).toBe(false);
    expect(await verifyWire({ fromId: did, body: "hi", signature: CONSTANT_SIGNATURE })).toBe(false);
    expect(await verifyDelegation({
      v: 1, root: did, leaf: "did:key:z6Mko9hTggMwjSTEaJaPUfE6tqcy2xvU6BnNq3e3o8qVBiyH",
      iat: "2026-01-01T00:00:00.000Z", exp: "2026-02-01T00:00:00.000Z", sig: CONSTANT_SIGNATURE,
    }, { now: new Date("2026-01-15T00:00:00.000Z") })).toBe(false);
  });

  it("does not load a stored identity with a weak key", () => {
    const publicKeyMultibase = publicKeyMultibaseFromEd25519(encode(1n, 0));
    expect(parseStoredDidIdentity(JSON.stringify({
      did: `did:key:${publicKeyMultibase}`, method: "did:key", keyType: "Ed25519",
      publicKeyMultibase, privateKeyPkcs8: "dummy",
    }))).toBeUndefined();
  });

  it.each([
    "did:key:z6Mkon3Necd6NkkyfoGoHxid2znGc59LU3K7mubaRcFbLfLX",
    "did:key:z6Mko9hTggMwjSTEaJaPUfE6tqcy2xvU6BnNq3e3o8qVBiyH",
    "did:key:z6MkrNaiFHW7PvxfTPbQJKg74twJH4v7BgcPJxQxoN6cCaQ4",
    "did:key:z6MkoTHsgNNrby9J7Yaso8QUn2Aza4A5A8zk4B7EudJRDoLU",
  ])("still accepts %s", (did) => {
    expect(isEd25519DidKey(did)).toBe(true);
    expect(didKeyFromEd25519PublicKey(ed25519PublicKeyFromDidKey(did)!)).toBe(did);
  });

  it("accepts canonical encodings next to the rejected range", () => {
    for (const key of [encode(P - 2n, 0), encode(P - 2n, 1), encode(2n, 0), encode(2n, 1)]) {
      expect(isEd25519DidKey(rawDid(key))).toBe(true);
    }
  });
});

import { describe, expect, it } from "vitest";
import canonicalVectors from "./vectors/canonical-json.json" with { type: "json" };
import vectors from "./vectors/auth-grant-v1.json" with { type: "json" };
import { createDidIdentity } from "../identity/didKey.js";
import { encodeGrant, issueGrant, verifyGrant, type GrantIssuerState, type GrantUse } from "../identity/grant.js";
import { parseStrictJson, StrictJsonError } from "../identity/strict-json.js";

const encoder = new TextEncoder();
const hash = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))), b => b.toString(16).padStart(2, "0")).join("");

interface StateRecord { root: string; seq: number; ts: number; prev: string | null; next: string | null; pred: { root: string; at: number } | null; devices: { did: string }[]; revoked: { devices: { did: string; at: number }[]; grants: { id: string; at: number }[] } }

/** Reads the (valid) state records of a vector; merging untrusted ones is not part of this package. */
async function readStates(raws: readonly string[]): Promise<Map<string, GrantIssuerState>> {
  const all = await Promise.all(raws.map(async raw => ({ ...JSON.parse(raw) as StateRecord, digest: await hash(raw) })));
  const states = new Map<string, GrantIssuerState>();
  for (const root of new Set(all.map(record => record.root))) {
    const own = all.filter(record => record.root === root);
    const earliest = (entries: [string, number][]) => {
      const map = new Map<string, number>();
      for (const [key, at] of entries) map.set(key, Math.min(at, map.get(key) ?? Infinity));
      return map;
    };
    const commitments = new Set(own.map(record => record.next));
    const successions: number[] = [];
    for (const record of all) if (record.pred?.root === root && commitments.has(await hash(record.root))) successions.push(record.pred.at);
    states.set(root, {
      records: own.map(({ seq, ts, devices }) => ({ seq, ts, devices: devices.map(device => device.did) })),
      conflict: own.some(a => own.some(b => a !== b && (a.seq === b.seq || (b.seq === a.seq + 1 && b.prev !== a.digest)))),
      revokedDevices: earliest(own.flatMap(record => record.revoked.devices.map(({ did, at }): [string, number] => [did, at]))),
      revokedGrants: earliest(own.flatMap(record => record.revoked.grants.map(({ id, at }): [string, number] => [id, at]))),
      retiredAt: successions.length ? Math.min(...successions) : null,
    });
  }
  return states;
}

describe("strict JSON vectors", () => {
  for (const vector of canonicalVectors.cases as { id: string; input?: string; inputHex?: string; expected: { accepted: boolean; canonical?: string; reason?: string } }[]) {
    it(vector.id, () => {
      const bytes = vector.input !== undefined ? encoder.encode(vector.input) : Uint8Array.from(vector.inputHex!.match(/../g) ?? [], hex => parseInt(hex, 16));
      if (vector.expected.accepted) expect(parseStrictJson(bytes)).toEqual(parseStrictJson(encoder.encode(vector.expected.canonical!)));
      else {
        let reason: unknown;
        try { parseStrictJson(bytes); } catch (error) { if (!(error instanceof StrictJsonError)) throw error; reason = error.reason; }
        expect(reason).toBe(vector.expected.reason);
      }
    });
  }
});

describe("auth-grant-v1 vectors", () => {
  for (const { id, input, context, expected } of vectors.cases) {
    it(id, async () => {
      const states = await readStates(context.states);
      const result = await verifyGrant(input, { ...context, use: context.use as GrantUse, state: issuer => states.get(issuer) });
      expect(result).toEqual(expected.accepted ? { ok: true, ...expected.identity, links: expect.any(Array) } : { ok: false, reason: expected.reason });
    });
  }
});

describe("issueGrant", () => {
  it("issues grants that verify and can only be narrowed", async () => {
    const [alice, bob, carol] = await Promise.all([createDidIdentity(), createDidIdentity(), createDidIdentity()]);
    const nbf = 1_800_000_000_000;
    const toBob = await issueGrant(alice, { aud: bob.did, rel: "guest", use: "escrow", act: ["write", "read"], res: "notes/*", nbf, to: [alice.did], lim: { period: "day", max_requests: 5 } });
    expect(toBob).toMatchObject({ act: ["read", "write"], exp: nbf + 7 * 86_400_000, par: null });
    const toCarol = await issueGrant(bob, { aud: carol.did, rel: "guest", use: "escrow", act: ["read"], res: "notes/a", nbf: nbf + 1000, par: toBob });
    expect(toCarol).toMatchObject({ exp: toBob.exp, to: [alice.did], lim: toBob.lim });
    const request = { at: nbf + 2000, holder: carol.did, verifier: alice.did, use: "escrow", act: "read", res: "notes/a", trustedRoots: [alice.did] } as const;
    expect(await verifyGrant(encodeGrant(toCarol), request)).toMatchObject({ ok: true, person: carol.did, authority: alice.did });
    expect(await verifyGrant(encodeGrant(toCarol), { ...request, holder: bob.did })).toEqual({ ok: false, reason: "audience" });

    const child = { aud: carol.did, rel: "guest", use: "escrow", act: ["read"], res: "notes/a", nbf, par: toBob } as const;
    for (const wider of [{ res: "*" }, { to: [carol.did] }, { lim: { period: "day", max_requests: 6 } as const }, { ttlMs: 8 * 86_400_000 }])
      await expect(issueGrant(bob, { ...child, act: ["read"], ...wider })).rejects.toThrow("attenuation");
    await expect(issueGrant(carol, { ...child, aud: alice.did, act: ["read"] })).rejects.toThrow("attenuation");
  });

  it("refuses what every verifier would refuse", async () => {
    const [alice, bob] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const base = { aud: bob.did, rel: "device", use: "chat", act: ["post"] } as const;
    await expect(issueGrant(alice, { ...base, act: ["sign"] })).rejects.toThrow("unknown-action");
    await expect(issueGrant(alice, { ...base, act: ["post"], rel: "guest" })).rejects.toThrow("rel");
    await expect(issueGrant(alice, { ...base, act: ["post"], ttlMs: 15 * 86_400_000 })).rejects.toThrow("lifetime");
    await expect(issueGrant(alice, { ...base, act: ["post"], aud: alice.did })).rejects.toThrow("schema");
    expect((await issueGrant(alice, { ...base, act: ["connect"], use: "tunnel" })).exp - Date.now()).toBeLessThanOrEqual(86_400_000);
  });
});

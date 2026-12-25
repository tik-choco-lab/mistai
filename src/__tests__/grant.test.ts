import { afterEach, describe, expect, it, vi } from "vitest";
import canonicalVectors from "./vectors/canonical-json.json" with { type: "json" };
import vectors from "./vectors/auth-grant-v1.json" with { type: "json" };
import messageVectors from "./vectors/auth-message-v1.json" with { type: "json" };
import { createDidIdentity } from "../identity/didKey.js";
import { checkGrant, encodeGrant, issueGrant, verifyGrant, type GrantIssuerState, type GrantUse } from "../identity/grant.js";
import { decodeGrantMessage, encodeGrantMessage, GrantPresenter, GrantReceiveGate, HeldGrants, PresentedGrantStore, readGrant } from "../identity/grant-exchange.js";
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
    const ends = async (use: GrantUse, act: string) => { const { nbf, exp } = await issueGrant(alice, { ...base, use, act: [act] }); return (exp - nbf) / 86_400_000; };
    expect([await ends("chat", "post"), await ends("profile", "publish"), await ends("ai", "infer"), await ends("escrow", "read"), await ends("file-sign", "sign"), await ends("tunnel", "connect")])
      .toEqual([14, 14, 7, 7, 7, 1]);
    expect((await issueGrant(alice, { ...base, act: ["connect"], use: "tunnel" })).exp - Date.now()).toBeLessThanOrEqual(86_400_000);
  });
});

describe("auth-message-v1 vectors", () => {
  for (const { id, kind, input, expected } of messageVectors.cases as { id: string; kind: string; input: { message?: string }; expected: { accepted: boolean; type?: string; count?: number } }[]) {
    if (kind !== "parse" || input.message === undefined) continue;
    // Other types of messages are for whoever keeps the state records.
    it(id, () => expect(decodeGrantMessage(encoder.encode(input.message))?.length).toBe(expected.accepted && expected.type === "grant" ? expected.count : undefined));
  }
});

describe("grants held and presented", () => {
  afterEach(() => { vi.useRealTimers(); });
  const text = (grant: Parameters<typeof encodeGrant>[0]) => new TextDecoder().decode(encodeGrant(grant));

  it("checks signatures and scope of the whole chain, but not whom to trust", async () => {
    const [alice, bob, carol] = await Promise.all([createDidIdentity(), createDidIdentity(), createDidIdentity()]);
    const par = await issueGrant(alice, { aud: bob.did, rel: "guest", use: "ai", act: ["infer"] });
    const grant = await issueGrant(bob, { aud: carol.did, rel: "guest", use: "ai", act: ["infer"], par });
    expect((await checkGrant(encodeGrant(grant)))?.map(link => link.id)).toEqual([grant.id, par.id]);
    expect(await checkGrant(encodeGrant({ ...grant, exp: grant.exp - 1 }))).toBeUndefined();
    expect(await checkGrant(encodeGrant({ ...grant, par: { ...par, exp: par.exp + 1 } }))).toBeUndefined();
    expect((await readGrant(text(grant)))?.parties.map(([did]) => did).sort()).toEqual([alice.did, bob.did, carol.did].sort());
    expect(await readGrant(text(await issueGrant(alice, { aud: bob.did, rel: "device", use: "file-sign", act: ["sign"] })))).toBeUndefined();
    expect(() => encodeGrantMessage(new Array(9).fill("{}"))).toThrow(RangeError);
  });

  it("presents to those who need a grant, at most once a second, and again every minute", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const [self, issuer, friend, stranger] = await Promise.all([createDidIdentity(), createDidIdentity(), createDidIdentity(), createDidIdentity()]);
    const sent: [string, string[]][] = [];
    const presenter = new GrantPresenter((node, data) => { sent.push([node, decodeGrantMessage(data)!.map(raw => JSON.parse(raw).id)]); return true; });
    const stack = { held: new HeldGrants(self.did) };
    presenter.join(stack);
    const add = async (options: object = {}) => {
      const grant = await issueGrant(issuer, { aud: self.did, rel: "guest", use: "ai", act: ["infer"], ...options });
      return { grant, ok: stack.held.add([grant]) };
    };
    const forIssuer = await add(), forFriend = await add({ to: [friend.did] });
    expect((await add({ aud: friend.did })).ok).toBe(false);
    for (const [node, { did }] of Object.entries({ issuer, friend, stranger })) presenter.peerVerified(node, did);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([["issuer", [forIssuer.grant.id]], ["friend", [forFriend.grant.id]]]);
    // A longer one replaces it, a shorter one does not.
    const renewed = await add({ ttlMs: 8 * 86_400_000 });
    expect((await add()).ok).toBe(false);
    expect(stack.held.grants.map(({ id }) => id)).toEqual([forFriend.grant.id, renewed.grant.id]);
    const device = await add({ rel: "device" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent.slice(2)).toEqual([["stranger", [device.grant.id]]]);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent.slice(3)).toEqual([["issuer", [device.grant.id, renewed.grant.id]], ["friend", [device.grant.id, forFriend.grant.id]]]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(8);
    vi.setSystemTime(Date.now() + 15 * 86_400_000);
    expect(stack.held.grants).toEqual([]);
    presenter.leave(stack);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the newest 16 of a holder until they expire and slows down who sends many", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const [self, issuer] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const store = new PresentedGrantStore();
    const grants = await Promise.all(Array.from({ length: 17 }, () => issueGrant(issuer, { aud: self.did, rel: "guest", use: "ai", act: ["infer"] })));
    for (const grant of [...grants, grants[16]]) expect(store.add((await readGrant(text(grant)))!)).toBe(true);
    expect(store.forHolder(self.did).map(({ links }) => links[0].id)).toEqual(grants.slice(1).map(({ id }) => id));
    vi.setSystemTime(grants[0].exp);
    expect(store.forHolder(self.did)).toEqual([]);
    const gate = new GrantReceiveGate();
    expect(Array.from({ length: 5 }, () => gate.allow(self.did))).toEqual([true, true, true, true, false]);
    expect(gate.allow(issuer.did)).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect([gate.allow(self.did), gate.allow(self.did)]).toEqual([true, false]);
  });

  it("presents 16 grants of all stacks in two messages and does not repeat them at a peer's request", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const [self, a, b, peer] = await Promise.all([createDidIdentity(), createDidIdentity(), createDidIdentity(), createDidIdentity()]);
    const sent: string[][] = [];
    const presenter = new GrantPresenter((_node, data) => { sent.push(decodeGrantMessage(data)!.map(raw => JSON.parse(raw).id)); return true; });
    const presented: number[] = [];
    const stacks = [a, b].map((_, i) => ({ held: new HeldGrants(self.did), onPresented: (_node: string, grants: readonly unknown[]) => { presented[i] = (presented[i] ?? 0) + grants.length; } }));
    for (const [i, issuer] of [a, b].entries()) for (let n = 0; n < 9; n++) {
      expect(stacks[i].held.add([await issueGrant(issuer, { aud: self.did, rel: "device", use: "ai", act: ["infer"], lim: { period: "day", max_requests: n } })])).toBe(true);
    }
    const [shared] = stacks[0].held.presentable(peer.did);
    stacks[1].held.add(shared.links);
    for (const stack of stacks) presenter.join(stack);
    presenter.peerVerified("peer", peer.did);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.map(ids => ids.length)).toEqual([8]);
    for (let i = 0; i < 5; i++) { presenter.peerVerified("peer", peer.did, true); await vi.advanceTimersByTimeAsync(1_100); }
    expect(sent.map(ids => ids.length)).toEqual([8, 8]);
    expect(new Set(sent.flat()).size).toBe(16);
    expect(presented.reduce((sum, count) => sum + count)).toBeGreaterThanOrEqual(16);
    presenter.peerVerified("peer", peer.did, true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(4);
    presenter.leave(stacks[0]);
    expect(vi.getTimerCount()).toBe(1);
    presenter.leave(stacks[1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not tie us to somebody who sends a grant without being asked", async () => {
    const [self, issuer, friend] = await Promise.all([createDidIdentity(), createDidIdentity(), createDidIdentity()]);
    const issue = (by: typeof self, options: object) => issueGrant(by, { aud: self.did, rel: "device", use: "ai", act: ["infer"], ...options });
    const held = new HeldGrants(self.did);
    const device = await issue(issuer, {}), parent = await issue(friend, { aud: issuer.did, rel: "guest" });
    for (const links of [[device], [await issue(issuer, { rel: "guest", to: [friend.did] })], [await issue(issuer, { par: parent }), parent]]) expect(held.add(links, true)).toBe(false);
    const guest = await issue(issuer, { rel: "guest" });
    expect(held.add([guest], true)).toBe(true);
    // The person was accepted before, so this is a renewal.
    expect(held.add([device])).toBe(true);
    const renewed = await issue(issuer, { ttlMs: 8 * 86_400_000 });
    expect(held.add([renewed], true)).toBe(true);
    expect(held.grants).toEqual([guest, renewed]);
    expect(held.presentable(friend.did).map(({ links }) => links[0])).toEqual([renewed]);
    // A guest's device names the guest only to who gave the permission.
    held.remove(renewed.id);
    expect(held.add([await issue(issuer, { par: parent }), parent])).toBe(true);
    expect([held.presentable(issuer.did).length, held.presentable(friend.did).length]).toEqual([1, 1]);
  });

  it("takes from whoever stored the most when all space is used", async () => {
    const [issuer, quiet] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const base = await issueGrant(issuer, { aud: quiet.did, rel: "guest", use: "ai", act: ["infer"] });
    const store = new PresentedGrantStore();
    const add = (aud: string, id: string) => store.add({ raw: "", links: [{ ...base, aud, id }], parties: [] });
    add(quiet.did, "only");
    for (let holder = 0; holder < 70; holder++) for (let n = 0; n < 16; n++) add(`did:${holder}`, `${holder}-${n}`);
    expect(store.forHolder(quiet.did)).toHaveLength(1);
    expect(Array.from({ length: 70 }, (_, holder) => store.forHolder(`did:${holder}`).length).reduce((a, b) => a + b)).toBe(1023);
  });
});

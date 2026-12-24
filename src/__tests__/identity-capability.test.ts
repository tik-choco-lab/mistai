import { describe, expect, it, vi } from "vitest";
import { createDidIdentity, type DidIdentity } from "../identity/didKey.js";
import { nodeIdForDid, signMistlMessage, verifyMistlMessage } from "../identity/mistl-sign.js";
import { boundNodeId } from "./bound-node-id.js";
import {
  CapabilityPresenter,
  checkCapability,
  createCapabilityRevoke,
  decodeCapabilityPresent,
  CAPABILITY_MAX_BYTES,
  CAP_WIRE_MAX_BYTES,
  encodeCapabilityDeliver,
  encodeCapabilityPresent,
  encodeCapabilityRevoke,
  issueCapability,
  IssuedCapabilityStore,
  PresentedCapabilityStore,
  revokeApplies,
  verifyCapability,
  verifyCapabilityDeliver,
  verifyCapabilityPresent,
  verifyCapabilityRevoke,
  type CapabilityTimers,
  type SignedCapability,
} from "../identity/capability.js";

// Test vector from .agents/mistl-follow/spec.md "Test vectors" (mistl-generated;
// issuer = public test key of mistl src/wiresign.rs:221-223, holder = the
// hello vector's test-only key; now_ms=1700000000000).
const PRESENT_VECTOR = {
  t: "mistl-cap-present-v1",
  cap: {
    t: "mistl-cap-v1",
    id: "00112233445566778899aabbccddeeff",
    fromId: "did:key:z6MkrNaiFHW7PvxfTPbQJKg74twJH4v7BgcPJxQxoN6cCaQ4",
    aud: "did:key:z6Mkon3Necd6NkkyfoGoHxid2znGc59LU3K7mubaRcFbLfLX",
    svc: "ai",
    act: ["infer"],
    res: "*",
    nbf: 1700000000000,
    exp: 1700604800000,
    lim: { period: "day", max_requests: 100 },
    to: ["did:key:z6MkrNaiFHW7PvxfTPbQJKg74twJH4v7BgcPJxQxoN6cCaQ4"],
    signature: "GZ0fzXiLfKzXGDbkFDXrj-A1oYA-85MdWe57XMSDDOd0-wnjsZS13Nkjrt-NDbTr-8-hNS958lDPFvIoNWtwCg",
  },
};
const VEC_PROVIDER = PRESENT_VECTOR.cap.fromId;
const VEC_HOLDER = PRESENT_VECTOR.cap.aud;
const NOW = 1700000000000;
const DAY = 86_400_000;

describe("capability test vector (mistl-generated)", () => {
  it("verifies as a present from the holder to the provider", async () => {
    expect(await verifyMistlMessage(PRESENT_VECTOR.cap, VEC_PROVIDER)).toBe(true);
    const result = await verifyCapabilityPresent(JSON.stringify(PRESENT_VECTOR), {
      now: NOW,
      peerDid: VEC_HOLDER,
      providerDid: VEC_PROVIDER,
      svc: "ai",
      act: "infer",
      res: "*",
    });
    expect(result).toMatchObject({ ok: true, rootIssuer: VEC_PROVIDER, limits: { period: "day", max_requests: 100 } });
  });

  it("rejects the vector for another holder / provider / after exp / when tampered", async () => {
    const other = (await createDidIdentity()).did;
    const base = { now: NOW, providerDid: VEC_PROVIDER };
    expect(await verifyCapabilityPresent(PRESENT_VECTOR, { ...base, peerDid: other })).toEqual({ ok: false, reason: "wrong_audience" });
    expect(await verifyCapabilityPresent(PRESENT_VECTOR, { ...base, peerDid: undefined })).toEqual({ ok: false, reason: "wrong_audience" });
    expect(await verifyCapabilityPresent(PRESENT_VECTOR, { now: NOW, peerDid: VEC_HOLDER, providerDid: other })).toEqual({
      ok: false,
      reason: "wrong_recipient",
    });
    expect(await checkCapability(PRESENT_VECTOR.cap, { now: PRESENT_VECTOR.cap.exp })).toEqual({ ok: false, reason: "expired" });
    const tampered = { ...PRESENT_VECTOR.cap, lim: { period: "day", max_requests: 1000 } };
    expect(await checkCapability(tampered, { now: NOW })).toEqual({ ok: false, reason: "bad_signature" });
  });
});

// ---------------------------------------------------------------------------

async function ids(n: number): Promise<DidIdentity[]> {
  return Promise.all(Array.from({ length: n }, () => createDidIdentity()));
}

describe("issueCapability / checkCapability", () => {
  it("issues a verifiable root capability with defaults", async () => {
    const [provider, holder] = await ids(2);
    const cap = await issueCapability({ identity: provider, aud: holder.did, nbf: NOW, exp: NOW + DAY });
    expect(cap).toMatchObject({ t: "mistl-cap-v1", svc: "ai", act: ["infer"], res: "*", fromId: provider.did });
    expect(cap.id).toMatch(/^[0-9a-f]{32}$/);
    // no `to` → valid only at the root issuer
    expect(await verifyCapability(cap, { now: NOW, aud: holder.did, to: provider.did, svc: "ai", act: ["infer"] })).toBe(true);
    expect(await checkCapability(cap, { now: NOW, to: holder.did })).toEqual({ ok: false, reason: "wrong_recipient" });
    expect(await checkCapability(cap, { now: NOW, svc: "escrow" })).toEqual({ ok: false, reason: "wrong_service" });
    expect(await checkCapability(cap, { now: NOW, act: "train" })).toEqual({ ok: false, reason: "wrong_action" });
    expect(await checkCapability(cap, { now: NOW, trustedIssuers: [holder.did] })).toEqual({ ok: false, reason: "untrusted_issuer" });
    expect(await verifyCapability(cap, { now: NOW, trustedIssuers: [provider.did] })).toBe(true);
  });

  it("enforces the time window (nbf skew 120 s, expired at exp, ≤366 days)", async () => {
    const [p, h] = await ids(2);
    const cap = await issueCapability({ identity: p, aud: h.did, nbf: NOW, exp: NOW + DAY });
    expect(await verifyCapability(cap, { now: NOW - 120_000 })).toBe(true);
    expect(await checkCapability(cap, { now: NOW - 120_001 })).toEqual({ ok: false, reason: "not_yet_valid" });
    expect(await verifyCapability(cap, { now: NOW + DAY - 1 })).toBe(true);
    expect(await checkCapability(cap, { now: NOW + DAY })).toEqual({ ok: false, reason: "expired" });

    const year = await issueCapability({ identity: p, aud: h.did, nbf: NOW, exp: NOW + 366 * DAY });
    expect(await verifyCapability(year, { now: NOW })).toBe(true);
    const tooLong = await issueCapability({ identity: p, aud: h.did, nbf: NOW, exp: NOW + 366 * DAY + 1 });
    expect(await checkCapability(tooLong, { now: NOW })).toEqual({ ok: false, reason: "validity_too_long" });
    await expect(issueCapability({ identity: p, aud: h.did, nbf: NOW, exp: NOW })).rejects.toThrow();
  });

  it("validates structure: svc/act/res for ai, lim format, to ≤ 8, id hex", async () => {
    const [p, h] = await ids(2);
    const raw = async (extra: Record<string, unknown>) =>
      signMistlMessage(p, {
        t: "mistl-cap-v1",
        id: "00112233445566778899aabbccddeeff",
        fromId: p.did,
        aud: h.did,
        svc: "ai",
        act: ["infer"],
        res: "*",
        nbf: NOW,
        exp: NOW + DAY,
        ...extra,
      });
    expect(await verifyCapability(await raw({}), { now: NOW })).toBe(true);
    for (const extra of [
      { svc: "storage" },
      { act: ["infer", "train"] },
      { act: [] },
      { res: "gpt-4" },
      { id: "00112233445566778899AABBCCDDEEFF" },
      { nbf: -1 },
      { nbf: 1.5 },
      { lim: { period: "week" } },
      { lim: { max_requests: -1 } },
      { v: 1 },
      { kind: "cap" },
      { type: "cap" },
      { to: Array.from({ length: 9 }, () => p.did) },
      { aud: "did:web:example.com" },
    ]) {
      expect(await checkCapability(await raw(extra), { now: NOW }), JSON.stringify(extra)).toEqual({ ok: false, reason: "malformed" });
    }
    const eight = (await ids(8)).map((i) => i.did);
    expect(await verifyCapability(await raw({ to: eight }), { now: NOW, to: eight[7], trustedIssuers: [p.did] })).toBe(true);
    expect(await checkCapability(await raw({ to: eight }), { now: NOW, to: eight[7] })).toEqual({ ok: false, reason: "untrusted_issuer" });
    expect(await verifyCapability(await raw({ to: [] }), { now: NOW })).toBe(true);
    expect(await checkCapability(await raw({ lim: { max_tokens: 10, max_requests: null } }), { now: NOW })).toMatchObject({
      ok: true, limits: { period: "day" },
    });
    expect(await verifyCapability(await raw({ lim: { period: "total", max_output_chars: 5, max_stored_bytes: 0 } }), { now: NOW })).toBe(true);
  });

  it("rejects capabilities over 8 KiB", async () => {
    const [p, h] = await ids(2);
    const big = await signMistlMessage(p, {
      t: "mistl-cap-v1", id: "00112233445566778899aabbccddeeff", fromId: p.did, aud: h.did,
      svc: "ai", act: ["infer"], res: "*", nbf: NOW, exp: NOW + DAY, pad: "x".repeat(8200),
    });
    expect(await checkCapability(big, { now: NOW })).toEqual({ ok: false, reason: "too_large" });
  });

  it("counts every signed field and signature at the compact wire boundary", async () => {
    const [p, h] = await ids(2);
    const cap = await issueCapability({ identity: p, aud: h.did, nbf: NOW, exp: NOW + DAY });
    const base = { ...cap, pad: "" };
    const length = new TextEncoder().encode(JSON.stringify(base)).length;
    const exact = await signMistlMessage(p, { ...base, pad: "x".repeat(CAPABILITY_MAX_BYTES - length) });
    expect(new TextEncoder().encode(JSON.stringify(exact)).length).toBe(CAPABILITY_MAX_BYTES);
    expect(await checkCapability(exact, { now: NOW })).toMatchObject({ ok: true });
    const wrapper = JSON.stringify({ t: "mistl-cap-present-v1", cap: exact });
    expect(new TextEncoder().encode(wrapper).length).toBeLessThanOrEqual(CAP_WIRE_MAX_BYTES);
    expect(decodeCapabilityPresent(wrapper)).toBeDefined();
  });

  it("rejects tampering anywhere in the chain", async () => {
    const [p, a, b] = await ids(3);
    const parent = await issueCapability({ identity: p, aud: a.did, nbf: NOW, exp: NOW + DAY, to: [p.did] });
    const child = await issueCapability({ identity: a, aud: b.did, nbf: NOW, exp: NOW + DAY, to: [p.did], prf: parent });
    expect(await verifyCapability(child, { now: NOW, aud: b.did, to: p.did })).toBe(true);
    expect(await checkCapability({ ...child, exp: NOW + DAY - 1 }, { now: NOW })).toEqual({ ok: false, reason: "bad_signature" });
    // swap in a parent re-signed by someone else (same fields)
    const forgedParent = await signMistlMessage(b, { ...parent, fromId: b.did });
    const forged = await signMistlMessage(a, { ...child, prf: { ...forgedParent, fromId: p.did } });
    expect(await checkCapability(forged, { now: NOW })).toEqual({ ok: false, reason: "bad_signature" });
  });
});

describe("delegation chains (narrowing only)", () => {
  const SLOT = "vault/00112233445566778899aabbccddeeff";
  async function setup() {
    const [p, a, b, c] = await ids(4);
    const parent = await issueCapability({
      identity: p,
      aud: a.did,
      svc: "escrow",
      act: ["read", "write"],
      res: "vault/*",
      nbf: NOW,
      exp: NOW + 10 * DAY,
      to: [p.did, c.did],
      lim: { period: "month", max_requests: 100, max_output_chars: 1000 },
    });
    const child = (extra: Partial<Parameters<typeof issueCapability>[0]>) =>
      issueCapability({
        identity: a,
        aud: b.did,
        svc: "escrow",
        act: ["read"],
        res: SLOT,
        nbf: NOW + DAY,
        exp: NOW + 2 * DAY,
        to: [p.did],
        lim: { period: "month", max_requests: 10, max_output_chars: 500 },
        prf: parent,
        ...extra,
      });
    return { p, a, b, c, parent, child };
  }

  it("accepts a narrower child and reports leaf limits", async () => {
    const { p, b, child } = await setup();
    const cap = await child({});
    const result = await checkCapability(cap, { now: NOW + DAY, aud: b.did, to: p.did, svc: "escrow", act: "read", res: SLOT });
    expect(result).toMatchObject({ ok: true, rootIssuer: p.did, limits: { period: "month", max_requests: 10, max_output_chars: 500 } });
    expect(await checkCapability(cap, { now: NOW + DAY, res: "vault/ffffffffffffffffffffffffffffffff" })).toEqual({ ok: false, reason: "wrong_resource" });
  });

  it("rejects every widening", async () => {
    const { child } = await setup();
    const c = (await ids(1))[0];
    for (const extra of [
      { svc: "ai" as const, act: ["infer"], res: "*" },
      { nbf: NOW - 1 },
      { exp: NOW + 10 * DAY + 1 },
      { to: undefined },
      { to: [c.did] },
      { lim: undefined },
      { lim: { period: "day" as const, max_requests: 10 } },
      { lim: { period: "month" as const, max_requests: 101, max_output_chars: 500 } },
      { lim: { period: "month" as const, max_output_chars: 5 } }, // drops max_requests
    ]) {
      const cap = await child(extra);
      expect(await checkCapability(cap, { now: NOW + DAY }), JSON.stringify(extra)).toEqual({ ok: false, reason: "widened" });
    }
  });

  it("child res must stay within a specific parent res", async () => {
    const { b, child } = await setup();
    const mid = await child({});
    const leafOk = await issueCapability({ identity: b, aud: (await ids(1))[0].did, svc: "escrow", act: ["read"], res: SLOT, nbf: NOW + DAY, exp: NOW + 2 * DAY, to: mid.to, lim: mid.lim, prf: mid });
    expect(await verifyCapability(leafOk, { now: NOW + DAY })).toBe(true);
    const leafBad = await issueCapability({ identity: b, aud: (await ids(1))[0].did, svc: "escrow", act: ["read"], res: "*", nbf: NOW + DAY, exp: NOW + 2 * DAY, to: mid.to, lim: mid.lim, prf: mid });
    expect(await checkCapability(leafBad, { now: NOW + DAY })).toEqual({ ok: false, reason: "widened" });
  });

  it("requires child issuer == parent aud", async () => {
    const { parent, c, b } = await setup();
    await expect(issueCapability({ identity: c, aud: b.did, svc: "escrow", act: ["read"], nbf: NOW, exp: NOW + DAY, prf: parent })).rejects.toThrow();
    const bogus = await signMistlMessage(c, {
      t: "mistl-cap-v1", id: "00112233445566778899aabbccddeeff", fromId: c.did, aud: b.did, svc: "escrow", act: ["read"], res: "*",
      nbf: NOW + DAY, exp: NOW + 2 * DAY, to: [c.did], lim: { period: "month", max_requests: 1 }, prf: parent,
    });
    expect(await checkCapability(bogus, { now: NOW + DAY })).toEqual({ ok: false, reason: "issuer_mismatch" });
  });

  it("allows at most 3 links", async () => {
    const [r, x, y, z, w] = await ids(5);
    const l1 = await issueCapability({ identity: r, aud: x.did, nbf: NOW, exp: NOW + DAY });
    const l2 = await issueCapability({ identity: x, aud: y.did, nbf: NOW, exp: NOW + DAY, prf: l1 });
    const l3 = await issueCapability({ identity: y, aud: z.did, nbf: NOW, exp: NOW + DAY, prf: l2 });
    expect(await verifyCapability(l3, { now: NOW, aud: z.did, to: r.did })).toBe(true);
    const l4 = await issueCapability({ identity: z, aud: w.did, nbf: NOW, exp: NOW + DAY, prf: l3 });
    expect(await checkCapability(l4, { now: NOW })).toEqual({ ok: false, reason: "chain_too_long" });
  });

  it("permits child limits with a different period when parent has no concrete bound", async () => {
    const [p, a, b] = await ids(3);
    const parent = await issueCapability({ identity: p, aud: a.did, nbf: NOW, exp: NOW + DAY, lim: { period: "month", max_requests: null } });
    const child = await issueCapability({ identity: a, aud: b.did, prf: parent, nbf: NOW, exp: NOW + DAY, lim: { period: "day", max_requests: 2 } });
    expect(await checkCapability(child, { now: NOW })).toMatchObject({ ok: true, limits: { period: "day", max_requests: 2 } });
  });

  it("accepts a locally resolved exact escrow resource owner as a trusted root", async () => {
    const [owner, holder, provider] = await ids(3);
    const cap = await issueCapability({
      identity: owner, aud: holder.did, svc: "escrow", act: ["read"], res: SLOT,
      nbf: NOW, exp: NOW + DAY, to: [provider.did],
    });
    expect(await verifyCapability(cap, {
      now: NOW, svc: "escrow", act: "read", res: SLOT, aud: holder.did, to: provider.did,
      resourceOwnerDid: owner.did,
    })).toBe(true);
  });

});

describe("present / deliver wrappers", () => {
  it("encodes and decodes; deliver requires sender == issuer and self == aud", async () => {
    const [p, h, x] = await ids(3);
    const cap = await issueCapability({ identity: p, aud: h.did, nbf: NOW, exp: NOW + DAY });
    expect(JSON.parse(encodeCapabilityPresent(cap))).toEqual({ t: "mistl-cap-present-v1", cap });
    expect(decodeCapabilityPresent(encodeCapabilityPresent(cap))?.cap).toEqual(cap);
    expect(decodeCapabilityPresent(encodeCapabilityDeliver(cap))).toBeUndefined();
    expect(decodeCapabilityPresent("x".repeat(9000))).toBeUndefined();

    const wire = encodeCapabilityDeliver(cap);
    expect(await verifyCapabilityDeliver(wire, { peerDid: p.did, selfDid: h.did, now: NOW })).toMatchObject({ ok: true });
    expect(await verifyCapabilityDeliver(wire, { peerDid: x.did, selfDid: h.did, now: NOW })).toEqual({ ok: false, reason: "issuer_mismatch" });
    expect(await verifyCapabilityDeliver(wire, { peerDid: undefined, selfDid: h.did, now: NOW })).toEqual({ ok: false, reason: "issuer_mismatch" });
    expect(await verifyCapabilityDeliver(wire, { peerDid: p.did, selfDid: x.did, now: NOW })).toEqual({ ok: false, reason: "wrong_audience" });
    expect(await verifyCapabilityPresent(wire, { peerDid: h.did, providerDid: p.did, now: NOW })).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("revoke", () => {
  it("accepts either node id form of the issuer and rejects others", async () => {
    const [p, other] = await ids(2);
    const revoke = await createCapabilityRevoke({ identity: p, ids: ["0123456789abcdef0123456789abcdef"], now: NOW });
    const from = (fromNode: string) => verifyCapabilityRevoke(revoke, { now: NOW, peerDid: p.did, trustedIssuers: [p.did], fromNode });
    const bound = await boundNodeId(p);
    expect(await from(await nodeIdForDid(p.did))).toEqual(revoke);
    expect(await from(bound)).toEqual(revoke);
    for (const bad of [await boundNodeId(other), `k1${bound.slice(2).toUpperCase()}`, `K${bound.slice(1)}`, bound.slice(0, -1), `${bound}0`]) {
      expect(await from(bad)).toBeUndefined();
    }
  });

  it("signs, verifies and enforces skew / id count / tampering", async () => {
    const [p, h] = await ids(2);
    const cap = await issueCapability({ identity: p, aud: h.did, nbf: NOW, exp: NOW + DAY });
    const revoke = await createCapabilityRevoke({ identity: p, ids: [cap.id], now: NOW });
    const wire = encodeCapabilityRevoke(revoke);
    const ctx = { peerDid: p.did, trustedIssuers: [p.did] };
    const verified = await verifyCapabilityRevoke(wire, { ...ctx, now: NOW + 120_000 });
    expect(verified).toEqual(revoke);
    expect(revokeApplies(verified!, cap)).toBe(true);
    expect(await verifyCapabilityRevoke(wire, { ...ctx, now: NOW + 120_001 })).toBeUndefined();
    expect(await verifyCapabilityRevoke(wire, { ...ctx, now: NOW - 120_001 })).toBeUndefined();
    expect(await verifyCapabilityRevoke(wire, { ...ctx, now: NOW, peerDid: undefined })).toBeUndefined();
    expect(await verifyCapabilityRevoke(wire, { ...ctx, now: NOW, trustedIssuers: [] })).toBeUndefined();
    expect(await verifyCapabilityRevoke({ ...revoke, ids: ["ffffffffffffffffffffffffffffffff"] }, { ...ctx, now: NOW })).toBeUndefined();

    await expect(createCapabilityRevoke({ identity: p, ids: [] })).rejects.toThrow();
    await expect(createCapabilityRevoke({ identity: p, ids: Array.from({ length: 65 }, () => cap.id) })).rejects.toThrow();
    const tooMany = await signMistlMessage(p, { t: "mistl-cap-revoke-v1", fromId: p.did, ids: Array.from({ length: 65 }, () => cap.id), ts: NOW });
    expect(await verifyCapabilityRevoke(tooMany, { ...ctx, now: NOW })).toBeUndefined();

    // a revoke by someone who is not an issuer of the chain does not apply
    const foreign = await createCapabilityRevoke({ identity: h, ids: [cap.id], now: NOW });
    expect(revokeApplies(foreign, cap)).toBe(false);
  });
});

// ---------------------------------------------------------------------------

class FakeTimeouts implements CapabilityTimers {
  t = NOW;
  private pending: Array<{ at: number; fn: () => void; id: number }> = [];
  private seq = 0;
  now = () => this.t;
  setTimeout = (fn: () => void, ms: number) => {
    const id = ++this.seq;
    this.pending.push({ at: this.t + ms, fn, id });
    return id;
  };
  clearTimeout = (handle: unknown) => {
    this.pending = this.pending.filter((p) => p.id !== handle);
  };
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      this.pending.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.pending[0];
      if (!next || next.at > end) break;
      this.pending.shift();
      this.t = next.at;
      next.fn();
    }
    this.t = end;
  }
}

describe("CapabilityPresenter", () => {
  async function setup() {
    const [p, h] = await ids(2);
    const timers = new FakeTimeouts();
    const sent: Array<{ at: number; room: string; node: string; id: string }> = [];
    const presenter = new CapabilityPresenter({
      selfDid: h.did,
      timers,
      sendDirect: (room, node, data) => {
        const msg = JSON.parse(data);
        expect(msg.t).toBe("mistl-cap-present-v1");
        sent.push({ at: timers.t, room, node, id: msg.cap.id });
      },
    });
    return { p, h, timers, sent, presenter };
  }

  it("presents on verification, spaced 1.1 s, and re-presents every 60 s", async () => {
    const { p, h, timers, sent, presenter } = await setup();
    const caps = await Promise.all([1, 2, 3].map((d) => issueCapability({ identity: p, aud: h.did, nbf: NOW, exp: NOW + d * DAY })));
    for (const cap of caps) expect(presenter.add(cap)).toBe(true);
    presenter.peerVerified("room", "node-p", p.did);
    presenter.peerVerified("room", "node-x", (await ids(1))[0].did); // not a recipient
    timers.advance(3_000);
    expect(sent.map((s) => s.at - NOW)).toEqual([0, 1_100, 2_200]);
    expect(sent.every((s) => s.node === "node-p")).toBe(true);
    // longest-lived first
    expect(sent.map((s) => s.id)).toEqual([caps[2].id, caps[1].id, caps[0].id]);
    timers.advance(60_000);
    expect(sent.map((s) => s.at - NOW).slice(3)).toEqual([60_000, 61_100, 62_200]);
    presenter.peerGone("room", "node-p");
    timers.advance(120_000);
    expect(sent).toHaveLength(6);
  });

  it("enforces held / per-issuer / per-peer limits and aud", async () => {
    const { p, h, timers, sent, presenter } = await setup();
    const other = await issueCapability({ identity: p, aud: p.did, nbf: NOW, exp: NOW + DAY });
    expect(presenter.add(other)).toBe(false);
    const expired = await issueCapability({ identity: p, aud: h.did, nbf: NOW - 2 * DAY, exp: NOW - DAY });
    expect(presenter.add(expired)).toBe(false);

    const caps = await Promise.all(Array.from({ length: 17 }, () => issueCapability({ identity: p, aud: h.did, nbf: NOW, exp: NOW + DAY })));
    expect(caps.map((c) => presenter.add(c)).filter(Boolean)).toHaveLength(16);
    presenter.peerVerified("room", "n", p.did);
    timers.advance(30_000);
    expect(sent).toHaveLength(8);
  });

  it("presents to the leaf `to` list, removes on revoke, drops on expiry", async () => {
    const { p, h, timers, sent, presenter } = await setup();
    const [q] = await ids(1);
    const cap = await issueCapability({ identity: p, aud: h.did, nbf: NOW, exp: NOW + 90_000, to: [q.did] });
    presenter.add(cap);
    presenter.peerVerified("r", "np", p.did);
    presenter.peerVerified("r", "nq", q.did);
    timers.advance(1);
    expect(sent.map((s) => s.node)).toEqual(["nq"]);
    timers.advance(60_000); // re-present at 60 s
    expect(sent).toHaveLength(2);
    timers.advance(60_000); // expired at 90 s → nothing at 120 s
    expect(sent).toHaveLength(2);
    expect(presenter.heldCapabilities).toHaveLength(0);

    const cap2 = await issueCapability({ identity: p, aud: h.did, nbf: NOW, exp: NOW + 10 * DAY });
    presenter.add(cap2);
    const removed = presenter.applyRevoke(await createCapabilityRevoke({ identity: p, ids: [cap2.id], now: timers.t }));
    expect(removed).toEqual([cap2.id]);
    expect(presenter.add(cap2)).toBe(false);
  });
});

describe("PresentedCapabilityStore", () => {
  it("rate-limits per peer, caps 8 per holder, applies revokes", async () => {
    let now = NOW;
    const store = new PresentedCapabilityStore(() => now);
    expect(store.allowPresent("peer")).toBe(true);
    expect(store.allowReceive("peer")).toBe(false);
    now += 1_000;
    expect(store.allowPresent("peer")).toBe(true);

    const [p, h] = await ids(2);
    const caps: SignedCapability[] = await Promise.all(
      Array.from({ length: 9 }, () => issueCapability({ identity: p, aud: h.did, nbf: NOW, exp: NOW + DAY })),
    );
    expect(caps.map((c) => store.add(c)).filter(Boolean)).toHaveLength(9);
    expect(store.forHolder(h.did)).toHaveLength(8);
    expect(store.forHolder(h.did)).toEqual(caps.slice(1));
    store.applyRevoke(await createCapabilityRevoke({ identity: p, ids: [caps[1].id], now }));
    expect(store.forHolder(h.did)).toHaveLength(7);
    expect(store.add(caps[1])).toBe(false); // revoked id cannot be re-presented
    now = NOW + DAY;
    expect(store.forHolder(h.did)).toHaveLength(0);
    expect(store.size).toBe(0);
  });
});

describe("IssuedCapabilityStore", () => {
  it("keeps revoked records until expiry and broadcasts fresh revokes every five minutes", async () => {
    const [p, h] = await ids(2);
    const timers = new FakeTimeouts();
    const cap = await issueCapability({ identity: p, aud: h.did, nbf: NOW, exp: NOW + 600_001 });
    const sent: string[] = [];
    const store = new IssuedCapabilityStore({ identity: p, timers, broadcast: data => { sent.push(data); } });
    expect(store.add(cap)).toBe(true);
    expect(store.revoke(cap.id)).toBe(true);
    store.start();
    try {
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      timers.advance(300_000);
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(JSON.parse(sent[1]).ts).toBe(NOW + 300_000);
      expect(store.records).toEqual([{ cap, revoked: true }]);
      timers.advance(300_002);
      expect(store.records).toEqual([]);
    } finally { store.stop(); }
  });
});

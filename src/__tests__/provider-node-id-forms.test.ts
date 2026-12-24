import { describe, expect, it, vi } from "vitest";
import { createDidIdentity } from "../identity/didKey.js";
import { nodeIdForDid } from "../identity/mistl-sign.js";
import { Network } from "../node.js";
import { ProviderAuthorizer, ProviderUsageMeter, type ProviderAuthorizationPolicy } from "../provider.js";
import { boundNodeId } from "./bound-node-id.js";
import { FakeMistNode } from "./fake-node.js";
import { SessionPeer } from "./session-peer.js";

async function setup() {
  const [provider, holder] = await Promise.all([createDidIdentity(), createDidIdentity()]);
  const own = await nodeIdForDid(provider.did);
  const node = new FakeMistNode(own);
  const network = new Network({ createNode: () => node, peerAuth: { identity: provider } });
  await network.join("room");
  const legacy = await nodeIdForDid(holder.did), bound = await boundNodeId(holder);
  for (const id of [legacy, bound]) {
    await (await SessionPeer.create(holder, node, "room", id)).open("ai");
    await vi.waitFor(() => expect(network.verifiedDid(id)).toBe(holder.did));
  }
  let policy: ProviderAuthorizationPolicy = {};
  const authorizer = new ProviderAuthorizer(network, () => policy, new ProviderUsageMeter());
  return { network, own, holder, legacy: network.sessionPeer(legacy)!, bound: network.sessionPeer(bound)!, authorizer, setPolicy: (p: ProviderAuthorizationPolicy) => { policy = p; } };
}

describe("ProviderAuthorizer with both node id forms", () => {
  it("applies node id rules to the DID's other form and keeps our own id", async () => {
    const t = await setup();
    try {
      expect(t.network.id).toBe(t.own);
      expect(t.own).toMatch(/^[0-9a-f]{16}$/);
      for (const [rule, peer] of [[t.legacy, t.bound], [t.bound, t.legacy]]) {
        t.setPolicy({ mode: "allowlist", allow: [{ subject: t.holder.did }], deny: [{ subject: rule.node }] });
        expect(t.authorizer.mayBuffer(peer)).toBe(false);
        expect(await t.authorizer.canDiscover(peer)).toBe(false);
        t.setPolicy({ mode: "allowlist", allow: [{ subject: rule.node }] });
        expect(t.authorizer.mayBuffer(peer)).toBe(true);
        expect(await t.authorizer.canDiscover(peer)).toBe(true);
        t.setPolicy({ overrides: [{ subject: rule.node, limits: { max_requests: 0 } }] });
        await expect(t.authorizer.authorize(peer)).rejects.toThrow("Usage limit exceeded");
      }
      // An unverified peer gains nothing from the aliases.
      t.setPolicy({ mode: "allowlist", allow: [{ subject: t.legacy.node }, { subject: t.holder.did }] });
      expect(await t.authorizer.canDiscover("anonymous")).toBe(false);
      // Nor does a node id that is only stated, although its owner has a session.
      for (const claimed of [t.legacy.node, t.bound.node]) {
        expect(await t.authorizer.canDiscover(claimed)).toBe(false);
        expect(t.authorizer.mayBuffer(claimed)).toBe(false);
        await expect(t.authorizer.authorize(claimed)).rejects.toThrow("Access denied");
      }
      const lookalike = { ...t.legacy };
      expect(await t.authorizer.canDiscover(lookalike)).toBe(false);
    } finally { t.network.destroy(); }
  });

  it("shares one quota between both forms", async () => {
    const t = await setup();
    try {
      t.setPolicy({ limits: { max_requests: 1 } });
      await t.authorizer.authorize(t.legacy);
      await expect(t.authorizer.authorize(t.bound)).rejects.toThrow("Usage limit exceeded");
      // Whoever merely states the id is metered apart.
      await expect(t.authorizer.authorize(t.legacy.node)).resolves.toBeTypeOf("function");
      await expect(t.authorizer.authorize("anonymous")).resolves.toBeTypeOf("function");
    } finally { t.network.destroy(); }
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsumerClient } from "../client.js";
import { createDidIdentity, type DidIdentity } from "../identity/didKey.js";
import { encodeGrant, issueGrant, type GrantV1, type IssueGrantOptions } from "../identity/grant.js";
import { encodeGrantMessage } from "../identity/grant-exchange.js";
import { nodeIdForDid } from "../identity/mistl-sign.js";
import { createDidHello, encodeDidHello } from "../identity/peer-auth.js";
import { EVENT_RAW, Network, type NetworkCallbacks } from "../node.js";
import { decode, encode, type ProtocolMessage } from "../protocol.js";
import { ProviderAuthorizer, ProviderService, ProviderUsageMeter, type ProviderAuthorizationPolicy } from "../provider.js";
import { isSessionFrame, MAX_SESSION_MESSAGE, PeerSessionLinks, type SessionPurpose } from "../session/links.js";
import { isAuthenticatedPeer, type MessageSender } from "../session/peer.js";
import type { RoomSessions } from "../session/room-sessions.js";
import { createSharedNodeScope } from "../shared-node.js";
import { OaiTunnelClient, OaiTunnelProvider } from "../tunnel.js";
import { createOaiRequestChunks } from "../oai-chunks.js";
import { FakeRoom, SessionPeer } from "./session-peer.js";

const RESPONSE = 2, DATA = 5, RESET = 6;
const bytes = (text: string) => new TextEncoder().encode(text);
const chat = (id: string): ProtocolMessage => ({ v: 1, type: "llm_request", id, messages: [{ role: "user", content: "hi" }] });
const grantMessage = (...grants: GrantV1[]) => encodeGrantMessage(grants.map(grant => new TextDecoder().decode(encodeGrant(grant))));
const settle = () => new Promise(resolve => setTimeout(resolve, 60));

const cleanups: (() => void)[] = [];
afterEach(() => { for (const run of cleanups.splice(0)) run(); vi.useRealTimers(); });

type Received = { from: string; msg: ProtocolMessage; sender: MessageSender };

async function join(room: FakeRoom, identity: DidIdentity | undefined, callbacks: NetworkCallbacks = {}, createNode = room.createNode, id = "legacy") {
  const received: Received[] = [];
  const network = new Network({ createNode, ...(identity ? { peerAuth: { identity } } : { nodeId: id }),
    callbacks: { ...callbacks, onMessage: (from, msg, sender) => { received.push({ from, msg, sender }); callbacks.onMessage?.(from, msg, sender); } } });
  cleanups.push(() => network.destroy());
  await network.join(room.name);
  return { network, received, id: network.id };
}

async function pair() {
  const room = new FakeRoom();
  const [alice, bob] = await Promise.all([createDidIdentity(), createDidIdentity()]);
  const a = await join(room, alice), b = await join(room, bob);
  // Each side needs the other's hello; the later one is answered.
  await vi.waitFor(() => { expect(a.network.usesSessions(b.id)).toBe(true); expect(b.network.usesSessions(a.id)).toBe(true); });
  return { room, alice, bob, a, b };
}

/** A provider with an allowlist, wired like the hosts in this package. */
async function provider(room: FakeRoom, policy: ProviderAuthorizationPolicy, identity?: DidIdentity) {
  const upstream = vi.fn(async () => "answer");
  let authorizer!: ProviderAuthorizer, service!: ProviderService;
  const joined = await join(room, identity ?? await createDidIdentity(), {
    onMessage: (from, msg, sender) => {
      if (msg.type === "consumer_hello") void authorizer.canDiscover(sender).then(ok => { if (ok) joined.network.send(from, { v: 1, type: "provider_hello", services: ["chat"] }); });
      else void service.handleMessage(from, msg, sender);
    },
    onPeerDisconnected: peer => authorizer.dropPeer(peer),
  });
  authorizer = new ProviderAuthorizer(joined.network, () => policy, new ProviderUsageMeter());
  service = new ProviderService((to, msg) => joined.network.send(to, msg), upstream, { authorize: (_from, sender) => authorizer.authorize(sender) });
  return { ...joined, upstream, authorizer };
}

describe("Network peer sessions", () => {
  it("carries messages in a session and names the authenticated sender", async () => {
    const { room, alice, a, b } = await pair();
    a.network.send(b.id, chat("one"));
    a.network.send(b.id, chat("two"));
    await vi.waitFor(() => expect(b.received).toHaveLength(2));
    expect(b.received.map(entry => "id" in entry.msg && entry.msg.id)).toEqual(["one", "two"]);
    for (const { from, sender } of b.received) {
      expect(from).toBe(a.id);
      expect(isAuthenticatedPeer(sender) && sender).toMatchObject({ room: "room", node: a.id, did: alice.did });
    }
    expect(b.network.verifiedDid(a.id)).toBe(alice.did);
    expect(room.frames.some(frame => decode(frame.payload)?.type === "llm_request")).toBe(false);
  });

  it("drops messages that only state a peer's node id", async () => {
    const { room, a, b } = await pair();
    a.network.send(b.id, chat("real"));
    await vi.waitFor(() => expect(b.received).toHaveLength(1));
    room.inject(a.id, b.id, encode(chat("forged")));
    await settle();
    expect(b.received).toHaveLength(1);
  });

  it("remembers which peers use sessions across leaving and rejoining", async () => {
    const { room, bob, a, b } = await pair();
    b.network.destroy();
    const again = await join(room, bob);
    room.inject(a.id, again.id, encode(chat("forged")));
    await settle();
    expect(again.received).toEqual([]);
  });

  it("does not accept recorded frames again, nor from another node", async () => {
    const { room, a, b } = await pair();
    a.network.send(b.id, chat("once"));
    await vi.waitFor(() => expect(b.received).toHaveLength(1));
    const recorded = room.sessionFrames().filter(frame => frame.from === a.id);
    const mallory = await nodeIdForDid((await createDidIdentity()).did);
    for (const frame of recorded) { room.inject(a.id, b.id, frame.payload); room.inject(mallory, b.id, frame.payload); }
    await settle();
    expect(b.received).toHaveLength(1);
    expect(b.network.verifiedDid(mallory)).toBeUndefined();
    // The interference did not cost the real peer its session.
    a.network.send(b.id, chat("still"));
    await vi.waitFor(() => expect(b.received).toHaveLength(2));
  });

  it("survives another party's frames in the middle of the handshake", async () => {
    const { room, a, b } = await pair();
    room.pass = frame => {
      if (isSessionFrame(frame.payload) && frame.payload[4] !== DATA) {
        const altered = frame.payload.slice();
        altered[altered.length - 1] ^= 1;
        altered[10] += 1; // Another session id: a frame naming the real one could end that attempt.
        room.inject(frame.from, frame.to, altered);
      }
      return true;
    };
    a.network.send(b.id, chat("through"));
    await vi.waitFor(() => expect(b.received).toHaveLength(1));
  });

  it("settles when both sides start at once and sends broadcasts to session peers too", async () => {
    const { room, a, b } = await pair();
    a.network.send(b.id, chat("a"));
    b.network.send(a.id, chat("b"));
    await vi.waitFor(() => { expect(a.received).toHaveLength(1); expect(b.received).toHaveLength(1); });
    const legacy = await join(room, undefined);
    a.network.send(null, { v: 1, type: "consumer_hello" });
    await vi.waitFor(() => { expect(b.received).toHaveLength(2); expect(legacy.received).toHaveLength(1); });
    expect(b.received[1].msg).toEqual({ v: 1, type: "consumer_hello" });
    expect(isAuthenticatedPeer(b.received[1].sender)).toBe(true);
    expect(legacy.received[0].sender).toBe(a.id);
  });

  it("starts a new handshake after a reconnect and when the peer lost its keys", async () => {
    const { room, bob, a, b } = await pair();
    a.network.send(b.id, chat("first"));
    await vi.waitFor(() => expect(b.received).toHaveLength(1));
    const handshakes = room.sessionFrames(RESPONSE).length;
    room.connect(a.id, b.id);
    a.network.send(b.id, chat("second"));
    await vi.waitFor(() => expect(b.received).toHaveLength(2));
    expect(room.sessionFrames(RESPONSE).length).toBeGreaterThan(handshakes);

    b.network.destroy();
    const reloaded = await join(room, bob);
    a.network.send(b.id, chat("lost"));
    await vi.waitFor(() => expect(room.sessionFrames(RESET)).toHaveLength(1));
    await settle();
    a.network.send(b.id, chat("third"));
    await vi.waitFor(() => expect(reloaded.received.map(entry => entry.msg)).toEqual([chat("third")]));
  });

  it("keeps peers without sessions working and never sends them session frames", async () => {
    const room = new FakeRoom();
    const a = await join(room, await createDidIdentity()), legacy = await join(room, undefined);
    a.network.send(legacy.id, chat("plain"));
    legacy.network.send(a.id, chat("reply"));
    await vi.waitFor(() => { expect(legacy.received).toHaveLength(1); expect(a.received).toHaveLength(1); });
    expect(a.received[0].sender).toBe(legacy.id);
    expect(room.sessionFrames()).toEqual([]);
  });

  it("ignores a session announcement that the peer did not sign", async () => {
    const room = new FakeRoom();
    const [alice, mallory] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const b = await join(room, await createDidIdentity());
    const node = await nodeIdForDid(alice.did);
    const plain = await createDidHello({ identity: alice, room: "room", node, re: true });
    room.inject(node, b.id, encodeDidHello({ ...plain, ses: ["ai"] }));
    room.inject(node, b.id, encodeDidHello(await createDidHello({ identity: mallory, room: "room", node: await nodeIdForDid(mallory.did), re: true, ses: ["ai"] })));
    await settle();
    expect(b.network.usesSessions(node)).toBe(false);
  });

  it("reports a peer that announced sessions but does not answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const room = new FakeRoom();
    const alice = await createDidIdentity(), node = await nodeIdForDid(alice.did);
    const onSendFailed = vi.fn();
    const b = await join(room, await createDidIdentity(), { onSendFailed });
    room.inject(node, b.id, encodeDidHello(await createDidHello({ identity: alice, room: "room", node, re: true, ses: ["ai"] })));
    while (!b.network.usesSessions(node)) await vi.advanceTimersByTimeAsync(1);
    b.network.send(node, chat("x"));
    await vi.advanceTimersByTimeAsync(8000);
    expect(onSendFailed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(onSendFailed).toHaveBeenCalledExactlyOnceWith(node, expect.any(Error));
    expect(room.frames.some(frame => frame.to === node && decode(frame.payload))).toBe(false);
  });
});

describe("stacks that share a node", () => {
  it("answer a handshake once and all receive the messages", async () => {
    const room = new FakeRoom();
    const [page, remote] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const scope = createSharedNodeScope(room.createNode);
    const consumer = await join(room, page, {}, scope as never), serving = await join(room, page, {}, scope as never);
    const peer = await join(room, remote);
    await vi.waitFor(() => expect(peer.network.usesSessions(serving.id)).toBe(true));
    peer.network.send(serving.id, chat("shared"));
    await vi.waitFor(() => { expect(consumer.received).toHaveLength(1); expect(serving.received).toHaveLength(1); });
    expect(room.sessionFrames(RESPONSE)).toHaveLength(1);
    // The first stack ran the session; the other one keeps it going.
    consumer.network.destroy();
    peer.network.send(serving.id, chat("after"));
    serving.network.send(peer.id, chat("back"));
    await vi.waitFor(() => { expect(serving.received).toHaveLength(2); expect(peer.received).toHaveLength(1); });
    expect(room.sessionFrames(RESET)).toEqual([]);
  });

  it("does not reset sessions that another library runs for its own purposes", async () => {
    const room = new FakeRoom();
    const [page, remote] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const b = await join(room, page), node = await nodeIdForDid(remote.did);
    const purposes: SessionPurpose[] = ["chat"];
    const other = new PeerSessionLinks({ identity: page, node: b.id, purposes });
    const peer = new PeerSessionLinks({ identity: remote, node, purposes });
    // mistai sees every inbound frame too, whichever side starts.
    for (const [first, second] of [[peer, other], [other, peer]]) {
      const [self, target] = first === peer ? [node, b.id] : [b.id, node];
      let frame: Uint8Array | undefined = first.initiate("room", target, "chat", 0);
      for (let turn = 0; frame; turn += 1) {
        const [receiver, from] = turn % 2 === 0 ? [second, self] : [first, target];
        if (receiver === other) room.inject(node, b.id, frame);
        const result = await receiver.receive("room", from, frame, 0);
        frame = "frame" in result ? result.frame : undefined;
      }
      for (const data of peer.seal("room", b.id, "chat", bytes("hello"), 0)!) room.inject(node, b.id, data);
    }
    await settle();
    expect(room.sessionFrames(RESET)).toEqual([]);
    room.inject(node, b.id, Uint8Array.from([0, 0x6d, 0x73, 1, DATA, ...new Uint8Array(16).fill(9), ...new Uint8Array(40)]));
    await vi.waitFor(() => expect(room.sessionFrames(RESET)).toHaveLength(1));
  });
});

describe("provider access with sessions", () => {
  it("serves an allowed DID and refuses anyone who states its node id", async () => {
    const room = new FakeRoom();
    const alice = await createDidIdentity(), aliceNode = await nodeIdForDid(alice.did);
    const p = await provider(room, { mode: "allowlist", allow: [{ subject: alice.did }, { subject: aliceNode }] });
    // Before Alice shows up: a stated id, then even her own replayable hello.
    room.inject(aliceNode, p.id, encode(chat("forged-1")));
    room.inject(aliceNode, p.id, encodeDidHello(await createDidHello({ identity: alice, room: "room", node: aliceNode, re: true })));
    room.inject(aliceNode, p.id, encode(chat("forged-2")));
    await vi.waitFor(() => expect(room.frames.filter(frame => decode(frame.payload)?.type === "llm_error")).toHaveLength(2));
    expect(p.network.helloDid(aliceNode)).toBe(alice.did);
    expect(p.upstream).not.toHaveBeenCalled();

    const client = new ConsumerClient({ createNode: room.createNode, peerAuth: { identity: alice } });
    cleanups.push(() => client.disconnect());
    expect(await client.requestChat("room", [{ role: "user", content: "hi" }])).toBe("answer");
    expect(client.status).toMatchObject({ phase: "connected", providerId: p.id });
    room.inject(aliceNode, p.id, encode(chat("forged-3")));
    await settle();
    expect(p.upstream).toHaveBeenCalledOnce();

    const other = new ConsumerClient({ createNode: room.createNode, peerAuth: { identity: await createDidIdentity() }, providerWaitTimeoutMs: 200 });
    cleanups.push(() => other.disconnect());
    await expect(other.requestChat("room", [{ role: "user", content: "hi" }])).rejects.toMatchObject({ code: "PROVIDER_NOT_FOUND" });
  });

  it("does not credit a waiting unverified request to a session that comes up meanwhile", async () => {
    const room = new FakeRoom();
    const alice = await createDidIdentity(), aliceNode = await nodeIdForDid(alice.did);
    const p = await provider(room, { mode: "allowlist", allow: [{ subject: alice.did }] });
    let forged!: MessageSender;
    p.received.push = (...entries) => { forged ??= entries[0].sender; return 0; };
    room.inject(aliceNode, p.id, encode(chat("early")));
    await vi.waitFor(() => expect(forged).toBeDefined());
    const a = await join(room, alice);
    await vi.waitFor(() => expect(a.network.usesSessions(p.id)).toBe(true));
    a.network.send(p.id, { v: 1, type: "consumer_hello" });
    await vi.waitFor(() => expect(p.network.verifiedDid(aliceNode)).toBe(alice.did));
    await expect(p.authorizer.authorize(forged)).rejects.toMatchObject({ remoteCode: "forbidden" });
    await expect(p.authorizer.authorize(p.network.sessionPeer(aliceNode)!)).resolves.toBeTypeOf("function");
  });

  it("keeps open mode for peers without sessions but honours deny rules on what they state", async () => {
    const room = new FakeRoom();
    const [denied, provided] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const deniedNode = await nodeIdForDid(denied.did);
    const p = await provider(room, { deny: [{ subject: denied.did }, { subject: "bad-node" }] }, provided);
    room.inject("legacy", p.id, encode(chat("ok")));
    await vi.waitFor(() => expect(p.upstream).toHaveBeenCalledOnce());
    // An older client that signs hellos but has no sessions.
    room.inject(deniedNode, p.id, encodeDidHello(await createDidHello({ identity: denied, room: "room", node: deniedNode, re: true })));
    room.inject(deniedNode, p.id, encode(chat("did")));
    room.inject("bad-node", p.id, encode(chat("node")));
    await vi.waitFor(() => expect(room.frames.map(frame => decode(frame.payload)).filter(msg => msg?.type === "llm_error")).toHaveLength(2));
    expect(p.upstream).toHaveBeenCalledOnce();
  });

  it("accepts a grant only from its holder's session and only for its holder", async () => {
    const room = new FakeRoom();
    const [issuer, holder, thief] = await Promise.all([createDidIdentity(), createDidIdentity(), createDidIdentity()]);
    const grant = await issueGrant(issuer, { aud: holder.did, rel: "guest", use: "ai", act: ["infer"] });
    const p = await provider(room, { mode: "allowlist" }, issuer);
    const holderNode = await nodeIdForDid(holder.did);
    room.inject(holderNode, p.id, encodeDidHello(await createDidHello({ identity: holder, room: "room", node: holderNode, re: true })));
    room.inject(holderNode, p.id, grantMessage(grant));
    room.inject(holderNode, p.id, encode(chat("plain")));
    await vi.waitFor(() => expect(room.frames.some(frame => decode(frame.payload)?.type === "llm_error")).toBe(true));

    const use = async (identity: DidIdentity) => {
      const client = new ConsumerClient({ createNode: room.createNode, peerAuth: { identity, grants: [grant] }, providerWaitTimeoutMs: 1000 });
      cleanups.push(() => client.disconnect());
      return client.requestChat("room", [{ role: "user", content: "hi" }]);
    };
    await expect(use(thief)).rejects.toMatchObject({ code: "PROVIDER_NOT_FOUND" });
    expect(await use(holder)).toBe("answer");
    expect(p.upstream).toHaveBeenCalledOnce();
  });

  describe("grants", () => {
    const AI: Pick<IssueGrantOptions, "use" | "act"> = { use: "ai", act: ["infer"] };
    const MINUTE = 60_000;
    /** Presents grants to a provider in a session of `holder`. */
    async function presenting(policy: ProviderAuthorizationPolicy, issue: (own: DidIdentity, holder: DidIdentity) => Promise<GrantV1[]>) {
      const room = new FakeRoom(), [own, holder] = await Promise.all([createDidIdentity(), createDidIdentity()]);
      const p = await provider(room, policy, own), a = await join(room, holder);
      const presented = await issue(own, holder);
      const peer = await a.network.openSession(p.id, "capability");
      expect(peer.did).toBe(own.did);
      await a.network.sendInSession(p.id, "capability", grantMessage(...presented));
      await vi.waitFor(() => expect(p.network.presentedGrants(a.id)).toHaveLength(presented.length));
      return { ...p, holder, sender: p.network.sessionPeer(a.id)! };
    }
    const device = (person: DidIdentity, aud: string, options: Partial<IssueGrantOptions> = {}) => issueGrant(person, { ...AI, aud, rel: "device", ...options });
    const guest = (issuer: DidIdentity, aud: string, options: Partial<IssueGrantOptions> = {}) => issueGrant(issuer, { ...AI, aud, rel: "guest", ...options });

    it("applies the rules for a person to their device, and no others", async () => {
      const [person, stranger] = await Promise.all([createDidIdentity(), createDidIdentity()]);
      const policy: ProviderAuthorizationPolicy = { mode: "allowlist", allow: [{ subject: person.did }] };
      const t = await presenting(policy, async (_own, holder) => [await device(stranger, holder.did), await device(person, holder.did)]);
      expect(t.authorizer.mayBuffer(t.sender)).toBe(true);
      expect(await t.authorizer.canDiscover(t.sender)).toBe(true);
      // Naming a person is no permission in itself.
      policy.allow = [];
      expect(t.authorizer.mayBuffer(t.sender)).toBe(false);
      expect(await t.authorizer.canDiscover(t.sender)).toBe(false);
      policy.allow = [{ subject: await nodeIdForDid(person.did) }];
      expect(await t.authorizer.canDiscover(t.sender)).toBe(true);
      policy.deny = [{ subject: await nodeIdForDid(stranger.did) }];
      expect(t.authorizer.mayBuffer(t.sender)).toBe(false);
      expect(await t.authorizer.canDiscover(t.sender)).toBe(false);
    });

    it("refuses grants for another purpose, from somebody we do not trust, and after they expired", async () => {
      const person = await createDidIdentity();
      const policy: ProviderAuthorizationPolicy = { mode: "allowlist", allow: [{ subject: person.did }] };
      const other = await presenting(policy, async (_own, holder) => [
        await device(person, holder.did, { use: "chat", act: ["post"] }), await device(person, holder.did, { use: "escrow", act: ["read"] }), await guest(person, holder.did),
        await device(person, holder.did, { to: [holder.did] }),
      ]);
      expect(await other.authorizer.canDiscover(other.sender)).toBe(false);
      const t = await presenting(policy, async (own, holder) => [await guest(own, holder.did, { ttlMs: MINUTE })]);
      expect(await t.authorizer.canDiscover(t.sender)).toBe(true);
      const now = Date.now();
      vi.useFakeTimers({ toFake: ["Date"], now: now + MINUTE });
      expect(t.authorizer.mayBuffer(t.sender)).toBe(false);
      expect(await t.authorizer.canDiscover(t.sender)).toBe(false);
    });

    it("lets a guest's device use the guest's grant and charges every limit in the chain", async () => {
      const bob = await createDidIdentity();
      const t = await presenting({ mode: "allowlist", limits: { max_requests: 10 } }, async (own, holder) => [
        await device(bob, holder.did, { par: await guest(own, bob.did, { lim: { period: "total", max_requests: 2 } }), lim: { period: "total", max_requests: 1 } }),
      ]);
      await t.authorizer.authorize(t.sender);
      await expect(t.authorizer.authorize(t.sender)).rejects.toThrow("Usage limit exceeded");
    });

    it("uses another grant when the first one is used up", async () => {
      const lim = { period: "total", max_requests: 1 } as const;
      const t = await presenting({ mode: "allowlist" }, async (own, holder) => [await guest(own, holder.did, { lim }), await guest(own, holder.did, { lim })]);
      await t.authorizer.authorize(t.sender);
      await t.authorizer.authorize(t.sender);
      await expect(t.authorizer.authorize(t.sender)).rejects.toThrow("Usage limit exceeded");
    });

    it("meters a named person's devices together without lifting a device's own limit", async () => {
      const person = await createDidIdentity();
      const policy: ProviderAuthorizationPolicy = { limits: { max_requests: 9 }, overrides: [{ subject: person.did, limits: { max_requests: 2 } }] };
      const t = await presenting(policy, async (_own, holder) => [await device(person, holder.did)]);
      await t.authorizer.authorize(t.sender);
      await t.authorizer.authorize(t.sender);
      await expect(t.authorizer.authorize(t.sender)).rejects.toThrow("Usage limit exceeded");
      policy.overrides = [{ subject: person.did, limits: { max_requests: 9 } }, { subject: t.holder.did, limits: { max_requests: 0 } }];
      await expect(t.authorizer.authorize(t.sender)).rejects.toThrow("Usage limit exceeded");
    });

    it("charges the limits of the device grant that let somebody in", async () => {
      const person = await createDidIdentity();
      const policy: ProviderAuthorizationPolicy = { mode: "allowlist", allow: [{ subject: person.did }] };
      const t = await presenting(policy, async (_own, holder) => [await device(person, holder.did, { lim: { period: "total", max_requests: 1 } })]);
      await t.authorizer.authorize(t.sender);
      await expect(t.authorizer.authorize(t.sender)).rejects.toThrow("Usage limit exceeded");
    });

    it("applies the limit for a guest to their devices and keeps the general one on a device", async () => {
      const bob = await createDidIdentity();
      const policy: ProviderAuthorizationPolicy = { mode: "allowlist", overrides: [{ subject: bob.did, limits: { max_requests: 1 } }] };
      const t = await presenting(policy, async (own, holder) => [await device(bob, holder.did, { par: await guest(own, bob.did) })]);
      await t.authorizer.authorize(t.sender);
      await expect(t.authorizer.authorize(t.sender)).rejects.toThrow("Usage limit exceeded");

      // Used up without the grant, so presenting one does not start over.
      const person = await createDidIdentity(), meter = new ProviderUsageMeter();
      const open: ProviderAuthorizationPolicy = { limits: { max_requests: 1 } };
      const u = await presenting(open, async (_own, holder) => [await device(person, holder.did)]);
      const authorizer = new ProviderAuthorizer(u.network, () => open, meter);
      await authorizer.authorize(u.sender);
      open.mode = "allowlist";
      open.allow = [{ subject: person.did }];
      await expect(authorizer.authorize(u.sender)).rejects.toThrow("Usage limit exceeded");
    });

    it("announces only to those who get the message in a session of their own", async () => {
      const room = new FakeRoom(), holder = await createDidIdentity();
      const p = await provider(room, { mode: "allowlist", allow: [{ subject: holder.did }] });
      const a = new Network({ createNode: room.createNode, peerAuth: { identity: holder, purposes: ["capability"] } });
      cleanups.push(() => a.destroy());
      await a.join(room.name);
      await a.openSession(p.id, "capability");
      await vi.waitFor(() => expect(p.network.sessionPeer(a.id)?.did).toBe(holder.did));
      expect(await p.authorizer.canAnnounce(a.id)).toBe(false);
      const ai = await join(room, holder);
      await vi.waitFor(() => expect(p.network.usesSessions(ai.id)).toBe(true));
      expect(await p.authorizer.canAnnounce(ai.id)).toBe(true);
    });

    it("only reports a device grant from a stranger and never presents it", async () => {
      const room = new FakeRoom(), [stranger, self, friend] = await Promise.all([createDidIdentity(), createDidIdentity(), createDidIdentity()]);
      const delivered: GrantV1[] = [];
      const network = new Network({ createNode: room.createNode, peerAuth: { identity: self, onGrantDelivered: grant => { delivered.push(grant); throw new Error("app"); }, onError: () => {} } });
      cleanups.push(() => network.destroy());
      await network.join(room.name);
      const x = await join(room, stranger), f = await join(room, friend);
      await vi.waitFor(() => expect(x.network.usesSessions(network.id, "capability")).toBe(true));
      const grant = await device(stranger, self.did), useful = await guest(stranger, self.did);
      await x.network.deliverGrant(network.id, grant);
      // The callback threw, but what follows is still handled.
      await x.network.deliverGrant(network.id, useful);
      await vi.waitFor(() => expect(delivered).toEqual([grant, useful]));
      expect(network.heldGrants).toEqual([useful]);
      await network.openSession(f.id, "capability");
      await settle();
      expect(f.network.presentedGrants(network.id)).toEqual([]);
    });

    it("presents and accepts grants for every stack on a node", async () => {
      const room = new FakeRoom(), [own, holder, person] = await Promise.all([createDidIdentity(), createDidIdentity(), createDidIdentity()]);
      const scopes = [0, 1].map(() => createSharedNodeScope(room.createNode) as unknown as FakeRoom["createNode"]);
      const open = async (identity: DidIdentity, scope: FakeRoom["createNode"], grants: GrantV1[] = []) => {
        const network = new Network({ createNode: scope, peerAuth: { identity, grants } });
        cleanups.push(() => network.destroy());
        await network.join(room.name);
        return network;
      };
      const verifiers = [await open(own, scopes[0]), await open(own, scopes[0])];
      const held = [await device(person, holder.did), await guest(own, holder.did)];
      const holders = [await open(holder, scopes[1], [held[0]]), await open(holder, scopes[1], [held[1]])];
      for (const verifier of verifiers) {
        await vi.waitFor(() => expect(verifier.presentedGrants(holders[0].id).map(({ links }) => links[0].id).sort()).toEqual(held.map(({ id }) => id).sort()), { timeout: 3000 });
      }
    });

    it("drops grants that ended while others were being checked", async () => {
      const room = new FakeRoom(), [own, holder] = await Promise.all([createDidIdentity(), createDidIdentity()]);
      let revoked = false;
      const network = new Network({ createNode: room.createNode, peerAuth: { identity: own, isRevoked: () => revoked } });
      cleanups.push(() => network.destroy());
      await network.join(room.name);
      const a = await join(room, holder);
      await a.network.sendInSession(network.id, "capability", grantMessage(await guest(own, holder.did)));
      await vi.waitFor(() => expect(network.presentedGrants(a.id)).toHaveLength(1));
      const sender = network.sessionPeer(a.id)!, request = { use: "ai", act: "infer", res: "*" } as const;
      expect(await network.peerGrants(sender, request)).toHaveLength(1);
      const pending = network.peerGrants(sender, request);
      revoked = true;
      expect(await pending).toEqual([]);
    });

    it("reaches the holder from the issuer", async () => {
      const room = new FakeRoom(), [own, holder] = await Promise.all([createDidIdentity(), createDidIdentity()]);
      const p = await provider(room, { mode: "allowlist" }, own), a = await join(room, holder);
      await vi.waitFor(() => expect(p.network.usesSessions(a.id, "capability")).toBe(true));
      const grant = await guest(own, holder.did);
      await expect(p.network.deliverGrant(a.id, await guest(own, (await createDidIdentity()).did))).rejects.toThrow("somebody else");
      await expect(a.network.deliverGrant(p.id, grant)).rejects.toThrow("only the issuer");
      await p.network.deliverGrant(a.id, grant);
      await vi.waitFor(() => expect(a.network.heldGrants).toEqual([grant]));
      // The holder presents it on its own.
      await vi.waitFor(() => expect(p.network.presentedGrants(a.id)).toHaveLength(1), { timeout: 3000 });
      expect(await p.authorizer.canDiscover(p.network.sessionPeer(a.id)!)).toBe(true);
    });
  });

  it("keeps uploads and jobs apart from those who state the same node id", async () => {
    const room = new FakeRoom();
    const a = await join(room, await createDidIdentity()), b = await join(room, await createDidIdentity());
    await vi.waitFor(() => expect(a.network.usesSessions(b.id)).toBe(true));
    a.network.send(b.id, { v: 1, type: "consumer_hello" });
    await vi.waitFor(() => expect(b.received).toHaveLength(1));
    const { sender } = b.received[0];
    const sent: ProtocolMessage[] = [];
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ id: "video_1", status: "queued" }), { headers: { "content-type": "application/json" } }));
    const tunnel = new OaiTunnelProvider((_to, msg) => sent.push(msg), () => ({ baseUrl: "https://upstream.invalid/v1", apiKey: "" }), { fetch: fetchFn });
    const post = (id: string, from: MessageSender) => {
      for (const msg of createOaiRequestChunks(id, bytes('{"model":"m","prompt":"p"}'), { method: "POST", path: "/videos" })) tunnel.handleMessage(a.id, msg, from);
    };
    const get = (id: string, from: MessageSender) => {
      for (const msg of createOaiRequestChunks(id, new Uint8Array(), { method: "GET", path: "/videos/video_1" })) tunnel.handleMessage(a.id, msg, from);
    };
    post("create", sender);
    await vi.waitFor(() => expect(sent.find(msg => "id" in msg && msg.id === "create")).toMatchObject({ status: 200 }));
    get("stolen", a.id);
    await vi.waitFor(() => expect(sent.find(msg => "id" in msg && msg.id === "stolen")).toMatchObject({ status: 404 }));
    get("own", sender);
    await vi.waitFor(() => expect(sent.find(msg => "id" in msg && msg.id === "own")).toMatchObject({ status: 200 }));
    tunnel.destroy();
  });
});

describe("consumers with sessions", () => {
  it("replaces a provider announced by somebody else and ignores forged answers", async () => {
    const room = new FakeRoom();
    const [bob, alice] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const node = await nodeIdForDid(bob.did);
    const client = new ConsumerClient({ createNode: room.createNode, peerAuth: { identity: alice } });
    cleanups.push(() => client.disconnect());
    await client.connect("room");
    const self = await nodeIdForDid(alice.did);
    room.inject(node, self, encode({ v: 1, type: "provider_hello", services: ["chat"], models: ["forged-model"] }));
    await vi.waitFor(() => expect(client.status).toMatchObject({ phase: "connected", models: ["forged-model"] }));
    const p = await provider(room, {}, bob);
    p.upstream.mockResolvedValue("real");
    await vi.waitFor(() => expect(client.status).toMatchObject({ phase: "connected", providerId: node }));
    await vi.waitFor(() => expect(client.status).not.toHaveProperty("models"));
    const answer = client.requestChat("room", [{ role: "user", content: "hi" }]);
    room.inject(node, self, encode({ v: 1, type: "provider_hello", services: [] }));
    expect(await answer).toBe("real");
  });

  it("tunnels OpenAI requests to an allowlisted provider", async () => {
    const room = new FakeRoom();
    const [bob, alice] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    let authorizer!: ProviderAuthorizer, tunnel!: OaiTunnelProvider;
    const p = await join(room, bob, { onMessage: (from, msg, sender) => {
      if (tunnel.handleMessage(from, msg, sender) || msg.type !== "consumer_hello") return;
      void authorizer.canDiscover(sender).then(ok => { if (ok) p.network.send(from, { v: 1, type: "provider_hello", services: ["chat", "oai"] }); });
    } });
    authorizer = new ProviderAuthorizer(p.network, () => ({ mode: "allowlist", allow: [{ subject: alice.did }] }), new ProviderUsageMeter());
    // More than one 32 KiB part each way.
    const large = "x".repeat(200_000);
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: large }] }), { headers: { "content-type": "application/json" } }));
    tunnel = new OaiTunnelProvider((to, msg) => p.network.send(to, msg), () => ({ baseUrl: "https://upstream.invalid/v1", apiKey: "" }),
      { fetch: fetchFn, authorize: context => authorizer.authorizeOai(context) });
    const client = new OaiTunnelClient({ createNode: room.createNode, nodeIdStorageKey: "test", peerAuth: { identity: alice } });
    cleanups.push(() => client.disconnect(), () => tunnel.destroy());
    const response = await client.request("room", { path: "/chat/completions", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: large }] }) });
    expect(response.status).toBe(200);
    expect(response.body).toContain(large);
    expect(room.frames.some(frame => decode(frame.payload)?.type.startsWith("oai_"))).toBe(false);
  });

  it("fails a request instead of waiting when the provider's session cannot be set up", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const room = new FakeRoom();
    const [bob, alice] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const p = await provider(room, {}, bob);
    const client = new ConsumerClient({ createNode: room.createNode, peerAuth: { identity: alice } });
    cleanups.push(() => client.disconnect());
    await client.connect("room");
    while (client.status.phase !== "connected") await vi.advanceTimersByTimeAsync(1);
    room.connect(p.id, await nodeIdForDid(alice.did));
    room.pass = frame => frame.from !== p.id;
    const request = expect(client.requestChat("room", [{ role: "user", content: "hi" }])).rejects.toMatchObject({ code: "PROVIDER_DISCONNECTED" });
    await vi.advanceTimersByTimeAsync(10_000);
    await request;
  });
});

describe("PeerSessionLinks limits", () => {
  async function links() {
    const [a, b] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const [left, right] = await Promise.all([nodeIdForDid(a.did), nodeIdForDid(b.did)]);
    const make = (identity: DidIdentity, node: string) => new PeerSessionLinks({ identity, node, purposes: ["ai", "capability"] });
    const one = make(a, left), two = make(b, right);
    const handshake = async (now: number, purpose: SessionPurpose = "ai") => {
      const respond = (await two.receive("room", left, one.initiate("room", right, purpose, now)!, now)) as { frame: Uint8Array };
      const finish = (await one.receive("room", right, respond.frame, now)) as { frame: Uint8Array };
      const accept = (await two.receive("room", left, finish.frame, now)) as { frame: Uint8Array };
      return one.receive("room", right, accept.frame, now);
    };
    return { one, two, left, right, handshake };
  }
  const HOUR = 60 * 60_000;

  it("renews sessions after 30 minutes and ends them after an hour", async () => {
    const { one, two, left, right, handshake } = await links();
    expect(await handshake(0)).toMatchObject({ outcome: "established", purpose: "ai" });
    expect(one.needsRekey("room", right, "ai", HOUR / 2 - 1)).toBe(false);
    expect(one.needsRekey("room", right, "ai", HOUR / 2)).toBe(true);
    const late = one.seal("room", right, "ai", bytes("late"), HOUR - 1)!;
    expect(one.seal("room", right, "ai", bytes("over"), HOUR)).toBeUndefined();
    expect(await two.receive("room", left, late[0], HOUR)).toMatchObject({ outcome: "reset" });
    await handshake(HOUR / 2);
    expect(one.needsRekey("room", right, "ai", HOUR / 2)).toBe(false);
  });

  it("keeps purposes apart", async () => {
    const { one, right, handshake } = await links();
    await handshake(0, "capability");
    expect(one.seal("room", right, "ai", bytes("x"), 0)).toBeUndefined();
    expect(one.seal("room", right, "capability", bytes("x"), 0)).toHaveLength(1);
  });

  it("splits large messages and refuses oversized ones", async () => {
    const { one, two, left, right, handshake } = await links();
    await handshake(0);
    const data = Uint8Array.from({ length: 100_000 }, (_, i) => i * 7);
    const frames = one.seal("room", right, "ai", data, 0)!;
    expect(frames).toHaveLength(4);
    const results = [];
    for (const frame of frames.reverse()) results.push(await two.receive("room", left, frame, 0));
    expect(results.map(result => result.outcome)).toEqual(["partial", "partial", "partial", "message"]);
    expect(results[3]).toMatchObject({ data });
    expect(() => one.seal("room", right, "ai", new Uint8Array(MAX_SESSION_MESSAGE + 1), 0)).toThrow("too large");
  });

  it("bounds handshakes per stated sender and overall, and answers unknown sessions once a second", async () => {
    const { one, two, left, right } = await links();
    const init = () => { one.abandon("room", right, "ai"); return one.initiate("room", right, "ai", 0)!; };
    const outcomes = [];
    for (let i = 0; i < 31; i += 1) outcomes.push(await two.receive("room", left, init(), 0));
    expect(outcomes.slice(0, 30).every(result => result.outcome === "reply")).toBe(true);
    expect(outcomes[30]).toEqual({ outcome: "dropped", reason: "limit" });
    expect(await two.receive("room", left, init(), 60_000)).toMatchObject({ outcome: "reply" });

    const data = Uint8Array.from([0, 0x6d, 0x73, 1, DATA, ...new Uint8Array(40)]);
    expect(await two.receive("room", left, data, 0)).toHaveProperty("frame");
    expect(await two.receive("room", left, data, 999)).not.toHaveProperty("frame");
    expect(await two.receive("room", left, data, 1000)).toHaveProperty("frame");
  });

  it("lets a flood of stated senders neither end a session nor keep others out", async () => {
    const { one, two, left, right, handshake } = await links();
    await handshake(0);
    const init = one.initiate("other", right, "ai", 0)!;
    let refused = 0;
    for (let i = 0; i < 1300; i += 1) {
      const frame = init.slice();
      frame[5] = i; frame[6] = i >> 8;
      if ((await two.receive("room", `mallory-${i}`, frame, 0)).outcome === "dropped") refused += 1;
    }
    expect(refused).toBeGreaterThan(0);
    const [data] = one.seal("room", right, "ai", bytes("alive"), 0)!;
    expect(await two.receive("room", left, data, 0)).toMatchObject({ outcome: "message" });
    expect(await handshake(60_000)).toMatchObject({ outcome: "established" });
  }, 60_000); // 1300 key agreements: seconds of CPU, far more on a busy machine.

  it("drops a handshake whose room was left while it was being checked", async () => {
    const { one, two, left, right } = await links();
    const respond = (await two.receive("room", left, one.initiate("room", right, "ai", 0)!, 0)) as { frame: Uint8Array };
    const finish = (await one.receive("room", right, respond.frame, 0)) as { frame: Uint8Array };
    const result = two.receive("room", left, finish.frame, 0);
    two.forgetRoom("room");
    expect(await result).toEqual({ outcome: "dropped", reason: "no-handshake" });
    expect(two.current("room", left, "ai", 0)).toBeUndefined();
  });
});

describe("sessions for an app's own purposes", () => {
  type Message = { purpose: SessionPurpose; did: string; text: string };
  async function app(room: FakeRoom, identity: DidIdentity, purposes?: SessionPurpose[], createNode: (id: string) => ReturnType<FakeRoom["createNode"]> = room.createNode) {
    const messages: Message[] = [], sessions: [SessionPurpose, string][] = [];
    const network = new Network({ createNode, peerAuth: { identity, ...(purposes ? { purposes } : {}) }, callbacks: {
      onSession: (purpose, peer) => sessions.push([purpose, peer.did]),
      onSessionMessage: (purpose, peer, data) => messages.push({ purpose, did: peer.did, text: new TextDecoder().decode(data) }),
    } });
    cleanups.push(() => network.destroy());
    await network.join(room.name);
    return { network, messages, sessions, id: network.id };
  }

  it("proves each purpose by itself and never falls back to plain text", async () => {
    const room = new FakeRoom(), [alice, bob] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const a = await app(room, alice, ["chat", "profile"]), b = await app(room, bob, ["chat", "profile", "capability"]);
    await vi.waitFor(() => expect(b.network.usesSessions(a.id, "chat")).toBe(true));
    expect(b.network.usesSessions(a.id)).toBe(false);
    const peer = b.network.peerSessions(a.id);
    expect(peer.did("chat")).toBeUndefined();
    expect((await a.network.openSession(b.id, "chat")).did).toBe(bob.did);
    await vi.waitFor(() => expect(b.sessions).toEqual([["chat", alice.did]]));
    expect([peer.did("chat"), peer.did("profile"), peer.did("tunnel")]).toEqual([alice.did, undefined, undefined]);
    await a.network.sendInSession(b.id, "chat", bytes("hi"));
    await vi.waitFor(() => expect(b.messages).toEqual([{ purpose: "chat", did: alice.did, text: "hi" }]));
    room.inject(a.id, b.id, bytes("forged"));
    await expect(a.network.sendInSession(b.id, "tunnel", bytes("x"))).rejects.toThrow("no peer sessions for tunnel");
    await settle();
    expect(b.messages).toHaveLength(1);
    expect(room.frames.every(({ payload }) => isSessionFrame(payload) || new TextDecoder().decode(payload).includes("mistl-did-hello-v1"))).toBe(true);
    expect(isAuthenticatedPeer(b.network.sessionPeer(a.id))).toBe(true);
  });

  it("gives up on a peer that does not run the purpose", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const room = new FakeRoom(), [alice, bob] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const a = await app(room, alice, ["chat"]), b = await app(room, bob);
    const failed = expect(a.network.openSession(b.id, "chat")).rejects.toThrow("no authenticated session");
    await vi.advanceTimersByTimeAsync(9_000);
    await failed;
    expect(a.network.peerSessions(b.id).did("chat")).toBeUndefined();
  });

  it("announces the purposes of all stacks on a node and keeps their messages apart", async () => {
    const room = new FakeRoom(), [page, remote] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const scope = createSharedNodeScope(room.createNode) as unknown as FakeRoom["createNode"];
    const ai = await app(room, page, undefined, scope), other = await app(room, remote, ["chat", "capability"]);
    await vi.waitFor(() => expect(other.network.usesSessions(ai.id)).toBe(true));
    expect(other.network.usesSessions(ai.id, "chat")).toBe(false);
    const talk = await app(room, page, ["chat"], scope);
    await vi.waitFor(() => expect(other.network.usesSessions(talk.id, "chat")).toBe(true));
    await other.network.sendInSession(talk.id, "chat", bytes("hi"));
    await other.network.sendInSession(talk.id, "capability", bytes("state"));
    await vi.waitFor(() => { expect(talk.messages).toHaveLength(1); expect(ai.messages).toHaveLength(1); });
    expect([talk.messages[0].purpose, ai.messages[0].purpose]).toEqual(["chat", "capability"]);
    // The stack that sent the hellos leaves; the chat goes on.
    ai.network.destroy();
    await other.network.sendInSession(talk.id, "chat", bytes("still there"));
    await vi.waitFor(() => expect(talk.messages).toHaveLength(2));
  });

  it("rejects what cannot be sent in a session", async () => {
    const room = new FakeRoom(), [alice, bob] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const a = await app(room, alice, ["chat"]), b = await app(room, bob, ["chat"]);
    await a.network.sendInSession(b.id, "chat", bytes("hi"));
    await expect(a.network.sendInSession(b.id, "chat", new Uint8Array(MAX_SESSION_MESSAGE + 1))).rejects.toThrow("too large");
    room.connect(a.id, b.id);
    room.pass = frame => !isSessionFrame(frame.payload);
    const waiting = [1, 2].map(() => expect(a.network.sendInSession(b.id, "chat", bytes("late"))).rejects.toThrow("the room was left"));
    a.network.leave();
    await Promise.all(waiting);
    await expect(a.network.sendInSession(b.id, "chat", bytes("gone"))).rejects.toThrow("no peer sessions");
  });

  describe("as the sessions of a room", () => {
    type Event = [string, string, ...string[]];
    const listen = (sessions: RoomSessions) => {
      const events: Event[] = [];
      const stop = sessions.subscribe({
        joined: node => { events.push(["joined", node]); }, left: node => { events.push(["left", node]); },
        established: ({ node, purpose, did }) => { events.push(["established", node, purpose, did]); },
        message: ({ node, purpose, did }, data) => { events.push(["message", node, purpose, did, new TextDecoder().decode(data)]); },
      });
      return { events, stop };
    };
    const all: SessionPurpose[] = ["chat", "profile", "capability"];
    async function member(room: FakeRoom, identity: DidIdentity, purposes: SessionPurpose[] = all, createNode = room.createNode) {
      const errors: unknown[] = [];
      const network = new Network({ createNode, peerAuth: { identity, purposes, onError: error => errors.push(error) } });
      cleanups.push(() => network.destroy());
      const sessions = network.roomSessions(), log = listen(sessions);
      await network.join(room.name);
      return { network, sessions, errors, ...log, id: network.id, did: identity.did };
    }

    it("carries chat, profiles and state records and reports the DID for each purpose", async () => {
      const room = new FakeRoom(), [alice, bob] = await Promise.all([createDidIdentity(), createDidIdentity()]);
      const a = await member(room, alice), b = await member(room, bob);
      await vi.waitFor(() => { expect(a.events).toEqual([["joined", b.id]]); expect(b.events).toEqual([["joined", a.id]]); });
      const state = '{"t":"mist-auth","v":1,"type":"have","roots":[]}';
      for (const purpose of all) {
        expect(b.sessions.did(a.id, purpose)).toBeUndefined();
        await a.sessions.open(b.id, purpose);
        await vi.waitFor(() => expect(b.sessions.did(a.id, purpose)).toBe(alice.did));
        a.sessions.send(b.id, purpose, bytes(purpose === "capability" ? state : purpose));
        a.sessions.send(b.id, purpose, bytes("second"));
      }
      await vi.waitFor(() => expect(b.events.filter(([type]) => type === "message")).toHaveLength(6));
      expect(b.events.slice(1)).toEqual(all.flatMap(purpose => [
        ["established", a.id, purpose, alice.did], ["message", a.id, purpose, alice.did, purpose === "capability" ? state : purpose], ["message", a.id, purpose, alice.did, "second"],
      ]));
      // A listener that comes later learns what there is.
      const late = listen(b.sessions);
      expect(late.events).toEqual([["joined", a.id], ...all.map(purpose => ["established", a.id, purpose, alice.did])]);
      late.stop();
      a.network.leave();
      room.disconnect(a.id, b.id);
      expect(a.events.at(-1)).toEqual(["left", b.id]);
      expect(b.events.at(-1)).toEqual(["left", a.id]);
      expect(late.events.at(-1)![0]).not.toBe("left");
      expect(a.sessions.did(b.id, "chat")).toBeUndefined();
      expect(b.errors).toEqual([]);
    });

    it("sends nothing in plain text and passes on nothing that only states a node id", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const room = new FakeRoom(), [alice, bob] = await Promise.all([createDidIdentity(), createDidIdentity()]);
      const a = await member(room, alice), b = await member(room, bob, ["chat"]), legacy = await join(room, undefined);
      for (const node of [legacy.id, b.id]) a.sessions.send(node, "profile", bytes("secret"));
      a.sessions.send(b.id, "ai", bytes("secret"));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(a.errors.map(String).sort()).toEqual([`Error: no authenticated session with ${b.id}`, `Error: no authenticated session with ${legacy.id}`, "Error: no peer sessions for ai"].sort());
      await a.sessions.open(b.id, "chat");
      room.inject(a.id, b.id, bytes("forged"));
      room.inject(a.id, b.id, room.sessionFrames(DATA)[0]?.payload ?? bytes("forged"));
      await vi.advanceTimersByTimeAsync(100);
      expect(b.events.some(([type]) => type === "message")).toBe(false);
      expect(a.events.some(([, node]) => node === legacy.id)).toBe(false);
      expect(room.frames.some(({ payload }) => !isSessionFrame(payload) && new TextDecoder().decode(payload).includes("secret"))).toBe(false);
    });

    it("belongs to one room, and joins the peers that another stack already met", async () => {
      const room = new FakeRoom(), other = new FakeRoom("other"), [alice, bob] = await Promise.all([createDidIdentity(), createDidIdentity()]);
      const scope = createSharedNodeScope(room.createNode) as unknown as FakeRoom["createNode"];
      const b = await member(room, bob), first = await member(room, alice, all, scope);
      await vi.waitFor(() => expect(first.events).toEqual([["joined", b.id]]));
      const second = await member(room, alice, all, scope);
      expect(second.events).toEqual([["joined", b.id]]);
      b.network.leave();
      expect(b.events.map(([type]) => type)).toEqual(["joined", "left"]);
      await b.network.join(room.name);
      await vi.waitFor(() => expect(b.events.map(([type]) => type)).toEqual(["joined", "left", "joined"]));
      await b.network.join(other.name);
      await expect(b.sessions.open(first.id, "chat")).rejects.toThrow("not in the room");
      b.sessions.send(first.id, "chat", bytes("x"));
      expect(b.errors.map(String)).toContain("Error: not in the room of these sessions");
      expect(() => new Network({ createNode: room.createNode, nodeId: "n" }).roomSessions()).toThrow("peerAuth");
    });

    it("keeps telling the others when a listener throws", async () => {
      const room = new FakeRoom(), a = await member(room, await createDidIdentity());
      a.sessions.subscribe({ joined: () => { throw new Error("listener"); } });
      const { events } = listen(a.sessions);
      const b = await member(room, await createDidIdentity());
      await vi.waitFor(() => expect(events).toEqual([["joined", b.id]]));
      expect(a.errors.map(String)).toEqual(["Error: listener"]);
    });
  });
});

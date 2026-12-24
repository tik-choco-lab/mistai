import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsumerClient } from "../client.js";
import { createDidIdentity, type DidIdentity } from "../identity/didKey.js";
import { encodeCapabilityPresent, issueCapability } from "../identity/capability.js";
import { nodeIdForDid } from "../identity/mistl-sign.js";
import { createDidHello, encodeDidHello } from "../identity/peer-auth.js";
import { EVENT_RAW, Network, type NetworkCallbacks } from "../node.js";
import { decode, encode, type ProtocolMessage } from "../protocol.js";
import { ProviderAuthorizer, ProviderService, ProviderUsageMeter, type ProviderAuthorizationPolicy } from "../provider.js";
import { isSessionFrame, MAX_SESSION_MESSAGE, PeerSessionLinks, type SessionPurpose } from "../session/links.js";
import { isAuthenticatedPeer, type MessageSender } from "../session/peer.js";
import { createSharedNodeScope } from "../shared-node.js";
import { OaiTunnelClient, OaiTunnelProvider } from "../tunnel.js";
import { createOaiRequestChunks } from "../oai-chunks.js";
import { FakeRoom, SessionPeer } from "./session-peer.js";

const RESPONSE = 2, DATA = 5, RESET = 6;
const bytes = (text: string) => new TextEncoder().encode(text);
const chat = (id: string): ProtocolMessage => ({ v: 1, type: "llm_request", id, messages: [{ role: "user", content: "hi" }] });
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
    const now = Date.now();
    const cap = await issueCapability({ identity: issuer, aud: holder.did, nbf: now, exp: now + 60_000 });
    const p = await provider(room, { mode: "allowlist" }, issuer);
    const holderNode = await nodeIdForDid(holder.did);
    room.inject(holderNode, p.id, encodeDidHello(await createDidHello({ identity: holder, room: "room", node: holderNode, re: true })));
    room.inject(holderNode, p.id, encodeCapabilityPresent(cap));
    room.inject(holderNode, p.id, encode(chat("plain")));
    await vi.waitFor(() => expect(room.frames.some(frame => decode(frame.payload)?.type === "llm_error")).toBe(true));

    const use = async (identity: DidIdentity) => {
      const client = new ConsumerClient({ createNode: room.createNode, peerAuth: { identity, capabilities: [cap] }, providerWaitTimeoutMs: 1000 });
      cleanups.push(() => client.disconnect());
      return client.requestChat("room", [{ role: "user", content: "hi" }]);
    };
    await expect(use(thief)).rejects.toMatchObject({ code: "PROVIDER_NOT_FOUND" });
    expect(await use(holder)).toBe("answer");
    expect(p.upstream).toHaveBeenCalledOnce();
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
  });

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

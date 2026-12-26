import { describe, expect, it, vi } from "vitest";
import {
  DELIVERY_RELIABLE,
  EVENT_PEER_CONNECTED,
  EVENT_PEER_DISCONNECTED,
  EVENT_RAW,
  Network,
} from "../node.js";
import { encode, type ProtocolMessage } from "../protocol.js";
import { FakeMistNode, SlowInitFakeMistNode } from "./fake-node.js";
import { createDidIdentity } from "../identity/didKey.js";
import { nodeIdForDid } from "../identity/mistl-sign.js";
import { createDidHello, verifyDidHello } from "../identity/peer-auth.js";
import { isAuthenticatedPeer, type MessageSender } from "../session/peer.js";
import { isSessionFrame } from "../session/links.js";
import { SessionPeer } from "./session-peer.js";
import { encodeGrant, issueGrant, type GrantIssuerState, type GrantV1 } from "../identity/grant.js";
import { encodeGrantMessage } from "../identity/grant-exchange.js";

describe("Network", () => {
  it("exposes the injected nodeId and current room", async () => {
    const node = new FakeMistNode("n1");
    const network = new Network({ createNode: () => node, nodeId: "n1" });
    expect(network.id).toBe("n1");
    expect(network.currentRoomId).toBeNull();
    await network.join("room1");
    expect(network.currentRoomId).toBe("room1");
    expect(node.joinedRooms).toEqual(["room1"]);
    network.destroy();
    expect(network.currentRoomId).toBeNull();
  });

  it("wires events to callbacks after join", async () => {
    const node = new FakeMistNode("n1");
    const onMessage = vi.fn();
    const onPeerConnected = vi.fn();
    const onPeerDisconnected = vi.fn();
    const network = new Network({
      createNode: () => node,
      nodeId: "n1",
      callbacks: { onMessage, onPeerConnected, onPeerDisconnected },
    });
    await network.join("room1");

    node.emit(EVENT_RAW, "peer1", encode({ v: 1, type: "provider_hello" }));
    expect(onMessage).toHaveBeenCalledWith("peer1", { v: 1, type: "provider_hello" }, "peer1");

    node.emit(EVENT_PEER_CONNECTED, "peer2", null);
    expect(onPeerConnected).toHaveBeenCalledWith("peer2");

    node.emit(EVENT_PEER_DISCONNECTED, "peer2", null);
    expect(onPeerDisconnected).toHaveBeenCalledWith("peer2");
  });

  it("coerces ArrayBuffer raw payloads before decoding", async () => {
    const node = new FakeMistNode("n1");
    const onMessage = vi.fn();
    const network = new Network({ createNode: () => node, nodeId: "n1", callbacks: { onMessage } });
    await network.join("room1");

    const bytes = encode({ v: 1, type: "consumer_hello" });
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    node.emit(EVENT_RAW, "peer1", buffer);
    expect(onMessage).toHaveBeenCalledWith("peer1", { v: 1, type: "consumer_hello" }, "peer1");
  });

  it("silently drops raw payloads that fail to decode", async () => {
    const node = new FakeMistNode("n1");
    const onMessage = vi.fn();
    const network = new Network({ createNode: () => node, nodeId: "n1", callbacks: { onMessage } });
    await network.join("room1");

    node.emit(EVENT_RAW, "peer1", new Uint8Array([0xff, 0xfe, 0x00]));
    node.emit(EVENT_RAW, "peer1", new TextEncoder().encode('{"v":1,"type":"evil"}'));
    node.emit(EVENT_RAW, "peer1", 42);
    node.emit(EVENT_RAW, "peer1", null);
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("send() encodes via the protocol and always uses DELIVERY_RELIABLE", async () => {
    const node = new FakeMistNode("n1");
    const network = new Network({ createNode: () => node, nodeId: "n1" });
    await network.join("room1");

    const msg: ProtocolMessage = { v: 1, type: "llm_error", id: "x", message: "boom" };
    network.send("peer1", msg);
    network.send(null, { v: 1, type: "provider_hello" });

    expect(node.sentMessages()).toEqual([
      { toId: "peer1", msg, delivery: DELIVERY_RELIABLE },
      { toId: null, msg: { v: 1, type: "provider_hello" }, delivery: DELIVERY_RELIABLE },
    ]);
  });

  it("send() is a no-op before join / after leave", () => {
    const node = new FakeMistNode("n1");
    const network = new Network({ createNode: () => node, nodeId: "n1" });
    network.send("peer1", { v: 1, type: "provider_hello" });
    expect(node.sent).toHaveLength(0);
  });

  it("leaves immediately when destroyed mid-init and never joins the room", async () => {
    const node = new SlowInitFakeMistNode("n1");
    const network = new Network({ createNode: () => node, nodeId: "n1" });
    const joinPromise = network.join("room1");

    network.destroy();
    node.releaseInit();
    await joinPromise;

    expect(node.leaveCount).toBe(1);
    expect(node.joinedRooms).toEqual([]);
    expect(network.currentRoomId).toBeNull();
  });

  it("ignores events from a node that has been replaced or destroyed", async () => {
    const node = new FakeMistNode("n1");
    const onMessage = vi.fn();
    const network = new Network({ createNode: () => node, nodeId: "n1", callbacks: { onMessage } });
    await network.join("room1");
    network.destroy();

    node.emit(EVENT_RAW, "peer1", encode({ v: 1, type: "provider_hello" }));
    expect(onMessage).not.toHaveBeenCalled();
  });
});

describe("Network DID transport", () => {
  const decodeRaw = (payload: Uint8Array) => JSON.parse(new TextDecoder().decode(payload));
  const grantText = (grant: GrantV1) => new TextDecoder().decode(encodeGrant(grant));
  const grantMessage = (...grants: GrantV1[]) => encodeGrantMessage(grants.map(grantText));

  it("derives the node id before transport creation and sends the initial signed hello", async () => {
    const identity = await createDidIdentity();
    const expected = await nodeIdForDid(identity.did);
    const createNode = vi.fn((id: string) => new FakeMistNode(id));
    const network = new Network({ createNode, peerAuth: { identity } });
    try {
      expect(await network.resolveId()).toBe(expected);
      await network.join("room");
      expect(createNode).toHaveBeenCalledWith(expected);
      expect(network.id).toBe(expected);
      const node = createNode.mock.results[0].value;
      expect(node.sent).toHaveLength(1);
      const { toId, payload, delivery, roomId } = node.sent[0];
      expect({ toId, delivery, roomId }).toEqual({ toId: null, delivery: DELIVERY_RELIABLE, roomId: "room" });
      expect(await verifyDidHello(payload, { room: "room", fromNode: expected, now: Date.now() })).toBe(true);
    } finally { network.destroy(); }
  });

  it("rejects an inconsistent explicit nodeId without initializing the transport", async () => {
    const identity = await createDidIdentity();
    const createNode = vi.fn((id: string) => new FakeMistNode(id));
    const network = new Network({ createNode, nodeId: "legacy-id", peerAuth: { identity } });
    await expect(network.join("room")).rejects.toThrow("DID-derived");
    expect(createNode).not.toHaveBeenCalled();
    network.destroy();
  });

  it("follows a replaced DID only in a new network, which does not take over the old DID's node id or grants", async () => {
    const [before, after, friend] = await Promise.all([createDidIdentity(), createDidIdentity(), createDidIdentity()]);
    const grant = await issueGrant(friend, { aud: before.did, rel: "guest", use: "ai", act: ["infer"] });
    const createNode = vi.fn((id: string) => new FakeMistNode(id));
    const peerAuth = { identity: before };
    const open = new Network({ createNode, peerAuth });
    const onError = vi.fn();
    const reloaded = new Network({ createNode, peerAuth: { identity: after, grants: [grant], onError } });
    try {
      await open.join("room");
      peerAuth.identity = after;
      await expect(open.join("room")).rejects.toThrow("cannot change");
      expect(createNode).toHaveBeenCalledTimes(1);

      await reloaded.join("room");
      const expected = await nodeIdForDid(after.did);
      expect(reloaded.id).toBe(expected);
      expect(expected).not.toBe(await nodeIdForDid(before.did));
      const node: FakeMistNode = createNode.mock.results[1].value;
      expect(node.nodeId).toBe(expected);
      expect(node.sent.length).toBeGreaterThan(0);
      for (const { payload } of node.sent) expect(new TextDecoder().decode(payload)).not.toContain(before.did);
      expect(reloaded.trustedRoots).toEqual([after.did]);
      expect(onError).toHaveBeenCalledTimes(1);
    } finally { open.destroy(); reloaded.destroy(); }
  });

  it("consumes authentication messages and preserves ordered legacy protocol callbacks", async () => {
    const [provider, holder] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const holderNode = await nodeIdForDid(holder.did);
    const grant = await issueGrant(provider, { aud: holder.did, rel: "guest", use: "ai", act: ["infer"] });
    const onVerifiedChange = vi.fn();
    const onGrantPresented = vi.fn();
    let network!: Network;
    const observed: unknown[] = [];
    let sender!: MessageSender;
    const onMessage = vi.fn((_peer: string, _msg: unknown, from: MessageSender) => {
      sender = from;
      observed.push({ did: isAuthenticatedPeer(from) && from.did, grants: network.presentedGrants(from).map(({ raw }) => raw) });
    });
    const node = new FakeMistNode(await nodeIdForDid(provider.did));
    network = new Network({ createNode: () => node, peerAuth: { identity: provider, onVerifiedChange, onGrantPresented }, callbacks: { onMessage } });
    try {
      await network.join("room");
      const peer = await SessionPeer.create(holder, node);
      await peer.hello();
      await Promise.all([peer.open("ai"), peer.open("capability")]);
      await peer.send("capability", grantMessage(grant));
      await peer.send("ai", { v: 1, type: "consumer_hello" });
      await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
      expect(observed).toEqual([{ did: holder.did, grants: [grantText(grant)] }]);
      expect(onVerifiedChange).toHaveBeenCalledWith(expect.objectContaining({ node: holderNode, did: holder.did, reason: "verified" }));
      expect(onGrantPresented).toHaveBeenCalledWith(holderNode, grant);
      expect(network.verifiedDid(holderNode)).toBe(holder.did);
      expect(await network.peerGrants(sender, { use: "ai", act: "infer", res: "*" })).toMatchObject([{ person: holder.did, authority: provider.did }]);
      expect(await network.peerGrants(sender, { use: "escrow", act: "read", res: "*" })).toEqual([]);
      expect(await network.peerGrants(holderNode, { use: "ai", act: "infer", res: "*" })).toEqual([]);
      node.emit(EVENT_PEER_DISCONNECTED, holderNode, null, "room");
      expect(network.verifiedDid(holderNode)).toBeUndefined();
      expect(network.presentedGrants(holderNode)).toEqual([]);
      expect(onVerifiedChange).toHaveBeenLastCalledWith(expect.objectContaining({ reason: "disconnected", did: undefined }));
    } finally { network.destroy(); }
  });

  it("accepts delivered grants from the issuer's session and presents them back", async () => {
    const [issuer, holder] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const issuerNode = await nodeIdForDid(issuer.did);
    const node = new FakeMistNode(await nodeIdForDid(holder.did));
    const grant = await issueGrant(issuer, { aud: holder.did, rel: "guest", use: "ai", act: ["infer"] });
    const onGrantDelivered = vi.fn();
    const onGrantsSent = vi.fn();
    const network = new Network({ createNode: () => node, peerAuth: { identity: holder, onGrantDelivered, onGrantsSent } });
    try {
      await network.join("room");
      const peer = await SessionPeer.create(issuer, node);
      await peer.hello();
      // Plain text proves nothing about the sender.
      node.emit(EVENT_RAW, issuerNode, grantMessage(grant), "room");
      await vi.waitFor(() => expect(network.helloDid(issuerNode)).toBe(issuer.did));
      await peer.open("capability");
      expect(network.heldGrants).toEqual([]);
      await peer.send("capability", grantMessage(grant));
      await vi.waitFor(() => expect(onGrantsSent).toHaveBeenCalledWith(issuerNode, [grant]));
      expect(onGrantDelivered).toHaveBeenCalledWith(grant);
      expect(network.heldGrants).toEqual([grant]);
      await vi.waitFor(() => expect(peer.messages("capability")).toEqual([{ t: "mist-auth", v: 1, type: "grant", grants: [grantText(grant)] }]));
      expect(node.sent.every(s => isSessionFrame(s.payload) || decodeRaw(s.payload).t === "mistl-did-hello-v1")).toBe(true);
    } finally { network.destroy(); }
  });

  it("refuses a grant that was revoked here or by its issuer, and everything passed on from it", async () => {
    const [issuer, holder, friend] = await Promise.all([createDidIdentity(), createDidIdentity(), createDidIdentity()]);
    const node = new FakeMistNode(await nodeIdForDid(issuer.did));
    const par = await issueGrant(issuer, { aud: holder.did, rel: "guest", use: "ai", act: ["infer"] });
    const grant = await issueGrant(holder, { aud: friend.did, rel: "guest", use: "ai", act: ["infer"], par });
    let local = false, state: GrantIssuerState | undefined;
    const network = new Network({ createNode: () => node, peerAuth: {
      identity: issuer, isRevoked: ({ id }) => local && id === par.id, state: did => did === issuer.did ? state : undefined,
    } });
    try {
      await network.join("room");
      const peer = await SessionPeer.create(friend, node);
      await peer.send("capability", grantMessage(grant));
      await vi.waitFor(() => expect(network.presentedGrants(peer.node)).toHaveLength(1));
      const people = async () => (await network.peerGrants(network.sessionPeer(peer.node)!, { use: "ai", act: "infer", res: "*" })).map(({ person }) => person);
      expect(await people()).toEqual([friend.did]);
      local = true;
      expect(await people()).toEqual([]);
      local = false;
      const known = { records: [], conflict: false, revokedDevices: new Map(), revokedGrants: new Map(), retiredAt: null };
      state = { ...known, revokedGrants: new Map([[par.id, Date.now()]]) };
      expect(await people()).toEqual([]);
      state = { ...known, retiredAt: Date.now() };
      expect(await people()).toEqual([]);
      state = known;
      expect(await people()).toEqual([friend.did]);
    } finally { network.destroy(); }
  });

  it("keeps anonymous peers compatible and ignores events from other rooms", async () => {
    const identity = await createDidIdentity();
    const node = new FakeMistNode(await nodeIdForDid(identity.did));
    const onMessage = vi.fn();
    const network = new Network({ createNode: () => node, peerAuth: { identity }, callbacks: { onMessage } });
    try {
      await network.join("room");
      node.emit(EVENT_RAW, "legacy-peer", encode({ v: 1, type: "consumer_hello" }), "other");
      node.emit(EVENT_RAW, "legacy-peer", encode({ v: 1, type: "consumer_hello" }), "room");
      expect(onMessage).toHaveBeenCalledTimes(1);
      expect(network.verifiedDid("legacy-peer")).toBeUndefined();
    } finally { network.destroy(); }
  });
});

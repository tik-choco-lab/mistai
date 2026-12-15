import { describe, expect, it, vi } from "vitest";
import { createSharedNodeScope, sharedNodeScopeId } from "../shared-node.js";
import { FakeMistNode } from "./fake-node.js";
import { Network, EVENT_RAW, DELIVERY_RELIABLE, type MistNodeLike } from "../node.js";
import { encode } from "../protocol.js";
import { createDidIdentity } from "../identity/didKey.js";
import { nodeIdForDid } from "../identity/mistl-sign.js";
import { isDidHelloWire, PeerAuthSession } from "../identity/peer-auth.js";

describe("createSharedNodeScope", () => {
  it("multiplexes every handle in a scope onto one real node (first nodeId wins)", async () => {
    const realNodes: FakeMistNode[] = [];
    const createNode = createSharedNodeScope((nodeId) => {
      const node = new FakeMistNode(nodeId);
      realNodes.push(node);
      return node;
    });

    const handleA = createNode("id-a");
    await handleA.init();
    const handleB = createNode("id-b"); // divergent id — ignored; scope stays on id-a's real node
    await handleB.init();

    expect(realNodes).toHaveLength(1);
    expect(realNodes[0].nodeId).toBe("id-a");
  });

  it("fans out events to every live handle, filtered by the rooms each handle joined", async () => {
    const realNodes: FakeMistNode[] = [];
    const createNode = createSharedNodeScope((nodeId) => {
      const node = new FakeMistNode(nodeId);
      realNodes.push(node);
      return node;
    });

    const consumerHandle = createNode("shared-id");
    const providerHandle = createNode("shared-id");
    await consumerHandle.init();
    await providerHandle.init();

    consumerHandle.joinRoom("roomA");
    providerHandle.joinRoom("roomB");

    const consumerEvents: unknown[] = [];
    const providerEvents: unknown[] = [];
    consumerHandle.onEvent((eventType, fromId, payload) => consumerEvents.push({ eventType, fromId, payload }));
    providerHandle.onEvent((eventType, fromId, payload) => providerEvents.push({ eventType, fromId, payload }));

    const realNode = realNodes[0];
    // Dispatch an event tagged with roomA — only the consumer handle joined it.
    realNode.emit(0, "peer1", "hello-a", "roomA");
    expect(consumerEvents).toEqual([{ eventType: 0, fromId: "peer1", payload: "hello-a" }]);
    expect(providerEvents).toEqual([]);

    // Dispatch an event tagged with roomB — only the provider handle joined it.
    realNode.emit(0, "peer2", "hello-b", "roomB");
    expect(consumerEvents).toEqual([{ eventType: 0, fromId: "peer1", payload: "hello-a" }]);
    expect(providerEvents).toEqual([{ eventType: 0, fromId: "peer2", payload: "hello-b" }]);

    // An event with no roomId at all is defensively delivered to every handle.
    realNode.emit(5, "peer3", null, undefined);
    expect(consumerEvents).toHaveLength(2);
    expect(providerEvents).toHaveLength(2);
  });

  it("reference-counts rooms across handles: leaving one handle's room doesn't evict a room-mate", async () => {
    const realNodes: FakeMistNode[] = [];
    const createNode = createSharedNodeScope((nodeId) => {
      const node = new FakeMistNode(nodeId);
      realNodes.push(node);
      return node;
    });

    const consumerHandle = createNode("shared-id");
    const providerHandle = createNode("shared-id");
    await consumerHandle.init();
    await providerHandle.init();

    consumerHandle.joinRoom("room1");
    providerHandle.joinRoom("room1"); // same room, two handles

    const realNode = realNodes[0];
    expect(realNode.joinedRooms).toEqual(["room1"]);

    // Consumer leaves the shared room — refcount drops from 2 to 1, so the
    // real node must NOT actually leave the room (provider still needs it).
    consumerHandle.leaveRoom("room1");
    expect(realNode.leaveCount).toBe(0);

    // Provider now leaves too — refcount hits 0, so the real per-room leave fires.
    providerHandle.leaveRoom("room1");
    expect(realNode.leaveCount).toBe(1);
  });

  it("leaveRoom(roomId) drops only that one room; the handle keeps receiving events for its other rooms", async () => {
    const realNodes: FakeMistNode[] = [];
    const createNode = createSharedNodeScope((nodeId) => {
      const node = new FakeMistNode(nodeId);
      realNodes.push(node);
      return node;
    });

    const handle = createNode("shared-id");
    await handle.init();
    handle.joinRoom("roomA");
    handle.joinRoom("roomB");

    const events: unknown[] = [];
    handle.onEvent((eventType, fromId, payload) => events.push({ eventType, fromId, payload }));

    handle.leaveRoom("roomA");
    expect(realNodes[0].leaveCount).toBe(1);

    const realNode = realNodes[0];
    realNode.emit(0, "peer1", "still-in-b", "roomB");
    expect(events).toEqual([{ eventType: 0, fromId: "peer1", payload: "still-in-b" }]);

    realNode.emit(0, "peer1", "no-longer-in-a", "roomA");
    expect(events).toHaveLength(1); // unchanged — roomA event doesn't reach this handle anymore
  });

  it("argless leaveRoom() releases every room the handle joined, matching the pre-widening MistNodeLike shape", async () => {
    const realNodes: FakeMistNode[] = [];
    const createNode = createSharedNodeScope((nodeId) => {
      const node = new FakeMistNode(nodeId);
      realNodes.push(node);
      return node;
    });

    const handle = createNode("shared-id");
    await handle.init();
    handle.joinRoom("roomA");
    handle.joinRoom("roomB");

    handle.leaveRoom(); // no roomId — leaves both
    expect(realNodes[0].leaveCount).toBe(2);

    const events: unknown[] = [];
    handle.onEvent((eventType, fromId, payload) => events.push({ eventType, fromId, payload }));
    realNodes[0].emit(0, "peer1", "late", "roomA");
    expect(events).toEqual([]); // handle removed itself from the live set
  });

  it("never calls the real node's argless leaveRoom(), even when a room's refcount hits zero", async () => {
    let leaveCalls: Array<string | undefined> = [];
    class TrackingFakeMistNode extends FakeMistNode {
      override leaveRoom(roomId?: string): void {
        leaveCalls.push(roomId);
        super.leaveRoom(roomId);
      }
    }
    const createNode = createSharedNodeScope((nodeId) => new TrackingFakeMistNode(nodeId));
    const handle = createNode("shared-id");
    await handle.init();
    handle.joinRoom("room1");
    handle.leaveRoom("room1");
    handle.joinRoom("room2");
    handle.leaveRoom(); // argless on the HANDLE — must still pass an explicit roomId to the real node

    expect(leaveCalls).toEqual(["room1", "room2"]);
    expect(leaveCalls.every((id) => id !== undefined)).toBe(true);
  });

  it("keeps two independently created scopes fully isolated from each other", async () => {
    const realNodesX: FakeMistNode[] = [];
    const realNodesY: FakeMistNode[] = [];
    const createNodeX = createSharedNodeScope((nodeId) => {
      const node = new FakeMistNode(nodeId);
      realNodesX.push(node);
      return node;
    });
    const createNodeY = createSharedNodeScope((nodeId) => {
      const node = new FakeMistNode(nodeId);
      realNodesY.push(node);
      return node;
    });

    await createNodeX("id-x").init();
    await createNodeY("id-y").init();

    expect(realNodesX).toHaveLength(1);
    expect(realNodesY).toHaveLength(1);
    expect(realNodesX[0]).not.toBe(realNodesY[0]);
  });

  it("rejects a DID network on an already initialized incompatible scope", async () => {
    const real = new FakeMistNode("legacy-id");
    const factory = createSharedNodeScope(() => real);
    const legacy = factory("legacy-id");
    await legacy.init();
    await legacy.joinRoom("legacy-room");
    const identity = await createDidIdentity();
    const network = new Network({ createNode: factory, peerAuth: { identity } });
    try {
      await expect(network.join("auth-room")).rejects.toThrow("DID-derived");
      expect(sharedNodeScopeId(factory)).toBe("legacy-id");
      expect(real.joinedRooms).toEqual(["legacy-room"]);
      expect(real.sent).toHaveLength(0);
    } finally { network.destroy(); legacy.leaveRoom(); }
  });

  it("shares the DID-derived id for matching identities across rooms", async () => {
    const identity = await createDidIdentity();
    const id = await nodeIdForDid(identity.did);
    const realNodes: FakeMistNode[] = [];
    const factory = createSharedNodeScope(nodeId => {
      const node = new FakeMistNode(nodeId);
      realNodes.push(node);
      return node;
    });
    const a = new Network({ createNode: factory, peerAuth: { identity } });
    const b = new Network({ createNode: factory, peerAuth: { identity } });
    try {
      await Promise.all([a.join("a"), b.join("b")]);
      expect(realNodes).toHaveLength(1);
      expect(sharedNodeScopeId(factory)).toBe(id);
      expect(realNodes[0].sent.map(s => s.roomId).sort()).toEqual(["a", "b"]);
      a.destroy();
      expect(realNodes[0].leftRooms).toEqual(["a"]);
    } finally { a.destroy(); b.destroy(); }
  });

  it("sends automatic DID handshake traffic once per shared node and room, handing over on leave", async () => {
    const identity = await createDidIdentity();
    const node = new FakeMistNode(await nodeIdForDid(identity.did));
    const factory = createSharedNodeScope(() => node);
    const send = vi.spyOn(node, "sendMessage");
    const consumer = new Network({ createNode: factory, peerAuth: { identity } });
    const provider = new Network({ createNode: factory, peerAuth: { identity } });
    try {
      await consumer.join("room");
      expect(send).toHaveBeenCalledExactlyOnceWith(null, expect.any(Uint8Array), DELIVERY_RELIABLE, "room");
      expect(isDidHelloWire(send.mock.calls[0][1])).toBe(true);
      await provider.join("room");
      expect(send).toHaveBeenCalledTimes(1);

      const handoff = new Promise<Uint8Array>(resolve => {
        send.mockImplementationOnce((_peer, payload) => resolve(payload));
      });
      consumer.destroy();
      expect(isDidHelloWire(await handoff)).toBe(true);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenLastCalledWith(null, expect.any(Uint8Array), DELIVERY_RELIABLE, "room");
      expect(node.leftRooms).toEqual([]);
    } finally { consumer.destroy(); provider.destroy(); }
  });

  it("announces only once when the first DID sender leaves before the shared room is ready", async () => {
    const identity = await createDidIdentity();
    let finishJoin!: () => void;
    const roomReady = new Promise<void>(resolve => { finishJoin = resolve; });
    class PendingRoomNode extends FakeMistNode {
      async joinRoomAsync(roomId: string): Promise<void> {
        super.joinRoom(roomId);
        await roomReady;
      }
    }
    const node = new PendingRoomNode(await nodeIdForDid(identity.did));
    const factory = createSharedNodeScope(() => node);
    const consumer = new Network({ createNode: factory, peerAuth: { identity } });
    const provider = new Network({ createNode: factory, peerAuth: { identity } });
    const tick = vi.spyOn(PeerAuthSession.prototype, "tick");
    try {
      const consumerJoin = consumer.join("room");
      await vi.waitFor(() => expect(node.joinedRooms).toEqual(["room"]));
      const providerJoin = provider.join("room");
      await vi.waitFor(() => expect(provider.currentRoomId).toBe("room"));

      consumer.destroy();
      finishJoin();
      await Promise.all([consumerJoin, providerJoin]);
      await Promise.all(tick.mock.results.map(result => result.value));

      expect(node.sent.filter(message => isDidHelloWire(message.payload))).toHaveLength(1);
      expect(node.leftRooms).toEqual([]);
    } finally {
      consumer.destroy();
      provider.destroy();
      finishJoin();
      tick.mockRestore();
    }
  });

  it("enforces the required id at init even if another handle initializes first", async () => {
    const factory = createSharedNodeScope(id => new FakeMistNode(id));
    const strict = factory("did-derived-id");
    strict.requireNodeId?.("did-derived-id");
    await factory("legacy-id").init();
    await expect(strict.init()).rejects.toThrow("DID-derived");
  });

  it("forwards the required id to a nested scope and rejects an incompatible inner identity", async () => {
    const real = new FakeMistNode("legacy-id");
    const inner = createSharedNodeScope(() => real);
    const legacy = inner("legacy-id");
    await legacy.init();
    await legacy.joinRoom("legacy-room");
    const outer = createSharedNodeScope(id => inner(id));
    const identity = await createDidIdentity();
    const network = new Network({ createNode: outer, peerAuth: { identity } });
    try {
      await expect(network.join("auth-room")).rejects.toThrow("DID-derived");
      expect(sharedNodeScopeId(inner)).toBe("legacy-id");
      expect(real.joinedRooms).toEqual(["legacy-room"]);
      expect(real.sent).toHaveLength(0);
      // The legacy handle is unaffected.
      legacy.sendMessage("peer", new Uint8Array([1]), DELIVERY_RELIABLE, "legacy-room");
      expect(real.sent).toHaveLength(1);
    } finally { network.destroy(); legacy.leaveRoom(); }
  });

  it("checks the nested identity when the underlying node was created by a non-strict handle", async () => {
    const real = new FakeMistNode("legacy-id");
    const inner = createSharedNodeScope(() => real);
    await inner("legacy-id").init();
    const outer = createSharedNodeScope(id => inner(id));
    const early = outer("did-id"), late = outer("did-id");
    early.requireNodeId?.("did-id"); // before the underlying node exists
    const relaxed = outer("did-id");
    await relaxed.init(); // shares the legacy wire identity
    expect(() => late.requireNodeId?.("did-id")).toThrow("DID-derived");
    await expect(early.init()).rejects.toThrow("DID-derived");
    await relaxed.joinRoom("room");
    relaxed.sendMessage(null, new Uint8Array([1]), DELIVERY_RELIABLE, "room");
    expect(real.sent.map(s => s.roomId)).toEqual(["room"]);
    relaxed.leaveRoom();
  });

  it("succeeds through nested scopes when the ids match", async () => {
    const identity = await createDidIdentity();
    const id = await nodeIdForDid(identity.did);
    const real = new FakeMistNode(id);
    const inner = createSharedNodeScope(() => real);
    const outer = createSharedNodeScope(nodeId => inner(nodeId));
    const network = new Network({ createNode: outer, peerAuth: { identity } });
    try {
      await network.join("room");
      expect(sharedNodeScopeId(inner)).toBe(id);
      expect(sharedNodeScopeId(outer)).toBe(id);
      expect(real.joinedRooms).toEqual(["room"]);
    } finally { network.destroy(); }
  });

  it("works over a page-shared adapter: one real node, isolated rooms, leave after the last holder", async () => {
    // Imitates mistseed's createSharedMistaiNode: ignores the requested id, keeps one
    // page-wide node and reference-counts rooms across handles.
    const real = new FakeMistNode("page-id");
    const pageNode = createSharedNodeScope(() => real);
    const adapter = vi.fn((_requested: string): MistNodeLike => {
      const handle = pageNode("page-id");
      let lastRoom: string | undefined;
      return {
        init: () => handle.init(),
        onEvent: handler => handle.onEvent(handler),
        joinRoom: room => { lastRoom = room; void handle.joinRoom(room); },
        leaveRoom: room => handle.leaveRoom(room),
        sendMessage: (to, payload, delivery, room = lastRoom) => handle.sendMessage(to, payload, delivery, room),
      };
    });
    const scoped = createSharedNodeScope(adapter);
    const received: string[] = [];
    const open = (createNode: (id: string) => MistNodeLike, name: string) => new Network({
      createNode, nodeId: "app-id", callbacks: { onMessage: () => { received.push(name); } },
    });
    const direct = open(adapter, "direct"), viaScope = open(scoped, "scope"), third = open(scoped, "third");
    try {
      await direct.join("a");
      await viaScope.join("b");
      await third.join("a");
      expect(adapter).toHaveBeenCalledTimes(2); // the direct Network and the scope
      expect(real.joinedRooms).toEqual(["a", "b"]);

      real.emit(EVENT_RAW, "peer", encode({ v: 1, type: "consumer_hello" }), "b");
      expect(received).toEqual(["scope"]);
      received.length = 0;
      real.emit(EVENT_RAW, "peer", encode({ v: 1, type: "consumer_hello" }), "a");
      expect(received.sort()).toEqual(["direct", "third"]);

      direct.destroy();
      expect(real.leftRooms).toEqual([]);
      third.destroy();
      expect(real.leftRooms).toEqual(["a"]);
      viaScope.destroy();
      expect(real.leftRooms).toEqual(["a", "b"]);
    } finally { direct.destroy(); viaScope.destroy(); third.destroy(); }
  });

  it("preserves room tags and sends only to the requested joined room", async () => {
    const real = new FakeMistNode("id");
    const handle = createSharedNodeScope(() => real)("id");
    await handle.init();
    await handle.joinRoom("a");
    await handle.joinRoom("b");
    const events: string[] = [];
    handle.onEvent((_event, _peer, _payload, room) => { if (room) events.push(room); });
    real.emit(EVENT_RAW, "peer", "hello", "b");
    expect(events).toEqual(["b"]);
    const payload = new Uint8Array([1, 2]);
    handle.sendMessage("peer", payload, DELIVERY_RELIABLE, "a");
    handle.sendMessage("peer", payload, DELIVERY_RELIABLE, "unjoined");
    expect(real.sent).toEqual([{ toId: "peer", payload, delivery: DELIVERY_RELIABLE, roomId: "a" }]);
    handle.leaveRoom();
  });
});

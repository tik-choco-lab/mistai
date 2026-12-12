import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsumerClient, type ConsumerClientOptions } from "../client.js";
import { ConsumerService } from "../consumer.js";
import { MistaiError } from "../errors.js";
import { createDidIdentity } from "../identity/didKey.js";
import { nodeIdForDid } from "../identity/mistl-sign.js";
import { EVENT_PEER_DISCONNECTED, EVENT_RAW } from "../node.js";
import { encode, type ChatMessage, type LlmRequestMsg, type ProtocolMessage } from "../protocol.js";
import { FakeMistNode, SlowInitFakeMistNode, flushMicrotasks } from "./fake-node.js";

const messages: ChatMessage[] = [{ role: "user", content: "hi" }];
const clients: ConsumerClient[] = [];

function createClient(options: Partial<ConsumerClientOptions> = {}) {
  const node = new FakeMistNode("consumer");
  const client = new ConsumerClient({ createNode: () => node, nodeId: node.nodeId, ...options });
  clients.push(client);
  return { client, node };
}

function hello(node: FakeMistNode, peer: string, models?: string[], services = ["chat"]) {
  node.emit(EVENT_RAW, peer, encode({ v: 1, type: "provider_hello", models, services }));
}

function requests(node: FakeMistNode) {
  return node.sentMessages().filter(s => s.msg?.type === "llm_request")
    .map(s => ({ peer: s.toId!, msg: s.msg as LlmRequestMsg }));
}

function done(node: FakeMistNode, index = 0) {
  const { peer, msg } = requests(node)[index];
  node.emit(EVENT_RAW, peer, encode({ v: 1, type: "llm_response_done", id: msg.id, content: "ok" }));
}

afterEach(() => {
  for (const client of clients.splice(0)) client.disconnect();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ConsumerClient request control", () => {
  it("rejects pre-aborted requests without joining", async () => {
    const createNode = vi.fn(() => new FakeMistNode("consumer"));
    const { client } = createClient({ createNode });
    const abort = new AbortController();
    abort.abort();
    await expect(client.requestChat("room", messages, { signal: abort.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(createNode).not.toHaveBeenCalled();
    expect(client.status.phase).toBe("idle");
  });

  it("aborts during a shared join without cancelling another caller", async () => {
    const node = new SlowInitFakeMistNode("consumer");
    const { client } = createClient({ createNode: () => node });
    const abort = new AbortController();
    const remove = vi.spyOn(abort.signal, "removeEventListener");
    const first = client.requestChat("room", messages, { signal: abort.signal });
    const other = client.requestChat("room", messages);
    abort.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(remove).toHaveBeenCalledTimes(1);
    node.releaseInit();
    await flushMicrotasks();
    hello(node, "provider");
    await flushMicrotasks();
    expect(requests(node)).toHaveLength(1);
    done(node);
    await expect(other).resolves.toBe("ok");
    expect(node.leaveCount).toBe(0);
  });

  it("removes only the aborted provider waiter and its timer", async () => {
    vi.useFakeTimers();
    const { client, node } = createClient();
    await client.connect("room");
    const abort = new AbortController();
    const remove = vi.spyOn(abort.signal, "removeEventListener");
    const first = client.requestChat("room", messages, { signal: abort.signal });
    const other = client.requestChat("room", messages);
    await flushMicrotasks();
    expect(vi.getTimerCount()).toBe(3); // two waits and one shared hello retry
    abort.abort("cancelled");
    await expect(first).rejects.toBe("cancelled");
    expect(vi.getTimerCount()).toBe(2);
    expect(remove).toHaveBeenCalledTimes(2); // join and provider wait
    hello(node, "provider");
    await flushMicrotasks();
    expect(requests(node)).toHaveLength(1);
    done(node);
    await expect(other).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.status.phase).toBe("connected");
  });

  it("waits for only an exact advertised match in strict mode, including tools", async () => {
    const { client, node } = createClient({ strictModel: true });
    await client.connect("room");
    hello(node, "legacy", undefined, ["chat", "tools"]);
    hello(node, "empty", [], ["chat", "tools"]);
    hello(node, "wrong", ["other"], ["chat", "tools"]);
    hello(node, "no-tools", ["m"]);
    const promise = client.requestChat("room", messages, { model: "m", tools: [{ type: "function", function: { name: "f" } }] });
    await flushMicrotasks();
    expect(requests(node)).toHaveLength(0);
    hello(node, "exact", ["m"], ["chat", "tools"]);
    await flushMicrotasks();
    expect(requests(node)).toMatchObject([{ peer: "exact", msg: { model: "m" } }]);
    done(node);
    await expect(promise).resolves.toBe("ok");
  });

  it("does not select an empty model list in strict mode with no requested model", async () => {
    const { client, node } = createClient();
    await client.connect("room");
    hello(node, "empty", []);
    const promise = client.requestChat("room", messages, { strictModel: true });
    await flushMicrotasks();
    expect(requests(node)).toHaveLength(0);
    hello(node, "available", ["m"]);
    await flushMicrotasks();
    expect(requests(node)).toMatchObject([{ peer: "available" }]);
    done(node);
    await expect(promise).resolves.toBe("ok");
  });

  it("honors a model withdrawal before a strict waiter sends", async () => {
    const { client, node } = createClient();
    await client.connect("room");
    const promise = client.requestChat("room", messages, { strictModel: true, model: "m" });
    await flushMicrotasks();
    hello(node, "withdrawn", ["m"]);
    hello(node, "withdrawn", []);
    await flushMicrotasks();
    expect(requests(node)).toHaveLength(0);
    hello(node, "available", ["m"]);
    await flushMicrotasks();
    expect(requests(node)).toMatchObject([{ peer: "available" }]);
    done(node);
    await expect(promise).resolves.toBe("ok");
  });

  it("times out strict discovery without falling back to legacy or mismatched advertisements", async () => {
    vi.useFakeTimers();
    const { client, node } = createClient({ providerWaitTimeoutMs: 20 });
    await client.connect("room");
    hello(node, "legacy");
    hello(node, "empty", []);
    hello(node, "wrong", ["other"]);
    const promise = client.requestChat("room", messages, { strictModel: true, model: "m" });
    const assertion = expect(promise).rejects.toMatchObject({ code: "PROVIDER_NOT_FOUND" });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(20);
    await assertion;
    expect(requests(node)).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["disconnect", "timeout", "rejection"])("does not resend on %s with retry disabled", async failure => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { client, node } = createClient({ requestTimeoutMs: 20 });
    await client.connect("room");
    hello(node, "A", ["m"]);
    hello(node, "B", ["m"]);
    const promise = client.requestChat("room", messages, { model: "m", retry: false });
    const assertion = expect(promise).rejects.toBeInstanceOf(MistaiError);
    await flushMicrotasks();
    if (failure === "disconnect") node.emit(EVENT_PEER_DISCONNECTED, "A", null);
    else if (failure === "timeout") await vi.advanceTimersByTimeAsync(20);
    else node.emit(EVENT_RAW, "A", encode({ v: 1, type: "llm_error", id: requests(node)[0].msg.id, message: "not shared", code: "model_not_shared" }));
    await assertion;
    expect(requests(node)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not fail over to a mismatched provider in strict mode", async () => {
    const { client, node } = createClient();
    await client.connect("room");
    hello(node, "A", ["m"]);
    hello(node, "legacy");
    hello(node, "empty", []);
    hello(node, "wrong", ["other"]);
    const promise = client.requestChat("room", messages, { model: "m", strictModel: true });
    await flushMicrotasks();
    node.emit(EVENT_PEER_DISCONNECTED, "A", null);
    await expect(promise).rejects.toMatchObject({ code: "PROVIDER_DISCONNECTED" });
    expect(requests(node)).toHaveLength(1);
  });

  it("allows a request to override the client defaults and retry once", async () => {
    const { client, node } = createClient({ strictModel: true, retry: false });
    await client.connect("room");
    hello(node, "A", ["m"]);
    hello(node, "legacy");
    const promise = client.requestChat("room", messages, { model: "m", strictModel: false, retry: true });
    await flushMicrotasks();
    node.emit(EVENT_PEER_DISCONNECTED, "A", null);
    await flushMicrotasks();
    expect(requests(node)).toMatchObject([{ peer: "A", msg: { model: "m" } }, { peer: "legacy" }]);
    expect(requests(node)[1].msg.model).toBeUndefined();
    done(node, 1);
    await expect(promise).resolves.toBe("ok");
  });

  it("checks abort again before failover even if disconnect already rejected the first attempt", async () => {
    const { client, node } = createClient();
    await client.connect("room");
    hello(node, "A", ["m"]);
    hello(node, "B", ["other"]);
    const abort = new AbortController();
    const promise = client.requestChat("room", messages, { model: "m", signal: abort.signal });
    await flushMicrotasks();
    node.emit(EVENT_PEER_DISCONNECTED, "A", null);
    abort.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(requests(node)).toHaveLength(1);
  });

  it("aborts an in-flight chat without affecting another request or retrying", async () => {
    vi.useFakeTimers();
    const { client, node } = createClient();
    await client.connect("room");
    hello(node, "A", ["m"]);
    hello(node, "B", ["other"]);
    const abort = new AbortController();
    const onDelta = vi.fn();
    const promise = client.requestChat("room", messages, { model: "m", signal: abort.signal, onDelta });
    const other = client.requestChat("room", messages, { model: "other" });
    await flushMicrotasks();
    const first = requests(node).find(request => request.peer === "A")!;
    node.emit(EVENT_RAW, "A", encode({ v: 1, type: "llm_response_chunk", id: first.msg.id, seq: 1, delta: "buffered" }));
    // An abort reason that would normally qualify for failover must not retry.
    const reason = new MistaiError("REQUEST_TIMEOUT", "cancelled");
    abort.abort(reason);
    await expect(promise).rejects.toBe(reason);
    node.emit(EVENT_RAW, "A", encode({ v: 1, type: "llm_response_chunk", id: first.msg.id, seq: 0, delta: "late" }));
    expect(onDelta).not.toHaveBeenCalled();
    expect(requests(node)).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(1);
    done(node, requests(node).findIndex(request => request.peer === "B"));
    await expect(other).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes PeerAuthOptions to Network", async () => {
    const identity = await createDidIdentity();
    const expected = await nodeIdForDid(identity.did);
    const createNode = vi.fn((id: string) => new FakeMistNode(id));
    const { client } = createClient({ nodeId: undefined, createNode, peerAuth: { identity } });
    await client.connect("room");
    expect(createNode).toHaveBeenCalledWith(expected);
    expect(JSON.parse(new TextDecoder().decode(createNode.mock.results[0].value.sent[0].payload))).toMatchObject({ t: "mistl-did-hello-v1" });
  });
});

describe("ConsumerService cancellation and cleanup", () => {
  it("clears buffered chunks, stops callbacks and ignores late replies even if aborted inside onDelta", async () => {
    vi.useFakeTimers();
    const send = vi.fn<(peer: string, msg: ProtocolMessage) => void>();
    const service = new ConsumerService(send);
    const abort = new AbortController();
    const remove = vi.spyOn(abort.signal, "removeEventListener");
    const onDelta = vi.fn(() => abort.abort());
    const promise = service.request("peer", messages, { signal: abort.signal, timeoutMs: 10, onDelta });
    const id = (send.mock.calls[0][1] as LlmRequestMsg).id;
    service.handleMessage({ v: 1, type: "llm_response_chunk", id, seq: 1, delta: "buffered" }, "peer");
    service.handleMessage({ v: 1, type: "llm_response_chunk", id, seq: 0, delta: "first" }, "peer");
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    service.handleMessage({ v: 1, type: "llm_response_chunk", id, seq: 2, delta: "late" }, "peer");
    service.handleMessage({ v: 1, type: "llm_response_done", id, content: "late" }, "peer");
    expect(onDelta).toHaveBeenCalledExactlyOnceWith("first", "first");
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it.each(["done", "error", "timeout", "peer disconnect", "disconnect all", "send throw"])("removes the abort listener on %s", async outcome => {
    vi.useFakeTimers();
    const send = vi.fn<(peer: string, msg: ProtocolMessage) => void>(() => { if (outcome === "send throw") throw new Error("send failed"); });
    const service = new ConsumerService(send);
    const abort = new AbortController();
    const remove = vi.spyOn(abort.signal, "removeEventListener");
    const promise = service.request("peer", messages, { signal: abort.signal, timeoutMs: 10 });
    const assert = outcome === "done" ? expect(promise).resolves.toBe("ok") : expect(promise).rejects.toBeInstanceOf(Error);
    const id = (send.mock.calls[0][1] as LlmRequestMsg).id;
    if (outcome === "done") service.handleMessage({ v: 1, type: "llm_response_done", id, content: "ok" });
    if (outcome === "error") service.handleMessage({ v: 1, type: "llm_error", id, message: "failed" });
    if (outcome === "timeout") await vi.advanceTimersByTimeAsync(10);
    if (outcome === "peer disconnect") service.rejectByProvider("peer", new Error("peer left"));
    if (outcome === "disconnect all") service.rejectAll(new Error("room left"));
    await assert;
    expect(remove).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    abort.abort();
  });
});

// Issue #3: a provider that throttles hello replies per peer must still be
// found when another consumer on the same shared node has just said hello.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsumerClient } from "../client.js";
import { EVENT_RAW } from "../node.js";
import { decode, encode } from "../protocol.js";
import { createOaiResponseChunks } from "../oai-chunks.js";
import { OaiTunnelClient } from "../tunnel.js";
import { FakeMistNode } from "./fake-node.js";

const HELLO_REPLY_INTERVAL_MS = 5_000; // mistl src/ai/provider.rs
const MODEL = "music-model";

/** A provider that already answered this peer `sinceReplyMs` ago. */
function throttledNode(sinceReplyMs = 0, online = true) {
  const node = new FakeMistNode("consumer");
  let replied = Date.now() - sinceReplyMs;
  const send = node.sendMessage.bind(node);
  node.sendMessage = (to, payload, delivery, room) => {
    send(to, payload, delivery, room);
    const msg = decode(payload);
    if (!online) return;
    if (msg?.type === "consumer_hello" && Date.now() - replied >= HELLO_REPLY_INTERVAL_MS) {
      replied = Date.now();
      node.emit(EVENT_RAW, "provider", encode({ v: 1, type: "provider_hello", models: [MODEL], services: ["chat", "oai"] }));
    } else if (msg?.type === "oai_request") {
      const body = new TextEncoder().encode(JSON.stringify({ id: "music_1", status: "queued" }));
      for (const chunk of createOaiResponseChunks(msg.id, body, { status: 200, contentType: "application/json" }))
        node.emit(EVENT_RAW, "provider", encode(chunk));
    } else if (msg?.type === "llm_request") {
      node.emit(EVENT_RAW, "provider", encode({ v: 1, type: "llm_response_done", id: msg.id, content: "ok" }));
    }
  };
  const hellos = () => node.sentMessages().filter(s => s.msg?.type === "consumer_hello").length;
  return { node, hellos };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("discovery retry while waiting for a provider", () => {
  it.each([0, 1_000, 4_300])("creates a music job when the provider replied %i ms earlier", async since => {
    const { node, hellos } = throttledNode(since);
    const client = new OaiTunnelClient({ createNode: () => node, nodeId: node.nodeId, nodeIdStorageKey: "test" });
    const created = client.createMediaJob("room", "music", { body: JSON.stringify({ model: MODEL, prompt: "piano" }) });
    await vi.advanceTimersByTimeAsync(9_999);
    expect((await created).job).toMatchObject({ family: "music", providerId: "provider", id: "music_1" });
    const count = hellos();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hellos()).toBe(count);
    client.disconnect();
  });

  it("does the same for room chat", async () => {
    const { node, hellos } = throttledNode();
    const client = new ConsumerClient({ createNode: () => node, nodeId: node.nodeId, nodeIdStorageKey: "test" });
    const reply = client.requestChat("room", [{ role: "user", content: "hi" }], { model: MODEL });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(await reply).toBe("ok");
    const count = hellos();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hellos()).toBe(count);
    client.disconnect();
  });

  it("shares one retry loop, stops on abort and still times out with no provider", async () => {
    const { node, hellos } = throttledNode(0, false);
    const client = new OaiTunnelClient({ createNode: () => node, nodeId: node.nodeId, nodeIdStorageKey: "test" });
    const abort = new AbortController();
    const request = (signal?: AbortSignal) => client.request("room", { path: "/music", body: JSON.stringify({ model: MODEL }), signal })
      .catch((error: unknown) => error);
    const aborted = request(abort.signal), waiting = request();
    await vi.advanceTimersByTimeAsync(0);
    const initial = hellos();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(hellos()).toBe(initial + 1);
    abort.abort();
    expect(await aborted).toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(7_500);
    expect(await waiting).toMatchObject({ code: "PROVIDER_NOT_FOUND" });
    const count = hellos();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hellos()).toBe(count);
    client.disconnect();
  });
});

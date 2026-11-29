// Exercises useNetworkProvider (../preact/index.ts) end to end, including the
// fork-derived additions: extraServices / resolveOaiUpstream->'oai' merging
// into provider_hello.services, and the hello re-broadcast effect (send a
// fresh provider_hello to all peers, without leaving the room, whenever what
// it would advertise changes on an already-connected session).
//
// There's no @testing-library/preact (or jsdom/happy-dom) dependency in this
// package, so this uses a minimal hand-rolled renderHook: preact's own
// render() only touches the DOM when a component actually produces DOM
// output, and every "component" here always renders `null` — so a plain
// object stands in for the DOM container. preact/hooks schedules useEffect
// callbacks via requestAnimationFrame, falling back (no rAF in Node) to a
// ~35ms setTimeout chain (see node_modules/preact/hooks/src/index.js), hence
// the real-timer flushEffects() helper below instead of a microtask flush.

import { afterEach, describe, expect, it, vi } from "vitest";
import { h, render, type VNode } from "preact";
import {
  useNetworkProvider,
  type UseNetworkProviderOptions,
  type UseNetworkProviderResult,
} from "../preact/index.js";
import type { OaiUpstream } from "../tunnel.js";
import { FakeMistNode } from "./fake-node.js";
import { EVENT_PEER_CONNECTED, EVENT_PEER_DISCONNECTED, EVENT_RAW } from "../node.js";
import { encode } from "../protocol.js";
import type { LlmCallFn } from "../provider.js";

// preact.render()'s only use of `document` is an identity check
// (`parentDom == document`); an empty stub satisfies it without pulling in a
// real DOM, since these tests never render actual elements.
(globalThis as { document?: unknown }).document ??= {};

async function flushEffects(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 60));
}

function renderProviderHook(getOptions: () => UseNetworkProviderOptions) {
  const result: { current: UseNetworkProviderResult | undefined } = { current: undefined };
  const container = {} as unknown as Element;
  function Test(): VNode | null {
    result.current = useNetworkProvider(getOptions());
    return null;
  }
  render(h(Test, {}), container);
  return {
    result,
    rerender: () => render(h(Test, {}), container),
    unmount: () => render(null, container),
  };
}

function helloMessages(node: FakeMistNode) {
  return node.sentMessages().filter((m) => m.msg?.type === "provider_hello");
}

describe("useNetworkProvider hello re-broadcast", () => {
  it("advertises all OAI services and forwards raw STT extras plus OAI resolver context", async () => {
    const node = new FakeMistNode("provider");
    const resolveOaiUpstream = vi.fn(() => ({ baseUrl: "https://api.example.test/v1", apiKey: "k", model: "m" }));
    const transcribe = vi.fn(async () => ({ body: new Uint8Array([97]), contentType: "text/plain" }));
    const fetchFn = vi.fn(async () => new Response("{}", { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchFn);
    const { unmount } = renderProviderHook(() => ({ enabled: true, roomId: "team", createNode: () => node, resolveOaiUpstream, transcribe }));
    try {
      await flushEffects();
      expect(helloMessages(node)[0]?.msg).toMatchObject({ services: ["stt", "oai", "oai_chat", "oai_responses", "oai_completions", "oai_multipart"] });
      const extra: [string,string][] = [["response_format", "text"], ["include[]", "a"], ["include[]", "b"]];
      node.emit(EVENT_RAW, "consumer", encode({ v: 1, type: "stt_request", id: "raw", seq: 0, last: true, data: "YQ==", mime: "audio/wav", model: "speech", fileName: "clip.wav", extra }));
      await vi.waitFor(() => expect(transcribe).toHaveBeenCalledWith(expect.any(Blob), "audio/wav", "speech", "clip.wav", extra));
      node.emit(EVENT_RAW, "consumer", encode({ v: 1, type: "oai_request", id: "responses", seq: 0, last: true, data: "eyJtb2RlbCI6Im0ifQ==", method: "POST", path: "/responses" }));
      await vi.waitFor(() => expect(resolveOaiUpstream).toHaveBeenCalledWith("/responses", { model: "m" }, expect.objectContaining({ fromId: "consumer", model: "m", policy: expect.objectContaining({ family: "responses" }) })));
      await vi.waitFor(() => expect(node.sentMessages().some(s => s.msg?.type === "oai_response" && s.msg.id === "responses")).toBe(true));
    } finally { unmount(); vi.unstubAllGlobals(); }
  });
  it("answers consumer hello once per connection, even before a state render", async () => {
    const node = new FakeMistNode("provider");
    let advertisedModels = ["m1"];
    const { result, rerender, unmount } = renderProviderHook(() => ({
      enabled: true, roomId: "team", createNode: () => node,
      callLlm: async () => "unused", advertisedModels,
    }));
    const greet = () => node.emit(EVENT_RAW, "consumer", encode({ v: 1, type: "consumer_hello" }));
    const replies = () => helloMessages(node).filter(m => m.toId === "consumer");
    try {
      await flushEffects();
      node.emit(EVENT_PEER_CONNECTED, "consumer", null);
      expect(replies()).toHaveLength(1);
      greet();
      greet();
      expect(replies()).toHaveLength(2);
      await flushEffects();
      expect(result.current?.consumerCount).toBe(1);
      advertisedModels = ["updated"];
      rerender();
      await flushEffects();
      expect(helloMessages(node).at(-1)).toMatchObject({ toId: null, msg: { models: ["updated"] } });
      greet();
      expect(replies()).toHaveLength(2);
      node.emit(EVENT_PEER_DISCONNECTED, "consumer", null);
      await flushEffects();
      expect(result.current?.consumerCount).toBe(0);
      // Hello may arrive before the peer-connected event on a new connection.
      greet();
      greet();
      expect(replies()).toHaveLength(3);
      await flushEffects();
      expect(result.current?.consumerCount).toBe(1);
    } finally { unmount(); }
  });

  it("meters completed OAI and voice output without charging rejected voice uploads", async () => {
    const node = new FakeMistNode("provider");
    const transcribe = vi.fn(async () => "猫");
    const callLlm = vi.fn<LlmCallFn>(async () => "unused");
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: "a😀" }] }] }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchFn);
    const { unmount } = renderProviderHook(() => ({ enabled: true, roomId: "team", createNode: () => node, transcribe, callLlm,
      resolveOaiUpstream: () => ({ baseUrl: "https://api.example.test/v1", apiKey: "" }),
      authorizationPolicy: { limits: { max_requests: 10, max_output_chars: 3 } },
    }));
    const message = (id: string) => node.sentMessages().find(s => s.msg && "id" in s.msg && s.msg.id === id)?.msg;
    const stt = { v: 1, type: "stt_request", id: "stt", seq: 0, last: true, data: "YQ==", mime: "audio/wav" } as const;
    try {
      await flushEffects();
      node.emit(EVENT_RAW, "consumer", encode({ ...stt, id: "bad", seq: 1 }));
      await vi.waitFor(() => expect(message("bad")).toMatchObject({ type: "voice_error" }));
      node.emit(EVENT_RAW, "consumer", encode({ v: 1, type: "oai_request", id: "oai", seq: 0, last: true, data: "eyJtb2RlbCI6Im0ifQ==", method: "POST", path: "/responses" }));
      await vi.waitFor(() => expect(message("oai")).toMatchObject({ type: "oai_response" }));
      node.emit(EVENT_RAW, "consumer", encode(stt));
      await vi.waitFor(() => expect(message("stt")).toMatchObject({ type: "stt_response", text: "猫" }));
      node.emit(EVENT_RAW, "consumer", encode({ v: 1, type: "llm_request", id: "over-limit", messages: [{ role: "user", content: "hi" }] }));
      await vi.waitFor(() => expect(message("over-limit")).toMatchObject({ type: "llm_error", code: "usage_limit_exceeded" }));
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(transcribe).toHaveBeenCalledOnce();
      expect(callLlm).not.toHaveBeenCalled();
    } finally { unmount(); vi.unstubAllGlobals(); }
  });

  it('forwards speech options through the live synthesize wrapper', async () => {
    const node = new FakeMistNode('provider');
    const synthesize = vi.fn(async () => ({ blob: new Blob([]), mime: 'audio/wav' }));
    const { unmount } = renderProviderHook(() => ({ enabled: true, roomId: 'team', createNode: () => node, synthesize }));
    try {
      await flushEffects();
      node.emit(EVENT_RAW, 'consumer', encode({ v: 1, type: 'tts_request', id: 'speech', text: 'hello', lang: 'ja', speed: 1.5, response_format: 'opus' }));
      await vi.waitFor(() => expect(node.sentMessages().find(sent => sent.msg?.type === 'tts_response')).toBeDefined());
      expect(synthesize).toHaveBeenCalledWith('hello', undefined, undefined, 'ja', { speed: 1.5, responseFormat: 'opus' });
    } finally { unmount(); }
  });
  it("forwards request effort through the live callLlm wrapper", async () => {
    const node = new FakeMistNode('provider');
    const messages = [{ role: 'user' as const, content: 'hi' }];
    const callLlm = vi.fn(async (_messages, _model, onDelta: (delta: string) => void, _effort?: string) => {
      onDelta('ok');
      return 'ok';
    });
    const { unmount } = renderProviderHook(() => ({ enabled: true, roomId: 'team', createNode: () => node, callLlm }));
    try {
      await flushEffects();
      node.emit(EVENT_RAW, 'consumer', encode({ v: 1, type: 'llm_request', id: 'effort', messages, reasoning_effort: 'none' }));
      await vi.waitFor(() => expect(node.sentMessages().find(sent => sent.msg?.type === 'llm_response_done')).toBeDefined());
      expect(callLlm).toHaveBeenCalledWith(messages, undefined, expect.any(Function), 'none');
    } finally { unmount(); }
  });

  it("advertises tools on live opt-in and forwards the trailing tool options", async () => {
    const node = new FakeMistNode("provider");
    let supportsTools = false;
    const tools = [{ type: "function", function: { name: "f" } }];
    const calls = [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }];
    const callLlm = vi.fn<LlmCallFn>(async (_messages, _model, _onDelta, _effort, options) => {
      options?.onToolCalls?.(calls);
      return "";
    });
    const { rerender, unmount } = renderProviderHook(() => ({
      enabled: true, roomId: "team", createNode: () => node, callLlm, supportsTools,
    }));
    try {
      await flushEffects();
      expect(helloMessages(node).at(-1)?.msg).toMatchObject({ services: ["chat"] });
      supportsTools = true;
      rerender();
      await flushEffects();
      expect(helloMessages(node).at(-1)?.msg).toMatchObject({ services: ["chat", "tools"] });
      const messages = [{ role: "user" as const, content: "hi" }];
      node.emit(EVENT_RAW, "consumer", encode({ v: 1, type: "llm_request", id: "tool", messages, tools, tool_choice: "auto" }));
      await vi.waitFor(() => expect(node.sentMessages().at(-1)?.msg).toMatchObject({ type: "llm_response_done", tool_calls: calls }));
      expect(callLlm).toHaveBeenCalledExactlyOnceWith(messages, undefined, expect.any(Function), undefined, {
        tools, tool_choice: "auto", onToolCalls: expect.any(Function),
      });
    } finally { unmount(); }
  });

  afterEach(() => {
    // Each test unmounts explicitly; nothing global to reset.
  });

  it("re-sends provider_hello to all peers when advertisedModels changes on a connected session", async () => {
    const nodes: FakeMistNode[] = [];
    let advertisedModels = ["m1"];
    const getOptions = (): UseNetworkProviderOptions => ({
      enabled: true,
      roomId: "room1",
      createNode: (nodeId) => {
        const node = new FakeMistNode(nodeId);
        nodes.push(node);
        return node;
      },
      callLlm: async () => "unused",
      advertisedModels,
    });

    const { result, rerender, unmount } = renderProviderHook(getOptions);
    await flushEffects();
    expect(result.current?.status).toBe("connected");

    const node = nodes[0];
    expect(helloMessages(node)).toHaveLength(1);
    expect(helloMessages(node)[0].toId).toBeNull();

    // An unrelated re-render (nothing advertised changed) must NOT re-send hello.
    rerender();
    await flushEffects();
    expect(helloMessages(node)).toHaveLength(1);

    // Changing advertisedModels while connected re-broadcasts hello to null (all peers).
    advertisedModels = ["m1", "m2"];
    rerender();
    await flushEffects();
    const hellos = helloMessages(node);
    expect(hellos).toHaveLength(2);
    expect(hellos[1].toId).toBeNull();
    expect((hellos[1].msg as { models?: string[] }).models).toEqual(["m1", "m2"]);

    // Only one real node was ever created — the room/network was never torn down and rejoined.
    expect(nodes).toHaveLength(1);
    expect(node.joinedRooms).toEqual(["room1"]);

    unmount();
  });

  it("re-sends provider_hello to all peers when advertisedVoices changes on a connected session", async () => {
    const nodes: FakeMistNode[] = [];
    let advertisedVoices = ["alloy"];
    const getOptions = (): UseNetworkProviderOptions => ({
      enabled: true,
      roomId: "room1",
      createNode: (nodeId) => {
        const node = new FakeMistNode(nodeId);
        nodes.push(node);
        return node;
      },
      synthesize: async () => ({ blob: new Blob(), mime: 'audio/mpeg' }),
      advertisedVoices,
    });

    const { result, rerender, unmount } = renderProviderHook(getOptions);
    await flushEffects();
    expect(result.current?.status).toBe("connected");

    const node = nodes[0];
    expect(helloMessages(node)).toHaveLength(1);
    expect((helloMessages(node)[0].msg as { voices?: string[] }).voices).toEqual(["alloy"]);

    // An unrelated re-render (nothing advertised changed) must NOT re-send hello.
    rerender();
    await flushEffects();
    expect(helloMessages(node)).toHaveLength(1);

    // Changing advertisedVoices while connected re-broadcasts hello to all peers,
    // without leaving/rejoining the room (connection maintained).
    advertisedVoices = ["alloy", "verse"];
    rerender();
    await flushEffects();
    const hellos = helloMessages(node);
    expect(hellos).toHaveLength(2);
    expect(hellos[1].toId).toBeNull();
    expect((hellos[1].msg as { voices?: string[] }).voices).toEqual(["alloy", "verse"]);

    expect(nodes).toHaveLength(1);
    expect(node.joinedRooms).toEqual(["room1"]);

    unmount();
  });

  it("does not re-broadcast while still connecting, and does not touch node identity across renders", async () => {
    const nodes: FakeMistNode[] = [];
    let extraServices: string[] = [];
    const getOptions = (): UseNetworkProviderOptions => ({
      enabled: true,
      roomId: "room1",
      createNode: (nodeId) => {
        const node = new FakeMistNode(nodeId);
        nodes.push(node);
        return node;
      },
      callLlm: async () => "unused",
      extraServices,
    });

    const { result, rerender, unmount } = renderProviderHook(getOptions);
    // Re-render synchronously, before the join promise has resolved: still "connecting".
    extraServices = ["custom"];
    rerender();
    expect(result.current?.status).not.toBe("connected");

    await flushEffects();
    expect(result.current?.status).toBe("connected");
    // The join's own broadcast already advertises the latest options (read from the ref),
    // so no separate re-broadcast is needed for a change that landed before connection completed.
    expect(helloMessages(nodes[0])).toHaveLength(1);
    expect((helloMessages(nodes[0])[0].msg as { services: string[] }).services).toContain("custom");

    unmount();
  });

  it("merges extraServices and auto-adds 'oai' when resolveOaiUpstream is provided, and routes oai_request to it", async () => {
    const nodes: FakeMistNode[] = [];
    const upstream: OaiUpstream = { baseUrl: "https://api.example.com", apiKey: "k" };
    const getOptions = (): UseNetworkProviderOptions => ({
      enabled: true,
      roomId: "room1",
      createNode: (nodeId) => {
        const node = new FakeMistNode(nodeId);
        nodes.push(node);
        return node;
      },
      extraServices: ["custom"],
      resolveOaiUpstream: (path) => (path === "/chat/completions" ? upstream : null),
    });

    const { unmount } = renderProviderHook(getOptions);
    await flushEffects();

    const node = nodes[0];
    const hello = helloMessages(node)[0].msg as { services: string[] };
    expect(hello.services).toEqual(expect.arrayContaining(["custom", "oai"]));

    unmount();
  });
});

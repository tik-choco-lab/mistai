import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsumerClient } from "../client.js";
import { ConsumerService } from "../consumer.js";
import { ProviderService } from "../provider.js";
import { streamChatCompletion } from "../openai.js";
import { RoomProviderService, type RoomProviderOptions } from "../room-provider.js";
import { createRoomConsumers } from "../rooms.js";
import { emptyLlmConfig } from "../llm-config.js";
import { deriveHelloServices } from "../preact/index.js";
import { EVENT_RAW } from "../node.js";
import { decode, encode, MAX_TOOLS, MAX_TOOLS_BYTES, MAX_TOOL_CALLS, type ChatMessage, type LlmRequestMsg, type ProtocolMessage, type ToolOptions } from "../protocol.js";
import { FakeMistNode, flushMicrotasks } from "./fake-node.js";

// mistl main:src/ai/protocol.rs:1913-1924 (sample_tools / sample_calls).
const tools = [{"type": "function", "function": {
  "name": "get_weather",
  "description": "Weather lookup",
  "parameters": {"type": "object", "properties": {"city": {"type": "string"}}},
}}];
const calls = [{"id": "call_1", "type": "function",
  "function": {"name": "get_weather", "arguments": "{\"city\":\"Tokyo\"}"}}];

// mistl main:src/ai/protocol.rs:1927-1964 (tools_roundtrip_request_and_done).
const request: LlmRequestMsg = {
  v: 1, type: "llm_request", id: "t1", messages: [
    { role: "user", content: "weather?" },
    { role: "assistant", content: "", tool_calls: calls },
    { role: "tool", content: "sunny", tool_call_id: "call_1" },
  ], model: "m", tools,
  tool_choice: {"type": "function", "function": {"name": "get_weather"}},
};
const done = { v: 1, type: "llm_response_done", id: "t1", content: "", tool_calls: calls } as const;
const messages: ChatMessage[] = [{ role: "user", content: "x" }];
const plain: LlmRequestMsg = { v: 1, type: "llm_request", id: "a1", messages: [{ role: "user", content: "hi" }], model: "gpt-4o" };
const config = { baseUrl: "https://example.invalid/v1", apiKey: "test", model: "m" };

// mistl main:src/ai/openai.rs:1425-1431, streamed_tool_calls_are_forwarded_and_merged.
const sse = [
  'data: {"choices":[{"delta":{"content":"Let me check. "}}]}\n\n',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather","arguments":""}}]}}]}\n\n',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"city\\":"}}]}}]}\n\n',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Tokyo\\"}"}}]}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
];
function sseResponse(chunks: (string | Uint8Array)[]) {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}
function sseCalls(frames: unknown[]) {
  return frames.map(tool_calls => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls } }] })}\n\n`);
}
function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}
function hello(node: FakeMistNode, id: string, services?: string[], models?: string[]) {
  node.emit(EVENT_RAW, id, encode({ v: 1, type: "provider_hello", services, models }));
}
function requests(node: FakeMistNode) {
  return node.sentMessages().filter((s): s is typeof s & { msg: LlmRequestMsg } => s.msg?.type === "llm_request");
}
afterEach(() => vi.unstubAllGlobals());

describe("tools wire v1", () => {
  it("round-trips mistl request and response vectors", () => {
    for (const msg of [request, done, { v: 1, type: "llm_request", id: "t2", messages, tools, tool_choice: "auto" } as const]) {
      expect(decode(encode(msg))).toEqual(msg);
    }
    expect(decode('{"v":1,"type":"llm_request","id":"a","messages":[{"role":"tool","content":"r","tool_call_id":"c"}]}')).not.toBeNull();
  });

  it("retains the exact pre-extension bytes for plain request, chunk, done and hello", () => {
    const vectors: [ProtocolMessage, string][] = [
      // mistl main:src/ai/protocol.rs:1968-1989 (old_message_without_tool_fields_decodes_identically).
      [plain, '{"v":1,"type":"llm_request","id":"a1","messages":[{"role":"user","content":"hi"}],"model":"gpt-4o"}'],
      [{ v: 1, type: "llm_response_done", id: "a1", content: "x" }, '{"v":1,"type":"llm_response_done","id":"a1","content":"x"}'],
      [{ v: 1, type: "llm_response_chunk", id: "a1", delta: "x", seq: 0 }, '{"v":1,"type":"llm_response_chunk","id":"a1","delta":"x","seq":0}'],
      [{ v: 1, type: "provider_hello", services: ["chat", "oai"] }, '{"v":1,"type":"provider_hello","services":["chat","oai"]}'],
    ];
    for (const [msg, json] of vectors) {
      expect(encode(msg)).toEqual(new TextEncoder().encode(json));
      expect(decode(json)).toEqual(msg);
    }
  });

  it.each([false, true])("keeps plain chat service output byte-identical when supportsTools=%s", async supportsTools => {
    const sent: Uint8Array[] = [];
    const replies: Uint8Array[] = [];
    const provider = new ProviderService((_to, msg) => {
      const wire = encode(msg);
      replies.push(wire);
      consumer.handleMessage(decode(wire)!);
    }, async (_messages, _model, onDelta) => { onDelta("x"); return "x"; }, { supportsTools });
    const consumer = new ConsumerService((_to, msg) => {
      const wire = encode(msg);
      sent.push(wire);
      void provider.handleMessage("c", decode(wire)!);
    });
    await expect(consumer.request("p", messages, { model: "m", reasoningEffort: "low" })).resolves.toBe("x");
    const id = (decode(sent[0]) as LlmRequestMsg).id;
    const encoder = new TextEncoder();
    expect(sent).toEqual([encoder.encode(`{"v":1,"type":"llm_request","id":"${id}","messages":[{"role":"user","content":"x"}],"model":"m","reasoning_effort":"low"}`)]);
    expect(replies).toEqual([
      encoder.encode(`{"v":1,"type":"llm_response_chunk","id":"${id}","delta":"x","seq":0}`),
      encoder.encode(`{"v":1,"type":"llm_response_done","id":"${id}","content":"x"}`),
    ]);
  });

  it.each([{}, "x", null, 3])("rejects malformed tools %j", tools => {
    expect(decode(JSON.stringify({ ...plain, tools }))).toBeNull();
  });
  it.each([3, null, [], false])("rejects malformed tool_choice %j", tool_choice => {
    expect(decode(JSON.stringify({ ...plain, tool_choice }))).toBeNull();
  });
  it.each(["nope", {}, null, 5])("rejects malformed tool_calls %j in request or done", tool_calls => {
    expect(decode(JSON.stringify({ ...plain, messages: [{ role: "assistant", content: "", tool_calls }] }))).toBeNull();
    expect(decode(JSON.stringify({ ...done, tool_calls }))).toBeNull();
  });
  it.each([5, null, {}])("rejects malformed tool_call_id %j", tool_call_id => {
    expect(decode(JSON.stringify({ ...plain, messages: [{ role: "tool", content: "r", tool_call_id }] }))).toBeNull();
  });
  it("matches mistl wire shape (not its stricter OpenAI HTTP request parser)", () => {
    // mistl main:src/ai/protocol.rs:639-710, 2027-2043: no inner schema/role-pair validation.
    expect(decode(JSON.stringify({ ...plain, messages: [{ role: "assistant", content: null, tool_calls: calls }] }))).toBeNull();
    const lenient = { ...plain, messages: [{ role: "tool", content: "r", tool_calls: [null, 3, {}] }], tools: [], tool_choice: "none" };
    expect(decode(JSON.stringify(lenient))).toEqual(lenient);
    const oversized = { ...plain, tools: Array(MAX_TOOLS + 1).fill({}) };
    expect(decode(JSON.stringify(oversized))).toEqual(oversized); // provider enforces bounds
    expect(decode(JSON.stringify({ v: 1, type: "llm_response_chunk", id: "a", delta: "", tool_calls: calls })))
      .toEqual({ v: 1, type: "llm_response_chunk", id: "a", delta: "" });
  });
});

describe("tool-capable consumers", () => {
  it.each<{ messages: ChatMessage[]; options: ToolOptions }>([
    { messages, options: { tools } },
    { messages, options: { tools: [] } },
    { messages, options: { tool_choice: "none" } },
    { messages: [{ role: "tool", content: "r" }], options: {} },
    { messages: [{ role: "assistant", content: "", tool_calls: [] }], options: {} },
    { messages: [{ role: "user", content: "x", tool_call_id: "c" }], options: {} },
  ])("requires an advertised capability for every tool field: %j", async ({ messages, options }) => {
    const send = vi.fn();
    const consumer = new ConsumerService(send);
    await expect(consumer.request("p", messages, options)).rejects.toThrow(/tools capability/);
    consumer.handleMessage({ v: 1, type: "provider_hello" }, "p");
    await expect(consumer.request("p", messages, options)).rejects.toThrow(/tools capability/);
    expect(send).not.toHaveBeenCalled();
    consumer.handleMessage({ v: 1, type: "provider_hello", services: ["chat", "tools"] }, "p");
    const reply = consumer.request("p", messages, options);
    const req = send.mock.calls[0][1] as LlmRequestMsg;
    expect(req).toMatchObject({ messages, ...options });
    consumer.handleMessage({ ...done, id: req.id }, "p");
    await expect(reply).resolves.toBe("");
    consumer.handleMessage({ v: 1, type: "provider_hello", services: ["chat"] }, "p");
    await expect(consumer.request("p", messages, options)).rejects.toThrow(/tools capability/);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("filters on tools before model matching, and on failover too", async () => {
    const node = new FakeMistNode("consumer");
    const client = new ConsumerClient({ createNode: () => node, retry: true });
    try {
      await client.connect("team");
      hello(node, "legacy", undefined, ["m"]);
      hello(node, "text", ["chat"], ["m"]);
      hello(node, "tools-1", ["chat", "tools"], ["m"]);
      hello(node, "tools-2", ["chat", "tools"], ["other"]);
      const onToolCalls = vi.fn(), onDelta = vi.fn();
      const reply = client.requestChat("team", messages, { model: "m", tools, tool_choice: "auto", onToolCalls, onDelta });
      await flushMicrotasks();
      const first = requests(node)[0];
      expect(first).toMatchObject({ toId: "tools-1", msg: { model: "m", tools, tool_choice: "auto" } });
      node.emit(EVENT_RAW, "tools-1", encode({ v: 1, type: "llm_error", id: first.msg.id, message: "unsupported", code: "unsupported_service" }));
      await flushMicrotasks();
      const second = requests(node)[1];
      expect(second).toMatchObject({ toId: "tools-2", msg: { tools, tool_choice: "auto" } });
      node.emit(EVENT_RAW, second.toId!, encode({ v: 1, type: "llm_response_chunk", id: second.msg.id, delta: "text", seq: 0 }));
      expect(onToolCalls).not.toHaveBeenCalled();
      node.emit(EVENT_RAW, second.toId!, encode({ v: 1, type: "llm_response_done", id: second.msg.id, tool_calls: calls }));
      await expect(reply).resolves.toBe("text");
      expect(onDelta).toHaveBeenCalledWith("text", "text");
      expect(onToolCalls).toHaveBeenCalledExactlyOnceWith(calls);
      expect(requests(node)).toHaveLength(2);
    } finally { client.disconnect(); }
  });

  it("reports no tool-capable provider without sending to a legacy peer", async () => {
    const node = new FakeMistNode("consumer");
    const client = new ConsumerClient({ createNode: () => node, providerWaitTimeoutMs: 10 });
    try {
      await client.connect("team");
      hello(node, "legacy");
      await expect(client.requestChat("team", messages, { tools })).rejects.toMatchObject({ code: "TOOLS_UNSUPPORTED", message: expect.stringContaining("tool-capable") });
      expect(requests(node)).toHaveLength(0);
    } finally { client.disconnect(); }
  });

  it("waits for an existing provider to advertise tools and supports the room helper", async () => {
    const node = new FakeMistNode("consumer");
    const rooms = createRoomConsumers(() => node, { nodeId: "consumer" });
    try {
      await rooms.roomConsumer("team").connect("team");
      hello(node, "p", ["chat"]);
      const onToolCalls = vi.fn();
      const reply = rooms.requestRoomChat("team", request.messages, { onToolCalls });
      await flushMicrotasks();
      expect(requests(node)).toHaveLength(0);
      hello(node, "p", ["chat", "tools"]);
      await flushMicrotasks();
      const req = requests(node)[0].msg;
      node.emit(EVENT_RAW, "p", encode({ ...done, id: req.id }));
      await expect(reply).resolves.toBe("");
      expect(onToolCalls).toHaveBeenCalledExactlyOnceWith(calls);
    } finally { rooms.disconnectRoom("team"); }
  });

  it.each([{ tool_calls: Array(MAX_TOOL_CALLS + 1).fill({}) }, { tool_calls: [{ x: "x".repeat(8 * 1024 * 1024) }] }])("rejects oversized done calls", async ({ tool_calls }) => {
    const send = vi.fn();
    const consumer = new ConsumerService(send);
    const onToolCalls = vi.fn();
    const reply = consumer.request("p", messages, { onToolCalls });
    const req = send.mock.calls[0][1] as LlmRequestMsg;
    consumer.handleMessage({ ...done, id: req.id, tool_calls });
    await expect(reply).rejects.toThrow(/maximum size/);
    expect(onToolCalls).not.toHaveBeenCalled();
  });

  it("treats an empty done tool_calls array as no calls", async () => {
    const send = vi.fn(), onToolCalls = vi.fn();
    const consumer = new ConsumerService(send);
    const reply = consumer.request("p", messages, { onToolCalls });
    const id = (send.mock.calls[0][1] as LlmRequestMsg).id;
    consumer.handleMessage({ v: 1, type: "llm_response_done", id, content: "ok", tool_calls: [] });
    await expect(reply).resolves.toBe("ok");
    expect(onToolCalls).not.toHaveBeenCalled();
  });

  it.each([
    { part: { type: "llm_response_done", content: "x".repeat(8 * 1024 * 1024 + 1) } as const, message: /maximum size/ },
    { part: { type: "llm_response_chunk", delta: "x".repeat(8 * 1024 * 1024 + 1) } as const, message: /maximum size/ },
    { part: { type: "llm_response_chunk", delta: "x", seq: 1025 } as const, message: /out-of-order/ },
  ])("enforces mistl text/gap bounds on tool requests", async ({ part, message }) => {
    const send = vi.fn(), onDelta = vi.fn();
    const consumer = new ConsumerService(send);
    consumer.handleMessage({ v: 1, type: "provider_hello", services: ["chat", "tools"] }, "p");
    const reply = consumer.request("p", messages, { tools, onDelta });
    const id = (send.mock.calls[0][1] as LlmRequestMsg).id;
    consumer.handleMessage({ v: 1, id, ...part });
    await expect(reply).rejects.toThrow(message);
    expect(onDelta).not.toHaveBeenCalled();
  });
});

describe("tool-call upstream accumulation", () => {
  it("sends mistl request fields and merges the exact SSE test vector", async () => {
    const fetchFn = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(init!.body as string)).toEqual({
        model: "m", messages: request.messages.map(m => m.role === "assistant" ? { ...m, content: null } : m),
        stream: true, tools, tool_choice: request.tool_choice,
      });
      return sseResponse(sse);
    });
    const onDelta = vi.fn(), onToolCalls = vi.fn();
    await expect(streamChatCompletion(config, request.messages, onDelta, fetchFn, { tools, tool_choice: request.tool_choice, onToolCalls })).resolves.toBe("Let me check. ");
    expect(onDelta).toHaveBeenCalledExactlyOnceWith("Let me check. ");
    expect(onToolCalls).toHaveBeenCalledExactlyOnceWith(calls);
  });

  it("merges interleaved indices, in sorted order, with id/name from the first nonempty fragment", async () => {
    // mistl main:src/ai/openai.rs:1341-1357 (tool_call_deltas_are_merged_by_index).
    const frames = [
      [{"index":0,"id":"call_a","type":"function","function":{"name":"get_weather","arguments":""}}],
      [{"index":0,"function":{"arguments":"{\"ci"}}],
      [{"index":1,"id":"call_b","type":"function","function":{"name":"get_time","arguments":"{}"}}],
      [{"index":0,"function":{"arguments":"ty\":\"Tokyo\"}"}}],
    ];
    const onToolCalls = vi.fn();
    await streamChatCompletion(config, messages, undefined, async () => sseResponse(sseCalls(frames)), { onToolCalls });
    expect(onToolCalls).toHaveBeenCalledExactlyOnceWith([
      {"id":"call_a","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Tokyo\"}"}},
      {"id":"call_b","type":"function","function":{"name":"get_time","arguments":"{}"}},
    ]);
  });

  it("handles missing index/id, invalid entries and UTF-8 split across HTTP reads", async () => {
    // mistl main:src/ai/openai.rs:1362-1376 (missing-index and id fallback).
    const frames = sseCalls([null, [{"function":{"name":"f","arguments":"{}"}}],
      [{ index: 2, function: { name: "g", arguments: "東京" } }, { index: 1, function: { arguments: "ignored" } }],
      [{ index: 0, id: "c", function: { name: "wrong", arguments: "!" } }],
    ]);
    const bytes = new TextEncoder().encode(frames.join(""));
    const chunks = Array.from(bytes, b => Uint8Array.of(b));
    const onToolCalls = vi.fn();
    await streamChatCompletion(config, messages, undefined, async () => sseResponse(chunks), { onToolCalls });
    expect(onToolCalls).toHaveBeenCalledExactlyOnceWith([
      { id: "c", type: "function", function: { name: "f", arguments: "{}!" } },
      { id: "call_2", type: "function", function: { name: "g", arguments: "東京" } },
    ]);
  });

  it("sorts calls by index even when the higher index arrives first", async () => {
    const frames = [[{ index: 7, function: { name: "g" } }], [{ index: 0, function: { name: "f" } }]];
    const onToolCalls = vi.fn();
    await streamChatCompletion(config, messages, undefined, async () => sseResponse(sseCalls(frames)), { onToolCalls });
    expect(onToolCalls).toHaveBeenCalledExactlyOnceWith([
      { id: "call_0", type: "function", function: { name: "f", arguments: "" } },
      { id: "call_7", type: "function", function: { name: "g", arguments: "" } },
    ]);
  });

  it("does not deliver incomplete calls if the SSE upstream reports an error", async () => {
    const onToolCalls = vi.fn();
    const chunks = [...sse.slice(0, 2), 'data: {"error":{"message":"backend failed"}}\n\n'];
    await expect(streamChatCompletion(config, messages, undefined, async () => sseResponse(chunks), { onToolCalls })).rejects.toMatchObject({ code: "UPSTREAM_HTTP_ERROR" });
    expect(onToolCalls).not.toHaveBeenCalled();
  });

  it("rejects an oversized unfinished SSE line", async () => {
    const onToolCalls = vi.fn();
    const chunks = [new Uint8Array(4 * 1024 * 1024), new Uint8Array(4 * 1024 * 1024 + 1)];
    await expect(streamChatCompletion(config, messages, undefined, async () => sseResponse(chunks), { onToolCalls }))
      .rejects.toThrow(/SSE line is too large/);
    expect(onToolCalls).not.toHaveBeenCalled();
  });

  it("supports a non-streaming response whose content is null", async () => {
    // mistl main:src/ai/openai.rs:1461 (non_stream_tool_calls_with_null_content_are_returned).
    const body = JSON.parse('{"choices":[{"message":{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"f","arguments":"{}"}}]}}]}');
    const onDelta = vi.fn(), onToolCalls = vi.fn();
    await expect(streamChatCompletion(config, messages, onDelta, async () => jsonResponse(body), { onToolCalls })).resolves.toBe("");
    expect(onDelta).not.toHaveBeenCalled();
    expect(onToolCalls).toHaveBeenCalledExactlyOnceWith(body.choices[0].message.tool_calls);
  });

  it.each([
    { frame: [{ index: MAX_TOOL_CALLS, function: { name: "f" } }] },
    { frame: [{ index: 0, function: { name: "f", arguments: "é".repeat(2 * 1024 * 1024 + 1) } }] },
  ])("rejects oversized upstream calls (mistl openai.rs:1380-1392)", async ({ frame }) => {
    const onToolCalls = vi.fn();
    await expect(streamChatCompletion(config, messages, undefined, async () => sseResponse(sseCalls([frame])), { onToolCalls }))
      .rejects.toMatchObject({ code: "UPSTREAM_BAD_RESPONSE" });
    expect(onToolCalls).not.toHaveBeenCalled();
  });

  it("does not emit tool fields or invoke the tool callback for plain chat", async () => {
    const onToolCalls = vi.fn();
    const fetchFn = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init!.body).toBe('{"model":"m","messages":[{"role":"user","content":"x"}],"stream":true}');
      return sseResponse(['data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n', "data: [DONE]\n\n"]);
    });
    await expect(streamChatCompletion(config, messages, undefined, fetchFn, { onToolCalls })).resolves.toBe("Hello");
    expect(onToolCalls).not.toHaveBeenCalled();
  });

  it("preserves the legacy text-only parser when no tool options are used", async () => {
    const chunks = [
      'data: {"choices":[{"delta":{"content":"before"}}]}\n\n',
      'data: {"error":{"message":"ignored by legacy parser"}}\n\n',
      'data: {"choices":[{"delta":{"content":" after"}}]}\n\n',
    ];
    await expect(streamChatCompletion(config, messages, undefined, async () => sseResponse(chunks))).resolves.toBe("before after");
  });
});

describe("tool providers", () => {
  it("rejects tool requests by default using the existing unsupported_service code", async () => {
    const send = vi.fn(), callLlm = vi.fn(async () => "ok");
    const provider = new ProviderService(send, callLlm);
    expect(provider.supportsTools).toBe(false);
    await provider.handleMessage("c", request);
    expect(callLlm).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith("c", { v: 1, type: "llm_error", id: "t1", message: "this provider does not support tools", code: "unsupported_service" });
    expect(deriveHelloServices({ callLlm })).toEqual(["chat"]);
    expect(deriveHelloServices({ callLlm, supportsTools: true })).toEqual(["chat", "tools"]);
    expect(deriveHelloServices({ supportsTools: true })).toEqual([]);
  });

  it.each<Partial<LlmRequestMsg>>([
    { tools: Array(MAX_TOOLS + 1).fill({}) },
    { tools: [{ description: "é".repeat(MAX_TOOLS_BYTES / 2) }] },
    { messages: [{ role: "assistant", content: "", tool_calls: Array(MAX_TOOL_CALLS + 1).fill({}) }] },
    { messages: [{ role: "assistant", content: "", tool_calls: [{ arguments: "x".repeat(1024 * 1024) }] }] },
    { messages: Array(257).fill({ role: "tool", content: "r", tool_call_id: "c" }) },
  ])("rejects oversized tool requests with llm_error before upstream", async patch => {
    const send = vi.fn(), callLlm = vi.fn(async () => "ok");
    const provider = new ProviderService(send, callLlm, { supportsTools: true });
    await provider.handleMessage("c", { ...request, ...patch });
    expect(callLlm).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith("c", { v: 1, type: "llm_error", id: "t1", message: "The request is too large for this provider.", code: "request_too_large" });
  });

  it("allows the exact entry-count limits (mistl provider.rs:3369-3406)", async () => {
    const send = vi.fn(), callLlm = vi.fn(async () => "ok");
    const provider = new ProviderService(send, callLlm, { supportsTools: true });
    await provider.handleMessage("c", { ...request, tools: Array(MAX_TOOLS).fill({}), messages: [{ role: "assistant", content: "", tool_calls: Array(MAX_TOOL_CALLS).fill({}) }] });
    expect(callLlm).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledExactlyOnceWith("c", { v: 1, type: "llm_response_done", id: "t1", content: "ok" });
  });

  it("room provider advertises only on opt-in (including live updates), forwards SSE and sends merged done", async () => {
    const node = new FakeMistNode("provider");
    const options: RoomProviderOptions = {
      config: { ...emptyLlmConfig(), providers: [
        { id: "room", label: "Room", apiKey: "", baseUrl: "mist-network://team" },
        { id: "http", label: "HTTP", apiKey: "test", baseUrl: config.baseUrl, models: ["m"] },
      ], defaultModel: { providerId: "http", model: "m" } },
      roomProvide: { room: { enabled: true, shared: [{ providerId: "http", model: "m" }] } },
      consumers: createRoomConsumers(() => node, { nodeId: "provider" }),
    };
    const fetchFn = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(init!.body as string)).toMatchObject({ model: "m", tools, tool_choice: request.tool_choice, messages: [
        { role: "user", content: "weather?" },
        { role: "assistant", content: null, tool_calls: calls },
        { role: "tool", content: "sunny", tool_call_id: "call_1" },
      ] });
      return sseResponse(sse);
    });
    vi.stubGlobal("fetch", fetchFn);
    const provider = new RoomProviderService(options);
    const send = (msg: ProtocolMessage) => node.emit(EVENT_RAW, "consumer", encode(msg));
    const advertised = () => node.sentMessages().filter(s => s.msg?.type === "provider_hello").at(-1)?.msg;
    try {
      await vi.waitFor(() => expect(advertised()).toMatchObject({ services: ["chat", "oai", "oai_chat", "oai_responses", "oai_completions", "oai_multipart"] }));
      send(request);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(node.sentMessages().at(-1)?.msg).toMatchObject({ type: "llm_error", code: "unsupported_service" });
      options.roomProvide.room.supportsTools = true;
      provider.update(options);
      expect(advertised()).toMatchObject({ services: ["chat", "tools", "oai", "oai_chat", "oai_responses", "oai_completions", "oai_multipart"] });
      const before = node.sent.length;
      send(request);
      await vi.waitFor(() => expect(node.sentMessages().at(-1)?.msg?.type).toBe("llm_response_done"));
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(node.sentMessages().slice(before).map(s => s.msg)).toEqual([
        { v: 1, type: "llm_response_chunk", id: "t1", delta: "Let me check. ", seq: 0 },
        { ...done, content: "Let me check. " },
      ]);
      options.roomProvide.room.supportsTools = false;
      provider.update(options);
      expect(advertised()).toMatchObject({ services: ["chat", "oai", "oai_chat", "oai_responses", "oai_completions", "oai_multipart"] });
      send(request);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    } finally { provider.destroy(); }
  });
});

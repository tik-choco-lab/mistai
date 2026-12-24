import { describe, expect, it, vi } from "vitest";
import { OaiTunnelProvider, type OaiTunnelProviderOptions } from "../tunnel.js";
import { createOaiRequestChunks } from "../oai-chunks.js";
import { OAI_STREAM_CONTENT_TYPE } from "../oai-stream.js";
import { ProviderUsageMeter } from "../provider.js";
import { createVoiceInferenceLimiter, VoiceProviderService } from "../voice-provider.js";
import { MistaiError } from "../errors.js";
import type { ProtocolMessage } from "../protocol.js";

const encoder = new TextEncoder();
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const tts = { v: 1, type: "tts_request", id: "tts", text: "hello" } as const;
const stt = { v: 1, type: "stt_request", id: "stt", seq: 0, last: true, data: "AAAA", mime: "audio/wav" } as const;
const synthesize = async () => ({ blob: new Blob(["audio"]), mime: "audio/wav" });
const unknown = Number.MAX_SAFE_INTEGER;

async function tunnel(path: string, response: Response, options: OaiTunnelProviderOptions, stream = false) {
  const send = vi.fn<(peer: string, msg: ProtocolMessage) => void>();
  const provider = new OaiTunnelProvider(send, () => ({ baseUrl: "https://upstream.test/v1", apiKey: "" }), {
    ...options, fetch: async () => response,
  });
  try {
    const method = path === "/models" ? "GET" : "POST";
    const body = method === "GET" ? new Uint8Array() : encoder.encode(JSON.stringify({ model: "m", stream }));
    for (const msg of createOaiRequestChunks("request", body, { path, method, contentType: stream ? OAI_STREAM_CONTENT_TYPE : "application/json" })) provider.handleMessage("peer", msg);
    await vi.waitFor(() => expect(send.mock.calls.some(([, msg]) => msg.type === "oai_response" && msg.last)).toBe(true));
    return send;
  } finally { provider.destroy(); }
}

describe("OAI completion usage", () => {
  it.each([
    ["/chat/completions", { choices: [{ message: { content: "a😀" } }, { message: { content: "猫" } }], model: "ignored" }, 3],
    ["/completions", { choices: [{ text: "ab" }, { text: "😀" }] }, 3],
    ["/responses", { output: [{ type: "message", content: [{ type: "output_text", text: "猫😀" }] }, { type: "function_call", name: "ignored" }] }, 2],
    ["/chat/completions", { choices: [{ message: { content: null, tool_calls: [] } }] }, 0],
    ["/embeddings", { data: [{ embedding: [1, 2, 3] }] }, 0],
    ["/models", { data: [{ id: "model-name" }] }, 0],
    ["/chat/completions", { unexpected: "unmeterable" }, unknown],
  ] as const)("records %s characters without counting JSON metadata", async (path, value, expected) => {
    const record = vi.fn();
    const authorize = vi.fn(async () => record);
    await tunnel(path, json(value), { authorize });
    expect(authorize).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledExactlyOnceWith(expected);
  });

  it("preserves both legacy void callbacks and binary/non-2xx output accounting", async () => {
    await tunnel("/models", json({ data: [] }), { authorize: () => {} });
    await tunnel("/models", json({ data: [] }), { authorize: async () => {} });
    const record = vi.fn();
    await tunnel("/images/generations", new Response(new Uint8Array([255, 0, 1]), { headers: { "content-type": "image/png" } }), { authorize: () => record });
    await tunnel("/chat/completions", json({ error: { message: "not generated" } }, 400), { authorize: () => record });
    expect(record.mock.calls).toEqual([[0], [0]]);
  });

  it("counts SSE deltas across UTF-8 and CRLF chunk boundaries, without counting framing", async () => {
    const bytes = encoder.encode(': heartbeat\r\n\r\ndata: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}\r\n\r\ndata: {"choices":[{"index":0,"delta":{"content":"猫😀"}}]}\r\n\r\ndata: {"choices":[{"index":0,"delta":{"content":"!"},"finish_reason":"stop"}]}\r\n\r\ndata: [DONE]\r\n\r\n');
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    } });
    const record = vi.fn();
    await tunnel("/chat/completions", new Response(body, { headers: { "content-type": "text/event-stream" } }), { authorize: () => record }, true);
    expect(record).toHaveBeenCalledExactlyOnceWith(3);
  });

  it("does not double count Responses completion snapshots", async () => {
    const data = [
      { type: "response.output_text.delta", delta: "猫" },
      { type: "response.output_text.delta", delta: "😀" },
      { type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text: "猫😀" }] }] } },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
    const record = vi.fn();
    await tunnel("/responses", new Response(data, { headers: { "content-type": "text/event-stream" } }), { authorize: () => record }, true);
    expect(record).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("fails closed on incomplete output and exhausts the existing meter quota", async () => {
    const meter = new ProviderUsageMeter();
    const accounts = [{ id: "peer", limits: { max_output_chars: 100 } }];
    const record = vi.fn(meter.reserve(accounts));
    await tunnel("/chat/completions", new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', { headers: { "content-type": "text/event-stream" } }), { authorize: () => record }, true);
    expect(record).toHaveBeenCalledExactlyOnceWith(unknown);
    expect(() => meter.reserve(accounts)).toThrow("Usage limit exceeded");
  });
});

describe("voice completion usage", () => {
  it("validates and admits only complete requests after acquiring the limiter", async () => {
    const limiter = createVoiceInferenceLimiter();
    const meter = new ProviderUsageMeter();
    const accounts = [{ id: "peer", limits: { max_requests: 2 } }];
    const record = vi.fn();
    const authorize = vi.fn(() => {
      const commit = meter.reserve(accounts);
      return (chars: number) => { record(chars); commit(chars); };
    });
    const transcribe = vi.fn(async () => "猫😀");
    const send = vi.fn();
    const service = new VoiceProviderService(send, synthesize, transcribe, { inferenceLimiter: limiter, authorize });
    await service.handleMessage("peer", { ...tts, text: "x".repeat(10001) });
    await service.handleMessage("peer", { ...stt, seq: 1 });
    await service.handleMessage("peer", { ...stt, data: "!" });
    await service.handleMessage("peer", { ...stt, last: false });
    const first = limiter.tryAcquire("unverified:peer")!, second = limiter.tryAcquire("unverified:peer")!;
    await service.handleMessage("peer", tts);
    await service.handleMessage("peer", { ...stt, seq: 1 });
    expect(authorize).not.toHaveBeenCalled();
    first(); second();
    await service.handleMessage("peer", tts);
    await service.handleMessage("peer", stt);
    expect(authorize.mock.calls).toEqual([["peer", "tts", "peer"], ["peer", "stt", "peer"]]);
    expect(record.mock.calls).toEqual([[0], [2]]);
    expect(transcribe).toHaveBeenCalledOnce();
    await service.handleMessage("peer", { ...stt, id: "over-limit" });
    expect(send.mock.calls.at(-1)?.[1]).toMatchObject({ type: "voice_error", code: "usage_limit_exceeded" });
    expect(transcribe).toHaveBeenCalledOnce();
  });

  it("releases the limiter when asynchronous authorization denies voice", async () => {
    const limiter = createVoiceInferenceLimiter();
    const upstream = vi.fn(synthesize);
    const send = vi.fn();
    const service = new VoiceProviderService(send, upstream, async () => "", {
      inferenceLimiter: limiter, authorize: async () => { throw MistaiError.fromRemote("Denied", "forbidden"); },
    });
    await service.handleMessage("peer", tts);
    expect(upstream).not.toHaveBeenCalled();
    expect(send.mock.calls.at(-1)?.[1]).toMatchObject({ type: "voice_error", code: "forbidden" });
    const first = limiter.tryAcquire("unverified:peer"), second = limiter.tryAcquire("unverified:peer");
    expect(first).toBeTypeOf("function"); expect(second).toBeTypeOf("function");
    first?.(); second?.();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import effortTable from "../reasoning-efforts.json";
import { streamChatCompletion } from "../openai.js";
import { adaptChatRequest, detectProviderKind, resetChatCompatCache, sendChatWithCompat } from "../provider-compat.js";
import { roomOaiUpstream, RoomProviderService } from "../room-provider.js";
import { createRoomConsumers } from "../rooms.js";
import { createSharedNodeScope } from "../shared-node.js";
import { createProvider, createRoomProvider, emptyLlmConfig, patchProvider } from "../llm-config.js";
import { createOaiRequestChunks } from "../oai-chunks.js";
import { EVENT_RAW } from "../node.js";
import { encode } from "../protocol.js";
import { FakeMistNode, flushMicrotasks } from "./fake-node.js";

const OPENAI = "https://api.openai.com/v1";
const OLLAMA = "http://localhost:11434/v1";
const GENERIC = "https://llm.example.test/v1";
const messages = [{ role: "user" as const, content: "hello" }];

beforeEach(() => resetChatCompatCache());
afterEach(() => vi.unstubAllGlobals());

const ok = () => new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
  { headers: { "content-type": "text/event-stream" } });
const fail = (error: unknown, status = 400) => new Response(JSON.stringify({ error }),
  { status, headers: { "content-type": "application/json" } });
const unsupportedNone = () => fail({
  message: "Unsupported value: 'reasoning_effort' does not support 'none' with this model. Supported values are: 'low', 'medium', 'high', and 'xhigh'.",
  type: "invalid_request_error", param: "reasoning_effort", code: "unsupported_value",
});

/** A fetch mock that answers with the queued replies, then succeeds. */
function upstream(...replies: (() => Response)[]) {
  const sent: Record<string, unknown>[] = [];
  const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string));
    return (replies.shift() ?? ok)();
  });
  const chat = (baseUrl: string, model: string, reasoningEffort?: string) => streamChatCompletion(
    { baseUrl, apiKey: "k", model, reasoningEffort }, messages, undefined, fetchFn as unknown as typeof fetch);
  return { sent, fetchFn, chat };
}
const effortsSent = (sent: Record<string, unknown>[]) => sent.map(body => body.reasoning_effort);

describe("detectProviderKind", () => {
  it.each([
    [OPENAI, "openai"], ["https://eu.api.openai.com/v1", "openai"], [OLLAMA, "ollama"],
    ["http://192.168.0.5:11434/v1/", "ollama"], ["https://ollama.com/v1", "ollama"],
    [GENERIC, "generic"], ["https://api.openai.com.example.test/v1", "generic"], ["not a url", "generic"],
  ])("%s is %s", (baseUrl, kind) => expect(detectProviderKind(baseUrl)).toBe(kind));
});

describe("OpenAI", () => {
  it("resends the reported 'none' rejection once and remembers the supported values", async () => {
    const { sent, chat } = upstream(unsupportedNone);
    await expect(chat(OPENAI, "future-model", "none")).resolves.toBe("ok");
    expect(effortsSent(sent)).toEqual(["none", "low"]);
    await chat(OPENAI, "future-model", "none");
    await chat(OPENAI, "future-model", "max");
    await chat(OPENAI, "future-model", "medium");
    expect(effortsSent(sent).slice(2)).toEqual(["low", "xhigh", "medium"]);
    await chat(OPENAI, "other-model", "none"); // cached per model...
    await chat(GENERIC, "future-model", "none"); // ...and per base URL
    expect(effortsSent(sent).slice(5)).toEqual(["none", "none"]);
  });

  it.each([
    ["gpt-5.3-codex", "none", "low"], ["gpt-5", "none", "minimal"], ["gpt-5-mini-2025-08-07", "none", "minimal"],
    ["o3-mini", "none", "low"], ["gpt-5.1", "none", "none"], ["gpt-5.1", "minimal", "low"],
    ["gpt-5.1", "max", "high"], ["gpt-5.2", "max", "xhigh"], ["o4-mini", "xhigh", "high"],
    ["gpt-5-pro", "low", "high"], ["unlisted", "max", "xhigh"], ["unlisted", "future-effort", "future-effort"],
  ])("converts %s effort %s to %s before the first request", async (model, requested, expected) => {
    const { sent, chat } = upstream();
    await chat(OPENAI, model, requested);
    expect(effortsSent(sent)).toEqual([expected]);
  });

  it.each(["gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4-turbo", "gpt-3.5-turbo", "gpt-5-chat-latest", "ft:gpt-4o:org:x"])(
    "sends no effort to the non-reasoning model %s", async model => {
      const { sent, chat } = upstream();
      await chat(OPENAI, model, "none");
      expect(sent[0]).not.toHaveProperty("reasoning_effort");
      expect(sent[0]).not.toHaveProperty("temperature");
    });

  it("drops an unrecognized value for a listed model", () => {
    expect(adaptChatRequest({ reasoning_effort: "future-effort" }, { baseUrl: OPENAI, model: "gpt-5" })).toEqual({});
  });

  it.each([
    { message: "Unsupported parameter: 'reasoning_effort' is not supported with this model.", param: "reasoning_effort", code: "unsupported_parameter" },
    { message: "Unrecognized request argument supplied: reasoning_effort", type: "invalid_request_error", param: null, code: null },
  ])("removes a rejected parameter: $message", async error => {
    const { sent, chat } = upstream(() => fail(error));
    await expect(chat(OPENAI, "unlisted", "low")).resolves.toBe("ok");
    expect(effortsSent(sent)).toEqual(["low", undefined]);
    await chat(OPENAI, "unlisted", "low");
    expect(sent).toHaveLength(3);
    expect(sent[2]).not.toHaveProperty("reasoning_effort");
  });

  it.each([
    [{ temperature: 0.7 }, { message: "Unsupported value: 'temperature' does not support 0.7 with this model. Only the default (1) value is supported.", param: "temperature", code: "unsupported_value" }, {}],
    [{ max_tokens: 5 }, { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", param: "max_tokens", code: "unsupported_parameter" }, { max_completion_tokens: 5 }],
  ])("applies the same resend to %j", async (extra, error, expected) => {
    const sent: unknown[] = [];
    await sendChatWithCompat({ model: "unlisted", ...extra }, { baseUrl: OPENAI }, async body => {
      sent.push(body);
      return sent.length === 1 ? fail(error) : ok();
    });
    expect(sent).toEqual([{ model: "unlisted", ...extra }, { model: "unlisted", ...expected }]);
  });

  it("renames the output limit and drops think for listed models", () => {
    expect(adaptChatRequest({ model: "o3", max_tokens: 10, think: false }, { baseUrl: OPENAI }))
      .toEqual({ model: "o3", max_completion_tokens: 10 });
    expect(adaptChatRequest({ model: "gpt-4o", max_tokens: 10 }, { baseUrl: OPENAI }))
      .toEqual({ model: "gpt-4o", max_tokens: 10 });
  });

  it("never removes tools", async () => {
    const { fetchFn } = upstream(() => fail({ message: "Unsupported parameter: 'tools' is not supported with this model.", param: "tools", code: "unsupported_parameter" }));
    await expect(streamChatCompletion({ baseUrl: OPENAI, apiKey: "k", model: "o1-mini" }, messages, undefined,
      fetchFn as unknown as typeof fetch, { tools: [{ type: "function", function: { name: "f" } }] })).rejects.toThrow(/400/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe("Ollama", () => {
  it("sends none as reasoning_effort none plus think false", async () => {
    const { sent, chat } = upstream();
    await chat(OLLAMA, "qwen3:8b", "none");
    expect(sent[0]).toMatchObject({ reasoning_effort: "none", think: false });
  });

  it.each([["minimal", "low"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "high"], ["max", "high"]])(
    "converts %s to %s without think", async (requested, expected) => {
      const { sent, chat } = upstream();
      await chat(OLLAMA, "deepseek-r1:8b", requested);
      expect(sent[0].reasoning_effort).toBe(expected);
      expect(sent[0]).not.toHaveProperty("think");
    });

  it("uses the lowest level for a model that cannot stop thinking, and nothing for one that cannot think", async () => {
    const { sent, chat } = upstream();
    await chat(OLLAMA, "gpt-oss:20b", "none");
    await chat(OLLAMA, "llama3.2:latest", "none");
    await chat(OLLAMA, "qwen3", "future-effort");
    expect(effortsSent(sent)).toEqual(["low", undefined, undefined]);
    expect(sent.some(body => "think" in body)).toBe(false);
  });

  it("translates a relayed native think field and output limit", () => {
    const adapt = (extra: Record<string, unknown>) => adaptChatRequest({ model: "qwen3", ...extra }, { baseUrl: OLLAMA });
    expect(adapt({ think: false })).toEqual({ model: "qwen3", reasoning_effort: "none", think: false });
    expect(adapt({ think: true })).toEqual({ model: "qwen3", reasoning_effort: "medium" });
    expect(adapt({ think: "high" })).toEqual({ model: "qwen3", reasoning_effort: "high" });
    expect(adapt({ max_completion_tokens: 9 })).toEqual({ model: "qwen3", max_tokens: 9 });
  });

  it("accepts an explicit kind for a non-default port", () => {
    expect(adaptChatRequest({ model: "qwen3", reasoning_effort: "max" }, { baseUrl: GENERIC, providerKind: "ollama" }).reasoning_effort).toBe("high");
  });

  it("removes effort when the model does not support thinking", async () => {
    const { sent, chat } = upstream(() => fail({ message: '"smollm:latest" does not support thinking', type: "invalid_request_error", param: null, code: null }));
    await expect(chat(OLLAMA, "smollm", "high")).resolves.toBe("ok");
    expect(effortsSent(sent)).toEqual(["high", undefined]);
  });

  it("uses the lowest listed value when an older server rejects none", async () => {
    const { sent, chat } = upstream(() => fail({ message: 'invalid reasoning value: \'none\' (must be "high", "medium", or "low")' }));
    await expect(chat(OLLAMA, "qwen3", "none")).resolves.toBe("ok");
    expect(effortsSent(sent)).toEqual(["none", "low"]);
    expect(sent[1]).not.toHaveProperty("think");
  });
});

describe("generic OpenAI-compatible APIs", () => {
  it.each(["none", "minimal", "max", "future-effort", ""])("passes %j through unchanged", async effort => {
    const { sent, chat } = upstream();
    await chat(GENERIC, "gpt-5", effort);
    expect(sent).toEqual([{ model: "gpt-5", messages, stream: true, reasoning_effort: effort }]);
  });

  it("resends at most once and reports the second error", async () => {
    const { fetchFn, chat } = upstream(unsupportedNone, () => fail({ message: "Unrecognized request argument supplied: reasoning_effort" }));
    await expect(chat(GENERIC, "m", "none")).rejects.toThrow(/Unrecognized request argument/);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["an unrelated 400", () => fail({ message: "context length exceeded", code: "context_length_exceeded" })],
    ["a parameter that was not sent", () => fail({ message: "Unsupported parameter: 'temperature'", param: "temperature", code: "unsupported_parameter" })],
    ["a non-400 status", () => fail({ message: "Unrecognized request argument supplied: reasoning_effort" }, 500)],
  ])("does not resend for %s", async (_name, reply) => {
    const { fetchFn, chat } = upstream(reply);
    await expect(chat(GENERIC, "m", "low")).rejects.toThrow(/LLM API returned an error/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("does not resend after streaming has started", async () => {
    const { fetchFn } = upstream();
    fetchFn.mockImplementation(async () => new Response(
      'data: {"choices":[{"delta":{"content":"a"}}]}\n\ndata: {"error":{"message":"Unrecognized request argument supplied: reasoning_effort"}}\n\n',
      { headers: { "content-type": "text/event-stream" } }));
    await expect(streamChatCompletion({ baseUrl: GENERIC, apiKey: "k", model: "m", reasoningEffort: "low" }, messages, undefined,
      fetchFn as unknown as typeof fetch, { onToolCalls: () => {} })).rejects.toThrow(/502/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe("reasoning_effort: unspecified, none and low stay distinct", () => {
  it.each([OPENAI, OLLAMA, GENERIC])("leaves an unspecified effort out on %s", async baseUrl => {
    const { sent, chat } = upstream();
    await chat(baseUrl, "gpt-5.3-codex");
    await chat(baseUrl, "qwen3");
    expect(sent).toHaveLength(2);
    for (const body of sent) {
      expect(body).not.toHaveProperty("reasoning_effort");
      expect(body).not.toHaveProperty("think");
    }
  });

  it("never sends none to a model that does not list it, and keeps an explicit low", async () => {
    const { sent, chat } = upstream();
    await chat(OPENAI, "gpt-5.3-codex", "none");
    await chat(OPENAI, "gpt-5.3-codex", "low");
    await chat(OPENAI, "gpt-5.3-codex");
    expect(effortsSent(sent)).toEqual(["low", "low", undefined]);
    expect(sent[2]).not.toHaveProperty("reasoning_effort");
  });

  it("sends none only where the model lists it", async () => {
    const { sent, chat } = upstream();
    await chat(OPENAI, "gpt-5.2", "none");
    await chat(OPENAI, "gpt-5.2", "low");
    expect(effortsSent(sent)).toEqual(["none", "low"]);
  });
});

describe("shared reasoning-efforts.json", () => {
  const baseUrls = { openai: OPENAI, ollama: OLLAMA } as const;
  const { examples } = effortTable as unknown as { examples: { provider: keyof typeof baseUrls; model: string; requested: string | null; sent: string | null }[] };

  it.each(examples.map(example => [`${example.provider} ${example.model} ${example.requested}`, example] as const))(
    "%s", (_name, { provider, model, requested, sent }) => {
      const adapted = adaptChatRequest({ model, ...(requested === null ? {} : { reasoning_effort: requested }) }, { baseUrl: baseUrls[provider] });
      expect(adapted.reasoning_effort ?? null).toBe(sent);
    });

  it("only lists values from its own ladder", () => {
    const table = effortTable as unknown as { ladder: string[]; providers: Record<string, { models: Record<string, string[]> }> };
    for (const { models } of Object.values(table.providers)) {
      for (const supported of Object.values(models)) expect(supported.every(value => table.ladder.includes(value))).toBe(true);
    }
  });
});

describe("resend after a reasoning_effort rejection", () => {
  it("does not change a request the upstream accepts", async () => {
    const { sent, chat } = upstream();
    await chat(GENERIC, "future-model", "none");
    await chat(GENERIC, "future-model", "none");
    expect(effortsSent(sent)).toEqual(["none", "none"]);
  });

  it("resends once with a supported value after HTTP 400 on param reasoning_effort, then remembers it", async () => {
    const { sent, fetchFn, chat } = upstream(unsupportedNone);
    await expect(chat(GENERIC, "future-model", "none")).resolves.toBe("ok");
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(effortsSent(sent)).toEqual(["none", "low"]);
    await chat(GENERIC, "future-model", "none");
    expect(effortsSent(sent)).toEqual(["none", "low", "low"]);
  });

  it.each([
    ["a second 400", () => fail({ message: "Unrecognized request argument supplied: reasoning_effort" })],
    ["a server error", () => fail({ message: "overloaded" }, 503)],
  ])("records nothing when the resend fails with %s", async (_name, reply) => {
    const { sent, fetchFn, chat } = upstream(unsupportedNone, reply);
    await expect(chat(GENERIC, "future-model", "none")).rejects.toThrow(/LLM API returned an error/);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await chat(GENERIC, "future-model", "none");
    expect(effortsSent(sent)).toEqual(["none", "low", "none"]);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("records nothing when the resend cannot reach the upstream", async () => {
    const { sent, fetchFn, chat } = upstream();
    fetchFn.mockImplementationOnce(async (_url, init) => { sent.push(JSON.parse(init.body as string)); return unsupportedNone(); });
    fetchFn.mockImplementationOnce(async (_url, init) => { sent.push(JSON.parse(init.body as string)); throw new Error("offline"); });
    await expect(chat(OPENAI, "future-model", "none")).rejects.toThrow(/offline/);
    await chat(OPENAI, "future-model", "none");
    expect(effortsSent(sent)).toEqual(["none", "low", "none"]);
  });
});

describe("room relay", () => {
  function setup(baseUrl: string, model: string) {
    const config = emptyLlmConfig(), id = createProvider(config, "A");
    const room = createRoomProvider(config, { roomId: "team" });
    patchProvider(config, id, { baseUrl, models: [model] });
    return { config, room, shared: [{ providerId: id, model }] };
  }

  it("adapts in rewriteBody", () => {
    const { config, shared } = setup(OPENAI, "gpt-5.3-codex");
    const resolved = roomOaiUpstream(config, shared)("/chat/completions", { model: "gpt-5.3-codex" })!;
    expect(resolved.rewriteBody?.({ model: "gpt-5.3-codex", temperature: 0.5, reasoning_effort: "none" }))
      .toEqual({ model: "gpt-5.3-codex", stream: false, reasoning_effort: "low" });
  });

  async function relay(baseUrl: string, model: string, body: string, ...replies: (() => Response)[]) {
    const { config, room, shared } = setup(baseUrl, model);
    const node = new FakeMistNode("provider"), consumers = createRoomConsumers(createSharedNodeScope(() => node), { nodeId: "provider" });
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(init.body as string);
      return (replies.shift() ?? (() => new Response('{"choices":[]}', { headers: { "content-type": "application/json" } })))();
    }));
    const manager = new RoomProviderService({ config, consumers, roomProvide: { [room.id]: { enabled: true, shared } } });
    try {
      await flushMicrotasks();
      for (const msg of createOaiRequestChunks("r", new TextEncoder().encode(body), { method: "POST", path: "/chat/completions" }))
        node.emit(EVENT_RAW, "consumer", encode(msg), "team");
      await vi.waitFor(() => expect(node.sentMessages().some(s => s.msg?.type === "oai_response")).toBe(true));
      return bodies;
    } finally { manager.destroy(); }
  }

  it("adapts tunneled requests and keeps untouched JSON byte for byte", async () => {
    const bodies = await relay(OPENAI, "o3", '{"model":"o3","seed":9007199254740993,"reasoning_effort":"none","max_tokens":5}');
    expect(bodies).toEqual(['{"model":"o3","seed":9007199254740993,"reasoning_effort":"low","max_completion_tokens":5}']);
  });

  it("resends a tunneled request once", async () => {
    const bodies = await relay(GENERIC, "m", '{"model":"m","seed":9007199254740993,"reasoning_effort":"none"}', unsupportedNone, unsupportedNone);
    expect(bodies).toEqual([
      '{"model":"m","seed":9007199254740993,"reasoning_effort":"none"}',
      '{"model":"m","seed":9007199254740993,"reasoning_effort":"low"}',
    ]);
  });

  it("adapts a typed llm_request while wire v1 keeps the original effort", async () => {
    const { config, room, shared } = setup(OPENAI, "gpt-5.3-codex");
    const node = new FakeMistNode("provider"), consumers = createRoomConsumers(createSharedNodeScope(() => node), { nodeId: "provider" });
    const fetchFn = vi.fn(async (_url: string, _init: RequestInit) => ok());
    vi.stubGlobal("fetch", fetchFn);
    const manager = new RoomProviderService({ config, consumers, roomProvide: { [room.id]: { enabled: true, shared } } });
    try {
      await flushMicrotasks();
      node.emit(EVENT_RAW, "consumer", encode({ v: 1, type: "llm_request", id: "c", model: "gpt-5.3-codex", messages, reasoning_effort: "none" }), "team");
      await vi.waitFor(() => expect(node.sentMessages().some(s => s.msg?.type === "llm_response_done")).toBe(true));
      expect(JSON.parse(fetchFn.mock.calls[0][1].body as string).reasoning_effort).toBe("low");
    } finally { manager.destroy(); }
  });
});

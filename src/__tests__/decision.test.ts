import { describe, expect, it, vi } from "vitest";
import { requestDecision, parseDecisionResponse, decisionRequestBody } from "../decision.js";
import { roomOaiUpstream } from "../room-provider.js";
import { emptyLlmConfig, createProvider, patchProvider } from "../llm-config.js";
import type { RoomConsumers } from "../rooms.js";

const answers = {
  refund: { type: "noul", noul: 0.91 },
  topic: { type: "choice", choice: "billing", probabilities: { billing: 0.8, tech: 0.2 }, confidence: 0.6 },
  tone: { type: "score", score: 1.4, legend: { "0": "calm", "1": "annoyed", "2": "angry" }, probabilities: { "0": 0.1, "1": 0.4, "2": 0.5 }, confidence: 0.3 },
};
const request = {
  state: { message: "I was charged twice" },
  questions: {
    refund: { type: "noul" as const, instructions: "Is a refund requested?" },
    topic: { type: "choice" as const, instructions: "Topic?", criteria: { billing: "Payments", tech: null } },
    tone: { type: "score" as const, instructions: "Tone", criteria: ["calm", "annoyed", "angry"] },
  },
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("requestDecision over HTTP", () => {
  it("posts to {baseUrl}/systemone without auth for a local server", async () => {
    const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("http://localhost:11434/v1/systemone");
      const headers = init.headers as Record<string, string>;
      expect(headers.Authorization).toBeUndefined();
      expect(JSON.parse(init.body as string)).toEqual({ model: "nimble", ...request, keep_alive: "1m" });
      return json({ model: "nimble", answers, usage: { input_tokens: 10, output_tokens: 3 } });
    });
    const res = await requestDecision({ baseUrl: "http://localhost:11434/v1/", model: "nimble" }, { ...request, keepAlive: "1m" }, { fetchFn: fetchFn as never });
    expect(res.answers.refund).toEqual({ type: "noul", noul: 0.91 });
    expect(res.usage).toEqual({ input_tokens: 10, output_tokens: 3 });
  });

  it("sends the bearer key and lets the request override the model", async () => {
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer k");
      expect(JSON.parse(init.body as string).model).toBe("clef:cloud");
      return json({ model: "clef:cloud", answers });
    });
    await requestDecision({ baseUrl: "https://ollama.com/v1", apiKey: "k", model: "nimble" }, { ...request, model: "clef:cloud" }, { fetchFn: fetchFn as never });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("surfaces the server error string and status", async () => {
    const fetchFn = vi.fn(async () => json({ error: "model 'nimble' not found" }, 404));
    await expect(requestDecision({ baseUrl: "http://localhost:11434/v1", model: "nimble" }, request, { fetchFn: fetchFn as never }))
      .rejects.toMatchObject({ code: "UPSTREAM_HTTP_ERROR", details: { status: 404 }, message: expect.stringContaining("not found") });
  });

  it("maps network failures and missing models to stable codes", async () => {
    const fetchFn = vi.fn(async () => { throw new Error("ECONNREFUSED"); });
    await expect(requestDecision({ baseUrl: "http://localhost:11434/v1", model: "nimble" }, request, { fetchFn: fetchFn as never }))
      .rejects.toMatchObject({ code: "UPSTREAM_REQUEST_FAILED" });
    expect(() => decisionRequestBody({}, request)).toThrow(expect.objectContaining({ code: "ENDPOINT_NOT_CONFIGURED" }));
  });
});

describe("parseDecisionResponse", () => {
  it("rejects malformed answers and passes unknown types through", () => {
    expect(() => parseDecisionResponse({ model: "m" })).toThrow(expect.objectContaining({ code: "UPSTREAM_BAD_RESPONSE" }));
    expect(() => parseDecisionResponse({ answers: { a: { type: "noul", noul: true } } })).toThrow("noul");
    expect(() => parseDecisionResponse({ answers: { a: { type: "choice" } } })).toThrow("choice");
    expect(parseDecisionResponse({ model: "m", answers: { a: { type: "future", x: 1 } } }).answers.a).toEqual({ type: "future", x: 1 });
  });
});

describe("requestDecision over a room", () => {
  it("tunnels POST /systemone to the room and parses the reply", async () => {
    const requestRoomOpenAi = vi.fn(async (room: string, init: { path: string; method?: string; body?: string }) => {
      expect(room).toBe("team");
      expect(init).toMatchObject({ path: "/systemone", method: "POST" });
      expect(JSON.parse(init.body!).model).toBe("nimble");
      return { status: 200, contentType: "application/json", body: JSON.stringify({ model: "nimble", answers }) };
    });
    const rooms = { requestRoomOpenAi } as unknown as RoomConsumers;
    const res = await requestDecision({ baseUrl: "mist-network://team", model: "nimble" }, request, { rooms });
    expect(res.answers.topic).toMatchObject({ choice: "billing" });
  });

  it("provider tunnel allows /systemone and pins the shared model", () => {
    const config = emptyLlmConfig(), id = createProvider(config, "Ollama");
    patchProvider(config, id, { baseUrl: "http://localhost:11434/v1", models: ["nimble"] });
    const resolve = roomOaiUpstream(config, [{ providerId: id, model: "nimble" }]);
    const upstream = resolve("/systemone", { model: "nimble", state: "x", questions: {} })!;
    expect(upstream.baseUrl).toBe("http://localhost:11434/v1");
    expect(upstream.rewriteBody?.({ model: "nimble", state: "x", questions: {}, temperature: 1 })).toEqual({ model: "nimble", state: "x", questions: {} });
    expect(() => resolve("/systemone", { model: "other" })).toThrow("model_not_shared");
  });
});

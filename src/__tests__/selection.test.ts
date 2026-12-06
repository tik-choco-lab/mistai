// Covers the provider-table rework of ConsumerClient: service-based
// eligibility filtering, the three-tier model matching algorithm, random
// tie-break among equally eligible providers, single-retry failover, the
// new 120s default chat timeout, and the backward-compatible ConsumerStatus
// shape (providerId/models preserved, new `providers` array added).

import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsumerClient, isFailoverEligible, selectProvider, type ConsumerStatus } from "../client.js";
import { MistaiError } from "../errors.js";
import { EVENT_PEER_DISCONNECTED, EVENT_RAW } from "../node.js";
import { ERROR_CODE_UNSUPPORTED_SERVICE, encode, type LlmRequestMsg } from "../protocol.js";
import { FakeMistNode, flushMicrotasks } from "./fake-node.js";

function makeClient(options: { providerWaitTimeoutMs?: number; requestTimeoutMs?: number; retry?: boolean } = {}) {
  const nodes: FakeMistNode[] = [];
  const client = new ConsumerClient({
    createNode: (nodeId) => {
      const node = new FakeMistNode(nodeId);
      nodes.push(node);
      return node;
    },
    ...options,
  });
  return { client, nodes };
}

function chatRequests(node: FakeMistNode): { toId: string | null | undefined; msg: LlmRequestMsg }[] {
  return node
    .sentMessages()
    .filter((s) => s.msg?.type === "llm_request")
    .map((s) => ({ toId: s.toId, msg: s.msg as LlmRequestMsg }));
}

describe("selectProvider (pure matching algorithm)", () => {
  it("narrows to providers announcing the requested service", () => {
    const providers = new Map([
      ["chatOnly", { services: ["chat"] }],
      ["voiceOnly", { services: ["tts", "stt"] }],
    ]);

    expect(selectProvider(providers, "chat", undefined)).toEqual({ providerId: "chatOnly" });
    expect(selectProvider(providers, "tts", undefined)).toEqual({ providerId: "voiceOnly" });
    expect(selectProvider(providers, "stt", undefined)).toEqual({ providerId: "voiceOnly" });
  });

  it("returns null when no provider announces the requested service", () => {
    const providers = new Map([["chatOnly", { services: ["chat"] }]]);
    expect(selectProvider(providers, "tts", undefined)).toBeNull();
  });

  it("branch 1: forwards the model when a provider advertises an exact match", () => {
    const providers = new Map([
      ["A", { models: ["m1", "m2"], services: ["chat"] }],
      ["B", { models: ["m3"], services: ["chat"] }],
    ]);
    expect(selectProvider(providers, "chat", "m1")).toEqual({ providerId: "A", model: "m1" });
  });

  it("returns only the selected provider's advertised metadata", () => {
    const modelInfo = { m: { kind: "chat", metered: true } };
    const providers = new Map([
      ["A", { models: ["m"], services: ["chat"], modelInfo }],
      ["B", { models: ["other"], services: ["chat"] }],
    ]);
    expect(selectProvider(providers, "chat", "m")).toEqual({ providerId: "A", model: "m", modelInfo });
    expect(selectProvider(providers, "chat", "other")).toEqual({ providerId: "B", model: "other" });
  });

  it("branch 2: omits the model for a provider that never advertised a models list", () => {
    const providers = new Map([
      ["A", { models: ["m3"], services: ["chat"] }], // advertises models, but not m1
      ["B", { services: ["chat"] }], // no models list at all
    ]);
    // No provider advertises "m1"; B never advertised a models list at all,
    // so it wins the second tier and the model is omitted (provider default).
    expect(selectProvider(providers, "chat", "m1")).toEqual({ providerId: "B" });
  });

  it("branch 3: best-effort — sends the model anyway when every eligible provider advertised a non-matching list", () => {
    const providers = new Map([
      ["A", { models: ["m3"], services: ["chat"] }],
      ["B", { models: ["m4"], services: ["chat"] }],
    ]);
    const result = selectProvider(providers, "chat", "m1");
    expect(result).not.toBeNull();
    expect(["A", "B"]).toContain(result!.providerId);
    expect(result!.model).toBe("m1");
  });

  it("excludes ids passed via `exclude` (used for failover)", () => {
    const providers = new Map([
      ["A", { services: ["chat"] }],
      ["B", { services: ["chat"] }],
    ]);
    expect(selectProvider(providers, "chat", undefined, undefined, new Set(["A"]))).toEqual({ providerId: "B" });
    expect(selectProvider(providers, "chat", undefined, undefined, new Set(["A", "B"]))).toBeNull();
  });

  describe("random tie-break", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("picks among equally eligible providers according to Math.random", () => {
      const providers = new Map([
        ["A", { services: ["chat"] }],
        ["B", { services: ["chat"] }],
      ]);

      vi.spyOn(Math, "random").mockReturnValue(0);
      expect(selectProvider(providers, "chat", undefined)?.providerId).toBe("A");

      vi.spyOn(Math, "random").mockReturnValue(0.99);
      expect(selectProvider(providers, "chat", undefined)?.providerId).toBe("B");
    });
  });
});

describe("selectProvider voice-priority routing (tts only)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prefers a provider that advertised the requested voice", () => {
    const providers = new Map([
      ["A", { voices: ["alloy"], services: ["tts"] }],
      ["B", { voices: ["verse"], services: ["tts"] }],
    ]);
    expect(selectProvider(providers, "tts", undefined, "verse")).toEqual({ providerId: "B" });
  });

  it("falls back to a provider that never advertised a voices list when none matches", () => {
    const providers = new Map([
      ["A", { voices: ["alloy"], services: ["tts"] }],
      ["B", { services: ["tts"] }], // no voices list at all
    ]);
    expect(selectProvider(providers, "tts", undefined, "verse")).toEqual({ providerId: "B" });
  });

  it("falls back to any eligible provider when every one advertised a non-matching voices list", () => {
    const providers = new Map([
      ["A", { voices: ["alloy"], services: ["tts"] }],
      ["B", { voices: ["echo"], services: ["tts"] }],
    ]);
    const result = selectProvider(providers, "tts", undefined, "verse");
    expect(result).not.toBeNull();
    expect(["A", "B"]).toContain(result!.providerId);
  });

  it("applies voice priority within the model-narrowed tier, not across it", () => {
    const providers = new Map([
      ["A", { models: ["m1"], voices: ["verse"], services: ["tts"] }],
      ["B", { models: ["m2"], voices: ["verse"], services: ["tts"] }],
    ]);
    // Both advertise the requested voice, but only A advertises the requested model.
    expect(selectProvider(providers, "tts", "m1", "verse")).toEqual({ providerId: "A", model: "m1" });
  });

  it("ignores voice preference for non-tts services", () => {
    const providers = new Map([
      ["A", { voices: ["alloy"], services: ["chat"] }],
      ["B", { voices: ["verse"], services: ["chat"] }],
    ]);
    vi.spyOn(Math, "random").mockReturnValue(0);
    expect(selectProvider(providers, "chat", undefined, "verse")).toEqual({ providerId: "A" });
  });

  it("combines with exclude during failover: excluded voice-matching provider is skipped", () => {
    const providers = new Map([
      ["A", { voices: ["verse"], services: ["tts"] }],
      ["B", { services: ["tts"] }],
    ]);
    expect(selectProvider(providers, "tts", undefined, "verse", new Set(["A"]))).toEqual({ providerId: "B" });
  });
});

describe("ConsumerClient service eligibility routing", () => {
  it("does not route a chat request to a voice-only provider", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    const node = nodes[0];
    node.emit(EVENT_RAW, "voiceOnly", encode({ v: 1, type: "provider_hello", services: ["tts", "stt"] }));

    const promise = client.requestChat("room1", [{ role: "user", content: "hi" }]);
    await flushMicrotasks();

    // No eligible chat provider exists yet, so nothing was sent and the
    // request is parked waiting for one.
    expect(chatRequests(node)).toHaveLength(0);

    node.emit(EVENT_RAW, "chatProv", encode({ v: 1, type: "provider_hello", services: ["chat"] }));
    await flushMicrotasks();

    const reqs = chatRequests(node);
    expect(reqs).toHaveLength(1);
    expect(reqs[0].toId).toBe("chatProv");

    node.emit(EVENT_RAW, "chatProv", encode({ v: 1, type: "llm_response_done", id: reqs[0].msg.id, content: "ok" }));
    await expect(promise).resolves.toBe("ok");
  });

  it("does not route a TTS request to a chat-only provider", async () => {
    const { client, nodes } = makeClient({ providerWaitTimeoutMs: 30 });
    await client.connect("room1");
    const node = nodes[0];
    node.emit(EVENT_RAW, "chatOnly", encode({ v: 1, type: "provider_hello", services: ["chat"] }));

    await expect(client.requestTts("room1", { text: "hi" })).rejects.toThrow("No provider found");
    expect(node.sentMessages().some((s) => s.msg?.type === "tts_request")).toBe(false);
  });

  it("routes a TTS request with a voice hint to the provider advertising that voice", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    const node = nodes[0];
    node.emit(EVENT_RAW, "genericProv", encode({ v: 1, type: "provider_hello", services: ["tts"] }));
    node.emit(EVENT_RAW, "verseProv", encode({ v: 1, type: "provider_hello", services: ["tts"], voices: ["verse"] }));

    const promise = client.requestTts("room1", { text: "hi", voice: "verse" });
    await flushMicrotasks();

    const ttsReqs = node.sentMessages().filter((s) => s.msg?.type === "tts_request");
    expect(ttsReqs).toHaveLength(1);
    expect(ttsReqs[0].toId).toBe("verseProv");

    const id = (ttsReqs[0].msg as { id: string }).id;
    node.emit(
      EVENT_RAW,
      "verseProv",
      encode({ v: 1, type: "tts_response", id, seq: 0, data: "AAAA", last: true, mime: "audio/mpeg" }),
    );
    await expect(promise).resolves.toBeInstanceOf(Blob);
  });
});

describe("ConsumerClient status backward compatibility", () => {
  it("stays in 'connected' with the union of models once a second provider announces itself", async () => {
    const { client, nodes } = makeClient();
    const statuses: ConsumerStatus[] = [];
    client.onStatusChange((s) => statuses.push(s));
    await client.connect("room1");
    const node = nodes[0];

    node.emit(EVENT_RAW, "A", encode({ v: 1, type: "provider_hello", models: ["m1"], services: ["chat"] }));
    node.emit(EVENT_RAW, "B", encode({ v: 1, type: "provider_hello", models: ["m2"], services: ["chat", "tts"] }));

    expect(client.status).toEqual({
      phase: "connected",
      providerId: "A", // representative: first-announced provider, kept for backward compatibility
      models: ["m1", "m2"],
      providers: [
        { id: "A", models: ["m1"], services: ["chat"] },
        { id: "B", models: ["m2"], services: ["chat", "tts"] },
      ],
    });

    // Never regressed to "searching" while at least one provider remains.
    expect(statuses.some((s) => s.phase === "searching" && statuses.indexOf(s) > 1)).toBe(false);
  });

  it("drops back to 'searching' only once the table is fully empty", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    const node = nodes[0];
    node.emit(EVENT_RAW, "A", encode({ v: 1, type: "provider_hello", services: ["chat"] }));
    node.emit(EVENT_RAW, "B", encode({ v: 1, type: "provider_hello", services: ["chat"] }));

    node.emit(EVENT_PEER_DISCONNECTED, "A", null);
    expect(client.status.phase).toBe("connected");
    if (client.status.phase === "connected") {
      expect(client.status.providers.map((p) => p.id)).toEqual(["B"]);
    }

    node.emit(EVENT_PEER_DISCONNECTED, "B", null);
    expect(client.status).toEqual({ phase: "searching" });
  });
});

describe("ConsumerClient chat default timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("times out a chat request after 120s when requestTimeoutMs is not set", async () => {
    vi.useFakeTimers();
    const { client, nodes } = makeClient();
    await client.connect("room1");
    nodes[0].emit(EVENT_RAW, "prov1", encode({ v: 1, type: "provider_hello" }));

    const promise = client.requestChat("room1", [{ role: "user", content: "hi" }]);
    await flushMicrotasks();

    const before = vi.advanceTimersByTimeAsync(119_999);
    await before;
    await flushMicrotasks();

    const after = vi.advanceTimersByTimeAsync(2);
    await expect(promise).rejects.toThrow("timed out");
    await after;
  });

  it("waits indefinitely when requestTimeoutMs is explicitly 0", async () => {
    vi.useFakeTimers();
    const { client, nodes } = makeClient({ requestTimeoutMs: 0 });
    await client.connect("room1");
    nodes[0].emit(EVENT_RAW, "prov1", encode({ v: 1, type: "provider_hello" }));

    let settled = false;
    const promise = client.requestChat("room1", [{ role: "user", content: "hi" }]);
    promise.then(
      () => (settled = true),
      () => (settled = true),
    );
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(600_000);
    await flushMicrotasks();
    expect(settled).toBe(false);

    const req = chatRequests(nodes[0])[0];
    nodes[0].emit(EVENT_RAW, "prov1", encode({ v: 1, type: "llm_response_done", id: req.msg.id, content: "ok" }));
    await expect(promise).resolves.toBe("ok");
  });
});

describe("isFailoverEligible (exported retry policy)", () => {
  it("qualifies disconnects, timeouts, and unsupported_service rejections", () => {
    expect(isFailoverEligible(new MistaiError("PROVIDER_DISCONNECTED", "gone"))).toBe(true);
    expect(isFailoverEligible(new MistaiError("REQUEST_TIMEOUT", "slow"))).toBe(true);
    expect(isFailoverEligible(new MistaiError("TTS_TIMEOUT", "slow"))).toBe(true);
    expect(isFailoverEligible(new MistaiError("STT_TIMEOUT", "slow"))).toBe(true);
    expect(
      isFailoverEligible(new MistaiError("REMOTE_ERROR", "nope", { code: ERROR_CODE_UNSUPPORTED_SERVICE })),
    ).toBe(true);
  });

  it("does not qualify generic remote errors or non-MistaiError values", () => {
    expect(isFailoverEligible(new MistaiError("REMOTE_ERROR", "upstream 500"))).toBe(false);
    expect(isFailoverEligible(new MistaiError("REMOTE_ERROR", "bad model", { code: "unknown_model" }))).toBe(false);
    expect(isFailoverEligible(new Error("plain"))).toBe(false);
    expect(isFailoverEligible(undefined)).toBe(false);
  });

  it.each(["forbidden", "usage_limit_exceeded", "unsupported_path", "request_rejected", "request_too_large", "future_code"])("does not fail over for remote %s (new or legacy representation)", code => {
    expect(isFailoverEligible(MistaiError.fromRemote("rejected", code))).toBe(false);
    expect(isFailoverEligible(new MistaiError("REMOTE_ERROR", "rejected", { code }))).toBe(false);
  });

  it.each(["unsupported_service", "model_not_shared"])("allows a provider-scoped rejection %s", code => {
    expect(isFailoverEligible(MistaiError.fromRemote("rejected", code))).toBe(true);
    expect(isFailoverEligible(new MistaiError("REMOTE_ERROR", "rejected", { code }))).toBe(true);
  });
});

describe("ConsumerClient failover", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // mistl develop src/ai/consumer.rs:917-925: no automatic failover.
  it("does not resend by default when the selected provider disconnects", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { client, nodes } = makeClient();
    await client.connect("room1");
    const node = nodes[0];
    node.emit(EVENT_RAW, "A", encode({ v: 1, type: "provider_hello", services: ["chat"] }));
    node.emit(EVENT_RAW, "B", encode({ v: 1, type: "provider_hello", services: ["chat"] }));
    const promise = client.requestChat("room1", [{ role: "user", content: "hi" }]);
    await flushMicrotasks();
    node.emit(EVENT_PEER_DISCONNECTED, "A", null);
    await expect(promise).rejects.toMatchObject({ code: "PROVIDER_DISCONNECTED" });
    expect(chatRequests(node)).toHaveLength(1);
  });

  it("never resends a metered model, even with retry enabled", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { client, nodes } = makeClient({ retry: true });
    await client.connect("room1");
    const node = nodes[0];
    for (const id of ["A", "B"]) node.emit(EVENT_RAW, id, encode({ v: 1, type: "provider_hello", services: ["chat"], models: ["paid"], modelInfo: { paid: { kind: "chat", metered: true } } }));
    const promise = client.requestChat("room1", [{ role: "user", content: "hi" }], { model: "paid" });
    await flushMicrotasks();
    node.emit(EVENT_PEER_DISCONNECTED, "A", null);
    await expect(promise).rejects.toMatchObject({ code: "PROVIDER_DISCONNECTED" });
    expect(chatRequests(node)).toHaveLength(1);
  });

  it("retries once on a different provider when the selected one disconnects, then succeeds", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0); // deterministic: always pick the first eligible entry
    const { client, nodes } = makeClient({ retry: true });
    await client.connect("room1");
    const node = nodes[0];
    node.emit(EVENT_RAW, "A", encode({ v: 1, type: "provider_hello", services: ["chat"] }));
    node.emit(EVENT_RAW, "B", encode({ v: 1, type: "provider_hello", services: ["chat"] }));

    const promise = client.requestChat("room1", [{ role: "user", content: "hi" }]);
    await flushMicrotasks();

    let reqs = chatRequests(node);
    expect(reqs).toHaveLength(1);
    expect(reqs[0].toId).toBe("A");

    node.emit(EVENT_PEER_DISCONNECTED, "A", null);
    await flushMicrotasks();

    reqs = chatRequests(node);
    expect(reqs).toHaveLength(2);
    expect(reqs[1].toId).toBe("B");

    node.emit(EVENT_RAW, "B", encode({ v: 1, type: "llm_response_done", id: reqs[1].msg.id, content: "ok" }));
    await expect(promise).resolves.toBe("ok");
  });

  it("retries once on request timeout, then succeeds against the other provider", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const requestTimeoutMs = 30;
    const { client, nodes } = makeClient({ requestTimeoutMs, retry: true });
    await client.connect("room1");
    const node = nodes[0];
    node.emit(EVENT_RAW, "A", encode({ v: 1, type: "provider_hello", services: ["chat"] }));
    node.emit(EVENT_RAW, "B", encode({ v: 1, type: "provider_hello", services: ["chat"] }));

    const result = Promise.allSettled([client.requestChat("room1", [{ role: "user", content: "hi" }])]);
    await flushMicrotasks();
    expect(chatRequests(node).map((req) => req.toId)).toEqual(["A"]);

    // Expire A's request while leaving B's timeout pending.
    await vi.advanceTimersByTimeAsync(requestTimeoutMs);

    const reqs = chatRequests(node);
    expect(reqs.map((req) => req.toId)).toEqual(["A", "B"]);

    node.emit(EVENT_RAW, "B", encode({ v: 1, type: "llm_response_done", id: reqs[1].msg.id, content: "ok" }));
    expect(await result).toEqual([{ status: "fulfilled", value: "ok" }]);
  });

  it("retries once on an unsupported_service error, then succeeds against the other provider", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { client, nodes } = makeClient({ retry: true });
    await client.connect("room1");
    const node = nodes[0];
    node.emit(EVENT_RAW, "A", encode({ v: 1, type: "provider_hello", services: ["chat"] }));
    node.emit(EVENT_RAW, "B", encode({ v: 1, type: "provider_hello", services: ["chat"] }));

    const promise = client.requestChat("room1", [{ role: "user", content: "hi" }]);
    await flushMicrotasks();

    let reqs = chatRequests(node);
    expect(reqs).toHaveLength(1);
    node.emit(
      EVENT_RAW,
      "A",
      encode({ v: 1, type: "llm_error", id: reqs[0].msg.id, message: "nope", code: "unsupported_service" }),
    );
    await flushMicrotasks();

    reqs = chatRequests(node);
    expect(reqs).toHaveLength(2);
    expect(reqs[1].toId).toBe("B");

    node.emit(EVENT_RAW, "B", encode({ v: 1, type: "llm_response_done", id: reqs[1].msg.id, content: "ok" }));
    await expect(promise).resolves.toBe("ok");
  });

  it("does not retry on a plain upstream error (REMOTE_ERROR without unsupported_service)", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { client, nodes } = makeClient({ retry: true });
    await client.connect("room1");
    const node = nodes[0];
    node.emit(EVENT_RAW, "A", encode({ v: 1, type: "provider_hello", services: ["chat"] }));
    node.emit(EVENT_RAW, "B", encode({ v: 1, type: "provider_hello", services: ["chat"] }));

    const promise = client.requestChat("room1", [{ role: "user", content: "hi" }]);
    await flushMicrotasks();
    const reqs = chatRequests(node);
    node.emit(EVENT_RAW, "A", encode({ v: 1, type: "llm_error", id: reqs[0].msg.id, message: "upstream boom" }));

    await expect(promise).rejects.toThrow("upstream boom");
    expect(chatRequests(node)).toHaveLength(1); // no retry was sent
  });

  it.each(["forbidden", "usage_limit_exceeded"])("does not retry chat or voice on %s", async code => {
    const { client, nodes } = makeClient({ retry: true });
    await client.connect("room1");
    const node = nodes[0];
    try {
      for (const from of ["A", "B"]) node.emit(EVENT_RAW, from, encode({ v: 1, type: "provider_hello", services: ["chat", "tts", "stt"] }));
      const chat = client.requestChat("room1", [{ role: "user", content: "hello" }]);
      const voice = client.requestSttRaw("room1", { audio: new Blob(["audio"]) });
      await flushMicrotasks();
      const [req] = chatRequests(node);
      const stt = node.sentMessages().find(s => s.msg?.type === "stt_request")!;
      node.emit(EVENT_RAW, req.toId!, encode({ v: 1, type: "llm_error", id: req.msg.id, message: "denied", code }));
      node.emit(EVENT_RAW, stt.toId!, encode({ v: 1, type: "voice_error", id: (stt.msg as { id: string }).id, message: "denied", code }));
      const expected = { code: code.toUpperCase(), remoteCode: code, details: { code } };
      await expect(chat).rejects.toMatchObject(expected);
      await expect(voice).rejects.toMatchObject(expected);
      expect(chatRequests(node)).toHaveLength(1);
      expect(node.sentMessages().filter(s => s.msg?.type === "stt_request")).toHaveLength(1);
    } finally { client.disconnect(); }
  });

  it("does not replace an explicitly rejected model with a legacy provider's default", async () => {
    const { client, nodes } = makeClient({ retry: true });
    await client.connect("room1");
    const node = nodes[0];
    try {
      node.emit(EVENT_RAW, "A", encode({ v: 1, type: "provider_hello", models: ["m"] }));
      node.emit(EVENT_RAW, "legacy", encode({ v: 1, type: "provider_hello" }));
      const chat = client.requestChat("room1", [{ role: "user", content: "hi" }], { model: "m" });
      await flushMicrotasks();
      const req = chatRequests(node)[0];
      expect(req.toId).toBe("A");
      node.emit(EVENT_RAW, "A", encode({ v: 1, type: "llm_error", id: req.msg.id, message: "not shared", code: "model_not_shared" }));
      await expect(chat).rejects.toMatchObject({ code: "MODEL_NOT_SHARED" });
      expect(chatRequests(node)).toHaveLength(1);
    } finally { client.disconnect(); }
  });

  it("does not retry once streaming has started (a chunk already reached the caller)", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { client, nodes } = makeClient({ retry: true });
    await client.connect("room1");
    const node = nodes[0];
    node.emit(EVENT_RAW, "A", encode({ v: 1, type: "provider_hello", services: ["chat"] }));
    node.emit(EVENT_RAW, "B", encode({ v: 1, type: "provider_hello", services: ["chat"] }));

    const deltas: string[] = [];
    const promise = client.requestChat("room1", [{ role: "user", content: "hi" }], {
      onDelta: (d) => deltas.push(d),
    });
    await flushMicrotasks();
    const reqs = chatRequests(node);

    node.emit(EVENT_RAW, "A", encode({ v: 1, type: "llm_response_chunk", id: reqs[0].msg.id, delta: "He", seq: 0 }));
    expect(deltas).toEqual(["He"]);

    node.emit(EVENT_PEER_DISCONNECTED, "A", null);
    await expect(promise).rejects.toThrow("Connection to the provider was lost");
    expect(chatRequests(node)).toHaveLength(1); // no retry was sent after streaming started
  });

  it("throws the original error when no other eligible provider exists to fail over to", async () => {
    const { client, nodes } = makeClient({ retry: true });
    await client.connect("room1");
    const node = nodes[0];
    node.emit(EVENT_RAW, "A", encode({ v: 1, type: "provider_hello", services: ["chat"] }));

    const promise = client.requestChat("room1", [{ role: "user", content: "hi" }]);
    await flushMicrotasks();
    node.emit(EVENT_PEER_DISCONNECTED, "A", null);

    await expect(promise).rejects.toThrow("Connection to the provider was lost");
    expect(chatRequests(node)).toHaveLength(1);
  });
});

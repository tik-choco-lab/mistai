import { describe, expect, it, vi } from "vitest";
import { ConsumerClient, type ConsumerStatus, type ConsumerClientOptions } from "../client.js";
import { EVENT_PEER_DISCONNECTED, EVENT_RAW } from "../node.js";
import { encode, type LlmRequestMsg, type TtsRequestMsg, type SttRequestMsg } from "../protocol.js";
import { FakeMistNode, flushMicrotasks } from "./fake-node.js";

function makeClient(options: Omit<ConsumerClientOptions, "createNode"> = {}) {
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

describe("ConsumerClient", () => {
  it("connects, broadcasts consumer_hello, and reaches connected with models on provider_hello", async () => {
    const { client, nodes } = makeClient();
    const statuses: ConsumerStatus[] = [];
    client.onStatusChange((s) => statuses.push(s));

    expect(client.status).toEqual({ phase: "idle" });
    await client.connect("room1");

    const node = nodes[0];
    expect(node.joinedRooms).toEqual(["room1"]);
    // Improvement over the tc-translate reference: consumer_hello is
    // broadcast right after joining so providers can label/count us.
    expect(node.sentMessages()).toEqual([
      { toId: null, msg: { v: 1, type: "consumer_hello" }, delivery: 0 },
    ]);
    expect(client.status).toEqual({ phase: "searching" });
    expect(statuses.map((s) => s.phase)).toEqual(["joining", "searching"]);

    node.emit(EVENT_RAW, "prov1", encode({ v: 1, type: "provider_hello", models: ["m1", "m2"] }));
    expect(client.status).toEqual({
      phase: "connected",
      providerId: "prov1",
      models: ["m1", "m2"],
      providers: [{ id: "prov1", models: ["m1", "m2"], services: ["chat"] }],
    });

    // ...and a directed consumer_hello goes back to the provider that greeted us.
    const sent = node.sentMessages();
    expect(sent[1]).toEqual({ toId: "prov1", msg: { v: 1, type: "consumer_hello" }, delivery: 0 });
  });

  it("reports connected without models when provider_hello has none", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    nodes[0].emit(EVENT_RAW, "prov1", encode({ v: 1, type: "provider_hello" }));
    expect(client.status).toEqual({
      phase: "connected",
      providerId: "prov1",
      providers: [{ id: "prov1", models: undefined, services: ["chat"] }],
    });
  });

  it("routes a chat request to the connected provider and resolves on done", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    const node = nodes[0];
    // Advertises the model explicitly so it lands in the "exact match" tier
    // of the selection algorithm and gets forwarded on the request.
    node.emit(EVENT_RAW, "prov1", encode({ v: 1, type: "provider_hello", models: ["m1"] }));

    const deltas: string[] = [];
    const promise = client.requestChat("room1", [{ role: "user", content: "hi" }], {
      model: "m1",
      onDelta: (d) => deltas.push(d),
    });
    await flushMicrotasks();

    const req = node.sentMessages().find((s) => s.msg?.type === "llm_request");
    expect(req?.toId).toBe("prov1");
    const reqMsg = req?.msg as LlmRequestMsg;
    expect(reqMsg.model).toBe("m1");

    node.emit(EVENT_RAW, "prov1", encode({ v: 1, type: "llm_response_chunk", id: reqMsg.id, delta: "he", seq: 0 }));
    node.emit(EVENT_RAW, "prov1", encode({ v: 1, type: "llm_response_done", id: reqMsg.id, content: "hey" }));
    await expect(promise).resolves.toBe("hey");
    expect(deltas).toEqual(["he"]);
  });

  it("rejects requests and throws for an empty room id", async () => {
    const { client } = makeClient();
    await expect(client.requestChat("  ", [{ role: "user", content: "hi" }])).rejects.toThrow(
      "room ID is not set",
    );
  });

  it("rejects in-flight voice requests and reverts to searching when the provider disconnects", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    const node = nodes[0];
    node.emit(EVENT_RAW, "prov1", encode({ v: 1, type: "provider_hello", services: ["chat", "tts", "stt"] }));

    const tts = client.requestTts("room1", { text: "hi" });
    await flushMicrotasks();
    expect(node.sentMessages().some((s) => s.msg?.type === "tts_request")).toBe(true);

    node.emit(EVENT_PEER_DISCONNECTED, "prov1", null);
    await expect(tts).rejects.toThrow("Connection to the provider was lost");
    expect(client.status).toEqual({ phase: "searching" });
  });

  it("rejects in-flight chat requests when the provider disconnects", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    const node = nodes[0];
    node.emit(EVENT_RAW, "prov1", encode({ v: 1, type: "provider_hello" }));

    const chat = client.requestChat("room1", [{ role: "user", content: "hi" }]);
    await flushMicrotasks();
    node.emit(EVENT_PEER_DISCONNECTED, "prov1", null);
    await expect(chat).rejects.toThrow("Connection to the provider was lost");
  });

  it("ignores disconnects of peers that are not the provider", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    nodes[0].emit(EVENT_RAW, "prov1", encode({ v: 1, type: "provider_hello" }));
    nodes[0].emit(EVENT_PEER_DISCONNECTED, "other-peer", null);
    expect(client.status).toEqual({
      phase: "connected",
      providerId: "prov1",
      providers: [{ id: "prov1", models: undefined, services: ["chat"] }],
    });
  });

  it("fails a request when no provider appears in time", async () => {
    const { client } = makeClient({ providerWaitTimeoutMs: 30 });
    const statuses: ConsumerStatus[] = [];
    client.onStatusChange((s) => statuses.push(s));

    await client.connect("room1");
    await expect(client.requestChat("room1", [{ role: "user", content: "hi" }])).rejects.toThrow(
      "No provider found",
    );
    expect(client.status).toEqual({
      phase: "error",
      message: "No provider found on the LLM Network.",
      code: "PROVIDER_NOT_FOUND",
    });
  });

  it("recovers after a wait timeout once a provider announces itself", async () => {
    const { client, nodes } = makeClient({ providerWaitTimeoutMs: 30 });
    await client.connect("room1");
    await expect(client.requestChat("room1", [{ role: "user", content: "hi" }])).rejects.toThrow();

    nodes[0].emit(EVENT_RAW, "prov1", encode({ v: 1, type: "provider_hello" }));
    expect(client.status).toEqual({
      phase: "connected",
      providerId: "prov1",
      providers: [{ id: "prov1", models: undefined, services: ["chat"] }],
    });

    const promise = client.requestChat("room1", [{ role: "user", content: "hi" }]);
    await flushMicrotasks();
    const req = nodes[0].sentMessages().find((s) => s.msg?.type === "llm_request");
    nodes[0].emit(EVENT_RAW, "prov1", encode({ v: 1, type: "llm_response_done", id: (req?.msg as LlmRequestMsg).id, content: "ok" }));
    await expect(promise).resolves.toBe("ok");
  });

  it("surfaces join failures via error status without throwing from connect()", async () => {
    const client = new ConsumerClient({
      createNode: () => {
        return {
          init: async () => {
            throw new Error("wasm init failed");
          },
          onEvent: () => {},
          joinRoom: () => {},
          leaveRoom: () => {},
          sendMessage: () => {},
        };
      },
    });
    const statuses: ConsumerStatus[] = [];
    client.onStatusChange((s) => statuses.push(s));

    await client.connect("room1"); // must not throw
    expect(client.status).toEqual({ phase: "error", message: "wasm init failed", code: "JOIN_FAILED" });
  });

  it("disconnect() tears down the session and resets to idle", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    client.disconnect();
    expect(nodes[0].leaveCount).toBe(1);
    expect(client.status).toEqual({ phase: "idle" });
  });

  it("replaces the session when connecting to a different room", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    await client.connect("room2");
    expect(nodes).toHaveLength(2);
    expect(nodes[0].leaveCount).toBe(1);
    expect(nodes[1].joinedRooms).toEqual(["room2"]);
  });

  it("reuses the existing session for the same room", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    await client.connect("room1");
    expect(nodes).toHaveLength(1);
  });

  it("passes STT parameters through and resolves with the recognized text", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    const node = nodes[0];
    node.emit(
      EVENT_RAW,
      "prov1",
      encode({ v: 1, type: "provider_hello", services: ["chat", "stt"], models: ["whisper-1"] }),
    );

    const promise = client.requestStt("room1", {
      audio: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }),
      model: "whisper-1",
      fileName: "rec.webm",
    });
    await flushMicrotasks();

    const req = node.sentMessages().find((s) => s.msg?.type === "stt_request");
    expect(req?.toId).toBe("prov1");
    const sttMsg = req?.msg as { id: string; model?: string; fileName?: string };
    expect(sttMsg.model).toBe("whisper-1");
    expect(sttMsg.fileName).toBe("rec.webm");
    expect(sttMsg).not.toHaveProperty("extra");

    node.emit(EVENT_RAW, "prov1", encode({ v: 1, type: "stt_response", id: sttMsg.id, text: "hello" }));
    await expect(promise).resolves.toBe("hello");
  });

  it("applies requestTimeoutMs to chat requests", async () => {
    const { client, nodes } = makeClient({ requestTimeoutMs: 30 });
    await client.connect("room1");
    nodes[0].emit(EVENT_RAW, "prov1", encode({ v: 1, type: "provider_hello" }));

    await expect(client.requestChat("room1", [{ role: "user", content: "hi" }])).rejects.toThrow("timed out");
  });

  it("unions voices across providers into connected status, alongside models", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    const node = nodes[0];

    node.emit(
      EVENT_RAW,
      "prov1",
      encode({ v: 1, type: "provider_hello", services: ["chat", "tts"], models: ["m1"], voices: ["alloy", "verse"] }),
    );
    expect(client.status).toEqual({
      phase: "connected",
      providerId: "prov1",
      models: ["m1"],
      voices: ["alloy", "verse"],
      providers: [{ id: "prov1", models: ["m1"], voices: ["alloy", "verse"], services: ["chat", "tts"] }],
    });

    // A second provider advertising an overlapping + new voice extends the union (deduped).
    node.emit(
      EVENT_RAW,
      "prov2",
      encode({ v: 1, type: "provider_hello", services: ["chat", "tts"], voices: ["alloy", "coral"] }),
    );
    expect(client.status).toEqual({
      phase: "connected",
      providerId: "prov1",
      models: ["m1"],
      voices: ["alloy", "coral", "verse"],
      providers: [
        { id: "prov1", models: ["m1"], voices: ["alloy", "verse"], services: ["chat", "tts"] },
        { id: "prov2", models: undefined, voices: ["alloy", "coral"], services: ["chat", "tts"] },
      ],
    });
  });

  it("returns the models/voices union sorted regardless of provider arrival order", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    nodes[0].emit(EVENT_RAW, "prov1", encode({ v: 1, type: "provider_hello", services: ["chat", "tts"], models: ["zeta", "alpha"], voices: ["verse", "alloy"] }));
    nodes[0].emit(EVENT_RAW, "prov2", encode({ v: 1, type: "provider_hello", services: ["chat", "tts"], models: ["mid", "alpha"], voices: ["coral"] }));
    const status = client.status as { models?: string[]; voices?: string[] };
    expect(status.models).toEqual(["alpha", "mid", "zeta"]);
    expect(status.voices).toEqual(["alloy", "coral", "verse"]);
  });

  it("omits voices from connected status when no provider advertised any", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    nodes[0].emit(EVENT_RAW, "prov1", encode({ v: 1, type: "provider_hello", services: ["chat", "tts"] }));
    expect(client.status).toEqual({
      phase: "connected",
      providerId: "prov1",
      providers: [{ id: "prov1", models: undefined, voices: undefined, services: ["chat", "tts"] }],
    });
    expect((client.status as { voices?: string[] }).voices).toBeUndefined();
  });

  it("sends TTS requests to the provider", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    const node = nodes[0];
    node.emit(
      EVENT_RAW,
      "prov1",
      encode({ v: 1, type: "provider_hello", services: ["chat", "tts"], models: ["tts-1"] }),
    );

    const promise = client.requestTts("room1", { text: "hello", model: "tts-1", voice: "alloy" });
    await flushMicrotasks();
    const req = node.sentMessages().find((s) => s.msg?.type === "tts_request");
    const ttsMsg = req?.msg as TtsRequestMsg;
    expect(ttsMsg.text).toBe("hello");
    expect(ttsMsg.model).toBe("tts-1");
    expect(ttsMsg.voice).toBe("alloy");

    node.emit(
      EVENT_RAW,
      "prov1",
      encode({ v: 1, type: "tts_response", id: ttsMsg.id, seq: 0, data: "", last: true, mime: "audio/mpeg" }),
    );
    const blob = await promise;
    expect(blob.type).toBe("audio/mpeg");
  });

  it("binds TTS and raw STT replies and errors to the selected sender", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    const node = nodes[0];
    try {
      node.emit(EVENT_RAW, "provider", encode({ v: 1, type: "provider_hello", services: ["tts", "stt"] }));
      const tts = client.requestTts("room1", { text: "hello", extra: { instructions: "softly" } });
      const extra: [string, string][] = [["response_format", "srt"], ["include[]", "a"], ["include[]", "b"]];
      const stt = client.requestSttRaw("room1", { audio: new Blob(["sound"], { type: "audio/wav" }), fileName: "clip.wav", extra });
      await flushMicrotasks();
      const ttsReq = node.sentMessages().find(s => s.msg?.type === "tts_request")!.msg as TtsRequestMsg;
      const sttReq = node.sentMessages().find(s => s.msg?.type === "stt_request")!.msg as SttRequestMsg;
      expect(ttsReq.extra).toEqual({ instructions: "softly" });
      expect(sttReq).toMatchObject({ extra, fileName: "clip.wav" });
      node.emit(EVENT_RAW, "other", encode({ v: 1, type: "voice_error", id: ttsReq.id, message: "forged", code: "forbidden" }));
      node.emit(EVENT_RAW, "other", encode({ v: 1, type: "tts_response", id: ttsReq.id, seq: 0, last: true, data: "eA==", mime: "audio/wav" }));
      node.emit(EVENT_RAW, "other", encode({ v: 1, type: "stt_response", id: sttReq.id, text: "not selected" }));
      node.emit(EVENT_RAW, "provider", encode({ v: 1, type: "tts_response", id: ttsReq.id, seq: 0, last: true, data: "YQ==", mime: "audio/mpeg" }));
      node.emit(EVENT_RAW, "provider", encode({ v: 1, type: "stt_response", id: sttReq.id, text: "", raw: { seq: 0, data: "YQ==", last: false, contentType: "text/plain" } }));
      node.emit(EVENT_RAW, "provider", encode({ v: 1, type: "stt_response", id: sttReq.id, text: "", raw: { seq: 1, data: "YmM=", last: true, contentType: "text/plain" } }));
      expect(await (await tts).text()).toBe("a");
      expect(await stt).toEqual({ body: new Uint8Array([97, 98, 99]), contentType: "text/plain" });
    } finally { client.disconnect(); }
  });

  it("opts into raw STT by default and accepts a legacy text reply", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    try {
      const node = nodes[0];
      node.emit(EVENT_RAW, "legacy", encode({ v: 1, type: "provider_hello", services: ["stt"] }));
      const promise = client.requestSttRaw("room1", { audio: new Blob(["audio"]) });
      await flushMicrotasks();
      const msg = node.sentMessages().find(s => s.msg?.type === "stt_request")!.msg as SttRequestMsg;
      expect(msg.extra).toEqual([]);
      node.emit(EVENT_RAW, "legacy", encode({ v: 1, type: "stt_response", id: msg.id, text: "legacy" }));
      await expect(promise).resolves.toEqual({ text: "legacy" });
    } finally { client.disconnect(); }
  });

  it("forwards the STT extra from the string API and parses raw JSON text", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    try {
      const node = nodes[0];
      node.emit(EVENT_RAW, "provider", encode({ v: 1, type: "provider_hello", services: ["stt"] }));
      const extra: [string, string][] = [["response_format", "json"]];
      const promise = client.requestStt("room1", { audio: new Blob(["audio"]), extra });
      await flushMicrotasks();
      const msg = node.sentMessages().find(s => s.msg?.type === "stt_request")!.msg as SttRequestMsg;
      expect(msg.extra).toEqual(extra);
      node.emit(EVENT_RAW, "provider", encode({ v: 1, type: "stt_response", id: msg.id, text: "", raw: { seq: 0, data: "eyJ0ZXh0Ijoib2sifQ==", last: true, contentType: "application/json" } }));
      await expect(promise).resolves.toBe("ok");
    } finally { client.disconnect(); }
  });

  it("applies the opt-in TTS text ceiling and independent voice deadlines", async () => {
    vi.useFakeTimers();
    const { client, nodes } = makeClient({ requestTimeoutMs: 0, maxTtsTextChars: 10000, ttsRequestTimeoutMs: 20, sttRequestTimeoutMs: 40 });
    try {
      await client.connect("room1");
      const node = nodes[0];
      node.emit(EVENT_RAW, "provider", encode({ v: 1, type: "provider_hello", services: ["tts", "stt"] }));
      await expect(client.requestTts("room1", { text: "a".repeat(10001) })).rejects.toMatchObject({ code: "TTS_TEXT_TOO_LONG" });
      const tts = client.requestTts("room1", { text: "😀".repeat(4097) });
      const stt = client.requestSttRaw("room1", { audio: new Blob(["audio"]) });
      const ttsCheck = expect(tts).rejects.toMatchObject({ code: "TTS_TIMEOUT" });
      const sttCheck = expect(stt).rejects.toMatchObject({ code: "STT_TIMEOUT" });
      await flushMicrotasks();
      expect(node.sentMessages().filter(s => s.msg?.type === "tts_request")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(20);
      await ttsCheck;
      await vi.advanceTimersByTimeAsync(20);
      await sttCheck;
    } finally { client.disconnect(); vi.useRealTimers(); }
  });

  it("rejects raw STT on peer disconnect and all pending voice requests on room teardown", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    const node = nodes[0];
    try {
      node.emit(EVENT_RAW, "stt", encode({ v: 1, type: "provider_hello", services: ["stt"] }));
      node.emit(EVENT_RAW, "tts", encode({ v: 1, type: "provider_hello", services: ["tts"] }));
      const raw = client.requestSttRaw("room1", { audio: new Blob(["audio"]) });
      const speech = client.requestTts("room1", { text: "hello" });
      const rawCheck = expect(raw).rejects.toMatchObject({ code: "PROVIDER_DISCONNECTED" });
      const speechCheck = expect(speech).rejects.toMatchObject({ code: "PROVIDER_DISCONNECTED" });
      await flushMicrotasks();
      node.emit(EVENT_PEER_DISCONNECTED, "stt", null);
      await rawCheck;
      client.disconnect();
      await speechCheck;
      expect(client.status.phase).toBe("idle");
    } finally { client.disconnect(); }
  });

  it("merges modelInfo deterministically and withdraws metadata on new hello/disconnect", async () => {
    const { client, nodes } = makeClient();
    await client.connect("room1");
    const node = nodes[0];
    try {
      node.emit(EVENT_RAW, "z", encode({ v: 1, type: "provider_hello", models: ["m"], modelInfo: { m: { kind: "video", metered: true } } }));
      node.emit(EVENT_RAW, "a", encode({ v: 1, type: "provider_hello", models: ["m"], modelInfo: { m: { kind: "chat" } } }));
      expect(client.status).toMatchObject({ modelInfo: { m: { kind: "chat", metered: true } }, providers: [
        { id: "z", modelInfo: { m: { kind: "video", metered: true } } }, { id: "a", modelInfo: { m: { kind: "chat" } } },
      ] });
      node.emit(EVENT_PEER_DISCONNECTED, "a", null);
      expect(client.status).toMatchObject({ modelInfo: { m: { kind: "video", metered: true } } });
      node.emit(EVENT_RAW, "z", encode({ v: 1, type: "provider_hello", models: ["m"] }));
      expect(client.status).not.toHaveProperty("modelInfo");
    } finally { client.disconnect(); }
  });
});

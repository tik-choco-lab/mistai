import { describe, expect, it } from "vitest";
import {
  createSttRawAssembler, decode, encode, helloServices, isTtsTextWithinLimit,
  isValidSttExtra, isValidTtsExtra, mergeModelInfo, DEFAULT_TTS_TEXT_CHARS,
  MAX_TTS_TEXT_CHARS_DEVELOP, MAX_STT_RAW_CHUNK_BYTES, MAX_STT_RESPONSE_BYTES,
  MAX_VOICE_EXTRA_BYTES, MAX_STT_EXTRA_FIELDS, OAI_CHAT_SERVICE, OAI_RESPONSES_SERVICE,
  OAI_COMPLETIONS_SERVICE, OAI_MULTIPART_SERVICE,
  type ProtocolMessage, type ProviderHelloMsg, type SttRawChunk,
} from "../protocol.js";
import { bytesToBase64 } from "../base64.js";

const hello = { v: 1, type: "provider_hello" } as const;
const llm = { v: 1, type: "llm_request", id: "e", messages: [{ role: "user", content: "hi" }] } as const;
const tts = { v: 1, type: "tts_request", id: "a", text: "hi" } as const;
const stt = { v: 1, type: "stt_request", id: "a", seq: 0, data: "AA==", last: true, mime: "audio/wav" } as const;
const sttResponse = { v: 1, type: "stt_response", id: "a", text: "" } as const;
const raw = { seq: 0, data: "YWJj", last: true, contentType: "text/plain; charset=utf-8" } as const;
const oaiResponse = { v: 1, type: "oai_response", id: "e", seq: 0, last: true, data: "" } as const;
const read = (value: unknown) => decode(JSON.stringify(value));
const wire = (msg: ProtocolMessage): unknown => JSON.parse(new TextDecoder().decode(encode(msg)));
function roundTrip(msg: ProtocolMessage): void {
  expect(wire(msg)).toEqual(msg);
  expect(decode(encode(msg))).toEqual(msg);
}

describe("mistl develop v1 defensive decoding (spec ⑤)", () => {
  // develop:src/ai/protocol.rs:1104-1123, 746-761, 2204-2227; spec ⑤.
  it("handles all four spec vectors", () => {
    expect(read({ ...llm, reasoning_effort: false })).toBeNull();
    expect(read({ v: 1, type: "oai_error", id: "e", message: "bad", code: 42 })).toBeNull();
    expect(read({ ...oaiResponse, status: 65536 })).toBeNull();
    expect(read({ v: 1, type: "llm_error", id: "e", message: "bad", code: 42 }))
      .toEqual({ v: 1, type: "llm_error", id: "e", message: "bad" });
  });

  // develop:src/ai/protocol.rs:1104-1123.
  it.each([undefined, "none", "max", "future-effort", ""])("preserves reasoning_effort %s", effort => {
    const msg = { ...llm, messages: [{ role: "user" as const, content: "hello" }],
      ...(effort === undefined ? {} : { reasoning_effort: effort }) };
    roundTrip(msg);
  });

  it.each([false, 42, null, [], {}])("rejects non-string strict fields (%j)", value => {
    const oaiRequest = { v: 1, type: "oai_request", id: "o", seq: 0, last: true, data: "" };
    // develop:src/ai/protocol.rs:650-659, 737-761, 792-810, 821-834, 845-849, 897-903.
    for (const [msg, fields] of [
      [llm, ["model", "reasoning_effort"]],
      [{ v: 1, type: "llm_response_done", id: "a" }, ["content"]],
      [tts, ["model", "voice"]], [stt, ["model", "fileName"]],
      [oaiRequest, ["path", "method", "contentType"]], [oaiResponse, ["contentType"]],
      [{ v: 1, type: "oai_error", id: "e", message: "bad" }, ["code"]],
    ] as const) {
      for (const field of fields) expect(read({ ...msg, [field]: value })).toBeNull();
    }
    for (const type of ["llm_error", "voice_error"]) {
      const msg = { v: 1, type, id: "a1", message: "nope" };
      expect(read({ ...msg, code: value })).toEqual(msg);
    }
  });

  // develop:src/ai/protocol.rs:662-671, 746-755, 2052-2068; JS-safe bound from spec ⑤.
  it.each([-1, 1.5, null, "0", 9007199254740992])("rejects invalid seq %s for every chunk", seq => {
    for (const msg of [
      { v: 1, type: "llm_response_chunk", id: "a1", delta: "x" },
      { v: 1, type: "tts_response", id: "a1", data: "AAAA", last: true, mime: "audio/mpeg" },
      stt, { ...oaiResponse, type: "oai_request" }, oaiResponse,
    ]) expect(read({ ...msg, seq })).toBeNull();
    expect(read({ ...sttResponse, raw: { ...raw, seq } })).toBeNull();
  });
  it("accepts the maximum safe sequence", () => {
    roundTrip({ ...oaiResponse, seq: Number.MAX_SAFE_INTEGER });
    roundTrip({ ...sttResponse, raw: { ...raw, seq: Number.MAX_SAFE_INTEGER } });
    expect(decode('{"v":1,"type":"llm_response_chunk","id":"a1","delta":"x","seq":9007199254740993}')).toBeNull();
  });
  it.each([0, 200, 65535])("accepts u16 status %s", status => roundTrip({ ...oaiResponse, status }));
  it.each([-1, 200.5, 65536, 9007199254740992, null, "200", false])("rejects invalid status %s", status => {
    expect(read({ ...oaiResponse, status })).toBeNull();
  });

  // develop:src/ai/protocol.rs:1126-1149.
  it("validates OAI fields and camelCase metadata", () => {
    const msg = { v: 1, type: "oai_request", id: "o", seq: 0, last: true, data: "", path: "/models",
      method: "GET", contentType: "application/json" } as const;
    roundTrip(msg);
    for (const [field, value] of [["seq", -1], ["last", 1], ["data", null], ["contentType", false]]) {
      expect(read({ ...msg, [field as string]: value })).toBeNull();
    }
  });

  // develop:src/ai/protocol.rs:1050-1098, 1771-1848, 856.
  it("preserves valid TTS options and ignores invalid hints individually", () => {
    for (const response_format of ["mp3", "opus", "aac", "flac", "wav", "pcm"]) {
      for (const speed of [0.25, 1, 4]) roundTrip({ ...tts, speed, response_format });
    }
    for (const speed of [-1, 0.24, 4.01, "1.0", null, true]) {
      for (const response_format of ["unknown", "MP3", 42, null]) {
        expect(read({ ...tts, speed, response_format })).toEqual(tts);
      }
    }
    for (const lang of [42, null, false, []]) expect(read({ ...tts, lang })).toEqual(tts);
    for (const lang of ["", "ja-JP", "en"]) roundTrip({ ...tts, voice: "alloy", lang });
    expect(wire({ ...tts, speed: Infinity, response_format: "MP3" })).toEqual(tts);
  });

  // develop:src/ai/protocol.rs:2099-2201, 2230-2242, 2442-2448.
  it("filters advertisements but preserves explicit emptiness and unknown services", () => {
    for (const field of ["models", "services", "voices"]) {
      for (const value of [42, "not-an-array", null, {}]) expect(read({ ...hello, [field]: value })).toEqual(hello);
      expect(read({ ...hello, [field]: ["chat", 42, null, "", "future-service"] }))
        .toEqual({ ...hello, [field]: ["chat", "future-service"] });
      expect(read({ ...hello, [field]: [] })).toEqual({ ...hello, [field]: [] });
    }
    const services = ["chat", OAI_CHAT_SERVICE, OAI_RESPONSES_SERVICE, OAI_COMPLETIONS_SERVICE, OAI_MULTIPART_SERVICE, "future-service"];
    expect(services).toEqual(["chat", "oai_chat", "oai_responses", "oai_completions", "oai_multipart", "future-service"]);
    roundTrip({ ...hello, services });
    expect(helloServices(read({ ...hello, services: 42 }) as ProviderHelloMsg)).toEqual(["chat"]);
    expect(helloServices(read(hello) as ProviderHelloMsg)).toEqual(["chat"]);
    expect(helloServices(read({ ...hello, services: [] }) as ProviderHelloMsg)).toEqual([]);
  });

  // develop:src/ai/protocol.rs:2412-2439. Keep the tool extension strict and opaque.
  it("does not regress tool field validation", () => {
    for (const fields of [{ tool_calls: "nope" }, { tool_call_id: 5 }, { tool_calls: null }, { tool_call_id: null }]) {
      expect(read({ ...llm, messages: [{ ...llm.messages[0], ...fields }] })).toBeNull();
    }
    for (const fields of [{ tools: {} }, { tool_choice: 3 }, { tools: null }, { tool_choice: null }]) {
      expect(read({ ...llm, ...fields })).toBeNull();
    }
    expect(read({ ...llm, tools: [], tool_choice: "none" })).not.toBeNull();
    expect(read({ v: 1, type: "llm_response_done", id: "a", tool_calls: "x" })).toBeNull();
    roundTrip({ ...llm, messages: [{ role: "tool", content: "r", tool_call_id: "c" }] });
    expect(read({ ...llm, messages: [{ role: "function", content: "r" }] })).toBeNull();
  });

  // develop:src/ai/protocol.rs:2017-2096, 2245-2274 (legacy vectors).
  it("preserves legacy wire acceptance and rejects malformed messages", () => {
    for (const json of [
      "not json", "[1,2,3]", '"just a string"', "42",
      '{"v":2,"type":"consumer_hello"}', '{"type":"consumer_hello"}',
      '{"v":1,"type":"not_a_real_type"}', '{"v":1,"type":"llm_error","id":"","message":"x"}',
      '{"v":1,"type":"llm_response_chunk","id":"a1","delta":"x","seq":-1}',
      '{"v":1,"type":"llm_response_chunk","id":"a1","delta":"x","seq":1.5}',
      '{"v":1,"type":"tts_response","id":"a1","data":"AAAA","last":true,"mime":"audio/mpeg"}',
      '{"v":1,"type":"llm_request","id":"a1","messages":[{"role":"admin","content":"hi"}]}',
      '{"v":1,"type":"llm_request","id":"a1","messages":[]}', '{"v":1,"type":"llm_request","id":"a1"}',
      '{"v":1,"type":"llm_request","id":"a1","messages":[{"role":"user","content":"hi"}],"model":42}',
    ]) expect(decode(json)).toBeNull();
    expect(decode('{"v":1,"type":"consumer_hello","unexpected":"field","another":123}'))
      .toEqual({ v: 1, type: "consumer_hello" });
    roundTrip({ v: 1, type: "llm_response_chunk", id: "a1", delta: "x" });
    roundTrip({ v: 1, type: "llm_response_done", id: "a1" });
  });
});

describe("error codes (spec ③)", () => {
  it("retains the three spec vectors", () => {
    // develop:src/ai/protocol.rs:1671-1678.
    roundTrip({ v: 1, type: "voice_error", id: "a1", message: "no voice here", code: "unsupported_service" });
    // develop:src/ai/oai_tunnel.rs:3915-3918.
    roundTrip({ v: 1, type: "oai_error", id: "o1", message: "model_not_shared", code: "model_not_shared" });
    // develop:src/ai/provider.rs:1707-1708.
    roundTrip({ v: 1, type: "llm_error", id: "a1", message: "Usage limit exceeded", code: "usage_limit_exceeded" });
  });
  it("keeps any string, including unknown codes", () => {
    for (const type of ["llm_error", "voice_error", "oai_error"] as const) {
      for (const code of ["forbidden", "request_rejected", "request_too_large", "unsupported_path", "future_code", ""]) {
        roundTrip({ v: 1, type, id: "a1", message: "x", code });
      }
    }
  });
});

describe("modelInfo (spec ⑥)", () => {
  // develop:src/ai/protocol.rs:1167-1222.
  it("round-trips metadata and serializes metered only when true", () => {
    roundTrip({ ...hello, models: ["video-model"], services: ["chat", "oai"], modelInfo: {
      "video-model": { kind: "video", metered: true }, "image-model": { kind: "image" },
    } });
    const modelInfo = { "video-model": { kind: "video", metered: true }, "image-model": { kind: "image" },
      "music-model": { metered: true }, "unknown-model": {} };
    const msg = { ...hello, models: Object.keys(modelInfo), modelInfo };
    roundTrip(msg);
    expect(wire({ ...msg, modelInfo: { ...modelInfo, "image-model": { kind: "image", metered: false } } })).toEqual(msg);
    expect(wire({ ...hello, modelInfo: {} })).toEqual(hello);
  });

  // develop:src/ai/protocol.rs:1225-1296.
  it("filters bad keys, entries and fields without losing valid metadata", () => {
    for (const value of [null, true, "invalid", []]) expect(read({ ...hello, modelInfo: value })).toEqual(hello);
    expect(read({ ...hello, modelInfo: {
      "": { kind: "video" }, ["a".repeat(513)]: { kind: "video" }, ["é".repeat(257)]: { kind: "video" },
      "bad-entry": 42, "bad-entry-2": [], "bad-entry-3": null,
      "video-model": { kind: "video", metered: true, future: 42 },
      "bad-kind": { kind: "Video", metered: true }, "long-kind": { kind: "a".repeat(33) }, "empty-kind": { kind: "" },
      "wrong-types": { kind: 42, metered: "true" }, "number-metered": { metered: 1 },
      "future-model": { kind: "custom_kind_2", metered: false }, ["a".repeat(512)]: { kind: "a".repeat(32) },
      ["é".repeat(256)]: { kind: "3d" }, newline: { kind: "chat\n" },
    } })).toEqual({ ...hello, modelInfo: {
      "video-model": { kind: "video", metered: true }, "bad-kind": { metered: true }, "long-kind": {}, "empty-kind": {},
      "wrong-types": {}, "number-metered": {}, "future-model": { kind: "custom_kind_2" },
      ["a".repeat(512)]: { kind: "a".repeat(32) }, ["é".repeat(256)]: { kind: "3d" }, newline: {},
    } });
  });

  // develop:src/ai/consumer.rs:411-425 (BTreeMap node-id order).
  it("merges by node ID, fills absent kind and ORs metered without mutation", () => {
    const entries = [
      { nodeId: "c", modelInfo: { m: { kind: "video", metered: true }, n: { kind: "music" } } },
      { nodeId: "a", modelInfo: { m: { kind: "CHAT" }, n: { kind: "image", metered: false } } },
      { nodeId: "b", modelInfo: { m: { kind: "chat" }, n: { metered: true } } },
      { nodeId: "legacy" },
    ];
    const before = structuredClone(entries);
    expect(mergeModelInfo(entries)).toEqual({ m: { kind: "chat", metered: true }, n: { kind: "image", metered: true } });
    expect(entries).toEqual(before);
    expect(mergeModelInfo([...entries].reverse())).toEqual(mergeModelInfo(entries));
    expect(mergeModelInfo([])).toEqual({});
  });
  it("treats prototype-named model ids as opaque own keys", () => {
    const msg = decode('{"v":1,"type":"provider_hello","modelInfo":{"__proto__":{"kind":"chat"},"constructor":{"metered":true}}}') as ProviderHelloMsg;
    const expected = { ["__proto__"]: { kind: "chat" }, constructor: { metered: true } };
    expect(msg.modelInfo).toEqual(expected);
    expect(mergeModelInfo([{ nodeId: "a", modelInfo: msg.modelInfo }])).toEqual(expected);
    roundTrip(msg);
  });
});

describe("audio extensions (spec ⑪)", () => {
  // develop:src/ai/protocol.rs:998-1019; spec ⑪.
  it("round-trips extras and raw responses, retaining legacy omissions", () => {
    const extra = { instructions: "speak softly", voice: { id: "speaker" }, stream_format: "sse" };
    roundTrip({ ...tts, extra });
    roundTrip({ ...tts, id: "t1", text: "hello", model: "speech-model", extra });
    roundTrip({ ...stt, extra: [["timestamp_granularities[]", "word"], ["timestamp_granularities[]", "segment"]] });
    roundTrip({ ...stt, data: "AAAA", model: "stt-model", fileName: "clip.wav", extra: [["response_format", "srt"], ["include[]", "logprobs"]] });
    roundTrip({ ...sttResponse, raw });
    roundTrip(tts);
    roundTrip(stt);
    roundTrip({ ...sttResponse, text: "hello" });
    roundTrip({ ...stt, extra: [] });
    expect(wire({ ...tts, extra: {} })).toEqual(tts);
  });

  // develop:src/ai/protocol.rs:266-313, 1022-1047.
  it("enforces TTS and STT extra shape, count, UTF-8 serialization cap and seq=0", () => {
    for (const extra of [null, [1, 2], 42, "x", { instructions: "a".repeat(MAX_VOICE_EXTRA_BYTES) }, { x: "é".repeat(4096) }]) {
      expect(isValidTtsExtra(extra)).toBe(false);
      expect(read({ ...tts, extra })).toBeNull();
    }
    const maxTts = { x: "a".repeat(MAX_VOICE_EXTRA_BYTES - 8) };
    expect(isValidTtsExtra(maxTts)).toBe(true);
    roundTrip({ ...tts, extra: maxTts });
    for (const extra of [null, {}, [["prompt", "a".repeat(MAX_VOICE_EXTRA_BYTES)]], [["x", "é".repeat(4096)]],
      Array.from({ length: MAX_STT_EXTRA_FIELDS + 1 }, () => ["include[]", "a"]),
      [["model", "wrong-model"]], [["file", "not-a-file"]], [["", "x"]], [["x", 1]], [["x"]], [["x", "y", "z"]]]) {
      expect(isValidSttExtra(extra)).toBe(false);
      expect(read({ ...stt, extra })).toBeNull();
    }
    const maxFields: [string, string][] = Array.from({ length: MAX_STT_EXTRA_FIELDS }, () => ["include[]", "a"]);
    roundTrip({ ...stt, extra: maxFields });
    const maxStt: [string, string][] = [["x", "a".repeat(MAX_VOICE_EXTRA_BYTES - 10)]];
    expect(isValidSttExtra(maxStt)).toBe(true);
    roundTrip({ ...stt, extra: maxStt });
    expect(read({ ...stt, seq: 1, extra: [] })).toBeNull();
    expect(read({ ...stt, seq: 1, extra: [["prompt", "hi"]] })).toBeNull();
    expect(isValidTtsExtra(new Date(0))).toBe(false);
    expect(isValidSttExtra(new Array(1))).toBe(false);
  });

  // develop:src/ai/protocol.rs:931-956, 1037-1046.
  it("validates all four raw fields and bounds text and raw chunk sizes", () => {
    for (const field of Object.keys(raw)) {
      const incomplete = { ...raw } as Record<string, unknown>;
      delete incomplete[field];
      expect(read({ ...sttResponse, raw: incomplete })).toBeNull();
      expect(read({ ...sttResponse, raw: { ...raw, [field]: null } })).toBeNull();
    }
    for (const bad of [null, [], 1, { ...raw, last: 1 }, { ...raw, data: [] }]) {
      expect(read({ ...sttResponse, raw: bad })).toBeNull();
    }
    for (const contentType of ["", " ", "text/plain\r\nX-Test: invalid", "a\t", "é", "a".repeat(257)]) {
      expect(read({ ...sttResponse, raw: { ...raw, contentType } })).toBeNull();
    }
    roundTrip({ ...sttResponse, raw: { ...raw, contentType: "a".repeat(256) } });
    const maxChunk = "A".repeat(MAX_STT_RAW_CHUNK_BYTES / 3 * 4);
    roundTrip({ ...sttResponse, raw: { ...raw, data: maxChunk } });
    expect(read({ ...sttResponse, raw: { ...raw, data: maxChunk + "A" } })).toBeNull();
    roundTrip({ ...sttResponse, text: "é".repeat(MAX_STT_RESPONSE_BYTES / 2) });
    expect(read({ ...sttResponse, text: "é".repeat(MAX_STT_RESPONSE_BYTES / 2 + 1) })).toBeNull();
  });

  // main/develop:src/ai/tts.rs:36, develop:src/ai/tts.rs:115-122.
  it("uses Unicode code points and a main-compatible default, with develop opt-in", () => {
    expect(DEFAULT_TTS_TEXT_CHARS).toBe(4096);
    expect(MAX_TTS_TEXT_CHARS_DEVELOP).toBe(10000);
    expect(isTtsTextWithinLimit("😀".repeat(4096))).toBe(true);
    expect(isTtsTextWithinLimit("😀".repeat(4097))).toBe(false);
    expect(isTtsTextWithinLimit("😀".repeat(10000), MAX_TTS_TEXT_CHARS_DEVELOP)).toBe(true);
    expect(isTtsTextWithinLimit("😀".repeat(10001), MAX_TTS_TEXT_CHARS_DEVELOP)).toBe(false);
    expect(isTtsTextWithinLimit("e\u0301", 1)).toBe(false);
  });
});

describe("STT raw assembler", () => {
  // develop:src/ai/voice_consumer.rs:206-252.
  it("decodes each padded chunk independently, requires completion and accepts empty final chunks", () => {
    const assembler = createSttRawAssembler();
    expect(assembler.push({ ...raw, data: "YQ==", last: false })).toBeNull();
    expect(assembler.push({ ...raw, seq: 1, data: "YmM=" })).toEqual({ body: new Uint8Array([97, 98, 99]), contentType: raw.contentType });
    expect(() => assembler.push({ ...raw, seq: 2 })).toThrow();
    expect(createSttRawAssembler().push({ ...raw, data: "" })).toEqual({ body: new Uint8Array(), contentType: raw.contentType });
  });
  it.each([
    { seq: 1 }, { data: "", last: false }, { data: "YQ" }, { data: "YR==" }, { data: "Y Q==" },
    { data: "!" }, { data: "A".repeat(MAX_STT_RAW_CHUNK_BYTES / 3 * 4 + 4) }, { contentType: " " },
  ])("rejects malformed first chunk %j", (fields: Partial<SttRawChunk>) => {
    const assembler = createSttRawAssembler();
    expect(() => assembler.push({ ...raw, ...fields })).toThrow();
    expect(() => assembler.push(raw)).toThrow();
  });
  it("rejects gaps, duplicates and MIME changes", () => {
    for (const chunk of [{ ...raw, seq: 2 }, { ...raw, seq: 0 }, { ...raw, seq: 1, contentType: "application/json" }]) {
      const assembler = createSttRawAssembler();
      expect(assembler.push({ ...raw, last: false })).toBeNull();
      expect(() => assembler.push(chunk)).toThrow();
    }
  });
  it("enforces the cumulative 1 MiB bound including the exact boundary", () => {
    const data = bytesToBase64(new Uint8Array(MAX_STT_RAW_CHUNK_BYTES));
    const fullCount = Math.floor(MAX_STT_RESPONSE_BYTES / MAX_STT_RAW_CHUNK_BYTES);
    const remaining = MAX_STT_RESPONSE_BYTES % MAX_STT_RAW_CHUNK_BYTES;
    for (const overflow of [0, 1]) {
      const assembler = createSttRawAssembler();
      for (let seq = 0; seq < fullCount; seq++) {
        expect(assembler.push({ ...raw, seq, data, last: false })).toBeNull();
      }
      const finish = () => assembler.push({ ...raw, seq: fullCount, data: bytesToBase64(new Uint8Array(remaining + overflow)) });
      if (overflow) expect(finish).toThrow();
      else expect(finish()?.body.length).toBe(MAX_STT_RESPONSE_BYTES);
    }
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  VoiceConsumerService, MAX_TTS_TEXT_CHARS, MAX_STT_INPUT_BYTES, MAX_TTS_AUDIO_BYTES,
  MAX_PENDING_VOICE_REQUESTS, type SttOptions, type TtsOptions,
} from "../voice-consumer.js";
import {
  VoiceProviderService, buildTtsUpstreamBody, buildSttUpstreamForm, synthesizeVoiceUpstream,
  transcribeVoiceUpstream, createVoiceInferenceLimiter, MAX_CONCURRENT_STT_STREAMS,
  MAX_STT_STREAMS_PER_PEER, STT_BUFFER_IDLE_MS, TTS_UPSTREAM_TIMEOUT_MS, STT_UPSTREAM_TIMEOUT_MS,
  MAX_AUDIO_BASE64_CHARS as MAX_UPLOAD_BASE64_CHARS,
} from "../voice-provider.js";
import { base64ToBytesStrict, bytesToBase64 } from "../base64.js";
import {
  decode, encode, MAX_STT_RAW_CHUNK_BYTES, MAX_STT_RESPONSE_BYTES,
  type ProtocolMessage, type SttRequestMsg, type SttResponseMsg,
  type TtsRequestMsg,
} from "../protocol.js";
import { MistaiError } from "../errors.js";

const utf8 = (text: string) => new TextEncoder().encode(text);
const audio = new Blob([utf8("audio")], { type: "audio/wav" });
const target = { baseUrl: "https://upstream.example/v1/", model: "resolved-model", apiKey: "key" };
const tts = { v: 1, type: "tts_request", id: "t", text: "hello" } as const;
const stt = { v: 1, type: "stt_request", id: "a", seq: 0, data: "AAAA", last: true, mime: "audio/wav" } as const;
const rawChunk = { seq: 0, data: "YWJj", last: true, contentType: "text/plain; charset=utf-8" } as const;
const extra: NonNullable<SttOptions["extra"]> = [
  ["response_format", "srt"], ["include[]", "logprobs"], ["include[]", "segments"],
];
const synthesize = async () => ({ blob: audio, mime: audio.type });
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
afterEach(() => vi.useRealTimers());

describe("mistl develop TTS", () => {
  it("counts code points, defaults to 4096 and caps opt-in at 10000", async () => {
    expect(MAX_TTS_TEXT_CHARS).toBe(4096);
    const makeConsumer = (limit?: number) => {
      const send = vi.fn((_to: string, msg: ProtocolMessage) => {
        if (msg.type === "tts_request") consumer.handleMessage("owner", {
          v: 1, type: "tts_response", id: msg.id, seq: 0, data: "AA==", last: true, mime: "audio/mpeg",
        });
      });
      const consumer = new VoiceConsumerService(send, { maxTtsTextChars: limit });
      return { consumer, send };
    };
    const { consumer, send } = makeConsumer();
    await expect(consumer.requestTts("owner", { text: "😀".repeat(4096) })).resolves.toBeInstanceOf(Blob);
    await expect(consumer.requestTts("owner", { text: "あ".repeat(4097) })).rejects.toMatchObject({ code: "TTS_TEXT_TOO_LONG" });
    expect(send).toHaveBeenCalledTimes(1);
    const develop = makeConsumer(10000).consumer;
    await expect(develop.requestTts("owner", { text: "あ😀".repeat(5000) })).resolves.toBeInstanceOf(Blob);
    await expect(makeConsumer(20000).consumer.requestTts("owner", { text: "😀".repeat(10001) }))
      .rejects.toMatchObject({ code: "TTS_TEXT_TOO_LONG" });
  });

  // Port of voice_consumer.rs::tts_network_auto_omits_model_and_reassembles_audio.
  it("transmits the spec extra vector and reassembles independently padded TTS chunks", async () => {
    const fields = { instructions: "speak softly", voice: { id: "speaker" }, stream_format: "sse" };
    const sent: ProtocolMessage[] = [];
    const consumer = new VoiceConsumerService((_to, msg) => sent.push(decode(encode(msg))!));
    const result = consumer.requestTts("owner", {
      text: "hello", model: "network-auto", lang: "en", speed: 1.25, responseFormat: "opus", extra: fields,
    });
    const req = sent[0] as TtsRequestMsg;
    expect(req).toEqual({ ...tts, id: req.id, lang: "en", speed: 1.25, response_format: "opus", extra: fields });
    const reply = { v: 1, type: "tts_response", id: req.id, seq: 0, last: false, mime: "audio/wav", data: "aGVsbG8=" } as const;
    consumer.handleMessage("stranger", { ...reply, last: true });
    consumer.handleMessage("owner", reply);
    consumer.handleMessage("owner", reply); // duplicate is ignored
    consumer.handleMessage("owner", { ...reply, seq: 1, data: "IHdvcmxk", last: true });
    expect(await (await result).text()).toBe("hello world");
  });

  it.each([null, [], "not an object", 1, { instructions: "あ".repeat(3000) }])(
    "rejects invalid or oversized TTS extra before sending (%j)", async value => {
      const send = vi.fn();
      const consumer = new VoiceConsumerService(send);
      await expect(consumer.requestTts("owner", { text: "hello", extra: value as TtsOptions["extra"] }))
        .rejects.toMatchObject({ code: "REQUEST_REJECTED" });
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("enforces the develop provider text limit and passes extra to the resolved upstream callback", async () => {
    const sent: ProtocolMessage[] = [];
    const fn = vi.fn(synthesize);
    const provider = new VoiceProviderService((_to, msg) => sent.push(msg), fn, async () => "text");
    const fields = { instructions: "speak softly", voice: { id: "speaker" }, stream_format: "sse" };
    await provider.handleMessage("peer", { ...tts, model: "speech-model", extra: fields });
    expect(fn).toHaveBeenCalledWith("hello", "speech-model", undefined, undefined, { extra: fields });
    await provider.handleMessage("peer", { ...tts, text: "😀".repeat(10001) });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sent.at(-1)).toMatchObject({ type: "voice_error", code: "request_too_large" });
  });

  it("accepts exactly 8 KiB of serialized TTS extra and rejects one byte more", async () => {
    const send = vi.fn((_to: string, msg: ProtocolMessage) => {
      if (msg.type === "tts_request") consumer.handleMessage("owner", {
        v: 1, type: "tts_response", id: msg.id, seq: 0, data: "AA==", last: true, mime: "audio/wav",
      });
    });
    const consumer = new VoiceConsumerService(send);
    const atLimit = { x: "a".repeat(8192 - 8) };
    expect(utf8(JSON.stringify(atLimit)).length).toBe(8192);
    await expect(consumer.requestTts("owner", { text: "hello", extra: atLimit })).resolves.toBeInstanceOf(Blob);
    await expect(consumer.requestTts("owner", { text: "hello", extra: { x: atLimit.x + "a" } }))
      .rejects.toMatchObject({ code: "REQUEST_REJECTED" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("enforces the 32 MiB raw TTS audio ceiling on both sides", async () => {
    const sent: ProtocolMessage[] = [];
    const consumer = new VoiceConsumerService((_to, msg) => sent.push(msg));
    const result = consumer.requestTts("owner", { text: "hello" });
    const data = bytesToBase64(new Uint8Array(9 * 1024));
    const count = Math.floor(MAX_TTS_AUDIO_BYTES / (9 * 1024));
    for (let seq = 0; seq <= count; seq++) {
      consumer.handleMessage("owner", { v: 1, type: "tts_response", id: (sent[0] as TtsRequestMsg).id,
        seq, data, last: seq === count, mime: "audio/wav" });
    }
    await expect(result).rejects.toMatchObject({ code: "TTS_AUDIO_TOO_LARGE" });
    const provider = new VoiceProviderService((_to, msg) => sent.push(msg),
      async () => ({ blob: new Blob([new Uint8Array(MAX_TTS_AUDIO_BYTES + 1)]), mime: "audio/wav" }),
      async () => "text");
    await provider.handleMessage("peer", tts);
    expect(sent.at(-1)).toMatchObject({ type: "voice_error", message: expect.stringContaining("maximum allowed size") });
  });

  // Port of tts.rs::{extras_preserve_known_fields_and_pass_through_extensions,
  // object_voice_overrides_resolved_default_and_extra_size_is_bounded,
  // build_body_maps_fields_and_honors_speed_and_explicit_format}.
  it("merges extensions without overriding resolved fields; object-form voice is the exception", () => {
    const fields = { model: "other", input: "other", voice: "other", speed: 2, response_format: "wav",
      keep_alive: "10m", vendor_options: { seed: 7 }, stream_format: "sse" };
    expect(buildTtsUpstreamBody("model", "hello", "alloy", { extra: fields })).toEqual({
      model: "model", input: "hello", voice: "alloy", response_format: "wav",
      keep_alive: "10m", vendor_options: { seed: 7 }, stream_format: "sse",
    });
    expect(buildTtsUpstreamBody("model", "hello", undefined, { extra: fields })).not.toHaveProperty("voice");
    expect(buildTtsUpstreamBody("model", "hello", "alloy", {
      extra: { ...fields, voice: { id: "speaker" } }, speed: 1.25, responseFormat: "opus",
    })).toMatchObject({ model: "model", input: "hello", voice: { id: "speaker" }, response_format: "opus", speed: 1.25 });
    expect(buildTtsUpstreamBody("model", "hello")).toEqual({ model: "model", input: "hello", response_format: "mp3" });
    expect(buildTtsUpstreamBody("model", "あ".repeat(10000), "").voice).toBeUndefined();
    expect(() => buildTtsUpstreamBody("model", "", "alloy")).toThrow("non-empty");
    expect(() => buildTtsUpstreamBody(" ", "hello")).toThrow("model");
    expect(() => buildTtsUpstreamBody("model", "😀".repeat(10001))).toThrow("10000");
    expect(() => buildTtsUpstreamBody("model", "hello", "", { extra: { instructions: "a".repeat(8192) } })).toThrow("oversized");
    for (const speed of [0.25, 1, 4]) expect(buildTtsUpstreamBody("model", "hello", "", { speed }).speed).toBe(speed);
    for (const speed of [0.24, 4.01, NaN, Infinity, -Infinity]) {
      expect(() => buildTtsUpstreamBody("model", "hello", "", { speed })).toThrow("speed");
    }
  });
});

describe("mistl develop STT", () => {
  it("sends the spec vector on seq 0 and accepts independently encoded raw chunks", async () => {
    const sent: ProtocolMessage[] = [];
    const consumer = new VoiceConsumerService((_to, msg) => sent.push(decode(encode(msg))!));
    const result = consumer.requestSttRaw("owner", new Blob([new Uint8Array(3)], { type: "audio/wav" }), {
      model: "stt-model", fileName: "clip.wav", extra: extra.slice(0, 2),
    });
    await flush();
    const req = sent[0] as SttRequestMsg;
    expect(req).toEqual({ ...stt, id: req.id, model: "stt-model", fileName: "clip.wav", extra: extra.slice(0, 2) });
    consumer.handleMessage("owner", decode(encode({ v: 1, type: "stt_response", id: req.id, text: "", raw: rawChunk }))!);
    expect(await result).toEqual({ body: utf8("abc"), contentType: rawChunk.contentType });
  });

  // Port of voice_consumer.rs::stt_metadata_is_sent_once_and_raw_response_is_reassembled.
  it("round-trips duplicate ordered multipart fields and 3 KiB / 9 KiB upload chunks", async () => {
    const input = new Uint8Array(12 * 1024 + 1).map((_, i) => i % 256);
    const output = new Uint8Array(2 * MAX_STT_RAW_CHUNK_BYTES + 1).map((_, i) => i % 251);
    const uploads: SttRequestMsg[] = [];
    const replies: SttResponseMsg[] = [];
    const transcribe = vi.fn(async (blob: Blob) => {
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(input);
      return { body: output, contentType: "application/x-subrip" };
    });
    const provider = new VoiceProviderService((_to, msg) => {
      const decoded = decode(encode(msg))!;
      if (decoded.type === "stt_response") replies.push(decoded);
      consumer.handleMessage("owner", decoded);
    }, synthesize, transcribe);
    const consumer = new VoiceConsumerService((_to, msg) => {
      const decoded = decode(encode(msg))!;
      if (decoded.type === "stt_request") uploads.push(decoded);
      void provider.handleMessage("peer", decoded);
    });
    expect(await consumer.requestSttRaw("owner", new Blob([input], { type: "audio/wav" }), {
      model: "stt-model", fileName: "clip.wav", extra,
    })).toEqual({ body: output, contentType: "application/x-subrip" });
    expect(uploads.map(msg => base64ToBytesStrict(msg.data).length)).toEqual([3 * 1024, 9 * 1024, 1]);
    expect(uploads.map(msg => msg.last)).toEqual([false, false, true]);
    expect(uploads[0]).toMatchObject({ extra, model: "stt-model", fileName: "clip.wav" });
    for (const msg of uploads.slice(1)) {
      expect(msg).not.toHaveProperty("extra");
      expect(msg).not.toHaveProperty("model");
      expect(msg).not.toHaveProperty("fileName");
    }
    expect(transcribe).toHaveBeenCalledWith(expect.any(Blob), "audio/wav", "stt-model", "clip.wav", extra);
    expect(replies.map(msg => msg.raw!.seq)).toEqual([0, 1, 2]);
    expect(replies.map(msg => base64ToBytesStrict(msg.raw!.data).length)).toEqual([9 * 1024, 9 * 1024, 1]);
    expect(replies.every(msg => msg.text === "")).toBe(true);
  });

  it("opts into raw with [] but works with an old text-only provider", async () => {
    const sent: SttRequestMsg[] = [];
    const consumer = new VoiceConsumerService((_to, msg) => {
      if (msg.type !== "stt_request") return;
      sent.push(msg);
      if (msg.last) consumer.handleMessage("owner", { v: 1, type: "stt_response", id: msg.id, text: "legacy transcript" });
    });
    expect(await consumer.requestSttRaw("owner", new Blob([new Uint8Array(9 * 1024 + 1)]), { model: "network-auto" }))
      .toEqual({ text: "legacy transcript" });
    expect(sent.map(msg => base64ToBytesStrict(msg.data).length)).toEqual([9 * 1024, 1]);
    expect(sent[0].extra).toEqual([]);
    expect(sent[0]).not.toHaveProperty("model");
    expect(sent[1]).not.toHaveProperty("extra");
    await expect(consumer.requestStt("owner", audio)).resolves.toBe("legacy transcript");
    expect(sent.at(-1)).not.toHaveProperty("extra");
  });

  it("new provider adapts raw JSON to text-only for an old consumer; string API still works", async () => {
    const sent: ProtocolMessage[] = [];
    const transcribe = vi.fn(async () => ({ body: utf8('{"text":"recognized","segments":[1]}'), contentType: "application/json" }));
    const provider = new VoiceProviderService((_to, msg) => {
      sent.push(msg);
      consumer.handleMessage("owner", msg);
    }, synthesize, transcribe);
    const consumer = new VoiceConsumerService((_to, msg) => { void provider.handleMessage("peer", msg); });
    expect(await consumer.requestStt("owner", audio)).toBe("recognized");
    expect(sent[0]).toEqual({ v: 1, type: "stt_response", id: expect.any(String), text: "recognized" });
    expect(await consumer.requestStt("owner", audio, { extra: [] })).toBe("recognized");
    expect(sent[1]).toHaveProperty("raw");
  });

  it.each([null, [["model", "other"]], [["file", "x"]], [["", "x"]], [["field", 2]],
    Array.from({ length: 65 }, () => ["include[]", "x"]), [["prompt", "あ".repeat(3000)]]])(
    "does not upload invalid STT extra (%j)", async fields => {
      const send = vi.fn();
      const consumer = new VoiceConsumerService(send);
      await expect(consumer.requestSttRaw("owner", audio, { extra: fields as SttOptions["extra"] }))
        .rejects.toMatchObject({ code: "REQUEST_REJECTED" });
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([
    { seq: 1 }, { data: "AA" }, { data: "", last: false }, { contentType: "text/plain\r\nX: y" },
    { data: "A".repeat(12 * 1024 + 4) },
  ])("rejects malformed raw chunk %j", async fields => {
    const sent: ProtocolMessage[] = [];
    const consumer = new VoiceConsumerService((_to, msg) => sent.push(msg));
    const result = consumer.requestSttRaw("owner", audio);
    await flush();
    consumer.handleMessage("owner", {
      v: 1, type: "stt_response", id: (sent[0] as SttRequestMsg).id, text: "", raw: { ...rawChunk, ...fields },
    });
    await expect(result).rejects.toMatchObject({ code: "UPSTREAM_BAD_RESPONSE" });
  });

  it.each([{ raw: { ...rawChunk, seq: 1, contentType: "application/json" } }, {}])(
    "rejects changed content type or a legacy text reply after raw data", async fields => {
      const sent: ProtocolMessage[] = [];
      const consumer = new VoiceConsumerService((_to, msg) => sent.push(msg));
      const result = consumer.requestSttRaw("owner", audio);
      await flush();
      const base = { v: 1, type: "stt_response", id: (sent[0] as SttRequestMsg).id, text: "" } as const;
      consumer.handleMessage("owner", { ...base, raw: { ...rawChunk, last: false } });
      consumer.handleMessage("owner", { ...base, ...fields });
      await expect(result).rejects.toMatchObject({ code: "UPSTREAM_BAD_RESPONSE" });
    },
  );

  it("rejects an accumulated raw response over 1 MiB, and provider rejects oversized output", async () => {
    const sent: ProtocolMessage[] = [];
    const consumer = new VoiceConsumerService((_to, msg) => sent.push(msg));
    const result = consumer.requestSttRaw("owner", audio);
    await flush();
    const data = bytesToBase64(new Uint8Array(MAX_STT_RAW_CHUNK_BYTES));
    const count = Math.floor(MAX_STT_RESPONSE_BYTES / MAX_STT_RAW_CHUNK_BYTES);
    for (let seq = 0; seq <= count; seq++) {
      consumer.handleMessage("owner", { v: 1, type: "stt_response", id: (sent[0] as SttRequestMsg).id, text: "",
        raw: { ...rawChunk, seq, data, last: seq === count } });
    }
    await expect(result).rejects.toMatchObject({ code: "UPSTREAM_BAD_RESPONSE" });
    const provider = new VoiceProviderService((_to, msg) => sent.push(msg), synthesize,
      async () => ({ body: new Uint8Array(MAX_STT_RESPONSE_BYTES + 1), contentType: "application/json" }));
    await provider.handleMessage("peer", { ...stt, extra: [] });
    expect(sent.at(-1)).toMatchObject({ type: "voice_error", message: expect.stringContaining("oversized") });
  });

  it("represents an empty raw response as a single final chunk", async () => {
    const sent: ProtocolMessage[] = [];
    const provider = new VoiceProviderService((_to, msg) => sent.push(msg), synthesize,
      async () => ({ body: new Uint8Array(), contentType: "text/plain" }));
    await provider.handleMessage("peer", { ...stt, extra: [] });
    expect(sent).toEqual([{ v: 1, type: "stt_response", id: stt.id, text: "",
      raw: { seq: 0, data: "", last: true, contentType: "text/plain" } }]);
  });
});

describe("voice correlation, remote errors and resource limits", () => {
  it("preserves known and unknown wire codes and rejects only the requested provider's replies", async () => {
    const sent: ProtocolMessage[] = [];
    const consumer = new VoiceConsumerService((_to, msg) => sent.push(msg));
    const ttsResult = consumer.requestTts("owner", { text: "hello" });
    const sttResult = consumer.requestSttRaw("other", audio);
    await flush();
    const ttsId = (sent[0] as TtsRequestMsg).id;
    const sttId = (sent[1] as SttRequestMsg).id;
    consumer.handleMessage("stranger", { v: 1, type: "voice_error", id: ttsId, message: "forged", code: "forbidden" });
    consumer.handleMessage("owner", { v: 1, type: "voice_error", id: ttsId, message: "no voice here", code: "unsupported_service" });
    consumer.handleMessage("other", { v: 1, type: "voice_error", id: sttId, message: "custom", code: "unknown_code" });
    await expect(ttsResult).rejects.toMatchObject({ code: "UNSUPPORTED_SERVICE", remoteCode: "unsupported_service", details: { code: "unsupported_service" } });
    await expect(sttResult).rejects.toMatchObject({ code: "REMOTE_ERROR", remoteCode: "unknown_code", details: { code: "unknown_code" } });
  });

  it("bounds pending requests and releases slots on timeout or disconnect", async () => {
    vi.useFakeTimers();
    const consumer = new VoiceConsumerService(() => {}, { requestTimeoutMs: 10 });
    const promises = Array.from({ length: MAX_PENDING_VOICE_REQUESTS }, () =>
      consumer.requestTts("owner", { text: "hi" }).catch(err => err));
    await expect(consumer.requestSttRaw("owner", audio)).rejects.toMatchObject({ code: "REQUEST_REJECTED" });
    await vi.advanceTimersByTimeAsync(10);
    expect(await Promise.all(promises)).toEqual(Array.from({ length: MAX_PENDING_VOICE_REQUESTS }, () =>
      expect.objectContaining({ code: "TTS_TIMEOUT" })));
    const next = consumer.requestSttRaw("owner", audio);
    consumer.rejectByProvider("owner", new MistaiError("PROVIDER_DISCONNECTED", "left"));
    await expect(next).rejects.toMatchObject({ code: "PROVIDER_DISCONNECTED" });
  });

  it("isolates identical STT ids from different peers and ignores later metadata", async () => {
    const transcribe = vi.fn(async (blob: Blob) => blob.text());
    const sent: { peer: string; msg: ProtocolMessage }[] = [];
    const provider = new VoiceProviderService((peer, msg) => sent.push({ peer, msg }), synthesize, transcribe);
    await provider.handleMessage("p1", { ...stt, data: "YQ==", last: false, model: "first" });
    await provider.handleMessage("p2", { ...stt, data: "Yg==", last: false, model: "second" });
    await provider.handleMessage("p1", { ...stt, seq: 1, data: "Yw==", mime: "audio/ogg", model: "ignored" });
    await provider.handleMessage("p2", { ...stt, seq: 1, data: "ZA==" });
    expect(sent.map(x => [x.peer, (x.msg as SttResponseMsg).text])).toEqual([["p1", "ac"], ["p2", "bd"]]);
    expect(transcribe).toHaveBeenNthCalledWith(1, expect.any(Blob), "audio/wav", "first", undefined);
    expect(transcribe).toHaveBeenNthCalledWith(2, expect.any(Blob), "audio/wav", "second", undefined);
  });

  it("limits buffered STT streams to 4 per peer and 32 overall", async () => {
    const send = vi.fn();
    const provider = new VoiceProviderService(send, synthesize, async () => "text");
    expect(MAX_STT_STREAMS_PER_PEER).toBe(4);
    expect(MAX_CONCURRENT_STT_STREAMS).toBe(32);
    for (let i = 0; i < 4; i++) await provider.handleMessage("p0", { ...stt, id: String(i), last: false });
    await provider.handleMessage("p0", { ...stt, id: "overflow", last: false });
    expect(send).toHaveBeenCalledTimes(1);
    for (let p = 1; p < 8; p++) {
      for (let i = 0; i < 4; i++) await provider.handleMessage(`p${p}`, { ...stt, id: String(i), last: false });
    }
    await provider.handleMessage("p8", { ...stt, last: false });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.every(([, msg]) => msg.type === "voice_error")).toBe(true);
    provider.dropPeer("p0");
    await provider.handleMessage("p8", { ...stt, last: false });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("enforces total raw-byte budget, discards an overflowed stream and sweeps idle streams", async () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const transcribe = vi.fn(async () => "text");
    const provider = new VoiceProviderService(send, synthesize, transcribe, { maxTotalSttBytes: 6 });
    await provider.handleMessage("p1", { ...stt, last: false });
    await provider.handleMessage("p2", { ...stt, last: false });
    await provider.handleMessage("p2", { ...stt, seq: 1 });
    expect(send).toHaveBeenLastCalledWith("p2", expect.objectContaining({ type: "voice_error" }));
    await provider.handleMessage("p3", { ...stt, last: false }); // p2's 3 bytes were released
    await vi.advanceTimersByTimeAsync(STT_BUFFER_IDLE_MS);
    await provider.handleMessage("p4", { ...stt, last: false });
    await provider.handleMessage("p1", { ...stt, seq: 1 });
    expect(send).toHaveBeenLastCalledWith("p1", expect.objectContaining({ message: expect.stringContaining("out of order") }));
    await provider.handleMessage("p4", { ...stt, seq: 1 });
    expect(transcribe).toHaveBeenCalledTimes(1);
  });

  it("rejects an upload over 25 MiB before sending or decoding", async () => {
    const send = vi.fn();
    const consumer = new VoiceConsumerService(send);
    await expect(consumer.requestStt("p", new Blob([new Uint8Array(MAX_STT_INPUT_BYTES + 1)])))
      .rejects.toMatchObject({ code: "REQUEST_TOO_LARGE" });
    expect(send).not.toHaveBeenCalled();
    const transcribe = vi.fn(async () => "text");
    const provider = new VoiceProviderService(send, synthesize, transcribe);
    await provider.handleMessage("peer", { ...stt, data: "A".repeat(MAX_UPLOAD_BASE64_CHARS + 4) });
    expect(transcribe).not.toHaveBeenCalled();
    expect(send).toHaveBeenLastCalledWith("peer", expect.objectContaining({ type: "voice_error" }));
  });

  it("shares the 8 global / 2 peer inference slots across TTS and completed STT", async () => {
    const send = vi.fn();
    const limiter = createVoiceInferenceLimiter();
    const releaseCallbacks: (() => void)[] = [];
    const wait = () => new Promise<void>(resolve => releaseCallbacks.push(resolve));
    const provider = new VoiceProviderService(send, async () => { await wait(); return synthesize(); },
      async () => { await wait(); return "text"; }, { inferenceLimiter: limiter });
    const active: Promise<void>[] = [];
    for (let i = 0; i < 4; i++) {
      active.push(provider.handleMessage(`p${i}`, tts), provider.handleMessage(`p${i}`, stt));
    }
    expect(releaseCallbacks).toHaveLength(8);
    await provider.handleMessage("p0", { ...tts, id: "peer-overflow" });
    await provider.handleMessage("p4", { ...stt, id: "global-overflow" });
    expect(send.mock.calls.map(([, msg]) => msg.type)).toEqual(["voice_error", "voice_error"]);
    releaseCallbacks.forEach(release => release());
    await Promise.all(active);
    const permit = limiter.tryAcquire("p0");
    expect(permit).toBeTypeOf("function");
    permit!();
  });
});

describe("voice upstream HTTP adapters", () => {
  it("sends merged TTS body and uses the actual response MIME; retries a rejected format once", async () => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unsupported response_format", { status: 422 }))
      .mockResolvedValueOnce(new Response(utf8("audio"), { headers: { "content-type": "audio/ogg" } }));
    const result = await synthesizeVoiceUpstream(target, "hello", "default", {
      speed: 1.25, extra: { voice: { id: "speaker" }, instructions: "speak softly", model: "wrong" },
    }, fetchFn);
    expect(result.mime).toBe("audio/ogg");
    expect(await result.blob.text()).toBe("audio");
    expect(fetchFn.mock.calls[0][0]).toBe("https://upstream.example/v1/audio/speech");
    const body = JSON.parse(fetchFn.mock.calls[0][1]!.body as string);
    expect(body).toEqual({ model: target.model, input: "hello", voice: { id: "speaker" },
      response_format: "mp3", speed: 1.25, instructions: "speak softly" });
    const retry = JSON.parse(fetchFn.mock.calls[1][1]!.body as string);
    expect(retry).not.toHaveProperty("response_format");
    expect(retry.speed).toBe(1.25);
  });

  // Port of stt.rs validation and output tests.
  it("builds the multipart text fields in order, preserving duplicates and filename/MIME", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response("subtitle", {
      headers: { "content-type": "application/x-subrip" },
    }));
    expect(await transcribeVoiceUpstream(target, audio, "audio/wav", "clip.wav", extra, fetchFn))
      .toEqual({ body: utf8("subtitle"), contentType: "application/x-subrip" });
    expect(fetchFn.mock.calls[0][0]).toBe("https://upstream.example/v1/audio/transcriptions");
    const form = fetchFn.mock.calls[0][1]!.body as FormData;
    expect([...form.keys()]).toEqual(["model", "file", "response_format", "include[]", "include[]"]);
    expect(form.get("model")).toBe(target.model);
    expect(form.getAll("include[]")).toEqual(["logprobs", "segments"]);
    const file = form.get("file") as File;
    expect(file.name).toBe("clip.wav");
    expect(file.type).toBe("audio/wav");
    expect(await file.text()).toBe("audio");
    expect((buildSttUpstreamForm("model", audio, "application/octet-stream").get("file") as File).name).toBe("audio.bin");
    expect(() => buildSttUpstreamForm(" ", audio, audio.type)).toThrow("model");
    expect(() => buildSttUpstreamForm("model", new Blob([]), audio.type)).toThrow("non-empty");
    expect(() => buildSttUpstreamForm("model", audio, audio.type, undefined, [["file", "bad"]])).toThrow("extra");
  });

  it.each(["tts", "stt"] as const)("aborts the %s upstream at its deadline", async kind => {
    vi.useFakeTimers();
    const fetchFn = vi.fn<typeof fetch>((_input, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const result = kind === "tts"
      ? synthesizeVoiceUpstream(target, "hello", undefined, {}, fetchFn)
      : transcribeVoiceUpstream(target, audio, audio.type, undefined, [], fetchFn);
    const expectation = expect(result).rejects.toMatchObject({ code: "UPSTREAM_REQUEST_FAILED", message: expect.stringContaining("timed out") });
    const timeout = kind === "tts" ? TTS_UPSTREAM_TIMEOUT_MS : STT_UPSTREAM_TIMEOUT_MS;
    expect(timeout).toBe(kind === "tts" ? 600000 : 300000);
    await vi.advanceTimersByTimeAsync(timeout - 1);
    expect(fetchFn.mock.calls[0][1]!.signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expectation;
    expect(fetchFn.mock.calls[0][1]!.signal!.aborted).toBe(true);
  });

  it("rejects oversized response headers and over-limit streamed bodies before returning", async () => {
    const fetchTts = vi.fn<typeof fetch>().mockResolvedValue(new Response("small", {
      headers: { "content-length": String(MAX_TTS_AUDIO_BYTES + 1) },
    }));
    await expect(synthesizeVoiceUpstream(target, "hello", undefined, {}, fetchTts)).rejects.toThrow("maximum allowed size");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(MAX_STT_RESPONSE_BYTES)); controller.enqueue(new Uint8Array(1)); controller.close(); },
    });
    const fetchStt = vi.fn<typeof fetch>().mockResolvedValue(new Response(stream));
    await expect(transcribeVoiceUpstream(target, audio, audio.type, undefined, [], fetchStt)).rejects.toThrow("maximum allowed size");
  });
});

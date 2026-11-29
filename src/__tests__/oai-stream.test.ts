import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToBase64, utf8ToBase64 } from "../base64.js";
import {
  createOaiStreamReceiver, encodeOaiStream, isOaiSseContentType, isOaiStreamRequest,
  oaiStreamRequestContentType, shouldOptInOaiStream, OAI_STREAM_CONTENT_TYPE,
  OAI_STREAM_MAX_BYTES, OAI_STREAM_MAX_CHUNK_BYTES, OAI_STREAM_MAX_SEQ,
  type OaiResponseChunk, type OaiStreamTimers,
} from "../oai-stream.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const timers: OaiStreamTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle),
};

function chunk(seq: number, text: string, last = false, fields: Partial<OaiResponseChunk> = {}): OaiResponseChunk {
  return { v: 1, type: "oai_response", id: "s1", seq, last, data: utf8ToBase64(text),
    ...(seq === 0 ? { status: 200, contentType: "text/event-stream" } : {}), ...fields };
}

function receiver() { return createOaiStreamReceiver({ id: "s1", timers }); }

function readable(...parts: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { for (const part of parts) c.enqueue(part); c.close(); } });
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const value of iterable) result.push(value);
  return result;
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array[]> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return parts;
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
}

describe("OAI streaming opt-in", () => {
  // mistl develop src/ai/chat_proxy.rs:31-54, oai_tunnel.rs:654-658,
  // protocol.rs:320-328, provider.rs:568-573.
  it.each([
    ["/chat/completions", "oai_chat"],
    ["/responses", "oai_responses"],
    ["/completions", "oai_completions"],
  ])("negotiates %s only with %s", (path, service) => {
    const request = { method: "POST", path, body: '{"stream":true}', services: [service] };
    expect(shouldOptInOaiStream(request)).toBe(true);
    expect(oaiStreamRequestContentType(request)).toBe("application/json; mistl-stream=1");
    expect(isOaiStreamRequest({ ...request, contentType: OAI_STREAM_CONTENT_TYPE })).toBe(true);
    expect(isOaiStreamRequest({ ...request, contentType: "application/json; mistl-stream=1; charset=utf-8" })).toBe(false);
    for (const services of [undefined, [], ["oai", "chat", "oai_multipart"], ["other"]]) {
      expect(shouldOptInOaiStream({ ...request, services })).toBe(false);
      expect(oaiStreamRequestContentType({ ...request, services, contentType: OAI_STREAM_CONTENT_TYPE })).toBe("application/json");
    }
  });

  it("requires POST, exact path, JSON and literal boolean true", () => {
    const request = { path: "/chat/completions", services: ["oai_chat"], body: '{"stream":true}' };
    expect(shouldOptInOaiStream({ ...request, body: encoder.encode(request.body) })).toBe(true);
    expect(shouldOptInOaiStream({ ...request, body: { stream: true } })).toBe(true);
    for (const change of [
      { method: "GET" }, { method: "DELETE" }, { path: "/v1/chat/completions" },
      { path: "/chat/completions?x=1" }, { path: "/responses" },
      { contentType: "multipart/form-data; boundary=b" }, { body: '{"stream":"true"}' },
      { body: '{"stream":false}' }, { body: '{"stream":1}' }, { body: "not json" },
      { body: '{"nested":{"stream":true}}' }, { body: "null" },
    ]) expect(shouldOptInOaiStream({ ...request, ...change })).toBe(false);
  });

  // mistl develop src/ai/chat_proxy.rs:68-73.
  it("classifies MIME, not the response status or a substring", () => {
    expect(isOaiSseContentType(" Text/Event-Stream ; charset=utf-8")).toBe(true);
    expect(isOaiSseContentType("text/event-streaming")).toBe(false);
    expect(isOaiSseContentType("application/json; type=text/event-stream")).toBe(false);
  });
});

describe("OAI stream receiver", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("reproduces spec.md section 10's split [DONE] wire vector", async () => {
    const request = receiver();
    request.push({ v: 1, type: "oai_response", id: "s1", seq: 0, last: false, data: "ZGF0YTog", status: 200, contentType: "text/event-stream" });
    expect(await request.metadata).toEqual({ status: 200, contentType: "text/event-stream" });
    const reader = request.stream.getReader();
    expect(decoder.decode((await reader.read()).value)).toBe("data: ");
    request.push({ v: 1, type: "oai_response", id: "s1", seq: 1, last: false, data: "W0RPTkVdCgo=" });
    request.push({ v: 1, type: "oai_response", id: "s1", seq: 2, last: true, data: "" });
    expect(decoder.decode((await reader.read()).value)).toBe("[DONE]\n\n");
    expect((await reader.read()).done).toBe(true);
    await request.completion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reorders individually padded chunks and ignores duplicates and later metadata", async () => {
    const request = receiver();
    request.push(chunk(2, "", true, { status: 503, contentType: "application/json" }));
    request.push(chunk(1, "b", false, { status: 404, contentType: "text/plain" }));
    request.push(chunk(1, "wrong", true));
    request.push(chunk(0, "a", false, { id: "other" }));
    request.push(chunk(0, "a", false, { status: 201, contentType: "Text/Event-Stream; charset=utf-8" }));
    request.push(chunk(0, "wrong", false));
    expect(await request.metadata).toEqual({ status: 201, contentType: "Text/Event-Stream; charset=utf-8" });
    expect((await readAll(request.stream)).map(bytes => decoder.decode(bytes))).toEqual(["a", "b"]);
    await request.completion;
  });

  it("does not emit a future sequence until the gap is filled", async () => {
    const request = receiver();
    request.push(chunk(0, "a"));
    request.push(chunk(2, "c"));
    request.push(chunk(3, "", true));
    request.push(chunk(0, "duplicate", false, { status: 500, contentType: "application/json" }));
    const reader = request.stream.getReader();
    expect(decoder.decode((await reader.read()).value)).toBe("a");
    const waiting = reader.read();
    const observed = vi.fn();
    void waiting.then(observed);
    await Promise.resolve();
    expect(observed).not.toHaveBeenCalled();
    request.push(chunk(1, "b"));
    expect(decoder.decode((await waiting).value)).toBe("b");
    expect(decoder.decode((await reader.read()).value)).toBe("c");
    expect((await reader.read()).done).toBe(true);
    expect(await request.metadata).toEqual({ status: 200, contentType: "text/event-stream" });
  });

  it.each([
    [chunk(3, "", true), chunk(2, "", true)],
    [chunk(3, "later"), chunk(2, "", true)],
    [chunk(2, "", true), chunk(3, "later")],
  ])("rejects conflicting final sequences (%j, %j)", async (a, b) => {
    const request = receiver();
    request.push(a);
    request.push(b);
    await expect(request.metadata).rejects.toMatchObject({ code: "request_rejected" });
    await expect(request.completion).rejects.toMatchObject({ code: "request_rejected" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts a non-empty SSE terminator even when it arrives before metadata", async () => {
    const request = receiver();
    request.push(chunk(1, "data: [DONE]\n\n", true));
    request.push(chunk(0, "data: a\n\n"));
    await expect(request.metadata).resolves.toMatchObject({ status: 200 });
    expect((await readAll(request.stream)).map(bytes => decoder.decode(bytes))).toEqual(["data: a\n\n", "data: [DONE]\n\n"]);
    await request.completion;
  });

  it.each(["YQ", "YR==", "YQ=\n", "!!!!"])("rejects non-standard base64 %j", async data => {
    const request = receiver();
    request.push(chunk(0, "", false, { data }));
    await expect(request.metadata).rejects.toMatchObject({ code: "request_rejected" });
  });

  it.each([
    chunk(OAI_STREAM_MAX_SEQ + 1, ""),
    chunk(0, "x".repeat(OAI_STREAM_MAX_CHUNK_BYTES + 1)),
  ])("rejects chunks exceeding the sequence or raw chunk cap", async message => {
    const request = receiver();
    request.push(message);
    await expect(request.metadata).rejects.toMatchObject({ code: "request_too_large" });
  });

  it("allows seq=65536 but waits for the missing preceding chunks", async () => {
    const request = receiver();
    request.push(chunk(OAI_STREAM_MAX_SEQ, "", true));
    request.push(chunk(0, "a"));
    await expect(request.metadata).resolves.toMatchObject({ status: 200 });
    vi.advanceTimersByTime(30_000);
    await expect(request.completion).rejects.toMatchObject({ code: "timeout" });
  });

  // Ported from mistl develop src/ai/oai_tunnel.rs:4053-4099.
  it("enforces the total decoded byte cap, even after data has been read", async () => {
    const request = receiver();
    const reader = request.stream.getReader();
    const data = bytesToBase64(new Uint8Array(OAI_STREAM_MAX_CHUNK_BYTES).fill(120));
    const count = OAI_STREAM_MAX_BYTES / OAI_STREAM_MAX_CHUNK_BYTES;
    let read = 0;
    for (let seq = 0; seq < count; seq++) {
      request.push(chunk(seq, "", false, { data }));
      read += (await reader.read()).value!.length;
    }
    expect(read).toBe(OAI_STREAM_MAX_BYTES);
    // An additional chunk must fail regardless of the final flag.
    request.push(chunk(count, "x"));
    await expect(reader.read()).rejects.toMatchObject({ code: "request_too_large" });
    await expect(request.completion).rejects.toMatchObject({ code: "request_too_large" });
    expect(vi.getTimerCount()).toBe(0);
  });

  // Ported from mistl develop src/ai/oai_tunnel.rs:4103-4140.
  it("times out 30 seconds after the first contiguous response", async () => {
    const request = receiver();
    request.push(chunk(0, "data: hello\n\n"));
    const reader = request.stream.getReader();
    expect(decoder.decode((await reader.read()).value)).toBe("data: hello\n\n");
    vi.advanceTimersByTime(29_999);
    request.push(chunk(2, "", true)); // Missing seq=1, not contiguous progress.
    request.push(chunk(0, "duplicate"));
    expect(vi.getTimerCount()).toBe(2);
    vi.advanceTimersByTime(1);
    await expect(reader.read()).rejects.toThrow("stalled");
    await expect(request.completion).rejects.toMatchObject({ code: "timeout" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the absolute deadline before seq=0, even if an out-of-order chunk arrived", async () => {
    const request = receiver();
    request.push(chunk(1, "b"));
    vi.advanceTimersByTime(119_999);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    await expect(request.metadata).rejects.toThrow("timed out");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refreshes idle on progress but never extends the total 120 seconds", async () => {
    const request = receiver();
    request.push(chunk(0, "a"));
    for (let seq = 1; seq <= 4; seq++) {
      vi.advanceTimersByTime(25_000);
      request.push(chunk(seq, "b"));
    }
    vi.advanceTimersByTime(20_000);
    await expect(request.completion).rejects.toThrow("timed out");
    expect(vi.getTimerCount()).toBe(0);
  });

  // Ported from mistl develop src/ai/oai_tunnel.rs:4008-4049.
  it("accepts a normal v1 buffered JSON response to a streaming request", async () => {
    const request = receiver();
    const body = '{ "choices":[], "usage":{"completion_tokens":3} }';
    request.push(chunk(0, body, true, { contentType: "application/json" }));
    expect(await request.metadata).toEqual({ status: 200, contentType: "application/json" });
    expect((await readAll(request.stream)).map(bytes => decoder.decode(bytes))).toEqual([body]);
    await request.completion;
    expect(vi.getTimerCount()).toBe(0);
  });

  // mistl develop src/ai/oai_tunnel.rs:784-789, 3954-3956, 4002-4003.
  it("preserves a non-SSE error's body, content type and HTTP status", async () => {
    const request = receiver();
    const body = '{"error":{"message":"fixture failure"}}';
    request.push(chunk(0, body, true, { status: 429, contentType: "application/json" }));
    expect(await request.metadata).toEqual({ status: 429, contentType: "application/json" });
    expect(decoder.decode((await readAll(request.stream))[0])).toBe(body);
  });

  it("buffers normal whole-body base64 splits until complete, using default metadata", async () => {
    const request = receiver();
    const body = "x".repeat(OAI_STREAM_MAX_CHUNK_BYTES) + "日本語";
    const base64 = utf8ToBase64(body);
    request.push(chunk(0, "", false, { data: base64.slice(0, 12 * 1024), status: undefined, contentType: undefined }));
    expect(await request.metadata).toEqual({ status: 200, contentType: "application/json" });
    const reader = request.stream.getReader();
    const read = reader.read();
    const resolved = vi.fn();
    void read.then(resolved);
    await Promise.resolve();
    expect(resolved).not.toHaveBeenCalled();
    request.push(chunk(1, "", true, { data: base64.slice(12 * 1024) }));
    expect(decoder.decode((await read).value)).toBe(body);
    expect((await reader.read()).done).toBe(true);
  });

  it("reassembles a buffered fallback even when base64 quartets span chunks", async () => {
    const request = receiver();
    const body = '{"error":"fixtures"}';
    const base64 = utf8ToBase64(body);
    request.push(chunk(1, "", true, { data: base64.slice(5) }));
    request.push(chunk(0, "", false, { data: base64.slice(0, 5), contentType: "application/json", status: 400 }));
    expect(await request.metadata).toEqual({ status: 400, contentType: "application/json" });
    expect(decoder.decode((await readAll(request.stream))[0])).toBe(body);
  });

  it("cleans up timers and promises on abort or stream cancellation", async () => {
    const first = receiver();
    const error = new Error("remote error");
    first.abort(error);
    await expect(first.metadata).rejects.toBe(error);
    await expect(first.stream.getReader().read()).rejects.toBe(error);
    const second = receiver();
    second.push(chunk(0, "a"));
    await second.stream.cancel("client gone");
    await expect(second.completion).rejects.toBe("client gone");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("OAI streaming provider encoder", () => {
  it("splits oversized reads at 9 KiB, skips empty reads and adds the empty terminator", async () => {
    const bytes = new Uint8Array(OAI_STREAM_MAX_CHUNK_BYTES + 1).fill(255);
    const chunks = await collect(encodeOaiStream(readable(bytes, new Uint8Array(), encoder.encode("a")), {
      id: "s1", status: 201, contentType: "text/event-stream; charset=utf-8",
    }));
    expect(chunks).toEqual([
      chunk(0, "", false, { data: bytesToBase64(bytes.subarray(0, OAI_STREAM_MAX_CHUNK_BYTES)), status: 201, contentType: "text/event-stream; charset=utf-8" }),
      chunk(1, "", false, { data: "/w==" }), chunk(2, "a"), chunk(3, "", true),
    ]);
  });

  it("encodes every part independently and round-trips an SSE message", async () => {
    const chunks = await collect(encodeOaiStream(readable(encoder.encode("data: [DONE]\n\n")), { id: "s1", maxChunk: 4 }));
    expect(chunks[0].data).toBe("ZGF0YQ==");
    const request = receiver();
    for (const part of chunks) request.push(part);
    expect((await readAll(request.stream)).map(bytes => decoder.decode(bytes)).join("")).toBe("data: [DONE]\n\n");
    await request.completion;
  });

  it("sends the metadata on the empty terminator if upstream has no body", async () => {
    expect(await collect(encodeOaiStream(readable(), { id: "s1" }))).toEqual([chunk(0, "", true)]);
  });

  it("enforces the sender sequence limit, reserving the final sequence", async () => {
    const source = readable(new Uint8Array(OAI_STREAM_MAX_SEQ + 1));
    let count = 0;
    const encode = async () => {
      for await (const _ of encodeOaiStream(source, { id: "s1", maxChunk: 1 })) count++;
    };
    await expect(encode()).rejects.toMatchObject({ code: "request_too_large" });
    expect(count).toBe(OAI_STREAM_MAX_SEQ);
    expect(source.locked).toBe(false);
  });

  it("enforces the cumulative raw byte cap on the provider as well", async () => {
    const source = readable(new Uint8Array(OAI_STREAM_MAX_BYTES + 1));
    await expect(collect(encodeOaiStream(source, { id: "s1" }))).rejects.toMatchObject({ code: "request_too_large" });
    expect(source.locked).toBe(false);
  });

  it("rejects accidental use for a non-SSE upstream response", async () => {
    await expect(collect(encodeOaiStream(readable(), { id: "s1", contentType: "application/json" }))).rejects.toThrow("Not an SSE response");
    await expect(collect(encodeOaiStream(readable(), { id: "s1", maxChunk: OAI_STREAM_MAX_CHUNK_BYTES + 1 }))).rejects.toThrow("Invalid OAI stream chunk size");
  });

  it("cancels and releases the upstream reader when delivery stops early", async () => {
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(encoder.encode("data: a\n\n")); }, cancel });
    for await (const _ of encodeOaiStream(source, { id: "s1" })) break;
    expect(cancel).toHaveBeenCalledOnce();
    expect(source.locked).toBe(false);
  });
});

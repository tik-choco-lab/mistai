import { describe, expect, it } from "vitest";
import { base64ToBytesStrict, bytesToBase64Large, bytesToBase64 } from "../base64.js";
import {
  OaiChunkAssembler, OaiChunkError, createOaiRequestChunks, createOaiResponseChunks,
  splitOaiBody, MAX_OAI_BYTES, MAX_OAI_BASE64_CHARS, MAX_OAI_SEQ, OAI_CHUNK_SIZE,
  normalizeOaiRequestMetadata, normalizeOaiResponseMetadata, type OaiRequestChunk, type OaiResponseChunk,
} from "../oai-chunks.js";

const encode = (value: string) => new TextEncoder().encode(value);
const request = (overrides: Partial<OaiRequestChunk> = {}): OaiRequestChunk => ({
  v: 1, type: "oai_request", id: "r", seq: 0, last: false, data: "", ...overrides,
});
const response = (overrides: Partial<OaiResponseChunk> = {}): OaiResponseChunk => ({
  v: 1, type: "oai_response", id: "r", seq: 0, last: false, data: "", ...overrides,
});

describe("normal OAI chunks", () => {
  it("matches the specification's binary, DELETE and range-GET wire vectors", () => {
    const pool = new OaiChunkAssembler();
    const binary: OaiResponseChunk = { v: 1, type: "oai_response", id: "img1", seq: 0, last: true, data: "AAEC/w==", status: 200, contentType: "image/png" };
    const bytes = Uint8Array.of(0, 1, 2, 255);
    expect(createOaiResponseChunks("img1", bytes, { status: 200, contentType: "image/png" })).toEqual([binary]);
    expect(pool.push("provider", binary)).toEqual({ type: "oai_response", id: "img1", body: bytes, metadata: { status: 200, contentType: "image/png" } });
    const del: OaiRequestChunk = { v: 1, type: "oai_request", id: "del1", seq: 0, last: true, data: "", path: "/videos/video_1", method: "DELETE" };
    expect(pool.push("consumer", del)?.metadata).toEqual({ path: del.path, method: "DELETE", contentType: "application/json" });
    expect(createOaiRequestChunks("del1", bytes, del)).toEqual([{ ...del, contentType: "application/json" }]);
    const get: OaiRequestChunk = { v: 1, type: "oai_request", id: "dl1", seq: 0, last: true, data: "", path: "/videos/video_1/content?variant=video&range=0-8388607", method: "GET" };
    expect(pool.push("consumer", get)?.metadata).toEqual({ path: get.path, method: "GET", contentType: "application/json" });
    expect(createOaiRequestChunks("dl1", bytes, get)).toEqual([{ ...get, contentType: "application/json" }]);
  });

  // mistl develop src/ai/oai_tunnel.rs:3798-3842 (+ fixtures/mistai-oai-chunks.json).
  it("matches the Unicode fixture and standard padded base64", () => {
    const body = encode(JSON.stringify({ model: "raw-model", messages: [{ role: "user", content: "日本語🍫".repeat(1025) }], reasoning_effort: "none", stream: false }));
    const chunks = createOaiRequestChunks("fixture", body, { path: "/chat/completions" });
    expect(chunks.map(c => c.data.length)).toEqual([12288, 5620]);
    expect(chunks[0].data.slice(-32)).toBe("qp7wn42r5pel5pys6Kqe8J+Nq+aXpeac");
    expect(chunks[1].data.slice(0, 32)).toBe("rOiqnvCfjavml6XmnKzoqp7wn42r5pel");
    expect(chunks[1].data.slice(-32)).toBe("Im5vbmUiLCJzdHJlYW0iOmZhbHNlfQ==");
    expect(chunks.map(c => c.data).join("")).toBe(bytesToBase64(body));
    expect(splitOaiBody(encode(""))).toEqual([""]);
    expect(splitOaiBody(encode("x"))).toEqual(["eA=="]);
    const pool = new OaiChunkAssembler();
    expect(pool.push("a", chunks[1])).toBeUndefined();
    expect(pool.push("a", chunks[1])).toBeUndefined();
    expect(pool.push("a", chunks[0])?.body).toEqual(body);
  });

  // mistl develop src/ai/oai_tunnel.rs:3583-3665.
  it("sends explicit method/content type/path on seq 0 only", () => {
    for (const method of ["GET", "POST", "DELETE"] as const) {
      const body = new Uint8Array(OAI_CHUNK_SIZE).fill(120);
      const chunks = createOaiRequestChunks("id", body, { method, path: "/models" });
      expect(chunks[0]).toMatchObject({ seq: 0, method, path: "/models", contentType: "application/json" });
      if (method === "POST") {
        expect(chunks).toHaveLength(2);
        expect(chunks[1]).not.toHaveProperty("path");
        expect(chunks[1]).not.toHaveProperty("method");
        expect(chunks[1]).not.toHaveProperty("contentType");
      } else expect(chunks).toHaveLength(1);
      expect(base64ToBytesStrict(chunks.map(c => c.data).join(""))).toEqual(method === "POST" ? body : new Uint8Array(0));
    }
    expect(createOaiResponseChunks("id", new Uint8Array(9 * 1024 + 1), { status: 201, contentType: "image/png" })[1]).not.toHaveProperty("status");
  });

  it("splits exactly at 12 KiB base64 and preserves binary at either side", () => {
    for (const length of [9215, 9216, 9217]) {
      const bytes = Uint8Array.from({ length }, (_, n) => n % 256);
      const chunks = splitOaiBody(bytes);
      expect(chunks.map(s => s.length)).toEqual(length <= 9216 ? [12288] : [12288, 4]);
      expect(base64ToBytesStrict(chunks.join(""))).toEqual(bytes);
    }
    expect(bytesToBase64Large(Uint8Array.of(0, 1, 2, 255))).toBe("AAEC/w==");
  });

  it("supports the body cap and rejects one raw byte above it", () => {
    const bytes = new Uint8Array(MAX_OAI_BYTES);
    const exact = splitOaiBody(bytes);
    expect(exact).toHaveLength(2048);
    expect(exact.every(s => s.length === OAI_CHUNK_SIZE)).toBe(true);
    const below = splitOaiBody(bytes.subarray(0, bytes.length - 1));
    expect(below.at(-1)?.endsWith("=")).toBe(true);
    expect(below).toHaveLength(2048);
    expect(() => splitOaiBody(new Uint8Array(MAX_OAI_BYTES + 1))).toThrow("request_too_large");
  }, 30000);

  // mistl develop src/ai/oai_tunnel.rs:3844-3854.
  it("enforces seq/chunk/total limits incl. legal seq 2048 with an empty last chunk", () => {
    const pool = new OaiChunkAssembler();
    for (const chunk of [request({ seq: MAX_OAI_SEQ + 1 }), request({ data: "x".repeat(OAI_CHUNK_SIZE + 1) }), request({ data: "é" })]) {
      expect(() => pool.push("p", chunk)).toThrow("request_too_large");
      expect(pool.size).toBe(0);
    }
    const full = "A".repeat(OAI_CHUNK_SIZE);
    for (let seq = 0; seq < MAX_OAI_SEQ; seq++) pool.push("p", request({ seq, data: full }));
    expect(pool.totalChars).toBe(MAX_OAI_BASE64_CHARS);
    expect(() => pool.push("p", request({ seq: MAX_OAI_SEQ, data: "x", last: true }))).toThrow("request_too_large");
    expect(pool.totalChars).toBe(0);
    for (let seq = 0; seq < MAX_OAI_SEQ; seq++) pool.push("p", request({ seq, data: full }));
    const complete = pool.push("p", request({ seq: MAX_OAI_SEQ, last: true }));
    expect(complete?.body.length).toBe(MAX_OAI_BYTES);
    expect(pool.totalChars).toBe(0);
  }, 30000);

  it("waits for missing seq, ignores duplicates and uses only the first seq-zero metadata", () => {
    const pool = new OaiChunkAssembler();
    expect(pool.push("a", response({ seq: 2, last: true, data: "w==", status: 500 }))).toBeUndefined();
    expect(pool.push("a", response({ seq: 0, data: "AA", status: 201, contentType: "image/png" }))).toBeUndefined();
    expect(pool.push("a", response({ seq: 0, last: true, data: "bad", status: 404, contentType: "text/plain" }))).toBeUndefined();
    expect(pool.push("a", response({ seq: 1, data: "EC/", status: 302 }))).toEqual({
      type: "oai_response", id: "r", body: Uint8Array.of(0, 1, 2, 255), metadata: { status: 201, contentType: "image/png" },
    });
    pool.push("a", request({ seq: 0, data: "eA", path: "/first" }));
    pool.push("a", request({ seq: 0, data: "bad", path: "/second", method: "DELETE" }));
    expect(pool.push("a", request({ seq: 1, last: true, data: "==", path: "/third" }))?.metadata).toEqual({ path: "/first", method: "POST", contentType: "application/json" });
  });

  it("rejects conflicting final sequences and malformed standard base64", () => {
    const pool = new OaiChunkAssembler();
    pool.push("p", request({ seq: 1, last: true, data: "AA==" }));
    expect(() => pool.push("p", request({ seq: 2 }))).toThrow("request_rejected");
    pool.push("p", request({ seq: 2 }));
    expect(() => pool.push("p", request({ seq: 1, last: true }))).toThrow("request_rejected");
    pool.push("p", request({ seq: 3, last: true }));
    expect(() => pool.push("p", request({ seq: 2, last: true }))).toThrow("request_rejected");
    for (const data of ["AA", "AB==", "AAB=", "AA=Z", " AA=", "AA-_", "AA==AA=="]) {
      expect(() => pool.push("p", request({ data, last: true }))).toThrow(OaiChunkError);
      expect(pool.size).toBe(0);
    }
  });

  // mistl develop src/ai/oai_tunnel.rs:3856-3891.
  it("bounds pending transfers by peer, total, and idle time", () => {
    let now = 0;
    const pool = new OaiChunkAssembler({ now: () => now });
    pool.push("a", request()); pool.push("b", request());
    expect(pool.size).toBe(2);
    pool.dropPeer("b");
    for (let i = 0; i < 3; i++) pool.push("a", request({ id: `r${i}` }));
    expect(() => pool.push("a", request({ id: "excess" }))).toThrow("Too many pending");
    for (let i = 0; i < 28; i++) pool.push(`peer${i}`, request());
    expect(pool.size).toBe(32);
    expect(() => pool.push("excess", request())).toThrow("Too many pending");
    now = 119999;
    pool.push("a", request()); // idle refreshed even on a duplicate
    now = 120000;
    expect(pool.expire()).toBe(31);
    expect(pool.size).toBe(1);
    expect(pool.drop("a", "r", "oai_request")).toBe(true);
    const limited = new OaiChunkAssembler({ maxTotalChars: 4, maxBuffers: 3, maxPerPeer: 2, idleTimeoutMs: 10, now: () => now });
    limited.push("a", request({ data: "AAAA" }));
    expect(() => limited.push("b", request({ data: "A" }))).toThrow("Too many pending");
    expect(limited.totalChars).toBe(4);
    now += 10;
    limited.push("b", request({ data: "A" }));
    expect(limited.totalChars).toBe(1);
  });

  it("allows exactly 48 MiB of pending encoded characters and rejects +1", () => {
    const pool = new OaiChunkAssembler();
    const full = "A".repeat(OAI_CHUNK_SIZE);
    for (const peer of ["a", "b"]) {
      for (let seq = 0; seq < MAX_OAI_SEQ; seq++) pool.push(peer, request({ seq, data: full }));
    }
    expect(pool.totalChars).toBe(48 * 1024 * 1024);
    expect(() => pool.push("c", request({ data: "A" }))).toThrow("Too many pending");
    expect(pool.size).toBe(2);
    pool.dropPeer("a");
    expect(pool.totalChars).toBe(MAX_OAI_BASE64_CHARS);
  });

  it("validates UTF-8 byte lengths, exact enums, defaults, seq and u16 status", () => {
    expect(normalizeOaiRequestMetadata()).toEqual({ path: "", method: "POST", contentType: "application/json" });
    expect(normalizeOaiResponseMetadata()).toEqual({ status: 200, contentType: "application/json" });
    expect(normalizeOaiRequestMetadata({ path: "é".repeat(128), contentType: "é".repeat(128) }).path.length).toBe(128);
    for (const meta of [{ path: "é".repeat(129) }, { contentType: "é".repeat(129) }]) expect(() => normalizeOaiRequestMetadata(meta)).toThrow("request_too_large");
    expect(() => normalizeOaiRequestMetadata({ method: "PUT" })).toThrow("request_rejected");
    expect(() => normalizeOaiRequestMetadata({ method: "x".repeat(17) })).toThrow("request_too_large");
    for (const status of [0, 65535]) expect(normalizeOaiResponseMetadata({ status }).status).toBe(status);
    for (const status of [-1, 65536, 2.5, NaN]) expect(() => normalizeOaiResponseMetadata({ status })).toThrow("request_rejected");
    const pool = new OaiChunkAssembler();
    for (const id of ["", "é".repeat(129)]) expect(() => pool.push("p", request({ id }))).toThrow(OaiChunkError);
    for (const seq of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) expect(() => pool.push("p", request({ seq }))).toThrow(OaiChunkError);
    expect(pool.push("p", request({ id: "é".repeat(128), last: true }))?.body.length).toBe(0);
  });
});

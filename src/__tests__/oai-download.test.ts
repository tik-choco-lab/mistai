import { describe, expect, it, vi } from "vitest";
import {
  OAI_CONTENT_WINDOW, buildOaiContentPath, parseOaiContentPath, parseOaiRange,
  splitOaiRange, oaiWindowPath, planOaiDownload, downloadOai3d, downloadOaiMedia,
  type OaiDownloadResponse,
} from "../oai-download.js";

const W = OAI_CONTENT_WINDOW;
const JOB_A = "gen3d_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const path = `/3d/generations/${JOB_A}/content`;
const res = (status: number, body: Uint8Array = new Uint8Array(0)): OaiDownloadResponse => ({ status, contentType: "application/octet-stream", body });
const collect = async (source: AsyncIterable<Uint8Array>): Promise<Uint8Array[]> => {
  const chunks: Uint8Array[] = [];
  for await (const body of source) chunks.push(body);
  return chunks;
};
const sleep = () => vi.fn(async (_: number) => {});

describe("OAI download routes", () => {
  // mistl develop src/ai/oai_tunnel.rs:2159-2202.
  it("matches strict, bounded decimal range queries", () => {
    expect(splitOaiRange(path)).toEqual({ path });
    expect(splitOaiRange("/models")).toEqual({ path: "/models" });
    for (const [start, end] of [[0, 9], [0, W - 1], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]]) {
      expect(splitOaiRange(`${path}?range=${start}-${end}`)).toEqual({ path, range: { start, end } });
    }
    for (const query of ["", "range=", "range=0-", "range=-9", "range=9-0", "range=+0-9", "range=0-+9", "range=0-9&x=y", "range=0-9?x=y", "range=0-9-10", "Range=0-9", "range=0-18446744073709551616", "range=0-8388608", "range= 0-9", "range=０-9", "range=18446744073709551615-18446744073709551615", "range=9007199254740992-9007199254740992", "variant=video", "range=0-9&range=0-9"]) {
      expect(() => splitOaiRange(`${path}?${query}`), query).toThrow("request_rejected");
    }
    for (const invalid of ["/models", "/3d/generations", "/3d/generations/invalid/content", "/3d/generations/gen3d_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/content"]) {
      expect(() => splitOaiRange(`${invalid}?range=0-9`)).toThrow("request_rejected");
    }
    expect(parseOaiRange("001-009")).toEqual({ start: 1, end: 9 });
  });

  // Specification section 9, and mistl develop src/ai/oai_tunnel.rs:1559-1621.
  it("validates media IDs and variants, and builds the range GET vector", () => {
    const bare = buildOaiContentPath("videos", "video_1", { variant: "video" });
    expect(oaiWindowPath(bare, 0, W - 1)).toBe("/videos/video_1/content?variant=video&range=0-8388607");
    expect(parseOaiContentPath("/videos/video_1/content?range=0-99&variant=preview")).toEqual({ family: "videos", id: "video_1", variant: "preview", range: { start: 0, end: 99 } });
    expect(splitOaiRange("/music/job/content?range=0-9&variant=preview")).toEqual({ path: "/music/job/content?variant=preview", range: { start: 0, end: 9 } });
    expect(buildOaiContentPath("3d", JOB_A)).toBe(path);
    for (const variant of ["v", "a".repeat(32), "with_123"]) expect(parseOaiContentPath(buildOaiContentPath("music", "job-1", { variant })).variant).toBe(variant);
    for (const query of ["variant=", "variant=VIDEO", "variant=%76ideo", "variant=video&variant=audio", "variant=" + "a".repeat(33), "variant=video&range=0-9&range=0-9", "range=0-9&unknown=1", "variant=video&"]) {
      expect(() => parseOaiContentPath(`/videos/job/content?${query}`)).toThrow("request_rejected");
    }
    for (const id of ["", "a.b", "foo/bar", "a".repeat(129), "é", "foo%20bar"]) expect(() => buildOaiContentPath("videos", id)).toThrow();
    expect(buildOaiContentPath("videos", "a".repeat(128))).toContain("a".repeat(128));
    expect(() => buildOaiContentPath("3d", JOB_A, { variant: "video" })).toThrow();
    expect(() => oaiWindowPath(`${bare}&range=0-1`, 2, 3)).toThrow();
    expect(() => parseOaiContentPath("/videos/video_1?range=0-9")).toThrow();
    expect(() => parseOaiContentPath("/v1/videos/video_1/content")).toThrow();
    expect(splitOaiRange("/motion/clips?model=m")).toEqual({ path: "/motion/clips?model=m" });
  });

  it("plans inclusive windows and exact endpoints lazily", () => {
    expect([...planOaiDownload(0)]).toEqual([]);
    expect([...planOaiDownload(W - 1)]).toEqual([{ start: 0, end: W - 2 }]);
    expect([...planOaiDownload(W)]).toEqual([{ start: 0, end: W - 1 }]);
    expect([...planOaiDownload(W + 1)]).toEqual([{ start: 0, end: W - 1 }, { start: W, end: W }]);
    for (const n of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(() => [...planOaiDownload(n)]).toThrow();
  });
});

describe("OAI content downloading", () => {
  // mistl develop src/ai/api_server.rs:4084-4138.
  it("streams 3D windows in order without prefetching", async () => {
    const large = new Uint8Array(W).fill(7);
    const tail = Uint8Array.of(1, 2, 3);
    const fetch = vi.fn(async (start: number, _end: number) => res(206, start === 0 ? large : tail));
    const stream = downloadOai3d(W + 3, fetch);
    expect(fetch).not.toHaveBeenCalled();
    expect((await stream.next()).value).toBe(large);
    expect(fetch.mock.calls).toEqual([[0, W - 1]]);
    expect((await stream.next()).value).toBe(tail);
    expect(fetch.mock.calls).toEqual([[0, W - 1], [W, W + 2]]);
    expect((await stream.next()).done).toBe(true);
  });

  // mistl develop src/ai/api_server.rs:4139-4222.
  it.each(["relay", "5xx", "length"])("retries a 3D %s failure with the identical range", async failure => {
    const pause = sleep();
    const success = Uint8Array.of(71, 76, 66);
    let calls = 0;
    const fetch = vi.fn(async (_start: number, _end: number) => {
      if (++calls === 1) {
        if (failure === "relay") throw new Error("simulated transport failure");
        if (failure === "5xx") return res(502);
        return res(206, Uint8Array.of(71));
      }
      return res(206, success);
    });
    expect(await collect(downloadOai3d(3, fetch, { sleep: pause }))).toEqual([success]);
    expect(fetch.mock.calls).toEqual([[0, 2], [0, 2]]);
    expect(pause.mock.calls).toEqual([[1000]]);
  });

  // mistl develop src/ai/api_server.rs:4224-4270.
  it("stops after three failed attempts of a later 3D window", async () => {
    const pause = sleep();
    const large = new Uint8Array(W).fill(7);
    const fetch = vi.fn(async (start: number, _end: number) => start === 0 ? res(206, large) : res(502));
    const stream = downloadOai3d(W + 3, fetch, { sleep: pause });
    expect((await stream.next()).value).toBe(large);
    await expect(stream.next()).rejects.toMatchObject({ status: 502 });
    expect(fetch.mock.calls).toEqual([[0, W - 1], [W, W + 2], [W, W + 2], [W, W + 2]]);
    expect(pause.mock.calls).toEqual([[1000], [2000]]);
  });

  it("accepts 3D 200 only for a complete first window; retries mismatched lengths", async () => {
    const body = Uint8Array.of(1, 2, 3);
    expect(await collect(downloadOai3d(3, async () => res(200, body)))).toEqual([body]);
    const pause = sleep();
    const oversized = vi.fn(async () => res(206, new Uint8Array(4)));
    await expect(collect(downloadOai3d(3, oversized, { sleep: pause }))).rejects.toThrow("Invalid content window length");
    expect(oversized).toHaveBeenCalledTimes(3);
    const invalid = vi.fn(async () => res(200, new Uint8Array(W)));
    await expect(collect(downloadOai3d(W + 1, invalid, { sleep: pause }))).rejects.toMatchObject({ status: 200 });
    expect(invalid).toHaveBeenCalledTimes(1);
    const notFound = vi.fn(async () => res(404));
    await expect(collect(downloadOai3d(3, notFound, { sleep: pause }))).rejects.toMatchObject({ status: 404 });
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  // mistl develop src/ai/api_server.rs:185-214 (JobContent::open) and 3358-3393.
  it("finishes media on short/empty 206 or first 200; first window is not retried", async () => {
    for (const [status, size] of [[206, 3], [206, 0], [200, 3], [200, W + 1]]) {
      const body = new Uint8Array(size).fill(1);
      const fetch = vi.fn(async (_start: number, _end: number) => res(status, body));
      const chunks = await collect(downloadOaiMedia(fetch));
      expect(chunks.length).toBe(size > 0 ? 1 : 0);
      if (size) expect(chunks[0]).toBe(body);
      expect(fetch.mock.calls).toEqual([[0, W - 1]]);
    }
    const denied = res(409, Uint8Array.of(1));
    const fetch = vi.fn(async () => denied);
    await expect(collect(downloadOaiMedia(fetch))).rejects.toMatchObject({ response: denied, status: 409 });
    expect(fetch).toHaveBeenCalledTimes(1);
    for (const status of [416, 503]) {
      const reply = res(status, Uint8Array.of(7));
      const passthrough = vi.fn(async () => reply);
      await expect(collect(downloadOaiMedia(passthrough))).rejects.toMatchObject({ response: reply, status });
      expect(passthrough).toHaveBeenCalledTimes(1);
    }
    const broken = vi.fn(async () => { throw new Error("relay down"); });
    await expect(collect(downloadOaiMedia(broken))).rejects.toThrow("Content window relay failed");
    expect(broken).toHaveBeenCalledTimes(1);
  });

  // mistl develop src/ai/api_server.rs:3395-3455.
  it.each([206, 416, 200, 503])("retries later windows, handles final HTTP %s", async finalStatus => {
    const pause = sleep();
    const large = new Uint8Array(W);
    const tail = Uint8Array.of(2, 2, 2);
    let calls = 0;
    const fetch = vi.fn(async (_start: number, _end: number) => {
      switch (calls++) {
        case 0: return res(206, large);
        case 1: throw new Error("temporary relay failure");
        case 2: return res(502);
        default: return res(finalStatus, finalStatus === 206 ? tail : new Uint8Array(0));
      }
    });
    const stream = downloadOaiMedia(fetch, { sleep: pause });
    expect((await stream.next()).value).toBe(large);
    if (finalStatus === 206) {
      expect((await stream.next()).value).toBe(tail);
      expect((await stream.next()).done).toBe(true);
    } else if (finalStatus === 416) expect((await stream.next()).done).toBe(true);
    else await expect(stream.next()).rejects.toMatchObject({ status: finalStatus });
    expect(fetch.mock.calls).toEqual([[0, W - 1], [W, 2 * W - 1], [W, 2 * W - 1], [W, 2 * W - 1]]);
    expect(pause.mock.calls).toEqual([[1000], [2000]]);
  });

  // mistl develop src/ai/api_server.rs:1612-1640: only later windows retry.
  it("retries later-window relay and 5xx errors, not oversized 206 or 4xx", async () => {
    const pause = sleep();
    const full = new Uint8Array(W);
    let calls = 0;
    const fetch = vi.fn(async () => {
      calls++;
      if (calls === 1) return res(206, full);
      if (calls === 2) throw new Error("network");
      if (calls === 3) return res(503);
      return res(206, Uint8Array.of(7));
    });
    const got = await collect(downloadOaiMedia(fetch, { sleep: pause }));
    expect(got.map(c => c.length)).toEqual([W, 1]);
    expect(got[0]).toBe(full);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(pause.mock.calls).toEqual([[1000], [2000]]);
    const oversize = vi.fn(async () => res(206, new Uint8Array(W + 1)));
    await expect(collect(downloadOaiMedia(oversize, { sleep: pause }))).rejects.toThrow("Invalid content window length");
    expect(oversize).toHaveBeenCalledTimes(1);
    const terminal = new Error("forbidden");
    const reject = vi.fn(async () => { throw terminal; });
    await expect(collect(downloadOaiMedia(reject, { sleep: pause, isRetryableError: () => false }))).rejects.toBe(terminal);
    expect(reject).toHaveBeenCalledTimes(1);
  });

  it("interrupts retry backoff without retrying an aborted download", async () => {
    vi.useFakeTimers();
    try {
      const ctrl = new AbortController();
      let calls = 0;
      const fetch = vi.fn(async () => (calls++ === 0 ? res(206, new Uint8Array(W)) : res(503)));
      const it = downloadOaiMedia(fetch, { signal: ctrl.signal });
      await it.next();
      const next = it.next();
      const assertion = expect(next).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);
      ctrl.abort();
      await assertion;
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
});

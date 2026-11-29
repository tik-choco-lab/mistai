import { describe, expect, it, vi } from "vitest";
import { parseSse, type SseEvent, type SseParserOptions } from "../sse.js";

const encoder = new TextEncoder();

function readable(parts: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { for (const part of parts) c.enqueue(part); c.close(); } });
}

async function parse(parts: Uint8Array[], options?: SseParserOptions): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  for await (const event of parseSse(readable(parts), options)) events.push(event);
  return events;
}

function textParts(...parts: string[]): Uint8Array[] { return parts.map(part => encoder.encode(part)); }

describe("SSE EventSource parser", () => {
  it("keeps the spec.md section 10 [DONE] sentinel as ordinary data", async () => {
    expect(await parse(textParts("data: ", "[DONE]\n\n"))).toEqual([
      { event: "message", data: "[DONE]", id: "" },
    ]);
  });

  it("decodes split UTF-8 characters, including a four-byte emoji and a split BOM", async () => {
    const bytes = encoder.encode("\uFEFFevent: 更新\r\nid: 番号\r\ndata: 日本語😀\r\n\r\n");
    const parts = Array.from(bytes, byte => Uint8Array.of(byte));
    expect(await parse(parts)).toEqual([{ event: "更新", data: "日本語😀", id: "番号" }]);
  });

  it("treats CRLF, CR and LF as line endings even across chunks", async () => {
    expect(await parse(textParts(
      ": heartbeat\r", "\n", "event: delta\r", "data: first\n", "data: second\r", "\n\r", "\n",
      "data: third\r\r", "data: fourth\n\n",
    ))).toEqual([
      { event: "delta", data: "first\nsecond", id: "" },
      { event: "message", data: "third", id: "" },
      { event: "message", data: "fourth", id: "" },
    ]);
  });

  it("retains the ID, ignores NUL IDs and resets it with an empty id field", async () => {
    expect(await parse(textParts("id: 42\n\ndata: a\n\nid: x\0y\ndata: b\n\nid\ndata: c\n\n"))).toEqual([
      { event: "message", data: "a", id: "42" },
      { event: "message", data: "b", id: "42" },
      { event: "message", data: "c", id: "" },
    ]);
  });

  it("applies valid retry fields even in a retry-only block", async () => {
    const onRetry = vi.fn();
    expect(await parse(textParts(
      "retry: 00100\n\ndata: a\n\nretry: -1\nretry: 1.2\nretry:\nretry:  99\nretry: 7 \nretry: 1e4\nretry: １２\nretry: 9007199254740992\ndata: b\n\nretry: 0\ndata: c\n\n",
    ), { onRetry })).toEqual([
      { event: "message", data: "a", id: "", retry: 100 },
      { event: "message", data: "b", id: "", retry: 100 },
      { event: "message", data: "c", id: "", retry: 0 },
    ]);
    expect(onRetry.mock.calls).toEqual([[100], [0]]);
  });

  it("removes exactly one leading ASCII space, preserves colons and blank data lines", async () => {
    expect(await parse(textParts("event: custom\nunknown: x\nDATA: ignored\ndata:  a:b\ndata:\tvalue\ndata\ndata: end  \n\n"))).toEqual([
      { event: "custom", data: " a:b\n\tvalue\n\nend  ", id: "" },
    ]);
  });

  it("dispatches an explicit empty data field but not an event-only or comment-only block", async () => {
    expect(await parse(textParts("event: lost\n\n: heartbeat\n\ndata:\n\nevent: previous\nevent:\ndata: x\n\n"))).toEqual([
      { event: "message", data: "", id: "" },
      { event: "message", data: "x", id: "" },
    ]);
  });

  it("discards incomplete events at EOF without synthesizing a blank line", async () => {
    expect(await parse(textParts("data: complete\n\ndata: incomplete\n"))).toEqual([
      { event: "message", data: "complete", id: "" },
    ]);
    expect(await parse(textParts("data: unfinished"))).toEqual([]);
    expect(await parse(textParts("data: final\r\r"))).toEqual([
      { event: "message", data: "final", id: "" },
    ]);
  });

  it("emits an event before upstream closes", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const source = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    const events = parseSse(source)[Symbol.asyncIterator]();
    const event = events.next();
    controller.enqueue(encoder.encode("data: hello\n\n"));
    expect(await event).toEqual({ done: false, value: { event: "message", data: "hello", id: "" } });
    controller.close();
    expect((await events.next()).done).toBe(true);
    expect(source.locked).toBe(false);
  });

  it("cancels upstream and releases its reader when the consumer stops", async () => {
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(encoder.encode("data: [DONE]\n\n")); }, cancel });
    for await (const event of parseSse(source)) {
      if (event.data === "[DONE]") break;
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(source.locked).toBe(false);
  });
});

/** A dispatched EventSource event. `[DONE]` is ordinary data for the caller. */
export interface SseEvent {
  event: string;
  data: string;
  /** Last event ID, retained across events until explicitly reset. */
  id: string;
  /** Most recent valid reconnection delay in milliseconds, if advertised. */
  retry?: number;
}

export interface SseParserOptions {
  /** Also observes retry fields in blocks that do not dispatch a data event. */
  onRetry?(milliseconds: number): void;
}

/**
 * Parse UTF-8 SSE using the WHATWG EventSource line/field/dispatch rules.
 * No OpenAI-specific JSON parsing or sentinel handling is performed.
 */
export async function* parseSse(
  readable: ReadableStream<Uint8Array>, options: SseParserOptions = {},
): AsyncIterable<SseEvent> {
  const reader = readable.getReader();
  // Streaming decode carries incomplete UTF-8 sequences across chunks and
  // strips the initial BOM, not BOMs occurring later in the event stream.
  const decoder = new TextDecoder("utf-8");
  let eof = false;
  let line = "";
  let skipLF = false;
  let data: string[] = [];
  let event = "";
  let id = "";
  let retry: number | undefined;

  function processLine(value: string): SseEvent | undefined {
    if (value === "") {
      const dispatched: SseEvent | undefined = data.length === 0 ? undefined : {
        event: event || "message", data: data.join("\n"), id,
        ...(retry === undefined ? {} : { retry }),
      };
      data = [];
      event = "";
      return dispatched;
    }
    if (value.startsWith(":")) return; // Comment/heartbeat.
    const colon = value.indexOf(":");
    const field = colon < 0 ? value : value.slice(0, colon);
    let payload = colon < 0 ? "" : value.slice(colon + 1);
    // Remove exactly one leading ASCII space (not all whitespace).
    if (payload.startsWith(" ")) payload = payload.slice(1);
    switch (field) {
      case "event": event = payload; break;
      case "data": data.push(payload); break;
      case "id": if (!payload.includes("\0")) id = payload; break;
      case "retry": {
        if (payload.length !== 0 && !/[^0-9]/.test(payload)) {
          const delay = Number(payload);
          // Do not expose a rounded/unrepresentable JS timer value.
          if (Number.isSafeInteger(delay)) {
            retry = delay;
            options.onRetry?.(delay);
          }
        }
        break;
      }
    }
  }

  function* consume(text: string): Iterable<SseEvent> {
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (skipLF) {
        skipLF = false;
        if (char === "\n") { start = i + 1; continue; }
      }
      if (char !== "\r" && char !== "\n") continue;
      line += text.slice(start, i);
      const dispatched = processLine(line);
      line = "";
      start = i + 1;
      // CR itself terminates the line; a following LF is part of the same
      // terminator, including when it is in the next input chunk.
      skipLF = char === "\r";
      if (dispatched) yield dispatched;
    }
    line += text.slice(start);
  }

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) { eof = true; break; }
      yield* consume(decoder.decode(value, { stream: true }));
    }
    yield* consume(decoder.decode());
    // An event without its terminating blank line is discarded at EOF.
  } finally {
    if (!eof) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Minimal OpenAI-compatible chat completions client. Streams via SSE when
// possible, falling back to a single non-streaming response if the server
// doesn't return an event-stream body.
//
// Unified from tc-mistllm/src/lib/openai.ts (callOpenAI/fetchModels) and
// tc-translate/src/lib/llm.ts (temperature / reasoning_effort support).

import { MAX_TOOL_CALLS, requestUsesTools, type ChatMessage, type ToolCallOptions } from "./protocol.js";
import { MistaiError } from "./errors.js";
import { sendChatWithCompat, type ChatProviderKind } from "./provider-compat.js";

// Use the same bounded, timeout-aware HTTP adapters for direct callers and
// room providers; their config identifies the already-resolved upstream model.
export { synthesizeVoiceUpstream, transcribeVoiceUpstream } from "./voice-provider.js";

export interface OpenAIConfig {
  baseUrl: string;
  apiKey: string;
  model?: string;
  reasoningEffort?: string;
  /** Overrides the upstream kind guessed from baseUrl (see provider-compat). */
  providerKind?: ChatProviderKind;
}

export type FetchFn = typeof fetch;

/**
 * Calls {baseUrl}/chat/completions with the given messages. `onDelta` is
 * invoked for each streamed content fragment. Resolves with the full
 * assembled content once the response completes. The optional fifth argument
 * forwards tool fields and receives complete merged tool calls at completion.
 */
export async function streamChatCompletion(
  config: OpenAIConfig,
  messages: ChatMessage[],
  onDelta?: (delta: string) => void,
  fetchFn: FetchFn = fetch,
  toolOptions: ToolCallOptions = {},
): Promise<string> {
  const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const toolAware = requestUsesTools(messages, toolOptions) || toolOptions.onToolCalls !== undefined;

  const request = {
    model: config.model,
    messages: messages.map(m => m.role === "assistant" && m.content === "" && m.tool_calls !== undefined
      ? { ...m, content: null } : m),
    stream: true,
    ...(config.reasoningEffort !== undefined ? { reasoning_effort: config.reasoningEffort } : {}),
    ...(toolOptions.tools !== undefined ? { tools: toolOptions.tools } : {}),
    ...(toolOptions.tool_choice !== undefined ? { tool_choice: toolOptions.tool_choice } : {}),
  };

  let response: Response;
  try {
    response = await sendChatWithCompat(request, config, body => fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
    }));
  } catch (err) {
    throw new MistaiError("UPSTREAM_REQUEST_FAILED", `LLM API request failed: ${(err as Error).message}`);
  }

  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    throw new MistaiError("UPSTREAM_HTTP_ERROR", `LLM API returned an error (${response.status}): ${bodyText.slice(0, 500)}`, {
      status: response.status,
    });
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream") && response.body) {
    return streamSse(response.body, onDelta, toolAware, toolOptions.onToolCalls);
  }

  const json = await response.json().catch(() => null);
  const message = (json as { choices?: { message?: { content?: unknown; tool_calls?: unknown } }[] } | null)?.choices?.[0]?.message;
  const acc = new ToolCallAccumulator();
  if (toolAware) acc.apply(message?.tool_calls);
  const calls = acc.finish();
  const content = typeof message?.content === "string" ? message.content
    : message?.content == null && calls.length > 0 ? "" : undefined;
  if (content === undefined) {
    throw new MistaiError("UPSTREAM_BAD_RESPONSE", "LLM API returned a response with an unexpected format");
  }
  if (calls.length === 0 || content.length > 0) onDelta?.(content);
  if (calls.length > 0) toolOptions.onToolCalls?.(calls);
  return content;
}

/**
 * Fetches the list of available model ids from {baseUrl}/models. Validates
 * that the response has the expected `{ data: [{ id: string }, ...] }`
 * shape and throws a clear error otherwise.
 */
export async function fetchModels(
  config: Pick<OpenAIConfig, "baseUrl" | "apiKey">,
  fetchFn: FetchFn = fetch,
): Promise<string[]> {
  const url = `${config.baseUrl.replace(/\/+$/, "")}/models`;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
      },
    });
  } catch (err) {
    throw new MistaiError("UPSTREAM_REQUEST_FAILED", `Failed to fetch the model list: ${(err as Error).message}`);
  }

  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    throw new MistaiError("UPSTREAM_HTTP_ERROR", `Model list request returned an error (${response.status}): ${bodyText.slice(0, 500)}`, {
      status: response.status,
    });
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new MistaiError("UPSTREAM_BAD_RESPONSE", "Model list response is not valid JSON");
  }

  const data = (json as { data?: unknown })?.data;
  if (!Array.isArray(data)) {
    throw new MistaiError("UPSTREAM_BAD_RESPONSE", "Model list response had an unexpected format");
  }

  const ids = data
    .map((entry) => (typeof entry === "object" && entry !== null ? (entry as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  if (ids.length === 0) {
    throw new MistaiError("MODEL_LIST_EMPTY", "Model list was empty or could not be parsed");
  }

  return ids;
}

/**
 * OpenAI's documented voice set, used as a last-resort UI fallback when a
 * TTS endpoint can't list its voices (fetchVoices below returns `[]` rather
 * than throwing, so callers reach for this or their own adapter-supplied
 * list instead). Ported from tc-translate's/tc-lingo's `src/lib/voices.ts`.
 */
export const OPENAI_TTS_VOICES: string[] = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "fable",
  "onyx",
  "nova",
  "sage",
  "shimmer",
  "verse",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Parses a voices response body, tolerating array/`voices`/`data` wrappers and string/object entries. Ported from tc-translate's/tc-lingo's `parseVoicesBody`. */
function parseVoicesBody(body: unknown): string[] {
  const rawList = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body.voices)
      ? body.voices
      : isRecord(body) && Array.isArray(body.data)
        ? body.data
        : [];

  return rawList
    .map((entry): string => {
      if (typeof entry === "string") return entry;
      if (isRecord(entry)) {
        if (typeof entry.id === "string") return entry.id;
        if (typeof entry.name === "string") return entry.name;
        if (typeof entry.voice === "string") return entry.voice;
      }
      return "";
    })
    .filter((id): id is string => id.length > 0);
}

/** Tries one candidate voices endpoint; returns null (not throw) so the caller can try the next one. */
async function tryVoicesEndpoint(url: string, apiKey: string, fetchFn: FetchFn): Promise<string[] | null> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "GET",
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    });
  } catch {
    return null; // network error — fall through to the next candidate endpoint
  }
  if (!response.ok) return null;

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    return null;
  }

  const voices = parseVoicesBody(json);
  return voices.length > 0 ? voices : null;
}

/**
 * Fetches TTS voice names from `{baseUrl}/audio/voices`, falling back to
 * `{baseUrl}/voices` if that doesn't return a usable list. Unlike
 * fetchModels, this never throws: OpenAI's own API has no voices-listing
 * endpoint at all, so "can't determine the list" is an expected, common
 * outcome here — callers (a provider deciding what to advertise, or a
 * picker UI) fall back to `[]`/their own default rather than treating it as
 * an error. Ported (and promoted to this shared library) from
 * tc-translate's/tc-lingo's `src/lib/voices.ts`.
 */
export async function fetchVoices(baseUrl: string, apiKey = "", fetchFn: FetchFn = fetch): Promise<string[]> {
  const base = baseUrl.replace(/\/+$/, "");
  const candidates = [`${base}/audio/voices`, `${base}/voices`];

  for (const url of candidates) {
    const voices = await tryVoicesEndpoint(url, apiKey, fetchFn);
    if (voices) return voices;
  }

  return [];
}

// mistl openai.rs:151-237: combine by index, not array position unless index
// is missing/invalid; id/name are first non-empty values, arguments concatenate.
const MAX_TOOL_ARGS_BYTES = 4 * 1024 * 1024;
const MAX_SSE_LINE_BYTES = 8 * 1024 * 1024;
type PartialToolCall = { id: string; name: string; arguments: string };

class ToolCallAccumulator {
  private readonly calls = new Map<number, PartialToolCall>();
  private argsBytes = 0;

  apply(delta: unknown): void {
    if (!Array.isArray(delta)) return;
    for (const [pos, item] of delta.entries()) {
      const raw = isRecord(item) ? item : {};
      const index = typeof raw.index === "number" && Number.isInteger(raw.index) && raw.index >= 0 ? raw.index : pos;
      if (index >= MAX_TOOL_CALLS) throw new MistaiError("UPSTREAM_BAD_RESPONSE", "Upstream returned too many tool calls.");
      let entry = this.calls.get(index);
      if (!entry) {
        entry = { id: "", name: "", arguments: "" };
        this.calls.set(index, entry);
      }
      if (!entry.id && typeof raw.id === "string") entry.id = raw.id;
      if (!isRecord(raw.function)) continue;
      if (!entry.name && typeof raw.function.name === "string") entry.name = raw.function.name;
      if (typeof raw.function.arguments === "string") {
        this.argsBytes += new TextEncoder().encode(raw.function.arguments).byteLength;
        if (this.argsBytes > MAX_TOOL_ARGS_BYTES) throw new MistaiError("UPSTREAM_BAD_RESPONSE", "Upstream tool call arguments are too large.");
        entry.arguments += raw.function.arguments;
      }
    }
  }

  finish(): unknown[] {
    return [...this.calls.entries()].sort(([a], [b]) => a - b)
      .filter(([, call]) => call.name.length > 0)
      .map(([index, call]) => ({
        id: call.id || `call_${index}`, type: "function",
        function: { name: call.name, arguments: call.arguments },
      }));
  }
}

async function streamSse(
  body: ReadableStream<Uint8Array>,
  onDelta: ((delta: string) => void) | undefined,
  toolAware: boolean,
  onToolCalls?: ToolCallOptions["onToolCalls"],
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = new Uint8Array(0);
  let lineBytes = 0;
  let full = "";
  const acc = new ToolCallAccumulator();
  // Apply extension-specific limits/errors only in tool-aware calls; legacy
  // text-only calls keep their original behavior, including ignored SSE fields.
  const lineLimit = toolAware ? MAX_SSE_LINE_BYTES : Infinity;

  const applyLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const data = trimmed.slice("data:".length).trim();
    if (data === "[DONE]") return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return; // Ignore malformed SSE lines (e.g. keep-alive comments).
    }
    if (toolAware && isRecord(parsed) && parsed.error != null) {
      const err = parsed.error;
      const detail = isRecord(err) && typeof err.message === "string" ? err.message
        : typeof err === "string" ? err : JSON.stringify(err);
      throw new MistaiError("UPSTREAM_HTTP_ERROR", `LLM API returned an error (502): ${detail.slice(0, 500)}`, { status: 502 });
    }
    const delta = (parsed as { choices?: { delta?: { content?: unknown; tool_calls?: unknown } }[] })?.choices?.[0]?.delta;
    if (toolAware) acc.apply(delta?.tool_calls);
    if (typeof delta?.content === "string" && delta.content.length > 0) {
      full += delta.content;
      onDelta?.(delta.content);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let start = 0; start < value.length;) {
        const newline = value.indexOf(10, start);
        const end = newline < 0 ? value.length : newline + 1;
        const part = value.subarray(start, end);
        const required = lineBytes + part.length;
        if (required > lineLimit) throw new MistaiError("UPSTREAM_BAD_RESPONSE", "Upstream SSE line is too large.");
        // Decode only complete lines (HTTP reads can split a UTF-8 character).
        if (lineBytes === 0 && newline >= 0) {
          applyLine(decoder.decode(part));
        } else {
          // Grow a bounded contiguous buffer for fragmented lines rather than
          // retaining an unbounded number of tiny HTTP chunks.
          if (required > buffer.length) {
            const grown = new Uint8Array(Math.min(lineLimit, Math.max(required, buffer.length * 2, 1024)));
            grown.set(buffer.subarray(0, lineBytes));
            buffer = grown;
          }
          buffer.set(part, lineBytes);
          lineBytes = required;
          if (newline >= 0) {
            applyLine(decoder.decode(buffer.subarray(0, lineBytes)));
            lineBytes = 0;
          }
        }
        start = end;
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }

  const calls = acc.finish();
  if (calls.length > 0) onToolCalls?.(calls);
  return full;
}

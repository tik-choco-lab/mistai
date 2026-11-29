// Consumer-side logic: sends llm_request messages and correlates streamed
// responses back to the originating request by id. Network I/O is injected
// for testability.
//
// Unified from tc-mistllm/src/lib/consumer.ts and
// tc-translate/src/lib/mistllm/consumer.ts, with the per-request timeout from
// tc-pdf-viewer/src/services/mistllm.js.

import { helloServices, MAX_TOOL_CALLS, requestUsesTools, TOOLS_SERVICE, type ChatMessage, type ProtocolMessage, type ToolCallOptions } from "./protocol.js";
import { randomId } from "./id.js";
import { MistaiError } from "./errors.js";

export type SendFn = (toId: string, msg: ProtocolMessage) => void;

export interface ConsumerRequestOptions extends ToolCallOptions {
  model?: string;
  /** Cancels this request locally; does not cancel inference already sent to the provider. */
  signal?: AbortSignal;
  /** Task effort sent as reasoning_effort; undefined leaves the provider default in effect. */
  reasoningEffort?: string;
  onDelta?: (delta: string, full: string) => void;
  /**
   * Rejects the request if neither done nor error arrives within this window.
   * Any received chunk resets the timer — a streaming response is alive.
   * Undefined means no timeout.
   */
  timeoutMs?: number;
}

export interface PendingRequest {
  /** Which provider this request was sent to, so a disconnect can reject just its requests. */
  providerId: string;
  content: string;
  onDelta?: (delta: string, full: string) => void;
  onToolCalls?: ToolCallOptions["onToolCalls"];
  resolve: (content: string) => void;
  reject: (err: Error) => void;
  /** Next seq expected from a sequenced sender; out-of-order chunks buffer here until it's their turn. */
  nextSeq: number;
  buffered: Map<number, string>;
  timer: ReturnType<typeof setTimeout> | null;
  timeoutMs?: number;
}

// mistl consumer.rs:118-123, 651-725. Apply the response bounds to tool
// requests without changing the existing limits/behavior of plain chat.
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_BUFFERED_CHUNKS = 1024;
const MAX_SEQ_GAP = 1024;
type PendingChatRequest = PendingRequest & {
  budget?: { content: number; buffered: number };
  removeAbortListener?: () => void;
};
const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const responseTooLarge = () => new MistaiError("REMOTE_ERROR", "Provider response exceeded the maximum size.");

export class ConsumerService {
  private readonly pending = new Map<string, PendingChatRequest>();
  private readonly toolsProviders = new Set<string>();
  private readonly send: SendFn;

  constructor(send: SendFn) {
    this.send = send;
  }

  /** Sends a chat request to `providerId` and resolves with the full assembled reply. */
  request(providerId: string, messages: ChatMessage[], options: ConsumerRequestOptions = {}): Promise<string> {
    const { model, reasoningEffort, onDelta, timeoutMs, tools, tool_choice, onToolCalls, signal } = options;
    if (signal?.aborted) return Promise.reject(signal.reason);
    const usesTools = requestUsesTools(messages, options);
    if (usesTools && !this.toolsProviders.has(providerId)) {
      return Promise.reject(new MistaiError("TOOLS_UNSUPPORTED", "The provider does not advertise the tools capability."));
    }
    const id = randomId();
    return new Promise((resolve, reject) => {
      const entry: PendingChatRequest = {
        providerId,
        content: "",
        onDelta,
        onToolCalls,
        resolve,
        reject,
        nextSeq: 0,
        buffered: new Map(),
        timer: null,
        timeoutMs,
        ...(usesTools ? { budget: { content: 0, buffered: 0 } } : {}),
      };
      this.pending.set(id, entry);
      if (signal) {
        const onAbort = () => {
          this.settle(id, entry);
          reject(signal.reason);
        };
        entry.removeAbortListener = () => signal.removeEventListener("abort", onAbort);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }
      }
      this.resetTimeout(id, entry);
      const req: ProtocolMessage = {
        v: 1, type: "llm_request", id, messages,
        ...(model ? { model } : {}),
        ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
        ...(tools !== undefined ? { tools } : {}),
        ...(tool_choice !== undefined ? { tool_choice } : {}),
      };
      try {
        this.send(providerId, req);
      } catch (err) {
        this.settle(id, entry);
        reject(err);
      }
    });
  }

  /** Rejects every in-flight request, e.g. when tearing down the whole session. */
  rejectAll(err: Error): void {
    for (const [id, entry] of this.pending) {
      this.settle(id, entry);
      entry.reject(err);
    }
  }

  /**
   * Rejects only the in-flight requests sent to `providerId`, e.g. when that
   * one provider disconnects — requests to other providers are left intact.
   */
  rejectByProvider(providerId: string, err: Error): void {
    this.toolsProviders.delete(providerId);
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.providerId !== providerId) continue;
      this.settle(id, entry);
      entry.reject(err);
    }
  }

  /** Feed replies and provider_hello messages (with sender id) into the service. */
  handleMessage(msg: ProtocolMessage, fromId?: string): void {
    if (msg.type === "provider_hello" && fromId !== undefined) {
      if (helloServices(msg).includes(TOOLS_SERVICE)) this.toolsProviders.add(fromId);
      else this.toolsProviders.delete(fromId);
      return;
    }
    if (msg.type !== "llm_response_chunk" && msg.type !== "llm_response_done" && msg.type !== "llm_error") {
      return;
    }
    const entry = this.pending.get(msg.id);
    if (!entry || (fromId !== undefined && entry.providerId !== fromId)) return;

    if (msg.type === "llm_response_chunk") {
      this.resetTimeout(msg.id, entry);
      const error = this.applyChunk(entry, msg.delta, msg.seq);
      if (error) {
        this.settle(msg.id, entry);
        entry.reject(error);
      }
    } else if (msg.type === "llm_response_done") {
      const final = msg.content ?? entry.content;
      this.settle(msg.id, entry);
      try {
        if ((entry.budget || msg.tool_calls !== undefined) && utf8Bytes(final) > MAX_RESPONSE_BYTES) {
          throw responseTooLarge();
        }
        if (msg.tool_calls !== undefined) {
          // mistl consumer.rs:702-712: bound the serialized calls, not just their count.
          if (!Array.isArray(msg.tool_calls) || msg.tool_calls.length > MAX_TOOL_CALLS ||
              utf8Bytes(JSON.stringify(msg.tool_calls)) > MAX_RESPONSE_BYTES) {
            throw responseTooLarge();
          }
          if (msg.tool_calls.length > 0) entry.onToolCalls?.(msg.tool_calls);
        }
        entry.resolve(final);
      } catch (err) {
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      }
    } else if (msg.type === "llm_error") {
      this.settle(msg.id, entry);
      entry.reject(MistaiError.fromRemote(msg.message, msg.code));
    }
  }

  private settle(id: string, entry: PendingChatRequest): void {
    this.pending.delete(id);
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = null;
    entry.removeAbortListener?.();
    entry.removeAbortListener = undefined;
    entry.buffered.clear();
    entry.content = "";
  }

  private resetTimeout(id: string, entry: PendingRequest): void {
    if (entry.timeoutMs === undefined) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (!this.pending.has(id)) return;
      this.settle(id, entry);
      entry.reject(new MistaiError("REQUEST_TIMEOUT", "LLM request timed out."));
    }, entry.timeoutMs);
  }

  /**
   * Applies a chunk to `entry`, reordering by `seq` when present. Chunks
   * without a seq (legacy senders) are applied immediately in arrival order.
   */
  private applyChunk(entry: PendingChatRequest, delta: string, seq: number | undefined): Error | undefined {
    const budget = entry.budget;
    const append = (text: string): Error | undefined => {
      if (budget) {
        budget.content += utf8Bytes(text);
        if (budget.content > MAX_RESPONSE_BYTES) return responseTooLarge();
      }
      entry.content += text;
      entry.onDelta?.(text, entry.content);
    };
    if (seq === undefined) return append(delta);

    if (seq < entry.nextSeq) return; // stale duplicate
    if (seq > entry.nextSeq) {
      if (budget) {
        if (seq - entry.nextSeq > MAX_SEQ_GAP ||
            (entry.buffered.size >= MAX_BUFFERED_CHUNKS && !entry.buffered.has(seq))) {
          return new MistaiError("REMOTE_ERROR", "Provider sent too many out-of-order chunks.");
        }
        budget.buffered += utf8Bytes(delta) - utf8Bytes(entry.buffered.get(seq) ?? "");
        if (budget.content + budget.buffered > MAX_RESPONSE_BYTES) return responseTooLarge();
      }
      entry.buffered.set(seq, delta);
      return;
    }

    const error = append(delta);
    if (error) return error;
    entry.nextSeq += 1;

    let next = entry.buffered.get(entry.nextSeq);
    while (next !== undefined) {
      entry.buffered.delete(entry.nextSeq);
      if (budget) budget.buffered -= utf8Bytes(next);
      const error = append(next);
      if (error) return error;
      entry.nextSeq += 1;
      next = entry.buffered.get(entry.nextSeq);
    }
  }
}

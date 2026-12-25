// Provider-side logic: reacts to llm_request messages by calling an injected
// LLM function (the user's configured upstream API) and streaming the result
// back to the requester. Network I/O is injected so this can be unit-tested
// without mistlib or real fetch.
//
// Ported from tc-translate/src/lib/mistllm/provider.ts (the variant with the
// richer request log).

import { ERROR_CODE_UNSUPPORTED_SERVICE, ERROR_CODE_MODEL_NOT_SHARED, ERROR_CODE_REQUEST_REJECTED, ERROR_CODE_REQUEST_TOO_LARGE, MAX_TOOLS, MAX_TOOLS_BYTES, MAX_TOOL_CALLS, requestUsesTools } from "./protocol.js";
import type { ChatMessage, LlmRequestMsg, ProtocolMessage, ToolCallOptions } from "./protocol.js";
import { MistaiError, remoteErrorScope } from "./errors.js";
import { createVoiceInferenceLimiter, type VoiceInferenceLimiter } from "./voice-provider.js";
import type { GrantAccess, Network } from "./node.js";
import { isAuthenticatedPeer, senderAccount, senderNode, type AuthenticatedPeer, type MessageSender } from "./session/peer.js";
import type { GrantLimits } from "./identity/grant.js";
import { grantAuthority, isGuestGrant } from "./identity/grant-exchange.js";
import type { OaiResolveContext } from "./tunnel.js";

export type LlmCallFn = (
  messages: ChatMessage[],
  model: string | undefined,
  onDelta: (delta: string) => void,
  /** Request effort (or provider default). Three-argument handlers remain compatible. */
  reasoningEffort?: string,
  /** Tool request fields and a callback for the complete, merged calls. */
  toolOptions?: ToolCallOptions,
) => Promise<string>;

export type SendFn = (toId: string, msg: ProtocolMessage) => void;

export type ProviderLogStatus = "started" | "streaming" | "done" | "error";

export interface ProviderLogEntry {
  id: string;
  /** Node id the requester stated. Proven only when `did` is present. */
  fromId: string;
  /** DID of the requester's peer session. */
  did?: string;
  model?: string;
  status: ProviderLogStatus;
  startedAt: number;
  charCount: number;
  detail?: string;
}

export interface ProviderLogOptions {
  /** Default effort for requests from consumers that omit reasoning_effort. */
  reasoningEffort?: string;
  /** Opt in only if the handler/upstream supports tools; a function reads live configuration. */
  supportsTools?: boolean | (() => boolean);
  /** Share with voice services (and other chat services) for a provider-wide inference cap. */
  inferenceLimiter?: VoiceInferenceLimiter;
  /** Request-time admission. Decide on `sender`; `fromId` is what it states. Returns an optional output usage recorder. */
  authorize?: (fromId: string, sender: MessageSender) => ProviderUsageRecord | undefined | Promise<ProviderUsageRecord | undefined>;
  onRequestLog?: (entry: ProviderLogEntry) => void;
  /** Max number of log entries retained; oldest are dropped first. Defaults to 50. */
  maxLogEntries?: number;
}

export interface ProviderAccessRule { subject: string; expiresAt?: number }
/** Usage allowed per account. `period` defaults to a day. */
export type ProviderLimits = Partial<GrantLimits>;
/** Checked in the order deny, allow, `ai` grant, open mode, as in mistl. */
export interface ProviderAuthorizationPolicy {
  mode?: "open" | "allowlist";
  allow?: readonly ProviderAccessRule[];
  deny?: readonly ProviderAccessRule[];
  limits?: ProviderLimits;
  overrides?: readonly { subject: string; limits: ProviderLimits }[];
}
/** Unicode code points, or Number.MAX_SAFE_INTEGER when the output is unknown. */
export type ProviderUsageRecord = (outputChars: number) => void;
type UsageAccount = { id: string; limits?: ProviderLimits };
/** Accounts to charge together. With several grants, the first one with allowance left counts. */
type UsageOptions = UsageAccount[][];
const forbidden = () => MistaiError.fromRemote("Access denied", "forbidden");
const limitExceeded = () => MistaiError.fromRemote("Usage limit exceeded", "usage_limit_exceeded");

/** In-memory UTC-period request and output-character accounting, shared across rooms.
 * Only AI usage is metered here; max_stored_bytes is an escrow limit. */
export class ProviderUsageMeter {
  private readonly usage = new Map<string, { requests: number; outputChars: number; expires: number }>();
  reserve(accounts: readonly { id: string; limits?: ProviderLimits }[], now = Date.now(), outputMetered = true): ProviderUsageRecord {
    const date = new Date(now);
    const keys = accounts.flatMap(({ id, limits }) => {
      if (!limits || (limits.max_requests === undefined && limits.max_output_chars === undefined)) return [];
      for (const value of [limits.max_requests, limits.max_output_chars]) {
        if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw limitExceeded();
      }
      // Never admit an unmeterable text operation under an output quota.
      if (!outputMetered && limits.max_output_chars !== undefined) throw limitExceeded();
      const period = limits.period ?? "day";
      if (period !== "day" && period !== "month" && period !== "total") throw limitExceeded();
      const start = period === "total" ? 0 : Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), period === "day" ? date.getUTCDate() : 1);
      const expires = period === "total" ? Infinity : period === "day" ? start + 86_400_000 : Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
      return [{ key: JSON.stringify([id, period, start]), expires, limits }];
    });
    for (const [key, value] of this.usage) if (value.expires <= now) this.usage.delete(key);
    for (const { key, limits } of keys) {
      const value = this.usage.get(key);
      if ((limits.max_requests !== undefined && (value?.requests ?? 0) >= limits.max_requests) ||
          (limits.max_output_chars !== undefined && (value?.outputChars ?? 0) >= limits.max_output_chars)) throw limitExceeded();
    }
    // Check every account before incrementing any: peer and cap limits are independent.
    if (this.usage.size + keys.filter(({ key }) => !this.usage.has(key)).length > 4096) throw limitExceeded();
    const counters = keys.map(({ key, expires }) => {
      let value = this.usage.get(key);
      if (!value) this.usage.set(key, value = { requests: 0, outputChars: 0, expires });
      value.requests++;
      return value;
    });
    let recorded = false;
    return outputChars => {
      if (recorded) return;
      recorded = true;
      if (!Number.isSafeInteger(outputChars) || outputChars < 0) outputChars = Number.MAX_SAFE_INTEGER;
      for (const counter of counters) counter.outputChars = Math.min(Number.MAX_SAFE_INTEGER, counter.outputChars + outputChars);
    };
  }
}

const personOf = ({ person, parties }: GrantAccess): readonly string[] => parties.find(([did]) => did === person) ?? [person];
const AI_REQUEST = { use: "ai", act: "infer", res: "*" } as const;

/**
 * Admits senders by the peer session a message came in. A bare node id is only
 * a claim: it can hit a deny rule or a limit but never an allow rule or a grant.
 * A `device` grant makes the rules for its issuer apply to the device.
 */
export class ProviderAuthorizer {
  private readonly pending = new Map<string, Set<object>>();
  private closed = false;
  constructor(private readonly network: Network, private readonly policy: () => ProviderAuthorizationPolicy | undefined,
    private readonly usage: ProviderUsageMeter) {}

  dropPeer(peer: string): void { this.pending.delete(peer); }
  destroy(): void { this.closed = true; this.pending.clear(); }

  /** An authenticated peer is also matched by its DID's other node id, so
   * switching between the 64-bit and k1 forms cannot shed a deny rule or a limit. */
  private subjects(sender: MessageSender): readonly string[] {
    return isAuthenticatedPeer(sender) ? [sender.node, sender.did, ...sender.nodeIds] : [senderNode(sender)];
  }
  private active(rules: readonly ProviderAccessRule[] | undefined, subjects: readonly string[]): boolean {
    return rules?.some(rule => subjects.includes(rule.subject) && (rule.expiresAt === undefined || rule.expiresAt > Date.now())) ?? false;
  }
  /** Also for anybody in a presented grant. For denying only, the DID of a signed hello counts too:
   * a peer without sessions cannot shed a DID rule, and naming somebody else gains nothing. */
  private denied(policy: ProviderAuthorizationPolicy, sender: MessageSender): boolean {
    const others = isAuthenticatedPeer(sender) ? this.network.presentedGrants(sender).flatMap(grant => grant.parties.flat())
      : [this.network.helloDid(senderNode(sender)) ?? []].flat();
    return this.active(policy.deny, [...this.subjects(sender), ...others]);
  }
  private authenticated(sender: MessageSender): AuthenticatedPeer | undefined {
    return isAuthenticatedPeer(sender) && sender.room === this.network.currentRoomId ? sender : undefined;
  }
  private allowed(policy: ProviderAuthorizationPolicy, peer: AuthenticatedPeer | undefined): boolean {
    return peer !== undefined && this.active(policy.allow, this.subjects(peer)) && !this.network.isRetired(peer.did);
  }

  get restrictedDiscovery(): boolean {
    const policy = this.policy();
    return (policy?.mode !== undefined && policy.mode !== "open") || Boolean(policy?.deny?.length);
  }
  /** Cheap rejection of unauthorized chunk uploads, before allocating service buffers.
   * Full request-time signature and quota checks still happen at inference. */
  mayBuffer(sender: MessageSender): boolean {
    if (this.closed || this.network.currentRoomId === null) return false;
    const policy = this.policy();
    if (!policy) return true;
    if (this.denied(policy, sender)) return false;
    if (policy.mode === undefined || policy.mode === "open") return true;
    const peer = this.authenticated(sender);
    if (!peer) return false;
    return this.allowed(policy, peer) || this.network.presentedGrants(peer).some(({ links, parties }) => {
      if (links[0].use !== "ai") return false;
      const authority = grantAuthority(links);
      return isGuestGrant(links) ? this.network.trustedRoots.includes(authority) : this.active(policy.allow, parties.find(([did]) => did === authority) ?? []);
    });
  }
  /** Admits or throws, and says what to charge. */
  private async access(sender: MessageSender): Promise<UsageOptions> {
    if (this.closed || this.network.currentRoomId === null) throw forbidden();
    let policy = this.policy() ?? {};
    const node = senderNode(sender), peer = this.authenticated(sender);
    const outstanding = this.pending.get(node) ?? new Set<object>();
    const attempt = {};
    outstanding.add(attempt);
    this.pending.set(node, outstanding);
    try {
      if (this.denied(policy, sender)) throw forbidden();
      if (this.allowed(policy, peer)) return [this.accounts(policy, sender)];
      const grants = peer ? await this.network.peerGrants(peer, AI_REQUEST) : [];
      if (this.closed || this.pending.get(node) !== outstanding || this.network.currentRoomId === null) throw forbidden();
      // A host may have edited policy (or simply re-rendered with equivalent
      // options) while the signature check was pending. Use the latest rules.
      policy = this.policy() ?? {};
      if (this.denied(policy, sender)) throw forbidden();
      if (this.allowed(policy, peer)) return [this.accounts(policy, sender)];
      // What was presented may have changed meanwhile, so go by what was checked.
      if (this.active(policy.deny, grants.flatMap(({ parties }) => parties.flat()))) throw forbidden();
      const devices = grants.filter(({ links }) => !isGuestGrant(links));
      const allowed = devices.filter(grant => this.active(policy.allow, personOf(grant)));
      if (allowed.length) return allowed.map(grant => [...this.accounts(policy, sender, personOf(grant)), ...this.grantAccounts(grant)]);
      const named = devices.map(personOf).find(subjects => this.override(policy, subjects));
      const guests = grants.filter(({ links }) => isGuestGrant(links));
      // The guest may be a person whose device this is.
      if (guests.length) return guests.map(grant => [...this.accounts(policy, sender, grant.person === grant.holder ? named : personOf(grant)), ...this.grantAccounts(grant)]);
      if (policy.mode !== undefined && policy.mode !== "open") throw forbidden();
      return [this.accounts(policy, sender, named)];
    } finally {
      outstanding.delete(attempt);
      if (outstanding.size === 0 && this.pending.get(node) === outstanding) this.pending.delete(node);
    }
  }
  private override(policy: ProviderAuthorizationPolicy, subjects: readonly string[]): ProviderLimits | undefined {
    return policy.overrides?.find(rule => subjects.includes(rule.subject))?.limits;
  }
  /** The devices of a person named in the policy share that person's account. A rule for the
   * device itself still holds, so that presenting a grant cannot shed it, and so does the
   * general limit unless the policy sets another one for the person. */
  private accounts(policy: ProviderAuthorizationPolicy, sender: MessageSender, person?: readonly string[]): UsageAccount[] {
    const forPerson = person && this.override(policy, person);
    const own = { id: senderAccount(sender), limits: this.override(policy, this.subjects(sender)) ?? (forPerson ? undefined : policy.limits) };
    return person ? [{ id: `node:${person[1] ?? person[0]}`, limits: forPerson ?? policy.limits }, own] : [own];
  }
  private grantAccounts({ links }: GrantAccess): UsageAccount[] {
    return links.filter(link => link.lim).map(link => ({ id: `grant:${link.iss}/${link.id}`, limits: link.lim }));
  }
  /** Whether to announce to a node. Judges the DID at the other end only if the hello goes out in its `ai` session. */
  async canAnnounce(node: string): Promise<boolean> {
    return this.canDiscover(this.network.usesSessions(node) ? this.network.sessionPeer(node) ?? node : node);
  }
  /** For the sender of a message. */
  async canDiscover(sender: MessageSender): Promise<boolean> {
    try { await this.access(sender); return true; } catch { return false; }
  }
  async authorize(sender: MessageSender, outputMetered = true): Promise<ProviderUsageRecord> {
    const options = await this.access(sender);
    if (this.closed || this.network.currentRoomId === null) throw forbidden();
    let refused: unknown;
    for (const accounts of options) {
      try { return this.usage.reserve(accounts, Date.now(), outputMetered); } catch (error) { refused = error; }
    }
    throw refused;
  }
  /** System One has no generated-text accounting contract; retain its existing
   * fail-closed admission under output quotas. The tunnel meters other families. */
  async authorizeOai(context: OaiResolveContext): Promise<ProviderUsageRecord> {
    return this.authorize(context.sender ?? context.fromId, context.policy.family !== "systemone");
  }
}

export const DEFAULT_MAX_LOG_ENTRIES = 50;

// mistl provider.rs:136-172. Apply these bounds at the provider, not the
// decoder, so oversized requests receive llm_error instead of a timeout.
function requestTooLarge(msg: LlmRequestMsg): boolean {
  const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
  if (msg.messages.length > 256) return true;
  if (msg.tools !== undefined && (!Array.isArray(msg.tools) || msg.tools.length > MAX_TOOLS ||
      bytes(JSON.stringify(msg.tools)) > MAX_TOOLS_BYTES)) return true;
  let total = 0;
  for (const m of msg.messages) {
    total += bytes(m.content);
    if (m.tool_calls !== undefined) {
      if (!Array.isArray(m.tool_calls) || m.tool_calls.length > MAX_TOOL_CALLS) return true;
      total += bytes(JSON.stringify(m.tool_calls));
    }
    if (total > 1024 * 1024) return true;
  }
  return false;
}

/**
 * Sends an `llm_error` with `code: ERROR_CODE_UNSUPPORTED_SERVICE` for an
 * `llm_request` this peer cannot answer at all (no LLM endpoint configured,
 * i.e. no ProviderService was even constructed for it). Exported so hosts —
 * the preact `useNetworkProvider` hook, or an app driving the wire protocol
 * directly (e.g. tc-note) — can reject chat traffic immediately instead of
 * silently dropping it.
 */
export function rejectLlmRequest(send: SendFn, fromId: string, requestId: string): void {
  send(fromId, {
    v: 1,
    type: "llm_error",
    id: requestId,
    message: "this provider does not support chat",
    code: ERROR_CODE_UNSUPPORTED_SERVICE,
  });
}

export class ProviderService {
  private readonly send: SendFn;
  private readonly callLlm: LlmCallFn;
  private readonly options: ProviderLogOptions;
  private readonly inferenceLimiter: VoiceInferenceLimiter;
  private readonly logs: ProviderLogEntry[] = [];

  constructor(send: SendFn, callLlm: LlmCallFn, options: ProviderLogOptions = {}) {
    this.send = send;
    this.callLlm = callLlm;
    this.options = options;
    this.inferenceLimiter = options.inferenceLimiter ?? createVoiceInferenceLimiter();
  }

  /** Snapshot of the request log, most recent first. */
  getLogs(): ProviderLogEntry[] {
    return [...this.logs];
  }

  /** Hosts should advertise the tools service alongside chat only when true. */
  get supportsTools(): boolean {
    const configured = this.options.supportsTools;
    return typeof configured === "function" ? configured() : configured === true;
  }

  /**
   * Handles a raw incoming protocol message. No-ops for anything but llm_request.
   * Pass the `sender` from NetworkCallbacks.onMessage; without it the request
   * counts as unauthenticated.
   */
  async handleMessage(fromId: string, msg: ProtocolMessage, sender: MessageSender = fromId): Promise<void> {
    if (msg.type !== "llm_request") return;

    const entry: ProviderLogEntry = {
      id: msg.id,
      fromId,
      ...(isAuthenticatedPeer(sender) ? { did: sender.did } : {}),
      model: msg.model,
      status: "started",
      startedAt: Date.now(),
      charCount: 0,
    };
    this.pushLog(entry);

    let seq = 0;
    let charCount = 0;
    let release: (() => void) | undefined;
    let recordUsage: ProviderUsageRecord | undefined;
    let outputChars = 0;
    try {
      const supportsTools = this.supportsTools;
      const usesTools = requestUsesTools(msg.messages, msg);
      if (usesTools && !supportsTools) {
        const message = "this provider does not support tools";
        this.send(fromId, { v: 1, type: "llm_error", id: msg.id, message, code: ERROR_CODE_UNSUPPORTED_SERVICE });
        this.pushLog({ ...entry, status: "error", detail: message });
        return;
      }
      if (requestTooLarge(msg)) throw MistaiError.fromRemote("The request is too large for this provider.", ERROR_CODE_REQUEST_TOO_LARGE);
      release = this.inferenceLimiter.tryAcquire(senderAccount(sender));
      if (!release) throw MistaiError.fromRemote("Too many concurrent inference requests.", ERROR_CODE_REQUEST_REJECTED);
      if (this.options.authorize) {
        const admission = this.options.authorize(fromId, sender);
        recordUsage = typeof admission === "function" || admission === undefined ? admission : await admission;
      }
      const onDelta = (delta: string) => {
        charCount += delta.length;
        outputChars += [...delta].length;
        this.pushLog({ ...entry, status: "streaming", charCount });
        this.send(fromId, { v: 1, type: "llm_response_chunk", id: msg.id, delta, seq: seq++ });
      };
      const effort = msg.reasoning_effort ?? this.options.reasoningEffort;
      let toolCalls: unknown[] | undefined;
      const content = supportsTools
        ? await this.callLlm(msg.messages, msg.model, onDelta, effort, {
            ...(msg.tools !== undefined ? { tools: msg.tools } : {}),
            ...(msg.tool_choice !== undefined ? { tool_choice: msg.tool_choice } : {}),
            onToolCalls: calls => { if (calls.length > 0) toolCalls = calls; },
          })
        : await this.callLlm(msg.messages, msg.model, onDelta, effort);
      this.send(fromId, { v: 1, type: "llm_response_done", id: msg.id, content,
        ...(toolCalls !== undefined ? { tool_calls: toolCalls } : {}) });
      this.pushLog({ ...entry, status: "done", charCount: content.length });
      outputChars = [...content].length;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof MistaiError && err.remoteCode !== undefined ? err.remoteCode
        : err instanceof MistaiError && err.code === "ENDPOINT_NOT_CONFIGURED" ? ERROR_CODE_UNSUPPORTED_SERVICE
        : err instanceof MistaiError && err.code === "REMOTE_ERROR" && typeof err.details?.code === "string" ? err.details.code
        : err instanceof MistaiError && remoteErrorScope(err) !== "unknown" ? err.code.toLowerCase()
        : message === ERROR_CODE_MODEL_NOT_SHARED ? ERROR_CODE_MODEL_NOT_SHARED : undefined;
      this.send(fromId, { v: 1, type: "llm_error", id: msg.id, message, ...(code !== undefined ? { code } : {}) });
      this.pushLog({ ...entry, status: "error", charCount, detail: message });
    } finally {
      recordUsage?.(outputChars);
      release?.();
    }
  }

  private pushLog(entry: ProviderLogEntry): void {
    const maxEntries = this.options.maxLogEntries ?? DEFAULT_MAX_LOG_ENTRIES;
    const existingIndex = this.logs.findIndex((logEntry) => logEntry.id === entry.id && logEntry.fromId === entry.fromId);
    if (existingIndex >= 0) {
      this.logs[existingIndex] = entry;
    } else {
      this.logs.unshift(entry);
      if (this.logs.length > maxEntries) this.logs.length = maxEntries;
    }
    this.options.onRequestLog?.(entry);
  }
}

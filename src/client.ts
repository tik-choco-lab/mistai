// Consumer-facing entry point for LLM Network requests. Lazily joins the
// configured mist room on first use and maintains a table of announced
// providers (keyed by the provider_hello sender), matching each request to
// an eligible provider by service ("chat"/"tts"/"stt", plus "tools" for
// tool-calling chat) and, when requested,
// by advertised model. Like mistl (develop src/ai/consumer.rs:917-925, "no
// automatic failover"), a failed request is not resent by default; opt in with
// `retry: true` for a single failover to another eligible provider on
// disconnect/timeout/provider-scoped rejection. The session is reused
// across requests as long as the room id doesn't change.
//
// Reworked from tc-translate/src/lib/mistllm/client.ts (a module singleton)
// into an instantiable class; apps may still keep a module singleton
// themselves. Improvements over the reference: consumer_hello is broadcast
// after joining so providers can label consumers, provider_hello.models is
// captured into the status, and (this revision) multiple concurrent
// providers are tracked and matched per-request instead of pinning to the
// first hello ever received.

import { Network, type MistNodeLike, type PeerAuthOptions } from "./node.js";
import { DiscoveryRetry } from "./discovery-retry.js";
import { MistaiError, remoteErrorScope, type MistaiErrorCode } from "./errors.js";
import { ConsumerService, type ConsumerRequestOptions } from "./consumer.js";
import { VoiceConsumerService, type TtsRequestParams, type SttOptions, type SttResult, type VoiceConsumerOptions } from "./voice-consumer.js";
import { isAuthenticatedPeer } from "./session/peer.js";
import { helloServices, mergeModelInfo, requestUsesTools, TOOLS_SERVICE, type ChatMessage, type ModelInfo } from "./protocol.js";

export type { SttOptions, SttResult } from "./voice-consumer.js";

const DEFAULT_PROVIDER_WAIT_TIMEOUT_MS = 10_000;
// Matches VoiceConsumerService's REQUEST_TIMEOUT_MS default so chat and
// voice requests fail on the same timescale instead of chat hanging forever.
const DEFAULT_CHAT_TIMEOUT_MS = 120_000;
const PROVIDER_NOT_FOUND_MESSAGE = "No provider found on the LLM Network.";
const NO_ROOM_ID_MESSAGE = "LLM Network room ID is not set.";
const PROVIDER_DISCONNECTED_MESSAGE = "Connection to the provider was lost.";

/** A service name a provider can announce; e.g. "chat" | "tts" | "stt" | "embedding". */
type ServiceName = string;

/** What the consumer knows about one announced provider. */
interface ProviderInfo {
  models?: string[];
  modelInfo?: Record<string, ModelInfo>;
  voices?: string[];
  services: readonly string[];
  /** Announced in the provider's own peer session. */
  authenticated?: boolean;
}

/** Result of matching a request to a provider: which one, and which model (if any) to send. */
export interface ProviderSelection {
  providerId: string;
  model?: string;
  /** Metadata advertised by the selected provider, if available. */
  modelInfo?: Record<string, ModelInfo>;
}

interface ProviderWaiter {
  service: ServiceName;
  model: string | undefined;
  voice: string | undefined;
  strictModel: boolean;
  resolve: (selection: ProviderSelection) => void;
  reject: (err: Error) => void;
}

/**
 * Consumer-side connection state, surfaced to the UI so it can show more than
 * just idle/connected. Mirrors the lifecycle: join the room, wait for a
 * provider_hello, then hold the provider table once one or more arrive.
 */
export type ConsumerStatus =
  | { phase: "idle" }
  | { phase: "joining" }
  | { phase: "searching" }
  | {
      phase: "connected";
      /** Id of a representative provider (the first one announced), kept for backward compatibility. */
      providerId: string;
      /** Union of every announced provider's models, deduped. Absent if none advertised any. */
      models?: string[];
      /** Combined metadata: first valid kind in node-id order, metered if any provider says so. */
      modelInfo?: Record<string, ModelInfo>;
      /** Union of every announced provider's TTS voices, deduped. Absent if none advertised any. Consumed by LlmSettings' TTS voice picker (network engine) — see preact/settings.tsx. */
      voices?: string[];
      /** Every currently known provider in the table. */
      providers: Array<{ id: string; models?: string[]; modelInfo?: Record<string, ModelInfo>; voices?: string[]; services: readonly string[] }>;
    }
  | { phase: "error"; message: string; code?: MistaiErrorCode };

export type ConsumerStatusListener = (status: ConsumerStatus) => void;

export interface ConsumerChatRequestOptions extends Omit<ConsumerRequestOptions, "timeoutMs"> {
  /** Require an explicitly advertised model match and exclude empty model lists. Overrides the client default (false). */
  strictModel?: boolean;
  /** Allow one failover before output. Off by default, like mistl: a resent request may be billed twice upstream. Never applied to metered models. Overrides the client default (false). */
  retry?: boolean;
}

export interface ConsumerClientOptions extends Pick<VoiceConsumerOptions, "maxTtsTextChars" | "maxAudioBase64Chars" | "ttsRequestTimeoutMs" | "sttRequestTimeoutMs">,
  Pick<ConsumerChatRequestOptions, "strictModel" | "retry"> {
  /** Factory for the app's vendored mist node (e.g. `(id) => new MistNode(id)`). */
  createNode: (nodeId: string) => MistNodeLike;
  /** Explicit identity, avoiding a localStorage lookup. */
  nodeId?: string;
  /** localStorage key for the persistent node id. Defaults to "mistai:node-id". */
  nodeIdStorageKey?: string;
  /** Optional DID transport authentication; omitted keeps the legacy transport. */
  peerAuth?: PeerAuthOptions;
  /** How long to wait for an eligible provider_hello before failing a request. Defaults to 10s. */
  providerWaitTimeoutMs?: number;
  /**
   * Per chat-request timeout passed to ConsumerService. Defaults to 120s
   * (matching the voice request timeout) so a chat request can't hang
   * forever. Pass 0 to disable the timeout and wait indefinitely.
   * Voice deadlines remain independently configurable via ttsRequestTimeoutMs
   * and sttRequestTimeoutMs (both default to 120s).
   */
  requestTimeoutMs?: number;
}

interface Session {
  roomId: string;
  closed: boolean;
  network: Network;
  consumer: ConsumerService;
  voiceConsumer: VoiceConsumerService;
  providers: Map<string, ProviderInfo>;
  providerWaiters: ProviderWaiter[];
  discovery: DiscoveryRetry;
  discoveryTimers: Map<string, ReturnType<typeof setTimeout>>;
  rejectJoin?: (error: Error) => void;
}

/** Picks a uniformly random element from a non-empty array. */
function pickRandom<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

/** Union of `models` across every provider entry that advertised one; undefined if none did. */
function unionModels(entries: ReadonlyArray<readonly [string, ProviderInfo]>): string[] | undefined {
  const advertised = entries.filter(([, info]) => info.models !== undefined);
  if (advertised.length === 0) return undefined;
  const set = new Set<string>();
  for (const [, info] of advertised) for (const m of info.models!) set.add(m);
  return [...set].sort((a, b) => a.localeCompare(b));
}

/** Union of `voices` across every provider entry that advertised one; undefined if none did. Same shape as unionModels — kept separate since a peer can advertise one list without the other. */
function unionVoices(entries: ReadonlyArray<readonly [string, ProviderInfo]>): string[] | undefined {
  const advertised = entries.filter(([, info]) => info.voices !== undefined);
  if (advertised.length === 0) return undefined;
  const set = new Set<string>();
  for (const [, info] of advertised) for (const v of info.voices!) set.add(v);
  return [...set].sort((a, b) => a.localeCompare(b));
}

/**
 * Within a tier of already-model-narrowed candidates, prefers providers whose
 * advertised `voices` include the requested one (TTS only): ①a candidate that
 * advertised the exact voice, ②else one that never advertised a voices list
 * at all (so the request goes out without narrowing further), ③else any
 * candidate in the tier — same three-tier shape as the model matching above.
 * A no-op for non-tts services or when no `voice` was requested.
 */
function pickByVoice(
  candidates: ReadonlyArray<readonly [string, ProviderInfo]>,
  service: ServiceName,
  voice: string | undefined,
): string {
  if (service === "tts" && voice !== undefined) {
    const withVoice = candidates.filter(([, info]) => info.voices?.includes(voice));
    if (withVoice.length > 0) return pickRandom(withVoice)[0];

    const voiceListUnknown = candidates.filter(([, info]) => info.voices === undefined);
    if (voiceListUnknown.length > 0) return pickRandom(voiceListUnknown)[0];
  }
  return pickRandom(candidates)[0];
}

function matchesProvider(info: ProviderInfo, service: ServiceName, model: string | undefined, strictModel: boolean): boolean {
  return info.services.includes(service) &&
    (service !== TOOLS_SERVICE || info.services.includes("chat")) &&
    (!strictModel || (model === undefined ? info.models?.length !== 0 : info.models?.includes(model) === true));
}

/**
 * Matches a request to an eligible provider from the table:
 *  1. Narrow to providers announcing `service` (via provider_hello.services;
 *     see helloServices()), excluding any id in `exclude`. Tool requests
 *     require both "chat" and "tools".
 *  2. If a `model` was requested: prefer providers that advertised it in
 *     `models`; else prefer providers that didn't advertise a models list at
 *     all (send the request without a model so the provider's own default
 *     applies); else fall back to any eligible provider, sending the model
 *     anyway as a best effort (the upstream decides).
 *     With strictModel, only an exact advertised match is eligible; explicit
 *     empty model lists are ineligible even when no model is requested.
 *  3. Within whichever tier won above, if a `voice` was requested (tts only):
 *     apply the same three-tier preference to `voices` — see pickByVoice().
 *  4. Remaining ties are broken randomly.
 * Returns null when no eligible provider exists.
 */
export function selectProvider(
  providers: ReadonlyMap<string, ProviderInfo>,
  service: ServiceName,
  model: string | undefined,
  voice?: string,
  exclude?: ReadonlySet<string>,
  strictModel = false,
): ProviderSelection | null {
  const eligible = [...providers.entries()].filter(
    ([id, info]) => !exclude?.has(id) && matchesProvider(info, service, model, strictModel),
  );
  if (eligible.length === 0) return null;

  const selection = (providerId: string, selectedModel?: string): ProviderSelection => {
    const info = providers.get(providerId)?.modelInfo;
    return { providerId, ...(selectedModel !== undefined ? { model: selectedModel } : {}),
      ...(info !== undefined ? { modelInfo: info } : {}) };
  };

  if (model === undefined) {
    return selection(pickByVoice(eligible, service, voice));
  }

  const withModel = eligible.filter(([, info]) => info.models?.includes(model));
  if (withModel.length > 0) {
    return selection(pickByVoice(withModel, service, voice), model);
  }

  const modelListUnknown = eligible.filter(([, info]) => info.models === undefined);
  if (modelListUnknown.length > 0) {
    // These providers never advertised a models list — omit `model` and let
    // the provider apply its own default rather than guessing.
    return selection(pickByVoice(modelListUnknown, service, voice));
  }

  return selection(pickByVoice(eligible, service, voice), model);
}

/**
 * Whether `err` justifies a single failover attempt to another eligible
 * provider: disconnects, request timeouts, and capability-mismatch
 * (unsupported service or unshared model) rejections qualify; other remote errors don't, so
 * real upstream failures aren't hidden behind a silent provider switch.
 * Exported for apps that own their transport (Pattern B) and implement the
 * retry loop themselves — keeps their policy identical to ConsumerClient's.
 */
export function isFailoverEligible(err: unknown): boolean {
  if (!(err instanceof MistaiError)) return false;
  const scope = remoteErrorScope(err);
  if (scope === "authorization" || scope === "request") return false;
  if (err.code === "PROVIDER_DISCONNECTED") return true;
  // A capability advertisement may have been withdrawn between selection and send.
  if (err.code === "TOOLS_UNSUPPORTED") return true;
  if (err.code === "REQUEST_TIMEOUT" || err.code === "TTS_TIMEOUT" || err.code === "STT_TIMEOUT") return true;
  // Provider-scoped rejections occur before inference. Preserve the legacy
  // one-retry policy, including the old REMOTE_ERROR + details.code shape.
  return scope === "provider";
}

export class ConsumerClient {
  private readonly options: ConsumerClientOptions;
  private readonly listeners = new Set<ConsumerStatusListener>();
  private currentStatus: ConsumerStatus = { phase: "idle" };

  private session: Session | null = null;
  private joiningSession: Session | null = null;
  private joinPromise: Promise<Session> | null = null;
  private joinPromiseRoomId: string | null = null;
  private joinGeneration = 0;

  constructor(options: ConsumerClientOptions) {
    this.options = options;
  }

  get status(): ConsumerStatus {
    return this.currentStatus;
  }

  /** Subscribes to consumer connection status changes. Returns an unsubscribe function. */
  onStatusChange(listener: ConsumerStatusListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emitStatus(status: ConsumerStatus): void {
    this.currentStatus = status;
    this.listeners.forEach((listener) => listener(status));
  }

  /**
   * Eagerly connects to the LLM Network room and starts discovering
   * providers, without waiting for an actual request. Errors are surfaced via
   * onStatusChange (phase: 'error'); this method itself never throws so
   * callers can fire-and-forget it.
   */
  async connect(roomId: string): Promise<void> {
    const trimmedRoomId = roomId.trim();
    if (!trimmedRoomId) return;
    try {
      await this.ensureSession(trimmedRoomId);
    } catch {
      // Status already emitted by ensureSession/createSession; nothing else to do.
    }
  }

  /**
   * Tears down the active/pending consumer session (if any) and resets status
   * to idle.
   */
  disconnect(): void {
    if (this.session) {
      this.closeSession(this.session);
      this.session = null;
    }
    if (this.joiningSession) {
      this.closeSession(this.joiningSession);
      this.joiningSession = null;
    }
    // Bump the generation so that any in-flight join (already past the point
    // where ensureSession could null it out here) is recognized as stale when
    // it resolves, and its `created.network` gets destroyed instead of being
    // adopted as the active session.
    this.joinGeneration += 1;
    this.joinPromise = null;
    this.joinPromiseRoomId = null;
    this.emitStatus({ phase: "idle" });
  }

  /** Sends a chat request over the LLM Network room and resolves with the full reply text. */
  async requestChat(
    roomId: string,
    messages: ChatMessage[],
    options: ConsumerChatRequestOptions = {},
  ): Promise<string> {
    const { signal, strictModel = this.options.strictModel ?? false, retry = this.options.retry ?? false } = options;
    signal?.throwIfAborted();
    const joining = this.ensureTrimmedSession(roomId);
    // A join is shared by requests (and connect()), so cancel only this
    // caller's wait rather than destroying the session for other callers.
    const session = signal ? await this.waitForJoin(joining, signal) : await joining;
    const timeoutMs = this.effectiveChatTimeoutMs();
    // Tracks whether any output has already reached the caller: once a
    // stream has started, failing over to another provider would produce
    // duplicate/garbled output, so failover is only attempted before the
    // first chunk or completed tool calls reach the caller.
    let receivedOutput = false;
    const onDelta = (delta: string, full: string) => {
      receivedOutput = true;
      options.onDelta?.(delta, full);
    };
    const toolCallback = options.onToolCalls;
    const onToolCalls = toolCallback && ((calls: unknown[]) => {
      receivedOutput = true;
      toolCallback(calls);
    });
    return this.requestWithFailover(
      session,
      requestUsesTools(messages, options) ? TOOLS_SERVICE : "chat",
      options.model,
      undefined,
      (providerId, model) => session.consumer.request(providerId, messages, { ...options, model, onDelta, onToolCalls, timeoutMs }),
      () => retry && !receivedOutput,
      signal,
      strictModel,
    );
  }

  private waitForJoin(joining: Promise<Session>, signal: AbortSignal): Promise<Session> {
    return new Promise((resolve, reject) => {
      let finished = false;
      const cleanup = () => {
        if (finished) return;
        finished = true;
        signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      joining.then(
        (session) => { cleanup(); resolve(session); },
        (err) => { cleanup(); reject(err); },
      );
      if (signal.aborted) onAbort();
    });
  }

  /** Requests speech synthesis over the LLM Network room; resolves with the audio Blob. */
  async requestTts(roomId: string, params: TtsRequestParams): Promise<Blob> {
    const session = await this.ensureTrimmedSession(roomId);
    return this.requestWithFailover(session, "tts", params.model, params.voice, (providerId, model) =>
      session.voiceConsumer.requestTts(providerId, { ...params, model }),

      () => this.options.retry ?? false,
    );
  }

  /** Sends audio for transcription over the LLM Network room; resolves with the text. */
  async requestStt(roomId: string, params: { audio: Blob } & SttOptions): Promise<string> {
    const session = await this.ensureTrimmedSession(roomId);
    const { audio, ...options } = params;
    return this.requestWithFailover(session, "stt", options.model, undefined, (providerId, model) =>
      session.voiceConsumer.requestStt(providerId, audio, { ...options, model }),

      () => this.options.retry ?? false,
    );
  }

  /** Requests the raw upstream transcription, accepting text-only replies from legacy peers. */
  async requestSttRaw(roomId: string, params: { audio: Blob } & SttOptions): Promise<SttResult> {
    const session = await this.ensureTrimmedSession(roomId);
    const { audio, ...options } = params;
    return this.requestWithFailover(session, "stt", options.model, undefined, (providerId, model) =>
      session.voiceConsumer.requestSttRaw(providerId, audio, { ...options, model }),

      () => this.options.retry ?? false,
    );
  }

  private async ensureTrimmedSession(roomId: string): Promise<Session> {
    const trimmedRoomId = roomId.trim();
    if (!trimmedRoomId) throw new MistaiError("NO_ROOM_ID", NO_ROOM_ID_MESSAGE);
    return this.ensureSession(trimmedRoomId);
  }

  private effectiveChatTimeoutMs(): number | undefined {
    const configured = this.options.requestTimeoutMs;
    if (configured === undefined) return DEFAULT_CHAT_TIMEOUT_MS;
    return configured === 0 ? undefined : configured;
  }

  /**
   * Waits for (or immediately returns) an eligible provider, sends the
   * request via `attempt`, and — if it fails with a failover-eligible error
   * and `canRetry()` still allows it — retries exactly once against a
   * different eligible provider. Throws the original error if no other
   * candidate exists or the failure isn't failover-eligible.
   */
  private async requestWithFailover<T>(
    session: Session,
    service: ServiceName,
    model: string | undefined,
    voice: string | undefined,
    attempt: (providerId: string, model: string | undefined) => Promise<T>,
    canRetry: () => boolean = () => true,
    signal?: AbortSignal,
    strictModel = false,
  ): Promise<T> {
    let first = await this.waitForEligibleProvider(session, service, model, voice, signal, strictModel);
    // Recheck strict selection against the latest advertisement after the
    // asynchronous wait: a provider may have withdrawn its model meanwhile.
    while (strictModel) {
      const info = session.providers.get(first.providerId);
      if (info && matchesProvider(info, service, model, true)) break;
      first = await this.waitForEligibleProvider(session, service, model, voice, signal, strictModel);
    }
    signal?.throwIfAborted();
    if (session.closed) throw new MistaiError("PROVIDER_DISCONNECTED", PROVIDER_DISCONNECTED_MESSAGE);
    // Read before sending: a disconnect removes the provider from the table.
    const metered = first.model !== undefined && session.providers.get(first.providerId)?.modelInfo?.[first.model]?.metered === true;
    try {
      return await attempt(first.providerId, first.model);
    } catch (err) {
      signal?.throwIfAborted();
      if (session.closed || !canRetry() || !isFailoverEligible(err)) throw err;
      // A metered model may already have been billed upstream; never resend.
      if (metered) throw err;
      const retry = selectProvider(session.providers, service, model, voice, new Set([first.providerId]), strictModel);
      if (!retry) throw err;
      // A model_not_shared response must not silently turn an explicitly
      // requested model into the default model of a legacy provider.
      if (err instanceof MistaiError && (err.code === "MODEL_NOT_SHARED" || err.details?.code === "model_not_shared") &&
          model !== undefined && retry.model !== model) throw err;
      signal?.throwIfAborted();
      return attempt(retry.providerId, retry.model);
    }
  }

  private createSession(roomId: string): Promise<Session> {
    return new Promise((resolve, reject) => {
      const pendingSession: Session = {
        roomId,
        closed: false,
        network: null as unknown as Network,
        consumer: null as unknown as ConsumerService,
        voiceConsumer: null as unknown as VoiceConsumerService,
        providers: new Map(),
        providerWaiters: [],
        discovery: new DiscoveryRetry(() => {
          if (!pendingSession.closed) pendingSession.network.send(null, { v: 1, type: "consumer_hello" });
        }),
        discoveryTimers: new Map(),
        rejectJoin: reject,
      };
      const discover = (peer: string, retry = false) => {
        if (pendingSession.closed) return;
        network.send(peer, { v: 1, type: "consumer_hello" });
        if (retry) {
          const old = pendingSession.discoveryTimers.get(peer);
          if (old !== undefined) clearTimeout(old);
          pendingSession.discoveryTimers.set(peer, setTimeout(() => {
            pendingSession.discoveryTimers.delete(peer);
            if (!pendingSession.closed && network.verifiedDid(peer)) discover(peer);
          }, 250));
        }
      };
      // An announcement made in the name of a peer that uses sessions may be
      // somebody else's; ask the peer itself.
      const secured = (peer: string) => {
        if (pendingSession.closed) return;
        if (network.usesSessions(peer) && pendingSession.providers.get(peer)?.authenticated === false) {
          pendingSession.providers.delete(peer);
          this.emitTableStatus(pendingSession);
        }
        discover(peer);
      };
      const auth = this.options.peerAuth;

      const network = new Network({
        createNode: this.options.createNode,
        nodeId: this.options.nodeId,
        nodeIdStorageKey: this.options.nodeIdStorageKey,
        peerAuth: auth && {
          ...auth,
          onVerifiedChange: change => {
            if (change.did && change.room === roomId) secured(change.node);
            auth.onVerifiedChange?.(change);
          },
          onCapabilitySent: (peer, cap) => {
            // Present has no acknowledgement. Re-discover, not re-run inference.
            discover(peer, true);
            auth.onCapabilitySent?.(peer, cap);
          },
        },
        callbacks: {
          onMessage: (fromId, msg, sender) => {
            if (pendingSession.closed) return;
            if (msg.type === "provider_hello") {
              pendingSession.consumer.handleMessage(msg, fromId);
              const firstHello = !pendingSession.providers.has(fromId);
              const services = helloServices(msg);
              if (services.length === 0) {
                // An explicit empty list withdraws every service (e.g. the peer
                // stopped providing but stays in the room as a consumer).
                // In-flight requests are left to complete or time out.
                if (pendingSession.providers.delete(fromId)) this.emitTableStatus(pendingSession);
                return;
              }
              pendingSession.providers.set(fromId, { models: msg.models, modelInfo: msg.modelInfo, voices: msg.voices, services, authenticated: isAuthenticatedPeer(sender) });
              // Providers answer consumer_hello; acknowledge only once per connection.
              if (firstHello) network.send(fromId, { v: 1, type: "consumer_hello" });
              this.resolveProviderWaiters(pendingSession);
              this.emitTableStatus(pendingSession);
              return;
            }
            if (msg.type === "tts_response" || msg.type === "stt_response" || msg.type === "voice_error") {
              pendingSession.voiceConsumer.handleMessage(fromId, msg);
              return;
            }
            pendingSession.consumer.handleMessage(msg, fromId);
          },
          onPeerSecured: secured,
          onSendFailed: (peerId) => {
            const err = new MistaiError("PROVIDER_DISCONNECTED", PROVIDER_DISCONNECTED_MESSAGE);
            pendingSession.voiceConsumer.rejectByProvider(peerId, err);
            pendingSession.consumer.rejectByProvider(peerId, err);
          },
          // Re-announce to each newly connected peer: an initial broadcast can
          // be lost before the data channel opens, and providers answer
          // consumer_hello with provider_hello.
          onPeerConnected: (peerId) => {
            if (pendingSession.closed) return;
            network.send(peerId, { v: 1, type: "consumer_hello" });
          },
          onPeerDisconnected: (peerId) => {
            const timer = pendingSession.discoveryTimers.get(peerId);
            if (timer !== undefined) clearTimeout(timer);
            pendingSession.discoveryTimers.delete(peerId);
            const known = pendingSession.providers.delete(peerId);
            // Only the requests that were actually sent to this provider are
            // rejected now — other in-flight requests to other providers in
            // the table are left alone instead of being cancelled too.
            const err = new MistaiError("PROVIDER_DISCONNECTED", PROVIDER_DISCONNECTED_MESSAGE);
            pendingSession.voiceConsumer.rejectByProvider(peerId, err);
            pendingSession.consumer.rejectByProvider(peerId, err);
            if (known && !pendingSession.closed) this.emitTableStatus(pendingSession);
          },
        },
      });
      pendingSession.network = network;
      this.joiningSession = pendingSession;
      pendingSession.consumer = new ConsumerService((toId, msg) => network.send(toId, msg));
      pendingSession.voiceConsumer = new VoiceConsumerService((toId, msg) => network.send(toId, msg), {
        maxTtsTextChars: this.options.maxTtsTextChars,
        maxAudioBase64Chars: this.options.maxAudioBase64Chars,
        ttsRequestTimeoutMs: this.options.ttsRequestTimeoutMs,
        sttRequestTimeoutMs: this.options.sttRequestTimeoutMs,
      });

      network
        .join(roomId)
        .then(() => {
          if (pendingSession.closed) throw new MistaiError("PROVIDER_DISCONNECTED", PROVIDER_DISCONNECTED_MESSAGE);
          // Announce presence to anyone already in the room so providers can
          // count/label us even before our first request.
          network.send(null, { v: 1, type: "consumer_hello" });
          this.emitTableStatus(pendingSession);
          pendingSession.rejectJoin = undefined;
          resolve(pendingSession);
        })
        .catch((err) => {
          const wasClosed = pendingSession.closed;
          pendingSession.rejectJoin = undefined;
          this.closeSession(pendingSession);
          const message = err instanceof Error ? err.message : String(err);
          if (!wasClosed) this.emitStatus({ phase: "error", message, code: "JOIN_FAILED" });
          reject(err instanceof Error ? err : new MistaiError("JOIN_FAILED", message));
        }).finally(() => {
          if (this.joiningSession === pendingSession) this.joiningSession = null;
        });
    });
  }

  private async ensureSession(roomId: string): Promise<Session> {
    if (this.session && this.session.roomId === roomId) return this.session;
    if (this.session) {
      this.closeSession(this.session);
      this.session = null;
    }
    if (this.joinPromise && this.joinPromiseRoomId !== roomId) {
      // A join for a different (stale) roomId is in flight — abandon it. Its
      // resolution handler will notice the generation has moved on and tear
      // down the connection instead of adopting it as the active session.
      this.joinPromise = null;
      this.joinPromiseRoomId = null;
      if (this.joiningSession) this.closeSession(this.joiningSession);
      this.joiningSession = null;
    }
    if (!this.joinPromise) {
      const generation = ++this.joinGeneration;
      this.joinPromiseRoomId = roomId;
      this.emitStatus({ phase: "joining" });
      this.joinPromise = this.createSession(roomId)
        .then((created) => {
          if (generation !== this.joinGeneration) {
            // A newer join (different roomId, or an explicit disconnect) has
            // superseded this one. Don't adopt it as the active session —
            // tear it down instead so the connection doesn't leak.
            this.closeSession(created);
            throw new Error("stale network join superseded");
          }
          this.session = created;
          this.joinPromise = null;
          this.joinPromiseRoomId = null;
          return created;
        })
        .catch((err) => {
          if (generation === this.joinGeneration) {
            this.joinPromise = null;
            this.joinPromiseRoomId = null;
            if (this.currentStatus.phase === "joining") this.emitStatus({ phase: "error", message: err instanceof Error ? err.message : String(err), code: "JOIN_FAILED" });
          }
          throw err;
        });
    }
    return this.joinPromise;
  }

  private closeSession(session: Session): void {
    if (session.closed) return;
    session.closed = true;
    for (const timer of session.discoveryTimers.values()) clearTimeout(timer);
    session.discoveryTimers.clear();
    const error = new MistaiError("PROVIDER_DISCONNECTED", PROVIDER_DISCONNECTED_MESSAGE);
    session.rejectJoin?.(error);
    session.rejectJoin = undefined;
    // Clear candidates before rejecting requests so they cannot fail over
    // using a room that is being torn down.
    session.providers.clear();
    session.consumer.rejectAll(error);
    session.voiceConsumer.rejectAll(error);
    for (const waiter of session.providerWaiters.splice(0)) waiter.reject(error);
    session.network.destroy();
  }

  /** Emits the current connected/searching status computed from the provider table. */
  private emitTableStatus(session: Session): void {
    const entries = [...session.providers.entries()];
    if (entries.length === 0) {
      this.emitStatus({ phase: "searching" });
      return;
    }
    const [firstId] = entries[0];
    const models = unionModels(entries);
    const voices = unionVoices(entries);
    const modelInfo = mergeModelInfo(entries.map(([nodeId, info]) => ({ nodeId, modelInfo: info.modelInfo })));
    this.emitStatus({
      phase: "connected",
      providerId: firstId,
      ...(models !== undefined ? { models } : {}),
      ...(Object.keys(modelInfo).length > 0 ? { modelInfo } : {}),
      ...(voices !== undefined ? { voices } : {}),
      providers: entries.map(([id, info]) => ({ id, models: info.models, voices: info.voices, services: info.services,
        ...(info.modelInfo !== undefined ? { modelInfo: info.modelInfo } : {}) })),
    });
  }

  /** Resolves any pending waitForEligibleProvider() calls the updated table can now satisfy. */
  private resolveProviderWaiters(session: Session): void {
    if (session.providerWaiters.length === 0) return;
    for (const waiter of [...session.providerWaiters]) {
      const selection = selectProvider(session.providers, waiter.service, waiter.model, waiter.voice, undefined, waiter.strictModel);
      if (selection) waiter.resolve(selection);
    }
  }

  /** Resolves immediately if an eligible provider already exists, otherwise waits for one. */
  private waitForEligibleProvider(
    session: Session,
    service: ServiceName,
    model: string | undefined,
    voice: string | undefined,
    signal?: AbortSignal,
    strictModel = false,
  ): Promise<ProviderSelection> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (session.closed) return Promise.reject(new MistaiError("PROVIDER_DISCONNECTED", PROVIDER_DISCONNECTED_MESSAGE));
    const immediate = selectProvider(session.providers, service, model, voice, undefined, strictModel);
    if (immediate) return Promise.resolve(immediate);

    // Only drop to "searching" if the table is empty — if other providers
    // are already known (just none eligible for this service/model yet),
    // the connection itself is still "connected".
    if (session.providers.size === 0) this.emitStatus({ phase: "searching" });

    const timeoutMs = this.options.providerWaitTimeoutMs ?? DEFAULT_PROVIDER_WAIT_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const release = session.discovery.hold();
      const cleanup = () => {
        clearTimeout(timer);
        release();
        signal?.removeEventListener("abort", onAbort);
        const index = session.providerWaiters.indexOf(waiter);
        if (index >= 0) session.providerWaiters.splice(index, 1);
      };
      const onAbort = () => {
        cleanup();
        reject(signal?.reason);
      };
      const waiter: ProviderWaiter = {
        service,
        model,
        voice,
        strictModel,
        resolve: (selection) => {
          cleanup();
          resolve(selection);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      timer = setTimeout(() => {
        const message = service === TOOLS_SERVICE ? "No tool-capable provider found on the LLM Network." : PROVIDER_NOT_FOUND_MESSAGE;
        const code = service === TOOLS_SERVICE ? "TOOLS_UNSUPPORTED" : "PROVIDER_NOT_FOUND";
        waiter.reject(new MistaiError(code, message));
        this.emitStatus({ phase: "error", message, code });
      }, timeoutMs);
      session.providerWaiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      else if (session.closed) waiter.reject(new MistaiError("PROVIDER_DISCONNECTED", PROVIDER_DISCONNECTED_MESSAGE));
      else {
        // Status listeners may synchronously announce a provider while we
        // are entering the wait, before this waiter was registered.
        const selection = selectProvider(session.providers, service, model, voice, undefined, strictModel);
        if (selection) waiter.resolve(selection);
      }
    });
  }
}

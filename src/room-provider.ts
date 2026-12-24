import { resolveModelExact, resolveVoice, providerKind, roomIdFromBaseUrl, providerModelInfo, normalizeModelInfo, type LlmProviderV1, type ModelRefV1, type ResolvedLlmTargetV1, type SharedLlmConfigV1 } from './llm-config.js';
import { Network } from './node.js';
import { streamChatCompletion, synthesizeVoiceUpstream, transcribeVoiceUpstream } from './openai.js';
import { defaultVoiceListFetcher } from './voice-list.js';
import { isAuthenticatedPeer, senderAccount, type MessageSender } from './session/peer.js';
import { ProviderService, rejectLlmRequest, ProviderAuthorizer, ProviderUsageMeter, type ProviderAuthorizationPolicy, type ProviderLogEntry } from './provider.js';
import { VoiceProviderService, rejectVoiceRequest, createVoiceInferenceLimiter, MAX_ADVERTISED_VOICES } from './voice-provider.js';
import { OaiTunnelProvider, type OaiUpstreamResolver } from './tunnel.js';
import { resolveOaiEndpoint, type OaiFamily } from './oai-endpoints.js';
import { adaptChatRequest } from './provider-compat.js';
import { getRoomConsumers, type RoomConsumers } from './rooms.js';
import type { ProviderHelloMsg, ModelInfo } from './protocol.js';
import { isTtsSpeed, TOOLS_SERVICE, OAI_TUNNEL_SERVICE, OAI_CHAT_SERVICE, OAI_RESPONSES_SERVICE, OAI_COMPLETIONS_SERVICE, OAI_MULTIPART_SERVICE } from './protocol.js';

export const ROOM_OAI_SERVICES = [OAI_TUNNEL_SERVICE, OAI_CHAT_SERVICE, OAI_RESPONSES_SERVICE, OAI_COMPLETIONS_SERVICE, OAI_MULTIPART_SERVICE] as const;
export { ProviderUsageMeter, type ProviderAuthorizationPolicy, type ProviderAccessRule, type ProviderUsageRecord } from './provider.js';

/** Set supportsTools only for rooms whose shared HTTP upstreams support tool calling. */
export type RoomProvideV1 = { enabled: boolean; shared: ModelRefV1[]; supportsTools?: boolean };
export type RoomProviderState = {
  status: 'idle' | 'connecting' | 'connected' | 'error'; statusUpdatedAt: number;
  errorMessage: string | null; ownNodeId: string | null;
  peers: { nodeId: string; connectedAt: number; isConsumer: boolean }[];
  logs: ProviderLogEntry[]; consumerCount: number; upstreamConfigured: boolean;
};
export function resolveSharedTargets(config: SharedLlmConfigV1, refs: ModelRefV1[]): ResolvedLlmTargetV1[] {
  return refs.map(ref => resolveModelExact(config, ref)).filter((target): target is ResolvedLlmTargetV1 => !!target && providerKind(target) === 'http');
}
/** SPEC #8, including rejection when the stored list has no currently usable refs. */
function supportsFamily(config: SharedLlmConfigV1, target: ResolvedLlmTargetV1, family: OaiFamily): boolean {
  const provider = config.providers.find(p => p.id === target.providerId);
  const kind = provider && providerModelInfo(provider, target.model)?.kind;
  if (!kind || family === 'models') return true; // legacy/undiscovered metadata
  if (family === 'chat' || family === 'responses' || family === 'completions' || family === 'systemone') return kind === 'chat';
  const expected: Partial<Record<OaiFamily, string>> = { images: 'image', videos: 'video', music: 'music', '3d': '3d', audio_translations: 'speech', game: 'game', motion: 'motion', embeddings: 'embedding', moderations: 'moderation' };
  return kind === expected[family] || kind === 'other' && ['game', 'motion', 'embeddings', 'moderations'].includes(family);
}
export function inboundTarget(config: SharedLlmConfigV1, shared: ModelRefV1[], model?: string, family: OaiFamily = 'chat', requireExplicit = false): ResolvedLlmTargetV1 | null {
  const targets = resolveSharedTargets(config, shared).filter((target, i, all) => all.findIndex(t => t.model === target.model) === i);
  if (requireExplicit && !model) throw new Error('model_not_shared');
  if (model) {
    const match = targets.find(target => target.model === model);
    if (match) {
      if (!supportsFamily(config, match, family)) throw new Error('model_not_shared');
      return match;
    }
    if (shared.length) throw new Error('model_not_shared');
  }
  const target = resolveModelExact(config, config.defaultModel);
  return target && providerKind(target) === 'http' && supportsFamily(config, target, family) ? target : targets.find(t => supportsFamily(config, t, family)) ?? null;
}
export function roomOaiUpstream(config: SharedLlmConfigV1, shared: ModelRefV1[]): OaiUpstreamResolver {
  return (path, body, context) => {
    const policy = context?.policy ?? resolveOaiEndpoint(path === '/models' || path.startsWith('/motion/clips?') || path.startsWith('/motion/skeletons/') ? 'GET' : 'POST', path);
    if (!policy.allowed || policy.jobOperation) return null; // job operations use tunnel bindings
    const requested = context?.model ?? policy.catalogModel ?? (typeof (body as { model?: unknown })?.model === 'string' ? (body as { model: string }).model : undefined);
    const target = inboundTarget(config, shared, requested, policy.family, policy.requiresModel);
    if (!target) return null;
    // The tunnel performs JSON, multipart and catalog-path model substitution.
    // Only the legacy direct two-argument adapter retains its old body transform.
    const chat = path === '/chat/completions';
    return { baseUrl: target.baseUrl, apiKey: target.apiKey, model: target.model, ...(chat ? { chatCompat: true } : {}), ...(!context && (chat || path === '/embeddings' || path === '/systemone') ? { rewriteBody: (value: unknown) => {
      const { temperature: _temperature, ...rest } = (value ?? {}) as Record<string, unknown>;
      const body = { ...rest, model: target.model };
      return chat ? adaptChatRequest({ ...body, stream: false }, { baseUrl: target.baseUrl, model: target.model }) : body;
    } } : {}) };
  };
}

export interface RoomProviderOptions {
  config: SharedLlmConfigV1;
  roomProvide: Record<string, RoomProvideV1>;
  consumers?: RoomConsumers;
  reasoningEffort?: string;
  maxLogEntries?: number;
  /** Host-supplied voice discovery, including any permission/consent checks. */
  fetchVoices?: VoiceListFetcher;
  authorizationPolicy?: ProviderAuthorizationPolicy;
  /** Optional host-owned meter, allowing usage to survive manager recreation. */
  usageMeter?: ProviderUsageMeter;
}
export type VoiceListFetcher = (provider: LlmProviderV1, options: { signal: AbortSignal }) => Promise<string[]>;
type Session = { roomId: string; network: Network; auth: ProviderAuthorizer; voice: VoiceProviderService; tunnel: OaiTunnelProvider; state: RoomProviderState; helloKey: string; voices: string[]; voiceKey: string; voiceFetch?: VoiceListFetcher; voiceController?: AbortController; closed: boolean };

/** Per-room services sharing the host's node, with live rebroadcast on edits. */
export class RoomProviderService {
  private options: RoomProviderOptions;
  private readonly consumers: RoomConsumers;
  private readonly sessions = new Map<string, Session>();
  private readonly listeners = new Set<() => void>();
  private readonly inferenceLimiter = createVoiceInferenceLimiter();
  private readonly usageMeter: ProviderUsageMeter;
  constructor(options: RoomProviderOptions) { this.options = options; this.consumers = options.consumers ?? getRoomConsumers(); this.usageMeter = options.usageMeter ?? new ProviderUsageMeter(); this.update(options); }
  subscribe(cb: () => void): () => void { this.listeners.add(cb); return () => { this.listeners.delete(cb); }; }
  private notify() { this.listeners.forEach(cb => cb()); }
  get states(): Record<string, RoomProviderState> { return Object.fromEntries([...this.sessions].map(([id, s]) => [id, { ...s.state, peers: [...s.state.peers], logs: [...s.state.logs] }])); }
  private shared(id: string) { return this.options.roomProvide[id]?.shared ?? []; }
  private voiceTarget(kind: 'tts' | 'stt') { const target = resolveVoice(this.options.config, kind); return target && providerKind(target) === 'http' ? target : null; }
  private hello(id: string, s: Session): ProviderHelloMsg {
    const config = this.options.config;
    const targets = resolveSharedTargets(config, this.shared(id));
    const models = [...new Set(targets.map(target => target.model))].sort();
    // The first usable shared target wins for duplicate upstream model ids,
    // just as in inboundTarget. Don't leak metadata for private models.
    const entries: [string, ModelInfo][] = [];
    for (const model of models) {
      const target = targets.find(target => target.model === model)!;
      const provider = config.providers.find(p => p.id === target.providerId);
      const info = provider && providerModelInfo(provider, model);
      if (info) entries.push([model, info]);
    }
    const modelInfo = normalizeModelInfo(Object.fromEntries(entries), models);
    const chat = !!inboundTarget(config, this.shared(id));
    s.state.upstreamConfigured = !!inboundTarget(config, this.shared(id), undefined, 'models');
    return { v: 1, type: 'provider_hello', models, ...(modelInfo ? { modelInfo } : {}), voices: s.voices, services: [ ...(chat ? ['chat', ...(this.options.roomProvide[id]?.supportsTools === true ? [TOOLS_SERVICE] : [])] : []), ...(s.state.upstreamConfigured ? ROOM_OAI_SERVICES : []), ...(this.voiceTarget('tts') ? ['tts'] : []), ...(this.voiceTarget('stt') ? ['stt'] : []) ] };
  }
  private announce(id: string, s: Session, peer?: string) {
    if (s.closed) return;
    if (!s.auth.restrictedDiscovery) { s.network.send(peer ?? null, this.hello(id, s)); return; }
    for (const node of peer === undefined ? s.state.peers.map(p => p.nodeId) : [peer]) {
      // The hello goes out in the peer's session, so judge the DID at its other end.
      void s.auth.canDiscover(s.network.sessionPeer(node) ?? node).then(allowed => { if (allowed && !s.closed && s.state.peers.some(p => p.nodeId === node)) s.network.send(node, this.hello(id, s)); });
    }
  }
  private stop(s: Session) {
    // A shared node may stay in the room for this page's consumer, so peers
    // see no disconnect. Withdraw every service explicitly (reveals nothing,
    // so it is sent even under restricted discovery).
    if (!s.closed && s.state.status === 'connected') { try { s.network.send(null, { v: 1, type: 'provider_hello', services: [] }); } catch { /* best effort */ } }
    s.closed = true; s.voiceController?.abort(); s.auth.destroy(); s.tunnel.destroy(); s.network.destroy(); }
  update(options: RoomProviderOptions): void {
    this.options = options;
    const wanted = options.config.providers.filter(p => p.enabled !== false && providerKind(p) === 'room' && options.roomProvide[p.id]?.enabled && roomIdFromBaseUrl(p.baseUrl));
    for (const [id, s] of this.sessions) if (!wanted.some(p => p.id === id && roomIdFromBaseUrl(p.baseUrl) === s.roomId)) { this.stop(s); this.sessions.delete(id); }
    for (const provider of wanted) {
      let session = this.sessions.get(provider.id);
      if (!session) { session = this.start(provider.id, roomIdFromBaseUrl(provider.baseUrl)); this.sessions.set(provider.id, session); }
      const target = this.voiceTarget('tts');
      const voiceProvider = options.config.providers.find(p => p.id === target?.providerId);
      const voiceKey = voiceProvider ? JSON.stringify([voiceProvider.id, voiceProvider.baseUrl, voiceProvider.apiKey]) : '';
      const voiceFetch = options.fetchVoices ?? defaultVoiceListFetcher;
      if (voiceKey !== session.voiceKey || voiceFetch !== session.voiceFetch) {
        session.voiceFetch = voiceFetch;
        session.voiceController?.abort();
        session.voiceController = undefined;
        session.voiceKey = voiceKey; session.voices = [];
        if (voiceProvider) {
          const current = session;
          const controller = current.voiceController = new AbortController();
          try {
            void voiceFetch(voiceProvider, { signal: controller.signal }).then(voices => {
              if (this.sessions.get(provider.id) !== current || controller.signal.aborted) return;
              current.voices = voices.slice(0, MAX_ADVERTISED_VOICES);
              const hello = this.hello(provider.id, current); current.helloKey = JSON.stringify([hello, this.options.authorizationPolicy]);
              this.announce(provider.id, current); this.notify();
            }).catch(() => { /* Voice discovery is optional; keep advertising an empty list on failure. */ });
          } catch { /* A host may synchronously reject discovery too. */ }
        }
      }
      const hello = this.hello(provider.id, session), key = JSON.stringify([hello, this.options.authorizationPolicy]);
      if (key !== session.helloKey) { session.helloKey = key; if (session.state.status === 'connected') this.announce(provider.id, session); }
    }
    this.notify();
  }
  private start(id: string, roomId: string): Session {
    const log = (entry: ProviderLogEntry) => { if (s.closed) return; s.state.logs = [entry, ...s.state.logs.filter(e => e.id !== entry.id || e.fromId !== entry.fromId)].slice(0, this.options.maxLogEntries ?? 50); this.notify(); };
    const peerAuth = this.consumers.peerAuth;
    /** Accounts that got an answer to consumer_hello, by node id. */
    const greeted = new Map<string, Set<string>>();
    const discoverPeer = (node: string) => {
      if (s.closed) return;
      if (!s.state.peers.some(p => p.nodeId === node)) s.state.peers.push({ nodeId: node, connectedAt: Date.now(), isConsumer: false });
      this.announce(id, s, node); this.notify();
    };
    const network = new Network({ createNode: this.consumers.nodeScope, nodeIdStorageKey: this.consumers.nodeIdStorageKey, nodeId: this.consumers.nodeId, peerAuth: peerAuth && {
      ...peerAuth,
      onVerifiedChange: change => { if (change.did) discoverPeer(change.node); peerAuth.onVerifiedChange?.(change); },
      onCapabilityPresented: (node, cap) => { discoverPeer(node); peerAuth.onCapabilityPresented?.(node, cap); },
    }, callbacks: {
      onPeerSecured: discoverPeer,
      onPeerConnected: nodeId => { if (!s.state.peers.some(p => p.nodeId === nodeId)) s.state.peers.push({ nodeId, connectedAt: Date.now(), isConsumer: false }); this.announce(id, s, nodeId); this.notify(); },
      onPeerDisconnected: nodeId => { greeted.delete(nodeId); s.state.peers = s.state.peers.filter(p => p.nodeId !== nodeId); s.state.consumerCount = s.state.peers.filter(p => p.isConsumer).length; s.auth.dropPeer(nodeId); s.voice.dropPeer(nodeId); s.tunnel.dropPeer(nodeId); this.notify(); },
      onMessage: (from, msg, sender) => {
        if ((msg.type === 'oai_request' || msg.type === 'stt_request') && !s.auth.mayBuffer(sender)) {
          if (msg.seq === 0) send(from, { v: 1, type: msg.type === 'oai_request' ? 'oai_error' : 'voice_error', id: msg.id, message: 'Access denied', code: 'forbidden' });
          return;
        }
        if (s.tunnel.handleMessage(from, msg, sender)) return;
        if (msg.type === 'consumer_hello') {
          const mark = () => {
            if (s.closed) return;
            const peer = s.state.peers.find(p => p.nodeId === from);
            // Once per account: what a peer asks in its session needs an answer there.
            const asked = greeted.get(from) ?? new Set(); greeted.set(from, asked);
            const firstHello = !asked.has(senderAccount(sender)); asked.add(senderAccount(sender));
            if (peer) peer.isConsumer = true; else s.state.peers.push({ nodeId: from, connectedAt: Date.now(), isConsumer: true });
            s.state.consumerCount = s.state.peers.filter(p => p.isConsumer).length; if (firstHello) network.send(from, this.hello(id, s)); this.notify();
          };
          if (s.auth.restrictedDiscovery) void s.auth.canDiscover(sender).then(allowed => { if (allowed) mark(); }); else mark();
        } else if (msg.type === 'llm_request') { if (this.hello(id, s).services?.includes('chat')) void chat.handleMessage(from, msg, sender); else rejectLlmRequest(send, from, msg.id); }
        else if (msg.type === 'tts_request' || msg.type === 'stt_request') {
          const kind = msg.type === 'tts_request' ? 'tts' : 'stt';
          if (this.voiceTarget(kind)) void s.voice.handleMessage(from, msg, sender);
          else if (msg.type === 'tts_request' || msg.seq === 0) rejectVoiceRequest(send, from, msg.id, kind);
        }
      },
    } });
    const send = (to: string, msg: Parameters<Network['send']>[1]) => network.send(to, msg);
    const auth = new ProviderAuthorizer(network, () => this.options.authorizationPolicy, this.usageMeter);
    const chat = new ProviderService(send, (messages, model, onDelta, reasoningEffort, toolOptions) => {
      const target = inboundTarget(this.options.config, this.shared(id), model);
      if (!target) throw new Error('No usable HTTP model configured.');
      return streamChatCompletion({ ...target, reasoningEffort: reasoningEffort ?? this.options.reasoningEffort }, messages, onDelta, undefined, toolOptions);
    }, { onRequestLog: log, supportsTools: () => this.options.roomProvide[id]?.supportsTools === true, inferenceLimiter: this.inferenceLimiter, authorize: (_from, sender) => peerAuth || this.options.authorizationPolicy ? auth.authorize(sender) : undefined });
    const voice = new VoiceProviderService(send, async (text, _model, voice, _lang, options) => {
      const target = this.voiceTarget('tts'); if (!target) throw new Error('No HTTP TTS model configured.');
      const speed = options?.speed ?? (isTtsSpeed(target.speed) ? target.speed : undefined);
      return synthesizeVoiceUpstream(target, text, voice || target.voice, { ...options, speed });
    }, async (audio, mime, _model, fileName, extra) => {
      const target = this.voiceTarget('stt'); if (!target) throw new Error('No HTTP STT model configured.');
      return transcribeVoiceUpstream(target, audio, mime, fileName, extra);
    }, { onRequestLog: log, inferenceLimiter: this.inferenceLimiter,
      authorize: (_from, _service, sender) => peerAuth || this.options.authorizationPolicy ? auth.authorize(sender) : undefined });
    const tunnel = new OaiTunnelProvider(send, (path, body, context) => roomOaiUpstream(this.options.config, this.shared(id))(path, body, context), {
      inferenceLimiter: this.inferenceLimiter,
      authorize: context => peerAuth || this.options.authorizationPolicy ? auth.authorizeOai(context) : undefined,
    });
    const s: Session = { roomId, network, auth, voice, tunnel, closed: false, helloKey: '', voices: [], voiceKey: '', state: { status: 'connecting', statusUpdatedAt: Date.now(), errorMessage: null, peers: [], logs: [], ownNodeId: network.id || null, consumerCount: 0, upstreamConfigured: false } };
    void network.join(roomId).then(() => {
      if (this.sessions.get(id) !== s) return;
      s.state.ownNodeId = network.id; s.state.status = 'connected'; s.state.statusUpdatedAt = Date.now(); this.announce(id, s); this.notify();
    }).catch(error => { if (this.sessions.get(id) !== s) return; this.stop(s); s.state.status = 'error'; s.state.errorMessage = error instanceof Error ? error.message : String(error); s.state.statusUpdatedAt = Date.now(); this.notify(); });
    return s;
  }
  destroy(): void { for (const s of this.sessions.values()) this.stop(s); this.sessions.clear(); this.notify(); this.listeners.clear(); }
}

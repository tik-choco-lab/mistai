// Public entry point for @tik-choco/mistai. Everything an app needs to act
// as an LLM Network consumer or provider, minus the transport: the mistlib
// node (or any compatible transport) is injected by the app.

export * from "./errors.js";
export * from "./messages.js";
export * from "./protocol.js";
export * from "./base64.js";
export * from "./id.js";

export {
  ConsumerService,
  type ConsumerRequestOptions,
  type PendingRequest,
  type SendFn,
} from "./consumer.js";

export {
  ProviderService,
  ProviderAuthorizer,
  ProviderUsageMeter,
  DEFAULT_MAX_LOG_ENTRIES,
  rejectLlmRequest,
  type LlmCallFn,
  type ProviderLogEntry,
  type ProviderLogOptions,
  type ProviderLogStatus,
  type ProviderAccessRule,
  type ProviderAuthorizationPolicy,
  type ProviderUsageRecord,
} from "./provider.js";

export {
  VoiceConsumerService,
  REQUEST_TIMEOUT_MS,
  MAX_AUDIO_BASE64_CHARS,
  MAX_TTS_TEXT_CHARS,
  MAX_TTS_AUDIO_BYTES,
  MAX_STT_INPUT_BYTES,
  MAX_PENDING_VOICE_REQUESTS,
  VOICE_RAW_CHUNK_BYTES,
  STT_FIRST_EXTRA_CHUNK_BYTES,
  sttResultToText,
  type VoiceConsumerOptions,
  type TtsOptions,
  type TtsRequestParams,
  type SttOptions,
  type SttResult,
} from "./voice-consumer.js";

export {
  VoiceProviderService,
  MAX_CONCURRENT_STT_STREAMS,
  MAX_STT_STREAMS_PER_PEER,
  MAX_TOTAL_STT_BYTES,
  STT_BUFFER_IDLE_MS,
  MAX_CONCURRENT_INFERENCE,
  MAX_INFERENCE_PER_PEER,
  MAX_ADVERTISED_VOICES,
  TTS_UPSTREAM_TIMEOUT_MS,
  STT_UPSTREAM_TIMEOUT_MS,
  rejectVoiceRequest,
  createVoiceInferenceLimiter,
  buildTtsUpstreamBody,
  buildSttUpstreamForm,
  type VoiceInferenceLimiter,
  type VoiceUpstreamConfig,
  type SynthesizeFn,
  type TranscribeFn,
  type VoiceProviderOptions,
  type VoiceServiceKind,
} from "./voice-provider.js";

export * from "./openai.js";
export { adaptChatRequest, detectProviderKind, type ChatCompatContext, type ChatProviderKind } from "./provider-compat.js";
export * from "./decision.js";
export * from "./node.js";
export { isAuthenticatedPeer, type AuthenticatedPeer, type MessageSender } from "./session/peer.js";
export * from "./client.js";

export {
  OaiTunnelClient,
  OaiTunnelProvider,
  OAI_CHUNK_SIZE,
  MAX_OAI_BASE64_CHARS,
  OAI_REQUEST_TIMEOUT_MS,
  OAI_PROVIDER_WAIT_TIMEOUT_MS,
  OaiModelNotFoundError,
  OAI_MEDIA_POLL_INTERVAL_MS,
  OAI_MEDIA_MAX_BYTES,
  OAI_MEDIA_TIMEOUT_MS,
  type OaiTunnelClientOptions,
  type OaiTunnelRequestInit,
  type OaiTunnelResponse,
  type OaiBinaryRequestInit,
  type OaiBinaryResponse,
  type OaiStreamResponse,
  type OaiDownloadJobOptions,
  type OaiMediaProgress,
  type OaiMediaRequestOptions,
  type OaiMediaResult,
  type OaiTunnelProviderOptions,
  type OaiResolveContext,
  type OaiUpstream,
  type OaiUpstreamResolver,
} from "./tunnel.js";

// Endpoint-specific types and transport-independent helpers for custom relays.
export * from "./oai-endpoints.js";
export * from "./oai-routing.js";
export * from "./oai-jobs.js";
export * from "./oai-download.js";
export * from "./oai-multipart.js";
export {
  MAX_OAI_BYTES, MAX_OAI_SEQ, OAI_ASSEMBLY_DEFAULTS,
  OaiChunkAssembler, OaiChunkError, validateOaiId,
  normalizeOaiRequestMetadata, normalizeOaiResponseMetadata,
  splitOaiBody, createOaiRequestChunks, createOaiResponseChunks,
  type OaiRequestMetadata, type OaiRequestMetadataInput,
  type OaiResponseMetadata, type OaiRequestChunk, type OaiResponseChunk,
  type OaiChunk, type OaiChunkMetadata, type OaiAssembled,
  type OaiChunkErrorCode, type OaiAssemblyOptions,
} from "./oai-chunks.js";
export {
  OAI_STREAM_CONTENT_TYPE, OAI_STREAM_MAX_CHUNK_BYTES, OAI_STREAM_MAX_SEQ,
  OAI_STREAM_MAX_BYTES, OAI_STREAM_IDLE_TIMEOUT_MS, OAI_STREAM_TOTAL_TIMEOUT_MS,
  shouldOptInOaiStream, oaiStreamRequestContentType, isOaiStreamRequest,
  isOaiSseContentType, createOaiStreamReceiver, encodeOaiStream, OaiStreamError,
  type OaiStreamService, type OaiStreamRequest, type OaiStreamMetadata,
  type OaiStreamTimers, type OaiStreamReceiverOptions, type OaiStreamReceiver,
  type OaiStreamErrorCode, type EncodeOaiStreamOptions,
} from "./oai-stream.js";
export * from "./sse.js";

// Only peer-auth integration symbols here; the DID, hello and grant toolkit is
// on the identity subpath.
export { nodeIdForDid, type PeerIdentitySigner, type MistlSigningIdentity } from "./identity/mistl-sign.js";
export type { DidIdentity } from "./identity/didKey.js";
export type { VerifiedPeerChange, DidHelloRejectReason } from "./identity/peer-auth.js";
export {
  checkGrant, encodeGrant, issueGrant, verifyGrant,
  type GrantIssuerState, type GrantLimits, type GrantUse, type GrantV1, type IssueGrantOptions,
} from "./identity/grant.js";
export type { PresentedGrant } from "./identity/grant-exchange.js";
export type { SessionPurpose } from "./session/links.js";
export type { RoomSession, RoomSessionListener, RoomSessions } from "./session/room-sessions.js";
export { normalizeModelInfo, isChatModel, providerModelInfo } from "./llm-config.js";

export { createSharedNodeScope } from "./shared-node.js";
export * from './rooms.js';
export * from './model-catalog.js';
export * from './room-provider.js';

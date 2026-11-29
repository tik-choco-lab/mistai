# Exported API (v0.11.0-beta.1)

Generated from the public entry points. `ui.css` is the stylesheet subpath.

## `@tik-choco/mistai`

**Values**

`base64ToBlob`, `base64ToBytes`, `base64ToUtf8`, `blobToBase64`, `bytesToBase64`, `cacheRoomModels`, `chunkBase64`, `ConsumerClient`, `ConsumerService`, `createModelCatalog`, `createRoomConsumers`, `createSharedNodeScope`, `DECISION_PATH`, `decisionRequestBody`, `decode`, `DEFAULT_MAX_LOG_ENTRIES`, `DEFAULT_NODE_ID_STORAGE_KEY`, `DEFAULT_PROVIDER_SERVICES`, `defaultModelCatalog`, `DELIVERY_RELIABLE`, `disconnectRoom`, `encode`, `ERROR_CODE_UNSUPPORTED_SERVICE`, `EVENT_PEER_CONNECTED`, `EVENT_PEER_DISCONNECTED`, `EVENT_RAW`, `fetchModels`, `fetchVoices`, `formatMistaiCode`, `formatMistaiError`, `getPersistentNodeId`, `getRoomConsumers`, `helloServices`, `inboundTarget`, `isFailoverEligible`, `isTtsResponseFormat`, `isTtsSpeed`, `MAX_AUDIO_BASE64_CHARS`, `MAX_CONCURRENT_STT_STREAMS`, `MAX_OAI_BASE64_CHARS`, `MAX_TTS_TEXT_CHARS`, `MESSAGES_EN`, `MESSAGES_JA`, `MistaiError`, `modelFetchStatus`, `Network`, `OAI_CHUNK_SIZE`, `OAI_PROVIDER_WAIT_TIMEOUT_MS`, `OAI_REQUEST_TIMEOUT_MS`, `OAI_TUNNEL_SERVICE`, `OaiTunnelClient`, `OaiTunnelProvider`, `OPENAI_TTS_VOICES`, `parseDecisionResponse`, `ProviderService`, `randomId`, `refreshProviderModels`, `rejectLlmRequest`, `rejectVoiceRequest`, `releaseRoomConsumersForCatalog`, `REQUEST_TIMEOUT_MS`, `requestDecision`, `requestRoomChat`, `requestRoomOpenAi`, `requestRoomStt`, `requestRoomTts`, `resolveSharedTargets`, `revalidateProviderModels`, `roomConsumer`, `roomOaiUpstream`, `RoomProviderService`, `selectProvider`, `streamChatCompletion`, `subscribeModelFetchStatus`, `utf8ToBase64`, `VOICE_CHUNK_SIZE`, `VoiceConsumerService`, `VoiceProviderService`.

**Types**

`ChatMessage`, `ChoiceAnswer`, `ChoiceQuestion`, `ConsumerClientOptions`, `ConsumerHelloMsg`, `ConsumerRequestOptions`, `ConsumerStatus`, `ConsumerStatusListener`, `DecisionAnswer`, `DecisionOptions`, `DecisionQuestion`, `DecisionRequest`, `DecisionResponse`, `DecisionTarget`, `FetchFn`, `KnownService`, `LlmCallFn`, `LlmErrorMsg`, `LlmRequestMsg`, `LlmResponseChunkMsg`, `LlmResponseDoneMsg`, `MistaiErrorCode`, `MistaiMessages`, `MistDelivery`, `MistNodeLike`, `ModelCatalog`, `ModelCatalogOptions`, `ModelFetchStatus`, `ModelListFetcher`, `NetworkCallbacks`, `NetworkOptions`, `NodeScope`, `NoulAnswer`, `NoulQuestion`, `OaiErrorMsg`, `OaiRequestMsg`, `OaiResponseMsg`, `OaiTunnelClientOptions`, `OaiTunnelRequestInit`, `OaiTunnelResponse`, `OaiUpstream`, `OaiUpstreamResolver`, `OpenAIConfig`, `PendingRequest`, `ProtocolMessage`, `ProviderHelloMsg`, `ProviderLogEntry`, `ProviderLogOptions`, `ProviderLogStatus`, `ProviderSelection`, `RaftMessageMsg`, `RoomChatOptions`, `RoomConsumers`, `RoomConsumersOptions`, `RoomProviderOptions`, `RoomProviderState`, `RoomProvideV1`, `ScoreAnswer`, `ScoreQuestion`, `SendFn`, `SttRequestMsg`, `SttResponseMsg`, `SynthesizeFn`, `TranscribeFn`, `TtsOptions`, `TtsRequestMsg`, `TtsRequestParams`, `TtsResponseMsg`, `VoiceConsumerOptions`, `VoiceErrorMsg`, `VoiceListFetcher`, `VoiceProviderOptions`, `VoiceServiceKind`.


## `@tik-choco/mistai/llm-config`

**Values**

`createMemoryLlmConfigStore`, `createProvider`, `createRoomProvider`, `deleteProvider`, `emptyLlmConfig`, `isModelRef`, `isNetworkProviderBaseUrl`, `LLM_CONFIG_KEY`, `LLM_CONFIG_VERSION`, `loadLlmConfig`, `localStorageLlmConfigStore`, `migrateSharedLlmConfig`, `NETWORK_PROVIDER_URL_PREFIX`, `NETWORK_VOICE_AUTO_MODEL`, `networkProviderBaseUrl`, `networkVoiceModelParam`, `normalizeBaseUrl`, `patchProvider`, `presetIdToRef`, `providerKind`, `resolveModel`, `resolveModelExact`, `resolveVoice`, `roomIdFromBaseUrl`, `saveLlmConfig`, `setDefaultModel`, `setVoiceConfig`, `subscribeLlmConfig`.

**Types**

`LlmConfigStore`, `LlmProviderV1`, `ModelRef`, `ModelRefV1`, `ResolvedLlmTargetV1`, `SharedLlmConfigV1`, `VoiceConfigV1`.


## `@tik-choco/mistai/preact`

**Values**

`buildTtsVoiceOptionValues`, `ChoicePicker`, `consumerErrorText`, `ConsumerStatusIndicator`, `ConsumerStepIndicator`, `deriveHelloServices`, `LLM_SETTINGS_MESSAGES`, `LlmEnvironmentProvider`, `LlmSettings`, `matchesModelQuery`, `modelKey`, `ModelPicker`, `ProviderStatusPanel`, `REASONING_EFFORT_OPTIONS`, `reasoningEffortOptions`, `ReasoningPicker`, `resolveTtsVoiceOptions`, `routeProviderRequest`, `sameModel`, `shouldShowTtsVoiceRow`, `Switch`, `TwoPaneModelPicker`, `useConsumerConnection`, `useConsumerStatus`, `useLlmConfig`, `useModelCatalog`, `useNetworkProvider`, `useRoomProviders`.

**Types**

`ConsumerStatusIndicatorProps`, `LlmEnvironment`, `LlmEnvironmentProviderProps`, `LlmLocalSettings`, `LlmSettingsLocalAdapter`, `LlmSettingsLocale`, `LlmSettingsMessages`, `LlmSettingsMicAdapter`, `LlmSettingsProps`, `LlmSettingsSharingContext`, `LlmSettingsTab`, `LlmSettingsTask`, `LlmSettingsVoiceAdapter`, `NetworkProviderPeer`, `NetworkProviderStatus`, `ProviderPanelStatus`, `ProviderPeerInfo`, `ProviderRequestRouterDeps`, `ProviderSettings`, `ProviderStatusPanelProps`, `ReasoningEffort`, `RoomProvide`, `TaskModelV1`, `UseConsumerConnectionOptions`, `UseNetworkProviderOptions`, `UseNetworkProviderResult`, `UseRoomProvidersOptions`, `VoiceEngine`.


## `@tik-choco/mistai/identity`

**Values**

`clearDelegation`, `computePairingMac`, `createDidIdentity`, `delegationSigningPayload`, `didKeyFromEd25519PublicKey`, `didKeyFromPublicKeyMultibase`, `ed25519PublicKeyFromDidKey`, `formatPairingCode`, `generatePairingCode`, `isEd25519DidKey`, `loadDelegation`, `loadDelegationFor`, `normalizePairingCode`, `pairingMacKey`, `pairingRoomId`, `parseDelegation`, `parseStoredDidIdentity`, `publicDidIdentity`, `publicKeyMultibaseFromEd25519`, `requestDelegation`, `resolveWireSender`, `saveDelegation`, `SHARED_DELEGATION_KEY`, `signDelegation`, `signStringWithDidIdentity`, `signWireWithDelegation`, `stableStringify`, `subscribeDelegation`, `verifyDelegation`, `verifyStringWithDid`, `verifyWire`.

**Types**

`DelegationV1`, `DidIdentity`, `PairError`, `PairRequest`, `PairResponse`, `PublicDidIdentity`, `RequestDelegationOptions`, `ResolvedSender`.


## `@tik-choco/mistai/dom`

**Values**

`mountLlmSettings`.

**Types**

`DomLlmSettingsHandle`, `DomLlmSettingsProps`, `DomSlot`, `LlmConfigStore`, `LlmLocalSettings`, `LlmProviderV1`, `LlmSettingsLocalAdapter`, `LlmSettingsLocale`, `LlmSettingsMessages`, `LlmSettingsMicAdapter`, `LlmSettingsSharingContext`, `LlmSettingsTab`, `LlmSettingsTask`, `LlmSettingsVoiceAdapter`, `ModelListFetcher`, `ModelRef`, `ModelRefV1`, `ProviderSettings`, `ReasoningEffort`, `RoomProvide`, `RoomProvideV1`, `SharedLlmConfigV1`, `TaskModelV1`, `VoiceConfigV1`, `VoiceListFetcher`.

## Settings integration notes

- `VoiceListFetcher = (provider: LlmProviderV1, options: { signal: AbortSignal }) => Promise<string[]>` (the standalone `fetchVoices` is unchanged).
- `LlmSettingsProps.tabs?: LlmSettingsTab[]` controls visible tabs and order; `sharingPanel?: ComponentChildren | ((ctx: LlmSettingsSharingContext) => ComponentChildren)` replaces Sharing content.
- `mountLlmSettings(target, props)` provides imperative `update(patch)` and `unmount()`; DOM slots receive an HTMLElement and context with optional cleanup. No Preact installation is required.
- Settings and HTTP / Room tabs support automatic activation with Left/Right (wraparound), Home/End, roving tabindex and ARIA panel links. See [api.md](api.md).

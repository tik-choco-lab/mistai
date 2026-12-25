# API reference

The [complete exported value/type list](exports.md) is generated from the public
TypeScript entry points. See [README](../README.md) for usage and migration notes.

| Import | Contents |
| --- | --- |
| `@tik-choco/mistai` | Protocol, services, HTTP client, model catalog, room consumers/provider, shared node |
| `@tik-choco/mistai/preact` | Settings, pickers, room/config/catalog hooks, status and log components |
| `@tik-choco/mistai/dom` | Imperative settings UI for DOM, React, Vue and other non-Preact hosts |
| `@tik-choco/mistai/llm-config` | Shared v1 configuration, injectable storage, resolution, CRUD and migration |
| `@tik-choco/mistai/identity` | DID keys, peer authentication, signed messages and grants |
| `@tik-choco/mistai/service-api` | Server-side mistl HTTP management and usage client |
| `@tik-choco/mistai/ui.css` | Settings and status styles, theme/motion tokens |

## Core

Existing protocol (`encode` / `decode`), consumer/provider services,
`ConsumerClient`, `Network`, voice services, OpenAI client and tunnel remain
available. `streamChatCompletion(config, messages, onDelta?, fetchFn?, toolOptions?)` adapts
a configured `reasoningEffort` (including `none`) to the upstream and model, so
`reasoning_effort` may be converted or omitted; it never sends temperature. If
the upstream rejects a parameter with HTTP 400, it resends once. The optional
`config.providerKind` (`'openai' | 'ollama' | 'generic'`) overrides detection
from `baseUrl`. `adaptChatRequest(body, { baseUrl, model?, providerKind? })` and
`detectProviderKind(baseUrl)` are exported for custom relays; see
[chat parameter compatibility](provider-compat.md). `fetchModels` and
`fetchVoices` discover HTTP catalogs.

New model catalog:

- `refreshProviderModels(configOrId, { force? })`: accepts a provider, provider ID
  or shared config. Reads/persists against shared storage; callers save connection
  changes before fetching. One request per provider, successful-fetch throttle
  of 10 seconds, disabled-provider exclusion and superseded-connection guards.
- `revalidateProviderModels()`, `modelFetchStatus(idOrProvider)`,
  `subscribeModelFetchStatus(cb)`, `cacheRoomModels(roomId, models, modelInfo?)`.
- `createModelCatalog(options?: ModelCatalogOptions): ModelCatalog` creates an
  independent catalog (cache writes, status, in-flight requests and listeners).
  `ModelCatalogOptions` accepts `store?: LlmConfigStore` and
  `fetchModels?: ModelListFetcher`.

```ts
type ModelListFetcher = (
  provider: LlmProviderV1,
  options: { signal: AbortSignal },
) => Promise<string[]>

interface ModelCatalog {
  readonly store: LlmConfigStore
  readonly fetchModels?: ModelListFetcher
  refresh(input: string | LlmProviderV1 | SharedLlmConfigV1,
          options?: { force?: boolean }): Promise<void>
  revalidate(): Promise<void>
  status(input: string | LlmProviderV1): ModelFetchStatus | undefined
  subscribeStatus(cb: () => void): () => void
  getModelInfo(ref: ModelRefV1): ModelInfo | undefined
  getModelInfo(input: string | LlmProviderV1, model: string): ModelInfo | undefined
  cacheRoomModels(room: string, models: string[], modelInfo?: Readonly<Record<string, ModelInfo>>): void
}
```

The existing top-level catalog functions delegate to `defaultModelCatalog`
backed by `localStorageLlmConfigStore`. HTTP discovery passes a normalized
provider and a 15-second abort signal to the injected fetcher. Identical
in-flight requests are deduplicated; obsolete connection results are discarded.
An injected fetcher starts synchronously, and a new connection supersedes an
old in-flight fetch rather than waiting for it. Room discovery still uses the
Room consumer rather than the HTTP fetcher.

`ProviderHelloMsg.modelInfo`, `ProviderSelection.modelInfo` and the connected
`ConsumerStatus` (both per-provider and aggregated) expose optional model metadata.
`ModelInfo = { kind?: string; metered?: boolean }`: kinds are an open set, e.g.
`chat`, `image`, `music`, `video`, `speech`, `3d`. The first valid kind in
ascending peer-ID order wins when merging; `metered` is true if any peer
advertises true. It is informational, not a price quote or authorization.
`LlmProviderV1.modelInfo` stores metadata by model ID. Room catalog refreshes
replace metadata for live models while retaining offline cached models; discovery
is not proof of current availability. HTTP `fetchModels` still returns strings.
Use `catalog.getModelInfo(ref)`, `providerModelInfo(provider, model)`, and
`isChatModel(info)` for pickers (missing kind is treated as legacy chat;
non-chat kinds are excluded from chat-only pickers).

New room consumers:

- `createRoomConsumers(nodeScope, options?)`: returns scoped helpers and registers
  the default scope for the top-level helpers. Use the same factory from
  `createSharedNodeScope` for all stacks.
  `RoomConsumersOptions` additionally accepts `store?: LlmConfigStore` and
  `catalog?: ModelCatalog`. Advertised Room models are cached through that
  catalog (a catalog is created for the store if omitted); the store supplies
  the default TTS speed. When only a catalog is provided, its store is used.
  Share the same store/catalog with the UI when using Room consumers.
  With a non-local store, the scope uses a host-provided `nodeId?: string`,
  an already initialized shared-node identity, or a session-only ID instead
  of reading the persistent node ID from localStorage. `ConsumerClientOptions`
  and `OaiTunnelClientOptions` also accept an explicit `nodeId`.
- `roomConsumer(roomId, catalog?)`, `getRoomConsumers(catalog?)`,
  `disconnectRoom(roomId)`. Supplying a catalog with a different store
  isolates discovery consumers and their caches from the host's default scope.
  They share the host's node factory; `releaseRoomConsumersForCatalog(catalog)`
  disconnects only private discovery consumers. Providers that create their
  own catalogs release these private consumers on unmount; hosts owning an
  explicit catalog can call the release helper themselves.
- `requestRoomChat(roomId: string, messages: ChatMessage[], options?: RoomChatOptions): Promise<string>`:
  the helper apps should use for streaming room chat. Options are
  `{ model?: string; reasoningEffort?: string; signal?: AbortSignal; onDelta?: (delta: string, full: string) => void }`
  plus the optional tool fields/callback described below.
  Sends `llm_request`; invokes `onDelta` with each fragment and accumulated text,
  then resolves with the full reply. The scoped method has the same API.
  Legacy positional `(roomId, messages, model?, onDelta?)` calls still work.
- `requestRoomTts(roomId, { text, model?, voice?, lang?, speed?, responseFormat?, extra? })`.
- `requestRoomStt(roomId, { audio, model?, fileName?, extra? })`.
- `requestRoomSttRaw(roomId, { audio, model?, fileName?, extra? })` returns `SttResult`.
- `requestRoomOpenAi(roomId, { path, method?, contentType?, body? })`.
- `requestRoomBytes` / `requestRoomStream` use the same per-room tunnel as
  `requestRoomOpenAi`. The scoped equivalents are `rooms.requestBytes` and
  `rooms.requestStream`. `createRoomMediaJob`, `getRoomJob`, `listRoomJobs`,
  `deleteRoomJob`, `downloadRoomJob` delegate to that tunnel's pinned job API.

**Routing rule: use `llm_request` for typed text chat (including task effort
and tools); use the OAI tunnel for raw OpenAI-shaped requests, multimodal
inputs and media endpoints.** Raw SSE has separate capability negotiation.

`ConsumerClient.requestChat(roomId, messages, { model?, reasoningEffort?, onDelta? })`
and `ConsumerService.request(providerId, messages, { model?, reasoningEffort?, onDelta?, timeoutMs? })`
send optional `llm_request.reasoning_effort`. Wire v1 is unchanged. Known values
are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; all strings,
including unknown future values, pass through the wire unchanged. Conversion for
the upstream happens only at the provider's HTTP request
([rules](provider-compat.md)). Invalid non-string
wire values reject the message. A present value overrides the provider
default; an omitted value uses the default. Old providers ignore the field and
keep streaming, but cannot apply the requested effort.

```ts
const answer = await requestRoomChat(roomId, messages, {
  model: task.ref.model,
  reasoningEffort: task.reasoningEffort,
  onDelta: (delta, full) => updateReply(full),
})
```

### Chat request control (Issue #2)

`ConsumerClient.requestChat(roomId, messages, options?: ConsumerChatRequestOptions)`
still resolves to `Promise<string>`. In addition to the existing model, effort,
delta and tool options:

- `signal?: AbortSignal` aborts only this caller's request (including joining,
  waiting for discovery, and receiving chunks). It rejects with `signal.reason`,
  removes local request state and does not disconnect shared sessions or cancel
  inference already sent to a remote provider. Also supported by the lower-level
  `ConsumerService.request` and Room chat helper.
- `strictModel?: boolean` (default false) requires an explicitly advertised
  match for a named model; omitted or empty model lists are not candidates.
  Discovery waits for an eligible provider rather than falling back to a default.
- `retry?: boolean` (default **false**, matching mistl's "no automatic failover")
  opts in to at most one failover before output (text or tool calls). Timeouts do
  not prove that inference did not run, so a resent request may be billed twice;
  models advertised with `modelInfo.metered` are never resent. Authorization and
  request-scoped failures are never failover candidates. The client default also
  applies to TTS/STT requests.

`strictModel` and `retry` also work through `RoomChatOptions` and can be set as
`ConsumerClientOptions` defaults;
individual requests override them. `requestTimeoutMs` defaults to 120 s for
chat (reset by chunks); `0` disables the response timeout. Discovery has a
separate `providerWaitTimeoutMs` (10 s by default, Room wrapper 30 s).

```ts
const controller = new AbortController()
const answer = await client.requestChat(roomId, messages, {
  model: 'my-model', strictModel: true, retry: true,
  signal: controller.signal, onDelta: (_, full) => updateReply(full),
})
```

### Tool calling

`ConsumerClient.requestChat`, `ConsumerService.request`, and `requestRoomChat`
(including scoped Room helpers) accept optional `ToolCallOptions` alongside their
existing options. `streamChatCompletion` accepts the same options as its fifth
argument, leaving the fourth `fetchFn` argument and `Promise<string>` unchanged.

```ts
interface ToolOptions {
  tools?: unknown[]
  tool_choice?: string | Record<string, unknown>
}
interface ToolCallOptions extends ToolOptions {
  onToolCalls?: (calls: unknown[]) => void
}
```

```ts
const tools = [{ type: 'function', function: {
  name: 'get_weather', description: 'Weather lookup',
  parameters: { type: 'object', properties: { city: { type: 'string' } } },
} }]
let calls: unknown[] = []
const content = await requestRoomChat(roomId, [{ role: 'user', content: 'Weather in Tokyo?' }], {
  model: 'my-model', tools, tool_choice: 'auto',
  onDelta: (delta, full) => updateReply(full),
  onToolCalls: merged => { calls = merged },
})
// After validating/executing a requested tool in the app, append the assistant
// message { role: 'assistant', content, tool_calls: calls } and the result message
// { role: 'tool', content: resultText, tool_call_id: callId } to the history.
```

`onToolCalls` runs once before the promise resolves if there are nonempty calls;
text keeps streaming normally. It receives complete OpenAI-shaped calls, not
partial SSE frames, including on tool-only responses whose text is `""`.
The arrays are `unknown[]` because the v1 codec intentionally passes through
opaque OpenAI JSON and validates only outer types. Validate the call objects
and their argument strings in the app before using them. The library transports
calls and results; it does not execute tools itself. See [protocol.md](protocol.md).

For tool requests (including history containing the `tool` role or tool fields),
`ConsumerClient` selects only providers announcing both `chat` and `tools`
(exported as `TOOLS_SERVICE`), including on failover. If none arrive within the
provider wait timeout, it throws `MistaiError` with `code: 'TOOLS_UNSUPPORTED'`.
For transport-owning callers of `ConsumerService`, feed each announcement into
`consumer.handleMessage(hello, providerId)` before requests and use
`rejectByProvider` on disconnect; missing/withdrawn capability is rejected before
sending. Existing `handleMessage(msg)` still works for correlating replies.

To enable tools on the provider side:

- Room providers: set `roomProvide[roomProviderId].supportsTools = true` and
  call `RoomProviderService.update(options)` when changing the configuration.
  The live hello includes `tools` alongside `chat` and the HTTP adapter forwards
  tool definitions, tool choice and history. Only opt in when the Room's shared
  HTTP targets support tools. The default is false, even for OpenAI-compatible URLs.
- Custom providers: pass `{ supportsTools: true }` in `ProviderLogOptions`, and
  announce `TOOLS_SERVICE` alongside `chat` whenever `provider.supportsTools`
  is true. `supportsTools` may also be a function for live configuration.
  `LlmCallFn` keeps its existing four parameters/return type and accepts a fifth
  optional `toolOptions?: ToolCallOptions` argument. Call its `onToolCalls` with
  complete calls before returning, or pass the options straight through:

  ```ts
  const provider = new ProviderService(send,
    (messages, model, onDelta, reasoningEffort, toolOptions) =>
      streamChatCompletion({ ...config, model, reasoningEffort }, messages, onDelta, undefined, toolOptions),
    { supportsTools: true },
  )
  ```

- `useNetworkProvider` also accepts `supportsTools: true` and forwards the
  trailing options to its `callLlm`. Adding `tools` to `extraServices` is an
  equivalent explicit opt-in when a chat handler is present and `supportsTools`
  has not been set to false.

When tools are not configured, incoming tool requests receive an
`unsupported_service` error. Tool-free chat and its serialized output are
unchanged. The protocol limits `MAX_TOOLS`, `MAX_TOOLS_BYTES`, `MAX_TOOL_CALLS`
and the `requestUsesTools(messages, options)` detection helper are exported.

Voice requests use `TtsRequestParams` (`text`, optional `model`, `voice`, `lang`,
`speed`, `responseFormat`, `extra`). `requestRoomTts` defaults omitted speed from the
shared voice configuration; direct consumer services use only their caller's
hints. `SynthesizeFn(text, model, voice, lang, options?: TtsOptions)` receives
one trailing object with optional speed/format/extra. Existing providers remain
assignable. Returned audio uses the provider's actual MIME type.

- TTS `extra` is an upstream JSON object (up to 8 KiB); resolved model, input,
  voice, format and speed win except object-form `extra.voice`. Consumer input
  limit defaults to 4096 Unicode code points, configurable via `maxTtsTextChars`
  up to 10000 for newer providers. TTS audio cap is 32 MiB.
- `SttOptions.extra?: [string, string][]` preserves duplicate ordered multipart
  text fields (64 pairs, 8 KiB; no `model` or `file`). `requestSttRaw` on
  `VoiceConsumerService` / `ConsumerClient` and `requestRoomSttRaw` opt in even
  when extra is absent. They return `SttResult = SttRawResult | { text: string }`,
  where `SttRawResult` carries `body: Uint8Array` and `contentType: string`.
  Old peers may return text only. `requestStt` remains `Promise<string>`;
  raw JSON must contain string `text` (`sttResultToText`), so use raw API for SRT,
  VTT and other non-JSON formats. STT input ≤25 MiB, raw output ≤1 MiB.
- `TranscribeFn(audio, mime, model, fileName, extra?)` now accepts the fifth
  optional argument and returns `Promise<string | SttResult>`; old callbacks
  remain valid. `buildTtsUpstreamBody`, `buildSttUpstreamForm`,
  `synthesizeVoiceUpstream`, `transcribeVoiceUpstream` support custom HTTP
  provider adapters. Consumer `ttsRequestTimeoutMs` and `sttRequestTimeoutMs`
  default to 120 s; HTTP adapter deadlines are 600 s / 300 s respectively.
  Set longer consumer deadlines when required. Host callbacks own cancellation.
- For direct transport integrations prefer `voiceConsumer.handleMessage(fromId, msg)`
  and `rejectByProvider` on disconnect. On the provider side pass the `sender` from
  `onMessage` as the third argument of `handleMessage`. Share `createVoiceInferenceLimiter()`
  with provider services for an 8-total / 2-per-peer inference limit. STT buffer
  limits: 4 streams/peer, 32 total, 64 MiB total, 60 s idle cleanup.

```ts
const result = await client.requestSttRaw(roomId, {
  audio, model: 'speech-model', extra: [['response_format', 'srt']],
})
const transcript = 'text' in result ? result.text : new TextDecoder().decode(result.body)
```

New provider:

- `RoomProviderService({ config, roomProvide, consumers?, reasoningEffort?,
  maxLogEntries?, fetchVoices? })`: `update(options)`, `subscribe(cb)`, `states`, `destroy()`.
  Request effort is sent upstream as `reasoning_effort`, adapted to the upstream
  and model ([rules](provider-compat.md)); its absence uses the service's current
  `reasoningEffort` default (including after `update`).
  `fetchVoices?: VoiceListFetcher` overrides HTTP discovery for Room voice
  advertisements. This is also available in `useRoomProviders(options)`.
  The callback type is `VoiceListFetcher = (provider: LlmProviderV1, options:
  { signal: AbortSignal }) => Promise<string[]>`. Discovery is aborted when
  the target changes or the providing Room stops; honor the supplied signal.
  The standalone OpenAI-compatible `fetchVoices(baseUrl, apiKey?, fetchFn?)`
  retains its existing signature.
- `ProviderService(send, callLlm, { reasoningEffort?, supportsTools?, onRequestLog?, maxLogEntries? })`:
  invokes `LlmCallFn(messages, model, onDelta, reasoningEffort?, toolOptions?)` with the request's
  effort or the configured default. Pass it into `streamChatCompletion`'s config
  to forward upstream. Existing three-argument callbacks still work; callbacks
  may retain their own default when the fourth argument is undefined.
- `resolveSharedTargets(config, refs)`: enabled HTTP refs only.
- `inboundTarget(config, shared, model?)`: raw-ID matching in list order; rejects
  named requests outside a nonempty shared list with `model_not_shared`. Empty
  model uses an enabled HTTP default, else first usable shared ref. Optional
  `family` and `requireExplicit` arguments constrain selection by endpoint and
  metadata; unknown kinds are not treated as chat when a known kind is present.
- `roomOaiUpstream(config, shared)`: resolves room-shared targets for the OAI
  tunnel. The tunnel itself enforces the endpoint policy; actual available paths
  depend on the resolver and the selected upstream. `ROOM_OAI_SERVICES` lists
  its advertised OAI service names. For `/chat/completions` it sets
  `OaiUpstream.chatCompat`, so relayed parameters are adapted and a rejected one
  is resent once. Custom resolvers are unaffected unless they set it.

### OAI tunnel and media jobs

The root exports `OaiTunnelClient`, `OaiTunnelProvider` and all types needed
to implement a custom relay. The existing `request(roomId, init)` and
`OaiTunnelResponse.body: string` are unchanged for text/JSON callers.
Use `requestBytes(roomId, init: OaiBinaryRequestInit)` for binary-safe transfers:
it accepts `body?: string | Uint8Array` and returns `OaiBinaryResponse` with
`status`, `contentType` and `body: Uint8Array`. Both accept `GET` / `POST` /
`DELETE`, a wire-relative `path` (no `/v1`), optional content type and
`model` routing hint (which must agree with any model in the request body),
and `providerId` to constrain discovery to an eligible peer. GET/DELETE have
empty bodies. `strictModel: true` requires an advertised exact model match
when a model is specified; `signal` cancels local waiting/reassembly, not the
remote job. Responses identify the responding provider via optional `providerId`
(absent for local errors and aggregated lists).

```ts
const tunnel = new OaiTunnelClient({ createNode, nodeIdStorageKey: 'my-app:node-id' })
const response = await tunnel.requestBytes(roomId, {
  path: '/images/generations',
  body: JSON.stringify({ model: 'image-model', prompt: 'a cat', response_format: 'b64_json' }),
})
if (response.status >= 400) throw new Error(new TextDecoder().decode(response.body))
```

`generateImage(roomId, body, providerId?)` is a convenience for the same image
generation path. The [endpoint table](protocol.md#oai-endpoint-policy) lists
all chat, embedding, image, audio translation, video, music, 3D, game and motion
paths, body formats and deadlines. Not every provider supports every path;
in particular the `oai` advertisement is not a guarantee that a media endpoint
exists. Raw multipart is accepted as encoded bytes with a boundary-bearing
content type. Do not stringify a `FormData` object; for example:

```ts
const form = new FormData()
form.append('model', 'image-model')
form.append('image', imageBlob, 'image.png')
form.append('prompt', 'make the sky blue')
const encoded = new Response(form)
const edited = await tunnel.requestBytes(roomId, {
  path: '/images/edits', contentType: encoded.headers.get('content-type')!,
  body: new Uint8Array(await encoded.arrayBuffer()),
})
```

For video/music/3D, keep one tunnel instance (or a single scoped Room client)
for creation and follow-up operations. `OaiJobFamily` is `'videos' | 'music' | '3d'`.
`createMediaJob(roomId, family, init)` resolves to `{ response, job?: JobHandle }`;
`JobHandle` contains `{ roomId, providerId, family, id }`. A successful creation
with a recognized job ID records a local pin; status/content/delete stay with
that provider, and an unknown or mismatched pin returns 404 rather than probing
another peer. The provider separately binds jobs to their requesting peer and
resolved upstream. Pins/bindings are in-memory, not a durable job database.

```ts
const { response, job } = await tunnel.createMediaJob(roomId, 'music', {
  body: JSON.stringify({ model: 'music-model', prompt: 'gentle piano' }),
})
if (!job) throw new Error(`Creation failed: ${response.status}`)
const status = await tunnel.getJob(job) // poll this until completed or failed
// After completion, consume windows incrementally to avoid a large allocation.
for await (const bytes of tunnel.downloadJob(job)) await writeToOutput(bytes)
// Explicit cleanup/cancellation when desired:
await tunnel.deleteJob(job)
```

`listJobs(roomId, family)` aggregates jobs only from providers with known pins;
`downloadJob(handle, options?: OaiDownloadJobOptions)` yields byte windows
as an async iterator. Optional `variant` selects video/music content; for 3D,
`totalBytes` can be supplied or is read from the pinned job's `data[0].bytes`.
Windows are at most 8 MiB, with bounded read-only retries; the normal per-transfer
18 MiB cap is not a total artifact-size guarantee. The caller owns polling,
file storage, total download size policy and explicit job deletion. Aborting
a local request does not delete a job. `getJob`, `listJobs`, `deleteJob`,
and `downloadJob` accept an optional signal; `downloadJob` also accepts
`onContentType` for the returned MIME type.

For a single buffered music/video result, `requestMusic(roomId, body, options?)`,
`requestVideo(...)` and `requestMedia(roomId, 'music' | 'videos', body, options?)`
perform creation, pinned status polling and ranged download in one call.
`OaiMediaRequestOptions` supports `signal`, `providerId`, `strictModel` (default
true), `pollIntervalMs` (5 s), `maxBytes` (2 GiB), `timeoutMs` (3 h), `variant`
and `onProgress`. `OaiMediaProgress` includes the pinned `job`, `stage`
(`polling`, `downloading`, `completed`), status object, optional progress number
and `bytesReceived`. `OaiMediaResult` contains `job`, `providerId`, `status`,
`body: Uint8Array` and `contentType`. This convenience API accumulates data
in memory; prefer `downloadJob` for large artifacts. Creation is not retried,
and neither success nor local abort automatically deletes the upstream job.
Capture its handle from the progress callback for explicit cleanup with a
fresh signal if needed.

```ts
const music = await tunnel.requestMusic(roomId, { model: 'music-model', prompt: 'piano' }, {
  signal: controller.signal, maxBytes: 64 * 1024 * 1024,
  onProgress: ({ stage, progress, bytesReceived }) => showProgress(stage, progress, bytesReceived),
})
```

The shared Room interface exposes the same operations: `generateRoomImage`,
`requestRoomMusic`, `requestRoomVideo`, `requestRoomMedia`, `requestRoomBytes`,
`requestRoomStream`, `createRoomMediaJob`, `getRoomJob`, `listRoomJobs`,
`deleteRoomJob` and `downloadRoomJob`. A scope returned by `createRoomConsumers`
also exposes these operations directly (`generateImage`, `requestMusic`,
`requestVideo`, `requestMedia`, `requestBytes`, `requestStream`, etc.) so
requests and job pins stay within that scope.

For raw OpenAI SSE use `requestStream(roomId, init)` with POST JSON
`stream: true` on `/chat/completions`, `/responses` or `/completions`, returning
`OaiStreamResponse` with a `ReadableStream<Uint8Array>` instead of a buffer.
The tunnel negotiates with peers advertising the corresponding service; old
`oai`-only peers never receive the streaming marker. Non-SSE upstream replies
(including JSON HTTP errors) are returned as a stream of buffered bytes.

```ts
import { parseSse } from '@tik-choco/mistai'
const reply = await tunnel.requestStream(roomId, {
  path: '/chat/completions', body: JSON.stringify({ model, messages, stream: true }),
})
if (reply.contentType.startsWith('text/event-stream')) {
  for await (const event of parseSse(reply.body)) {
    if (event.data === '[DONE]') break
    handleEvent(JSON.parse(event.data))
  }
} else {
  const text = await new Response(reply.body).text()
  handleHttpReply(reply.status, text)
}
```

`parseSse()` handles UTF-8 and SSE framing across chunks; it does not interpret
OpenAI JSON or `[DONE]`. For custom providers `OaiUpstreamResolver(path, body,
context?)` receives parsed JSON (or a model-shaped object for multipart and
motion catalogs); return a configured `OaiUpstream` or null to decline a path.
Set `OaiUpstream.model` to the resolved upstream ID, especially for multipart
and motion paths. The optional `OaiResolveContext` includes the peer, policy,
model, MIME type and streaming flag. `OaiTunnelProviderOptions` supports
injected `fetch`, host `authorize(context)` and a shared `inferenceLimiter`.
Only provider-configured upstream credentials are sent upstream. For URL-only
image results requested as `b64_json`, the adapter permits its upstream origin
and explicitly configured `artifactOrigins` (external origins must be HTTPS).

Transport-independent helpers for custom integrations include
`resolveOaiEndpoint`, `extractOaiModel`, `oaiRequiredService`, `oaiRequestMaxBytes`,
`oaiDeadlineMs`, `routeOaiProviders`, `OaiJobPinStore`, `OaiJobBindingStore`,
`createOaiRequestChunks`, `createOaiResponseChunks`, `OaiChunkAssembler`,
`parseMultipart`, `buildMultipart`, `rewriteMultipartModel`, `legacyMultipartJson`,
`buildOaiContentPath`, `downloadOai3d`, `downloadOaiMedia`, `createOaiStreamReceiver`
and `encodeOaiStream`. Normal and streaming chunks have distinct encoding rules.

### Peer identity and grants

`NetworkOptions.peerAuth?: PeerAuthOptions`, `ConsumerClientOptions.peerAuth`
and `OaiTunnelClientOptions.peerAuth` enable mistl DID peer authentication and
encrypted peer sessions.
Pass the same `peerAuth` to `createRoomConsumers` for scoped consumers and
Room providers. The identity may be a `DidIdentity` from
the `/identity` subpath or an external `PeerIdentitySigner` (`did`, async
`sign(Uint8Array)` returning a raw Ed25519 signature). Without `peerAuth`, legacy
anonymous persistent/random node IDs still work. Resolve the DID-derived ID
before initializing the transport; explicit node IDs must agree with it.
`createSharedNodeScope` rejects an authenticated handle if its DID-derived ID
conflicts with the existing shared node. Use the same identity for all stacks.

```ts
import { Network, nodeIdForDid, type PeerAuthOptions } from '@tik-choco/mistai'
import { createDidIdentity } from '@tik-choco/mistai/identity'

// Load a persisted identity in production rather than creating one per join.
const identity = await createDidIdentity()
const peerAuth: PeerAuthOptions = { identity }
const network = new Network({ createNode, nodeId: await nodeIdForDid(identity.did), peerAuth })
await network.join(roomId)
```

`Network.id` can initially be empty for an authenticated network;
`await network.resolveId()` returns the derived identity.

A node ID in a message is only what the sender states. Use it as the reply
address, never to decide access. `onMessage(fromId, msg, sender)` passes the
proven sender: `sender` is an `AuthenticatedPeer` (`did`, `node`, `nodeIds`,
`room`) if the message arrived in a peer session, otherwise the bare node ID.
`isAuthenticatedPeer(sender)` tells them apart; objects you build yourself do not
pass. Hand `sender` on to the provider services and the authorizer:

```ts
const authorizer = new ProviderAuthorizer(network, () => ({ mode: 'allowlist', allow: [{ subject: did }] }), usageMeter)
const provider = new ProviderService(
  (to, msg) => network.send(to, msg), callLlm,
  { authorize: (_fromId, sender) => authorizer.authorize(sender) },
)
// In the network callbacks:
onMessage: (fromId, msg, sender) => void provider.handleMessage(fromId, msg, sender)
```

If `sender` is left out, every message counts as unauthenticated: open providers
keep working, and allowlists refuse everybody.

| `Network` member | Meaning |
|---|---|
| `sessionPeer(peerId)` | The `AuthenticatedPeer` of the current session with this node, if any |
| `verifiedDid(peerId)`, `verifiedNodeIds(peerId)` | DID and node IDs of that session |
| `helloDid(peerId)` | DID of the last signed hello. For display and discovery only |
| `usesSessions(peerId, purpose?)` | Whether this node uses sessions for the purpose (default `ai`). Plain messages that state it are then refused |
| `onPeerSecured(peerId)` | Callback: the first session came up. Discard what this node ID announced before and ask again |
| `onSendFailed(peerId, error)` | Callback: messages were given up because no session came up |

`onVerifiedChange` reports hellos, so it must not decide access either.

#### Grants

A [grant](identity.md#grants) is a signed permission for one purpose. `Network` presents the ones it holds to the peers that
need them, and keeps what its peers present.

| `peerAuth` option | Meaning |
|---|---|
| `grants` | Grants we hold |
| `trustedIssuers` | DIDs besides our own whose `guest` grants count |
| `isRevoked(grant)` | Refuses a grant, and what was passed on from it, on this node |
| `state(issuer)` | What the issuer's state records say, for example from mistseed's `StateStore` |
| `onGrantDelivered(grant)` | A peer issued a grant to us. Save it, and call `addGrant` to present it again next time |
| `onGrantPresented(peerId, grant)`, `onGrantsSent(peerId, grants)` | For display and discovery. The peer does not confirm what was sent |

**Without `state`, a grant that a trusted issuer revoked stays valid until it expires**, at most 14 days. Your own
grants can be withdrawn at once with `isRevoked`.

`addGrant`, `removeGrant`, `heldGrants` and `deliverGrant(peerId, grant)` manage grants. `presentedGrants(sender)` lists what a
peer presented, and `peerGrants(sender, { use, act, res })` returns what is valid for one request now. A result without a `guest`
link only tells who `person` is. Check that DID against your own rules.

A grant that a peer delivers unasked is held automatically only when it is a `guest` permission from its own issuer for
itself, or a renewal of one already held — presenting a grant ties this node to its issuer, so a `device` grant from a
stranger (which anyone can sign, naming this device as theirs) is reported through `onGrantDelivered` but not kept. Pass
such a grant to `addGrant` only once you have paired with that person.

`ProviderAuthorizer` checks AI requests in this order: deny rules, allow rules, grants for `ai`, then the mode.
`ProviderAuthorizationPolicy` takes `allow` / `deny` rules (`subject`, optional `expiresAt` in Unix ms), default `limits`
and `overrides` for single subjects.

- With a `device` grant, `allow` rules and `overrides` for the person also hold for the device. The person's devices then share
  one quota. An override for the device itself still holds.
- A `guest` grant admits its holder if the authority is this provider or one of `trustedIssuers`. Every `lim` in the chain is
  charged, besides the holder's own limits.
- A `deny` rule for anybody named in a presented grant refuses the peer.

A `subject` is a DID or node ID. `allow` rules, `overrides` and grants apply
only to an authenticated sender; there a node ID rule matches both the 64-bit and
the `k1` ID of the DID, and both share one usage quota. `deny` rules also apply to
the node ID an unauthenticated sender states. In `useNetworkProvider`, a custom
`authorize` receives `sender` as well.
`RoomProviderService` and `useNetworkProvider` accept `authorizationPolicy`
and an optional host-owned `ProviderUsageMeter`. The meter is in-memory and
reserves request counts and records output characters when the host supplies
them; peer and grant limits are independent, with UTC day/month/total
periods. This is not a durable usage ledger or an escrow implementation;
applications with custom providers must apply authorization and metering
at admission.
Legacy peers can still exchange AI messages where the provider's policy allows
anonymous access. See the
[peer-auth wire format](protocol.md#did-peer-authentication-and-grants).

#### Sessions for chat and profiles

An app can use the same sessions for its own messages. Name what it handles in `peerAuth.purposes` (default `ai` and
`capability`). All stacks on a shared node share their sessions, and the hello announces the purposes of all of them.

```ts
const network = new Network({
  createNode,
  peerAuth: { identity, purposes: ['chat', 'profile', 'capability'] },
  callbacks: {
    onSession: (purpose, peer) => { /* peer.did is proven for this purpose */ },
    onSessionMessage: (purpose, peer, data) => { /* data: Uint8Array */ },
  },
})
await network.join(roomId)
await network.sendInSession(peerId, 'chat', new TextEncoder().encode('hi'))
```

| Member | Meaning |
|---|---|
| `openSession(peerId, purpose)` | Resolves to the `AuthenticatedPeer`. Rejects after 9 seconds if the peer does not answer; treat it as unverified |
| `sendInSession(peerId, purpose, data)` | Sends only in a session, never in plain text |
| `peerSessions(peerId)` | `{ did(purpose) }`, which fits the `sessions` argument of `createPeer` in `@tik-choco/mistseed/auth` |

A session proves the DID for its own purpose only, so do not act on a `chat` message as if it came in `profile`. Drop
plain messages of a purpose from a node when `usesSessions(node, purpose)` is true. In `capability` sessions `Network` handles
the grants; `onSessionMessage` gets every message, so that a library that keeps state records can read the rest.

##### `roomSessions()` for `@tik-choco/mistseed/auth`

`network.roomSessions()` returns the sessions of the current room (or the next one, if you call it before `join`) in the
shape `createAuthRoom` of `@tik-choco/mistseed/auth` takes as its `sessions`. It is bound to one room: it keeps working
if the `Network` leaves and rejoins the same room, but reports nothing for a different one. Needs `peerAuth`.

```ts
const sessions = network.roomSessions()
createAuthRoom({ room, self: identity.did, sessions, state, allow, trustedRoots })
await network.join(room)
```

| Member | Meaning |
|---|---|
| `subscribe(listener)` | `joined`, `left`, `established(session)`, `message(session, data)`. A new listener is told who is here and which sessions exist right now; what peers sent earlier is lost |
| `did(node, purpose)` | The DID proven in the current session with `node` for exactly `purpose` |
| `open(node, purpose)` | Sets a session up unless there is one; rejects when the peer does not answer |
| `send(node, purpose, data)` | Sends in the session, never in plain text; failures go to `peerAuth.onError` |

`joined` fires for a peer whose hello announces a purpose this stack uses, and when a session comes up. A `RoomSession`
is `{ node, purpose, did }`; `ai` goes to `callbacks.onMessage` instead of `message`.

### Errors and compatibility

`MistaiError.fromRemote(message, code?, details?)` maps wire codes while retaining
`remoteCode` and the legacy `details.code`. Known wire codes map to uppercase
`MistaiErrorCode` values: `UNSUPPORTED_SERVICE`, `MODEL_NOT_SHARED`, `FORBIDDEN`,
`USAGE_LIMIT_EXCEEDED`, `UNSUPPORTED_PATH`, `REQUEST_REJECTED`, `REQUEST_TOO_LARGE`.
Missing or unrecognized codes remain `REMOTE_ERROR` with the original message.
`remoteErrorScope` distinguishes provider, request, authorization and unknown
errors; `isAuthorizationError` and `isFailoverEligible` help application policy.
An OAI discovery failure for a missing advertised model uses `OaiModelNotFoundError`
(`code: 'MODEL_NOT_FOUND'`), distinct from a remote `MODEL_NOT_SHARED` rejection.
Non-success HTTP status in `request`, `requestBytes` or `requestStream` is a
response, not necessarily a rejected promise: check `status` and `contentType`.
Local validation, transport and `oai_error` failures can reject. Never blindly
retry requests on denial/usage limits or unsupported paths.

## Shared configuration

Types: `LlmProviderV1`, `ModelRefV1`, `SharedLlmConfigV1`, `VoiceConfigV1`,
`ResolvedLlmTargetV1`. Providers add optional `enabled`, `models`,
`modelsFetchedAt`, `modelInfo`; config adds optional `defaultModel`. Legacy presets/default
preset/network data remain available for migration and survive saves unchanged.

- Storage: `LLM_CONFIG_KEY`, `LLM_CONFIG_VERSION`, `emptyLlmConfig`,
  `loadLlmConfig`, `saveLlmConfig`, `subscribeLlmConfig` (same-tab and cross-tab).
- CRUD: `createProvider`, `createRoomProvider(config, { roomId, label? })` returning
  `{ id, existed }`, `patchProvider`, `deleteProvider`, `setDefaultModel`,
  `setVoiceConfig` (preserves independently configured speed).
- Resolution: `isModelRef`, `resolveModel`, `resolveModelExact`, `resolveVoice`.
- Room conventions: `providerKind`, `isNetworkProviderBaseUrl`,
  `networkProviderBaseUrl`, `roomIdFromBaseUrl`, `NETWORK_VOICE_AUTO_MODEL`,
  `networkVoiceModelParam`, `NETWORK_PROVIDER_URL_PREFIX`, `normalizeBaseUrl`.
- Migration: `migrateSharedLlmConfig(config)` returning `{ changed }`,
  `presetIdToRef(config, presetId)`. Neither persists automatically.

Preset CRUD/resolution and mirror-sync helpers are removed.

Injectable storage (import from `@tik-choco/mistai/llm-config`):

```ts
interface LlmConfigStore {
  get(): SharedLlmConfigV1 | null
  set(config: SharedLlmConfigV1): void | Promise<void>
  subscribe?(cb: () => void): () => void
}

const localStorageLlmConfigStore: LlmConfigStore
function createMemoryLlmConfigStore(
  initial?: SharedLlmConfigV1 | null,
): LlmConfigStore
```

The default store wraps the legacy load/save/subscribe functions, retaining
validation, timestamping and same-/cross-tab notifications. The memory store
does not persist to browser storage and timestamps and notifies on writes.
For an asynchronous backing store (e.g. Chrome extension storage), hydrate a
synchronous in-memory snapshot before rendering. In `set`, update that snapshot
before starting asynchronous persistence, stamp `updatedAt` if needed, and notify
subscribers; also update the snapshot and notify them on external changes.
Library writers clone snapshots before editing them.

## DOM (`@tik-choco/mistai/dom`)

Use `mountLlmSettings` to render the same settings UI from a non-Preact app.
Import the stylesheet separately:

```ts
import { mountLlmSettings, type LlmLocalSettings } from '@tik-choco/mistai/dom'
import '@tik-choco/mistai/ui.css'

let local: LlmLocalSettings = { tasks: {}, roomProvide: {}, recentModels: [] }
const settings = mountLlmSettings(document.getElementById('settings')!, {
  tasks: [{ id: 'summary', label: 'Summarize', reasoning: true }],
  localSettings: { get: () => local, set: next => { local = next } },
  headerSection(container) {
    const label = document.createElement('strong')
    label.textContent = 'App settings'
    container.append(label)
  },
})

settings.update({ locale: 'ja', tabs: ['connection', 'tasks'] })
// When removing the settings UI:
settings.unmount()
```

Pass a dedicated, empty host element. `update(patch)` shallow-merges props and
re-renders without remounting; pass `undefined` to clear an optional prop.
`initialTab` selects the tab on mount, while `tabs` controls visibility and
order. `unmount()` releases the UI and its subscriptions; repeated calls and
updates after unmount are no-ops. To show a dismissible modal, pass an
`onClose` callback that unmounts it or asks the host to close it.

`DomLlmSettingsProps` has the same non-slot props as `LlmSettingsProps`,
including controlled `config` / `onConfigChange`, `configStore`, fetchers
and adapters. Its slot props use DOM callbacks instead of Preact nodes:

```ts
type DomSlot<C = void> = (container: HTMLElement, ctx: C) => void | (() => void)

// DomLlmSettingsProps slot fields
headerSection?: DomSlot
extraSections?: DomSlot<{ tab: LlmSettingsTab }>
sharingPanel?: DomSlot<LlmSettingsSharingContext> // { config: SharedLlmConfigV1 }
```

Each slot receives its own div, with an undefined context for the header.
The extra slot receives the currently selected tab; the sharing slot replaces
the default Sharing content and is only mounted while Sharing is selected.
Return an optional cleanup callback for listeners, timers or another UI
framework's root. When the callback identity or its context changes, the
previous cleanup runs, the container's children are cleared, and the slot
is called again. Cleanup also runs when the slot is removed or unmounted.

### React example

Mount once per host lifecycle using `useEffect`, then update props on changes:

```tsx
import { useEffect, useRef } from 'react'
import {
  mountLlmSettings, type DomLlmSettingsHandle, type LlmSettingsLocalAdapter,
} from '@tik-choco/mistai/dom'
import '@tik-choco/mistai/ui.css'

function Settings({ localSettings, title }: {
  localSettings: LlmSettingsLocalAdapter
  title: string
}) {
  const host = useRef<HTMLDivElement>(null)
  const handle = useRef<DomLlmSettingsHandle | null>(null)

  useEffect(() => {
    const instance = mountLlmSettings(host.current!, { tasks: [], localSettings })
    handle.current = instance
    return () => {
      instance.unmount()
      handle.current = null
    }
  }, [localSettings])

  useEffect(() => {
    handle.current?.update({ title })
  }, [title, localSettings])

  return <div ref={host} />
}
```

The DOM entry point bundles Preact internally, so the host does not need to
install Preact. Do not mix it with `@tik-choco/mistai/preact` on the same
screen: doing so loads two copies of Preact. Preact apps should use
`@tik-choco/mistai/preact` instead. The DOM bundle shares the core modules
with the root entry point, including catalog state and room consumers.

## Preact

`LlmSettings` has Connections / Tasks / Sharing tabs and accepts app-defined
`tasks`, a `localSettings` get/set/subscribe adapter, optional `voice` and `mic`
adapters, `locale`, message overrides, `headerSection`, `extraSections`,
`onClose`, `initialTab`, `title`, `className`, and optional controlled
`config`/`onConfigChange`. Adapter types are listed in [exports.md](exports.md).

Additional optional `LlmSettingsProps`:

```ts
configStore?: LlmConfigStore
fetchModels?: ModelListFetcher
fetchVoices?: VoiceListFetcher
autoFetch?: boolean // inherited from the environment; default true
tabs?: LlmSettingsTab[]
sharingPanel?: ComponentChildren | ((ctx: LlmSettingsSharingContext) => ComponentChildren)

type LlmSettingsTab = 'connection' | 'tasks' | 'sharing'
interface LlmSettingsSharingContext { config: SharedLlmConfigV1 }
```

`tabs` specifies which tabs to show and in which order. Omitted, empty,
duplicate or invalid lists use the default Connections / Tasks / Sharing.
If the initial or currently selected tab is not visible, the first visible
tab is selected. With only one tab the tab bar is omitted.
`sharingPanel` replaces the default Sharing content with a node or a
callback receiving the current shared config. Hiding the Sharing tab does
not start or stop model provision: models are provided only when the app
uses `useRoomProviders` / `RoomProviderService`.

Both the Settings and HTTP / Room popup tab bars use automatic keyboard
activation: Left / Right arrows move focus and selection, wrapping at
either end; Home / End select and focus the first / last tab. Only the
selected tab is in the Tab key order, and each tab is linked to its panel
by `aria-controls` / `aria-labelledby`.

When `config` is passed without `configStore`, Settings and its children use
a controlled-store adapter, without accessing localStorage. Both
migration (only when changed) and catalog-cache writes go through
`onConfigChange`; input props are never mutated. Provide the updated config
back on subsequent renders. If both `configStore` and `config` are supplied,
the explicit store is authoritative.
Room discovery also uses the scoped catalog; when the host Room consumers
have a different store, a private discovery scope prevents them from writing
the Settings snapshots to localStorage. Independently running host Room
consumers retain their own configured storage and lifecycle.

`LlmEnvironmentProvider` (from `@tik-choco/mistai/preact`) scopes configuration
and discovery for Settings, the hooks and standalone model pickers:

```ts
interface LlmEnvironment {
  store: LlmConfigStore
  catalog: ModelCatalog
  fetchVoices: VoiceListFetcher
  autoFetch: boolean
}
interface LlmEnvironmentProviderProps extends Partial<LlmEnvironment> {
  fetchModels?: ModelListFetcher
  value?: Partial<LlmEnvironment>
  children?: ComponentChildren
}
```

Unspecified values inherit the enclosing environment; the default environment
uses localStorage, the default catalog, the OpenAI voice helper and automatic
discovery. A new store or model fetcher creates a matching catalog unless one
is explicitly supplied. If specifying both a store and catalog, use the same
store for both. Settings props override its environment (including the
controlled-store adapter).

Set `autoFetch={false}` to suppress model/voice discovery on mounting Settings
or Sharing, opening pickers, and provider additions/URL/API-key edits. Manual
per-provider model refresh and HTTP TTS voice refresh buttons become available.
On click, each injected HTTP fetcher is called synchronously before any await
or timer, so a host may request extension permissions in that user gesture.
For example, using an app-defined `requestHostPermission(baseUrl)`:

```tsx
<LlmSettings
  tasks={tasks}
  localSettings={localSettings}
  configStore={store}
  autoFetch={false}
  fetchModels={async (provider, { signal }) => {
    if (!await requestHostPermission(provider.baseUrl)) throw new Error('Permission denied')
    return fetchModels(provider, (url, init) => fetch(url, { ...init, signal }))
  }}
  fetchVoices={async (provider, { signal }) => {
    if (!await requestHostPermission(provider.baseUrl)) throw new Error('Permission denied')
    return fetchVoices(provider.baseUrl, provider.apiKey, (url, init) => fetch(url, { ...init, signal }))
  }}
/>
```

This flag controls settings/picker catalog discovery, not independently
started Room participation, voice advertisements or chat/audio requests.
Hosts should manage the permission/consent policy for those operations
separately (including using `RoomProviderOptions.fetchVoices` if applicable).

`LLM_SETTINGS_MESSAGES` has en/ja/zh-CN/zh-TW catalogs. Theme through
`--mistai-*` CSS variables; portal surfaces retain the parent theme.

- `useLlmConfig(store?: LlmConfigStore)` returns `{ config, save(mutate) }`,
  uses the explicit store or environment store, migrates on mount/store
  changes, and subscribes to changes if the store supports subscriptions.
  It caches its snapshot across renders and refreshes it on store
  notifications, its own writes and store changes; unchanged values
  retain their reference.
- `useModelCatalog()` returns providers and catalog functions, subscribed to
  cache/status changes. Lists decide when to revalidate; the hook does not poll.
- `useRoomProviders(options)` reconciles all providing rooms and the consumer
  join policy. Supply `taskRefs` and `settingsOpen` along with provider options.
- Pickers: `ModelPicker`, `TwoPaneModelPicker`, `ReasoningPicker`, `ChoicePicker`.
  Chat model pickers omit explicitly non-chat kinds and show a metered badge;
  sharing checklists can still include non-chat models. Unknown/missing metadata
  remains compatible with legacy providers.
- Matching/voice helpers: `matchesModelQuery`, `sameModel`, `modelKey`,
  `shouldShowTtsVoiceRow`, `resolveTtsVoiceOptions`, `buildTtsVoiceOptionValues`.

Existing `useConsumerStatus`, `useConsumerConnection`, generic
`useNetworkProvider`, capability-routing helpers and status/log components
remain available. Preset-era settings panels/adapters are removed.
`UseNetworkProviderOptions` also accepts `advertisedModelInfo` (limited to
advertised models), `peerAuth`, `authorizationPolicy`, `usageMeter` and
`inferenceLimiter` for custom providers.

## mistl Service API v1

Import `ServiceApiClient`, `ServiceApiError` and the wire types from
`@tik-choco/mistai/service-api`. This is the dashboard listener's HTTP
management API, separate from the OpenAI-compatible API and P2P services.
Use manage tokens **only on the server; never expose them to browsers**.
Usage-scoped tokens can read info, usage and usage events. Use loopback,
TLS or a suitably configured tunnel to protect bearer credentials; the
Service API has no browser CORS or cookie authentication.

```ts
import { ServiceApiClient, ServiceApiError } from "@tik-choco/mistai/service-api"

const client = new ServiceApiClient({
  baseUrl: "http://127.0.0.1:8080", // or .../service/v1
  token: manageToken, // retrieved from the backend's secret store
})

const info = await client.getInfo()
const { token, info: consumer } = await client.createToken({
  name: "customer",
  models: ["example-model"],
  limits: { period: "month", max_requests: 1000 },
  ttl_secs: 2592000,
})
```

The constructor also accepts `fetch?: typeof fetch` for injection.
The base URL is normalized to end in `/service/v1`; query strings and
fragments (including dashboard login query tokens) are not forwarded.
The client sends scoped Bearer authentication and throws `ServiceApiError`
with `status`, `code` and `message` for unsuccessful HTTP responses.

| Method | HTTP endpoint |
| --- | --- |
| `getInfo()` | GET /info |
| `getUsage(service?)` | GET /usage |
| `getUsageEvents({ after?, limit? })` | GET /usage/events |
| `iterateUsageEvents({ after?, limit? })` | Paginated GET /usage/events |
| `listGrants(service?)` | GET /grants |
| `putGrant(service, subject, body)` | PUT /grants/{service}/{subject} |
| `deleteGrant(service, subject)` | DELETE /grants/{service}/{subject} |
| `listTokens()` | GET /tokens |
| `createToken(body)` | POST /tokens |
| `updateToken(id, patch)` | PATCH /tokens/{id} |
| `deleteToken(id)` | DELETE /tokens/{id} (revoke, not erase) |
| `listCapabilities()` | GET /caps |
| `issueCapability(body)` | POST /caps |
| `revokeCapability(id)` | DELETE /caps/{id} |

Services are `ai` or `escrow`. Response types retain mistl's snake_case
fields and RFC3339 date strings; the times in grants are Unix
milliseconds. Integer counters and cursors use JS safe integers, not
the full Rust u64 range; unsafe integers are rejected rather than rounded.
JSON bodies are limited to 64 KiB (UTF-8), and TTLs are mutually exclusive
with `expires_at` (60 seconds to 10 years; `/caps` at most 14 days, `tunnel` 24 hours).
Token creation returns the secret only once; the token management endpoints
are restricted to infer-only credentials.
Grant subjects may be a DID or node ID; path segments are percent-encoded
by the client. Usage-event cursors default to `after: 0` and `limit: 100`
(1–1000). `/caps` manages [grants](identity.md#grants); issuing one requires `aud`, `service`, `actions`;
resource defaults to `*`, validity defaults to seven days on the server.
HTTP errors include 400 `invalid_request`, 401 `unauthorized`,
403 `scope_required`, 404 `not_found`, 405 `method_not_allowed`,
411 `length_required`, 413 `payload_too_large`, 415 `unsupported_media_type`
and 500 `internal_error`. If the response lacks a structured error, the
client uses `http_error`. Transport errors may reject independently.

For usage ingestion, the async iterator yields whole `UsageEventsPage` objects
until and including the empty terminal page. It advances using the response's
`next` cursor and exposes `oldest` and `gap` on every page. The host should
persist/deduplicate by provider node ID and sequence, and commit `next` only
after processing that page. A gap signals missing retained events; reconcile
it separately. The client does not store cursors or poll continuously.

```ts
for await (const page of client.iterateUsageEvents({ after: savedCursor, limit: 100 })) {
  if (page.gap) await reportGap(info.node_id, page.oldest)
  await persistPage(info.node_id, page.events, page.next)
}
```

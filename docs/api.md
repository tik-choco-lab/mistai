# API reference (0.9.1)

The [complete exported value/type list](exports.md) is generated from the public
TypeScript entry points. See [README](../README.md) for usage and migration notes.

| Import | Contents |
| --- | --- |
| `@tik-choco/mistai` | Protocol, services, HTTP client, model catalog, room consumers/provider, shared node |
| `@tik-choco/mistai/preact` | Settings, pickers, room/config/catalog hooks, status and log components |
| `@tik-choco/mistai/dom` | Imperative settings UI for DOM, React, Vue and other non-Preact hosts |
| `@tik-choco/mistai/llm-config` | Shared v1 configuration, injectable storage, resolution, CRUD and migration |
| `@tik-choco/mistai/identity` | DID keys, delegation chains, storage and pairing |
| `@tik-choco/mistai/ui.css` | Settings and status styles, theme/motion tokens |

## Core

Existing protocol (`encode` / `decode`), consumer/provider services,
`ConsumerClient`, `Network`, voice services, OpenAI client and tunnel remain
available. `streamChatCompletion(config, messages, onDelta?, fetchFn?)` sends
`reasoning_effort` when configured, including explicit `none`; it never sends
temperature. `fetchModels` and `fetchVoices` discover HTTP catalogs.

New model catalog:

- `refreshProviderModels(configOrId, { force? })`: accepts a provider, provider ID
  or shared config. Reads/persists against shared storage; callers save connection
  changes before fetching. One request per provider, successful-fetch throttle
  of 10 seconds, disabled-provider exclusion and superseded-connection guards.
- `revalidateProviderModels()`, `modelFetchStatus(idOrProvider)`,
  `subscribeModelFetchStatus(cb)`, `cacheRoomModels(roomId, models)`.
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
  cacheRoomModels(room: string, models: string[]): void
}
```

The existing top-level catalog functions delegate to `defaultModelCatalog`
backed by `localStorageLlmConfigStore`. HTTP discovery passes a normalized
provider and a 15-second abort signal to the injected fetcher. Identical
in-flight requests are deduplicated; obsolete connection results are discarded.
An injected fetcher starts synchronously, and a new connection supersedes an
old in-flight fetch rather than waiting for it. Room discovery still uses the
Room consumer rather than the HTTP fetcher.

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
  `{ model?: string; reasoningEffort?: string; onDelta?: (delta: string, full: string) => void }`.
  Sends `llm_request`; invokes `onDelta` with each fragment and accumulated text,
  then resolves with the full reply. The scoped method has the same API.
  Legacy positional `(roomId, messages, model?, onDelta?)` calls still work.
- `requestRoomTts(roomId, { text, model?, voice?, lang? })`.
- `requestRoomStt(roomId, { audio, model?, fileName? })`.
- `requestRoomOpenAi(roomId, { path, method?, contentType?, body? })`.

**Routing rule: room chat -> `llm_request` (streaming); oai tunnel only for
vision/OCR image content parts, `/models`, `/embeddings`.** Use the chat helper
with the task's effort rather than tunneling text chat to preserve effort.

`ConsumerClient.requestChat(roomId, messages, { model?, reasoningEffort?, onDelta? })`
and `ConsumerService.request(providerId, messages, { model?, reasoningEffort?, onDelta?, timeoutMs? })`
send optional `llm_request.reasoning_effort`. Wire v1 is unchanged. Known values
are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; all strings,
including unknown future values, pass through unchanged. Invalid non-string
wire values drop only the optional field. A present value overrides the provider
default; an omitted value uses the default. Old providers ignore the field and
keep streaming, but cannot apply the requested effort.

```ts
const answer = await requestRoomChat(roomId, messages, {
  model: task.ref.model,
  reasoningEffort: task.reasoningEffort,
  onDelta: (delta, full) => updateReply(full),
})
```

Voice requests use `TtsRequestParams` (`text`, optional `model`, `voice`, `lang`,
`speed`, `responseFormat`). `requestRoomTts` defaults omitted speed from the
shared voice configuration; direct consumer services use only their caller's
hints. `SynthesizeFn(text, model, voice, lang, options?: TtsOptions)` receives
one trailing object with optional speed/format. Existing providers remain
assignable. Returned audio uses the provider's actual MIME type.

New provider:

- `RoomProviderService({ config, roomProvide, consumers?, reasoningEffort?,
  maxLogEntries?, fetchVoices? })`: `update(options)`, `subscribe(cb)`, `states`, `destroy()`.
  Request effort is forwarded upstream as `reasoning_effort`; its absence uses
  the service's current `reasoningEffort` default (including after `update`).
  `fetchVoices?: VoiceListFetcher` overrides HTTP discovery for Room voice
  advertisements. This is also available in `useRoomProviders(options)`.
  The callback type is `VoiceListFetcher = (provider: LlmProviderV1, options:
  { signal: AbortSignal }) => Promise<string[]>`. Discovery is aborted when
  the target changes or the providing Room stops; honor the supplied signal.
  The standalone OpenAI-compatible `fetchVoices(baseUrl, apiKey?, fetchFn?)`
  retains its existing signature.
- `ProviderService(send, callLlm, { reasoningEffort?, onRequestLog?, maxLogEntries? })`:
  invokes `LlmCallFn(messages, model, onDelta, reasoningEffort?)` with the request's
  effort or the configured default. Pass it into `streamChatCompletion`'s config
  to forward upstream. Existing three-argument callbacks still work; callbacks
  may retain their own default when the fourth argument is undefined.
- `resolveSharedTargets(config, refs)`: enabled HTTP refs only.
- `inboundTarget(config, shared, model?)`: raw-ID matching in list order; rejects
  named requests outside a nonempty shared list with `model_not_shared`. Empty
  model uses an enabled HTTP default, else first usable shared ref.
- `roomOaiUpstream(config, shared)`: `/chat/completions`, `/models`, `/embeddings`
  allowlist, same model rules, temperature removal and nonstreaming chat rewrite.

## Shared configuration

Types: `LlmProviderV1`, `ModelRefV1`, `SharedLlmConfigV1`, `VoiceConfigV1`,
`ResolvedLlmTargetV1`. Providers add optional `enabled`, `models`,
`modelsFetchedAt`; config adds optional `defaultModel`. Legacy presets/default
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
- Matching/voice helpers: `matchesModelQuery`, `sameModel`, `modelKey`,
  `shouldShowTtsVoiceRow`, `resolveTtsVoiceOptions`, `buildTtsVoiceOptionValues`.

Existing `useConsumerStatus`, `useConsumerConnection`, generic
`useNetworkProvider`, capability-routing helpers and status/log components
remain available. Preset-era settings panels/adapters are removed.

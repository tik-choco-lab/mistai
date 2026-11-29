// Ported from tc-translate/lib/providerModels.ts: SWR, dedupe and connection guards.
import { fetchModels } from './openai.js';
import { localStorageLlmConfigStore, normalizeBaseUrl, isNetworkProviderBaseUrl, roomIdFromBaseUrl, normalizeModelInfo, providerModelInfo, type LlmConfigStore, type LlmProviderV1, type ModelRefV1, type SharedLlmConfigV1 } from './llm-config.js';
import type { ModelInfo } from './protocol.js';
import { MistaiError } from './errors.js';
import { roomConsumer } from './rooms.js';

export type ModelFetchStatus = { phase: 'fetching' | 'ok' | 'error'; error?: string };
export type ModelListFetcher = (provider: LlmProviderV1, options: { signal: AbortSignal }) => Promise<string[]>;
export interface ModelCatalogOptions {
  store?: LlmConfigStore;
  fetchModels?: ModelListFetcher;
}
export interface ModelCatalog {
  readonly store: LlmConfigStore;
  readonly fetchModels?: ModelListFetcher;
  refresh(input: string | LlmProviderV1 | SharedLlmConfigV1, options?: { force?: boolean }): Promise<void>;
  revalidate(): Promise<void>;
  status(input: string | LlmProviderV1): ModelFetchStatus | undefined;
  subscribeStatus(cb: () => void): () => void;
  getModelInfo(ref: ModelRefV1): ModelInfo | undefined;
  getModelInfo(input: string | LlmProviderV1, model: string): ModelInfo | undefined;
  cacheRoomModels(room: string, models: string[], modelInfo?: Readonly<Record<string, ModelInfo>>): void;
}
/** A fresh announcement replaces metadata for its live models; offline models remain cached. */
function updateRoomModels(provider: LlmProviderV1, models: string[], modelInfo?: unknown): void {
  const live = new Set(models);
  const prior = Object.entries(provider.modelInfo ?? {}).filter(([model]) => !live.has(model));
  const info = normalizeModelInfo(modelInfo, models);
  provider.models = [...new Set([...models, ...(provider.models ?? [])])].sort((a, b) => a.localeCompare(b));
  const merged = normalizeModelInfo(Object.fromEntries([...prior, ...Object.entries(info ?? {})]), provider.models);
  if (merged) provider.modelInfo = merged;
  else delete provider.modelInfo;
}
const connectionKey = (p: LlmProviderV1) => JSON.stringify([p.baseUrl, p.apiKey, p.enabled !== false]);
const httpFetchModels: ModelListFetcher = (provider, { signal }) =>
  fetchModels(provider, (url, init) => fetch(url, { ...init, signal }));

export function createModelCatalog(options: ModelCatalogOptions = {}): ModelCatalog {
  const store = options.store ?? localStorageLlmConfigStore;
  const fetchList = options.fetchModels ?? httpFetchModels;
  const synchronous = !!options.fetchModels || store !== localStorageLlmConfigStore;
  const statuses = new Map<string, { connection: string; status: ModelFetchStatus }>();
  const inFlight = new Map<string, { connection: string; promise: Promise<void>; controller: AbortController }>();
  const listeners = new Set<() => void>();
  function status(input: string | LlmProviderV1): ModelFetchStatus | undefined {
    const provider = typeof input === 'string' ? store.get()?.providers.find(p => p.id === input) : input;
    if (!provider) return undefined;
    const entry = statuses.get(provider.id);
    return entry?.connection === connectionKey(provider) ? entry.status : undefined;
  }
  function subscribeStatus(cb: () => void): () => void { listeners.add(cb); return () => { listeners.delete(cb); }; }
  function setStatus(p: LlmProviderV1, status: ModelFetchStatus) { statuses.set(p.id, { connection: connectionKey(p), status }); listeners.forEach(cb => cb()); }
  function currentProvider(p: LlmProviderV1, config = store.get()) {
    const current = config?.providers.find(value => value.id === p.id);
    return current && current.enabled !== false && connectionKey(current) === connectionKey(p) ? current : undefined;
  }
  function getModelInfo(input: string | LlmProviderV1 | ModelRefV1, model?: string): ModelInfo | undefined {
    const ref = typeof input !== 'string' && 'providerId' in input ? input : undefined;
    const provider = typeof input === 'string' || ref
      ? store.get()?.providers.find(p => p.id === (ref?.providerId ?? input))
      : input as LlmProviderV1;
    const name = ref?.model ?? model;
    return provider && name !== undefined ? providerModelInfo(provider, name) : undefined;
  }
  function cacheRoomModels(room: string, models: string[], modelInfo?: Readonly<Record<string, ModelInfo>>): void {
    const snapshot = store.get();
    if (!snapshot) return;
    const config = structuredClone(snapshot);
    const providers = config.providers.filter(p => p.enabled !== false && isNetworkProviderBaseUrl(p.baseUrl) && roomIdFromBaseUrl(p.baseUrl) === room.trim());
    if (!providers.length) return;
    for (const provider of providers) {
      updateRoomModels(provider, models, modelInfo);
      provider.modelsFetchedAt = new Date().toISOString();
    }
    const publish = () => providers.forEach(provider => setStatus(provider, { phase: 'ok' }));
    try {
      const pending = store.set(config);
      if (pending) void pending.then(publish, error => console.warn('mistai: failed to cache room models', error));
      else publish();
    } catch (error) { console.warn('mistai: failed to cache room models', error); }
  }
  function refresh(input: string | LlmProviderV1 | SharedLlmConfigV1, refreshOptions: { force?: boolean } = {}): Promise<void> {
    if (typeof input !== 'string' && 'providers' in input) return Promise.all(input.providers.map(p => refresh(p, refreshOptions))).then(() => {});
    const found = typeof input === 'string' ? store.get()?.providers.find(p => p.id === input) : input;
    if (!found || found.enabled === false) return Promise.resolve();
    const provider = { ...found }, id = provider.id, connection = connectionKey(provider);
    const pending = inFlight.get(id);
    if (pending) {
      if (pending.connection === connection) return pending.promise;
      // Preserve legacy queuing; an injected fetch must instead start in the
      // current user gesture, even when an obsolete connection is in flight.
      if (!synchronous) return pending.promise.then(() => refresh(id, { force: true }));
      pending.controller.abort();
    }
    if (!pending && !refreshOptions.force && Date.now() - Date.parse(provider.modelsFetchedAt ?? '') < 10_000) return Promise.resolve();
    const controller = new AbortController();
    let finish!: () => void;
    const promise = new Promise<void>(resolve => { finish = resolve; });
    const entry = { connection, promise, controller };
    inFlight.set(id, entry);
    const isCurrent = () => inFlight.get(id) === entry && !controller.signal.aborted;
    const run = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        setStatus(provider, { phase: 'fetching' });
        let models: string[];
        let roomInfo: Readonly<Record<string, ModelInfo>> | undefined;
        const roomProvider = isNetworkProviderBaseUrl(provider.baseUrl);
        if (roomProvider) {
          const room = roomIdFromBaseUrl(provider.baseUrl);
          const client = roomConsumer(room, catalog);
          await client.connect(room);
          const status = client.status;
          if (status.phase === 'error') throw new Error(status.message);
          if (status.phase === 'idle') return;
          models = status.phase === 'connected' ? status.models ?? [] : [];
          roomInfo = status.phase === 'connected' ? status.modelInfo : undefined;
        } else {
          try {
            const signal = controller.signal;
            const aborted = new Promise<never>((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
            timer = setTimeout(() => controller.abort(new Error('Model list request timed out')), 15_000);
            // The host callback is invoked directly (before the first await).
            const request = fetchList({ ...provider, baseUrl: normalizeBaseUrl(provider.baseUrl) }, { signal });
            models = [...new Set(await Promise.race([request, aborted]))].sort((a, b) => a.localeCompare(b));
          } catch (error) {
            if (error instanceof MistaiError && error.code === 'MODEL_LIST_EMPTY') models = [];
            else throw error;
          }
        }
        clearTimeout(timer);
        if (!isCurrent()) return;
        const snapshot = store.get();
        if (!snapshot || !currentProvider(provider, snapshot)) return;
        const config = structuredClone(snapshot);
        const current = config.providers.find(p => p.id === id)!;
        if (roomProvider) updateRoomModels(current, models, roomInfo);
        else {
          current.models = models;
          const info = normalizeModelInfo(current.modelInfo, models);
          if (info) current.modelInfo = info;
          else delete current.modelInfo;
        }
        current.modelsFetchedAt = new Date().toISOString();
        await store.set(config);
        if (isCurrent() && currentProvider(provider)) setStatus(current, { phase: 'ok' });
      } catch (error) {
        if (inFlight.get(id) === entry && currentProvider(provider)) setStatus(provider, { phase: 'error', error: error instanceof Error ? error.message : String(error) });
      } finally {
        clearTimeout(timer);
        if (inFlight.get(id) === entry) inFlight.delete(id);
        finish();
      }
    };
    if (synchronous) void run();
    else void Promise.resolve().then(run);
    return promise;
  }
  function revalidate(): Promise<void> { return Promise.all((store.get()?.providers ?? []).map(p => refresh(p))).then(() => {}); }
  const catalog: ModelCatalog = { store, fetchModels: options.fetchModels, refresh, revalidate, status, subscribeStatus, getModelInfo, cacheRoomModels };
  return catalog;
}

export const defaultModelCatalog = createModelCatalog();
export function refreshProviderModels(input: string | LlmProviderV1 | SharedLlmConfigV1, options: { force?: boolean } = {}): Promise<void> { return defaultModelCatalog.refresh(input, options); }
export function revalidateProviderModels(): Promise<void> { return defaultModelCatalog.revalidate(); }
export function modelFetchStatus(input: string | LlmProviderV1): ModelFetchStatus | undefined { return defaultModelCatalog.status(input); }
export function subscribeModelFetchStatus(cb: () => void): () => void { return defaultModelCatalog.subscribeStatus(cb); }
export function cacheRoomModels(room: string, models: string[], modelInfo?: Readonly<Record<string, ModelInfo>>): void { defaultModelCatalog.cacheRoomModels(room, models, modelInfo); }

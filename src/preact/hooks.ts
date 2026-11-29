import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { emptyLlmConfig, migrateSharedLlmConfig, type LlmConfigStore, type SharedLlmConfigV1 } from '../llm-config.js';
import { stableStringify } from '../identity/stableStringify.js';
import { useLlmEnvironment } from './environment.js';
import { roomConsumer } from '../rooms.js';
import type { ConsumerStatus } from '../client.js';
export function useLlmConfig(store?: LlmConfigStore) {
  const environment = useLlmEnvironment();
  const source = store ?? environment.store;
  const [, update] = useState(0);
  type Snapshot = { source: LlmConfigStore; config: SharedLlmConfigV1; fallback?: SharedLlmConfigV1 };
  const cached = useRef<Snapshot>();
  if (cached.current?.source !== source) cached.current = { source, config: source.get() ?? emptyLlmConfig() };
  const snapshot = cached.current;
  function refresh() {
    // An asynchronous write to an old store must not replace the new snapshot.
    if (cached.current !== snapshot) return;
    const next = source.get() ?? snapshot.fallback ?? emptyLlmConfig();
    // localStorage parses a new object even for an unchanged value. Compare
    // only on store events, never during ordinary renders.
    if (next === snapshot.config || stableStringify(next) === stableStringify(snapshot.config)) return;
    snapshot.config = next;
    update(n => n + 1);
  }
  function persist(value: SharedLlmConfigV1) {
    // Keep edits usable when the default storage is unavailable (as before).
    snapshot.fallback = value;
    try {
      const pending = source.set(value);
      if (pending) void pending.then(refresh, error => console.warn('mistai: failed to persist config', error));
    } catch (error) { console.warn('mistai: failed to persist config', error); }
    refresh();
  }
  useLayoutEffect(() => {
    const stop = source.subscribe?.(() => { snapshot.fallback = undefined; refresh(); });
    // Close the gap between the initial read and subscription.
    refresh();
    const value = structuredClone(snapshot.config);
    if (migrateSharedLlmConfig(value).changed) persist(value);
    return () => { stop?.(); if (cached.current === snapshot) cached.current = undefined; };
  }, [source]);
  const save = (mutate: (value: SharedLlmConfigV1) => void) => {
    const value = structuredClone(snapshot.config); mutate(value); persist(value);
  };
  return { config: snapshot.config, save };
}
export function useModelFetchStatus() {
  const { catalog } = useLlmEnvironment();
  const [, update] = useState(0);
  useEffect(() => catalog.subscribeStatus(() => update(n => n + 1)), [catalog]);
}
export function useModelCatalog() {
  const { catalog } = useLlmEnvironment();
  const { config } = useLlmConfig(); useModelFetchStatus();
  return { providers: config.providers, getModelInfo: catalog.getModelInfo, modelFetchStatus: catalog.status, refreshProviderModels: catalog.refresh, revalidateProviderModels: catalog.revalidate };
}
export function useNetworkConsumerStatusWithTimestamp(room: string) {
  const { catalog } = useLlmEnvironment();
  const [value, setValue] = useState<{ status: ConsumerStatus; updatedAt: number }>(() => ({ status: room ? roomConsumer(room, catalog).status : { phase: 'idle' }, updatedAt: 0 }));
  useEffect(() => {
    if (!room) { setValue({ status: { phase: 'idle' }, updatedAt: 0 }); return; }
    const client = roomConsumer(room, catalog); setValue({ status: client.status, updatedAt: Date.now() });
    return client.onStatusChange(status => setValue({ status, updatedAt: Date.now() }));
  }, [room, catalog]);
  return value;
}

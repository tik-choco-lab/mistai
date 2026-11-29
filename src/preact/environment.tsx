import { createContext, type ComponentChildren } from 'preact';
import { useContext, useEffect, useMemo, useRef } from 'preact/hooks';
import { localStorageLlmConfigStore, type LlmConfigStore } from '../llm-config.js';
import { createModelCatalog, defaultModelCatalog, type ModelCatalog, type ModelListFetcher } from '../model-catalog.js';
import { defaultVoiceListFetcher } from '../voice-list.js';
import type { VoiceListFetcher } from '../room-provider.js';
import { releaseRoomConsumersForCatalog } from '../rooms.js';

export interface LlmEnvironment {
  store: LlmConfigStore;
  catalog: ModelCatalog;
  fetchVoices: VoiceListFetcher;
  autoFetch: boolean;
}

const LlmEnvironmentContext = createContext<LlmEnvironment>({
  store: localStorageLlmConfigStore,
  catalog: defaultModelCatalog,
  fetchVoices: defaultVoiceListFetcher,
  autoFetch: true,
});

export function useLlmEnvironment(): LlmEnvironment {
  return useContext(LlmEnvironmentContext);
}

export interface LlmEnvironmentProviderProps extends Partial<LlmEnvironment> {
  children?: ComponentChildren;
  fetchModels?: ModelListFetcher;
  value?: Partial<LlmEnvironment>;
}

/** Inherit unspecified options; a new store or fetcher gets its own catalog. */
export function LlmEnvironmentProvider(props: LlmEnvironmentProviderProps) {
  const parent = useLlmEnvironment();
  const suppliedCatalog = props.catalog ?? props.value?.catalog;
  const store = props.store ?? props.value?.store ?? suppliedCatalog?.store ?? parent.store;
  // Host callbacks are often inline props. Keep the catalog (and in-flight
  // deduplication) stable across such renders while calling the latest callback.
  const fetcher = props.fetchModels ?? parent.catalog.fetchModels;
  const fetcherRef = useRef(fetcher); fetcherRef.current = fetcher;
  const injected = fetcher !== undefined, inheritCatalog = store === parent.store && !props.fetchModels;
  const modelFetcher = useMemo<ModelListFetcher | undefined>(() => injected ? (provider, options) => fetcherRef.current!(provider, options) : undefined, [injected]);
  const catalog = useMemo(() => suppliedCatalog ?? (inheritCatalog
    ? parent.catalog : createModelCatalog({ store, fetchModels: modelFetcher })), [suppliedCatalog, inheritCatalog, store, parent.catalog, modelFetcher]);
  useEffect(() => {
    if (!suppliedCatalog && !inheritCatalog) return () => releaseRoomConsumersForCatalog(catalog);
  }, [catalog, suppliedCatalog, inheritCatalog]);
  const voiceRef = useRef(props.fetchVoices ?? props.value?.fetchVoices ?? parent.fetchVoices);
  voiceRef.current = props.fetchVoices ?? props.value?.fetchVoices ?? parent.fetchVoices;
  const voiceFetcher = useMemo<VoiceListFetcher>(() => (provider, options) => voiceRef.current(provider, options), []);
  const environment = {
    store, catalog,
    fetchVoices: voiceFetcher,
    autoFetch: props.autoFetch ?? props.value?.autoFetch ?? parent.autoFetch,
  };
  return <LlmEnvironmentContext.Provider value={environment}>{props.children}</LlmEnvironmentContext.Provider>;
}

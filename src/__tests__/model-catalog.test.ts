import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { emptyLlmConfig, createProvider, patchProvider, createRoomProvider, saveLlmConfig, loadLlmConfig, createMemoryLlmConfigStore } from '../llm-config.js';
import { refreshProviderModels, revalidateProviderModels, modelFetchStatus, subscribeModelFetchStatus, cacheRoomModels, createModelCatalog } from '../model-catalog.js';
beforeEach(()=>{const values=new Map<string,string>();vi.stubGlobal('localStorage',{getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>values.set(k,v)});});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});
function provider(){const config=emptyLlmConfig(),id=createProvider(config,'Endpoint');patchProvider(config,id,{baseUrl:'https://example.test',models:['cache']});saveLlmConfig(config);return id;}
it('dedupes concurrent requests, throttles success for 10 seconds, and force bypasses throttle',async()=>{
  vi.useFakeTimers();const id=provider();let release!:(r:Response)=>void;const fetch=vi.fn(()=>new Promise<Response>(resolve=>{release=resolve;}));vi.stubGlobal('fetch',fetch);const cb=vi.fn(),stop=subscribeModelFetchStatus(cb);
  const a=refreshProviderModels(id),b=refreshProviderModels(id);expect(a).toBe(b);await Promise.resolve();expect(fetch).toHaveBeenCalledTimes(1);expect(modelFetchStatus(id)?.phase).toBe('fetching');release(new Response(JSON.stringify({data:[{id:'raw'},{id:'raw'}]})));await a;expect(loadLlmConfig()?.providers[0].models).toEqual(['raw']);expect(modelFetchStatus(id)?.phase).toBe('ok');await refreshProviderModels(id);expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockImplementation(async()=>new Response(JSON.stringify({data:[{id:'next'}]})));await refreshProviderModels(id,{force:true});expect(fetch).toHaveBeenCalledTimes(2);vi.advanceTimersByTime(10_001);await revalidateProviderModels();expect(fetch).toHaveBeenCalledTimes(3);expect(cb).toHaveBeenCalled();stop();
});
it('never fetches disabled providers; failure retains cache and permits retry',async()=>{
  const id=provider();const config=loadLlmConfig()!;patchProvider(config,id,{enabled:false});saveLlmConfig(config);const fetch=vi.fn(async()=>{throw new Error('offline');});vi.stubGlobal('fetch',fetch);await revalidateProviderModels();await refreshProviderModels(id,{force:true});expect(fetch).not.toHaveBeenCalled();patchProvider(config,id,{enabled:true});saveLlmConfig(config);await refreshProviderModels(id);expect(modelFetchStatus(id)).toEqual({phase:'error',error:expect.stringContaining('offline')});expect(loadLlmConfig()?.providers[0].models).toEqual(['cache']);await refreshProviderModels(id);expect(fetch).toHaveBeenCalledTimes(2);
});
it('ignores superseded connection responses and queues exactly one new fetch',async()=>{
  const id=provider();let release!:(r:Response)=>void;const fetch=vi.fn(()=>new Promise<Response>(r=>{release=r;}));vi.stubGlobal('fetch',fetch);const a=refreshProviderModels(id);await Promise.resolve();const config=loadLlmConfig()!;patchProvider(config,id,{baseUrl:'https://new.test'});saveLlmConfig(config);const b=refreshProviderModels(id);release(new Response(JSON.stringify({data:[{id:'stale'}]})));await a;await Promise.resolve();expect(loadLlmConfig()?.providers[0].models).toEqual(['cache']);release(new Response(JSON.stringify({data:[{id:'new'}]})));await b;expect(fetch).toHaveBeenCalledTimes(2);expect(loadLlmConfig()?.providers[0].models).toEqual(['new']);
});
it('room hellos merge only that enabled room cache without creating presets',()=>{
  const config=emptyLlmConfig(),a=createRoomProvider(config,{roomId:'a'}),b=createRoomProvider(config,{roomId:'b'});patchProvider(config,a.id,{models:['cached']});patchProvider(config,b.id,{enabled:false});saveLlmConfig(config);cacheRoomModels('a',['live','live']);cacheRoomModels('b',['ignored']);const loaded=loadLlmConfig()!;expect(loaded.providers[0].models).toEqual(['cached','live']);expect(loaded.providers[1].models).toEqual([]);expect(loaded.presets).toEqual([]);
});
it('ports HTTP catalog sorting and treats a valid empty list as successful discovery',async()=>{
  const id=provider(),fetch=vi.fn(async()=>new Response(JSON.stringify({data:[{id:'z'},{id:'a'},{id:'z'}]})));vi.stubGlobal('fetch',fetch);await refreshProviderModels(id);expect(loadLlmConfig()?.providers[0].models).toEqual(['a','z']);fetch.mockImplementation(async()=>new Response(JSON.stringify({data:[]})));await refreshProviderModels(id,{force:true});expect(loadLlmConfig()?.providers[0].models).toEqual([]);expect(modelFetchStatus(id)?.phase).toBe('ok');
});

function isolatedConfig() {
  const config = emptyLlmConfig(), id = createProvider(config, 'Endpoint');
  patchProvider(config, id, { baseUrl: 'https://example.test/v1/', models: ['cache'] });
  return { config, id };
}

it('injected catalogs own their store, status, and deduplication, and call the fetcher synchronously', async () => {
  const { config, id } = isolatedConfig(), store = createMemoryLlmConfigStore(config);
  const other = createMemoryLlmConfigStore(structuredClone(config));
  const fetchModels = vi.fn(async () => ['z', 'a', 'z']);
  const catalog = createModelCatalog({ store, fetchModels }), second = createModelCatalog({ store: other, fetchModels });
  const get = vi.spyOn(localStorage, 'getItem'), set = vi.spyOn(localStorage, 'setItem');
  const listener = vi.fn(), stop = catalog.subscribeStatus(listener);
  const request = catalog.refresh(id);
  expect(fetchModels).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ baseUrl: 'https://example.test/v1' }), { signal: expect.any(AbortSignal) });
  expect(catalog.refresh(id)).toBe(request);
  expect(catalog.status(id)?.phase).toBe('fetching'); expect(second.status(id)).toBeUndefined();
  await request;
  expect(store.get()?.providers[0].models).toEqual(['a', 'z']);
  expect(other.get()?.providers[0].models).toEqual(['cache']);
  expect(catalog.status(id)?.phase).toBe('ok'); expect(listener).toHaveBeenCalled();
  await catalog.revalidate(); expect(fetchModels).toHaveBeenCalledTimes(1);
  await catalog.refresh(id, { force: true }); expect(fetchModels).toHaveBeenCalledTimes(2);
  expect(get).not.toHaveBeenCalled(); expect(set).not.toHaveBeenCalled();
  stop(); vi.restoreAllMocks();
});

it('injected fetch times out even when the fetcher ignores its signal', async () => {
  vi.useFakeTimers();
  const { config, id } = isolatedConfig(), store = createMemoryLlmConfigStore(config);
  const fetchModels = vi.fn((_provider, _opts: { signal: AbortSignal }) => new Promise<string[]>(() => {}));
  const catalog = createModelCatalog({ store, fetchModels });
  const request = catalog.refresh(id);
  const { signal } = fetchModels.mock.calls[0][1];
  await vi.advanceTimersByTimeAsync(15_000); await request;
  expect(signal.aborted).toBe(true); expect(catalog.status(id)?.phase).toBe('error');
  expect(store.get()?.providers[0].models).toEqual(['cache']);
});

it('injected refresh supersedes an obsolete connection without deferring the new fetch', async () => {
  const { config, id } = isolatedConfig(), store = createMemoryLlmConfigStore(config);
  const releases: ((models: string[]) => void)[] = [];
  const fetchModels = vi.fn((_provider, _opts: { signal: AbortSignal }) => new Promise<string[]>(resolve => releases.push(resolve)));
  const catalog = createModelCatalog({ store, fetchModels });
  const a = catalog.refresh(id);
  const changed = structuredClone(store.get()!); patchProvider(changed, id, { baseUrl: 'https://new.test' }); await store.set(changed);
  const b = catalog.refresh(id);
  expect(fetchModels).toHaveBeenCalledTimes(2);
  expect(fetchModels.mock.calls[0][1].signal.aborted).toBe(true); expect(catalog.refresh(id)).toBe(b);
  releases[1](['new']); await b; releases[0](['stale']); await a;
  expect(store.get()?.providers[0].models).toEqual(['new']);
  expect(catalog.status(id)?.phase).toBe('ok');
});

it('stale injected results cannot write after an endpoint is edited without another fetch', async () => {
  const { config, id } = isolatedConfig(), store = createMemoryLlmConfigStore(config);
  let release!: (models: string[]) => void;
  const catalog = createModelCatalog({ store, fetchModels: () => new Promise(resolve => { release = resolve; }) });
  const request = catalog.refresh(id);
  const next = structuredClone(store.get()!); patchProvider(next, id, { apiKey: 'different' }); await store.set(next);
  release(['stale']); await request;
  expect(store.get()?.providers[0].models).toEqual(['cache']);
  expect(catalog.status(id)).toBeUndefined();
});

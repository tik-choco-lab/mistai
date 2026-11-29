// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { createMemoryLlmConfigStore, createProvider, createRoomProvider, emptyLlmConfig, LLM_CONFIG_KEY, loadLlmConfig, patchProvider, saveLlmConfig } from '../llm-config.js';
import { createModelCatalog } from '../model-catalog.js';
import { LlmEnvironmentProvider, ModelPicker, useNetworkProvider, type UseNetworkProviderOptions } from '../preact/index.js';
import { FakeMistNode } from './fake-node.js';
import { EVENT_PEER_CONNECTED, EVENT_PEER_DISCONNECTED, EVENT_RAW } from '../node.js';
import { encode } from '../protocol.js';
import { createRoomConsumers } from '../rooms.js';
import { createSharedNodeScope } from '../shared-node.js';

let container: HTMLDivElement;
beforeEach(() => {
  localStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => {
  act(() => render(null, container));
  container.remove();
  vi.unstubAllGlobals();
});

it('round-trips optional metadata, sanitizes fields without dropping connections, and handles opaque ids', () => {
  const config = emptyLlmConfig(), id = createProvider(config, 'API');
  patchProvider(config, id, { models: ['chat', 'video', '__proto__', 'constructor', 'bad', 'legacy'] });
  localStorage.setItem(LLM_CONFIG_KEY, JSON.stringify({ ...config, providers: [{
    ...config.providers[0],
    modelInfo: JSON.parse('{"chat":{"kind":"chat","metered":true},"video":{"kind":"video","metered":false},"__proto__":{"kind":"future_kind"},"constructor":{"metered":true},"bad":{"kind":"INVALID","metered":true},"legacy":null,"unlisted":{"kind":"image"}}'),
  }] }));
  const loaded = loadLlmConfig()!;
  expect(loaded.providers).toHaveLength(1);
  expect(loaded.providers[0].modelInfo).toEqual(JSON.parse('{"chat":{"kind":"chat","metered":true},"video":{"kind":"video"},"__proto__":{"kind":"future_kind"},"constructor":{"metered":true},"bad":{"metered":true}}'));
  saveLlmConfig(loaded);
  expect(loadLlmConfig()?.providers[0]).toEqual(loaded.providers[0]);
  patchProvider(loaded, id, { baseUrl: 'https://new.test' });
  expect(loaded.providers[0].modelInfo).toBeUndefined();
  localStorage.setItem(LLM_CONFIG_KEY, JSON.stringify({ ...config, providers: [{ ...config.providers[0], modelInfo: [] }] }));
  expect(loadLlmConfig()?.providers[0].modelInfo).toBeUndefined();
});

it('caches merged room snapshots in scope, replaces live metadata and retains offline metadata', () => {
  const config = emptyLlmConfig(), a = createRoomProvider(config, { roomId: 'a' }), b = createRoomProvider(config, { roomId: 'b' });
  const store = createMemoryLlmConfigStore(config), catalog = createModelCatalog({ store });
  catalog.cacheRoomModels('a', ['old', 'now'], { old: { kind: 'video', metered: true }, now: { kind: 'chat', metered: true }, unshared: { kind: 'image' } });
  expect(catalog.getModelInfo(a.id, 'old')).toEqual({ kind: 'video', metered: true });
  expect(catalog.getModelInfo({ providerId: a.id, model: 'unshared' })).toBeUndefined();
  expect(catalog.getModelInfo(b.id, 'old')).toBeUndefined();
  catalog.cacheRoomModels('a', ['now'], { now: { kind: 'chat' } });
  expect(catalog.getModelInfo(a.id, 'now')).toEqual({ kind: 'chat' });
  expect(catalog.getModelInfo(a.id, 'old')?.metered).toBe(true);
  catalog.cacheRoomModels('a', ['now']); // legacy provider
  expect(catalog.getModelInfo(a.id, 'now')).toBeUndefined();
  expect(store.get()?.providers.find(p => p.id === a.id)?.models).toEqual(['now', 'old']);
  expect(catalog.getModelInfo(a.id, 'toString')).toBeUndefined();
});

it('HTTP list refresh preserves applicable metadata only', async () => {
  const config = emptyLlmConfig(), id = createProvider(config, 'API');
  patchProvider(config, id, { baseUrl: 'https://example.test', models: ['keep', 'gone'], modelInfo: { keep: { kind: 'chat' }, gone: { metered: true } } });
  const catalog = createModelCatalog({ store: createMemoryLlmConfigStore(config), fetchModels: async () => ['keep', 'new'] });
  await catalog.refresh(id, { force: true });
  expect(catalog.getModelInfo(id, 'keep')).toEqual({ kind: 'chat' });
  expect(catalog.getModelInfo(id, 'gone')).toBeUndefined();
  expect(catalog.getModelInfo(id, 'new')).toBeUndefined();
});

it('room hellos reach the catalog in node order, OR metering, and update on disconnect and legacy hello', async () => {
  const config = emptyLlmConfig(), room = createRoomProvider(config, { roomId: 'team' });
  const store = createMemoryLlmConfigStore(config), catalog = createModelCatalog({ store });
  const node = new FakeMistNode('consumer'), rooms = createRoomConsumers(createSharedNodeScope(() => node), { catalog });
  const hello = (id: string, kind?: string, metered?: boolean) => {
    node.emit(EVENT_RAW, id, encode({ v: 1, type: 'provider_hello', models: ['m'], ...(kind ? { modelInfo: { m: { kind, metered } } } : {}) }), 'team');
  };
  try {
    await rooms.roomConsumer('team').connect('team');
    hello('z', 'video', true);
    hello('a', 'chat');
    expect(catalog.getModelInfo(room.id, 'm')).toEqual({ kind: 'chat', metered: true });
    await catalog.refresh(room.id, { force: true });
    expect(catalog.getModelInfo(room.id, 'm')).toEqual({ kind: 'chat', metered: true });
    node.emit(EVENT_PEER_DISCONNECTED, 'z', null, 'team');
    expect(catalog.getModelInfo(room.id, 'm')).toEqual({ kind: 'chat' });
    hello('a');
    expect(catalog.getModelInfo(room.id, 'm')).toBeUndefined();
  } finally { rooms.disconnectRoom('team'); }
});

it('chat picker filters non-chat kinds in recents, provider lists and search; voice and shared pickers retain them', () => {
  const config = emptyLlmConfig(), id = createProvider(config, 'API');
  patchProvider(config, id, {
    baseUrl: 'https://example.test', models: ['chat', 'legacy', 'video', 'speech', 'future'],
    modelInfo: { chat: { kind: 'chat', metered: true }, video: { kind: 'video', metered: true }, speech: { kind: 'speech' }, future: { kind: 'future_kind' } },
  });
  const store = createMemoryLlmConfigStore(config), onChange = vi.fn(), recent = [{ providerId: id, model: 'video' }, { providerId: id, model: 'chat' }];
  const props = { providers: config.providers, value: recent[0], recent, label: 'Model', onChange };
  const show = (extra = {}) => act(() => render(h(LlmEnvironmentProvider, { store, autoFetch: false }, h(ModelPicker, { ...props, ...extra })), container));
  const click = (selector: string) => act(() => document.querySelector<HTMLButtonElement>(selector)!.click());
  const models = () => Array.from(document.querySelectorAll('[role="option"][data-model]')).map(el => el.getAttribute('data-model')).sort();
  show({ value: recent[1] });
  expect(document.querySelector('.model-picker-trigger .model-metered-badge')).not.toBeNull();
  act(() => render(null, container));
  show({ value: { providerId: id, model: 'legacy' } });
  expect(document.querySelector('.model-picker-trigger .model-metered-badge')).toBeNull();
  act(() => render(null, container));
  show();
  click('.model-picker-trigger');
  expect(models()).toEqual(['chat', 'legacy']);
  expect(document.querySelector('[data-model="chat"] .model-metered-badge')).not.toBeNull();
  const search = document.querySelector<HTMLInputElement>('.model-picker-menu input')!;
  act(() => { search.value = 'video'; search.dispatchEvent(new Event('input', { bubbles: true })); });
  expect(models()).toEqual([]);
  act(() => render(null, container));
  show({ voice: true });
  click('.model-picker-trigger');
  expect(models()).toEqual(['chat', 'future', 'legacy', 'speech', 'video']);
  act(() => render(null, container));
  show({ shared: [], onToggle: vi.fn() });
  expect(models()).toEqual(['chat', 'future', 'legacy', 'speech', 'video']);
  expect(document.querySelector('[data-model="video"] .model-metered-badge')).not.toBeNull();
});

it('provider hook advertises only shared metadata and re-broadcasts metadata-only updates', async () => {
  const node = new FakeMistNode('provider');
  let info: UseNetworkProviderOptions['advertisedModelInfo'] = { chat: { kind: 'chat', metered: true }, hidden: { kind: 'video' } };
  function Host() {
    useNetworkProvider({ enabled: true, roomId: 'room', createNode: () => node, advertisedModels: ['chat'], advertisedModelInfo: info, callLlm: async () => 'ok' });
    return null;
  }
  const hellos = () => node.sentMessages().filter(m => m.msg?.type === 'provider_hello');
  await act(async () => render(h(Host, {}), container));
  await vi.waitFor(() => expect(node.joinedRooms).toEqual(['room']));
  act(() => node.emit(EVENT_PEER_CONNECTED, 'consumer', null));
  expect(hellos().at(-1)?.msg).toMatchObject({ modelInfo: { chat: { kind: 'chat', metered: true } } });
  expect(hellos().at(-1)?.msg).not.toHaveProperty('modelInfo.hidden');
  info = { chat: { kind: 'chat' } };
  await act(async () => render(h(Host, {}), container));
  await vi.waitFor(() => expect(hellos().at(-1)).toMatchObject({ toId: null, msg: { modelInfo: { chat: { kind: 'chat' } } } }));
  expect(hellos().at(-1)?.msg).not.toHaveProperty('modelInfo.chat.metered');
  expect(node.joinedRooms).toEqual(['room']);
});

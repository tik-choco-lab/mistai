// @vitest-environment happy-dom
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { LlmSettings, LlmEnvironmentProvider, ModelPicker, TwoPaneModelPicker, useLlmConfig, useModelCatalog, type LlmSettingsProps } from '../preact/index.js';
import { LLM_CONFIG_KEY, createMemoryLlmConfigStore, emptyLlmConfig, createProvider, patchProvider } from '../llm-config.js';
import type { LlmConfigStore, SharedLlmConfigV1 } from '../llm-config.js';
import type { VoiceListFetcher } from '../room-provider.js';
import { createRoomConsumers } from '../rooms.js';
import { createSharedNodeScope } from '../shared-node.js';
import { EVENT_RAW } from '../node.js';
import { encode } from '../protocol.js';
import { FakeMistNode } from './fake-node.js';

let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement('div'); document.body.append(container);
  createRoomConsumers(id => new FakeMistNode(id));
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => {
  act(() => render(null, container)); container.remove();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});
const localSettings = { get: () => ({ tasks: {}, roomProvide: {}, recentModels: [] }), set: () => {} };
function setup() {
  const config = emptyLlmConfig(), id = createProvider(config, 'Endpoint');
  patchProvider(config, id, { baseUrl: 'https://example.test/v1', apiKey: 'key', models: ['cached'] });
  config.defaultModel = { providerId: id, model: 'cached' };
  config.tts = { providerId: id, model: 'speech' };
  return { config, id };
}
function storageSpies() {
  const get = vi.spyOn(Storage.prototype, 'getItem'), set = vi.spyOn(Storage.prototype, 'setItem');
  return () => { expect(get).not.toHaveBeenCalled(); expect(set).not.toHaveBeenCalled(); };
}
function button(selector: string) {
  const result = document.querySelector<HTMLButtonElement>(selector);
  expect(result, selector).not.toBeNull(); return result!;
}

it('controlled settings never use localStorage and return cache writes through onConfigChange', async () => {
  const { config } = setup(), onConfigChange = vi.fn(), assertNoStorage = storageSpies();
  const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'fresh' }] })));
  vi.stubGlobal('fetch', fetch);
  await act(async () => { render(h(LlmSettings, { tasks: [], localSettings, config, onConfigChange }), container); });
  await vi.waitFor(() => expect(onConfigChange).toHaveBeenCalledTimes(1));
  expect(onConfigChange.mock.calls[0][0].providers[0].models).toEqual(['fresh']);
  expect(config.providers[0].models).toEqual(['cached']);
  assertNoStorage();
});

it('controlled config migration emits only changed copies, and reads subsequent props', async () => {
  const { config, id } = setup(), assertNoStorage = storageSpies(), onConfigChange = vi.fn();
  const props = { tasks: [], localSettings, config, onConfigChange, autoFetch: false };
  act(() => render(h(LlmSettings, props), container));
  expect(onConfigChange).not.toHaveBeenCalled();
  act(() => render(null, container));
  const legacy: SharedLlmConfigV1 = { ...config, defaultModel: undefined, presets: [{ id: 'legacy', label: 'Old', providerId: id, model: 'old-model' }], defaultPresetId: 'legacy' };
  act(() => render(h(LlmSettings, { ...props, config: legacy }), container));
  expect(onConfigChange).toHaveBeenCalledTimes(1);
  const migrated = onConfigChange.mock.calls[0][0];
  expect(migrated.defaultModel).toEqual({ providerId: id, model: 'old-model' });
  expect(migrated.providers[0].models).toEqual(['cached', 'old-model']);
  expect(legacy.defaultModel).toBeUndefined();
  const next = structuredClone(migrated); next.providers[0].label = 'Updated externally';
  act(() => render(h(LlmSettings, { ...props, config: next }), container));
  expect(container.textContent).toContain('Updated externally');
  expect(onConfigChange).toHaveBeenCalledTimes(1);
  assertNoStorage();
});

it('controlled Room discovery and live cache writes are isolated from the legacy host storage', async () => {
  const config = emptyLlmConfig();
  config.network.roomId = 'team'; // legacy migration creates a Room provider
  const node = new FakeMistNode('peer'), host = createRoomConsumers(createSharedNodeScope(() => node));
  const onConfigChange = vi.fn(), assertNoStorage = storageSpies();
  await act(async () => { render(h(LlmSettings, { config, onConfigChange, tasks: [], localSettings }), container); });
  await vi.waitFor(() => expect(node.joinedRooms).toEqual(['team']));
  act(() => node.emit(EVENT_RAW, 'provider', encode({ v: 1, type: 'provider_hello', models: ['remote-model'], services: ['chat'] }), 'team'));
  await vi.waitFor(() => expect(onConfigChange.mock.calls.at(-1)?.[0].providers[0].models).toEqual(['remote-model']));
  expect(host.roomConsumer('team').status.phase).toBe('idle');
  expect(config.providers).toEqual([]);
  assertNoStorage();
  act(() => render(null, container));
  expect(node.leftRooms).toContain('team');
});

it('uses an injected store, subscribes, and invokes the model fetch before click dispatch returns', async () => {
  const { config, id } = setup(), assertNoStorage = storageSpies();
  const store = createMemoryLlmConfigStore(config);
  const get = vi.spyOn(store, 'get'), set = vi.spyOn(store, 'set'), subscribe = vi.spyOn(store, 'subscribe');
  const fetchModels = vi.fn(async () => ['fresh', 'fresh']);
  act(() => render(h(LlmSettings, { tasks: [], localSettings, configStore: store, fetchModels, autoFetch: false }), container));
  expect(get).toHaveBeenCalled(); expect(subscribe).toHaveBeenCalled(); expect(fetchModels).not.toHaveBeenCalled();
  await act(async () => {
    button('.model-fetch-button').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(fetchModels).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }), { signal: expect.any(AbortSignal) });
  });
  expect(set).toHaveBeenCalled(); expect(store.get()?.providers[0].models).toEqual(['fresh']);
  act(() => { const next = structuredClone(store.get()!); next.providers[0].label = 'External update'; void store.set(next); });
  expect(container.textContent).toContain('External update');
  assertNoStorage();
});

it('manual mode suppresses mount, picker-open, sharing and debounced voices; voice and model clicks are synchronous', async () => {
  const { config } = setup(), assertNoStorage = storageSpies(), store = createMemoryLlmConfigStore(config);
  const fetchModels = vi.fn(async () => ['fresh']), fetchVoices = vi.fn(async () => ['voice-a']);
  act(() => render(h(LlmSettings, { configStore: store, fetchModels, fetchVoices, autoFetch: false, tasks: [], localSettings, initialTab: 'tasks', voice: { tts: {} } }), container));
  await act(async () => { button('[data-picker-name="default-model"]').click(); await new Promise(resolve => setTimeout(resolve, 350)); });
  expect(fetchModels).not.toHaveBeenCalled(); expect(fetchVoices).not.toHaveBeenCalled();
  await act(async () => {
    button('.model-picker-menu .model-fetch-button').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(fetchModels).toHaveBeenCalledTimes(1);
  });
  await vi.waitFor(() => expect(document.querySelector('[data-model="fresh"]')).not.toBeNull());
  act(() => { button('[data-picker-name="default-model"]').click(); });
  await act(async () => {
    button('.voice-fetch-button').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(fetchVoices).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ baseUrl: 'https://example.test/v1', apiKey: 'key', label: 'Endpoint' }), { signal: expect.any(AbortSignal) });
  });
  act(() => button('[role="tab"]:nth-of-type(3)').click());
  expect(fetchModels).toHaveBeenCalledTimes(1); expect(fetchVoices).toHaveBeenCalledTimes(1);
  await act(async () => {
    button('.sharing-group .model-fetch-button').click();
    expect(fetchModels).toHaveBeenCalledTimes(2);
  });
  assertNoStorage();
});

it('standalone two-pane and checklist pickers inherit their provider environment', async () => {
  const { config } = setup(), assertNoStorage = storageSpies(), store = createMemoryLlmConfigStore(config);
  const fetchModels = vi.fn(async () => ['fresh']);
  function Host({ checklist }: { checklist?: boolean }) {
    const { providers } = useModelCatalog();
    const props = { providers, recent: [], label: 'Models', onChange: () => {} };
    return checklist ? h(ModelPicker, { ...props, shared: [], onToggle: () => {} }) : h(TwoPaneModelPicker, props);
  }
  const show = (checklist?: boolean) => render(h(LlmEnvironmentProvider, { store, fetchModels, autoFetch: false, children: h(Host, { checklist }) }), container);
  act(() => show());
  act(() => button('.model-picker-trigger').click());
  expect(fetchModels).not.toHaveBeenCalled();
  await act(async () => { button('.model-fetch-button').click(); expect(fetchModels).toHaveBeenCalledTimes(1); });
  await vi.waitFor(() => expect(document.querySelector('[data-model="fresh"]')).not.toBeNull());
  act(() => show(true));
  expect(fetchModels).toHaveBeenCalledTimes(1);
  await act(async () => { button('.model-fetch-button').click(); expect(fetchModels).toHaveBeenCalledTimes(2); });
  assertNoStorage();
});

it('manual mode does not fetch on URL/key edits or addition', async () => {
  const { config, id } = setup(), store = createMemoryLlmConfigStore(config);
  const fetchModels = vi.fn(async () => ['fresh']), assertNoStorage = storageSpies();
  act(() => render(h(LlmSettings, { configStore: store, fetchModels, autoFetch: false, tasks: [], localSettings }), container));
  act(() => button('.provider-card-summary').click());
  const fields = document.querySelectorAll<HTMLInputElement>('.provider-card-body input');
  const edit = (input: HTMLInputElement, value: string) => act(() => {
    input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); input.focus(); input.blur();
  });
  edit(fields[1], 'https://new.test/v1');
  edit(fields[2], 'new-key');
  expect(store.get()?.providers[0]).toMatchObject({ id, baseUrl: 'https://new.test/v1', apiKey: 'new-key' });
  act(() => button('.connection-add-button').click());
  const url = document.querySelector<HTMLInputElement>('.connection-popup .connection-url');
  expect(url).not.toBeNull();
  act(() => {
    url!.value = 'https://added.test/v1';
    url!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => { document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(store.get()?.providers).toHaveLength(2);
  expect(fetchModels).not.toHaveBeenCalled();
  assertNoStorage();
});

it('caches the localStorage snapshot across renders and unchanged notifications', () => {
  const { config } = setup();
  localStorage.setItem(LLM_CONFIG_KEY, JSON.stringify(config));
  const get = vi.spyOn(Storage.prototype, 'getItem');
  let current!: SharedLlmConfigV1;
  function Host({ tick }: { tick: number }) {
    current = useLlmConfig().config;
    return h('div', null, tick, current.providers[0]?.label);
  }
  act(() => render(h(Host, { tick: 0 }), container));
  const first = current, reads = get.mock.calls.length;
  expect(reads).toBeGreaterThan(0);
  for (let tick = 1; tick <= 10; tick++) act(() => render(h(Host, { tick }), container));
  expect(get).toHaveBeenCalledTimes(reads);
  expect(current).toBe(first);
  const notify = () => act(() => { window.dispatchEvent(new StorageEvent('storage', { key: LLM_CONFIG_KEY })); });
  notify();
  act(() => render(h(Host, { tick: 11 }), container));
  expect(current).toBe(first);
  const next = structuredClone(config); next.providers[0].label = 'Changed externally';
  localStorage.setItem(LLM_CONFIG_KEY, JSON.stringify(next));
  notify();
  expect(current).not.toBe(first);
  expect(container.textContent).toContain('Changed externally');
  localStorage.removeItem(LLM_CONFIG_KEY);
});

it('refreshes the snapshot after its own save without subscriptions and on a store switch', async () => {
  const { config } = setup();
  let persisted = config;
  const first: LlmConfigStore = { get: () => structuredClone(persisted), async set(value) { await Promise.resolve(); persisted = value; } };
  const second = createMemoryLlmConfigStore(emptyLlmConfig());
  let state!: ReturnType<typeof useLlmConfig>;
  function Host({ store }: { store: LlmConfigStore }) {
    state = useLlmConfig(store);
    return h('div', null, state.config.providers[0]?.label);
  }
  act(() => render(h(Host, { store: first }), container));
  await act(async () => { state.save(value => { value.providers[0].label = 'Saved'; }); await Promise.resolve(); await Promise.resolve(); });
  expect(container.textContent).toBe('Saved');
  act(() => render(h(Host, { store: second }), container));
  expect(state.config.providers).toEqual([]);
  act(() => render(h(Host, { store: first }), container));
  expect(container.textContent).toBe('Saved');
});

it('aborts voice discovery on endpoint changes and tab cleanup, ignoring obsolete results', async () => {
  const { config, id } = setup(), store = createMemoryLlmConfigStore(config);
  const requests: { signal: AbortSignal; resolve: (voices: string[]) => void }[] = [];
  const fetchVoices = vi.fn<VoiceListFetcher>((_, { signal }) => new Promise(resolve => requests.push({ signal, resolve })));
  act(() => render(h(LlmSettings, { configStore: store, fetchVoices, autoFetch: false, tasks: [], localSettings, initialTab: 'tasks', voice: { tts: {} } }), container));
  act(() => button('.voice-fetch-button').click());
  expect(requests[0].signal.aborted).toBe(false);
  act(() => { const next = structuredClone(store.get()!); patchProvider(next, id, { apiKey: 'new-key' }); void store.set(next); });
  expect(requests[0].signal.aborted).toBe(true);
  act(() => button('.voice-fetch-button').click());
  expect(fetchVoices).toHaveBeenLastCalledWith(expect.objectContaining({ apiKey: 'new-key' }), { signal: requests[1].signal });
  await act(async () => requests[0].resolve(['obsolete']));
  expect(button('.voice-fetch-button').disabled).toBe(true);
  act(() => button('[role="tab"]:nth-of-type(1)').click());
  expect(requests[1].signal.aborted).toBe(true);
  await act(async () => requests[1].resolve(['late']));
  expect(document.querySelector('.voice-fetch-button')).toBeNull();
});

function settingsProps(overrides: Partial<LlmSettingsProps> = {}): LlmSettingsProps {
  return { configStore: createMemoryLlmConfigStore(setup().config), tasks: [], localSettings, autoFetch: false, ...overrides };
}
function tabsIn(root: ParentNode = container) {
  return [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
}
function expectActive(tabs: HTMLButtonElement[], index: number, focused = false) {
  for (const [i, tab] of tabs.entries()) {
    expect(tab.getAttribute('aria-selected')).toBe(String(i === index));
    expect(tab.tabIndex).toBe(i === index ? 0 : -1);
    const panel = document.getElementById(tab.getAttribute('aria-controls')!);
    expect(panel?.getAttribute('role')).toBe('tabpanel');
    expect(panel?.getAttribute('aria-labelledby')).toBe(tab.id);
    expect(panel?.hidden).toBe(i !== index);
  }
  if (focused) expect(document.activeElement).toBe(tabs[index]);
}
function press(tab: HTMLButtonElement, key: string) {
  act(() => { tab.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
}

it('renders the specified tabs in order, falls back from a hidden initial tab and reacts to changes', () => {
  const props = settingsProps({ initialTab: 'connection', tabs: ['sharing', 'tasks'] });
  act(() => render(h(LlmSettings, props), container));
  expect(tabsIn().map(tab => tab.textContent)).toEqual(['Sharing', 'Tasks']);
  expectActive(tabsIn(), 0);
  expect(container.querySelector('.settings-tab-bar')?.getAttribute('style')).toContain('--settings-tab-count: 2');
  act(() => tabsIn()[1].click());
  expectActive(tabsIn(), 1);
  act(() => render(h(LlmSettings, { ...props, tabs: ['connection', 'sharing'] }), container));
  expectActive(tabsIn(), 0);
  expect(container.querySelector('.provider-list')).not.toBeNull();
});

it.each([{ tabs: [] }, { tabs: ['unknown'] }, { tabs: ['tasks', 'tasks'] }, { tabs: [, 'tasks'] }])('falls back to the default tabs for invalid list $tabs', ({ tabs }) => {
  act(() => render(h(LlmSettings, settingsProps({ tabs: tabs as LlmSettingsProps['tabs'] })), container));
  expect(tabsIn().map(tab => tab.textContent)).toEqual(['Connections', 'Tasks', 'Sharing']);
});

it('omits the tab bar and tabpanel role for one tab; supports a custom Sharing node', () => {
  act(() => render(h(LlmSettings, settingsProps({ tabs: ['sharing'], sharingPanel: h('p', null, 'Custom node') })), container));
  expect(container.querySelector('[role="tablist"]')).toBeNull();
  expect(container.querySelector('[role="tabpanel"]')).toBeNull();
  expect(container.querySelector('[role="region"][aria-label="Sharing"]')?.textContent).toBe('Custom node');
  expect(container.querySelector('.sharing-room-chips')).toBeNull();
});

it('renders a Sharing callback with the current config only while Sharing is active', () => {
  const { config } = setup(), configStore = createMemoryLlmConfigStore(config);
  const sharingPanel = vi.fn(({ config }: { config: SharedLlmConfigV1 }) => h('p', null, config.providers[0].label));
  act(() => render(h(LlmSettings, settingsProps({ configStore, sharingPanel })), container));
  expect(sharingPanel).not.toHaveBeenCalled();
  act(() => tabsIn()[2].click());
  expect(sharingPanel).toHaveBeenCalledWith({ config });
  expect(container.querySelector('.sharing-panel')?.textContent).toBe('Endpoint');
  act(() => { const next = structuredClone(config); next.providers[0].label = 'New label'; void configStore.set(next); });
  expect(container.querySelector('.sharing-panel')?.textContent).toBe('New label');
  expect(container.querySelector('.sharing-room-chips')).toBeNull();
});

it('settings tabs support automatic activation, wraparound, Home/End and unique ARIA links', () => {
  const props = settingsProps();
  act(() => render(h(LlmSettings, props), container));
  const tabs = tabsIn();
  expectActive(tabs, 0);
  tabs[0].focus();
  for (const [key, from, to] of [['ArrowLeft', 0, 2], ['ArrowRight', 2, 0], ['ArrowRight', 0, 1], ['End', 1, 2], ['Home', 2, 0]] as const) {
    press(tabs[from], key); expectActive(tabs, to, true);
  }
  const other = document.createElement('div'); document.body.append(other);
  try {
    act(() => render(h(LlmSettings, props), other));
    const otherTabs = tabsIn(other);
    expectActive(otherTabs, 0);
    expect(new Set([...tabs, ...otherTabs].map(tab => tab.id)).size).toBe(6);
    expect(new Set([...tabs, ...otherTabs].map(tab => tab.getAttribute('aria-controls'))).size).toBe(6);
  } finally { act(() => render(null, other)); other.remove(); }
});

it('HTTP / Room popup tabs use the same keyboard and ARIA behavior', () => {
  act(() => render(h(LlmSettings, settingsProps()), container));
  act(() => button('.connection-add-button').click());
  const popup = document.querySelector('.connection-popup')!;
  const tabs = tabsIn(popup);
  expect(tabs).toHaveLength(2);
  press(tabs[0], 'Home'); expectActive(tabs, 0, true);
  press(tabs[0], 'ArrowLeft'); expectActive(tabs, 1, true);
  expect(popup.querySelector('.connection-room-id')).not.toBeNull();
  press(tabs[1], 'ArrowRight'); expectActive(tabs, 0, true);
  expect(popup.querySelector('.connection-url')).not.toBeNull();
  press(tabs[0], 'End'); expectActive(tabs, 1, true);
  press(tabs[1], 'Home'); expectActive(tabs, 0, true);
});

// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'preact/test-utils';
import { mountLlmSettings, type DomLlmSettingsHandle, type DomLlmSettingsProps, type DomSlot, type LlmSettingsSharingContext, type LlmSettingsTab, type SharedLlmConfigV1 } from '../dom/index.js';
import { createProvider, emptyLlmConfig, patchProvider } from '../llm-config.js';

let container: HTMLDivElement;
let handle: DomLlmSettingsHandle | undefined;
beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  act(() => handle?.unmount());
  handle = undefined;
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function props(patch: Partial<DomLlmSettingsProps> = {}): DomLlmSettingsProps {
  return {
    tasks: [{ id: 'summary', label: 'Summarize' }],
    localSettings: { get: () => ({ tasks: {}, roomProvide: {}, recentModels: [] }), set: () => {} },
    config: emptyLlmConfig(),
    autoFetch: false,
    ...patch,
  };
}
function mount(options: DomLlmSettingsProps) {
  act(() => { handle = mountLlmSettings(container, options); });
  return handle!;
}
function tab(index: number) {
  return container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index];
}

it('mounts settings, merges prop updates, and safely unmounts twice', () => {
  const settings = mount(props({ title: 'My settings' }));
  expect(container.querySelector('.mistai-settings')).not.toBeNull();
  expect(container.textContent).toContain('My settings');
  expect(container.querySelectorAll('[role="tab"]')).toHaveLength(3);
  act(() => settings.update({ tabs: ['tasks', 'sharing'], title: 'Updated settings' }));
  expect(container.textContent).toContain('Updated settings');
  expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2);
  expect(tab(0).getAttribute('aria-selected')).toBe('true');
  expect(container.querySelector('[data-picker-name="summary"]')).not.toBeNull();
  act(() => settings.unmount());
  expect(container.childNodes).toHaveLength(0);
  act(() => { settings.unmount(); settings.update({ title: 'Ignored' }); });
  expect(container.childNodes).toHaveLength(0);
});

it('runs header, extra and sharing slots with their containers and cleans up on context changes', () => {
  const config = emptyLlmConfig();
  const calls: string[] = [];
  const headerCleanup = vi.fn();
  const headerSection = vi.fn<DomSlot>((element, ctx) => {
    expect(ctx).toBeUndefined();
    element.textContent = 'Header';
    return headerCleanup;
  });
  const extraSections = vi.fn<DomSlot<{ tab: LlmSettingsTab }>>((element, { tab }) => {
    calls.push('extra:' + tab);
    element.append(tab);
    return () => { calls.push('cleanup:' + tab); };
  });
  const sharingCleanup = vi.fn();
  const sharingPanel = vi.fn<DomSlot<LlmSettingsSharingContext>>((element, { config }) => {
    element.textContent = config.providers[0]?.label ?? 'Empty';
    return sharingCleanup;
  });
  const settings = mount(props({ config, headerSection, extraSections, sharingPanel }));
  expect(headerSection).toHaveBeenCalledExactlyOnceWith(expect.any(HTMLElement), undefined);
  expect(extraSections).toHaveBeenCalledExactlyOnceWith(expect.any(HTMLElement), { tab: 'connection' });
  expect(container.textContent).toContain('Header');
  expect(sharingPanel).not.toHaveBeenCalled();
  act(() => tab(2).click());
  expect(calls).toEqual(['extra:connection', 'cleanup:connection', 'extra:sharing']);
  expect(extraSections.mock.calls[1][0].textContent).toBe('sharing');
  expect(sharingPanel).toHaveBeenCalledExactlyOnceWith(expect.any(HTMLElement), { config });
  expect(container.querySelector('.sharing-panel')?.textContent).toBe('Empty');
  act(() => settings.update({ title: 'New title' }));
  expect(headerSection).toHaveBeenCalledTimes(1);
  expect(extraSections).toHaveBeenCalledTimes(2);
  expect(sharingPanel).toHaveBeenCalledTimes(1);
  const next = structuredClone(config);
  createProvider(next, 'New endpoint');
  act(() => settings.update({ config: next }));
  expect(sharingCleanup).toHaveBeenCalledTimes(1);
  expect(sharingPanel).toHaveBeenLastCalledWith(expect.any(HTMLElement), { config: next });
  expect(container.querySelector('.sharing-panel')?.textContent).toBe('New endpoint');
  act(() => tab(1).click());
  expect(sharingCleanup).toHaveBeenCalledTimes(2);
  expect(calls).toEqual(['extra:connection', 'cleanup:connection', 'extra:sharing', 'cleanup:sharing', 'extra:tasks']);
  act(() => settings.unmount());
  expect(calls.at(-1)).toBe('cleanup:tasks');
  expect(headerCleanup).toHaveBeenCalledTimes(1);
  expect(container.childNodes).toHaveLength(0);
  act(() => settings.unmount());
  expect(headerCleanup).toHaveBeenCalledTimes(1);
});

it('cleans up when a slot callback is replaced or removed', () => {
  const cleanup = vi.fn();
  const replacement = vi.fn<DomSlot>(element => { element.append('Replacement'); });
  const settings = mount(props({ headerSection: element => { element.append('Original'); return cleanup; } }));
  act(() => settings.update({ headerSection: replacement }));
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(container.textContent).not.toContain('Original');
  expect(container.textContent).toContain('Replacement');
  act(() => settings.update({ headerSection: undefined }));
  expect(container.textContent).not.toContain('Replacement');
});

it('uses controlled config without accessing localStorage, including catalog cache writes', async () => {
  const config = emptyLlmConfig(), id = createProvider(config, 'Endpoint');
  patchProvider(config, id, { baseUrl: 'https://example.test/v1', models: ['cached'] });
  const get = vi.spyOn(Storage.prototype, 'getItem'), set = vi.spyOn(Storage.prototype, 'setItem');
  const onConfigChange = vi.fn<(config: SharedLlmConfigV1) => void>();
  const settings = mount(props({ config, onConfigChange, fetchModels: async () => ['fresh'], autoFetch: true }));
  await vi.waitFor(() => expect(onConfigChange).toHaveBeenCalledTimes(1));
  const next = structuredClone(onConfigChange.mock.calls[0][0]);
  expect(next.providers[0].models).toEqual(['fresh']);
  expect(config.providers[0].models).toEqual(['cached']);
  next.providers[0].label = 'New label';
  act(() => settings.update({ config: next }));
  expect(container.textContent).toContain('New label');
  expect(get).not.toHaveBeenCalled();
  expect(set).not.toHaveBeenCalled();
});

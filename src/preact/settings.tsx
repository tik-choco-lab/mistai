// LlmSettings v2: tc-translate's provider/room prototype behind app adapters.
import type { ComponentChildren } from 'preact';
import { createContext } from 'preact';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createProvider, patchProvider, deleteProvider, setDefaultModel, setVoiceConfig, isNetworkProviderBaseUrl, networkProviderBaseUrl, roomIdFromBaseUrl, providerKind, type LlmConfigStore, type LlmProviderV1, type ModelRefV1, type SharedLlmConfigV1, type VoiceConfigV1 } from '../llm-config.js';
import type { ModelListFetcher } from '../model-catalog.js';
import type { VoiceListFetcher } from '../room-provider.js';
import { LlmEnvironmentProvider, useLlmEnvironment } from './environment.js';
import { isTtsSpeed } from '../protocol.js';
import { ModelPicker, useLiveModels } from './ModelPicker.js';
import { ReasoningPicker } from './ReasoningPicker.js';
import { ChoicePicker } from './ChoicePicker.js';
import { Switch } from './Switch.js';
import { ProviderStatus } from './ProviderStatus.js';
import { SharingPanel } from './SharingPanel.js';
import { SettingsTabs, tabPanelProps, useTabPrefix } from './SettingsTabs.js';
import { AddConnectionPopup, focusProviderCard } from './AddConnectionPopup.js';
import { AnimatedDisclosure, motionOptions, useAnimatedItems } from './SettingsMotion.js';
import { useLlmConfig, useModelFetchStatus, useNetworkConsumerStatusWithTimestamp } from './hooks.js';
import { SettingsI18nContext, useSettingsI18n, type LlmSettingsLocale, type LlmSettingsMessages } from './i18n.js';
import { buildTtsVoiceOptionValues, resolveTtsVoiceOptions } from './voice-options.js';
import type { LlmLocalSettings, LlmSettingsLocalAdapter, LlmSettingsTask, LlmSettingsVoiceAdapter, LlmSettingsMicAdapter } from './types.js';
import { ChevronDown, X } from './icons.js';
export * from './types.js';
export * from './voice-options.js';
export { LLM_SETTINGS_MESSAGES, type LlmSettingsLocale, type LlmSettingsMessages } from './i18n.js';

export type LlmSettingsTab = 'connection' | 'tasks' | 'sharing';
export interface LlmSettingsSharingContext { config: SharedLlmConfigV1; }
const DEFAULT_TABS: readonly LlmSettingsTab[] = ['connection', 'tasks', 'sharing'];
function visibleTabs(tabs?: LlmSettingsTab[]): readonly LlmSettingsTab[] {
  return Array.isArray(tabs) && tabs.length > 0 && [...tabs].every(tab => DEFAULT_TABS.includes(tab)) && new Set(tabs).size === tabs.length ? tabs : DEFAULT_TABS;
}

export interface LlmSettingsProps {
  tasks: LlmSettingsTask[];
  localSettings: LlmSettingsLocalAdapter;
  voice?: LlmSettingsVoiceAdapter;
  mic?: LlmSettingsMicAdapter;
  locale?: LlmSettingsLocale;
  messages?: Partial<LlmSettingsMessages>;
  extraSections?: ComponentChildren | ((tab: LlmSettingsTab) => ComponentChildren);
  /** App controls above the tab bar, such as a UI-language selector. */
  headerSection?: ComponentChildren;
  config?: SharedLlmConfigV1;
  onConfigChange?(config: SharedLlmConfigV1): void;
  configStore?: LlmConfigStore;
  fetchModels?: ModelListFetcher;
  fetchVoices?: VoiceListFetcher;
  autoFetch?: boolean;
  onClose?(): void;
  initialTab?: LlmSettingsTab;
  /** Visible tabs, in display order. Defaults to all three. */
  tabs?: LlmSettingsTab[];
  /** Replace the default Sharing panel, without affecting Room services. */
  sharingPanel?: ComponentChildren | ((ctx: LlmSettingsSharingContext) => ComponentChildren);
  title?: string;
  className?: string;
}
function ProviderField({ label, value, commit, type = 'text' }: { label: string; value: string; commit(value: string): string | undefined; type?: string }) {
  const { t } = useSettingsI18n();
  const [draft, setDraft] = useState(value), [feedback, setFeedback] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout>>(), cancelled = useRef(false);
  useEffect(() => { setDraft(value); }, [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  function save(next: string) {
    if (cancelled.current) { cancelled.current = false; return; }
    if (next === value) return;
    const error = commit(next); setFeedback(error ?? t('field-saved'));
    clearTimeout(timer.current); if (!error) timer.current = setTimeout(() => setFeedback(''), 1200);
  }
  return <label class="provider-field"><span>{label}</span><span class="provider-field-control"><input type={type} value={draft} aria-invalid={!!feedback && feedback !== t('field-saved')} onInput={event => { setDraft(event.currentTarget.value); setFeedback(''); }} onBlur={event => save(event.currentTarget.value)} onKeyDown={event => {
    if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelled.current = true; setDraft(value); setFeedback(''); event.currentTarget.blur(); }
  }} />{feedback && <small class={feedback === t('field-saved') ? 'provider-field-saved' : 'model-warning'} role="status">{feedback}</small>}</span></label>;
}
const LocalContext = createContext<LlmLocalSettings>({ tasks: {}, roomProvide: {}, recentModels: [] });
function ProviderCard({ provider, update, remove }: { provider: LlmProviderV1; update(patch: Partial<LlmProviderV1>): string | undefined; remove(): void }) {
  const { t } = useSettingsI18n(), local = useContext(LocalContext);
  const room = providerKind(provider) === 'room', [expanded, setExpanded] = useState(false);
  const { status, updatedAt } = useNetworkConsumerStatusWithTimestamp(provider.enabled !== false && room ? roomIdFromBaseUrl(provider.baseUrl) : '');
  useEffect(() => {
    const focus = (event: Event) => { if ((event as CustomEvent<string>).detail !== provider.id) return; setExpanded(true); document.querySelector<HTMLButtonElement>(`[data-provider-id="${CSS.escape(provider.id)}"] .provider-card-summary`)?.focus({ preventScroll: true }); };
    window.addEventListener('mistai-focus-provider', focus); return () => window.removeEventListener('mistai-focus-provider', focus);
  }, [provider.id]);
  return <article class={`provider-card ${provider.enabled === false ? 'provider-disabled' : ''}`} data-provider-id={provider.id}>
    <div class="provider-card-heading"><Switch checked={provider.enabled !== false} onChange={enabled => update({ enabled })} label={`${provider.label} ${t('models-enabled')}`} tip={t('models-enabled')} />
      <button type="button" class="provider-card-summary" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}><span class="provider-kind">{room ? t('connection-room') : 'HTTP'}</span><span class="provider-card-name"><strong title={provider.label || provider.baseUrl}>{provider.label || provider.baseUrl}</strong><span class="provider-card-meta" title={room ? roomIdFromBaseUrl(provider.baseUrl) : provider.baseUrl}>{room ? roomIdFromBaseUrl(provider.baseUrl) : provider.baseUrl}</span></span><ChevronDown size={16} class="disclosure-chevron" /></button>
      <ProviderStatus provider={provider} status={status} updatedAt={updatedAt} provide={local.roomProvide[provider.id]?.enabled ?? false} />
    </div><AnimatedDisclosure open={expanded}><div class="provider-card-body">
      <ProviderField label={t('provider-label')} value={provider.label} commit={label => update({ label })} />
      <ProviderField label={t(room ? 'room-id' : 'connection-base-url')} value={room ? roomIdFromBaseUrl(provider.baseUrl) : provider.baseUrl} commit={value => update({ baseUrl: room ? (value.trim() ? networkProviderBaseUrl(value) : '') : value.trim() })} />
      {!room && <ProviderField label={t('connection-api-key')} value={provider.apiKey} type="password" commit={apiKey => update({ apiKey })} />}
      <div class="provider-card-actions"><button type="button" class="danger-button" onClick={() => { if (confirm(t('provider-delete-confirm'))) remove(); }}>{t('provider-delete')}</button></div>
    </div></AnimatedDisclosure></article>;
}
// Speed presets for the TTS row; '' is the provider default (no speed sent). A stored custom value stays selectable.
const TTS_SPEEDS = [0.75, 1, 1.25, 1.5, 2];
function ttsSpeedOptions(current?: number): string[] {
  const speeds = isTtsSpeed(current) && !TTS_SPEEDS.includes(current) ? [...TTS_SPEEDS, current].sort((a, b) => a - b) : TTS_SPEEDS;
  return ['', ...speeds.map(String)];
}
function VoiceRows({ config, voice, mic, recent, saveVoice, remember }: { config: SharedLlmConfigV1; voice?: LlmSettingsVoiceAdapter; mic?: LlmSettingsMicAdapter; recent: ModelRefV1[]; saveVoice(kind: 'tts' | 'stt', value: VoiceConfigV1): void; remember(ref?: ModelRefV1): void }) {
  const { t } = useSettingsI18n(), statuses = useLiveModels(config.providers);
  const { fetchVoices, autoFetch } = useLlmEnvironment();
  const tts = voice?.tts?.get?.() ?? config.tts, provider = config.providers.find(p => p.id === (tts?.providerId ?? config.defaultModel?.providerId));
  const engine = !tts?.model ? 'browser' : provider && isNetworkProviderBaseUrl(provider.baseUrl) ? 'network' : 'api';
  const [fetched, setFetched] = useState<string[]>([]);
  const [phase, setPhase] = useState<'idle' | 'fetching' | 'ok' | 'error'>('idle');
  const request = useRef<AbortController>();
  const canFetch = engine === 'api' && !!provider && provider.enabled !== false;
  function fetchList() {
    if (!canFetch || !provider) return;
    request.current?.abort();
    const controller = request.current = new AbortController();
    setPhase('fetching');
    const fail = () => { if (!controller.signal.aborted) setPhase('error'); };
    try {
      // Don't defer this call: the host may need the click's user activation.
      void fetchVoices(provider, { signal: controller.signal }).then(values => {
        if (!controller.signal.aborted) { setFetched(values); setPhase('ok'); }
      }, fail);
    } catch { fail(); }
  }
  useLayoutEffect(() => {
    setFetched([]); setPhase('idle');
    const timer = autoFetch && canFetch ? setTimeout(fetchList, 300) : undefined;
    return () => { request.current?.abort(); request.current = undefined; clearTimeout(timer); };
  }, [engine, provider?.id, provider?.baseUrl, provider?.apiKey, provider?.enabled, fetchVoices, autoFetch]);
  const voices = buildTtsVoiceOptionValues(resolveTtsVoiceOptions({ engine, consumerStatus: statuses[provider?.id ?? ''], fetchedApiVoices: fetched, adapterVoiceOptions: voice?.tts?.voiceOptions }), tts?.voice ?? '');
  return <>{(['tts', 'stt'] as const).map(kind => {
    if (!voice?.[kind]) return null;
    const value = voice[kind]?.get?.() ?? config[kind];
    return <><div class="provider-task-row"><span data-tip={t(`voice-${kind}-tip`)}>{t(`voice-${kind}-heading`)}</span><ModelPicker providers={config.providers} recent={recent} label={t(`voice-${kind}-model-label`)} voice clearLabel={t('voice-model-browser-option')} value={value?.model ? { providerId: value.providerId ?? config.defaultModel?.providerId ?? '', model: value.model } : undefined} onChange={ref => { saveVoice(kind, { ...value, providerId: ref?.providerId, model: ref?.model ?? '' }); remember(ref); }} /></div>
      {kind === 'tts' && engine !== 'browser' && <div class="provider-task-row"><span>{t('voice-tts-voice-label')}</span><div><ChoicePicker label={t('voice-tts-voice-label')} value={tts?.voice ?? ''} options={voices.map(value => ({ value, label: value || t('voice-provider-default-option') }))} onChange={value => saveVoice('tts', { ...tts, model: tts?.model ?? '', voice: value })} />{!autoFetch && canFetch && <button type="button" class="link-button voice-fetch-button" disabled={phase === 'fetching'} onClick={fetchList}>{t(phase === 'fetching' ? 'models-fetching' : phase === 'idle' ? 'voices-fetch' : 'voices-refetch')}</button>}{!autoFetch && phase === 'error' && <small role="status">{t('models-fetch-failed')}</small>}</div></div>}
      {kind === 'tts' && <div class="provider-task-row"><span>{t('voice-tts-speed-label')}</span><ChoicePicker className="tts-speed-picker" label={t('voice-tts-speed-label')} value={isTtsSpeed(tts?.speed) ? String(tts.speed) : ''} options={ttsSpeedOptions(tts?.speed).map(value => ({ value, label: value ? `${value}×` : t('voice-provider-default-option') }))} onChange={value => saveVoice('tts', { ...tts, model: tts?.model ?? '', speed: value ? Number(value) : undefined })} /></div>}</>;
  })}{mic && <div class="provider-task-row"><span>{t('voice-mic-label')}</span><ChoicePicker className="mic-picker" label={t('voice-mic-label')} value={mic.deviceId} options={[{ value: '', label: t('voice-mic-default-option') }, ...(mic.devices ?? []).map((device, index) => ({ value: device.deviceId, label: device.label || t('voice-mic-fallback-label', { index: index + 1 }) }))]} onChange={mic.onChange} /></div>}{mic?.labelsHidden && <p class="hint">{t('voice-mic-permission-hint')} <button class="link-button" onClick={() => void mic.onUnlockLabels?.()}>{t('voice-mic-permission-button')}</button></p>}</>;
}
export function LlmSettings(props: LlmSettingsProps) {
  const surface = useRef<HTMLElement>(null);
  // Stable adapter for controlled config. Keep pending writes visible until
  // the host delivers its next snapshot so concurrent cache writes compose.
  const latest = useRef({ config: props.config, propConfig: props.config, onChange: props.onConfigChange });
  if (latest.current.propConfig !== props.config) {
    latest.current.config = latest.current.propConfig = props.config;
  }
  latest.current.onChange = props.onConfigChange;
  const listeners = useMemo(() => new Set<() => void>(), []);
  const controlledStore = useMemo<LlmConfigStore>(() => ({
    get: () => latest.current.config ?? null,
    set(value) {
      if (!latest.current.onChange) return;
      const config = { ...value, updatedAt: new Date().toISOString() };
      latest.current.config = config;
      latest.current.onChange(config);
      listeners.forEach(cb => cb());
    },
    subscribe(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
  }), [listeners]);
  useLayoutEffect(() => { listeners.forEach(cb => cb()); }, [props.config, listeners]);
  const store = props.configStore ?? (props.config ? controlledStore : undefined);
  return <LlmEnvironmentProvider store={store} fetchModels={props.fetchModels} fetchVoices={props.fetchVoices} autoFetch={props.autoFetch}><SettingsI18nContext.Provider value={{ locale: props.locale ?? 'en', messages: props.messages, surface }}><SettingsContent {...props} surface={surface} /></SettingsI18nContext.Provider></LlmEnvironmentProvider>;
}
function SettingsContent(props: LlmSettingsProps & { surface: { current: HTMLElement | null } }) {
  const { t } = useSettingsI18n(), state = useLlmConfig(), config = state.config;
  const { catalog, autoFetch } = useLlmEnvironment();
  useModelFetchStatus();
  const localRef = useRef(props.localSettings.get()); localRef.current = props.localSettings.get();
  const [, render] = useState(0), local = localRef.current;
  useEffect(() => props.localSettings.subscribe?.(() => render(n => n + 1)), [props.localSettings]);
  useEffect(() => { if (autoFetch) void catalog.revalidate(); }, [catalog, autoFetch]);
  const tabs = visibleTabs(props.tabs), prefix = useTabPrefix();
  const [selectedTab, setTab] = useState(props.initialTab ?? 'connection');
  const tab = tabs.includes(selectedTab) ? selectedTab : tabs[0];
  useLayoutEffect(() => { if (selectedTab !== tab) setTab(tab); }, [selectedTab, tab]);
  const dialog = useRef<HTMLElement>(null), animation = useRef<Animation | null>(null), previousHeight = useRef<number | null>(null), overlayPressStarted = useRef(false);
  function selectTab(id: LlmSettingsTab) {
    if (tab === id) return;
    previousHeight.current = dialog.current?.getBoundingClientRect().height ?? null;
    if (dialog.current) dialog.current.scrollTop = 0;
    setTab(id);
  }
  useEffect(() => {
    const reset = () => { overlayPressStarted.current = false; }; document.addEventListener('pointerdown', reset, true);
    const media = matchMedia('(prefers-reduced-motion: reduce)'), stop = () => { animation.current?.cancel(); animation.current = null; }; media.addEventListener('change', stop);
    return () => { document.removeEventListener('pointerdown', reset, true); media.removeEventListener('change', stop); stop(); };
  }, []);
  useLayoutEffect(() => {
    const from = previousHeight.current; previousHeight.current = null; animation.current?.cancel(); animation.current = null; const element = dialog.current;
    if (!element || from === null || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const to = element.getBoundingClientRect().height; if (Math.abs(to - from) < 1) return;
    const next = element.animate([{ height: `${from}px` }, { height: `${to}px` }], motionOptions(element)); animation.current = next; next.onfinish = () => { if (animation.current === next) animation.current = null; };
  }, [tab]);
  function editLocal(mutate: (value: LlmLocalSettings) => void) { const value = structuredClone(localRef.current); mutate(value); localRef.current = value; props.localSettings.set(value); render(n => n + 1); }
  function remember(ref?: ModelRefV1) { if (ref) editLocal(value => { value.recentModels = [ref, ...value.recentModels.filter(r => r.providerId !== ref.providerId || r.model !== ref.model)].slice(0, 8); }); }
  function save(mutate: (value: SharedLlmConfigV1) => void) { state.save(mutate); }
  function add(label: string, patch?: Partial<Omit<LlmProviderV1, 'id'>>) { let id = ''; save(value => { id = createProvider(value, label); if (patch) patchProvider(value, id, patch); }); if (autoFetch) void catalog.refresh(id, { force: true }); return id; }
  function update(id: string, patch: Partial<LlmProviderV1>): string | undefined {
    const old = config.providers.find(p => p.id === id);
    if (patch.baseUrl !== undefined) {
      if (old && providerKind(old) === 'room') {
        const roomId = roomIdFromBaseUrl(patch.baseUrl); if (!roomId) return t('room-id-invalid');
        const existing = config.providers.find(p => p.id !== id && providerKind(p) === 'room' && roomIdFromBaseUrl(p.baseUrl) === roomId);
        if (existing) { focusProviderCard(existing.id); return t('connection-room-duplicate'); }
      } else { try { const url = new URL(patch.baseUrl); if (!['http:', 'https:'].includes(url.protocol)) return t('field-invalid'); } catch { return t('field-invalid'); } }
    }
    const refresh = old && ((patch.baseUrl !== undefined && patch.baseUrl !== old.baseUrl) || (patch.apiKey !== undefined && patch.apiKey !== old.apiKey) || (patch.enabled === true && old.enabled === false));
    save(value => patchProvider(value, id, patch)); if (autoFetch && refresh) void catalog.refresh(id, { force: true }); return undefined;
  }
  const settings = { ...local, providers: config.providers, defaultModel: config.defaultModel }, providerRows = useAnimatedItems(config.providers), picker = { providers: config.providers, recent: local.recentModels };
  const content = <section ref={element => { dialog.current = element; props.surface.current = element; }} class={`mistai-surface mistai-settings settings-modal provider-room-settings ${props.className ?? ''}`} role={props.onClose ? 'dialog' : undefined} aria-modal={props.onClose ? 'true' : undefined} aria-label={props.title ?? t('settings')}>
    <div class="modal-heading"><h2>{props.title ?? t('settings')}</h2>{props.onClose && <button type="button" class="icon-button" aria-label={t('close-settings')} onClick={props.onClose}><X size={20} /></button>}</div>
    {props.headerSection}
    {tabs.length > 1 && <SettingsTabs prefix={prefix} tabs={tabs} active={tab} label={t('settings')} labelFor={id => t(`settings-tab-${id}`)} onSelect={selectTab} />}
    {tabs.map(id => {
      const panel = tabs.length > 1 ? tabPanelProps(prefix, id) : { role: 'region' as const, 'aria-label': t(`settings-tab-${id}`) };
      // Keep every aria-controls target present, but mount only the selected
      // content so inactive tabs don't start discovery or retain popovers.
      if (id !== tab) return <div key={id} {...panel} hidden />;
      return id === 'connection' ? <div key={id} class="provider-list" {...panel} tabIndex={tabs.length > 1 ? 0 : undefined}><div class="connections-header"><strong>{t('settings-tab-connection')}</strong><AddConnectionPopup providers={config.providers} onAddProvider={add} onUpdateProvider={update} /></div>{providerRows.map(({ item: provider, phase }) => <div key={provider.id} class={`settings-motion-item ${phase}`} inert={phase === 'leaving'}><ProviderCard provider={provider} update={patch => update(provider.id, patch)} remove={() => save(value => deleteProvider(value, provider.id))} /></div>)}</div> : id === 'sharing' ? <div key={id} class="sharing-panel" {...panel} tabIndex={tabs.length > 1 ? 0 : undefined}>{props.sharingPanel !== undefined ? (typeof props.sharingPanel === 'function' ? props.sharingPanel({ config }) : props.sharingPanel) : <SharingPanel settings={settings} onSetRoomProvide={(id, provide) => editLocal(value => { value.roomProvide[id] = provide; })} onAddProvider={add} onUpdateProvider={update} />}</div> : <div key={id} class="provider-tasks" {...panel} tabIndex={tabs.length > 1 ? 0 : undefined}>
      <div class="provider-task-row"><span data-tip={t('models-default')}>{t('models-default')}</span><ModelPicker {...picker} name="default-model" label={t('models-default')} value={config.defaultModel} onChange={ref => { save(value => setDefaultModel(value, ref)); remember(ref); }} /></div>
      {props.tasks.map(task => <div key={task.id} class={`provider-task-row ${task.reasoning ? 'with-effort' : ''}`}><span data-tip={task.tip} title={task.tip}>{task.label}</span><ModelPicker {...picker} name={task.id} label={task.label} inheritedValue={config.defaultModel} value={local.tasks[task.id]?.ref} clearLabel={t('models-follow')} onChange={ref => { editLocal(value => { value.tasks[task.id] = { reasoningEffort: value.tasks[task.id]?.reasoningEffort ?? 'none', ref }; }); remember(ref); }} />{task.reasoning && <ReasoningPicker value={local.tasks[task.id]?.reasoningEffort ?? 'none'} label={`${task.label} ${t('models-effort')}`} onChange={effort => editLocal(value => { value.tasks[task.id] = { ...value.tasks[task.id], reasoningEffort: effort }; })} />}</div>)}
      <VoiceRows config={config} voice={props.voice} mic={props.mic} recent={local.recentModels} remember={remember} saveVoice={(kind, value) => { if (props.voice?.[kind]?.set) { props.voice[kind]!.set!(value); render(n => n + 1); } else save(config => setVoiceConfig(config, kind, value)); }} />
    </div>;
    })}{typeof props.extraSections === 'function' ? props.extraSections(tab) : props.extraSections}
  </section>;
  return <LocalContext.Provider value={local}>{props.onClose ? <div class="modal-layer settings-layer mistai-settings-layer" onPointerDown={event => { overlayPressStarted.current = event.target === event.currentTarget; }} onClick={event => { const close = overlayPressStarted.current && event.target === event.currentTarget; overlayPressStarted.current = false; if (close) props.onClose?.(); }}>{content}</div> : content}</LocalContext.Provider>;
}

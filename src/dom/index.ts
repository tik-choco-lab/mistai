import { h, render } from 'preact';
import { useLayoutEffect, useMemo, useRef } from 'preact/hooks';
import { LlmSettings } from '../preact/settings.js';
import type { LlmSettingsBaseProps, LlmSettingsSharingContext, LlmSettingsTab } from '../preact/settings-types.js';

export type { LlmConfigStore, LlmProviderV1, ModelRef, ModelRefV1, SharedLlmConfigV1, VoiceConfigV1 } from '../llm-config.js';
export type { ModelListFetcher } from '../model-catalog.js';
export type { VoiceListFetcher, RoomProvideV1 } from '../room-provider.js';
export type { LlmSettingsSharingContext, LlmSettingsTab } from '../preact/settings-types.js';
export type { LlmSettingsLocale, LlmSettingsMessages } from '../preact/settings-messages.js';
export type { LlmLocalSettings, LlmSettingsLocalAdapter, LlmSettingsTask, LlmSettingsVoiceAdapter, LlmSettingsMicAdapter, TaskModelV1, ReasoningEffort, RoomProvide, ProviderSettings } from '../preact/types.js';

/** Render into a library-owned container; optionally return a cleanup function. */
export type DomSlot<C = void> = (container: HTMLElement, ctx: C) => void | (() => void);

export interface DomLlmSettingsProps extends LlmSettingsBaseProps {
  headerSection?: DomSlot;
  extraSections?: DomSlot<{ tab: LlmSettingsTab }>;
  sharingPanel?: DomSlot<LlmSettingsSharingContext>;
}

export interface DomLlmSettingsHandle {
  update(patch: Partial<DomLlmSettingsProps>): void;
  unmount(): void;
}

function Slot<C>({ slot, ctx }: { slot: DomSlot<C>; ctx: C }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = ref.current!;
    const cleanup = slot(container, ctx);
    return () => {
      try { cleanup?.(); }
      finally { container.replaceChildren(); }
    };
  }, [slot, ctx]);
  return h('div', { ref });
}

function ExtraSlot({ slot, tab }: { slot: DomSlot<{ tab: LlmSettingsTab }>; tab: LlmSettingsTab }) {
  const ctx = useMemo(() => ({ tab }), [tab]);
  return h(Slot<{ tab: LlmSettingsTab }>, { slot, ctx });
}

function SharingSlot({ slot, config }: { slot: DomSlot<LlmSettingsSharingContext>; config: LlmSettingsSharingContext['config'] }) {
  const ctx = useMemo(() => ({ config }), [config]);
  return h(Slot<LlmSettingsSharingContext>, { slot, ctx });
}

/** Mount settings in a dedicated host element; no Preact installation is needed. */
export function mountLlmSettings(target: HTMLElement, props: DomLlmSettingsProps): DomLlmSettingsHandle {
  let current = { ...props };
  let mounted = true;
  function draw() {
    const { headerSection, extraSections, sharingPanel, ...base } = current;
    render(h(LlmSettings, {
      ...base,
      headerSection: headerSection && h(Slot<void>, { slot: headerSection, ctx: undefined }),
      extraSections: extraSections && ((tab: LlmSettingsTab) => h(ExtraSlot, { slot: extraSections, tab })),
      sharingPanel: sharingPanel && (({ config }: LlmSettingsSharingContext) => h(SharingSlot, { slot: sharingPanel, config })),
    }), target);
  }
  draw();
  return {
    update(patch) {
      if (!mounted) return;
      current = { ...current, ...patch };
      draw();
    },
    unmount() {
      if (!mounted) return;
      mounted = false;
      render(null, target);
    },
  };
}

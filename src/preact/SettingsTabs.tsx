import type { ComponentChildren } from 'preact';
import { useId, useState } from 'preact/hooks';

let nextInstance = 0;
/** Preact's useId is root-local; distinguish independently mounted roots too. */
export function useTabPrefix() {
  const id = useId();
  const [instance] = useState(() => ++nextInstance);
  return `mistai-${id}-${instance}`;
}
export function tabId(prefix: string, tab: string) { return `${prefix}-tab-${tab}`; }
export function panelId(prefix: string, tab: string) { return `${prefix}-panel-${tab}`; }
export function tabPanelProps(prefix: string, tab: string) {
  return { role: 'tabpanel' as const, id: panelId(prefix, tab), 'aria-labelledby': tabId(prefix, tab) };
}

/** Horizontal tabs with automatic activation and roving tabindex. */
export function SettingsTabs<T extends string>({ prefix, tabs, active, label, labelFor, onSelect, className = '' }: {
  prefix: string; tabs: readonly T[]; active: T; label: string;
  labelFor(tab: T): ComponentChildren; onSelect(tab: T): void; className?: string;
}) {
  return <div class={`settings-tab-bar ${className}`} role="tablist" aria-label={label} style={{ '--settings-tab-count': tabs.length }}>
    <span class="settings-tab-highlight" aria-hidden="true" style={{ transform: `translateX(${tabs.indexOf(active) * 100}%)` }} />
    {tabs.map((tab, index) => <button key={tab} type="button" role="tab" id={tabId(prefix, tab)} aria-controls={panelId(prefix, tab)} aria-selected={active === tab} tabIndex={active === tab ? 0 : -1} class={active === tab ? 'active' : ''} onClick={() => onSelect(tab)} onKeyDown={event => {
      let next: number;
      switch (event.key) {
        case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
        case 'ArrowRight': next = (index + 1) % tabs.length; break;
        case 'Home': next = 0; break;
        case 'End': next = tabs.length - 1; break;
        default: return;
      }
      event.preventDefault();
      const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
      onSelect(tabs[next]);
      buttons?.[next]?.focus();
    }}>{labelFor(tab)}</button>)}
  </div>;
}

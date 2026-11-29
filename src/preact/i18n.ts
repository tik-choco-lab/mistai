import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import { LLM_SETTINGS_MESSAGES, type LlmSettingsLocale, type LlmSettingsMessages } from './settings-messages.js';
export { LLM_SETTINGS_MESSAGES, type LlmSettingsLocale, type LlmSettingsMessages } from './settings-messages.js';
export const SettingsI18nContext = createContext<{ locale: LlmSettingsLocale; messages?: Partial<LlmSettingsMessages>; surface?: { current: HTMLElement | null } }>({ locale: 'en' });
export function useSettingsI18n() {
  const { locale, messages } = useContext(SettingsI18nContext);
  const table: Record<string, string | undefined> = { ...LLM_SETTINGS_MESSAGES[locale], ...messages };
  return { getUiLanguage: () => locale, t: (key: string, params: Record<string, string | number> = {}) => (table[key] ?? key).replace(/\{([^}]+)\}/g, (match, name: string) => params[name] === undefined ? match : String(params[name])) };
}

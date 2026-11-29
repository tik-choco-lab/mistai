import type { LlmConfigStore, SharedLlmConfigV1 } from '../llm-config.js';
import type { ModelListFetcher } from '../model-catalog.js';
import type { VoiceListFetcher } from '../room-provider.js';
import type { LlmSettingsLocale, LlmSettingsMessages } from './settings-messages.js';
import type { LlmSettingsLocalAdapter, LlmSettingsTask, LlmSettingsVoiceAdapter, LlmSettingsMicAdapter } from './types.js';

export type LlmSettingsTab = 'connection' | 'tasks' | 'sharing';
export interface LlmSettingsSharingContext { config: SharedLlmConfigV1; }

/** Framework-independent settings props shared by the Preact and DOM entry points. */
export interface LlmSettingsBaseProps {
  tasks: LlmSettingsTask[];
  localSettings: LlmSettingsLocalAdapter;
  voice?: LlmSettingsVoiceAdapter;
  mic?: LlmSettingsMicAdapter;
  locale?: LlmSettingsLocale;
  messages?: Partial<LlmSettingsMessages>;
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
  title?: string;
  className?: string;
}

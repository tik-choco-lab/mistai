import { useSettingsI18n } from './i18n.js'
import type { LlmProviderV1 } from '../llm-config.js'
import { useLlmEnvironment } from './environment.js'
import { useModelFetchStatus } from './hooks.js'

export function ModelFetchState({ provider }: { provider: LlmProviderV1 }) {
  const { t, getUiLanguage } = useSettingsI18n()
  const { catalog } = useLlmEnvironment()
  useModelFetchStatus()
  const status = catalog.status(provider)
  return <span class={`provider-count ${status?.phase === 'error' ? 'provider-fetch-error' : ''}`} role="status" data-fetch-state={provider.enabled === false ? 'disabled' : status?.phase ?? (provider.modelsFetchedAt ? 'ok' : 'cache')} title={status?.error}>
    {provider.enabled === false ? t('models-disabled') : status?.phase === 'fetching' ? t('models-fetching') : status?.phase === 'error' ? t('models-fetch-error') : provider.modelsFetchedAt ? t('models-ok', { count: provider.models?.length ?? 0 }) : t('models-count', { count: provider.models?.length ?? 0 })}
  </span>
}

/** Per-endpoint refresh: one click can request just that endpoint's permission. */
export function ModelRefreshButton({ provider }: { provider: LlmProviderV1 }) {
  const { t } = useSettingsI18n()
  const { catalog, autoFetch } = useLlmEnvironment()
  useModelFetchStatus()
  if (autoFetch || provider.enabled === false) return null
  const status = catalog.status(provider)
  const label = t(status?.phase === 'fetching' ? 'models-fetching' : provider.modelsFetchedAt || status ? 'models-refetch' : 'models-fetch')
  return <button type="button" class="link-button model-fetch-button" data-provider-id={provider.id} aria-label={`${provider.label}: ${label}`} disabled={status?.phase === 'fetching'} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation() }} onClick={() => { void catalog.refresh(provider, { force: true }) }}>{label}</button>
}

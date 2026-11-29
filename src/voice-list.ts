import { fetchVoices } from './openai.js';
import type { VoiceListFetcher } from './room-provider.js';

/** Adapt the legacy HTTP helper without changing its public signature. */
export const defaultVoiceListFetcher: VoiceListFetcher = (provider, { signal }) =>
  fetchVoices(provider.baseUrl, provider.apiKey, (url, init) =>
    signal.aborted ? Promise.reject(signal.reason) : fetch(url, { ...init, signal }));

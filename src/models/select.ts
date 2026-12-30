import type { AppConfig } from '../config.ts';
import { GeminiProvider } from './gemini.ts';
import type { FetchLike } from './gemini.ts';

/** Live with a Gemini provider when a key is set; otherwise setup mode with no provider at all. */
export type ProviderSelection =
  | { provider: GeminiProvider; mode: 'live'; reason: string }
  | { provider: null; mode: 'setup'; reason: string };

const KEY_VARS = 'TRIAGEFORGE_GEMINI_API_KEY / GEMINI_API_KEY';

export function selectProvider(
  config: AppConfig,
  deps: { fetch?: FetchLike; baseUrl?: string } = {},
): ProviderSelection {
  const apiKey = config.geminiApiKey;
  if (!apiKey) return { provider: null, mode: 'setup', reason: `no ${KEY_VARS} set` };

  return {
    provider: new GeminiProvider({
      apiKey,
      model: config.model,
      fallbackModel: config.fallbackModel,
      timeoutMs: config.llmTimeoutMs,
      fetch: deps.fetch,
      baseUrl: deps.baseUrl,
    }),
    mode: 'live',
    reason: `${KEY_VARS} set`,
  };
}

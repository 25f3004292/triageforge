import { loadConfig } from './config.ts';
import { getEnv } from './runtime.ts';
import { selectProvider } from './models/select.ts';
import type { ProviderSelection } from './models/select.ts';
import { SETUP_MESSAGE } from './models/geminiTriageModel.ts';

export function main(
  env: Record<string, string | undefined> = getEnv(),
): { selection: ProviderSelection; line: string } {
  const config = loadConfig(env);
  const selection = selectProvider(config);
  const line =
    selection.mode === 'live'
      ? `TriageForge starting in live mode (${selection.provider.name} provider, model ${selection.provider.model}, second choice on 429: ${config.fallbackModel})`
      : SETUP_MESSAGE;
  console.log(line);
  return { selection, line };
}

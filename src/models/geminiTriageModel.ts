// TriageModel on top of a ModelProvider (normally GeminiProvider): each agent's
// real system text and prompt go to the model; the structured input is never read.
import type { AppConfig } from '../config.ts';
import type { TriageModel, TriageModelRequest, TriageModelResponse } from '../agents/types.ts';
import { GeminiProvider } from './gemini.ts';
import type { FetchLike } from './gemini.ts';
import type { CompletionRequest, ModelProvider } from './types.ts';

export interface GeminiTriageModelOptions {
  temperature?: number;
  maxTokens?: number;
}

export class GeminiTriageModel implements TriageModel {
  readonly name: string;
  readonly #provider: ModelProvider;
  readonly #opts: GeminiTriageModelOptions;

  constructor(provider: ModelProvider, opts: GeminiTriageModelOptions = {}) {
    this.#provider = provider;
    this.#opts = opts;
    this.name = 'gemini:' + provider.model;
  }

  async complete(req: TriageModelRequest): Promise<TriageModelResponse> {
    const request: CompletionRequest = {
      agent: req.agent,
      system: req.system,
      messages: [{ role: 'user', content: req.prompt }, ...(req.history ?? [])],
      maxTokens: this.#opts.maxTokens ?? 8192,
    };
    if (this.#opts.temperature !== undefined) request.temperature = this.#opts.temperature;
    if (req.tools !== undefined) request.tools = req.tools;
    if (req.toolMode !== undefined) request.toolMode = req.toolMode;
    // Provider errors pass through unchanged so the resilience layer can classify them.
    const res = await this.#provider.complete(request);
    const out: TriageModelResponse = { text: res.text, model: res.model };
    if (res.toolCalls !== undefined) out.toolCalls = res.toolCalls;
    if (res.modelParts !== undefined) out.modelParts = res.modelParts;
    if (res.usage !== undefined) out.usage = res.usage;
    return out;
  }
}

export const MISSING_KEY_MESSAGE = 'Gemini API key missing: set TRIAGEFORGE_GEMINI_API_KEY or GEMINI_API_KEY';

/** Shown by the server, the page and the logs when no key is set (setup mode: nothing runs). */
export const SETUP_MESSAGE =
  'TriageForge needs a Google Gemini API key before it can triage anything. ' +
  'Get a free key at https://aistudio.google.com/apikey, then set TRIAGEFORGE_GEMINI_API_KEY or GEMINI_API_KEY ' +
  "(bash: GEMINI_API_KEY=your-key npm start; PowerShell: $env:GEMINI_API_KEY='your-key'; npm start) " +
  'and restart the server.' +
  ' Or enter your own Gemini key on the page; it is used only for that run and never saved.';

/** Builds a GeminiTriageModel from the config; throws when no key is set. */
export function createGeminiTriageModel(
  config: AppConfig,
  deps: { fetch?: FetchLike; baseUrl?: string } = {},
): GeminiTriageModel {
  const apiKey = config.geminiApiKey;
  if (!apiKey) throw new Error(MISSING_KEY_MESSAGE);
  return createGeminiTriageModelForKey(config, apiKey, deps);
}

/**
 * Builds a GeminiTriageModel with the given key instead of the configured one (a key a visitor
 * typed in for one run). The caller must drop the model after the run; the key is never logged.
 */
export function createGeminiTriageModelForKey(
  config: AppConfig,
  apiKey: string,
  deps: { fetch?: FetchLike; baseUrl?: string } = {},
): GeminiTriageModel {
  return new GeminiTriageModel(
    new GeminiProvider({
      apiKey,
      model: config.model,
      fallbackModel: config.fallbackModel,
      timeoutMs: config.llmTimeoutMs,
      fetch: deps.fetch,
      baseUrl: deps.baseUrl,
    }),
  );
}

/** Resilience timeout for live runs: longer than the provider's, so its abort fires first and cancels the fetch. */
export function liveResilienceTimeoutMs(config: AppConfig): number {
  return config.llmTimeoutMs + 5000;
}

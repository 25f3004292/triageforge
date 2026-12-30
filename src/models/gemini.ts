import { ProviderError } from './types.ts';
import type {
  ChatMessage,
  CompletionRequest,
  CompletionResponse,
  ModelProvider,
  ToolCall,
  ToolDeclaration,
} from './types.ts';
import { parseGoogleRetryDelay, parseRetryAfter } from './retryAfter.ts';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Default model id (TRIAGEFORGE_MODEL overrides it). */
export const GEMINI_DEFAULT_MODEL = 'gemini-3.8-flash';
/** Second choice, when the first model is at its limit (429), overloaded (503) or too slow. */
export const GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash-lite';
/** How long the first model is left alone after such an answer without a Retry-After, and at most. */
export const PRIMARY_REST_MS = 60_000;
export const PRIMARY_MAX_REST_MS = 60 * 60_000;
/** The part of the time limit that the first model may use while a second one is there. */
const PRIMARY_SHARE = 2 / 3;
/** With a second model to ask, nobody waits longer than this for the first one. */
export const PRIMARY_MAX_WAIT_MS = 20_000;
/** The second model normally answers in a few seconds; a stalled request is given up and sent again. */
export const FALLBACK_MAX_WAIT_MS = 25_000;
/** Models that were seen to accept JSON mode and function calling in one request. */
const JSON_WITH_TOOLS = new Set([GEMINI_FALLBACK_MODEL]);
export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';

export interface GeminiOptions {
  apiKey: string;
  model: string;
  fallbackModel?: string | null;
  timeoutMs: number;
  fetch?: FetchLike;
  baseUrl?: string;
}

const SAFETY_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
]);

function errorName(err: unknown): string {
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : 'Error';
}

function isAbortLike(err: unknown): boolean {
  const name = errorName(err);
  return name === 'AbortError' || name === 'TimeoutError';
}

function stripModelsPrefix(id: string): string {
  return id.startsWith('models/') ? id.slice('models/'.length) : id;
}

/** Resolve with the body text, or reject as soon as the signal aborts. */
function readBody(res: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
  return new Promise<string>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
      res.body?.cancel().catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });
    res.text().then(
      (t) => {
        signal.removeEventListener('abort', onAbort);
        resolve(t);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

interface GeminiPart {
  text?: unknown;
  thought?: unknown;
  functionCall?: { name?: unknown; args?: unknown; id?: unknown } | null;
}

interface GeminiReply {
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: unknown } | null>;
  promptFeedback?: { blockReason?: unknown };
  usageMetadata?: {
    promptTokenCount?: unknown;
    candidatesTokenCount?: unknown;
    thoughtsTokenCount?: unknown;
    totalTokenCount?: unknown;
  };
  modelVersion?: unknown;
}

function toContent(m: ChatMessage): { role: 'user' | 'model'; parts: unknown[] } {
  switch (m.role) {
    case 'model_turn':
      return { role: 'model', parts: m.parts };
    case 'tool_results':
      return {
        role: 'user',
        parts: m.results.map((r) => ({
          functionResponse: { name: r.name, response: r.response, ...(r.id ? { id: r.id } : {}) },
        })),
      };
    default:
      return { role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] };
  }
}

function toFunctionDeclaration(t: ToolDeclaration): Record<string, unknown> {
  return t.parameters === undefined
    ? { name: t.name, description: t.description }
    : { name: t.name, description: t.description, parameters: t.parameters };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toToolCalls(parts: GeminiPart[]): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const p of parts) {
    const fc = p?.functionCall;
    if (!fc || typeof fc !== 'object' || typeof fc.name !== 'string' || fc.name === '') continue;
    const call: ToolCall = { name: fc.name, args: isPlainObject(fc.args) ? fc.args : {} };
    if (typeof fc.id === 'string' && fc.id !== '') call.id = fc.id;
    calls.push(call);
  }
  return calls;
}

/**
 * Live provider for the Gemini REST generateContent API. The key is held in a
 * private field, sent only in the x-goog-api-key header and never surfaced.
 */
export class GeminiProvider implements ModelProvider {
  readonly name = 'gemini' as const;
  readonly model: string;
  readonly #apiKey: string;
  readonly #fallbackModel: string | null;
  readonly #timeoutMs: number;
  readonly #fetch: FetchLike;
  readonly #baseUrl: string;
  /** Until then the first model is not asked: it was at its limit, overloaded or too slow. */
  #primaryRestsUntil = 0;
  /** Failures in a row; each one doubles the rest, so a model that stays away is asked less and less. */
  #primaryFailures = 0;
  /** Which model wrote a turn. Its thoughtSignatures may be invalid on another model. */
  readonly #madeBy = new WeakMap<object, string>();

  constructor(opts: GeminiOptions) {
    this.#apiKey = opts.apiKey;
    this.model = opts.model;
    // An empty name means there is no second model.
    this.#fallbackModel = opts.fallbackModel || null;
    this.#timeoutMs = opts.timeoutMs;
    this.#fetch = opts.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.#baseUrl = (opts.baseUrl ?? GEMINI_BASE_URL).replace(/\/+$/, '');
  }

  /** Remove any echo of the key from text that came from outside. */
  #scrub(text: string): string {
    return this.#apiKey ? text.split(this.#apiKey).join('[redacted]') : text;
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const tools = req.tools ?? [];
    const withTools = tools.length > 0;
    const generationConfig: Record<string, unknown> = { maxOutputTokens: req.maxTokens ?? 8192 };
    if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
    const payload: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: req.system }] },
    };
    if (withTools) {
      payload.tools = [{ functionDeclarations: tools.map(toFunctionDeclaration) }];
      payload.toolConfig = { functionCallingConfig: { mode: req.toolMode ?? 'AUTO' } };
    }
    const started = Date.now();
    // One deadline for the whole call: the second model gets only what is left.
    const deadline = started + this.#timeoutMs;
    const primary = stripModelsPrefix(this.model);
    const second = this.#fallbackModel === null ? null : stripModelsPrefix(this.#fallbackModel);
    const fallback = second === primary ? null : second;
    const bodyFor = (modelId: string): string =>
      JSON.stringify({
        ...payload,
        // JSON mode together with function calling is only used where it was tried on the real API.
        generationConfig: !withTools || JSON_WITH_TOOLS.has(modelId) ? { responseMimeType: 'application/json', ...generationConfig } : generationConfig,
        contents: this.#messagesFor(req.messages, modelId, modelId === primary).map(toContent),
      });

    let reply: { parsed: GeminiReply; modelId: string };
    // An agent that started its tool calls on the second model finishes on it.
    const startedOnFallback = req.messages.some((m) => m.role === 'model_turn' && this.#madeBy.get(m.parts) === fallback);
    if (fallback !== null && (started < this.#primaryRestsUntil || startedOnFallback)) {
      reply = await this.#send(fallback, bodyFor(fallback), Math.min(deadline, Date.now() + FALLBACK_MAX_WAIT_MS));
    } else {
      try {
        // With a second model to ask, a stuck first one may not use up all the time.
        reply = await this.#send(primary, bodyFor(primary), fallback === null ? deadline : started + Math.min(Math.ceil(this.#timeoutMs * PRIMARY_SHARE), PRIMARY_MAX_WAIT_MS));
        this.#primaryFailures = 0;
      } catch (err) {
        if (fallback === null || !(err instanceof ProviderError) || !(err.status === 429 || err.status === 503 || err.code === 'timeout')) throw err;
        const rest = err.retryAfterMs ?? PRIMARY_REST_MS * 2 ** Math.min(this.#primaryFailures++, 10);
        this.#primaryRestsUntil = Date.now() + Math.min(rest, PRIMARY_MAX_REST_MS);
        try {
          reply = await this.#send(fallback, bodyFor(fallback), Math.min(deadline, Date.now() + FALLBACK_MAX_WAIT_MS));
        } catch (err2) {
          // Both limited: the next try can work as soon as one of them answers again.
          if (err2 instanceof ProviderError && err2.status === 429 && err.status === 429) {
            throw (err2.retryAfterMs ?? Infinity) <= (err.retryAfterMs ?? Infinity) ? err2 : err;
          }
          throw err2;
        }
      }
    }
    return this.#toResponse(reply.parsed, reply.modelId, started);
  }

  /** Tool calls made by another model are retold as text, so any model can go on from there. */
  #messagesFor(messages: ChatMessage[], modelId: string, isPrimary: boolean): ChatMessage[] {
    const foreign = messages.some((m) => {
      if (m.role !== 'model_turn') return false;
      const maker = this.#madeBy.get(m.parts);
      return maker === undefined ? !isPrimary : maker !== modelId;
    });
    if (!foreign) return messages;
    return messages.map((m): ChatMessage => {
      if (m.role === 'model_turn') {
        const calls = toToolCalls(m.parts as GeminiPart[]).map((c) => `${c.name}(${JSON.stringify(c.args)})`);
        return { role: 'assistant', content: `I called these tools: ${calls.join('; ')}` };
      }
      if (m.role === 'tool_results') {
        return { role: 'user', content: `Results of these tool calls:\n${m.results.map((x) => `${x.name}: ${JSON.stringify(x.response)}`).join('\n')}` };
      }
      return m;
    });
  }

  /** One HTTP call to one model id; returns the parsed 2xx body. */
  async #send(modelId: string, body: string, deadline: number): Promise<{ parsed: GeminiReply; modelId: string }> {
    const url = `${this.#baseUrl}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
    const remaining = deadline - Date.now();
    const timedOut = (err: unknown): ProviderError =>
      new ProviderError(`Gemini request timed out (${errorName(err)} after ${Math.max(0, remaining)} ms)`, {
        retryable: true,
        code: 'timeout',
      });
    if (remaining <= 0) throw timedOut(new DOMException('deadline reached', 'TimeoutError'));
    const signal = AbortSignal.timeout(remaining);

    let res: Response;
    try {
      res = await this.#fetch(url, {
        method: 'POST',
        headers: { 'x-goog-api-key': this.#apiKey, 'content-type': 'application/json' },
        body,
        signal,
      });
    } catch (err) {
      // The original error is not attached as cause: it could reference request details.
      if (isAbortLike(err) || signal.aborted) throw timedOut(err);
      throw new ProviderError(`Gemini request failed (${errorName(err)})`, { retryable: true, code: 'network' });
    }

    let raw: string;
    try {
      raw = await readBody(res, signal);
    } catch (err) {
      if (isAbortLike(err) || signal.aborted) throw timedOut(err);
      throw new ProviderError(`Gemini response could not be read (${errorName(err)})`, {
        retryable: true,
        code: 'network',
      });
    }

    if (!res.ok) {
      let detail = '';
      let errBody: unknown;
      try {
        errBody = JSON.parse(raw);
        const msg = (errBody as { error?: { message?: unknown } } | null)?.error?.message;
        if (typeof msg === 'string' && msg.trim() !== '') detail = `: ${this.#scrub(msg).slice(0, 300)}`;
      } catch {
        // Non-JSON error body: report only the status.
      }
      const retryAfterMs = parseRetryAfter(res.headers.get('retry-after')) ?? parseGoogleRetryDelay(errBody);
      throw new ProviderError(`Gemini API returned HTTP ${res.status}${detail}`, {
        status: res.status,
        retryable: res.status === 429 || res.status >= 500,
        code: 'http',
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ProviderError('Gemini API returned a body that is not JSON', {
        status: res.status,
        retryable: false,
        code: 'bad_json',
      });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ProviderError('Gemini API returned a body that is not a JSON object', {
        status: res.status,
        retryable: false,
        code: 'bad_json',
      });
    }
    return { parsed: parsed as GeminiReply, modelId };
  }

  #toResponse(parsed: GeminiReply, modelId: string, started: number): CompletionResponse {
    const blockReason = parsed.promptFeedback?.blockReason;
    if (typeof blockReason === 'string' && blockReason !== '') {
      throw new ProviderError(`Gemini blocked the answer (${this.#scrub(blockReason).slice(0, 60)})`, {
        retryable: false,
        code: 'safety_block',
      });
    }
    const first = Array.isArray(parsed.candidates) ? parsed.candidates[0] : undefined;
    const finishReason = typeof first?.finishReason === 'string' ? first.finishReason : undefined;
    if (finishReason !== undefined && SAFETY_FINISH_REASONS.has(finishReason)) {
      throw new ProviderError(`Gemini blocked the answer (${finishReason})`, {
        retryable: false,
        code: 'safety_block',
      });
    }
    const rawParts = first?.content?.parts;
    const parts: GeminiPart[] = Array.isArray(rawParts) ? rawParts : [];
    const text = parts
      .filter((p) => p && p.thought !== true && typeof p.text === 'string')
      .map((p) => p.text as string)
      .join('');
    const toolCalls = toToolCalls(parts);
    if (!first || (text.trim() === '' && toolCalls.length === 0)) {
      const message =
        finishReason === 'MAX_TOKENS'
          ? 'Gemini returned no answer text (finishReason MAX_TOKENS: output token limit reached)'
          : `Gemini returned no answer text${finishReason ? ` (finishReason ${finishReason})` : ''}`;
      throw new ProviderError(message, { retryable: false, code: 'empty_answer' });
    }

    const out: CompletionResponse = {
      text,
      provider: 'gemini',
      model: typeof parsed.modelVersion === 'string' && parsed.modelVersion !== '' ? parsed.modelVersion : modelId,
      latencyMs: Date.now() - started,
    };
    if (toolCalls.length > 0) out.toolCalls = toolCalls;
    if (parts.length > 0) {
      out.modelParts = parts;
      this.#madeBy.set(parts, modelId);
    }
    const u = parsed.usageMetadata;
    if (u && typeof u.promptTokenCount === 'number' && typeof u.candidatesTokenCount === 'number') {
      const thoughts = typeof u.thoughtsTokenCount === 'number' ? u.thoughtsTokenCount : 0;
      const inputTokens = u.promptTokenCount;
      const outputTokens = u.candidatesTokenCount + thoughts;
      out.usage = {
        inputTokens,
        outputTokens,
        totalTokens: typeof u.totalTokenCount === 'number' ? u.totalTokenCount : inputTokens + outputTokens,
      };
    }
    return out;
  }
}

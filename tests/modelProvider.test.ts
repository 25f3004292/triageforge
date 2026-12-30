import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { loadConfig } from '../src/config.ts';
import type { AppConfig } from '../src/config.ts';
import { selectProvider } from '../src/models/select.ts';
import {
  GEMINI_BASE_URL,
  GEMINI_DEFAULT_MODEL,
  GEMINI_FALLBACK_MODEL,
  GeminiProvider,
} from '../src/models/gemini.ts';
import type { FetchLike, GeminiOptions } from '../src/models/gemini.ts';
import { parseGoogleRetryDelay, parseRetryAfter } from '../src/models/retryAfter.ts';
import { SETUP_MESSAGE } from '../src/models/geminiTriageModel.ts';
import { FakeProvider } from './support/fakeProvider.ts';
import { ProviderError } from '../src/models/types.ts';
import type { CompletionRequest } from '../src/models/types.ts';
import { classifyError } from '../src/resilience/retry.ts';
import { main } from '../src/main.ts';

const KEY = 'AIza-test-SECRET123';
const PRIMARY = 'gemini-3.8-flash';
const FALLBACK = 'gemini-3.5-flash-lite';

// Any test that forgets to inject a mock must not reach the network.
const noNetwork: FetchLike = async () => {
  throw new Error('real network must not be used in tests');
};

function config(over: Partial<AppConfig> = {}): AppConfig {
  return {
    model: PRIMARY,
    fallbackModel: FALLBACK,
    llmTimeoutMs: 60000,
    maxRunTokens: 200000,
    port: 3000,
    host: '0.0.0.0',
    runsPerVisitorPerDay: 10,
    runsPerDay: 100,
    trustProxy: 0,
    ...over,
  };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function okReply(text: string, extra: Record<string, unknown> = {}): Response {
  return jsonResponse(200, {
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    ...extra,
  });
}

function provider(fetch: FetchLike, over: Partial<GeminiOptions> = {}): GeminiProvider {
  return new GeminiProvider({ apiKey: KEY, model: PRIMARY, fallbackModel: null, timeoutMs: 5000, fetch, ...over });
}

const req: CompletionRequest = {
  agent: 'router',
  system: 'You are the router.',
  messages: [{ role: 'user', content: 'Triage these logs' }],
};

async function captureError(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof ProviderError, `expected ProviderError, got ${String(err)}`);
    assert.equal(err.name, 'ProviderError');
    assert.ok(!inspect(err, { depth: 5 }).includes(KEY), 'key leaked into inspect(err)');
    assert.ok(!String(err.message).includes(KEY), 'key leaked into the message');
    assert.equal(err.cause, undefined, 'no cause is attached');
    return err;
  }
  assert.fail('expected the call to reject');
}

function rateLimited(headers: Record<string, string> = {}, details: unknown[] = []): Response {
  return jsonResponse(
    429,
    { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded', details } },
    headers,
  );
}

function retryInfo(delay: string): unknown {
  return { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay };
}

describe('loadConfig', () => {
  test('defaults from an empty env', () => {
    assert.deepEqual(loadConfig({}), {
      geminiApiKey: undefined,
      model: PRIMARY,
      fallbackModel: FALLBACK,
      llmTimeoutMs: 60000,
      maxRunTokens: 200000,
      port: 3000,
      host: '0.0.0.0',
      runsPerVisitorPerDay: 10,
      runsPerDay: 100,
      trustProxy: 0,
      maxBodyBytes: 2_000_000,
    });
    assert.equal(GEMINI_DEFAULT_MODEL, PRIMARY);
    assert.equal(GEMINI_FALLBACK_MODEL, FALLBACK);
  });

  test('key precedence: TRIAGEFORGE_GEMINI_API_KEY over GEMINI_API_KEY; blank = unset; trimmed', () => {
    assert.equal(loadConfig({ TRIAGEFORGE_GEMINI_API_KEY: 'a', GEMINI_API_KEY: 'b' }).geminiApiKey, 'a');
    assert.equal(loadConfig({ GEMINI_API_KEY: ` ${KEY} ` }).geminiApiKey, KEY);
    assert.equal(loadConfig({ TRIAGEFORGE_GEMINI_API_KEY: ` ${KEY} ` }).geminiApiKey, KEY);
    assert.equal(loadConfig({ TRIAGEFORGE_GEMINI_API_KEY: '   ', GEMINI_API_KEY: 'b' }).geminiApiKey, 'b');
    assert.equal(loadConfig({ TRIAGEFORGE_GEMINI_API_KEY: '', GEMINI_API_KEY: '  ' }).geminiApiKey, undefined);
  });

  test('HOST is trimmed; empty or whitespace falls back to 0.0.0.0', () => {
    assert.equal(loadConfig({ HOST: '127.0.0.1' }).host, '127.0.0.1');
    assert.equal(loadConfig({ HOST: '  ::1  ' }).host, '::1');
    assert.equal(loadConfig({ HOST: '' }).host, '0.0.0.0');
    assert.equal(loadConfig({ HOST: '   ' }).host, '0.0.0.0');
  });

  test('PORT accepts integers 0..65535 and falls back to 3000 otherwise', () => {
    assert.equal(loadConfig({ PORT: '0' }).port, 0);
    assert.equal(loadConfig({ PORT: ' 8080 ' }).port, 8080);
    assert.equal(loadConfig({ PORT: '65535' }).port, 65535);
    assert.equal(loadConfig({ PORT: '65536' }).port, 3000);
    assert.equal(loadConfig({ PORT: '-1' }).port, 3000);
    assert.equal(loadConfig({ PORT: '80.5' }).port, 3000);
    assert.equal(loadConfig({ PORT: 'abc' }).port, 3000);
    assert.equal(loadConfig({ PORT: '' }).port, 3000);
  });

  test('there is no mode setting: TRIAGEFORGE_MODE is ignored', () => {
    const cfg = loadConfig({ TRIAGEFORGE_MODE: 'live' });
    assert.ok(!('mode' in cfg));
    assert.equal(cfg.geminiApiKey, undefined);
  });

  test('bad timeout falls back to 60000; model override is read', () => {
    assert.equal(loadConfig({ TRIAGEFORGE_LLM_TIMEOUT_MS: 'abc' }).llmTimeoutMs, 60000);
    assert.equal(loadConfig({ TRIAGEFORGE_LLM_TIMEOUT_MS: '0' }).llmTimeoutMs, 60000);
    assert.equal(loadConfig({ TRIAGEFORGE_LLM_TIMEOUT_MS: '-5' }).llmTimeoutMs, 60000);
    assert.equal(loadConfig({ TRIAGEFORGE_LLM_TIMEOUT_MS: '1500' }).llmTimeoutMs, 1500);
    assert.equal(loadConfig({ TRIAGEFORGE_MODEL: ' my-model ' }).model, 'my-model');
    assert.equal(loadConfig({ TRIAGEFORGE_MODEL: '  ' }).model, PRIMARY);
    assert.equal(loadConfig({ TRIAGEFORGE_MODEL: 'x' }).fallbackModel, FALLBACK);
  });
});

describe('selectProvider', () => {
  test('without key -> setup mode, no provider, reason names the Gemini vars', () => {
    const s = selectProvider(config(), { fetch: noNetwork });
    assert.equal(s.mode, 'setup');
    assert.equal(s.provider, null);
    assert.match(s.reason, /no TRIAGEFORGE_GEMINI_API_KEY/);
    assert.match(s.reason, /GEMINI_API_KEY/);
  });

  test('with key -> live/gemini, key not in reason or selection', () => {
    const s = selectProvider(config({ geminiApiKey: KEY }), { fetch: noNetwork });
    assert.equal(s.mode, 'live');
    assert.ok(s.provider instanceof GeminiProvider);
    assert.equal(s.provider.name, 'gemini');
    assert.equal(s.provider.model, PRIMARY);
    assert.ok(!s.reason.includes(KEY));
    assert.ok(!inspect(s, { depth: 5 }).includes(KEY));
  });

  test('live provider uses the injected fetch, baseUrl, timeout and fallback', async () => {
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(url);
      return urls.length === 1 ? rateLimited() : okReply('{"ok":true}');
    };
    const s = selectProvider(config({ geminiApiKey: KEY }), { fetch, baseUrl: 'http://127.0.0.1:9/' });
    assert.ok(s.mode === 'live');
    const res = await s.provider.complete(req);
    assert.deepEqual(urls, [
      `http://127.0.0.1:9/v1beta/models/${PRIMARY}:generateContent`,
      `http://127.0.0.1:9/v1beta/models/${FALLBACK}:generateContent`,
    ]);
    assert.equal(res.model, FALLBACK);
  });
});

describe('GeminiProvider (injected fetch)', () => {
  test('request: URL, key only in the header, body shape, no temperature by default', async () => {
    let calls = 0;
    const fetch: FetchLike = async (url, init) => {
      calls++;
      assert.equal(url, `${GEMINI_BASE_URL}/v1beta/models/${PRIMARY}:generateContent`);
      assert.ok(!url.includes(KEY), 'key must not be in the URL');
      assert.ok(!url.includes('key='), 'no key query parameter');
      assert.equal(init.method, 'POST');
      const headers = init.headers as Record<string, string>;
      assert.equal(headers['x-goog-api-key'], KEY);
      assert.equal(headers['content-type'], 'application/json');
      assert.ok(init.signal instanceof AbortSignal);
      assert.ok(!String(init.body).includes(KEY), 'key must not be in the body');
      const body = JSON.parse(String(init.body));
      assert.deepEqual(body, {
        systemInstruction: { parts: [{ text: 'You are the router.' }] },
        contents: [
          { role: 'user', parts: [{ text: 'Triage these logs' }] },
          { role: 'model', parts: [{ text: 'earlier answer' }] },
          { role: 'user', parts: [{ text: 'again' }] },
        ],
        generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 8192 },
      });
      assert.ok(!('temperature' in body.generationConfig));
      assert.ok(!('thinkingConfig' in body.generationConfig));
      return jsonResponse(200, {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'thinking...', thought: true }, { text: '{"a":' }, { text: '1}' }],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 34, totalTokenCount: 46 },
        modelVersion: 'gemini-3.8-flash-001',
      });
    };
    const res = await provider(fetch).complete({
      ...req,
      messages: [
        { role: 'user', content: 'Triage these logs' },
        { role: 'assistant', content: 'earlier answer' },
        { role: 'user', content: 'again' },
      ],
    });
    assert.equal(calls, 1);
    assert.equal(res.text, '{"a":1}');
    assert.equal(res.provider, 'gemini');
    assert.equal(res.model, 'gemini-3.8-flash-001');
    assert.deepEqual(res.usage, { inputTokens: 12, outputTokens: 34, totalTokens: 46 });
    assert.ok(res.latencyMs >= 0);
  });

  test('a leading models/ is stripped and the id is URL-encoded; baseUrl trailing slash ignored', async () => {
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(url);
      return okReply('{}');
    };
    await provider(fetch, { model: `models/${PRIMARY}` }).complete(req);
    await provider(fetch, { model: 'odd id', baseUrl: 'http://127.0.0.1:1/' }).complete(req);
    assert.deepEqual(urls, [
      `${GEMINI_BASE_URL}/v1beta/models/${PRIMARY}:generateContent`,
      'http://127.0.0.1:1/v1beta/models/odd%20id:generateContent',
    ]);
  });

  test('temperature and maxTokens are sent when set; model falls back to the used id; no usage', async () => {
    const fetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init.body));
      assert.equal(body.generationConfig.temperature, 0);
      assert.equal(body.generationConfig.maxOutputTokens, 200);
      return okReply('{"ok":1}', { usageMetadata: { promptTokenCount: 3 } });
    };
    const res = await provider(fetch).complete({ ...req, temperature: 0, maxTokens: 200 });
    assert.equal(res.model, PRIMARY);
    assert.equal(res.usage, undefined);
  });

  test('429 with a Retry-After header -> retryable, rate_limit, retryAfterMs from the header', async () => {
    const fetch: FetchLike = async () => rateLimited({ 'retry-after': '7' }, [retryInfo('30s')]);
    const err = await captureError(provider(fetch).complete(req));
    assert.equal(err.status, 429);
    assert.equal(err.retryable, true);
    assert.equal(err.code, 'http');
    assert.equal(err.retryAfterMs, 7000);
    assert.match(err.message, /^Gemini API returned HTTP 429: Quota exceeded/);
    const cls = classifyError(err);
    assert.equal(cls.reason, 'rate_limit');
    assert.equal(cls.retryAfterMs, 7000);
  });

  test("429 with RetryInfo '12s' and no header -> retryAfterMs 12000", async () => {
    const fetch: FetchLike = async () =>
      rateLimited({}, [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure' }, retryInfo('12s')]);
    const err = await captureError(provider(fetch).complete(req));
    assert.equal(err.retryAfterMs, 12000);
    assert.equal(classifyError(err).reason, 'rate_limit');
  });

  test('429 on the primary then a fallback success -> returned model is the fallback id', async () => {
    const urls: string[] = [];
    const bodies: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      urls.push(url);
      bodies.push(String(init.body));
      return urls.length === 1 ? rateLimited({ 'retry-after': '5' }) : okReply('{"from":"fallback"}');
    };
    const res = await provider(fetch, { fallbackModel: FALLBACK }).complete(req);
    assert.equal(urls.length, 2);
    assert.match(urls[1]!, new RegExp(`/models/${FALLBACK}:generateContent$`));
    assert.equal(bodies[0], bodies[1], 'the same request is sent to the fallback');
    assert.equal(res.model, FALLBACK);
    assert.equal(res.text, '{"from":"fallback"}');
  });

  test('double 429 -> the error of the model that answers again first', async () => {
    let n = 0;
    const fetch: FetchLike = async () => {
      n++;
      return n === 1 ? rateLimited({ 'retry-after': '3' }) : rateLimited({}, [retryInfo('20s')]);
    };
    const err = await captureError(provider(fetch, { fallbackModel: FALLBACK }).complete(req));
    assert.equal(n, 2);
    assert.equal(err.status, 429);
    assert.equal(err.retryAfterMs, 3000);

    let m = 0;
    const fetch2: FetchLike = async () => {
      m++;
      return m === 1 ? rateLimited({ 'retry-after': '9' }) : rateLimited({ 'retry-after': '1' });
    };
    assert.equal((await captureError(provider(fetch2, { fallbackModel: FALLBACK }).complete(req))).retryAfterMs, 1000);
  });

  test('503 (overloaded) goes to the fallback, and the first model then rests', async () => {
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(url.includes(FALLBACK) ? 'second' : 'first');
      return url.includes(FALLBACK) ? okReply('{}') : jsonResponse(503, { error: { code: 503, message: 'high demand' } });
    };
    const p = provider(fetch, { fallbackModel: FALLBACK });
    await p.complete(req);
    await p.complete(req);
    assert.deepEqual(urls, ['first', 'second', 'second']);
  });

  test('the first model is asked again after its Retry-After', async () => {
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(url.includes(FALLBACK) ? 'second' : 'first');
      return urls.length === 1 ? rateLimited({}, [retryInfo('0.05s')]) : okReply('{}');
    };
    const p = provider(fetch, { fallbackModel: FALLBACK });
    await p.complete(req);
    await new Promise((r) => setTimeout(r, 80));
    await p.complete(req);
    assert.deepEqual(urls, ['first', 'second', 'first']);
  });

  test('a limit in the middle of tool calls: the second model gets them as text and finishes', async () => {
    const seen: { model: string; contents: any[] }[] = [];
    const signed = { functionCall: { name: 'grep_logs', args: { patterns: ['x'] }, id: 'c1' }, thoughtSignature: 'sig-of-first' };
    const fetch: FetchLike = async (url, init) => {
      const model = url.includes(FALLBACK) ? 'second' : 'first';
      seen.push({ model, contents: JSON.parse(String(init.body)).contents });
      if (seen.length === 1) return jsonResponse(200, { candidates: [{ content: { role: 'model', parts: [signed] }, finishReason: 'STOP' }] });
      return model === 'first' ? rateLimited({ 'retry-after': '53000' }) : okReply('{"done":true}');
    };
    const p = provider(fetch, { fallbackModel: FALLBACK });
    const first = await p.complete(req);
    const next: CompletionRequest = {
      ...req,
      messages: [...req.messages, { role: 'model_turn', parts: first.modelParts! }, { role: 'tool_results', results: [{ name: 'grep_logs', id: 'c1', response: { total: 7 } }] }],
    };
    assert.equal((await p.complete(next)).text, '{"done":true}');
    assert.deepEqual(seen.map((x) => x.model), ['first', 'first', 'second']);
    assert.deepEqual(seen[1]!.contents[1].parts, [signed], 'its own turn goes back unchanged');
    const told = JSON.stringify(seen[2]!.contents);
    assert.ok(!told.includes('sig-of-first') && !told.includes('functionCall'));
    assert.match(seen[2]!.contents[1].parts[0].text, /grep_logs\(\{"patterns":\["x"\]\}\)/);
    assert.match(seen[2]!.contents[2].parts[0].text, /"total":7/);
  });

  test('no fallback when it equals the primary or is not set', async () => {
    for (const fallbackModel of [null, PRIMARY, `models/${PRIMARY}`]) {
      let n = 0;
      const fetch: FetchLike = async () => {
        n++;
        return rateLimited();
      };
      await captureError(provider(fetch, { fallbackModel }).complete(req));
      assert.equal(n, 1, `fallbackModel ${String(fallbackModel)}`);
    }
  });

  test('500 -> retryable, no fallback', async () => {
    let n = 0;
    const fetch: FetchLike = async () => {
      n++;
      return jsonResponse(500, { error: { code: 500, message: 'internal' } });
    };
    const err = await captureError(provider(fetch, { fallbackModel: FALLBACK }).complete(req));
    assert.equal(n, 1);
    assert.equal(err.status, 500);
    assert.equal(err.retryable, true);
    assert.equal(err.code, 'http');
    assert.equal(classifyError(err).reason, 'server');
  });

  test('400 -> fatal, no fallback, echoed key scrubbed, message capped', async () => {
    let n = 0;
    const fetch: FetchLike = async () => {
      n++;
      return jsonResponse(400, { error: { code: 400, message: `API key ${KEY} not valid. ${'x'.repeat(500)}` } });
    };
    const err = await captureError(provider(fetch, { fallbackModel: FALLBACK }).complete(req));
    assert.equal(n, 1);
    assert.equal(err.status, 400);
    assert.equal(err.retryable, false);
    assert.equal(err.code, 'http');
    assert.match(err.message, /\[redacted\]/);
    assert.ok(err.message.length <= 'Gemini API returned HTTP 400: '.length + 300);
  });

  test('non-JSON error body -> status only', async () => {
    const fetch: FetchLike = async () => new Response('<html>bad gateway</html>', { status: 502 });
    const err = await captureError(provider(fetch).complete(req));
    assert.equal(err.message, 'Gemini API returned HTTP 502');
    assert.equal(err.retryable, true);
  });

  test('safety block via promptFeedback.blockReason', async () => {
    const fetch: FetchLike = async () => jsonResponse(200, { promptFeedback: { blockReason: 'SAFETY' } });
    const err = await captureError(provider(fetch).complete(req));
    assert.equal(err.code, 'safety_block');
    assert.equal(err.retryable, false);
    assert.equal(err.message, 'Gemini blocked the answer (SAFETY)');
  });

  test('safety block via a first-candidate finishReason', async () => {
    for (const reason of ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY']) {
      const fetch: FetchLike = async () =>
        jsonResponse(200, { candidates: [{ content: { parts: [{ text: '{}' }] }, finishReason: reason }] });
      const err = await captureError(provider(fetch).complete(req));
      assert.equal(err.code, 'safety_block', reason);
      assert.equal(err.message, `Gemini blocked the answer (${reason})`);
      assert.equal(err.retryable, false);
    }
  });

  test('empty answer: no candidate, blank text, only thought parts', async () => {
    const bodies = [
      {},
      { candidates: [] },
      { candidates: [{ content: { parts: [{ text: '   ' }] }, finishReason: 'STOP' }] },
      { candidates: [{ content: { parts: [{ text: 'hmm', thought: true }] }, finishReason: 'STOP' }] },
      { candidates: [{ finishReason: 'STOP' }] },
    ];
    for (const b of bodies) {
      const fetch: FetchLike = async () => jsonResponse(200, b);
      const err = await captureError(provider(fetch).complete(req));
      assert.equal(err.code, 'empty_answer', JSON.stringify(b));
      assert.equal(err.retryable, false);
      assert.match(err.message, /^Gemini returned no answer text/);
    }
  });

  test('MAX_TOKENS with no text -> the exact message', async () => {
    const fetch: FetchLike = async () =>
      jsonResponse(200, {
        candidates: [{ content: { parts: [{ text: 'plan', thought: true }] }, finishReason: 'MAX_TOKENS' }],
      });
    const err = await captureError(provider(fetch).complete(req));
    assert.equal(err.code, 'empty_answer');
    assert.equal(err.message, 'Gemini returned no answer text (finishReason MAX_TOKENS: output token limit reached)');
  });

  test('2xx with a non-JSON body -> fatal bad_json', async () => {
    const fetch: FetchLike = async () => jsonResponse(200, '{not json');
    const err = await captureError(provider(fetch).complete(req));
    assert.equal(err.code, 'bad_json');
    assert.equal(err.retryable, false);
  });

  test('broken JSON inside the answer text is returned as is (left to the repair loop)', async () => {
    const fetch: FetchLike = async () => okReply('{"broken": ');
    assert.equal((await provider(fetch).complete(req)).text, '{"broken": ');
  });

  test('timeout during fetch (fetch honours the signal) -> timed out, retryable, timeout', async () => {
    const fetch: FetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal as AbortSignal;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    const started = Date.now();
    const err = await captureError(provider(fetch, { timeoutMs: 30 }).complete(req));
    assert.ok(Date.now() - started < 3000);
    assert.equal(err.code, 'timeout');
    assert.equal(err.retryable, true);
    assert.equal(err.status, undefined);
    assert.match(err.message, /^Gemini request timed out \(/);
    assert.equal(classifyError(err).reason, 'timeout');
  });

  test('timeout during the body read -> timed out, retryable, timeout', async () => {
    const fetch: FetchLike = async () => {
      // Headers arrive at once, but the body never finishes.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"candidates":'));
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const started = Date.now();
    const err = await captureError(provider(fetch, { timeoutMs: 30 }).complete(req));
    assert.ok(Date.now() - started < 3000);
    assert.equal(err.code, 'timeout');
    assert.equal(err.retryable, true);
    assert.match(err.message, /timed out/);
    assert.equal(classifyError(err).reason, 'timeout');
  });

  test('other network error -> retryable network, no status, key and cause not attached', async () => {
    const fetch: FetchLike = async () => {
      throw new TypeError(`fetch failed for key ${KEY}`);
    };
    const err = await captureError(provider(fetch).complete(req));
    assert.equal(err.retryable, true);
    assert.equal(err.code, 'network');
    assert.equal(err.status, undefined);
    assert.equal(classifyError(err).reason, 'network');
  });

  test('primary and fallback share one deadline: a slow 429 leaves the fallback only the rest', async () => {
    const timeoutMs = 400;
    const calls: string[] = [];
    const fetch: FetchLike = (url, init) => {
      calls.push(url);
      const signal = init.signal as AbortSignal;
      if (url.includes(encodeURIComponent(PRIMARY))) {
        // The primary answers 429 after about 60% of the timeout.
        return new Promise<Response>((resolve) => setTimeout(() => resolve(rateLimited()), timeoutMs * 0.6));
      }
      // The fallback never answers; it only honours the abort signal.
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    const started = Date.now();
    const err = await captureError(provider(fetch, { timeoutMs, fallbackModel: FALLBACK }).complete(req));
    const elapsed = Date.now() - started;
    assert.equal(calls.length, 2);
    assert.ok(calls[1]!.includes(encodeURIComponent(FALLBACK)));
    assert.equal(err.code, 'timeout');
    assert.equal(err.retryable, true);
    assert.match(err.message, /timed out/);
    assert.ok(elapsed >= timeoutMs - 50, `rejected too early (${elapsed} ms)`);
    assert.ok(elapsed < timeoutMs + 150, `took ${elapsed} ms: the fallback got a fresh timeout`);
  });

  test('a primary 429 that arrives after the deadline -> timeout, the fallback is not called', async () => {
    const timeoutMs = 50;
    const calls: string[] = [];
    const fetch: FetchLike = (url) => {
      calls.push(url);
      return new Promise<Response>((resolve) => setTimeout(() => resolve(rateLimited()), timeoutMs + 30));
    };
    const err = await captureError(provider(fetch, { timeoutMs, fallbackModel: FALLBACK }).complete(req));
    assert.equal(calls.length, 1);
    assert.equal(err.code, 'timeout');
    assert.equal(err.retryable, true);
    assert.match(err.message, /timed out/);
  });

  test('body-read failure that is not an abort -> network, retryable, no status', async () => {
    const fetch: FetchLike = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new TypeError(`socket reset for ${KEY}`));
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const err = await captureError(provider(fetch).complete(req));
    assert.equal(err.code, 'network');
    assert.equal(err.status, undefined);
    assert.equal(err.retryable, true);
    assert.equal(classifyError(err).reason, 'network');
  });

  test('provider object itself does not expose the key', () => {
    const p = provider(noNetwork);
    assert.ok(!inspect(p, { depth: 5 }).includes(KEY));
    assert.ok(!JSON.stringify(p).includes(KEY));
  });
});

describe('retryAfter helpers', () => {
  test('parseRetryAfter handles seconds, dates and junk', () => {
    const now = Date.parse('2026-12-23T00:00:00Z');
    assert.equal(parseRetryAfter(null, now), undefined);
    assert.equal(parseRetryAfter('7', now), 7000);
    assert.equal(parseRetryAfter(' 1.5 ', now), 1500);
    assert.equal(parseRetryAfter('0', now), 0);
    assert.equal(parseRetryAfter('3600', now), 60000);
    assert.equal(parseRetryAfter('Wed, 23 Dec 2026 00:00:30 GMT', now), 30000);
    assert.equal(parseRetryAfter('Wed, 23 Dec 2026 00:05:00 GMT', now), 60000);
    assert.equal(parseRetryAfter('Tue, 22 Dec 2026 23:00:00 GMT', now), 0);
    for (const junk of ['garbage', 'soon', '-5', '', '1e3', '1,5']) {
      assert.equal(parseRetryAfter(junk, now), undefined, JSON.stringify(junk));
    }
  });

  test('parseGoogleRetryDelay reads RetryInfo and clamps', () => {
    const body = (details: unknown[]): unknown => ({ error: { details } });
    assert.equal(parseGoogleRetryDelay(body([retryInfo('12s')])), 12000);
    assert.equal(parseGoogleRetryDelay(body([retryInfo('1.5s')])), 1500);
    assert.equal(parseGoogleRetryDelay(body([retryInfo('0s')])), 0);
    assert.equal(parseGoogleRetryDelay(body([retryInfo('3600s')])), 60000);
    assert.equal(parseGoogleRetryDelay(body([{ '@type': 'x.QuotaFailure' }, retryInfo('2s')])), 2000);
    assert.equal(parseGoogleRetryDelay(body([retryInfo('soon')])), undefined);
    assert.equal(parseGoogleRetryDelay(body([{ '@type': 'x.QuotaFailure', retryDelay: '2s' }])), undefined);
    assert.equal(parseGoogleRetryDelay(body([])), undefined);
    assert.equal(parseGoogleRetryDelay({ error: {} }), undefined);
    assert.equal(parseGoogleRetryDelay(null), undefined);
    assert.equal(parseGoogleRetryDelay('text'), undefined);
  });

  test("parseGoogleRetryDelay falls back to 'retry in Ns' in error.message; RetryInfo wins", () => {
    const msg = (message: string, details?: unknown[]): unknown => ({ error: { code: 429, message, ...(details ? { details } : {}) } });
    assert.equal(parseGoogleRetryDelay(msg('Quota exceeded. Please retry in 2.5s.')), 2500);
    assert.equal(parseGoogleRetryDelay(msg('Please retry in 23.456s.')), 23456);
    assert.equal(parseGoogleRetryDelay(msg('Please RETRY IN 500ms')), 500);
    assert.equal(parseGoogleRetryDelay(msg('Please retry in 3600s.')), 60000);
    assert.equal(parseGoogleRetryDelay(msg('Please retry in 2.5s.', [retryInfo('12s')])), 12000, 'RetryInfo wins');
    assert.equal(parseGoogleRetryDelay(msg('Please retry in 2.5s.', [retryInfo('soon')])), 2500, 'unusable RetryInfo -> message');
    assert.equal(parseGoogleRetryDelay(msg('Resource has been exhausted (e.g. check quota).')), undefined);
    assert.equal(parseGoogleRetryDelay(msg('retry in a while')), undefined);
    assert.equal(parseGoogleRetryDelay({ error: { message: 42 } }), undefined);
  });
});

describe('FakeProvider (tests only)', () => {
  test('deterministic, keyed by agent', async () => {
    const p = new FakeProvider({
      router: '{"route":"logs"}',
      analyst: (r) => `analysed ${r.messages.length}`,
    });
    const a = await p.complete(req);
    const b = await p.complete(req);
    assert.deepEqual(a, b);
    assert.deepEqual(a, { text: '{"route":"logs"}', provider: 'fake', model: 'fake-model', latencyMs: 0 });
    assert.equal((await p.complete({ ...req, agent: 'analyst' })).text, 'analysed 1');
  });

  test('unknown agent -> fallback JSON', async () => {
    const res = await new FakeProvider().complete({ ...req, agent: 'verifier' });
    assert.deepEqual(JSON.parse(res.text), { agent: 'verifier', note: 'no answer' });
    assert.equal(res.usage, undefined);
  });
});

describe('main', () => {
  test('no key -> the setup message, no provider', () => {
    const { selection, line } = main({});
    assert.equal(selection.mode, 'setup');
    assert.equal(selection.provider, null);
    assert.equal(line, SETUP_MESSAGE);
    assert.match(line, /GEMINI_API_KEY/);
    assert.match(line, /https:\/\/aistudio\.google\.com\/apikey/);
  });

  test('with key -> live line, key never printed', () => {
    for (const env of [{ GEMINI_API_KEY: KEY }, { TRIAGEFORGE_GEMINI_API_KEY: KEY }]) {
      const { selection, line } = main(env);
      assert.equal(selection.mode, 'live');
      assert.equal(selection.provider?.name, 'gemini');
      assert.match(line, /live mode/);
      assert.ok(!line.includes(KEY));
      assert.ok(!selection.reason.includes(KEY));
    }
  });
});

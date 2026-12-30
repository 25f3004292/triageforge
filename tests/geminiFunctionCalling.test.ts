// Gemini function calling at the provider level and through GeminiTriageModel,
// against a LOCAL fake Gemini server (node:http on 127.0.0.1, port 0). No real
// network and no real key.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { GeminiProvider, PRIMARY_REST_MS } from '../src/models/gemini.ts';
import { GeminiTriageModel } from '../src/models/geminiTriageModel.ts';
import { ProviderError } from '../src/models/types.ts';
import type { ChatMessage, CompletionRequest, ToolDeclaration } from '../src/models/types.ts';

const KEY = 'test-key-not-real-fc-0123';
const PRIMARY = 'gemini-3.8-flash';
const FALLBACK = 'gemini-3.5-flash-lite';

interface Call {
  model: string;
  body: any;
}
interface Reply {
  status: number;
  body: unknown;
}

const calls: Call[] = [];
let replies: Array<(c: Call) => Reply> = [];
let server: Server;
let baseUrl = '';

function ok(body: unknown): Reply {
  return { status: 200, body };
}
function rateLimited(): Reply {
  return { status: 429, body: { error: { code: 429, message: 'quota', status: 'RESOURCE_EXHAUSTED' } } };
}
function candidate(parts: unknown[], finishReason = 'STOP', extra: Record<string, unknown> = {}): unknown {
  return { candidates: [{ content: { role: 'model', parts }, finishReason }], ...extra };
}

before(async () => {
  server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const m = /^\/v1beta\/models\/([^/:]+):generateContent$/.exec(req.url ?? '');
      const call: Call = { model: m ? decodeURIComponent(m[1]) : '?', body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
      calls.push(call);
      const next = replies.shift();
      const reply = next ? next(call) : { status: 500, body: { error: { message: 'no reply queued' } } };
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  calls.length = 0;
  replies = [];
});

function provider(fallbackModel: string | null = null): GeminiProvider {
  return new GeminiProvider({ apiKey: KEY, model: PRIMARY, fallbackModel, timeoutMs: 5000, baseUrl });
}

const TOOLS: ToolDeclaration[] = [
  {
    name: 'grep_logs',
    description: 'Search the logs.',
    parameters: { type: 'OBJECT', properties: { patterns: { type: 'ARRAY', items: { type: 'STRING' } } }, required: ['patterns'] },
  },
  { name: 'check_config_diff', description: 'Compare config files.' },
];

const MODEL_PARTS = [
  { text: 'thinking', thought: true, thoughtSignature: 'sig-abc==' },
  { functionCall: { name: 'grep_logs', args: { patterns: ['timeout'] }, id: 'call-1' }, thoughtSignature: 'sig-def==' },
  { functionCall: { name: 'check_config_diff' } },
];

const HISTORY: ChatMessage[] = [
  { role: 'model_turn', parts: MODEL_PARTS },
  {
    role: 'tool_results',
    results: [
      { name: 'grep_logs', response: { matches: [] }, id: 'call-1' },
      { name: 'check_config_diff', response: { error: 'bad args' } },
    ],
  },
];

const base: CompletionRequest = { agent: 'log_analyst', system: 'SYS', messages: [{ role: 'user', content: 'PROMPT' }] };

describe('GeminiProvider request body', () => {
  test('without tools the body is exactly the plain JSON-mode request', async () => {
    replies.push(() => ok(candidate([{ text: '{"a":1}' }])));
    const res = await provider().complete(base);
    assert.equal(res.text, '{"a":1}');
    assert.equal(res.toolCalls, undefined);
    assert.deepEqual(calls[0].body, {
      systemInstruction: { parts: [{ text: 'SYS' }] },
      contents: [{ role: 'user', parts: [{ text: 'PROMPT' }] }],
      generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 8192 },
    });
  });

  test('(a) with tools: functionDeclarations, toolConfig mode, no responseMimeType; history echoed and mapped', async () => {
    replies.push(() => ok(candidate([{ text: '{"done":true}' }])));
    replies.push(() => ok(candidate([{ text: '{"done":true}' }])));
    await provider().complete({ ...base, tools: TOOLS, messages: [...base.messages, ...HISTORY] });
    await provider().complete({ ...base, tools: TOOLS, toolMode: 'NONE' });

    const body = calls[0].body;
    assert.deepEqual(body.tools, [
      {
        functionDeclarations: [
          { name: 'grep_logs', description: 'Search the logs.', parameters: TOOLS[0].parameters },
          { name: 'check_config_diff', description: 'Compare config files.' },
        ],
      },
    ]);
    assert.ok(!('parameters' in body.tools[0].functionDeclarations[1]), 'no empty schema for a tool without args');
    assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: 'AUTO' } });
    assert.ok(!('responseMimeType' in body.generationConfig));
    assert.equal(body.generationConfig.maxOutputTokens, 8192);
    assert.deepEqual(body.contents, [
      { role: 'user', parts: [{ text: 'PROMPT' }] },
      { role: 'model', parts: MODEL_PARTS }, // unchanged, thoughtSignatures kept
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'grep_logs', response: { matches: [] }, id: 'call-1' } },
          { functionResponse: { name: 'check_config_diff', response: { error: 'bad args' } } },
        ],
      },
    ]);
    assert.deepEqual(calls[1].body.toolConfig, { functionCallingConfig: { mode: 'NONE' } });
    assert.equal(calls[1].body.tools[0].functionDeclarations.length, 2, 'declarations still sent with NONE');
  });

  test('an empty tools array is the same as no tools', async () => {
    replies.push(() => ok(candidate([{ text: '{}' }])));
    await provider().complete({ ...base, tools: [] });
    assert.ok(!('tools' in calls[0].body));
    assert.ok(!('toolConfig' in calls[0].body));
    assert.equal(calls[0].body.generationConfig.responseMimeType, 'application/json');
  });
});

describe('GeminiProvider function-call replies', () => {
  test('(a) a function-call-only reply returns toolCalls and modelParts, not empty_answer', async () => {
    replies.push(() => ok(candidate(MODEL_PARTS)));
    const res = await provider().complete({ ...base, tools: TOOLS });
    assert.equal(res.text, '');
    assert.deepEqual(res.toolCalls, [
      { name: 'grep_logs', args: { patterns: ['timeout'] }, id: 'call-1' },
      { name: 'check_config_diff', args: {} },
    ]);
    assert.deepEqual(res.modelParts, MODEL_PARTS);
  });

  test('UNEXPECTED_TOOL_CALL / MALFORMED_FUNCTION_CALL with no usable parts stay a non-retryable empty_answer', async () => {
    for (const reason of ['UNEXPECTED_TOOL_CALL', 'MALFORMED_FUNCTION_CALL']) {
      replies.push(() => ok({ candidates: [{ finishReason: reason }] }));
      await assert.rejects(provider().complete({ ...base, tools: TOOLS }), (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.equal(err.code, 'empty_answer');
        assert.equal(err.retryable, false);
        assert.ok(err.message.includes(reason));
        return true;
      });
    }
  });
});

describe('GeminiProvider 429 fallback', () => {
  test('(d) with a model_turn in the history the fallback goes on, and gets the tool calls as text', async () => {
    replies.push(() => rateLimited());
    replies.push(() => ok(candidate([{ text: '{"x":2}' }])));
    const res = await provider(FALLBACK).complete({ ...base, tools: TOOLS, messages: [...base.messages, ...HISTORY] });
    assert.equal(res.text, '{"x":2}');
    assert.deepEqual(calls.map((c) => c.model), [PRIMARY, FALLBACK]);
    const sent = JSON.stringify(calls[1].body.contents);
    assert.ok(sent.includes('I called these tools: grep_logs'), sent);
    assert.ok(!sent.includes('functionCall') && !sent.includes('thoughtSignature'), sent);
  });

  test('(d) a first model that keeps failing is asked less and less often', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const p = provider(FALLBACK);
    const ask = async (): Promise<boolean> => {
      calls.length = 0;
      await p.complete(base);
      return calls[0].model === PRIMARY;
    };
    const overloaded = (): void => {
      replies.push(() => ({ status: 503, body: { error: { code: 503, message: 'high demand' } } }));
      replies.push(() => ok(candidate([{ text: '{}' }])));
    };
    const fine = (): void => void replies.push(() => ok(candidate([{ text: '{}' }])));
    overloaded();
    assert.equal(await ask(), true);
    t.mock.timers.tick(PRIMARY_REST_MS + 1);
    overloaded();
    assert.equal(await ask(), true, 'asked again after the first rest');
    t.mock.timers.tick(PRIMARY_REST_MS + 1);
    fine();
    assert.equal(await ask(), false, 'the second rest is twice as long');
    t.mock.timers.tick(PRIMARY_REST_MS);
    fine();
    assert.equal(await ask(), true);
  });

  test('(d) an empty fallback name means no second model: the 429 is rethrown', async () => {
    replies.push(() => rateLimited());
    replies.push(() => ok(candidate([{ text: '{}' }])));
    await assert.rejects(
      provider('').complete({ ...base, tools: TOOLS }),
      (err: unknown) => err instanceof ProviderError && err.status === 429 && err.retryable,
    );
    assert.deepEqual(calls.map((c) => c.model), [PRIMARY]);
  });

  test('(d) without a model_turn the fallback model is still tried after a 429', async () => {
    replies.push(() => rateLimited());
    replies.push(() => ok(candidate([{ text: '{"x":1}' }])));
    const res = await provider(FALLBACK).complete({ ...base, tools: TOOLS });
    assert.equal(res.text, '{"x":1}');
    assert.deepEqual(calls.map((c) => c.model), [PRIMARY, FALLBACK]);
  });
});

describe('GeminiProvider usage', () => {
  test('(e) thoughts count as output; totalTokens from totalTokenCount or the sum', async () => {
    replies.push(() =>
      ok(candidate([{ text: '{}' }], 'STOP', {
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 30, totalTokenCount: 150 },
      })),
    );
    replies.push(() =>
      ok(candidate([{ text: '{}' }], 'STOP', { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } })),
    );
    replies.push(() =>
      ok(candidate(MODEL_PARTS, 'STOP', { usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, thoughtsTokenCount: 4 } })),
    );
    const a = await provider().complete(base);
    const b = await provider().complete(base);
    const c = await provider().complete({ ...base, tools: TOOLS });
    assert.deepEqual(a.usage, { inputTokens: 100, outputTokens: 50, totalTokens: 150 });
    assert.deepEqual(b.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, 'kept without thoughtsTokenCount');
    assert.deepEqual(c.usage, { inputTokens: 7, outputTokens: 7, totalTokens: 14 });
  });
});

describe('GeminiTriageModel with tools', () => {
  test('sends prompt + history, tools and toolMode; passes toolCalls, modelParts and usage back', async () => {
    replies.push(() =>
      ok(candidate(MODEL_PARTS, 'STOP', { usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 1, totalTokenCount: 12 } })),
    );
    const model = new GeminiTriageModel(provider());
    const res = await model.complete({
      agent: 'log_analyst',
      system: 'SYS',
      prompt: 'PROMPT',
      input: {} as never,
      schemaName: 'LogAnalystOutput',
      attempt: 1,
      repairErrors: [],
      tools: TOOLS,
      toolMode: 'AUTO',
      history: HISTORY,
    });
    assert.deepEqual(res.toolCalls, [
      { name: 'grep_logs', args: { patterns: ['timeout'] }, id: 'call-1' },
      { name: 'check_config_diff', args: {} },
    ]);
    assert.deepEqual(res.modelParts, MODEL_PARTS);
    assert.deepEqual(res.usage, { inputTokens: 9, outputTokens: 1, totalTokens: 12 });
    const body = calls[0].body;
    assert.equal(body.contents.length, 3);
    assert.deepEqual(body.contents[0], { role: 'user', parts: [{ text: 'PROMPT' }] });
    assert.deepEqual(body.contents[1], { role: 'model', parts: MODEL_PARTS });
    assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: 'AUTO' } });
    assert.ok(!('responseMimeType' in body.generationConfig));
  });
});

// Contract 3: model name, tokens and time on every agent step.
// A stand-in response with usage reaches the agent trace events and stats.tokens,
// GeminiTriageModel passes usage from a fake HTTP reply, the page renders it
// escaped, and results without the new fields still validate.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { TriageFile } from '../src/orchestrator/orchestrator.ts';
import { Trace } from '../src/orchestrator/trace.ts';
import type { TriageModel, TriageModelRequest, TriageModelResponse } from '../src/agents/types.ts';
import { GeminiTriageModel } from '../src/models/geminiTriageModel.ts';
import { GeminiProvider } from '../src/models/gemini.ts';
import type { CompletionRequest, CompletionResponse, ModelProvider } from '../src/models/types.ts';
import { SCHEMAS } from '../src/schema/schemas.ts';
import type { TriageResult } from '../src/schema/schemas.ts';
import { validate } from '../src/schema/validate.ts';
import { createStandInModel, triageWithStandIn } from './support/standInModel.ts';
import { renderTimeline, renderTokenTotals } from '../public/render.js';

const SAMPLE_DIR = fileURLToPath(new URL('../data/samples/db-pool-exhaustion/', import.meta.url));
const FILES: TriageFile[] = ['api.log', 'db.log'].map((name) => ({ name, content: readFileSync(join(SAMPLE_DIR, name), 'utf8') }));

/** Stand-in model whose responses carry usage: input = attempt * 100 + agent index, output = 7. */
function standInWithUsage(): TriageModel {
  const inner = createStandInModel();
  const agents = ['router', 'log_analyst', 'root_cause', 'fix_proposer', 'verifier'];
  return {
    name: 'stand-in-usage',
    async complete(req: TriageModelRequest): Promise<TriageModelResponse> {
      const res = await inner.complete(req);
      return { ...res, model: 'stand-in-usage-v1', usage: { inputTokens: req.attempt * 100 + agents.indexOf(req.agent), outputTokens: 7 } };
    },
  };
}

function agentEvents(result: TriageResult) {
  return result.trace.filter((e) => e.kind === 'agent');
}

describe('usage on agent trace events', () => {
  test('a stand-in response with usage shows up on every agent event and in stats.tokens', async () => {
    const result = await triageWithStandIn({ files: FILES }, { model: standInWithUsage() });
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
    const events = agentEvents(result);
    assert.ok(events.length >= 5);
    for (const e of events) {
      assert.equal(e.model, 'stand-in-usage-v1');
      assert.ok(e.usage, `${e.name} has usage`);
      assert.equal(e.usage.outputTokens, 7);
    }
    const input = events.reduce((n, e) => n + (e.usage?.inputTokens ?? 0), 0);
    assert.deepEqual(result.stats.tokens, { input, output: 7 * events.length });
    // Tool and guardrail events never carry model or usage.
    for (const e of result.trace.filter((x) => x.kind !== 'agent')) {
      assert.ok(!('model' in e) && !('usage' in e), `${e.name} has no model/usage keys`);
    }
  });

  test('retried attempts count towards stats.tokens', async () => {
    let brokenOnce = false;
    const inner = standInWithUsage();
    const model: TriageModel = {
      name: inner.name,
      async complete(req) {
        const res = await inner.complete(req);
        if (req.agent === 'root_cause' && !brokenOnce) {
          brokenOnce = true;
          return { ...res, text: '{not json' };
        }
        return res;
      },
    };
    const result = await triageWithStandIn({ files: FILES }, { model });
    const rc = agentEvents(result).filter((e) => e.name === 'root_cause');
    assert.deepEqual(rc.map((e) => e.status), ['retried', 'ok']);
    assert.deepEqual(rc.map((e) => e.usage?.inputTokens), [102, 202]);
    assert.equal(rc[0].model, 'stand-in-usage-v1');
    const events = agentEvents(result);
    assert.equal(result.stats.tokens?.output, 7 * events.length);
    assert.equal(result.stats.tokens?.input, events.reduce((n, e) => n + (e.usage?.inputTokens ?? 0), 0));
  });

  test('without usage: model is set, usage is absent and stats.tokens is zero', async () => {
    const result = await triageWithStandIn({ files: FILES });
    for (const e of agentEvents(result)) {
      assert.equal(typeof e.model, 'string');
      assert.ok(!('usage' in e));
    }
    assert.deepEqual(result.stats.tokens, { input: 0, output: 0 });
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
  });

  test('a failed model call has no model or usage on its event', async () => {
    const trace = new Trace(() => 0);
    const e = trace.record({ kind: 'agent', name: 'router', status: 'error', startedAt: 0, durationMs: 1, error: 'x' });
    assert.ok(!('model' in e) && !('usage' in e));
    const f = trace.record({ kind: 'agent', name: 'router', status: 'ok', startedAt: 0, durationMs: 1, model: 'm', usage: { inputTokens: 3, outputTokens: 4 } });
    assert.equal(f.model, 'm');
    assert.deepEqual(f.usage, { inputTokens: 3, outputTokens: 4 });
  });
});

describe('GeminiTriageModel usage', () => {
  test('passes the provider usage and model through', async () => {
    const provider: ModelProvider = {
      name: 'gemini',
      model: 'm-1',
      async complete(_req: CompletionRequest): Promise<CompletionResponse> {
        return { text: '{}', provider: 'gemini', model: 'm-1-used', latencyMs: 1, usage: { inputTokens: 11, outputTokens: 22 } };
      },
    };
    const res = await new GeminiTriageModel(provider).complete({
      agent: 'router', system: 'S', prompt: 'P', input: {} as never, schemaName: 'RouterOutput', attempt: 1, repairErrors: [],
    });
    assert.deepEqual(res, { text: '{}', model: 'm-1-used', usage: { inputTokens: 11, outputTokens: 22 } });
  });

  test('reads usageMetadata from a fake HTTP reply', async () => {
    const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"ok":true}' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1234, candidatesTokenCount: 56 },
          modelVersion: 'gemini-3.8-flash-001',
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const provider = new GeminiProvider({ apiKey: 'test-key-not-real', model: 'gemini-3.8-flash', timeoutMs: 5000, baseUrl: `http://127.0.0.1:${addr.port}` });
      const res = await new GeminiTriageModel(provider).complete({
        agent: 'router', system: 'S', prompt: 'P', input: {} as never, schemaName: 'RouterOutput', attempt: 1, repairErrors: [],
      });
      assert.equal(res.text, '{"ok":true}');
      assert.equal(res.model, 'gemini-3.8-flash-001');
      assert.equal(res.usage?.inputTokens, 1234);
      assert.equal(res.usage?.outputTokens, 56);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('render model, tokens and time', () => {
  const base = { seq: 1, kind: 'agent', name: 'router', status: 'ok', startedAt: 0, durationMs: 41.6, input: null, output: null, error: null };

  test('renderTimeline shows model, tokens and ms of an agent step, escaped', () => {
    const html = renderTimeline([{ ...base, model: 'gemini-<b>"x"</b>', usage: { inputTokens: 1234, outputTokens: 56 } }]);
    assert.match(html, /data-testid="trace-model">gemini-&lt;b&gt;&quot;x&quot;&lt;\/b&gt;</);
    assert.ok(!html.includes('<b>'));
    assert.match(html, /data-testid="trace-tokens">1,234 in \/ 56 out tokens</);
    assert.match(html, /42 ms/);
  });

  test('no model/tokens spans without the fields or on tool events', () => {
    const plain = renderTimeline([base]);
    assert.ok(!plain.includes('trace-model') && !plain.includes('trace-tokens'));
    const tool = renderTimeline([{ ...base, kind: 'tool', model: 'm', usage: { inputTokens: 1, outputTokens: 1 } }]);
    assert.ok(!tool.includes('trace-model') && !tool.includes('trace-tokens'));
  });

  test('renderTokenTotals formats stats.tokens and is empty without it', () => {
    assert.equal(renderTokenTotals({ tokens: { input: 5000, output: 321 } }), '5,000 in / 321 out tokens');
    assert.equal(renderTokenTotals({ files: 1 }), '');
    assert.equal(renderTokenTotals(undefined), '');
  });
});

describe('schema compatibility', () => {
  test('results without model, usage or stats.tokens still validate; bad values do not', async () => {
    const result = await triageWithStandIn({ files: FILES }, { model: standInWithUsage() });
    const { tokens: _tokens, ...oldStats } = result.stats;
    const oldTrace = result.trace.map(({ model: _m, usage: _u, ...rest }) => rest);
    assert.deepEqual(validate(SCHEMAS.TriageResult, { ...result, stats: oldStats, trace: oldTrace }).errors, []);
    assert.equal(validate(SCHEMAS.TriageResult, { ...result, stats: { ...result.stats, tokens: { input: -1, output: 0 } } }).valid, false);
    assert.equal(validate(SCHEMAS.TraceEvent, { ...result.trace[0], usage: { inputTokens: 1 } }).valid, false);
    assert.equal(validate(SCHEMAS.TraceEvent, { ...result.trace[0], model: 5 }).valid, false);
  });
});

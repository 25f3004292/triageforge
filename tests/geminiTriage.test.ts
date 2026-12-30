// GeminiTriageModel end to end against a LOCAL fake Gemini server (node:http on
// 127.0.0.1, port 0). No real network and no real key: the env objects are explicit.
// The fake server identifies each agent by its systemInstruction text and answers
// with canned JSON built from the agent's own prompt input.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { triage } from '../src/orchestrator/orchestrator.ts';
import type { TriageFile } from '../src/orchestrator/orchestrator.ts';
import { loadConfig } from '../src/config.ts';
import { GEMINI_DEFAULT_MODEL, GEMINI_FALLBACK_MODEL } from '../src/models/gemini.ts';
import {
  GeminiTriageModel,
  MISSING_KEY_MESSAGE,
  createGeminiTriageModel,
  liveResilienceTimeoutMs,
} from '../src/models/geminiTriageModel.ts';
import type { CompletionRequest, CompletionResponse, ModelProvider } from '../src/models/types.ts';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';
import { AgentOutputError } from '../src/agents/base.ts';
import { runCli } from '../src/cli.ts';
import { createServer } from '../src/server.ts';
import { SCHEMAS } from '../src/schema/schemas.ts';
import type { TriageResult } from '../src/schema/schemas.ts';
import { validate } from '../src/schema/validate.ts';

const KEY = 'test-key-not-real-0123456789';
const SAMPLE_DIR = fileURLToPath(new URL('../data/samples/db-pool-exhaustion/', import.meta.url));
const SAMPLE_PATHS = ['api.log', 'db.log'].map((n) => join(SAMPLE_DIR, n));
const FILES: TriageFile[] = SAMPLE_PATHS.map((p, i) => ({
  name: ['api.log', 'db.log'][i],
  content: readFileSync(p, 'utf8'),
}));

const AGENT_BY_SYSTEM: Record<string, AgentName> = {
  [ROUTER_SYSTEM]: 'router',
  [LOG_ANALYST_SYSTEM]: 'log_analyst',
  [ROOT_CAUSE_SYSTEM]: 'root_cause',
  [FIX_PROPOSER_SYSTEM]: 'fix_proposer',
  [VERIFIER_SYSTEM]: 'verifier',
};
const ALL_AGENTS: AgentName[] = ['router', 'log_analyst', 'root_cause', 'fix_proposer', 'verifier'];

// ---------- canned answers (valid for each schema and each agent's check) ----------

type AgentInputJson = Record<string, any>;
type AnswerFn = (input: AgentInputJson) => unknown;

function ev(e: EntryView): { file: string; line: number; excerpt: string } {
  return { file: e.file, line: e.line, excerpt: e.text.slice(0, 120) };
}
function firstError(input: AgentInputJson): EntryView {
  const entries = input.entries as EntryView[];
  return entries.find((e) => e.isError) ?? entries[0];
}

const DEFAULT_ANSWERS: Record<AgentName, AnswerFn> = {
  router: (input) => ({
    relevantFiles: (input.files as { name: string }[]).map((f) => f.name),
    suspectedCategories: ['resource-exhaustion', 'config'],
    focusServices: ['api', 'db'],
    rationale: 'Connection errors in api and db right after a config reload.',
  }),
  log_analyst: (input) => {
    const e = firstError(input);
    return {
      findings: [{ service: e.service ?? 'api', signal: 'connection slots exhausted', count: 3, firstSeen: e.timestamp, evidence: [ev(e)] }],
      timelineSummary: 'A config reload raised the worker count, then connections ran out.',
    };
  },
  root_cause: (input) => ({
    hypotheses: [
      {
        category: 'resource-exhaustion',
        service: 'api',
        summary: 'Postgres connection slots exhausted by the api pools.',
        confidence: 0.86,
        evidence: [ev(firstError(input))],
      },
      {
        category: 'dependency',
        service: 'db',
        summary: 'The database became slow.',
        confidence: 0.3,
        evidence: [ev((input.entries as EntryView[])[0])],
      },
    ],
  }),
  fix_proposer: (input) => ({
    fixes: (input.hypotheses as unknown[]).map((_, i) => ({
      hypothesisIndex: i,
      title: i === 0 ? 'Lower WORKERS or the pool size' : 'Investigate slow queries',
      steps: ['Restore service first.', 'Prevent recurrence.'],
      risk: 'low',
    })),
  }),
  verifier: (input) => ({
    verdicts: (input.hypotheses as unknown[]).map((_, i) => ({
      hypothesisIndex: i,
      verdict: 'confirmed',
      reasons: ['grep_logs: the signal is in the logs.'],
    })),
  }),
};

// ---------- fake Gemini server ----------

interface Call {
  n: number;
  url: string;
  model: string;
  agent: AgentName;
  key: string | undefined;
  body: any;
  prompt: string;
  input: AgentInputJson;
}

type Reply =
  | { answer: unknown }
  | { text: string }
  | { status: number; headers?: Record<string, string>; body?: unknown }
  | { hang: true }
  | { stall: true };

interface Fake {
  baseUrl: string;
  calls: Call[];
  /** Valid JSON answers sent, per agent, in order. */
  sent: Map<AgentName, unknown[]>;
  answers: Partial<Record<AgentName, AnswerFn>>;
  /** Return a Reply to override the default answer for one call. */
  handler: ((call: Call) => Reply | undefined) | null;
  reset(): void;
  close(): Promise<void>;
}

function promptInput(prompt: string): AgentInputJson {
  const open = '<<<LOG_DATA\n';
  const start = prompt.indexOf(open);
  const end = prompt.indexOf('\nLOG_DATA>>>');
  assert.ok(start >= 0 && end > start, 'prompt carries the fenced JSON input');
  return JSON.parse(prompt.slice(start + open.length, end)) as AgentInputJson;
}

function geminiReply(text: string): unknown {
  return {
    candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  };
}

async function startFake(): Promise<Fake> {
  const open = new Set<ServerResponse>();
  const fake = {
    baseUrl: '',
    calls: [] as Call[],
    sent: new Map<AgentName, unknown[]>(),
    answers: {} as Partial<Record<AgentName, AnswerFn>>,
    handler: null as ((call: Call) => Reply | undefined) | null,
    reset(): void {
      this.calls = [];
      this.sent = new Map();
      this.answers = {};
      this.handler = null;
    },
    close: async (): Promise<void> => {},
  };

  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const m = /^\/v1beta\/models\/([^/:]+):generateContent$/.exec(req.url ?? '');
      assert.ok(m, `unexpected path ${req.url}`);
      const system: string = body.systemInstruction.parts[0].text;
      const agent = AGENT_BY_SYSTEM[system];
      assert.ok(agent, 'systemInstruction is one of the five agents');
      const prompt: string = body.contents[0].parts[0].text;
      const keyHeader = req.headers['x-goog-api-key'];
      const call: Call = {
        n: fake.calls.length + 1,
        url: req.url ?? '',
        model: decodeURIComponent(m[1]),
        agent,
        key: typeof keyHeader === 'string' ? keyHeader : undefined,
        body,
        prompt,
        input: promptInput(prompt),
      };
      fake.calls.push(call);

      const reply: Reply = fake.handler?.(call) ?? { answer: (fake.answers[agent] ?? DEFAULT_ANSWERS[agent])(call.input) };
      if ('hang' in reply) {
        open.add(res);
        return;
      }
      if ('stall' in reply) {
        open.add(res);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"candidates":');
        return;
      }
      if ('status' in reply) {
        const text = JSON.stringify(reply.body ?? { error: { code: reply.status, message: 'fake error' } });
        res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
        res.end(text);
        return;
      }
      let text: string;
      if ('answer' in reply) {
        const list = fake.sent.get(agent) ?? [];
        list.push(reply.answer);
        fake.sent.set(agent, list);
        text = JSON.stringify(reply.answer);
      } else {
        text = reply.text;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(geminiReply(text)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  fake.baseUrl = `http://127.0.0.1:${addr.port}`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      for (const r of open) r.destroy();
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fake;
}

function liveModel(fake: Fake, env: Record<string, string> = {}): { model: GeminiTriageModel; config: ReturnType<typeof loadConfig> } {
  const config = loadConfig({ TRIAGEFORGE_GEMINI_API_KEY: KEY, ...env });
  return { model: createGeminiTriageModel(config, { baseUrl: fake.baseUrl }), config };
}

function agentEvents(result: TriageResult, agent: AgentName, status?: string) {
  return result.trace.filter((e) => e.kind === 'agent' && e.name === agent && (status === undefined || e.status === status));
}

const noSleep = async (): Promise<void> => {};

// ---------- tests ----------

let fake: Fake;
before(async () => {
  fake = await startFake();
});
after(async () => {
  await fake.close();
});
beforeEach(() => fake.reset());

describe('GeminiTriageModel', () => {
  test('sends the agent system text and prompt, never the input, and passes errors through', async () => {
    const seen: CompletionRequest[] = [];
    const provider: ModelProvider = {
      name: 'gemini',
      model: 'm-1',
      async complete(req: CompletionRequest): Promise<CompletionResponse> {
        seen.push(req);
        if (req.agent === 'verifier') throw new Error('boom');
        return { text: '{"a":1}', provider: 'gemini', model: 'm-1-used', latencyMs: 1 };
      },
    };
    const m = new GeminiTriageModel(provider);
    assert.equal(m.name, 'gemini:m-1');
    const base = { system: 'SYS', prompt: 'PROMPT', input: { secret: 'x' } as never, schemaName: 'RouterOutput', attempt: 1, repairErrors: [] };
    assert.deepEqual(await m.complete({ ...base, agent: 'router' }), { text: '{"a":1}', model: 'm-1-used' });
    assert.deepEqual(seen[0], { agent: 'router', system: 'SYS', messages: [{ role: 'user', content: 'PROMPT' }], maxTokens: 8192 });
    await assert.rejects(m.complete({ ...base, agent: 'verifier' }), /boom/);

    const t = new GeminiTriageModel(provider, { temperature: 0.2, maxTokens: 100 });
    await t.complete({ ...base, agent: 'router' });
    assert.equal(seen[2].temperature, 0.2);
    assert.equal(seen[2].maxTokens, 100);
  });

  test('createGeminiTriageModel needs a key; live resilience timeout is longer than the provider timeout', () => {
    assert.throws(() => createGeminiTriageModel(loadConfig({})), { message: MISSING_KEY_MESSAGE });
    const config = loadConfig({ GEMINI_API_KEY: KEY });
    assert.equal(createGeminiTriageModel(config).name, 'gemini:' + GEMINI_DEFAULT_MODEL);
    assert.equal(liveResilienceTimeoutMs(config), config.llmTimeoutMs + 5000);
    assert.ok(liveResilienceTimeoutMs(config) >= 30000);
  });
});

describe('triage() on the fake Gemini server', () => {
  test('(1) every agent answer comes from the HTTP reply; key only in the header', async () => {
    const { model } = liveModel(fake);
    const result = await triage({ files: FILES }, { model });

    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
    assert.deepEqual(new Set(fake.calls.map((c) => c.agent)), new Set(ALL_AGENTS));
    for (const agent of ALL_AGENTS) {
      const ok = agentEvents(result, agent, 'ok');
      assert.equal(ok.length, 1, `${agent} has one ok event`);
      const sent = fake.sent.get(agent);
      assert.ok(sent && sent.length === 1, `${agent} got one reply`);
      assert.deepEqual(ok[0].output, sent[0], `${agent} output is the server reply`);
    }
    for (const c of fake.calls) {
      assert.equal(c.key, KEY);
      assert.ok(!c.url.includes(KEY));
      assert.equal(c.model, GEMINI_DEFAULT_MODEL);
      assert.equal(c.body.contents[0].role, 'user');
      // JSON mode is only set on requests without function declarations.
      if (!('tools' in c.body)) assert.equal(c.body.generationConfig.responseMimeType, 'application/json');
    }
    assert.equal(result.model, GEMINI_DEFAULT_MODEL);
    assert.ok(!JSON.stringify(result).includes(KEY));
    // The diagnosis is the root-cause and fix-proposer replies.
    assert.equal(result.diagnosis[0].summary, 'Postgres connection slots exhausted by the api pools.');
    assert.equal(result.diagnosis[0].fix?.title, 'Lower WORKERS or the pool size');
  });

  test('(2) a changed reply changes the top diagnosis', async () => {
    const { model } = liveModel(fake);
    const first = await triage({ files: FILES }, { model });

    fake.reset();
    fake.answers.root_cause = (input) => ({
      hypotheses: [
        {
          category: 'config',
          service: 'db',
          summary: 'max_connections on the database is set too low.',
          confidence: 0.77,
          evidence: [ev(firstError(input))],
        },
      ],
    });
    fake.answers.fix_proposer = () => ({
      fixes: [{ hypothesisIndex: 0, title: 'Raise max_connections', steps: ['Edit postgresql.conf.'], risk: 'medium' }],
    });
    const second = await triage({ files: FILES }, { model });

    assert.notDeepEqual(second.diagnosis[0], first.diagnosis[0]);
    assert.equal(first.diagnosis[0].category, 'resource-exhaustion');
    assert.equal(second.diagnosis[0].category, 'config');
    assert.equal(second.diagnosis[0].service, 'db');
    assert.equal(second.diagnosis[0].summary, 'max_connections on the database is set too low.');
    assert.equal(second.diagnosis[0].confidence, 0.77);
    assert.deepEqual(second.diagnosis[0].fix, { title: 'Raise max_connections', steps: ['Edit postgresql.conf.'], risk: 'medium' });
    assert.equal(second.diagnosis.length, 1);
  });

  test('(3a) a 429 on the first model goes to the second choice and the run succeeds', async () => {
    const { model } = liveModel(fake);
    fake.handler = (c) =>
      c.n === 1 ? { status: 429, headers: { 'retry-after': '1' }, body: { error: { code: 429, message: 'quota' } } } : undefined;
    const result = await triage({ files: FILES }, { model, resilience: { sleep: noSleep } });

    assert.equal(fake.calls[0].model, GEMINI_DEFAULT_MODEL);
    assert.equal(fake.calls[0].agent, 'router');
    assert.equal(fake.calls[1].model, GEMINI_FALLBACK_MODEL);
    assert.equal(fake.calls[1].agent, 'router');
    assert.equal(result.model, GEMINI_FALLBACK_MODEL);
    assert.equal(result.guardrails?.rateLimited, 0);
    assert.ok(result.diagnosis.length > 0);
    assert.deepEqual(agentEvents(result, 'router', 'ok')[0].output, fake.sent.get('router')?.[0]);
  });

  test('(3b) a 429 on both models is retried after Retry-After', async () => {
    const { model } = liveModel(fake);
    fake.handler = (c) => (c.n <= 2 ? { status: 429, headers: { 'retry-after': '1' } } : undefined);
    const delays: number[] = [];
    const result = await triage(
      { files: FILES },
      { model, resilience: { sleep: async (ms) => { delays.push(ms); } } },
    );

    assert.deepEqual(fake.calls.slice(0, 3).map((c) => [c.agent, c.model]), [
      ['router', GEMINI_DEFAULT_MODEL],
      ['router', GEMINI_FALLBACK_MODEL],
      // The first model still rests here (the test does not really wait).
      ['router', GEMINI_FALLBACK_MODEL],
    ]);
    assert.equal(delays.length, 1);
    assert.ok(delays[0] >= 1000, `delay ${delays[0]} honours Retry-After`);
    assert.equal(result.guardrails?.rateLimited, 1);
    assert.equal(result.guardrails?.retries, 1);
    assert.ok(result.diagnosis.length > 0);
  });

  test('(4a) a server that never answers makes the run fail with a timeout error', async () => {
    const { model, config } = liveModel(fake, { TRIAGEFORGE_LLM_TIMEOUT_MS: '800' });
    assert.equal(config.llmTimeoutMs, 800);
    fake.handler = () => ({ hang: true });
    const reasons: string[] = [];
    await assert.rejects(
      triage(
        { files: FILES },
        {
          model,
          maxAttempts: 1,
          resilience: {
            timeoutMs: liveResilienceTimeoutMs(config),
            retry: { maxRetries: 1 },
            sleep: noSleep,
            onRetry: (_agent, info) => { reasons.push(info.reason); },
          },
        },
      ),
      (err: unknown) => {
        assert.ok(err instanceof AgentOutputError);
        assert.equal(err.agent, 'router');
        assert.match(err.message, /Gemini request timed out/);
        assert.ok(!err.message.includes(KEY));
        return true;
      },
    );
    assert.deepEqual(reasons, ['timeout']);
    assert.deepEqual(fake.calls.map((c) => c.model), [GEMINI_DEFAULT_MODEL, GEMINI_FALLBACK_MODEL, GEMINI_FALLBACK_MODEL]);
  });

  test('(4b) a call that hangs on both models is counted in guardrails.timeouts and retried', async () => {
    const { model, config } = liveModel(fake, { TRIAGEFORGE_LLM_TIMEOUT_MS: '900' });
    fake.handler = (c) => (c.n <= 2 ? { hang: true } : undefined);
    const result = await triage(
      { files: FILES },
      { model, resilience: { timeoutMs: liveResilienceTimeoutMs(config), sleep: noSleep } },
    );
    assert.equal(result.guardrails?.timeouts, 1);
    assert.equal(result.guardrails?.retries, 1);
    assert.ok(result.diagnosis.length > 0);
  });

  test('(4b2) one hung request goes to the second choice without a retry', async () => {
    const { model, config } = liveModel(fake, { TRIAGEFORGE_LLM_TIMEOUT_MS: '900' });
    fake.handler = (c) => (c.n === 1 ? { hang: true } : undefined);
    const result = await triage({ files: FILES }, { model, resilience: { timeoutMs: liveResilienceTimeoutMs(config), sleep: noSleep } });
    assert.equal(result.guardrails?.retries, 0);
    assert.equal(fake.calls.filter((c) => c.model === GEMINI_DEFAULT_MODEL).length, 1, 'the slow model is left alone for a while');
    assert.ok(result.diagnosis.length > 0);
  });

  test('(4c) a stall after the headers times out too', async () => {
    const { model, config } = liveModel(fake, { TRIAGEFORGE_LLM_TIMEOUT_MS: '900' });
    fake.handler = (c) => (c.n <= 2 ? { stall: true } : undefined);
    const result = await triage(
      { files: FILES },
      { model, resilience: { timeoutMs: liveResilienceTimeoutMs(config), sleep: noSleep } },
    );
    assert.equal(result.guardrails?.timeouts, 1);
    const retry = result.trace.find((e) => e.kind === 'guardrail' && e.name === 'model_retry');
    assert.ok(retry);
    assert.match(retry.error ?? '', /timed out/);
    assert.ok(result.diagnosis.length > 0);
  });

  test('(5) broken JSON from root_cause triggers the repair loop and the next reply is used', async () => {
    const { model } = liveModel(fake);
    let broken = false;
    fake.handler = (c) => {
      if (c.agent === 'root_cause' && !broken) {
        broken = true;
        return { text: '{not json' };
      }
      return undefined;
    };
    const result = await triage({ files: FILES }, { model });

    const events = agentEvents(result, 'root_cause');
    assert.deepEqual(events.map((e) => e.status), ['retried', 'ok']);
    assert.match(events[0].error ?? '', /not valid JSON/);
    assert.deepEqual(events[1].output, fake.sent.get('root_cause')?.[0]);
    const rcCalls = fake.calls.filter((c) => c.agent === 'root_cause');
    assert.equal(rcCalls.length, 2);
    assert.match(rcCalls[1].prompt, /Your previous reply was rejected/);
    assert.equal(result.diagnosis[0].summary, 'Postgres connection slots exhausted by the api pools.');
  });
});

describe('runCli', () => {
  test('(6a) without args or without a key it returns 2 and makes no HTTP call', async () => {
    const errs: string[] = [];
    const outs: string[] = [];
    const deps = { baseUrl: fake.baseUrl, out: (t: string) => outs.push(t), err: (t: string) => errs.push(t) };
    assert.equal(await runCli([], { TRIAGEFORGE_GEMINI_API_KEY: KEY }, deps), 2);
    assert.match(errs[0], /Usage/);
    assert.equal(await runCli(SAMPLE_PATHS, {}, deps), 2);
    assert.equal(errs[1], MISSING_KEY_MESSAGE);
    assert.deepEqual(outs, []);
    assert.equal(fake.calls.length, 0);
  });

  test('(6b) against the fake server it prints a valid TriageResult and returns 0', async () => {
    const outs: string[] = [];
    const errs: string[] = [];
    const code = await runCli(SAMPLE_PATHS, { GEMINI_API_KEY: KEY }, {
      baseUrl: fake.baseUrl,
      out: (t) => outs.push(t),
      err: (t) => errs.push(t),
    });
    assert.equal(code, 0, errs.join('\n'));
    assert.equal(outs.length, 1);
    const result = JSON.parse(outs[0]) as TriageResult;
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
    assert.deepEqual(result.files, ['api.log', 'db.log']);
    assert.equal(result.model, GEMINI_DEFAULT_MODEL);
    assert.deepEqual(new Set(fake.calls.map((c) => c.agent)), new Set(ALL_AGENTS));
    assert.ok(!outs[0].includes(KEY));
  });

  test('(6d) --src <folder> sends the source files (recursive, ignored folders skipped)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'triageforge-src-'));
    try {
      mkdirSync(join(dir, 'src', 'db'), { recursive: true });
      mkdirSync(join(dir, 'node_modules', 'pg'), { recursive: true });
      writeFileSync(join(dir, 'src', 'db', 'pool.ts'), 'export const POOL_MAX = 200;\n');
      writeFileSync(join(dir, 'src', 'index.ts'), "import { POOL_MAX } from './db/pool.ts';\nconsole.log(POOL_MAX);\n");
      writeFileSync(join(dir, 'node_modules', 'pg', 'index.js'), 'module.exports = {};\n');
      const outs: string[] = [];
      const errs: string[] = [];
      const code = await runCli([...SAMPLE_PATHS, '--src', dir], { GEMINI_API_KEY: KEY }, {
        baseUrl: fake.baseUrl,
        out: (t) => outs.push(t),
        err: (t) => errs.push(t),
      });
      assert.equal(code, 0, errs.join('\n'));
      const result = JSON.parse(outs[0]) as TriageResult;
      assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
      assert.deepEqual(result.files, ['api.log', 'db.log']);
      const ev = result.trace.find((e) => e.kind === 'guardrail' && e.name === 'source_files');
      assert.ok(ev, 'a source_files guardrail event is recorded');
      assert.deepEqual(ev.input, { sources: 2 });
      assert.equal((ev.output as { files: number }).files, 2);
      // The root-cause agent gets the listing (paths and line counts), never the content.
      const rc = fake.calls.find((c) => c.agent === 'root_cause');
      assert.ok(rc);
      const listed = (rc.input.sourceFiles as { path: string; lines: number }[]).map((f) => f.path).sort();
      assert.deepEqual(listed, ['src/db/pool.ts', 'src/index.ts']);
      assert.ok(!rc.prompt.includes('POOL_MAX = 200'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('(6f) --src skips invalid UTF-8, NUL and oversized files with a stderr note', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'triageforge-src-bin-'));
    try {
      writeFileSync(join(dir, 'app.js'), 'const pool = createPool({ max: 200 });\n');
      writeFileSync(join(dir, 'bad.txt'), Buffer.from([0x61, 0xc3, 0x28, 0x0a]));
      writeFileSync(join(dir, 'nul.txt'), Buffer.from('abc\0def\n'));
      writeFileSync(join(dir, 'huge.txt'), 'a'.repeat(4 * 200_000 + 1));
      const outs: string[] = [];
      const errs: string[] = [];
      const code = await runCli([...SAMPLE_PATHS, '--src', dir], { GEMINI_API_KEY: KEY }, {
        baseUrl: fake.baseUrl,
        out: (t) => outs.push(t),
        err: (t) => errs.push(t),
      });
      assert.equal(code, 0, errs.join('\n'));
      assert.deepEqual(errs.sort(), [
        `skipped ${join(dir, 'bad.txt')}: binary`,
        `skipped ${join(dir, 'huge.txt')}: too large`,
        `skipped ${join(dir, 'nul.txt')}: binary`,
      ]);
      const rc = fake.calls.find((c) => c.agent === 'root_cause');
      assert.ok(rc);
      const listed = (rc.input.sourceFiles as { path: string; lines: number }[]).map((f) => f.path);
      assert.deepEqual(listed, ['app.js']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('(6e) --src without a value or without a log prints the usage and returns 2', async () => {
    const errs: string[] = [];
    const deps = { baseUrl: fake.baseUrl, out: () => {}, err: (t: string) => errs.push(t) };
    assert.equal(await runCli([...SAMPLE_PATHS, '--src'], { GEMINI_API_KEY: KEY }, deps), 2);
    assert.equal(await runCli(['--src', SAMPLE_DIR], { GEMINI_API_KEY: KEY }, deps), 2);
    assert.ok(errs.every((e) => /Usage/.test(e)));
    assert.equal(fake.calls.length, 0);
  });

  test('(6c) a failed run prints only the message and returns 1', async () => {
    const errs: string[] = [];
    fake.handler = () => ({ status: 400, body: { error: { code: 400, message: `bad key ${KEY}` } } });
    const code = await runCli(SAMPLE_PATHS, { GEMINI_API_KEY: KEY }, { baseUrl: fake.baseUrl, out: () => {}, err: (t) => errs.push(t) });
    assert.equal(code, 1);
    assert.equal(errs.length, 1);
    assert.match(errs[0], /HTTP 400/);
    assert.ok(!errs[0].includes(KEY));
  });
});

describe('live HTTP server', () => {
  test('(7) reports mode live and the model; the fault toggle waits the real Retry-After', async () => {
    const { model, config } = liveModel(fake);
    const srv = createServer({ model, modelId: config.model, timeoutMs: liveResilienceTimeoutMs(config) });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = srv.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      const health = await (await fetch(base + '/health')).json();
      assert.equal(health.mode, 'live');
      assert.equal(health.model, GEMINI_DEFAULT_MODEL);
      const api = await (await fetch(base + '/api')).json();
      assert.equal(api.mode, 'live');
      assert.equal(api.model, GEMINI_DEFAULT_MODEL);

      const res = await fetch(base + '/api/triage', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ files: FILES, faults: true }),
      });
      assert.equal(res.status, 200);
      const result = (await res.json()) as TriageResult;
      assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
      // rate_limit fault on log_analyst: retried after >= 1000 ms with the real sleep (no 100 ms timeout fault).
      assert.equal(result.guardrails?.rateLimited, 1);
      assert.equal(result.guardrails?.timeouts, 0);
      const retry = result.trace.find((e) => e.kind === 'guardrail' && e.name === 'model_retry');
      const out = retry?.output as { agent: string; reason: string; delayMs: number } | undefined;
      assert.equal(out?.agent, 'log_analyst');
      assert.equal(out?.reason, 'rate_limit');
      assert.ok((out?.delayMs ?? 0) >= 1000);
      assert.ok((retry?.durationMs ?? 0) >= 0);
      // malformed fault on root_cause: repaired, then the server reply is used.
      assert.deepEqual(agentEvents(result, 'root_cause').map((e) => e.status), ['retried', 'ok']);
      assert.deepEqual(agentEvents(result, 'root_cause', 'ok')[0].output, fake.sent.get('root_cause')?.[0]);
      assert.equal(result.model, GEMINI_DEFAULT_MODEL);
      // The page lists what the fault switch did; the answer is the fake Gemini server's.
      assert.deepEqual(result.injectedFaults.map((f) => [f.agent, f.kind]), [['log_analyst', 'rate_limit'], ['root_cause', 'malformed']]);
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

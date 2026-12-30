// Agents choosing their own tools through Gemini function calling, end to end
// against a LOCAL fake Gemini server (node:http on 127.0.0.1, port 0). No real
// network, no real key. The fake identifies the agent by its systemInstruction,
// reads the tool mode from toolConfig and answers with function calls or JSON.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { triage } from '../src/orchestrator/orchestrator.ts';
import type { TriageFile } from '../src/orchestrator/orchestrator.ts';
import { loadConfig } from '../src/config.ts';
import { createGeminiTriageModel } from '../src/models/geminiTriageModel.ts';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM, runLogAnalyst } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import { AgentOutputError } from '../src/agents/base.ts';
import type { AgentContext, AgentName, EntryView } from '../src/agents/types.ts';
import { Trace, createRunState } from '../src/orchestrator/trace.ts';
import { MemoryStore } from '../src/memory/store.ts';
import { createAgentToolbox, createToolBudget } from '../src/tools/agentTools.ts';
import { parseLogBundle } from '../src/tools/logParser.ts';
import { SCHEMAS } from '../src/schema/schemas.ts';
import type { TraceEvent, TriageResult } from '../src/schema/schemas.ts';
import { validate } from '../src/schema/validate.ts';

const KEY = 'test-key-not-real-0123456789';
const SAMPLE_DIR = fileURLToPath(new URL('../data/samples/db-pool-exhaustion/', import.meta.url));
const FILES: TriageFile[] = ['api.log', 'db.log'].map((name) => ({ name, content: readFileSync(join(SAMPLE_DIR, name), 'utf8') }));

const AGENT_BY_SYSTEM: Record<string, AgentName> = {
  [ROUTER_SYSTEM]: 'router',
  [LOG_ANALYST_SYSTEM]: 'log_analyst',
  [ROOT_CAUSE_SYSTEM]: 'root_cause',
  [FIX_PROPOSER_SYSTEM]: 'fix_proposer',
  [VERIFIER_SYSTEM]: 'verifier',
};

// ---------- canned final answers (valid for each schema and check) ----------

type Json = Record<string, any>;

function ev(e: EntryView): { file: string; line: number; excerpt: string } {
  return { file: e.file, line: e.line, excerpt: e.text.slice(0, 120) };
}
function firstError(input: Json): EntryView {
  const entries = input.entries as EntryView[];
  return entries.find((e) => e.isError) ?? entries[0];
}

const ANSWERS: Record<AgentName, (input: Json) => unknown> = {
  router: (input) => ({
    relevantFiles: (input.files as { name: string }[]).map((f) => f.name),
    suspectedCategories: ['resource-exhaustion'],
    focusServices: ['api'],
    rationale: 'Connection errors after a config reload.',
  }),
  log_analyst: (input) => {
    if ((input.entries as EntryView[]).length === 0) {
      return { findings: [{ service: 'api', signal: 'none', count: 1, firstSeen: null, evidence: [{ file: 'api.log', line: 1, excerpt: 'x' }] }], timelineSummary: 'Nothing.' };
    }
    const e = firstError(input);
    return {
      findings: [{ service: e.service ?? 'api', signal: 'connection slots exhausted', count: 3, firstSeen: e.timestamp, evidence: [ev(e)] }],
      timelineSummary: 'A config reload raised the worker count, then connections ran out.',
    };
  },
  root_cause: (input) => ({
    hypotheses: [
      { category: 'resource-exhaustion', service: 'api', summary: 'Postgres connection slots exhausted by the api pools.', confidence: 0.86, evidence: [ev(firstError(input))] },
    ],
  }),
  fix_proposer: (input) => ({
    fixes: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, title: 'Lower WORKERS', steps: ['Restore service.'], risk: 'low' })),
  }),
  verifier: (input) => ({
    verdicts: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, verdict: 'confirmed', reasons: ['grep_logs: the signal is in the logs.'] })),
  }),
};

// ---------- fake Gemini server ----------

interface Call {
  n: number;
  agent: AgentName;
  body: any;
  /** toolConfig mode, or null when no tools were declared. */
  mode: string | null;
  input: Json;
}

/** parts: a raw model reply (function calls and/or text); undefined = the canned JSON answer. */
type Handler = (call: Call) => unknown[] | undefined;

interface Fake {
  baseUrl: string;
  calls: Call[];
  handler: Handler | null;
  /** usageMetadata.totalTokenCount of every reply. */
  totalTokens: number;
  close(): Promise<void>;
}

function promptInput(prompt: string): Json {
  const open = '<<<LOG_DATA\n';
  const start = prompt.indexOf(open);
  const end = prompt.indexOf('\nLOG_DATA>>>');
  assert.ok(start >= 0 && end > start, 'prompt carries the fenced JSON input');
  return JSON.parse(prompt.slice(start + open.length, end)) as Json;
}

async function startFake(): Promise<Fake> {
  const fake: Fake = { baseUrl: '', calls: [], handler: null, totalTokens: 15, close: async () => {} };
  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const agent = AGENT_BY_SYSTEM[body.systemInstruction.parts[0].text];
      assert.ok(agent, 'systemInstruction is one of the five agents');
      const call: Call = {
        n: fake.calls.length + 1,
        agent,
        body,
        mode: body.toolConfig?.functionCallingConfig?.mode ?? null,
        input: promptInput(body.contents[0].parts[0].text),
      };
      fake.calls.push(call);
      const parts = fake.handler?.(call) ?? [{ text: JSON.stringify(ANSWERS[agent](call.input)) }];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: fake.totalTokens - 5, candidatesTokenCount: 5, totalTokenCount: fake.totalTokens },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  fake.baseUrl = `http://127.0.0.1:${addr.port}`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fake;
}

function fnCall(name: string, args?: Record<string, unknown>, id?: string): unknown {
  return { functionCall: { name, ...(args === undefined ? {} : { args }), ...(id ? { id } : {}) } };
}

function model(fake: Fake) {
  return createGeminiTriageModel(loadConfig({ TRIAGEFORGE_GEMINI_API_KEY: KEY }), { baseUrl: fake.baseUrl });
}

const noSleep = async (): Promise<void> => {};

function modelToolEvents(trace: TraceEvent[], agent?: AgentName): TraceEvent[] {
  return trace.filter((e) => {
    const input = e.input as Json | null;
    return e.kind === 'tool' && input !== null && input.chosenBy === 'model' && (agent === undefined || input.agent === agent);
  });
}

function guardrails(trace: TraceEvent[], name: string): TraceEvent[] {
  return trace.filter((e) => e.kind === 'guardrail' && e.name === name);
}

// ---------- tests ----------

let fake: Fake;
before(async () => {
  fake = await startFake();
});
after(async () => {
  await fake.close();
});
beforeEach(() => {
  fake.calls = [];
  fake.handler = null;
  fake.totalTokens = 15;
});

describe('agents call tools through Gemini function calling', () => {
  test('(a) a requested call is executed and its result sent back as a functionResponse', async () => {
    const signed = { ...(fnCall('grep_logs', { patterns: ['remaining connection slots'], max: 3 }, 'call-1') as Json), thoughtSignature: 'sig-abc' };
    fake.handler = (c) => {
      const turns = c.body.contents.length;
      if (c.agent === 'log_analyst' && turns === 1) return [{ text: 'Let me search.', thought: true }, signed];
      if (c.agent === 'root_cause' && turns === 1) return [fnCall('check_config_diff')];
      if (c.agent === 'verifier' && turns === 1) return [fnCall('correlate_timeline', { category: 'aliens', service: 'api' })];
      return undefined;
    };
    const result: TriageResult = await triage({ files: FILES }, { model: model(fake), resilience: { sleep: noSleep } });
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);

    // Tools are declared only for the three tool-using agents, in AUTO mode.
    for (const c of fake.calls) {
      const usesTools = c.agent === 'log_analyst' || c.agent === 'root_cause' || c.agent === 'verifier';
      assert.equal(c.mode, usesTools ? 'AUTO' : null, `${c.agent} request ${c.n}`);
      if (usesTools) {
        assert.deepEqual(c.body.tools[0].functionDeclarations.map((d: Json) => d.name), ['grep_logs', 'correlate_timeline', 'check_config_diff']);
        assert.ok(!('responseMimeType' in c.body.generationConfig));
      }
    }

    // log_analyst: the model turn is echoed unchanged (thoughtSignature kept), then the functionResponse.
    const la = fake.calls.filter((c) => c.agent === 'log_analyst');
    assert.equal(la.length, 2);
    const contents = la[1].body.contents;
    assert.equal(contents.length, 3);
    assert.deepEqual(contents[1], { role: 'model', parts: [{ text: 'Let me search.', thought: true }, signed] });
    assert.equal(contents[2].role, 'user');
    const fr = contents[2].parts[0].functionResponse;
    assert.equal(fr.name, 'grep_logs');
    assert.equal(fr.id, 'call-1');
    assert.ok(fr.response.total > 0, 'grep found the connection errors');
    assert.equal(fr.response.matches.length, 3);
    assert.match(fr.response.matches[0].text, /remaining connection slots/);

    // The trace shows agent, call number, chosenBy, args and result.
    const laTool = modelToolEvents(result.trace, 'log_analyst');
    assert.equal(laTool.length, 1);
    assert.equal(laTool[0].name, 'grep_logs');
    assert.equal(laTool[0].status, 'ok');
    assert.deepEqual(laTool[0].input, { agent: 'log_analyst', call: 1, chosenBy: 'model', args: { patterns: ['remaining connection slots'], max: 3 } });
    assert.deepEqual(laTool[0].output, fr.response);
    const laAgent = result.trace.find((e) => e.kind === 'agent' && e.name === 'log_analyst' && e.status === 'ok');
    assert.equal((laAgent?.input as Json).toolCalls, 1);
    assert.equal(laAgent?.usage?.outputTokens, 10, 'the tokens of both requests count');

    // root_cause: a tool without arguments.
    const rcTool = modelToolEvents(result.trace, 'root_cause');
    assert.equal(rcTool.length, 1);
    assert.equal(rcTool[0].name, 'check_config_diff');
    assert.deepEqual((rcTool[0].input as Json).args, {});
    const rc2 = fake.calls.filter((c) => c.agent === 'root_cause')[1];
    assert.equal(rc2.body.contents[2].parts[0].functionResponse.response.hasDiff, false);

    // verifier: bad arguments come back as {error}, recorded as an error event; the run goes on.
    const vTool = modelToolEvents(result.trace, 'verifier');
    assert.equal(vTool.length, 1);
    assert.equal(vTool[0].status, 'error');
    assert.equal(vTool[0].output, null);
    assert.match(vTool[0].error ?? '', /category must be one of/);
    const v2 = fake.calls.filter((c) => c.agent === 'verifier')[1];
    assert.match(v2.body.contents[2].parts[0].functionResponse.response.error, /category must be one of/);

    assert.equal(result.diagnosis[0].summary, 'Postgres connection slots exhausted by the api pools.');
    assert.equal(result.diagnosis[0].verification?.verdict, 'confirmed');
    assert.ok(!JSON.stringify(result).includes(KEY));
  });

  test('(b) an endless caller is stopped at 6 calls with bounded requests', async () => {
    fake.handler = (c) => (c.agent === 'log_analyst' ? [fnCall('grep_logs', { patterns: ['error ' + c.n] })] : undefined);
    const bundle = parseLogBundle(FILES);
    const trace = new Trace(() => 0);
    const budget = createToolBudget();
    const ctx: AgentContext = {
      model: model(fake),
      trace,
      state: createRunState('run-endless', ['api.log', 'db.log']),
      memory: new MemoryStore('run-endless'),
      now: () => 0,
      tools: createAgentToolbox(bundle, [], (h) => h),
      budget,
    };
    await assert.rejects(
      runLogAnalyst(ctx, { files: ['api.log'], services: ['api'], suspectedCategories: [], entries: [] }),
      (err: unknown) => {
        assert.ok(err instanceof AgentOutputError);
        assert.equal(err.attempts, 3);
        assert.match(err.message, /model kept calling tools after the limit/);
        return true;
      },
    );
    const events = trace.list();
    assert.equal(modelToolEvents(events).length, 6);
    assert.deepEqual(modelToolEvents(events).map((e) => (e.input as Json).call), [1, 2, 3, 4, 5, 6]);
    const limit = guardrails(events, 'tool_call_limit');
    assert.equal(limit.length, 1);
    assert.equal(limit[0].status, 'fallback');
    assert.equal((limit[0].output as Json).agent, 'log_analyst');
    assert.equal(budget.callsByAgent.log_analyst, 6);
    // Attempt 1: 6 AUTO requests + 1 NONE; attempts 2 and 3 start at the limit: 1 NONE each.
    assert.deepEqual(fake.calls.map((c) => c.mode), ['AUTO', 'AUTO', 'AUTO', 'AUTO', 'AUTO', 'AUTO', 'NONE', 'NONE', 'NONE']);
    for (const c of fake.calls) assert.equal(c.body.tools[0].functionDeclarations.length, 3, 'declarations still sent with NONE');
    assert.ok(fake.calls.length <= 3 * (budget.maxCallsPerAgent + 2));
    const agentEvents = events.filter((e) => e.kind === 'agent');
    assert.deepEqual(agentEvents.map((e) => e.status), ['retried', 'retried', 'error']);
    assert.deepEqual(agentEvents.map((e) => (e.input as Json).toolCalls), [6, 0, 0]);
  });

  test('(b2) calls past the limit are answered with an error and the model then answers', async () => {
    fake.handler = (c) =>
      c.agent === 'log_analyst' && c.mode === 'AUTO'
        ? [1, 2, 3, 4].map((k) => fnCall('grep_logs', { patterns: [`p${c.n}-${k}`] }))
        : undefined;
    const result = await triage({ files: FILES }, { model: model(fake), resilience: { sleep: noSleep } });
    assert.equal(modelToolEvents(result.trace, 'log_analyst').length, 6);
    assert.equal(guardrails(result.trace, 'tool_call_limit').length, 1);
    const la = fake.calls.filter((c) => c.agent === 'log_analyst');
    assert.deepEqual(la.map((c) => c.mode), ['AUTO', 'AUTO', 'NONE']);
    const responses = la[2].body.contents[4].parts.map((p: Json) => p.functionResponse.response);
    assert.equal(responses.length, 4);
    assert.ok(!('error' in responses[0]) && !('error' in responses[1]));
    assert.deepEqual(responses[2], { error: 'tool call limit reached: give your final JSON answer now' });
    assert.deepEqual(responses[3], { error: 'tool call limit reached: give your final JSON answer now' });
    assert.ok(result.diagnosis.length > 0);
  });

  test('(c) the token limit stops tool calls for the rest of the run', async () => {
    fake.totalTokens = 60;
    fake.handler = (c) =>
      (c.agent === 'log_analyst' || c.agent === 'root_cause') && c.mode === 'AUTO'
        ? [fnCall('grep_logs', { patterns: ['FATAL'] }), fnCall('check_config_diff')]
        : undefined;
    const result = await triage({ files: FILES }, { model: model(fake), maxRunTokens: 100, resilience: { sleep: noSleep } });

    // log_analyst: request 1 (0 tokens used) runs both calls; request 2 pushes usage to 120,
    // so its calls get the token-limit error; request 3 goes out with mode NONE.
    const la = fake.calls.filter((c) => c.agent === 'log_analyst');
    assert.deepEqual(la.map((c) => c.mode), ['AUTO', 'AUTO', 'NONE']);
    assert.equal(modelToolEvents(result.trace, 'log_analyst').length, 2);
    const responses = la[2].body.contents[4].parts.map((p: Json) => p.functionResponse.response);
    assert.deepEqual(responses, [
      { error: 'token limit reached: give your final JSON answer now' },
      { error: 'token limit reached: give your final JSON answer now' },
    ]);
    const limit = guardrails(result.trace, 'token_limit');
    assert.equal(limit.length, 1);
    assert.equal((limit[0].output as Json).agent, 'log_analyst');
    assert.ok((limit[0].output as Json).usedTokens >= 100);

    // Later agents get no tool calls at all (mode NONE, declarations still sent).
    for (const agent of ['root_cause', 'verifier'] as AgentName[]) {
      const calls = fake.calls.filter((c) => c.agent === agent);
      assert.deepEqual(calls.map((c) => c.mode), ['NONE'], agent);
      assert.equal(calls[0].body.tools[0].functionDeclarations.length, 3);
      assert.equal(modelToolEvents(result.trace, agent).length, 0);
    }
    assert.ok(result.diagnosis.length > 0);
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
  });
});

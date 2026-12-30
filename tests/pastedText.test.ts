// The pasted-text path end to end: POST /api/triage with {files:[{name:'pasted.log', content}]}
// (what public/app.js sends for the paste box) through createServer and a real
// GeminiTriageModel, against a LOCAL fake Gemini HTTP server (127.0.0.1, port 0).
// It proves the password, e-mail, IP and Bearer token in the pasted text reach the
// fake Gemini server only as [SECRET_n] / [EMAIL_n] / [IP_n] placeholders.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';
import { createGeminiTriageModel, liveResilienceTimeoutMs } from '../src/models/geminiTriageModel.ts';
import { createServer } from '../src/server.ts';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';
import { SCHEMAS } from '../src/schema/schemas.ts';
import type { TriageResult } from '../src/schema/schemas.ts';
import { validate } from '../src/schema/validate.ts';

const KEY = 'test-key-not-real-0123456789';

// Test-only fake values (nothing real): one of each kind the masker must catch.
const PASSWORD = 'hunter2-Sup3rSecret';
const EMAIL = 'alice.smith@example.com';
const IPV4 = '203.0.113.45';
const BEARER = 'abcDEF123456ghiJKL7890tokenvalue';
const ORIGINALS = [PASSWORD, EMAIL, IPV4, BEARER];

const PASTED = [
  '2026-12-22T16:45:20Z INFO api: starting 8 workers',
  `2026-12-22T16:45:21Z ERROR api: login failed for ${EMAIL} password=${PASSWORD}`,
  `2026-12-22T16:45:22Z ERROR api: connect ECONNREFUSED ${IPV4}:5432`,
  `2026-12-22T16:45:23Z ERROR api: upstream rejected request Authorization: Bearer ${BEARER}`,
  '2026-12-22T16:45:24Z ERROR api: too many connection retries, giving up',
  '',
].join('\n');

const AGENT_BY_SYSTEM: Record<string, AgentName> = {
  [ROUTER_SYSTEM]: 'router',
  [LOG_ANALYST_SYSTEM]: 'log_analyst',
  [ROOT_CAUSE_SYSTEM]: 'root_cause',
  [FIX_PROPOSER_SYSTEM]: 'fix_proposer',
  [VERIFIER_SYSTEM]: 'verifier',
};

type Input = Record<string, any>;

function promptInput(prompt: string): Input {
  const open = '<<<LOG_DATA\n';
  const start = prompt.indexOf(open);
  const end = prompt.indexOf('\nLOG_DATA>>>');
  assert.ok(start >= 0 && end > start, 'prompt carries the fenced JSON input');
  return JSON.parse(prompt.slice(start + open.length, end)) as Input;
}

function ev(e: EntryView): { file: string; line: number; excerpt: string } {
  return { file: e.file, line: e.line, excerpt: e.text.slice(0, 120) };
}
function firstError(input: Input): EntryView {
  const entries = input.entries as EntryView[];
  return entries.find((e) => e.isError) ?? entries[0];
}

// Canned replies of the fake server (valid for each agent's schema), built from the agent's own input.
const ANSWERS: Record<AgentName, (input: Input) => unknown> = {
  router: (input) => ({
    relevantFiles: (input.files as { name: string }[]).map((f) => f.name),
    suspectedCategories: ['dependency'],
    focusServices: ['api'],
    rationale: 'The api cannot reach its database.',
  }),
  log_analyst: (input) => {
    const e = firstError(input);
    return {
      findings: [{ service: e.service ?? 'api', signal: 'connection refused', count: 1, firstSeen: e.timestamp, evidence: [ev(e)] }],
      timelineSummary: 'Login failures, then refused connections.',
    };
  },
  root_cause: (input) => ({
    hypotheses: [
      { category: 'dependency', service: 'api', summary: 'The database refuses connections.', confidence: 0.7, evidence: [ev(firstError(input))] },
    ],
  }),
  fix_proposer: (input) => ({
    fixes: (input.hypotheses as unknown[]).map((_, i) => ({
      hypothesisIndex: i,
      title: 'Check the database host',
      steps: ['Check that the database is up.'],
      risk: 'low',
    })),
  }),
  verifier: (input) => ({
    verdicts: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, verdict: 'confirmed', reasons: ['grep_logs: the signal is in the logs.'] })),
  }),
};

interface FakeGemini {
  baseUrl: string;
  /** Raw request bodies exactly as received. */
  bodies: string[];
  agents: AgentName[];
  close(): Promise<void>;
}

async function startFakeGemini(): Promise<FakeGemini> {
  const fake: FakeGemini = { baseUrl: '', bodies: [], agents: [], close: async () => {} };
  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      fake.bodies.push(raw);
      const body = JSON.parse(raw);
      const agent = AGENT_BY_SYSTEM[body.systemInstruction.parts[0].text];
      assert.ok(agent, 'systemInstruction is one of the five agents');
      fake.agents.push(agent);
      const answer = ANSWERS[agent](promptInput(body.contents[0].parts[0].text));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 42, candidatesTokenCount: 7 },
        }),
      );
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

let fake: FakeGemini;
before(async () => {
  fake = await startFakeGemini();
});
after(async () => {
  await fake.close();
});

describe('pasted text through POST /api/triage', () => {
  test('reaches the fake Gemini server only in masked form; counts, model and usage are reported', async () => {
    const config = loadConfig({ TRIAGEFORGE_GEMINI_API_KEY: KEY });
    const model = createGeminiTriageModel(config, { baseUrl: fake.baseUrl });
    const srv = createServer({ model, modelId: config.model, timeoutMs: liveResilienceTimeoutMs(config) });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = srv.address();
      assert.ok(addr && typeof addr === 'object');
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/triage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ files: [{ name: 'pasted.log', content: PASTED }] }),
      });
      const text = await res.text();
      assert.equal(res.status, 200, text);
      const result = JSON.parse(text) as TriageResult;
      assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
      assert.deepEqual(result.files, ['pasted.log']);

      // Every agent called the fake server; no original value is in any request body.
      assert.deepEqual(new Set(fake.agents), new Set(Object.values(AGENT_BY_SYSTEM)));
      assert.ok(fake.bodies.length >= 5);
      for (const body of fake.bodies) {
        for (const original of ORIGINALS) assert.ok(!body.includes(original), `a request body contains ${original}`);
      }
      // The placeholders did reach the model, so the masked lines were sent, not dropped.
      const all = fake.bodies.join('\n');
      for (const placeholder of ['[SECRET_', '[EMAIL_', '[IP_']) assert.ok(all.includes(placeholder), `no request body contains ${placeholder}`);
      // The scheme word and the port stay visible.
      assert.ok(all.includes('Bearer [SECRET_'), 'Authorization keeps its scheme word');
      assert.match(all, /\[IP_\d+\]:5432/);

      // Nor are they in the result (trace, memory, diagnosis).
      for (const original of ORIGINALS) assert.ok(!text.includes(original), `the result contains ${original}`);

      const masked = result.guardrails?.masked;
      assert.ok(masked, 'guardrails.masked is set');
      assert.ok(masked.secrets > 0, 'secrets were masked');
      assert.ok(masked.emails > 0, 'e-mails were masked');
      assert.ok(masked.ips > 0, 'IPs were masked');

      // Each agent step carries the model name and the token usage from the reply.
      const agentEvents = result.trace.filter((e) => e.kind === 'agent');
      assert.ok(agentEvents.length >= 5);
      for (const e of agentEvents) {
        assert.equal(e.model, config.model, `${e.name} has the model name`);
        assert.deepEqual(e.usage, { inputTokens: 42, outputTokens: 7 }, `${e.name} has usage`);
      }
      assert.deepEqual(result.stats.tokens, { input: 42 * agentEvents.length, output: 7 * agentEvents.length });
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe('the page', () => {
  const html = readFileSync(fileURLToPath(new URL('../public/index.html', import.meta.url)), 'utf8');

  test('has the paste box and the privacy notice with every point', () => {
    assert.match(html, /<textarea id="paste-input"/);
    assert.ok(html.includes('data-testid="privacy-notice"'));
    const notice = /<aside class="privacy-notice"[\s\S]*?<\/aside>/.exec(html)?.[0] ?? '';
    assert.ok(notice, 'privacy notice block present');
    assert.match(notice, /sent to Google Gemini/);
    assert.match(notice, /Secrets, e-mail addresses and IP addresses are masked before anything is sent/);
    assert.match(notice, /can miss things/);
    assert.match(notice, /free tier, Google may use what is sent to improve its products/);
    assert.match(notice, /Don't paste or upload anything you are not allowed to share/);
    // The notice sits with the inputs, before the paste box.
    assert.ok(html.indexOf('privacy-notice') < html.indexOf('id="paste-input"'));
  });

  test('has the limits line and the mask-info line', () => {
    assert.ok(html.includes('id="limits-info"'));
    assert.ok(html.includes('id="mask-info"'));
  });
});

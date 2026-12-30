// One test per claim in the team plan. Every model call goes to a LOCAL fake
// Gemini HTTP server (127.0.0.1, port 0) through a real GeminiTriageModel; no
// network, no real key, no real Gemini.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { triage } from '../src/orchestrator/orchestrator.ts';
import type { TriageFile } from '../src/orchestrator/orchestrator.ts';
import { loadConfig } from '../src/config.ts';
import { createGeminiTriageModel, liveResilienceTimeoutMs, SETUP_MESSAGE } from '../src/models/geminiTriageModel.ts';
import { createServer } from '../src/server.ts';
import type { ServerOptions } from '../src/server.ts';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';
import { SCHEMAS } from '../src/schema/schemas.ts';
import type { TraceEvent, TriageResult } from '../src/schema/schemas.ts';
import { validate } from '../src/schema/validate.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const KEY = 'test-key-not-real-0123456789';
const SAMPLE_DIR = join(repoRoot, 'data/samples/db-pool-exhaustion');
const FILES: TriageFile[] = ['api.log', 'db.log'].map((name) => ({ name, content: readFileSync(join(SAMPLE_DIR, name), 'utf8') }));

const FIVE: AgentName[] = ['router', 'log_analyst', 'root_cause', 'fix_proposer', 'verifier'];
const TOOL_USERS: AgentName[] = ['log_analyst', 'root_cause', 'verifier'];
const AGENT_FILES: Record<AgentName, string> = {
  router: 'src/agents/router.ts',
  log_analyst: 'src/agents/logAnalyst.ts',
  root_cause: 'src/agents/rootCause.ts',
  fix_proposer: 'src/agents/fixProposer.ts',
  verifier: 'src/agents/verifier.ts',
};
const AGENT_BY_SYSTEM: Record<string, AgentName> = {
  [ROUTER_SYSTEM]: 'router',
  [LOG_ANALYST_SYSTEM]: 'log_analyst',
  [ROOT_CAUSE_SYSTEM]: 'root_cause',
  [FIX_PROPOSER_SYSTEM]: 'fix_proposer',
  [VERIFIER_SYSTEM]: 'verifier',
};

// ---------- fake Gemini server ----------

type Json = Record<string, any>;

function ev(e: EntryView): { file: string; line: number; excerpt: string } {
  return { file: e.file, line: e.line, excerpt: e.text.slice(0, 120) };
}
function firstError(input: Json): EntryView {
  const entries = input.entries as EntryView[];
  return entries.find((e) => e.isError) ?? entries[0];
}

/** Valid final JSON answers, built from each agent's own input. */
const ANSWERS: Record<AgentName, (input: Json) => unknown> = {
  router: (input) => ({
    relevantFiles: (input.files as { name: string }[]).map((f) => f.name),
    suspectedCategories: ['resource-exhaustion'],
    focusServices: ['api'],
    rationale: 'Connection errors in the api.',
  }),
  log_analyst: (input) => {
    const e = firstError(input);
    return {
      findings: [{ service: e.service ?? 'api', signal: 'connection errors', count: 1, firstSeen: e.timestamp, evidence: [ev(e)] }],
      timelineSummary: 'Errors start, then requests fail.',
    };
  },
  root_cause: (input) => ({
    hypotheses: [
      { category: 'resource-exhaustion', service: 'api', summary: 'Database connections are exhausted.', confidence: 0.8, evidence: [ev(firstError(input))] },
    ],
  }),
  fix_proposer: (input) => ({
    fixes: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, title: 'Lower the pool size', steps: ['Restore service.'], risk: 'low' })),
  }),
  verifier: (input) => ({
    verdicts: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, verdict: 'confirmed', reasons: ['grep_logs: the signal is in the logs.'] })),
  }),
};

interface Call {
  agent: AgentName;
  body: Json;
  /** Names of the declared functions, or [] when the request declared no tools. */
  declared: string[];
}

interface Fake {
  baseUrl: string;
  calls: Call[];
  /** When true, the first request of each tool-using agent answers with a grep_logs functionCall. */
  callTools: boolean;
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
  const fake: Fake = { baseUrl: '', calls: [], callTools: false, close: async () => {} };
  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json;
      const agent = AGENT_BY_SYSTEM[body.systemInstruction?.parts?.[0]?.text];
      assert.ok(agent, 'systemInstruction is one of the five agents');
      const declared: string[] = (body.tools ?? []).flatMap((t: Json) => (t.functionDeclarations ?? []).map((d: Json) => d.name));
      fake.calls.push({ agent, body, declared });
      const firstTurn = body.contents.length === 1;
      const parts =
        fake.callTools && firstTurn && TOOL_USERS.includes(agent)
          ? [{ functionCall: { name: 'grep_logs', args: { patterns: ['error'], max: 3 } } }]
          : [{ text: JSON.stringify(ANSWERS[agent](promptInput(body.contents[0].parts[0].text))) }];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  fake.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fake;
}

const config = loadConfig({ TRIAGEFORGE_GEMINI_API_KEY: KEY });
function model(fake: Fake) {
  return createGeminiTriageModel(config, { baseUrl: fake.baseUrl });
}
const noSleep = async (): Promise<void> => {};

async function withServer<T>(options: ServerOptions, fn: (base: string) => Promise<T>): Promise<T> {
  const srv = createServer(options);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  try {
    return await fn(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`);
  } finally {
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

function postTriage(base: string, files: TriageFile[]): Promise<Response> {
  return fetch(base + '/api/triage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files }) });
}

// ---------- file helpers ----------

const BINARY = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.pdf', '.zip', '.gz']);

function textFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...textFiles(path));
    else if (entry.isFile() && !BINARY.has(extname(entry.name).toLowerCase())) out.push(path);
  }
  return out;
}

function rel(file: string): string {
  return relative(repoRoot, file).replace(/\\/g, '/');
}

/** Lines matching `re` in the given files, as "path:line: text". */
function hits(files: string[], re: RegExp): string[] {
  const out: string[] = [];
  for (const file of files) {
    readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
      if (re.test(line)) out.push(`${rel(file)}:${i + 1}: ${line.trim()}`);
    });
  }
  return out;
}

function docFiles(): string[] {
  const top = ['README.md', 'SUBMISSION.md', 'DEPLOY.md', 'VIDEO.md', 'NEEDS-YOU.md'].map((f) => join(repoRoot, f)).filter((f) => existsSync(f));
  const docsDir = join(repoRoot, 'docs');
  const docs = existsSync(docsDir) ? textFiles(docsDir).filter((f) => rel(f) !== 'docs/BACKLOG.md') : [];
  return [...top, ...docs];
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
  fake.callTools = false;
});

test('claim 1: the five agents (router, log analyst, root-cause, fix-proposer, verifier) all call Gemini through TriageModel', async () => {
  const result: TriageResult = await triage({ files: FILES }, { model: model(fake), resilience: { sleep: noSleep } });
  assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
  assert.ok(result.diagnosis.length > 0, 'a diagnosis came back');

  // Every request that reached the Gemini endpoint came from one of the five agents, and each of them sent one.
  assert.deepEqual([...new Set(fake.calls.map((c) => c.agent))].sort(), [...FIVE].sort());
  for (const c of fake.calls) assert.equal(c.body.systemInstruction.parts.length, 1);

  // Each agent's trace step names the Gemini model.
  for (const agent of FIVE) {
    const step = result.trace.find((e) => e.kind === 'agent' && e.name === agent && e.status === 'ok');
    assert.ok(step, `${agent} has an ok agent step`);
    assert.equal(step.model, config.model, `${agent} ran on ${config.model}`);
  }

  // Statically: each agent file goes through runAgent and never calls a provider or fetch itself.
  for (const agent of FIVE) {
    const src = readFileSync(join(repoRoot, AGENT_FILES[agent]), 'utf8');
    assert.match(src, /import \{[^}]*\brunAgent\b[^}]*\} from '\.\/base\.ts'/, `${agent} imports runAgent`);
    assert.match(src, /\brunAgent\s*</, `${agent} calls runAgent`);
    assert.doesNotMatch(src, /\bfetch\s*\(/, `${agent} calls fetch`);
    assert.doesNotMatch(src, /\.complete\s*\(/, `${agent} calls a model directly`);
    assert.doesNotMatch(src, /from '\.\.\/models\//, `${agent} imports a provider`);
  }
  const base = readFileSync(join(repoRoot, 'src/agents/base.ts'), 'utf8');
  assert.match(base, /ctx\.model\.complete\(/, 'runAgent calls the TriageModel');
});

test('claim 2: the log analyst, root-cause and verifier agents pick tools by Gemini function calling', async () => {
  fake.callTools = true;
  const result: TriageResult = await triage({ files: FILES }, { model: model(fake), resilience: { sleep: noSleep } });
  assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);

  for (const agent of TOOL_USERS) {
    const steps = result.trace.filter((e: TraceEvent) => {
      const input = e.input as Json | null;
      return e.kind === 'tool' && input !== null && input.chosenBy === 'model' && input.agent === agent;
    });
    assert.equal(steps.length, 1, `${agent} ran the tool the model asked for`);
    assert.equal(steps[0].name, 'grep_logs');
    assert.equal(steps[0].status, 'ok');

    const calls = fake.calls.filter((c) => c.agent === agent);
    assert.ok(calls.length >= 2, `${agent} sent the tool result back`);
    for (const c of calls) assert.deepEqual(c.declared, ['grep_logs', 'correlate_timeline', 'check_config_diff'], `${agent} declared its tools`);
    assert.equal(calls[1].body.contents.at(-1).parts[0].functionResponse.name, 'grep_logs');
  }
  for (const agent of ['router', 'fix_proposer'] as AgentName[]) {
    const calls = fake.calls.filter((c) => c.agent === agent);
    assert.ok(calls.length >= 1, `${agent} called the model`);
    for (const c of calls) assert.deepEqual(c.declared, [], `${agent} declares no tools`);
  }

  // Statically: exactly the three tool-using agents set useTools.
  for (const agent of FIVE) {
    const src = readFileSync(join(repoRoot, AGENT_FILES[agent]), 'utf8');
    assert.equal(/useTools:\s*true/.test(src), TOOL_USERS.includes(agent), `${agent} useTools`);
  }
});

test('claim 3: the paste box and the file upload both work', async () => {
  const html = readFileSync(join(repoRoot, 'public/index.html'), 'utf8');
  assert.match(html, /<input type="file" id="file-input" data-testid="file-input"/);
  assert.match(html, /<textarea id="paste-input" data-testid="paste-input"/);
  const app = readFileSync(join(repoRoot, 'public/app.js'), 'utf8');
  assert.match(app, /\$\('file-input'\)/);
  assert.match(app, /\$\('paste-input'\)/);
  assert.match(app, /els\.fileInput\.files/, 'app.js reads the uploaded files');
  assert.match(app, /els\.paste\.value/, 'app.js reads the paste box');
  assert.match(app, /name: 'pasted\.log'/, 'the paste is sent as pasted.log');

  await withServer({ model: model(fake), modelId: config.model, timeoutMs: liveResilienceTimeoutMs(config) }, async (base) => {
    // Upload: the files' own names and contents, as app.js sends them.
    const up = await postTriage(base, FILES);
    const upText = await up.text();
    assert.equal(up.status, 200, upText);
    const upResult = JSON.parse(upText) as TriageResult;
    assert.deepEqual(validate(SCHEMAS.TriageResult, upResult).errors, []);
    assert.deepEqual(upResult.files, ['api.log', 'db.log']);
    assert.ok(upResult.diagnosis.length > 0);

    // Paste: one file named pasted.log.
    const pasted = await postTriage(base, [{ name: 'pasted.log', content: FILES[0].content }]);
    const pastedText = await pasted.text();
    assert.equal(pasted.status, 200, pastedText);
    const pastedResult = JSON.parse(pastedText) as TriageResult;
    assert.deepEqual(validate(SCHEMAS.TriageResult, pastedResult).errors, []);
    assert.deepEqual(pastedResult.files, ['pasted.log']);
    assert.ok(pastedResult.diagnosis.length > 0);
  });
});

test("claim 4: 'npm start' is the single command, and without a key the server answers 503 with the setup message", async () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.start, 'node src/serve.ts');
  assert.equal(pkg.scripts.prestart, undefined, 'no prestart step');
  assert.ok(existsSync(join(repoRoot, 'src/serve.ts')), 'src/serve.ts exists and runs as TypeScript directly');
  assert.ok(Number(/(\d+)/.exec(pkg.engines.node)?.[1]) >= 24, 'Node 24+ runs .ts directly');
  const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
  assert.match(readme, /^npm start\b/m, 'README tells the reader to run npm start');
  assert.match(readme, /`npm start` needs no build step/);

  await withServer({}, async (base) => {
    const res = await postTriage(base, [{ name: 'app.log', content: '2026-12-22T10:00:00Z ERROR [app] boom\n' }]);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: SETUP_MESSAGE, setup: true });
  });
  assert.equal(fake.calls.length, 0, 'nothing reached the model without a key');
});

test('claim 5: no demo mode or scripted answers remain in src/, public/ or the docs', () => {
  const product = ['src', 'public'].flatMap((d) => textFiles(join(repoRoot, d)));
  assert.ok(product.length > 10, `only ${product.length} files found`);
  assert.deepEqual(hits(product, /demo|scripted|canned/i), [], 'demo/scripted/canned in src/ or public/');

  const docs = docFiles();
  assert.ok(docs.some((f) => rel(f) === 'README.md'));
  const docHits = hits(docs, /demo mode|scripted answer|scripted model|scripted provider|offline provider|canned/i);
  assert.deepEqual(docHits, [], 'demo/scripted wording in the docs');

  const src = textFiles(join(repoRoot, 'src'));
  assert.deepEqual(src.filter((f) => /from '(?:\.\.\/)+tests\//.test(readFileSync(f, 'utf8'))).map(rel), [], 'src/ imports from tests/');

  // Only Gemini model ids in src/, and only the two current ones.
  assert.deepEqual(hits(src, /\b(?:gpt-[0-9o]|claude-\d|claude-(?:opus|sonnet|haiku)|llama-?\d|mistral-|text-davinci|chat-bison|text-bison)/i), [], 'non-Gemini model id in src/');
  const geminiIds = new Set(src.flatMap((f) => readFileSync(f, 'utf8').match(/gemini-\d[\w.-]*/g) ?? []).map((id) => id.replace(/[.-]+$/, '')));
  for (const id of geminiIds) assert.ok(['gemini-3.8-flash', 'gemini-3.5-flash-lite'].includes(id), `unexpected model id ${id} in src/`);
  assert.ok(geminiIds.has('gemini-3.8-flash'), 'the default model id is in src/');

  assert.deepEqual(hits([...product, ...docs], /gemini-2\.5-flash/i), [], 'retired gemini-2.5-flash');
});

// `npm run eval` (node eval/run.ts) end to end on the real Gemini code path, against a
// LOCAL fake Gemini HTTP server (node:http on 127.0.0.1, port 0; no real network, no real
// key). Unlike test/eval.test.ts, this fake answers EVERY sample correctly: from each
// request's fenced LOG_DATA input it works out which data/samples/<id>/ is being triaged
// (file names first; when they fit several samples, entry text, evidence excerpts and
// hypothesis summaries matched line by line against that sample's files and expected.json,
// with CRLF/LF and whitespace normalised on both sides) and answers that agent's JSON with the sample's
// expected rootCause category/service, evidence from its real error lines, and a
// 'confirmed' verdict. Every reply carries usageMetadata, so token totals are > 0.
// Live case: exit 0, a 100% row per sample, 10/10 correct, both report files in a temp dir.
// No-key case: exit 1, the missing-key and setup messages, no table, no report dir, 0 requests.
// Reports go to a temp dir (TRIAGEFORGE_EVAL_REPORT_DIR), never to the repo's reports/.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MISSING_KEY_MESSAGE } from '../src/models/geminiTriageModel.ts';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';
import { INJECTION_PLACEHOLDER } from '../src/guardrails/injection.ts';
import { EVAL_SETUP_MESSAGE } from '../eval/harness.ts';
import type { EvalReport, ExpectedSample } from '../eval/harness.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const samplesDir = join(repoRoot, 'data', 'samples');
const KEY = 'test-key-not-real';
const RUN_TIMEOUT_MS = 90000;

interface SampleData {
  id: string;
  expected: ExpectedSample;
  /**
   * File name -> normalised content (expected.json excluded): CRLF/CR turned into LF and
   * every line whitespace-normalised (see normLine), so a checkout with CRLF line endings
   * (Windows) matches the same way as one with LF.
   */
  files: Record<string, string>;
  /** expected.json rootCause.summary, normalised like the file lines. */
  summary: string;
}

/** One line with runs of whitespace collapsed to one space and the ends trimmed. */
function normLine(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

/** Text split into lines (any line ending), each normalised by normLine. */
function normLines(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').split('\n').map(normLine);
}

const SAMPLES: SampleData[] = readdirSync(samplesDir)
  .filter((n) => statSync(join(samplesDir, n)).isDirectory())
  .sort()
  .map((id) => {
    const dir = join(samplesDir, id);
    const files: Record<string, string> = {};
    for (const name of readdirSync(dir)) {
      if (name !== 'expected.json') files[name] = normLines(readFileSync(join(dir, name), 'utf8')).join('\n');
    }
    const expected = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')) as ExpectedSample;
    return { id, expected, files, summary: normLines(expected.rootCause.summary).join(' ') };
  });
const SAMPLE_IDS = SAMPLES.map((s) => s.id);

const AGENT_BY_SYSTEM: Record<string, AgentName> = {
  [ROUTER_SYSTEM]: 'router',
  [LOG_ANALYST_SYSTEM]: 'log_analyst',
  [ROOT_CAUSE_SYSTEM]: 'root_cause',
  [FIX_PROPOSER_SYSTEM]: 'fix_proposer',
  [VERIFIER_SYSTEM]: 'verifier',
};

type Json = Record<string, any>;

function promptInput(prompt: string): Json {
  const open = '<<<LOG_DATA\n';
  const start = prompt.indexOf(open);
  const end = prompt.indexOf('\nLOG_DATA>>>');
  if (start < 0 || end <= start) throw new Error('prompt carries no fenced JSON input');
  return JSON.parse(prompt.slice(start + open.length, end)) as Json;
}

// ---------- which sample is this request about? ----------

/**
 * The longest run of plain text in an input text, normalised like the sample files: the
 * text is split into lines (entries with continuation lines span several), each line is
 * cut at mask placeholders ([IP_1], [SECRET_2], ...) and ellipses, and a placeholder that
 * truncation cut off at the end ("[IP_") is dropped. The result never holds a line break,
 * so it can only match inside one line of a file.
 */
function longestPlainPiece(text: string): string {
  return normLines(text)
    .flatMap((line) => line.replace(/\[[A-Z_0-9]*$/, '').split(/\[(?:SECRET|EMAIL|IP)(?:_\d+)?\]|\.\.\.|…/))
    .map(normLine)
    .reduce((a, b) => (b.length > a.length ? b : a), '');
}

/** A short quote of a clue for error messages. */
function quote(text: string): string {
  return JSON.stringify(text.length > 60 ? text.slice(0, 60) + '...' : text);
}

interface Clues {
  names: Set<string>;
  /** { file, text } pairs that must occur in that file of the sample. */
  texts: { file: string; text: string }[];
  summaries: string[];
}

function cluesOf(input: Json): Clues {
  const clues: Clues = { names: new Set(), texts: [], summaries: [] };
  const addEntry = (e: { file?: unknown; text?: unknown; excerpt?: unknown }): void => {
    if (typeof e.file !== 'string') return;
    clues.names.add(e.file);
    const t = typeof e.text === 'string' ? e.text : typeof e.excerpt === 'string' ? e.excerpt : '';
    // Entries the injection guardrail replaced carry the placeholder, not the file's text.
    if (t && !t.includes(INJECTION_PLACEHOLDER)) clues.texts.push({ file: e.file, text: t });
  };
  for (const f of (input.files as unknown[] | undefined) ?? []) {
    if (typeof f === 'string') clues.names.add(f);
    else if (f && typeof (f as Json).name === 'string') clues.names.add((f as Json).name);
  }
  for (const a of (input.attachments as Json[] | undefined) ?? []) if (typeof a.name === 'string') clues.names.add(a.name);
  for (const e of (input.entries as Json[] | undefined) ?? []) addEntry(e);
  for (const e of (input.sampleErrors as Json[] | undefined) ?? []) addEntry(e);
  for (const f of (input.findings as Json[] | undefined) ?? []) for (const e of (f.evidence as Json[] | undefined) ?? []) addEntry(e);
  for (const h of (input.hypotheses as Json[] | undefined) ?? []) {
    if (typeof h.summary === 'string') clues.summaries.push(h.summary);
    for (const e of (h.evidence as Json[] | undefined) ?? []) addEntry(e);
  }
  return clues;
}

/** Why a sample does not fit the file names, or null when it has every named file. */
function nameMismatch(s: SampleData, clues: Clues): string | null {
  for (const n of clues.names) if (!(n in s.files)) return `has no file ${quote(n)}`;
  return null;
}

/** Why a sample does not fit the entry texts and summaries, or null when it fits them all. */
function textMismatch(s: SampleData, clues: Clues): string | null {
  for (const { file, text } of clues.texts) {
    const piece = longestPlainPiece(text);
    if (!piece) continue;
    if (!(file in s.files)) return `has no file ${quote(file)} for entry text ${quote(piece)}`;
    if (!s.files[file].includes(piece)) return `${file} has no line containing ${quote(piece)}`;
  }
  for (const summary of clues.summaries) {
    const piece = longestPlainPiece(summary);
    if (piece && !s.summary.includes(piece)) return `expected summary does not contain ${quote(piece)}`;
  }
  return null;
}

/**
 * The one sample the input is about. File names come first: when they fit exactly one
 * sample, that is the answer. Otherwise (a name like api.log is in two samples, or the
 * input names no files) the entry texts, evidence excerpts and hypothesis summaries decide
 * among the samples that have every named file. Throws when none or several fit; the
 * message says, for each sample ruled out, which clue ruled it out.
 */
function identifySample(input: Json): SampleData {
  const clues = cluesOf(input);
  const why: string[] = [];
  const byName = SAMPLES.filter((s) => {
    const miss = nameMismatch(s, clues);
    if (miss) why.push(`${s.id}: ${miss}`);
    return miss === null;
  });
  if (byName.length === 1) return byName[0];
  // One sample's file set can sit inside another's (rate-limited-upstream has worker.log,
  // oom-killed-worker has worker.log + system.log). When the input names exactly one
  // candidate's whole file set, that candidate wins, unless its own text clues rule it out
  // (an oom-killed-worker agent citing only worker.log lines then falls through to the texts).
  if (clues.names.size > 0) {
    const exact = byName.filter((s) => {
      const own = Object.keys(s.files);
      return own.length === clues.names.size && own.every((n) => clues.names.has(n));
    });
    if (exact.length === 1 && textMismatch(exact[0], clues) === null) return exact[0];
  }
  const fits = byName.filter((s) => {
    const miss = textMismatch(s, clues);
    if (miss) why.push(`${s.id}: ${miss}`);
    return miss === null;
  });
  if (fits.length === 1) return fits[0];
  const names = [...clues.names].join(', ') || 'none';
  throw new Error(
    `input fits ${fits.length} samples (${fits.map((s) => s.id).join(', ') || 'none'}); ` +
      `clues: files [${names}], ${clues.texts.length} entry texts, ${clues.summaries.length} summaries; ` +
      `ruled out: ${why.join('; ') || 'none'}`,
  );
}

// ---------- the answers (valid for src/schema/schemas.ts) ----------

function ev(e: EntryView): { file: string; line: number; excerpt: string } {
  return { file: e.file, line: e.line, excerpt: e.text.slice(0, 120) };
}

/** An error line of the sample, preferring the expected root-cause service. */
function errorEntry(input: Json, sample: SampleData): EntryView {
  const entries = (input.entries as EntryView[] | undefined) ?? [];
  const svc = sample.expected.rootCause.service;
  const e =
    entries.find((x) => x.isError && x.service === svc) ??
    entries.find((x) => x.isError) ??
    entries[0];
  if (!e) throw new Error('input has no entries to cite');
  return e;
}

const ANSWERS: Record<AgentName, (input: Json, sample: SampleData) => unknown> = {
  router: (input, sample) => ({
    relevantFiles: (input.files as { name: string }[]).map((f) => f.name),
    suspectedCategories: [sample.expected.rootCause.category],
    focusServices: [sample.expected.rootCause.service],
    rationale: 'The errors point at one service.',
  }),
  log_analyst: (input, sample) => {
    const e = errorEntry(input, sample);
    return {
      findings: [{ service: e.service ?? sample.expected.rootCause.service, signal: 'errors', count: 1, firstSeen: e.timestamp, evidence: [ev(e)] }],
      timelineSummary: 'Errors start, then requests fail.',
    };
  },
  root_cause: (input, sample) => ({
    hypotheses: [
      {
        category: sample.expected.rootCause.category,
        service: sample.expected.rootCause.service,
        summary: sample.expected.rootCause.summary,
        confidence: 0.9,
        evidence: [ev(errorEntry(input, sample))],
      },
    ],
  }),
  fix_proposer: (input) => ({
    fixes: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, title: 'Fix the cause', steps: ['Apply the fix.'], risk: 'low' })),
  }),
  verifier: (input) => ({
    verdicts: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, verdict: 'confirmed', reasons: ['grep_logs: the signal is in the logs.'] })),
  }),
};

// ---------- fake Gemini ----------

interface Call {
  agent: AgentName | undefined;
  sample: string | undefined;
  key: string | undefined;
}

interface FakeGemini {
  baseUrl: string;
  calls: Call[];
  /** Problems seen while serving (asserted by the tests, not thrown in the handler). */
  problems: string[];
  close(): Promise<void>;
}

async function startFakeGemini(): Promise<FakeGemini> {
  const fake: FakeGemini = { baseUrl: '', calls: [], problems: [], close: async () => {} };
  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const fail = (msg: string): void => {
        fake.problems.push(msg);
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, message: msg, status: 'INVALID_ARGUMENT' } }));
      };
      const rawKey = req.headers['x-goog-api-key'];
      const call: Call = { agent: undefined, sample: undefined, key: typeof rawKey === 'string' ? rawKey : undefined };
      fake.calls.push(call);
      const url = req.url ?? '';
      if (req.method !== 'POST' || !/^\/v1beta\/models\/[^/]+:generateContent$/.test(url)) return fail(`unexpected ${req.method} ${url}`);
      if (call.key !== KEY) return fail('wrong or missing x-goog-api-key');
      let body: Json;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json;
      } catch {
        return fail('body is not JSON');
      }
      call.agent = AGENT_BY_SYSTEM[body.systemInstruction?.parts?.[0]?.text];
      if (!call.agent) return fail('systemInstruction is not one of the five agents');

      let text: string;
      try {
        const input = promptInput(body.contents[0].parts[0].text);
        const sample = identifySample(input);
        call.sample = sample.id;
        text = JSON.stringify(ANSWERS[call.agent](input, sample));
      } catch (err) {
        return fail(`${call.agent}: could not answer: ${(err as Error).message}`);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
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

// ---------- node eval/run.ts as a child process ----------

function baseEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.TRIAGEFORGE_GEMINI_API_KEY;
  delete env.TRIAGEFORGE_GEMINI_BASE_URL;
  delete env.TRIAGEFORGE_MODEL;
  delete env.TRIAGEFORGE_EVAL_BASE_URL;
  delete env.TRIAGEFORGE_EVAL_REPORT_DIR;
  return env;
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

async function runEvalCli(env: Record<string, string | undefined>): Promise<Run> {
  const child = spawn(process.execPath, ['eval/run.ts', '--bundled'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
  const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
  const [code] = (await once(child, 'exit')) as [number | null];
  clearTimeout(timer);
  return { code, stdout, stderr };
}

// ---------- tests ----------

describe('npm run eval on the Gemini code path, against a fake Gemini that answers every sample', () => {
  let fake: FakeGemini;
  const tempDirs: string[] = [];
  const freshDir = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'triageforge-eval-real-'));
    tempDirs.push(d);
    return d;
  };
  before(async () => {
    fake = await startFakeGemini();
  });
  after(async () => {
    await fake.close();
    for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  });

  test('every sample is identifiable from its own files (the fake is unambiguous)', () => {
    assert.equal(SAMPLES.length, 10, 'data/samples holds 10 samples');
    for (const s of SAMPLES) {
      const files = Object.keys(s.files).map((name) => ({ name }));
      assert.equal(identifySample({ files }).id, s.id, `file names alone pick ${s.id}`);
      assert.equal(identifySample({ hypotheses: [{ summary: s.expected.rootCause.summary, evidence: [] }] }).id, s.id);
    }
  });

  test('with a key: exit 0, every sample scored and correct, latency and tokens per sample, summary 10/10', { timeout: RUN_TIMEOUT_MS + 10000 }, async () => {
    const reportDir = freshDir();
    const run = await runEvalCli({
      ...baseEnv(),
      GEMINI_API_KEY: KEY,
      TRIAGEFORGE_EVAL_BASE_URL: fake.baseUrl,
      TRIAGEFORGE_EVAL_REPORT_DIR: reportDir,
    });
    const out = `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nproblems:\n${fake.problems.join('\n')}`;
    assert.deepEqual(fake.problems, [], `the fake Gemini answered every request\n${out}`);
    assert.equal(run.code, 0, out);

    // One PASS row at 100% per sample, then the summary lines.
    const lines = run.stdout.split(/\r?\n/);
    for (const id of SAMPLE_IDS) {
      const row = lines.find((l) => l.startsWith(id + ' '));
      assert.ok(row, `a row for ${id}\n${out}`);
      assert.match(row, /\bPASS\b/, row);
      assert.match(row, /\b100\.0%/, row);
      assert.match(row, /\d+(\.\d+)? ms/, row);
    }
    const correct = /^Correct: (\d+)\/(\d+) \(100\.0%\)/m.exec(run.stdout);
    assert.ok(correct, out);
    assert.equal(Number(correct[1]), SAMPLE_IDS.length);
    assert.equal(Number(correct[2]), SAMPLE_IDS.length);
    assert.match(run.stdout, /^Latency: mean \d+(\.\d+)? ms/m, out);
    const tokens = /^Tokens: input (\d+)\s+output (\d+)/m.exec(run.stdout);
    assert.ok(tokens && Number(tokens[1]) > 0 && Number(tokens[2]) > 0, out);
    assert.ok(run.stdout.includes('Report written to:'), out);

    // The reports in the temp dir.
    const jsonPath = join(reportDir, 'eval-report.json');
    const mdPath = join(reportDir, 'eval-report.md');
    assert.ok(existsSync(jsonPath), 'eval-report.json written');
    assert.ok(existsSync(mdPath), 'eval-report.md written');
    const report = JSON.parse(readFileSync(jsonPath, 'utf8')) as EvalReport;
    assert.equal(report.mode, 'live');
    assert.equal(report.samples.length, SAMPLE_IDS.length);
    assert.deepEqual(report.samples.map((s) => s.id).sort(), SAMPLE_IDS);
    for (const s of report.samples) {
      const why = JSON.stringify(s);
      assert.equal(s.error, undefined, why);
      assert.equal(s.correct, true, why);
      assert.equal(s.accuracy, 1, why);
      assert.equal(s.matchRank, 1, why);
      assert.equal(typeof s.latencyMs, 'number', why);
      assert.ok(s.latencyMs >= 0, why);
      assert.ok(s.tokens.input > 0 && s.tokens.output > 0, why);
    }
    assert.equal(report.summary.samples, SAMPLE_IDS.length);
    assert.equal(report.summary.correct, report.summary.samples);
    assert.equal(report.summary.accuracy, 1);
    assert.ok(report.summary.tokens.input > 0 && report.summary.tokens.output > 0, JSON.stringify(report.summary));
    assert.equal(typeof report.summary.latencyMs.mean, 'number');
    assert.ok(readFileSync(mdPath, 'utf8').includes('# TriageForge eval report'));

    // The fake was asked about every sample, always with the key; the key is never printed.
    const seen = new Set(fake.calls.map((c) => c.sample).filter((x): x is string => typeof x === 'string'));
    assert.deepEqual([...seen].sort(), SAMPLE_IDS, 'the fake got requests for every sample');
    assert.ok(fake.calls.every((c) => c.key === KEY), 'every request carried x-goog-api-key');
    assert.ok(!run.stdout.includes(KEY) && !run.stderr.includes(KEY), 'the key is never printed');
  });

  test('without a key: exit 1, the setup message, no table, no report dir and no request', { timeout: RUN_TIMEOUT_MS + 10000 }, async () => {
    const reportDir = join(freshDir(), 'not-created-yet');
    const callsBefore = fake.calls.length;
    const run = await runEvalCli({
      ...baseEnv(),
      GEMINI_API_KEY: '',
      TRIAGEFORGE_GEMINI_API_KEY: '',
      TRIAGEFORGE_EVAL_BASE_URL: fake.baseUrl,
      TRIAGEFORGE_EVAL_REPORT_DIR: reportDir,
    });
    const out = `exit ${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
    assert.equal(run.code, 1, out);
    assert.ok(run.stderr.includes(MISSING_KEY_MESSAGE), out);
    assert.ok(run.stderr.includes(EVAL_SETUP_MESSAGE), out);
    assert.ok(!/^Correct: /m.test(run.stdout) && !run.stdout.includes('TriageForge eval ('), `no score table\n${out}`);
    assert.ok(!run.stdout.includes('Report written'), out);
    assert.ok(!existsSync(reportDir), 'the report dir was not created');
    assert.equal(fake.calls.length, callsBefore, 'the fake Gemini got no request');
  });
});

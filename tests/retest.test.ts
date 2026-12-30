// The verifier re-runs the user's tests after the patch (local --test mode): a tiny project in
// mkdtemp whose check.js fails, a fake Gemini fetch (defined in this file) whose fix proposer
// returns one edit and whose verifier confirms. The trace must hold the failing run and the
// after-patch run as verifier.run_tests events; the result reports both and stays masked.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';
import { loadConfig } from '../src/config.ts';
import { createGeminiTriageModel } from '../src/models/geminiTriageModel.ts';
import { triage } from '../src/orchestrator/orchestrator.ts';
import { buildLocalTriageInput, collectFullSourceFiles, runLocalTestTriage, runUserTests, summarizeRun } from '../src/localTests.ts';
import type { FixEdit } from '../src/schema/schemas.ts';
import { RETEST_OUTPUT_TAIL_MAX, TriageResultSchema } from '../src/schema/schemas.ts';
import { validate } from '../src/schema/validate.ts';

const NODE = `"${process.execPath}"`;
const CHECK_CMD = `${NODE} check.js`;
const TIMEOUT_MS = 60_000;
const BROKEN = 'exports.add = (a, b) => a - b;\n';
const KEY = 'test-key-not-real';
// A fake key with the shape of a Google API key, built at run time so no key-shaped text is in the repo.
const SECRET = 'AIza' + 'Sy' + 'FAKEfakeFAKEfake'.repeat(2) + 'X';

const GOOD: FixEdit = { file: 'math.js', find: 'a - b', replace: 'a + b' };
const WRONG: FixEdit = { file: 'math.js', find: 'a - b', replace: 'a * b' };

type Json = Record<string, any>;

/** process.env without Gemini settings and without NODE_TEST_CONTEXT. */
function cleanEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(TRIAGEFORGE_|GEMINI_)/i.test(k)) delete env[k];
  }
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/** A tiny project in its own mkdtemp parent: math.js (add is broken) and check.js, which prints a fake secret. */
function makeProject(check?: string): { parent: string; proj: string } {
  const parent = mkdtempSync(join(tmpdir(), 'tf-retest-'));
  const proj = join(parent, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'package.json'), '{ "name": "proj", "private": true, "type": "commonjs" }\n');
  writeFileSync(join(proj, 'math.js'), BROKEN);
  writeFileSync(
    join(proj, 'check.js'),
    check ??
      [
        "const { add } = require('./math.js');",
        `console.log('connecting with api_key=${SECRET}');`,
        'const got = add(2, 3);',
        "if (got !== 5) throw new Error('AssertionError: add(2, 3) should be 5 but was ' + got);",
        "console.log('ok');",
        '',
      ].join('\n'),
  );
  return { parent, proj };
}

// check.js prints the error (when add is broken; it names check.js so the source files reach
// the fix proposer), the secret line and then 1980 filler chars,
// nothing else: the last RETEST_OUTPUT_TAIL_MAX (2000) chars start 20 chars into the secret,
// so cutting the raw output before masking would leave its last 19 chars unmasked.
const STRADDLE_CHECK = [
  "const { add } = require('./math.js');",
  'const got = add(2, 3);',
  "if (got !== 5) { process.stdout.write('Error: AssertionError: add(2, 3) should be 5 but was ' + got + ' at check.js:2\\n'); process.exitCode = 1; }",
  `process.stdout.write('api_key=${SECRET}\\n');`,
  '// 20 lines of 99 chars = 1980 chars',
  "for (let i = 0; i < 20; i++) process.stdout.write('check ' + String(i).padStart(2, '0') + ' ' + '.'.repeat(89) + '\\n');",
  '',
].join('\n');

// ---------- fake Gemini fetch (copied from tests/localFix.test.ts, edits are a parameter) ----------

const AGENT_BY_SYSTEM: Record<string, AgentName> = {
  [ROUTER_SYSTEM]: 'router',
  [LOG_ANALYST_SYSTEM]: 'log_analyst',
  [ROOT_CAUSE_SYSTEM]: 'root_cause',
  [FIX_PROPOSER_SYSTEM]: 'fix_proposer',
  [VERIFIER_SYSTEM]: 'verifier',
};

function promptInput(prompt: string): Json {
  const open = '<<<LOG_DATA\n';
  const start = prompt.indexOf(open);
  const end = prompt.indexOf('\nLOG_DATA>>>');
  if (start < 0 || end <= start) throw new Error('prompt carries no fenced JSON input');
  return JSON.parse(prompt.slice(start + open.length, end)) as Json;
}

function firstError(input: Json): EntryView {
  const entries = input.entries as EntryView[];
  return entries.find((e) => e.isError) ?? entries[0]!;
}

function ev(e: EntryView): { file: string; line: number; excerpt: string } {
  return { file: e.file, line: e.line, excerpt: e.text.slice(0, 120) };
}

function fakeGemini(edits: FixEdit[], problems: string[]) {
  const answers: Record<AgentName, (input: Json) => unknown> = {
    router: (input) => ({
      relevantFiles: (input.files as { name: string }[]).map((f) => f.name),
      suspectedCategories: ['other'],
      focusServices: ['tests'],
      rationale: 'One failing check.',
    }),
    log_analyst: (input) => {
      const e = firstError(input);
      return { findings: [{ service: e.service ?? 'tests', signal: 'add check fails', count: 1, firstSeen: e.timestamp, evidence: [ev(e)] }], timelineSummary: 'The add check fails.' };
    },
    root_cause: (input) => ({
      hypotheses: [{ category: 'other', service: 'tests', summary: 'add() in math.js returns a - b instead of a + b.', confidence: 0.9, evidence: [ev(firstError(input))] }],
    }),
    fix_proposer: (input) => ({
      fixes: (input.hypotheses as unknown[]).map((_, i) => ({
        hypothesisIndex: i,
        title: 'Change the operator in add',
        steps: ['In math.js change the operator in add.'],
        risk: 'low',
        edits,
      })),
    }),
    verifier: (input) => ({
      verdicts: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, verdict: 'confirmed', reasons: ['The check calls add.'] })),
    }),
  };
  return async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as Json;
    const agent = AGENT_BY_SYSTEM[body.systemInstruction?.parts?.[0]?.text];
    if (!agent) {
      problems.push('unknown agent');
      return new Response(JSON.stringify({ error: { code: 400, message: 'unknown agent', status: 'INVALID_ARGUMENT' } }), { status: 400 });
    }
    const text = JSON.stringify(answers[agent](promptInput(body.contents[0].parts[0].text)));
    return new Response(
      JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
}

async function runTriage(proj: string, edits: FixEdit[]): Promise<{ code: number; result: Json; raw: string; err: string[] }> {
  const problems: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const code = await runLocalTestTriage(
    { repo: proj, test: CHECK_CMD },
    { ...cleanEnv(), TRIAGEFORGE_GEMINI_API_KEY: KEY },
    { fetch: fakeGemini(edits, problems), out: (t) => out.push(t), err: (t) => err.push(t), timeoutMs: TIMEOUT_MS },
  );
  assert.deepEqual(problems, []);
  const raw = out.join('\n');
  assert.ok(raw.trim().startsWith('{'), `no JSON on stdout (exit ${code}): ${err.join('\n')}`);
  return { code, result: JSON.parse(raw) as Json, raw, err };
}

function runTestsEvents(result: Json): Json[] {
  return (result.trace as Json[]).filter((e) => e.name === 'verifier.run_tests');
}

describe('verifier re-runs the tests after the patch', () => {
  test('the failing test passes after the patch, and the trace records both runs', async () => {
    const { parent, proj } = makeProject();
    try {
      const { code, result, raw, err } = await runTriage(proj, [GOOD]);
      assert.equal(code, 0, err.join('\n'));

      const events = runTestsEvents(result);
      const before = events.filter((e) => e.input.phase === 'before');
      const after = events.filter((e) => e.input.phase === 'after_patch');
      assert.equal(before.length, 1, JSON.stringify(events));
      assert.equal(after.length, 1, JSON.stringify(events));
      assert.equal(before[0]!.kind, 'tool');
      assert.equal(before[0]!.output.passed, false);
      assert.notEqual(before[0]!.output.exitCode, 0);
      assert.equal(after[0]!.output.passed, true);
      assert.equal(after[0]!.output.exitCode, 0);
      assert.ok(after[0]!.seq > before[0]!.seq, 'the after-patch run comes after the failing run');
      assert.equal(after[0]!.input.rank, 1);
      assert.deepEqual(after[0]!.input.applied, ['math.js']);

      assert.deepEqual(result.diagnosis[0].verification.tests, { before: 'fail', after: 'pass', exitCode: 0 });
      assert.equal(result.retest.status, 'fixed');
      assert.equal(result.retest.fixedBy, 1);
      assert.equal(result.retest.error, null);
      assert.equal(result.retest.before.passed, false);
      assert.equal(result.retest.runs.length, 1);
      assert.equal(result.retest.runs[0].result.passed, true);

      const v = validate(TriageResultSchema, result);
      assert.ok(v.valid, v.errors.join('\n'));

      // The fake secret the test command printed never appears unmasked.
      assert.ok(!raw.includes(SECRET), 'the secret printed by the tests is masked');
      assert.match(result.retest.before.outputTail, /\[SECRET_\d+\]/);

      // tryLocalFix ran once: one Fixed line, one fixed copy, and the user's repo is unchanged.
      assert.equal(err.filter((l) => l.startsWith('Fixed: ')).length, 1, err.join('\n'));
      assert.equal(readFileSync(join(proj, 'math.js'), 'utf8'), BROKEN);
      assert.deepEqual(readdirSync(parent).sort(), ['proj', 'proj-fixed']);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test('a patch that does not fix the tests: the after-patch run fails and retest is not-fixed', async () => {
    const { parent, proj } = makeProject();
    try {
      const { code, result, raw, err } = await runTriage(proj, [WRONG]);
      assert.equal(code, 0, err.join('\n'));
      const after = runTestsEvents(result).filter((e) => e.input.phase === 'after_patch');
      assert.equal(after.length, 1);
      assert.equal(after[0]!.output.passed, false);
      assert.equal(result.diagnosis[0].verification.tests.after, 'fail');
      assert.equal(result.retest.status, 'not-fixed');
      assert.equal(result.retest.fixedBy, null);
      assert.equal(result.retest.outputDir, null);
      const v = validate(TriageResultSchema, result);
      assert.ok(v.valid, v.errors.join('\n'));
      assert.ok(!raw.includes(SECRET));
      assert.ok(err.some((l) => l.startsWith('Not fixed: the tests still fail after 1 tested fix')), err.join('\n'));
      assert.equal(readFileSync(join(proj, 'math.js'), 'utf8'), BROKEN);
      assert.deepEqual(readdirSync(parent), ['proj']);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test('a secret that straddles the output tail cut is masked before the cut', async () => {
    const { parent, proj } = makeProject(STRADDLE_CHECK);
    try {
      const { code, result, raw, err } = await runTriage(proj, [GOOD]);
      assert.equal(code, 0, err.join('\n'));
      assert.equal(result.retest.before.passed, false);
      assert.equal(result.retest.status, 'fixed');

      // No piece of the secret longer than 8 chars appears anywhere in the JSON.
      for (let i = 0; i + 9 <= SECRET.length; i++) {
        const piece = SECRET.slice(i, i + 9);
        assert.ok(!raw.includes(piece), `a piece of the secret leaked: ${piece}`);
      }

      const tails = [
        result.retest.before.outputTail,
        ...result.retest.runs.map((r: Json) => r.result.outputTail),
        ...runTestsEvents(result).map((e) => e.output.outputTail),
      ] as string[];
      assert.equal(tails.length, 4);
      for (const tail of tails) {
        assert.equal(typeof tail, 'string');
        assert.ok(tail.length <= RETEST_OUTPUT_TAIL_MAX, `outputTail is ${tail.length} chars`);
        assert.ok(tail.endsWith('.\n'), 'the tail keeps the end of the output');
        assert.ok(tail.includes('check 19 '), 'the last filler line is kept');
      }
      const v = validate(TriageResultSchema, result);
      assert.ok(v.valid, v.errors.join('\n'));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test('without the retest hook (logs only) neither retest nor verification.tests appears', async () => {
    const { parent, proj } = makeProject();
    try {
      const run = await runUserTests(proj, CHECK_CMD, { timeoutMs: TIMEOUT_MS, env: cleanEnv() });
      assert.equal(summarizeRun(run).passed, false);
      const input = buildLocalTriageInput(run, await collectFullSourceFiles(proj, run.output));
      const problems: string[] = [];
      const model = createGeminiTriageModel(loadConfig({ TRIAGEFORGE_GEMINI_API_KEY: KEY }), { fetch: fakeGemini([GOOD], problems) });
      const result = (await triage(input, { model })) as unknown as Json;
      assert.deepEqual(problems, []);
      assert.ok(!('retest' in result));
      assert.ok(result.diagnosis.every((d: Json) => d.verification === null || !('tests' in d.verification)));
      assert.equal(runTestsEvents(result).length, 0);
      const v = validate(TriageResultSchema, result);
      assert.ok(v.valid, v.errors.join('\n'));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

// Local fix step (src/fix/localFix.ts): edits go into a copy of a tiny project in mkdtemp,
// the project's own check (a plain check.js) is re-run there, and the copy is kept as
// <proj>-fixed only when it passes. The Gemini stand-in is a fake fetch in this file.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { ROUTER_SYSTEM } from '../src/agents/router.ts';
import { LOG_ANALYST_SYSTEM } from '../src/agents/logAnalyst.ts';
import { ROOT_CAUSE_SYSTEM } from '../src/agents/rootCause.ts';
import { FIX_PROPOSER_SYSTEM } from '../src/agents/fixProposer.ts';
import { VERIFIER_SYSTEM } from '../src/agents/verifier.ts';
import type { AgentName, EntryView } from '../src/agents/types.ts';
import { MAX_FIX_ATTEMPTS, fixedCopyPath, tryLocalFix } from '../src/fix/localFix.ts';
import { notFixedLine, runLocalTestTriage } from '../src/localTests.ts';
import type { Diagnosis, FixEdit } from '../src/schema/schemas.ts';

const NODE = `"${process.execPath}"`;
const CHECK_CMD = `${NODE} check.js`;
const TIMEOUT_MS = 60_000;
const BROKEN = 'exports.add = (a, b) => a - b;\n';
const KEY = 'test-key-not-real';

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

/** A tiny project in its own mkdtemp parent: math.js (add is broken) and check.js. */
function makeProject(): { parent: string; proj: string } {
  const parent = mkdtempSync(join(tmpdir(), 'tf-localfix-'));
  const proj = join(parent, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'package.json'), '{ "name": "proj", "private": true, "type": "commonjs" }\n');
  writeFileSync(join(proj, 'math.js'), BROKEN);
  writeFileSync(
    join(proj, 'check.js'),
    [
      "const { add } = require('./math.js');",
      'const got = add(2, 3);',
      "if (got !== 5) throw new Error('AssertionError: add(2, 3) should be 5 but was ' + got);",
      "console.log('ok');",
      '',
    ].join('\n'),
  );
  return { parent, proj };
}

function diag(rank: number, title: string, edits: FixEdit[] | undefined): Diagnosis {
  return {
    rank,
    category: 'other',
    service: 'tests',
    summary: `hypothesis ${rank}`,
    confidence: 0.5,
    evidence: [],
    fix: edits === undefined ? { title, steps: ['step'], risk: 'low' } : { title, steps: ['step'], risk: 'low', edits },
    verification: null,
  } as Diagnosis;
}

const GOOD: FixEdit = { file: 'math.js', find: 'a - b', replace: 'a + b' };
const WRONG: FixEdit = { file: 'math.js', find: 'a - b', replace: 'a * b' };

describe('tryLocalFix', () => {
  test('(a) a passing fix: <proj>-fixed holds the fixed math.js, the original is unchanged', async () => {
    const { parent, proj } = makeProject();
    try {
      mkdirSync(join(proj, '.git'));
      writeFileSync(join(proj, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      const notes: string[] = [];
      const outcome = await tryLocalFix(proj, CHECK_CMD, [diag(1, 'Use + in add', [GOOD])], {
        timeoutMs: TIMEOUT_MS,
        env: cleanEnv(),
        note: (t) => notes.push(t),
      });
      assert.equal(outcome.status, 'fixed', JSON.stringify(outcome));
      assert.equal(outcome.outputDir, `${proj}-fixed`);
      assert.equal(readFileSync(join(proj, 'math.js'), 'utf8'), BROKEN);
      assert.equal(readFileSync(join(`${proj}-fixed`, 'math.js'), 'utf8'), 'exports.add = (a, b) => a + b;\n');
      assert.ok(existsSync(join(`${proj}-fixed`, 'check.js')));
      assert.ok(!existsSync(join(`${proj}-fixed`, '.git')), '.git is not copied');
      assert.deepEqual(outcome.attempts.map((a) => [a.rank, a.applied, a.testsPassed, a.exitCode]), [[1, ['math.js'], true, 0]]);
      assert.equal(notes.length, 1);
      assert.match(notes[0]!, /^Trying fix #1 "Use \+ in add": edited math.js; re-running tests/);
      assert.deepEqual(readdirSync(parent).sort(), ['proj', 'proj-fixed']);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test('(b) still failing after every fix: not-fixed, no copy and no temp folder left', async () => {
    const { parent, proj } = makeProject();
    try {
      const outcome = await tryLocalFix(
        proj,
        CHECK_CMD,
        [diag(2, 'Multiply', [WRONG]), diag(1, 'Subtract twice', [{ file: 'math.js', find: 'a - b', replace: 'a - b - b' }])],
        { timeoutMs: TIMEOUT_MS, env: cleanEnv() },
      );
      assert.equal(outcome.status, 'not-fixed');
      assert.equal(outcome.outputDir, null);
      assert.deepEqual(outcome.attempts.map((a) => a.rank), [1, 2], 'tried in rank order');
      assert.ok(outcome.attempts.every((a) => !a.testsPassed && a.exitCode !== 0 && a.applied.length === 1));
      assert.equal(notFixedLine(outcome.attempts), 'Not fixed: the tests still fail after 2 tested fixes; no copy written.');
      assert.deepEqual(readdirSync(parent), ['proj']);
      assert.equal(readFileSync(join(proj, 'math.js'), 'utf8'), BROKEN);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test('(f) an edit that cannot apply is counted apart from tested fixes in the Not fixed line', async () => {
    const { parent, proj } = makeProject();
    try {
      const notes: string[] = [];
      const outcome = await tryLocalFix(
        proj,
        CHECK_CMD,
        [diag(1, 'Missing text', [{ file: 'math.js', find: 'not in the file', replace: 'y' }]), diag(2, 'Multiply', [WRONG])],
        { timeoutMs: TIMEOUT_MS, env: cleanEnv(), note: (t) => notes.push(t) },
      );
      assert.equal(outcome.status, 'not-fixed');
      assert.deepEqual(outcome.attempts.map((a) => [a.rank, a.applied.length, a.exitCode === null]), [[1, 0, true], [2, 1, false]]);
      assert.equal(notFixedLine(outcome.attempts), 'Not fixed: the tests still fail after 1 tested fix; 1 fix could not be applied; no copy written.');
      // The per-attempt line still carries the edit error.
      assert.match(notes[0]!, /^Trying fix #1 "Missing text": no edit could be applied \(.*was not found in math\.js.*\); tests not re-run\.$/);
      assert.equal(
        notFixedLine([outcome.attempts[0]!, { ...outcome.attempts[0]!, rank: 3 }]),
        'Not fixed: none of the 2 proposed fixes could be applied; no copy written.',
      );
      assert.equal(notFixedLine([outcome.attempts[0]!]), 'Not fixed: the 1 proposed fix could not be applied; no copy written.');
      assert.deepEqual(readdirSync(parent), ['proj']);
      assert.equal(readFileSync(join(proj, 'math.js'), 'utf8'), BROKEN);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test('(c) no edits on any fix: no-edits, nothing copied or run', async () => {
    const { parent, proj } = makeProject();
    try {
      const outcome = await tryLocalFix(proj, `${NODE} -e "require('fs').writeFileSync('ran.txt','x')"`, [diag(1, 'Steps only', undefined), diag(2, 'Empty', [])], {
        timeoutMs: TIMEOUT_MS,
        env: cleanEnv(),
      });
      assert.deepEqual(outcome, { status: 'no-edits', outputDir: null, attempts: [] });
      assert.deepEqual(readdirSync(parent), ['proj']);
      assert.ok(!existsSync(join(proj, 'ran.txt')));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test('(e) an edit that cannot apply is not tested; a later fix still can pass; -fixed-2 when -fixed exists', async () => {
    const { parent, proj } = makeProject();
    try {
      mkdirSync(`${proj}-fixed`);
      const outcome = await tryLocalFix(
        proj,
        CHECK_CMD,
        [
          diag(1, 'Outside', [{ file: '../outside.js', find: 'x', replace: 'y' }]),
          diag(2, 'Missing text', [{ file: 'math.js', find: 'not in the file', replace: 'y' }]),
          diag(3, 'Use +', [GOOD]),
          diag(4, 'Never tried', [GOOD]),
        ],
        { timeoutMs: TIMEOUT_MS, env: cleanEnv() },
      );
      assert.equal(MAX_FIX_ATTEMPTS, 3);
      assert.equal(outcome.status, 'fixed');
      assert.equal(outcome.outputDir, `${proj}-fixed-2`);
      assert.deepEqual(outcome.attempts.map((a) => a.rank), [1, 2, 3]);
      assert.equal(outcome.attempts[0]!.exitCode, null);
      assert.match(outcome.attempts[0]!.errors.join(' '), /is not in the project/);
      assert.match(outcome.attempts[1]!.errors.join(' '), /was not found in math\.js/);
      assert.deepEqual(readdirSync(parent).sort(), ['proj', 'proj-fixed', 'proj-fixed-2']);
      assert.equal(readdirSync(`${proj}-fixed`).length, 0, 'the existing -fixed folder is left alone');
      assert.equal(readFileSync(join(proj, 'math.js'), 'utf8'), BROKEN);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test('fixedCopyPath counts up past existing folders', async () => {
    const taken = new Set(['/x/proj-fixed', '/x/proj-fixed-2']);
    const p = await fixedCopyPath('/x/proj', async (q) => taken.has(q.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')));
    assert.equal(basename(p), 'proj-fixed-3');
  });
});

// ---------- (d) end to end through runLocalTestTriage with a fake Gemini fetch ----------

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

function fakeGemini(seen: { fixSourceFiles: string[][]; problems: string[] }) {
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
    fix_proposer: (input) => {
      const files = ((input.sourceFiles ?? []) as { path: string }[]).map((f) => f.path);
      seen.fixSourceFiles.push(files);
      return {
        fixes: (input.hypotheses as unknown[]).map((_, i) => ({
          hypothesisIndex: i,
          title: 'Use + in add',
          steps: ['In math.js change `a - b` to `a + b`.'],
          risk: 'low',
          ...(files.includes('math.js') ? { edits: [GOOD] } : {}),
        })),
      };
    },
    verifier: (input) => ({
      verdicts: (input.hypotheses as unknown[]).map((_, i) => ({ hypothesisIndex: i, verdict: 'confirmed', reasons: ['The check calls add.'] })),
    }),
  };
  return async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as Json;
    const agent = AGENT_BY_SYSTEM[body.systemInstruction?.parts?.[0]?.text];
    if (!agent) {
      seen.problems.push('unknown agent');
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

describe('runLocalTestTriage with the local fix step', () => {
  test('(d) the root file math.js reaches the fix proposer, the fix passes and stderr says Fixed:', async () => {
    const { parent, proj } = makeProject();
    try {
      const seen = { fixSourceFiles: [] as string[][], problems: [] as string[] };
      const out: string[] = [];
      const err: string[] = [];
      const code = await runLocalTestTriage(
        { repo: proj, test: CHECK_CMD },
        { ...cleanEnv(), TRIAGEFORGE_GEMINI_API_KEY: KEY },
        { fetch: fakeGemini(seen), out: (t) => out.push(t), err: (t) => err.push(t), timeoutMs: TIMEOUT_MS },
      );
      assert.equal(code, 0, err.join('\n'));
      assert.deepEqual(seen.problems, []);
      assert.ok(seen.fixSourceFiles.some((f) => f.includes('math.js')), `fix proposer sourceFiles: ${JSON.stringify(seen.fixSourceFiles)}`);
      // stdout is only the TriageResult JSON.
      const result = JSON.parse(out.join('\n')) as Json;
      assert.deepEqual(result.diagnosis[0].fix.edits, [GOOD]);
      const fixed = err.filter((l) => l.startsWith('Fixed: '));
      assert.equal(fixed.length, 1, err.join('\n'));
      assert.ok(fixed[0]!.includes(`fix #1 "Use + in add"`) && fixed[0]!.includes(`${proj}-fixed`), fixed[0]);
      assert.ok(!err.some((l) => l.startsWith('Not fixed:') || l.startsWith('No code edits')));
      assert.equal(readFileSync(join(proj, 'math.js'), 'utf8'), BROKEN);
      assert.equal(readFileSync(join(`${proj}-fixed`, 'math.js'), 'utf8'), 'exports.add = (a, b) => a + b;\n');
      assert.deepEqual(readdirSync(parent).sort(), ['proj', 'proj-fixed']);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

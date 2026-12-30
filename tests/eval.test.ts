import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TriageFile } from '../src/orchestrator/orchestrator.ts';
import { STAND_IN_MODEL_ID, createStandInModel } from './support/standInModel.ts';
import type { Diagnosis, TriageResult } from '../src/schema/schemas.ts';
import { ProviderError } from '../src/models/types.ts';
import { AgentOutputError } from '../src/agents/base.ts';
import { buildReport, formatTable, formatTokenCount, rateLimitOf, runEval, scoreSample, summarize, toMarkdown } from '../eval/harness.ts';
import type { EvalSample, SampleScore } from '../eval/harness.ts';

const samplesDir = fileURLToPath(new URL('../data/samples/', import.meta.url));

function loadSamples(): EvalSample[] {
  return readdirSync(samplesDir)
    .filter((n) => statSync(join(samplesDir, n)).isDirectory())
    .sort()
    .map((id) => {
      const dir = join(samplesDir, id);
      const files: TriageFile[] = readdirSync(dir)
        .sort()
        .filter((n) => n !== 'expected.json')
        .map((name) => ({ name, content: readFileSync(join(dir, name), 'utf8') }));
      return { id, expected: JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')), files };
    });
}

/** Fake clock: advances 5 ms per call. */
function fakeClock(): () => number {
  let t = 0;
  return () => {
    const v = t;
    t += 5;
    return v;
  };
}

const sample: EvalSample = {
  id: 'demo',
  expected: {
    id: 'demo',
    title: 'Demo incident',
    rootCause: { category: 'config', service: 'api', summary: 'bad port' },
    keyErrorSubstrings: ['ECONNREFUSED', 'MaxRetries'],
  },
  files: [{ name: 'api.log', content: '' }],
};

function diag(over: Partial<Diagnosis>): Diagnosis {
  return {
    rank: 1,
    category: 'config',
    service: 'api',
    summary: 'REDIS_URL points at the wrong port',
    confidence: 0.9,
    evidence: [{ file: 'api.log', line: 3, excerpt: 'Error: connect ECONNREFUSED 10.0.4.12:6380' }],
    fix: null,
    verification: { verdict: 'confirmed', reasons: [] },
    ...over,
  };
}

function result(diagnosis: Diagnosis[]): TriageResult {
  return {
    version: 1,
    runId: 'run-00000000',
    model: STAND_IN_MODEL_ID,
    files: ['api.log'],
    diagnosis,
    trace: [],
    stats: { files: 1, entries: 0, errors: 0, durationMs: 0 },
    memory: {} as TriageResult['memory'],
    injectedFaults: [],
  };
}

describe('scoreSample', () => {
  test('all checks pass', () => {
    const s = scoreSample(sample, result([diag({})]), 12.345);
    assert.deepEqual(s.checks, { category: true, service: true, verified: true });
    assert.equal(s.accuracy, 1);
    assert.equal(s.correct, true);
    assert.equal(s.matchRank, 1);
    assert.equal(s.evidenceRecall, 0.5);
    assert.equal(s.latencyMs, 12.3);
    assert.deepEqual(s.actual, { category: 'config', service: 'api', verdict: 'confirmed', confidence: 0.9 });
    assert.equal(s.error, undefined);
    assert.equal(s.heldOut, false);
    assert.equal(s.attempts, 1);
    assert.deepEqual(s.tokens, { input: 0, output: 0 });
  });

  test('tokens come from stats.tokens and heldOut from expected.json', () => {
    const r = result([diag({})]);
    r.stats.tokens = { input: 1234, output: 56 };
    const s = scoreSample({ ...sample, expected: { ...sample.expected, heldOut: true } }, r, 1);
    assert.deepEqual(s.tokens, { input: 1234, output: 56 });
    assert.equal(s.heldOut, true);
  });

  test('evidence recall compares masked keys, whatever the placeholder number', () => {
    const masked: EvalSample = { ...sample, expected: { ...sample.expected, keyErrorSubstrings: ['ECONNREFUSED 10.0.4.12:6380', 'MaxRetries'] } };
    const top = diag({ evidence: [{ file: 'api.log', line: 3, excerpt: 'Error: connect ECONNREFUSED [IP_3]:6380' }] });
    assert.equal(scoreSample(masked, result([top]), 1).evidenceRecall, 0.5);
  });

  test('wrong category', () => {
    const s = scoreSample(sample, result([diag({ category: 'disk' })]), 1);
    assert.deepEqual(s.checks, { category: false, service: true, verified: true });
    assert.equal(s.accuracy, 0.667);
    assert.equal(s.correct, false);
    assert.equal(s.matchRank, null);
  });

  test('wrong service', () => {
    const s = scoreSample(sample, result([diag({ service: 'db' })]), 1);
    assert.deepEqual(s.checks, { category: true, service: false, verified: true });
    assert.equal(s.correct, false);
  });

  test('rejected verdict fails the verified check', () => {
    const s = scoreSample(sample, result([diag({ verification: { verdict: 'rejected', reasons: ['no evidence'] } })]), 1);
    assert.deepEqual(s.checks, { category: true, service: true, verified: false });
    assert.equal(s.accuracy, 0.667);
    assert.equal(s.correct, false);
    assert.equal(s.actual?.verdict, 'rejected');
  });

  test('matchRank > 1 when the expected diagnosis is not on top', () => {
    const s = scoreSample(sample, result([diag({ category: 'dependency', service: 'redis' }), diag({ rank: 2 })]), 1);
    assert.equal(s.matchRank, 2);
    assert.equal(s.checks.category, false);
    assert.equal(s.correct, false);
  });

  test('null result with an error', () => {
    const s = scoreSample(sample, null, 3.21, 'boom');
    assert.equal(s.actual, null);
    assert.deepEqual(s.checks, { category: false, service: false, verified: false });
    assert.equal(s.accuracy, 0);
    assert.equal(s.correct, false);
    assert.equal(s.matchRank, null);
    assert.equal(s.evidenceRecall, 0);
    assert.equal(s.latencyMs, 3.2);
    assert.equal(s.error, 'boom');
  });
});

function fakeScore(id: string, latencyMs: number, correct: boolean, extra: Partial<SampleScore> = {}): SampleScore {
  return {
    id,
    title: id,
    expected: { category: 'config', service: 'api' },
    actual: { category: 'config', service: 'api', verdict: correct ? 'confirmed' : 'rejected', confidence: 0.5 },
    checks: { category: true, service: true, verified: correct },
    accuracy: correct ? 1 : 0.667,
    correct,
    matchRank: 1,
    evidenceRecall: correct ? 1 : 0.5,
    models: { 'gemini-3.5-flash-lite': 5 },
    latencyMs,
    heldOut: false,
    tokens: { input: 0, output: 0 },
    attempts: 1,
    ...extra,
  };
}

describe('summarize', () => {
  test('percentiles use nearest rank, plus accuracy and means', () => {
    const scores = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((l, i) => fakeScore('s' + i, l, i !== 0));
    const s = summarize(scores);
    assert.equal(s.samples, 10);
    assert.equal(s.correct, 9);
    assert.equal(s.accuracy, 0.9);
    assert.equal(s.meanCheckAccuracy, 0.967);
    assert.equal(s.meanEvidenceRecall, 0.95);
    assert.deepEqual(s.latencyMs, { mean: 55, p50: 50, p95: 100, max: 100, total: 550 });
  });

  test('unsorted input is sorted before percentiles', () => {
    const s = summarize([fakeScore('a', 30, true), fakeScore('b', 10, true), fakeScore('c', 20, true)]);
    assert.equal(s.latencyMs.p50, 20);
    assert.equal(s.latencyMs.max, 30);
    assert.equal(s.accuracy, 1);
  });

  test('empty list gives zeros', () => {
    assert.deepEqual(summarize([]), {
      samples: 0, correct: 0, accuracy: 0, meanCheckAccuracy: 0, meanEvidenceRecall: 0,
      latencyMs: { mean: 0, p50: 0, p95: 0, max: 0, total: 0 },
      tokens: { input: 0, output: 0, mean: 0 },
      heldOut: { total: 0, correct: 0 },
    });
  });

  test('token totals, mean tokens per sample and held-out counts', () => {
    const s = summarize([
      fakeScore('a', 1, true, { tokens: { input: 1000, output: 200 } }),
      fakeScore('b', 1, true, { heldOut: true, tokens: { input: 500, output: 100 } }),
      fakeScore('c', 1, false, { heldOut: true, tokens: { input: 0, output: 0 } }),
    ]);
    assert.deepEqual(s.tokens, { input: 1500, output: 300, mean: 600 });
    assert.deepEqual(s.heldOut, { total: 2, correct: 1 });
  });
});

describe('formatTable and toMarkdown', () => {
  const report = buildReport(
    [
      fakeScore('alpha', 5, true, { tokens: { input: 1234, output: 500 } }),
      fakeScore('beta', 7, false, { heldOut: true, tokens: { input: 80, output: 2048 } }),
      scoreSample(sample, null, 1, 'boom'),
    ],
    STAND_IN_MODEL_ID,
    '2026-12-23T00:00:00.000Z',
  );

  test('buildReport fills the envelope', () => {
    assert.equal(report.version, 1);
    assert.equal(report.mode, 'live');
    assert.equal(report.model, STAND_IN_MODEL_ID);
    assert.equal(report.summary.samples, 3);
  });

  for (const [name, fn] of [['formatTable', formatTable], ['toMarkdown', toMarkdown]] as const) {
    test(`${name} has every sample id, PASS/FAIL and the summary line`, () => {
      const text = fn(report);
      for (const id of ['alpha', 'beta', 'demo']) assert.ok(text.includes(id), id);
      assert.ok(text.includes('PASS'));
      assert.ok(text.includes('FAIL'));
      assert.ok(text.includes('Correct: 1/3 (33.3%)'), text);
      assert.ok(text.includes('boom'));
      assert.ok(text.includes('tokens in/out'), text);
      assert.ok(text.includes('1.2k/500'), text);
      assert.ok(text.includes('80/2.0k'), text);
      assert.ok(text.includes('0/0'), text);
      assert.ok(text.includes('beta *'), text);
      assert.ok(!text.includes('alpha *'), text);
      assert.ok(text.includes('Tokens: input 1314  output 2548  total 3862  mean 1287.3 per sample'), text);
      assert.ok(text.includes('Held-out correct: 0/1'), text);
    });
  }

  test('formatTokenCount keeps numbers under 1000 plain', () => {
    assert.equal(formatTokenCount(0), '0');
    assert.equal(formatTokenCount(999), '999');
    assert.equal(formatTokenCount(1000), '1.0k');
    assert.equal(formatTokenCount(1260), '1.3k');
  });

  test('toMarkdown is a Markdown table', () => {
    const md = toMarkdown(report);
    assert.ok(md.includes('| sample | result | accuracy |'));
    assert.ok(md.includes('| --- |'));
  });
});

describe('runEval', () => {
  test('a throwing triage becomes a failed score and the run continues', async () => {
    const other: EvalSample = { ...sample, id: 'second' };
    let n = 0;
    const scores = await runEval([sample, other], {
      model: createStandInModel(),
      triage: async () => {
        if (n++ === 0) throw new Error('model down');
        return result([diag({})]);
      },
      now: fakeClock(),
    });
    assert.equal(scores.length, 2);
    assert.equal(scores[0].correct, false);
    assert.equal(scores[0].error, 'model down');
    assert.equal(scores[0].latencyMs, 5);
    assert.equal(scores[1].correct, true);
  });

  test('a 429 waits min(retry-after ?? 30 s, 120 s) and retries the same sample', async () => {
    const waits: number[] = [];
    const errors = [
      new ProviderError('Gemini API returned HTTP 429', { status: 429, retryable: true, retryAfterMs: 2000 }),
      new ProviderError('Gemini API returned HTTP 429', { status: 429, retryable: true, retryAfterMs: 999999 }),
      new AgentOutputError('router', 'RouterOutput', 3, ['$: model call failed (Gemini API returned HTTP 429: quota)']),
    ];
    let calls = 0;
    const r = result([diag({})]);
    r.stats.tokens = { input: 10, output: 5 };
    const scores = await runEval([sample], {
      model: createStandInModel(),
      triage: async () => {
        const err = errors[calls++];
        if (err) throw err;
        return r;
      },
      now: fakeClock(),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    assert.deepEqual(waits, [2000, 120000, 30000]);
    assert.equal(scores[0].attempts, 4);
    assert.equal(scores[0].correct, true);
    assert.deepEqual(scores[0].tokens, { input: 10, output: 5 });
  });

  test('after maxRateLimitRetries the 429 becomes a failed score; other errors are not retried', async () => {
    const waits: number[] = [];
    let calls = 0;
    const other: EvalSample = { ...sample, id: 'second' };
    const scores = await runEval([sample, other], {
      model: createStandInModel(),
      triage: async () => {
        calls++;
        if (calls <= 3) throw new ProviderError('Gemini API returned HTTP 429', { status: 429, retryable: true });
        throw new Error('HTTP 500 boom');
      },
      now: fakeClock(),
      sleep: async (ms) => {
        waits.push(ms);
      },
      maxRateLimitRetries: 2,
    });
    assert.equal(scores[0].attempts, 3);
    assert.equal(scores[0].correct, false);
    assert.match(scores[0].error ?? '', /HTTP 429/);
    assert.deepEqual(scores[0].tokens, { input: 0, output: 0 });
    assert.equal(scores[1].attempts, 1);
    assert.equal(scores[1].error, 'HTTP 500 boom');
    assert.deepEqual(waits, [30000, 30000]);
  });

  test('rateLimitOf finds 429s, also as a cause, and ignores other errors', () => {
    assert.deepEqual(rateLimitOf(new ProviderError('x', { status: 429, retryable: true, retryAfterMs: 5 })), { retryAfterMs: 5 });
    assert.deepEqual(rateLimitOf(new Error('wrapped', { cause: new ProviderError('x', { status: 429, retryable: true }) })), {});
    const limited = new ProviderError('Gemini API returned HTTP 429', { status: 429, retryable: true, retryAfterMs: 1000 });
    const agentErr = new AgentOutputError('router', 'RouterOutput', 1, ['$: model call failed (Gemini API returned HTTP 429)'], { cause: limited });
    assert.deepEqual(rateLimitOf(agentErr), { retryAfterMs: 1000 }, 'the cause\'s retry-after wins over the message match');
    assert.equal(rateLimitOf(new ProviderError('x', { status: 503, retryable: true })), null);
    assert.equal(rateLimitOf(new Error('HTTP 4290 nope')), null);
    assert.equal(rateLimitOf('boom'), null);
  });

  test('integration: the harness runs every real sample on the model it is given', async () => {
    const samples = loadSamples();
    assert.ok(samples.length >= 6);
    const scores = await runEval(samples, { model: createStandInModel(), now: fakeClock() });
    const failed = scores.filter((s) => !s.correct);
    assert.deepEqual(failed, [], JSON.stringify(failed, null, 2));
    const summary = summarize(scores);
    assert.equal(summary.samples, samples.length);
    assert.equal(summary.correct, samples.length);
    assert.equal(summary.accuracy, 1);
    for (const s of scores) {
      assert.equal(s.matchRank, 1);
      assert.equal(s.latencyMs, 5);
    }
  });
});

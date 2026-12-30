// Unit tests for eval/compare.ts: parsing the previous eval-report.json, deciding
// whether two reports are comparable, the rounded deltas, and the printed lines.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compareReports, formatComparison, parsePreviousReport } from '../eval/compare.ts';
import type { EvalReport, EvalSummary } from '../eval/harness.ts';

function report(opts: { ids?: string[]; model?: string; generatedAt?: string; summary?: Partial<EvalSummary> } = {}): EvalReport {
  const ids = opts.ids ?? ['a', 'b', 'c'];
  const summary: EvalSummary = {
    samples: ids.length,
    correct: 2,
    accuracy: 2 / 3,
    meanCheckAccuracy: 0.9,
    meanEvidenceRecall: 0.5,
    latencyMs: { mean: 100, p50: 100, p95: 120, max: 130, total: 300 },
    tokens: { input: 1200, output: 300, mean: 500 },
    heldOut: { total: 0, correct: 0 },
    ...opts.summary,
  };
  return {
    version: 1,
    mode: 'live',
    model: opts.model ?? 'gemini-3.8-flash',
    generatedAt: opts.generatedAt ?? '2026-12-01T00:00:00.000Z',
    summary,
    // Only the fields compare.ts reads matter here.
    samples: ids.map((id) => ({ id }) as unknown as EvalReport['samples'][number]),
  };
}

describe('parsePreviousReport', () => {
  test('null, empty and garbage give null', () => {
    assert.equal(parsePreviousReport(null), null);
    assert.equal(parsePreviousReport(''), null);
    assert.equal(parsePreviousReport('not json {'), null);
    assert.equal(parsePreviousReport('[]'), null);
    assert.equal(parsePreviousReport('42'), null);
    assert.equal(parsePreviousReport('null'), null);
  });

  test('a valid report parses, also with a leading BOM', () => {
    const r = report();
    assert.deepEqual(parsePreviousReport(JSON.stringify(r)), r);
    assert.deepEqual(parsePreviousReport('﻿' + JSON.stringify(r, null, 2)), r);
  });

  test('wrong version or missing fields give null', () => {
    const bad = (mutate: (r: any) => void): string => {
      const r: any = structuredClone(report());
      mutate(r);
      return JSON.stringify(r);
    };
    assert.equal(parsePreviousReport(bad((r) => (r.version = 2))), null);
    assert.equal(parsePreviousReport(bad((r) => delete r.generatedAt)), null);
    assert.equal(parsePreviousReport(bad((r) => (r.model = 3))), null);
    assert.equal(parsePreviousReport(bad((r) => (r.samples = {}))), null);
    assert.equal(parsePreviousReport(bad((r) => (r.samples = [{ id: 1 }]))), null);
    assert.equal(parsePreviousReport(bad((r) => (r.samples = ['a']))), null);
    assert.equal(parsePreviousReport(bad((r) => delete r.summary)), null);
    assert.equal(parsePreviousReport(bad((r) => (r.summary.correct = '2'))), null);
    assert.equal(parsePreviousReport(bad((r) => delete r.summary.accuracy)), null);
    assert.equal(parsePreviousReport(bad((r) => delete r.summary.meanCheckAccuracy)), null);
    assert.equal(parsePreviousReport(bad((r) => delete r.summary.latencyMs)), null);
    assert.equal(parsePreviousReport(bad((r) => (r.summary.latencyMs.total = null))), null);
    assert.equal(parsePreviousReport(bad((r) => delete r.summary.tokens.output)), null);
    // JSON has no Infinity, but a huge exponent parses to it.
    assert.equal(parsePreviousReport(JSON.stringify(report()).replace('"input":1200', '"input":1e999')), null);
  });
});

describe('compareReports', () => {
  test('no previous report -> none', () => {
    const c = compareReports(null, report());
    assert.equal(c.status, 'none');
    assert.equal(formatComparison(c), 'No previous eval report to compare with.\n');
  });

  test('different sample sets are not comparable, with the counts in the reason', () => {
    const prev = report({ ids: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] });
    const cur = report({ ids: ['a', 'x', 'y', 'z'] });
    const c = compareReports(prev, cur);
    assert.deepEqual(c, { status: 'incomparable', reason: 'sample sets differ (3 new, 6 missing)' });
    assert.equal(formatComparison(c), 'Previous eval report not comparable: sample sets differ (3 new, 6 missing)\n');
    assert.equal(compareReports(report({ ids: ['a', 'b'] }), report({ ids: ['a', 'b', 'c'] })).status, 'incomparable');
  });

  test('the same ids in another order are comparable', () => {
    assert.equal(compareReports(report({ ids: ['c', 'a', 'b'] }), report({ ids: ['a', 'b', 'c'] })).status, 'compared');
  });

  test('deltas are rounded and -0 becomes 0', () => {
    const prev = report({
      summary: { correct: 3, accuracy: 1, meanCheckAccuracy: 0.96666, latencyMs: { mean: 123.44, p50: 0, p95: 0, max: 0, total: 1234.04 }, tokens: { input: 1200, output: 300, mean: 0 } },
    });
    const cur = report({
      summary: { correct: 2, accuracy: 2 / 3, meanCheckAccuracy: 0.93333, latencyMs: { mean: 150.01, p50: 0, p95: 0, max: 0, total: 1500.02 }, tokens: { input: 1320, output: 310, mean: 0 } },
    });
    const c = compareReports(prev, cur);
    assert.equal(c.status, 'compared');
    if (c.status !== 'compared') return;
    assert.equal(c.accuracy.delta, -0.333);
    assert.equal(c.correct.delta, -1);
    assert.equal(c.meanCheckAccuracy.delta, -0.033);
    assert.equal(c.latencyTotalMs.delta, 266);
    assert.equal(c.latencyMeanMs.delta, 26.6);
    assert.deepEqual(c.tokensInput, { previous: 1200, current: 1320, delta: 120 });
    assert.deepEqual(c.tokensOutput, { previous: 300, current: 310, delta: 10 });
    assert.deepEqual(c.tokensTotal, { previous: 1500, current: 1630, delta: 130 });

    // A tiny negative difference rounds to 0, never -0.
    const z = compareReports(
      report({ summary: { latencyMs: { mean: 100.01, p50: 0, p95: 0, max: 0, total: 300.02 } } }),
      report({ summary: { latencyMs: { mean: 100, p50: 0, p95: 0, max: 0, total: 300 } } }),
    );
    assert.equal(z.status, 'compared');
    if (z.status !== 'compared') return;
    assert.ok(Object.is(z.latencyTotalMs.delta, 0), String(z.latencyTotalMs.delta));
    assert.ok(Object.is(z.latencyMeanMs.delta, 0), String(z.latencyMeanMs.delta));
  });

  test('accuracyDropped only when correct is strictly lower', () => {
    const dropped = (prev: number, cur: number): boolean => {
      const c = compareReports(report({ summary: { correct: prev, accuracy: prev / 3 } }), report({ summary: { correct: cur, accuracy: cur / 3 } }));
      assert.equal(c.status, 'compared');
      return c.status === 'compared' && c.accuracyDropped;
    };
    assert.equal(dropped(3, 2), true);
    assert.equal(dropped(2, 2), false);
    assert.equal(dropped(1, 3), false);
  });
});

describe('formatComparison', () => {
  test('Accuracy, Correct, Time and Tokens lines with signed deltas', () => {
    const prev = report({
      generatedAt: '2026-12-20T10:00:00.000Z',
      ids: Array.from({ length: 10 }, (_, i) => `s${i}`),
      summary: { correct: 9, accuracy: 0.9, meanCheckAccuracy: 0.967, latencyMs: { mean: 123.4, p50: 0, p95: 0, max: 0, total: 1234 }, tokens: { input: 1200, output: 300, mean: 0 } },
    });
    const cur = report({
      ids: Array.from({ length: 10 }, (_, i) => `s${i}`),
      summary: { correct: 8, accuracy: 0.8, meanCheckAccuracy: 0.933, latencyMs: { mean: 150, p50: 0, p95: 0, max: 0, total: 1500 }, tokens: { input: 1320, output: 310, mean: 0 } },
    });
    const text = formatComparison(compareReports(prev, cur));
    assert.equal(
      text,
      [
        'Eval change vs previous report (2026-12-20T10:00:00.000Z):',
        '  Accuracy: 90.0% -> 80.0% (-10.0 pts)',
        '  Correct: 9 -> 8 (-1)',
        '  Mean check accuracy: 96.7% -> 93.3% (-3.4 pts)',
        '  Time: total 1234.0 ms -> 1500.0 ms (+266.0 ms), mean 123.4 ms -> 150.0 ms (+26.6 ms)',
        '  Tokens: input 1.2k -> 1.3k (+120), output 300 -> 310 (+10), total 1.5k -> 1.6k (+130)',
        '',
      ].join('\n'),
    );
    assert.ok(!text.includes('Model:'), 'no model line when the model is the same');
  });

  test('no change prints ±0 and a better run prints + deltas', () => {
    const same = formatComparison(compareReports(report(), report()));
    assert.match(same, /^ {2}Accuracy: 66\.7% -> 66\.7% \(±0 pts\)$/m);
    assert.match(same, /^ {2}Correct: 2 -> 2 \(±0\)$/m);
    assert.match(same, /^ {2}Time: total 300\.0 ms -> 300\.0 ms \(±0 ms\), mean 100\.0 ms -> 100\.0 ms \(±0 ms\)$/m);
    assert.match(same, /^ {2}Tokens: input 1\.2k -> 1\.2k \(±0\), output 300 -> 300 \(±0\), total 1\.5k -> 1\.5k \(±0\)$/m);
    assert.ok(same.endsWith('\n'));

    const better = formatComparison(
      compareReports(report({ summary: { correct: 2, accuracy: 2 / 3 } }), report({ summary: { correct: 3, accuracy: 1 } })),
    );
    assert.match(better, /^ {2}Accuracy: 66\.7% -> 100\.0% \(\+33\.3 pts\)$/m);
    assert.match(better, /^ {2}Correct: 2 -> 3 \(\+1\)$/m);
  });

  test('a model change adds a Model line right after the heading', () => {
    const text = formatComparison(compareReports(report({ model: 'gemini-a' }), report({ model: 'gemini-b' })));
    const lines = text.split('\n');
    assert.match(lines[0], /^Eval change vs previous report \(/);
    assert.equal(lines[1], '  Model: gemini-a -> gemini-b');
    assert.match(lines[2], /^ {2}Accuracy: /);
  });
});

test('eval/compare.ts has no node: imports', () => {
  const src = readFileSync(new URL('../eval/compare.ts', import.meta.url), 'utf8');
  assert.ok(!/from\s+['"]node:/.test(src), 'compare.ts imports nothing from node:');
});

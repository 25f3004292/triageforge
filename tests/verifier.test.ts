import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TriageFile } from '../src/orchestrator/orchestrator.ts';
import { createStandInModel, standInVerifier, triageWithStandIn as triage } from './support/standInModel.ts';
import { checkVerifier } from '../src/agents/verifier.ts';
import type { EntryView, HypothesisCheck, RootCauseInput, TriageModel, VerifierInput } from '../src/agents/types.ts';
import { MemoryStore } from '../src/memory/store.ts';
import type { Hypothesis, RootCauseOutput, TraceEvent } from '../src/schema/schemas.ts';
import { SCHEMAS } from '../src/schema/schemas.ts';
import { validate } from '../src/schema/validate.ts';

const samplesDir = fileURLToPath(new URL('../data/samples/', import.meta.url));

function loadSample(id: string): { files: TriageFile[]; expected: { rootCause: { category: string; service: string } } } {
  const dir = join(samplesDir, id);
  const files = readdirSync(dir)
    .sort()
    .filter((n) => n !== 'expected.json')
    .map((name) => ({ name, content: readFileSync(join(dir, name), 'utf8') }));
  return { files, expected: JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')) };
}

function fixedClock(start = 1_766_000_000_000): () => number {
  let t = start;
  return () => {
    const v = t;
    t += 5;
    return v;
  };
}

// ---------- hand-built inputs for the stand-in verifier rules ----------
function hyp(over: Partial<Hypothesis> = {}): Hypothesis {
  return {
    category: 'disk',
    service: 'app',
    summary: 's',
    confidence: 0.8,
    evidence: [{ file: 'app.log', line: 3, excerpt: 'No space left on device' }],
    ...over,
  };
}

function check(h: Hypothesis, over: Partial<Omit<HypothesisCheck, 'hypothesis' | 'index'>> = {}): HypothesisCheck {
  return {
    index: 0,
    hypothesis: h,
    grep: { total: 2, matches: [], truncated: false },
    timeline: {
      firstError: '2026-12-20T10:02:00.000Z',
      lastError: '2026-12-20T10:05:00.000Z',
      firstSignal: '2026-12-20T10:01:00.000Z',
      firstChange: null,
      signalBeforeFirstError: true,
      changeBeforeFirstError: null,
      signalAfterLastError: false,
    },
    configDiff: { hasDiff: false, changedKeys: [], changedValues: [], matchingErrors: [] },
    evidence: [{ file: 'app.log', line: 3, found: true, excerptMatches: true }],
    ...over,
  };
}

function verdictOf(h: Hypothesis, c: HypothesisCheck): { verdict: string; reasons: string[] } {
  const input: VerifierInput = { hypotheses: [h], checks: [c] };
  const out = standInVerifier(input);
  assert.deepEqual(validate(SCHEMAS.VerifierOutput, out).errors, []);
  assert.deepEqual(checkVerifier(input, out), []);
  assert.equal(out.verdicts.length, 1);
  assert.equal(out.verdicts[0].hypothesisIndex, 0);
  return out.verdicts[0];
}

describe('standInVerifier rules', () => {
  test('rule 1: missing or mismatched evidence is rejected by check_evidence', () => {
    const h = hyp();
    const notFound = verdictOf(h, check(h, { evidence: [{ file: 'app.log', line: 99, found: false, excerptMatches: false }] }));
    assert.equal(notFound.verdict, 'rejected');
    assert.equal(notFound.reasons[0], 'check_evidence: app.log:99 not found in the logs');
    const mismatch = verdictOf(h, check(h, { evidence: [{ file: 'app.log', line: 3, found: true, excerptMatches: false }] }));
    assert.equal(mismatch.verdict, 'rejected');
    assert.match(mismatch.reasons[0], /^check_evidence: app\.log:3 /);
  });

  test('rule 2: no category signal anywhere is rejected by grep_logs', () => {
    const h = hyp({ category: 'certificate' });
    const v = verdictOf(h, check(h, { grep: { total: 0, matches: [], truncated: false } }));
    assert.equal(v.verdict, 'rejected');
    assert.equal(v.reasons[0], 'grep_logs: no certificate signal anywhere in the logs');
    // 'other' has no patterns, so rule 2 does not apply.
    const o = hyp({ category: 'other' });
    assert.notEqual(verdictOf(o, check(o, { grep: { total: 0, matches: [], truncated: false } })).verdict, 'rejected');
  });

  test('rule 3: a config cause with no diff and no change event is rejected', () => {
    const h = hyp({ category: 'config' });
    const v = verdictOf(h, check(h));
    assert.equal(v.verdict, 'rejected');
    assert.equal(v.reasons[0], 'check_config_diff: no config diff or change event');
    const withChange = check(h);
    withChange.timeline = { ...withChange.timeline, firstChange: '2026-12-20T10:00:00.000Z' };
    assert.equal(verdictOf(h, withChange).verdict, 'confirmed');
    const withDiff = check(h, { configDiff: { hasDiff: true, changedKeys: ['A'], changedValues: ['x'], matchingErrors: [] } });
    assert.equal(verdictOf(h, withDiff).verdict, 'confirmed');
  });

  test('rule 4: a signal that first appears after the last error is rejected', () => {
    const h = hyp();
    const c = check(h);
    c.timeline = { ...c.timeline, firstSignal: '2026-12-20T10:09:00.000Z', signalBeforeFirstError: false, signalAfterLastError: true };
    const v = verdictOf(h, c);
    assert.equal(v.verdict, 'rejected');
    assert.equal(v.reasons[0], 'correlate_timeline: signal first appears after the last error');
  });

  test('rule 5: signal present and not after the first error is confirmed', () => {
    const h = hyp();
    const v = verdictOf(h, check(h));
    assert.equal(v.verdict, 'confirmed');
    assert.match(v.reasons[0], /^grep_logs: /);
    // No timestamps at all (null) still counts as "not after".
    const c = check(h);
    c.timeline = { ...c.timeline, signalBeforeFirstError: null, signalAfterLastError: null };
    assert.equal(verdictOf(h, c).verdict, 'confirmed');
    // A config cause whose new value shows up in the errors is confirmed even if the signal is later.
    const cfg = hyp({ category: 'config' });
    const late = check(cfg, {
      configDiff: {
        hasDiff: true, changedKeys: ['REDIS_URL'], changedValues: ['6380'],
        matchingErrors: [{ file: 'api.log', line: 5, service: 'api', timestamp: null, text: 'ECONNREFUSED :6380' }],
      },
    });
    late.timeline = { ...late.timeline, signalBeforeFirstError: false };
    const lv = verdictOf(cfg, late);
    assert.equal(lv.verdict, 'confirmed');
    assert.match(lv.reasons[0], /^check_config_diff: /);
  });

  test('rule 6: otherwise inconclusive', () => {
    const h = hyp();
    const c = check(h);
    c.timeline = { ...c.timeline, signalBeforeFirstError: false, signalAfterLastError: false };
    const v = verdictOf(h, c);
    assert.equal(v.verdict, 'inconclusive');
    assert.match(v.reasons[0], /^correlate_timeline: /);
    const o = hyp({ category: 'other' });
    assert.equal(verdictOf(o, check(o, { grep: { total: 0, matches: [], truncated: false } })).verdict, 'inconclusive');
  });

  test('first matching rule wins and every hypothesis gets exactly one verdict', () => {
    const a = hyp({ category: 'config' });
    const b = hyp();
    const ca = check(a, { grep: { total: 0, matches: [], truncated: false }, evidence: [{ file: 'x.log', line: 0, found: false, excerptMatches: false }] });
    const cb = { ...check(b), index: 1 };
    const input: VerifierInput = { hypotheses: [a, b], checks: [ca, cb] };
    const out = standInVerifier(input);
    assert.deepEqual(checkVerifier(input, out), []);
    assert.deepEqual(out.verdicts.map((v) => [v.hypothesisIndex, v.verdict]), [[0, 'rejected'], [1, 'confirmed']]);
    assert.match(out.verdicts[0].reasons[0], /^check_evidence: x\.log:0 /);
  });

  test('checkVerifier requires one verdict per index, each once', () => {
    const input: VerifierInput = { hypotheses: [hyp(), hyp()], checks: [] };
    const r = (i: number) => ({ hypothesisIndex: i, verdict: 'confirmed' as const, reasons: ['grep_logs: ok'] });
    assert.deepEqual(checkVerifier(input, { verdicts: [r(0), r(1)] }), []);
    assert.ok(checkVerifier(input, { verdicts: [r(0)] }).some((e) => e.includes('missing a verdict for hypothesis 1')));
    assert.ok(checkVerifier(input, { verdicts: [r(0), r(0), r(1)] }).some((e) => e.includes('duplicate')));
    assert.ok(checkVerifier(input, { verdicts: [r(0), r(1), r(2)] }).some((e) => e.includes('must be < 2')));
  });
});

// ---------- end-to-end: the verifier rejects a wrong hypothesis ----------
/** Wraps the stand-in model and prepends `extra(entries)` to the root-cause hypotheses. */
function withExtraHypothesis(extra: (entries: EntryView[]) => Hypothesis): TriageModel {
  const base = createStandInModel();
  return {
    name: 'wrong-hypothesis',
    async complete(req) {
      const res = await base.complete(req);
      if (req.agent !== 'root_cause') return res;
      const out = JSON.parse(res.text) as RootCauseOutput;
      const added = extra((req.input as RootCauseInput).entries);
      const rest = out.hypotheses.map((h) => ({ ...h, confidence: Math.min(h.confidence, added.confidence - 0.01) }));
      return { text: JSON.stringify({ hypotheses: [added, ...rest].slice(0, 5) }), model: res.model };
    },
  };
}

describe('verifier in triage()', () => {
  const sample = loadSample('db-pool-exhaustion');

  test('DONE: a top-ranked wrong certificate hypothesis is rejected by grep_logs and demoted', async () => {
    const model = withExtraHypothesis((entries) => {
      const e = entries.find((x) => x.service === 'db') ?? entries[0];
      return {
        category: 'certificate',
        service: e.service ?? 'db',
        summary: 'The database TLS certificate expired.',
        confidence: 0.99,
        evidence: [{ file: e.file, line: e.line, excerpt: e.text }],
      };
    });
    const result = await triage({ files: sample.files }, { model, now: fixedClock(), defaultYear: 2026 });
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);

    // The root-cause agent did rank it first.
    const rc = result.trace.find((e) => e.name === 'root_cause' && e.status === 'ok') as TraceEvent;
    assert.equal((rc.output as RootCauseOutput).hypotheses[0].category, 'certificate');

    const wrong = result.diagnosis.filter((d) => d.category === 'certificate' && d.confidence === 0.99);
    assert.equal(wrong.length, 1);
    const w = wrong[0];
    assert.equal(w.verification?.verdict, 'rejected');
    assert.match(w.verification?.reasons[0] ?? '', /^grep_logs/);
    assert.equal(w.rank, result.diagnosis.length, 'rejected hypothesis is last');
    assert.equal(result.diagnosis[result.diagnosis.length - 1], w);

    const top = result.diagnosis[0];
    assert.equal(top.rank, 1);
    assert.equal(top.category, sample.expected.rootCause.category);
    assert.equal(top.service, sample.expected.rootCause.service);
    assert.equal(top.verification?.verdict, 'confirmed');
    assert.ok(top.fix !== null);
    // The fix still belongs to the hypothesis it was proposed for.
    assert.notEqual(top.fix?.title, w.fix?.title);

    const v = result.trace.filter((e) => e.name === 'verifier');
    assert.deepEqual(v.map((e) => e.status), ['ok']);
  });

  test('a hypothesis whose excerpt is not in the cited entry is rejected by check_evidence', async () => {
    const model = withExtraHypothesis((entries) => {
      const e = entries.find((x) => x.isError) ?? entries[0];
      return {
        category: sample.expected.rootCause.category as Hypothesis['category'],
        service: e.service ?? 'api',
        summary: 'Fabricated evidence.',
        confidence: 0.99,
        evidence: [{ file: e.file, line: e.line, excerpt: 'kernel: Out of memory: Killed process 4242' }],
      };
    });
    const result = await triage({ files: sample.files }, { model, now: fixedClock(), defaultYear: 2026 });
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
    const fake = result.diagnosis.find((d) => d.summary === 'Fabricated evidence.');
    assert.ok(fake);
    assert.equal(fake.verification?.verdict, 'rejected');
    assert.match(fake.verification?.reasons[0] ?? '', /^check_evidence: /);
    assert.equal(fake.rank, result.diagnosis.length);
    assert.equal(result.diagnosis[0].verification?.verdict, 'confirmed');
    assert.equal(result.diagnosis[0].category, sample.expected.rootCause.category);
  });
});

// ---------- persistence: memory across steps ----------
describe('memory persists across steps', () => {
  const sample = loadSample('db-pool-exhaustion');

  const ORDER = ['tool:parse_logs', 'agent:router', 'agent:log_analyst', 'agent:root_cause', 'agent:fix_proposer', 'verify:0', 'agent:verifier'];

  test('an injected store keeps its own stepOf', async () => {
    const memory = new MemoryStore('mem-run', () => 7);
    const result = await triage({ files: sample.files }, { now: fixedClock(), defaultYear: 2026, memory, runId: 'mem-run' });
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
    assert.equal(result.memory.runId, 'mem-run');
    assert.ok(result.memory.writes.length >= ORDER.length);
    assert.ok(result.memory.writes.every((w) => w.step === 7));
  });

  test('PERSISTENCE: injected memory, steps equal trace seqs, verifier input read from memory, snapshot round-trip', async () => {
    // Every trace event takes exactly two clock reads (start, duration) after triage's own first read,
    // so the trace length at any moment is (clock reads - 1) / 2. The assertions below check this against seq.
    let reads = 0;
    const clock = fixedClock();
    const now = (): number => {
      reads++;
      return clock();
    };
    const memory = new MemoryStore('run-persist', () => Math.floor((reads - 1) / 2));
    const result = await triage({ files: sample.files }, { now, defaultYear: 2026, memory, runId: 'run-persist' });
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
    assert.deepEqual(result.memory, memory.snapshot());

    for (const k of ORDER) assert.ok(memory.has(k), k);
    const stepOfKey = (k: string): number => memory.history(k)[0].step;
    const steps = ORDER.map(stepOfKey);
    for (let i = 1; i < steps.length; i++) assert.ok(steps[i] > steps[i - 1], `${ORDER[i]} step ${steps[i]} > ${steps[i - 1]}`);

    const seqOf = (pred: (e: TraceEvent) => boolean): number => (result.trace.find(pred) as TraceEvent).seq;
    assert.equal(stepOfKey('tool:parse_logs'), seqOf((e) => e.kind === 'tool' && e.name === 'parse_logs'));
    for (const a of ['router', 'log_analyst', 'root_cause', 'fix_proposer', 'verifier']) {
      assert.equal(stepOfKey('agent:' + a), seqOf((e) => e.kind === 'agent' && e.name === a && e.status === 'ok'), a);
    }
    assert.equal(stepOfKey('verify:0'), seqOf((e) => e.name === 'check_evidence' && (e.input as { hypothesisIndex: number }).hypothesisIndex === 0));

    // The verifier's input came from memory.
    const stored = memory.get<RootCauseOutput>('agent:root_cause') as RootCauseOutput;
    const sorted = stored.hypotheses
      .map((h, i) => ({ h, i }))
      .sort((a, b) => b.h.confidence - a.h.confidence || a.i - b.i)
      .map((x) => x.h);
    const verifierEvent = result.trace.find((e) => e.kind === 'agent' && e.name === 'verifier' && e.status === 'ok') as TraceEvent;
    const vin = (verifierEvent.input as { input: VerifierInput }).input;
    assert.deepEqual(vin.hypotheses, sorted);
    assert.deepEqual(vin.checks, sorted.map((_, i) => memory.get('verify:' + i)));
    assert.deepEqual(memory.get('agent:verifier'), verifierEvent.output);

    // Snapshot / restore round-trip.
    const restored = MemoryStore.restore(result.memory);
    assert.deepEqual(restored.get('agent:root_cause'), memory.get('agent:root_cause'));
    assert.deepEqual(restored.keys(), memory.keys());
    assert.equal(validate(SCHEMAS.TriageResult, { ...result, memory: { runId: 1, writes: [] } }).valid, false);
  });

  test('default store: steps are trace seqs, strictly increasing in pipeline order', async () => {
    const result = await triage({ files: sample.files }, { now: fixedClock(), defaultYear: 2026 });

    const order = ORDER;
    const restored = MemoryStore.restore(result.memory);
    for (const k of order) assert.ok(restored.has(k), k);

    const stepOfKey = (k: string): number => {
      const w = result.memory.writes.find((x) => x.key === k);
      assert.ok(w, k);
      return w.step;
    };
    const steps = order.map(stepOfKey);
    for (let i = 1; i < steps.length; i++) assert.ok(steps[i] > steps[i - 1], `${order[i]} step ${steps[i]} > ${steps[i - 1]}`);

    // Each step equals the seq of the matching trace event.
    const seqOf = (pred: (e: TraceEvent) => boolean): number => {
      const e = result.trace.find(pred);
      assert.ok(e);
      return e.seq;
    };
    assert.equal(stepOfKey('tool:parse_logs'), seqOf((e) => e.kind === 'tool' && e.name === 'parse_logs'));
    for (const a of ['router', 'log_analyst', 'root_cause', 'fix_proposer', 'verifier']) {
      assert.equal(stepOfKey('agent:' + a), seqOf((e) => e.kind === 'agent' && e.name === a && e.status === 'ok'), a);
    }
    for (let i = 0; i < result.diagnosis.length; i++) {
      assert.equal(
        stepOfKey('verify:' + i),
        seqOf((e) => e.name === 'check_evidence' && (e.input as { hypothesisIndex: number }).hypothesisIndex === i),
        'verify:' + i,
      );
    }
    // tool:parse_logs holds the same summary as the trace output.
    // (trace[0] is now the sanitize_input guardrail, so look the parse_logs event up by name.)
    const parseEvent = result.trace.find((e) => e.kind === 'tool' && e.name === 'parse_logs') as TraceEvent;
    assert.deepEqual(restored.get('tool:parse_logs'), parseEvent.output);
    // verify:i holds the tool results without RegExp objects; patterns in the trace are {source, flags}.
    const v0 = restored.get<HypothesisCheck>('verify:0') as HypothesisCheck;
    assert.equal(v0.index, 0);
    assert.equal(typeof v0.grep.total, 'number');
    const grep0 = result.trace.find((e) => e.name === 'grep_logs') as TraceEvent;
    const patterns = (grep0.input as { patterns: { source: string; flags: string }[] }).patterns;
    assert.ok(patterns.length > 0 && patterns.every((p) => typeof p.source === 'string' && typeof p.flags === 'string'));
  });
});

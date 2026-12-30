import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { validate } from '../src/schema/validate.ts';
import type { JsonSchema } from '../src/schema/validate.ts';
import { CATEGORIES, SCHEMAS } from '../src/schema/schemas.ts';
import type { TriageResult } from '../src/schema/schemas.ts';
import { Trace, createRunState } from '../src/orchestrator/trace.ts';

describe('validate()', () => {
  test('types, including integer vs number and type arrays', () => {
    assert.equal(validate({ type: 'string' }, 'x').valid, true);
    assert.deepEqual(validate({ type: 'string' }, 1).errors, ['$: must be string']);
    assert.equal(validate({ type: 'integer' }, 2).valid, true);
    assert.deepEqual(validate({ type: 'integer' }, 2.5).errors, ['$: must be integer']);
    assert.equal(validate({ type: 'number' }, 2).valid, true);
    assert.equal(validate({ type: 'number' }, Number.NaN).valid, false);
    assert.equal(validate({ type: ['string', 'null'] }, null).valid, true);
    assert.deepEqual(validate({ type: ['string', 'null'] }, 3).errors, ['$: must be one of string, null']);
    assert.equal(validate({ type: 'object' }, []).valid, false);
    assert.equal(validate({ type: 'array' }, {}).valid, false);
    assert.equal(validate({ type: 'boolean' }, false).valid, true);
    assert.equal(validate({ type: 'null' }, undefined).valid, false);
  });

  test('object properties, required and additionalProperties:false', () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'integer', minimum: 1 } },
      required: ['a'],
      additionalProperties: false,
    };
    assert.equal(validate(schema, { a: 'x', b: 2 }).valid, true);
    assert.deepEqual(validate(schema, { b: 0, c: 1 }).errors, [
      '$.a: is required',
      '$.b: must be >= 1',
      '$.c: is not allowed',
    ]);
  });

  test('arrays: items, minItems, maxItems and nested paths', () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: {
        diagnosis: {
          type: 'array',
          minItems: 1,
          maxItems: 2,
          items: { type: 'object', properties: { confidence: { type: 'number', maximum: 1 } } },
        },
      },
    };
    assert.deepEqual(validate(schema, { diagnosis: [{ confidence: 1.5 }] }).errors, [
      '$.diagnosis[0].confidence: must be <= 1',
    ]);
    assert.deepEqual(validate(schema, { diagnosis: [] }).errors, ['$.diagnosis: must have at least 1 items']);
    assert.deepEqual(validate(schema, { diagnosis: [{}, {}, {}] }).errors, ['$.diagnosis: must have at most 2 items']);
  });

  test('enum, const, minLength, maxLength and custom root path', () => {
    assert.equal(validate({ enum: ['a', 'b'] }, 'b').valid, true);
    assert.deepEqual(validate({ enum: ['a', 'b'] }, 'c').errors, ['$: must be one of "a", "b"']);
    assert.equal(validate({ const: 1 }, 1).valid, true);
    assert.deepEqual(validate({ const: 1 }, 2).errors, ['$: must equal 1']);
    assert.deepEqual(validate({ type: 'string', minLength: 2 }, 'a', 'x').errors, ['x: must have length >= 2']);
    assert.deepEqual(validate({ type: 'string', maxLength: 2 }, 'abc').errors, ['$: must have length <= 2']);
  });

  test('never throws on odd input', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const schema: JsonSchema = { type: 'object', properties: { self: { type: 'object' } } };
    assert.doesNotThrow(() => validate(schema, cyclic));
    assert.doesNotThrow(() => validate({ enum: [1] }, cyclic));
    assert.doesNotThrow(() => validate({ type: 'string' }, Symbol('x')));
    assert.doesNotThrow(() => validate({ type: 'object', required: ['a'] }, Object.create(null)));
  });
});

const evidence = { file: 'api.log', line: 3, excerpt: 'ERROR boom' };

describe('schemas', () => {
  test('CATEGORIES and SCHEMAS keys', () => {
    assert.deepEqual([...CATEGORIES], ['resource-exhaustion', 'config', 'certificate', 'disk', 'dependency', 'memory', 'code', 'other']);
    for (const name of ['Evidence', 'RouterOutput', 'LogAnalystOutput', 'RootCauseOutput', 'FixProposalOutput', 'TraceEvent', 'TriageResult']) {
      assert.ok(name in SCHEMAS, name);
    }
  });

  test('Evidence limits', () => {
    assert.equal(validate(SCHEMAS.Evidence, evidence).valid, true);
    assert.equal(validate(SCHEMAS.Evidence, { ...evidence, line: 0 }).valid, false);
    assert.equal(validate(SCHEMAS.Evidence, { ...evidence, excerpt: 'x'.repeat(301) }).valid, false);
    assert.equal(validate(SCHEMAS.Evidence, { ...evidence, extra: 1 }).valid, false);
  });

  test('RouterOutput', () => {
    const ok = { relevantFiles: ['a.log'], suspectedCategories: ['disk'], focusServices: [], rationale: 'r' };
    assert.equal(validate(SCHEMAS.RouterOutput, ok).valid, true);
    assert.equal(validate(SCHEMAS.RouterOutput, { ...ok, relevantFiles: [] }).valid, false);
    assert.equal(validate(SCHEMAS.RouterOutput, { ...ok, suspectedCategories: ['nope'] }).valid, false);
    assert.equal(validate(SCHEMAS.RouterOutput, { ...ok, suspectedCategories: ['disk', 'config', 'memory', 'other'] }).valid, false);
  });

  test('LogAnalystOutput', () => {
    const finding = { service: 'api', signal: 'error', count: 1, firstSeen: null, evidence: [evidence] };
    assert.equal(validate(SCHEMAS.LogAnalystOutput, { findings: [finding], timelineSummary: 't' }).valid, true);
    assert.equal(validate(SCHEMAS.LogAnalystOutput, { findings: [], timelineSummary: 't' }).valid, false);
    assert.equal(validate(SCHEMAS.LogAnalystOutput, { findings: [{ ...finding, count: 0 }], timelineSummary: 't' }).valid, false);
    assert.equal(
      validate(SCHEMAS.LogAnalystOutput, { findings: [{ ...finding, evidence: Array(6).fill(evidence) }], timelineSummary: 't' }).valid,
      false,
    );
  });

  test('RootCauseOutput and FixProposalOutput', () => {
    const h = { category: 'config', service: 'api', summary: 's', confidence: 0.9, evidence: [evidence] };
    assert.equal(validate(SCHEMAS.RootCauseOutput, { hypotheses: [h] }).valid, true);
    assert.equal(validate(SCHEMAS.RootCauseOutput, { hypotheses: [{ ...h, confidence: 1.2 }] }).valid, false);
    assert.equal(validate(SCHEMAS.RootCauseOutput, { hypotheses: [{ ...h, evidence: [] }] }).valid, false);
    const f = { hypothesisIndex: 0, title: 't', steps: ['a'], risk: 'low' };
    assert.equal(validate(SCHEMAS.FixProposalOutput, { fixes: [f] }).valid, true);
    assert.equal(validate(SCHEMAS.FixProposalOutput, { fixes: [{ ...f, risk: 'none' }] }).valid, false);
    assert.equal(validate(SCHEMAS.FixProposalOutput, { fixes: [{ ...f, steps: Array(9).fill('s') }] }).valid, false);
  });

  test('TriageResult built from a real Trace validates', async () => {
    let t = 1000;
    const trace = new Trace(() => (t += 5));
    for (const name of ['parse_logs', 'router', 'log_analyst', 'root_cause']) {
      await trace.step(name === 'parse_logs' ? 'tool' : 'agent', name, { n: 1 }, () => ({ ok: true }));
    }
    trace.record({ kind: 'agent', name: 'fix_proposer', status: 'retried', startedAt: t, durationMs: 3, input: [1], error: 'bad json' });
    await assert.rejects(trace.step('agent', 'fix_proposer', null, () => { throw new Error('boom'); }));
    const events = trace.list();
    assert.deepEqual(events.map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
    assert.equal(events[5].status, 'error');
    assert.equal(events[5].error, 'boom');
    for (const e of events) assert.deepEqual(validate(SCHEMAS.TraceEvent, e).errors, []);

    const state = createRunState('run-1', ['api.log']);
    const result: TriageResult = {
      version: 1,
      runId: state.runId,
      model: 'gemini-3.8-flash',
      files: state.files,
      diagnosis: [
        {
          rank: 1, category: 'config', service: 'api', summary: 's', confidence: 0.8, evidence: [evidence],
          fix: { title: 't', steps: ['a'], risk: 'low' }, verification: { verdict: 'confirmed', reasons: ['grep_logs: 3 config signal line(s)'] },
        },
        { rank: 2, category: 'other', service: 'api', summary: 's', confidence: 0.1, evidence: [], fix: null, verification: null },
      ],
      trace: events,
      stats: { files: 1, entries: 10, errors: 2, durationMs: 12.5 },
      memory: { runId: state.runId, writes: [{ key: 'agent:router', version: 1, writer: 'router', step: 2, value: { ok: true } }] },
      injectedFaults: [{ agent: 'log_analyst', kind: 'rate_limit', note: 'log_analyst: one injected HTTP 429; retried against the real model' }],
    };
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
    assert.deepEqual(validate(SCHEMAS.TriageResult, { ...result, injectedFaults: [] }).errors, []);
    const { injectedFaults: _f, ...noFaults } = result;
    assert.equal(validate(SCHEMAS.TriageResult, noFaults).valid, false);
    assert.equal(validate(SCHEMAS.TriageResult, { ...result, injectedFaults: [{ agent: 'router', kind: 'timeout' }] }).valid, false);
    assert.equal(
      validate(SCHEMAS.TriageResult, { ...result, injectedFaults: [{ ...result.injectedFaults[0], extra: 1 }] }).valid,
      false,
    );
    assert.equal(validate(SCHEMAS.TriageResult, { ...result, version: 2 }).valid, false);
    assert.equal(validate(SCHEMAS.TriageResult, { ...result, trace: events.slice(0, 4) }).valid, false);
    assert.equal(validate(SCHEMAS.TriageResult, { ...result, diagnosis: [] }).valid, false);
    assert.equal(validate(SCHEMAS.TriageResult, { ...result, stats: { ...result.stats, errors: 1.5 } }).valid, false);
    const { memory: _m, ...noMemory } = result;
    assert.equal(validate(SCHEMAS.TriageResult, noMemory).valid, false);
    const badWrite = { ...result.memory.writes[0], version: 0 };
    assert.equal(validate(SCHEMAS.TriageResult, { ...result, memory: { ...result.memory, writes: [badWrite] } }).valid, false);
    const badVerdict = { ...result.diagnosis[0], verification: { verdict: 'maybe', reasons: [] } };
    assert.equal(validate(SCHEMAS.TriageResult, { ...result, diagnosis: [badVerdict] }).valid, false);
  });

  test('VerifierOutput', () => {
    const v = { hypothesisIndex: 0, verdict: 'rejected', reasons: ['grep_logs: no disk signal anywhere in the logs'] };
    assert.equal(validate(SCHEMAS.VerifierOutput, { verdicts: [v] }).valid, true);
    assert.equal(validate(SCHEMAS.VerifierOutput, { verdicts: [] }).valid, false);
    assert.equal(validate(SCHEMAS.VerifierOutput, { verdicts: [{ ...v, verdict: 'maybe' }] }).valid, false);
    assert.equal(validate(SCHEMAS.VerifierOutput, { verdicts: [{ ...v, reasons: [] }] }).valid, false);
    assert.equal(validate(SCHEMAS.VerifierOutput, { verdicts: [{ ...v, reasons: Array(6).fill('x') }] }).valid, false);
    assert.equal(validate(SCHEMAS.VerifierOutput, { verdicts: [{ ...v, hypothesisIndex: -1 }] }).valid, false);
  });
});

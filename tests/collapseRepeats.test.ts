// Repeated log lines are collapsed before the agents: unit tests for normalizeLine and
// collapseRepeats, and a token comparison (collapsed vs collapse:false) with the stand-in model.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { collapseRepeats, normalizeLine } from '../src/tools/collapseRepeats.ts';
import { selectEntries } from '../src/orchestrator/orchestrator.ts';
import type { TriageFile } from '../src/orchestrator/orchestrator.ts';
import type { EntryView, TriageModel, TriageModelRequest, TriageModelResponse } from '../src/agents/types.ts';
import type { TriageResult } from '../src/schema/schemas.ts';
import { createStandInModel, triageWithStandIn } from './support/standInModel.ts';

function view(over: Partial<EntryView> = {}): EntryView {
  return { file: 'api.log', line: 1, service: 'api', level: 'ERROR', timestamp: '2026-12-20T10:00:00.000Z', isError: true, text: 'boom', ...over };
}

describe('normalizeLine', () => {
  test('replaces timestamps, uuids, hex runs and numbers, and collapses whitespace', () => {
    assert.equal(normalizeLine('2026-12-20T10:00:01.123Z ERROR  x'), '<ts> ERROR x');
    assert.equal(normalizeLine('Dec 20 10:00:01 host sshd[42]: fail'), '<ts> host sshd[#]: fail');
    assert.equal(normalizeLine('1.2.3.4 - - [20/Dec/2026:10:00:01 +0000] "GET /"'), '#.#.#.# - - [<ts>] "GET /"');
    assert.equal(normalizeLine('req 3f2b1c9a-1d2e-4f5a-8b9c-0123456789ab done'), 'req <uuid> done');
    assert.equal(normalizeLine('trace 0xdeadbeef01 span abcdef0123456789'), 'trace <hex> span <hex>');
    assert.equal(normalizeLine('  took 41ms on port 8080  '), 'took #ms on port #');
  });

  test('lines that differ only in variable parts normalize the same', () => {
    const a = '2026-12-20T10:00:01.000Z ERROR [api] connect ECONNREFUSED 10.0.0.5:5432 req=a1b2c3d4e5f6 id=17';
    const b = '2026-12-20T10:07:59.912Z ERROR [api] connect ECONNREFUSED 10.0.0.5:5432 req=ffee00112233 id=9001';
    assert.equal(normalizeLine(a), normalizeLine(b));
  });
});

describe('collapseRepeats', () => {
  test('groups anywhere in the list, keeps the first occurrence and counts the group', () => {
    const input = [
      view({ line: 1, timestamp: 't1', text: 'db down id=1' }),
      view({ line: 2, timestamp: 't2', text: 'other', level: 'WARN', isError: false }),
      view({ line: 3, timestamp: 't3', text: 'db down id=2' }),
      view({ line: 7, timestamp: 't7', text: 'db  down id=33' }),
    ];
    const copy = JSON.parse(JSON.stringify(input));
    const out = collapseRepeats(input);
    assert.deepEqual(input, copy, 'input is not changed');
    assert.equal(out.length, 2);
    assert.deepEqual(out[0], { ...input[0], repeats: { count: 3, lastLine: 7, lastTimestamp: 't7' } });
    assert.equal(out[0].text, 'db down id=1');
    assert.equal(out[0].line, 1);
    assert.equal(out[0].timestamp, 't1');
    assert.deepEqual(out[1], input[1]);
    assert.ok(!('repeats' in out[1]), 'a single entry has no repeats key');
  });

  test('lastTimestamp may be null', () => {
    const out = collapseRepeats([view({ line: 1, text: 'x 1' }), view({ line: 2, text: 'x 2', timestamp: null })]);
    assert.deepEqual(out[0].repeats, { count: 2, lastLine: 2, lastTimestamp: null });
  });

  test('different file, service, level or isError are not collapsed', () => {
    const out = collapseRepeats([
      view({ line: 1 }),
      view({ line: 2, file: 'db.log' }),
      view({ line: 3, service: 'db' }),
      view({ line: 4, service: null }),
      view({ line: 5, level: 'FATAL' }),
      view({ line: 6, isError: false }),
    ]);
    assert.equal(out.length, 6);
    for (const v of out) assert.ok(!('repeats' in v));
  });
});

// ---------- token comparison ----------

const REPEATS = 200;

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0');
}

function bundleFiles(): TriageFile[] {
  const lines: string[] = [
    '2026-12-20T09:59:00.000Z INFO [api] Starting orders-api v2.14.0',
    '2026-12-20T09:59:30.000Z INFO [api] deploy finished: config reloaded with DB_HOST=10.0.0.9',
    '2026-12-20T09:59:45.000Z WARN [api] slow request GET /v1/orders took 2200ms',
  ];
  for (let i = 0; i < REPEATS; i++) {
    // 10:00:00 onwards, one per second, each with its own millisecond part.
    const ts = `2026-12-20T10:${pad(Math.floor(i / 60))}:${pad(i % 60)}.${pad(i, 3)}Z`;
    lines.push(`${ts} ERROR [api] database connection failed: connect ECONNREFUSED 10.0.0.9:5432 request_id=req-${100000 + i * 7}`);
  }
  lines.push('2026-12-20T11:00:00.000Z INFO [api] GET /healthz 503 3ms');
  return [{ name: 'api.log', content: lines.join('\n') + '\n' }];
}

/** The stand-in model with a usage estimate of about 4 chars per token of the agent input. */
function standInWithTokens(): TriageModel {
  const inner = createStandInModel();
  return {
    name: 'stand-in-tokens',
    async complete(req: TriageModelRequest): Promise<TriageModelResponse> {
      const res = await inner.complete(req);
      return { ...res, usage: { inputTokens: Math.ceil(JSON.stringify(req.input ?? req).length / 4), outputTokens: 1 } };
    },
  };
}

function ranked(r: TriageResult): { category: string; service: string; title: string | null }[] {
  return r.diagnosis.map((d) => ({ category: d.category, service: d.service, title: d.fix ? d.fix.title : null }));
}

describe('collapsing repeated lines cuts tokens', () => {
  test('selectEntries collapses the repeated error into one entry unless collapse is false', async () => {
    // The bundle comes from triage's own parser; asserting inside the override would be
    // swallowed by the select_entries fallback, so the views are captured and checked after.
    let collapsed: EntryView[] = [];
    let full: EntryView[] = [];
    const result = await triageWithStandIn({ files: bundleFiles() }, {
      tools: {
        selectEntries: (b) => {
          collapsed = selectEntries(b);
          full = selectEntries(b, { collapse: false });
          return collapsed;
        },
      },
    });
    assert.ok(!result.guardrails?.fallbacks.some((f) => f.step === 'select_entries'));
    const rep = collapsed.filter((e) => e.repeats);
    assert.equal(rep.length, 1);
    assert.equal(rep[0].repeats?.count, REPEATS);
    const firstError = full.find((e) => e.isError);
    assert.ok(firstError);
    assert.equal(rep[0].line, firstError.line);
    assert.equal(rep[0].text, firstError.text);
    assert.equal(rep[0].repeats?.lastLine, 3 + REPEATS);
    assert.ok(full.length > collapsed.length);
    assert.ok(full.every((e) => !('repeats' in e)));
  });

  test('fewer input tokens with collapsing on, same ranked diagnosis', async () => {
    const files = bundleFiles();
    const a = await triageWithStandIn({ files }, { model: standInWithTokens(), now: () => 0 });
    const b = await triageWithStandIn({ files }, {
      model: standInWithTokens(),
      now: () => 0,
      tools: { selectEntries: (bundle) => selectEntries(bundle, { collapse: false }) },
    });
    assert.ok(a.stats.tokens && b.stats.tokens);
    assert.ok(a.stats.tokens.input > 0);
    assert.ok(a.stats.tokens.input < b.stats.tokens.input, `collapsed ${a.stats.tokens.input} < full ${b.stats.tokens.input}`);
    assert.ok(a.diagnosis.length > 0);
    assert.deepEqual(ranked(a)[0], ranked(b)[0]);
    assert.deepEqual(ranked(a), ranked(b));
    // Same trace shape: collapsing adds no events.
    assert.deepEqual(a.trace.map((e) => e.kind + ':' + e.name), b.trace.map((e) => e.kind + ':' + e.name));
  });
});

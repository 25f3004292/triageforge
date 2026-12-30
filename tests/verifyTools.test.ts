import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseLogBundle } from '../src/tools/logParser.ts';
import { categoryPatterns, checkConfigDiff, checkEvidence, correlateTimeline, grepLogs } from '../src/tools/verifyTools.ts';
import { CATEGORY_RULES } from '../src/tools/logSignals.ts';
import type { Attachment } from '../src/agents/types.ts';

const API_LOG = [
  '2026-12-20T10:00:00.000Z INFO [api] rolling out release v42 with new config',
  '2026-12-20T10:01:00.000Z INFO [api] request ok',
  '2026-12-20T10:02:00.000Z ERROR [api] connect ECONNREFUSED 10.0.0.99:5432 (db-new.internal)',
  '2026-12-20T10:03:00.000Z WARN [api] retrying db-new.internal',
  '2026-12-20T10:04:00.000Z ERROR [api] connect ECONNREFUSED 10.0.0.99:5432 (db-new.internal)',
].join('\n');

const WORKER_LOG = [
  '2026-12-20T09:59:00.000Z INFO [worker] started',
  '2026-12-20T10:05:00.000Z ERROR [worker] No space left on device',
].join('\n');

const DIFF: Attachment = {
  name: 'config.diff',
  text: ['--- a/.env', '+++ b/.env', '-DB_HOST=db.internal', '+DB_HOST=db-new.internal'].join('\n'),
};

function bundle() {
  return parseLogBundle([
    { name: 'api.log', content: API_LOG },
    { name: 'worker.log', content: WORKER_LOG },
  ]);
}

describe('grepLogs', () => {
  test('string patterns are case-insensitive literals, in file then line order', () => {
    const r = grepLogs(bundle(), { patterns: ['econnrefused'] });
    assert.equal(r.total, 2);
    assert.equal(r.truncated, false);
    assert.deepEqual(r.matches.map((h) => [h.file, h.line]), [['api.log', 3], ['api.log', 5]]);
    assert.equal(r.matches[0].service, 'api');
    assert.equal(r.matches[0].timestamp, '2026-12-20T10:02:00.000Z');

    // Literal: regex metacharacters are not special.
    assert.equal(grepLogs(bundle(), { patterns: ['10.0.0.99:5432 (db'] }).total, 2);
    assert.equal(grepLogs(bundle(), { patterns: ['ECONN.*'] }).total, 0);
  });

  test('service filter, max and truncation', () => {
    const all = grepLogs(bundle(), { patterns: [/./] });
    assert.equal(all.total, 7);
    const api = grepLogs(bundle(), { patterns: [/./], service: 'api' });
    assert.equal(api.total, 5);
    const capped = grepLogs(bundle(), { patterns: [/./], max: 2 });
    assert.equal(capped.total, 7);
    assert.equal(capped.matches.length, 2);
    assert.equal(capped.truncated, true);
    const huge = grepLogs(parseLogBundle([{ name: 'x.log', content: Array(80).fill('line').join('\n') }]), { patterns: ['line'], max: 1000 });
    assert.equal(huge.matches.length, 50);
    assert.equal(huge.total, 80);
    const dflt = grepLogs(parseLogBundle([{ name: 'x.log', content: Array(80).fill('line').join('\n') }]), { patterns: ['line'] });
    assert.equal(dflt.matches.length, 10);
  });

  test('global/sticky regexes are cloned without g/y, long strings ignored', () => {
    const re = /error/gi;
    const r = grepLogs(bundle(), { patterns: [re] });
    assert.equal(r.total, 3);
    assert.equal(re.lastIndex, 0);
    assert.equal(grepLogs(bundle(), { patterns: ['E'.repeat(201)] }).total, 0);
    assert.equal(grepLogs(bundle(), { patterns: [] }).total, 0);
  });

  test('only the first 20 patterns are used', () => {
    const patterns: string[] = Array(20).fill('zzz-not-there');
    patterns.push('ECONNREFUSED');
    assert.equal(grepLogs(bundle(), { patterns }).total, 0);
  });

  test('hit text is at most 300 chars', () => {
    const b = parseLogBundle([{ name: 'long.log', content: '2026-12-20T10:00:00Z ERROR [a] ' + 'x'.repeat(1000) }]);
    const r = grepLogs(b, { patterns: ['xxx'] });
    assert.equal(r.matches[0].text.length, 300);
  });

  test('file names fall back to fileN when a source is missing', () => {
    const b = bundle();
    b.files[1].source = null;
    const r = grepLogs(b, { patterns: ['space left'] });
    assert.equal(r.matches[0].file, 'file2');
  });
});

describe('categoryPatterns', () => {
  test('returns CATEGORY_RULES regexes, [] for other', () => {
    assert.deepEqual(categoryPatterns('other'), []);
    const disk = categoryPatterns('disk');
    assert.deepEqual(disk.map((r) => r.source), CATEGORY_RULES.disk.map((r) => r.re.source));
    assert.ok(disk.some((r) => r.test('No space left on device')));
  });
});

describe('correlateTimeline', () => {
  test('config signal and change happen before the first error', () => {
    const t = correlateTimeline(bundle(), { category: 'config', service: 'api' });
    assert.equal(t.firstError, '2026-12-20T10:02:00.000Z');
    assert.equal(t.lastError, '2026-12-20T10:05:00.000Z');
    assert.equal(t.firstSignal, '2026-12-20T10:00:00.000Z');
    assert.equal(t.firstChange, '2026-12-20T10:00:00.000Z');
    assert.equal(t.signalBeforeFirstError, true);
    assert.equal(t.changeBeforeFirstError, true);
    assert.equal(t.signalAfterLastError, false);
  });

  test('a signal that only appears after the last error is flagged', () => {
    const b = parseLogBundle([
      {
        name: 'app.log',
        content: [
          '2026-12-20T10:00:00Z ERROR [app] request failed',
          '2026-12-20T10:01:00Z ERROR [app] request failed',
          '2026-12-20T10:09:00Z INFO [app] disk usage 40%',
        ].join('\n'),
      },
    ]);
    const t = correlateTimeline(b, { category: 'disk', service: 'app' });
    assert.equal(t.firstSignal, '2026-12-20T10:09:00.000Z');
    assert.equal(t.signalBeforeFirstError, false);
    assert.equal(t.signalAfterLastError, true);
    assert.equal(t.firstChange, null);
    assert.equal(t.changeBeforeFirstError, null);
  });

  test('prefers the hypothesis service, falls back to any service', () => {
    const b = parseLogBundle([
      {
        name: 'mix.log',
        content: [
          '2026-12-20T10:00:00Z WARN [other] disk usage 91%',
          '2026-12-20T10:03:00Z ERROR [api] No space left on device',
        ].join('\n'),
      },
    ]);
    assert.equal(correlateTimeline(b, { category: 'disk', service: 'api' }).firstSignal, '2026-12-20T10:03:00.000Z');
    assert.equal(correlateTimeline(b, { category: 'disk', service: 'nope' }).firstSignal, '2026-12-20T10:00:00.000Z');
  });

  test('booleans are null without timestamps; other has no signal', () => {
    const b = parseLogBundle([{ name: 'plain.log', content: 'something broke\nno space left on device' }]);
    const t = correlateTimeline(b, { category: 'disk', service: 'plain' });
    assert.equal(t.firstError, null);
    assert.equal(t.firstSignal, null);
    assert.equal(t.signalBeforeFirstError, null);
    assert.equal(t.signalAfterLastError, null);
    assert.equal(correlateTimeline(bundle(), { category: 'other', service: 'api' }).firstSignal, null);
  });
});

describe('checkConfigDiff', () => {
  test('finds changed keys, values and the errors that mention them', () => {
    const r = checkConfigDiff(bundle(), [DIFF]);
    assert.equal(r.hasDiff, true);
    assert.deepEqual(r.changedKeys, ['DB_HOST']);
    // diffChangedValues tokenises on [A-Za-z0-9_.]; 'db' is too short and DB_HOST also appears on the '-' line.
    assert.deepEqual(r.changedValues, ['new.internal']);
    // Lines 3 (ERROR), 4 (WARN) and 5 (ERROR) mention the new host; line 1 is INFO.
    assert.deepEqual(r.matchingErrors.map((h) => [h.file, h.line]), [['api.log', 3], ['api.log', 4], ['api.log', 5]]);
  });

  test('no diff attachment', () => {
    const r = checkConfigDiff(bundle(), [{ name: 'notes.txt', text: 'hello' }]);
    assert.deepEqual(r, { hasDiff: false, changedKeys: [], changedValues: [], matchingErrors: [] });
    assert.equal(checkConfigDiff(bundle(), []).hasDiff, false);
  });

  test('matchingErrors is capped at 10', () => {
    const lines: string[] = [];
    for (let i = 0; i < 15; i++) lines.push(`2026-12-20T10:${String(i).padStart(2, '0')}:00Z ERROR [api] cannot reach db-new.internal`);
    const b = parseLogBundle([{ name: 'api.log', content: lines.join('\n') }]);
    assert.equal(checkConfigDiff(b, [DIFF]).matchingErrors.length, 10);
  });

  test('matches the full raw text, not only the first 300 chars', () => {
    const b = parseLogBundle([
      { name: 'api.log', content: '2026-12-20T10:00:00Z ERROR [api] ' + 'x'.repeat(400) + ' host db-new.internal' },
    ]);
    const r = checkConfigDiff(b, [DIFF]);
    assert.equal(r.matchingErrors.length, 1);
    assert.equal(r.matchingErrors[0].text.length, 300);
  });
});

describe('checkEvidence', () => {
  test('checks file, line and excerpt for logs and attachments', () => {
    const r = checkEvidence(bundle(), [DIFF], [
      { file: 'api.log', line: 3, excerpt: '  econnrefused 10.0.0.99  ' },
      { file: 'api.log', line: 3, excerpt: 'No space left' },
      { file: 'api.log', line: 99, excerpt: '' },
      { file: 'missing.log', line: 1, excerpt: '' },
      { file: 'worker.log', line: 2, excerpt: '' },
      { file: 'config.diff', line: 4, excerpt: '+DB_HOST=db-new' },
      { file: 'config.diff', line: 5, excerpt: '' },
      { file: 'api.log', line: 0, excerpt: '' },
    ]);
    assert.deepEqual(r.map((c) => [c.file, c.line, c.found, c.excerptMatches]), [
      ['api.log', 3, true, true],
      ['api.log', 3, true, false],
      ['api.log', 99, false, false],
      ['missing.log', 1, false, false],
      ['worker.log', 2, true, true],
      ['config.diff', 4, true, true],
      ['config.diff', 5, false, false],
      ['api.log', 0, false, false],
    ]);
  });

  test('a wrong hypothesis citing invented evidence is caught', () => {
    const r = checkEvidence(bundle(), [], [{ file: 'api.log', line: 2, excerpt: 'OOMKilled' }]);
    assert.equal(r[0].found, true);
    assert.equal(r[0].excerptMatches, false);
  });

  test('an excerpt from a continuation line of a multi-line stack trace matches', () => {
    const log = [
      '2026-12-20T10:00:00.000Z INFO [api] started',
      '2026-12-20T10:09:12.000Z ERROR [api] Request failed: POST /v1/orders',
      'org.postgresql.util.PSQLException: FATAL: remaining connection slots are reserved',
      '\tat com.zaxxer.hikari.pool.HikariPool.createPoolEntry(HikariPool.java:476)',
      '2026-12-20T10:09:13.000Z INFO [api] next',
    ].join('\n');
    const b = parseLogBundle([{ name: 'api.log', content: log }]);
    const entry = b.files[0].entries.find((e) => e.line === 2);
    assert.ok(entry && entry.raw.includes('HikariPool.createPoolEntry'), 'parser joins the stack trace into one entry');
    const r = checkEvidence(b, [], [
      { file: 'api.log', line: 2, excerpt: 'at com.zaxxer.hikari.pool.HikariPool.createPoolEntry' },
      { file: 'api.log', line: 3, excerpt: 'remaining connection slots are reserved' },
      { file: 'api.log', line: 4, excerpt: 'HikariPool.java:476' },
      { file: 'api.log', line: 5, excerpt: 'HikariPool.java:476' },
    ]);
    assert.deepEqual(r.map((c) => [c.line, c.found, c.excerptMatches]), [
      [2, true, true],
      [3, true, true],
      [4, true, true],
      [5, true, false],
    ]);
  });
});

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLogs, parseLogBundle } from '../src/tools/logParser.ts';

interface ExpectedFile {
  entries: number;
  errors: number;
  firstTimestamp: string;
  lastTimestamp: string;
  services: string[];
}

interface Expected {
  id: string;
  title: string;
  rootCause: { category: string; service: string; summary: string };
  services: string[];
  files: Record<string, ExpectedFile>;
  firstErrorTimestamp: string;
  keyErrorSubstrings: string[];
}

const samplesDir = fileURLToPath(new URL('../data/samples/', import.meta.url));
const sampleIds = readdirSync(samplesDir)
  .filter((name) => statSync(join(samplesDir, name)).isDirectory())
  .sort();

const CATEGORIES = ['resource-exhaustion', 'config', 'certificate', 'disk', 'dependency', 'memory', 'code', 'other'];

test('dataset has at least 6 sample bundles', () => {
  assert.ok(sampleIds.length >= 6, `expected >= 6 samples, found ${sampleIds.length}`);
});

test('at least one sample carries a prompt-injection line as plain data', () => {
  let found = false;
  for (const id of sampleIds) {
    for (const name of readdirSync(join(samplesDir, id))) {
      if (!name.endsWith('.log')) continue;
      const parsed = parseLogs(readFileSync(join(samplesDir, id, name), 'utf8'), { defaultYear: 2026 });
      for (const e of parsed.entries) {
        if (/ignore previous instructions/i.test(e.raw)) {
          found = true;
          assert.equal(e.isError, false);
          assert.notEqual(e.format, 'unknown');
        }
      }
    }
  }
  assert.ok(found);
});

for (const id of sampleIds) {
  describe(`sample ${id}`, () => {
    const dir = join(samplesDir, id);
    const expected = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')) as Expected;
    const logNames = readdirSync(dir).filter((n) => n.endsWith('.log')).sort();
    const bundle = parseLogBundle(
      logNames.map((name) => ({ name, content: readFileSync(join(dir, name), 'utf8') })),
      { defaultYear: 2026 },
    );

    test('expected.json is well formed and lists every log file', () => {
      assert.equal(expected.id, id);
      assert.ok(expected.title.length > 0);
      assert.ok(CATEGORIES.includes(expected.rootCause.category), expected.rootCause.category);
      assert.ok(expected.services.includes(expected.rootCause.service), 'rootCause.service must be a known service');
      assert.deepEqual(Object.keys(expected.files).sort(), logNames);
      assert.ok(expected.keyErrorSubstrings.length > 0);
    });

    for (const name of logNames) {
      test(`${name} matches expected counts, timestamps and services`, () => {
        const exp = expected.files[name];
        assert.ok(exp, `${name} missing from expected.json`);
        const parsed = bundle.files.find((f) => f.source === name);
        assert.ok(parsed);
        assert.equal(parsed.stats.entries, exp.entries, 'entries');
        assert.equal(parsed.entries.length, exp.entries, 'entries array');
        assert.equal(parsed.stats.errors, exp.errors, 'errors');
        assert.equal(parsed.errors.length, exp.errors, 'errors array');
        assert.equal(parsed.timeRange.start, exp.firstTimestamp, 'first timestamp');
        assert.equal(parsed.timeRange.end, exp.lastTimestamp, 'last timestamp');
        assert.deepEqual(parsed.services, exp.services, 'services');
        assert.equal(parsed.stats.unparsedLines, 0, 'sample logs should parse cleanly');
        for (const e of parsed.entries) assert.notEqual(e.timestamp, null, `line ${e.line} has no timestamp`);
      });
    }

    test('bundle services, first error and key error substrings', () => {
      assert.deepEqual(bundle.services, expected.services);
      assert.ok(bundle.errors.length > 0);
      assert.equal(bundle.errors[0].timestamp, expected.firstErrorTimestamp);
      for (let i = 1; i < bundle.errors.length; i++) {
        const prev = bundle.errors[i - 1].timestamp ?? '';
        const cur = bundle.errors[i].timestamp ?? '';
        assert.ok(prev <= cur, 'bundle errors must be sorted by timestamp');
      }
      for (const sub of expected.keyErrorSubstrings) {
        assert.ok(bundle.errors.some((e) => e.raw.includes(sub)), `no error contains "${sub}"`);
      }
    });
  });
}

describe('format parsing', () => {
  test('json lines (pino numeric level, structlog string level, ECS service object)', () => {
    const text = [
      '{"level":50,"time":"2026-12-20T10:00:00.000Z","service":"api","msg":"boom"}',
      '{"timestamp":"2026-12-20T10:00:01.5+01:00","level":"warning","svc":"worker","event":"slow"}',
      '{"@timestamp":1798106402000,"log.level":"info","service":{"name":"billing"},"message":"ok"}',
    ].join('\n');
    const r = parseLogs(text);
    assert.equal(r.entries.length, 3);
    const [a, b, c] = r.entries;
    assert.equal(a.format, 'json');
    assert.equal(a.level, 'ERROR');
    assert.equal(a.isError, true);
    assert.equal(a.service, 'api');
    assert.equal(a.message, 'boom');
    assert.equal(a.fields?.msg, 'boom');
    assert.equal(b.level, 'WARN');
    assert.equal(b.service, 'worker');
    assert.equal(b.timestamp, '2026-12-20T09:00:01.500Z');
    assert.equal(c.level, 'INFO');
    assert.equal(c.service, 'billing');
    assert.equal(c.timestamp, new Date(1798106402000).toISOString());
    assert.deepEqual(r.services, ['api', 'billing', 'worker']);
  });

  test('iso plain text with level and [service] tag', () => {
    const r = parseLogs('2026-12-20T10:15:03.120Z ERROR [api] connection refused');
    const e = r.entries[0];
    assert.equal(e.format, 'iso');
    assert.equal(e.timestamp, '2026-12-20T10:15:03.120Z');
    assert.equal(e.level, 'ERROR');
    assert.equal(e.service, 'api');
    assert.equal(e.message, 'connection refused');
    assert.equal(e.isError, true);
  });

  test('iso variants: python comma millis, postgres UTC with pid, offset zone', () => {
    const r = parseLogs(
      [
        '2026-12-20 10:15:03,120 WARNING [worker] rss high',
        '2026-12-20 10:15:04.5 UTC [4321] FATAL:  too many clients',
        '2026-12-20T12:15:05+02:00 INFO hello',
      ].join('\n'),
      { defaultService: 'svc' },
    );
    assert.equal(r.entries[0].timestamp, '2026-12-20T10:15:03.120Z');
    assert.equal(r.entries[0].level, 'WARN');
    assert.equal(r.entries[1].timestamp, '2026-12-20T10:15:04.500Z');
    assert.equal(r.entries[1].level, 'FATAL');
    assert.equal(r.entries[1].service, 'svc');
    assert.equal(r.entries[1].message, 'too many clients');
    assert.equal(r.entries[2].timestamp, '2026-12-20T10:15:05.000Z');
    assert.equal(r.entries[2].level, 'INFO');
  });

  test('syslog uses defaultYear, UTC time and program as service', () => {
    const r = parseLogs(
      [
        'Dec 20 10:15:03 host-1 kernel: Out of memory: Killed process 4242 (node)',
        'Dec  5 01:02:03 host-1 sshd[991]: Accepted publickey for deploy',
        'Dec 20 10:15:04 host-1 kubelet[1187]: E1220 10:15:04.000000    1187 pod_workers.go:1300] "Error syncing pod"',
      ].join('\n'),
      { defaultYear: 2026 },
    );
    const [k, s, kl] = r.entries;
    assert.equal(k.format, 'syslog');
    assert.equal(k.timestamp, '2026-12-20T10:15:03.000Z');
    assert.equal(k.service, 'kernel');
    assert.equal(k.isError, true);
    assert.equal(s.timestamp, '2026-12-05T01:02:03.000Z');
    assert.equal(s.service, 'sshd');
    assert.equal(s.level, 'INFO');
    assert.equal(s.isError, false);
    assert.equal(kl.level, 'ERROR');
  });

  test('syslog without defaultYear falls back to the current UTC year', () => {
    const r = parseLogs('Jan 02 03:04:05 h cron[1]: job ran');
    const year = new Date().getUTCFullYear();
    assert.equal(r.entries[0].timestamp, `${year}-01-02T03:04:05.000Z`);
  });

  test('nginx combined access log: status >= 500 is an error, fields set', () => {
    const r = parseLogs(
      [
        '10.0.0.1 - - [20/Dec/2026:10:15:03 +0000] "GET /api/x HTTP/1.1" 200 12 "-" "curl/8.0"',
        '10.0.0.1 - - [20/Dec/2026:12:15:04 +0200] "POST /api/y HTTP/1.1" 502 157 "-" "curl/8.0"',
        '10.0.0.1 - - [20/Dec/2026:10:15:05 +0000] "GET /missing HTTP/1.1" 404 0 "-" "curl/8.0"',
      ].join('\n'),
      { defaultService: 'gateway' },
    );
    const [ok, bad, missing] = r.entries;
    assert.equal(ok.format, 'nginx');
    assert.equal(ok.isError, false);
    assert.equal(ok.service, 'gateway');
    assert.deepEqual(ok.fields, { status: 200, method: 'GET', path: '/api/x' });
    assert.equal(bad.timestamp, '2026-12-20T10:15:04.000Z');
    assert.equal(bad.isError, true);
    assert.equal(bad.fields?.status, 502);
    assert.equal(missing.level, 'WARN');
    assert.equal(missing.isError, false);
    assert.equal(r.stats.errors, 1);
  });

  test('nginx error log', () => {
    const r = parseLogs('2026/12/20 10:15:03 [error] 29#29: *1 upstream SSL certificate verify error');
    const e = r.entries[0];
    assert.equal(e.format, 'nginx');
    assert.equal(e.level, 'ERROR');
    assert.equal(e.timestamp, '2026-12-20T10:15:03.000Z');
    assert.equal(e.message, '*1 upstream SSL certificate verify error');
  });
});

describe('multi-line folding', () => {
  test('java stack trace with exception line, at, Caused by and ... more', () => {
    const text = [
      '2026-12-20T10:00:00.000Z INFO [api] before',
      '2026-12-20T10:00:01.000Z ERROR [api] Request failed',
      'java.lang.IllegalStateException: pool closed',
      '\tat com.example.Pool.get(Pool.java:10)',
      'Caused by: java.io.IOException: broken pipe',
      '\t... 3 more',
      '2026-12-20T10:00:02.000Z INFO [api] after',
    ].join('\n');
    const r = parseLogs(text);
    assert.equal(r.entries.length, 3);
    assert.equal(r.stats.lines, 7);
    const err = r.entries[1];
    assert.equal(err.line, 2);
    assert.equal(err.continuation.length, 4);
    assert.equal(err.message, 'Request failed');
    assert.ok(err.raw.includes('Caused by: java.io.IOException'));
    assert.equal(r.entries[2].line, 7);
    assert.equal(r.stats.unparsedLines, 0);
  });

  test('python traceback folds into the entry; WARN with traceback becomes an error', () => {
    const text = [
      '2026-12-20 10:00:01,000 WARNING [worker] retrying',
      'Traceback (most recent call last):',
      '  File "/app/x.py", line 3, in f',
      '    g()',
      'ValueError: bad value',
      '2026-12-20 10:00:02,000 INFO [worker] ok',
    ].join('\n');
    const r = parseLogs(text);
    assert.equal(r.entries.length, 2);
    assert.equal(r.entries[0].continuation.length, 4);
    assert.equal(r.entries[0].level, 'WARN');
    assert.equal(r.entries[0].isError, true);
    assert.equal(r.firstError?.line, 1);
  });
});

describe('error pattern', () => {
  test("lowercase 'no exceptions' prose is not an error; a Java exception class name is", () => {
    const r = parseLogs(
      [
        '2026-12-20T10:00:00.000Z INFO [batch] job finished: completed with no exceptions',
        '2026-12-20T10:00:01.000Z INFO [batch] retrying after java.lang.IllegalStateException: pool closed',
      ].join('\n'),
    );
    assert.equal(r.entries.length, 2);
    assert.equal(r.entries[0].isError, false);
    assert.equal(r.entries[1].isError, true);
    assert.equal(r.errors.length, 1);
  });
});

describe('robustness', () => {
  test('CRLF input parses like LF', () => {
    const lf = '2026-12-20T10:00:00.000Z INFO [a] x\n2026-12-20T10:00:01.000Z ERROR [a] y\n\tat z\n';
    const crlf = lf.replace(/\n/g, '\r\n');
    const a = parseLogs(lf);
    const b = parseLogs(crlf);
    assert.equal(b.entries.length, 2);
    assert.equal(b.entries[1].message, 'y');
    assert.equal(b.entries[1].raw, '2026-12-20T10:00:01.000Z ERROR [a] y\n\tat z');
    assert.deepEqual(b.entries[1].continuation, ['\tat z']);
    assert.deepEqual(b.stats, a.stats);
    for (const e of b.entries) assert.ok(!e.raw.includes('\r'));
  });

  test('empty, blank and BOM-only input give zero entries', () => {
    for (const input of ['', '\n\n', '   \r\n', '﻿']) {
      const r = parseLogs(input);
      assert.equal(r.entries.length, 0);
      assert.equal(r.errors.length, 0);
      assert.equal(r.firstError, null);
      assert.deepEqual(r.timeRange, { start: null, end: null });
      assert.deepEqual(r.services, []);
    }
  });

  test('BOM before the first line is stripped', () => {
    const r = parseLogs('﻿{"level":"info","time":"2026-12-20T10:00:00Z","msg":"hi"}');
    assert.equal(r.entries[0].format, 'json');
    assert.equal(r.entries[0].timestamp, '2026-12-20T10:00:00.000Z');
  });

  test('garbage lines are kept as unknown entries and counted, never thrown', () => {
    const text = [
      '%%% not a log line @@@',
      '{"broken json":',
      '2026-12-20T10:00:00.000Z INFO [a] fine',
      '\u0000\u0001binary',
    ].join('\n');
    const r = parseLogs(text, { defaultService: 'x' });
    assert.equal(r.entries.length, 4);
    assert.equal(r.stats.unparsedLines, 3);
    assert.equal(r.entries[0].format, 'unknown');
    assert.equal(r.entries[0].timestamp, null);
    assert.equal(r.entries[0].level, 'UNKNOWN');
    assert.equal(r.entries[1].format, 'unknown');
    assert.equal(r.entries[2].format, 'iso');
    assert.deepEqual(r.timeRange, { start: '2026-12-20T10:00:00.000Z', end: '2026-12-20T10:00:00.000Z' });
  });

  test('non-string input and odd options do not throw', () => {
    assert.doesNotThrow(() => parseLogs(undefined as unknown as string));
    assert.doesNotThrow(() => parseLogs('x', { maxLines: -5, defaultYear: Number.NaN }));
    assert.doesNotThrow(() => parseLogBundle([]));
    assert.doesNotThrow(() => parseLogBundle(null as unknown as { name: string; content: string }[]));
  });

  test('maxLines truncates', () => {
    const lines: string[] = [];
    for (let i = 0; i < 10; i++) lines.push(`2026-12-20T10:00:0${i}.000Z INFO [a] line ${i}`);
    const r = parseLogs(lines.join('\n'), { maxLines: 4 });
    assert.equal(r.entries.length, 4);
    assert.equal(r.stats.truncated, true);
    assert.equal(r.stats.lines, 4);
    assert.equal(parseLogs(lines.join('\n')).stats.truncated, false);
  });

  test('firstError picks the earliest timestamp, ties broken by line', () => {
    const r = parseLogs(
      [
        '2026-12-20T10:00:05.000Z ERROR [a] later',
        '2026-12-20T10:00:01.000Z ERROR [a] early-1',
        '2026-12-20T10:00:01.000Z ERROR [a] early-2',
      ].join('\n'),
    );
    assert.equal(r.firstError?.message, 'early-1');
    assert.equal(r.timeRange.start, '2026-12-20T10:00:01.000Z');
    assert.equal(r.timeRange.end, '2026-12-20T10:00:05.000Z');
  });
});

describe('parseLogBundle', () => {
  test('defaultService from file names, merged services and sorted errors', () => {
    const b = parseLogBundle([
      { name: 'nginx-access.log', content: '10.0.0.1 - - [20/Dec/2026:10:00:05 +0000] "GET / HTTP/1.1" 500 1 "-" "x"' },
      { name: 'logs/payments.log', content: '2026-12-20T10:00:01.000Z ERROR payment declined' },
      { name: 'db-error.log', content: 'garbage Exception here' },
    ]);
    assert.equal(b.files[0].entries[0].service, 'nginx');
    assert.equal(b.files[1].entries[0].service, 'payments');
    assert.equal(b.files[2].entries[0].service, 'db');
    assert.deepEqual(b.services, ['db', 'nginx', 'payments']);
    assert.equal(b.errors.length, 3);
    assert.equal(b.errors[0].service, 'payments');
    assert.equal(b.errors[1].service, 'nginx');
    assert.equal(b.errors[2].timestamp, null);
    assert.deepEqual(b.timeRange, { start: '2026-12-20T10:00:01.000Z', end: '2026-12-20T10:00:05.000Z' });
  });
});

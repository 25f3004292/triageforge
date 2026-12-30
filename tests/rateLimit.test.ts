// Daily limits: DailyLimiter unit tests, POST /api/triage 429s on a local server
// (stand-in model, 127.0.0.1:0) and loadConfig parsing of the three env vars.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DailyLimiter, secondsToUtcMidnight } from '../src/guardrails/rateLimit.ts';
import { createServer } from '../src/server.ts';
import type { ServerOptions } from '../src/server.ts';
import { loadConfig } from '../src/config.ts';
import { createStandInModel } from './support/standInModel.ts';

const T0 = Date.UTC(2026, 11, 23, 23, 59, 0); // 60 s before midnight UTC

function clock(start = T0): { now: () => number; set: (ms: number) => void } {
  let t = start;
  return { now: () => t, set: (ms) => (t = ms) };
}

describe('DailyLimiter', () => {
  test('per-visitor limit refuses the third run of one visitor only', () => {
    const lim = new DailyLimiter({ perVisitor: 2, total: 0 }, clock().now);
    assert.deepEqual(lim.take('a'), { ok: true });
    assert.deepEqual(lim.take('a'), { ok: true });
    assert.deepEqual(lim.take('a'), { ok: false, scope: 'visitor', limit: 2, retryAfterSec: 60 });
    assert.deepEqual(lim.take('b'), { ok: true });
  });

  test('total limit refuses every visitor once reached and reports scope total', () => {
    const lim = new DailyLimiter({ perVisitor: 5, total: 2 }, clock().now);
    assert.equal(lim.take('a').ok, true);
    assert.equal(lim.take('b').ok, true);
    const d = lim.take('c');
    assert.equal(d.ok, false);
    if (!d.ok) {
      assert.equal(d.scope, 'total');
      assert.equal(d.limit, 2);
    }
  });

  test('total wins over visitor when both are reached', () => {
    const lim = new DailyLimiter({ perVisitor: 1, total: 1 }, clock().now);
    assert.equal(lim.take('a').ok, true);
    const d = lim.take('a');
    assert.equal(d.ok === false && d.scope, 'total');
  });

  test('refusals are not counted', () => {
    const lim = new DailyLimiter({ perVisitor: 1, total: 3 }, clock().now);
    assert.equal(lim.take('a').ok, true);
    for (let i = 0; i < 5; i++) assert.equal(lim.take('a').ok, false);
    assert.deepEqual(lim.usage('a'), { visitor: 1, total: 1, day: '2026-12-23' });
    assert.equal(lim.take('b').ok, true);
    assert.equal(lim.take('c').ok, true);
    assert.equal(lim.take('d').ok, false);
  });

  test('0 means no limit', () => {
    const lim = new DailyLimiter({ perVisitor: 0, total: 0 }, clock().now);
    for (let i = 0; i < 500; i++) assert.equal(lim.take('a').ok, true);
    assert.equal(lim.usage('a').total, 500);
  });

  test('counters reset at 00:00 UTC', () => {
    const c = clock();
    const lim = new DailyLimiter({ perVisitor: 1, total: 2 }, c.now);
    assert.equal(lim.take('a').ok, true);
    assert.equal(lim.take('b').ok, true);
    assert.equal(lim.take('a').ok, false);
    c.set(T0 + 59_999); // 23:59:59.999, same day
    assert.equal(lim.take('c').ok, false);
    c.set(Date.UTC(2026, 11, 24, 0, 0, 0)); // midnight
    assert.deepEqual(lim.usage('a'), { visitor: 0, total: 0, day: '2026-12-24' });
    assert.equal(lim.take('a').ok, true);
    assert.equal(lim.take('a').ok, false);
  });

  test('retryAfterSec is the seconds until the next UTC midnight, at least 1', () => {
    assert.equal(secondsToUtcMidnight(Date.UTC(2026, 11, 23, 0, 0, 0)), 86_400);
    assert.equal(secondsToUtcMidnight(Date.UTC(2026, 11, 23, 12, 0, 0)), 43_200);
    assert.equal(secondsToUtcMidnight(Date.UTC(2026, 11, 23, 23, 59, 59, 999)), 1);
    const c = clock(Date.UTC(2026, 11, 23, 22, 30, 0));
    const lim = new DailyLimiter({ perVisitor: 1, total: 0 }, c.now);
    lim.take('a');
    const d = lim.take('a');
    assert.equal(d.ok === false && d.retryAfterSec, 5400);
  });
});

const BODY = JSON.stringify({ files: [{ name: 'app.log', content: '2026-12-22T10:00:00Z ERROR [app] boom\n' }] });

let server: Server | null = null;

async function start(options: ServerOptions): Promise<string> {
  const s = createServer(options);
  server = s;
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

async function stop(): Promise<void> {
  const s = server;
  server = null;
  if (!s) return;
  s.closeAllConnections();
  await new Promise<void>((resolve) => s.close(() => resolve()));
}

function live(options: ServerOptions): ServerOptions {
  return { model: createStandInModel(), modelId: 'stand-in-live', ...options };
}

async function post(base: string, xff?: string, body = BODY): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (xff !== undefined) headers['X-Forwarded-For'] = xff;
  const res = await fetch(base + '/api/triage', { method: 'POST', headers, body });
  return res;
}

async function status(res: Response): Promise<number> {
  await res.arrayBuffer();
  return res.status;
}

describe('POST /api/triage daily limits', () => {
  afterEach(stop);

  test('per visitor: the third run of A gets 429 with Retry-After, B still gets 200', async () => {
    const c = clock(Date.UTC(2026, 11, 23, 12, 0, 0));
    const base = await start(live({ limits: { perVisitor: 2, total: 0 }, trustProxy: true, now: c.now }));
    assert.equal(await status(await post(base, '203.0.113.5')), 200);
    // A fake first entry added by the client does not change the visitor (hop 1 = rightmost).
    assert.equal(await status(await post(base, ' 6.6.6.6 , 203.0.113.5 ')), 200);
    const res = await post(base, '9.9.9.9, 203.0.113.5');
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '43200');
    assert.deepEqual(await res.json(), {
      error: 'Daily limit reached: 2 runs per visitor per day. Try again after 00:00 UTC.',
      limit: { scope: 'visitor', limit: 2, retryAfterSec: 43200 },
    });
    assert.equal(await status(await post(base, '198.51.100.7')), 200);
    // After midnight UTC A may run again.
    c.set(Date.UTC(2026, 11, 24, 0, 0, 1));
    assert.equal(await status(await post(base, '203.0.113.5')), 200);
  });

  test('total: the third run from any visitor gets 429 with scope total', async () => {
    const base = await start(live({ limits: { perVisitor: 0, total: 2 }, trustProxy: true }));
    assert.equal(await status(await post(base, 'a')), 200);
    assert.equal(await status(await post(base, 'b')), 200);
    const res = await post(base, 'c');
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get('retry-after')) >= 1);
    const body = await res.json();
    assert.equal(body.limit.scope, 'total');
    assert.equal(body.limit.limit, 2);
    assert.equal(
      body.error,
      'Daily limit reached: this server allows 2 runs per day in total. Try again after 00:00 UTC.',
    );
  });

  test('without trustProxy different X-Forwarded-For values share one counter', async () => {
    const base = await start(live({ limits: { perVisitor: 2, total: 0 } }));
    assert.equal(await status(await post(base, '1.1.1.1')), 200);
    assert.equal(await status(await post(base, '2.2.2.2')), 200);
    const res = await post(base, '3.3.3.3');
    assert.equal(res.status, 429);
    assert.equal((await res.json()).limit.scope, 'visitor');
  });

  test('trustProxy 1: the rightmost entry is the visitor, client-supplied entries are ignored', async () => {
    const base = await start(live({ limits: { perVisitor: 1, total: 0 }, trustProxy: 1 }));
    assert.equal(await status(await post(base, '203.0.113.5')), 200);
    for (const forged of ['1.1.1.1, 203.0.113.5', '2.2.2.2,,203.0.113.5', ' , 3.3.3.3 , 203.0.113.5']) {
      assert.equal(await status(await post(base, forged)), 429, forged);
    }
    assert.equal(await status(await post(base, '203.0.113.5, 198.51.100.7')), 200);
  });

  test('trustProxy 2: the second entry from the right is the visitor', async () => {
    const base = await start(live({ limits: { perVisitor: 1, total: 0 }, trustProxy: 2 }));
    assert.equal(await status(await post(base, '203.0.113.5, 10.0.0.1')), 200);
    // Same visitor behind a different last proxy, and with a forged entry in front.
    assert.equal(await status(await post(base, '203.0.113.5, 10.0.0.2')), 429);
    assert.equal(await status(await post(base, '6.6.6.6, 203.0.113.5, 10.0.0.3')), 429);
    // A different second-from-right entry is a different visitor.
    assert.equal(await status(await post(base, '203.0.113.5, 198.51.100.7, 10.0.0.1')), 200);
  });

  test('fewer entries than hops: the leftmost entry is the visitor', async () => {
    const base = await start(live({ limits: { perVisitor: 1, total: 0 }, trustProxy: 3 }));
    assert.equal(await status(await post(base, '203.0.113.5, 10.0.0.1')), 200);
    assert.equal(await status(await post(base, ' 203.0.113.5 ')), 429);
    assert.equal(await status(await post(base, '198.51.100.7')), 200);
  });

  test('trustProxy 0 ignores X-Forwarded-For', async () => {
    const base = await start(live({ limits: { perVisitor: 1, total: 0 }, trustProxy: 0 }));
    assert.equal(await status(await post(base, '1.1.1.1')), 200);
    assert.equal(await status(await post(base, '2.2.2.2')), 429);
  });

  test('with trustProxy an empty X-Forwarded-For falls back to the remote address', async () => {
    const base = await start(live({ limits: { perVisitor: 1, total: 0 }, trustProxy: true }));
    assert.equal(await status(await post(base, ' ')), 200);
    assert.equal(await status(await post(base)), 429);
  });

  test('400 and 413 bodies are not counted', async () => {
    const base = await start(live({ limits: { perVisitor: 1, total: 1 }, maxBodyBytes: 500 }));
    for (let i = 0; i < 3; i++) {
      assert.equal(await status(await post(base, undefined, '{not json')), 400);
      assert.equal(await status(await post(base, undefined, JSON.stringify({ files: [] }))), 400);
    }
    const big = JSON.stringify({ files: [{ name: 'a.log', content: 'x'.repeat(1000) }] });
    assert.equal(await status(await post(base, undefined, big)), 413);
    assert.equal(await status(await post(base)), 200);
    assert.equal(await status(await post(base)), 429);
  });

  test('setup-mode 503s are not counted and /health reports the limits', async () => {
    const base = await start({ limits: { perVisitor: 1, total: 1 } });
    for (let i = 0; i < 3; i++) assert.equal(await status(await post(base)), 503);
    const health = await (await fetch(base + '/health')).json();
    assert.equal(health.mode, 'setup');
    assert.deepEqual(health.limits, { perVisitor: 1, total: 1 });
    const api = await (await fetch(base + '/api')).json();
    assert.deepEqual(api.limits, { perVisitor: 1, total: 1 });
  });

  test('/health and /api in live mode show limits; without limits they are 0 and nothing is limited', async () => {
    let base = await start(live({ limits: { perVisitor: 10, total: 100 } }));
    assert.deepEqual((await (await fetch(base + '/health')).json()).limits, { perVisitor: 10, total: 100 });
    assert.deepEqual((await (await fetch(base + '/api')).json()).limits, { perVisitor: 10, total: 100 });
    await stop();
    base = await start(live({}));
    assert.deepEqual((await (await fetch(base + '/health')).json()).limits, { perVisitor: 0, total: 0 });
    for (let i = 0; i < 3; i++) assert.equal(await status(await post(base)), 200);
  });
});

describe('loadConfig daily limits', () => {
  test('defaults', () => {
    const c = loadConfig({});
    assert.equal(c.runsPerVisitorPerDay, 10);
    assert.equal(c.runsPerDay, 100);
    assert.equal(c.trustProxy, 0);
    assert.equal(c.maxBodyBytes, 2_000_000);
  });

  test('TRIAGEFORGE_MAX_BODY_BYTES sets the body limit; invalid values mean the default', () => {
    assert.equal(loadConfig({ TRIAGEFORGE_MAX_BODY_BYTES: '200000' }).maxBodyBytes, 200000);
    for (const bad of ['', '0', '-1', 'abc']) {
      assert.equal(loadConfig({ TRIAGEFORGE_MAX_BODY_BYTES: bad }).maxBodyBytes, 2_000_000, bad);
    }
  });

  test('0 means no limit and is kept', () => {
    const c = loadConfig({ TRIAGEFORGE_RUNS_PER_VISITOR_PER_DAY: '0', TRIAGEFORGE_RUNS_PER_DAY: '0' });
    assert.equal(c.runsPerVisitorPerDay, 0);
    assert.equal(c.runsPerDay, 0);
  });

  test('valid values are used; empty, invalid or negative values mean the default', () => {
    const c = loadConfig({ TRIAGEFORGE_RUNS_PER_VISITOR_PER_DAY: ' 3 ', TRIAGEFORGE_RUNS_PER_DAY: '250' });
    assert.equal(c.runsPerVisitorPerDay, 3);
    assert.equal(c.runsPerDay, 250);
    for (const bad of ['', '  ', 'abc', '-1', '2.5', '1e3']) {
      const d = loadConfig({ TRIAGEFORGE_RUNS_PER_VISITOR_PER_DAY: bad, TRIAGEFORGE_RUNS_PER_DAY: bad });
      assert.equal(d.runsPerVisitorPerDay, 10, bad);
      assert.equal(d.runsPerDay, 100, bad);
    }
  });

  test('TRIAGEFORGE_TRUST_PROXY is a hop count: true (any case) = 1, integers 0-10 as is, else 0', () => {
    for (const one of ['1', ' 1 ', 'true', 'TRUE', 'True', ' true ']) {
      assert.equal(loadConfig({ TRIAGEFORGE_TRUST_PROXY: one }).trustProxy, 1, one);
    }
    assert.equal(loadConfig({ TRIAGEFORGE_TRUST_PROXY: '2' }).trustProxy, 2);
    assert.equal(loadConfig({ TRIAGEFORGE_TRUST_PROXY: '10' }).trustProxy, 10);
    for (const zero of [undefined, '', '  ', '0', 'false', 'yes', 'on', '-1', '1.5', '11', '1e1', 'abc']) {
      assert.equal(loadConfig({ TRIAGEFORGE_TRUST_PROXY: zero }).trustProxy, 0, String(zero));
    }
  });
});

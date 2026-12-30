// POST /api/triage stack round-trip: askStack / stackAnswer validation, the needsAnswer reply
// and the follow-up with the answer. createServer() on 127.0.0.1:0 with the tests' stand-in model.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from '../src/server.ts';
import type { ServerOptions } from '../src/server.ts';
import { SCHEMAS } from '../src/schema/schemas.ts';
import type { TraceEvent } from '../src/schema/schemas.ts';
import { validate } from '../src/schema/validate.ts';
import { createStandInModel } from './support/standInModel.ts';

const PYTHON_LOG = {
  name: 'worker.log',
  content: [
    '2026-12-20 10:15:01,000 INFO [worker] starting task run',
    '2026-12-20 10:15:03,120 ERROR [worker] Unhandled exception in task: connection pool exhausted',
    'Traceback (most recent call last):',
    '  File "app.py", line 12, in run',
    '    conn = pool.get()',
    'TimeoutError: connection pool exhausted',
    '',
  ].join('\n'),
};

const AMBIGUOUS_LOG = {
  name: 'app.log',
  content: [
    '2026-12-20T10:15:01.000Z INFO [api] request served',
    '2026-12-20T10:15:03.120Z ERROR [api] upstream connection refused',
    '2026-12-20T10:15:04.120Z ERROR [api] GET /api/v1/users failed with status 502',
    '2026-12-20T10:15:05.120Z WARN [api] retrying in 5s',
    '',
  ].join('\n'),
};

let server: Server | null = null;

async function start(options: ServerOptions = {}): Promise<string> {
  const s = createServer({ model: createStandInModel(), modelId: 'stand-in-live', ...options });
  server = s;
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

async function stop(): Promise<void> {
  const s = server;
  server = null;
  if (!s) return;
  s.closeAllConnections();
  await new Promise<void>((resolve) => s.close(() => resolve()));
}

function post(base: string, body: unknown): Promise<Response> {
  return fetch(base + '/api/triage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function names(trace: TraceEvent[]): string[] {
  return trace.map((e) => `${e.kind}:${e.name}`);
}

describe('server stack question', () => {
  afterEach(stop);

  test('a non-boolean askStack returns 400', async () => {
    const base = await start();
    for (const askStack of ['yes', 1, null, {}]) {
      const res = await post(base, { files: [PYTHON_LOG], askStack });
      assert.equal(res.status, 400, `askStack ${JSON.stringify(askStack)}`);
      assert.equal((await res.json()).error, 'askStack must be a boolean');
    }
  });

  test('a bad stackAnswer returns 400 with the length message', async () => {
    const base = await start();
    for (const stackAnswer of [42, null, '', '   ', 'x'.repeat(201), ['python']]) {
      const res = await post(base, { files: [AMBIGUOUS_LOG], askStack: true, stackAnswer });
      assert.equal(res.status, 400, `stackAnswer ${JSON.stringify(stackAnswer)}`);
      assert.equal((await res.json()).error, 'stackAnswer must be a string of 1 to 200 characters');
    }
  });

  test('askStack with an ambiguous log replies needsAnswer with the question and options', async () => {
    const base = await start();
    const res = await post(base, { files: [AMBIGUOUS_LOG], askStack: true });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.version, 1);
    assert.equal(body.needsAnswer, true);
    assert.equal(typeof body.runId, 'string');
    assert.ok(body.runId.length > 0);
    assert.equal(typeof body.question.text, 'string');
    assert.ok(body.question.text.length > 0 && body.question.text.length <= 160);
    assert.ok(Array.isArray(body.question.options));
    assert.ok(body.question.options.length >= 2 && body.question.options.length <= 4);
    for (const o of body.question.options) assert.equal(typeof o, 'string');
    assert.equal(body.diagnosis, undefined, 'no diagnosis while the question waits');
    const trace = body.trace as TraceEvent[];
    assert.ok(names(trace).includes('tool:detect_stack'));
    const ask = trace.find((e) => e.name === 'ask_user');
    assert.ok(ask, 'the trace so far has the ask_user event');
    assert.equal(ask.kind, 'tool');
    assert.deepEqual(ask.output, { answer: null, source: 'pending' });
  });

  test('the follow-up with stackAnswer returns a result with stack.source user and ask_user in the trace', async () => {
    const base = await start();
    const res = await post(base, { files: [AMBIGUOUS_LOG], askStack: true, stackAnswer: '  Python / Flask ' });
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.equal(result.needsAnswer, undefined);
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
    assert.equal(result.stack.source, 'user');
    assert.equal(result.stack.language, 'Python');
    assert.equal(result.stack.userAnswer, 'Python / Flask');
    const trace = result.trace as TraceEvent[];
    const ask = trace.find((e) => e.name === 'ask_user');
    assert.ok(ask, 'ask_user is recorded');
    assert.equal(ask.kind, 'tool');
    assert.equal((ask.output as { answer: string }).answer, 'Python / Flask');
  });

  test('askStack with a Python traceback returns a normal result and no question', async () => {
    const base = await start();
    const res = await post(base, { files: [PYTHON_LOG], askStack: true });
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.equal(result.needsAnswer, undefined);
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
    assert.equal(result.stack.source, 'detected');
    assert.equal(result.stack.language, 'Python');
    const trace = result.trace as TraceEvent[];
    assert.ok(names(trace).includes('tool:detect_stack'));
    assert.ok(!names(trace).includes('tool:ask_user'));
  });

  test('without askStack an ambiguous log runs through with stack.source unknown', async () => {
    const base = await start();
    const res = await post(base, { files: [AMBIGUOUS_LOG] });
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.equal(result.needsAnswer, undefined);
    assert.equal(result.stack.source, 'unknown');
    assert.ok(!names(result.trace).includes('tool:ask_user'));
  });

  test('a pending question uses up a rate-limit slot', async () => {
    const base = await start({ limits: { perVisitor: 1, total: 0 } });
    const first = await post(base, { files: [AMBIGUOUS_LOG], askStack: true });
    assert.equal(first.status, 200);
    assert.equal((await first.json()).needsAnswer, true);
    const second = await post(base, { files: [AMBIGUOUS_LOG], askStack: true, stackAnswer: 'Go' });
    assert.equal(second.status, 429);
  });
});

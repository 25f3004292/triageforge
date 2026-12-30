// HTTP server tests: start createServer() on 127.0.0.1:0, call it with the
// global fetch over loopback only, and close it after each test.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer, tooLargeMessage } from '../src/server.ts';
import type { ServerOptions } from '../src/server.ts';
import { SCHEMAS } from '../src/schema/schemas.ts';
import { validate } from '../src/schema/validate.ts';
import { createStandInModel } from './support/standInModel.ts';
import { makeZip } from './support/zipWriter.ts';

const diskFullDir = fileURLToPath(new URL('../data/samples/disk-full/', import.meta.url));

function diskFullLogs(): { name: string; content: string }[] {
  return readdirSync(diskFullDir)
    .filter((n) => n.endsWith('.log'))
    .sort()
    .map((name) => ({ name, content: readFileSync(join(diskFullDir, name), 'utf8') }));
}

let server: Server | null = null;

/** Starts a live server on the tests' stand-in model (setup mode is covered in setupMode.test.ts). */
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

function post(base: string, body: string): Promise<Response> {
  return fetch(base + '/api/triage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
}

/** Sends a request with the exact request-target `path` (fetch would normalise it). */
function rawRequest(base: string, path: string, method = 'GET'): Promise<{ status: number; body: string }> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: hostname, port: Number(port), path, method }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('server', () => {
  afterEach(stop);

  test('GET /health returns 200 with status ok, mode live and the model id', async () => {
    const base = await start();
    const res = await fetch(base + '/health?probe=1');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.mode, 'live');
    assert.equal(body.model, 'stand-in-live');
    assert.equal(body.setup, undefined);
    assert.equal(typeof body.uptimeSec, 'number');
  });

  test('HEAD /health returns 200 with no body', async () => {
    const base = await start();
    const res = await rawRequest(base, '/health', 'HEAD');
    assert.equal(res.status, 200);
    assert.equal(res.body, '');
  });

  test('GET / serves the web UI as HTML with a CSP', async () => {
    const base = await start();
    const res = await fetch(base + '/');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
    assert.equal(res.headers.get('content-security-policy'), "default-src 'self'");
    assert.match(await res.text(), /data-testid="run-button"/);
  });

  test('GET /api lists the service and endpoints', async () => {
    const base = await start();
    const res = await fetch(base + '/api');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
    const body = await res.json();
    assert.equal(body.name, 'TriageForge');
    assert.equal(body.mode, 'live');
    assert.ok(Array.isArray(body.endpoints));
    assert.ok(body.endpoints.includes('GET /api/samples'));
  });

  test('GET /api/samples/:name rejects bad or unknown names and never serves expected.json', async () => {
    const base = await start();
    assert.equal((await fetch(base + '/api/samples/nope-missing')).status, 404);
    assert.equal((await rawRequest(base, '/api/samples/..%2Fpublic')).status, 404);
    assert.equal((await fetch(base + '/api/samples/disk-full/expected.json')).status, 404);
    const res = await fetch(base + '/api/samples/disk-full');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.name, 'disk-full');
    assert.ok(body.files.length > 0);
    assert.ok(body.files.every((f: { name: string }) => f.name !== 'expected.json'));
  });

  test('POST /api/triage with a non-boolean faults returns 400', async () => {
    const base = await start();
    const res = await post(base, JSON.stringify({ files: [{ name: 'a.log', content: 'x' }], faults: 'yes' }));
    assert.equal(res.status, 400);
    assert.equal(typeof (await res.json()).error, 'string');
  });

  test('POST /api/triage with the disk-full logs returns a valid TriageResult', async () => {
    const base = await start();
    const files = readdirSync(diskFullDir)
      .filter((n) => n.endsWith('.log'))
      .sort()
      .map((name) => ({ name, content: readFileSync(join(diskFullDir, name), 'utf8') }));
    assert.ok(files.length > 0);
    const res = await post(base, JSON.stringify({ files }));
    assert.equal(res.status, 200);
    const body = await res.json();
    const v = validate(SCHEMAS.TriageResult, body);
    assert.equal(v.valid, true, JSON.stringify(v.errors));
    assert.ok(body.diagnosis.length > 0);
    assert.equal(body.diagnosis[0].rank, 1);
    assert.equal(typeof body.diagnosis[0].verification.verdict, 'string');
    assert.ok(Array.isArray(body.memory.writes));
    assert.ok(body.trace.length > 0);
    assert.deepEqual(body.injectedFaults, []);
  });

  test('fault switch: injectedFaults lists log_analyst and root_cause; the diagnosis still comes from the model', async () => {
    const base = await start();
    const files = readdirSync(diskFullDir)
      .filter((n) => n.endsWith('.log'))
      .sort()
      .map((name) => ({ name, content: readFileSync(join(diskFullDir, name), 'utf8') }));
    const clean = await (await post(base, JSON.stringify({ files }))).json();
    const res = await post(base, JSON.stringify({ files, faults: true }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(validate(SCHEMAS.TriageResult, body).errors, []);
    const faults = body.injectedFaults as { agent: string; kind: string; note: string }[];
    assert.deepEqual(faults.map((f) => [f.agent, f.kind]), [['log_analyst', 'rate_limit'], ['root_cause', 'malformed']]);
    for (const f of faults) assert.match(f.note, /retried against the real model/);
    // Same answer as the run without faults: it comes from the model, nothing is invented.
    assert.deepEqual(body.diagnosis, clean.diagnosis);
    assert.equal(body.model, clean.model);
    assert.equal(body.guardrails.rateLimited, 1);
  });

  test('POST /api/triage with text sources runs and records the source files', async () => {
    const base = await start();
    const sources = [
      { path: 'src/db/pool.ts', content: 'export const POOL_MAX = 200;\n' },
      { path: 'src/index.ts', content: "import { POOL_MAX } from './db/pool.ts';\n" },
    ];
    const res = await post(base, JSON.stringify({ files: diskFullLogs(), sources }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(validate(SCHEMAS.TriageResult, body).errors, []);
    const ev = body.trace.find((e: { kind: string; name: string }) => e.kind === 'guardrail' && e.name === 'source_files');
    assert.ok(ev, 'a source_files guardrail event is recorded');
    assert.deepEqual(ev.input, { sources: 2 });
    assert.equal(ev.output.files, 2);
  });

  test('POST /api/triage with a zip source expands it', async () => {
    const base = await start();
    const zip = makeZip([
      { path: 'shop/src/app.py', data: 'def handler():\n    return 1 / 0\n' },
      { path: 'shop/README.md', data: '# shop\n' },
    ]);
    const sources = [{ path: 'shop.zip', zipBase64: zip.toString('base64') }];
    const res = await post(base, JSON.stringify({ files: diskFullLogs(), sources }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(validate(SCHEMAS.TriageResult, body).errors, []);
    const ev = body.trace.find((e: { kind: string; name: string }) => e.kind === 'guardrail' && e.name === 'source_files');
    assert.ok(ev);
    assert.equal(ev.output.files, 2);
    assert.deepEqual(ev.output.skipped, []);
  });

  test('POST /api/triage with a bad sources shape returns 400', async () => {
    const base = await start();
    const files = [{ name: 'a.log', content: 'x' }];
    const bad: unknown[] = [
      'src.ts',
      [{ content: 'x' }],
      [{ path: '', content: 'x' }],
      [{ path: 'a.ts' }],
      [{ path: 'a.ts', content: 'x', zipBase64: 'UEs=' }],
      [{ path: 'a.ts', content: 42 }],
      [{ path: 'a.zip', zipBase64: 'not base64!' }],
      [null],
    ];
    for (const sources of bad) {
      const res = await post(base, JSON.stringify({ files, sources }));
      assert.equal(res.status, 400, JSON.stringify(sources));
      assert.match((await res.json()).error, /^sources/);
    }
  });

  test('POST /api/triage with sources but no log returns 400', async () => {
    const base = await start();
    const sources = [{ path: 'a.ts', content: 'x' }];
    for (const body of [{ sources }, { files: [], sources }]) {
      const res = await post(base, JSON.stringify(body));
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /at least one log/);
    }
  });

  test('POST /api/triage with bad JSON returns 400', async () => {
    const base = await start();
    const res = await post(base, '{not json');
    assert.equal(res.status, 400);
    assert.equal(typeof (await res.json()).error, 'string');
  });

  test('POST /api/triage with an empty files array returns 400', async () => {
    const base = await start();
    const res = await post(base, JSON.stringify({ files: [] }));
    assert.equal(res.status, 400);
    assert.equal(typeof (await res.json()).error, 'string');
  });

  test('POST /api/triage over maxBodyBytes returns 413', async () => {
    const base = await start({ maxBodyBytes: 100 });
    const body = JSON.stringify({ files: [{ name: 'a.log', content: 'x'.repeat(2000) }] });
    const res = await post(base, body);
    assert.equal(res.status, 413);
    const json = await res.json();
    assert.equal(json.error, tooLargeMessage(100));
    assert.deepEqual(json.limit, { maxBytes: 100 });
  });

  test('tooLargeMessage gives the limit in MB (at most 1 decimal) and in bytes', () => {
    assert.equal(
      tooLargeMessage(2_000_000),
      'Logs too large: the limit is 2 MB per run (2000000 bytes). Paste or upload less (for example only the last few thousand lines) and try again.',
    );
    assert.match(tooLargeMessage(1_250_000), /the limit is 1\.3 MB per run \(1250000 bytes\)/);
    assert.match(tooLargeMessage(200_000), /the limit is 0\.2 MB per run/);
  });

  test('/health and /api report maxBodyBytes', async () => {
    const base = await start({ maxBodyBytes: 12345 });
    assert.equal((await (await fetch(base + '/health')).json()).maxBodyBytes, 12345);
    assert.equal((await (await fetch(base + '/api')).json()).maxBodyBytes, 12345);
  });

  test('unknown path returns 404', async () => {
    const base = await start();
    const res = await fetch(base + '/nope');
    assert.equal(res.status, 404);
    assert.equal(typeof (await res.json()).error, 'string');
  });

  test('GET //health returns 404 (paths are compared exactly)', async () => {
    const base = await start();
    const res = await rawRequest(base, '//health');
    assert.equal(res.status, 404);
    assert.equal(typeof JSON.parse(res.body).error, 'string');
  });

  test('a malformed percent-encoded path returns 400, not 500', async () => {
    const base = await start();
    const res = await rawRequest(base, '/%E0%A4%A');
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).error, 'bad request url');
  });

  test('wrong method on a known path returns 405 with Allow', async () => {
    const base = await start();
    const res = await fetch(base + '/api/triage');
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
    assert.equal(typeof (await res.json()).error, 'string');
  });
});

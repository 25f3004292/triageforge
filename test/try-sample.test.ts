// "Try a sample" buttons: the real public/app.js, unchanged, runs on a fake DOM
// (tests/support/fakeDom.ts) built from the real public/index.html; it is not a real browser.
// GET requests go to a real createServer() in live mode on the tests' stand-in model, so the
// bundles come from the real GET /api/try-samples/:name. POST /api/triage is captured here and
// answered with a minimal finished result, so no model is called by these tests.
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from '../src/server.ts';
import { createStandInModel } from '../tests/support/standInModel.ts';
import { createFakeDom } from '../tests/support/fakeDom.ts';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const appUrl = new URL('../public/app.js', import.meta.url);
const bundlesDir = new URL('../data/try-samples/', import.meta.url);

interface Bundle {
  title: string;
  logs: { name: string; content: string }[];
  project: { path: string; content: string }[];
}

/** Every regular file under dir (recursive), path relative to it with '/' separators, sorted. */
function walk(dir: URL, prefix = ''): { path: string; content: string }[] {
  const out: { path: string; content: string }[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) out.push(...walk(new URL(e.name + '/', dir), prefix + e.name + '/'));
    else if (e.isFile()) out.push({ path: prefix + e.name, content: readFileSync(new URL(e.name, dir), 'utf8') });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** One bundle as it is on disk. */
function bundle(name: string): Bundle {
  const dir = new URL(name + '/', bundlesDir);
  return {
    title: JSON.parse(readFileSync(new URL('sample.json', dir), 'utf8')).title,
    logs: walk(new URL('logs/', dir)).map((f) => ({ name: f.path, content: f.content })),
    project: walk(new URL('project/', dir)),
  };
}

const lines = (text: string): string[] => text.split(/\r?\n/);

const DONE = {
  runId: 'run-try-sample',
  model: 'gemini-3.8-flash',
  trace: [],
  diagnosis: [],
  stats: { files: 1, entries: 1, errors: 1, durationMs: 1 },
};

type Body = { files?: { name: string; content: string }[]; sources?: { path: string; content?: string }[] };

let server: Server;
let base = '';

const g = globalThis as unknown as Record<string, unknown>;
const saved = { hadDocument: Object.hasOwn(g, 'document'), document: g.document, fetch: g.fetch as typeof fetch };

afterEach(() => {
  if (saved.hadDocument) g.document = saved.document;
  else delete g.document;
  g.fetch = saved.fetch;
});

let loads = 0;

async function settle(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i++) await tick();
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (check()) return;
    await tick();
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Boots the real app.js on a fake DOM; GETs go to the real server, triage POSTs are captured. */
async function boot() {
  const dom = createFakeDom(html);
  const bodies: Body[] = [];
  const realFetch = saved.fetch;
  g.document = dom.document;
  g.fetch = async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = new URL(String(input), 'http://page.test');
    if ((init?.method ?? 'GET') === 'POST' && url.pathname === '/api/triage') {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(JSON.stringify(DONE), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return realFetch(base + url.pathname + url.search, init as RequestInit);
  };
  loads += 1;
  await import(`${appUrl.href}?t=try-sample-${loads}-${Date.now()}`);
  await until(() => dom.elements('mode-badge').dataset.mode === 'live', '/health to report live mode');
  await settle();
  return { ...dom, bodies };
}

/** Clicks one Try a sample button and waits until the bundle is listed. */
async function loadBundle(dom: Awaited<ReturnType<typeof boot>>, name: string): Promise<void> {
  dom.click(`try-sample-${name}`);
  await until(() => dom.elements('try-sample-status').textContent !== '' || !dom.elements('error-message').hidden, `try sample ${name}`);
  assert.equal(dom.elements('error-message').hidden, true, dom.elements('error-message').textContent);
}

/** Raw GET or POST with node:http, so the path is sent exactly as written (no URL normalising). */
function rawRequest(method: string, path: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Try a sample buttons (real app.js on a fake DOM, real server)', () => {
  before(async () => {
    server = createServer({ model: createStandInModel() });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  for (const name of ['node-ts', 'python']) {
    test(`clicking Try a sample (${name}) lists the logs and code and Run sends both`, async () => {
      const disk = bundle(name);
      assert.ok(disk.logs.length >= 1, 'the bundle has a log');
      assert.ok(disk.project.length >= 2 && disk.project.length < 6, 'the bundle has a small project');

      const dom = await boot();
      await loadBundle(dom, name);

      const status = dom.elements('try-sample-status').textContent;
      assert.ok(status.includes(`Loaded "${disk.title}"`), status);
      assert.ok(status.includes('Press Run triage.'), status);
      const items = dom.elements('try-sample-files').children.map((li) => ({
        kind: li.getAttribute('data-kind'),
        testid: li.getAttribute('data-testid'),
        text: li.textContent,
      }));
      assert.ok(items.every((i) => i.testid === 'try-sample-file'));
      for (const log of disk.logs) assert.ok(items.some((i) => i.kind === 'log' && i.text === log.name), `log ${log.name} listed`);
      for (const file of disk.project) assert.ok(items.some((i) => i.kind === 'code' && i.text === file.path), `code ${file.path} listed`);
      assert.equal(items.length, disk.logs.length + disk.project.length);

      assert.equal(dom.elements('mode-logs-code').checked, true, 'Logs + code is selected');
      assert.equal(dom.elements('mode-logs-only').checked, false);
      assert.equal(dom.elements('source-input').disabled, false);
      assert.equal(dom.elements('run-button').disabled, false, 'Run is enabled');
      assert.equal(dom.elements('try-sample-field').getAttribute('data-loaded'), name);

      dom.click('run-button');
      await until(() => dom.bodies.length === 1, 'POST /api/triage');
      await until(() => dom.elements('run-status').textContent === 'done', 'the run to finish');
      assert.deepEqual(dom.bodies[0].files, disk.logs);
      assert.deepEqual(dom.bodies[0].sources, disk.project);
    });
  }

  test('the Node/TypeScript log really fails at the faulty .price line of src/cart.ts', () => {
    const disk = bundle('node-ts');
    const log = disk.logs.map((l) => l.content).join('\n');
    assert.match(log, /TypeError: Cannot read properties of undefined \(reading 'price'\)/);
    const refs = [...log.matchAll(/\(src\/cart\.ts:(\d+):\d+\)/g)].map((m) => Number(m[1]));
    assert.ok(refs.length >= 1, 'the stack names src/cart.ts');
    const cart = disk.project.find((f) => f.path === 'src/cart.ts');
    assert.ok(cart, 'src/cart.ts is bundled');
    const top = /TypeError[^\n]*\n\s+at [^\n]*\(src\/cart\.ts:(\d+):\d+\)/.exec(log);
    assert.ok(top, 'the top frame is in src/cart.ts');
    assert.ok(lines(cart.content)[Number(top[1]) - 1].includes('.price'), `line ${top[1]} of cart.ts accesses .price`);
    for (const n of refs) assert.ok(n >= 1 && n <= lines(cart.content).length, `line ${n} exists in cart.ts`);
  });

  test('the Python log really fails at the quoted line of app/billing.py', () => {
    const disk = bundle('python');
    const log = lines(disk.logs.map((l) => l.content).join('\n'));
    assert.ok(log.some((l) => l.startsWith('Traceback')), 'the log has a Traceback');
    assert.ok(log.some((l) => /^(ZeroDivisionError|KeyError)\b/.test(l)), 'the traceback ends in the error');
    const billing = disk.project.find((f) => f.path === 'app/billing.py');
    assert.ok(billing, 'app/billing.py is bundled');
    const source = lines(billing.content);
    let frames = 0;
    log.forEach((l, i) => {
      const m = /^\s*File "app\/billing\.py", line (\d+), in \w+/.exec(l);
      if (!m) return;
      frames += 1;
      assert.equal(log[i + 1].trim(), source[Number(m[1]) - 1].trim(), `line ${m[1]} of billing.py is quoted`);
    });
    assert.ok(frames >= 1, 'the traceback names app/billing.py');
  });

  test('after loading, Logs only sends no code', async () => {
    const disk = bundle('python');
    const dom = await boot();
    await loadBundle(dom, 'python');
    dom.change('mode-logs-only');
    assert.equal(dom.elements('source-input').disabled, true);
    dom.click('run-button');
    await until(() => dom.bodies.length === 1, 'POST /api/triage');
    await until(() => dom.elements('run-status').textContent === 'done', 'the run to finish');
    assert.deepEqual(dom.bodies[0].files, disk.logs);
    assert.ok(dom.bodies[0].sources === undefined || dom.bodies[0].sources.length === 0, 'no sources in Logs only');
  });

  test('loading a dropdown sample afterwards forgets the bundle code', async () => {
    const dom = await boot();
    await loadBundle(dom, 'node-ts');
    dom.elements('sample-select').value = 'disk-full';
    dom.click('load-sample');
    await until(() => dom.elements('loaded-sample').textContent.includes('disk-full'), 'the dropdown sample');
    assert.equal(dom.elements('try-sample-status').textContent, '');
    assert.equal(dom.elements('try-sample-files').children.length, 0);
    assert.equal(dom.elements('try-sample-field').getAttribute('data-loaded'), null);
    dom.click('run-button');
    await until(() => dom.bodies.length === 1, 'POST /api/triage');
    assert.equal(dom.bodies[0].sources, undefined);
  });

  test('picking own log files after a sample load sends no sample code', async () => {
    const dom = await boot();
    await loadBundle(dom, 'node-ts');
    const own = 'ERROR my own service failed\n';
    dom.elements('file-input').files = [new File([own], 'mine.log')];
    dom.change('file-input');
    assert.equal(dom.elements('try-sample-status').textContent, '');
    assert.equal(dom.elements('try-sample-files').children.length, 0);
    assert.equal(dom.elements('try-sample-field').getAttribute('data-loaded'), null);
    dom.click('run-button');
    await until(() => dom.bodies.length === 1, 'POST /api/triage');
    await until(() => dom.elements('run-status').textContent === 'done', 'the run to finish');
    assert.deepEqual(dom.bodies[0].files, [{ name: 'mine.log', content: own }]);
    assert.ok(dom.bodies[0].sources === undefined || dom.bodies[0].sources.length === 0, 'no sample sources');
  });

  test('a failed sample load leaves no sample loaded', async () => {
    const dom = await boot();
    await loadBundle(dom, 'node-ts');
    const working = g.fetch as typeof fetch;
    g.fetch = async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://page.test');
      if (url.pathname.startsWith('/api/try-samples/')) {
        return new Response(JSON.stringify({ error: 'try sample not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
      }
      return working(input as string, init);
    };
    dom.click('try-sample-python');
    await until(() => !dom.elements('error-message').hidden, 'the load error');
    assert.match(dom.elements('error-message').textContent, /Could not load sample/);
    assert.equal(dom.elements('loaded-sample').textContent, '');
    assert.equal(dom.elements('try-sample-status').textContent, '');
    assert.equal(dom.elements('try-sample-files').children.length, 0);
    assert.equal(dom.elements('try-sample-field').getAttribute('data-loaded'), null);
    dom.elements('paste-input').value = 'ERROR pasted line\n';
    dom.click('run-button');
    await until(() => dom.bodies.length === 1, 'POST /api/triage');
    assert.deepEqual(dom.bodies[0].files, [{ name: 'pasted.log', content: 'ERROR pasted line\n' }]);
    assert.ok(dom.bodies[0].sources === undefined || dom.bodies[0].sources.length === 0, 'no sample sources');
  });

  test('GET /api/try-samples/:name serves the bundle and refuses everything else', async () => {
    for (const name of ['node-ts', 'python']) {
      const disk = bundle(name);
      const res = await rawRequest('GET', `/api/try-samples/${name}`);
      assert.equal(res.status, 200);
      assert.match(String(res.headers['content-type']), /^application\/json/);
      const body = JSON.parse(res.body);
      assert.deepEqual(body, { name, title: disk.title, files: disk.logs, sources: disk.project });
    }
    for (const path of ['/api/try-samples/nope', '/api/try-samples/', '/api/try-samples/..%2Fsamples', '/api/try-samples/..%2F..%2Fsrc', '/api/try-samples/node-ts%2Flogs']) {
      const res = await rawRequest('GET', path);
      assert.equal(res.status, 404, path);
      assert.deepEqual(JSON.parse(res.body), { error: 'try sample not found' }, path);
    }
    const post = await rawRequest('POST', '/api/try-samples/node-ts');
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, 'GET');
    const api = JSON.parse((await rawRequest('GET', '/api')).body);
    assert.ok(api.endpoints.includes('GET /api/try-samples/:name'));
  });
});

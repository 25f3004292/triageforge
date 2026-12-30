// Web UI end-to-end test (zero deps): serve the UI with createServer(), upload a
// sample to POST /api/triage like app.js does, render the result with the same
// public/render.js the browser uses, and check the trace timeline, the ranked
// diagnosis and the fault-injection toggle.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from '../src/server.ts';
import { createStandInModel } from '../tests/support/standInModel.ts';
// @ts-ignore -- plain ES module shared with the browser; tsc only checks src/.
import { renderDiagnosis, renderTimeline } from '../public/render.js';

const diskFullDir = fileURLToPath(new URL('../data/samples/disk-full/', import.meta.url));
const AGENTS = ['router', 'log_analyst', 'root_cause', 'fix_proposer', 'verifier'];

type Attrs = Record<string, string>;

/** Attributes of every element in html whose data-testid is testid, in order. */
function elements(html: string, testid: string): Attrs[] {
  const out: Attrs[] = [];
  const tag = /<[a-z]+\s([^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = tag.exec(html)) !== null) {
    const attrs: Attrs = {};
    const attr = /([a-z-]+)="([^"]*)"/gi;
    let a: RegExpExecArray | null;
    while ((a = attr.exec(m[1])) !== null) attrs[a[1]] = a[2];
    if (attrs['data-testid'] === testid) out.push(attrs);
  }
  return out;
}

function diskFullFiles(): { name: string; content: string }[] {
  return readdirSync(diskFullDir)
    .filter((n) => n !== 'expected.json')
    .sort()
    .map((name) => ({ name, content: readFileSync(join(diskFullDir, name), 'utf8') }));
}

const expected = JSON.parse(readFileSync(join(diskFullDir, 'expected.json'), 'utf8')).rootCause as { category: string };

let server: Server;
let base = '';

async function triageViaUi(body: object): Promise<{ events: Attrs[]; items: Attrs[]; result: { trace: unknown[] } }> {
  const res = await fetch(base + '/api/triage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
  const result = await res.json();
  const events = elements(renderTimeline(result.trace), 'trace-event');
  const items = elements(renderDiagnosis(result), 'diagnosis-item');
  return { events, items, result };
}

describe('web UI e2e', () => {
  before(async () => {
    // Live mode on the tests' stand-in model (no key, no network).
    server = createServer({ model: createStandInModel() });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('GET / serves the UI with the upload, run, fault toggle, timeline and diagnosis', async () => {
    const res = await fetch(base + '/');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
    const html = await res.text();
    for (const id of ['file-input', 'run-button', 'fault-toggle', 'trace-timeline', 'diagnosis', 'mode-badge', 'setup-panel', 'fault-notice', 'download-trace', 'trace-file-input', 'trace-paste-input', 'trace-paste-load', 'trace-load-error']) {
      assert.ok(html.includes(`data-testid="${id}"`), `missing data-testid ${id}`);
    }
    for (const path of ['/app.js', '/render.js']) {
      const js = await fetch(base + path);
      assert.equal(js.status, 200, path);
      assert.match(js.headers.get('content-type') ?? '', /javascript/, path);
    }
  });

  test('the optional Gemini key field is a hidden password input and app.js never stores the key', async () => {
    const html = await (await fetch(base + '/')).text();
    // Markup only: this does not test the Run-enabled behaviour in a browser.
    assert.match(html, /<div[^>]*id="gemini-key-field"[^>]*\shidden[\s>]/, 'key field must start hidden');
    const inputs = elements(html, 'gemini-key-input');
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].type, 'password');
    assert.equal(inputs[0].autocomplete, 'off');
    assert.equal(inputs[0].id, 'gemini-key-input');
    assert.ok(html.includes('<label for="gemini-key-input">'), 'key field needs a label');
    const hint = /<p[^>]*data-testid="gemini-key-hint"[^>]*>([^<]*)<\/p>/.exec(html);
    assert.ok(hint, 'missing data-testid gemini-key-hint');
    assert.match(hint[1], /never saved/);
    assert.match(hint[1], /free tier/);
    assert.ok(!/<form[\s>]/i.test(html), 'the page must not use a <form> element');
    const appJs = await (await fetch(base + '/app.js')).text();
    for (const store of ['localStorage', 'sessionStorage', 'document.cookie']) {
      assert.ok(!appJs.includes(store), `app.js must not mention ${store}`);
    }
    assert.ok(appJs.includes('X-TriageForge-Gemini-Key'), 'app.js sends the key in the request header');
  });

  test('notes next to the code upload and the key box say tests run only locally and data goes to Gemini', async () => {
    const html = await (await fetch(base + '/')).text();
    // "Next to" = inside the same field div: from the input to the field's closing </div>.
    const block = (marker: string): string => {
      const start = html.indexOf(marker);
      assert.ok(start >= 0, `missing ${marker}`);
      const end = html.indexOf('</div>', start);
      assert.ok(end > start, `no closing </div> after ${marker}`);
      return html.slice(start, end);
    };
    const note = (chunk: string, testid: string): string => {
      const m = new RegExp(`<p[^>]*data-testid="${testid}"[^>]*>([^<]*)</p>`).exec(chunk);
      assert.ok(m, `${testid} is not in the expected field`);
      return m[1];
    };
    const source = note(block('id="source-input"'), 'source-local-tests-note');
    assert.match(source, /only on your own machine/i);
    assert.match(source, /Gemini/);
    assert.match(source, /free tier/i);

    const keyBlock = block('id="gemini-key-field"');
    for (const testid of ['key-local-tests-note', 'gemini-key-hint']) {
      const text = note(keyBlock, testid);
      assert.match(text, /Gemini/, testid);
      assert.match(text, /free tier/i, testid);
      assert.match(text, /key/i, testid);
    }
    assert.match(note(keyBlock, 'key-local-tests-note'), /only on your own machine/i);
  });

  test('uploading disk-full shows parse_logs, every agent and the rank-1 disk diagnosis', async () => {
    const { events, items, result } = await triageViaUi({ files: diskFullFiles() });
    assert.equal(events.length, result.trace.length);
    assert.ok(events.length >= 10, `only ${events.length} trace events`);
    assert.ok(events.some((e) => e['data-kind'] === 'tool' && e['data-name'] === 'parse_logs' && e['data-status'] === 'ok'));
    for (const agent of AGENTS) {
      assert.ok(
        events.some((e) => e['data-kind'] === 'agent' && e['data-name'] === agent && e['data-status'] === 'ok'),
        `no ok event for ${agent}`,
      );
    }
    assert.ok(!events.some((e) => e['data-status'] === 'error' || e['data-status'] === 'retried'));
    assert.ok(items.length >= 1);
    assert.equal(items[0]['data-rank'], '1');
    assert.equal(items[0]['data-category'], expected.category);
    assert.equal(items[0]['data-category'], 'disk');
  });

  test('the fault toggle shows retries, lists the injected faults and still gives the same diagnosis', async () => {
    const started = Date.now();
    const { events, items, result } = await triageViaUi({ files: diskFullFiles(), faults: true });
    const injected = (result as unknown as { injectedFaults: { agent: string }[] }).injectedFaults;
    assert.deepEqual(injected.map((f) => f.agent), ['log_analyst', 'root_cause']);
    assert.ok(Date.now() - started < 5000, 'fault run took too long');
    assert.ok(
      events.some((e) => e['data-name'] === 'model_retry' && e['data-status'] === 'retried' && e['data-agent'] === 'log_analyst'),
      'no model_retry event for log_analyst',
    );
    assert.ok(events.some((e) => e['data-kind'] === 'agent' && e['data-name'] === 'root_cause' && e['data-status'] === 'retried'));
    for (const agent of AGENTS) {
      assert.ok(
        events.some((e) => e['data-kind'] === 'agent' && e['data-name'] === agent && e['data-status'] === 'ok'),
        `no ok event for ${agent}`,
      );
    }
    assert.equal(items[0]['data-rank'], '1');
    assert.equal(items[0]['data-category'], expected.category);
  });

  test('samples are listed without the answer key and can be triaged', async () => {
    const list = await (await fetch(base + '/api/samples')).json();
    assert.ok(Array.isArray(list));
    const names = list.map((s: { name: string }) => s.name);
    assert.ok(names.includes('bad-config-deploy'));
    for (const s of list as { files: string[] }[]) assert.ok(!s.files.includes('expected.json'));
    const sample = await (await fetch(base + '/api/samples/bad-config-deploy')).json();
    assert.equal(sample.name, 'bad-config-deploy');
    assert.ok(sample.files.some((f: { name: string }) => f.name === 'config.diff'));
    assert.ok(!sample.files.some((f: { name: string }) => f.name === 'expected.json'));
    const { items } = await triageViaUi({ files: sample.files });
    assert.ok(items.length >= 1);
  });
});

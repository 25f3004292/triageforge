// Send mode on the page (Logs + code / Logs only). These are real browser-script behaviours:
// the test runs the real public/app.js, unchanged, on a fake DOM (tests/support/fakeDom.ts)
// built from the real public/index.html. It is not a real browser. fetch is stubbed and records
// every POST /api/triage body; no server and no model is involved.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import { createFakeDom } from '../tests/support/fakeDom.ts';

const pageUrl = new URL('../public/index.html', import.meta.url);
const appUrl = new URL('../public/app.js', import.meta.url);
const html = readFileSync(pageUrl, 'utf8');

type Body = Record<string, unknown> & { sources?: { path: string; content?: string }[] };
type Reply = { status?: number; json: unknown };

const g = globalThis as unknown as Record<string, unknown>;
const urlStatics = URL as unknown as Record<string, unknown>;
const saved = {
  hadDocument: Object.hasOwn(g, 'document'),
  document: g.document,
  fetch: g.fetch,
  createObjectURL: urlStatics.createObjectURL,
  revokeObjectURL: urlStatics.revokeObjectURL,
};

afterEach(() => {
  if (saved.hadDocument) g.document = saved.document;
  else delete g.document;
  g.fetch = saved.fetch;
  urlStatics.createObjectURL = saved.createObjectURL;
  urlStatics.revokeObjectURL = saved.revokeObjectURL;
});

/** A minimal finished result: enough for renderOutcome and render.js. */
const DONE = {
  runId: 'run-test',
  model: 'gemini-3.8-flash',
  trace: [],
  diagnosis: [],
  stats: { files: 1, entries: 1, errors: 1, durationMs: 1 },
};

const STACK_QUESTION = {
  needsAnswer: true,
  question: { text: 'Which language and framework does this service use?', options: ['Python / Flask'] },
  trace: [],
};

let loads = 0;

/**
 * Installs a fresh fake DOM and fetch stub, then imports a fresh copy of public/app.js.
 * replies are used in order for POST /api/triage (the last one repeats).
 */
async function boot(replies: Reply[] = [{ json: DONE }]) {
  const dom = createFakeDom(html);
  const bodies: Body[] = [];
  g.document = dom.document;
  urlStatics.createObjectURL = () => 'blob:fake';
  urlStatics.revokeObjectURL = () => {};
  g.fetch = async (input: unknown, init?: { body?: string }) => {
    const path = new URL(String(input), 'http://page.test').pathname;
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (path === '/health') return json({ mode: 'live', model: 'gemini-3.8-flash' });
    if (path === '/api/samples') return json([]);
    if (path === '/api/triage') {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      const reply = replies[Math.min(bodies.length - 1, replies.length - 1)];
      return json(reply.json, reply.status ?? 200);
    }
    return json({ error: 'not found' }, 404);
  };
  loads += 1;
  await import(`${appUrl.href}?t=${loads}-${Date.now()}`);
  await settle();
  return { ...dom, bodies };
}

/** Lets the page's async handlers (fetch, file reads, rendering) run. */
async function settle(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i++) await tick();
}

/** Waits until check() is true (the page's async work has caught up), or fails. */
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await tick();
  }
  assert.fail(`timed out waiting for ${what}`);
}

type Dom = Awaited<ReturnType<typeof boot>>;

/** Clicks Run and waits for its POST and for the run to finish (or to wait for the stack answer). */
async function run(dom: Dom): Promise<Body> {
  const before = dom.bodies.length;
  dom.click('run-button');
  await until(() => dom.bodies.length > before, 'POST /api/triage');
  const status = dom.elements('run-status');
  await until(() => status.textContent !== 'running', 'the run to finish');
  return dom.bodies[dom.bodies.length - 1];
}

function addLogAndCode(dom: Dom): void {
  dom.elements('paste-input').value = '2026-12-22T16:45:21Z ERROR app: boom';
  dom.elements('source-input').files = [new File(['def f(): pass'], 'app.py')];
}

describe('send mode on the page (real app.js on a fake DOM)', () => {
  test('on load Logs + code is preselected and the source upload is enabled', async () => {
    const dom = await boot();
    assert.equal(dom.elements('mode-logs-code').checked, true);
    assert.equal(dom.elements('mode-logs-only').checked, false);
    assert.equal(dom.elements('source-input').disabled, false);
    assert.equal(dom.elements('send-mode').dataset.sendMode, 'logs-code');
    await until(() => dom.elements('mode-badge').textContent === 'live · gemini-3.8-flash', 'the /health badge');
  });

  test('the page has the code-gemini-note about Gemini and the free tier', () => {
    const m = /<p[^>]*data-testid="code-gemini-note"[^>]*>([^<]*)<\/p>/.exec(html);
    assert.ok(m, 'missing data-testid code-gemini-note');
    assert.match(m[1], /Gemini/);
    assert.match(m[1], /free tier/i);
    assert.match(m[1], /improve its products/);
    // Exactly one radio of the group is checked in the HTML itself.
    const radios = html.match(/<input type="radio" name="send-mode"[^>]*>/g) ?? [];
    assert.equal(radios.length, 2);
    assert.equal(radios.filter((r) => /\schecked[\s>]/.test(r)).length, 1);
  });

  test('Logs + code sends the picked source file', async () => {
    const dom = await boot();
    addLogAndCode(dom);
    const body = await run(dom);
    assert.ok(Array.isArray(body.sources), 'sources is sent');
    assert.equal(body.sources.length, 1);
    assert.equal(body.sources[0].path, 'app.py');
    assert.equal(body.sources[0].content, 'def f(): pass');
  });

  test('after switching to Logs only the upload is disabled and no source file is sent', async () => {
    const dom = await boot();
    addLogAndCode(dom);
    await run(dom);
    dom.change('mode-logs-only');
    assert.equal(dom.elements('mode-logs-only').checked, true);
    assert.equal(dom.elements('mode-logs-code').checked, false);
    assert.equal(dom.elements('source-input').disabled, true);
    assert.equal(dom.elements('send-mode').dataset.sendMode, 'logs-only');

    // The picked file is still in the input, but Logs only must not read or send it.
    let reads = 0;
    const file = new File(['def f(): pass'], 'app.py');
    const spy = Object.assign(file, {
      text: async () => {
        reads += 1;
        return 'def f(): pass';
      },
      arrayBuffer: async () => {
        reads += 1;
        return new ArrayBuffer(0);
      },
    });
    dom.elements('source-input').files = [spy];
    const before = dom.bodies.length;
    const body = await run(dom);
    assert.equal(dom.bodies.length, before + 1);
    assert.ok(!Object.hasOwn(body, 'sources'), 'no sources key in Logs only');
    const text = JSON.stringify(body);
    assert.ok(!text.includes('app.py'), 'the file name is not sent');
    assert.ok(!text.includes('def f()'), 'the file content is not sent');
    assert.equal(reads, 0, 'no source file is read in Logs only');
    assert.equal(dom.elements('run-status').textContent, 'done');

    // Switching back enables the upload again.
    dom.change('mode-logs-code');
    assert.equal(dom.elements('source-input').disabled, false);
  });

  test('the stack-answer follow-up sends no sources after switching to Logs only', async () => {
    const dom = await boot([{ json: STACK_QUESTION }, { json: DONE }]);
    addLogAndCode(dom);
    const first = await run(dom);
    assert.equal(first.sources?.length, 1, 'the first run was in Logs + code');
    assert.equal(dom.elements('run-status').textContent, 'waiting');
    assert.equal(dom.elements('stack-question').hidden, false);

    dom.change('mode-logs-only');
    dom.elements('stack-answer-input').value = 'Python / Flask';
    dom.click('stack-answer-submit');
    await until(() => dom.bodies.length === 2, 'the follow-up POST');
    await until(() => dom.elements('run-status').textContent === 'done', 'the follow-up to finish');
    const followUp = dom.bodies[1];
    assert.equal(followUp.stackAnswer, 'Python / Flask');
    assert.ok(!Object.hasOwn(followUp, 'sources'), 'no sources key on the follow-up');
    const text = JSON.stringify(followUp);
    assert.ok(!text.includes('app.py'));
    assert.ok(!text.includes('def f()'));
  });
});

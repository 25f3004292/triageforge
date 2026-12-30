// "Upload code" on the page: the real public/app.js, unchanged, runs on a fake DOM
// (tests/support/fakeDom.ts) built from the real public/index.html. It is not a real browser.
// The sample project in fixtures/source-bug is uploaded, the stubbed POST /api/triage answers
// with a diagnosis whose fix.patch is built here by the real patchForFix from the real fixture
// files, and the page must show that patch and download it unchanged. No server, no model.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import { createFakeDom, makeEvent } from '../tests/support/fakeDom.ts';
import { patchForFix } from '../src/agents/fixProposer.ts';
import { applyUnifiedDiff } from '../src/fix/unifiedDiff.ts';

const pageUrl = new URL('../public/index.html', import.meta.url);
const appUrl = new URL('../public/app.js', import.meta.url);
const html = readFileSync(pageUrl, 'utf8');
const fixture = (rel: string): string => readFileSync(new URL(`../fixtures/source-bug/${rel}`, import.meta.url), 'utf8');

// The sample project, under the paths the page sends (webkitRelativePath || name).
const SOURCES = [
  { path: 'src/server.js', text: fixture('src/server.js') },
  { path: 'src/orders/format.js', text: fixture('src/orders/format.js') },
];
const LOG = fixture('app.log');
const FAULTY = "return amount.toFixed(2) + ' EUR';";
const FIXED = "return (typeof amount === 'number' ? amount : 0).toFixed(2) + ' EUR';";
const EDITS = [{ file: 'src/orders/format.js', find: FAULTY, replace: FIXED }];

const PATCH = patchForFix(SOURCES, EDITS);

function diagnosis(rank: number, patch: string | null) {
  return {
    rank,
    category: 'code-bug',
    service: 'checkout',
    summary: rank === 1 ? 'formatAmount is called with an undefined amount.' : 'A second, weaker hypothesis.',
    confidence: rank === 1 ? 0.8 : 0.3,
    evidence: [],
    fix: {
      title: rank === 1 ? 'Guard a non-number amount' : 'Check the discount',
      risk: 'low',
      steps: ['Change the line.'],
      ...(rank === 1 ? { edits: EDITS } : {}),
      ...(patch !== null ? { patch } : {}),
    },
  };
}

const DONE = {
  runId: 'run-upload-code',
  model: 'gemini-3.8-flash',
  trace: [],
  diagnosis: [diagnosis(1, PATCH), diagnosis(2, null)],
  stats: { files: 1, entries: 1, errors: 1, durationMs: 1 },
};

type Body = Record<string, unknown> & { files?: { name: string; content: string }[]; sources?: { path: string; content?: string }[] };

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

let loads = 0;

async function boot() {
  const dom = createFakeDom(html);
  const bodies: Body[] = [];
  const blobs: Blob[] = [];
  const revoked: string[] = [];
  const paths: string[] = [];
  g.document = dom.document;
  urlStatics.createObjectURL = (blob: Blob) => {
    blobs.push(blob);
    return `blob:fake-${blobs.length}`;
  };
  urlStatics.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
  g.fetch = async (input: unknown, init?: { body?: string }) => {
    const path = new URL(String(input), 'http://page.test').pathname;
    paths.push(path);
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (path === '/health') return json({ mode: 'live', model: 'gemini-3.8-flash' });
    if (path === '/api/samples') return json([]);
    if (path === '/api/triage') {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return json(DONE);
    }
    return json({ error: 'not found' }, 404);
  };
  loads += 1;
  await import(`${appUrl.href}?t=upload-${loads}-${Date.now()}`);
  await settle();
  return { ...dom, bodies, blobs, revoked, paths };
}

async function settle(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i++) await tick();
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await tick();
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A browser File for an uploaded project file: name plus the folder path browsers give in webkitRelativePath. */
function projectFile(path: string, text: string): File {
  const file = new File([text], path.split('/').pop() as string);
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  return file;
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/** The rendered HTML of one diagnosis card (from its data-testid="diagnosis-item" to the next one). */
function card(diagnosisHtml: string, rank: number): string {
  const parts = diagnosisHtml.split('<div data-testid="diagnosis-item"').slice(1);
  const found = parts.find((p) => p.startsWith(` data-rank="${rank}"`));
  assert.ok(found, `no diagnosis card with rank ${rank}`);
  return found;
}

describe('Upload code, patch view and Download patch (real app.js on a fake DOM)', () => {
  test('the stand-in patch is built from the real fixture files', () => {
    assert.equal(typeof PATCH, 'string', 'patchForFix built a patch');
  });

  test('uploads the sample project, shows the patch and downloads it unchanged', async () => {
    const patch = PATCH as string;
    const dom = await boot();

    // The page offers "Upload code", and Logs + code is selected.
    const label = /<label[^>]*data-testid="upload-code"[^>]*>([^<]*)/.exec(html);
    assert.ok(label, 'missing data-testid upload-code');
    assert.match(label[0], /for="source-input"/);
    assert.equal(label[1].trim(), 'Upload code');
    assert.equal(dom.elements('upload-code').dataset.testid, 'upload-code');
    assert.equal(dom.elements('mode-logs-code').checked, true);
    assert.equal(dom.elements('source-input').disabled, false);

    // Upload the sample project and its log, then run.
    dom.elements('file-input').files = [new File([LOG], 'app.log')];
    dom.elements('source-input').files = SOURCES.map((s) => projectFile(s.path, s.text));
    dom.click('run-button');
    await until(() => dom.bodies.length === 1, 'POST /api/triage');
    await until(() => dom.elements('run-status').textContent === 'done', 'the run to finish');

    const body = dom.bodies[0];
    assert.deepEqual(body.files, [{ name: 'app.log', content: LOG }]);
    assert.deepEqual(
      body.sources,
      SOURCES.map((s) => ({ path: s.path, content: s.text })),
    );

    // The patch is shown with its headers and the changed line.
    const shown = dom.elements('diagnosis').innerHTML;
    const first = card(shown, 1);
    assert.match(first, /data-testid="fix-patch"/);
    const pre = /<pre class="patch-text" data-testid="patch-text">([\s\S]*?)<\/pre>/.exec(first);
    assert.ok(pre, 'patch-text is shown');
    const patchText = unescapeHtml(pre[1]);
    assert.equal(patchText, patch);
    assert.ok(patchText.includes('--- a/src/orders/format.js'), patchText);
    assert.ok(patchText.includes('+++ b/src/orders/format.js'), patchText);
    assert.ok(patchText.split('\n').some((l) => l.startsWith('-') && l.includes(FAULTY)), 'removed line');
    assert.ok(patchText.split('\n').some((l) => l.startsWith('+') && l.includes(FIXED)), 'added line');
    assert.match(first, /<button type="button" class="download-patch secondary" data-testid="download-patch" data-rank="1">Download patch<\/button>/);

    // A diagnosis without a patch shows no patch section.
    assert.ok(!card(shown, 2).includes('fix-patch'), 'no fix-patch without a patch');
    assert.ok(!card(shown, 2).includes('download-patch'));

    // Click "Download patch" (a click that bubbles up to the diagnosis container).
    const button = dom.document.createElement('button');
    button.setAttribute('data-testid', 'download-patch');
    button.dataset.rank = /data-testid="download-patch" data-rank="(\d+)"/.exec(first)?.[1] ?? '';
    dom.elements('diagnosis').append(button);
    const appended: unknown[] = [];
    const bodyAppend = dom.document.body.append.bind(dom.document.body);
    dom.document.body.append = (...nodes) => {
      appended.push(...nodes);
      bodyAppend(...nodes);
    };
    const pathsBefore = dom.paths.length;
    const click = makeEvent('click');
    click.target = button;
    dom.elements('diagnosis').dispatchEvent(click);
    await settle();

    assert.equal(dom.blobs.length, 1, 'one Blob was made');
    assert.equal(dom.blobs[0].type, 'text/x-diff');
    assert.equal(await dom.blobs[0].text(), patch, 'the download holds the shown patch exactly');
    assert.equal(appended.length, 1, 'a temporary link was added');
    const link = appended[0] as { tagName: string; download: string; href: string; clicked: number };
    assert.equal(link.tagName, 'A');
    assert.equal(link.download, 'triageforge-fix-1.patch');
    assert.equal(link.href, 'blob:fake-1');
    assert.equal(link.clicked, 1);
    assert.deepEqual(dom.revoked, ['blob:fake-1'], 'the object URL is revoked');
    assert.equal(dom.paths.length, pathsBefore, 'no server call for the download');

    // The shown patch applies cleanly to the fixture files.
    const applied = applyUnifiedDiff(
      SOURCES.map((s) => ({ path: s.path, content: s.text })),
      patchText,
    );
    assert.deepEqual(applied.errors, []);
    assert.deepEqual(applied.changed, ['src/orders/format.js']);
    const format = applied.files.find((f) => f.path === 'src/orders/format.js');
    assert.ok(format);
    assert.equal(format.content, SOURCES[1].text.replace(FAULTY, FIXED));
  });
});

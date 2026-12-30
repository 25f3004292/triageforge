// "Fix it" button and edit list of a diagnosis fix (public/render.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore -- plain ES module shared with the browser; tsc only checks src/.
import { renderDiagnosis } from '../public/render.js';

function result(edits?: unknown) {
  const fix: Record<string, unknown> = { title: 'Fix the port', risk: 'low', steps: ['Change the port'] };
  if (edits !== undefined) fix.edits = edits;
  return {
    diagnosis: [
      { rank: 1, category: 'config', service: 'api', summary: 'Wrong port', confidence: 0.8, evidence: [], fix },
    ],
  };
}

const edits = [{ file: 'src/<app>.js', find: 'const port = 80;', replace: 'const port = "8080";' }];

test('a fix with edits renders the edit list and an enabled Fix it button when a zip was uploaded', () => {
  const html: string = renderDiagnosis(result(edits), { hasZip: true });
  assert.match(html, /data-testid="fix-edits"/);
  assert.equal((html.match(/data-testid="fix-edit"/g) ?? []).length, 1);
  assert.match(html, /<button type="button" class="fix-it" data-testid="fix-it" data-rank="1">Fix it<\/button>/);
  assert.match(html, /src\/&lt;app&gt;\.js/);
  assert.match(html, /const port = &quot;8080&quot;;/);
  assert.doesNotMatch(html, /<app>/);
  assert.doesNotMatch(html, /data-testid="fix-note"/);
});

test('without an uploaded zip the button is disabled with a note', () => {
  const html: string = renderDiagnosis(result(edits));
  assert.match(html, /data-testid="fix-it" data-rank="1" disabled>Fix it<\/button>/);
  assert.match(html, /Upload the same project zip to apply this fix/);
});

test('no edit list and no button without edits', () => {
  for (const r of [result(), result([])]) {
    const html: string = renderDiagnosis(r, { hasZip: true });
    assert.match(html, /Fix the port/);
    assert.doesNotMatch(html, /fix-edits|fix-it|fix-edit/);
  }
});

test('output without edits is unchanged by the hasZip option', () => {
  assert.equal(renderDiagnosis(result(), { hasZip: true }), renderDiagnosis(result()));
});

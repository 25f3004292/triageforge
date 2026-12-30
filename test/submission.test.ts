// Guards the requirements checklist in SUBMISSION.md against HACKATHON.md: one subsection per
// HACKATHON.md heading, every rule copied word for word, every file it points to exists, and the
// user-only actions (Devpost, video, live URL) plus the AI-help statement are stated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const CHECKLIST_HEADING = '## Requirements checklist';

function read(name: string): string {
  const path = join(repoRoot, name);
  assert.ok(existsSync(path), `${name} must exist at the repo root`);
  return readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
}

/** The lines of a `## ` section, from its heading up to the next `## ` heading (or the end). */
function h2Section(text: string, matches: (heading: string) => boolean): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^## /.test(l) && matches(l.trim()));
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start, end < 0 ? undefined : end);
}

function checklist(): string {
  return h2Section(read('SUBMISSION.md'), (h) => h === CHECKLIST_HEADING).join('\n');
}

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

test('SUBMISSION.md has a "## Requirements checklist" section', () => {
  assert.ok(checklist().length > CHECKLIST_HEADING.length, 'SUBMISSION.md needs a non-empty "## Requirements checklist" section');
});

test('the checklist has one "### " subsection per "## " heading of HACKATHON.md', () => {
  const headings = read('HACKATHON.md')
    .split('\n')
    .map((l) => /^## (.+)$/.exec(l)?.[1].trim())
    .filter((h): h is string => Boolean(h));
  assert.ok(headings.length > 0, 'HACKATHON.md should have "## " headings');
  const sub = new Set(checklist().split('\n').filter((l) => l.startsWith('### ')).map((l) => l.slice(4).trim()));
  const missing = headings.filter((h) => !sub.has(h));
  assert.deepEqual(missing, [], `checklist lacks "### " subsections for: ${missing.join('; ')}`);
});

test('every rule bullet of HACKATHON.md appears word for word in the checklist', () => {
  const rules = h2Section(read('HACKATHON.md'), (h) => /^## Rules/.test(h))
    .filter((l) => l.startsWith('- '))
    .map((l) => collapse(l.slice(2)));
  assert.ok(rules.length > 0, 'HACKATHON.md should list rule bullets under "## Rules..."');
  const text = collapse(checklist());
  const missing = rules.filter((r) => !text.includes(r));
  assert.deepEqual(missing, [], `checklist lacks these rules word for word:\n${missing.join('\n')}`);
});

test('every backticked file path in the checklist exists', () => {
  const spans = [...checklist().matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
  const paths = [
    ...new Set(
      spans.filter(
        (s) =>
          /^[\w.\-]+(\/[\w.\-]+)*$/.test(s) &&
          (s.includes('/') || /\.(md|ts|js|json|yaml|yml|html|css)$/.test(s) || s === 'Dockerfile'),
      ),
    ),
  ];
  assert.ok(paths.length >= 5, `expected at least 5 file paths in the checklist, found ${paths.length}`);
  const missing = paths.filter((p) => !existsSync(join(repoRoot, p)));
  assert.deepEqual(missing, [], `checklist names files that do not exist: ${missing.join(', ')}`);
});

test('the checklist names the user-only actions and says AI agents helped build it', () => {
  const text = checklist();
  assert.match(text, /Devpost/, 'checklist must name the Devpost submission');
  assert.match(text, /\bvideo\b/i, 'checklist must name the walkthrough video');
  assert.match(text, /(live|deployed)[^|\n]*URL/i, 'checklist must name the live/deployed URL');
  assert.match(text, /AI agents\b[^.\n]*\bhelped build/i, 'checklist must say AI agents helped build the project');
});

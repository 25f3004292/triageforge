// Guards the user-facing docs: no demo-mode or scripted-answer wording, and every npm script they name exists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const DOCS = ['README.md', 'DEPLOY.md', 'SUBMISSION.md', 'VIDEO.md', 'NEEDS-YOU.md'];
const FORBIDDEN = /demo[\s-]*mode|scripted|canned|offline model/i;

function readDoc(name: string): string {
  const path = join(repoRoot, name);
  assert.ok(existsSync(path), `${name} must exist at the repo root`);
  return readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
}

function scripts(): Record<string, string> {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
  return pkg.scripts ?? {};
}

// Replaces each fenced code block with blank lines (so line numbers stay the same) and strips inline code spans.
function prose(text: string): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push('');
    } else if (inFence) {
      out.push('');
    } else {
      out.push(line.replace(/`[^`\n]*`/g, ''));
    }
  }
  return out;
}

test('no doc mentions demo mode or scripted answers', () => {
  const hits: string[] = [];
  for (const name of DOCS) {
    prose(readDoc(name)).forEach((line, i) => {
      if (FORBIDDEN.test(line)) hits.push(`${name}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, [], `forbidden wording found:\n${hits.join('\n')}`);
});

test('every npm script named in the docs exists in package.json', () => {
  const known = scripts();
  const found = new Set<string>();
  const missing: string[] = [];
  for (const name of DOCS) {
    const text = readDoc(name);
    const names = [
      ...[...text.matchAll(/\bnpm(?:\.cmd)? run ([\w:.-]+)/g)].map((m) => m[1]),
      ...[...text.matchAll(/\bnpm(?:\.cmd)? (start|test)\b/g)].map((m) => m[1]),
    ].map((s) => s.replace(/[.:-]+$/, ''));
    for (const script of names) {
      found.add(script);
      if (!Object.hasOwn(known, script)) missing.push(`${name}: npm script "${script}"`);
    }
  }
  assert.ok(found.size > 0, 'expected the docs to name at least one npm script');
  assert.deepEqual(missing, [], `docs name npm scripts that package.json lacks:\n${missing.join('\n')}`);
});

test('README lists every package.json script', () => {
  const line = readDoc('README.md').split('\n').find((l) => /\bscripts:\s/.test(l));
  assert.ok(line, 'README.md needs a project-tree line "scripts: ..."');
  const listed = new Set(line.slice(line.indexOf('scripts:') + 'scripts:'.length).split(',').map((s) => s.trim()));
  const missing = Object.keys(scripts()).filter((s) => !listed.has(s));
  assert.deepEqual(missing, [], `README scripts line lacks: ${missing.join(', ')}`);
});

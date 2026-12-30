// Guards the product against scripted or demo answers: no text file under src/
// or public/ may mention them, and the deleted scripted files must stay deleted.
// Stand-in models for tests live only under tests/support/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const FORBIDDEN = /scripted|demo/i;
const BINARY = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.pdf', '.zip', '.gz']);

function textFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...textFiles(path));
    else if (entry.isFile() && !BINARY.has(extname(entry.name).toLowerCase())) out.push(path);
  }
  return out;
}

test('no file under src/ or public/ mentions scripted or demo answers', () => {
  const files = ['src', 'public'].flatMap((d) => textFiles(join(repoRoot, d)));
  assert.ok(files.length > 10, `only ${files.length} files found`);
  const hits: string[] = [];
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      if (FORBIDDEN.test(line)) hits.push(`${relative(repoRoot, file).replace(/\\/g, '/')}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, [], 'scripted/demo found:\n' + hits.join('\n'));
});

test('the scripted model files are deleted', () => {
  for (const file of ['src/agents/scriptedRules.ts', 'src/agents/scriptedTriageModel.ts', 'src/models/scripted.ts']) {
    assert.equal(existsSync(join(repoRoot, file)), false, `${file} must not exist`);
  }
});

test('nothing in src/ imports from tests/', () => {
  const hits = textFiles(join(repoRoot, 'src'))
    .filter((f) => /from '(?:\.\.\/)+tests\//.test(readFileSync(f, 'utf8')))
    .map((f) => relative(repoRoot, f));
  assert.deepEqual(hits, []);
});

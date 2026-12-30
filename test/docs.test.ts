// Guards the docs and deploy files for the Gemini-only product: no demo-mode wording, every npm
// script they name exists, every env var they name is read somewhere in src/, and the README
// names the key and model variables.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const DOCS = ['README.md', 'DEPLOY.md', 'SUBMISSION.md', 'VIDEO.md', 'NEEDS-YOU.md', 'Dockerfile', 'render.yaml'];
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

/** The text of every .ts file under src/ (recursive), joined. */
function sourceText(): string {
  const parts: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith('.ts')) parts.push(readFileSync(path, 'utf8'));
    }
  };
  walk(join(repoRoot, 'src'));
  return parts.join('\n');
}

/** Env var names a doc mentions: TRIAGEFORGE_* and GEMINI_* names, plus PORT and HOST used as env vars. */
function envVarsIn(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(/\b(?:TRIAGEFORGE|GEMINI)_[A-Z0-9_]+/g)) names.add(m[0].replace(/_+$/, ''));
  const portHost = [
    /\b(PORT|HOST)=/g, // PORT=3001, ENV ... PORT=3000 HOST=0.0.0.0
    /\$env:(PORT|HOST)\b/g, // PowerShell
    /^\|\s*`(PORT|HOST)`\s*\|/gm, // a row of an env table
  ];
  for (const re of portHost) for (const m of text.matchAll(re)) names.add(m[1]);
  return names;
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

test('every env var named in the docs is read in src/', () => {
  const src = sourceText();
  const found = new Set<string>();
  const missing: string[] = [];
  for (const name of DOCS) {
    for (const v of envVarsIn(readDoc(name))) {
      found.add(v);
      if (!new RegExp(`\\b${v}\\b`).test(src)) missing.push(`${name}:${v}`);
    }
  }
  assert.ok(found.size > 0, 'expected the docs to name at least one env var');
  assert.deepEqual(missing, [], `docs name env vars that nothing in src/ reads:\n${missing.join('\n')}`);
});

test('README names the Gemini key and model variables', () => {
  const readme = readDoc('README.md');
  for (const v of ['TRIAGEFORGE_GEMINI_API_KEY', 'GEMINI_API_KEY', 'TRIAGEFORGE_MODEL']) {
    assert.match(readme, new RegExp(`\\b${v}\\b`), `README.md must name ${v}`);
  }
});

/** The bodies of every ```mermaid fenced block in the text. */
function mermaidBlocks(text: string): string[] {
  return [...text.matchAll(/^\s*```mermaid[^\n]*\n([\s\S]*?)^\s*```\s*$/gm)].map((m) => m[1]);
}

for (const name of ['README.md', 'DEPLOY.md']) {
  test(`${name} has no demo-mode wording in its prose`, () => {
    const hits: string[] = [];
    prose(readDoc(name)).forEach((line, i) => {
      if (/demo[\s-]*mode/i.test(line)) hits.push(`${name}:${i + 1}: ${line.trim()}`);
    });
    assert.deepEqual(hits, [], `demo-mode wording found:\n${hits.join('\n')}`);
  });

  test(`${name} names the Gemini key variables, TRIAGEFORGE_MODEL and the fallback model`, () => {
    const text = readDoc(name);
    for (const v of ['TRIAGEFORGE_GEMINI_API_KEY', 'GEMINI_API_KEY', 'TRIAGEFORGE_MODEL']) {
      assert.match(text, new RegExp(`(?<![A-Z0-9_])${v}(?![A-Z0-9_])`), `${name} must name ${v}`);
    }
    assert.ok(text.includes('gemini-3.5-flash-lite'), `${name} must name the fallback model gemini-3.5-flash-lite`);
  });

  test(`${name} contains a non-empty Mermaid block`, () => {
    const blocks = mermaidBlocks(readDoc(name));
    assert.ok(blocks.length > 0, `${name} must contain a \`\`\`mermaid fenced block`);
    assert.ok(blocks.some((b) => b.trim().length > 0), `${name}: every Mermaid block is empty`);
  });
}

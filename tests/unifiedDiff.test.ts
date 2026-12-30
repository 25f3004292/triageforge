// Unified diff patches for fixes with edits: createUnifiedDiff, applyUnifiedDiff, patchForFix and the
// backlog acceptance test that applies a fix's patch to the sample project fixtures/source-bug.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { patchForFix } from '../src/agents/fixProposer.ts';
import type { TextFile } from '../src/fix/applyEdits.ts';
import { DIFF_CONTEXT, applyUnifiedDiff, createUnifiedDiff } from '../src/fix/unifiedDiff.ts';

const fixtureDir = fileURLToPath(new URL('../fixtures/source-bug/', import.meta.url));

/** Every file of the fixture project, '/'-separated relative paths, normalised to LF. */
function fixtureFiles(): TextFile[] {
  const out: TextFile[] = [];
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(fixtureDir, rel)).sort()) {
      const p = rel === '' ? name : `${rel}/${name}`;
      if (statSync(join(fixtureDir, p)).isDirectory()) walk(p);
      else out.push({ path: p, content: readFileSync(join(fixtureDir, p), 'utf8').replace(/\r\n/g, '\n') });
    }
  };
  walk('');
  return out;
}

const OLD_DISCOUNT = '  const discount = (subtotal * order.coupon.percent) / 100;';
const NEW_DISCOUNT = '  const discount = order.coupon ? (subtotal * order.coupon.percent) / 100 : 0;';

function lines(n: number, from = 1): string {
  return Array.from({ length: n }, (_, i) => `line ${i + from}\n`).join('');
}

/** Diff before -> after for one file, then checks the patch applies back to after. */
function roundTrip(before: string, after: string, path = 'f.txt'): string {
  const patch = createUnifiedDiff([{ path, content: before }], [{ path, content: after }]);
  const res = applyUnifiedDiff([{ path, content: before }], patch);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.files, [{ path, content: after }]);
  return patch;
}

describe('backlog acceptance: the fix patch applies cleanly to fixtures/source-bug', () => {
  const files = fixtureFiles();
  const total = files.find((f) => f.path === 'src/orders/total.js');
  const sourceFiles = files.map((f) => ({ path: f.path, text: f.content }));
  const edits = [{ file: 'src/orders/total.js', find: OLD_DISCOUNT, replace: NEW_DISCOUNT }];
  const expected = total ? total.content.replace(OLD_DISCOUNT, NEW_DISCOUNT) : '';

  test('patchForFix gives a git-style patch that applyUnifiedDiff applies', () => {
    assert.ok(total, 'the fixture has src/orders/total.js');
    assert.ok(total.content.includes(OLD_DISCOUNT));
    const patch = patchForFix(sourceFiles, edits);
    assert.equal(typeof patch, 'string');
    assert.ok(patch!.startsWith('diff --git a/src/orders/total.js b/src/orders/total.js\n'));
    assert.ok(patch!.includes('\n--- a/src/orders/total.js\n'));
    assert.ok(patch!.includes('\n+++ b/src/orders/total.js\n'));
    assert.match(patch!, /\n@@ -\d+(,\d+)? \+\d+(,\d+)? @@\n/);
    const res = applyUnifiedDiff(files, patch!);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(res.changed, ['src/orders/total.js']);
    assert.equal(res.files[0].content, expected);
  });

  test('git apply accepts the patch', (t) => {
    const git = spawnSync('git', ['--version'], { encoding: 'utf8' });
    if (git.error || git.status !== 0) {
      t.skip('git is not available');
      return;
    }
    const patch = patchForFix(sourceFiles, edits);
    assert.equal(typeof patch, 'string');
    const dir = mkdtempSync(join(tmpdir(), 'triageforge-patch-'));
    try {
      for (const f of files) {
        mkdirSync(dirname(join(dir, f.path)), { recursive: true });
        writeFileSync(join(dir, f.path), Buffer.from(f.content, 'utf8'));
      }
      writeFileSync(join(dir, 'fix.patch'), Buffer.from(patch!, 'utf8'));
      const args = ['-c', 'core.autocrlf=false', 'apply'];
      const check = spawnSync('git', [...args, '--check', '--whitespace=nowarn', 'fix.patch'], { cwd: dir, encoding: 'utf8' });
      assert.equal(check.status, 0, check.stderr);
      const apply = spawnSync('git', [...args, '--whitespace=nowarn', 'fix.patch'], { cwd: dir, encoding: 'utf8' });
      assert.equal(apply.status, 0, apply.stderr);
      assert.equal(readFileSync(join(dir, 'src/orders/total.js'), 'utf8'), expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createUnifiedDiff', () => {
  test('one change in the middle with 3 lines of context', () => {
    const before = lines(10);
    const after = before.replace('line 5\n', 'LINE 5\n');
    const patch = roundTrip(before, after);
    assert.equal(DIFF_CONTEXT, 3);
    assert.equal(
      patch,
      'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -2,7 +2,7 @@\n line 2\n line 3\n line 4\n-line 5\n+LINE 5\n line 6\n line 7\n line 8\n',
    );
  });

  test('changes on the first and last lines', () => {
    const before = lines(10);
    const first = roundTrip(before, before.replace('line 1\n', 'first\n'));
    assert.ok(first.includes('@@ -1,4 +1,4 @@\n-line 1\n+first\n line 2\n'));
    const last = roundTrip(before, before.replace('line 10\n', 'last\n'));
    assert.ok(last.includes('@@ -7,4 +7,4 @@\n line 7\n line 8\n line 9\n-line 10\n+last\n'));
  });

  test('two distant changes give two hunks, two close changes one merged hunk', () => {
    const before = lines(30);
    const far = roundTrip(before, before.replace('line 3\n', 'x\n').replace('line 25\n', 'y\n'));
    assert.equal((far.match(/^@@ /gm) ?? []).length, 2);
    assert.ok(far.includes('@@ -1,6 +1,6 @@'));
    assert.ok(far.includes('@@ -22,7 +22,7 @@'));
    // A gap of exactly 2 * context unchanged lines still merges.
    const close = roundTrip(before, before.replace('line 5\n', 'x\n').replace('line 12\n', 'y\n'));
    assert.equal((close.match(/^@@ /gm) ?? []).length, 1);
    assert.ok(close.includes('@@ -2,14 +2,14 @@'));
  });

  test('two files in after order; unchanged files are omitted', () => {
    const before = [
      { path: 'a.txt', content: 'a\n' },
      { path: 'b.txt', content: 'b\n' },
      { path: 'c.txt', content: 'c\n' },
    ];
    const after = [
      { path: 'c.txt', content: 'C\n' },
      { path: 'b.txt', content: 'b\n' },
      { path: 'a.txt', content: 'A\n' },
    ];
    const patch = createUnifiedDiff(before, after);
    assert.equal(patch, 'diff --git a/c.txt b/c.txt\n--- a/c.txt\n+++ b/c.txt\n@@ -1 +1 @@\n-c\n+C\n'
      + 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+A\n');
    const res = applyUnifiedDiff(before, patch);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(res.changed, ['c.txt', 'a.txt']);
    assert.deepEqual(res.files, [{ path: 'c.txt', content: 'C\n' }, { path: 'a.txt', content: 'A\n' }]);
  });

  test('a file without a final newline gets the marker and round-trips', () => {
    const patch = roundTrip('a\nb\nc', 'a\nb\nC');
    assert.ok(patch.endsWith('@@ -1,3 +1,3 @@\n a\n b\n-c\n\\ No newline at end of file\n+C\n\\ No newline at end of file\n'));
    const added = roundTrip('a\nb', 'a\nb\n');
    assert.ok(added.includes('-b\n\\ No newline at end of file\n+b\n'));
  });

  test('CRLF lines keep their endings and round-trip', () => {
    const before = 'one\r\ntwo\r\nthree\r\n';
    const after = 'one\r\nTWO\r\nthree\r\n';
    const patch = roundTrip(before, after);
    assert.ok(patch.startsWith('diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@\n'));
    assert.ok(patch.includes(' one\r\n-two\r\n+TWO\r\n three\r\n'));
  });

  test('a BOM stays part of line 1', () => {
    const patch = roundTrip('﻿a\nb\n', '﻿a\nB\n');
    assert.ok(patch.includes('\n ﻿a\n-b\n+B\n'));
  });

  test('headers leave out ",1" and use "l,0" for pure insertions and deletions', () => {
    assert.ok(roundTrip('x\n', 'y\n').includes('@@ -1 +1 @@\n'));
    const insert = roundTrip('a\nb\n', 'a\nnew\nb\n', 'g.txt');
    assert.ok(insert.includes('@@ -1,2 +1,3 @@\n a\n+new\n b\n'));
    assert.ok(createUnifiedDiff([{ path: 'g.txt', content: 'a\nb\n' }], [{ path: 'g.txt', content: 'a\nnew\nb\n' }], 0).includes('@@ -1,0 +2 @@\n+new\n'));
    assert.ok(createUnifiedDiff([{ path: 'g.txt', content: 'a\n' }], [{ path: 'g.txt', content: 'top\na\n' }], 0).includes('@@ -0,0 +1 @@\n+top\n'));
    assert.ok(createUnifiedDiff([{ path: 'g.txt', content: 'a\nold\nb\n' }], [{ path: 'g.txt', content: 'a\nb\n' }], 0).includes('@@ -2 +1,0 @@\n-old\n'));
    roundTrip('a\nold\nb\n', 'a\nb\n');
    roundTrip('a\n', 'top\na\n');
    roundTrip('', 'new\n');
    roundTrip('gone\n', '');
  });

  test('unchanged input gives an empty patch', () => {
    assert.equal(createUnifiedDiff([{ path: 'f', content: 'same\n' }], [{ path: 'f', content: 'same\n' }]), '');
    assert.equal(createUnifiedDiff([], []), '');
  });
});

describe('applyUnifiedDiff is strict', () => {
  test('mismatched context is an error and that file is left out', () => {
    const before = [{ path: 'a.txt', content: lines(10) }, { path: 'b.txt', content: 'b\n' }];
    const patch = createUnifiedDiff(before, [{ path: 'a.txt', content: lines(10).replace('line 5\n', 'x\n') }, { path: 'b.txt', content: 'B\n' }]);
    const drifted = [{ path: 'a.txt', content: lines(10).replace('line 4\n', 'changed\n') }, { path: 'b.txt', content: 'b\n' }];
    const res = applyUnifiedDiff(drifted, patch);
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0], /^a\.txt: hunk 1 does not match the file at line 4\.$/);
    assert.deepEqual(res.files, [{ path: 'b.txt', content: 'B\n' }]);
    assert.deepEqual(res.changed, ['b.txt']);
  });

  test('no offset: the same lines one line further down do not match', () => {
    const patch = createUnifiedDiff([{ path: 'a.txt', content: lines(10) }], [{ path: 'a.txt', content: lines(10).replace('line 5\n', 'x\n') }]);
    const res = applyUnifiedDiff([{ path: 'a.txt', content: `extra\n${lines(10)}` }], patch);
    assert.equal(res.errors.length, 1);
    assert.deepEqual(res.files, []);
  });

  test('a file missing from the input is an error', () => {
    const patch = createUnifiedDiff([{ path: 'a.txt', content: 'a\n' }], [{ path: 'a.txt', content: 'A\n' }]);
    const res = applyUnifiedDiff([{ path: 'other.txt', content: 'a\n' }], patch);
    assert.deepEqual(res.errors, ['a.txt is not in the files.']);
    assert.deepEqual(res.files, []);
  });

  test('an empty patch is an error', () => {
    assert.deepEqual(applyUnifiedDiff([{ path: 'a', content: 'a\n' }], '').errors, ['The patch is empty.']);
  });
});

describe('patchForFix', () => {
  const text = 'const a = 1;\nconst key = "[SECRET_1]";\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\nconst f = 6;\n';

  test('null when a masked line is within the hunk context', () => {
    // [SECRET_1] is 2 lines above the edited line.
    assert.equal(patchForFix([{ path: 'k.js', text }], [{ file: 'k.js', find: 'const c = 3;', replace: 'const c = 30;' }]), null);
  });

  test('a patch when the masked line is outside the hunk', () => {
    const far = `${text}${lines(6)}const z = 0;\n`;
    const patch = patchForFix([{ path: 'k.js', text: far }], [{ file: 'k.js', find: 'const z = 0;', replace: 'const z = 1;' }]);
    assert.equal(typeof patch, 'string');
    assert.ok(!patch!.includes('[SECRET_1]'));
  });

  test('null when an edit fails or changes nothing', () => {
    assert.equal(patchForFix([{ path: 'k.js', text }], [{ file: 'k.js', find: 'not there', replace: 'x' }]), null);
    assert.equal(patchForFix([{ path: 'k.js', text }], [{ file: 'missing.js', find: 'const a', replace: 'let a' }]), null);
    assert.equal(patchForFix([{ path: 'k.js', text }], [{ file: 'k.js', find: 'const a = 1;', replace: 'const a = 1;' }]), null);
  });
});

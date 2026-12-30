// Contract B: applyEditsToFiles is pure, applies edits in order and never throws.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { applyEditsToFiles, containsPlaceholder } from '../src/fix/applyEdits.ts';
import type { TextFile } from '../src/fix/applyEdits.ts';
import type { FixEdit } from '../src/schema/schemas.ts';
import { INJECTION_PLACEHOLDER } from '../src/guardrails/injection.ts';

const MATH = 'function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n';
const files = (): TextFile[] => [
  { path: 'README.md', content: '# demo\n' },
  { path: 'src/math.js', content: MATH },
];

describe('applyEditsToFiles', () => {
  test('applies one edit and returns only the changed file', () => {
    const r = applyEditsToFiles(files(), [{ file: 'src/math.js', find: '  return a - b;', replace: '  return a + b;' }]);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.changed, ['src/math.js']);
    assert.deepEqual(r.files, [{ path: 'src/math.js', content: MATH.replace('a - b', 'a + b') }]);
  });

  test('edits run in order on the current text, and the path is normalized', () => {
    const r = applyEditsToFiles(files(), [
      { file: './src/math.js', find: 'a - b', replace: 'a + b' },
      { file: 'src\\math.js', find: 'a + b', replace: 'b + a' },
    ]);
    assert.deepEqual(r.errors, []);
    assert.equal(r.files[0].content, MATH.replace('a - b', 'b + a'));
  });

  test('changed lists paths in input order, not edit order', () => {
    const r = applyEditsToFiles(files(), [
      { file: 'src/math.js', find: 'a - b', replace: 'a + b' },
      { file: 'README.md', find: '# demo', replace: '# fixed demo' },
    ]);
    assert.deepEqual(r.changed, ['README.md', 'src/math.js']);
    assert.deepEqual(r.files.map((f) => f.path), ['README.md', 'src/math.js']);
  });

  test('reports invalid shapes, unknown files, not found and not unique', () => {
    const r = applyEditsToFiles(files(), [
      { file: '', find: 'x', replace: 'y' },
      { file: 'src/math.js', find: '', replace: 'y' },
      { file: 'src/math.js', find: 'x' } as unknown as FixEdit,
      null as unknown as FixEdit,
      { file: 'src/other.js', find: 'x', replace: 'y' },
      { file: '../etc/passwd', find: 'x', replace: 'y' },
      { file: 'src/math.js', find: 'not there', replace: 'y' },
      { file: 'src/math.js', find: 'a', replace: 'y' },
    ]);
    assert.deepEqual(r.errors, [
      'Edit 1: needs a non-empty file, a non-empty find text and a replace text.',
      'Edit 2: needs a non-empty file, a non-empty find text and a replace text.',
      'Edit 3: needs a non-empty file, a non-empty find text and a replace text.',
      'Edit 4: needs a non-empty file, a non-empty find text and a replace text.',
      'Edit 5: src/other.js is not in the project.',
      'Edit 6: ../etc/passwd is not in the project.',
      'Edit 7: the text to replace was not found in src/math.js.',
      'Edit 8: the text to replace occurs more than once in src/math.js.',
    ]);
    assert.deepEqual(r.files, []);
    assert.deepEqual(r.changed, []);
  });

  test('rejects placeholders in find or replace', () => {
    const withSecret = [{ path: 'a.js', content: 'const k = "[SECRET_1]";\n' }];
    const r = applyEditsToFiles(withSecret, [
      { file: 'a.js', find: 'const k = "[SECRET_1]";', replace: 'const k = process.env.K;' },
      { file: 'a.js', find: 'const k', replace: 'const [EMAIL_2]' },
      { file: 'a.js', find: 'const k', replace: INJECTION_PLACEHOLDER },
      { file: 'a.js', find: 'const k', replace: 'x …[truncated]' },
    ]);
    assert.deepEqual(r.errors, [1, 2, 3, 4].map((n) => `Edit ${n}: contains a masked or filtered placeholder; not applied.`));
    assert.deepEqual(r.files, []);
  });

  test('keeps CRLF line endings when find uses \\n', () => {
    const crlf = [{ path: 'w.js', content: 'a();\r\nb();\r\nc();\r\n' }];
    const r = applyEditsToFiles(crlf, [{ file: 'w.js', find: 'a();\nb();', replace: 'a();\nB();\nb2();' }]);
    assert.deepEqual(r.errors, []);
    assert.equal(r.files[0].content, 'a();\r\nB();\r\nb2();\r\nc();\r\n');
  });

  test('keeps a leading BOM that find does not need', () => {
    const bom = [{ path: 'b.js', content: '﻿first();\nsecond();\n' }];
    const r = applyEditsToFiles(bom, [{ file: 'b.js', find: 'first();', replace: 'one();' }]);
    assert.deepEqual(r.errors, []);
    assert.equal(r.files[0].content, '﻿one();\nsecond();\n');
  });

  test('an edit that leaves the text the same changes nothing', () => {
    const r = applyEditsToFiles(files(), [{ file: 'src/math.js', find: 'a - b', replace: 'a - b' }]);
    assert.deepEqual(r, { files: [], changed: [], errors: ['No edit changed any file.'] });
    assert.deepEqual(applyEditsToFiles(files(), []).errors, ['No edit changed any file.']);
  });

  test('some edits apply and others are reported', () => {
    const r = applyEditsToFiles(files(), [
      { file: 'src/math.js', find: 'a - b', replace: 'a + b' },
      { file: 'nope.js', find: 'x', replace: 'y' },
    ]);
    assert.deepEqual(r.changed, ['src/math.js']);
    assert.deepEqual(r.errors, ['Edit 2: nope.js is not in the project.']);
  });

  test('never throws on bad input and does not change the input', () => {
    const input = files();
    const copy = JSON.parse(JSON.stringify(input));
    applyEditsToFiles(input, [{ file: 'src/math.js', find: 'a - b', replace: 'a + b' }]);
    assert.deepEqual(input, copy);
    assert.doesNotThrow(() => applyEditsToFiles(null as unknown as TextFile[], null as unknown as FixEdit[]));
    assert.doesNotThrow(() => applyEditsToFiles([null, { path: 1 }] as unknown as TextFile[], [{ file: 'x', find: 'y', replace: 'z' }]));
  });
});

describe('containsPlaceholder', () => {
  test('finds masked, filtered and truncation placeholders only', () => {
    for (const s of ['[SECRET_1]', 'x [EMAIL_12] y', '[IP_3]', INJECTION_PLACEHOLDER, 'abc …[truncated]']) assert.equal(containsPlaceholder(s), true, s);
    for (const s of ['', '[SECRET_]', 'arr[0]', '[secret_1]', 'truncated']) assert.equal(containsPlaceholder(s), false, s);
  });
});

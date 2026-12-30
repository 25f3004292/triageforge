// "Fix it" building blocks: writeZip round-trip, applyEditsToZip (only the faulty file changes), bad edits, and checkFixes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeZip } from '../src/tools/zipWrite.ts';
import { readZip } from '../src/tools/zip.ts';
import { applyEditsToZip } from '../src/fix/applyFix.ts';
import { checkFixes } from '../src/agents/fixProposer.ts';
import { SCHEMAS } from '../src/schema/schemas.ts';
import type { FixProposalOutput } from '../src/schema/schemas.ts';
import type { FixProposerInput } from '../src/agents/types.ts';
import { validate } from '../src/schema/validate.ts';
import { makeZip } from './support/zipWriter.ts';
import type { AddressInfo } from 'node:net';
import { createServer } from '../src/server.ts';

const LIMITS = { maxEntries: 100, maxUncompressed: 1_000_000 };
const POOL_TS = 'export const pool = {\r\n  max: 100,\r\n  idleMs: 3000,\r\n};\r\n';
const FAULTY_LINE = '  max: 100,';
const FIXED_LINE = '  max: 10,';

function project(): Buffer {
  return makeZip([
    { path: 'svc/README.md', data: '# svc\n' },
    { path: 'svc/src/db/pool.ts', data: POOL_TS },
    { path: 'svc/src/index.ts', data: "import { pool } from './db/pool.ts';\nconsole.log(pool.max);\n", method: 0 },
    { path: 'svc/assets/logo.bin', data: new Uint8Array([0, 1, 2, 255, 254, 0, 7]) },
  ]);
}

test('writeZip output round-trips through readZip', () => {
  const entries = [
    { path: 'a.txt', data: new TextEncoder().encode('hello\n') },
    { path: 'dir/ünïcode name.ts', data: new TextEncoder().encode('const x = 1;\n'.repeat(500)) },
    { path: 'empty.txt', data: new Uint8Array(0) },
    { path: 'bin.dat', data: new Uint8Array([0, 255, 128, 3]) },
  ];
  const back = readZip(writeZip(entries), LIMITS);
  assert.deepEqual(back.map((e) => e.path), entries.map((e) => e.path));
  back.forEach((e, i) => assert.ok(Buffer.from(e.data).equals(Buffer.from(entries[i].data)), e.path));
});

test('applyEditsToZip changes only the faulty line; every other entry is byte-identical and in the same order', () => {
  const original = project();
  const before = readZip(original, LIMITS);
  const res = applyEditsToZip(original, [{ file: 'src/db/pool.ts', find: FAULTY_LINE, replace: FIXED_LINE }]);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.changed, ['svc/src/db/pool.ts']);
  const after = readZip(res.zip, LIMITS);
  assert.deepEqual(after.map((e) => e.path), before.map((e) => e.path));
  for (let i = 0; i < before.length; i++) {
    if (before[i].path === 'svc/src/db/pool.ts') continue;
    assert.ok(Buffer.from(after[i].data).equals(Buffer.from(before[i].data)), `${before[i].path} is unchanged`);
  }
  const fixed = Buffer.from(after[1].data).toString('utf8');
  // Only the faulty line differs, and the CRLF line endings are kept.
  assert.equal(fixed, POOL_TS.replace(FAULTY_LINE, FIXED_LINE));
  assert.ok(fixed.includes('  max: 10,\r\n'));
});

test('the full zip path also matches, and several edits to one file apply in order', () => {
  const res = applyEditsToZip(project(), [
    { file: 'svc/src/db/pool.ts', find: FAULTY_LINE, replace: FIXED_LINE },
    { file: './src\\db\\pool.ts', find: '  idleMs: 3000,', replace: '  idleMs: 30000,' },
  ]);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.changed, ['svc/src/db/pool.ts']);
  const text = Buffer.from(readZip(res.zip, LIMITS)[1].data).toString('utf8');
  assert.equal(text, 'export const pool = {\r\n  max: 10,\r\n  idleMs: 30000,\r\n};\r\n');
});

test('missing or non-unique find text and unknown files are reported, not applied', () => {
  const zip = makeZip([
    { path: 'a.ts', data: 'x = 1;\nx = 1;\n' },
    { path: 'b.ts', data: 'y = 2;\n' },
    { path: 'logo.bin', data: new Uint8Array([0xff, 0xfe, 0x00]) },
  ]);
  const none = applyEditsToZip(zip, [
    { file: 'a.ts', find: 'x = 1;', replace: 'x = 2;' },
    { file: 'b.ts', find: 'z = 3;', replace: 'z = 4;' },
    { file: 'c.ts', find: 'y', replace: 'z' },
    { file: '../b.ts', find: 'y', replace: 'z' },
    { file: 'logo.bin', find: 'a', replace: 'b' },
  ]);
  assert.deepEqual(none.changed, []);
  assert.equal(none.zip.length, 0, 'no zip when nothing applies');
  assert.equal(none.errors.length, 5);
  assert.match(none.errors[0], /more than once in a\.ts/);
  assert.match(none.errors[1], /not found in b\.ts/);
  assert.match(none.errors[2], /c\.ts is not in the zip/);
  assert.match(none.errors[3], /not in the zip/);
  assert.match(none.errors[4], /not a UTF-8 text file/);

  // One good edit next to a bad one: the good one applies, the bad one is listed.
  const some = applyEditsToZip(zip, [
    { file: 'b.ts', find: 'y = 2;', replace: 'y = 3;' },
    { file: 'a.ts', find: 'x = 1;', replace: 'x = 2;' },
  ]);
  assert.deepEqual(some.changed, ['b.ts']);
  assert.equal(some.errors.length, 1);
  const entries = readZip(some.zip, LIMITS);
  assert.equal(Buffer.from(entries[0].data).toString('utf8'), 'x = 1;\nx = 1;\n');
  assert.equal(Buffer.from(entries[1].data).toString('utf8'), 'y = 3;\n');
});

test('a broken zip gives an error and no zip', () => {
  const res = applyEditsToZip(Buffer.from('not a zip at all, not a zip at all'), [{ file: 'a.ts', find: 'a', replace: 'b' }]);
  assert.deepEqual(res.changed, []);
  assert.equal(res.zip.length, 0);
  assert.match(res.errors[0], /cannot be read/);
});

const HYP = { category: 'config' as const, service: 'api', summary: 's', confidence: 0.8, evidence: [{ file: 'src/db/pool.ts', line: 2, excerpt: 'max: 100' }] };

function fixesWith(edits: { file: string; find: string; replace: string }[]): FixProposalOutput {
  return { fixes: [{ hypothesisIndex: 0, title: 't', steps: ['s'], risk: 'low', edits }] };
}

test('checkFixes rejects edits to unknown files and find text that is missing or not unique', () => {
  const input: FixProposerInput = {
    hypotheses: [HYP],
    attachments: [],
    sourceFiles: [{ path: 'src/db/pool.ts', text: POOL_TS + '// max: 100,\n' }],
  };
  assert.deepEqual(checkFixes(input, fixesWith([{ file: 'src/db/pool.ts', find: 'idleMs: 3000', replace: 'idleMs: 1' }])), []);
  const errors = checkFixes(input, fixesWith([
    { file: 'src/other.ts', find: 'x', replace: 'y' },
    { file: 'src/db/pool.ts', find: 'max: 999', replace: 'max: 10' },
    { file: 'src/db/pool.ts', find: 'max: 100,', replace: 'max: 10,' },
  ]));
  assert.equal(errors.length, 3);
  assert.match(errors[0], /^\$\.fixes\[0\]\.edits\[0\]\.file: "src\/other\.ts" is not one of the given source files/);
  assert.match(errors[1], /^\$\.fixes\[0\]\.edits\[1\]\.find: .*does not occur/);
  assert.match(errors[2], /^\$\.fixes\[0\]\.edits\[2\]\.find: .*more than once/);

  // Without source files any edit is an error; without edits nothing changes.
  const plain: FixProposerInput = { hypotheses: [HYP], attachments: [] };
  assert.match(checkFixes(plain, fixesWith([{ file: 'a.ts', find: 'x', replace: 'y' }]))[0], /no source files were given/);
  assert.deepEqual(checkFixes(plain, { fixes: [{ hypothesisIndex: 0, title: 't', steps: ['s'], risk: 'low' }] }), []);
});

test('the schemas accept optional edits and reject malformed ones', () => {
  const ok = fixesWith([{ file: 'a.ts', find: 'x', replace: '' }]);
  assert.equal(validate(SCHEMAS.FixProposalOutput, ok).valid, true);
  assert.equal(validate(SCHEMAS.FixProposalOutput, fixesWith([{ file: '', find: 'x', replace: 'y' }])).valid, false);
  assert.equal(validate(SCHEMAS.FixProposalOutput, fixesWith([{ file: 'a', find: '', replace: 'y' }])).valid, false);
  const extra = { fixes: [{ hypothesisIndex: 0, title: 't', steps: ['s'], risk: 'low', edits: [{ file: 'a', find: 'x', replace: 'y', line: 3 }] }] };
  assert.equal(validate(SCHEMAS.FixProposalOutput, extra).valid, false);
  const many = fixesWith(Array.from({ length: 11 }, () => ({ file: 'a', find: 'x', replace: 'y' })));
  assert.equal(validate(SCHEMAS.FixProposalOutput, many).valid, false);
});

/** POST /api/fix through the real createServer (setup mode: this route needs no key and no model). */
async function postFix(zip: Buffer, edits: { file: string; find: string; replace: string }[]): Promise<{ status: number; headers: Headers; body: Buffer }> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  try {
    const { port } = srv.address() as AddressInfo;
    const r = await fetch(`http://127.0.0.1:${port}/api/fix`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zipBase64: zip.toString('base64'), edits }),
    });
    return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

const enc = new TextEncoder();
const API_PROJECT = [
  { path: 'app/package.json', data: enc.encode('{\n  "name": "app"\n}\n') },
  { path: 'app/src/lib/math.js', data: enc.encode('export function add(a, b) {\n  return a - b;\n}\n') },
  { path: 'app/src/index.js', data: enc.encode("import { add } from './lib/math.js';\nconsole.log(add(1, 2));\n") },
  { path: 'app/assets/icon.bin', data: new Uint8Array([0, 159, 146, 150, 255]) },
];

test('POST /api/fix: an uploaded project zip comes back with the faulty line fixed and every other entry byte-identical', async () => {
  const res = await postFix(writeZip(API_PROJECT), [{ file: 'src/lib/math.js', find: '  return a - b;', replace: '  return a + b;' }]);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  assert.match(res.headers.get('content-disposition') ?? '', /fixed\.zip/);
  assert.equal(res.headers.get('x-fix-changed'), 'app/src/lib/math.js');
  const after = readZip(res.body, LIMITS);
  assert.deepEqual(after.map((e) => e.path), API_PROJECT.map((e) => e.path));
  for (let i = 0; i < API_PROJECT.length; i++) {
    if (API_PROJECT[i].path === 'app/src/lib/math.js') continue;
    assert.ok(Buffer.from(after[i].data).equals(Buffer.from(API_PROJECT[i].data)), `${API_PROJECT[i].path} is unchanged`);
  }
  assert.equal(Buffer.from(after[1].data).toString('utf8'), 'export function add(a, b) {\n  return a + b;\n}\n');
});

test('POST /api/fix: a CRLF file is fixed by a multi-line LF edit and keeps its CRLF line endings', async () => {
  const zip = writeZip([
    { path: 'math.js', data: enc.encode('export function add(a, b) {\r\n  return a - b;\r\n}\r\n') },
    { path: 'other.txt', data: enc.encode('x\n') },
  ]);
  const res = await postFix(zip, [{ file: 'math.js', find: '{\n  return a - b;', replace: '{\n  return a + b;' }]);
  assert.equal(res.status, 200);
  const after = readZip(res.body, LIMITS);
  assert.equal(Buffer.from(after[0].data).toString('utf8'), 'export function add(a, b) {\r\n  return a + b;\r\n}\r\n');
  assert.equal(Buffer.from(after[1].data).toString('utf8'), 'x\n');
});

test('POST /api/fix: an edit holding a masked placeholder such as [SECRET_1] is refused with 422', async () => {
  const zip = writeZip([{ path: 'config.js', data: enc.encode("export const key = 'abc';\n") }]);
  const res = await postFix(zip, [{ file: 'config.js', find: "'abc'", replace: "'[SECRET_1]'" }]);
  assert.equal(res.status, 422);
  const body = JSON.parse(res.body.toString('utf8')) as { error: string; errors: string[] };
  assert.equal(body.errors.length, 1);
  assert.match(body.errors[0], /placeholder/);
});

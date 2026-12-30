import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readZip } from '../src/tools/zip.ts';
import { makeZip } from './support/zipWriter.ts';

const LIMITS = { maxEntries: 100, maxUncompressed: 1_000_000 };
const text = (d: Uint8Array): string => Buffer.from(d).toString('utf8');

test('reads stored and deflated entries and skips folders and encrypted entries', () => {
  const zip = makeZip([
    { path: 'proj/', data: '', method: 0 },
    { path: 'proj/a.txt', data: 'hello stored', method: 0 },
    { path: 'proj/src/b.js', data: 'const x = 1;\n'.repeat(50) },
    { path: 'proj/secret.bin', data: 'x', encrypted: true },
  ]);
  const entries = readZip(zip, LIMITS);
  assert.deepEqual(entries.map((e) => e.path), ['proj/a.txt', 'proj/src/b.js']);
  assert.equal(text(entries[0].data), 'hello stored');
  assert.equal(text(entries[1].data), 'const x = 1;\n'.repeat(50));
});

test('an empty archive gives no entries', () => {
  assert.deepEqual(readZip(makeZip([]), LIMITS), []);
});

test('malformed input throws bad zip', () => {
  assert.throws(() => readZip(new Uint8Array(10), LIMITS), /^Error: bad zip: /);
  assert.throws(() => readZip(Buffer.from('this is not a zip file at all, just some text'), LIMITS), /bad zip: no end-of-central-directory/);
  const zip = makeZip([{ path: 'a.txt', data: 'abc' }]);
  // Truncate the data region: the central directory now points past the end.
  const broken = Buffer.concat([zip.subarray(0, 20), zip.subarray(zip.length - 22)]);
  assert.throws(() => readZip(broken, LIMITS), /bad zip: /);
});

test('a corrupted data byte is rejected by the CRC32 check', () => {
  const zip = makeZip([{ path: 'src/a.js', data: 'const total = 42;\n', method: 0 }]);
  assert.equal(readZip(zip, LIMITS).length, 1);
  // Stored entry: data starts after the 30-byte local header and the name.
  const dataStart = 30 + Buffer.byteLength('src/a.js');
  zip[dataStart + 6] ^= 0x01;
  assert.throws(() => readZip(zip, LIMITS), /^Error: bad zip: crc mismatch in src\/a\.js$/);
});

test('zip64 is rejected', () => {
  const zip = makeZip([{ path: 'a.txt', data: 'abc' }]);
  zip.writeUInt16LE(0xffff, zip.length - 22 + 10);
  assert.throws(() => readZip(zip, LIMITS), /bad zip: zip64/);
});

test('the entry limit is enforced', () => {
  const zip = makeZip([1, 2, 3].map((n) => ({ path: `f${n}.txt`, data: 'x' })));
  assert.throws(() => readZip(zip, { ...LIMITS, maxEntries: 2 }), /bad zip: too many entries/);
});

test('zip bomb guard counts the real inflated bytes, not the declared size', () => {
  const big = 'A'.repeat(200_000);
  const lying = makeZip([{ path: 'bomb.txt', data: big, declaredSize: 10 }]);
  assert.throws(() => readZip(lying, { ...LIMITS, maxUncompressed: 50_000 }), /bad zip: uncompressed size is over the limit/);
  const honest = makeZip([{ path: 'a.txt', data: big }, { path: 'b.txt', data: big }]);
  assert.throws(() => readZip(honest, { ...LIMITS, maxUncompressed: 300_000 }), /over the limit/);
  assert.equal(readZip(honest, { ...LIMITS, maxUncompressed: 400_000 }).length, 2);
});

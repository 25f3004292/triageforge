// CLI --src reading (readSources in src/cli.ts): folder walk, ignored vendor folders,
// binary and non-UTF-8 skips, .zip as zipBase64, and unreadable paths. No network, no model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSources, runCli } from '../src/cli.ts';
import { makeZip } from './support/zipWriter.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'triageforge-cli-src-'));
}

test('a --src folder yields relative forward-slash paths and skips node_modules, binary and non-UTF-8 files', async () => {
  const dir = tempDir();
  try {
    mkdirSync(join(dir, 'src', 'lib'), { recursive: true });
    mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(dir, 'src', 'a.js'), 'module.exports = 1;\n');
    writeFileSync(join(dir, 'src', 'lib', 'b.js'), 'module.exports = 2;\n');
    writeFileSync(join(dir, 'node_modules', 'x', 'index.js'), 'module.exports = {};\n');
    writeFileSync(join(dir, 'image.bin'), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]));
    writeFileSync(join(dir, 'latin.txt'), Buffer.from([0x61, 0xc3, 0x28, 0x0a]));

    const notes: string[] = [];
    const sources = await readSources([dir], (t) => notes.push(t));

    assert.deepEqual(
      sources.map((s) => s.path),
      ['src/a.js', 'src/lib/b.js'],
    );
    assert.ok(sources.every((s) => !s.path.includes('\\') && !s.path.startsWith('/')));
    assert.deepEqual(sources[0], { path: 'src/a.js', content: 'module.exports = 1;\n' });
    assert.deepEqual(notes.sort(), [
      `skipped ${join(dir, 'image.bin')}: binary`,
      `skipped ${join(dir, 'latin.txt')}: binary`,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a --src .zip becomes one zipBase64 item named after the file', async () => {
  const dir = tempDir();
  try {
    const zip = makeZip([{ path: 'proj/src/a.js', data: 'module.exports = 1;\n' }]);
    const zipPath = join(dir, 'Proj.ZIP');
    writeFileSync(zipPath, zip);
    const sources = await readSources([zipPath]);
    assert.deepEqual(sources, [{ path: 'Proj.ZIP', zipBase64: zip.toString('base64') }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a single --src file keeps only its file name', async () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'one.ts');
    writeFileSync(file, 'export const x = 1;\n');
    assert.deepEqual(await readSources([file]), [{ path: 'one.ts', content: 'export const x = 1;\n' }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unreadable --src path rejects with a message naming the path', async () => {
  const missing = join(tmpdir(), 'triageforge-no-such-dir-' + process.pid, 'nope');
  await assert.rejects(readSources([missing]), (e: Error) => {
    assert.ok(e.message.startsWith(`cannot read --src ${missing}:`), e.message);
    return true;
  });
});

test('runCli exits non-zero with the --src message for a missing path, and 2 for a missing --src value', async () => {
  const dir = tempDir();
  try {
    const log = join(dir, 'app.log');
    writeFileSync(log, 'ERROR boom\n');
    const missing = join(dir, 'missing-src');
    const errs: string[] = [];
    const deps = { out: () => {}, err: (t: string) => errs.push(t), fetch: () => Promise.reject(new Error('no network in this test')) };
    const code = await runCli([log, '--src', missing], { GEMINI_API_KEY: 'test-key-not-real' }, deps);
    assert.equal(code, 1);
    assert.ok(errs.some((e) => e.startsWith(`cannot read --src ${missing}:`)), errs.join('\n'));

    errs.length = 0;
    assert.equal(await runCli([log, '--src='], { GEMINI_API_KEY: 'test-key-not-real' }, deps), 2);
    assert.ok(errs.every((e) => /Usage/.test(e)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

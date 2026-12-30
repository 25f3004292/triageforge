import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { SOURCE_LIMITS, buildSourceTree, normalizeSourcePath, resolveSourcePath } from '../src/tools/sourceFiles.ts';
import type { SourceTree } from '../src/tools/sourceFiles.ts';
import { SOURCE_TOOL_DECLARATIONS, createSourceToolbox, mergeToolboxes } from '../src/tools/sourceTools.ts';
import { AGENT_TOOL_DECLARATIONS, TOOL_RESULT_MAX_CHARS, createAgentToolbox } from '../src/tools/agentTools.ts';
import { parseLogBundle } from '../src/tools/logParser.ts';
import { makeZip } from './support/zipWriter.ts';

type Json = Record<string, any>;

describe('normalizeSourcePath', () => {
  test('keeps folders and cleans separators', () => {
    assert.equal(normalizeSourcePath('src/orders/total.js'), 'src/orders/total.js');
    assert.equal(normalizeSourcePath('src\\orders\\total.js'), 'src/orders/total.js');
    assert.equal(normalizeSourcePath('./src//a.js'), 'src/a.js');
  });
  test('rejects unsafe paths', () => {
    for (const p of ['', '../etc/passwd', 'src/../../x', '/etc/passwd', 'C:\\Windows\\x.js', 'c:x.js', 'a\u0000b', '\\\\server\\share\\x']) {
      assert.equal(normalizeSourcePath(p), null, JSON.stringify(p));
    }
  });
});

describe('buildSourceTree', () => {
  test('plain files: filters, limits, duplicates and reserved names', () => {
    const tree = buildSourceTree(
      [
        { path: 'src/a.js', content: 'line 1\nline 2\n' },
        { path: 'src/a.js', content: 'second copy' },
        { path: 'node_modules/x/index.js', content: 'x' },
        { path: '../escape.js', content: 'x' },
        { path: 'bin.dat', content: 'ab\u0000cd' },
        { path: 'big.js', content: 'x'.repeat(SOURCE_LIMITS.maxFileChars + 1) },
        { path: 'app.log', content: 'clash' },
        { path: 'b.py', content: '\u001b[31mred\u001b[0m\r\nok' },
      ],
      SOURCE_LIMITS,
      ['app.log'],
    );
    assert.deepEqual(tree.files, [
      { path: 'src/a.js', text: 'line 1\nline 2\n', lines: 2 },
      { path: 'b.py', text: 'red\nok', lines: 2 },
    ]);
    assert.deepEqual(tree.skipped, [
      { path: 'src/a.js', reason: 'name_clash' },
      { path: 'node_modules/x/index.js', reason: 'ignored_dir' },
      { path: '../escape.js', reason: 'unsafe_path' },
      { path: 'bin.dat', reason: 'binary' },
      { path: 'big.js', reason: 'too_large' },
      { path: 'app.log', reason: 'name_clash' },
    ]);
    assert.equal(tree.truncated, false);
  });

  test('file count and total size limits set truncated', () => {
    const inputs = [1, 2, 3].map((n) => ({ path: `f${n}.js`, content: 'abcd' }));
    const byCount = buildSourceTree(inputs, { ...SOURCE_LIMITS, maxFiles: 2 });
    assert.deepEqual(byCount.files.map((f) => f.path), ['f1.js', 'f2.js']);
    assert.deepEqual(byCount.skipped, [{ path: 'f3.js', reason: 'limit' }]);
    assert.equal(byCount.truncated, true);
    const bySize = buildSourceTree(inputs, { ...SOURCE_LIMITS, maxTotalChars: 9 });
    assert.equal(bySize.files.length, 2);
    assert.equal(bySize.truncated, true);
  });

  test('zips: shared root folder removed, vendor folders and binaries skipped', () => {
    const zip = makeZip([
      { path: 'shop/', data: '', method: 0 },
      { path: 'shop/src/orders/total.js', data: 'a\nb\nc\n' },
      { path: 'shop/README.md', data: '# shop', method: 0 },
      { path: 'shop/node_modules/lib/index.js', data: 'x' },
      { path: 'shop/logo.png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 1]) },
      { path: 'shop/latin1.txt', data: new Uint8Array([0x63, 0x61, 0x66, 0xe9]) },
    ]);
    const tree = buildSourceTree([{ path: 'shop.zip', zipBase64: zip.toString('base64') }]);
    assert.deepEqual(tree.files.map((f) => [f.path, f.lines]), [['src/orders/total.js', 3], ['README.md', 1]]);
    assert.deepEqual(tree.skipped, [
      { path: 'node_modules/lib/index.js', reason: 'ignored_dir' },
      { path: 'logo.png', reason: 'binary' },
      { path: 'latin1.txt', reason: 'binary' },
    ]);
  });

  test('a zip without a single root keeps its paths; unsafe zip paths are skipped', () => {
    const zip = makeZip([
      { path: 'a/x.js', data: 'x' },
      { path: 'b/y.js', data: 'y' },
      { path: '../evil.js', data: 'z' },
    ]);
    const tree = buildSourceTree([{ path: 'p.zip', zipBase64: zip.toString('base64') }]);
    assert.deepEqual(tree.files.map((f) => f.path), ['a/x.js', 'b/y.js']);
    assert.deepEqual(tree.skipped, [{ path: '../evil.js', reason: 'unsafe_path' }]);
  });

  test('a bad zip is listed, never thrown', () => {
    const tree = buildSourceTree([
      { path: 'broken.zip', zipBase64: Buffer.from('not a zip').toString('base64') },
      { path: 'ok.js', content: 'ok' },
      null as unknown as { path: string },
    ]);
    assert.deepEqual(tree.files.map((f) => f.path), ['ok.js']);
    assert.deepEqual(tree.skipped.map((s) => s.reason), ['bad_zip', 'unsafe_path']);
    assert.deepEqual(buildSourceTree(undefined as unknown as []), { files: [], skipped: [], truncated: false });
  });
});

function treeOf(files: Record<string, string>): SourceTree {
  return buildSourceTree(Object.entries(files).map(([path, content]) => ({ path, content })));
}

describe('resolveSourcePath', () => {
  const tree = treeOf({ 'src/orders/total.js': 'x', 'src/server.js': 'y', 'lib/server.js': 'z' });
  test('exact and lenient matches', () => {
    for (const p of [
      'src/orders/total.js',
      '/app/src/orders/total.js',
      '/app/src/orders/total.js:7:39',
      'file:///app/src/orders/total.js',
      'webpack:///src/orders/total.js',
      'C:\\app\\src\\orders\\total.js:7',
      'orders/total.js',
      'total.js',
    ]) {
      const r = resolveSourcePath(tree, p);
      assert.equal(r.file?.path, 'src/orders/total.js', p);
    }
  });
  test('ambiguous and unknown paths', () => {
    assert.deepEqual(resolveSourcePath(tree, 'server.js'), { file: null, candidates: ['src/server.js', 'lib/server.js'] });
    assert.deepEqual(resolveSourcePath(tree, 'otal.js'), { file: null, candidates: [] });
    assert.deepEqual(resolveSourcePath(tree, ''), { file: null, candidates: [] });
  });
});

describe('source tools', () => {
  const longFile = Array.from({ length: 300 }, (_, i) => `line ${i + 1} ` + 'x'.repeat(i === 4 ? 400 : 10)).join('\n');
  const tree = treeOf({ 'src/orders/total.js': 'a\nb\nc\n', 'src/long.js': longFile, 'docs/Guide.md': '# hi' });
  const box = createSourceToolbox(tree);
  const ok = (name: string, args: unknown): Json => {
    const r = box.run(name, args);
    assert.ok(r.ok, JSON.stringify(r));
    return r.result as Json;
  };
  const err = (name: string, args: unknown): string => {
    const r = box.run(name, args);
    assert.ok(!r.ok);
    return r.error;
  };

  test('declarations', () => {
    assert.deepEqual(SOURCE_TOOL_DECLARATIONS.map((d) => d.name), ['list_source_files', 'read_source_file']);
    assert.equal(box.declarations, SOURCE_TOOL_DECLARATIONS);
  });

  test('list_source_files', () => {
    assert.deepEqual(ok('list_source_files', undefined), {
      total: 3,
      files: [{ path: 'src/orders/total.js', lines: 3 }, { path: 'src/long.js', lines: 300 }, { path: 'docs/Guide.md', lines: 1 }],
      truncated: false,
    });
    assert.deepEqual(ok('list_source_files', { contains: 'GUIDE' }), { total: 1, files: [{ path: 'docs/Guide.md', lines: 1 }], truncated: false });
    assert.deepEqual(ok('list_source_files', { max: 1 }).truncated, true);
    assert.match(err('list_source_files', { max: 0 }), /max must be an integer from 1 to 200/);
    assert.match(err('list_source_files', { contains: '' }), /contains must be a string/);
    assert.match(err('list_source_files', [1]), /arguments must be an object/);
  });

  test('read_source_file windows', () => {
    assert.deepEqual(ok('read_source_file', { path: 'src/orders/total.js' }), {
      path: 'src/orders/total.js', totalLines: 3, startLine: 1, endLine: 3,
      lines: [{ n: 1, text: 'a' }, { n: 2, text: 'b' }, { n: 3, text: 'c' }], nextStartLine: null,
    });
    const lenient = ok('read_source_file', { path: '/app/src/orders/total.js:2', startLine: 2, endLine: 2 });
    assert.deepEqual(lenient.lines, [{ n: 2, text: 'b' }]);
    assert.equal(lenient.nextStartLine, 3);

    const first = ok('read_source_file', { path: 'src/long.js', startLine: 200, endLine: 210 });
    assert.equal(first.startLine, 200);
    assert.equal(first.endLine, 210);
    assert.equal(first.lines.length, 11);
    assert.equal(first.nextStartLine, 211);

    const clamped = ok('read_source_file', { path: 'src/long.js', startLine: 250, endLine: 999 });
    assert.equal(clamped.endLine, 300);
    assert.equal(clamped.nextStartLine, null);

    const capped = ok('read_source_file', { path: 'src/long.js', startLine: 5, endLine: 5 });
    assert.equal(capped.lines[0].text.length, 300 + ' …[truncated]'.length);
    assert.ok(capped.lines[0].text.endsWith(' …[truncated]'));
  });

  test('read_source_file trims to the result size and points at the next line', () => {
    const big = treeOf({ 'big.js': Array.from({ length: 200 }, (_, i) => `${i + 1}:` + 'y'.repeat(200)).join('\n') });
    const r = createSourceToolbox(big).run('read_source_file', { path: 'big.js' });
    assert.ok(r.ok);
    const res = r.result as Json;
    assert.ok(JSON.stringify(res).length <= TOOL_RESULT_MAX_CHARS);
    assert.equal(res.truncated, true);
    assert.ok(res.lines.length < 120 && res.lines.length > 0);
    assert.equal(res.endLine, res.lines[res.lines.length - 1].n);
    assert.equal(res.nextStartLine, res.endLine + 1);
  });

  test('read_source_file errors', () => {
    assert.equal(err('read_source_file', { path: 'nope.js' }), 'read_source_file: no source file matches nope.js; call list_source_files');
    assert.match(err('read_source_file', { path: 'src/orders/total.js', startLine: 9 }), /startLine 9 is past the end of src\/orders\/total.js \(it has 3 lines\)/);
    assert.match(err('read_source_file', { path: 'src/orders/total.js', startLine: 3, endLine: 2 }), /endLine must be an integer of at least startLine/);
    assert.match(err('read_source_file', { path: 'src/orders/total.js', startLine: 0 }), /startLine must be an integer of at least 1/);
    assert.match(err('read_source_file', {}), /path must be a string/);
    const amb = createSourceToolbox(treeOf({ 'a/x.js': '1', 'b/x.js': '2' }));
    const r = amb.run('read_source_file', { path: 'x.js' });
    assert.ok(!r.ok && /matches several source files: a\/x.js, b\/x.js/.test(r.error));
    assert.equal(err('nope_tool', {}), 'unknown tool nope_tool');
  });

  test('mergeToolboxes routes calls and rejects duplicate names', () => {
    const logBox = createAgentToolbox(parseLogBundle([{ name: 'a.log', content: '2026-12-21T09:00:00Z ERROR [api] boom' }]), [], (h) => h);
    const merged = mergeToolboxes(logBox, box);
    assert.deepEqual(merged.declarations.map((d) => d.name), [...AGENT_TOOL_DECLARATIONS.map((d) => d.name), 'list_source_files', 'read_source_file']);
    const grep = merged.run('grep_logs', { patterns: ['boom'] });
    assert.ok(grep.ok && (grep.result as Json).total === 1);
    const read = merged.run('read_source_file', { path: 'src/orders/total.js' });
    assert.ok(read.ok && (read.result as Json).totalLines === 3);
    assert.deepEqual(merged.run('other', {}), { ok: false, error: 'unknown tool other' });
    assert.throws(() => mergeToolboxes(box, createSourceToolbox(tree)), /list_source_files is declared twice/);
  });
});

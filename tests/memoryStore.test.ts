import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/memory/store.ts';
import type { MemorySnapshot } from '../src/memory/store.ts';

describe('MemoryStore', () => {
  test('set/get/has with versions, writer and step', () => {
    let step = 3;
    const m = new MemoryStore('run-1', () => step);
    assert.equal(m.has('tool:parse_logs'), false);
    assert.equal(m.get('tool:parse_logs'), undefined);

    const w1 = m.set('tool:parse_logs', { files: 2 }, 'parse_logs');
    assert.deepEqual(w1, { key: 'tool:parse_logs', version: 1, writer: 'parse_logs', step: 3, value: { files: 2 } });
    step = 7;
    const w2 = m.set('tool:parse_logs', { files: 3 }, 'parse_logs');
    assert.equal(w2.version, 2);
    assert.equal(w2.step, 7);
    assert.equal(m.has('tool:parse_logs'), true);
    assert.deepEqual(m.get('tool:parse_logs'), { files: 3 });
  });

  test('default step is 0 and versions are per key', () => {
    const m = new MemoryStore('run-1');
    m.set('a', [1], 'x');
    m.set('b', [2], 'y');
    m.set('a', [3], 'x');
    assert.deepEqual(m.history('a').map((w) => [w.version, w.step]), [[1, 0], [2, 0]]);
    assert.equal(m.history('b')[0].version, 1);
    assert.deepEqual(m.history('missing'), []);
  });

  test('keys are in first-write order', () => {
    const m = new MemoryStore('r');
    m.set('agent:router', {}, 'router');
    m.set('tool:parse_logs', {}, 'parse_logs');
    m.set('agent:router', { again: true }, 'router');
    m.set('verify:0', {}, 'orchestrator');
    assert.deepEqual(m.keys(), ['agent:router', 'tool:parse_logs', 'verify:0']);
  });

  test('values are deep-copied in and out', () => {
    const m = new MemoryStore('r');
    const input = { nested: { list: [1, 2] } };
    const w = m.set('k', input, 'w');
    input.nested.list.push(3);
    (w.value as { nested: { list: number[] } }).nested.list.push(4);
    const got = m.get<{ nested: { list: number[] } }>('k');
    assert.deepEqual(got, { nested: { list: [1, 2] } });
    got!.nested.list.push(5);
    m.history('k')[0].value = null;
    m.snapshot().writes[0].value = null;
    assert.deepEqual(m.get('k'), { nested: { list: [1, 2] } });
  });

  test('non-object values are normalised like trace values', () => {
    const m = new MemoryStore('r');
    m.set('n', 5, 'w');
    m.set('u', undefined, 'w');
    m.set('s', 'text', 'w');
    assert.deepEqual(m.get('n'), { value: 5 });
    assert.equal(m.get('u'), null);
    assert.deepEqual(m.get('s'), { value: 'text' });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    m.set('c', cyclic, 'w');
    assert.deepEqual(m.get('c'), { unserializable: true });
  });

  test('state persists across steps and survives snapshot/restore', () => {
    let step = 0;
    const m = new MemoryStore('run-9', () => step);
    step = 1;
    m.set('tool:parse_logs', { errors: 4 }, 'parse_logs');
    step = 2;
    m.set('agent:router', { categories: ['config'] }, 'router');
    step = 5;
    m.set('agent:router', { categories: ['disk'] }, 'router');

    const snap = m.snapshot();
    assert.equal(snap.runId, 'run-9');
    assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);
    assert.equal(snap.writes.length, 3);

    const restored = MemoryStore.restore(JSON.parse(JSON.stringify(snap)) as MemorySnapshot, () => 10);
    assert.deepEqual(restored.snapshot(), snap);
    assert.deepEqual(restored.keys(), ['tool:parse_logs', 'agent:router']);
    assert.deepEqual(restored.get('agent:router'), { categories: ['disk'] });
    assert.deepEqual(restored.history('agent:router').map((w) => w.step), [2, 5]);

    const w = restored.set('agent:router', { categories: ['memory'] }, 'router');
    assert.equal(w.version, 3);
    assert.equal(w.step, 10);
    // The original store is unaffected.
    assert.equal(m.history('agent:router').length, 2);
  });

  test('restore throws TypeError on malformed snapshots', () => {
    const good = { key: 'k', version: 1, writer: 'w', step: 0, value: {} };
    const bad: unknown[] = [
      null,
      'snapshot',
      {},
      { runId: 1, writes: [] },
      { runId: 'r', writes: {} },
      { runId: 'r', writes: [null] },
      { runId: 'r', writes: [{ ...good, key: 3 }] },
      { runId: 'r', writes: [{ ...good, writer: undefined }] },
      { runId: 'r', writes: [{ ...good, version: 1.5 }] },
      { runId: 'r', writes: [{ ...good, step: 'x' }] },
      { runId: 'r', writes: [{ ...good, value: 4 }] },
      { runId: 'r', writes: [{ ...good, version: 2 }] },
      { runId: 'r', writes: [good, { ...good }] },
    ];
    for (const s of bad) assert.throws(() => MemoryStore.restore(s as MemorySnapshot), TypeError, JSON.stringify(s));
    assert.doesNotThrow(() => MemoryStore.restore({ runId: 'r', writes: [good, { ...good, version: 2 }] }));
  });
});

// A bug in the service's own code has its own category, and the log tools find its signal.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseLogBundle } from '../src/tools/logParser.ts';
import { categoryPatterns, correlateTimeline } from '../src/tools/verifyTools.ts';

const SAMPLES = [
  ['data/try-samples/node-ts/logs/app.log', 'checkout'],
  ['data/try-samples/python/logs/worker.log', 'billing'],
] as const;

test('the bundled failing projects show a code signal on the first error', () => {
  for (const [path, service] of SAMPLES) {
    const name = path.split('/').at(-1)!;
    const bundle = parseLogBundle([{ name, content: readFileSync(new URL('../' + path, import.meta.url), 'utf8') }]);
    const t = correlateTimeline(bundle, { category: 'code', service });
    assert.notEqual(t.firstSignal, null, path);
    assert.equal(t.signalBeforeFirstError, true, path);
  }
});

test('failures of a disk, the memory or another service are not code signals', () => {
  const is = (line: string): boolean => categoryPatterns('code').some((re) => re.test(line));
  for (const line of ['write failed: no space left on device', 'java.lang.OutOfMemoryError: Java heap space', 'connect ECONNREFUSED 10.0.0.5:5432', 'upstream timed out', 'certificate has expired']) {
    assert.equal(is(line), false, line);
  }
  assert.equal(is('panic: runtime error: index out of range [3] with length 3'), true);
});

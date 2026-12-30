// The held-out incidents of the eval, and the parts that keep an agent from doing its work twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trimExcerpts } from '../src/agents/base.ts';
import { CATEGORY_GUIDE } from '../src/agents/categories.ts';
import { CATEGORIES, EXCERPT_MAX } from '../src/schema/schemas.ts';
import { categoryPatterns } from '../src/tools/verifyTools.ts';
import { parseLogBundle } from '../src/tools/logParser.ts';

const root = fileURLToPath(new URL('../eval/heldout/', import.meta.url));

test('every held-out incident is labelled, marked and parsed as its expected.json says', () => {
  const ids = readdirSync(root);
  assert.equal(ids.length, 6);
  const seen = new Set<string>();
  for (const id of ids) {
    const expected = JSON.parse(readFileSync(join(root, id, 'expected.json'), 'utf8'));
    assert.equal(expected.heldOut, true, id);
    const names = readdirSync(join(root, id)).filter((n) => n !== 'expected.json');
    const bundle = parseLogBundle(names.map((name) => ({ name, content: readFileSync(join(root, id, name), 'utf8') })));
    assert.deepEqual(names.slice().sort(), Object.keys(expected.files).sort(), id);
    names.forEach((name, i) => {
      assert.equal(bundle.files[i].stats.entries, expected.files[name].entries, `${id}/${name} entries`);
      assert.equal(bundle.files[i].stats.errors, expected.files[name].errors, `${id}/${name} errors`);
    });
    assert.ok(bundle.services.includes(expected.rootCause.service), id);
    const text = names.map((n) => readFileSync(join(root, id, n), 'utf8')).join('\n');
    for (const key of expected.keyErrorSubstrings) assert.ok(text.includes(key), `${id}: ${key}`);
    seen.add(expected.rootCause.category);
  }
  assert.equal(seen.size, 6, 'one incident per category');
});

test('no held-out or bundled incident is hinted at in the category guide', () => {
  for (const word of ['redis', 'EMFILE', 'mail', 'DB_NAME', 'heap', 'warehouse', 'access.log']) assert.ok(!CATEGORY_GUIDE.includes(word), word);
  for (const c of CATEGORIES) assert.ok(CATEGORY_GUIDE.includes(`${c}:`), c);
});

test('quotes that are too long are cut, everything else stays', () => {
  const long = 'x'.repeat(EXCERPT_MAX + 50);
  assert.deepEqual(trimExcerpts({ a: [{ excerpt: long, line: 3, summary: long }], b: null }), {
    a: [{ excerpt: 'x'.repeat(EXCERPT_MAX), line: 3, summary: long }],
    b: null,
  });
});

test('the fixed signal patterns know the common wording of each failure', () => {
  const lines = {
    dependency: ['pay-api answered 502 Bad Gateway', 'call to stock timed out after 5s', 'connect ECONNREFUSED 10.0.0.1:80', 'circuit breaker open'],
    'resource-exhaustion': ['accept: too many open files', 'worker pool is full'],
    config: ['getaddrinfo ENOTFOUND pg-man', 'schema "x" does not exist'],
  } as const;
  for (const [category, texts] of Object.entries(lines)) {
    for (const text of texts) assert.ok(categoryPatterns(category as keyof typeof lines).some((re) => re.test(text)), `${category}: ${text}`);
  }
});

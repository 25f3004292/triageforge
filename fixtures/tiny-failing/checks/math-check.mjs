import { test } from 'node:test';
import assert from 'node:assert/strict';
import { add, multiply } from '../src/math.mjs';

test('multiply', () => {
  assert.equal(multiply(3, 4), 12);
});

test('add', () => {
  assert.equal(add(2, 3), 5);
});

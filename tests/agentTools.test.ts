// The agents' own tool registry (src/tools/agentTools.ts): declarations, argument
// validation (bad args give {ok:false,error}, never a throw), the hit filter,
// result truncation and the per-run budget.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_TOOL_DECLARATIONS,
  DEFAULT_MAX_RUN_TOKENS,
  MAX_TOOL_CALLS_PER_AGENT,
  TOOL_RESULT_MAX_CHARS,
  createAgentToolbox,
  createToolBudget,
} from '../src/tools/agentTools.ts';
import { parseLogBundle } from '../src/tools/logParser.ts';
import type { LogHit } from '../src/tools/verifyTools.ts';
import type { Attachment } from '../src/agents/types.ts';

function ts(i: number): string {
  return `2026-12-20T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`;
}

const lines: string[] = [];
lines.push(`${ts(0)} INFO [api] Config reloaded: WORKERS=16 (was 4)`);
for (let i = 1; i <= 60; i++) {
  lines.push(`${ts(i)} ERROR [api] remaining connection slots are reserved WORKERS=16 request ${i} ${'x'.repeat(200)}`);
}
lines.push(`${ts(61)} ERROR [db] too many clients already`);
const BUNDLE = parseLogBundle([{ name: 'api.log', content: lines.join('\n') + '\n' }]);
const DIFF: Attachment = { name: 'config.diff', text: '--- a/app.env\n+++ b/app.env\n-WORKERS=4\n+WORKERS=16\n' };

const marked: LogHit[] = [];
const filterHit = (h: LogHit): LogHit => {
  marked.push(h);
  return { ...h, text: '[filtered] ' + h.text.slice(0, 20) };
};
const box = createAgentToolbox(BUNDLE, [DIFF], filterHit);

describe('agent tool declarations', () => {
  test('three tools; check_config_diff has no parameters', () => {
    assert.deepEqual(box.declarations.map((d) => d.name), ['grep_logs', 'correlate_timeline', 'check_config_diff']);
    assert.equal(box.declarations, AGENT_TOOL_DECLARATIONS);
    assert.ok(!('parameters' in box.declarations[2]));
    assert.deepEqual((box.declarations[0].parameters as { required: string[] }).required, ['patterns']);
    assert.deepEqual((box.declarations[1].parameters as { required: string[] }).required, ['category', 'service']);
  });
});

describe('grep_logs', () => {
  test('literal, case-insensitive search; every hit goes through filterHit', () => {
    marked.length = 0;
    const res = box.run('grep_logs', { patterns: ['TOO MANY CLIENTS', 'a.b'], max: 5 });
    assert.ok(res.ok);
    assert.equal(res.result.total, 1);
    const matches = res.result.matches as LogHit[];
    assert.equal(matches.length, 1);
    assert.equal(matches[0].service, 'db');
    assert.match(matches[0].text, /^\[filtered\] /);
    assert.equal(marked.length, 1);
  });

  test('service filter and default max of 10', () => {
    const res = box.run('grep_logs', { patterns: ['connection slots'], service: 'api' });
    assert.ok(res.ok);
    assert.equal(res.result.total, 60);
    assert.equal((res.result.matches as unknown[]).length, 10);
    assert.equal(res.result.truncated, true);
    const none = box.run('grep_logs', { patterns: ['connection slots'], service: 'db' });
    assert.ok(none.ok);
    assert.equal(none.result.total, 0);
  });

  test('bad arguments give an error result, never a throw', () => {
    const bad: unknown[] = [
      {},
      { patterns: [] },
      { patterns: 'connection' },
      { patterns: [''] },
      { patterns: ['x'.repeat(201)] },
      { patterns: Array.from({ length: 21 }, (_, i) => 'p' + i) },
      { patterns: [42] },
      { patterns: ['a'], max: 0 },
      { patterns: ['a'], max: 51 },
      { patterns: ['a'], max: 2.5 },
      { patterns: ['a'], max: '5' },
      { patterns: ['a'], service: 7 },
      'not an object',
      [1, 2],
    ];
    for (const args of bad) {
      const res = box.run('grep_logs', args);
      assert.equal(res.ok, false, `rejected: ${JSON.stringify(args)}`);
      if (!res.ok) assert.match(res.error, /grep_logs/);
    }
    assert.ok(box.run('grep_logs', { patterns: ['x'.repeat(200)], max: 50 }).ok);
  });

  test('a result longer than TOOL_RESULT_MAX_CHARS is trimmed and marked truncated', () => {
    const wide = createAgentToolbox(BUNDLE, [DIFF], (h) => h);
    const res = wide.run('grep_logs', { patterns: ['connection slots'], max: 50 });
    assert.ok(res.ok);
    const json = JSON.stringify(res.result);
    assert.ok(json.length <= TOOL_RESULT_MAX_CHARS, `${json.length} chars`);
    assert.equal(res.result.truncated, true);
    assert.equal(res.result.total, 60);
    const n = (res.result.matches as unknown[]).length;
    assert.ok(n > 0 && n < 50, `${n} matches kept`);
  });
});

describe('correlate_timeline', () => {
  test('runs correlateTimeline for a valid category and service', () => {
    const res = box.run('correlate_timeline', { category: 'resource-exhaustion', service: 'api' });
    assert.ok(res.ok);
    assert.equal(res.result.firstError, ts(1));
    assert.equal(res.result.firstChange, ts(0));
    assert.equal(res.result.changeBeforeFirstError, true);
  });

  test('rejects an unknown category or a missing service', () => {
    for (const args of [{ category: 'aliens', service: 'api' }, { category: 'config' }, { service: 'api' }, null]) {
      const res = box.run('correlate_timeline', args);
      assert.equal(res.ok, false, JSON.stringify(args));
    }
  });
});

describe('check_config_diff and unknown tools', () => {
  test('check_config_diff reads the diff attachment and filters its hits', () => {
    const res = box.run('check_config_diff', {});
    assert.ok(res.ok);
    assert.equal(res.result.hasDiff, true);
    assert.ok((res.result.changedKeys as string[]).includes('WORKERS'));
    for (const h of res.result.matchingErrors as LogHit[]) assert.match(h.text, /^\[filtered\] /);
    // Gemini may send no args at all for a tool without parameters.
    assert.ok(box.run('check_config_diff', undefined).ok);
  });

  test('an unknown name gives an error', () => {
    assert.deepEqual(box.run('rm_rf', {}), { ok: false, error: 'unknown tool rm_rf' });
  });
});

describe('createToolBudget', () => {
  test('defaults and overrides', () => {
    assert.deepEqual(createToolBudget(), {
      maxCallsPerAgent: MAX_TOOL_CALLS_PER_AGENT,
      maxRunTokens: DEFAULT_MAX_RUN_TOKENS,
      usedTokens: 0,
      callsByAgent: {},
      limitsRecorded: {},
    });
    assert.equal(MAX_TOOL_CALLS_PER_AGENT, 6);
    assert.equal(DEFAULT_MAX_RUN_TOKENS, 200000);
    const b = createToolBudget(500, 2);
    assert.equal(b.maxRunTokens, 500);
    assert.equal(b.maxCallsPerAgent, 2);
    assert.equal(createToolBudget(0).maxRunTokens, DEFAULT_MAX_RUN_TOKENS);
    assert.equal(createToolBudget(Number.NaN).maxRunTokens, DEFAULT_MAX_RUN_TOKENS);
  });
});

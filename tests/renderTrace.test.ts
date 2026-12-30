// Trace timeline label for tool calls the model chose (public/render.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore -- plain ES module shared with the browser; tsc only checks src/.
import { formatMaskReplacements, renderTimeline } from '../public/render.js';

function toolEvent(input: unknown) {
  return { seq: 3, kind: 'tool', name: 'grep_logs', status: 'ok', durationMs: 2, input, output: { matches: [] } };
}

function nameSpan(html: string): string {
  const m = /<span class="trace-name">([^<]*)<\/span>/.exec(html);
  assert.ok(m, 'trace-name span present');
  return m[1];
}

test('a model-chosen tool event shows the agent and call number after the name', () => {
  const html: string = renderTimeline([
    toolEvent({ agent: 'log_analyst', call: 2, chosenBy: 'model', args: { patterns: ['ENOSPC'] } }),
  ]);
  assert.equal(nameSpan(html), 'grep_logs (log_analyst · call 2)');
  assert.match(html, /data-testid="trace-event" data-kind="tool" data-name="grep_logs" data-status="ok"/);
  assert.match(html, /data-testid="trace-status"/);
});

test('the label is escaped', () => {
  const html: string = renderTimeline([toolEvent({ agent: '<b>x</b>', call: 1, chosenBy: 'model', args: {} })]);
  assert.equal(nameSpan(html), 'grep_logs (&lt;b&gt;x&lt;/b&gt; · call 1)');
  assert.doesNotMatch(html, /<b>x<\/b>/);
});

test('fixed tool events without chosenBy keep the plain name', () => {
  const html: string = renderTimeline([toolEvent({ patterns: ['x'] })]);
  assert.equal(nameSpan(html), 'grep_logs');
});

function maskEvent(output: unknown) {
  return { seq: 2, kind: 'guardrail', name: 'mask_sensitive', status: 'ok', durationMs: 0, input: { files: 1 }, output };
}

function maskText(html: string): string {
  const m = /<p class="trace-mask" data-testid="trace-mask">([^<]*)<\/p>/.exec(html);
  assert.ok(m, 'trace-mask line present');
  return m[1];
}

test('the mask_sensitive event lists placeholders with kind and count', () => {
  const html: string = renderTimeline([
    maskEvent({
      secrets: 2,
      emails: 1,
      ips: 0,
      replacements: [
        { placeholder: '[SECRET_1]', kind: 'secret', count: 2 },
        { placeholder: '[EMAIL_1]', kind: 'email', count: 1 },
      ],
    }),
  ]);
  assert.equal(maskText(html), 'Masked: [SECRET_1] (secret ×2), [EMAIL_1] (email ×1)');
  assert.equal(formatMaskReplacements({ replacements: [{ placeholder: '[IP_3]', kind: 'ip', count: 4 }] }), 'Masked: [IP_3] (ip ×4)');
});

test('the mask_sensitive event says nothing to mask when there are no replacements', () => {
  assert.equal(maskText(renderTimeline([maskEvent({ secrets: 0, emails: 0, ips: 0, replacements: [] })])), 'nothing to mask');
  assert.equal(maskText(renderTimeline([maskEvent({ secrets: 0, emails: 0, ips: 0 })])), 'nothing to mask');
});

test('the mask line shows only well-formed placeholders and is escaped', () => {
  const text = formatMaskReplacements({
    replacements: [
      { placeholder: '<b>hunter2</b>', kind: 'secret', count: 1 },
      { placeholder: '[SECRET_1]', kind: '<i>', count: 1 },
      { placeholder: '[SECRET_2]', kind: 'secret', count: 1 },
    ],
  });
  assert.equal(text, 'Masked: [SECRET_2] (secret ×1)');
  const html: string = renderTimeline([maskEvent({ replacements: [{ placeholder: '<b>x</b>', kind: 'secret', count: 1 }] })]);
  assert.doesNotMatch(html, /<b>x<\/b>/);
});

test('other events get no mask line', () => {
  assert.doesNotMatch(renderTimeline([toolEvent({ patterns: ['x'] })]), /trace-mask/);
});

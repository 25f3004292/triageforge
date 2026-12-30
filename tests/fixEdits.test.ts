// Contract A: the fix proposer's optional code edits (schema, checkFixes, prompt lines) and
// how the orchestrator passes source text in and copies the edits into the diagnosis.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIX_PROPOSER_INSTRUCTIONS, checkFixes } from '../src/agents/fixProposer.ts';
import { applyUnifiedDiff } from '../src/fix/unifiedDiff.ts';
import type { FixProposerInput, TriageModel, TriageModelRequest } from '../src/agents/types.ts';
import { FIX_SOURCE_CHARS_MAX, fixSourceFiles } from '../src/orchestrator/orchestrator.ts';
import type { TriageFile } from '../src/orchestrator/orchestrator.ts';
import { EDITS_MAX, SCHEMAS } from '../src/schema/schemas.ts';
import type { FixEdit, FixProposalOutput, Hypothesis } from '../src/schema/schemas.ts';
import { validate } from '../src/schema/validate.ts';
import { createStandInModel, triageWithStandIn } from './support/standInModel.ts';

const HYPOTHESIS: Hypothesis = {
  category: 'resource-exhaustion',
  service: 'api',
  summary: 'The add function subtracts.',
  confidence: 0.8,
  evidence: [{ file: 'src/math.js', line: 2, excerpt: 'return a - b;' }],
};

const MATH = 'function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n';

function input(sourceFiles?: { path: string; text: string }[]): FixProposerInput {
  return { hypotheses: [HYPOTHESIS], attachments: [], ...(sourceFiles ? { sourceFiles } : {}) };
}
function out(edits?: FixEdit[]): FixProposalOutput {
  return { fixes: [{ hypothesisIndex: 0, title: 'Add instead of subtract', steps: ['Use +.'], risk: 'low', ...(edits ? { edits } : {}) }] };
}

describe('fix edits schema', () => {
  test('edits are optional, at most EDITS_MAX, with non-empty file and find', () => {
    const ok = { file: 'src/math.js', find: 'a - b', replace: 'a + b' };
    assert.deepEqual(validate(SCHEMAS.FixProposalOutput, out()).errors, []);
    assert.deepEqual(validate(SCHEMAS.FixProposalOutput, out([ok])).errors, []);
    assert.deepEqual(validate(SCHEMAS.FixProposalOutput, out([{ ...ok, replace: '' }])).errors, []);
    assert.ok(validate(SCHEMAS.FixProposalOutput, out([{ ...ok, file: '' }])).errors.length > 0);
    assert.ok(validate(SCHEMAS.FixProposalOutput, out([{ ...ok, find: '' }])).errors.length > 0);
    assert.ok(validate(SCHEMAS.FixProposalOutput, out([{ file: 'a', find: 'b' } as FixEdit])).errors.length > 0);
    assert.ok(validate(SCHEMAS.FixProposalOutput, out([{ ...ok, extra: 1 } as FixEdit])).errors.length > 0);
    assert.ok(validate(SCHEMAS.FixProposalOutput, out(Array.from({ length: EDITS_MAX + 1 }, () => ok))).errors.length > 0);
  });

  test('the prompt explains edits and placeholders', () => {
    assert.ok(FIX_PROPOSER_INSTRUCTIONS.includes('Code edits (optional "edits" on a fix, at most 10):'));
    assert.ok(FIX_PROPOSER_INSTRUCTIONS.includes('- Without sourceFiles, leave edits out.'));
    assert.ok(FIX_PROPOSER_INSTRUCTIONS.includes('[SECRET_1]'));
  });
});

describe('checkFixes on edits', () => {
  const at = '$.fixes[0].edits[0]';
  test('a good edit passes', () => {
    assert.deepEqual(checkFixes(input([{ path: 'src/math.js', text: MATH }]), out([{ file: 'src/math.js', find: '  return a - b;', replace: '  return a + b;' }])), []);
  });
  test('edits without source files', () => {
    assert.deepEqual(checkFixes(input(), out([{ file: 'src/math.js', find: 'a - b', replace: 'a + b' }])), [`${at}: no source files were given, so leave edits out`]);
  });
  test('unknown file, not found, not unique', () => {
    const inp = input([{ path: 'src/math.js', text: MATH }]);
    assert.deepEqual(checkFixes(inp, out([{ file: 'src/other.js', find: 'x', replace: 'y' }])), [`${at}.file: "src/other.js" is not one of the given source files`]);
    assert.deepEqual(checkFixes(inp, out([{ file: 'src/math.js', find: 'a * b', replace: 'y' }])), [`${at}.find: the text does not occur in src/math.js; copy it exactly from the file`]);
    assert.deepEqual(checkFixes(inp, out([{ file: 'src/math.js', find: 'a', replace: 'y' }])), [`${at}.find: the text occurs more than once in src/math.js; include more lines so it is unique`]);
  });
  test('placeholders', () => {
    const inp = input([{ path: 'k.js', text: 'const k = "[SECRET_1]";\n' }]);
    assert.deepEqual(checkFixes(inp, out([{ file: 'k.js', find: 'const k = "[SECRET_1]";', replace: 'const k = process.env.K;' }])), [`${at}: find and replace must not contain masked or filtered placeholders`]);
    assert.deepEqual(checkFixes(inp, out([{ file: 'k.js', find: 'const k', replace: 'let k …[truncated]' }])), [`${at}: find and replace must not contain masked or filtered placeholders`]);
  });
});

describe('fixSourceFiles', () => {
  test('cited files come first and files over the budget are skipped whole', () => {
    const big = 'x'.repeat(FIX_SOURCE_CHARS_MAX - 100);
    const files = [
      { name: 'a.js', text: 'a' },
      { name: 'big.js', text: big },
      { name: 'src/math.js', text: MATH },
      { name: 'c.js', text: 'c' },
    ];
    const got = fixSourceFiles(files, [HYPOTHESIS]);
    assert.deepEqual(got.map((f) => f.path), ['src/math.js', 'a.js', 'big.js', 'c.js']);
    const tooBig = fixSourceFiles([{ name: 'src/math.js', text: MATH }, { name: 'huge.js', text: 'y'.repeat(FIX_SOURCE_CHARS_MAX) }, { name: 'z.js', text: 'z' }], [HYPOTHESIS]);
    assert.deepEqual(tooBig.map((f) => f.path), ['src/math.js', 'z.js']);
  });
});

// ---------- orchestrator ----------
const samplesDir = fileURLToPath(new URL('../data/samples/', import.meta.url));
function sampleLogs(): TriageFile[] {
  const dir = join(samplesDir, 'db-pool-exhaustion');
  return readdirSync(dir)
    .filter((n) => n.endsWith('.log'))
    .map((n) => ({ name: n, content: readFileSync(join(dir, n), 'utf8') }));
}

function clock(start = 1_766_000_000_000): () => number {
  let t = start;
  return () => (t += 5);
}

/** The stand-in model, but the fix proposer adds an edit to src/math.js when that file is in its sourceFiles. */
function editingModel(fixInputs: FixProposerInput[]): TriageModel {
  const base = createStandInModel();
  return {
    name: 'stand-in-editing',
    async complete(req: TriageModelRequest) {
      const res = await base.complete(req);
      if (req.agent !== 'fix_proposer') return res;
      const inp = req.input as FixProposerInput;
      fixInputs.push(inp);
      const math = (inp.sourceFiles ?? []).find((f) => f.path === 'src/math.js');
      if (!math) return res;
      const parsed = JSON.parse(res.text) as FixProposalOutput;
      for (const f of parsed.fixes) f.edits = [{ file: 'src/math.js', find: '  return a - b;', replace: '  return a + b;' }];
      return { ...res, text: JSON.stringify(parsed) };
    },
  };
}

describe('orchestrator passes source text to the fix proposer and copies edits', () => {
  test('with sources: sourceFiles in the input and edits in diagnosis[].fix.edits', async () => {
    const fixInputs: FixProposerInput[] = [];
    const result = await triageWithStandIn(
      { files: sampleLogs(), sources: [{ path: 'src/math.js', content: MATH }] },
      { model: editingModel(fixInputs), now: clock(), defaultYear: 2026 },
    );
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
    const last = fixInputs.at(-1)!;
    assert.deepEqual(last.sourceFiles, [{ path: 'src/math.js', text: MATH }]);
    assert.ok(last.stack, 'the stack field is kept');
    const withFix = result.diagnosis.filter((d) => d.fix !== null);
    assert.ok(withFix.length > 0);
    for (const d of withFix) assert.deepEqual(d.fix!.edits, [{ file: 'src/math.js', find: '  return a - b;', replace: '  return a + b;' }]);
  });

  test('without sources: no sourceFiles and no edits key', async () => {
    const fixInputs: FixProposerInput[] = [];
    const result = await triageWithStandIn({ files: sampleLogs() }, { model: editingModel(fixInputs), now: clock(), defaultYear: 2026 });
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
    assert.ok(fixInputs.length > 0);
    for (const inp of fixInputs) assert.equal(Object.hasOwn(inp, 'sourceFiles'), false);
    for (const d of result.diagnosis) assert.ok(d.fix === null || !Object.hasOwn(d.fix, 'edits'));
    for (const d of result.diagnosis) assert.ok(d.fix === null || !Object.hasOwn(d.fix, 'patch'));
  });
});

describe('diagnosis fixes with edits carry a unified diff patch', () => {
  /** Like editingModel, but only the fix for hypothesis 0 gets the edit, so other fixes stay without edits. */
  function firstFixEditingModel(): TriageModel {
    const base = createStandInModel();
    return {
      name: 'stand-in-editing-first',
      async complete(req: TriageModelRequest) {
        const res = await base.complete(req);
        if (req.agent !== 'fix_proposer') return res;
        const inp = req.input as FixProposerInput;
        if (!(inp.sourceFiles ?? []).some((f) => f.path === 'src/math.js')) return res;
        const parsed = JSON.parse(res.text) as FixProposalOutput;
        for (const f of parsed.fixes) {
          if (f.hypothesisIndex === 0) f.edits = [{ file: 'src/math.js', find: '  return a - b;', replace: '  return a + b;' }];
        }
        return { ...res, text: JSON.stringify(parsed) };
      },
    };
  }

  test('the patch applies to the uploaded source; the trace and fixes without edits have no patch', async () => {
    const result = await triageWithStandIn(
      { files: sampleLogs(), sources: [{ path: 'src/math.js', content: MATH }] },
      { model: firstFixEditingModel(), now: clock(), defaultYear: 2026 },
    );
    assert.deepEqual(validate(SCHEMAS.TriageResult, result).errors, []);
    const withEdits = result.diagnosis.filter((d) => d.fix !== null && Object.hasOwn(d.fix, 'edits'));
    assert.ok(withEdits.length > 0, 'at least one diagnosis fix has edits');
    for (const d of withEdits) {
      const patch = d.fix!.patch;
      assert.equal(typeof patch, 'string');
      assert.ok(patch!.startsWith('diff --git a/src/math.js b/src/math.js\n'));
      const applied = applyUnifiedDiff([{ path: 'src/math.js', content: MATH }], patch!);
      assert.deepEqual(applied.errors, []);
      assert.deepEqual(applied.files, [{ path: 'src/math.js', content: MATH.replace('  return a - b;', '  return a + b;') }]);
    }
    for (const d of result.diagnosis) {
      if (d.fix !== null && !Object.hasOwn(d.fix, 'edits')) assert.equal(Object.hasOwn(d.fix, 'patch'), false);
    }
    const fixEvents = result.trace.filter((e) => e.kind === 'agent' && e.name === 'fix_proposer');
    assert.ok(fixEvents.length > 0);
    for (const e of fixEvents) assert.ok(!JSON.stringify(e.output).includes('"patch"'), 'the fix_proposer trace output is the model reply, without patch');
  });
});

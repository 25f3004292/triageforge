// Fix-proposer agent: one concrete remediation per root-cause hypothesis, with optional code edits.
import { applyEditsToFiles, containsPlaceholder } from '../fix/applyEdits.ts';
import type { TextFile } from '../fix/applyEdits.ts';
import { createUnifiedDiff } from '../fix/unifiedDiff.ts';
import type { FixEdit, FixProposalOutput } from '../schema/schemas.ts';
import { runAgent } from './base.ts';
import type { AgentResult } from './base.ts';
import type { AgentContext, FixProposerInput } from './types.ts';

export const FIX_PROPOSER_SYSTEM =
  'You are the fix proposer in an incident triage team. You suggest safe, concrete remediation steps.';

export const FIX_PROPOSER_INSTRUCTIONS = [
  'For each hypothesis (by its 0-based index) propose a fix:',
  '- hypothesisIndex, a short title, 1 to 8 ordered steps, and risk (low, medium or high).',
  '- Prefer steps that restore service first, then prevent recurrence.',
  'Code edits (optional "edits" on a fix, at most 10):',
  '- Only when the input has sourceFiles and the cause is in one of those files.',
  '- file: the exact path shown in sourceFiles. Never edit a file that is not in sourceFiles.',
  '- find: an exact snippet copied from that file (whole line or lines) that occurs exactly once in it.',
  '- replace: the corrected text that takes the place of find.',
  '- Without sourceFiles, leave edits out.',
  '- Never put placeholders such as [SECRET_1], [EMAIL_1], [IP_1], "[filtered: possible prompt injection]" or "…[truncated]" in find or replace.',
].join('\n');

/** Number of times needle occurs in text (overlapping matches counted), stopping at 2. */
function occurrences(text: string, needle: string): number {
  let n = 0;
  let at = text.indexOf(needle);
  while (at >= 0 && n < 2) {
    n++;
    at = text.indexOf(needle, at + 1);
  }
  return n;
}

export function checkFixes(input: FixProposerInput, out: FixProposalOutput): string[] {
  const n = input.hypotheses.length;
  const errors: string[] = [];
  const files = new Map<string, string>((input.sourceFiles ?? []).map((f): [string, string] => [f.path, f.text]));
  out.fixes.forEach((f, i) => {
    if (n > 0 && f.hypothesisIndex >= n) errors.push(`$.fixes[${i}].hypothesisIndex: must be < ${n} (number of hypotheses)`);
    (f.edits ?? []).forEach((e, j) => {
      const at = `$.fixes[${i}].edits[${j}]`;
      if (containsPlaceholder(e.find) || containsPlaceholder(e.replace)) {
        errors.push(`${at}: find and replace must not contain masked or filtered placeholders`);
      }
      const text = files.get(e.file);
      if (text === undefined) {
        errors.push(files.size === 0
          ? `${at}: no source files were given, so leave edits out`
          : `${at}.file: "${e.file}" is not one of the given source files`);
        return;
      }
      const count = occurrences(text, e.find);
      if (count === 0) errors.push(`${at}.find: the text does not occur in ${e.file}; copy it exactly from the file`);
      else if (count > 1) errors.push(`${at}.find: the text occurs more than once in ${e.file}; include more lines so it is unique`);
    });
  });
  return errors;
}

/**
 * Unified diff for a fix's edits over the source text the fix proposer saw. null when an edit does not
 * apply, nothing changes, or a context or removed line of the patch holds a masked or filtered placeholder
 * (such a patch would not match the real uploaded file).
 */
export function patchForFix(sourceFiles: { path: string; text: string }[], edits: FixEdit[]): string | null {
  const before: TextFile[] = (Array.isArray(sourceFiles) ? sourceFiles : [])
    .filter((f) => f !== null && typeof f === 'object' && typeof f.path === 'string' && typeof f.text === 'string')
    .map((f) => ({ path: f.path, content: f.text }));
  const result = applyEditsToFiles(before, edits);
  if (result.errors.length > 0) return null;
  const patch = createUnifiedDiff(before, result.files);
  if (patch === '') return null;
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false;
    else if (line.startsWith('@@ ')) inHunk = true;
    else if (inHunk && (line.startsWith(' ') || line.startsWith('-')) && containsPlaceholder(line)) return null;
  }
  return patch;
}

export async function runFixProposer(ctx: AgentContext, input: FixProposerInput, maxAttempts?: number): Promise<AgentResult<FixProposalOutput>> {
  const res = await runAgent<FixProposalOutput>(ctx, {
    agent: 'fix_proposer',
    schemaName: 'FixProposalOutput',
    system: FIX_PROPOSER_SYSTEM,
    instructions: FIX_PROPOSER_INSTRUCTIONS,
    input,
    check: (out) => checkFixes(input, out),
    maxAttempts,
  });
  ctx.state.fixes = res.output;
  ctx.memory.set('agent:fix_proposer', res.output, 'fix_proposer');
  return res;
}

// Root-cause agent: ranks hypotheses (category + service) with confidence and evidence.
import type { Evidence, RootCauseOutput } from '../schema/schemas.ts';
import { resolveSourcePath } from '../tools/sourceFiles.ts';
import type { SourceFile, SourceTree } from '../tools/sourceFiles.ts';
import { runAgent } from './base.ts';
import type { AgentResult } from './base.ts';
import { REPEATS_LINE, TOOL_USE_LINE, checkEvidenceRefs } from './logAnalyst.ts';
import { CATEGORY_GUIDE, SERVICE_GUIDE } from './categories.ts';
import type { AgentContext, RootCauseInput } from './types.ts';

export const ROOT_CAUSE_SYSTEM =
  'You are the root-cause analyst in an incident triage team. You decide what most likely caused the incident and where.';

export const ROOT_CAUSE_INSTRUCTIONS = [
  'Using the findings, the selected entries and any attachments (for example config diffs):',
  '- hypotheses: 1 to 5, sorted by confidence (0..1), highest first.',
  '- Each has a category, a service, a one-sentence summary,',
  '  and at least one evidence item citing a file and line from the entries.',
  REPEATS_LINE,
  '- Do not list the same cause twice under two categories: pick the one that fits the definitions best.',
  CATEGORY_GUIDE,
  SERVICE_GUIDE,
  TOOL_USE_LINE,
].join('\n');

/** Added after TOOL_USE_LINE only when the user gave source files. */
export const SOURCE_USE_LINE =
  'Source files are available: when an error or stack trace points at code, call list_source_files and read_source_file, ' +
  'and add an evidence item citing the faulty source line (file = the exact listed source path, line = its line number, excerpt = text copied from that line).';

/** The instructions for this input: byte-identical to ROOT_CAUSE_INSTRUCTIONS without source files. */
export function rootCauseInstructions(input: RootCauseInput): string {
  return input.sourceFiles && input.sourceFiles.length > 0 ? ROOT_CAUSE_INSTRUCTIONS + '\n' + SOURCE_USE_LINE : ROOT_CAUSE_INSTRUCTIONS;
}

/** Text of line n (1-based) of a source file. */
function sourceLine(file: SourceFile, n: number): string {
  return file.text.split('\n')[n - 1] ?? '';
}

/**
 * Semantic checks the schema cannot express. Evidence citing a source file (exact path) is
 * checked against that file: line in range and excerpt found in that line. Source text never
 * appears in the errors.
 */
export function checkRootCause(input: RootCauseInput, out: RootCauseOutput, tree?: SourceTree): string[] {
  const errors: string[] = [];
  for (let i = 1; i < out.hypotheses.length; i++) {
    if (out.hypotheses[i].confidence > out.hypotheses[i - 1].confidence) {
      errors.push(`$.hypotheses[${i}].confidence: hypotheses must be sorted by confidence, highest first`);
    }
  }
  const attachmentNames: Record<string, true> = {};
  for (const a of input.attachments) attachmentNames[a.name] = true;

  // Source files known to this check: the full tree when given, else the listing in the input.
  const sourceFiles: SourceFile[] = tree
    ? tree.files
    : (input.sourceFiles ?? []).map((f) => ({ path: f.path, text: '', lines: f.lines }));
  if (sourceFiles.length === 0) {
    const evidence = out.hypotheses.flatMap((h) => h.evidence);
    return errors.concat(checkEvidenceRefs(input, evidence.filter((ev) => !attachmentNames[ev.file])));
  }

  const byPath = new Map<string, SourceFile>();
  for (const f of sourceFiles) byPath.set(f.path, f);
  const lookup: SourceTree = { files: sourceFiles, skipped: [], truncated: false };
  const knownEntries: Record<string, true> = {};
  for (const e of input.entries) knownEntries[e.file + ':' + e.line] = true;

  const logEvidence: Evidence[] = [];
  const sourceErrors: string[] = [];
  out.hypotheses.forEach((h, i) => {
    h.evidence.forEach((ev, j) => {
      const where = `$.hypotheses[${i}].evidence[${j}]`;
      if (attachmentNames[ev.file]) return;
      const file = byPath.get(ev.file);
      if (file) {
        if (!Number.isInteger(ev.line) || ev.line < 1 || ev.line > file.lines) {
          sourceErrors.push(`${where}: line ${ev.line} is not in source file ${file.path} (it has ${file.lines} lines)`);
          return;
        }
        const excerpt = typeof ev.excerpt === 'string' ? ev.excerpt.trim().toLowerCase() : '';
        if (tree && excerpt !== '' && sourceLine(file, ev.line).toLowerCase().indexOf(excerpt) < 0) {
          sourceErrors.push(`${where}: excerpt does not match line ${ev.line} of ${file.path}`);
        }
        return;
      }
      if (!knownEntries[ev.file + ':' + ev.line]) {
        const resolved = resolveSourcePath(lookup, ev.file);
        if (resolved.file) {
          sourceErrors.push(`${where}: ${ev.file} is not an exact source path; use the exact listed path ${resolved.file.path}`);
          return;
        }
        if (resolved.candidates.length > 0) {
          sourceErrors.push(`${where}: ${ev.file} is not an exact source path; use one exact listed path: ${resolved.candidates.join(', ')}`);
          return;
        }
      }
      logEvidence.push(ev);
    });
  });
  return errors.concat(checkEvidenceRefs(input, logEvidence), sourceErrors);
}

export async function runRootCause(
  ctx: AgentContext,
  input: RootCauseInput,
  maxAttempts?: number,
  tree?: SourceTree,
): Promise<AgentResult<RootCauseOutput>> {
  const res = await runAgent<RootCauseOutput>(ctx, {
    agent: 'root_cause',
    schemaName: 'RootCauseOutput',
    system: ROOT_CAUSE_SYSTEM,
    instructions: rootCauseInstructions(input),
    input,
    check: (out) => checkRootCause(input, out, tree),
    maxAttempts,
    useTools: true,
  });
  ctx.state.rootCause = res.output;
  ctx.memory.set('agent:root_cause', res.output, 'root_cause');
  return res;
}

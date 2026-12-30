// Log analyst agent: groups selected entries into findings and a short timeline.
import type { LogAnalystOutput } from '../schema/schemas.ts';
import { runAgent } from './base.ts';
import type { AgentResult } from './base.ts';
import type { AgentContext, LogAnalystInput } from './types.ts';

export const LOG_ANALYST_SYSTEM =
  'You are the log analyst in an incident triage team. You turn raw warning, error and change entries into grouped findings.';

/** The one instruction line on function calling shared by the tool-using agents. */
export const TOOL_USE_LINE =
  'You may call the tools grep_logs, correlate_timeline and check_config_diff, only when they help (at most 6 calls); your final reply must be the JSON object.';

/** The one sentence on collapsed entries shared by the router, log analyst and root-cause prompts. */
export const REPEATS_LINE =
  '- An entry with "repeats" stands for repeats.count identical lines (numbers and timestamps may differ), the last at repeats.lastLine / repeats.lastTimestamp; weigh it by that count and cite its first line as evidence.';

export const LOG_ANALYST_INSTRUCTIONS = [
  'Group the entries by service and signal (what went wrong, or "change" for deploys/reloads/config changes):',
  '- findings: 1 to 10 groups with service, signal, count, firstSeen (ISO timestamp or null) and 1 to 5 evidence items.',
  '- Evidence must cite a file and line that appear in the entries, with a short excerpt (max 300 chars).',
  REPEATS_LINE,
  '- timelineSummary: a few sentences on what happened in what order.',
  TOOL_USE_LINE,
].join('\n');

/** Evidence must point at entries the analyst was actually given. */
export function checkEvidenceRefs(input: { entries: { file: string; line: number }[] }, evidence: { file: string; line: number }[]): string[] {
  if (input.entries.length === 0) return [];
  const known: Record<string, true> = {};
  for (const e of input.entries) known[e.file + ':' + e.line] = true;
  const errors: string[] = [];
  evidence.forEach((ev, i) => {
    if (!known[ev.file + ':' + ev.line]) errors.push(`evidence[${i}]: ${ev.file}:${ev.line} is not one of the given entries`);
  });
  return errors;
}

export async function runLogAnalyst(ctx: AgentContext, input: LogAnalystInput, maxAttempts?: number): Promise<AgentResult<LogAnalystOutput>> {
  const res = await runAgent<LogAnalystOutput>(ctx, {
    agent: 'log_analyst',
    schemaName: 'LogAnalystOutput',
    system: LOG_ANALYST_SYSTEM,
    instructions: LOG_ANALYST_INSTRUCTIONS,
    input,
    check: (out) => checkEvidenceRefs(input, out.findings.flatMap((f) => f.evidence)),
    maxAttempts,
    useTools: true,
  });
  ctx.state.logAnalyst = res.output;
  ctx.memory.set('agent:log_analyst', res.output, 'log_analyst');
  return res;
}

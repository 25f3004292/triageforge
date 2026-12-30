// Verifier agent: checks each root-cause hypothesis against the results of the
// verification tools (grep_logs, correlate_timeline, check_config_diff,
// check_evidence) and gives it a verdict: confirmed, rejected or inconclusive.
import type { VerifierOutput } from '../schema/schemas.ts';
import { runAgent } from './base.ts';
import type { AgentResult } from './base.ts';
import { TOOL_USE_LINE } from './logAnalyst.ts';
import type { AgentContext, VerifierInput } from './types.ts';

export const VERIFIER_SYSTEM =
  'You are the verifier in an incident triage team. You test each root-cause hypothesis against tool results and reject the ones the logs do not support.';

export const VERIFIER_INSTRUCTIONS = [
  'For each hypothesis (by its 0-based index) you get the results of four tools run on the full logs:',
  'grep_logs (matches for the category signal), correlate_timeline (when the signal, changes and errors happened),',
  'check_config_diff (changed config keys/values and errors that mention them) and check_evidence (whether each cited line exists and contains its excerpt).',
  '- verdicts: exactly one per hypothesis index, each index once.',
  '- verdict: "rejected" when a tool contradicts the hypothesis (fabricated evidence, no signal in the logs,',
  '  no config change for a config cause, signal only after the errors), "confirmed" when the signal exists and precedes',
  '  the errors, otherwise "inconclusive".',
  '- grep_logs searches fixed patterns and can miss a signal. A cited line that check_evidence found and that states',
  '  the failure itself is also a signal.',
  '- reasons: 1 to 5 short sentences, each starting with the tool name it relies on.',
  TOOL_USE_LINE,
].join('\n');

/** Exactly one verdict per hypothesis index 0..n-1, each exactly once. */
export function checkVerifier(input: VerifierInput, out: VerifierOutput): string[] {
  const n = Array.isArray(input.hypotheses) ? input.hypotheses.length : 0;
  const errors: string[] = [];
  const seen: Record<number, true> = {};
  out.verdicts.forEach((v, i) => {
    if (v.hypothesisIndex >= n) errors.push(`$.verdicts[${i}].hypothesisIndex: must be < ${n} (number of hypotheses)`);
    else if (seen[v.hypothesisIndex]) errors.push(`$.verdicts[${i}].hypothesisIndex: duplicate verdict for hypothesis ${v.hypothesisIndex}`);
    seen[v.hypothesisIndex] = true;
  });
  for (let i = 0; i < n; i++) {
    if (!seen[i]) errors.push(`$.verdicts: missing a verdict for hypothesis ${i}`);
  }
  return errors;
}

export async function runVerifier(ctx: AgentContext, input: VerifierInput, maxAttempts?: number): Promise<AgentResult<VerifierOutput>> {
  const res = await runAgent<VerifierOutput>(ctx, {
    agent: 'verifier',
    schemaName: 'VerifierOutput',
    system: VERIFIER_SYSTEM,
    instructions: VERIFIER_INSTRUCTIONS,
    input,
    check: (out) => checkVerifier(input, out),
    maxAttempts,
    useTools: true,
  });
  ctx.state.verification = res.output;
  ctx.memory.set('agent:verifier', res.output, 'verifier');
  return res;
}

// Router agent: decides which files matter and which failure categories to suspect.
import type { RouterOutput } from '../schema/schemas.ts';
import { runAgent } from './base.ts';
import type { AgentResult } from './base.ts';
import { CATEGORY_GUIDE } from './categories.ts';
import type { AgentContext, RouterInput } from './types.ts';

export const ROUTER_SYSTEM =
  'You are the router in an incident triage team. You look at an overview of uploaded log files and pick what to investigate.';

export const ROUTER_INSTRUCTIONS = [
  'Given per-file stats, the services seen, non-log attachments and a sample of the earliest errors:',
  '(stackDetection, the detect_stack tool\'s guess at the language and framework, and stackAnswer, the user\'s own answer if given, are context.)',
  '(A sampleErrors entry with "repeats" stands for repeats.count identical lines (numbers and timestamps may differ), the last at repeats.lastLine / repeats.lastTimestamp; weigh it by that count.)',
  '- relevantFiles: names of the files worth analysing (at least one).',
  '- suspectedCategories: 1 to 3 failure categories, most likely first.',
  '- focusServices: services that look affected.',
  '- rationale: one or two sentences explaining the choice.',
  '- question: only when stackDetection.confident is false and no stackAnswer is given, one short question (max 160 characters) asking which language/framework the service uses; otherwise omit it.',
  CATEGORY_GUIDE,
].join('\n');

export async function runRouter(ctx: AgentContext, input: RouterInput, maxAttempts?: number): Promise<AgentResult<RouterOutput>> {
  const res = await runAgent<RouterOutput>(ctx, {
    agent: 'router',
    schemaName: 'RouterOutput',
    system: ROUTER_SYSTEM,
    instructions: ROUTER_INSTRUCTIONS,
    input,
    maxAttempts,
  });
  ctx.state.router = res.output;
  ctx.state.suspectedCategories = res.output.suspectedCategories.slice();
  ctx.memory.set('agent:router', res.output, 'router');
  return res;
}

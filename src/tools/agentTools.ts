// Tools the agents may call themselves (Gemini function calling): grep_logs,
// correlate_timeline and check_config_diff over the run's bundle. Arguments come
// from the model, so they are validated here; bad arguments give {ok:false,error}
// (sent back to the model) and never throw. Every log hit goes through filterHit.
import { CATEGORIES } from '../schema/schemas.ts';
import type { Category } from '../schema/schemas.ts';
import type { AgentToolbox, Attachment, ToolBudget } from '../agents/types.ts';
import type { ToolDeclaration } from '../models/types.ts';
import type { ParsedBundle } from './logParser.ts';
import { checkConfigDiff, correlateTimeline, grepLogs } from './verifyTools.ts';
import type { LogHit } from './verifyTools.ts';

export type { AgentToolbox, ToolBudget } from '../agents/types.ts';

export const MAX_TOOL_CALLS_PER_AGENT = 6;
export const DEFAULT_MAX_RUN_TOKENS = 200000;
export const TOOL_RESULT_MAX_CHARS = 8000;

const MAX_PATTERNS = 20;
const MAX_PATTERN_LENGTH = 200;
const DEFAULT_GREP_MAX = 10;
const MAX_GREP_MAX = 50;

export const AGENT_TOOL_DECLARATIONS: ToolDeclaration[] = [
  {
    name: 'grep_logs',
    description:
      'Search every log line for literal, case-insensitive patterns (any pattern matches). ' +
      'Returns the total number of matching lines and up to max matches with file, line, service, timestamp and text.',
    parameters: {
      type: 'OBJECT',
      properties: {
        patterns: {
          type: 'ARRAY',
          description: '1 to 20 literal search strings, each 1 to 200 characters.',
          items: { type: 'STRING' },
        },
        service: { type: 'STRING', description: 'Only search lines from this service.' },
        max: { type: 'INTEGER', description: 'Maximum matches to return, 1 to 50 (default 10).' },
      },
      required: ['patterns'],
    },
  },
  {
    name: 'correlate_timeline',
    description:
      'For a category and service: when the first and last errors happened, when the category signal and the first ' +
      'change event (deploy, reload, config change) happened, and whether they came before the first error.',
    parameters: {
      type: 'OBJECT',
      properties: {
        category: { type: 'STRING', enum: [...CATEGORIES], description: 'The incident category to check.' },
        service: { type: 'STRING', description: 'The service suspected to hold the cause.' },
      },
      required: ['category', 'service'],
    },
  },
  {
    name: 'check_config_diff',
    description:
      'Reads the diff attachments: whether there is a config diff, the changed keys and values, ' +
      'and up to 10 problem log lines that mention a new value.',
  },
];

type RunResult = { ok: true; result: Record<string, unknown> } | { ok: false; error: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function grepArgs(args: Record<string, unknown>): { ok: true; patterns: string[]; service?: string; max: number } | { ok: false; error: string } {
  const patterns = args.patterns;
  if (!Array.isArray(patterns) || patterns.length < 1 || patterns.length > MAX_PATTERNS) {
    return { ok: false, error: `grep_logs: patterns must be an array of 1 to ${MAX_PATTERNS} strings` };
  }
  for (let i = 0; i < patterns.length; i++) {
    const p = patterns[i];
    if (typeof p !== 'string' || p.length < 1 || p.length > MAX_PATTERN_LENGTH) {
      return { ok: false, error: `grep_logs: patterns[${i}] must be a string of 1 to ${MAX_PATTERN_LENGTH} characters` };
    }
  }
  const service = args.service;
  if (service !== undefined && typeof service !== 'string') {
    return { ok: false, error: 'grep_logs: service must be a string' };
  }
  let max = DEFAULT_GREP_MAX;
  const rawMax = args.max;
  if (rawMax !== undefined) {
    if (typeof rawMax !== 'number' || !Number.isInteger(rawMax) || rawMax < 1 || rawMax > MAX_GREP_MAX) {
      return { ok: false, error: `grep_logs: max must be an integer from 1 to ${MAX_GREP_MAX}` };
    }
    max = rawMax;
  }
  const out: { ok: true; patterns: string[]; service?: string; max: number } = { ok: true, patterns: patterns as string[], max };
  if (typeof service === 'string') out.service = service;
  return out;
}

/** Drops items from the end of the given array fields until the JSON fits; sets truncated: true if anything was dropped. */
export function fitResult(result: Record<string, unknown>, arrayFields: string[]): Record<string, unknown> {
  if (JSON.stringify(result).length <= TOOL_RESULT_MAX_CHARS) return result;
  const out: Record<string, unknown> = { ...result, truncated: true };
  for (const field of arrayFields) {
    if (Array.isArray(out[field])) out[field] = (out[field] as unknown[]).slice();
  }
  for (const field of arrayFields) {
    const list = out[field];
    if (!Array.isArray(list)) continue;
    while (list.length > 0 && JSON.stringify(out).length > TOOL_RESULT_MAX_CHARS) list.pop();
    if (JSON.stringify(out).length <= TOOL_RESULT_MAX_CHARS) break;
  }
  return out;
}

/** The toolbox the log analyst, root-cause and verifier agents call through Gemini function calling. */
export function createAgentToolbox(bundle: ParsedBundle, attachments: Attachment[], filterHit: (h: LogHit) => LogHit): AgentToolbox {
  const list = Array.isArray(attachments) ? attachments : [];
  return {
    declarations: AGENT_TOOL_DECLARATIONS,
    run(name: string, rawArgs: unknown): RunResult {
      const args = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
      if (!isPlainObject(args)) return { ok: false, error: `${name}: arguments must be an object` };
      try {
        switch (name) {
          case 'grep_logs': {
            const a = grepArgs(args);
            if (!a.ok) return a;
            const res = grepLogs(bundle, { patterns: a.patterns, service: a.service, max: a.max });
            const result = { total: res.total, matches: res.matches.map(filterHit), truncated: res.truncated };
            return { ok: true, result: fitResult(result, ['matches']) };
          }
          case 'correlate_timeline': {
            const category = args.category;
            if (typeof category !== 'string' || (CATEGORIES as readonly string[]).indexOf(category) < 0) {
              return { ok: false, error: `correlate_timeline: category must be one of ${CATEGORIES.join(', ')}` };
            }
            const service = args.service;
            if (typeof service !== 'string') return { ok: false, error: 'correlate_timeline: service must be a string' };
            const res = correlateTimeline(bundle, { category: category as Category, service });
            return { ok: true, result: { ...res } };
          }
          case 'check_config_diff': {
            const res = checkConfigDiff(bundle, list);
            const result = { ...res, matchingErrors: res.matchingErrors.map(filterHit) };
            return { ok: true, result: fitResult(result, ['matchingErrors', 'changedValues', 'changedKeys']) };
          }
          default:
            return { ok: false, error: `unknown tool ${name}` };
        }
      } catch (err) {
        return { ok: false, error: `${name} failed: ${err instanceof Error ? err.message || err.name : String(err)}` };
      }
    },
  };
}

/** Limits shared by every agent of one run (and the fallback run). */
export function createToolBudget(maxRunTokens: number = DEFAULT_MAX_RUN_TOKENS, maxCallsPerAgent: number = MAX_TOOL_CALLS_PER_AGENT): ToolBudget {
  const positive = (n: number, fallback: number): number => (Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback);
  return {
    maxCallsPerAgent: positive(maxCallsPerAgent, MAX_TOOL_CALLS_PER_AGENT),
    maxRunTokens: positive(maxRunTokens, DEFAULT_MAX_RUN_TOKENS),
    usedTokens: 0,
    callsByAgent: {},
    limitsRecorded: {},
  };
}

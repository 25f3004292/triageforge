import { getEnv } from './runtime.ts';
import { GEMINI_DEFAULT_MODEL, GEMINI_FALLBACK_MODEL } from './models/gemini.ts';
import { DEFAULT_MAX_RUN_TOKENS } from './tools/agentTools.ts';
import { clampEvalConcurrency } from './evalConcurrency.ts';

export interface AppConfig {
  geminiApiKey?: string;
  model: string;
  /** Second choice when the first model answers 429 (no env var). */
  fallbackModel: string;
  llmTimeoutMs: number;
  /** Token limit per triage run for the agents' tool loops (TRIAGEFORGE_MAX_RUN_TOKENS). */
  maxRunTokens: number;
  port: number;
  host: string;
  /** Runs of POST /api/triage per visitor per UTC day (0 = no limit). */
  runsPerVisitorPerDay: number;
  /** Runs of POST /api/triage per UTC day in total (0 = no limit). */
  runsPerDay: number;
  /**
   * Number of trusted proxies in front of the app (0 = none). With N > 0 the visitor id is the
   * X-Forwarded-For entry N places from the right.
   */
  trustProxy: number;
  /**
   * Base URL of the Gemini API for the server (TRIAGEFORGE_GEMINI_BASE_URL). Undefined means
   * Google's endpoint; only http:// or https:// values are used. The tests point it at a fake.
   */
  geminiBaseUrl?: string;
  /** Maximum POST /api/triage body size in bytes (TRIAGEFORGE_MAX_BODY_BYTES). */
  maxBodyBytes: number;
}

/** Default request body limit for POST /api/triage (2 MB). */
export const DEFAULT_MAX_BODY_BYTES = 2_000_000;

export const DEFAULT_MODEL = GEMINI_DEFAULT_MODEL;
export const DEFAULT_RUNS_PER_VISITOR_PER_DAY = 10;
export const DEFAULT_RUNS_PER_DAY = 100;
export const DEFAULT_LLM_TIMEOUT_MS = 60000;
export const DEFAULT_PORT = 3000;
export const DEFAULT_HOST = '0.0.0.0';

/** Integer 0..65535 (0 = any free port); anything else falls back to 3000. */
function parsePort(raw: string | undefined): number {
  const value = (raw ?? '').trim();
  if (!/^\d+$/.test(value)) return DEFAULT_PORT;
  const n = Number(value);
  return n <= 65535 ? n : DEFAULT_PORT;
}

function parsePositive(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Integer >= 0 (0 = no limit); empty, invalid or negative values mean the fallback. */
function parseLimit(raw: string | undefined, fallback: number): number {
  const value = (raw ?? '').trim();
  if (!/^\d+$/.test(value)) return fallback;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : fallback;
}

export const MAX_TRUST_PROXY_HOPS = 10;

/** Proxy hop count: 'true' (any case) means 1, an integer 0..10 is used as is; anything else 0. */
function parseHops(raw: string | undefined): number {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === 'true') return 1;
  if (!/^\d+$/.test(value)) return 0;
  const n = Number(value);
  return n <= MAX_TRUST_PROXY_HOPS ? n : 0;
}

/**
 * Settings only `npm run eval` reads: TRIAGEFORGE_EVAL_BASE_URL (Gemini endpoint override, the
 * tests point it at a local fake server), TRIAGEFORGE_EVAL_REPORT_DIR (report folder) and
 * TRIAGEFORGE_EVAL_CONCURRENCY (samples run at once, 1..8; other values mean 1).
 * Values are trimmed; an empty value means undefined.
 */
export function loadEvalEnv(
  env: Record<string, string | undefined> = getEnv(),
): { baseUrl?: string; reportDir?: string; concurrency: number } {
  const baseUrl = env.TRIAGEFORGE_EVAL_BASE_URL?.trim();
  const reportDir = env.TRIAGEFORGE_EVAL_REPORT_DIR?.trim();
  return {
    baseUrl: baseUrl ? baseUrl : undefined,
    reportDir: reportDir ? reportDir : undefined,
    concurrency: clampEvalConcurrency(env.TRIAGEFORGE_EVAL_CONCURRENCY),
  };
}

export function loadConfig(env: Record<string, string | undefined> = getEnv()): AppConfig {
  const key = env.TRIAGEFORGE_GEMINI_API_KEY?.trim() || env.GEMINI_API_KEY?.trim();
  const model = env.TRIAGEFORGE_MODEL?.trim();
  const host = env.HOST?.trim();
  const baseUrl = env.TRIAGEFORGE_GEMINI_BASE_URL?.trim();
  return {
    geminiApiKey: key ? key : undefined,
    model: model ? model : GEMINI_DEFAULT_MODEL,
    fallbackModel: GEMINI_FALLBACK_MODEL,
    llmTimeoutMs: parsePositive(env.TRIAGEFORGE_LLM_TIMEOUT_MS, DEFAULT_LLM_TIMEOUT_MS),
    maxRunTokens: parsePositive(env.TRIAGEFORGE_MAX_RUN_TOKENS, DEFAULT_MAX_RUN_TOKENS),
    port: parsePort(env.PORT),
    host: host ? host : DEFAULT_HOST,
    runsPerVisitorPerDay: parseLimit(env.TRIAGEFORGE_RUNS_PER_VISITOR_PER_DAY, DEFAULT_RUNS_PER_VISITOR_PER_DAY),
    runsPerDay: parseLimit(env.TRIAGEFORGE_RUNS_PER_DAY, DEFAULT_RUNS_PER_DAY),
    trustProxy: parseHops(env.TRIAGEFORGE_TRUST_PROXY),
    maxBodyBytes: parsePositive(env.TRIAGEFORGE_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES),
    // Added only when set, so the defaults stay the same object shape.
    ...(baseUrl && /^https?:\/\//.test(baseUrl) ? { geminiBaseUrl: baseUrl } : {}),
  };
}

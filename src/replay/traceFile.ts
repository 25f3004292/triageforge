// Replayable trace file (server side): build a tamper-evident trace file from a finished run and
// check an uploaded or pasted one before it is replayed. Pure except node:crypto: no fetch, no model.
import { createHash } from 'node:crypto';
import { SCHEMAS } from '../schema/schemas.ts';
import type { TriageResult } from '../schema/schemas.ts';
import { validate } from '../schema/validate.ts';

export const TRACE_FORMAT = 'triageforge-trace';
export const TRACE_FILE_VERSION = 2;
export const MAX_TRACE_BYTES = 10 * 1024 * 1024;

export interface TraceFile {
  format: typeof TRACE_FORMAT;
  version: 2;
  exportedAt: string;
  integrity: { algorithm: 'sha256'; digest: string /* 64 lowercase hex */ };
  result: TriageResult;
}

export type TraceCheck = { ok: true; file: TraceFile } | { ok: false; status: 400 | 413; error: string };

const ENVELOPE_KEYS = new Set(['format', 'version', 'exportedAt', 'integrity', 'result']);
const DIGEST = /^[0-9a-f]{64}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function canonical(value: unknown): string | undefined {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : 'null';
    case 'object':
      break;
    default:
      return undefined; // undefined, functions and symbols are dropped (null inside arrays)
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonical(item) ?? 'null').join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(obj).sort()) {
    const text = canonical(obj[key]);
    if (text !== undefined) parts.push(JSON.stringify(key) + ':' + text);
  }
  return '{' + parts.join(',') + '}';
}

/**
 * JSON text with object keys sorted at every level (array order kept) and undefined values dropped.
 * The string is built directly; no object is created, so a "__proto__" key is kept as plain data.
 */
export function canonicalJson(value: unknown): string {
  return canonical(value) ?? 'null';
}

/** sha256 hex of canonicalJson(result). */
export function resultDigest(result: unknown): string {
  return createHash('sha256').update(canonicalJson(result), 'utf8').digest('hex');
}

/** triageforge-trace-<safe runId>.json, or triageforge-trace-run.json (same as public/replay.js). */
export function traceFileName(result: unknown): string {
  const runId = isPlainObject(result) ? result.runId : undefined;
  const raw = typeof runId === 'string' ? runId : '';
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, '');
  return `triageforge-trace-${safe || 'run'}.json`;
}

/** { format, version: 2, exportedAt, integrity, result } with a deep copy of the result. */
export function buildTraceFile(result: TriageResult, now: Date = new Date()): TraceFile {
  const copy = JSON.parse(JSON.stringify(result)) as TriageResult;
  return {
    format: TRACE_FORMAT,
    version: TRACE_FILE_VERSION,
    exportedAt: now.toISOString(),
    integrity: { algorithm: 'sha256', digest: resultDigest(copy) },
    result: copy,
  };
}

function bad(error: string): TraceCheck {
  return { ok: false, status: 400, error };
}

function envelopeProblem(data: Record<string, unknown>): string | null {
  for (const key of Object.keys(data)) {
    if (!ENVELOPE_KEYS.has(key)) return `unexpected envelope field ${JSON.stringify(key)}`;
  }
  const integrity = data.integrity;
  if (!Object.hasOwn(data, 'integrity')) return 'integrity is missing';
  if (
    !isPlainObject(integrity) ||
    Object.keys(integrity).length !== 2 ||
    integrity.algorithm !== 'sha256' ||
    typeof integrity.digest !== 'string' ||
    !DIGEST.test(integrity.digest)
  ) {
    return 'integrity must be exactly {"algorithm":"sha256","digest":"<64 lowercase hex characters>"}';
  }
  if (typeof data.exportedAt !== 'string') return 'exportedAt must be a string';
  return null;
}

function inOrder(items: unknown[], key: string): boolean {
  return items.every((item, i) => isPlainObject(item) && item[key] === i + 1);
}

function check(text: unknown): TraceCheck {
  if (typeof text !== 'string') return bad('The trace file is not text.');
  if (Buffer.byteLength(text, 'utf8') > MAX_TRACE_BYTES) {
    return { ok: false, status: 413, error: 'The trace file is too large (over 10 MB).' };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return bad('The trace file is not valid JSON.');
  }
  if (!isPlainObject(data)) return bad('The trace file is not a JSON object.');
  if (data.format !== TRACE_FORMAT) {
    if (!Object.hasOwn(data, 'format') && Array.isArray(data.trace) && Array.isArray(data.diagnosis)) {
      return bad('This is a bare run result, not a trace file. Download the trace again with Download trace.');
    }
    return bad(`Not a TriageForge trace file (format must be "${TRACE_FORMAT}").`);
  }
  if (data.version !== TRACE_FILE_VERSION) {
    if (data.version === 1) {
      return bad('This trace file uses version 1, which has no integrity check. Download the trace again.');
    }
    return bad(`Unsupported trace file version (expected ${TRACE_FILE_VERSION}).`);
  }
  const problem = envelopeProblem(data);
  if (problem) return bad(`Invalid trace file: ${problem}.`);
  const schema = validate(SCHEMAS.TriageResult, data.result);
  if (!schema.valid) {
    return bad(`Invalid trace file: the result does not match the TriageResult schema: ${schema.errors.slice(0, 3).join('; ')}.`);
  }
  const integrity = data.integrity as TraceFile['integrity'];
  if (resultDigest(data.result) !== integrity.digest) {
    return bad('Integrity check failed: the result was changed after it was exported.');
  }
  const result = data.result as TriageResult;
  if (!inOrder(result.trace, 'seq')) return bad('Invalid trace file: trace steps must be numbered 1..n in order.');
  if (!inOrder(result.diagnosis, 'rank')) return bad('Invalid trace file: diagnosis ranks must be 1..n in order.');
  return { ok: true, file: data as unknown as TraceFile };
}

/** Checks an uploaded or pasted trace file. Never throws. */
export function checkTraceFile(text: unknown): TraceCheck {
  try {
    return check(text);
  } catch (err) {
    return bad(`Invalid trace file: ${err instanceof Error ? err.message : String(err)}.`);
  }
}

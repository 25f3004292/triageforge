// HTTP server (node:http only): the web UI (GET /, /app.js, /render.js, /styles.css),
// GET /health, GET /api, GET /api/samples[/:name], GET /api/try-samples/:name, POST /api/triage ({files, sources?, faults?, askStack?, stackAnswer?}) and the trace routes
// POST /api/trace/export and POST /api/trace/load (both work without a key and never call the model),
// and POST /api/fix ({zipBase64, edits}: applies a fix's edits to the uploaded zip; no key, no model, nothing stored).
// POST /api/triage may carry a visitor's own Gemini key (X-TriageForge-Gemini-Key) for that one
// run; it is never stored, logged or sent back (errors and the response are scrubbed of it).
// createServer() builds the server but never calls listen; src/serve.ts does that.
import http from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import type { TriageModel } from './agents/types.ts';
import { SETUP_MESSAGE } from './models/geminiTriageModel.ts';
import { ProviderError } from './models/types.ts';
import { StackQuestionPending, triage } from './orchestrator/orchestrator.ts';
import type { TriageFile, TriageInput, TriageOptions } from './orchestrator/orchestrator.ts';
import type { SourceInput } from './tools/sourceFiles.ts';
import { DailyLimiter } from './guardrails/rateLimit.ts';
import { DEFAULT_MAX_BODY_BYTES } from './config.ts';
import type { DailyLimits } from './guardrails/rateLimit.ts';
import { EDITS_MAX, SCHEMAS } from './schema/schemas.ts';
import type { FixEdit, TriageResult } from './schema/schemas.ts';
import { applyEditsToZip } from './fix/applyFix.ts';
import { validate } from './schema/validate.ts';
import { MAX_TRACE_BYTES, buildTraceFile, checkTraceFile, traceFileName } from './replay/traceFile.ts';

export type ServerMode = 'live' | 'setup';

export interface ServerOptions {
  /**
   * The model every agent calls (normally a GeminiTriageModel): mode 'live'.
   * Without one the server runs in mode 'setup': pages and samples work, POST /api/triage answers 503.
   */
  model?: TriageModel;
  /** Maximum request body size in bytes (default 2_000_000). */
  maxBodyBytes?: number;
  /** Model id reported by /health and /api in live mode (default: the model's name). */
  modelId?: string;
  /** Live mode: per-call resilience timeout in ms (default 65000). */
  timeoutMs?: number;
  /** Daily run limits for POST /api/triage (0 = no limit for that scope). Without it nothing is limited. */
  limits?: DailyLimits;
  /**
   * Number of trusted proxies in front of the app (default 0; `true` means 1). With N > 0 the
   * visitor id is the X-Forwarded-For entry N places from the right.
   */
  trustProxy?: number | boolean;
  /** Clock for the daily limits (default Date.now). */
  now?: () => number;
  /** Token limit per triage run for the agents' tool loops (default DEFAULT_MAX_RUN_TOKENS). */
  maxRunTokens?: number;
  /** Builds a model for one run with a key the visitor typed in. The key must not be kept after the run. */
  modelForKey?: (apiKey: string) => TriageModel;
}

/** Request header that carries a visitor's own Gemini key for one POST /api/triage run. */
const USER_KEY_HEADER = 'x-triageforge-gemini-key';
const USER_KEY_PATTERN = /^[A-Za-z0-9_-]{20,128}$/;
const BAD_USER_KEY_MESSAGE = 'The Gemini key you entered is not valid: use the key from https://aistudio.google.com/apikey.';
const USER_KEY_REFUSED_MESSAGE = 'This server does not accept a user Gemini key.';

/**
 * Reads the visitor's key header: null when it is missing or blank, the trimmed key when it is
 * valid, and 'invalid' when it is repeated or does not look like a Gemini key. The key is never echoed.
 */
function readUserKey(req: IncomingMessage): string | null | 'invalid' {
  const values = req.headersDistinct[USER_KEY_HEADER];
  if (values === undefined || values.length === 0) return null;
  if (values.length > 1) return 'invalid';
  const key = values[0]!.trim();
  if (key === '') return null;
  return USER_KEY_PATTERN.test(key) ? key : 'invalid';
}

/** Replaces every copy of the key in text with '[redacted]' (no-op without a key). */
function scrub(text: string, key: string | null): string {
  return key ? text.split(key).join('[redacted]') : text;
}

const QUOTA_PATTERN = /RESOURCE_EXHAUSTED|quota/i;

/**
 * A Gemini rate-limit or quota failure in err or its cause chain (up to 5 levels): a ProviderError
 * with status 429, or any error whose message mentions RESOURCE_EXHAUSTED or quota. null otherwise.
 */
export function quotaErrorOf(err: unknown): { retryAfterMs?: number } | null {
  let found = false;
  let retryAfterMs: number | undefined;
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth++) {
    const is429 = current instanceof ProviderError && current.status === 429;
    const message = (current as { message?: unknown }).message;
    if (is429 || (typeof message === 'string' && QUOTA_PATTERN.test(message))) {
      found = true;
      const ms = (current as { retryAfterMs?: unknown }).retryAfterMs;
      if (retryAfterMs === undefined && typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) retryAfterMs = ms;
    }
    current = (current as { cause?: unknown }).cause;
  }
  if (!found) return null;
  return retryAfterMs === undefined ? {} : { retryAfterMs };
}

/** Seconds to tell the visitor to wait (at least 1), or undefined without a known delay. */
function retryAfterSecOf(retryAfterMs?: number): number | undefined {
  return retryAfterMs === undefined ? undefined : Math.max(1, Math.ceil(retryAfterMs / 1000));
}

/** Fixed text for a Gemini quota/429 failure; never contains Gemini's own message. */
export function quotaMessage(retryAfterMs?: number): string {
  const head = "Gemini's rate limit or quota for this API key was reached.";
  const sec = retryAfterSecOf(retryAfterMs);
  if (sec === undefined) return `${head} Try again in a minute.`;
  return `${head} Try again in about ${sec} ${sec === 1 ? 'second' : 'seconds'}.`;
}

/** Normalise ServerOptions.trustProxy to a hop count >= 0. */
function proxyHops(value: number | boolean | undefined): number {
  if (value === true) return 1;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

/**
 * The visitor id the daily limit counts against. Each trusted proxy appends the address it saw,
 * so the entry `hops` places from the right is the one the outermost trusted proxy wrote; entries
 * further left are client-supplied and ignored. With fewer entries than hops, the leftmost is used.
 */
function visitorId(req: IncomingMessage, hops: number): string {
  if (hops > 0) {
    const header = req.headers['x-forwarded-for'];
    const raw = Array.isArray(header) ? header.join(',') : header;
    const entries = (raw ?? '')
      .split(',')
      .map((e) => e.trim())
      .filter((e) => e !== '');
    if (entries.length > 0) return entries[Math.max(0, entries.length - hops)]!;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function limitMessage(scope: 'visitor' | 'total', limit: number): string {
  return scope === 'visitor'
    ? `Daily limit reached: ${limit} runs per visitor per day. Try again after 00:00 UTC.`
    : `Daily limit reached: this server allows ${limit} runs per day in total. Try again after 00:00 UTC.`;
}

/** The plain 413 text for a body over maxBytes (the UI shows the same text before sending). */
export function tooLargeMessage(maxBytes: number): string {
  const mb = Math.round(maxBytes / 100_000) / 10;
  return `Logs too large: the limit is ${mb} MB per run (${maxBytes} bytes). Paste or upload less (for example only the last few thousand lines) and try again.`;
}

/** The 413 body of the run endpoint (readBody's default). */
function defaultTooLargeBody(maxBytes: number): unknown {
  return { error: tooLargeMessage(maxBytes), limit: { maxBytes } };
}

/** The 413 body of the trace routes. */
function traceTooLargeBody(): unknown {
  return { ok: false, error: 'The trace file is too large (over 10 MB).' };
}

function sendTooLarge(res: ServerResponse, body: unknown): void {
  sendJson(res, 413, body, { Connection: 'close' });
}

const MAX_FILES = 20;
/** Most source items per request (single files or zips); the orchestrator applies the per-file and total limits. */
const MAX_SOURCES = 2000;
const MAX_SOURCE_PATH_CHARS = 1000;
/** Standard base64 (padding optional), no whitespace. */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Repo root, valid from both src/ and dist/. */
const ROOT = new URL('../', import.meta.url);
const SAMPLES_DIR = new URL('data/samples/', ROOT);
const SAMPLE_NAME = /^[a-z0-9-]+$/;
/** The answer key of each sample is never served. */
const HIDDEN_SAMPLE_FILES = new Set(['expected.json']);
/** "Try a sample" bundles: each has sample.json, logs/ and project/ (data only; nothing runs them). */
const TRY_SAMPLES_DIR = new URL('data/try-samples/', ROOT);
const TRY_SAMPLE_MAX_FILES = 50;
const TRY_SAMPLE_MAX_BYTES = 512 * 1024;

/** Fixed allow-list of static files; request paths are never joined onto the file system. */
const STATIC_FILES: Record<string, { file: URL; type: string }> = {
  '/': { file: new URL('public/index.html', ROOT), type: 'text/html; charset=utf-8' },
  '/app.js': { file: new URL('public/app.js', ROOT), type: 'text/javascript; charset=utf-8' },
  '/render.js': { file: new URL('public/render.js', ROOT), type: 'text/javascript; charset=utf-8' },
  '/replay.js': { file: new URL('public/replay.js', ROOT), type: 'text/javascript; charset=utf-8' },
  '/styles.css': { file: new URL('public/styles.css', ROOT), type: 'text/css; charset=utf-8' },
};

/**
 * UI fault switch: one real model call fails once per agent (a 429 for the log analyst,
 * retried after 1 s, and a malformed root-cause reply that is repaired). The answer still comes from the model.
 */
const LIVE_FAULTS: NonNullable<TriageOptions['faults']> = [
  { kind: 'rate_limit', agents: ['log_analyst'], retryAfterMs: 1000 },
  { kind: 'malformed', agents: ['root_cause'] },
];
const DEFAULT_LIVE_TIMEOUT_MS = 65000;

const ENDPOINTS = [
  'GET /',
  'GET /health',
  'GET /api',
  'GET /api/samples',
  'GET /api/samples/:name',
  'GET /api/try-samples/:name',
  'POST /api/triage',
  'POST /api/trace/export',
  'POST /api/trace/load',
  'POST /api/fix',
];

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
  includeBody = true,
): void {
  sendRawJson(res, status, JSON.stringify(body), headers, includeBody);
}

/** Sends already serialized JSON text with the same headers as sendJson. */
function sendRawJson(
  res: ServerResponse,
  status: number,
  text: string,
  headers: Record<string, string> = {},
  includeBody = true,
): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(text)),
    ...headers,
  });
  res.end(includeBody ? text : undefined);
}

function sendError(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  sendJson(res, status, { error: message }, headers);
}

/**
 * Reads the body up to maxBytes; resolves null if a 413 was sent instead.
 * tooLargeBody builds the 413 JSON body (default: the run endpoint's message with the limit).
 * Over the limit (declared Content-Length or streamed bytes) it stops buffering but keeps
 * reading and discarding the upload, and sends the 413 once the request has ended, so the
 * client is not reset mid-upload and does receive the JSON error. Past 2 x maxBytes of
 * discarded data it answers and destroys the request.
 */
function readBody(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
  tooLargeBody: (maxBytes: number) => unknown = defaultTooLargeBody,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const declared = Number(req.headers['content-length']);
    let overLimit = Number.isFinite(declared) && declared > maxBytes;

    /** Sends the 413 exactly once and resolves null. */
    const answerTooLarge = (): void => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      sendTooLarge(res, tooLargeBody(maxBytes));
      resolve(null);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (!overLimit && size > maxBytes) {
        overLimit = true;
        chunks.length = 0;
      }
      if (overLimit) {
        if (size > 2 * maxBytes) {
          // Far past the limit: answer, then stop reading the upload once the answer is flushed.
          answerTooLarge();
          if (res.writableFinished || res.destroyed) req.destroy();
          else {
            res.once('finish', () => req.destroy());
            res.once('close', () => req.destroy());
          }
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (overLimit) {
        answerTooLarge();
        return;
      }
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (overLimit) resolve(null);
      else reject(err);
    });
    req.on('close', () => {
      // The client went away while its oversized upload was being discarded: nothing to answer.
      if (settled || !overLimit) return;
      settled = true;
      resolve(null);
    });
  });
}

interface TriageBody {
  files: TriageFile[];
  sources: SourceInput[];
  faults: boolean;
  /** True when the caller can answer a stack question in a follow-up request. */
  askStack: boolean;
  /** The caller's answer to an earlier stack question (trimmed, 1..STACK_ANSWER_BODY_MAX chars). */
  stackAnswer: string | null;
}

/** Longest stackAnswer accepted in the body (the orchestrator cleans and cuts it again). */
const STACK_ANSWER_BODY_MAX = 200;
const BAD_STACK_ANSWER_MESSAGE = `stackAnswer must be a string of 1 to ${STACK_ANSWER_BODY_MAX} characters`;

/** body.sources: optional array of {path, content} or {path, zipBase64} (exactly one of the two). */
function parseSources(sources: unknown): SourceInput[] {
  if (sources === undefined) return [];
  if (!Array.isArray(sources) || sources.length > MAX_SOURCES) {
    throw new HttpError(400, `sources must be an array of at most ${MAX_SOURCES} items`);
  }
  return sources.map((s: unknown, i: number): SourceInput => {
    if (s === null || typeof s !== 'object' || Array.isArray(s)) {
      throw new HttpError(400, `sources[${i}] must be an object`);
    }
    const { path, content, zipBase64 } = s as { path?: unknown; content?: unknown; zipBase64?: unknown };
    if (typeof path !== 'string' || path.length === 0 || path.length > MAX_SOURCE_PATH_CHARS) {
      throw new HttpError(400, `sources[${i}].path must be a non-empty string of at most ${MAX_SOURCE_PATH_CHARS} characters`);
    }
    if ((content === undefined) === (zipBase64 === undefined)) {
      throw new HttpError(400, `sources[${i}] must have exactly one of content or zipBase64`);
    }
    if (content !== undefined) {
      if (typeof content !== 'string') throw new HttpError(400, `sources[${i}].content must be a string`);
      return { path, content };
    }
    if (typeof zipBase64 !== 'string' || zipBase64.length === 0 || !BASE64.test(zipBase64)) {
      throw new HttpError(400, `sources[${i}].zipBase64 must be a non-empty base64 string`);
    }
    return { path, zipBase64 };
  });
}

function parseBody(text: string): TriageBody {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'body must be valid JSON');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'body must be a JSON object');
  }
  const { files, sources, faults, askStack, stackAnswer } = body as {
    files?: unknown;
    sources?: unknown;
    faults?: unknown;
    askStack?: unknown;
    stackAnswer?: unknown;
  };
  if (faults !== undefined && typeof faults !== 'boolean') {
    throw new HttpError(400, 'faults must be a boolean');
  }
  if (askStack !== undefined && typeof askStack !== 'boolean') {
    throw new HttpError(400, 'askStack must be a boolean');
  }
  let answer: string | null = null;
  if (stackAnswer !== undefined) {
    if (typeof stackAnswer !== 'string') throw new HttpError(400, BAD_STACK_ANSWER_MESSAGE);
    answer = stackAnswer.trim();
    if (answer.length < 1 || answer.length > STACK_ANSWER_BODY_MAX) throw new HttpError(400, BAD_STACK_ANSWER_MESSAGE);
  }
  const parsedSources = parseSources(sources);
  if (parsedSources.length > 0 && (!Array.isArray(files) || files.length === 0)) {
    throw new HttpError(400, 'sources need at least one log file in files: add the failing log next to the source files');
  }
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES) {
    throw new HttpError(400, `files must be an array of 1-${MAX_FILES} items`);
  }
  const parsed = files.map((f: unknown, i: number): TriageFile => {
    if (f === null || typeof f !== 'object' || Array.isArray(f)) {
      throw new HttpError(400, `files[${i}] must be an object`);
    }
    const { name, content } = f as { name?: unknown; content?: unknown };
    if (typeof name !== 'string' || name.length === 0) {
      throw new HttpError(400, `files[${i}].name must be a non-empty string`);
    }
    if (typeof content !== 'string') {
      throw new HttpError(400, `files[${i}].content must be a string`);
    }
    return { name, content };
  });
  return { files: parsed, sources: parsedSources, faults: faults === true, askStack: askStack === true, stackAnswer: answer };
}

/** Body of POST /api/trace/export: {result}, parsed in the parseBody style. */
function parseExportBody(text: string): unknown {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'body must be valid JSON');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'body must be a JSON object');
  }
  if (!Object.hasOwn(body, 'result')) {
    throw new HttpError(400, 'result is required');
  }
  return (body as { result: unknown }).result;
}

/** Body of POST /api/fix: {zipBase64, edits}, parsed in the parseBody style. */
function parseFixBody(text: string): { zip: Buffer; edits: FixEdit[] } {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'body must be valid JSON');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'body must be a JSON object');
  }
  const { zipBase64, edits } = body as { zipBase64?: unknown; edits?: unknown };
  if (typeof zipBase64 !== 'string' || zipBase64.length === 0 || !BASE64.test(zipBase64)) {
    throw new HttpError(400, 'zipBase64 must be a non-empty base64 string');
  }
  if (!Array.isArray(edits) || edits.length < 1 || edits.length > EDITS_MAX) {
    throw new HttpError(400, `edits must be an array of 1-${EDITS_MAX} items`);
  }
  const parsed = edits.map((e: unknown, i: number): FixEdit => {
    if (e === null || typeof e !== 'object' || Array.isArray(e)) throw new HttpError(400, `edits[${i}] must be an object`);
    const { file, find, replace } = e as { file?: unknown; find?: unknown; replace?: unknown };
    if (typeof file !== 'string' || file.length === 0) throw new HttpError(400, `edits[${i}].file must be a non-empty string`);
    if (typeof find !== 'string' || find.length === 0) throw new HttpError(400, `edits[${i}].find must be a non-empty string`);
    if (typeof replace !== 'string') throw new HttpError(400, `edits[${i}].replace must be a string`);
    return { file, find, replace };
  });
  return { zip: Buffer.from(zipBase64, 'base64'), edits: parsed };
}

/** A header-safe list of paths: commas, '%' and anything outside printable ASCII are percent-encoded. */
function headerPaths(paths: string[]): string {
  return paths.map((p) => p.replace(/[^\x21-\x7e]|[,%]/gu, (c) => encodeURIComponent(c))).join(',');
}

function isMissing(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Sample directory names under data/samples (sorted), or [] when there are none. */
async function listSampleNames(): Promise<string[]> {
  try {
    const entries = await readdir(SAMPLES_DIR, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && SAMPLE_NAME.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
}

/** Visible file names of one sample (expected.json excluded), or null if it does not exist. */
async function listSampleFiles(name: string): Promise<string[] | null> {
  if (!SAMPLE_NAME.test(name)) return null;
  try {
    const entries = await readdir(new URL(name + '/', SAMPLES_DIR), { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && !HIDDEN_SAMPLE_FILES.has(e.name))
      .map((e) => e.name)
      .sort();
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

interface TrySample {
  name: string;
  title: string;
  files: { name: string; content: string }[];
  sources: { path: string; content: string }[];
}

/** Over the file or byte cap of a try sample (the bundles are far below it). */
class TrySampleTooLarge extends Error {}

/**
 * Reads one "Try a sample" bundle, or null when the name is invalid or the bundle does not exist.
 * Only real directories are entered and only regular files read (symlinks and dot names skipped).
 */
async function readTrySample(name: string): Promise<TrySample | null> {
  if (!SAMPLE_NAME.test(name)) return null;
  const dir = new URL(name + '/', TRY_SAMPLES_DIR);
  let count = 0;
  let bytes = 0;
  const readCapped = async (file: URL): Promise<string> => {
    count += 1;
    if (count > TRY_SAMPLE_MAX_FILES) throw new TrySampleTooLarge('too many files');
    const content = await readFile(file, 'utf8');
    bytes += Buffer.byteLength(content);
    if (bytes > TRY_SAMPLE_MAX_BYTES) throw new TrySampleTooLarge('too many bytes');
    return content;
  };

  const logsDir = new URL('logs/', dir);
  const files: { name: string; content: string }[] = [];
  try {
    const entries = await readdir(logsDir, { withFileTypes: true });
    const names = entries
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();
    for (const file of names) files.push({ name: file, content: await readCapped(new URL(encodeURIComponent(file), logsDir)) });
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }

  const sources: { path: string; content: string }[] = [];
  const walk = async (folder: URL, prefix: string): Promise<void> => {
    const entries = await readdir(folder, { withFileTypes: true });
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) await walk(new URL(encodeURIComponent(e.name) + '/', folder), prefix + e.name + '/');
      else if (e.isFile()) sources.push({ path: prefix + e.name, content: await readCapped(new URL(encodeURIComponent(e.name), folder)) });
    }
  };
  try {
    await walk(new URL('project/', dir), '');
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
  sources.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  let title = name;
  try {
    const meta = JSON.parse(await readFile(new URL('sample.json', dir), 'utf8')) as { title?: unknown };
    if (meta && typeof meta.title === 'string' && meta.title.trim() !== '') title = meta.title;
  } catch {
    // no or unreadable sample.json: the name is the title
  }
  return { name, title, files, sources };
}

/**
 * Takes req.url up to the first '?' or '#' without treating it as an authority.
 * Returns the decoded path, or null if it does not start with '/' or cannot be decoded.
 * Callers compare the result exactly, so '//health' does not match '/health'.
 */
function parsePathname(url: string | undefined): string | null {
  const raw = url ?? '/';
  const end = raw.search(/[?#]/);
  const path = end === -1 ? raw : raw.slice(0, end);
  if (!path.startsWith('/')) return null;
  try {
    return decodeURIComponent(path);
  } catch {
    return null;
  }
}

/** Sends a 200 run reply; with a visitor key, every copy of the key is scrubbed from it first. */
function sendResult(res: ServerResponse, result: unknown, userKey: string | null): void {
  if (userKey !== null) {
    // Backstop: the key must never reach the response, even if a model reply echoed it.
    const json = JSON.stringify(result);
    if (json.includes(userKey)) {
      sendRawJson(res, 200, scrub(json, userKey));
      return;
    }
  }
  sendJson(res, 200, result);
}

/** Sends the 429 for a Gemini quota failure: fixed text, quota.retryAfterSec and Retry-After when known. */
function sendQuotaError(res: ServerResponse, retryAfterMs: number | undefined, userKey: string | null): void {
  const sec = retryAfterSecOf(retryAfterMs);
  const body = { error: quotaMessage(retryAfterMs), quota: sec === undefined ? {} : { retryAfterSec: sec } };
  const headers: Record<string, string> = sec === undefined ? {} : { 'Retry-After': String(sec) };
  // The text is fixed, but the same key scrub as sendResult runs anyway.
  sendRawJson(res, 429, scrub(JSON.stringify(body), userKey), headers);
}

export function createServer(options: ServerOptions = {}): Server {
  const model = options.model ?? null;
  const mode: ServerMode = model ? 'live' : 'setup';
  const modelId = model ? (options.modelId ?? model.name) : null;
  // True when visitors may send their own Gemini key for one run (mode still follows the server's key).
  const acceptsUserKey = options.modelForKey !== undefined;
  // Setup mode adds the setup text to /health and /api.
  const setupInfo = model ? {} : { setup: SETUP_MESSAGE };
  const liveResilience = { timeoutMs: options.timeoutMs ?? DEFAULT_LIVE_TIMEOUT_MS };
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const startedAt = Date.now();
  const hops = proxyHops(options.trustProxy);
  const limiter = options.limits ? new DailyLimiter(options.limits, options.now) : null;
  const limitsInfo = {
    limits: {
      perVisitor: Math.max(0, options.limits?.perVisitor ?? 0),
      total: Math.max(0, options.limits?.total ?? 0),
    },
  };

  async function handleTriage(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The visitor's own key is checked before the body is read; it is never echoed or logged.
    const userKey = readUserKey(req);
    if (userKey === 'invalid') {
      req.resume();
      sendError(res, 400, BAD_USER_KEY_MESSAGE);
      return;
    }
    if (userKey === null && !model) {
      // Setup mode: no model, so nothing runs and nothing is invented.
      req.resume();
      sendJson(res, 503, { error: SETUP_MESSAGE, setup: true });
      return;
    }
    if (userKey !== null && !options.modelForKey) {
      req.resume();
      sendError(res, 400, USER_KEY_REFUSED_MESSAGE);
      return;
    }
    const text = await readBody(req, res, maxBodyBytes);
    if (text === null) return;
    let parsed: TriageBody;
    try {
      parsed = parseBody(text);
    } catch (err) {
      if (err instanceof HttpError) {
        sendError(res, err.status, err.message);
        return;
      }
      throw err;
    }
    // Counted only now: setup-mode 503s, 413s and 400s never use up a run.
    if (limiter) {
      const decision = limiter.take(visitorId(req, hops));
      if (!decision.ok) {
        const { scope, limit, retryAfterSec } = decision;
        sendJson(
          res,
          429,
          { error: limitMessage(scope, limit), limit: { scope, limit, retryAfterSec } },
          { 'Retry-After': String(retryAfterSec) },
        );
        return;
      }
    }
    let result: unknown;
    try {
      // A user key gets its own model for this request only; the server's model is not used then.
      const runModel = userKey !== null && options.modelForKey ? options.modelForKey(userKey) : model;
      if (!runModel) throw new Error('no model for this run');
      // Faults are applied per request through triage() options; the shared model is never wrapped.
      const triageOptions: TriageOptions = parsed.faults
        ? { model: runModel, faults: LIVE_FAULTS, resilience: liveResilience, maxRunTokens: options.maxRunTokens }
        : { model: runModel, resilience: liveResilience, maxRunTokens: options.maxRunTokens };
      // Without sources the input is exactly {files}, so runs without sources are unchanged.
      const input: TriageInput = parsed.sources.length > 0 ? { files: parsed.files, sources: parsed.sources } : { files: parsed.files };
      if (parsed.stackAnswer !== null) input.stackAnswer = parsed.stackAnswer;
      else if (parsed.askStack) {
        // The visitor answers in a second POST (with stackAnswer); this run stops at the question.
        triageOptions.askUser = async (q) => {
          throw new StackQuestionPending(q);
        };
      }
      result = await triage(input, triageOptions);
    } catch (err) {
      if (err instanceof StackQuestionPending) {
        // Not a failure: the run waits for the visitor's answer (the rate-limit slot stays used).
        const pending = {
          version: 1,
          needsAnswer: true,
          runId: err.runId,
          question: { text: err.question.text, options: err.question.options },
          trace: err.trace,
        };
        sendResult(res, pending, userKey);
        return;
      }
      console.error('triage failed:', userKey ? scrub(String((err as Error)?.stack ?? err), userKey) : err);
      const quota = quotaErrorOf(err);
      if (quota) {
        sendQuotaError(res, quota.retryAfterMs, userKey);
        return;
      }
      sendError(res, 500, 'triage failed');
      return;
    }
    sendResult(res, result, userKey);
  }

  /** POST /api/trace/export: wraps a finished run in a trace file. Works in setup mode; no model call. */
  async function handleTraceExport(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const text = await readBody(req, res, MAX_TRACE_BYTES, traceTooLargeBody);
    if (text === null) return;
    let result: unknown;
    try {
      result = parseExportBody(text);
    } catch (err) {
      if (err instanceof HttpError) {
        sendError(res, err.status, err.message);
        return;
      }
      throw err;
    }
    const check = validate(SCHEMAS.TriageResult, result);
    if (!check.valid) {
      sendError(res, 400, `Cannot export: the run result does not match the TriageResult schema: ${check.errors.slice(0, 3).join('; ')}`);
      return;
    }
    const file = buildTraceFile(result as TriageResult);
    sendJson(res, 200, file, { 'Content-Disposition': `attachment; filename="${traceFileName(result)}"` });
  }

  /** POST /api/trace/load: checks an uploaded or pasted trace file (raw text). Works in setup mode; no model call. */
  async function handleTraceLoad(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const text = await readBody(req, res, MAX_TRACE_BYTES, traceTooLargeBody);
    if (text === null) return;
    const check = checkTraceFile(text);
    if (!check.ok) {
      sendJson(res, check.status, { ok: false, error: check.error });
      return;
    }
    sendJson(res, 200, { ok: true, exportedAt: check.file.exportedAt, result: check.file.result });
  }

  /** POST /api/fix: applies edits to the uploaded zip and answers the fixed zip. No model, no key; nothing is stored or logged. */
  async function handleFix(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const text = await readBody(req, res, maxBodyBytes);
    if (text === null) return;
    let parsed: { zip: Buffer; edits: FixEdit[] };
    try {
      parsed = parseFixBody(text);
    } catch (err) {
      if (err instanceof HttpError) {
        sendError(res, err.status, err.message);
        return;
      }
      throw err;
    }
    const result = applyEditsToZip(parsed.zip, parsed.edits);
    if (result.changed.length === 0) {
      sendJson(res, 422, { error: 'No edit could be applied to the zip.', errors: result.errors });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': String(result.zip.length),
      'Content-Disposition': 'attachment; filename="fixed.zip"',
      'X-Fix-Changed': headerPaths(result.changed),
      'Cache-Control': 'no-store',
    });
    res.end(result.zip);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const pathname = parsePathname(req.url);
    if (pathname === null) {
      sendError(res, 400, 'bad request url');
      return;
    }

    if (pathname === '/health') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendError(res, 405, 'method not allowed', { Allow: 'GET, HEAD' });
        return;
      }
      const body = {
        status: 'ok',
        mode,
        model: modelId,
        userKey: acceptsUserKey,
        ...setupInfo,
        ...limitsInfo,
        maxBodyBytes,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      };
      sendJson(res, 200, body, {}, method === 'GET');
      return;
    }

    const asset = Object.hasOwn(STATIC_FILES, pathname) ? STATIC_FILES[pathname] : undefined;
    if (asset) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendError(res, 405, 'method not allowed', { Allow: 'GET, HEAD' });
        return;
      }
      let data: Buffer;
      try {
        data = await readFile(asset.file);
      } catch (err) {
        if (isMissing(err)) {
          sendError(res, 404, 'not found');
          return;
        }
        throw err;
      }
      res.writeHead(200, {
        'Content-Type': asset.type,
        'Content-Length': String(data.length),
        'Content-Security-Policy': "default-src 'self'",
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
      });
      res.end(method === 'GET' ? data : undefined);
      return;
    }

    if (pathname === '/api') {
      if (method !== 'GET') {
        sendError(res, 405, 'method not allowed', { Allow: 'GET' });
        return;
      }
      sendJson(res, 200, { name: 'TriageForge', mode, model: modelId, userKey: acceptsUserKey, ...setupInfo, ...limitsInfo, maxBodyBytes, endpoints: ENDPOINTS });
      return;
    }

    if (pathname === '/api/samples') {
      if (method !== 'GET') {
        sendError(res, 405, 'method not allowed', { Allow: 'GET' });
        return;
      }
      const samples: { name: string; files: string[] }[] = [];
      for (const name of await listSampleNames()) {
        const files = await listSampleFiles(name);
        if (files && files.length > 0) samples.push({ name, files });
      }
      sendJson(res, 200, samples);
      return;
    }

    if (pathname.startsWith('/api/samples/')) {
      if (method !== 'GET') {
        sendError(res, 405, 'method not allowed', { Allow: 'GET' });
        return;
      }
      const name = pathname.slice('/api/samples/'.length);
      const names = await listSampleFiles(name);
      if (names === null) {
        sendError(res, 404, 'sample not found');
        return;
      }
      const dir = new URL(name + '/', SAMPLES_DIR);
      const files: { name: string; content: string }[] = [];
      for (const file of names) {
        files.push({ name: file, content: await readFile(new URL(file, dir), 'utf8') });
      }
      sendJson(res, 200, { name, files });
      return;
    }

    if (pathname.startsWith('/api/try-samples/')) {
      if (method !== 'GET') {
        sendError(res, 405, 'method not allowed', { Allow: 'GET' });
        return;
      }
      let sample: TrySample | null;
      try {
        sample = await readTrySample(pathname.slice('/api/try-samples/'.length));
      } catch (err) {
        if (err instanceof TrySampleTooLarge) {
          sendError(res, 500, 'try sample too large');
          return;
        }
        throw err;
      }
      if (sample === null) {
        sendError(res, 404, 'try sample not found');
        return;
      }
      sendJson(res, 200, sample);
      return;
    }

    if (pathname === '/api/triage') {
      if (method !== 'POST') {
        sendError(res, 405, 'method not allowed', { Allow: 'POST' });
        return;
      }
      await handleTriage(req, res);
      return;
    }

    if (pathname === '/api/fix') {
      if (method !== 'POST') {
        sendError(res, 405, 'method not allowed', { Allow: 'POST' });
        return;
      }
      await handleFix(req, res);
      return;
    }

    if (pathname === '/api/trace/export' || pathname === '/api/trace/load') {
      if (method !== 'POST') {
        sendError(res, 405, 'method not allowed', { Allow: 'POST' });
        return;
      }
      if (pathname === '/api/trace/export') await handleTraceExport(req, res);
      else await handleTraceLoad(req, res);
      return;
    }

    sendError(res, 404, 'not found');
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      console.error('request failed:', err);
      sendError(res, 500, 'internal error');
    });
  });
}

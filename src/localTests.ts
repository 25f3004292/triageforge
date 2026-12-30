// Local test triage: `npm run triage -- --repo <path> --test "<cmd>"`.
// Runs the user's own test command on their machine (the Gemini key is removed
// from the child's environment), captures the output and the source files it
// points at, and sends them through the same triage() pipeline as the CLI.
import { spawn, spawnSync } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.ts';
import { triage } from './orchestrator/orchestrator.ts';
import type { RetestRunInfo, TriageFile, TriageInput, TriageOptions } from './orchestrator/orchestrator.ts';
import type { FetchLike } from './models/gemini.ts';
import { MISSING_KEY_MESSAGE, createGeminiTriageModel, liveResilienceTimeoutMs } from './models/geminiTriageModel.ts';
import { IGNORED_DIRS, SOURCE_LIMITS } from './tools/sourceFiles.ts';
import type { SourceInput } from './tools/sourceFiles.ts';
import { RETEST_OUTPUT_TAIL_MAX } from './schema/schemas.ts';
import type { Diagnosis, TestRunSummary } from './schema/schemas.ts';
import { tryLocalFix } from './fix/localFix.ts';
import type { LocalFixAttempt, LocalFixOutcome } from './fix/localFix.ts';

export const DEFAULT_TEST_TIMEOUT_MS = 300_000;
export const MAX_TEST_OUTPUT_CHARS = 200_000; // keep the TAIL when longer, set truncated=true
export const MAX_SOURCE_FILES = 8;
export const MAX_SOURCE_CHARS = 4000; // per file (= orchestrator ATTACHMENT_TEXT_MAX)

export const LOCAL_USAGE = 'Usage: npm run triage -- --repo <path> --test "<test command>"  (runs your tests locally, sends failures to Gemini)';
export const TEST_OUTPUT_FILE = 'test-output.log';

/** Env vars that carry the Gemini key; they never reach the test process. */
const KEY_VARS = ['TRIAGEFORGE_GEMINI_API_KEY', 'GEMINI_API_KEY'];
/** Grace period after a timeout kill before we stop waiting for the pipes to close. */
const KILL_GRACE_MS = 2000;

export interface TestRunResult {
  repo: string;
  command: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  output: string;
  truncated: boolean;
}

export interface RunTestsOptions {
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}

export interface SourceFile {
  /** Repo-relative, forward slashes. */
  path: string;
  content: string;
}

export interface LocalTriageDeps {
  fetch?: FetchLike;
  baseUrl?: string;
  out?: (t: string) => void;
  err?: (t: string) => void;
  /** Test command timeout (default DEFAULT_TEST_TIMEOUT_MS). */
  timeoutMs?: number;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}

/** The child's environment: the given env without the Gemini key variables (any case on Windows). */
function childEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (KEY_VARS.includes(k.toUpperCase())) continue;
    out[k] = v;
  }
  return out;
}

function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    // Already gone.
  }
}

/** Runs the command in the repo with a shell. Never throws for a failing command. */
export function runUserTests(repo: string, command: string, opts: RunTestsOptions = {}): Promise<TestRunResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
  const started = Date.now();
  let output = '';
  let truncated = false;
  const append = (chunk: Buffer | string): void => {
    output += chunk.toString();
    // Trim now and then so a chatty command cannot grow the buffer without bound.
    if (output.length > MAX_TEST_OUTPUT_CHARS * 2) {
      output = output.slice(-MAX_TEST_OUTPUT_CHARS);
      truncated = true;
    }
  };
  return new Promise<TestRunResult>((done) => {
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = (exitCode: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      if (output.length > MAX_TEST_OUTPUT_CHARS) {
        output = output.slice(-MAX_TEST_OUTPUT_CHARS);
        truncated = true;
      }
      done({ repo, command, exitCode, signal, timedOut, durationMs: Date.now() - started, output, truncated });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, {
        cwd: repo,
        shell: true,
        env: childEnv(opts.env ?? process.env),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (e) {
      append(message(e));
      finish(null, null);
      return;
    }
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (e) => {
      append((output && !output.endsWith('\n') ? '\n' : '') + message(e));
      finish(null, null);
    });
    child.on('close', (code, signal) => finish(code, signal));
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
      // Grandchildren may hold the pipes open; do not wait for them forever.
      grace = setTimeout(() => finish(child.exitCode, child.signalCode), KILL_GRACE_MS);
    }, timeoutMs);
  });
}

// ---------- source file collection ----------

const CODE_EXT = '(?:tsx|ts|jsx|mjs|cjs|js|py|go|rb|java|rs|php|cs|kt)';
const FILE_URL_RE = new RegExp(`file:\\/\\/[^\\s'"\`()<>]+?\\.${CODE_EXT}(?![\\w])`, 'g');
const PY_FILE_RE = /File "([^"]+\.py)"/g;
const PATH_RE = new RegExp(`(?:[A-Za-z]:[\\\\/])?[\\w.@~\\-\\\\/]*[\\w\\-]\\.${CODE_EXT}(?![\\w])`, 'g');
/** Folders never read: the source tree's IGNORED_DIRS plus 'venv'. */
const SKIP_DIRS = new Set<string>([...IGNORED_DIRS, 'venv']);
/** Files bigger than this many bytes are skipped before reading (UTF-8 uses at most 4 bytes per char). */
const MAX_SOURCE_BYTES = 4 * SOURCE_LIMITS.maxFileChars;
/** How many leading bytes are checked for a NUL (same as buildSourceTree). */
const BINARY_SNIFF_BYTES = 8192;
const JS_EXTS = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx'];
const JS_IMPORT_RES = [
  /\b(?:import|export)\s[^'"`;]*?\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/g,
  /\bimport\s*['"](\.{1,2}\/[^'"]+)['"]/g,
  /\bimport\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g,
];
const PY_FROM_RE = /^\s*from\s+(\.*[\w.]*)\s+import\b/gm;
const PY_IMPORT_RE = /^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/gm;

/** Path-like tokens in the output, in order of first appearance. */
function pathTokens(output: string): string[] {
  const found: { at: number; path: string }[] = [];
  let rest = output;
  for (const m of output.matchAll(FILE_URL_RE)) {
    try {
      found.push({ at: m.index ?? 0, path: fileURLToPath(m[0]) });
    } catch {
      // Not a valid file URL for this platform.
    }
  }
  rest = rest.replace(FILE_URL_RE, (s) => ' '.repeat(s.length));
  for (const m of rest.matchAll(PY_FILE_RE)) found.push({ at: m.index ?? 0, path: m[1] });
  rest = rest.replace(PY_FILE_RE, (s) => ' '.repeat(s.length));
  for (const m of rest.matchAll(PATH_RE)) found.push({ at: m.index ?? 0, path: m[0] });
  found.sort((a, b) => a.at - b.at);
  return found.map((f) => f.path);
}

/** Repo-relative forward-slash path if `candidate` is an existing regular file inside the repo; else null. */
async function inRepo(realRepo: string, candidate: string): Promise<string | null> {
  try {
    const real = await realpath(candidate);
    const info = await stat(real);
    if (!info.isFile()) return null;
    const rel = relative(realRepo, real);
    if (rel === '' || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return null;
    const parts = rel.split(sep);
    if (parts.some((p) => SKIP_DIRS.has(p))) return null;
    return parts.join('/');
  } catch {
    return null;
  }
}

function jsCandidates(fromDir: string, spec: string): string[] {
  const base = resolve(fromDir, spec);
  const ext = extname(base);
  const out = [base];
  if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
    // TypeScript sources import './x.js' for x.ts.
    const stem = base.slice(0, -ext.length);
    out.push(stem + (ext === '.jsx' ? '.tsx' : ext === '.mjs' ? '.mts' : ext === '.cjs' ? '.cts' : '.ts'));
  }
  if (!JS_EXTS.includes(ext)) {
    for (const e of JS_EXTS) out.push(base + e);
    for (const e of JS_EXTS) out.push(join(base, 'index' + e));
  }
  return out;
}

function pyCandidates(fromDir: string, realRepo: string, mod: string): string[] {
  const dots = /^\.*/.exec(mod)![0].length;
  const name = mod.slice(dots);
  if (name === '') return [];
  const relPath = name.split('.').join(sep) + '.py';
  if (dots > 0) {
    let dir = fromDir;
    for (let i = 1; i < dots; i++) dir = dirname(dir);
    return [join(dir, relPath)];
  }
  return [join(fromDir, relPath), join(realRepo, relPath)];
}

function importCandidates(absFile: string, content: string, realRepo: string): string[][] {
  const dir = dirname(absFile);
  const ext = extname(absFile).toLowerCase();
  const groups: string[][] = [];
  if (['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'].includes(ext)) {
    const specs: { at: number; spec: string }[] = [];
    for (const re of JS_IMPORT_RES) for (const m of content.matchAll(re)) specs.push({ at: m.index ?? 0, spec: m[1] });
    specs.sort((a, b) => a.at - b.at);
    for (const s of specs) groups.push(jsCandidates(dir, s.spec));
  } else if (ext === '.py') {
    const mods: { at: number; mod: string }[] = [];
    for (const m of content.matchAll(PY_FROM_RE)) mods.push({ at: m.index ?? 0, mod: m[1] });
    for (const m of content.matchAll(PY_IMPORT_RE)) {
      for (const mod of m[1].split(',')) mods.push({ at: m.index ?? 0, mod: mod.trim() });
    }
    mods.sort((a, b) => a.at - b.at);
    for (const m of mods) groups.push(pyCandidates(dir, realRepo, m.mod));
  }
  return groups;
}

/**
 * Reads one file as strict UTF-8 text. Null when it is too large (checked with stat, before
 * reading) or binary (a NUL in the first 8 KB, or bytes that are not valid UTF-8).
 */
async function readSourceText(file: string): Promise<string | null> {
  try {
    if ((await stat(file)).size > MAX_SOURCE_BYTES) return null;
    const bytes = await readFile(file);
    if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Source files the test output points at (stack frames, file:// URLs, Python tracebacks),
 * plus one level of their relative imports, with their FULL text. Only regular text files
 * inside the repo (too large or binary files are skipped), never under SKIP_DIRS.
 */
export async function collectFullSourceFiles(
  repo: string,
  output: string,
  opts: { maxFiles?: number } = {},
): Promise<SourceFile[]> {
  const maxFiles = opts.maxFiles ?? MAX_SOURCE_FILES;
  let realRepo: string;
  try {
    realRepo = await realpath(repo);
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const direct: string[] = [];
  for (const token of pathTokens(output)) {
    const candidate = isAbsolute(token) ? token : resolve(realRepo, token);
    const rel = await inRepo(realRepo, candidate);
    if (rel === null || seen.has(rel)) continue;
    seen.add(rel);
    direct.push(rel);
  }

  const contents = new Map<string, string | null>();
  const read = async (rel: string): Promise<string | null> => {
    const cached = contents.get(rel);
    if (cached !== undefined) return cached;
    const text = await readSourceText(join(realRepo, ...rel.split('/')));
    contents.set(rel, text);
    return text;
  };

  const ordered = direct.slice();
  for (const rel of direct) {
    const text = await read(rel);
    if (text === null) continue;
    for (const group of importCandidates(join(realRepo, ...rel.split('/')), text, realRepo)) {
      for (const candidate of group) {
        const imported = await inRepo(realRepo, candidate);
        if (imported === null) continue;
        if (!seen.has(imported)) {
          seen.add(imported);
          ordered.push(imported);
        }
        break;
      }
    }
  }

  const files: SourceFile[] = [];
  for (const rel of ordered) {
    if (files.length >= maxFiles) break;
    const text = await read(rel);
    if (text === null) continue;
    files.push({ path: rel, content: text });
  }
  return files;
}

/** Each file cut to maxChars (default MAX_SOURCE_CHARS), for the attachments. */
function cutSources(files: SourceFile[], maxChars: number = MAX_SOURCE_CHARS): SourceFile[] {
  return files.map((f) => ({ path: f.path, content: f.content.slice(0, maxChars) }));
}

/** collectFullSourceFiles, with each file cut to maxChars (default MAX_SOURCE_CHARS). */
export async function collectSourceFiles(
  repo: string,
  output: string,
  opts: { maxFiles?: number; maxChars?: number } = {},
): Promise<SourceFile[]> {
  return cutSources(await collectFullSourceFiles(repo, output, { maxFiles: opts.maxFiles }), opts.maxChars);
}

// ---------- triage files ----------

// Failure lines in test runner output. The log parser only treats lines with a level it
// knows (ISO timestamp + ERROR) or an exception class name as errors, so these get one.
const FAILURE_LINE_RE = /\bnot ok\b|AssertionError|\bFAIL(?:ED)?\b|Error:|Traceback|\bexpected\b|\bactual\b|✖/i;

/** test-output.log (header + output, failure lines marked ERROR) and one attachment per source file. */
export function buildTestTriageFiles(run: TestRunResult, sources: SourceFile[]): TriageFile[] {
  const ts = new Date(Date.now()).toISOString();
  const mark = (text: string): string => `${ts} ERROR [tests] ${text}`;
  const header = [
    `Command: ${run.command}`,
    `Exit code: ${run.exitCode === null ? 'none' : run.exitCode}${run.signal ? ` (signal ${run.signal})` : ''}`,
    `Timed out: ${run.timedOut ? 'yes' : 'no'}`,
    `Duration: ${run.durationMs} ms`,
  ];
  if (run.truncated) header.push(`Output truncated: only the last ${MAX_TEST_OUTPUT_CHARS} characters are kept.`);
  if (run.timedOut) header.push(mark(`Test command timed out after ${run.durationMs} ms and was killed.`));
  else if (run.exitCode === null) header.push(mark('Test command could not be run.'));
  const body = run.output
    .split(/\r\n|\r|\n/)
    .map((line) => (line.trim() !== '' && FAILURE_LINE_RE.test(line) ? mark(line.trim()) : line));
  const files: TriageFile[] = [{ name: TEST_OUTPUT_FILE, content: [...header, '', ...body].join('\n') }];
  for (const s of sources) {
    // The sanitizer keeps only the base name of a path, so the directories go into the name.
    // The 'source__' prefix keeps a repo-root file (math.js) from taking its own path's name,
    // which is reserved for logs and attachments and would drop it from the source files.
    files.push({ name: 'source__' + s.path.split('/').join('__'), content: s.content });
  }
  return files;
}

/**
 * The TriageInput for a failed run: files = test-output.log plus the source attachments
 * (each cut to MAX_SOURCE_CHARS), sources = the same files with their full text (left out
 * when there are none).
 */
export function buildLocalTriageInput(run: TestRunResult, fullSources: SourceFile[]): TriageInput {
  const files = buildTestTriageFiles(run, cutSources(fullSources));
  const sources: SourceInput[] = fullSources.map((s) => ({ path: s.path, content: s.content }));
  return sources.length > 0 ? { files, sources } : { files };
}

// ---------- the command ----------

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

const fixes = (n: number): string => `${n} ${n === 1 ? 'fix' : 'fixes'}`;

/**
 * The 'Not fixed' line: attempts whose edits applied (so the tests re-ran) are counted
 * apart from those where no edit could be applied (tests not re-run).
 */
export function notFixedLine(attempts: LocalFixAttempt[]): string {
  const tested = attempts.filter((a) => a.applied.length > 0).length;
  const skipped = attempts.length - tested;
  if (tested === 0) {
    return attempts.length === 1
      ? 'Not fixed: the 1 proposed fix could not be applied; no copy written.'
      : `Not fixed: none of the ${attempts.length} proposed fixes could be applied; no copy written.`;
  }
  const notApplied = skipped > 0 ? `; ${fixes(skipped)} could not be applied` : '';
  return `Not fixed: the tests still fail after ${tested} tested ${tested === 1 ? 'fix' : 'fixes'}${notApplied}; no copy written.`;
}

/** Extra raw chars kept before the tail, so the orchestrator can mask before it cuts. */
const RUN_SUMMARY_TAIL_SLACK = 512;

/**
 * A test run for the result and the trace: pass/fail and the last output. The raw tail is longer
 * than RETEST_OUTPUT_TAIL_MAX and starts at a line break: the orchestrator masks it first and only
 * then cuts it to RETEST_OUTPUT_TAIL_MAX, so a secret is never cut in half before masking.
 */
export function summarizeRun(run: { exitCode: number | null; timedOut: boolean; durationMs: number; output: string }): TestRunSummary {
  const keep = RETEST_OUTPUT_TAIL_MAX + RUN_SUMMARY_TAIL_SLACK;
  let tail = run.output;
  if (tail.length > keep) {
    const cut = tail.length - keep;
    tail = tail.slice(cut);
    // Cut inside a line: drop that partial line (or the partial word when there is no line break).
    if (run.output[cut - 1] !== '\n') {
      const nl = tail.indexOf('\n');
      const ws = tail.search(/\s/);
      tail = nl >= 0 ? tail.slice(nl + 1) : ws >= 0 ? tail.slice(ws + 1) : '';
    }
  }
  return {
    passed: run.exitCode === 0 && !run.timedOut,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    durationMs: run.durationMs,
    outputTail: tail,
  };
}

/** The one stderr outcome line of the local fix step (src/fix/localFix.ts). */
function localFixLine(outcome: LocalFixOutcome): string {
  if (outcome.status === 'no-edits') {
    return 'No code edits were proposed, so no fix was applied or tested; your repo was not changed.';
  }
  if (outcome.status === 'fixed') {
    const win = outcome.attempts[outcome.attempts.length - 1]!;
    return `Fixed: the tests pass after fix #${win.rank} "${win.title}". Fixed copy written to ${outcome.outputDir}; your repo was not changed.`;
  }
  return notFixedLine(outcome.attempts);
}

/** Returns the exit code: 0 ok (or all tests passed), 1 triage failed, 2 usage or missing key. */
export async function runLocalTestTriage(
  args: { repo: string; test: string },
  env: Record<string, string | undefined>,
  deps: LocalTriageDeps = {},
): Promise<number> {
  const out = deps.out ?? ((t: string) => console.log(t));
  const err = deps.err ?? ((t: string) => console.error(t));
  const config = loadConfig(env);
  if (!config.geminiApiKey) {
    err(MISSING_KEY_MESSAGE);
    return 2;
  }
  const command = (args.test ?? '').trim();
  if (!args.repo || command === '' || !(await isDirectory(args.repo))) {
    err(LOCAL_USAGE);
    if (args.repo && !(await isDirectory(args.repo))) err(`Not a directory: ${args.repo}`);
    return 2;
  }
  const repo = resolve(args.repo);
  err(`Running tests: ${command} in ${repo}`);
  const beforeStartedAt = Date.now();
  const run = await runUserTests(repo, command, { timeoutMs: deps.timeoutMs, env });
  if (run.exitCode === 0 && !run.timedOut) {
    out('All tests passed; nothing to triage.');
    return 0;
  }
  try {
    const input = buildLocalTriageInput(run, await collectFullSourceFiles(repo, run.output));
    const status = run.timedOut ? 'timed out' : `failed (exit code ${run.exitCode === null ? 'none' : run.exitCode})`;
    err(`Tests ${status}; sending ${input.files.map((f) => f.name).join(', ')} to Gemini.`);
    const model = createGeminiTriageModel(config, { fetch: deps.fetch, baseUrl: deps.baseUrl });
    // The fix step runs once, inside triage(), so its re-runs land in the trace.
    let fixOutcome: LocalFixOutcome | null = null;
    let fixError: unknown = null;
    const retest: NonNullable<TriageOptions['retest']> = {
      command,
      before: summarizeRun(run),
      beforeStartedAt,
      async rerun(diagnosis: Diagnosis[], onRun: (r: RetestRunInfo) => void) {
        let done: LocalFixOutcome;
        try {
          done = await tryLocalFix(repo, command, diagnosis, {
            timeoutMs: deps.timeoutMs,
            env,
            note: err,
            onRun: (r) =>
              onRun({
                rank: r.rank,
                title: r.title,
                applied: r.applied,
                errors: r.errors,
                startedAt: r.startedAt,
                durationMs: r.run?.durationMs ?? 0,
                result: r.run ? summarizeRun(r.run) : null,
              }),
          });
        } catch (e) {
          fixError = e;
          throw e;
        }
        fixOutcome = done;
        return { status: done.status, outputDir: done.outputDir };
      },
    };
    const result = await triage(input, { model, resilience: { timeoutMs: liveResilienceTimeoutMs(config) }, maxRunTokens: config.maxRunTokens, retest });
    out(JSON.stringify(result, null, 2));
    const top = result.diagnosis[0];
    if (top) err(`Top diagnosis: ${top.summary}`);
    const outcome = fixOutcome as LocalFixOutcome | null;
    if (outcome) err(localFixLine(outcome));
    else {
      const why = fixError !== null ? message(fixError) : 'it did not run';
      err(`Not fixed: the fix step failed (${why}); no fixed copy was written and your repo was not changed.`);
    }
    return 0;
  } catch (e) {
    err(message(e));
    return 1;
  }
}

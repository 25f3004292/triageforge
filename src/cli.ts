// Command line triage on Google Gemini: `npm run triage -- <files...> [--src <dir|file|zip>]... [--stack "<answer>"]`,
// or `npm run triage -- --repo <path> --test "<cmd>"` (local test run, see src/localTests.ts).
// Reads the files (and the optional source files), runs triage() with the Gemini model and
// prints the TriageResult JSON. Without a key it prints what is missing and runs nothing.
import type { Stats } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.ts';
import { getEnv } from './runtime.ts';
import { triage } from './orchestrator/orchestrator.ts';
import type { StackQuestion, TriageFile, TriageInput, TriageOptions } from './orchestrator/orchestrator.ts';
import { STACK_ANSWER_MAX } from './tools/stackDetect.ts';
import type { FetchLike } from './models/gemini.ts';
import { MISSING_KEY_MESSAGE, createGeminiTriageModel, liveResilienceTimeoutMs } from './models/geminiTriageModel.ts';
import { IGNORED_DIRS, SOURCE_LIMITS } from './tools/sourceFiles.ts';
import type { SourceInput } from './tools/sourceFiles.ts';
import { runLocalTestTriage } from './localTests.ts';

export const USAGE =
  'Usage: npm run triage -- <log or attachment files...> [--src <source folder, file or .zip>]... [--stack "<language framework>"]  (needs TRIAGEFORGE_GEMINI_API_KEY or GEMINI_API_KEY)\n' +
  `       --stack answers the stack question up front (1 to ${STACK_ANSWER_MAX} chars); without it, a terminal run asks when the stack is unclear\n` +
  '       npm run triage -- --repo <path> --test "<test command>"  (runs your tests locally, sends failures to Gemini; no --stack)';

export interface CliDeps {
  fetch?: FetchLike;
  baseUrl?: string;
  out?: (text: string) => void;
  err?: (text: string) => void;
  /** Whether stdin and stdout are terminals (default: both isTTY). Only then is the stack question asked. */
  interactive?: boolean;
  /** Replaces the terminal prompt (tests). */
  askUser?: (q: StackQuestion) => Promise<string | null>;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}

const LOCAL_FLAGS = ['--repo', '--test'];

function localFlag(arg: string): string | undefined {
  return LOCAL_FLAGS.find((f) => arg === f || arg.startsWith(f + '='));
}

/**
 * Parses `--repo <path> --test <cmd>` (or the `=` forms); null on a usage error. Log files
 * and --src cannot be mixed with --repo/--test.
 */
export function parseLocalArgs(argv: string[]): { repo: string; test: string } | null {
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const flag = localFlag(arg);
    if (flag === undefined) return null;
    let value: string | undefined;
    if (arg === flag) {
      value = argv[i + 1];
      if (value === undefined || localFlag(value) !== undefined) return null;
      i++;
    } else {
      value = arg.slice(flag.length + 1);
    }
    if (value.trim() === '' || flag in values) return null;
    values[flag] = value;
  }
  const repo = values['--repo'];
  const test = values['--test'];
  return repo !== undefined && test !== undefined ? { repo, test } : null;
}

export interface LogArgs {
  logs: string[];
  src: string[];
  /** The --stack answer (trimmed), passed to triage() as input.stackAnswer. */
  stack?: string;
}

/**
 * Checks one --stack value: trimmed, 1 to STACK_ANSWER_MAX chars, not a switch. Returns the
 * trimmed answer or null (usage error). A value parseStackAnswer does not recognise is still
 * accepted: the orchestrator passes it on and keeps the detection's guess.
 */
export function parseStackValue(value: string | undefined): string | null {
  if (value === undefined) return null;
  const v = value.trim();
  if (v === '' || v.length > STACK_ANSWER_MAX || v.startsWith('--')) return null;
  return v;
}

/**
 * Splits argv into log paths, --src paths (`--src X` or `--src=X`) and one optional
 * `--stack X` / `--stack=X`; null when --src or --stack has no valid value or --stack repeats.
 */
export function parseArgs(argv: string[]): LogArgs | null {
  const logs: string[] = [];
  const src: string[] = [];
  let stack: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--stack' || a.startsWith('--stack=')) {
      if (stack !== undefined) return null;
      const raw = a === '--stack' ? argv[++i] : a.slice('--stack='.length);
      const v = parseStackValue(raw);
      if (v === null) return null;
      stack = v;
    } else if (a === '--src') {
      const v = argv[i + 1];
      if (v === undefined || v === '') return null;
      src.push(v);
      i++;
    } else if (a.startsWith('--src=')) {
      const v = a.slice('--src='.length);
      if (v === '') return null;
      src.push(v);
    } else {
      logs.push(a);
    }
  }
  return stack !== undefined ? { logs, src, stack } : { logs, src };
}

/** The question as printed on the terminal: the text, numbered options and how to answer. */
export function formatStackQuestion(q: StackQuestion): string {
  const lines = [q.text];
  q.options.forEach((o, i) => lines.push(`  ${i + 1}. ${o}`));
  lines.push(
    q.options.length > 0
      ? `Type a number or your own answer (empty line to skip): `
      : `Type your answer (empty line to skip): `,
  );
  return lines.join('\n');
}

/** Maps a typed line to the answer: a listed option's number picks it, empty means null. */
export function readStackReply(line: string, q: StackQuestion): string | null {
  const t = line.trim();
  if (t === '') return null;
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    if (n >= 1 && n <= q.options.length) return q.options[n - 1]!;
  }
  return t.length > STACK_ANSWER_MAX ? t.slice(0, STACK_ANSWER_MAX) : t;
}

type AskUser = (q: StackQuestion) => Promise<string | null>;

/** An askUser that prints the question on `output` and reads one line from `input`. */
export function terminalAskUser(input: Readable, output: Writable): AskUser {
  return async (q) => {
    const rl = createInterface({ input, output });
    try {
      // End of input (Ctrl+D) closes the interface: that counts as no answer.
      const closed = new Promise<null>((done) => rl.once('close', () => done(null)));
      const asked = rl.question(formatStackQuestion(q)).catch(() => null);
      const line = await Promise.race([asked, closed]);
      return line === null ? null : readStackReply(line, q);
    } finally {
      rl.close();
    }
  };
}

/**
 * Builds triage()'s input and the askUser option from the parsed args: --stack becomes
 * input.stackAnswer (no question then); otherwise `ask` is used only when interactive.
 */
export function cliTriageRequest(
  args: LogArgs,
  files: TriageFile[],
  sources: SourceInput[],
  interactive: boolean,
  ask: AskUser | undefined,
): { input: TriageInput; askUser?: AskUser } {
  const input: TriageInput = sources.length > 0 ? { files, sources } : { files };
  if (args.stack !== undefined) {
    input.stackAnswer = args.stack;
    return { input };
  }
  return interactive && ask ? { input, askUser: ask } : { input };
}

/** Most files read from one --src folder; buildSourceTree applies the real limits afterwards. */
const MAX_FOLDER_FILES = SOURCE_LIMITS.maxZipEntries;

/** Files bigger than this many bytes are skipped before reading (UTF-8 uses at most 4 bytes per char). */
const MAX_SOURCE_BYTES = 4 * SOURCE_LIMITS.maxFileChars;

/** How many leading bytes are checked for a NUL (same as buildSourceTree). */
const BINARY_SNIFF_BYTES = 8192;

type Note = (text: string) => void;

/**
 * Reads one source file as strict UTF-8 text. Returns null (and prints one note) when the file
 * is too large (checked with stat, before reading) or binary (a NUL in the first 8 KB, or bytes
 * that are not valid UTF-8).
 */
async function readSourceText(file: string, size: number, note: Note): Promise<string | null> {
  if (size > MAX_SOURCE_BYTES) {
    note(`skipped ${file}: too large`);
    return null;
  }
  const bytes = await readFile(file);
  if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    note(`skipped ${file}: binary`);
    return null;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    note(`skipped ${file}: binary`);
    return null;
  }
}

/**
 * Reads the source files of one folder recursively, with paths relative to the folder
 * ('/'-separated). Ignored folders (node_modules, .git, dist, ...) and symlinks are not entered.
 */
async function readSourceFolder(root: string, out: SourceInput[], note: Note): Promise<void> {
  let count = 0;
  async function walk(dir: string, rel: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (count >= MAX_FOLDER_FILES) return;
      const relPath = rel === '' ? e.name : rel + '/' + e.name;
      if (e.isDirectory()) {
        if (IGNORED_DIRS.includes(e.name)) continue;
        await walk(join(dir, e.name), relPath);
      } else if (e.isFile()) {
        count++;
        const file = join(dir, e.name);
        const content = await readSourceText(file, (await stat(file)).size, note);
        if (content !== null) out.push({ path: relPath, content });
      }
    }
  }
  await walk(root, '');
}

/**
 * A folder (recursive), a single file, or a .zip (sent as zipBase64). Text files that are too
 * large or binary are skipped, with one `note` line each (stderr in the CLI).
 */
export async function readSources(paths: string[], note: Note = () => {}): Promise<SourceInput[]> {
  const sources: SourceInput[] = [];
  for (const p of paths) {
    let info: Stats;
    try {
      info = await stat(p);
    } catch (e) {
      throw new Error(`cannot read --src ${p}: ${message(e)}`);
    }
    if (info.isDirectory()) {
      await readSourceFolder(p, sources, note);
    } else if (p.toLowerCase().endsWith('.zip')) {
      sources.push({ path: fileName(p), zipBase64: (await readFile(p)).toString('base64') });
    } else {
      const content = await readSourceText(p, info.size, note);
      if (content !== null) sources.push({ path: fileName(p), content });
    }
  }
  return sources;
}

/** Last path segment, splitting on both '/' and '\' so Windows-style paths work on every OS. */
function fileName(p: string): string {
  return basename(p.replace(/\\/g, '/'));
}

/** Returns the exit code: 0 ok, 1 triage failed, 2 usage or missing key. */
export async function runCli(
  argv: string[],
  env: Record<string, string | undefined>,
  deps: CliDeps = {},
): Promise<number> {
  const out = deps.out ?? ((t: string) => console.log(t));
  const err = deps.err ?? ((t: string) => console.error(t));
  // Local test mode first: any --repo/--test switches to it (and must not be mixed with logs or --src).
  if (argv.some((a) => localFlag(a) !== undefined)) {
    const local = parseLocalArgs(argv);
    if (local === null) {
      err(USAGE);
      return 2;
    }
    return runLocalTestTriage(local, env, { fetch: deps.fetch, baseUrl: deps.baseUrl, out, err });
  }
  const args = parseArgs(argv);
  if (args === null || args.logs.length === 0) {
    err(USAGE);
    return 2;
  }
  const config = loadConfig(env);
  if (!config.geminiApiKey) {
    err(MISSING_KEY_MESSAGE);
    return 2;
  }
  try {
    const files: TriageFile[] = [];
    for (const path of args.logs) {
      files.push({ name: basename(path), content: await readFile(path, 'utf8') });
    }
    const sources = await readSources(args.src, err);
    const interactive = deps.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
    const ask = deps.askUser ?? (interactive ? terminalAskUser(process.stdin, process.stderr) : undefined);
    const { input, askUser } = cliTriageRequest(args, files, sources, interactive, ask);
    const model = createGeminiTriageModel(config, { fetch: deps.fetch, baseUrl: deps.baseUrl });
    const options: TriageOptions = { model, resilience: { timeoutMs: liveResilienceTimeoutMs(config) }, maxRunTokens: config.maxRunTokens };
    if (askUser) options.askUser = askUser;
    const result = await triage(input, options);
    out(JSON.stringify(result, null, 2));
    return 0;
  } catch (e) {
    err(message(e));
    return 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  runCli(process.argv.slice(2), getEnv()).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      console.error(message(e));
      process.exitCode = 1;
    },
  );
}

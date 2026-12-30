// Orchestrator: sanitizes the input, runs the parse tool, filters prompt
// injections from log text, then runs the router -> log analyst -> root cause
// -> fix proposer agents, the verification tools and the verifier agent over
// shared run state behind timeout/retry/fallback guardrails, recording a
// replayable trace and a versioned memory, and assembles a schema-valid TriageResult.
import { patchForFix, runFixProposer } from '../agents/fixProposer.ts';
import { runLogAnalyst } from '../agents/logAnalyst.ts';
import { runRootCause } from '../agents/rootCause.ts';
import { runRouter } from '../agents/router.ts';
import { collapseRepeats } from '../tools/collapseRepeats.ts';
import { CHANGE_KEYWORDS } from '../tools/logSignals.ts';
import type {
  AgentContext,
  AgentName,
  Attachment,
  EntryView,
  FixProposerInput,
  HypothesisCheck,
  RootCauseInput,
  RouterInput,
  StackContext,
  TriageModel,
  TriageModelRequest,
  TriageModelResponse,
  VerifierInput,
} from '../agents/types.ts';
import { runVerifier } from '../agents/verifier.ts';
import { INJECTION_PLACEHOLDER, detectInjection, filterText } from '../guardrails/injection.ts';
import { Masker } from '../guardrails/mask.ts';
import { sanitizeFiles } from '../guardrails/sanitize.ts';
import type { InputLimits } from '../guardrails/sanitize.ts';
import { MemoryStore } from '../memory/store.ts';
import { withFaults } from '../resilience/faults.ts';
import type { FaultKind, FaultSpec } from '../resilience/faults.ts';
import { withResilience } from '../resilience/resilientModel.ts';
import type { ResilienceOptions } from '../resilience/resilientModel.ts';
import { classifyError } from '../resilience/retry.ts';
import type { RetryInfo } from '../resilience/retry.ts';
import type {
  Diagnosis,
  DiagnosisFix,
  Fix,
  GuardrailSummary,
  Hypothesis,
  InjectionRecord,
  RetestRun,
  RetestSummary,
  RootCauseOutput,
  TestRunSummary,
  TraceEvent,
  TraceStatus,
  TriageResult,
  VerifierOutput,
} from '../schema/schemas.ts';
import { RETEST_OUTPUT_TAIL_MAX } from '../schema/schemas.ts';
import { createAgentToolbox, createToolBudget } from '../tools/agentTools.ts';
import { buildSourceTree } from '../tools/sourceFiles.ts';
import type { SourceInput, SourceTree } from '../tools/sourceFiles.ts';
import { createSourceToolbox, mergeToolboxes } from '../tools/sourceTools.ts';
import { parseLogBundle } from '../tools/logParser.ts';
import { STACK_ANSWER_MAX, detectStack, parseStackAnswer } from '../tools/stackDetect.ts';
import type { StackDetection } from '../tools/stackDetect.ts';
import { categoryPatterns, checkConfigDiff, checkEvidence, correlateTimeline, grepLogs } from '../tools/verifyTools.ts';
import type { LogHit } from '../tools/verifyTools.ts';
import type { LogEntry, ParsedBundle } from '../tools/logParser.ts';
import { fnv1a } from './hash.ts';
import { Trace, createRunState } from './trace.ts';

export interface TriageFile {
  name: string;
  content: string;
}

export interface TriageInput {
  files: TriageFile[];
  /** Source files or zipped projects next to the logs; the root-cause agent can list and read them. */
  sources?: SourceInput[];
  /** The user's answer to an earlier stack question (cleaned, masked and filtered before use). */
  stackAnswer?: string;
}

/** At most this many source files are listed in the root-cause agent's input. */
export const SOURCE_LISTING_MAX = 100;

/** Most characters of source text the fix proposer gets (files cited by the hypotheses come first). */
export const FIX_SOURCE_CHARS_MAX = 200_000;

/** The source files for the fix proposer: cited files first, then the rest, whole files within the budget. */
export function fixSourceFiles(files: Attachment[], hypotheses: Hypothesis[]): { path: string; text: string }[] {
  const cited = new Set(hypotheses.flatMap((h) => h.evidence.map((e) => e.file)));
  const ordered = files.filter((f) => cited.has(f.name)).concat(files.filter((f) => !cited.has(f.name)));
  const out: { path: string; text: string }[] = [];
  let used = 0;
  for (const f of ordered) {
    if (used + f.text.length > FIX_SOURCE_CHARS_MAX) continue;
    used += f.text.length;
    out.push({ path: f.name, text: f.text });
  }
  return out;
}

/** A diagnosis fix from a proposed fix: edits are copied when present, with a patch when one can be built. */
function diagnosisFix(fix: Fix, sourceFiles: { path: string; text: string }[]): DiagnosisFix {
  if (!fix.edits || fix.edits.length === 0) return { title: fix.title, steps: fix.steps, risk: fix.risk };
  const patch = patchForFix(sourceFiles, fix.edits);
  return typeof patch === 'string'
    ? { title: fix.title, steps: fix.steps, risk: fix.risk, edits: fix.edits, patch }
    : { title: fix.title, steps: fix.steps, risk: fix.risk, edits: fix.edits };
}

/** The one question the router may put to the user when the stack is unclear. */
export interface StackQuestion {
  text: string;
  options: string[];
}

/**
 * Thrown by an askUser callback that cannot answer now (the server asks the visitor in a
 * second request). triage() rethrows it with runId and the trace so far filled in.
 */
export class StackQuestionPending extends Error {
  question: StackQuestion;
  runId: string;
  trace: TraceEvent[];

  constructor(question: StackQuestion, runId = '', trace: TraceEvent[] = []) {
    super('stack question pending: ' + question.text);
    this.name = 'StackQuestionPending';
    this.question = question;
    this.runId = runId;
    this.trace = trace;
  }
}

/** Longest stack question passed on to the user. */
export const STACK_QUESTION_MAX = 160;
export const STACK_QUESTION_FALLBACK = 'Which language and framework does this service use?';

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Drops control chars, collapses whitespace, trims and cuts to max. */
function cleanLine(text: string, max: number): string {
  const t = collapseWhitespace(text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '));
  return t.length > max ? t.slice(0, max).trim() : t;
}

/** One after-patch test run, reported by TriageOptions.retest.rerun. */
export interface RetestRunInfo {
  rank: number;
  title: string;
  applied: string[];
  errors: string[];
  startedAt: number;
  durationMs: number;
  /** Null when no edit could be applied, so the tests were not re-run. */
  result: TestRunSummary | null;
}

/**
 * Masks the whole test output first, then keeps its last RETEST_OUTPUT_TAIL_MAX chars. When the
 * cut lands inside a token, the partial first line is dropped (or the partial word, for one line).
 */
function maskedOutputTail(text: string, mask: (s: string) => string): string {
  const masked = mask(text);
  if (masked.length <= RETEST_OUTPUT_TAIL_MAX) return masked;
  const cut = masked.length - RETEST_OUTPUT_TAIL_MAX;
  const tail = masked.slice(cut);
  if (/\s/.test(masked[cut - 1]!) || /\s/.test(tail[0]!)) return tail;
  const nl = tail.indexOf('\n');
  if (nl >= 0) return tail.slice(nl + 1);
  const ws = tail.search(/\s/);
  return ws >= 0 ? tail.slice(ws + 1) : '';
}

export interface TriageOptions {
  /**
   * The model every agent calls (required, no default). The server, serve.ts and the CLI pass
   * a GeminiTriageModel (src/models/geminiTriageModel.ts); without a Gemini key nothing runs.
   */
  model: TriageModel;
  /** Clock in ms; inject a fixed clock for deterministic output. */
  now?: () => number;
  /** Defaults to "run-" + fnv1a of the file names and contents. */
  runId?: string;
  /** Attempts per agent, including repair retries (default 3). */
  maxAttempts?: number;
  /** Year for timestamps without one (syslog). */
  defaultYear?: number;
  /** Shared run memory; defaults to a MemoryStore whose step is the trace length. An injected store keeps its own stepOf. */
  memory?: MemoryStore;
  /** Timeout and retry wrapper around the agents' model (default {}); false disables it. */
  resilience?: ResilienceOptions | false;
  /**
   * Injected model faults for tests and the UI fault switch; each one that fires is listed in
   * result.injectedFaults. Never combine a 'timeout' fault with resilience: false.
   */
  faults?: FaultSpec[];
  /**
   * Model used to run an agent once more after it fails (default null: no fallback, the error is rethrown).
   * When set and the verifier still fails on it, the run returns unverified diagnoses (verification null).
   */
  fallbackModel?: TriageModel | null;
  /**
   * Asks the user which language/framework the service uses when stack detection is not
   * confident and no input.stackAnswer was given. null or '' means no answer. It may throw
   * StackQuestionPending to stop the run until the user answers.
   */
  askUser?: (q: StackQuestion) => Promise<string | null>;
  /** Overrides for the input sanitizer limits. */
  limits?: Partial<InputLimits>;
  /** Token limit for the whole run; once reached, agents get no more tool calls (default DEFAULT_MAX_RUN_TOKENS). */
  maxRunTokens?: number;
  /**
   * Local --test mode only (src/localTests.ts): the failing test run, and a callback that applies
   * each proposed patch to a copy of the repo and re-runs the tests. Both runs are recorded as
   * verifier.run_tests trace events and reported in result.retest and verification.tests.
   * Absent everywhere else, and then neither key appears in the result.
   */
  retest?: {
    command: string;
    before: TestRunSummary;
    beforeStartedAt: number;
    rerun(
      diagnosis: Diagnosis[],
      onRun: (r: RetestRunInfo) => void,
    ): Promise<{ status: 'fixed' | 'not-fixed' | 'no-edits'; outputDir: string | null }>;
  };
  /** Tool overrides (used by tests to inject tool failures). */
  tools?: {
    parseLogBundle?: typeof parseLogBundle;
    selectEntries?: (bundle: ParsedBundle) => EntryView[];
  };
}

/** grep_logs match cap per hypothesis. */
export const GREP_MAX = 10;

/** RegExp objects are not JSON-safe; trace inputs and memory keep {source, flags}. */
function serialisePatterns(patterns: RegExp[]): { source: string; flags: string }[] {
  return patterns.map((p) => ({ source: p.source, flags: p.flags }));
}

export const ENTRY_CAP = 60;
export const CHANGE_CAP = 15;
export const SAMPLE_ERRORS = 20;
export const ENTRY_TEXT_MAX = 300;
export const ATTACHMENT_TEXT_MAX = 4000;

function isFileLike(f: unknown): f is TriageFile {
  return f !== null && typeof f === 'object' && typeof (f as TriageFile).name === 'string' && typeof (f as TriageFile).content === 'string';
}

function isLogFile(name: string): boolean {
  return /\.log$/i.test(name);
}

interface Tagged {
  view: EntryView;
  file: number;
  change: boolean;
}

function toView(file: string, e: LogEntry): EntryView {
  return {
    file,
    line: e.line,
    service: e.service,
    level: e.level,
    timestamp: e.timestamp,
    isError: e.isError,
    text: e.raw.slice(0, ENTRY_TEXT_MAX),
  };
}

/** Timestamp ascending (nulls last), then file order, then line. */
function compareTagged(a: Tagged, b: Tagged): number {
  const ta = a.view.timestamp;
  const tb = b.view.timestamp;
  if (ta !== tb) {
    if (ta === null) return 1;
    if (tb === null) return -1;
    return ta < tb ? -1 : 1;
  }
  return a.file - b.file || a.view.line - b.view.line;
}

function fileName(bundle: ParsedBundle, i: number): string {
  return bundle.files[i].source ?? 'file' + (i + 1);
}

function isProblemEntry(e: LogEntry): boolean {
  return e.level === 'WARN' || e.level === 'ERROR' || e.level === 'FATAL' || e.isError;
}

/**
 * Collapses repeated lines (collapseRepeats) over a sorted tagged list; each group keeps
 * its first member's file index and change tag. The result keeps timestamp order.
 */
function collapseTagged(sorted: Tagged[]): Tagged[] {
  const byKey = new Map<string, Tagged>();
  for (const t of sorted) {
    const key = entryKey(t.view.file, t.view.line);
    if (!byKey.has(key)) byKey.set(key, t);
  }
  return collapseRepeats(sorted.map((t) => t.view))
    .map((view) => {
      const t = byKey.get(entryKey(view.file, view.line)) as Tagged;
      return { ...t, view };
    })
    .sort(compareTagged);
}

/**
 * Entries for the log analyst and root-cause agents (see brief: entry selection). Repeated
 * lines are collapsed into one entry with `repeats` before the caps, unless collapse is false.
 */
export function selectEntries(bundle: ParsedBundle, opts?: { collapse?: boolean }): EntryView[] {
  let kept: Tagged[] = [];
  bundle.files.forEach((f, fi) => {
    const name = fileName(bundle, fi);
    for (const e of f.entries) {
      const problem = isProblemEntry(e);
      const change = !problem && (e.level === 'INFO' || e.level === 'DEBUG' || e.level === 'UNKNOWN') && CHANGE_KEYWORDS.test(e.raw);
      if (problem || change) kept.push({ view: toView(name, e), file: fi, change });
    }
  });
  kept.sort(compareTagged);
  if (opts?.collapse !== false) kept = collapseTagged(kept);
  if (kept.length <= ENTRY_CAP) return kept.map((t) => t.view);
  const changes = kept.filter((t) => t.change).slice(0, CHANGE_CAP);
  const others = kept.filter((t) => changes.indexOf(t) < 0).slice(0, ENTRY_CAP - changes.length);
  return changes.concat(others).sort(compareTagged).map((t) => t.view);
}

/** First SAMPLE_ERRORS error entries across all files, by timestamp, with repeated lines collapsed. */
export function sampleErrors(bundle: ParsedBundle): EntryView[] {
  const tagged: Tagged[] = [];
  bundle.files.forEach((f, fi) => {
    const name = fileName(bundle, fi);
    for (const e of f.errors) tagged.push({ view: toView(name, e), file: fi, change: false });
  });
  return collapseTagged(tagged.sort(compareTagged)).slice(0, SAMPLE_ERRORS).map((t) => t.view);
}

function sortHypotheses(hypotheses: Hypothesis[]): Hypothesis[] {
  return hypotheses
    .map((h, i) => ({ h, i }))
    .sort((a, b) => b.h.confidence - a.h.confidence || a.i - b.i)
    .map((x) => x.h);
}

const EMPTY_BUNDLE: ParsedBundle = { files: [], services: [], errors: [], timeRange: { start: null, end: null } };
const REASON_MAX = 300;

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message || err.name : String(err);
  return text.length > REASON_MAX ? text.slice(0, REASON_MAX) : text;
}

function entryKey(file: string, line: number): string {
  return file + '\u0000' + line;
}

function summarizeBundle(bundle: ParsedBundle): object {
  return {
    services: bundle.services,
    timeRange: bundle.timeRange,
    files: bundle.files.map((f, i) => ({ name: fileName(bundle, i), ...f.stats, services: f.services })),
  };
}

/** Replaces every line of every string in a JSON-like value that looks like a prompt injection. */
function scrubStrings<T>(value: T): T {
  if (typeof value === 'string') return filterText(value).text as T;
  if (Array.isArray(value)) return value.map((v) => scrubStrings(v)) as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrubStrings(v);
    return out as T;
  }
  return value;
}

/** Human-readable note for one injected fault. */
function faultNote(agent: AgentName, kind: FaultKind, retried: boolean): string {
  const what: Record<FaultKind, string> = {
    timeout: 'one injected timeout',
    rate_limit: 'one injected HTTP 429',
    server_error: 'one injected HTTP 503',
    malformed: 'one injected malformed reply',
  };
  return `${agent}: ${what[kind]}; ${retried ? 'retried against the real model' : 'the call failed'}`;
}

/** Runs the full triage pipeline on a bundle of log files and attachments. */
export async function triage(input: TriageInput, options: TriageOptions): Promise<TriageResult> {
  if (!options || !options.model) throw new Error('triage() needs a model (options.model)');
  const now = options.now ?? (() => Date.now());
  const baseModel = options.model;
  const fallbackModel = options.fallbackModel ?? null;
  const parse = options.tools?.parseLogBundle ?? parseLogBundle;
  const select = options.tools?.selectEntries ?? selectEntries;
  const rawFiles = input && Array.isArray(input.files) ? input.files : [];
  const validFiles = rawFiles.filter(
    (f): f is TriageFile => f !== null && typeof f === 'object' && typeof f.name === 'string' && typeof f.content === 'string',
  );
  const sources: SourceInput[] = input && Array.isArray(input.sources) ? input.sources : [];
  // runId hashes the original input so the same upload always gets the same id.
  let idText = validFiles.map((f) => f.name + '\u0000' + f.content).join('\u0001');
  if (sources.length > 0) {
    const str = (v: unknown): string => (typeof v === 'string' ? v : '');
    idText += '\u0002' + sources
      .map((s) => {
        const o: Partial<SourceInput> = s !== null && typeof s === 'object' ? s : {};
        return str(o.path) + '\u0000' + str(o.content) + '\u0000' + str(o.zipBase64);
      })
      .join('\u0001');
  }
  const runId = options.runId ?? 'run-' + fnv1a(idText);
  const startedAt = now();
  const trace = new Trace(now);

  /** Guardrail trace records always take exactly two clock reads (start, duration), like every other event. */
  function recordGuardrail(name: string, status: TraceStatus, recInput: unknown, output: unknown, error: string | null = null, start?: number): void {
    const t = start ?? now();
    trace.record({ kind: 'guardrail', name, status, startedAt: t, durationMs: now() - t, input: recInput, output, error });
  }

  const guardrails: GuardrailSummary = {
    sanitized: { droppedFiles: 0, truncatedFiles: 0, truncatedLines: 0, controlCharsRemoved: 0, renamed: [] },
    injections: [],
    retries: 0,
    timeouts: 0,
    rateLimited: 0,
    fallbacks: [],
  };

  // Guardrail: mask secrets, e-mail addresses and IPs (before and after sanitizing), then
  // sanitize input. Everything after this uses the masked, sanitized files.
  const masker = new Masker();
  const maskedRaw = rawFiles.map((f) => (isFileLike(f) ? { ...f, name: masker.mask(f.name), content: masker.mask(f.content) } : f));
  const sanitizeStart = now();
  const sanitized = sanitizeFiles(maskedRaw, options.limits);
  const files: TriageFile[] = sanitized.files.map((f) => ({ name: masker.mask(f.name), content: masker.mask(f.content) }));
  sanitized.report.renamed = sanitized.report.renamed.map((r) => ({ from: masker.mask(r.from), to: masker.mask(r.to) }));
  guardrails.sanitized = sanitized.report;
  recordGuardrail('sanitize_input', 'ok', { files: rawFiles.length }, sanitized.report, null, sanitizeStart);
  // Source files: built right after sanitizing (log and attachment names are reserved), then
  // masked with the same masker so the mask counts include secrets in the sources.
  let tree: SourceTree = { files: [], skipped: [], truncated: false };
  if (sources.length > 0) {
    const built = buildSourceTree(sources, undefined, files.map((f) => f.name));
    tree = {
      files: built.files.map((f) => ({ path: masker.mask(f.path), text: masker.mask(f.text), lines: f.lines })),
      skipped: built.skipped.map((s) => ({ path: masker.mask(s.path), reason: s.reason })),
      truncated: built.truncated,
    };
  }
  guardrails.masked = masker.counts();
  // The trace lists each placeholder with its kind and count; original values are never recorded.
  recordGuardrail('mask_sensitive', 'ok', { files: files.length }, { ...guardrails.masked, replacements: masker.replacements() });
  const names = files.map((f) => f.name);

  // Model stack: faults (if any) inside timeout + retry, with retries traced.
  const resilience = options.resilience ?? {};
  // Every fault that actually fires is listed in the result; malformed replies are repaired
  // by the agent runner and transient errors retried by the resilience layer.
  const injectedFaults: TriageResult['injectedFaults'] = [];
  const faulted = withFaults(baseModel, options.faults ?? [], ({ agent, kind }) => {
    const retried = kind === 'malformed' || resilience !== false;
    injectedFaults.push({ agent, kind, note: faultNote(agent, kind, retried) });
  });
  let agentModel: TriageModel = faulted;
  if (resilience !== false) {
    const userOnRetry = resilience.onRetry;
    agentModel = withResilience(faulted, {
      ...resilience,
      onRetry: (agent: AgentName, info: RetryInfo) => {
        guardrails.retries += 1;
        if (info.reason === 'timeout') guardrails.timeouts += 1;
        if (info.reason === 'rate_limit') guardrails.rateLimited += 1;
        recordGuardrail('model_retry', 'retried', null, { agent, retry: info.retry, reason: info.reason, delayMs: info.delayMs }, errorText(info.error));
        if (userOnRetry) userOnRetry(agent, info);
      },
    });
  }
  // Count the final (not retried) timeouts and 429s that reach the agent runner.
  const innerModel = agentModel;
  const model: TriageModel = {
    name: innerModel.name,
    complete(req: TriageModelRequest): Promise<TriageModelResponse> {
      return innerModel.complete(req).catch((err: unknown) => {
        const cls = classifyError(err);
        if (cls.reason === 'timeout') guardrails.timeouts += 1;
        if (cls.reason === 'rate_limit') guardrails.rateLimited += 1;
        throw err;
      });
    },
  };

  const state = createRunState(runId, names);
  // Steps are trace seqs: a key written right after an event gets that event's seq.
  const memory = options.memory ?? new MemoryStore(runId, () => trace.length);
  // Tool-call and token limits for the agents' own tool calls, shared by the fallback run.
  const ctx: AgentContext = { model, trace, state, memory, now, budget: createToolBudget(options.maxRunTokens) };
  const maxAttempts = options.maxAttempts;

  const logFiles = files.filter((f) => isLogFile(f.name));
  const rawAttachments: Attachment[] = files
    .filter((f) => !isLogFile(f.name))
    .map((f) => ({ name: f.name, text: f.content.slice(0, ATTACHMENT_TEXT_MAX) }));

  // Tool: parse logs, falling back to parsing each file alone.
  // The trace keeps a per-file summary instead of every parsed entry.
  const parseOptions = { defaultYear: options.defaultYear };
  const parseInput = { files: logFiles.map((f) => f.name), attachments: rawAttachments.map((a) => a.name) };
  const parseStart = now();
  let bundle: ParsedBundle;
  try {
    bundle = parse(logFiles, parseOptions);
    const parseSummary = summarizeBundle(bundle);
    trace.record({
      kind: 'tool', name: 'parse_logs', status: 'ok', startedAt: parseStart, durationMs: now() - parseStart,
      input: parseInput, output: parseSummary,
    });
    memory.set('tool:parse_logs', parseSummary, 'orchestrator');
  } catch (err) {
    const reason = errorText(err);
    trace.record({
      kind: 'tool', name: 'parse_logs', status: 'error', startedAt: parseStart, durationMs: now() - parseStart,
      input: parseInput, error: reason,
    });
    const fallbackStart = now();
    const okFiles: TriageFile[] = [];
    let skippedFiles: string[] = [];
    for (const f of logFiles) {
      try {
        parse([f], parseOptions);
        okFiles.push(f);
      } catch {
        skippedFiles.push(f.name);
      }
    }
    bundle = EMPTY_BUNDLE;
    if (okFiles.length > 0) {
      try {
        bundle = parse(okFiles, parseOptions);
      } catch {
        skippedFiles = logFiles.map((f) => f.name);
      }
    }
    guardrails.fallbacks.push({ step: 'parse_logs', reason });
    recordGuardrail('parse_logs_fallback', 'fallback', parseInput, { skippedFiles }, reason, fallbackStart);
    memory.set('tool:parse_logs', summarizeBundle(bundle), 'orchestrator');
  }
  state.services = bundle.services.slice();

  // Guardrail: prompt-injection filter over log entries and attachments.
  const filterStart = now();
  const flagged = new Set<string>();
  const injections: InjectionRecord[] = [];
  bundle.files.forEach((f, fi) => {
    const name = fileName(bundle, fi);
    for (const e of f.entries) {
      const found = detectInjection(e.raw);
      if (found.length === 0) continue;
      flagged.add(entryKey(name, e.line));
      for (const m of found) injections.push({ file: name, line: e.line, pattern: m.pattern });
    }
  });
  const attachments: Attachment[] = rawAttachments.map((a) => {
    const lines = a.text.split('\n');
    let changed = false;
    lines.forEach((line, i) => {
      const found = detectInjection(line);
      if (found.length === 0) return;
      for (const m of found) injections.push({ file: a.name, line: i + 1, pattern: m.pattern });
      lines[i] = line.endsWith('\r') ? INJECTION_PLACEHOLDER + '\r' : INJECTION_PLACEHOLDER;
      changed = true;
    });
    return changed ? { name: a.name, text: lines.join('\n') } : a;
  });
  // Source files: every line that looks like a prompt injection becomes the placeholder.
  if (tree.files.length > 0) {
    tree = {
      ...tree,
      files: tree.files.map((f) => {
        const lines = f.text.split('\n');
        let changed = false;
        lines.forEach((line, i) => {
          const found = detectInjection(line);
          if (found.length === 0) return;
          for (const m of found) injections.push({ file: f.path, line: i + 1, pattern: m.pattern });
          lines[i] = INJECTION_PLACEHOLDER;
          changed = true;
        });
        return changed ? { ...f, text: lines.join('\n') } : f;
      }),
    };
  }
  guardrails.injections = injections;
  recordGuardrail('prompt_injection_filter', 'ok', null, { count: injections.length, matches: injections }, null, filterStart);
  if (sources.length > 0) {
    // Counts and skipped paths only, never source content.
    recordGuardrail('source_files', 'ok', { sources: sources.length }, { files: tree.files.length, skipped: tree.skipped, truncated: tree.truncated });
  }
  const isFlagged = (file: string, line: number, text: string): boolean =>
    flagged.has(entryKey(file, line)) || detectInjection(text).length > 0;
  const filterViews = (views: EntryView[]): EntryView[] =>
    views.map((v) => (isFlagged(v.file, v.line, v.text) ? { ...v, text: INJECTION_PLACEHOLDER } : v));
  const filterHits = (hits: LogHit[]): LogHit[] =>
    hits.map((h) => (isFlagged(h.file, h.line, h.text) ? { ...h, text: INJECTION_PLACEHOLDER } : h));
  // The tools the agents may call themselves: same bundle and hit filter as the fixed verification steps.
  ctx.tools = createAgentToolbox(bundle, attachments, (hit) => filterHits([hit])[0]);
  // Only the root-cause agent gets the source tools; built once so the fallback run gets them too.
  const sourceTree = tree;
  const rootTools = sourceTree.files.length > 0 ? mergeToolboxes(ctx.tools, createSourceToolbox(sourceTree)) : null;
  // Source files take part in the evidence check after logs and attachments (never in check_config_diff).
  const sourceAtts: Attachment[] = sourceTree.files.map((f) => ({ name: f.path, text: f.text }));
  const evidenceAtts: Attachment[] = sourceAtts.length > 0 ? attachments.concat(sourceAtts) : attachments;
  const filteredSample = filterViews(sampleErrors(bundle));
  // The bundle as the agents see it: flagged entries carry the placeholder instead of their raw text.
  const filteredBundle: ParsedBundle =
    flagged.size === 0
      ? bundle
      : {
          ...bundle,
          files: bundle.files.map((f, fi) => {
            const name = fileName(bundle, fi);
            const fix = (e: LogEntry): LogEntry => (flagged.has(entryKey(name, e.line)) ? { ...e, raw: INJECTION_PLACEHOLDER } : e);
            return { ...f, entries: f.entries.map(fix), errors: f.errors.map(fix) };
          }),
        };

  /** Runs an agent; on failure, records a fallback and runs it once more on fallbackModel (if set). */
  async function runWithFallback<T>(agent: AgentName, run: (c: AgentContext) => Promise<T>): Promise<T> {
    try {
      return await run(ctx);
    } catch (err) {
      if (!fallbackModel) throw err;
      const reason = errorText(err);
      guardrails.fallbacks.push({ step: 'agent:' + agent, reason });
      recordGuardrail('agent_fallback', 'fallback', { agent, model: fallbackModel.name }, { agent, reason }, reason);
      return run({ ...ctx, model: fallbackModel });
    }
  }

  // Tool: detect the language and framework from the filtered logs and the file names.
  const detection: StackDetection = await trace.step('tool', 'detect_stack', { files: names }, () => detectStack(filteredBundle, names));

  // The user's answer is cleaned like any other input: control chars dropped, whitespace
  // collapsed, cut to STACK_ANSWER_MAX, masked, then the injection filter.
  function cleanAnswer(answer: string): string {
    const masked = masker.mask(cleanLine(answer, STACK_ANSWER_MAX));
    const found = detectInjection(masked);
    if (found.length === 0) return masked;
    for (const m of found) injections.push({ file: '(stack answer)', line: 1, pattern: m.pattern });
    return filterText(masked).text;
  }
  const givenAnswer = input && typeof input.stackAnswer === 'string' ? cleanAnswer(input.stackAnswer) : '';

  // Agent: router.
  const routerInput: RouterInput = {
    files: bundle.files.map((f, i) => ({ name: fileName(bundle, i), entries: f.stats.entries, errors: f.stats.errors, services: f.services })),
    services: bundle.services,
    attachments,
    sampleErrors: filteredSample,
    stackDetection: detection,
  };
  if (givenAnswer !== '') routerInput.stackAnswer = givenAnswer;
  const router = await runWithFallback('router', (c) => runRouter(c, routerInput, maxAttempts));

  // Stack: detected, answered by the user, or unknown.
  let stack: StackContext;
  if (detection.confident) {
    stack = { language: detection.language, framework: detection.framework, source: 'detected', question: null, userAnswer: null };
  } else {
    // The router's question is model output: masked, filtered, collapsed and cut to 160 chars.
    const asked = typeof router.output.question === 'string' ? router.output.question : '';
    let text = cleanLine(masker.mask(asked), STACK_QUESTION_MAX);
    if (detectInjection(text).length > 0) text = '';
    if (text === '') text = STACK_QUESTION_FALLBACK;
    const question: StackQuestion = { text, options: detection.candidates.slice() };
    const unknown: StackContext = { language: detection.language, framework: detection.framework, source: 'unknown', question: text, userAnswer: null };
    // The ask_user trace input, as brief v2 names it.
    const askInput = { question: text, options: question.options.slice() };

    let answer: string | null = null;
    let answerSource: 'provided' | 'asked' | 'none' | null = null;
    // The clock is read only when an ask_user event follows (two reads per event, like every other step).
    let askStart = 0;
    if (givenAnswer !== '') {
      askStart = now();
      answer = givenAnswer;
      answerSource = 'provided';
    } else if (options.askUser) {
      askStart = now();
      let reply: string | null;
      try {
        reply = await options.askUser({ text: question.text, options: question.options.slice() });
      } catch (err) {
        if (err instanceof StackQuestionPending) {
          trace.record({
            kind: 'tool', name: 'ask_user', status: 'ok', startedAt: askStart, durationMs: now() - askStart,
            input: askInput, output: { answer: null, source: 'pending' },
          });
          err.question = question;
          err.runId = runId;
          err.trace = trace.list();
        }
        throw err;
      }
      const cleaned = typeof reply === 'string' ? cleanAnswer(reply) : '';
      answer = cleaned === '' ? null : cleaned;
      answerSource = answer === null ? 'none' : 'asked';
    }

    if (answerSource === null) {
      // No askUser and no answer given: no ask_user event.
      stack = unknown;
    } else {
      if (answer === null) {
        stack = unknown;
      } else {
        // A null parse falls back to the detection's values.
        const parsed = parseStackAnswer(answer);
        const language = parsed.language ?? detection.language;
        const framework = parsed.framework ?? (language === detection.language ? detection.framework : null);
        stack = { language, framework, source: 'user', question: text, userAnswer: answer };
      }
      trace.record({
        kind: 'tool', name: 'ask_user', status: 'ok', startedAt: askStart, durationMs: now() - askStart,
        input: askInput, output: { answer, source: answerSource, language: stack.language, framework: stack.framework },
      });
    }
  }
  state.stack = stack;
  memory.set('stack', stack, 'router');

  // Tool: select entries, falling back to the sampled errors.
  let entries: EntryView[];
  try {
    entries = await trace.step('tool', 'select_entries', { cap: ENTRY_CAP, changeCap: CHANGE_CAP }, () => filterViews(select(bundle)));
  } catch (err) {
    const reason = errorText(err);
    entries = filteredSample;
    guardrails.fallbacks.push({ step: 'select_entries', reason });
    recordGuardrail('select_entries_fallback', 'fallback', null, { entries: entries.length, source: 'sample_errors' }, reason);
  }

  // Agents: log analyst -> root cause -> fix proposer.
  const analyst = await runWithFallback('log_analyst', (c) => runLogAnalyst(c, {
    files: router.output.relevantFiles,
    services: bundle.services,
    suspectedCategories: state.suspectedCategories,
    entries,
    stack,
  }, maxAttempts));

  const rootCauseInput: RootCauseInput = {
    services: bundle.services,
    suspectedCategories: state.suspectedCategories,
    findings: analyst.output.findings,
    entries,
    attachments,
    stack,
  };
  const sourceFiles = sourceTree.files.slice(0, SOURCE_LISTING_MAX).map((f) => ({ path: f.path, lines: f.lines }));
  const rootCause = await runWithFallback('root_cause', (c) =>
    rootTools
      ? runRootCause({ ...c, tools: rootTools }, { ...rootCauseInput, sourceFiles }, maxAttempts, sourceTree)
      : runRootCause(c, rootCauseInput, maxAttempts));
  const hypotheses = sortHypotheses(rootCause.output.hypotheses);

  // The fixes and the checks do not need each other, so they run at the same time.
  // With source files the fix proposer also gets their text, so it can propose exact edits.
  const fixInput: FixProposerInput = sourceAtts.length > 0
    ? { hypotheses, attachments, stack, sourceFiles: fixSourceFiles(sourceAtts, hypotheses) }
    : { hypotheses, attachments, stack };
  const fixesRun = runWithFallback('fix_proposer', (c) => runFixProposer(c, fixInput, maxAttempts));
  // Its error is handled where it is awaited; without this, an earlier failure would leave it unhandled.
  fixesRun.catch(() => {});

  // Tools: verify each sorted hypothesis against the full logs. Matching runs on the
  // raw logs; every hit text that reaches the trace, memory or the verifier is filtered.
  for (let i = 0; i < hypotheses.length; i++) {
    const h = scrubStrings(hypotheses[i]);
    const patterns = categoryPatterns(h.category);
    const grep = await trace.step('tool', 'grep_logs', { hypothesisIndex: i, patterns: serialisePatterns(patterns), max: GREP_MAX }, () => {
      const res = grepLogs(bundle, { patterns, max: GREP_MAX });
      return { ...res, matches: filterHits(res.matches) };
    });
    const timeline = await trace.step('tool', 'correlate_timeline', { hypothesisIndex: i, category: h.category, service: h.service }, () =>
      correlateTimeline(bundle, { category: h.category, service: h.service }));
    const configDiff = await trace.step('tool', 'check_config_diff', { hypothesisIndex: i, attachments: attachments.map((a) => a.name) }, () => {
      const res = checkConfigDiff(bundle, attachments);
      return { ...res, matchingErrors: filterHits(res.matchingErrors) };
    });
    const evidence = await trace.step('tool', 'check_evidence', { hypothesisIndex: i, evidence: h.evidence }, () => {
      // An excerpt matches the raw line or, for a flagged line, the placeholder the agents saw.
      const raw = checkEvidence(bundle, evidenceAtts, h.evidence);
      if (filteredBundle === bundle) return raw;
      const filtered = checkEvidence(filteredBundle, evidenceAtts, h.evidence);
      return raw.map((r, k) => ({ ...r, excerptMatches: r.excerptMatches || filtered[k].excerptMatches }));
    });
    const check: HypothesisCheck = scrubStrings({ index: i, hypothesis: h, grep, timeline, configDiff, evidence });
    memory.set('verify:' + i, check, 'orchestrator');
  }

  // Agent: verifier. Its input is read back from memory, not from local variables.
  const stored = memory.get<RootCauseOutput>('agent:root_cause');
  const verifyHypotheses = sortHypotheses(stored ? stored.hypotheses : []).map((h) => scrubStrings(h));
  const verifierInput: VerifierInput = {
    hypotheses: verifyHypotheses,
    checks: verifyHypotheses.map((_, i) => memory.get<HypothesisCheck>('verify:' + i) as HypothesisCheck),
    stack,
  };
  // With a fallbackModel the caller accepts degraded results: if the verifier also fails
  // on it, the diagnoses are returned unverified (verification null).
  let verdicts: VerifierOutput['verdicts'] = [];
  try {
    const verifier = await runWithFallback('verifier', (c) => runVerifier(c, verifierInput, maxAttempts));
    verdicts = verifier.output.verdicts;
  } catch (err) {
    if (!fallbackModel) throw err;
    const reason = errorText(err);
    guardrails.fallbacks.push({ step: 'verifier_unverified', reason });
    recordGuardrail('verifier_fallback', 'fallback', { agent: 'verifier', model: fallbackModel.name }, { verification: null }, reason);
  }

  const fixes = await fixesRun;

  const ranked: Diagnosis[] = hypotheses.map((h, i) => {
    const fix = fixes.output.fixes.find((f) => f.hypothesisIndex === i);
    const v = verdicts.find((x) => x.hypothesisIndex === i);
    return {
      rank: i + 1,
      category: h.category,
      service: h.service,
      summary: h.summary,
      confidence: h.confidence,
      evidence: h.evidence,
      fix: fix ? diagnosisFix(fix, fixInput.sourceFiles ?? []) : null,
      verification: v ? { verdict: v.verdict, reasons: v.reasons } : null,
    };
  });
  // Stable: rejected hypotheses move after all others; nothing is dropped.
  const isRejected = (d: Diagnosis): boolean => d.verification !== null && d.verification.verdict === 'rejected';
  const diagnosis = ranked.filter((d) => !isRejected(d)).concat(ranked.filter(isRejected));
  diagnosis.forEach((d, i) => {
    d.rank = i + 1;
  });

  // Tool: verifier.run_tests (local --test mode only). The failing run and each after-patch
  // re-run are recorded; every string is masked with this run's masker.
  let retest: RetestSummary | null = null;
  if (options.retest) {
    const hook = options.retest;
    const maskSummary = (s: TestRunSummary): TestRunSummary => ({
      passed: s.passed === true,
      exitCode: typeof s.exitCode === 'number' && Number.isInteger(s.exitCode) ? s.exitCode : null,
      timedOut: s.timedOut === true,
      durationMs: Math.max(0, Number.isFinite(s.durationMs) ? s.durationMs : 0),
      outputTail: maskedOutputTail(String(s.outputTail ?? ''), (t) => masker.mask(t)),
    });
    const maskList = (list: string[]): string[] => (Array.isArray(list) ? list.map((x) => masker.mask(String(x))) : []);
    const command = masker.mask(hook.command);
    const before = maskSummary(hook.before);
    trace.record({
      kind: 'tool',
      name: 'verifier.run_tests',
      status: 'ok',
      startedAt: hook.beforeStartedAt,
      durationMs: before.durationMs,
      input: { phase: 'before', command },
      output: before,
    });
    const runs: RetestRun[] = [];
    let status: RetestSummary['status'] = 'not-fixed';
    let outputDir: string | null = null;
    let error: string | null = null;
    const onRun = (r: RetestRunInfo): void => {
      const run: RetestRun = {
        rank: r.rank,
        title: masker.mask(String(r.title)),
        applied: maskList(r.applied),
        errors: maskList(r.errors),
        result: r.result ? maskSummary(r.result) : null,
      };
      runs.push(run);
      trace.record({
        kind: 'tool',
        name: 'verifier.run_tests',
        status: 'ok',
        startedAt: r.startedAt,
        durationMs: r.durationMs,
        input: { phase: 'after_patch', command, rank: run.rank, title: run.title, applied: run.applied, errors: run.errors },
        output: run.result ?? { notRun: true, reason: 'no edit could be applied' },
      });
    };
    const retestStarted = now();
    try {
      const outcome = await hook.rerun(diagnosis, onRun);
      status = outcome.status;
      outputDir = typeof outcome.outputDir === 'string' ? masker.mask(outcome.outputDir) : null;
    } catch (err) {
      error = masker.mask(errorText(err));
      trace.record({
        kind: 'tool',
        name: 'verifier.run_tests',
        status: 'error',
        startedAt: retestStarted,
        durationMs: Math.max(0, now() - retestStarted),
        input: { phase: 'after_patch', command },
        error,
      });
    }
    // The rank whose patch passed: the last run, when the step reports fixed.
    const last = runs[runs.length - 1];
    const fixedBy = status === 'fixed' && last && last.result?.passed ? last.rank : null;
    for (const d of diagnosis) {
      if (d.verification === null) continue;
      const run = runs.find((r) => r.rank === d.rank);
      if (!run) continue;
      d.verification.tests = {
        before: 'fail',
        after: run.result === null ? 'not_run' : run.result.passed ? 'pass' : 'fail',
        exitCode: run.result === null ? null : run.result.exitCode,
      };
    }
    retest = { command, before, status, fixedBy, outputDir, runs, error };
  }

  let entryCount = 0;
  for (const f of bundle.files) entryCount += f.stats.entries;
  const traceEvents = trace.list();
  const tokens = { input: 0, output: 0 };
  for (const e of traceEvents) {
    if (e.kind !== 'agent' || !e.usage) continue;
    tokens.input += e.usage.inputTokens;
    tokens.output += e.usage.outputTokens;
  }

  return {
    version: 1,
    runId,
    model: router.model,
    files: names,
    diagnosis,
    trace: traceEvents,
    stats: {
      files: files.length,
      entries: entryCount,
      errors: bundle.errors.length,
      durationMs: Math.max(0, now() - startedAt),
      tokens,
    },
    memory: memory.snapshot(),
    guardrails,
    injectedFaults,
    stack,
    ...(retest ? { retest } : {}),
  };
}

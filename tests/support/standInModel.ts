// Deterministic offline stand-in TriageModel for tests only (src/ never imports it).
// It reads only `req.input` (never files, sample ids or expected results) and
// answers with JSON text that matches the requested agent's output schema.
import type {
  Category,
  Evidence,
  Finding,
  FixProposalOutput,
  Hypothesis,
  HypothesisVerdict,
  LogAnalystOutput,
  RootCauseOutput,
  RouterOutput,
  Verdict,
  VerifierOutput,
} from '../../src/schema/schemas.ts';
import { CATEGORIES } from '../../src/schema/schemas.ts';
import type {
  Attachment,
  EntryView,
  FixProposerInput,
  HypothesisCheck,
  VerifierInput,
  LogAnalystInput,
  RootCauseInput,
  RouterInput,
  TriageModel,
  TriageModelRequest,
  TriageModelResponse,
} from '../../src/agents/types.ts';
import {
  candidateServices,
  diffChangedKeys,
  evidenceFor,
  fixTemplate,
  isChangeEvent,
  isProblem,
  matchCategory,
  rankCategories,
  scoreCategories,
  selectService,
  summaryFor,
  toEvidence,
} from './standInRules.ts';
import { triage } from '../../src/orchestrator/orchestrator.ts';
import type { TriageInput, TriageOptions } from '../../src/orchestrator/orchestrator.ts';
import type { TriageResult } from '../../src/schema/schemas.ts';

export const STAND_IN_MODEL_ID = 'stand-in-v1';

function arr<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function strings(value: unknown): string[] {
  return arr<unknown>(value).filter((v): v is string => typeof v === 'string');
}

function entryViews(value: unknown): EntryView[] {
  return arr<unknown>(value).filter(
    (e): e is EntryView => e !== null && typeof e === 'object' && typeof (e as EntryView).text === 'string',
  ).map((e) => {
    const view: EntryView = {
      file: typeof e.file === 'string' ? e.file : 'input',
      line: typeof e.line === 'number' ? e.line : 1,
      service: typeof e.service === 'string' ? e.service : null,
      level: typeof e.level === 'string' ? e.level : 'UNKNOWN',
      timestamp: typeof e.timestamp === 'string' ? e.timestamp : null,
      isError: e.isError === true,
      text: e.text,
    };
    const r = e.repeats;
    if (r && typeof r === 'object' && typeof r.count === 'number' && r.count >= 1) {
      view.repeats = {
        count: r.count,
        lastLine: typeof r.lastLine === 'number' ? r.lastLine : view.line,
        lastTimestamp: typeof r.lastTimestamp === 'string' ? r.lastTimestamp : null,
      };
    }
    return view;
  });
}

function attachments(value: unknown): Attachment[] {
  return arr<unknown>(value).filter(
    (a): a is Attachment => a !== null && typeof a === 'object' && typeof (a as Attachment).name === 'string' && typeof (a as Attachment).text === 'string',
  );
}

function isCategory(v: unknown): v is Category {
  return typeof v === 'string' && (CATEGORIES as readonly string[]).indexOf(v) >= 0;
}

function compareTs(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

// ---------- router ----------
export function standInRouter(input: RouterInput): RouterOutput {
  const files = arr<RouterInput['files'][number]>(input.files).filter((f) => f && typeof f.name === 'string');
  const atts = attachments(input.attachments);
  const errors = entryViews(input.sampleErrors);

  let relevantFiles = files.filter((f) => typeof f.errors === 'number' && f.errors > 0).map((f) => f.name);
  if (relevantFiles.length === 0) relevantFiles = files.map((f) => f.name);
  if (relevantFiles.length === 0) relevantFiles = atts.map((a) => a.name);
  if (relevantFiles.length === 0) relevantFiles = ['(none)'];

  const scores = scoreCategories(errors, atts);
  const suspectedCategories: Category[] = scores.length > 0 ? scores.slice(0, 3).map((s) => s.category) : ['other'];
  const focusServices = candidateServices(errors);

  const rationale = scores.length > 0
    ? `Error lines match ${scores.slice(0, 3).map((s) => `${s.category} (score ${s.score})`).join(', ')}; ` +
      `${errors.length} sampled errors across ${relevantFiles.length} file(s).`
    : `No known failure pattern in ${errors.length} sampled errors; routing as 'other'.`;

  const out: RouterOutput = { relevantFiles, suspectedCategories, focusServices, rationale };
  // Like a live router: one short question only when detection is unsure and nothing was answered.
  const det = input.stackDetection as { confident?: unknown; candidates?: unknown } | undefined;
  if (det && det.confident === false && !input.stackAnswer) {
    const options = Array.isArray(det.candidates) ? det.candidates.filter((c): c is string => typeof c === 'string') : [];
    out.question = options.length > 0
      ? `Which language and framework does this service use (${options.join(', ')})?`
      : 'Which language and framework does this service use?';
  }
  return out;
}

// ---------- log analyst ----------
interface Group {
  service: string;
  signal: string;
  count: number;
  firstSeen: string | null;
  evidence: Evidence[];
  order: number;
}

export function standInLogAnalyst(input: LogAnalystInput): LogAnalystOutput {
  const entries = entryViews(input.entries);
  const files = strings(input.files);
  const services = strings(input.services);
  const groups: Record<string, Group> = {};
  const keys: string[] = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    let signal: string;
    if (isProblem(e)) signal = matchCategory(e.text) ?? (e.isError ? 'error' : 'warning');
    else if (isChangeEvent(e)) signal = 'change';
    else continue;
    const service = e.service ?? 'unknown';
    const key = service + '\u0000' + signal;
    let g = groups[key];
    if (!g) {
      g = { service, signal, count: 0, firstSeen: null, evidence: [], order: keys.length };
      groups[key] = g;
      keys.push(key);
    }
    g.count += e.repeats?.count ?? 1;
    if (e.timestamp !== null && (g.firstSeen === null || e.timestamp < g.firstSeen)) g.firstSeen = e.timestamp;
    if (g.evidence.length < 5) g.evidence.push(toEvidence(e));
  }

  let list = keys.map((k) => groups[k]);
  // Keep the 10 biggest groups, then present them in time order.
  list.sort((a, b) => b.count - a.count || a.order - b.order);
  list = list.slice(0, 10);
  list.sort((a, b) => compareTs(a.firstSeen, b.firstSeen) || a.order - b.order);

  const findings: Finding[] = list.map((g) => ({
    service: g.service,
    signal: g.signal,
    count: g.count,
    firstSeen: g.firstSeen,
    evidence: g.evidence,
  }));

  if (findings.length === 0) {
    const first = entries[0];
    findings.push({
      service: first?.service ?? services[0] ?? 'unknown',
      signal: 'no-errors',
      count: 1,
      firstSeen: first?.timestamp ?? null,
      evidence: [first ? toEvidence(first) : { file: files[0] ?? 'input', line: 1, excerpt: 'no warning or error entries' }],
    });
  }

  const problems = findings.filter((f) => f.signal !== 'change' && f.signal !== 'no-errors');
  const changes = findings.filter((f) => f.signal === 'change');
  const parts: string[] = [];
  parts.push(`${entries.length} selected entries from ${files.length} file(s).`);
  if (changes.length > 0) {
    parts.push(`Change events: ${changes.map((c) => `${c.service} at ${c.firstSeen ?? 'unknown time'}`).join(', ')}.`);
  }
  if (problems.length > 0) {
    const firstProblem = problems.slice().sort((a, b) => compareTs(a.firstSeen, b.firstSeen))[0];
    parts.push(`First problem: ${firstProblem.signal} in ${firstProblem.service} at ${firstProblem.firstSeen ?? 'unknown time'}.`);
    parts.push(`Signals: ${problems.map((p) => `${p.service}/${p.signal} x${p.count}`).join(', ')}.`);
  } else {
    parts.push('No warnings or errors found.');
  }

  return { findings, timelineSummary: parts.join(' ') };
}

// ---------- root cause ----------
export function standInRootCause(input: RootCauseInput): RootCauseOutput {
  const entries = entryViews(input.entries);
  const atts = attachments(input.attachments);
  const services = strings(input.services);
  const changedKeys = diffChangedKeys(atts);
  const ranked = rankCategories(scoreCategories(entries, atts), 3);

  const hypotheses: Hypothesis[] = ranked.map((r) => {
    const service = selectService(r.category, entries, services);
    const evidence = evidenceFor(r.category, entries, service, 3);
    return {
      category: r.category,
      service,
      summary: summaryFor(r.category, service, evidence, r.category === 'config' ? changedKeys : []),
      confidence: r.confidence,
      evidence,
    };
  });
  return { hypotheses };
}

// ---------- fix proposer ----------
export function standInFixProposer(input: FixProposerInput): FixProposalOutput {
  const hypotheses = arr<Hypothesis>(input.hypotheses).filter((h) => h && typeof h === 'object');
  const changedKeys = diffChangedKeys(attachments(input.attachments));
  const fixes = hypotheses.map((h, i) => {
    const category: Category = isCategory(h.category) ? h.category : 'other';
    const service = typeof h.service === 'string' && h.service !== '' ? h.service : 'the affected service';
    const t = fixTemplate(category, service, category === 'config' ? changedKeys : []);
    return { hypothesisIndex: i, title: t.title, steps: t.steps, risk: t.risk };
  });
  if (fixes.length === 0) {
    const t = fixTemplate('other', 'the affected service', []);
    fixes.push({ hypothesisIndex: 0, title: t.title, steps: t.steps, risk: t.risk });
  }
  return { fixes };
}

// ---------- verifier ----------
function verdictFor(check: HypothesisCheck | undefined, h: Hypothesis): { verdict: Verdict; reason: string } {
  const category: Category = isCategory(h && h.category) ? h.category : 'other';
  const evidence = check && Array.isArray(check.evidence) ? check.evidence : [];
  const grepTotal = check && check.grep && typeof check.grep.total === 'number' ? check.grep.total : 0;
  const timeline = check && check.timeline ? check.timeline : null;
  const configDiff = check && check.configDiff ? check.configDiff : null;
  const firstChange = timeline ? timeline.firstChange : null;
  const hasDiff = configDiff ? configDiff.hasDiff === true : false;
  const matchingErrors = configDiff && Array.isArray(configDiff.matchingErrors) ? configDiff.matchingErrors.length : 0;

  // 1. Fabricated or missing evidence.
  const bad = evidence.find((e) => e && (e.found === false || e.excerptMatches === false));
  if (bad) return { verdict: 'rejected', reason: `check_evidence: ${bad.file}:${bad.line} not found in the logs` };
  // 2. No category signal anywhere.
  if (category !== 'other' && grepTotal === 0) {
    return { verdict: 'rejected', reason: `grep_logs: no ${category} signal anywhere in the logs` };
  }
  // 3. A config cause needs a config diff or a change event.
  if (category === 'config' && !hasDiff && firstChange == null) {
    return { verdict: 'rejected', reason: 'check_config_diff: no config diff or change event' };
  }
  // 4. The signal only shows up once the errors are over.
  if (timeline && timeline.signalAfterLastError === true) {
    return { verdict: 'rejected', reason: 'correlate_timeline: signal first appears after the last error' };
  }
  // 5. Signal present and not after the first error (or a config value that the errors mention).
  const notAfter = !timeline || timeline.signalBeforeFirstError !== false;
  if (grepTotal > 0 && (notAfter || (category === 'config' && matchingErrors > 0))) {
    const reason = category === 'config' && matchingErrors > 0 && !notAfter
      ? `check_config_diff: ${matchingErrors} error(s) mention a changed config value`
      : `grep_logs: ${grepTotal} ${category} signal line(s), not after the first error`;
    return { verdict: 'confirmed', reason };
  }
  // 6. Nothing decisive.
  return { verdict: 'inconclusive', reason: 'correlate_timeline: the signal does not clearly precede the errors' };
}

/** Deterministic verdicts from the tool results only (rules 1-6 of the brief, first match wins). */
export function standInVerifier(input: VerifierInput): VerifierOutput {
  const hypotheses = arr<Hypothesis>(input && input.hypotheses);
  const checks = arr<HypothesisCheck>(input && input.checks).filter((c) => c && typeof c === 'object');
  const verdicts: HypothesisVerdict[] = hypotheses.map((h, i) => {
    const check = checks.find((c) => c.index === i) ?? checks[i];
    const v = verdictFor(check, h);
    return { hypothesisIndex: i, verdict: v.verdict, reasons: [v.reason] };
  });
  if (verdicts.length === 0) {
    verdicts.push({ hypothesisIndex: 0, verdict: 'inconclusive', reasons: ['grep_logs: no hypotheses to verify'] });
  }
  return { verdicts };
}

/** triage() with the stand-in model passed explicitly (options may override it). */
export function triageWithStandIn(input: TriageInput, options: Partial<TriageOptions> = {}): Promise<TriageResult> {
  return triage(input, { ...options, model: options.model ?? createStandInModel() });
}

/** Creates the deterministic offline stand-in model (tests only). */
export function createStandInModel(): TriageModel {
  return {
    name: 'stand-in',
    async complete(req: TriageModelRequest): Promise<TriageModelResponse> {
      const input = (req && req.input ? req.input : {}) as unknown;
      let output: unknown;
      switch (req ? req.agent : undefined) {
        case 'router':
          output = standInRouter(input as RouterInput);
          break;
        case 'log_analyst':
          output = standInLogAnalyst(input as LogAnalystInput);
          break;
        case 'root_cause':
          output = standInRootCause(input as RootCauseInput);
          break;
        case 'fix_proposer':
          output = standInFixProposer(input as FixProposerInput);
          break;
        case 'verifier':
          output = standInVerifier(input as VerifierInput);
          break;
        default:
          output = { error: 'unknown agent' };
      }
      return { text: JSON.stringify(output), model: STAND_IN_MODEL_ID };
    },
  };
}

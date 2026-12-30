// Verification tools used to check root-cause hypotheses against the logs.
// Pure functions over a ParsedBundle and attachments: no I/O, no model.
import type { Category, Evidence } from '../schema/schemas.ts';
import type { Attachment, EntryView } from '../agents/types.ts';
import type { LogEntry, ParsedBundle } from './logParser.ts';
import { CATEGORY_RULES, CHANGE_KEYWORDS, diffChangedKeys, diffChangedValues, entriesMatchingDiff, isDiff } from './logSignals.ts';

const TEXT_MAX = 300;
const MAX_PATTERNS = 20;
const MAX_PATTERN_LENGTH = 200;
const DEFAULT_MAX = 10;
const MAX_CAP = 50;
const MATCHING_ERRORS_CAP = 10;

export interface LogHit {
  file: string;
  line: number;
  service: string | null;
  timestamp: string | null;
  /** entry.raw, at most 300 chars. */
  text: string;
}

/** A string pattern is a case-insensitive literal. max defaults to 10, capped at 50. */
export interface GrepQuery {
  patterns: (string | RegExp)[];
  service?: string;
  max?: number;
}

export interface GrepResult {
  total: number;
  matches: LogHit[];
  truncated: boolean;
}

/** Same naming as the orchestrator. */
function fileName(bundle: ParsedBundle, i: number): string {
  return bundle.files[i].source ?? 'file' + (i + 1);
}

function toHit(file: string, e: LogEntry): LogHit {
  return { file, line: e.line, service: e.service, timestamp: e.timestamp, text: e.raw.slice(0, TEXT_MAX) };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compilePatterns(patterns: unknown): RegExp[] {
  if (!Array.isArray(patterns)) return [];
  const out: RegExp[] = [];
  for (let i = 0; i < patterns.length && i < MAX_PATTERNS; i++) {
    const p = patterns[i];
    if (p instanceof RegExp) out.push(new RegExp(p.source, p.flags.replace(/[gy]/g, '')));
    else if (typeof p === 'string' && p !== '' && p.length <= MAX_PATTERN_LENGTH) out.push(new RegExp(escapeRe(p), 'i'));
  }
  return out;
}

function clampMax(max: unknown): number {
  if (typeof max !== 'number' || !Number.isFinite(max)) return DEFAULT_MAX;
  return Math.min(MAX_CAP, Math.max(0, Math.floor(max)));
}

/** Searches entry.raw across every file, in file then line order. */
export function grepLogs(bundle: ParsedBundle, q: GrepQuery): GrepResult {
  const res = compilePatterns(q ? q.patterns : undefined);
  const max = clampMax(q ? q.max : undefined);
  const service = q && typeof q.service === 'string' ? q.service : undefined;
  const matches: LogHit[] = [];
  let total = 0;
  if (res.length === 0) return { total: 0, matches, truncated: false };
  for (let f = 0; f < bundle.files.length; f++) {
    const name = fileName(bundle, f);
    const entries = bundle.files[f].entries;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (service !== undefined && e.service !== service) continue;
      if (!res.some((re) => re.test(e.raw))) continue;
      total++;
      if (matches.length < max) matches.push(toHit(name, e));
    }
  }
  return { total, matches, truncated: total > matches.length };
}

/** The regexes from CATEGORY_RULES for category; [] for 'other'. */
export function categoryPatterns(category: Category): RegExp[] {
  if (category === 'other') return [];
  const rules = CATEGORY_RULES[category];
  if (!rules) return [];
  return rules.map((r) => new RegExp(r.re.source, r.re.flags));
}

export interface TimelineResult {
  firstError: string | null;
  lastError: string | null;
  firstSignal: string | null;
  firstChange: string | null;
  signalBeforeFirstError: boolean | null;
  changeBeforeFirstError: boolean | null;
  signalAfterLastError: boolean | null;
}

function earliestTs(entries: LogEntry[], pred: (e: LogEntry) => boolean): string | null {
  let best: string | null = null;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.timestamp !== null && (best === null || e.timestamp < best) && pred(e)) best = e.timestamp;
  }
  return best;
}

function allEntries(bundle: ParsedBundle): LogEntry[] {
  const out: LogEntry[] = [];
  for (let f = 0; f < bundle.files.length; f++) {
    const entries = bundle.files[f].entries;
    for (let i = 0; i < entries.length; i++) out.push(entries[i]);
  }
  return out;
}

function isChangeLevel(e: LogEntry): boolean {
  return e.level === 'INFO' || e.level === 'DEBUG' || e.level === 'UNKNOWN';
}

/** When the first/last error, the category signal and the first change event happened. */
export function correlateTimeline(bundle: ParsedBundle, h: { category: Category; service: string }): TimelineResult {
  const entries = allEntries(bundle);
  let firstError: string | null = null;
  let lastError: string | null = null;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e.isError || e.timestamp === null) continue;
    if (firstError === null || e.timestamp < firstError) firstError = e.timestamp;
    if (lastError === null || e.timestamp > lastError) lastError = e.timestamp;
  }

  const patterns = categoryPatterns(h.category);
  const isSignal = (e: LogEntry): boolean => patterns.some((re) => re.test(e.raw));
  let firstSignal: string | null = null;
  if (patterns.length > 0) {
    firstSignal = earliestTs(entries, (e) => e.service === h.service && isSignal(e));
    if (firstSignal === null) firstSignal = earliestTs(entries, isSignal);
  }
  const firstChange = earliestTs(entries, (e) => isChangeLevel(e) && CHANGE_KEYWORDS.test(e.raw));

  return {
    firstError,
    lastError,
    firstSignal,
    firstChange,
    // A signal on the first error line itself counts as "before".
    signalBeforeFirstError: firstSignal === null || firstError === null ? null : firstSignal <= firstError,
    changeBeforeFirstError: firstChange === null || firstError === null ? null : firstChange < firstError,
    signalAfterLastError: firstSignal === null || lastError === null ? null : firstSignal > lastError,
  };
}

export interface ConfigDiffResult {
  hasDiff: boolean;
  changedKeys: string[];
  changedValues: string[];
  /** At most 10. */
  matchingErrors: LogHit[];
}

/** Changed keys/values from diff attachments and the problem entries that mention a new value. */
export function checkConfigDiff(bundle: ParsedBundle, attachments: Attachment[]): ConfigDiffResult {
  const list = Array.isArray(attachments) ? attachments : [];
  const hasDiff = list.some((a) => a !== null && typeof a === 'object' && typeof a.text === 'string' && typeof a.name === 'string' && isDiff(a));
  const changedKeys = diffChangedKeys(list);
  const changedValues = diffChangedValues(list);

  // Match against the full raw text; only the returned hit text is truncated.
  const views: EntryView[] = [];
  const hitOf = new Map<EntryView, LogHit>();
  for (let f = 0; f < bundle.files.length; f++) {
    const name = fileName(bundle, f);
    const entries = bundle.files[f].entries;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const view: EntryView = { file: name, line: e.line, service: e.service, level: e.level, timestamp: e.timestamp, isError: e.isError, text: e.raw };
      views.push(view);
      hitOf.set(view, toHit(name, e));
    }
  }
  const matched = entriesMatchingDiff(views, list);
  const matchingErrors: LogHit[] = [];
  for (let i = 0; i < matched.length && matchingErrors.length < MATCHING_ERRORS_CAP; i++) {
    matchingErrors.push(hitOf.get(matched[i]) as LogHit);
  }
  return { hasDiff, changedKeys, changedValues, matchingErrors };
}

export interface EvidenceCheck {
  file: string;
  /** 0 when the evidence had no usable line number. */
  line: number;
  found: boolean;
  excerptMatches: boolean;
}

function attachmentLines(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Raw text of the entry that covers `line` (the last entry starting at or before it). */
function entryTextAt(entries: LogEntry[], line: number): string | null {
  let text: string | null = null;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].line > line) break;
    text = entries[i].raw;
  }
  return text;
}

/** For each evidence item: does the file:line exist, and does its excerpt match that line? */
export function checkEvidence(bundle: ParsedBundle, attachments: Attachment[], evidence: Evidence[]): EvidenceCheck[] {
  const list = Array.isArray(attachments) ? attachments : [];
  const items = Array.isArray(evidence) ? evidence : [];
  return items.map((ev) => {
    const file = ev && typeof ev.file === 'string' ? ev.file : '';
    const line = ev && typeof ev.line === 'number' ? ev.line : NaN;
    const excerpt = ev && typeof ev.excerpt === 'string' ? ev.excerpt.trim().toLowerCase() : '';
    let text: string | null = null;
    if (Number.isInteger(line) && line >= 1) {
      let fileFound = false;
      for (let f = 0; f < bundle.files.length && text === null; f++) {
        if (fileName(bundle, f) !== file) continue;
        fileFound = true;
        const parsed = bundle.files[f];
        if (line <= parsed.stats.lines) text = entryTextAt(parsed.entries, line) ?? '';
      }
      if (!fileFound) {
        for (let a = 0; a < list.length && text === null; a++) {
          const att = list[a];
          if (!att || att.name !== file || typeof att.text !== 'string') continue;
          const lines = attachmentLines(att.text);
          if (line <= lines.length) text = lines[line - 1];
        }
      }
    }
    const found = text !== null;
    const excerptMatches = found && (excerpt === '' || (text as string).toLowerCase().indexOf(excerpt) >= 0);
    return { file, line: Number.isFinite(line) ? line : 0, found, excerptMatches };
  });
}

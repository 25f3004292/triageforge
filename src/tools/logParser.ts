// TriageForge log parser tool.
// Self-contained (no imports), pure TypeScript using only erasable syntax so it
// runs under Node's type stripping as well as through tsc.
//
// Supported line formats:
//   json   : one JSON object per line (pino, structlog, bunyan, ECS-ish fields)
//   iso    : "2026-12-20T10:15:03.120Z ERROR [api] msg", "2026-12-20 10:15:03,120 INFO [app] msg",
//            "2026-12-20 10:15:03.120 UTC [4321] FATAL:  msg" (Postgres stderr)
//   syslog : "Dec 20 10:15:03 host program[pid]: msg" (year from options.defaultYear, time as UTC)
//   nginx  : combined access log and the nginx error log ("2026/12/20 10:15:03 [error] 1#1: msg")
// Anything else becomes an entry with format 'unknown' and counts as an unparsed line.
// The parser never throws.

export type LogLevel = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL' | 'UNKNOWN';
export type LogFormat = 'json' | 'iso' | 'syslog' | 'nginx' | 'unknown';

export interface LogEntry {
  line: number;            // 1-based line number of the entry's first line
  timestamp: string | null; // ISO-8601 UTC, or null if none could be parsed
  level: LogLevel;
  service: string | null;  // from JSON field service/svc/app/logger, [bracket] tag, syslog program, or options.defaultService
  message: string;         // first line's message text
  raw: string;             // full raw text including continuation lines
  continuation: string[];  // stack trace / traceback lines folded into this entry
  format: LogFormat;
  isError: boolean;        // level ERROR/FATAL, nginx status >= 500, or an error pattern
  fields?: Record<string, unknown>; // parsed JSON fields or nginx {status, method, path}
}

export interface ParseOptions {
  source?: string;
  defaultService?: string;
  defaultYear?: number;
  maxLines?: number; // default 50000
}

export interface ParsedLog {
  source: string | null;
  entries: LogEntry[];
  errors: LogEntry[];
  services: string[];
  timeRange: { start: string | null; end: string | null };
  firstError: LogEntry | null;
  stats: { lines: number; entries: number; errors: number; unparsedLines: number; truncated: boolean };
}

export interface ParsedBundle {
  files: ParsedLog[];
  services: string[];
  errors: LogEntry[];
  timeRange: { start: string | null; end: string | null };
}

const DEFAULT_MAX_LINES = 50000;

const LEVEL_WORDS: Record<string, LogLevel> = {
  TRACE: 'TRACE',
  DEBUG: 'DEBUG',
  INFO: 'INFO',
  INFORMATION: 'INFO',
  NOTICE: 'INFO',
  LOG: 'INFO',
  WARN: 'WARN',
  WARNING: 'WARN',
  ERROR: 'ERROR',
  ERR: 'ERROR',
  SEVERE: 'ERROR',
  FATAL: 'FATAL',
  CRIT: 'FATAL',
  CRITICAL: 'FATAL',
  PANIC: 'FATAL',
  ALERT: 'FATAL',
  EMERG: 'FATAL',
};

const LEVEL_TOKEN_RE =
  /^(TRACE|DEBUG|INFO|INFORMATION|NOTICE|LOG|WARN|WARNING|ERROR|ERR|SEVERE|FATAL|CRIT|CRITICAL|PANIC|ALERT|EMERG)(?::)?(?=\s|$)\s*/;
const KLOG_RE = /^([IWEF])\d{4} \d{2}:\d{2}:\d{2}/;
const KLOG_LEVELS: Record<string, LogLevel> = { I: 'INFO', W: 'WARN', E: 'ERROR', F: 'FATAL' };

// Exception class names only (e.g. "java.lang.IllegalStateException", "ValueError"),
// never lowercase prose such as "completed with no exceptions".
// A bare capitalised "Exception" (Python `raise Exception(...)`) also counts.
const EXCEPTION_CLASS_PATTERN = /\b(?:[A-Z][\w$]*(?:Exception|Error)|Exception)\b/;
const ERROR_PATTERN = /traceback|\bpanic\b|\boom\b|oom-kill|out of memory|killed process/i;
const CONTINUATION_PREFIX = /^(?:\s|at |Caused by:|Traceback|File "|\.\.\.)/;
// "java.sql.SQLException: ...", "ValueError: bad", "MemoryError" after an entry
const EXCEPTION_LINE = /^(?:[A-Za-z_$][\w$]*\.)*[A-Z][\w$]*(?:Exception|Error|Throwable|Exit|Interrupt|Warning)\b/;

const ISO_LINE_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:[.,](\d+))?(Z|[+-]\d{2}:?\d{2}| UTC| GMT)?(?:\s+(.*))?$/;
const ISO_TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:[.,](\d+))?)?\s*(Z|[+-]\d{2}:?\d{2}|UTC|GMT)?$/;
const SYSLOG_RE =
  /^([A-Z][a-z]{2}) {1,2}(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\S+) ([^\s:\[]+)(?:\[(\d+)\])?: ?(.*)$/;
const NGINX_ACCESS_RE =
  /^(\S+) \S+ \S+ \[(\d{2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([+-]\d{4})\] "([^"]*)" (\d{3}) (\d+|-)(?: "([^"]*)" "([^"]*)")?/;
const NGINX_ERROR_RE = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2}) \[(\w+)\] (?:\d+#\d+: )?(.*)$/;

const MONTHS: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

const NGINX_LEVELS: Record<string, LogLevel> = {
  debug: 'DEBUG', info: 'INFO', notice: 'INFO', warn: 'WARN', error: 'ERROR', crit: 'FATAL', alert: 'FATAL', emerg: 'FATAL',
};

interface Draft {
  entry: LogEntry;
  rawLines: string[];
  status: number | null;
}

/** Builds an ISO string from UTC components, or null if any component is out of range. */
function utcIso(
  year: number, month: number, day: number, hour: number, minute: number, second: number, ms: number, offsetMinutes: number,
): string | null {
  if (month < 0 || month > 11 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return null;
  const base = Date.UTC(year, month, day, hour, minute, second, ms);
  const check = new Date(base);
  if (Number.isNaN(base) || check.getUTCDate() !== day || check.getUTCMonth() !== month) return null;
  const date = new Date(base - offsetMinutes * 60000);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return date.toISOString();
  } catch {
    return null;
  }
}

function fractionToMs(fraction: string | undefined): number {
  if (!fraction) return 0;
  return Number((fraction + '00').slice(0, 3));
}

function zoneToOffset(zone: string | undefined): number {
  if (!zone) return 0;
  const z = zone.trim();
  if (z === 'Z' || z === 'UTC' || z === 'GMT' || z === '') return 0;
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(z);
  if (!m) return 0;
  const minutes = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === '-' ? -minutes : minutes;
}

function parseTimestampString(value: string): string | null {
  const m = ISO_TS_RE.exec(value.trim());
  if (m) {
    return utcIso(
      Number(m[1]), Number(m[2]) - 1, Number(m[3]),
      Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0),
      fractionToMs(m[7]), zoneToOffset(m[8]),
    );
  }
  const t = Date.parse(value);
  if (Number.isNaN(t)) return null;
  try {
    return new Date(t).toISOString();
  } catch {
    return null;
  }
}

function parseTimestampValue(value: unknown): string | null {
  if (typeof value === 'string') return parseTimestampString(value);
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = Math.abs(value) >= 1e11 ? value : value * 1000;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    try {
      return d.toISOString();
    } catch {
      return null;
    }
  }
  return null;
}

function levelFromWord(word: string): LogLevel {
  return LEVEL_WORDS[word.toUpperCase()] ?? 'UNKNOWN';
}

function levelFromValue(value: unknown): LogLevel {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // pino / bunyan numeric levels
    if (value <= 10) return 'TRACE';
    if (value <= 20) return 'DEBUG';
    if (value <= 30) return 'INFO';
    if (value <= 40) return 'WARN';
    if (value <= 50) return 'ERROR';
    return 'FATAL';
  }
  if (typeof value === 'string') return levelFromWord(value.trim());
  return 'UNKNOWN';
}

function firstField(obj: Record<string, unknown>, keys: string[]): unknown {
  for (let i = 0; i < keys.length; i++) {
    const v = obj[keys[i]];
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

function newEntry(lineNo: number, text: string, format: LogFormat): LogEntry {
  return {
    line: lineNo,
    timestamp: null,
    level: 'UNKNOWN',
    service: null,
    message: text,
    raw: text,
    continuation: [],
    format,
    isError: false,
  };
}

function parseJsonLine(text: string, lineNo: number): Draft | null {
  const trimmed = text.trim();
  if (trimmed.charAt(0) !== '{' || trimmed.charAt(trimmed.length - 1) !== '}') return null;
  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const fields = obj as Record<string, unknown>;
  const entry = newEntry(lineNo, text, 'json');
  entry.fields = fields;
  entry.timestamp = parseTimestampValue(firstField(fields, ['timestamp', 'time', 'ts', '@timestamp', 't', 'date']));
  entry.level = levelFromValue(firstField(fields, ['level', 'lvl', 'severity', 'levelname', 'log.level']));
  const svc = firstField(fields, ['service', 'svc', 'app', 'logger']);
  if (typeof svc === 'string' && svc !== '') {
    entry.service = svc;
  } else if (svc !== null && typeof svc === 'object' && typeof (svc as Record<string, unknown>).name === 'string') {
    entry.service = (svc as Record<string, unknown>).name as string;
  }
  const msg = firstField(fields, ['msg', 'message', 'event']);
  if (typeof msg === 'string') entry.message = msg;
  else if (msg !== undefined) {
    try {
      entry.message = JSON.stringify(msg);
    } catch {
      entry.message = String(msg);
    }
  } else entry.message = '';
  return { entry, rawLines: [text], status: null };
}

function parseIsoLine(text: string, lineNo: number): Draft | null {
  const m = ISO_LINE_RE.exec(text);
  if (!m) return null;
  const ts = utcIso(
    Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]),
    fractionToMs(m[7]), zoneToOffset(m[8]),
  );
  if (ts === null) return null;
  const entry = newEntry(lineNo, text, 'iso');
  entry.timestamp = ts;
  let rest = m[9] ?? '';
  let level: LogLevel | null = null;
  let service: string | null = null;
  // Up to three leading tokens: a level word and/or [bracket] tags, in any order.
  for (let i = 0; i < 3; i++) {
    const bracket = /^\[([^\]]*)\]\s*/.exec(rest);
    if (bracket) {
      const tag = bracket[1].trim();
      const asLevel = LEVEL_WORDS[tag.toUpperCase()];
      if (asLevel && level === null) level = asLevel;
      else if (tag !== '' && !/^\d+$/.test(tag) && service === null) service = tag;
      rest = rest.slice(bracket[0].length);
      continue;
    }
    const word = LEVEL_TOKEN_RE.exec(rest);
    if (word && level === null) {
      level = LEVEL_WORDS[word[1]];
      rest = rest.slice(word[0].length);
      continue;
    }
    break;
  }
  rest = rest.replace(/^(?:[:-]\s+)/, '');
  entry.level = level ?? 'UNKNOWN';
  entry.service = service;
  entry.message = rest;
  return { entry, rawLines: [text], status: null };
}

function parseSyslogLine(text: string, lineNo: number, year: number): Draft | null {
  const m = SYSLOG_RE.exec(text);
  if (!m) return null;
  const month = MONTHS[m[1]];
  if (month === undefined) return null;
  const ts = utcIso(year, month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), 0, 0);
  if (ts === null) return null;
  const entry = newEntry(lineNo, text, 'syslog');
  entry.timestamp = ts;
  entry.service = m[7];
  const msg = m[9];
  entry.message = msg;
  const klog = KLOG_RE.exec(msg);
  const word = LEVEL_TOKEN_RE.exec(msg);
  if (klog) entry.level = KLOG_LEVELS[klog[1]];
  else if (word) entry.level = LEVEL_WORDS[word[1]];
  else entry.level = 'INFO';
  return { entry, rawLines: [text], status: null };
}

function parseNginxAccessLine(text: string, lineNo: number): Draft | null {
  const m = NGINX_ACCESS_RE.exec(text);
  if (!m) return null;
  const month = MONTHS[m[3]];
  if (month === undefined) return null;
  const ts = utcIso(Number(m[4]), month, Number(m[2]), Number(m[5]), Number(m[6]), Number(m[7]), 0, zoneToOffset(m[8]));
  if (ts === null) return null;
  const status = Number(m[10]);
  const request = m[9];
  const parts = request.split(' ');
  const entry = newEntry(lineNo, text, 'nginx');
  entry.timestamp = ts;
  entry.level = status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO';
  entry.message = request + ' ' + m[10];
  entry.fields = { status, method: parts.length > 1 ? parts[0] : null, path: parts.length > 1 ? parts[1] : request };
  return { entry, rawLines: [text], status };
}

function parseNginxErrorLine(text: string, lineNo: number): Draft | null {
  const m = NGINX_ERROR_RE.exec(text);
  if (!m) return null;
  const ts = utcIso(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), 0, 0);
  if (ts === null) return null;
  const entry = newEntry(lineNo, text, 'nginx');
  entry.timestamp = ts;
  entry.level = NGINX_LEVELS[m[7].toLowerCase()] ?? 'UNKNOWN';
  entry.message = m[8];
  return { entry, rawLines: [text], status: null };
}

function parseLine(text: string, lineNo: number, year: number): Draft | null {
  return (
    parseJsonLine(text, lineNo) ??
    parseIsoLine(text, lineNo) ??
    parseSyslogLine(text, lineNo, year) ??
    parseNginxAccessLine(text, lineNo) ??
    parseNginxErrorLine(text, lineNo)
  );
}

function finalize(draft: Draft, defaultService: string | null): LogEntry {
  const entry = draft.entry;
  entry.raw = draft.rawLines.join('\n');
  if (entry.service === null) entry.service = defaultService;
  entry.isError =
    entry.level === 'ERROR' ||
    entry.level === 'FATAL' ||
    (draft.status !== null && draft.status >= 500) ||
    ERROR_PATTERN.test(entry.raw) ||
    EXCEPTION_CLASS_PATTERN.test(entry.raw);
  return entry;
}

function emptyResult(source: string | null): ParsedLog {
  return {
    source,
    entries: [],
    errors: [],
    services: [],
    timeRange: { start: null, end: null },
    firstError: null,
    stats: { lines: 0, entries: 0, errors: 0, unparsedLines: 0, truncated: false },
  };
}

/** Earlier timestamp first; null timestamps sort last. */
function compareTimestamps(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

function computeTimeRange(entries: LogEntry[]): { start: string | null; end: string | null } {
  let start: string | null = null;
  let end: string | null = null;
  for (let i = 0; i < entries.length; i++) {
    const ts = entries[i].timestamp;
    if (ts === null) continue;
    if (start === null || ts < start) start = ts;
    if (end === null || ts > end) end = ts;
  }
  return { start, end };
}

export function parseLogs(text: string, options?: ParseOptions): ParsedLog {
  const opts = options ?? {};
  const source = opts.source ?? null;
  try {
    const defaultService = opts.defaultService ?? null;
    const year = typeof opts.defaultYear === 'number' && Number.isFinite(opts.defaultYear)
      ? opts.defaultYear
      : new Date().getUTCFullYear();
    const maxLines = typeof opts.maxLines === 'number' && opts.maxLines >= 0 ? Math.floor(opts.maxLines) : DEFAULT_MAX_LINES;

    let input = typeof text === 'string' ? text : '';
    if (input.charCodeAt(0) === 0xfeff) input = input.slice(1);
    if (input === '') return emptyResult(source);

    const lines = input.split(/\r\n|\r|\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const truncated = lines.length > maxLines;
    const count = truncated ? maxLines : lines.length;

    const entries: LogEntry[] = [];
    let current: Draft | null = null;
    let unparsed = 0;

    for (let i = 0; i < count; i++) {
      const lineText = lines[i];
      const lineNo = i + 1;
      if (lineText.trim() === '') continue;

      if (current !== null && CONTINUATION_PREFIX.test(lineText)) {
        current.rawLines.push(lineText);
        current.entry.continuation.push(lineText);
        continue;
      }

      const parsed = parseLine(lineText, lineNo, year);
      if (parsed !== null) {
        if (current !== null) entries.push(finalize(current, defaultService));
        current = parsed;
        continue;
      }

      if (current !== null && EXCEPTION_LINE.test(lineText)) {
        current.rawLines.push(lineText);
        current.entry.continuation.push(lineText);
        continue;
      }

      if (current !== null) entries.push(finalize(current, defaultService));
      unparsed++;
      current = { entry: newEntry(lineNo, lineText, 'unknown'), rawLines: [lineText], status: null };
    }
    if (current !== null) entries.push(finalize(current, defaultService));

    const errors: LogEntry[] = [];
    const serviceSet: Record<string, true> = {};
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.isError) errors.push(e);
      if (e.service !== null) serviceSet[e.service] = true;
    }

    let firstError: LogEntry | null = null;
    for (let i = 0; i < errors.length; i++) {
      const e = errors[i];
      if (firstError === null) {
        firstError = e;
        continue;
      }
      const cmp = compareTimestamps(e.timestamp, firstError.timestamp);
      if (cmp < 0 || (cmp === 0 && e.line < firstError.line)) firstError = e;
    }

    return {
      source,
      entries,
      errors,
      services: Object.keys(serviceSet).sort(),
      timeRange: computeTimeRange(entries),
      firstError,
      stats: { lines: count, entries: entries.length, errors: errors.length, unparsedLines: unparsed, truncated },
    };
  } catch {
    // Defensive: the contract is to never throw.
    return emptyResult(source);
  }
}

/** "logs/nginx-access.log" -> "nginx", "api.log" -> "api", "db-error.log" -> "db". */
export function serviceFromFileName(name: string): string {
  let base = name;
  const slash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
  if (slash >= 0) base = base.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  if (dot > 0) base = base.slice(0, dot);
  base = base.replace(/[-_.](?:access|error)$/i, '');
  return base === '' ? name : base;
}

export function parseLogBundle(
  files: { name: string; content: string }[],
  options?: Omit<ParseOptions, 'source' | 'defaultService'>,
): ParsedBundle {
  const list = Array.isArray(files) ? files : [];
  const parsed: ParsedLog[] = [];
  const tagged: { entry: LogEntry; file: number }[] = [];
  const serviceSet: Record<string, true> = {};
  for (let f = 0; f < list.length; f++) {
    const file = list[f];
    const name = file && typeof file.name === 'string' ? file.name : 'file' + (f + 1);
    const content = file && typeof file.content === 'string' ? file.content : '';
    const result = parseLogs(content, {
      defaultYear: options?.defaultYear,
      maxLines: options?.maxLines,
      source: name,
      defaultService: serviceFromFileName(name),
    });
    parsed.push(result);
    for (let i = 0; i < result.services.length; i++) serviceSet[result.services[i]] = true;
    for (let i = 0; i < result.errors.length; i++) tagged.push({ entry: result.errors[i], file: f });
  }
  tagged.sort((a, b) => {
    const cmp = compareTimestamps(a.entry.timestamp, b.entry.timestamp);
    if (cmp !== 0) return cmp;
    if (a.file !== b.file) return a.file - b.file;
    return a.entry.line - b.entry.line;
  });
  const errors: LogEntry[] = [];
  for (let i = 0; i < tagged.length; i++) errors.push(tagged[i].entry);

  let start: string | null = null;
  let end: string | null = null;
  for (let i = 0; i < parsed.length; i++) {
    const r = parsed[i].timeRange;
    if (r.start !== null && (start === null || r.start < start)) start = r.start;
    if (r.end !== null && (end === null || r.end > end)) end = r.end;
  }
  return { files: parsed, services: Object.keys(serviceSet).sort(), errors, timeRange: { start, end } };
}

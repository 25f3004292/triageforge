// Pure log-signal helpers shared by the verification tools and the orchestrator's
// entry selection: category keyword patterns, change keywords and diff parsing.
// They only find signals in the logs; they never compose a diagnosis or a fix.
import type { Category } from '../schema/schemas.ts';
import type { Attachment, EntryView } from '../agents/types.ts';

export type ScoredCategory = Exclude<Category, 'other'>;

interface Rule {
  re: RegExp;
  weight: number;
}

/** Weighted specific phrases per category. An entry scores the highest weight it matches. */
export const CATEGORY_RULES: Record<ScoredCategory, Rule[]> = {
  certificate: [
    {
      re: /certificate has expired|certificate verify|x509|tls: bad certificate|expired certificate|certificate[^\n]{0,60}expir|notAfter/i,
      weight: 3,
    },
    { re: /\bssl\b|\btls\b|handshake/i, weight: 1 },
  ],
  disk: [
    { re: /no space left on device|errno 28|disk ?full|ENOSPC|disk quota exceeded/i, weight: 3 },
    { re: /disk usage|free disk space|filesystem[^\n]{0,30}full/i, weight: 2 },
  ],
  memory: [
    { re: /out of memory|oom-kill|\boom\b|oomkilled|killed process|MemoryError|java heap space|allocation failed/i, weight: 3 },
    { re: /memory limit|\bheap\b|\brss=|memory usage/i, weight: 1 },
  ],
  'resource-exhaustion': [
    {
      re: /connection slots|pool exhausted|Connection is not available|too many connections|too many clients|pool timeout/i,
      weight: 3,
    },
    { re: /too many open files|\bEMFILE\b|quota exceeded|(?:thread|worker|connection) pool[^\n]{0,40}(?:full|exhaust)/i, weight: 3 },
    { re: /max_connections/i, weight: 2 },
  ],
  dependency: [
    { re: /\b429\b|rate limit|RateLimitExceeded|too many requests/i, weight: 3 },
    {
      re: /\b50[234]\b|bad gateway|service unavailable|gateway time-?out|timed out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|connection (?:refused|reset)|circuit breaker/i,
      weight: 1,
    },
    { re: /upstream/i, weight: 1 },
  ],
  code: [
    {
      re: /\b(?:TypeError|ReferenceError|RangeError|SyntaxError|KeyError|IndexError|AttributeError|ValueError|NameError|AssertionError|ZeroDivisionError|UnboundLocalError|NullPointerException|IndexOutOfBoundsException|ArrayIndexOutOfBoundsException|ClassCastException|IllegalStateException|NoMethodError)\b|panic: runtime error|nil pointer dereference|cannot read propert(?:y|ies) of|is not a function|segmentation fault/i,
      weight: 3,
    },
    { re: /unhandled (?:exception|rejection)|uncaught (?:exception|error)|Traceback \(most recent call last\)/i, weight: 2 },
  ],
  config: [
    { re: /ECONNREFUSED|misconfig|invalid config|ENOTFOUND|unknown host|does not exist|AccessDenied|not authorized/i, weight: 2 },
    { re: /config|changed/i, weight: 1 },
  ],
};

export const CHANGE_KEYWORDS = /reload|rolling out|rollout|release|deploy|config|changed|\bwas \d+/i;

const PROBLEM_LEVELS: Record<string, true> = { WARN: true, ERROR: true, FATAL: true };

/** Entry is an error or logged at WARN/ERROR/FATAL. */
function isProblem(e: EntryView): boolean {
  return e.isError || PROBLEM_LEVELS[e.level] === true;
}

/** Attachment is a unified diff or patch (by file name or content). */
export function isDiff(a: Attachment): boolean {
  return /\.(?:diff|patch)$/i.test(a.name) || /^(?:diff --git|--- )/m.test(a.text);
}

function tokens(line: string): string[] {
  return line.match(/[A-Za-z0-9_.]+/g) ?? [];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Tokens (length >= 3) that appear on `+` lines of diff attachments but not on their `-` lines. */
export function diffChangedValues(attachments: Attachment[]): string[] {
  const added: Record<string, true> = {};
  const removed: Record<string, true> = {};
  for (let i = 0; i < attachments.length; i++) {
    const a = attachments[i];
    if (!a || typeof a.text !== 'string' || !isDiff(a)) continue;
    const lines = a.text.split(/\r?\n/);
    for (let j = 0; j < lines.length; j++) {
      const line = lines[j];
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('+')) for (const t of tokens(line.slice(1))) added[t] = true;
      else if (line.startsWith('-')) for (const t of tokens(line.slice(1))) removed[t] = true;
    }
  }
  return Object.keys(added).filter((t) => t.length >= 3 && !removed[t]);
}

/** Keys (`KEY=` or `key:`) assigned on `+` lines of diff attachments. */
export function diffChangedKeys(attachments: Attachment[]): string[] {
  const keys: string[] = [];
  for (let i = 0; i < attachments.length; i++) {
    const a = attachments[i];
    if (!a || typeof a.text !== 'string' || !isDiff(a)) continue;
    const lines = a.text.split(/\r?\n/);
    for (let j = 0; j < lines.length; j++) {
      const line = lines[j];
      if (!line.startsWith('+') || line.startsWith('+++')) continue;
      const m = /^\+\s*([A-Za-z_][\w.-]*)\s*[=:]/.exec(line);
      if (m && keys.indexOf(m[1]) < 0) keys.push(m[1]);
    }
  }
  return keys;
}

/** Problem entries whose text contains a value newly introduced by a diff attachment. */
export function entriesMatchingDiff(entries: EntryView[], attachments: Attachment[]): EntryView[] {
  const values = diffChangedValues(attachments);
  if (values.length === 0) return [];
  const res = values.map((v) => new RegExp('(?:^|[^A-Za-z0-9_])' + escapeRe(v) + '(?:$|[^A-Za-z0-9_])'));
  return entries.filter((e) => isProblem(e) && res.some((re) => re.test(e.text)));
}

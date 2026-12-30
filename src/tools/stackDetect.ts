// Stack detection tool: guesses the service's language and framework from the
// parsed logs (stack-trace shape, file endings in the text, service names and
// framework keywords) and from the uploaded file names. Pure and deterministic.
import type { ParsedBundle } from './logParser.ts';

export type StackSignalKind = 'trace_shape' | 'file_ending' | 'service_name' | 'keyword';

export interface StackSignal {
  language: string;
  framework: string | null;
  kind: StackSignalKind;
  file: string;
  /** Line in the file; 0 when the signal is the uploaded file's own name. */
  line: number;
  /** The matching line (or name), trimmed, at most 120 chars. */
  text: string;
}

export interface StackDetection {
  language: string | null;
  framework: string | null;
  confident: boolean;
  /** Sorted by score, highest first; only scores above 0. */
  scores: { language: string; score: number }[];
  /** At most 10, strongest first. */
  signals: StackSignal[];
  /** 2 to 4 options for the user; ['Python','Node.js','Java','Go'] when there are no signals. */
  candidates: string[];
}

/** Longest stack answer the orchestrator keeps. */
export const STACK_ANSWER_MAX = 200;

export const SIGNAL_TEXT_MAX = 120;
export const SIGNALS_MAX = 10;
/** Each (language, kind) adds to the score at most this many times. */
export const KIND_COUNT_MAX = 3;
export const DEFAULT_CANDIDATES: readonly string[] = ['Python', 'Node.js', 'Java', 'Go'];

const WEIGHTS: Record<StackSignalKind, number> = { trace_shape: 3, file_ending: 2, keyword: 1, service_name: 1 };

interface LinePattern {
  language: string;
  framework: string | null;
  kind: StackSignalKind;
  re: RegExp;
  /** Extra test on the whole entry text (e.g. Go's panic needs a .go:N frame). */
  entry?: RegExp;
}

// Non-global regexes so test() is stateless.
const LINE_PATTERNS: readonly LinePattern[] = [
  // Python
  { language: 'Python', framework: null, kind: 'trace_shape', re: /Traceback \(most recent call last\):/ },
  { language: 'Python', framework: null, kind: 'trace_shape', re: /\bFile "[^"\n]*\.py", line \d+/ },
  { language: 'Python', framework: null, kind: 'file_ending', re: /[\w-]\.py\b(?![.\w-])/ },
  { language: 'Python', framework: 'Django', kind: 'keyword', re: /\bdjango\b/i },
  { language: 'Python', framework: 'Flask', kind: 'keyword', re: /\bflask\b/i },
  { language: 'Python', framework: 'FastAPI', kind: 'keyword', re: /\b(?:fastapi|uvicorn|starlette)\b/i },
  { language: 'Python', framework: 'Celery', kind: 'keyword', re: /\bcelery\b/i },
  // Node.js
  {
    language: 'Node.js', framework: null, kind: 'trace_shape',
    re: /\bat\s+(?:[^()\n]*?\s)?\(?(?:[^\s()]*\.(?:js|mjs|cjs|ts|tsx|jsx)|node:[\w/.-]+):\d+:\d+\)?/,
  },
  { language: 'Node.js', framework: null, kind: 'keyword', re: /\bnode:internal\b|\bUnhandledPromiseRejection/ },
  { language: 'Node.js', framework: null, kind: 'file_ending', re: /[\w-]\.(?:js|mjs|cjs|ts)\b(?![.\w-])/ },
  { language: 'Node.js', framework: 'Express', kind: 'keyword', re: /\bexpress(?:js)?\b/i },
  { language: 'Node.js', framework: 'Next.js', kind: 'keyword', re: /\bnext(?:\.js|js)\b/i },
  { language: 'Node.js', framework: 'NestJS', kind: 'keyword', re: /@nestjs\/|\bnestjs\b|\[Nest\]/i },
  // Java
  {
    language: 'Java', framework: null, kind: 'trace_shape',
    re: /\bat\s+[\w$.<>/]+\((?:[\w$-]+\.java:\d+|Native Method|Unknown Source)\)/,
  },
  { language: 'Java', framework: null, kind: 'trace_shape', re: /Exception in thread "/ },
  { language: 'Java', framework: null, kind: 'file_ending', re: /[\w$-]\.java\b(?![.\w-])/ },
  { language: 'Java', framework: 'Spring', kind: 'keyword', re: /\bspring(?:framework|boot)?\b/i },
  // Go
  { language: 'Go', framework: null, kind: 'trace_shape', re: /\bgoroutine \d+ \[[^\]]+\]:/ },
  { language: 'Go', framework: null, kind: 'trace_shape', re: /\bpanic: /, entry: /[\w-]\.go:\d+/ },
  { language: 'Go', framework: null, kind: 'file_ending', re: /[\w-]\.go:\d+/ },
  { language: 'Go', framework: 'Gin', kind: 'keyword', re: /\[GIN(?:-debug)?\]|gin-gonic/i },
  // Ruby
  { language: 'Ruby', framework: null, kind: 'trace_shape', re: /[\w-]\.rb:\d+:in [`']/ },
  { language: 'Ruby', framework: null, kind: 'file_ending', re: /[\w-]\.rb\b(?![.\w-])/ },
  { language: 'Ruby', framework: 'Rails', kind: 'keyword', re: /\brails\b|\bActionController\b|\bActiveRecord\b/i },
  // PHP
  { language: 'PHP', framework: null, kind: 'trace_shape', re: /\bPHP (?:Fatal|Parse) error\b/ },
  { language: 'PHP', framework: null, kind: 'trace_shape', re: /\.php on line \d+/ },
  { language: 'PHP', framework: null, kind: 'file_ending', re: /[\w-]\.php\b(?![.\w-])/ },
  { language: 'PHP', framework: 'Laravel', kind: 'keyword', re: /\blaravel\b|Illuminate\\/i },
  // .NET
  { language: '.NET', framework: null, kind: 'trace_shape', re: /\bat\s+[\w.<>`]+\([^)\n]*\)\s+in\s+\S+\.cs:line\s+\d+/ },
  { language: '.NET', framework: null, kind: 'keyword', re: /\bSystem\.(?:NullReference|InvalidOperation|Argument\w*|IO\.\w+|Net\.\w+)?Exception\b/ },
  { language: '.NET', framework: null, kind: 'file_ending', re: /[\w-]\.cs(?::line \d+|\b(?![.\w-]))/ },
  { language: '.NET', framework: 'ASP.NET', kind: 'keyword', re: /\basp\.net\b|\bMicrosoft\.AspNetCore\b/i },
  // Rust
  { language: 'Rust', framework: null, kind: 'trace_shape', re: /\bthread '[^'\n]*' panicked at\b/ },
  { language: 'Rust', framework: null, kind: 'file_ending', re: /[\w-]\.rs:\d+:\d+/ },
];

/** File endings of uploaded file names (the logs themselves end in .log and are skipped). */
const NAME_ENDINGS: readonly { language: string; re: RegExp }[] = [
  { language: 'Python', re: /\.py$/i },
  { language: 'Node.js', re: /\.(?:js|mjs|cjs|ts)$/i },
  { language: 'Java', re: /\.java$/i },
  { language: 'Go', re: /\.go$/i },
  { language: 'Ruby', re: /\.rb$/i },
  { language: 'PHP', re: /\.php$/i },
  { language: '.NET', re: /\.cs$/i },
  { language: 'Rust', re: /\.rs$/i },
];

/** Service names that name a language or framework. */
const SERVICE_PATTERNS: readonly { language: string; framework: string | null; re: RegExp }[] = [
  { language: 'Python', framework: null, re: /\b(?:python3?|py|gunicorn)\b/i },
  { language: 'Python', framework: 'Django', re: /django/i },
  { language: 'Python', framework: 'Flask', re: /flask/i },
  { language: 'Python', framework: 'FastAPI', re: /fastapi|uvicorn|starlette/i },
  { language: 'Python', framework: 'Celery', re: /celery/i },
  { language: 'Node.js', framework: null, re: /\b(?:node(?:js)?|npm|pm2)\b/i },
  { language: 'Node.js', framework: 'Express', re: /express/i },
  { language: 'Node.js', framework: 'Next.js', re: /\bnext(?:js)?\b/i },
  { language: 'Node.js', framework: 'NestJS', re: /nestjs|\bnest\b/i },
  { language: 'Java', framework: null, re: /\b(?:java|jvm|tomcat)\b/i },
  { language: 'Java', framework: 'Spring', re: /spring/i },
  { language: 'Go', framework: null, re: /\b(?:golang|go)\b/i },
  { language: 'Go', framework: 'Gin', re: /\bgin\b/i },
  { language: 'Ruby', framework: null, re: /\b(?:ruby|puma|sidekiq)\b/i },
  { language: 'Ruby', framework: 'Rails', re: /rails/i },
  { language: 'PHP', framework: null, re: /\bphp(?:-fpm)?\b/i },
  { language: 'PHP', framework: 'Laravel', re: /laravel/i },
  { language: '.NET', framework: null, re: /\b(?:dotnet|kestrel)\b|\.net\b/i },
  { language: '.NET', framework: 'ASP.NET', re: /asp\.?net/i },
  { language: 'Rust', framework: null, re: /\b(?:rust|cargo)\b/i },
];

function clip(text: string): string {
  const t = text.trim();
  return t.length > SIGNAL_TEXT_MAX ? t.slice(0, SIGNAL_TEXT_MAX) : t;
}

/** Detects the language and framework of the service behind the logs. */
export function detectStack(bundle: ParsedBundle, fileNames: string[]): StackDetection {
  const signals: StackSignal[] = [];
  const files = bundle && Array.isArray(bundle.files) ? bundle.files : [];

  files.forEach((f, fi) => {
    const file = f.source ?? 'file' + (fi + 1);
    const seenServices = new Set<string>();
    for (const e of f.entries) {
      const raw = typeof e.raw === 'string' ? e.raw : '';
      // entry.raw holds the continuation lines too; each line is matched on its own.
      const lines = raw.split('\n');
      for (let k = 0; k < lines.length; k++) {
        const text = lines[k].replace(/\r$/, '');
        if (text.trim() === '') continue;
        for (const p of LINE_PATTERNS) {
          if (!p.re.test(text)) continue;
          if (p.entry && !p.entry.test(raw)) continue;
          signals.push({ language: p.language, framework: p.framework, kind: p.kind, file, line: e.line + k, text: clip(text) });
        }
      }
      const service = typeof e.service === 'string' ? e.service : null;
      if (service && !seenServices.has(service)) {
        seenServices.add(service);
        for (const p of SERVICE_PATTERNS) {
          if (p.re.test(service)) {
            signals.push({ language: p.language, framework: p.framework, kind: 'service_name', file, line: e.line, text: clip(service) });
          }
        }
      }
    }
  });

  for (const name of Array.isArray(fileNames) ? fileNames : []) {
    if (typeof name !== 'string') continue;
    for (const p of NAME_ENDINGS) {
      if (p.re.test(name)) signals.push({ language: p.language, framework: null, kind: 'file_ending', file: name, line: 0, text: clip(name) });
    }
  }

  // Score: each (language, kind) counts at most KIND_COUNT_MAX times.
  const counted = new Map<string, number>();
  const scoreMap = new Map<string, number>();
  const firstSeen = new Map<string, number>();
  signals.forEach((s, i) => {
    if (!firstSeen.has(s.language)) firstSeen.set(s.language, i);
    const key = s.language + '\u0000' + s.kind;
    const n = counted.get(key) ?? 0;
    if (n >= KIND_COUNT_MAX) return;
    counted.set(key, n + 1);
    scoreMap.set(s.language, (scoreMap.get(s.language) ?? 0) + WEIGHTS[s.kind]);
  });
  const scores = [...scoreMap.entries()]
    .filter(([, score]) => score > 0)
    .map(([language, score]) => ({ language, score }))
    .sort((a, b) => b.score - a.score || (firstSeen.get(a.language) ?? 0) - (firstSeen.get(b.language) ?? 0));

  const top = scores[0];
  const second = scores[1];
  const language = top ? top.language : null;
  const confident = !!top && top.score >= 3 && (!second || top.score >= 2 * second.score);

  // A framework counts only for its own language: the most frequent one of the top language.
  let framework: string | null = null;
  if (language) {
    const counts = new Map<string, number>();
    for (const s of signals) {
      if (s.framework && s.language === language) counts.set(s.framework, (counts.get(s.framework) ?? 0) + 1);
    }
    let best = 0;
    for (const [fw, n] of counts) {
      if (n > best) {
        best = n;
        framework = fw;
      }
    }
  }

  const strongest = signals
    .map((s, i) => ({ s, i }))
    .sort((a, b) => WEIGHTS[b.s.kind] - WEIGHTS[a.s.kind] || a.i - b.i)
    .slice(0, SIGNALS_MAX)
    .map((x) => x.s);

  let candidates: string[];
  if (scores.length === 0) {
    candidates = DEFAULT_CANDIDATES.slice();
  } else {
    candidates = scores.slice(0, 4).map((s) => s.language);
    for (const d of DEFAULT_CANDIDATES) {
      if (candidates.length >= 2) break;
      if (!candidates.includes(d)) candidates.push(d);
    }
  }

  return { language, framework, confident, scores, signals: strongest, candidates };
}

interface Alias {
  name: string;
  aliases: string[];
}

const LANGUAGE_ALIASES: readonly Alias[] = [
  { name: 'Python', aliases: ['python', 'python3', 'py', 'cpython'] },
  { name: 'Node.js', aliases: ['node.js', 'nodejs', 'node', 'js', 'javascript', 'ts', 'typescript', 'deno', 'bun'] },
  { name: 'Java', aliases: ['java', 'jvm', 'kotlin'] },
  { name: 'Go', aliases: ['go', 'golang'] },
  { name: 'Ruby', aliases: ['ruby', 'rb'] },
  { name: 'PHP', aliases: ['php'] },
  { name: '.NET', aliases: ['.net', 'dotnet', 'c#', 'csharp', 'f#'] },
  { name: 'Rust', aliases: ['rust', 'rs'] },
];

const FRAMEWORK_ALIASES: readonly (Alias & { language: string })[] = [
  { name: 'Django', language: 'Python', aliases: ['django'] },
  { name: 'Flask', language: 'Python', aliases: ['flask'] },
  { name: 'FastAPI', language: 'Python', aliases: ['fastapi', 'uvicorn', 'starlette'] },
  { name: 'Celery', language: 'Python', aliases: ['celery'] },
  { name: 'Express', language: 'Node.js', aliases: ['express', 'expressjs', 'express.js'] },
  { name: 'Next.js', language: 'Node.js', aliases: ['next.js', 'nextjs', 'next'] },
  { name: 'NestJS', language: 'Node.js', aliases: ['nestjs', 'nest.js', 'nest'] },
  { name: 'Spring', language: 'Java', aliases: ['spring', 'spring boot', 'springboot'] },
  { name: 'Gin', language: 'Go', aliases: ['gin'] },
  { name: 'Rails', language: 'Ruby', aliases: ['rails', 'ruby on rails', 'ror'] },
  { name: 'Laravel', language: 'PHP', aliases: ['laravel'] },
  { name: 'ASP.NET', language: '.NET', aliases: ['asp.net', 'aspnet', 'asp.net core', 'aspnetcore'] },
];

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Position of the first whole-word occurrence of any alias, or -1. */
function findAlias(text: string, aliases: string[]): number {
  let best = -1;
  for (const a of aliases) {
    const re = new RegExp('(?:^|[^a-z0-9#.])(' + escapeRe(a) + ')(?![a-z0-9#])', 'i');
    const m = re.exec(text);
    if (!m) continue;
    const at = m.index + m[0].length - m[1].length;
    if (best < 0 || at < best) best = at;
  }
  return best;
}

function firstMatch<T extends Alias>(text: string, list: readonly T[]): T | null {
  let found: T | null = null;
  let at = -1;
  for (const item of list) {
    const pos = findAlias(text, item.aliases);
    if (pos >= 0 && (at < 0 || pos < at)) {
      at = pos;
      found = item;
    }
  }
  return found;
}

/** Reads a language and framework from the user's free-text answer (nulls when nothing matches). */
export function parseStackAnswer(answer: string): { language: string | null; framework: string | null } {
  if (typeof answer !== 'string') return { language: null, framework: null };
  const text = answer.toLowerCase();
  const lang = firstMatch(text, LANGUAGE_ALIASES);
  const fw = firstMatch(text, FRAMEWORK_ALIASES);
  const language = lang ? lang.name : fw ? fw.language : null;
  // A framework counts only for its own language.
  const framework = fw && fw.language === language ? fw.name : null;
  return { language, framework };
}

// Source files the user adds next to their logs (single files or a .zip of the
// project): safe paths, limits, binary and vendor-folder filtering, and a lenient
// path lookup for paths that come from the model or a stack trace.
import { sanitizeText } from '../guardrails/sanitize.ts';
import { readZip } from './zip.ts';

export interface SourceInput {
  path: string;
  content?: string;
  zipBase64?: string;
}

export interface SourceFile {
  path: string;
  text: string;
  lines: number;
}

export type SkipReason = 'binary' | 'too_large' | 'unsafe_path' | 'ignored_dir' | 'limit' | 'bad_zip' | 'name_clash';

export interface SourceTree {
  files: SourceFile[];
  skipped: { path: string; reason: SkipReason }[];
  truncated: boolean;
}

export const SOURCE_LIMITS = {
  maxFiles: 300,
  maxFileChars: 200_000,
  maxTotalChars: 3_000_000,
  maxZipEntries: 2000,
  maxZipUncompressed: 20_000_000,
};

export type SourceLimits = typeof SOURCE_LIMITS;

/** Folders whose files are never kept (dependencies, build output, caches). */
export const IGNORED_DIRS: readonly string[] = ['node_modules', '.git', 'dist', 'build', 'vendor', '__pycache__', '.venv'];

/** At most this many skipped entries are listed (a zipped node_modules can have thousands). */
export const MAX_SKIPPED_LISTED = 100;

const BINARY_SNIFF_BYTES = 8192;
const PATH_LIST_MAX = 300;

/** Strict normalisation for stored paths; null when the path is unsafe or empty. */
export function normalizeSourcePath(p: string): string | null {
  if (typeof p !== 'string' || p === '' || p.includes('\u0000')) return null;
  let s = p.replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(s) || s.startsWith('/')) return null;
  while (s.startsWith('./')) s = s.slice(2);
  const segments = s.split('/').filter((seg) => seg !== '' && seg !== '.');
  if (segments.length === 0 || segments.some((seg) => seg === '..')) return null;
  return segments.join('/');
}

/** Number of lines, not counting the empty piece after a final newline. */
export function countLines(text: string): number {
  if (text === '') return 0;
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
}

const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });

function decodeText(data: Uint8Array): string | null {
  const sniff = data.subarray(0, BINARY_SNIFF_BYTES);
  if (sniff.indexOf(0) >= 0) return null;
  try {
    return fatalUtf8.decode(data);
  } catch {
    return null;
  }
}

function shortPath(p: unknown): string {
  const s = typeof p === 'string' ? p : String(p);
  return s.length > PATH_LIST_MAX ? s.slice(0, PATH_LIST_MAX) : s;
}

interface Candidate {
  path: string;
  /** Text, or null for a binary entry. */
  text: string | null;
}

/** Removes one shared top folder when every entry sits under the same root folder. */
function stripSharedRoot(entries: { path: string | null; raw: string; text: string | null }[]): void {
  const safe = entries.filter((e) => e.path !== null);
  if (safe.length === 0) return;
  const first = (safe[0].path as string).split('/');
  if (first.length < 2) return;
  const root = first[0];
  if (!safe.every((e) => (e.path as string).startsWith(root + '/'))) return;
  for (const e of safe) e.path = (e.path as string).slice(root.length + 1);
}

/** Expands zips and applies every limit and filter. Never throws. */
export function buildSourceTree(inputs: SourceInput[], limits: SourceLimits = SOURCE_LIMITS, reservedNames: string[] = []): SourceTree {
  const tree: SourceTree = { files: [], skipped: [], truncated: false };
  const skip = (path: unknown, reason: SkipReason): void => {
    if (tree.skipped.length < MAX_SKIPPED_LISTED) tree.skipped.push({ path: shortPath(path), reason });
  };
  const reserved = new Set(Array.isArray(reservedNames) ? reservedNames : []);
  const seen = new Set<string>();
  let totalChars = 0;

  const add = (rawPath: string, c: Candidate | null): void => {
    if (c === null) {
      skip(rawPath, 'unsafe_path');
      return;
    }
    if (c.path.split('/').some((seg) => IGNORED_DIRS.indexOf(seg) >= 0)) {
      skip(c.path, 'ignored_dir');
      return;
    }
    if (c.text === null) {
      skip(c.path, 'binary');
      return;
    }
    if (c.text.length > limits.maxFileChars) {
      skip(c.path, 'too_large');
      return;
    }
    if (reserved.has(c.path) || seen.has(c.path)) {
      skip(c.path, 'name_clash');
      return;
    }
    if (tree.files.length >= limits.maxFiles || totalChars + c.text.length > limits.maxTotalChars) {
      tree.truncated = true;
      skip(c.path, 'limit');
      return;
    }
    const text = sanitizeText(c.text).text;
    seen.add(c.path);
    totalChars += c.text.length;
    tree.files.push({ path: c.path, text, lines: countLines(text) });
  };

  const list = Array.isArray(inputs) ? inputs : [];
  for (const input of list) {
    try {
      if (input === null || typeof input !== 'object' || typeof input.path !== 'string') {
        skip(input && typeof input === 'object' ? (input as { path?: unknown }).path ?? '' : '', 'unsafe_path');
        continue;
      }
      if (typeof input.zipBase64 === 'string') {
        let entries: ReturnType<typeof readZip>;
        try {
          entries = readZip(Buffer.from(input.zipBase64, 'base64'), {
            maxEntries: limits.maxZipEntries,
            maxUncompressed: limits.maxZipUncompressed,
          });
        } catch {
          skip(input.path, 'bad_zip');
          continue;
        }
        const items = entries.map((e) => ({ path: normalizeSourcePath(e.path), raw: e.path, text: decodeText(e.data) }));
        stripSharedRoot(items);
        for (const it of items) add(it.raw, it.path === null ? null : { path: it.path, text: it.text });
        continue;
      }
      if (typeof input.content !== 'string') {
        skip(input.path, 'binary');
        continue;
      }
      const path = normalizeSourcePath(input.path);
      const text = input.content.slice(0, BINARY_SNIFF_BYTES).includes('\u0000') ? null : input.content;
      add(input.path, path === null ? null : { path, text });
    } catch {
      skip(input && typeof input === 'object' ? (input as { path?: unknown }).path ?? '' : '', 'bad_zip');
    }
  }
  return tree;
}

/** Turns a model- or stack-trace-given path into the form stored paths have. */
function cleanLookupPath(p: string): string {
  let s = p.trim().replace(/\\/g, '/');
  s = s.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/+/, '');
  s = s.replace(/:\d+(?::\d+)?$/, '');
  s = s.replace(/^[A-Za-z]:(?=\/|$)/, '');
  s = s.replace(/^\/+/, '');
  while (s.startsWith('./')) s = s.slice(2);
  return s.split('/').filter((seg) => seg !== '' && seg !== '.').join('/');
}

function segmentSuffix(long: string, short: string): boolean {
  return long === short || long.endsWith('/' + short);
}

/** Lenient lookup: exact path first, else whole-segment suffix matches either way. */
export function resolveSourcePath(tree: SourceTree, p: string): { file: SourceFile } | { file: null; candidates: string[] } {
  if (!tree || !Array.isArray(tree.files) || typeof p !== 'string') return { file: null, candidates: [] };
  const q = cleanLookupPath(p);
  if (q === '') return { file: null, candidates: [] };
  const exact = tree.files.find((f) => f.path === q);
  if (exact) return { file: exact };
  const matches = tree.files.filter((f) => segmentSuffix(f.path, q) || segmentSuffix(q, f.path));
  if (matches.length === 1) return { file: matches[0] };
  return { file: null, candidates: matches.slice(0, 10).map((f) => f.path) };
}

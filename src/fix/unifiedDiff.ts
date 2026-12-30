// Creates and strictly applies git-style unified diffs for in-memory text files. Pure: no I/O, never throws.
import type { TextFile } from './applyEdits.ts';
import { normalizeSourcePath } from '../tools/sourceFiles.ts';

/** Unchanged lines shown around each change. */
export const DIFF_CONTEXT = 3;

export interface ApplyPatchResult {
  /** Only the files the patch changed, with their new content. */
  files: TextFile[];
  /** Paths of the changed files, in patch order. */
  changed: string[];
  /** One plain message per file or hunk that could not be applied. */
  errors: string[];
}

const NO_NEWLINE = '\\ No newline at end of file';
/** Above this many LCS cells the middle of a file is shown as one removal plus one insertion (still a valid diff). */
const LCS_CELLS_MAX = 4_000_000;

type Op = { kind: ' ' | '-' | '+'; line: string };

/** Splits text into lines that keep their own ending ('\n' or '\r\n'); the last line may have none. */
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** Line diff: common prefix and suffix are trimmed, then an LCS table is built over the middle. */
function diffLines(a: string[], b: string[]): Op[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  const ops: Op[] = a.slice(0, pre).map((line): Op => ({ kind: ' ', line }));
  const n = am.length;
  const m = bm.length;
  if ((n + 1) * (m + 1) > LCS_CELLS_MAX) {
    for (const line of am) ops.push({ kind: '-', line });
    for (const line of bm) ops.push({ kind: '+', line });
  } else {
    // lcs[i * (m + 1) + j] = LCS length of am[i..] and bm[j..].
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * w + j] = am[i] === bm[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && am[i] === bm[j]) {
        ops.push({ kind: ' ', line: am[i] });
        i++;
        j++;
      } else if (i < n && (j === m || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) {
        // On a tie the removal comes first, so removals go before insertions at the same spot.
        ops.push({ kind: '-', line: am[i] });
        i++;
      } else {
        ops.push({ kind: '+', line: bm[j] });
        j++;
      }
    }
  }
  for (const line of a.slice(a.length - suf)) ops.push({ kind: ' ', line });
  return ops;
}

function range(start: number, count: number): string {
  if (count === 0) return `${start},0`;
  return count === 1 ? `${start + 1}` : `${start + 1},${count}`;
}

function fileDiff(path: string, before: string, after: string, context: number): string {
  const ops = diffLines(splitLines(before), splitLines(after));
  // Runs of changed ops as [start, end) indexes into ops.
  const runs: [number, number][] = [];
  ops.forEach((op, i) => {
    if (op.kind === ' ') return;
    const last = runs.at(-1);
    if (last && last[1] === i) last[1] = i + 1;
    else runs.push([i, i + 1]);
  });
  if (runs.length === 0) return '';
  // Merge runs whose unchanged gap is at most 2 * context lines.
  const groups: [number, number][] = [];
  for (const r of runs) {
    const last = groups.at(-1);
    if (last && r[0] - last[1] <= 2 * context) last[1] = r[1];
    else groups.push([r[0], r[1]]);
  }
  let out = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;
  for (const [first, last] of groups) {
    const start = Math.max(0, first - context);
    const end = Math.min(ops.length, last + context);
    let oldBefore = 0;
    let newBefore = 0;
    for (let i = 0; i < start; i++) {
      if (ops[i].kind !== '+') oldBefore++;
      if (ops[i].kind !== '-') newBefore++;
    }
    let oldCount = 0;
    let newCount = 0;
    let body = '';
    for (let i = start; i < end; i++) {
      const op = ops[i];
      if (op.kind !== '+') oldCount++;
      if (op.kind !== '-') newCount++;
      body += op.kind + op.line;
      if (!op.line.endsWith('\n')) body += `\n${NO_NEWLINE}\n`;
    }
    out += `@@ -${range(oldBefore, oldCount)} +${range(newBefore, newCount)} @@\n${body}`;
  }
  return out;
}

/**
 * Unified diff from before to after: one section per path in after whose content differs from the same
 * path in before, in after order. '' means nothing changed. A path missing from before counts as empty.
 */
export function createUnifiedDiff(before: TextFile[], after: TextFile[], context = DIFF_CONTEXT): string {
  const ctx = Number.isInteger(context) && context >= 0 ? context : DIFF_CONTEXT;
  const old = new Map<string, string>();
  for (const f of Array.isArray(before) ? before : []) {
    if (f && typeof f.path === 'string' && typeof f.content === 'string') old.set(f.path, f.content);
  }
  let out = '';
  for (const f of Array.isArray(after) ? after : []) {
    if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') continue;
    const prev = old.get(f.path) ?? '';
    if (prev !== f.content) out += fileDiff(f.path, prev, f.content, ctx);
  }
  return out;
}

interface Hunk {
  oldStart: number;
  oldCount: number;
  lines: Op[];
}

interface FileSection {
  path: string;
  hunks: Hunk[];
  error: string | null;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function stripEnding(line: string): string {
  return line.replace(/\r?\n$/, '');
}

/** Parses the patch into file sections; a malformed section carries an error instead of hunks. */
function parsePatch(patch: string): FileSection[] {
  const lines = splitLines(patch);
  const sections: FileSection[] = [];
  let cur: FileSection | null = null;
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const line = stripEnding(raw);
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      cur = { path: m ? m[2] : '', hunks: [], error: m ? null : `Could not read the file name in "${line}".` };
      sections.push(cur);
      i++;
      continue;
    }
    if (line.startsWith('--- ') && (!cur || cur.hunks.length > 0)) {
      // A plain diff without a "diff --git" line.
      cur = { path: '', hunks: [], error: null };
      sections.push(cur);
    }
    if (line.startsWith('--- ')) {
      i++;
      continue;
    }
    if (line.startsWith('+++ ')) {
      if (cur) {
        const name = line.slice(4);
        if (name.startsWith('b/')) cur.path = name.slice(2);
        else if (cur.path === '') cur.error = `Could not read the file name in "${line}".`;
      }
      i++;
      continue;
    }
    const h = HUNK_HEADER.exec(line);
    if (h && cur) {
      const hunk: Hunk = { oldStart: Number(h[1]), oldCount: h[2] === undefined ? 1 : Number(h[2]), lines: [] };
      let oldLeft = hunk.oldCount;
      let newLeft = h[4] === undefined ? 1 : Number(h[4]);
      i++;
      while (i < lines.length && (oldLeft > 0 || newLeft > 0 || lines[i].startsWith('\\'))) {
        const body = lines[i];
        const kind = body === '\n' || body === '\r\n' ? ' ' : body[0];
        if (kind === '\\') {
          const prev = hunk.lines.at(-1);
          if (prev && prev.line.endsWith('\n')) prev.line = prev.line.slice(0, -1);
        } else if (kind === ' ' || kind === '-' || kind === '+') {
          const text = body === '\n' || body === '\r\n' ? body : body.slice(1);
          hunk.lines.push({ kind, line: text });
          if (kind !== '+') oldLeft--;
          if (kind !== '-') newLeft--;
          if (oldLeft < 0 || newLeft < 0) break;
        } else {
          break;
        }
        i++;
      }
      if (oldLeft !== 0 || newLeft !== 0) {
        if (!cur.error) cur.error = `the hunk "${line}" does not have the line counts its header states.`;
      } else {
        cur.hunks.push(hunk);
      }
      continue;
    }
    // Other git header lines (index, mode, similarity) are ignored.
    i++;
  }
  return sections;
}

/** Applies a unified diff strictly: context and removed lines must match exactly at the stated line (no fuzz, no offset). */
export function applyUnifiedDiff(files: TextFile[], patch: string): ApplyPatchResult {
  const errors: string[] = [];
  const out: TextFile[] = [];
  if (typeof patch !== 'string' || patch === '') return { files: [], changed: [], errors: ['The patch is empty.'] };
  const list: TextFile[] = Array.isArray(files)
    ? files.filter((f): f is TextFile => f !== null && typeof f === 'object' && typeof f.path === 'string' && typeof f.content === 'string')
    : [];
  const sections = parsePatch(patch);
  if (sections.length === 0) errors.push('The patch holds no file changes.');
  for (const s of sections) {
    const label = s.path === '' ? 'A file in the patch' : s.path;
    if (s.error) {
      errors.push(`${label}: ${s.error}`);
      continue;
    }
    if (s.hunks.length === 0) {
      errors.push(`${label}: the patch holds no changes for this file.`);
      continue;
    }
    const want = normalizeSourcePath(s.path);
    const file = want === null ? undefined : list.find((f) => normalizeSourcePath(f.path) === want);
    if (!file) {
      errors.push(`${label} is not in the files.`);
      continue;
    }
    const old = splitLines(file.content);
    const result: string[] = [];
    let cursor = 0;
    let failed = '';
    for (let k = 0; k < s.hunks.length && failed === ''; k++) {
      const h = s.hunks[k];
      const at = h.oldCount === 0 ? h.oldStart : h.oldStart - 1;
      if (at < cursor || at > old.length) {
        failed = `${label}: hunk ${k + 1} starts at line ${h.oldStart}, which is out of order or past the end of the file.`;
        break;
      }
      result.push(...old.slice(cursor, at));
      let pos = at;
      for (const op of h.lines) {
        if (op.kind === '+') {
          result.push(op.line);
          continue;
        }
        if (old[pos] !== op.line) {
          failed = `${label}: hunk ${k + 1} does not match the file at line ${pos + 1}.`;
          break;
        }
        if (op.kind === ' ') result.push(op.line);
        pos++;
      }
      cursor = pos;
    }
    if (failed !== '') {
      errors.push(failed);
      continue;
    }
    result.push(...old.slice(cursor));
    const content = result.join('');
    if (content !== file.content) out.push({ path: file.path, content });
  }
  return { files: out, changed: out.map((f) => f.path), errors };
}

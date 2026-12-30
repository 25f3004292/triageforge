// Local fix step for `npm run triage -- --repo <path> --test "<cmd>"`: applies a proposed fix's
// edits to a COPY of the repo, re-runs the user's tests there, and keeps that copy as
// <repo>-fixed only when they pass. The user's repo itself is never written to.
import { randomBytes } from 'node:crypto';
import { cp, lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runUserTests } from '../localTests.ts';
import type { TestRunResult } from '../localTests.ts';
import type { Diagnosis, FixEdit } from '../schema/schemas.ts';
import { normalizeSourcePath } from '../tools/sourceFiles.ts';
import { applyEditsToFiles } from './applyEdits.ts';
import type { TextFile } from './applyEdits.ts';

/** At most this many ranked fixes (with edits) are tried, best rank first. */
export const MAX_FIX_ATTEMPTS = 3;

export type LocalFixStatus = 'fixed' | 'not-fixed' | 'no-edits';

export interface LocalFixAttempt {
  rank: number;
  title: string;
  /** Paths of the files the edits changed in the copy. */
  applied: string[];
  /** One message per edit that could not be applied. */
  errors: string[];
  testsPassed: boolean;
  /** Exit code of the re-run (null when the tests were not run or could not be started). */
  exitCode: number | null;
  timedOut: boolean;
}

export interface LocalFixOutcome {
  status: LocalFixStatus;
  /** The fixed copy (only when status is 'fixed'). */
  outputDir: string | null;
  attempts: LocalFixAttempt[];
}

export interface LocalFixOptions {
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  note?: (t: string) => void;
  /**
   * Called once per attempt: after the re-run with its result, or with run: null when no edit
   * could be applied (the tests were not re-run). startedAt is when the attempt began.
   */
  onRun?: (r: { rank: number; title: string; applied: string[]; errors: string[]; startedAt: number; run: TestRunResult | null }) => void;
}

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 } as const;
const RENAME_BACKOFF_MS = [100, 200, 400, 800, 1600];

async function pathExists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

/** Absolute, without trailing separators, so '<repo>-fixed' is a sibling, not a child. */
function cleanRepo(repo: string): string {
  return resolve(repo);
}

/** `<repo>-fixed`, or `<repo>-fixed-2`, `-fixed-3`, ... when that already exists. */
export async function fixedCopyPath(repo: string, exists: (p: string) => Promise<boolean> = pathExists): Promise<string> {
  const base = cleanRepo(repo) + '-fixed';
  if (!(await exists(base))) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!(await exists(candidate))) return candidate;
  }
}

/** Copies the repo (without any .git folder; symlinks are copied as links, not followed). */
async function copyRepo(repo: string, dest: string): Promise<void> {
  await cp(repo, dest, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src: string) => {
      const rel = relative(repo, src);
      return !rel.split(/[\\/]/).includes('.git');
    },
  });
}

/** Moves the passing copy to dest: rename, retried on Windows file locks, then copy + remove. */
async function moveDir(from: string, dest: string): Promise<void> {
  let lastError: unknown;
  for (let i = 0; i <= RENAME_BACKOFF_MS.length; i++) {
    try {
      await rename(from, dest);
      return;
    } catch (e) {
      lastError = e;
      if (i < RENAME_BACKOFF_MS.length) await sleep(RENAME_BACKOFF_MS[i]);
    }
  }
  try {
    await cp(from, dest, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  } catch (e) {
    await rm(dest, RM_OPTS).catch(() => {});
    throw e instanceof Error ? e : lastError;
  }
  await rm(from, RM_OPTS).catch(() => {});
}

/**
 * The text of each file the edits name, read from the copy. A file that is missing, not a
 * regular file, a symlink, or whose folder resolves outside the copy is left out, so
 * applyEditsToFiles reports it as not in the project.
 */
async function readEditedFiles(tmp: string, edits: FixEdit[]): Promise<TextFile[]> {
  const realTmp = await realpath(tmp);
  const files: TextFile[] = [];
  const seen = new Set<string>();
  for (const edit of edits) {
    const rel = normalizeSourcePath(typeof edit?.file === 'string' ? edit.file : '');
    if (rel === null || seen.has(rel)) continue;
    seen.add(rel);
    const abs = join(tmp, ...rel.split('/'));
    try {
      const info = await lstat(abs);
      if (!info.isFile() || info.isSymbolicLink()) continue;
      if (!isInside(realTmp, await realpath(dirname(abs)))) continue;
      files.push({ path: rel, content: await readFile(abs, 'utf8') });
    } catch {
      // Missing or unreadable: left out.
    }
  }
  return files;
}

function candidates(diagnosis: Diagnosis[]): Diagnosis[] {
  return (Array.isArray(diagnosis) ? diagnosis : [])
    .filter((d) => d && d.fix && Array.isArray(d.fix.edits) && d.fix.edits.length > 0)
    .slice()
    .sort((a, b) => a.rank - b.rank)
    .slice(0, MAX_FIX_ATTEMPTS);
}

/**
 * Tries the ranked fixes that carry edits, best first, each on a fresh copy of the repo.
 * The first one after which `command` passes is kept as `fixedCopyPath(repo)`; every other
 * copy is removed.
 */
export async function tryLocalFix(
  repo: string,
  command: string,
  diagnosis: Diagnosis[],
  opts: LocalFixOptions = {},
): Promise<LocalFixOutcome> {
  const list = candidates(diagnosis);
  if (list.length === 0) return { status: 'no-edits', outputDir: null, attempts: [] };
  const root = cleanRepo(repo);
  const note = opts.note ?? (() => {});
  const onRun = opts.onRun ?? (() => {});
  const attempts: LocalFixAttempt[] = [];

  for (const d of list) {
    const fix = d.fix!;
    const edits = fix.edits!;
    const attempt: LocalFixAttempt = { rank: d.rank, title: fix.title, applied: [], errors: [], testsPassed: false, exitCode: null, timedOut: false };
    attempts.push(attempt);
    const tmp = join(dirname(root), `${basename(root)}.triageforge-tmp-${randomBytes(4).toString('hex')}`);
    let kept = false;
    const startedAt = Date.now();
    const report = (run: TestRunResult | null): void =>
      onRun({ rank: d.rank, title: fix.title, applied: attempt.applied.slice(), errors: attempt.errors.slice(), startedAt, run });
    try {
      await copyRepo(root, tmp);
      const result = applyEditsToFiles(await readEditedFiles(tmp, edits), edits);
      attempt.errors = result.errors.slice();
      for (const f of result.files) {
        await writeFile(join(tmp, ...f.path.split('/')), f.content, 'utf8');
      }
      attempt.applied = result.changed.slice();
      if (attempt.applied.length === 0) {
        note(`Trying fix #${d.rank} "${fix.title}": no edit could be applied (${attempt.errors.join(' ')}); tests not re-run.`);
        report(null);
        continue;
      }
      note(`Trying fix #${d.rank} "${fix.title}": edited ${attempt.applied.join(', ')}; re-running tests…`);
      const run = await runUserTests(tmp, command, { timeoutMs: opts.timeoutMs, env: opts.env });
      report(run);
      attempt.exitCode = run.exitCode;
      attempt.timedOut = run.timedOut;
      attempt.testsPassed = run.exitCode === 0 && !run.timedOut;
      if (!attempt.testsPassed) continue;
      const dest = await fixedCopyPath(root);
      await moveDir(tmp, dest);
      kept = true;
      return { status: 'fixed', outputDir: dest, attempts };
    } finally {
      if (!kept) await rm(tmp, RM_OPTS).catch(() => {});
    }
  }
  return { status: 'not-fixed', outputDir: null, attempts };
}

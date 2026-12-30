// Release check: takes a clean copy of the repo (git-tracked and untracked-but-not-ignored files),
// runs `npm run build`, the whole `npm test` suite, then `npm start` and `node dist/serve.js`, and
// checks that GET /health answers 200 with status 'ok' (setup mode: the Gemini keys are removed).
// Run it on its own: node --test test/release-check.test.ts
// Inside the inner `npm test` it is skipped (TRIAGEFORGE_RELEASE_CHECK_INNER=1), so it never recurses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const SKIP_PREFIXES = ['node_modules/', 'dist/', 'reports/'];
const LISTEN_RE = /TriageForge listening on (http:\/\/127\.0\.0\.1:(\d+))/;
const TAIL = 4000;
const BUILD_TIMEOUT_MS = 5 * 60_000;
const TEST_TIMEOUT_MS = 10 * 60_000;

if (process.env.TRIAGEFORGE_RELEASE_CHECK_INNER === '1') {
  test('release check', { skip: 'inner run' }, () => {});
} else {
  const children = new Set<ChildProcess>();

  /** Env for every child: no Gemini key (setup mode), the recursion guard, and not a subtest of this runner. */
  function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
    delete env.TRIAGEFORGE_GEMINI_API_KEY;
    delete env.GEMINI_API_KEY;
    delete env.NODE_TEST_CONTEXT;
    env.TRIAGEFORGE_RELEASE_CHECK_INNER = '1';
    return env;
  }

  function tail(text: string): string {
    return text.length > TAIL ? '...' + text.slice(-TAIL) : text;
  }

  /** Repo-relative '/'-separated paths of the files to copy. */
  function listFiles(): string[] {
    let rels: string[];
    try {
      const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      rels = out.split('\0').filter((p) => p.length > 0);
    } catch {
      rels = [];
      const walk = (dir: string, rel: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const r = rel ? `${rel}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            if (entry.name === '.git' || entry.name === 'node_modules') continue;
            if (!rel && (entry.name === 'dist' || entry.name === 'reports')) continue;
            walk(path.join(dir, entry.name), r);
          } else if (entry.isFile()) {
            rels.push(r);
          }
        }
      };
      walk(repoRoot, '');
    }
    return rels.filter((r) => !SKIP_PREFIXES.some((p) => r.startsWith(p)) && !r.split('/').includes('.git'));
  }

  /** Copies the listed files byte for byte (BOMs and line endings kept). Files deleted from the work tree are skipped. */
  async function cleanCopy(dest: string): Promise<number> {
    let n = 0;
    for (const rel of listFiles()) {
      const src = path.join(repoRoot, rel);
      const stat = await fs.lstat(src).catch(() => null);
      if (!stat || !stat.isFile()) continue;
      const to = path.join(dest, rel);
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.copyFile(src, to);
      n++;
    }
    return n;
  }

  function spawnTracked(cmd: string, args: string[], opts: SpawnOptions): ChildProcess {
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    child.once('exit', () => children.delete(child));
    child.once('error', () => children.delete(child));
    return child;
  }

  function spawnNpm(args: string[], opts: SpawnOptions): ChildProcess {
    return isWin ? spawnTracked('npm', args, { ...opts, shell: true }) : spawnTracked('npm', args, opts);
  }

  function collect(child: ChildProcess): { text: () => string } {
    let out = '';
    const add = (d: Buffer | string): void => {
      out += d.toString();
      if (out.length > 512 * 1024) out = out.slice(-256 * 1024);
    };
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    return { text: () => out };
  }

  /**
   * Runs npm to completion; fails with the output tail on a nonzero exit. Returns stdout+stderr.
   * After timeoutMs the whole process tree is stopped and it fails naming the step and the output tail.
   */
  async function runNpm(
    args: string[],
    opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
  ): Promise<string> {
    const stepName = `npm ${args.join(' ')}`;
    // detached on POSIX so stopTree can signal the whole process group.
    const child = spawnNpm(args, { cwd: opts.cwd, env: opts.env, detached: !isWin });
    const output = collect(child);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await new Promise<{ code: number | null } | { timedOut: true }>((resolve, reject) => {
      timer = setTimeout(() => resolve({ timedOut: true }), opts.timeoutMs);
      child.once('error', reject);
      child.once('close', (c) => resolve({ code: c }));
    }).finally(() => clearTimeout(timer));
    if ('timedOut' in result) {
      await stopTree(child);
      throw new Error(
        `${stepName} timed out after ${Math.round(opts.timeoutMs / 1000)} s and was stopped. Output (tail):\n${tail(output.text())}`,
      );
    }
    assert.equal(result.code, 0, `${stepName} exited with ${result.code}. Output (tail):\n${tail(output.text())}`);
    return output.text();
  }

  function waitExit(child: ChildProcess, ms: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Stops the child and everything it started. */
  async function stopTree(child: ChildProcess): Promise<void> {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      try {
        if (isWin) {
          execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
          process.kill(-child.pid, 'SIGTERM');
        }
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }
    }
    await waitExit(child, 10_000);
    if (child.exitCode === null && child.signalCode === null && !isWin && child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
      await waitExit(child, 5_000);
    }
    children.delete(child);
  }

  /** Starts a server, waits up to 30 s for the listening line, checks /health, then stops it. */
  async function checkServer(label: string, start: (opts: SpawnOptions) => ChildProcess, cwd: string): Promise<void> {
    const child = start({ cwd, env: childEnv({ PORT: '0', HOST: '127.0.0.1' }), detached: !isWin });
    const output = collect(child);
    try {
      const base = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`${label}: no listening line within 30 s. Output (tail):\n${tail(output.text())}`)),
          30_000,
        );
        const onData = (): void => {
          const m = LISTEN_RE.exec(output.text());
          if (m && Number(m[2]) > 0) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        };
        child.stdout?.on('data', onData);
        child.stderr?.on('data', onData);
        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`${label}: exited early with code ${code}. Output (tail):\n${tail(output.text())}`));
        });
      });
      const res = await fetch(base + '/health');
      const serverTail = (): string => `\nServer output (tail):\n${tail(output.text())}`;
      assert.equal(res.status, 200, `${label}: /health status${serverTail()}`);
      const json = (await res.json()) as { status?: unknown; mode?: unknown };
      assert.equal(json.status, 'ok', `${label}: /health status field${serverTail()}`);
      assert.equal(json.mode, 'setup', `${label}: /health mode (no Gemini key is passed)${serverTail()}`);
    } finally {
      await stopTree(child);
    }
  }

  async function removeTemp(tmp: string): Promise<void> {
    // Remove the node_modules link first so nothing can follow it into the repo's node_modules.
    const link = path.join(tmp, 'node_modules');
    const st = await fs.lstat(link).catch(() => null);
    if (st) {
      await fs.unlink(link).catch(() => fs.rmdir(link).catch(() => {}));
    }
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }

  test('release check: clean copy -> build -> npm test -> npm start -> /health', { timeout: 20 * 60_000 }, async (t) => {
    const repoModules = path.join(repoRoot, 'node_modules');
    assert.ok(existsSync(repoModules), `${repoModules} is missing: run npm install first`);

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'triageforge-release-'));
    let ok = true;
    const step = async (name: string, fn: () => Promise<void>): Promise<void> => {
      await t.test(name, { skip: ok ? false : 'an earlier step failed' }, async () => {
        ok = false;
        await fn();
        ok = true;
      });
    };
    try {
      const copied = await cleanCopy(tmp);
      assert.ok(copied > 0, 'no files were copied');
      assert.ok(existsSync(path.join(tmp, 'package.json')), 'package.json was not copied');
      await fs.symlink(repoModules, path.join(tmp, 'node_modules'), isWin ? 'junction' : 'dir');

      await step('npm run build exits 0 and writes dist/serve.js', async () => {
        await runNpm(['run', 'build'], { cwd: tmp, env: childEnv(), timeoutMs: BUILD_TIMEOUT_MS });
        assert.ok(existsSync(path.join(tmp, 'dist', 'serve.js')), 'dist/serve.js was not built');
      });

      await step('npm test exits 0 with no failures', async () => {
        const out = await runNpm(['test'], { cwd: tmp, env: childEnv(), timeoutMs: TEST_TIMEOUT_MS });
        // TAP prints "# fail N", spec prints "ℹ fail N". If neither summary is found, the exit code decides.
        const summary = /^\s*(?:#|ℹ)\s*fail\s+(\d+)\s*$/m.exec(out);
        if (summary) assert.equal(Number(summary[1]), 0, `npm test reported failures. Output (tail):\n${tail(out)}`);
      });

      await step('npm start answers /health 200 with status ok', async () => {
        await checkServer('npm start', (opts) => spawnNpm(['start'], opts), tmp);
      });

      await step('node dist/serve.js (Docker entry) answers /health 200 with status ok', async () => {
        await checkServer('node dist/serve.js', (opts) => spawnTracked(process.execPath, ['dist/serve.js'], opts), tmp);
      });
    } finally {
      for (const child of [...children]) await stopTree(child);
      await removeTemp(tmp);
    }
  });
}

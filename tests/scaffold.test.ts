// Scaffold checks: no env vars means setup mode (no provider at all), and the
// `npm start` entry (node src/serve.ts) launches a server that answers /health.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';
import { selectProvider } from '../src/models/select.ts';
import { FakeProvider } from './support/fakeProvider.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('no env vars -> setup mode with no provider; the test fake provider stays offline', async () => {
  const cfg = loadConfig({});
  assert.equal(cfg.geminiApiKey, undefined);

  const noNetwork = async (): Promise<never> => {
    throw new Error('network access is not allowed in tests');
  };
  const selection = selectProvider(cfg, { fetch: noNetwork });
  assert.equal(selection.mode, 'setup');
  assert.equal(selection.provider, null);

  const res = await new FakeProvider({ router: '{"ok":true}' }).complete({
    agent: 'router',
    system: 's',
    messages: [{ role: 'user', content: 'x' }],
  });
  assert.equal(res.text, '{"ok":true}');
  assert.equal(res.provider, 'fake');
});

async function freePort(): Promise<number> {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

test('npm start entry launches the server', async () => {
  const port = await freePort();
  // Explicit env: only what the OS needs to start node, so no real key can leak in.
  const env: Record<string, string | undefined> = { PORT: String(port), HOST: '127.0.0.1' };
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE']) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }

  const child = spawn(process.execPath, ['src/serve.ts'], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d: string) => { stderr += d; });

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`server did not print 'listening' within 10s. stdout: ${stdout} stderr: ${stderr}`)),
        10_000,
      );
      child.stdout.on('data', (d: string) => {
        stdout += d;
        if (stdout.includes('listening')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`server exited early with code ${code}. stderr: ${stderr}`));
      });
    });

    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    await res.body?.cancel();
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await exited;
    }
  }
});

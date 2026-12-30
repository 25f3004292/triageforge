// Setup mode: without a Gemini key the server opens the page and the samples,
// explains how to set a key, and answers POST /api/triage with 503 (nothing runs).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/server.ts';
import { SETUP_MESSAGE } from '../src/models/geminiTriageModel.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BODY = JSON.stringify({ files: [{ name: 'app.log', content: '2026-12-22T10:00:00Z ERROR [app] boom\n' }] });

function postTriage(base: string, body = BODY): Promise<Response> {
  return fetch(base + '/api/triage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
}

test('SETUP_MESSAGE says how to get and set a key', () => {
  assert.match(SETUP_MESSAGE, /GEMINI_API_KEY/);
  assert.match(SETUP_MESSAGE, /TRIAGEFORGE_GEMINI_API_KEY/);
  assert.match(SETUP_MESSAGE, /https:\/\/aistudio\.google\.com\/apikey/);
  assert.match(SETUP_MESSAGE, /\$env:GEMINI_API_KEY='your-key'; npm start/);
  assert.match(SETUP_MESSAGE, /GEMINI_API_KEY=your-key npm start/);
});

describe('createServer() without a model', () => {
  test('/health and /api report setup mode; the page and samples work; triage gives 503', async () => {
    const srv = createServer();
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const health = await (await fetch(base + '/health')).json();
      assert.equal(health.status, 'ok');
      assert.equal(health.mode, 'setup');
      assert.equal(health.model, null);
      assert.equal(health.setup, SETUP_MESSAGE);
      assert.match(health.setup, /GEMINI_API_KEY/);

      const api = await (await fetch(base + '/api')).json();
      assert.equal(api.mode, 'setup');
      assert.equal(api.model, null);
      assert.equal(api.setup, SETUP_MESSAGE);

      const page = await fetch(base + '/');
      assert.equal(page.status, 200);
      assert.match(await page.text(), /data-testid="setup-panel"/);
      for (const p of ['/app.js', '/render.js', '/styles.css']) {
        const r = await fetch(base + p);
        assert.equal(r.status, 200, p);
        await r.body?.cancel();
      }
      const samples = await fetch(base + '/api/samples');
      assert.equal(samples.status, 200);
      assert.ok((await samples.json()).length > 0);

      const res = await postTriage(base);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { error: SETUP_MESSAGE, setup: true });
      // Even with the fault switch or a bad body nothing runs: still 503.
      assert.equal((await postTriage(base, JSON.stringify({ files: [], faults: true }))).status, 503);
      assert.equal((await postTriage(base, '{not json')).status, 503);
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

test('node src/serve.ts without a key logs the setup message and answers triage with 503', async () => {
  const env: Record<string, string | undefined> = { ...process.env, PORT: '0', HOST: '127.0.0.1' };
  delete env.TRIAGEFORGE_GEMINI_API_KEY;
  delete env.GEMINI_API_KEY;
  const child = spawn(process.execPath, ['src/serve.ts'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d: string) => {
    stderr += d;
  });
  try {
    const base = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no setup message within 15 s. stdout: ${stdout} stderr: ${stderr}`)), 15_000);
      child.stdout.on('data', (d: string) => {
        stdout += d;
        const m = /listening on (http:\/\/127\.0\.0\.1:(\d+))/.exec(stdout);
        if (m && Number(m[2]) > 0 && stdout.includes(SETUP_MESSAGE)) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`server exited early with code ${code}. stderr: ${stderr}`));
      });
    });
    assert.match(stdout, /setup mode/);

    const health = await (await fetch(base + '/health')).json();
    assert.equal(health.mode, 'setup');
    const res = await postTriage(base);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.setup, true);
    assert.match(body.error, /GEMINI_API_KEY/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited;
    }
  }
});

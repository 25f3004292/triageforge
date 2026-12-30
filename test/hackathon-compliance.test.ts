// Checks each HACKATHON.md requirement against the repository, so a gap in the entry fails the test suite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const ROOT_DOCS = ['README.md', 'SUBMISSION.md', 'VIDEO.md', 'DEPLOY.md', 'NEEDS-YOU.md', 'HACKATHON.md'];
const TEXT_EXT = /\.(ts|js|mjs|cjs|json|html|css|md|txt)$/i;

function read(name: string): string {
  const path = join(repoRoot, name);
  assert.ok(existsSync(path), `${name} must exist at the repo root`);
  return readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
}

function filesUnder(dir: string): string[] {
  const abs = join(repoRoot, dir);
  if (!existsSync(abs)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(abs)) {
    const full = join(abs, entry);
    if (statSync(full).isDirectory()) out.push(...filesUnder(relative(repoRoot, full)));
    else if (TEXT_EXT.test(entry)) out.push(relative(repoRoot, full).replace(/\\/g, '/'));
  }
  return out;
}

function headings(text: string): string[] {
  return text.split('\n').filter((l) => /^#{1,6}\s/.test(l));
}

function section(text: string, heading: RegExp): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^#{1,6}\s/.test(l) && heading.test(l));
  if (start < 0) return '';
  const level = /^#+/.exec(lines[start])![0].length;
  const end = lines.findIndex((l, i) => i > start && new RegExp(`^#{1,${level}}\\s`).test(l));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

function testScript(): string {
  const pkg = JSON.parse(read('package.json')) as { scripts?: Record<string, string> };
  return pkg.scripts?.test ?? '';
}

test('required files: README, SUBMISSION, VIDEO, DEPLOY, NEEDS-YOU, HACKATHON, Dockerfile, render.yaml, package.json', () => {
  const required = [...ROOT_DOCS, 'Dockerfile', 'render.yaml', 'package.json'];
  const missing = required.filter((f) => !existsSync(join(repoRoot, f)));
  assert.deepEqual(missing, [], `missing at the repo root: ${missing.join(', ')}`);
});

test('one-command start: npm start with a Gemini key from TRIAGEFORGE_GEMINI_API_KEY or GEMINI_API_KEY', () => {
  const pkg = JSON.parse(read('package.json')) as { scripts?: Record<string, string> };
  assert.ok(pkg.scripts?.start, 'package.json needs a "start" script');
  const readme = read('README.md');
  assert.match(readme, /\bnpm start\b/, 'README.md must name `npm start`');
  assert.match(readme, /TRIAGEFORGE_GEMINI_API_KEY/, 'README.md must name TRIAGEFORGE_GEMINI_API_KEY');
  assert.match(readme, /(^|[^A-Z_])GEMINI_API_KEY/m, 'README.md must name GEMINI_API_KEY');
});

test('real Gemini, nothing scripted: guard tests run, no stand-in model in src/, current Gemini model names only', () => {
  assert.ok(existsSync(join(repoRoot, 'tests/noScripted.test.ts')), 'tests/noScripted.test.ts must exist');
  assert.ok(existsSync(join(repoRoot, 'test/docs-consistency.test.ts')), 'test/docs-consistency.test.ts must exist');
  const script = testScript();
  // Patterns instead of a list, so that a new test file can never be left out.
  for (const dir of ['tests', 'test']) assert.ok(script.includes(`"${dir}/*.test.ts"`), `package.json test script must run every file in ${dir}/`);

  for (const f of ['src/agents/scriptedRules.ts', 'src/agents/scriptedTriageModel.ts', 'src/models/scripted.ts']) {
    assert.ok(!existsSync(join(repoRoot, f)), `${f} must not exist (every answer comes from Gemini)`);
  }

  const src = filesUnder('src').map((f) => read(f)).join('\n');
  assert.match(src, /TRIAGEFORGE_GEMINI_API_KEY/, 'src/ must read TRIAGEFORGE_GEMINI_API_KEY');
  assert.match(src, /(^|[^A-Z_])GEMINI_API_KEY/m, 'src/ must read GEMINI_API_KEY');
  assert.match(src, /gemini-3\.8-flash/, 'src/ must use the default model gemini-3.8-flash');
  assert.match(src, /gemini-3\.5-flash-lite/, 'src/ must use the second-choice model gemini-3.5-flash-lite');

  const scanned = [...filesUnder('src'), ...filesUnder('public'), ...ROOT_DOCS];
  const retired = scanned.filter((f) => /gemini-2\.5/i.test(read(f)));
  assert.deepEqual(retired, [], `retired model gemini-2.5 named in: ${retired.join(', ')}`);
});

test('multi-agent system: README names the five agents, tools, state/memory and the replayable trace', () => {
  const readme = read('README.md');
  const needed: Array<[string, RegExp]> = [
    ['router agent', /\brouter\b/i],
    ['log analyst agent', /\blog[ _]analyst\b/i],
    ['root-cause agent', /\broot[ _-]cause\b/i],
    ['fix-proposer agent', /\bfix[ _-]proposer\b/i],
    ['verifier agent', /\bverifier\b/i],
    ['tool grep_logs', /`grep_logs`/],
    ['tool correlate_timeline', /`correlate_timeline`/],
    ['tool check_config_diff', /`check_config_diff`/],
    ['tools module src/tools/agentTools.ts', /src\/tools\/agentTools\.ts/],
    ['memory store src/memory/store.ts (MemoryStore)', /MemoryStore \(src\/memory\/store\.ts\)|`src\/memory\/store\.ts`/],
    ['replayable trace', /replayable trace/i],
  ];
  const missing = needed.filter(([, re]) => !re.test(readme)).map(([n]) => n);
  assert.deepEqual(missing, [], `README.md does not name: ${missing.join(', ')}`);
});

test('architecture docs: modular code/docs showing models, tools, APIs and state', () => {
  const h = headings(read('README.md'));
  assert.ok(h.some((l) => /architecture/i.test(l)), 'README.md needs an "Architecture" heading');
  assert.ok(h.some((l) => /model and tool integrations/i.test(l)), 'README.md needs a "Model and tool integrations" heading');
  assert.ok(h.some((l) => /module map/i.test(l)), 'README.md needs a "Module map" heading');
  const missing = ['agents', 'models', 'tools', 'memory', 'orchestrator'].filter(
    (d) => !existsSync(join(repoRoot, 'src', d)) || !statSync(join(repoRoot, 'src', d)).isDirectory(),
  );
  assert.deepEqual(missing, [], `src/ lacks the folders: ${missing.join(', ')}`);
});

test('write-up: system design, model/tool integrations, error and edge-case handling, how to test or run', () => {
  const h = headings(read('README.md'));
  const readmeNeeded: Array<[string, RegExp]> = [
    ['design', /^#{1,6}\s+(\d+\.\s+)?(system design|design|architecture)\b/i],
    ['model/tool integrations', /model and tool integrations/i],
    ['error and edge-case handling', /error and edge-case handling/i],
    ['testing / how to run', /testing|how to (run|test)|quick start/i],
  ];
  const readmeMissing = readmeNeeded.filter(([, re]) => !h.some((l) => re.test(l))).map(([n]) => n);
  assert.deepEqual(readmeMissing, [], `README.md lacks headings for: ${readmeMissing.join(', ')}`);

  const sh = headings(read('SUBMISSION.md'));
  const subNeeded: Array<[string, RegExp]> = [
    ['What it does', /what it does/i],
    ['How we built it', /how we built it/i],
    ['Try it / how to test', /try it|how to test/i],
    ['Links', /\blinks\b/i],
    ['AI assistance', /AI assistance/i],
  ];
  const subMissing = subNeeded.filter(([, re]) => !sh.some((l) => re.test(l))).map(([n]) => n);
  assert.deepEqual(subMissing, [], `SUBMISSION.md lacks sections: ${subMissing.join(', ')}`);
});

test('video script: walkthrough shows end-to-end execution, inputs, tools and real workflow', () => {
  const video = read('VIDEO.md');
  const mustShow = section(video, /must show/i);
  assert.ok(mustShow, 'VIDEO.md needs a "Must show" section');
  const missing = ['end-to-end execution', 'inputs', 'tools', 'real workflow'].filter(
    (w) => !new RegExp(w.replace(/-/g, '[- ]'), 'i').test(mustShow),
  );
  assert.deepEqual(missing, [], `VIDEO.md "Must show" does not name: ${missing.join(', ')}`);
  const script = section(video, /^#{1,6}\s+script\b/i);
  assert.ok(script, 'VIDEO.md needs a "Script" section');
  assert.match(script, /^\|\s*Time\s*\|/im, 'VIDEO.md "Script" needs a table with a Time column');
  assert.match(script, /\d:\d\d\s*-\s*\d:\d\d/, 'VIDEO.md "Script" table needs time ranges such as 0:00-0:15');
});

test('deploy steps: a live or inspectable environment (render.yaml, Dockerfile, DEPLOY.md)', () => {
  const render = read('render.yaml');
  assert.match(render, /-\s*key:\s*GEMINI_API_KEY\s*\n\s*sync:\s*false/, 'render.yaml must declare GEMINI_API_KEY with sync: false');
  assert.match(render, /healthCheckPath:\s*\/health\b/, 'render.yaml must set healthCheckPath: /health');
  assert.match(read('Dockerfile'), /^CMD\s/m, 'Dockerfile needs a CMD');
  const h = headings(read('DEPLOY.md'));
  assert.ok(h.some((l) => /render/i.test(l)), 'DEPLOY.md needs a Render section');
  assert.ok(h.some((l) => /verify/i.test(l)), 'DEPLOY.md needs a "Verify" section');
});

test('honesty and privacy: AI help stated, free-tier notice shown, no literal key in the repo', () => {
  const aiHelped = /AI (coding )?agents\b[^.\n]*\bhelped/i;
  for (const f of ['README.md', 'SUBMISSION.md']) {
    assert.match(read(f), aiHelped, `${f} must say that AI agents helped to build the project`);
  }
  const notice = /may use .* to improve its products/i;
  for (const f of ['README.md', 'SUBMISSION.md', 'public/index.html']) {
    assert.match(read(f), notice, `${f} must carry the free-tier notice (Google may use ... to improve its products)`);
  }
  const scanned = [...filesUnder('src'), ...filesUnder('public'), ...ROOT_DOCS, 'render.yaml', 'Dockerfile'];
  const leaks = scanned.filter((f) => /AIza[0-9A-Za-z_-]{30,}/.test(read(f)));
  assert.deepEqual(leaks, [], `possible literal Gemini key in: ${leaks.join(', ')}`);
});

test('only-the-user items: NEEDS-YOU lists the Gemini key, Render, GitHub repo, video and Devpost submission', () => {
  const lines = read('NEEDS-YOU.md').split('\n').filter((l) => /^\s*[-*]\s/.test(l));
  const needed: Array<[string, (l: string) => boolean]> = [
    ['Gemini API key', (l) => /gemini/i.test(l) && /key/i.test(l)],
    ['Render account/deploy', (l) => /render/i.test(l) && /(account|deploy|blueprint)/i.test(l)],
    ['public GitHub repository', (l) => /github/i.test(l) && /public/i.test(l) && /repositor/i.test(l)],
    ['record and upload the walkthrough video', (l) => /video/i.test(l) && /record/i.test(l) && /upload/i.test(l)],
    [
      'publish on Devpost before 31 Dec 2026 with the live URL and video link in SUBMISSION.md Links',
      (l) => /devpost/i.test(l) && /31 Dec(ember)? 2026/i.test(l) && /SUBMISSION\.md/.test(l) && /links/i.test(l) && /url/i.test(l) && /video/i.test(l),
    ],
  ];
  const missing = needed.filter(([, ok]) => !lines.some(ok)).map(([n]) => n);
  assert.deepEqual(missing, [], `NEEDS-YOU.md has no line for: ${missing.join('; ')}`);
});

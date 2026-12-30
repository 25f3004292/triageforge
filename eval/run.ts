// CLI for `npm run eval`: runs triage() on Google Gemini on every sample in
// data/samples/ (up to TRIAGEFORGE_EVAL_CONCURRENCY at once, default 1; after a 429
// every sample waits before its next agent call), prints the scores and writes
// eval-report.{json,md} to reports/ (or to TRIAGEFORGE_EVAL_REPORT_DIR when set).
// Before writing it compares with the eval-report.json already there (eval/compare.ts)
// and exits 2 when fewer samples are correct than in that previous report.
// Without a Gemini key it prints what is missing and how to set it, and exits 1;
// nothing runs and nothing is written.
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { loadConfig, loadEvalEnv } from '../src/config.ts';
import { MISSING_KEY_MESSAGE, createGeminiTriageModel, liveResilienceTimeoutMs } from '../src/models/geminiTriageModel.ts';
import type { TriageFile } from '../src/orchestrator/orchestrator.ts';
import { EVAL_SETUP_MESSAGE, buildReport, formatTable, pct, runEval, toMarkdown } from './harness.ts';
import { compareReports, formatComparison, parsePreviousReport } from './compare.ts';
import type { EvalSample } from './harness.ts';

// The bundled incidents, and incidents that were written after the prompts and never used to improve them.
// `npm run eval -- --bundled` or `-- --heldout` runs only one of the two sets.
const only = process.argv.includes('--bundled') ? 0 : process.argv.includes('--heldout') ? 1 : null;
const sampleDirs = ['../data/samples/', './heldout/']
  .filter((_, i) => only === null || i === only)
  .map((d) => fileURLToPath(new URL(d, import.meta.url)));
const defaultReportsDir = fileURLToPath(new URL('../reports/', import.meta.url));

function loadSamples(): EvalSample[] {
  return sampleDirs.flatMap(loadDir);
}

function loadDir(samplesDir: string): EvalSample[] {
  return readdirSync(samplesDir)
    .filter((n) => statSync(join(samplesDir, n)).isDirectory())
    .sort()
    .map((id) => {
      const dir = join(samplesDir, id);
      const files: TriageFile[] = readdirSync(dir)
        .sort()
        .filter((n) => n !== 'expected.json')
        .map((name) => ({ name, content: readFileSync(join(dir, name), 'utf8') }));
      return { id, expected: JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')), files };
    });
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.geminiApiKey) {
    console.error(MISSING_KEY_MESSAGE);
    console.error(EVAL_SETUP_MESSAGE);
    process.exitCode = 1;
    return;
  }
  // Optional overrides of the Gemini endpoint (tests point it at a local fake server)
  // and of the report folder (tests use a temp dir).
  const { baseUrl, reportDir, concurrency } = loadEvalEnv();
  const reportsDir = reportDir ? resolve(reportDir) : defaultReportsDir;
  const model = createGeminiTriageModel(config, { baseUrl });
  const samples = loadSamples();
  if (concurrency > 1) console.error(`Running up to ${concurrency} samples at once (TRIAGEFORGE_EVAL_CONCURRENCY).`);
  const scores = await runEval(samples, {
    model,
    options: { resilience: { timeoutMs: liveResilienceTimeoutMs(config) } },
    now: () => performance.now(),
    concurrency,
  });
  const report = buildReport(scores, config.model, new Date().toISOString());

  process.stdout.write(formatTable(report));

  // Compare with the report the last run left in the same folder, then replace it
  // (the new report is always the next baseline, even after a drop).
  const jsonPath = join(reportsDir, 'eval-report.json');
  const mdPath = join(reportsDir, 'eval-report.md');
  let previousText: string | null = null;
  try {
    previousText = readFileSync(jsonPath, 'utf8');
  } catch {
    previousText = null;
  }
  const comparison = compareReports(parsePreviousReport(previousText), report);
  process.stdout.write('\n' + formatComparison(comparison));
  if (comparison.status === 'compared' && comparison.accuracyDropped) {
    console.error(
      `Accuracy dropped from ${pct(comparison.accuracy.previous)} to ${pct(comparison.accuracy.current)} ` +
        `compared with the previous report (${comparison.previousGeneratedAt}).`,
    );
  }

  mkdirSync(reportsDir, { recursive: true });
  writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  writeFileSync(mdPath, toMarkdown(report), 'utf8');
  process.stdout.write(`\nReport written to:\n  ${jsonPath}\n  ${mdPath}\n`);

  // 2: fewer correct samples than the previous comparable report; 1: a sample is incorrect.
  if (comparison.status === 'compared' && comparison.accuracyDropped) process.exitCode = 2;
  else if (scores.some((s) => !s.correct)) process.exitCode = 1;
}

await main();

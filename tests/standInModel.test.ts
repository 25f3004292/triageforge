import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLogBundle } from '../src/tools/logParser.ts';
import type { ParsedBundle } from '../src/tools/logParser.ts';
// Tests for the tests' own stand-in model (tests/support/), which the other suites use in place of Gemini.
import { STAND_IN_MODEL_ID, createStandInModel } from './support/standInModel.ts';
import { scoreCategories, rankCategories, selectService } from './support/standInRules.ts';
import { diffChangedValues } from '../src/tools/logSignals.ts';
import type {
  AgentInput,
  AgentName,
  Attachment,
  EntryView,
  FixProposerInput,
  LogAnalystInput,
  RootCauseInput,
  RouterInput,
} from '../src/agents/types.ts';
import { SCHEMAS } from '../src/schema/schemas.ts';
import { validate } from '../src/schema/validate.ts';
import type { FixProposalOutput, LogAnalystOutput, RootCauseOutput, RouterOutput } from '../src/schema/schemas.ts';

// ---- Input builders that follow the architecture brief (the orchestrator does the same). ----

const CHANGE_KEYWORDS = /reload|rolling out|rollout|release|deploy|config|changed|\bwas \d+/i;

interface Tagged {
  view: EntryView;
  file: number;
  change: boolean;
}

function view(file: string, e: ParsedBundle['files'][number]['entries'][number]): EntryView {
  return { file, line: e.line, service: e.service, level: e.level, timestamp: e.timestamp, isError: e.isError, text: e.raw.slice(0, 300) };
}

function compareTagged(a: Tagged, b: Tagged): number {
  const ta = a.view.timestamp;
  const tb = b.view.timestamp;
  if (ta !== tb) {
    if (ta === null) return 1;
    if (tb === null) return -1;
    return ta < tb ? -1 : 1;
  }
  return a.file - b.file || a.view.line - b.view.line;
}

function selectEntries(bundle: ParsedBundle): EntryView[] {
  const kept: Tagged[] = [];
  bundle.files.forEach((f, fi) => {
    const name = f.source ?? 'file' + (fi + 1);
    for (const e of f.entries) {
      const problem = e.level === 'WARN' || e.level === 'ERROR' || e.level === 'FATAL' || e.isError;
      const change = !problem && ['INFO', 'DEBUG', 'UNKNOWN'].includes(e.level) && CHANGE_KEYWORDS.test(e.raw);
      if (problem || change) kept.push({ view: view(name, e), file: fi, change });
    }
  });
  kept.sort(compareTagged);
  if (kept.length <= 60) return kept.map((t) => t.view);
  const changes = kept.filter((t) => t.change).slice(0, 15);
  const others = kept.filter((t) => !changes.includes(t)).slice(0, 60 - changes.length);
  return changes.concat(others).sort(compareTagged).map((t) => t.view);
}

function errorViews(bundle: ParsedBundle): EntryView[] {
  const tagged: Tagged[] = [];
  bundle.files.forEach((f, fi) => {
    for (const e of f.errors) tagged.push({ view: view(f.source ?? '', e), file: fi, change: false });
  });
  return tagged.sort(compareTagged).slice(0, 20).map((t) => t.view);
}

interface Sample {
  id: string;
  expected: { rootCause: { category: string; service: string } };
  bundle: ParsedBundle;
  attachments: Attachment[];
}

const samplesDir = fileURLToPath(new URL('../data/samples/', import.meta.url));

function loadSamples(): Sample[] {
  return readdirSync(samplesDir)
    .filter((n) => statSync(join(samplesDir, n)).isDirectory())
    .sort()
    .map((id) => {
      const dir = join(samplesDir, id);
      const names = readdirSync(dir).sort();
      const logs = names.filter((n) => n.endsWith('.log'));
      const others = names.filter((n) => !n.endsWith('.log') && n !== 'expected.json');
      return {
        id,
        expected: JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')),
        bundle: parseLogBundle(logs.map((name) => ({ name, content: readFileSync(join(dir, name), 'utf8') })), { defaultYear: 2026 }),
        attachments: others.map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8').slice(0, 4000) })),
      };
    });
}

const model = createStandInModel();

async function ask<T>(agent: AgentName, schemaName: keyof typeof SCHEMAS, input: AgentInput): Promise<T> {
  const res = await model.complete({ agent, system: '', prompt: '', input, schemaName, attempt: 1, repairErrors: [] });
  assert.equal(res.model, STAND_IN_MODEL_ID);
  const out = JSON.parse(res.text) as T;
  assert.deepEqual(validate(SCHEMAS[schemaName], out).errors, [], `${agent} output must match ${schemaName}`);
  return out;
}

async function runChain(s: Sample) {
  const routerInput: RouterInput = {
    files: s.bundle.files.map((f) => ({ name: f.source ?? '', entries: f.stats.entries, errors: f.stats.errors, services: f.services })),
    services: s.bundle.services,
    attachments: s.attachments,
    sampleErrors: errorViews(s.bundle),
  };
  const router = await ask<RouterOutput>('router', 'RouterOutput', routerInput);
  const entries = selectEntries(s.bundle);
  const laInput: LogAnalystInput = {
    files: router.relevantFiles,
    services: s.bundle.services,
    suspectedCategories: router.suspectedCategories,
    entries,
  };
  const analyst = await ask<LogAnalystOutput>('log_analyst', 'LogAnalystOutput', laInput);
  const rcInput: RootCauseInput = {
    services: s.bundle.services,
    suspectedCategories: router.suspectedCategories,
    findings: analyst.findings,
    entries,
    attachments: s.attachments,
  };
  const rootCause = await ask<RootCauseOutput>('root_cause', 'RootCauseOutput', rcInput);
  const fpInput: FixProposerInput = { hypotheses: rootCause.hypotheses, attachments: s.attachments };
  const fixes = await ask<FixProposalOutput>('fix_proposer', 'FixProposalOutput', fpInput);
  return { router, analyst, rootCause, fixes, entries };
}

const samples = loadSamples();

test('there are at least 6 samples to check', () => {
  assert.ok(samples.length >= 6);
});

for (const s of samples) {
  describe(`stand-in model on sample ${s.id}`, () => {
    test('root_cause top hypothesis matches expected category and service', async () => {
      const { rootCause, entries } = await runChain(s);
      assert.ok(entries.length <= 60);
      const top = rootCause.hypotheses[0];
      assert.equal(top.category, s.expected.rootCause.category);
      assert.equal(top.service, s.expected.rootCause.service);
      for (let i = 1; i < rootCause.hypotheses.length; i++) {
        assert.ok(rootCause.hypotheses[i].confidence < rootCause.hypotheses[i - 1].confidence, 'confidence strictly descending');
      }
      assert.ok(top.confidence >= 0.05 && top.confidence <= 0.95);
      assert.ok(top.evidence.length >= 1);
    });

    test('router suspects the expected category; fixes cover every hypothesis', async () => {
      const { router, rootCause, fixes, analyst } = await runChain(s);
      assert.ok(router.suspectedCategories.includes(s.expected.rootCause.category as RouterOutput['suspectedCategories'][number]));
      assert.equal(fixes.fixes.length, rootCause.hypotheses.length);
      fixes.fixes.forEach((f, i) => assert.equal(f.hypothesisIndex, i));
      assert.ok(fixes.fixes[0].title.includes(rootCause.hypotheses[0].service));
      assert.ok(analyst.findings.length >= 1);
    });

    test('output is deterministic', async () => {
      const a = await runChain(s);
      const b = await runChain(s);
      assert.deepEqual(a.rootCause, b.rootCause);
      assert.deepEqual(a.fixes, b.fixes);
    });
  });
}

describe('stand-in rules edge cases', () => {
  const e = (over: Partial<EntryView>): EntryView => ({
    file: 'a.log', line: 1, service: 'app', level: 'ERROR', timestamp: '2026-01-01T00:00:00.000Z', isError: true, text: 'boom', ...over,
  });

  test('no signal gives a single other hypothesis with low confidence', async () => {
    const input: RootCauseInput = { services: ['app'], suspectedCategories: [], findings: [], entries: [e({})], attachments: [] };
    const res = await model.complete({ agent: 'root_cause', system: '', prompt: '', input, schemaName: 'RootCauseOutput', attempt: 1, repairErrors: [] });
    const out = JSON.parse(res.text) as RootCauseOutput;
    assert.deepEqual(validate(SCHEMAS.RootCauseOutput, out).errors, []);
    assert.equal(out.hypotheses.length, 1);
    assert.equal(out.hypotheses[0].category, 'other');
    assert.ok(out.hypotheses[0].confidence <= 0.3);
  });

  test('empty inputs still produce schema-valid outputs for every agent', async () => {
    const cases: [AgentName, keyof typeof SCHEMAS, AgentInput][] = [
      ['router', 'RouterOutput', { files: [], services: [], attachments: [], sampleErrors: [] }],
      ['log_analyst', 'LogAnalystOutput', { files: [], services: [], suspectedCategories: [], entries: [] }],
      ['root_cause', 'RootCauseOutput', { services: [], suspectedCategories: [], findings: [], entries: [], attachments: [] }],
      ['fix_proposer', 'FixProposalOutput', { hypotheses: [], attachments: [] }],
      ['verifier', 'VerifierOutput', { hypotheses: [], checks: [] }],
    ];
    for (const [agent, schemaName, input] of cases) await ask(agent, schemaName, input);
  });

  test('ties are broken by fixed category order and confidences stay strictly descending', () => {
    const ranked = rankCategories([{ category: 'disk', score: 5 }, { category: 'config', score: 5 }]);
    assert.equal(ranked.length, 2);
    assert.ok(ranked[1].confidence < ranked[0].confidence);
    const scores = scoreCategories([e({ text: 'No space left on device' }), e({ text: 'ECONNREFUSED x' }), e({ text: 'ECONNREFUSED y' })], []);
    assert.equal(scores[0].category, 'config'); // 2+2 > 3
    const tie = scoreCategories([e({ text: 'ENOSPC' }), e({ text: 'x509: certificate signed by unknown authority' })], []);
    assert.equal(tie[0].category, 'certificate');
  });

  test('platform components and datastores are not blamed when an app errors', () => {
    const entries = [
      e({ service: 'kernel', text: 'Out of memory: Killed process 1', timestamp: '2026-01-01T00:00:00.000Z' }),
      e({ service: 'redis', text: 'OOM command not allowed', timestamp: '2026-01-01T00:00:01.000Z' }),
      e({ service: 'web', text: 'MemoryError', timestamp: '2026-01-01T00:00:02.000Z' }),
    ];
    assert.equal(selectService('memory', entries), 'web');
    assert.equal(selectService('memory', entries.slice(0, 2)), 'redis');
  });

  test('a change event before the first error wins service selection', () => {
    const entries = [
      e({ service: 'b', isError: false, level: 'INFO', text: 'deploy v2 started', timestamp: '2026-01-01T00:00:00.000Z' }),
      e({ service: 'a', text: 'ECONNREFUSED', timestamp: '2026-01-01T00:00:01.000Z' }),
      e({ service: 'b', text: 'request failed', timestamp: '2026-01-01T00:00:02.000Z' }),
    ];
    assert.equal(selectService('config', entries), 'b');
  });

  test('diff values only count when new on + lines', () => {
    const values = diffChangedValues([{ name: 'c.diff', text: '--- a/x\n+++ b/x\n-PORT=6379\n+PORT=6380\n' }]);
    assert.deepEqual(values, ['6380']);
    assert.deepEqual(diffChangedValues([{ name: 'notes.txt', text: '+PORT=6380' }]), []);
  });
});

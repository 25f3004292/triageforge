// JSON schemas for every structured agent output and the final TriageResult,
// each paired with the matching TypeScript type.
import type { JsonSchema } from './validate.ts';
import type { MemorySnapshot } from '../memory/store.ts';
import type { AgentName, StackContext } from '../agents/types.ts';
import type { FaultKind } from '../resilience/faults.ts';

export const CATEGORIES = ['resource-exhaustion', 'config', 'certificate', 'disk', 'dependency', 'memory', 'code', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];

/** Longest quote of a log line in an evidence item. */
export const EXCERPT_MAX = 300;

export const RISKS = ['low', 'medium', 'high'] as const;
export type Risk = (typeof RISKS)[number];

const str: JsonSchema = { type: 'string' };
const strArray: JsonSchema = { type: 'array', items: str };
const categorySchema: JsonSchema = { type: 'string', enum: CATEGORIES };
const riskSchema: JsonSchema = { type: 'string', enum: RISKS };
const confidenceSchema: JsonSchema = { type: 'number', minimum: 0, maximum: 1 };

// ---------- Evidence ----------
export interface Evidence {
  file: string;
  line: number;
  excerpt: string;
}

export const EvidenceSchema: JsonSchema = {
  type: 'object',
  properties: {
    file: str,
    line: { type: 'integer', minimum: 1 },
    excerpt: { type: 'string', maxLength: EXCERPT_MAX },
  },
  required: ['file', 'line', 'excerpt'],
  additionalProperties: false,
};

// ---------- Router ----------
export interface RouterOutput {
  relevantFiles: string[];
  suspectedCategories: Category[];
  focusServices: string[];
  rationale: string;
  /** Only when stack detection was not confident and no answer was given: one short question for the user. */
  question?: string;
}

export const RouterOutputSchema: JsonSchema = {
  type: 'object',
  properties: {
    relevantFiles: { type: 'array', items: str, minItems: 1 },
    suspectedCategories: { type: 'array', items: categorySchema, minItems: 1, maxItems: 3 },
    focusServices: strArray,
    rationale: str,
    // No maxLength: the orchestrator trims the question itself.
    question: str,
  },
  required: ['relevantFiles', 'suspectedCategories', 'focusServices', 'rationale'],
  additionalProperties: false,
};

// ---------- Log analyst ----------
export interface Finding {
  service: string;
  signal: string;
  count: number;
  firstSeen: string | null;
  evidence: Evidence[];
}

export interface LogAnalystOutput {
  findings: Finding[];
  timelineSummary: string;
}

export const LogAnalystOutputSchema: JsonSchema = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      minItems: 1,
      maxItems: 10,
      items: {
        type: 'object',
        properties: {
          service: str,
          signal: str,
          count: { type: 'integer', minimum: 1 },
          firstSeen: { type: ['string', 'null'] },
          evidence: { type: 'array', items: EvidenceSchema, minItems: 1, maxItems: 5 },
        },
        required: ['service', 'signal', 'count', 'firstSeen', 'evidence'],
        additionalProperties: false,
      },
    },
    timelineSummary: str,
  },
  required: ['findings', 'timelineSummary'],
  additionalProperties: false,
};

// ---------- Root cause ----------
export interface Hypothesis {
  category: Category;
  service: string;
  summary: string;
  confidence: number;
  evidence: Evidence[];
}

/** hypotheses are sorted by confidence, highest first. */
export interface RootCauseOutput {
  hypotheses: Hypothesis[];
}

export const RootCauseOutputSchema: JsonSchema = {
  type: 'object',
  properties: {
    hypotheses: {
      type: 'array',
      minItems: 1,
      maxItems: 5,
      items: {
        type: 'object',
        properties: {
          category: categorySchema,
          service: str,
          summary: str,
          confidence: confidenceSchema,
          evidence: { type: 'array', items: EvidenceSchema, minItems: 1 },
        },
        required: ['category', 'service', 'summary', 'confidence', 'evidence'],
        additionalProperties: false,
      },
    },
  },
  required: ['hypotheses'],
  additionalProperties: false,
};

// ---------- Fix proposer ----------
/** One concrete edit to a given source file: replace the exact, unique `find` text with `replace`. */
export interface FixEdit {
  file: string;
  find: string;
  replace: string;
}

/** Most edits one fix may carry. */
export const EDITS_MAX = 10;

export const FixEditSchema: JsonSchema = {
  type: 'object',
  properties: {
    file: { type: 'string', minLength: 1 },
    find: { type: 'string', minLength: 1 },
    replace: str,
  },
  required: ['file', 'find', 'replace'],
  additionalProperties: false,
};

const editsSchema: JsonSchema = { type: 'array', items: FixEditSchema, maxItems: EDITS_MAX };

export interface Fix {
  hypothesisIndex: number;
  title: string;
  steps: string[];
  risk: Risk;
  /** Only when the user gave source files and the cause is in one of them. */
  edits?: FixEdit[];
}

export interface FixProposalOutput {
  fixes: Fix[];
}

const stepsSchema: JsonSchema = { type: 'array', items: str, minItems: 1, maxItems: 8 };

export const FixProposalOutputSchema: JsonSchema = {
  type: 'object',
  properties: {
    fixes: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          hypothesisIndex: { type: 'integer', minimum: 0 },
          title: str,
          steps: stepsSchema,
          risk: riskSchema,
          edits: editsSchema,
        },
        required: ['hypothesisIndex', 'title', 'steps', 'risk'],
        additionalProperties: false,
      },
    },
  },
  required: ['fixes'],
  additionalProperties: false,
};

// ---------- Verifier ----------
export const VERDICTS = ['confirmed', 'rejected', 'inconclusive'] as const;
export type Verdict = (typeof VERDICTS)[number];

export interface HypothesisVerdict {
  hypothesisIndex: number;
  verdict: Verdict;
  reasons: string[];
}

export interface VerifierOutput {
  verdicts: HypothesisVerdict[];
}

const verdictSchema: JsonSchema = { type: 'string', enum: VERDICTS };
const reasonsSchema: JsonSchema = { type: 'array', items: str, minItems: 1, maxItems: 5 };

export const VerifierOutputSchema: JsonSchema = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          hypothesisIndex: { type: 'integer', minimum: 0 },
          verdict: verdictSchema,
          reasons: reasonsSchema,
        },
        required: ['hypothesisIndex', 'verdict', 'reasons'],
        additionalProperties: false,
      },
    },
  },
  required: ['verdicts'],
  additionalProperties: false,
};

// ---------- Trace ----------
export type TraceKind = 'tool' | 'agent' | 'guardrail';
export type TraceStatus = 'ok' | 'retried' | 'error' | 'fallback';

export interface TraceEvent {
  seq: number;
  kind: TraceKind;
  name: string;
  status: TraceStatus;
  startedAt: number;
  durationMs: number;
  input: object | unknown[] | null;
  output: object | unknown[] | null;
  error: string | null;
  /** Agent events: the model that answered. */
  model?: string;
  /** Agent events: token counts, when the provider reported them. */
  usage?: { inputTokens: number; outputTokens: number };
}

export const TraceEventSchema: JsonSchema = {
  type: 'object',
  properties: {
    seq: { type: 'integer', minimum: 1 },
    kind: { type: 'string', enum: ['tool', 'agent', 'guardrail'] },
    name: str,
    status: { type: 'string', enum: ['ok', 'retried', 'error', 'fallback'] },
    startedAt: { type: 'number' },
    durationMs: { type: 'number', minimum: 0 },
    // Content of input/output is intentionally unchecked.
    input: { type: ['object', 'array', 'null'] },
    output: { type: ['object', 'array', 'null'] },
    error: { type: ['string', 'null'] },
    model: str,
    usage: {
      type: 'object',
      // nonNegInt is declared further down, so the counts are spelled out here.
      properties: { inputTokens: { type: 'integer', minimum: 0 }, outputTokens: { type: 'integer', minimum: 0 } },
      required: ['inputTokens', 'outputTokens'],
      additionalProperties: false,
    },
  },
  required: ['seq', 'kind', 'name', 'status', 'startedAt', 'durationMs', 'input', 'output', 'error'],
  additionalProperties: false,
};

// ---------- Triage result ----------
export interface DiagnosisFix {
  title: string;
  steps: string[];
  risk: Risk;
  /** Copied from the fix when present; the key is absent otherwise. */
  edits?: FixEdit[];
  /**
   * Unified diff of the edits, derived from the edits and the source text the fix proposer saw; the
   * model never writes it. Absent when there are no edits, an edit does not apply, or a changed hunk
   * would hold a masked placeholder.
   */
  patch?: string;
}

export interface Diagnosis {
  rank: number;
  category: Category;
  service: string;
  summary: string;
  confidence: number;
  evidence: Evidence[];
  fix: DiagnosisFix | null;
  verification: DiagnosisVerification | null;
}

export interface DiagnosisVerification {
  verdict: Verdict;
  reasons: string[];
  /** Local --test mode only: the user's tests before and after this diagnosis's patch. Absent otherwise. */
  tests?: DiagnosisTests;
}

// ---------- Local test re-runs (npm run triage -- --repo <path> --test "<cmd>") ----------
export type TestPhase = 'before' | 'after_patch';

/** Longest test output tail kept in the trace and the result (TestRunSummary.outputTail). */
export const RETEST_OUTPUT_TAIL_MAX = 2000;

/** One run of the user's test command, as reported in the result and the trace. */
export interface TestRunSummary {
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** The last <= 2000 characters of the output, masked. */
  outputTail: string;
}

export interface DiagnosisTests {
  before: 'fail';
  /** 'not_run' when no edit of this diagnosis's patch could be applied. */
  after: 'pass' | 'fail' | 'not_run';
  /** Exit code of the after-patch run (null when not run or it could not start). */
  exitCode: number | null;
}

export interface RetestRun {
  rank: number;
  title: string;
  applied: string[];
  errors: string[];
  /** Null when no edit could be applied, so the tests were not re-run. */
  result: TestRunSummary | null;
}

export interface RetestSummary {
  /** The test command, masked. */
  command: string;
  before: TestRunSummary;
  status: 'fixed' | 'not-fixed' | 'no-edits';
  /** Rank whose patch made the tests pass. */
  fixedBy: number | null;
  outputDir: string | null;
  runs: RetestRun[];
  /** Message when the fix step threw. */
  error: string | null;
}

export interface TriageStats {
  files: number;
  entries: number;
  errors: number;
  durationMs: number;
  /** Tokens summed over all agent attempts that reported usage (retries included). Set by triage(). */
  tokens?: { input: number; output: number };
}

export interface InjectionRecord {
  file: string;
  line: number;
  pattern: string;
}

/** What the guardrails did during one run. */
export interface GuardrailSummary {
  sanitized: {
    droppedFiles: number;
    truncatedFiles: number;
    truncatedLines: number;
    controlCharsRemoved: number;
    renamed: { from: string; to: string }[];
  };
  injections: InjectionRecord[];
  /** Model calls retried after a retryable failure. */
  retries: number;
  /** Model calls that timed out (retried or not). */
  timeouts: number;
  /** Model calls rejected with HTTP 429 (retried or not). */
  rateLimited: number;
  fallbacks: { step: string; reason: string }[];
  /** Secrets, e-mail addresses and IP addresses masked before anything reached the model (src/guardrails/mask.ts). */
  masked?: { secrets: number; emails: number; ips: number };
}

export interface TriageResult {
  version: 1;
  runId: string;
  model: string;
  files: string[];
  diagnosis: Diagnosis[];
  trace: TraceEvent[];
  stats: TriageStats;
  memory: MemorySnapshot;
  /** Set by triage(); optional so older results stay valid. */
  guardrails?: GuardrailSummary;
  /** Faults the fault switch (or a test) injected into real model calls; [] when none fired. */
  injectedFaults: InjectedFault[];
  /** The service's language and framework; optional so older results stay valid. */
  stack?: StackContext;
  /** Local --test mode only: the failing run and the re-run after each patch. Absent otherwise. */
  retest?: RetestSummary;
}

export interface InjectedFault {
  agent: AgentName;
  kind: FaultKind;
  note: string;
}

const nonNegInt: JsonSchema = { type: 'integer', minimum: 0 };

export const GuardrailSummarySchema: JsonSchema = {
  type: 'object',
  properties: {
    sanitized: {
      type: 'object',
      properties: {
        droppedFiles: nonNegInt,
        truncatedFiles: nonNegInt,
        truncatedLines: nonNegInt,
        controlCharsRemoved: nonNegInt,
        renamed: {
          type: 'array',
          items: {
            type: 'object',
            properties: { from: str, to: str },
            required: ['from', 'to'],
            additionalProperties: false,
          },
        },
      },
      required: ['droppedFiles', 'truncatedFiles', 'truncatedLines', 'controlCharsRemoved', 'renamed'],
      additionalProperties: false,
    },
    injections: {
      type: 'array',
      items: {
        type: 'object',
        properties: { file: str, line: { type: 'integer', minimum: 1 }, pattern: str },
        required: ['file', 'line', 'pattern'],
        additionalProperties: false,
      },
    },
    retries: nonNegInt,
    timeouts: nonNegInt,
    rateLimited: nonNegInt,
    fallbacks: {
      type: 'array',
      items: {
        type: 'object',
        properties: { step: str, reason: str },
        required: ['step', 'reason'],
        additionalProperties: false,
      },
    },
    masked: {
      type: 'object',
      properties: { secrets: nonNegInt, emails: nonNegInt, ips: nonNegInt },
      required: ['secrets', 'emails', 'ips'],
      additionalProperties: false,
    },
  },
  required: ['sanitized', 'injections', 'retries', 'timeouts', 'rateLimited', 'fallbacks'],
  additionalProperties: false,
};

const nullableStr: JsonSchema = { type: ['string', 'null'] };

export const StackContextSchema: JsonSchema = {
  type: 'object',
  properties: {
    language: nullableStr,
    framework: nullableStr,
    source: { type: 'string', enum: ['detected', 'user', 'unknown'] },
    question: nullableStr,
    userAnswer: nullableStr,
  },
  required: ['language', 'framework', 'source', 'question', 'userAnswer'],
  additionalProperties: false,
};

const nullableInt: JsonSchema = { type: ['integer', 'null'] };

export const TestRunSummarySchema: JsonSchema = {
  type: 'object',
  properties: {
    passed: { type: 'boolean' },
    exitCode: nullableInt,
    timedOut: { type: 'boolean' },
    durationMs: { type: 'number', minimum: 0 },
    outputTail: { type: 'string', maxLength: RETEST_OUTPUT_TAIL_MAX },
  },
  required: ['passed', 'exitCode', 'timedOut', 'durationMs', 'outputTail'],
  additionalProperties: false,
};

export const DiagnosisTestsSchema: JsonSchema = {
  type: 'object',
  properties: {
    before: { const: 'fail' },
    after: { type: 'string', enum: ['pass', 'fail', 'not_run'] },
    exitCode: nullableInt,
  },
  required: ['before', 'after', 'exitCode'],
  additionalProperties: false,
};

export const RetestSummarySchema: JsonSchema = {
  type: 'object',
  properties: {
    command: str,
    before: TestRunSummarySchema,
    status: { type: 'string', enum: ['fixed', 'not-fixed', 'no-edits'] },
    fixedBy: { type: ['integer', 'null'], minimum: 1 },
    outputDir: nullableStr,
    runs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          rank: { type: 'integer', minimum: 1 },
          title: str,
          applied: strArray,
          errors: strArray,
          result: { ...TestRunSummarySchema, type: ['object', 'null'] },
        },
        required: ['rank', 'title', 'applied', 'errors', 'result'],
        additionalProperties: false,
      },
    },
    error: nullableStr,
  },
  required: ['command', 'before', 'status', 'fixedBy', 'outputDir', 'runs', 'error'],
  additionalProperties: false,
};

export const TriageResultSchema: JsonSchema = {
  type: 'object',
  properties: {
    version: { const: 1 },
    runId: str,
    model: str,
    files: strArray,
    diagnosis: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          rank: { type: 'integer', minimum: 1 },
          category: categorySchema,
          service: str,
          summary: str,
          confidence: confidenceSchema,
          evidence: { type: 'array', items: EvidenceSchema },
          fix: {
            type: ['object', 'null'],
            properties: { title: str, steps: stepsSchema, risk: riskSchema, edits: editsSchema, patch: str },
            required: ['title', 'steps', 'risk'],
            additionalProperties: false,
          },
          verification: {
            type: ['object', 'null'],
            properties: { verdict: verdictSchema, reasons: strArray, tests: DiagnosisTestsSchema },
            required: ['verdict', 'reasons'],
            additionalProperties: false,
          },
        },
        required: ['rank', 'category', 'service', 'summary', 'confidence', 'evidence', 'fix', 'verification'],
        additionalProperties: false,
      },
    },
    trace: { type: 'array', items: TraceEventSchema, minItems: 5 },
    stats: {
      type: 'object',
      properties: {
        files: nonNegInt,
        entries: nonNegInt,
        errors: nonNegInt,
        durationMs: { type: 'number', minimum: 0 },
        tokens: {
          type: 'object',
          properties: { input: nonNegInt, output: nonNegInt },
          required: ['input', 'output'],
          additionalProperties: false,
        },
      },
      required: ['files', 'entries', 'errors', 'durationMs'],
      additionalProperties: false,
    },
    memory: {
      type: 'object',
      properties: {
        runId: str,
        writes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              key: str,
              version: { type: 'integer', minimum: 1 },
              writer: str,
              step: nonNegInt,
              value: { type: ['object', 'array', 'null'] },
            },
            required: ['key', 'version', 'writer', 'step', 'value'],
            additionalProperties: false,
          },
        },
      },
      required: ['runId', 'writes'],
      additionalProperties: false,
    },
    guardrails: GuardrailSummarySchema,
    injectedFaults: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          agent: { type: 'string' },
          kind: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['agent', 'kind', 'note'],
        additionalProperties: false,
      },
    },
    stack: StackContextSchema,
    retest: RetestSummarySchema,
  },
  required: ['version', 'runId', 'model', 'files', 'diagnosis', 'trace', 'stats', 'memory', 'injectedFaults'],
  additionalProperties: false,
};

export const SCHEMAS = {
  Evidence: EvidenceSchema,
  RouterOutput: RouterOutputSchema,
  LogAnalystOutput: LogAnalystOutputSchema,
  RootCauseOutput: RootCauseOutputSchema,
  FixProposalOutput: FixProposalOutputSchema,
  VerifierOutput: VerifierOutputSchema,
  TraceEvent: TraceEventSchema,
  TriageResult: TriageResultSchema,
} as const;

export type SchemaName = keyof typeof SCHEMAS;

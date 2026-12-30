// TriageModel contract, per-agent input types and the AgentContext.
import type { Hypothesis, LogAnalystOutput, RootCauseOutput } from '../schema/schemas.ts';
import type { RunState, Trace } from '../orchestrator/trace.ts';
import type { MemoryStore } from '../memory/store.ts';
import type { ConfigDiffResult, EvidenceCheck, GrepResult, TimelineResult } from '../tools/verifyTools.ts';
import type { ChatMessage, ToolCall, ToolDeclaration } from '../models/types.ts';
import type { StackDetection } from '../tools/stackDetect.ts';

export type AgentName = 'router' | 'log_analyst' | 'root_cause' | 'fix_proposer' | 'verifier';

export interface TriageModelRequest {
  agent: AgentName;
  system: string;
  /** What a live LLM gets: role instructions + JSON input, log text wrapped in <<<LOG_DATA ... LOG_DATA>>>. */
  prompt: string;
  /** Structured input; the tests' stand-in model reads only this. */
  input: AgentInput;
  schemaName: string;
  attempt: number;
  repairErrors: string[];
  /** Functions the model may call this turn. */
  tools?: ToolDeclaration[];
  toolMode?: 'AUTO' | 'NONE';
  /** Turns after the first user prompt (model turns and tool results). */
  history?: ChatMessage[];
}

/** Token counts as the provider reports them for one call. */
export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  /** The provider's own total, which can include thinking tokens. */
  totalTokens?: number;
}

export interface TriageModelResponse {
  text: string;
  model: string;
  toolCalls?: ToolCall[];
  /** The model's raw reply parts, echoed back as a model_turn. */
  modelParts?: unknown[];
  /** Set when the provider reports token counts. */
  usage?: ModelUsage;
}

/** The tools an agent may call (built by createAgentToolbox in src/tools/agentTools.ts, which re-exports this type). */
export interface AgentToolbox {
  declarations: ToolDeclaration[];
  run(name: string, args: unknown): { ok: true; result: Record<string, unknown> } | { ok: false; error: string };
}

/** Per-run tool-call and token limits, shared by all agents (and the fallback run). */
export interface ToolBudget {
  maxCallsPerAgent: number;
  maxRunTokens: number;
  usedTokens: number;
  callsByAgent: Partial<Record<AgentName, number>>;
  /** Keys `${agent}:${'tool_call_limit'|'token_limit'}` already recorded as guardrail events. */
  limitsRecorded: Record<string, true>;
}

export interface TriageModel {
  readonly name: string;
  complete(req: TriageModelRequest): Promise<TriageModelResponse>;
}

/** text = entry.raw truncated to 300 chars. */
export interface EntryView {
  file: string;
  line: number;
  service: string | null;
  level: string;
  timestamp: string | null;
  isError: boolean;
  text: string;
  /**
   * Set when this entry stands for several lines that differ only in numbers, timestamps or ids
   * (src/tools/collapseRepeats.ts): count includes this first line; lastLine/lastTimestamp are
   * the last such line's. Absent for a single line.
   */
  repeats?: { count: number; lastLine: number; lastTimestamp: string | null };
}

/** Non-.log files; text truncated to 4000 chars. */
export interface Attachment {
  name: string;
  text: string;
}

/** The service's language and framework as the run settled them (detected, from the user, or unknown). */
export interface StackContext {
  language: string | null;
  framework: string | null;
  source: 'detected' | 'user' | 'unknown';
  /** The question put to the user, when detection was not confident. */
  question: string | null;
  /** The user's cleaned answer, when there was one. */
  userAnswer: string | null;
}

export interface RouterInput {
  files: { name: string; entries: number; errors: number; services: string[] }[];
  services: string[];
  attachments: Attachment[];
  /** First 20 errors by timestamp. */
  sampleErrors: EntryView[];
  /** Result of the detect_stack tool. */
  stackDetection: StackDetection;
  /** Only set when the user answered the stack question beforehand (cleaned). */
  stackAnswer?: string;
}

export interface LogAnalystInput {
  files: string[];
  services: string[];
  suspectedCategories: string[];
  entries: EntryView[];
  stack?: StackContext;
}

export interface RootCauseInput {
  services: string[];
  suspectedCategories: string[];
  findings: LogAnalystOutput['findings'];
  entries: EntryView[];
  attachments: Attachment[];
  /** The user's source files (listing only, at most 100, never the content); only set when there are any. */
  sourceFiles?: { path: string; lines: number }[];
  stack?: StackContext;
}

export interface FixProposerInput {
  hypotheses: RootCauseOutput['hypotheses'];
  attachments: Attachment[];
  stack?: StackContext;
  /** The user's source files with their text; only set when there are any. Edits may name only these. */
  sourceFiles?: { path: string; text: string }[];
}

/** Results of the four verification tools for one (sorted) hypothesis. */
export interface HypothesisCheck {
  index: number;
  hypothesis: Hypothesis;
  grep: GrepResult;
  timeline: TimelineResult;
  configDiff: ConfigDiffResult;
  evidence: EvidenceCheck[];
}

export interface VerifierInput {
  hypotheses: Hypothesis[];
  checks: HypothesisCheck[];
  stack?: StackContext;
}

export type AgentInput = RouterInput | LogAnalystInput | RootCauseInput | FixProposerInput | VerifierInput;

export interface AgentContext {
  model: TriageModel;
  trace: Trace;
  state: RunState;
  memory: MemoryStore;
  now: () => number;
  tools?: AgentToolbox;
  budget?: ToolBudget;
}

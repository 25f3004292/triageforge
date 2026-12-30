// Public barrel: re-exports only, no side effects. The process entry is src/serve.ts.
// Re-exports triage(), the model contract, schemas, memory store, verify tools,
// the HTTP server, the resilience/guardrail helpers, the Gemini provider and
// GeminiTriageModel, main() and the triage CLI's runCli().
export const message = "Hello";

export { StackQuestionPending, triage } from './orchestrator/orchestrator.ts';
export type { StackQuestion, TriageFile, TriageInput, TriageOptions } from './orchestrator/orchestrator.ts';
export { STACK_ANSWER_MAX, detectStack, parseStackAnswer } from './tools/stackDetect.ts';
export type { StackDetection, StackSignal, StackSignalKind } from './tools/stackDetect.ts';
export { AgentOutputError } from './agents/base.ts';
export type { AgentName, HypothesisCheck, StackContext, TriageModel, TriageModelRequest, TriageModelResponse, VerifierInput } from './agents/types.ts';
export { MemoryStore } from './memory/store.ts';
export type { MemorySnapshot, MemoryWrite } from './memory/store.ts';
export { grepLogs, correlateTimeline, checkConfigDiff, checkEvidence } from './tools/verifyTools.ts';
export { validate } from './schema/validate.ts';
export type { JsonSchema, ValidationResult } from './schema/validate.ts';
export { createServer } from './server.ts';
export type { ServerMode, ServerOptions } from './server.ts';
export { main } from './main.ts';
export { runCli } from './cli.ts';
export type { CliDeps } from './cli.ts';
export { GEMINI_BASE_URL, GEMINI_DEFAULT_MODEL, GEMINI_FALLBACK_MODEL, GeminiProvider } from './models/gemini.ts';
export type { FetchLike, GeminiOptions } from './models/gemini.ts';
export { GeminiTriageModel, MISSING_KEY_MESSAGE, SETUP_MESSAGE, createGeminiTriageModel, createGeminiTriageModelForKey, liveResilienceTimeoutMs } from './models/geminiTriageModel.ts';
export type { GeminiTriageModelOptions } from './models/geminiTriageModel.ts';
export { ProviderError } from './models/types.ts';
export type { CompletionRequest, CompletionResponse, ModelProvider, ProviderErrorCode } from './models/types.ts';
export { loadConfig } from './config.ts';
export type { AppConfig } from './config.ts';
export { SCHEMAS, CATEGORIES, VERDICTS, GuardrailSummarySchema } from './schema/schemas.ts';
export type { Category, Diagnosis, Evidence, GuardrailSummary, InjectionRecord, TraceEvent, TriageResult, Verdict, VerifierOutput } from './schema/schemas.ts';
export { TimeoutError, withTimeout } from './resilience/timeout.ts';
export { DEFAULT_RETRY_POLICY, MAX_RETRY_AFTER_MS, backoffDelay, classifyError, retryWithBackoff } from './resilience/retry.ts';
export type { ErrorClass, FailureReason, RetryInfo, RetryOptions, RetryPolicy } from './resilience/retry.ts';
export { DEFAULT_TIMEOUT_MS, withResilience } from './resilience/resilientModel.ts';
export type { ResilienceOptions } from './resilience/resilientModel.ts';
export { MALFORMED_TEXT, withFaults } from './resilience/faults.ts';
export type { FaultKind, FaultSpec, InjectedFaultEvent } from './resilience/faults.ts';
export { DEFAULT_LIMITS, LINE_TRUNCATION_MARKER, sanitizeFileName, sanitizeFiles, sanitizeText } from './guardrails/sanitize.ts';
export type { InputLimits, SanitizeReport, SanitizedFile, SanitizedText } from './guardrails/sanitize.ts';
export { INJECTION_PATTERNS, INJECTION_PLACEHOLDER, detectInjection, filterText } from './guardrails/injection.ts';
export type { InjectionMatch } from './guardrails/injection.ts';

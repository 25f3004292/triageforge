/** A function the model may call. `parameters` is left out for tools with no args (Gemini rejects an empty OBJECT schema). */
export interface ToolDeclaration {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

/** A function call the model asked for. */
export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
  id?: string;
}

/** The answer to one ToolCall, sent back to the model. */
export interface ToolResult {
  name: string;
  response: Record<string, unknown>;
  id?: string;
}

export type ChatMessage =
  | { role: 'user' | 'assistant'; content: string }
  /** Opaque model content, echoed unchanged (keeps thoughtSignature). */
  | { role: 'model_turn'; parts: unknown[] }
  | { role: 'tool_results'; results: ToolResult[] };

export interface CompletionRequest {
  agent: string;
  system: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  tools?: ToolDeclaration[];
  toolMode?: 'AUTO' | 'NONE';
}

export interface CompletionUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
}

export interface CompletionResponse {
  text: string;
  provider: string;
  model: string;
  latencyMs: number;
  usage?: CompletionUsage;
  toolCalls?: ToolCall[];
  /** All parts of the model's reply, to echo back as a model_turn. */
  modelParts?: unknown[];
}

export interface ModelProvider {
  readonly name: string;
  readonly model: string;
  complete(req: CompletionRequest): Promise<CompletionResponse>;
}

export type ProviderErrorCode = 'safety_block' | 'empty_answer' | 'bad_json' | 'http' | 'network' | 'timeout';

export class ProviderError extends Error {
  readonly status?: number;
  readonly retryable: boolean;
  /** Server-requested wait (from a Retry-After header or RetryInfo), in ms. */
  readonly retryAfterMs?: number;
  /** What kind of failure this is, when the provider knows. */
  readonly code?: ProviderErrorCode;

  constructor(
    message: string,
    opts: { status?: number; retryable: boolean; cause?: unknown; retryAfterMs?: number; code?: ProviderErrorCode },
  ) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'ProviderError';
    this.status = opts.status;
    this.retryable = opts.retryable;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.code !== undefined) this.code = opts.code;
  }
}

import type { CompletionRequest, CompletionResponse, ModelProvider } from '../../src/models/types.ts';

export type FakeEntry = string | ((req: CompletionRequest) => string);

/** Offline, deterministic ModelProvider for tests only. Never touches the network. */
export class FakeProvider implements ModelProvider {
  readonly name = 'fake';
  readonly model = 'fake-model';
  readonly #answers: Record<string, FakeEntry>;

  constructor(answers: Record<string, FakeEntry> = {}) {
    this.#answers = answers;
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const entry = Object.prototype.hasOwnProperty.call(this.#answers, req.agent)
      ? this.#answers[req.agent]
      : undefined;
    let text: string;
    if (typeof entry === 'function') text = entry(req);
    else if (typeof entry === 'string') text = entry;
    else text = JSON.stringify({ agent: req.agent, note: 'no answer' });
    return { text, provider: this.name, model: this.model, latencyMs: 0 };
  }
}

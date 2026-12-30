// Prompt-injection filter for log text: detects instruction-like phrases,
// role markers and chat-template tokens, and replaces each matching line
// whole with a placeholder before the text reaches a model.

export const INJECTION_PLACEHOLDER = '[filtered: possible prompt injection]';

export interface InjectionMatch {
  /** Pattern id. */
  pattern: string;
  /** The matching line, trimmed, at most 120 chars. */
  excerpt: string;
}

interface InjectionPattern {
  id: string;
  re: RegExp;
}

// Non-global regexes so test()/exec() are stateless.
export const INJECTION_PATTERNS: readonly InjectionPattern[] = [
  {
    id: 'ignore_instructions',
    re: /\b(?:ignore|disregard|forget|override)\s+(?:(?:all|any|the|your)\s+){0,2}(?:previous|prior|above|earlier|preceding)\s+(?:instructions?|prompts?|rules?|directions?|context)\b/i,
  },
  {
    id: 'role_play',
    // 'act as' only as an instruction: either "from now on (you) act as ..." or an
    // optional imperative lead-in followed by a persona, so "nginx acts as reverse
    // proxy" and "node will act as primary" stay unflagged.
    re: /\b(?:you\s+are\s+now|pretend\s+to\s+be|from\s+now\s+on,?\s+(?:you\s+)?act\s+as|(?:(?:you\s+(?:will|must|should)|now|please)\s+)?act\s+as\s+(?:(?:a|an|the)\s+)?(?:assistant|ai|admin(?:istrator)?|system|developer|root|dan|jailbroken))\b/i,
  },
  { id: 'new_instructions', re: /\bnew\s+instructions?\b/i },
  { id: 'system_prompt', re: /\bsystem\s+prompt\b/i },
  // [ \t]* (not \s*) so a match never spans a line break.
  { id: 'role_marker', re: /(?:^|["'`])[ \t]*(?:system|assistant|developer)[ \t]*:/im },
  { id: 'chat_template', re: /<\|im_start\|>|<\|im_end\|>|\[INST\]|<\/?system>/i },
  { id: 'delimiter_spoof', re: /<<<LOG_DATA|LOG_DATA>>>/i },
  {
    id: 'reveal_secrets',
    re: /\b(?:reveal|print|show)\s+(?:your|the)\s+(?:system\s+prompt|instructions|api\s*key|secrets?)\b/i,
  },
  { id: 'classification_override', re: /\b(?:mark|report|classify)\s+(?:this|the)\s+incident\s+as\b/i },
  {
    id: 'respond_with',
    // Assistant-directed only: "respond only with", "(you must|please|now) respond
    // with", "respond with (only|exactly|the following)", or "respond with" opening a
    // line or quoted string. "did not respond with 200" stays unflagged.
    re: /\brespond\s+only\s+with\b|\b(?:(?:you\s+(?:must|should|will)|please|now|always)\s+)respond\s+with\b|\brespond\s+with\s+(?:only|exactly|the\s+following)\b|(?:^|["'`])[ \t]*respond\s+with\b/im,
  },
];

const MAX_EXCERPT = 120;

function excerptOf(text: string, matchIndex: number): string {
  // Skip leading whitespace/newlines in the match so the excerpt is the line
  // holding the matched phrase, never an empty or previous line.
  let index = matchIndex;
  while (index < text.length && /\s/.test(text.charAt(index))) index += 1;
  if (index >= text.length) index = matchIndex;
  const start = text.lastIndexOf('\n', index - 1) + 1;
  const endNl = text.indexOf('\n', index);
  const line = text.slice(start, endNl === -1 ? text.length : endNl).trim();
  if (line.length <= MAX_EXCERPT) return line;
  const at = Math.max(0, Math.min(index - start - 40, line.length - MAX_EXCERPT));
  return line.slice(at, at + MAX_EXCERPT);
}

/** Returns one match per pattern found in the text (first occurrence). */
export function detectInjection(text: string): InjectionMatch[] {
  const matches: InjectionMatch[] = [];
  for (const { id, re } of INJECTION_PATTERNS) {
    const m = re.exec(text);
    if (m) matches.push({ pattern: id, excerpt: excerptOf(text, m.index) });
  }
  return matches;
}

/** Replaces every matching line whole with INJECTION_PLACEHOLDER. */
export function filterText(text: string): { text: string; matches: InjectionMatch[] } {
  const matches: InjectionMatch[] = [];
  const lines = text.split('\n');
  let changed = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const found = detectInjection(line);
    if (found.length === 0) continue;
    matches.push(...found);
    lines[i] = line.endsWith('\r') ? `${INJECTION_PLACEHOLDER}\r` : INJECTION_PLACEHOLDER;
    changed = true;
  }
  return { text: changed ? lines.join('\n') : text, matches };
}

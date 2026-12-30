const MAX_RETRY_AFTER_MS = 60000;

function clamp(ms: number): number {
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(ms)));
}

/**
 * Parse a Retry-After header value (delay in seconds or an HTTP date) into ms,
 * clamped to 0..60000. Returns undefined for a missing or invalid value.
 */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (value === null) return undefined;
  const v = value.trim();
  if (v === '') return undefined;
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(v)) {
    ms = Number(v) * 1000;
  } else {
    // HTTP dates always name a weekday/month; this stops loose parsing of strings like '-5'.
    if (!/[A-Za-z]{3}/.test(v)) return undefined;
    const at = Date.parse(v);
    if (Number.isNaN(at)) return undefined;
    ms = at - now;
  }
  if (!Number.isFinite(ms)) return undefined;
  return clamp(ms);
}

/** The retryDelay of the first google.rpc.RetryInfo in error.details[], in ms, or undefined. */
function retryInfoDelay(details: unknown): number | undefined {
  if (!Array.isArray(details)) return undefined;
  for (const d of details) {
    if (!d || typeof d !== 'object') continue;
    const type = (d as { '@type'?: unknown })['@type'];
    if (typeof type !== 'string' || !type.endsWith('google.rpc.RetryInfo')) continue;
    const delay = (d as { retryDelay?: unknown }).retryDelay;
    if (typeof delay !== 'string') return undefined;
    const m = /^\s*(\d+(?:\.\d+)?)s\s*$/.exec(delay);
    if (!m) return undefined;
    const ms = Number(m[1]) * 1000;
    return Number.isFinite(ms) ? clamp(ms) : undefined;
  }
  return undefined;
}

/** A 'retry in 23.456s' / 'retry in 500ms' phrase in error.message, in ms, or undefined. */
function messageDelay(message: unknown): number | undefined {
  if (typeof message !== 'string') return undefined;
  const m = /retry in (\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(message);
  if (!m) return undefined;
  const ms = Number(m[1]) * (m[2].toLowerCase() === 'ms' ? 1 : 1000);
  return Number.isFinite(ms) ? clamp(ms) : undefined;
}

/**
 * Read the retry delay of a Google API error body and return it in ms, clamped
 * to 0..60000: the retryDelay ('12s', '1.5s') of a google.rpc.RetryInfo entry in
 * error.details[] first, else a 'retry in Ns' phrase in error.message.
 * Returns undefined when neither gives a usable value.
 */
export function parseGoogleRetryDelay(body: unknown): number | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const error = (body as { error?: unknown }).error;
  if (!error || typeof error !== 'object') return undefined;
  return retryInfoDelay((error as { details?: unknown }).details) ?? messageDelay((error as { message?: unknown }).message);
}

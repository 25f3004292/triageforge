// Masking guardrail: replaces secrets, e-mail addresses and IP addresses in log
// text with stable placeholders ([SECRET_n], [EMAIL_n], [IP_n]) before anything
// reaches the model, the trace or the result. Rules run in a fixed order and
// each piece of text is masked by at most one rule. Clean text comes back
// byte-identical, and masking is idempotent: placeholders are never masked again.
import { isIPv4, isIPv6 } from 'node:net';

export type MaskKind = 'secret' | 'email' | 'ip';

export interface MaskCounts {
  secrets: number;
  emails: number;
  ips: number;
}

/** One placeholder in the trace: which kind it replaced and how often. The original is never included. */
export interface MaskReplacement {
  placeholder: string;
  kind: MaskKind;
  count: number;
}

const PREFIX: Record<MaskKind, string> = { secret: 'SECRET', email: 'EMAIL', ip: 'IP' };
const COUNT_KEY: Record<MaskKind, keyof MaskCounts> = { secret: 'secrets', email: 'emails', ip: 'ips' };

const PLACEHOLDER_SRC = '\\[(?:SECRET|EMAIL|IP)_\\d+\\]';
const PLACEHOLDER_RE = new RegExp('^' + PLACEHOLDER_SRC + '$');
const FOLLOWED_BY_PLACEHOLDER_RE = new RegExp('^\\s+' + PLACEHOLDER_SRC);
const SCHEME_WORD_RE = /^(?:Bearer|Basic|Token|Digest)$/i;

// Rule 1: PEM private-key blocks, to the matching END line or the end of the text.
const PEM_RE = /-----BEGIN ([A-Z ]*)PRIVATE KEY-----[\s\S]*?(?:-----END \1PRIVATE KEY-----|$(?![\s\S]))/g;
// Rule 2: scheme://user:pass@host (only user:pass is replaced).
const URL_CRED_RE = /(\b[A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s:/@[\]]+:[^\s/@]+)@/g;
// Rule 3: Authorization values (optional scheme word kept) and bare Bearer tokens.
const AUTH_RE = new RegExp(
  '(["\']?)\\b(authorization)\\1(\\s*[:=]\\s*)(["\']?)(?:(Bearer|Basic|Token|Digest)(\\s+))?(' + PLACEHOLDER_SRC + '|[^\\s"\',;&)\\]]+)',
  'gi',
);
const BEARER_RE = /\b(Bearer\s+)([A-Za-z0-9\-._~+/]+=*)(?![A-Za-z0-9\-._~+/=])/g;
// Rule 4: known token shapes.
const TOKEN_RES: RegExp[] = [
  /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g,
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/g,
  /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9])[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g,
];
// Rule 5: key=value, key: value and "key": "value".
const KV_RE = new RegExp(
  // An unclosed quote (e.g. a cut-off JSON line) still masks the bare value after it.
  '(?<![\\w.\\-])(["\']?)([A-Za-z_][\\w.\\-]*)\\1(\\s*=|\\s*:\\s*)(?:"([^"\\n]*)"|\'([^\'\\n]*)\'|(["\']?)(' + PLACEHOLDER_SRC + '|[^\\s,;&)\\]"\']+))',
  'g',
);
const SECRET_KEY_PARTS = new Set([
  'password', 'passwd', 'pwd', 'secret', 'token', 'apikey', 'api_key', 'access_key', 'private_key',
  'client_secret', 'auth', 'credential', 'credentials', 'session_id', 'sessionid', 'cookie',
]);
const SKIP_VALUE_RE = /^(?:|null|\*+|<[^<>]*>|\[redacted\]|redacted|\(redacted\))$/i;
// Rule 6: e-mail addresses.
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9_-])/g;
const SYSTEMD_RE = /\.(?:service|socket|timer|mount|target)$/i;
// Rule 7: IPv6 candidates (runs of hex digits and colons), then IPv4.
const IPV6_RE = /(?<![A-Za-z0-9_:])[0-9A-Fa-f:]*:[0-9A-Fa-f:]*(?![A-Za-z0-9_:]|\.\d)/g;
const IPV4_RE = /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w]|\.\d)/g;

/** Splits a key into lower-case parts on _ - . and camelCase. */
function keyParts(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[_.\-]+/)
    .filter((p) => p !== '');
}

/** True when the key's last part (or its last two joined) names a secret. */
export function isSecretKey(key: string): boolean {
  const parts = keyParts(key);
  if (parts.length === 0) return false;
  const last = parts[parts.length - 1];
  if (SECRET_KEY_PARTS.has(last)) return true;
  if (parts.length < 2) return false;
  const prev = parts[parts.length - 2];
  return SECRET_KEY_PARTS.has(prev + '_' + last) || SECRET_KEY_PARTS.has(prev + last);
}

function isIPv6Candidate(c: string): boolean {
  const colons = c.split(':').length - 1;
  if (!c.includes('::') && colons < 3) return false;
  const groups = c.split(':').filter((g) => g !== '').length;
  if (!/\d/.test(c) && groups < 3) return false;
  return isIPv6(c);
}

/** One per triage run: the same original value gets the same placeholder for the whole run. */
export class Masker {
  private readonly seen: Record<MaskKind, Map<string, string>> = { secret: new Map(), email: new Map(), ip: new Map() };
  private readonly replaced: MaskCounts = { secrets: 0, emails: 0, ips: 0 };
  /** One entry per placeholder, in creation order; never holds the original value. */
  private readonly entries: MaskReplacement[] = [];
  private readonly entryOf = new Map<string, MaskReplacement>();

  private placeholder(kind: MaskKind, value: string): string {
    const map = this.seen[kind];
    let p = map.get(value);
    if (p === undefined) {
      p = `[${PREFIX[kind]}_${map.size + 1}]`;
      map.set(value, p);
      const entry: MaskReplacement = { placeholder: p, kind, count: 0 };
      this.entries.push(entry);
      this.entryOf.set(p, entry);
    }
    this.entryOf.get(p)!.count += 1;
    this.replaced[COUNT_KEY[kind]] += 1;
    return p;
  }

  /** Masks one text. Clean text comes back byte-identical. */
  mask(text: string): string {
    if (typeof text !== 'string' || text === '') return text;
    let out = text;

    // 1. PEM private-key blocks keep their line count.
    out = out.replace(PEM_RE, (block) => {
      const newlines = block.split('\n').length - 1;
      return this.placeholder('secret', block) + '\n'.repeat(newlines);
    });

    // 2. Credentials in a URL.
    out = out.replace(URL_CRED_RE, (_m, scheme: string, cred: string) => scheme + this.placeholder('secret', cred) + '@');

    // 3. Authorization values, then bare Bearer tokens.
    out = out.replace(AUTH_RE, (m, q1: string, key: string, sep: string, q2: string, scheme: string | undefined, gap: string | undefined, cred: string) => {
      if (PLACEHOLDER_RE.test(cred) || SKIP_VALUE_RE.test(cred) || (!scheme && SCHEME_WORD_RE.test(cred))) return m;
      return q1 + key + q1 + sep + q2 + (scheme ? scheme + gap : '') + this.placeholder('secret', cred);
    });
    out = out.replace(BEARER_RE, (m, prefix: string, token: string) => {
      // A real token is long or has a digit; this keeps prose such as "Bearer authentication" intact.
      if (token.length < 8 || (!/\d/.test(token) && token.length < 16)) return m;
      return prefix + this.placeholder('secret', token);
    });

    // 4. Known token shapes.
    for (const re of TOKEN_RES) out = out.replace(re, (m) => this.placeholder('secret', m));

    // 5. Key/value pairs whose key names a secret.
    out = out.replace(KV_RE, (m, kq: string, key: string, sep: string, dq: string | undefined, sq: string | undefined, openq: string | undefined, bare: string | undefined, offset: number, whole: string) => {
      if (!isSecretKey(key)) return m;
      const value = dq ?? sq ?? bare ?? '';
      if (SKIP_VALUE_RE.test(value) || PLACEHOLDER_RE.test(value)) return m;
      if (SCHEME_WORD_RE.test(value) && bare !== undefined && FOLLOWED_BY_PLACEHOLDER_RE.test(whole.slice(offset + m.length))) return m;
      const p = this.placeholder('secret', value);
      if (dq !== undefined) return kq + key + kq + sep + '"' + p + '"';
      if (sq !== undefined) return kq + key + kq + sep + "'" + p + "'";
      return kq + key + kq + sep + (openq ?? '') + p;
    });

    // 6. E-mail addresses, except URL userinfo and systemd units.
    out = out.replace(EMAIL_RE, (m, offset: number, whole: string) => {
      if (whole.slice(Math.max(0, offset - 3), offset) === '://') return m;
      if (SYSTEMD_RE.test(m)) return m;
      return this.placeholder('email', m);
    });

    // 7. IPv6, then IPv4 (ip:port keeps :port).
    out = out.replace(IPV6_RE, (m) => {
      if (isIPv6Candidate(m)) return this.placeholder('ip', m);
      // "fe80::1:" at the end of a phrase: try once without the trailing colon.
      if (m.endsWith(':') && !m.endsWith('::')) {
        const trimmed = m.slice(0, -1);
        if (isIPv6Candidate(trimmed)) return this.placeholder('ip', trimmed) + ':';
      }
      return m;
    });
    out = out.replace(IPV4_RE, (m) => (isIPv4(m) ? this.placeholder('ip', m) : m));

    return out;
  }

  /** Occurrences replaced so far. */
  counts(): MaskCounts {
    return { ...this.replaced };
  }

  /** Placeholders created so far (creation order) with their kind and occurrence count; no originals. */
  replacements(): MaskReplacement[] {
    return this.entries.map((e) => ({ placeholder: e.placeholder, kind: e.kind, count: e.count }));
  }
}

/** Convenience: masks one text with a fresh Masker. */
export function maskText(text: string): { text: string; counts: MaskCounts } {
  const masker = new Masker();
  const masked = masker.mask(text);
  return { text: masked, counts: masker.counts() };
}

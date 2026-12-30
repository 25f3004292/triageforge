// Keyword rules used only by the tests' stand-in model (tests/support/standInModel.ts).
// Nothing here knows about specific samples: it only looks at EntryView and
// Attachment data (log text, levels, timestamps, services, diff lines).
// The pure signal helpers live in src/tools/logSignals.ts and are re-exported here.
import type { Category, Evidence, Risk } from '../../src/schema/schemas.ts';
import type { EntryView, Attachment } from '../../src/agents/types.ts';
import { CATEGORY_RULES, CHANGE_KEYWORDS, entriesMatchingDiff } from '../../src/tools/logSignals.ts';
import type { ScoredCategory } from '../../src/tools/logSignals.ts';

export { CATEGORY_RULES, CHANGE_KEYWORDS, diffChangedKeys, diffChangedValues, entriesMatchingDiff, isDiff } from '../../src/tools/logSignals.ts';
export type { ScoredCategory } from '../../src/tools/logSignals.ts';

/** Fixed tie-break order (more specific categories first). */
export const CATEGORY_ORDER: readonly Category[] = [
  'certificate',
  'disk',
  'memory',
  'resource-exhaustion',
  'dependency',
  'config',
  'other',
];

const SCORED: readonly ScoredCategory[] = ['certificate', 'disk', 'memory', 'resource-exhaustion', 'dependency', 'config'];

const PLATFORM_SERVICE = /^(?:kernel|systemd(?:-[\w-]+)?|kubelet|containerd|dockerd|docker|cron|crond|journald|kube-proxy)$/i;
const DATASTORE_SERVICE =
  /^(?:postgres(?:ql)?|pg|mysql|mariadb|redis|mongo(?:db)?|db|database|elasticsearch|cassandra|memcached)(?:$|[-_.\d])/i;

const PROBLEM_LEVELS: Record<string, true> = { WARN: true, ERROR: true, FATAL: true };

export function isPlatformService(name: string): boolean {
  return PLATFORM_SERVICE.test(name);
}

export function isDatastoreService(name: string): boolean {
  return DATASTORE_SERVICE.test(name);
}

/** Entry is an error or logged at WARN/ERROR/FATAL. */
export function isProblem(e: EntryView): boolean {
  return e.isError || PROBLEM_LEVELS[e.level] === true;
}

/** Non-error entry that mentions a deploy, release, reload or config change. */
export function isChangeEvent(e: EntryView): boolean {
  return !e.isError && CHANGE_KEYWORDS.test(e.text);
}

/** Highest rule weight of `category` matched by `text`, 0 if none. */
export function textScore(text: string, category: Category): number {
  if (category === 'other') return 0;
  const rules = CATEGORY_RULES[category];
  let best = 0;
  for (let i = 0; i < rules.length; i++) if (rules[i].weight > best && rules[i].re.test(text)) best = rules[i].weight;
  return best;
}

/** Best category for one text, or null when nothing matches. */
export function matchCategory(text: string): ScoredCategory | null {
  let best: ScoredCategory | null = null;
  let bestScore = 0;
  for (let i = 0; i < SCORED.length; i++) {
    const s = textScore(text, SCORED[i]);
    if (s > bestScore) {
      best = SCORED[i];
      bestScore = s;
    }
  }
  return best;
}

export interface CategoryScore {
  category: Category;
  score: number;
}

function orderIndex(c: Category): number {
  return CATEGORY_ORDER.indexOf(c);
}

/** Category scores (> 0 only), highest first, ties by CATEGORY_ORDER. */
export function scoreCategories(entries: EntryView[], attachments: Attachment[]): CategoryScore[] {
  const totals: Record<string, number> = {};
  for (let i = 0; i < SCORED.length; i++) totals[SCORED[i]] = 0;
  for (let i = 0; i < entries.length; i++) {
    const text = entries[i].text;
    for (let c = 0; c < SCORED.length; c++) totals[SCORED[c]] += textScore(text, SCORED[c]);
  }
  for (let i = 0; i < attachments.length; i++) {
    const text = attachments[i].text;
    for (let c = 0; c < SCORED.length; c++) totals[SCORED[c]] += textScore(text, SCORED[c]);
  }
  // A value introduced on a `+` diff line that shows up in error text is strong config evidence.
  const diffHits = entriesMatchingDiff(entries, attachments).length;
  if (diffHits > 0) totals.config += Math.max(8, diffHits * 3);

  const out: CategoryScore[] = [];
  for (let i = 0; i < SCORED.length; i++) if (totals[SCORED[i]] > 0) out.push({ category: SCORED[i], score: totals[SCORED[i]] });
  out.sort((a, b) => (b.score !== a.score ? b.score - a.score : orderIndex(a.category) - orderIndex(b.category)));
  return out;
}

export interface RankedCategory {
  category: Category;
  confidence: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Up to `max` ranked categories with confidence = clamp(score share, 0.05..0.95);
 * each confidence is strictly lower than the previous one. No signal -> 'other' at 0.2.
 */
export function rankCategories(scores: CategoryScore[], max = 3): RankedCategory[] {
  if (scores.length === 0) return [{ category: 'other', confidence: 0.2 }];
  const top = scores.slice(0, max);
  let total = 0;
  for (let i = 0; i < scores.length; i++) total += scores[i].score;
  const out: RankedCategory[] = [];
  for (let i = 0; i < top.length; i++) {
    let conf = round2(Math.min(0.95, Math.max(0.05, top[i].score / total)));
    if (i > 0) {
      const prev = out[i - 1].confidence;
      if (conf >= prev) conf = round2(prev - 0.01);
      if (conf < 0.01) break;
    }
    out.push({ category: top[i].category, confidence: conf });
  }
  return out;
}

function compareTs(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

function uniqueServices(entries: EntryView[], filter: (e: EntryView) => boolean): string[] {
  const out: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const s = entries[i].service;
    if (s !== null && s !== '' && filter(entries[i]) && out.indexOf(s) < 0) out.push(s);
  }
  return out;
}

/** Error services with platform components and (when an app also errors) datastores removed. */
export function candidateServices(entries: EntryView[]): string[] {
  let candidates = uniqueServices(entries, (e) => e.isError);
  if (candidates.length === 0) candidates = uniqueServices(entries, isProblem);
  if (candidates.length === 0) candidates = uniqueServices(entries, () => true);
  const nonPlatform = candidates.filter((s) => !isPlatformService(s));
  if (nonPlatform.length > 0) candidates = nonPlatform;
  const apps = candidates.filter((s) => !isDatastoreService(s));
  if (apps.length > 0) candidates = apps;
  return candidates;
}

/** Earliest entry (by timestamp, then input order) matching `pred`. */
function earliest(entries: EntryView[], pred: (e: EntryView) => boolean): EntryView | null {
  let best: EntryView | null = null;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!pred(e)) continue;
    if (best === null || compareTs(e.timestamp, best.timestamp) < 0) best = e;
  }
  return best;
}

/**
 * Picks the service most likely at fault for `category`:
 * error services minus platform/datastore -> change event before the first error ->
 * earliest entry matching the category -> most errors -> file order.
 */
export function selectService(category: Category, entries: EntryView[], fallback: string[] = []): string {
  const candidates = candidateServices(entries);
  if (candidates.length === 0) {
    const fb = fallback.filter((s) => !isPlatformService(s));
    return fb[0] ?? fallback[0] ?? 'unknown';
  }
  if (candidates.length === 1) return candidates[0];
  const isCandidate = (e: EntryView): boolean => e.service !== null && candidates.indexOf(e.service) >= 0;

  const firstError = earliest(entries, (e) => e.isError);
  const firstErrorTs = firstError ? firstError.timestamp : null;
  const change = earliest(
    entries,
    (e) => isCandidate(e) && isChangeEvent(e) && e.timestamp !== null && (firstErrorTs === null || e.timestamp < firstErrorTs),
  );
  if (change && change.service !== null) return change.service;

  if (category !== 'other') {
    const hit = earliest(entries, (e) => isCandidate(e) && textScore(e.text, category) > 0);
    if (hit && hit.service !== null) return hit.service;
  }

  const counts: Record<string, number> = {};
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.isError && isCandidate(e)) counts[e.service as string] = (counts[e.service as string] ?? 0) + 1;
  }
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) if ((counts[candidates[i]] ?? 0) > (counts[best] ?? 0)) best = candidates[i];
  if ((counts[best] ?? 0) > (counts[candidates[0]] ?? 0)) return best;

  // File order: the service seen in the earliest file of the input.
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) if (files.indexOf(entries[i].file) < 0) files.push(entries[i].file);
  let pick = candidates[0];
  let pickRank = Infinity;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!isCandidate(e)) continue;
    const rank = files.indexOf(e.file);
    if (rank < pickRank) {
      pickRank = rank;
      pick = e.service as string;
    }
  }
  return pick;
}

export function toEvidence(e: EntryView): Evidence {
  const line = Number.isInteger(e.line) && e.line >= 1 ? e.line : 1;
  return { file: String(e.file), line, excerpt: String(e.text).slice(0, 300) };
}

/** Up to `max` evidence items for `category`, preferring `service` and problem entries. */
export function evidenceFor(category: Category, entries: EntryView[], service: string, max = 3): Evidence[] {
  const matching = category === 'other'
    ? entries.filter(isProblem)
    : entries.filter((e) => textScore(e.text, category) > 0 || (category === 'config' && isChangeEvent(e)));
  const ordered = matching
    .filter((e) => e.service === service)
    .concat(matching.filter((e) => e.service !== service));
  let picked = ordered.slice(0, max);
  if (picked.length === 0) picked = entries.filter((e) => e.service === service && isProblem(e)).slice(0, max);
  if (picked.length === 0) picked = entries.filter(isProblem).slice(0, max);
  if (picked.length === 0) picked = entries.slice(0, max);
  if (picked.length === 0) return [{ file: 'input', line: 1, excerpt: 'no log entries were provided' }];
  return picked.map(toEvidence);
}

function firstLine(text: string, max = 140): string {
  const line = text.split('\n')[0];
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

/** One-sentence summary for a hypothesis. */
export function summaryFor(category: Category, service: string, evidence: Evidence[], changedKeys: string[]): string {
  let base: string;
  switch (category) {
    case 'certificate':
      base = `TLS certificate problem at ${service}: handshakes fail because a certificate is expired or rejected.`;
      break;
    case 'disk':
      base = `${service} ran out of disk space, so writes fail with "no space left on device".`;
      break;
    case 'memory':
      base = `${service} exceeds its memory limit and is killed or fails with out-of-memory errors.`;
      break;
    case 'resource-exhaustion':
      base = `${service} exhausted a shared resource (connection slots or pool), so requests cannot get a connection.`;
      break;
    case 'dependency':
      base = `${service} is throttled or failing on an upstream dependency (rate limit / HTTP 429).`;
      break;
    case 'config':
      base = changedKeys.length > 0
        ? `A configuration change (${changedKeys.slice(0, 3).join(', ')}) broke ${service}; errors start after the change.`
        : `A configuration change broke ${service}; errors start after the change.`;
      break;
    default:
      base = `Unclassified errors in ${service}; no known failure pattern matched.`;
  }
  const first = evidence[0];
  return first && first.excerpt ? base + ' First signal: "' + firstLine(first.excerpt) + '"' : base;
}

export interface FixTemplate {
  title: string;
  steps: string[];
  risk: Risk;
}

/** Generic fix steps per category, mentioning the evidence service. */
export function fixTemplate(category: Category, service: string, changedKeys: string[]): FixTemplate {
  switch (category) {
    case 'certificate':
      return {
        title: `Renew and redeploy the TLS certificate used by ${service}`,
        steps: [
          `Check the certificate served by ${service} (openssl s_client -connect <host>:<port> | openssl x509 -noout -dates).`,
          'Issue or renew the certificate and install it with the full chain.',
          `Reload ${service} and any proxy that pins or verifies the upstream certificate.`,
          'Fix the auto-renewal job and add an alert for certificates expiring within 14 days.',
        ],
        risk: 'low',
      };
    case 'disk':
      return {
        title: `Free disk space on the volume used by ${service}`,
        steps: [
          'Find what filled the volume (df -h; du -xh --max-depth=2 on the mount point).',
          `Remove or move the large files written by ${service} and re-enable their cleanup.`,
          'Restart services that crashed on write errors and check data integrity.',
          'Add disk usage alerts and separate volumes or quotas for bulk jobs.',
        ],
        risk: 'medium',
      };
    case 'memory':
      return {
        title: `Stop ${service} from exceeding its memory limit`,
        steps: [
          `Confirm the OOM kills and memory growth of ${service} from the evidence lines.`,
          'Find unbounded in-memory caches or buffers and bound them (size limit, LRU, TTL) or stream data instead.',
          'Temporarily raise the memory limit or lower concurrency to stop the crash loop.',
          'Add a memory usage alert below the hard limit.',
        ],
        risk: 'medium',
      };
    case 'resource-exhaustion':
      return {
        title: `Bring ${service} connection usage back under the server limit`,
        steps: [
          `Compute the total connections ${service} can open (workers x pool size) and compare with the server limit.`,
          'Reduce workers or per-worker pool size, or put a connection pooler in front of the database.',
          `Roll back the change that increased ${service} concurrency if it is recent.`,
          'Alert when connection usage passes 80% of the limit.',
        ],
        risk: 'medium',
      };
    case 'dependency':
      return {
        title: `Throttle ${service} calls to the rate-limited upstream`,
        steps: [
          `Honor Retry-After and use exponential backoff with jitter in ${service}.`,
          'Add a client-side rate limiter below the upstream quota.',
          'Pause or spread large batch jobs, then replay dead-lettered jobs slowly.',
          'Ask the provider for a higher quota if the load is expected.',
        ],
        risk: 'low',
      };
    case 'config':
      return {
        title: changedKeys.length > 0
          ? `Revert the ${changedKeys.slice(0, 3).join(', ')} change for ${service}`
          : `Revert the recent configuration change for ${service}`,
        steps: [
          `Compare the configuration ${service} runs with the last known good version.`,
          changedKeys.length > 0
            ? `Restore the previous value of ${changedKeys.slice(0, 3).join(', ')} and redeploy ${service}.`
            : `Roll back the latest release or config change of ${service}.`,
          `Verify ${service} reconnects and errors stop.`,
          'Add a startup check that validates dependent endpoints before the rollout continues.',
        ],
        risk: 'low',
      };
    default:
      return {
        title: `Investigate the errors in ${service}`,
        steps: [
          `Read the first error lines of ${service} and any stack traces around them.`,
          'Check recent deploys and config changes for that time window.',
          'Add more context to the logs if the cause is still unclear.',
        ],
        risk: 'low',
      };
  }
}

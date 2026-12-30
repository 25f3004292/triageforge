// Collapses repeated log lines (same file, service, level and normalized text) into one
// entry view with a repeat count, so fewer tokens reach the agents. Pure, no I/O.
import type { EntryView } from '../agents/types.ts';

const MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';
const ISO_TS = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const SYSLOG_TS = new RegExp(MONTH + '\\s+\\d{1,2}\\s+\\d{2}:\\d{2}:\\d{2}', 'g');
const NGINX_TS = new RegExp('\\d{2}/' + MONTH + '/\\d{4}:\\d{2}:\\d{2}:\\d{2}(?:\\s*[+-]\\d{4})?', 'g');
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX = /\b(?:0x)?[0-9a-f]{8,}\b/gi;
const DIGITS = /\d+/g;

/** The text with timestamps, UUIDs, long hex runs and numbers replaced, whitespace collapsed. */
export function normalizeLine(text: string): string {
  return text
    .replace(ISO_TS, '<ts>')
    .replace(NGINX_TS, '<ts>')
    .replace(SYSLOG_TS, '<ts>')
    .replace(UUID, '<uuid>')
    .replace(HEX, '<hex>')
    .replace(DIGITS, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

function groupKey(v: EntryView): string {
  return [v.file, v.service ?? '', v.level, v.isError ? '1' : '0', normalizeLine(v.text)].join('\u0000');
}

/**
 * Groups views by file + service + level + isError + normalized text (anywhere in the list).
 * The first occurrence is kept unchanged; a group of 2 or more gets `repeats`. Output is in
 * first-occurrence order and the input is not changed.
 */
export function collapseRepeats(views: EntryView[]): EntryView[] {
  const groups = new Map<string, { first: EntryView; count: number; last: EntryView }>();
  for (const v of views) {
    const key = groupKey(v);
    const g = groups.get(key);
    if (g) {
      g.count += 1;
      g.last = v;
    } else {
      groups.set(key, { first: v, count: 1, last: v });
    }
  }
  const out: EntryView[] = [];
  for (const g of groups.values()) {
    out.push(g.count < 2 ? g.first : { ...g.first, repeats: { count: g.count, lastLine: g.last.line, lastTimestamp: g.last.timestamp } });
  }
  return out;
}

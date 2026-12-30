// Input sanitizer: strips BOM, ANSI escape sequences and control characters
// from uploaded log text, normalises line endings, truncates over-long lines,
// makes file names safe, and enforces per-file and total size limits.
// Clean input always comes back byte-identical.

export interface InputLimits {
  maxFiles: number;
  maxFileChars: number;
  maxTotalChars: number;
  maxLineChars: number;
  maxNameChars: number;
}

export const DEFAULT_LIMITS: InputLimits = {
  maxFiles: 20,
  maxFileChars: 2_000_000,
  maxTotalChars: 10_000_000,
  maxLineChars: 4000,
  maxNameChars: 120,
};

export interface SanitizeReport {
  droppedFiles: number;
  truncatedFiles: number;
  truncatedLines: number;
  controlCharsRemoved: number;
  renamed: { from: string; to: string }[];
}

export interface SanitizedFile {
  name: string;
  content: string;
}

export interface SanitizedText {
  text: string;
  /** Characters removed: BOM, ANSI sequences and control characters. */
  controlCharsRemoved: number;
  truncatedLines: number;
}

export const LINE_TRUNCATION_MARKER = ' …[truncated]';

// ANSI CSI (ESC [ ... final, or 8-bit CSI) and OSC (ESC ] ... BEL | ESC \).
const ANSI_RE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?/g;
// NUL, C0 (except tab, LF, CR), DEL and C1 controls.
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const NEEDS_STRIP_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

function cutAt(line: string, max: number): string {
  let end = Math.max(0, max);
  // Do not split a surrogate pair.
  const code = line.charCodeAt(end - 1);
  if (end > 0 && code >= 0xd800 && code <= 0xdbff) end -= 1;
  return line.slice(0, end);
}

/** Cleans one file's text. Clean text comes back byte-identical. */
export function sanitizeText(text: string, maxLineChars: number = DEFAULT_LIMITS.maxLineChars): SanitizedText {
  let out = text;
  let removed = 0;
  if (out.charCodeAt(0) === 0xfeff) {
    out = out.slice(1);
    removed += 1;
  }
  if (NEEDS_STRIP_RE.test(out)) {
    const before = out.length;
    out = out.replace(ANSI_RE, '').replace(CONTROL_RE, '');
    removed += before - out.length;
  }
  if (out.includes('\r')) out = out.replace(/\r\n?/g, '\n');

  let truncatedLines = 0;
  const lines = out.split('\n');
  if (lines.some((line) => line.length > maxLineChars)) {
    out = lines
      .map((line) => {
        if (line.length <= maxLineChars) return line;
        truncatedLines += 1;
        return cutAt(line, maxLineChars) + LINE_TRUNCATION_MARKER;
      })
      .join('\n');
  }
  return { text: out, controlCharsRemoved: removed, truncatedLines };
}

function splitExt(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return { stem: name, ext: '' };
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

function capName(stem: string, ext: string, maxChars: number): string {
  if (stem.length + ext.length <= maxChars) return stem + ext;
  if (ext.length >= maxChars) return (stem + ext).slice(0, maxChars);
  return stem.slice(0, maxChars - ext.length) + ext;
}

/** Makes one file name safe. Clean names stay unchanged. */
export function sanitizeFileName(name: string, index: number, maxChars: number = DEFAULT_LIMITS.maxNameChars): string {
  const segments = name.split(/[\\/]/);
  const base = (segments[segments.length - 1] ?? '').replace(/^\.+/, '');
  let mapped = '';
  for (const ch of base) mapped += /^[A-Za-z0-9._-]$/.test(ch) ? ch : '_';
  if (mapped === '') return `file${index + 1}.log`;
  const { stem, ext } = splitExt(mapped);
  return capName(stem, ext, maxChars);
}

function dedupeName(name: string, taken: Set<string>, maxChars: number): string {
  if (!taken.has(name)) return name;
  const { stem, ext } = splitExt(name);
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = capName(stem.slice(0, Math.max(1, maxChars - ext.length - suffix.length)) + suffix, ext, maxChars);
    if (!taken.has(candidate)) return candidate;
  }
}

function isFile(item: unknown): item is SanitizedFile {
  if (typeof item !== 'object' || item === null) return false;
  const record = item as Record<string, unknown>;
  return typeof record.name === 'string' && typeof record.content === 'string';
}

/** Validates, cleans and limits an uploaded file list. */
export function sanitizeFiles(
  files: unknown,
  limits: Partial<InputLimits> = {},
): { files: SanitizedFile[]; report: SanitizeReport } {
  const lim: InputLimits = { ...DEFAULT_LIMITS, ...limits };
  const report: SanitizeReport = {
    droppedFiles: 0,
    truncatedFiles: 0,
    truncatedLines: 0,
    controlCharsRemoved: 0,
    renamed: [],
  };
  const out: SanitizedFile[] = [];
  if (!Array.isArray(files)) return { files: out, report };

  const taken = new Set<string>();
  let total = 0;
  let stopped = false;
  for (const item of files) {
    if (!isFile(item) || stopped || out.length >= lim.maxFiles) {
      report.droppedFiles += 1;
      continue;
    }
    let content = item.content;
    let truncated = false;
    if (content.length > lim.maxFileChars) {
      content = cutAt(content, lim.maxFileChars);
      truncated = true;
    }
    const remaining = lim.maxTotalChars - total;
    if (remaining <= 0) {
      stopped = true;
      report.droppedFiles += 1;
      continue;
    }
    if (content.length > remaining) {
      content = cutAt(content, remaining);
      truncated = true;
      stopped = true;
    }
    total += content.length;
    if (truncated) report.truncatedFiles += 1;

    const cleaned = sanitizeText(content, lim.maxLineChars);
    report.controlCharsRemoved += cleaned.controlCharsRemoved;
    report.truncatedLines += cleaned.truncatedLines;

    const name = dedupeName(sanitizeFileName(item.name, out.length, lim.maxNameChars), taken, lim.maxNameChars);
    taken.add(name);
    if (name !== item.name) report.renamed.push({ from: item.name, to: name });
    out.push({ name, content: cleaned.text });
  }
  return { files: out, report };
}

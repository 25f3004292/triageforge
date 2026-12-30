// Applies the fix proposer's find/replace edits to in-memory text files. Pure: no I/O, never throws.
import { INJECTION_PLACEHOLDER } from '../guardrails/injection.ts';
import { LINE_TRUNCATION_MARKER } from '../guardrails/sanitize.ts';
import type { FixEdit } from '../schema/schemas.ts';
import { normalizeSourcePath } from '../tools/sourceFiles.ts';

/** A text file with a '/'-separated relative path. */
export interface TextFile {
  path: string;
  content: string;
}

export interface ApplyEditsResult {
  /** Only the files whose content really changed, with their new content. */
  files: TextFile[];
  /** Paths of the changed files, in input order. */
  changed: string[];
  /** One plain message per edit that was not applied. */
  errors: string[];
}

const BOM = '﻿';
const MASK_PLACEHOLDER = /\[(?:SECRET|EMAIL|IP)_\d+\]/;
const TRUNCATION = LINE_TRUNCATION_MARKER.trim();

/** True when s holds a masking, injection-filter or truncation placeholder (text the model never saw as real code). */
export function containsPlaceholder(s: string): boolean {
  if (typeof s !== 'string') return false;
  return MASK_PLACEHOLDER.test(s) || s.includes(INJECTION_PLACEHOLDER) || s.includes(TRUNCATION);
}

/** Number of times needle occurs in text (overlapping matches counted), stopping at 2. */
function occurrences(text: string, needle: string): number {
  let n = 0;
  let at = text.indexOf(needle);
  while (at >= 0 && n < 2) {
    n++;
    at = text.indexOf(needle, at + 1);
  }
  return n;
}

/** True when e has a non-empty file, a non-empty find text and a replace text. */
export function isEdit(e: unknown): e is FixEdit {
  if (e === null || typeof e !== 'object') return false;
  const { file, find, replace } = e as Record<string, unknown>;
  return typeof file === 'string' && file !== '' && typeof find === 'string' && find !== '' && typeof replace === 'string';
}

/**
 * Applies one well-formed edit to the current text of its file: rejects placeholders, keeps a BOM and
 * CRLF line endings, and requires the find text to occur exactly once. label prefixes the error.
 */
export function applyEditToText(current: string, edit: FixEdit, label: string): { text: string } | { error: string } {
  if (containsPlaceholder(edit.find) || containsPlaceholder(edit.replace)) {
    return { error: `${label}: contains a masked or filtered placeholder; not applied.` };
  }
  const bom = current.startsWith(BOM) ? BOM : '';
  const body = bom === '' ? current : current.slice(1);
  let find = edit.find;
  let replace = edit.replace;
  if (body.includes('\r\n') && !find.includes('\r')) {
    find = find.replace(/\n/g, '\r\n');
    replace = replace.replace(/\r?\n/g, '\r\n');
  }
  const count = occurrences(body, find);
  if (count !== 1) {
    return {
      error: count === 0
        ? `${label}: the text to replace was not found in ${edit.file}.`
        : `${label}: the text to replace occurs more than once in ${edit.file}.`,
    };
  }
  const pos = body.indexOf(find);
  return { text: bom + body.slice(0, pos) + replace + body.slice(pos + find.length) };
}

/** Applies the edits in order to the current text of each file; an edit that cannot be applied is reported and skipped. */
export function applyEditsToFiles(files: TextFile[], edits: FixEdit[]): ApplyEditsResult {
  const errors: string[] = [];
  const list: TextFile[] = Array.isArray(files)
    ? files.filter((f): f is TextFile => f !== null && typeof f === 'object' && typeof f.path === 'string' && typeof f.content === 'string')
    : [];
  const normalized = list.map((f) => normalizeSourcePath(f.path));
  // Current text of each file edited so far (index -> text).
  const texts = new Map<number, string>();

  (Array.isArray(edits) ? edits : []).forEach((edit, i) => {
    const label = `Edit ${i + 1}`;
    if (!isEdit(edit)) {
      errors.push(`${label}: needs a non-empty file, a non-empty find text and a replace text.`);
      return;
    }
    const want = normalizeSourcePath(edit.file);
    const at = want === null ? -1 : normalized.indexOf(want);
    if (at < 0) {
      errors.push(`${label}: ${edit.file} is not in the project.`);
      return;
    }
    const res = applyEditToText(texts.get(at) ?? list[at].content, edit, label);
    if ('error' in res) {
      errors.push(res.error);
      return;
    }
    texts.set(at, res.text);
  });

  const out: TextFile[] = [];
  list.forEach((f, i) => {
    const text = texts.get(i);
    if (text !== undefined && text !== f.content) out.push({ path: f.path, content: text });
  });
  if (out.length === 0 && errors.length === 0) errors.push('No edit changed any file.');
  return { files: out, changed: out.map((f) => f.path), errors };
}

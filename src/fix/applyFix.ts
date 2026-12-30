// "Fix it": applies the fix proposer's edits to the uploaded project zip and builds a new zip in which only the edited files change.
import type { FixEdit } from '../schema/schemas.ts';
import { readZip } from '../tools/zip.ts';
import type { ZipEntry } from '../tools/zip.ts';
import { writeZip } from '../tools/zipWrite.ts';
import { SOURCE_LIMITS, normalizeSourcePath } from '../tools/sourceFiles.ts';
import { applyEditToText, isEdit } from './applyEdits.ts';

export interface ApplyResult {
  /** The fixed zip; empty when no edit could be applied (see errors). */
  zip: Buffer;
  /** Entry paths (as stored in the zip) whose content changed. */
  changed: string[];
  /** One plain message per edit that was not applied. */
  errors: string[];
}

// ignoreBOM keeps a byte-order mark in the text, so the file is written back with it.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

/** The single top-level folder every safe entry sits in, or null. */
function sharedRoot(paths: (string | null)[]): string | null {
  const safe = paths.filter((p): p is string => p !== null);
  if (safe.length === 0) return null;
  const first = safe[0].split('/');
  if (first.length < 2) return null;
  const root = first[0];
  return safe.every((p) => p.startsWith(root + '/')) ? root : null;
}

/** Index of the zip entry an edit names: exact normalized path, else the path below the shared top folder. */
function findEntry(normalized: (string | null)[], root: string | null, file: string): number | 'none' | 'ambiguous' {
  const want = normalizeSourcePath(file);
  if (want === null) return 'none';
  const exact = normalized.flatMap((p, i) => (p === want ? [i] : []));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return 'ambiguous';
  if (root === null) return 'none';
  const below = normalized.flatMap((p, i) => (p !== null && p === root + '/' + want ? [i] : []));
  if (below.length === 1) return below[0];
  return below.length > 1 ? 'ambiguous' : 'none';
}

/**
 * Applies each edit whose file exists and whose find text occurs exactly once; every other entry keeps its exact bytes.
 * The find/replace step is the shared core in applyEdits.ts (placeholders rejected, BOM and CRLF kept).
 */
export function applyEditsToZip(zip: Uint8Array, edits: FixEdit[]): ApplyResult {
  const errors: string[] = [];
  let entries: ZipEntry[];
  try {
    entries = readZip(zip, { maxEntries: SOURCE_LIMITS.maxZipEntries, maxUncompressed: SOURCE_LIMITS.maxZipUncompressed });
  } catch (err) {
    return { zip: Buffer.alloc(0), changed: [], errors: [`The zip cannot be read (${err instanceof Error ? err.message : String(err)}).`] };
  }
  const normalized = entries.map((e) => normalizeSourcePath(e.path));
  const root = sharedRoot(normalized);
  // Current text of each entry that has been edited so far (entry index -> text).
  const texts = new Map<number, string>();

  (Array.isArray(edits) ? edits : []).forEach((edit, i) => {
    const label = `Edit ${i + 1}`;
    if (!isEdit(edit)) {
      errors.push(`${label}: needs a non-empty file, a non-empty find text and a replace text.`);
      return;
    }
    const at = findEntry(normalized, root, edit.file);
    if (at === 'none') {
      errors.push(`${label}: ${edit.file} is not in the zip.`);
      return;
    }
    if (at === 'ambiguous') {
      errors.push(`${label}: ${edit.file} matches more than one file in the zip.`);
      return;
    }
    let text = texts.get(at);
    if (text === undefined) {
      try {
        text = utf8.decode(entries[at].data);
      } catch {
        errors.push(`${label}: ${edit.file} is not a UTF-8 text file.`);
        return;
      }
    }
    const res = applyEditToText(text, edit, label);
    if ('error' in res) {
      errors.push(res.error);
      return;
    }
    texts.set(at, res.text);
  });

  const changed: number[] = [];
  const out = entries.map((e, i) => {
    const text = texts.get(i);
    if (text === undefined) return { path: e.path, data: e.data };
    const data = encoder.encode(text);
    if (!Buffer.from(data).equals(Buffer.from(e.data))) changed.push(i);
    return { path: e.path, data };
  });
  if (changed.length === 0) {
    if (errors.length === 0) errors.push('No edit changed any file.');
    return { zip: Buffer.alloc(0), changed: [], errors };
  }
  return { zip: writeZip(out), changed: changed.map((i) => entries[i].path), errors };
}

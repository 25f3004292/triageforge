// Minimal .zip reader (no dependencies): reads the end-of-central-directory record
// and the central directory, then each entry's data. Supports stored (0) and
// deflate (8) entries; skips folders and encrypted entries. Malformed files, zip64
// and anything over the limits throw Error('bad zip: ...'). The zip-bomb guard
// counts the real inflated bytes, not only the sizes the zip declares.
// Each entry's CRC32 is checked against the central directory (zlib.crc32, Node >=22.2).
import { crc32, inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const EOCD64_LOCATOR_SIG = 0x07064b50;
const CDH_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;

export interface ZipLimits {
  maxEntries: number;
  maxUncompressed: number;
}

export interface ZipEntry {
  path: string;
  data: Uint8Array;
}

function bad(reason: string): Error {
  return new Error('bad zip: ' + reason);
}

function findEocd(view: DataView): number {
  const len = view.byteLength;
  if (len < EOCD_MIN) throw bad('file is too short');
  const stop = Math.max(0, len - EOCD_MIN - MAX_COMMENT);
  for (let i = len - EOCD_MIN; i >= stop; i--) {
    if (view.getUint32(i, true) !== EOCD_SIG) continue;
    const commentLen = view.getUint16(i + 20, true);
    if (i + EOCD_MIN + commentLen <= len) return i;
  }
  throw bad('no end-of-central-directory record');
}

const utf8 = new TextDecoder('utf-8');

/** Reads every file entry of a zip archive. */
export function readZip(buf: Uint8Array, limits: ZipLimits): ZipEntry[] {
  if (!(buf instanceof Uint8Array)) throw bad('input is not bytes');
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const eocd = findEocd(view);
  if (eocd >= 20 && view.getUint32(eocd - 20, true) === EOCD64_LOCATOR_SIG) throw bad('zip64 is not supported');
  const diskNo = view.getUint16(eocd + 4, true);
  const cdDisk = view.getUint16(eocd + 6, true);
  const diskEntries = view.getUint16(eocd + 8, true);
  const total = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw bad('zip64 is not supported');
  if (diskNo !== 0 || cdDisk !== 0 || diskEntries !== total) throw bad('multi-disk archives are not supported');
  if (total > limits.maxEntries) throw bad(`too many entries (${total}, limit ${limits.maxEntries})`);
  if (cdOffset + cdSize > eocd) throw bad('central directory is out of range');

  const out: ZipEntry[] = [];
  let inflated = 0;
  let p = cdOffset;
  for (let n = 0; n < total; n++) {
    if (p + 46 > eocd || view.getUint32(p, true) !== CDH_SIG) throw bad('broken central directory');
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const crc = view.getUint32(p + 16, true);
    const compSize = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    if (compSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) throw bad('zip64 is not supported');
    const nameStart = p + 46;
    if (nameStart + nameLen > eocd) throw bad('broken central directory');
    const path = utf8.decode(buf.subarray(nameStart, nameStart + nameLen));
    p = nameStart + nameLen + extraLen + commentLen;
    if (p > eocd) throw bad('broken central directory');

    if (path.endsWith('/') || path.endsWith('\\')) continue;
    if ((flags & 0x1) !== 0) continue;
    if (method !== 0 && method !== 8) throw bad(`unsupported compression method ${method} for ${path}`);

    if (localOffset + 30 > buf.byteLength || view.getUint32(localOffset, true) !== LFH_SIG) throw bad(`broken local header for ${path}`);
    const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.byteLength) throw bad(`data of ${path} is out of range`);
    const raw = buf.subarray(dataStart, dataEnd);

    const remaining = limits.maxUncompressed - inflated;
    if (size > remaining) throw bad(`uncompressed size is over the limit (${limits.maxUncompressed} bytes)`);
    let data: Uint8Array;
    if (method === 0) {
      if (compSize !== size) throw bad(`stored entry ${path} has mismatched sizes`);
      data = raw;
    } else {
      try {
        // One byte over the remaining budget is allowed through so that "too large" can be told apart.
        data = inflateRawSync(raw, { maxOutputLength: Math.max(1, remaining + 1) });
      } catch (err) {
        const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
        if (code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
          throw bad(`uncompressed size is over the limit (${limits.maxUncompressed} bytes)`);
        }
        throw bad(`cannot inflate ${path} (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    inflated += data.byteLength;
    if (inflated > limits.maxUncompressed) throw bad(`uncompressed size is over the limit (${limits.maxUncompressed} bytes)`);
    if (crc32(data) >>> 0 !== crc) throw bad(`crc mismatch in ${path}`);
    out.push({ path, data });
  }
  return out;
}

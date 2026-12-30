// FNV-1a 32-bit hash, used for deterministic run ids.

/** Returns the FNV-1a hash of `str` (UTF-16 code units) as 8 lowercase hex chars. */
export function fnv1a(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

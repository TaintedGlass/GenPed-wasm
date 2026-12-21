/**
 * Caps on the bytes one import may materialise in memory.
 *
 * A pedigree, VCF or gzip bomb is read whole before parsing, so an unbounded
 * file can exhaust the tab before any format check gets to run. The limits are
 * generous for real charts and genomic exports, and small enough that a bad
 * pick fails with a sentence instead of a crash. They are kept in one place so
 * the chart importer and the genomic importer refuse at the same size.
 */

/** Largest file read from disk in one import (100 MiB). */
export const MAX_IMPORT_BYTES = 100 * 1024 * 1024;

/**
 * Largest payload after decompression (256 MiB).
 *
 * gzip can expand a few kilobytes into gigabytes, so the compressed file's
 * own size is not a bound on what the parser would see.
 */
export const MAX_IMPORT_TEXT_BYTES = 256 * 1024 * 1024;

// Binary units: the divisor below is 1024, so the label must say so. A decimal
// "MB" label on a MiB count understates the limit by ~5%.
const UNITS = ['B', 'KiB', 'MiB', 'GiB'] as const;

/** A byte count for an error sentence: "12.3 MiB", not "12,897,484". */
export function formatImportBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  for (;;) {
    const rounded = unit === 0 ? Math.round(value) : Math.round(value * 10) / 10;
    // The unit is promoted on the rounded value: 1,048,570 bytes is 1024 KiB
    // after rounding, which must print as 1 MiB, not 1024 KiB.
    if (rounded < 1024 || unit === UNITS.length - 1) return `${rounded} ${UNITS[unit]}`;
    value /= 1024;
    unit += 1;
  }
}

/**
 * The sentence refusing an oversized file, or null when it fits.
 *
 * `name` is the user's file name: naming what they picked is clearer than a
 * generic "the file".
 */
export function importTooLarge(
  name: string,
  size: number,
  limit = MAX_IMPORT_BYTES,
): string | null {
  if (size <= limit) return null;
  return `“${name}” is ${formatImportBytes(size)}, larger than the ${formatImportBytes(limit)} this app can read in one import. Split it or export a smaller region.`;
}

/** The sentence refusing a decompressed payload larger than the cap. */
export function decompressedTooLarge(limit = MAX_IMPORT_TEXT_BYTES): string {
  return `The decompressed file is larger than ${formatImportBytes(limit)}. Unzip it yourself and import a smaller region.`;
}

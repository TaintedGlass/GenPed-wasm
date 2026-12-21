/**
 * File formats the importer can read.
 *
 * Reading a file is the only step that touches bytes and the browser's
 * decompression stream; everything after it works on text. Keeping that split
 * here means a new container (gzip, zip, …) never reaches the mapping or the UI.
 */

import {
  decompressedTooLarge,
  importTooLarge,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_TEXT_BYTES,
} from '../utils/importSize';
import { at } from '../utils/at';

export type ImportFormat = 'auto' | 'csv' | 'tsv' | 'vcf' | 'vcf.gz' | 'plink';

export interface FormatOption {
  id: ImportFormat;
  label: string;
  hint: string;
  accept: string;
}

/**
 * The formats the picker offers. `custom` is not a format: it is a table whose
 * header the user maps by hand, so it uses the CSV/TSV entry plus a mapping.
 */
export const FORMAT_OPTIONS: FormatOption[] = [
  {
    id: 'auto',
    label: 'Detect automatically',
    hint: 'Reads VCF, PLINK .raw, CSV or TSV from the file itself. Gzipped files are unpacked first.',
    accept: '.vcf,.vcf.gz,.gz,.csv,.tsv,.tab,.txt,.raw',
  },
  {
    id: 'csv',
    label: 'CSV table',
    hint: 'Comma-separated with a header row. Wide (one column per sample) or long (one row per call).',
    accept: '.csv,.txt',
  },
  {
    id: 'tsv',
    label: 'TSV table',
    hint: 'Tab-separated with a header row. Wide or long, same as CSV.',
    accept: '.tsv,.tab,.txt',
  },
  {
    id: 'vcf',
    label: 'VCF',
    hint: 'Variant Call Format text. Samples are the columns after FORMAT in the #CHROM line.',
    accept: '.vcf',
  },
  {
    id: 'vcf.gz',
    label: 'VCF.gz',
    hint: 'Gzipped VCF, decompressed in this browser. Nothing is uploaded.',
    accept: '.vcf.gz,.gz',
  },
  {
    id: 'plink',
    label: 'PLINK .raw',
    hint: 'PLINK .raw single-file text export (one row per sample, one column per variant). Binary .bed/.bim/.fam files are not supported.',
    accept: '.raw',
  },
];

export interface ReadImportFileResult {
  text: string;
  kind: 'vcf' | 'table' | 'plink';
  fileName: string;
}

/** `1f 8b` is the gzip magic number; a name ending in .gz is not proof. */
function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * True when the decoded text cannot be the genomic text this importer reads.
 *
 * A NUL never appears in text. U+FFFD means the bytes were not valid UTF-8, and
 * the other C0 controls (except tab, CR and LF) are not text either. Rejecting
 * them here beats importing a binary file as a table full of replacement
 * characters.
 */
function looksBinary(text: string): boolean {
  return /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/.test(text);
}

function gzipError(detail = 'it is not a valid gzip stream'): Error {
  return new Error(`The gzip data could not be decompressed: ${detail}.`);
}

/** Little-endian u32: the gzip trailer stores CRC-32 and ISIZE this way. */
function u32le(bytes: Uint8Array, index: number): number {
  return (
    (at(bytes, index) |
      (at(bytes, index + 1) << 8) |
      (at(bytes, index + 2) << 16) |
      (at(bytes, index + 3) << 24)) >>>
    0
  );
}

let crcTable: Uint32Array | null = null;

/** Fold one chunk into a running CRC-32 (start `0xffffffff`, xor the result). */
function crc32Update(crc: number, chunk: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let value = n;
      for (let bit = 0; bit < 8; bit += 1) {
        value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      crcTable[n] = value >>> 0;
    }
  }
  let value = crc;
  for (let i = 0; i < chunk.length; i += 1) {
    value = at(crcTable, (value ^ at(chunk, i)) & 0xff) ^ (value >>> 8);
  }
  return value >>> 0;
}

/**
 * The length of the gzip member at `offset` when its own header states it.
 *
 * BGZF, the container of almost every real .vcf.gz written by bcftools or
 * tabix, is a series of independent gzip members whose `BC` extra subfield
 * stores the block size. That is the only exact member boundary available
 * without re-implementing inflate.
 */
function statedMemberSize(bytes: Uint8Array, offset: number): number | null {
  if ((at(bytes, offset + 3) & 0x04) === 0) return null;
  const xlen = at(bytes, offset + 10) | (at(bytes, offset + 11) << 8);
  const end = Math.min(offset + 12 + xlen, bytes.length);
  let i = offset + 12;
  while (i + 4 <= end) {
    const length = at(bytes, i + 2) | (at(bytes, i + 3) << 8);
    if (at(bytes, i) === 0x42 && at(bytes, i + 1) === 0x43 && length === 2 && i + 6 <= end) {
      return (at(bytes, i + 4) | (at(bytes, i + 5) << 8)) + 1;
    }
    i += 4 + length;
  }
  return null;
}

interface DecodedMember {
  chunks: Uint8Array[];
  /** Uncompressed bytes, and their CRC-32, of the member that was read. */
  size: number;
  crc: number;
  /** The decoder's error when it stopped before the end of its input. */
  error: unknown;
}

/**
 * A pull-based stream over `input` that enqueues views, never copies.
 *
 * The gzip reader used to wrap the remaining bytes in a Blob, which copies
 * them: a concatenated file of M members copied the whole tail once per
 * member (O(n·M) bytes). The views here share the input buffer, so the decoder
 * reads the same bytes with no copy at all.
 */
function byteStream(input: Uint8Array): ReadableStream<Uint8Array<ArrayBuffer>> {
  /** Larger than a gzip member, small enough that a view is cheap. */
  const CHUNK = 64 * 1024;
  let offset = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (offset >= input.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + CHUNK, input.length);
      // The views are over bytes read from a File, never a SharedArrayBuffer.
      controller.enqueue(input.subarray(offset, end) as Uint8Array<ArrayBuffer>);
      offset = end;
    },
  });
}

/**
 * Decode the first gzip member at the start of `input`.
 *
 * The platform decoder reads one member: given a concatenated file it either
 * stops at the member's end (ignoring the rest) or reports the rest as
 * trailing junk. Both are handled by keeping the chunks read so far and
 * letting the caller locate the next member from the trailer.
 */
async function decodeMember(
  input: Uint8Array,
  remaining: number,
  limit: number,
): Promise<DecodedMember> {
  const stream = byteStream(input).pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let crc = 0xffffffff;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > remaining) {
        await reader.cancel();
        // A distinct error, so no caller blames corrupt gzip for the cap.
        throw new RangeError(decompressedTooLarge(limit));
      }
      crc = crc32Update(crc, value);
      chunks.push(value);
    }
  } catch (cause) {
    if (cause instanceof RangeError) throw cause;
    // Release the input views: this member was not fully consumed.
    void reader.cancel().catch(() => {});
    return { chunks, size, crc: (crc ^ 0xffffffff) >>> 0, error: cause };
  }
  return { chunks, size, crc: (crc ^ 0xffffffff) >>> 0, error: null };
}

/**
 * Decompress a gzip file, member by member.
 *
 * A plain `DecompressionStream('gzip')` reads one member and rejects (or
 * drops) everything after it, so a BGZF .vcf.gz or a `cat a.gz b.gz` file
 * would import as its first block only. BGZF states each member's size in its
 * header; for other concatenated files the next member is found by matching
 * the previous member's CRC-32 and uncompressed size against the trailer in
 * front of a gzip magic.
 */
async function gunzip(bytes: Uint8Array, limit: number): Promise<string> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error(
      'This file is gzip-compressed, but this browser cannot decompress it. Unzip the file first, or use a browser that supports DecompressionStream.',
    );
  }
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let total = 0;
  let offset = 0;
  try {
    while (offset < bytes.length) {
      if (bytes[offset] !== 0x1f || bytes[offset + 1] !== 0x8b) {
        // Trailing bytes that are not a member: padding, which a single-member
        // decoder also ignored. Nothing is lost because it holds no member.
        break;
      }
      if (offset + 10 > bytes.length) throw gzipError('the gzip stream is truncated');
      if (bytes[offset + 2] !== 0x08) {
        throw gzipError('it uses an unsupported compression method');
      }
      const memberSize = statedMemberSize(bytes, offset);
      if (memberSize !== null) {
        const end = offset + memberSize;
        if (end > bytes.length) throw gzipError('the gzip stream is truncated');
        const member = await decodeMember(bytes.subarray(offset, end), limit - total, limit);
        if (member.error !== null) {
          throw gzipError(member.error instanceof Error ? member.error.message : undefined);
        }
        total += member.size;
        for (const chunk of member.chunks) parts.push(decoder.decode(chunk, { stream: true }));
        offset = end;
        continue;
      }
      // Member size unknown: decode what the platform reads as the first
      // member, then locate the next member from the trailer it just left.
      const member = await decodeMember(bytes.subarray(offset), limit - total, limit);
      total += member.size;
      for (const chunk of member.chunks) parts.push(decoder.decode(chunk, { stream: true }));
      let next = -1;
      let firstMagic = -1;
      for (let candidate = offset + 18; candidate + 8 <= bytes.length; candidate += 1) {
        if (bytes[candidate] !== 0x1f || bytes[candidate + 1] !== 0x8b || bytes[candidate + 2] !== 0x08) {
          continue;
        }
        if (firstMagic === -1) firstMagic = candidate;
        if (u32le(bytes, candidate - 4) === member.size && u32le(bytes, candidate - 8) === member.crc) {
          next = candidate;
          break;
        }
      }
      if (next !== -1) {
        offset = next;
        continue;
      }
      if (u32le(bytes, bytes.length - 4) === member.size && u32le(bytes, bytes.length - 8) === member.crc) {
        // The member just read ends the file.
        break;
      }
      if (firstMagic !== -1) {
        throw gzipError('a gzip member after the first one could not be read');
      }
      if (member.error !== null) {
        // The decoder failed and no readable member follows: the stream is
        // corrupt, so partial text must not be returned as a whole file.
        throw gzipError(member.error instanceof Error ? member.error.message : undefined);
      }
      // No member follows: the rest is padding, ignored as before.
      break;
    }
  } catch (cause) {
    if (cause instanceof RangeError) throw cause;
    throw cause instanceof Error && cause.message.startsWith('The gzip data')
      ? cause
      : gzipError(cause instanceof Error ? cause.message : undefined);
  }
  return parts.join('') + decoder.decode();
}

function looksLikeVcf(text: string): boolean {
  // The parser reads the whole preamble for `#CHROM`, so detection must too: a
  // long set of `##` headers must not make an explicit VCF choice fail.
  return /^##fileformat=VCF/m.test(text.slice(0, 4096)) || /^#CHROM\t/m.test(text);
}

/**
 * The first line that holds anything, without splitting the whole file.
 *
 * `text.split(/\r?\n/)` allocated one string per line of a file that can be
 * 100 MB, just to look at the first one; a CR-only file was one line and then
 * split on all whitespace. Scan from the first non-blank character to the end
 * of its line instead, and slice only that line.
 */
function firstContentLine(text: string): string {
  const first = /\S/.exec(text);
  if (!first) return '';
  const start = first.index;
  for (let i = start; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 10 || ch === 13) return text.slice(start, i);
  }
  return text.slice(start);
}

function looksLikePlink(text: string): boolean {
  const first = firstContentLine(text);
  const cells = first.split(/\s+/).map((cell) => cell.trim().replace(/^#/, '').toUpperCase());
  return cells.length >= 2 && cells[0] === 'FID' && cells[1] === 'IID';
}

/** How large an import may be, overridable so a test can pin the refusal. */
export interface ImportLimits {
  /** Bytes read from disk, before decompression. */
  fileBytes?: number;
  /** Bytes after decompression. */
  textBytes?: number;
}

/**
 * Read a file into text, gunzipping when needed, then detect what it holds.
 *
 * `format` is the user's choice; `auto` sniffs. A declared `vcf.gz` that is not
 * gzip is an error rather than a guess, and a declared VCF or PLINK file that
 * does not carry its header is an error rather than a table full of garbage.
 *
 * The file is read whole, so its size is checked first, and the gzip stream is
 * read chunk by chunk against a second cap: a small gzip file can expand into
 * gigabytes, and materialising that before parsing is the bomb this refuses.
 */
export async function readImportFile(
  file: File,
  format: ImportFormat,
  limits: ImportLimits = {},
): Promise<ReadImportFileResult> {
  const refused = importTooLarge(file.name, file.size, limits.fileBytes ?? MAX_IMPORT_BYTES);
  if (refused) throw new Error(refused);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const gzip = isGzip(bytes);

  if (format === 'vcf.gz' && !gzip) {
    throw new Error(
      `“${file.name}” is not gzip-compressed. Choose VCF for an uncompressed file, or upload the .vcf.gz file itself.`,
    );
  }

  let text: string;
  if (gzip) {
    text = await gunzip(bytes, limits.textBytes ?? MAX_IMPORT_TEXT_BYTES);
  } else {
    text = new TextDecoder('utf-8').decode(bytes);
  }
  text = text.replace(/^\uFEFF/, '');
  if (!text.trim()) throw new Error('The file is empty.');
  if (looksBinary(text)) {
    throw new Error(
      'This file looks binary or is not UTF-8 text. Choose the format that matches it, or export it as text first.',
    );
  }

  const fileName = file.name;
  if (format === 'plink') {
    if (!looksLikePlink(text)) {
      throw new Error(
        'This does not look like a PLINK .raw file: its header must start with FID and IID. Binary .bed/.bim/.fam files are not supported.',
      );
    }
    return { text, kind: 'plink', fileName };
  }
  if (format === 'vcf' || format === 'vcf.gz') {
    if (!looksLikeVcf(text)) {
      throw new Error('This does not look like a VCF file: no #CHROM header was found.');
    }
    return { text, kind: 'vcf', fileName };
  }
  if (format === 'csv' || format === 'tsv') {
    return { text, kind: 'table', fileName };
  }

  if (looksLikeVcf(text)) return { text, kind: 'vcf', fileName };
  if (looksLikePlink(text)) return { text, kind: 'plink', fileName };
  return { text, kind: 'table', fileName };
}

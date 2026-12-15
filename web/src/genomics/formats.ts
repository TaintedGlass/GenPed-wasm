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

async function gunzip(bytes: Uint8Array, limit: number): Promise<string> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error(
      'This file is gzip-compressed, but this browser cannot decompress it. Unzip the file first, or use a browser that supports DecompressionStream.',
    );
  }
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = new Blob([bytes.slice().buffer as ArrayBuffer])
      .stream()
      .pipeThrough(new DecompressionStream('gzip'));
  } catch (cause) {
    throw new Error(
      `The gzip data could not be decompressed: ${cause instanceof Error ? cause.message : 'it is not a valid gzip stream'}.`,
    );
  }
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  try {
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        // A distinct error, so the catch below does not blame corrupt gzip.
        throw new RangeError(decompressedTooLarge(limit));
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch (cause) {
    if (cause instanceof RangeError) throw cause;
    throw new Error(
      `The gzip data could not be decompressed: ${cause instanceof Error ? cause.message : 'it is not a valid gzip stream'}.`,
    );
  }
}

function looksLikeVcf(text: string): boolean {
  // The parser reads the whole preamble for `#CHROM`, so detection must too: a
  // long set of `##` headers must not make an explicit VCF choice fail.
  return /^##fileformat=VCF/m.test(text.slice(0, 4096)) || /^#CHROM\t/m.test(text);
}

function looksLikePlink(text: string): boolean {
  const first = text.split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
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

/**
 * The current view as CSV.
 *
 * Filters and sort are already computed for the table on screen, so the export
 * runs the same query the table ran and writes the same columns the table shows.
 * The leading `#` lines record what was asked for, because a CSV that outlives
 * the session otherwise loses the fact that it was filtered.
 */
import type { GenomicFilter } from './filters';
import { isObservedCall, type CallRow } from '../types/genomics';

/** Hard ceiling on one export, so a 60k-call dataset cannot lock the tab. */
export const EXPORT_LIMIT = 20_000;

/** C0 controls that never belong in text, plus the UTF-8 replacement character. */
const UNSAFE_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/g;

/**
 * Double a leading apostrophe run that sits before a guarded leader.
 *
 * The importer removes exactly one apostrophe from such a cell
 * (`unescapeFormulaGuard`), so a literal `'=x` has to be written `''=x` to come
 * back unchanged. Both writers' output is re-parsed, so both apply this; only
 * `csvCell` adds the guard itself on top.
 */
function protectLeadingApostrophes(text: string): string {
  const blanks = /^\s*/.exec(text)![0];
  const rest = text.slice(blanks.length);
  const apostrophes = /^'*/.exec(rest)![0].length;
  if (apostrophes === 0 || !/^[=+@|%-]/.test(rest.slice(apostrophes))) return text;
  return `${blanks}${"'".repeat(apostrophes + 1)}${rest.slice(apostrophes)}`;
}

/**
 * Quote a cell when it contains the delimiter, a quote or a line break.
 *
 * A raw writer has no spreadsheet guard: the guard exists only for files that
 * leave the app, and re-parsing a guarded cell would otherwise turn `-5` into
 * `'-5` for fields the parser does not unguard. It still escapes a literal
 * apostrophe run before a guarded leader, because re-parsing removes one.
 */
export function rawCell(value: unknown): string {
  const text = protectLeadingApostrophes(value === null || value === undefined ? '' : String(value));
  // A leading `#` would be read back as a comment line by `splitRecords`, so
  // a marker id like `#rs1` has to be quoted even though it holds no comma.
  const needsQuote = /[",\n\r]/.test(text) || text.startsWith('#');
  return needsQuote ? `"${text.replace(/"/g, '""')}"` : text;
}

export function rawLine(cells: readonly unknown[]): string {
  return cells.map(rawCell).join(',');
}

/** RFC 4180, plus the extra quoting the importer needs to read the file back. */
export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (typeof value === 'string') {
    // A control character or U+FFFD makes the file look binary to the importer;
    // \t is kept because it is ordinary whitespace in a label.
    text = text.replace(UNSAFE_TEXT, ' ');
    // A run of apostrophes before a guard leader is data, not the guard. Write
    // one more apostrophe than the value holds, so unescapeFormulaGuard can
    // count them back unambiguously (`'=x` → `''=x`, `''=x` → `'''=x`).
    text = protectLeadingApostrophes(text);
  }
  // A cell beginning with =, +, -, @, | or % is a formula to a spreadsheet
  // (| and % are DDE leaders in some locales). Labels are user text, so
  // neutralise the leading character; numbers are exempt. The guard sits
  // immediately before the formula character (after any leading blanks/tabs,
  // which Excel ignores when deciding).
  if (typeof value === 'string' && /^[=+@|%-]/.test(text.trimStart())) {
    const leading = text.slice(0, text.length - text.trimStart().length);
    text = `${leading}'${text.trimStart()}`;
  }
  // Quote when the delimiter, a quote or a line break needs it, when a leading
  // `#` would be read back as a comment line, or when leading/trailing
  // whitespace would otherwise be trimmed away on import.
  const needsQuote =
    /[",\n\r]/.test(text) || text.startsWith('#') || text !== text.trim();
  return needsQuote ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One physical line: embedded breaks would become extra rows or comments. */
function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ');
}

export function csvLine(cells: readonly unknown[]): string {
  return cells.map(csvCell).join(',');
}

/** The columns, in the order the table shows them. */
export const VIEW_COLUMNS = [
  'person',
  'label',
  'marker',
  'rsid',
  'gene',
  'chromosome',
  'position',
  'ref',
  'alt',
  'assembly',
  'status',
  'genotype',
  'quality',
] as const;

/**
 * A stored genotype in a form that survives a round trip.
 *
 * The store sorts alleles, so phasing is not recoverable from the letters. A
 * phased call is written with `|` separators, which the long parser reads back
 * as phased; an unphased call keeps the canonical form.
 */
function genotypeForExport(genotype: string | null, phased: boolean): string {
  if (!genotype || !phased) return genotype ?? '';
  if (/^[ACGTN]{2}$/.test(genotype)) return `${genotype[0]}|${genotype[1]}`;
  return genotype.replace(/[/|]/g, '|');
}

export interface ViewExportInput {
  rows: CallRow[];
  filter: GenomicFilter;
  /** How many rows the same filter matches in total, before the export cap. */
  total: number;
  datasetName: string | null;
  /** The name the view shows for a person, when it has one. */
  labelOf?: (individualId: string) => string;
  /** Sort description as the view has it, or null when the store order is used. */
  sort: string | null;
}

/** A one-line description of the filter that was in force. */
function describeFilter(filter: GenomicFilter): string {
  const parts: string[] = [];
  for (const [field, value] of Object.entries(filter)) {
    if (value === null || value === undefined || value === '') continue;
    parts.push(`${field}=${Array.isArray(value) ? value.join('|') : String(value)}`);
  }
  return parts.length > 0 ? parts.join(' ') : 'none';
}

export function viewToCsv(input: ViewExportInput): string {
  const lines: string[] = [];
  lines.push(`# GenPed genotype view, exported from the browser`);
  lines.push(`# dataset: ${oneLine(input.datasetName ?? 'unsaved')}`);
  lines.push(`# filter: ${oneLine(describeFilter(input.filter))}`);
  lines.push(`# sort: ${oneLine(input.sort ?? 'store order (marker, then position)')}`);
  lines.push(`# rows: ${input.rows.length} of ${input.total} matching`);
  if (input.rows.length < input.total) {
    lines.push(`# the file holds the first ${input.rows.length} matching calls, not all of them`);
  }
  lines.push('# a genotype call is not a diagnosis, and the absence of a call is not the absence of a variant');
  lines.push(csvLine(VIEW_COLUMNS));
  for (const row of input.rows) {
    lines.push(
      csvLine([
        row.call.individualId,
        input.labelOf?.(row.call.individualId) ?? row.call.individualId,
        row.call.markerId,
        row.marker?.rsid ?? '',
        row.call.gene ?? '',
        row.call.chromosome,
        row.call.position,
        row.marker?.ref ?? '',
        row.marker?.alt ?? '',
        row.marker?.assembly ?? '',
        row.call.status,
        isObservedCall(row.call)
          ? genotypeForExport(row.call.genotype, row.call.phased)
          : genotypeForExport(null, false),
        row.call.quality ?? '',
      ]),
    );
  }
  // Trailing newline, so the file ends like a text file and not mid-record.
  return `${lines.join('\n')}\n`;
}

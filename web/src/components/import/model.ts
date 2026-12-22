/**
 * Shared vocabulary of the import wizard: step and layout types, the field
 * table, and the mapping helpers every step and the container agree on.
 */
import type { ParsedImport } from '../../genomics/import';
import type { ImportFormat, ReadImportFileResult } from '../../genomics/formats';
import type { ColumnMapping, MappingSuggestion } from '../../genomics/mapping';
import type { ImportTemplate } from '../importIntent';

export type Step = 1 | 2 | 3 | 4;
export type FormatChoice = ImportFormat | 'custom';
export type MappingField = Exclude<keyof ColumnMapping, 'samples' | 'samplesMapped'>;
export type Layout = 'wide' | 'long';

export const STEP_LABELS = ['Source', 'Columns', 'Check', 'Import'] as const;

/** A detected source described to the user: the internal `kind` stays internal. */
export const SOURCE_KIND_LABELS: Record<ReadImportFileResult['kind'], string> = {
  vcf: 'VCF',
  table: 'delimited table',
  plink: 'PLINK .raw',
};

/** Sample rows step 4 mounts at once; the rest are added on request. */
export const SAMPLE_PAGE = 100;

export const FIELDS: { key: MappingField; label: string; required?: boolean }[] = [
  { key: 'chromosome', label: 'Chromosome', required: true },
  { key: 'position', label: 'Position', required: true },
  { key: 'rsid', label: 'rsID' },
  { key: 'markerId', label: 'Marker ID' },
  { key: 'gene', label: 'Gene' },
  { key: 'ref', label: 'Reference allele' },
  { key: 'alt', label: 'Alternate allele' },
  { key: 'assembly', label: 'Assembly' },
  { key: 'sample', label: 'Sample column' },
  { key: 'genotype', label: 'Genotype column' },
  { key: 'status', label: 'Status column' },
  { key: 'quality', label: 'Quality column' },
];

export const LONG_ONLY: MappingField[] = ['sample', 'genotype', 'status', 'quality'];

const METADATA_HEADERS = new Set(['filter', 'info', 'format']);

export function headerKey(value: string): string {
  return value.trim().replace(/^#/, '').toLowerCase();
}

export function isMetadata(column: string): boolean {
  return METADATA_HEADERS.has(headerKey(column));
}

export function claimedColumns(mapping: ColumnMapping): Set<string> {
  const claimed = new Set<string>();
  for (const field of FIELDS) {
    const value = mapping[field.key];
    if (value) claimed.add(headerKey(value));
  }
  for (const source of Object.keys(mapping.samples)) claimed.add(headerKey(source));
  return claimed;
}

export function unclaimedColumns(header: string[], mapping: ColumnMapping): string[] {
  const claimed = claimedColumns(mapping);
  return header.filter((column) => {
    const key = headerKey(column);
    return key && !claimed.has(key) && !METADATA_HEADERS.has(key);
  });
}

export function layoutOf(mapping: ColumnMapping): Layout {
  return mapping.sample || mapping.genotype ? 'long' : 'wide';
}

/** A null-prototype copy of a column -> label map: a column may be named "__proto__". */
export function copySamples(samples: Record<string, string>): Record<string, string> {
  return Object.assign(Object.create(null), samples);
}

/**
 * The mapping a pending parse was read with, reconstructed from the parse
 * itself for validation-only use. `validateParsed` consults the mapping only
 * to name columns nobody claimed, and the columns a parse consumed are
 * exactly the ones it reports. Field names are recovered from `parsed.columns`
 * by the same canonical names the parsers recognised — an approximation, but
 * only ever used to decide which columns step 3 calls unmapped.
 */
export function inferredMapping(parsed: ParsedImport): ColumnMapping {
  const columns = parsed.columns ?? [];
  const samples = copySamples({});
  const claimed = new Set<string>();
  const mapping: ColumnMapping = {
    chromosome: null,
    position: null,
    rsid: null,
    markerId: null,
    gene: null,
    ref: null,
    assembly: null,
    alt: null,
    sample: null,
    genotype: null,
    status: null,
    quality: null,
    samples,
  };
  type StringField = Exclude<keyof ColumnMapping, 'samples' | 'samplesMapped'>;
  const pick = (field: StringField, pattern: RegExp) => {
    const column = columns.find((candidate) => pattern.test(candidate.trim()));
    if (column) {
      mapping[field] = column;
      claimed.add(headerKey(column));
    }
  };
  pick('chromosome', /^(chr|chromosome)$/i);
  pick('position', /^(pos|position)$/i);
  pick('rsid', /^rsid$/i);
  pick('markerId', /^(marker|variant|id)$/i);
  pick('gene', /^gene$/i);
  pick('ref', /^(ref|reference)$/i);
  pick('alt', /^(alt|alternate)$/i);
  pick('assembly', /^(assembly|build|genome)$/i);
  pick('sample', /^(sample|individual|person|iid|subject)$/i);
  pick('genotype', /^(genotype|gt|call|alleles)$/i);
  pick('status', /^status$/i);
  pick('quality', /^(quality|qual)$/i);
  for (const column of columns) {
    if (column.trim() && !claimed.has(headerKey(column)) && !isMetadata(column)) {
      samples[column] = column;
    }
  }
  return mapping;
}

/** A template is a starting shape, not a claim about the file. */
export function applyTemplate(
  suggestion: MappingSuggestion,
  template: ImportTemplate,
): { mapping: ColumnMapping; layout: Layout } {
  const mapping: ColumnMapping = { ...suggestion.mapping, samples: copySamples(suggestion.mapping.samples) };
  if (template === 'wide') {
    mapping.sample = null;
    mapping.genotype = null;
    mapping.status = null;
    mapping.quality = null;
    mapping.samples = copySamples({});
    const claimed = claimedColumns(mapping);
    for (const column of suggestion.header) {
      if (!column.trim() || isMetadata(column) || claimed.has(headerKey(column))) continue;
      mapping.samples[column] = column;
    }
    return { mapping, layout: 'wide' };
  }
  mapping.samples = copySamples({});
  const pick = (pattern: RegExp, fallback: string | null) =>
    suggestion.header.find((column) => pattern.test(column.trim())) ?? fallback;
  mapping.sample = mapping.sample ?? pick(/^(sample|individual|person|iid|subject)/i, null);
  mapping.genotype = mapping.genotype ?? pick(/^(genotype|gt|call|alleles)/i, null);
  return { mapping, layout: 'long' };
}

/**
 * Drop the fields and sample columns a mapping names that `header` does not
 * have, and respell the ones it does to the header's exact text.
 *
 * A saved configuration is a claim about meaning, not about this file: once
 * one of its columns is absent, leaving it set renders a blank select while
 * the mapping behind it still counts as mapped. What was dropped is returned
 * so the wizard can say which columns went.
 */
export function reconcileMapping(
  mapping: ColumnMapping,
  header: string[],
): { mapping: ColumnMapping; dropped: string[] } {
  // The select options are the header text verbatim, so a case-insensitive
  // match must also rewrite the saved spelling to the current one.
  const byKey = new Map<string, string>();
  for (const column of header) {
    const key = headerKey(column);
    if (!byKey.has(key)) byKey.set(key, column);
  }
  const next: ColumnMapping = { ...mapping, samples: copySamples(mapping.samples) };
  const dropped: string[] = [];
  for (const field of FIELDS) {
    const value = next[field.key];
    if (value === null) continue;
    const current = byKey.get(headerKey(value));
    if (current === undefined) {
      dropped.push(value);
      next[field.key] = null;
    } else {
      next[field.key] = current;
    }
  }
  for (const column of Object.keys(next.samples)) {
    const current = byKey.get(headerKey(column));
    if (current === undefined) {
      dropped.push(column);
      delete next.samples[column];
    } else if (current !== column) {
      const label = next.samples[column];
      delete next.samples[column];
      if (label !== undefined) next.samples[current] = label;
    }
  }
  return { mapping: next, dropped };
}

/** Name the saved columns this file does not have, without listing forever. */
export function droppedColumnsMessage(dropped: string[]): string {
  const listed = dropped.slice(0, 8);
  const rest = dropped.length - listed.length;
  return `Not in this file, so cleared from the saved mapping: ${listed.join(', ')}${
    rest > 0 ? ` and ${rest} more` : ''
  }.`;
}

/**
 * Schema mapping: which source column is which field.
 *
 * Detection only proposes; a mapping the user edits wins for every field it
 * names. The mapping is applied by projecting the source table onto a canonical
 * header and handing that to the same parser the rest of the app uses, so a new
 * source layout never means a second genotype parser.
 */
import { rawLine } from './csv';
import { emptySampleMap } from './sampleMap';
import { normaliseChromosome } from './filters';
import { emptyStatusCounts } from '../types/genomics';
import { countWord, plural } from '../utils/plural';
import { at } from '../utils/at';
import {
  canonicalHeader,
  detectDelimiter,
  leadingCommentHeader,
  MAX_IMPORT_CALLS,
  MAX_IMPORT_ROWS,
  MAX_IMPORT_SAMPLES,
  parseGenomicFile,
  splitLines,
  splitRecords,
  unescapeFormulaGuard,
  type ImportLimits,
  type ImportOptions,
  type ParseOutcome,
  type ParsedImport,
} from './import';

/** What a caller can tune when a mapping is applied. */
export interface MappingOptions {
  assembly?: string | null;
  qualityFloor?: number;
  /** Tighter import caps, forwarded to the parser and the projection. */
  limits?: Partial<ImportLimits>;
  /**
   * True when `mapping.samples` is the user's explicit choice, even when it is
   * empty: an empty explicit map means every sample column was unchecked, not
   * "no override".
   */
  samplesExplicit?: boolean;
  /**
   * The table shape the caller chose. When set, it wins over detection: a
   * wide choice never reads a sample/genotype column as a long table, and a
   * long choice requires both. Delimited tables only; VCF and PLINK keep
   * their fixed shapes. Unset keeps the detected shape.
   */
  layout?: 'long' | 'wide';
  /**
   * The delimiter the user chose for a delimited table, overriding detection.
   * Unset keeps detection. VCF and PLINK ignore it.
   */
  delimiter?: '\t' | ',';
}

export interface ColumnMapping {
  chromosome: string | null;
  position: string | null;
  rsid: string | null;
  markerId: string | null;
  gene: string | null;
  ref: string | null;
  alt: string | null;
  assembly: string | null;
  sample: string | null;
  genotype: string | null;
  status: string | null;
  quality: string | null;
  /** Wide format only: source header -> sample label. */
  samples: Record<string, string>;
}

export interface MappingSuggestion {
  header: string[];
  mapping: ColumnMapping;
  layout: 'long' | 'wide';
  unrecognised: string[];
}

/** Header names that name file metadata, never a person or a marker. */
const METADATA_HEADERS = new Set(['filter', 'info', 'format']);

const PLINK_METADATA = new Set(['FID', 'IID', 'PAT', 'MAT', 'SEX', 'PHENOTYPE']);

const MAPPING_FIELDS = [
  'chromosome',
  'position',
  'rsid',
  'markerId',
  'gene',
  'ref',
  'alt',
  'assembly',
  'sample',
  'genotype',
  'status',
  'quality',
] as const;

type MappingField = (typeof MAPPING_FIELDS)[number];

const LONG_HEADER = [
  'marker',
  'rsid',
  'chromosome',
  'position',
  'gene',
  'ref',
  'alt',
  'assembly',
  'individual',
  'genotype',
  'status',
  'quality',
] as const;

const WIDE_HEADER = [
  'marker',
  'rsid',
  'chromosome',
  'position',
  'gene',
  'ref',
  'alt',
  'assembly',
] as const;

function emptyMapping(): ColumnMapping {
  return {
    chromosome: null,
    position: null,
    rsid: null,
    markerId: null,
    gene: null,
    ref: null,
    alt: null,
    assembly: null,
    sample: null,
    genotype: null,
    status: null,
    quality: null,
    // Null prototype: a sample column named "__proto__" must be stored as
    // data, not swallowed by the prototype setter (see sampleMap.ts).
    samples: emptySampleMap(),
  };
}

function looksLikeVcf(text: string): boolean {
  return /^##fileformat=VCF/m.test(text.slice(0, 4096)) || /^#CHROM\t/m.test(text);
}

function isPlinkHeader(header: string[]): boolean {
  const first = header.map((cell) => cell.trim().replace(/^#/, '').toUpperCase());
  return first.length >= 2 && first[0] === 'FID' && first[1] === 'IID';
}

interface TableText {
  header: string[];
  rows: string[][];
  /** The reader stopped at the row cap; `rows` is only the front of the file. */
  truncated: boolean;
}

/** Header plus data rows of a delimited table, comments and blanks skipped. */
function tableText(text: string, delimiter?: '\t' | ','): TableText | null {
  const { lines, truncated: lineCap } = splitLines(text, MAX_IMPORT_ROWS + 2);
  if (lineCap) return { header: [], rows: [], truncated: true };
  // PLINK .raw is whitespace-separated, not comma- or tab-separated. Its header
  // may be written `#FID #IID …`, so find the FID/IID line before treating a
  // leading `#` as a comment: otherwise the header would be skipped and the
  // first sample row would be read as the header.
  const plinkHeader = lines.findIndex((line) => /^#?FID\s+#?IID\b/i.test(line.trim()));
  if (plinkHeader !== -1) {
    const header = at(lines, plinkHeader).trim().split(/\s+/);
    const rows = lines
      .slice(plinkHeader + 1)
      .filter((line) => line.trim() !== '' && !line.trim().startsWith('#'))
      .map((line) => line.trim().split(/\s+/));
    return { header, rows, truncated: false };
  }

  // The user's explicit choice wins over detection when the caller knows it.
  const delimiterForTable = delimiter ?? detectDelimiter(text);
  const rescued = leadingCommentHeader(text, delimiterForTable);
  const { records, truncated } = splitRecords(
    rescued ? rescued.rest : text,
    delimiterForTable,
    MAX_IMPORT_ROWS + 1,
  );
  if (rescued) records.unshift(rescued.cells);
  // Comments are already dropped by `splitRecords`; a quoted `#` row is data.
  const headerIndex = records.findIndex((record) =>
    record.some((cell) => cell.trim() !== ''),
  );
  if (headerIndex === -1) return null;
  const header = at(records, headerIndex).map((cell) => unescapeFormulaGuard(cell.trim()));
  const rows = records
    .slice(headerIndex + 1)
    .filter((record) => record.some((cell) => cell.trim() !== ''));
  return { header, rows, truncated };
}

/** Index of a header cell, exact first, then case-insensitive without `#`. */
function resolveColumn(header: string[], name: string | null | undefined): number | null {
  if (!name) return null;
  const wanted = name.trim();
  if (!wanted) return null;
  const exact = header.findIndex((cell) => cell.trim() === wanted);
  if (exact !== -1) return exact;
  const key = wanted.replace(/^#/, '').toLowerCase();
  const loose = header.findIndex((cell) => cell.trim().replace(/^#/, '').toLowerCase() === key);
  return loose === -1 ? null : loose;
}

function mergeMapping(
  detected: ColumnMapping,
  override: ColumnMapping,
  samplesExplicit = false,
): ColumnMapping {
  // Object.assign onto a null-prototype seed, never a spread: `{ ...samples }`
  // copies an own "__proto__" safely but the copy is a plain object again, so
  // the next assignment into it would be lost (see sampleMap.ts).
  const merged: ColumnMapping = {
    ...detected,
    samples: Object.assign(emptySampleMap(), detected.samples),
  };
  for (const field of MAPPING_FIELDS) {
    const value = override[field];
    if (typeof value === 'string' && value.trim() !== '') merged[field] = value;
  }
  // An explicit sample map replaces the proposal; merging would resurrect
  // columns the user removed. `samplesExplicit` marks an explicit map even
  // when it is empty (every column unchecked), which {} alone cannot say.
  if (samplesExplicit || Object.keys(override.samples).length > 0) {
    merged.samples = Object.assign(emptySampleMap(), override.samples);
  }
  return merged;
}

function suggestVcf(text: string): MappingSuggestion {
  const header = vcfHeader(text);
  const mapping = vcfMapping(header);
  // INFO carries annotations, not a column of calls; it is metadata, not a
  // column nobody understood.
  return { header, mapping, layout: 'wide', unrecognised: [] };
}

/** The VCF column header cells, without splitting the whole file into lines. */
function vcfHeader(text: string): string[] {
  const line = /^#CHROM[^\r\n]*/m.exec(text)?.[0] ?? '';
  return line.split('\t').map((cell) => cell.trim());
}

/** The fixed VCF column mapping: what the VCF reader itself reads. */
function vcfMapping(header: string[]): ColumnMapping {
  const mapping = emptyMapping();
  mapping.chromosome = header[0] ?? null;
  mapping.position = header[1] ?? null;
  mapping.rsid = header[2] ?? null;
  mapping.ref = header[3] ?? null;
  mapping.alt = header[4] ?? null;
  mapping.quality = header[5] ?? null;
  mapping.status = header[6] ?? null;
  mapping.genotype = header[8] ?? null;
  for (const sample of header.slice(9)) if (sample) mapping.samples[sample] = sample;
  return mapping;
}

function suggestPlink(header: string[]): MappingSuggestion {
  const mapping = emptyMapping();
  mapping.sample = header.find((cell) => cell.trim().replace(/^#/, '').toUpperCase() === 'IID') ?? null;
  const unrecognised = header.filter((cell) => {
    const key = cell.trim().replace(/^#/, '').toUpperCase();
    return PLINK_METADATA.has(key) && key !== 'FID' && key !== 'IID';
  });
  // One row is a sample and many variant columns: closer to a long table,
  // where the sample is a column, than to a wide one.
  return { header, mapping, layout: 'long', unrecognised };
}

function suggestTable(header: string[]): MappingSuggestion {
  const mapping = emptyMapping();
  const claimed = new Set<number>();
  header.forEach((label, index) => {
    const field = canonicalHeader(label);
    if (!field) return;
    if (mapping[field as MappingField] === null) {
      mapping[field as MappingField] = label;
    }
    // A repeated canonical header is still a field, even when a later column
    // loses: proposing it as a sample would invent a person whose calls are
    // the header's metadata.
    claimed.add(index);
  });
  const layout: 'long' | 'wide' = mapping.sample && mapping.genotype ? 'long' : 'wide';
  const unrecognised: string[] = [];
  header.forEach((label, index) => {
    if (claimed.has(index) || !label) return;
    if (METADATA_HEADERS.has(label.toLowerCase().replace(/^#/, ''))) return;
    if (layout === 'wide') {
      // In a wide table every remaining column is a person until the user says
      // otherwise; that is what the parser has always done.
      mapping.samples[label] = label;
    } else {
      unrecognised.push(label);
    }
  });
  return { header, mapping, layout, unrecognised };
}

/**
 * Propose a mapping for a file.
 *
 * VCF and PLINK .raw have fixed shapes and are recognised by their headers;
 * everything else is a delimited table whose canonical columns are matched by
 * the same aliases the parser uses.
 */
export function suggestMapping(text: string): MappingSuggestion {
  const body = text.replace(/^\uFEFF/, '');
  if (looksLikeVcf(body)) return suggestVcf(body);
  const table = tableText(body);
  if (!table) return { header: [], mapping: emptyMapping(), layout: 'wide', unrecognised: [] };
  if (isPlinkHeader(table.header)) return suggestPlink(table.header);
  return suggestTable(table.header);
}

/** Rebuild the stats after calls were renamed, dropped or collapsed. */
function recountStats(parsed: ParsedImport): void {
  const byStatus = emptyStatusCounts();
  for (const call of parsed.calls) byStatus[call.status] += 1;
  parsed.stats = { markers: parsed.markers.length, calls: parsed.calls.length, byStatus };
}

function renameSamples(parsed: ParsedImport, samples: Record<string, string>): void {
  const rename = new Map<string, string | null>();
  for (const [from, to] of Object.entries(samples)) {
    if (from === to) continue;
    rename.set(from, to.trim() === '' ? null : to.trim());
  }

  const nextSamples: string[] = [];
  const nextSeen = new Set<string>();
  for (const sample of parsed.samples) {
    const next = rename.has(sample) ? rename.get(sample) : sample;
    if (next && !nextSeen.has(next)) {
      nextSeen.add(next);
      nextSamples.push(next);
    }
  }
  parsed.samples = nextSamples;

  const seen = new Set<string>();
  const calls: ParsedImport['calls'] = [];
  let collapsed = 0;
  for (const call of parsed.calls) {
    const next = rename.has(call.sample) ? rename.get(call.sample) : call.sample;
    if (!next) continue;
    const key = JSON.stringify([call.markerId, next]);
    if (seen.has(key)) {
      collapsed += 1;
      continue;
    }
    seen.add(key);
    calls.push({ ...call, sample: next });
  }
  parsed.calls = calls;
  if (collapsed > 0) {
    parsed.warnings.push(
      `${plural(collapsed, 'call')} collided when sample labels were renamed; the first of each pair was kept.`,
    );
  }
  recountStats(parsed);
}

/**
 * Warn about mapping fields a fixed-shape reader cannot apply.
 *
 * The module contract is that a mapping the user edits wins for every field it
 * names. VCF and PLINK are read by their own readers, so an override that
 * differs from what the reader already does is rejected with a warning rather
 * than silently discarded.
 */
function warnIgnoredFields(
  mapping: ColumnMapping,
  natural: ColumnMapping,
  format: string,
  warnings: string[],
): void {
  const ignored = MAPPING_FIELDS.filter((field) => {
    const value = mapping[field];
    return typeof value === 'string' && value.trim() !== '' && value !== natural[field];
  });
  if (ignored.length === 0) return;
  warnings.push(
    `${format} files have a fixed layout; the mapping for ${ignored.join(', ')} was ignored.`,
  );
}

function applyVcfMapping(
  text: string,
  mapping: ColumnMapping,
  options: MappingOptions,
): ParseOutcome {
  const outcome = parseGenomicFile(text, options);
  if (!outcome.ok) return outcome;
  warnIgnoredFields(mapping, vcfMapping(vcfHeader(text)), 'VCF', outcome.result.warnings);
  // An explicit sample map replaces the proposal, exactly as it does for a
  // table: a sample the user unchecked is absent from the map, so it must not
  // survive as an unmentioned column. `samplesExplicit` marks an explicit map
  // that is empty (every sample unchecked); an absent map keeps every sample.
  if (options.samplesExplicit === true || Object.keys(mapping.samples).length > 0) {
    const selected = new Set(
      Object.entries(mapping.samples)
        .filter(([, label]) => label.trim() !== '')
        .map(([sample]) => sample),
    );
    const keptSamples = outcome.result.samples.filter((sample) => selected.has(sample));
    const keptCalls = outcome.result.calls.filter((call) => selected.has(call.sample));
    const dropped = outcome.result.samples.length - keptSamples.length;
    outcome.result.samples = keptSamples;
    outcome.result.calls = keptCalls;
    if (dropped > 0) {
      outcome.result.warnings.push(
        `${plural(dropped, 'sample column')} ${dropped === 1 ? 'was' : 'were'} skipped by the sample mapping.`,
      );
    }
  }
  renameSamples(outcome.result, mapping.samples);
  return outcome;
}

interface VariantGroup {
  base: string;
  columns: { allele: string | null; index: number }[];
}

function groupVariants(columns: { label: string; index: number }[]): VariantGroup[] {
  const groups = new Map<string, VariantGroup>();
  for (const { label, index } of columns) {
    const match = /^(.+)_([ACGT])$/i.exec(label.trim());
    const matchedBase = match?.[1];
    const matchedAllele = match?.[2];
    const base = matchedBase ?? label.trim();
    const allele = matchedAllele ? matchedAllele.toUpperCase() : null;
    const group = groups.get(base) ?? { base, columns: [] };
    group.columns.push({ allele, index });
    groups.set(base, group);
  }
  return [...groups.values()];
}

function dosage(raw: string | undefined): number | null {
  const token = (raw ?? '').trim();
  if (!token || /^(na|nan|\.|-9|null|none)$/i.test(token)) return null;
  // One strict grammar, like `parsePosition`/`parseQuality`: `Number` reads
  // `0x1`, `0b1` and `0o1` as 1, so a corrupt `0x2` cell would become a
  // confident homozygous call instead of a missing one.
  if (!/^\d+$/.test(token)) return null;
  const value = Number(token);
  // A dosage is a count of alleles: 0, 1 or 2. An imputed 0.5 or 1.5 is not a
  // hard call, and rounding it into one would store a genotype the file never
  // stated (0.5 once became a homozygous ALT).
  return Number.isInteger(value) && value >= 0 && value <= 2 ? value : null;
}

function canonicalAlleles(alleles: string[]): string {
  const sorted = alleles.map((allele) => allele.toUpperCase()).sort();
  return sorted.every((allele) => allele.length === 1) ? sorted.join('') : sorted.join('/');
}

interface Coordinate {
  chromosome: string;
  position: number;
  ref: string | null;
  alt: string | null;
}

/** `1:12345`, `1:12345:A:G` and `1:12345:A>G` all name a coordinate. */
function variantCoordinates(id: string): Coordinate | null {
  const match = /^([^:]+):(\d+)(?::([^:>]+)[:>]([^:>]+))?$/.exec(id.trim());
  if (!match) return null;
  const position = Number(at(match, 2));
  // Beyond 2^53 a number cannot hold the coordinate the id states: treating it
  // as one would silently move the variant. Same refusal as `parsePosition`.
  if (!Number.isSafeInteger(position)) return null;
  return {
    chromosome: normaliseChromosome(at(match, 1)),
    position,
    ref: match[3] ?? null,
    alt: match[4] ?? null,
  };
}

interface DecodedDosage {
  genotype: string | null;
  /** One allele was named but a diploid pair could not be. */
  partial: boolean;
  /** The value was outside 0/1/2 or summed to more than two alleles. */
  unreadable: boolean;
}

function decodeVariant(
  group: VariantGroup,
  row: string[],
  coordinate: Coordinate,
): DecodedDosage {
  const valueAt = (index: number) => dosage(row[index]);
  const alleleColumns = group.columns.filter((column) => column.allele);

  if (alleleColumns.length >= 2) {
    const entries = alleleColumns.map((column) => ({
      allele: column.allele as string,
      value: valueAt(column.index),
    }));
    if (entries.some((entry) => entry.value === null)) return { genotype: null, partial: false, unreadable: false };
    const alleles: string[] = [];
    for (const entry of entries) for (let i = 0; i < (entry.value as number); i += 1) alleles.push(entry.allele);
    if (alleles.length === 2) return { genotype: canonicalAlleles(alleles), partial: false, unreadable: false };
    if (alleles.length === 1) return { genotype: null, partial: true, unreadable: false };
    return { genotype: null, partial: false, unreadable: alleles.length > 2 };
  }

  // With exactly one allele column the allele column is the dosage source:
  // `group.columns[0]` could be a plain `rs1` column written before `rs1_A`,
  // whose dosages would then be read and the allele column's silently ignored.
  const column =
    alleleColumns.length === 1 ? at(alleleColumns, 0) : at(group.columns, 0);
  const value = valueAt(column.index);
  if (value === null) return { genotype: null, partial: false, unreadable: false };

  const ref = coordinate.ref?.toUpperCase() ?? null;
  const alt = coordinate.alt?.toUpperCase() ?? null;
  if (column.allele) {
    const allele = column.allele;
    if (value === 2) {
      // `canonicalAlleles`, not concatenation: `AT` + `AT` must stay `AT/AT`,
      // never the ambiguous `ATAT` that reads back as one allele.
      return { genotype: canonicalAlleles([allele, allele]), partial: false, unreadable: false };
    }
    if (ref && alt) {
      const other = allele === alt ? ref : allele === ref ? alt : null;
      if (other) {
        if (value === 0) {
          return { genotype: canonicalAlleles([other, other]), partial: false, unreadable: false };
        }
        if (value === 1) return { genotype: canonicalAlleles([allele, other]), partial: false, unreadable: false };
      }
    }
    // 0 or 1 copies of the only known allele: the other allele is unknown, and
    // inventing it would be worse than saying missing.
    return { genotype: null, partial: true, unreadable: false };
  }

  if (ref && alt) {
    const alleles = value === 0 ? [ref, ref] : value === 1 ? [ref, alt] : [alt, alt];
    return { genotype: canonicalAlleles(alleles), partial: false, unreadable: false };
  }
  return { genotype: null, partial: false, unreadable: true };
}

/**
 * Parser options for a generated projection.
 *
 * The projection is written comma-separated, so the source delimiter must not
 * reach its parser. The row cap is the projection's own line count: the source
 * rows were already checked and the calls are capped separately.
 */
function projectionOptions(options: MappingOptions, rows: number): ImportOptions {
  const { delimiter: _sourceDelimiter, ...forwarded } = options;
  return { ...forwarded, limits: { ...options.limits, rows } };
}

function applyPlinkMapping(
  header: string[],
  rows: string[][],
  override: ColumnMapping,
  options: MappingOptions,
): ParseOutcome {
  const rowCap = Math.min(MAX_IMPORT_ROWS, options.limits?.rows ?? MAX_IMPORT_ROWS);
  if (rows.length > rowCap) {
    return {
      ok: false,
      error: `The file has more than ${rowCap.toLocaleString()} rows. Split it or import a smaller region.`,
    };
  }
  const suggested = suggestPlink(header).mapping;
  const merged = mergeMapping(suggested, override);
  const iidIndex = resolveColumn(header, 'IID');
  const fidIndex = resolveColumn(header, 'FID');
  const sampleIndex = resolveColumn(header, merged.sample) ?? iidIndex;
  if (sampleIndex === null) {
    return { ok: false, error: 'A PLINK .raw file needs an IID column to name its samples.' };
  }

  const variantColumns = header
    .map((label, index) => ({ label, index }))
    .filter(({ label, index }) => {
      const key = label.trim().replace(/^#/, '').toUpperCase();
      return index !== sampleIndex && !PLINK_METADATA.has(key);
    });
  const groups = groupVariants(variantColumns);
  if (groups.length === 0) {
    return { ok: false, error: 'No variant columns were found after the PLINK metadata columns.' };
  }
  // The projection below writes one line per row × variant group; refuse the
  // product before materialising it, not after.
  const callCap = Math.min(MAX_IMPORT_CALLS, options.limits?.calls ?? MAX_IMPORT_CALLS);
  if (rows.length * groups.length > callCap) {
    return {
      ok: false,
      error: `The file holds more than ${callCap.toLocaleString()} calls. Split it or import a smaller region.`,
    };
  }

  const coordinates = new Map<string, Coordinate>();
  // Variant identity is (chromosome, position, ref, alt), and the parser merges
  // rows that share it. Every coordinate-less variant used one 0:0 sentinel, so
  // they all folded into the first marker and the rest had their calls dropped
  // as duplicates. Give each its own pseudo-position instead, collected after
  // the real coordinates so a sentinel never shadows a variant actually named
  // `0:N`.
  const identity = (
    chromosome: string,
    position: number,
    ref: string | null,
    alt: string | null,
  ): string => [chromosome, position, (ref ?? '').toUpperCase(), (alt ?? '').toUpperCase()].join('\u0000');
  const realCoordinates = new Map<string, Coordinate>();
  const used = new Set<string>();
  for (const group of groups) {
    const coordinate = variantCoordinates(group.base);
    if (!coordinate) continue;
    realCoordinates.set(group.base, coordinate);
    used.add(identity(coordinate.chromosome, coordinate.position, coordinate.ref, coordinate.alt));
  }
  let sentinel = 0;
  let withoutCoordinates = 0;
  for (const group of groups) {
    const real = realCoordinates.get(group.base);
    if (real) {
      coordinates.set(group.base, real);
      continue;
    }
    while (used.has(identity('0', sentinel, null, null))) sentinel += 1;
    const pseudo: Coordinate = { chromosome: '0', position: sentinel, ref: null, alt: null };
    used.add(identity('0', sentinel, null, null));
    sentinel += 1;
    withoutCoordinates += 1;
    coordinates.set(group.base, pseudo);
  }

  const sampleCell = (row: string[], index: number | null): string =>
    index === null ? '' : (row[index] ?? '').trim();
  const rawLabels = rows.map((row) => sampleCell(row, sampleIndex));
  const counts = new Map<string, number>();
  for (const label of rawLabels) if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
  const duplicated = [...counts.values()].some((count) => count > 1);

  const lines: string[] = [LONG_HEADER.join(',')];
  let partial = 0;
  let unreadable = 0;
  let unlabelled = 0;
  // With exactly one allele column per variant, any plain column beside it is
  // not read (the allele column is the dosage source).
  const ignoredPlain = groups.reduce((count, group) => {
    const alleleColumns = group.columns.filter((column) => column.allele).length;
    return count + (alleleColumns === 1 ? group.columns.length - 1 : 0);
  }, 0);

  rows.forEach((row, rowIndex) => {
    const raw = rawLabels[rowIndex];
    const fid = sampleCell(row, fidIndex);
    const label = !raw ? fid : duplicated && fid && sampleIndex === iidIndex ? `${fid}:${raw}` : raw;
    if (!label) {
      unlabelled += 1;
      return;
    }
    for (const group of groups) {
      const coordinate = coordinates.get(group.base) as Coordinate;
      const decoded = decodeVariant(group, row, coordinate);
      if (decoded.partial) partial += 1;
      if (decoded.unreadable) unreadable += 1;
      lines.push(
        rawLine([
          group.base,
          '',
          coordinate.chromosome,
          coordinate.position,
          '',
          coordinate.ref ?? '',
          coordinate.alt ?? '',
          '',
          label,
          decoded.genotype ?? '',
          '',
          '',
        ]),
      );
    }
  });

  // The projection is the parsed table, not the source file: its header and
  // projected lines must fit the row cap, which already bounded the source
  // rows above. Passing the source cap again would refuse a projection that is
  // exactly at the cap (or wider than it, one line per row × variant).
  const outcome = parseGenomicFile(lines.join('\n'), projectionOptions(options, lines.length));
  if (!outcome.ok) return outcome;
  // The PLINK reader consumed every source column: the metadata names the
  // sample and the per-allele dosage columns are the variants. Keeping them on
  // the result made validation report a clean import as unmapped.
  outcome.result.columns = [];
  warnIgnoredFields(override, suggested, 'PLINK .raw', outcome.result.warnings);
  if (Object.keys(override.samples).length > 0) {
    outcome.result.warnings.push(
      'PLINK .raw files name their samples in the IID column; the wide sample mapping was ignored.',
    );
  }
  if (withoutCoordinates > 0) {
    outcome.result.warnings.push(
      `${plural(withoutCoordinates, 'PLINK variant')} ${withoutCoordinates === 1 ? 'carries' : 'carry'} no coordinates and ${withoutCoordinates === 1 ? 'was' : 'were'} imported on chromosome 0 under placeholder ${withoutCoordinates === 1 ? 'position' : 'positions'}.`,
    );
  }
  if (partial > 0) {
    outcome.result.warnings.push(
      `${plural(partial, 'PLINK dosage cell')} named only one allele and ${partial === 1 ? 'was' : 'were'} recorded as missing. Export allele columns (--recode AD) to keep heterozygous calls.`,
    );
  }
  if (unreadable > 0) {
    outcome.result.warnings.push(
      `${plural(unreadable, 'PLINK dosage cell')} ${unreadable === 1 ? 'was' : 'were'} out of range and ${unreadable === 1 ? 'was' : 'were'} recorded as missing.`,
    );
  }
  if (ignoredPlain > 0) {
    outcome.result.warnings.push(
      `${plural(ignoredPlain, 'PLINK column')} ${ignoredPlain === 1 ? 'was' : 'were'} not an allele column and ${ignoredPlain === 1 ? 'was' : 'were'} ignored beside the allele dosage.`,
    );
  }
  if (unlabelled > 0) {
    outcome.result.warnings.push(
      `${plural(unlabelled, 'PLINK row')} had no sample identifier and ${unlabelled === 1 ? 'was' : 'were'} skipped.`,
    );
  }
  return outcome;
}

function applyTableMapping(
  header: string[],
  rows: string[][],
  override: ColumnMapping,
  options: MappingOptions,
): ParseOutcome {
  const rowCap = Math.min(MAX_IMPORT_ROWS, options.limits?.rows ?? MAX_IMPORT_ROWS);
  if (rows.length > rowCap) {
    return {
      ok: false,
      error: `The file has more than ${rowCap.toLocaleString()} rows. Split it or import a smaller region.`,
    };
  }
  const merged = mergeMapping(suggestTable(header).mapping, override, options.samplesExplicit === true);
  const warnings: string[] = [];
  const headerCounts = new Map<string, number>();
  for (const column of header) headerCounts.set(column, (headerCounts.get(column) ?? 0) + 1);
  const repeatedHeaders = [...headerCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([column]) => column);
  if (repeatedHeaders.length > 0) {
    warnings.push(
      `The header repeats ${repeatedHeaders.join(', ')}; only the first column of each name was used.`,
    );
  }
  // A canonical or metadata header that is not mapped is dropped, not a
  // person: say which ones, so a sample literally named `Info` is not a
  // mystery when its calls are missing.
  const canonicalColumns = header.filter((column) => canonicalHeader(column) !== null);
  const mappedValues = MAPPING_FIELDS.map((field) => merged[field]);
  const unusedCanonical = canonicalColumns.filter(
    (column) => !mappedValues.includes(column),
  );
  if (unusedCanonical.length > 0) {
    const fields = [...new Set(unusedCanonical)];
    warnings.push(
      `The header ${countWord(fields.length, 'column')} ${fields.join(', ')} ${fields.length === 1 ? 'names' : 'name'} fields that were not mapped and ${fields.length === 1 ? 'was' : 'were'} not read.`,
    );
  }
  const metadataColumns = header.filter((column) =>
    METADATA_HEADERS.has(column.trim().toLowerCase().replace(/^#/, '')),
  );
  if (metadataColumns.length > 0) {
    const fields = [...new Set(metadataColumns)];
    warnings.push(
      `The header ${countWord(fields.length, 'column')} ${fields.join(', ')} ${fields.length === 1 ? 'names' : 'name'} file metadata, not a person, and ${fields.length === 1 ? 'was' : 'were'} not imported.`,
    );
  }

  const index: Record<MappingField, number | null> = {
    chromosome: resolveColumn(header, merged.chromosome),
    position: resolveColumn(header, merged.position),
    rsid: resolveColumn(header, merged.rsid),
    markerId: resolveColumn(header, merged.markerId),
    gene: resolveColumn(header, merged.gene),
    ref: resolveColumn(header, merged.ref),
    alt: resolveColumn(header, merged.alt),
    assembly: resolveColumn(header, merged.assembly),
    sample: resolveColumn(header, merged.sample),
    genotype: resolveColumn(header, merged.genotype),
    status: resolveColumn(header, merged.status),
    quality: resolveColumn(header, merged.quality),
  };

  for (const field of MAPPING_FIELDS) {
    if (!merged[field]) continue;
    if (index[field] === null && field !== 'chromosome' && field !== 'position') {
      warnings.push(`Mapped column “${merged[field]}” was not found in the header; it was ignored.`);
    }
  }
  if (index.chromosome === null) {
    return {
      ok: false,
      error: merged.chromosome
        ? `The chromosome column “${merged.chromosome}” was not found in the header.`
        : 'Map a chromosome column before importing.',
    };
  }
  if (index.position === null) {
    return {
      ok: false,
      error: merged.position
        ? `The position column “${merged.position}” was not found in the header.`
        : 'Map a position column before importing.',
    };
  }

  // One rule here and in suggestTable: a table is long only when it has both
  // a sample column and a genotype column. A field counts only when its column
  // resolved in the header: a saved configuration naming a sample column this
  // file no longer has must not keep the layout long while the projection
  // writes empty cells and the real wide columns are never read.
  const hasSample = index.sample !== null;
  const hasGenotype = index.genotype !== null;
  if (options.layout !== 'wide') {
    if (merged.sample && !hasSample) {
      return { ok: false, error: `The sample column “${merged.sample}” was not found in the header.` };
    }
    if (merged.genotype && !hasGenotype) {
      return { ok: false, error: `The genotype column “${merged.genotype}” was not found in the header.` };
    }
  }
  const layout: 'long' | 'wide' = options.layout ?? (hasSample && hasGenotype ? 'long' : 'wide');
  if (layout === 'long' && (!hasSample || !hasGenotype)) {
    return {
      ok: false,
      error: 'A long table needs both a sample column and a genotype column. Map both, or map sample columns instead.',
    };
  }
  if (options.layout === 'wide' && (hasSample || hasGenotype)) {
    warnings.push(
      'The table shape was set to wide, so the mapped sample and genotype columns were ignored: a wide table reads one column per person.',
    );
  } else if (options.layout === undefined && hasSample !== hasGenotype) {
    warnings.push(
      hasSample
        ? `The sample column “${merged.sample}” was mapped without a genotype column and was ignored. Map a genotype column too, or map sample columns instead.`
        : `The genotype column “${merged.genotype}” was mapped without a sample column and was ignored. Map a sample column too.`,
    );
  }
  if (layout === 'wide') {
    const ignoredCallFields = (['status', 'quality'] as const).filter(
      (field) => index[field] !== null,
    );
    if (ignoredCallFields.length > 0) {
      warnings.push(
        `The header ${countWord(ignoredCallFields.length, 'column')} ${ignoredCallFields.join(', ')} ${ignoredCallFields.length === 1 ? 'names a call field' : 'name call fields'}, but a wide table writes calls in sample columns; ${ignoredCallFields.length === 1 ? 'it was' : 'they were'} ignored.`,
      );
    }
  }

  const cell = (row: string[], column: number | null): string =>
    column === null ? '' : (row[column] ?? '').trim();

  const base = (row: string[]): string[] => [
    cell(row, index.markerId) || cell(row, index.rsid),
    cell(row, index.rsid),
    cell(row, index.chromosome),
    cell(row, index.position),
    cell(row, index.gene),
    cell(row, index.ref),
    cell(row, index.alt),
    cell(row, index.assembly),
  ];

  const lines: string[] = [];
  // Placeholder -> real label for samples whose label a re-parse would read as
  // a field; applied after parsing.
  const sampleRenames = emptySampleMap();
  if (layout === 'long') {
    lines.push(LONG_HEADER.join(','));
    for (const row of rows) {
      lines.push(
        rawLine([
          ...base(row),
          cell(row, index.sample),
          cell(row, index.genotype),
          cell(row, index.status),
          cell(row, index.quality),
        ]),
      );
    }
  } else {
    // Header order, not object order: JS enumerates integer-like keys first,
    // so `Object.entries` would project samples `10`, `2` as `2`, `10` and
    // contradict the "in file order" promise. The sort is stable, so equal
    // positions (a repeated header) keep the map's order.
    const ordered = Object.keys(merged.samples).flatMap((source) => {
      const label = merged.samples[source];
      return label === undefined ? [] : [{ source, label, index: resolveColumn(header, source) }];
    });
    ordered.sort(
      (a, b) => (a.index ?? Number.MAX_SAFE_INTEGER) - (b.index ?? Number.MAX_SAFE_INTEGER),
    );
    const sampleColumns: { source: string; index: number; label: string }[] = [];
    for (const { source, label, index: column } of ordered) {
      if (!label.trim()) continue;
      if (column === null) {
        warnings.push(`Sample column “${source}” was not found in the header; it was ignored.`);
        continue;
      }
      sampleColumns.push({ source, index: column, label });
    }
    if (sampleColumns.length === 0) {
      return {
        ok: false,
        error: 'No sample columns are mapped. Map at least one column to a person, or use a long table with a sample and a genotype column.',
      };
    }
    if (sampleColumns.length > MAX_IMPORT_SAMPLES) {
      return {
        ok: false,
        error: `The file maps more than ${MAX_IMPORT_SAMPLES.toLocaleString()} samples. Split it or import a narrower set.`,
      };
    }
    // Wide projection writes one line per row × sample column.
    const callCap = Math.min(MAX_IMPORT_CALLS, options.limits?.calls ?? MAX_IMPORT_CALLS);
    if (rows.length * sampleColumns.length > callCap) {
      return {
        ok: false,
        error: `The file holds more than ${callCap.toLocaleString()} calls. Split it or import a smaller region.`,
      };
    }
    const labels = sampleColumns.map((column) => column.label);
    const labelCounts = new Map<string, number>();
    for (const label of labels) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    const duplicates = [...labelCounts.entries()]
      .filter(([, count]) => count > 1)
      .map(([label]) => label);
    if (duplicates.length > 0) {
      warnings.push(
        `Two sample columns map to the same label (${duplicates.join(', ')}); the second call for a marker is skipped as a duplicate.`,
      );
    }
    // Quote the labels like any other cell: a sample named `I,1` or one with
    // a line break in it would otherwise split into several columns and shift
    // every sample after it.
    //
    // A label the parser knows as a field (or metadata) would be re-read as
    // that field, and the person would vanish - or the whole wide table would
    // be re-read as long. Such a label is written under a placeholder and
    // renamed back after parsing.
    const reservedLabel = (label: string): boolean =>
      canonicalHeader(label) !== null || METADATA_HEADERS.has(label.trim().toLowerCase());
    const usedCells = new Set<string>([...WIDE_HEADER, ...labels.map((label) => label.trim())]);
    const placeholderFor = new Map<string, string>();
    const headerCells = labels.map((label) => {
      if (!reservedLabel(label)) return label;
      const existing = placeholderFor.get(label);
      if (existing !== undefined) return existing;
      // The parser trims header cells, so the placeholder is built from the
      // trimmed label and must be unique among the trimmed ones.
      const base = label.trim();
      let candidate = `~${base}`;
      let suffix = 2;
      while (usedCells.has(candidate) || reservedLabel(candidate)) {
        candidate = `~${base} ${suffix}`;
        suffix += 1;
      }
      usedCells.add(candidate);
      placeholderFor.set(label, candidate);
      sampleRenames[candidate] = label;
      return candidate;
    });
    lines.push(rawLine([...WIDE_HEADER, ...headerCells]));
    for (const row of rows) {
      lines.push(rawLine([...base(row), ...sampleColumns.map((column) => row[column.index] ?? '')]));
    }
  }

  // Same as the PLINK projection: the parser sees the generated table, so the
  // row cap is already satisfied by the source check above, and one line per
  // row × sample can legitimately outnumber the source rows.
  const outcome = parseGenomicFile(lines.join('\n'), projectionOptions(options, lines.length));
  if (!outcome.ok) return outcome;
  if (Object.keys(sampleRenames).length > 0) renameSamples(outcome.result, sampleRenames);
  outcome.result.columns = header;
  for (const warning of warnings) outcome.result.warnings.push(warning);
  return outcome;
}

/**
 * Apply a mapping to a file.
 *
 * Fields the mapping leaves null fall back to detection, so the user only has
 * to name the columns that were wrong. VCF and PLINK keep their own readers.
 */
export function applyMapping(
  text: string,
  mapping: ColumnMapping,
  options: MappingOptions = {},
): ParseOutcome {
  const body = text.replace(/^\uFEFF/, '');
  if (!body.trim()) return { ok: false, error: 'The file is empty.' };
  if (looksLikeVcf(body)) return applyVcfMapping(body, mapping, options);
  const table = tableText(body, options.delimiter);
  if (!table) return { ok: false, error: 'The file has no header row.' };
  if (table.truncated) {
    return {
      ok: false,
      error: `The file has more than ${MAX_IMPORT_ROWS.toLocaleString()} rows. Split it or import a smaller region.`,
    };
  }
  if (isPlinkHeader(table.header)) return applyPlinkMapping(table.header, table.rows, mapping, options);
  return applyTableMapping(table.header, table.rows, mapping, options);
}

/**
 * Genomic table import: CSV, TSV and VCF.
 *
 * Two rules drive everything here:
 *
 * 1. Never guess. If the source does not state the reference assembly, the
 *    result carries `assembly: null` and a warning. A genotype that cannot be
 *    resolved becomes an explicit status, never a silent `AA`.
 * 2. Never throw on data. A malformed cell is a warning; only a file with no
 *    marker columns at all is an error, because there is nothing to import.
 */
import {
  emptyStatusCounts,
  hasObservation,
  type DistributiveOmit,
  type GenotypeCall,
  type ImportStats,
  type Marker,
} from '../types/genomics';
import { normaliseChromosome } from './filters';
import { countWord, plural } from '../utils/plural';
import { at } from '../utils/at';

export interface ParsedImport {
  markers: Marker[];
  /** Calls keyed by the sample label found in the file, not yet mapped. */
  /**
   * Unscoped calls: the parser knows the marker, the sample label and the
   * genotype, but not which chart workbench the import belongs to. The store
   * stamps the scope when it persists them.
   */
  calls: (DistributiveOmit<GenotypeCall, 'individualId' | 'id' | 'scope'> & { sample: string })[];
  /** Sample labels present in the file, in file order. */
  samples: string[];
  warnings: string[];
  format: 'wide' | 'long' | 'vcf';
  assembly: string | null;
  stats: ImportStats;
  /**
   * The source header, when the file had one. Validation uses it to name
   * columns nobody mapped; it is optional so hand-built results still fit.
   */
  columns?: string[];
}

export type ParseOutcome = { ok: true; result: ParsedImport } | { ok: false; error: string };

export interface ImportLimits {
  rows: number;
  samples: number;
  calls: number;
}

export interface ImportOptions {
  /** Overrides whatever the file states. Used when the user resolves ambiguity. */
  assembly?: string | null;
  /** Calls below this quality are marked `LowQuality`. Default 20 (Phred). */
  qualityFloor?: number;
  /**
   * Tighter caps for tests or a caller with its own budget. Values above the
   * exported constants are clamped to them, so this can only narrow.
   */
  limits?: Partial<ImportLimits>;
  /**
   * The delimiter the user chose for a table, overriding detection. The
   * picker's TSV/CSV choice otherwise dies before it reaches the parser.
   */
  delimiter?: '\t' | ',';
}

const DEFAULT_QUALITY_FLOOR = 20;

/**
 * Hostile-input caps beyond the byte limit.
 *
 * Bytes alone are not a bound: a small file of commas can still materialise
 * millions of empty records, and a wide header can name millions of samples.
 * Real exports stay far below these; a file past them is refused rather than
 * parsed into a tab-killing structure.
 */
export const MAX_IMPORT_ROWS = 2_000_000;
export const MAX_IMPORT_SAMPLES = 100_000;
/**
 * Calls, not rows: a wide table is rows × samples, so the row and sample caps
 * alone would still allow billions of calls. 20× the documented 100k-call use.
 */
export const MAX_IMPORT_CALLS = 2_000_000;
/**
 * Fields in one record. Rows and samples alone do not bound a record: a file
 * with no newline is one record holding every delimiter, and a wide header can
 * put millions of cells on one line before any row cap fires. Twice the sample
 * cap leaves room for the canonical columns beside the samples.
 */
const MAX_IMPORT_FIELDS = MAX_IMPORT_SAMPLES * 2 + 16;

/** The record cap for one parse: a narrowed sample budget narrows it too. */
function fieldLimit(limits: ImportLimits): number {
  return Math.min(MAX_IMPORT_FIELDS, Math.max(32, limits.samples * 2 + 16));
}

/** Per-row warnings kept verbatim; the rest become one counted line. */
const ROW_WARNING_SAMPLE = 50;

interface RowWarnings {
  add(message: string): void;
  flush(): string[];
}

/**
 * Collect per-row warnings without letting a junk file materialise one string
 * per row. The first messages keep their existing style; the remainder are
 * counted so the user still knows they were skipped.
 */
function rowWarnings(): RowWarnings {
  const sample: string[] = [];
  let suppressed = 0;
  return {
    add(message) {
      if (sample.length < ROW_WARNING_SAMPLE) sample.push(message);
      else suppressed += 1;
    },
    flush() {
      if (suppressed === 0) return sample;
      return [
        ...sample,
        `${plural(suppressed, 'more row warning')} ${suppressed === 1 ? 'was' : 'were'} not listed.`,
      ];
    },
  };
}

function limitsOf(options: ImportOptions): ImportLimits {
  return {
    rows: Math.min(MAX_IMPORT_ROWS, options.limits?.rows ?? MAX_IMPORT_ROWS),
    samples: Math.min(MAX_IMPORT_SAMPLES, options.limits?.samples ?? MAX_IMPORT_SAMPLES),
    calls: Math.min(MAX_IMPORT_CALLS, options.limits?.calls ?? MAX_IMPORT_CALLS),
  };
}

function tooManyRows(limit = MAX_IMPORT_ROWS): string {
  return `The file has more than ${limit.toLocaleString()} rows. Split it or import a smaller region.`;
}

function tooManySamples(limit = MAX_IMPORT_SAMPLES): string {
  return `The file names more than ${limit.toLocaleString()} samples. Split it or import a narrower set.`;
}

function tooManyCalls(limit = MAX_IMPORT_CALLS): string {
  return `The file holds more than ${limit.toLocaleString()} calls. Split it or import a smaller region.`;
}

function tooManyFields(limit: number): string {
  return `A record holds more than ${limit.toLocaleString()} fields. This is not a genomic table; import a smaller, well-formed file.`;
}

/**
 * Split on line breaks without materialising every line first.
 *
 * A byte-capped file can still hold millions of short lines; stopping at
 * `max + 1` keeps the refusal cheap and the array bounded.
 */
export function splitLines(
  text: string,
  max = Number.POSITIVE_INFINITY,
): { lines: string[]; truncated: boolean } {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i <= text.length; i += 1) {
    if (i !== text.length && text[i] !== '\n') continue;
    // A trailing newline ends the last line; it does not start an empty one,
    // which would otherwise count against `max` and report a full file as
    // truncated.
    if (i === text.length && start === i) break;
    const end = i > start && text[i - 1] === '\r' ? i - 1 : i;
    lines.push(text.slice(start, end));
    start = i + 1;
    if (lines.length > max) return { lines, truncated: true };
  }
  return { lines, truncated: false };
}

/**
 * The identity of one marker/sample pair.
 *
 * Joining with `::` let `a::b` + `c` collide with `a` + `b::c`. A JSON tuple
 * has no separator to smuggle into and is only used inside one import.
 */
function pairKey(markerId: string, sample: string): string {
  return JSON.stringify([markerId, sample]);
}

/**
 * A persisted call id that is readable and unambiguous.
 *
 * Length-prefixing the marker id keeps `rs1::p1`-style ids recognisable while
 * ensuring two different pairs can never build the same string.
 */
export function callIdFor(markerId: string, individualId: string): string {
  return `${markerId.length}:${markerId}:${individualId}`;
}

/** Columns that name file metadata, never a person. */
const METADATA_HEADERS = new Set(['filter', 'info', 'format']);

const MISSING_TOKENS = new Set(['', 'na', 'n/a', 'nan', 'null', 'none', '?', '-9', 'unknown']);
const NOCALL_TOKENS = new Set(['.', './.', '.|.', 'nc', 'no call', 'nocall', '0/0?']);
const NOT_TESTED_TOKENS = new Set(['nt', 'not tested', 'untested', 'not run', 'no data', '-', '--']);

/** Header names that mean "this column is metadata", lower-cased and de-punctuated. */
const HEADER_ALIASES: Record<string, string[]> = {
  markerId: ['marker', 'markerid', 'marker_id', 'id', 'snp', 'snp_id', 'variant', 'variantid', 'variant_id', 'name'],
  rsid: ['rsid', 'rs_id', 'rs', 'dbsnp', 'dbsnp_id'],
  chromosome: ['chromosome', 'chrom', 'chr', 'chr_id', 'chromosome_name'],
  position: ['position', 'pos', 'bp', 'basepair', 'coordinate', 'start', 'location'],
  gene: ['gene', 'gene_symbol', 'genesymbol', 'symbol', 'genes'],
  ref: ['ref', 'reference', 'ref_allele', 'referenceallele'],
  alt: ['alt', 'alternate', 'alt_allele', 'alternateallele', 'alternate_allele'],
  assembly: ['assembly', 'genome', 'build', 'genome_build', 'reference_genome', 'genomebuild'],
  sample: ['individual', 'individual_id', 'individualid', 'person', 'person_id', 'sample', 'sample_id', 'subject', 'subject_id'],
  genotype: ['genotype', 'call', 'gt', 'alleles', 'genotype_call'],
  status: ['status', 'call_status', 'callstatus', 'qc', 'filter_status'],
  quality: ['quality', 'qual', 'gq', 'quality_score', 'score'],
};

/**
 * Canonical field a header names, or null when it names no known column.
 *
 * Exported because the mapping layer has to suggest a schema from the same
 * aliases the parser uses; two alias tables would drift apart.
 */
export function canonicalHeader(raw: string): string | null {
  const key = raw
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/[\s.-]+/g, '_')
    .replace(/^_|_$/g, '');
  const bare = key.replace(/_/g, '');
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    if (aliases.some((alias) => alias.replace(/_/g, '') === bare || alias === key)) return field;
  }
  return null;
}

/**
 * Choose the delimiter of a delimited table.
 *
 * Delimiters are counted outside quotes. A line using only one of them
 * decides alone; a mixed header -- a TSV whose labels contain commas, or a CSV
 * whose labels contain a tab -- is arbitrated by the next line, because the
 * data rows are what the file really is. A tie goes to tab when the file has
 * any, since the mixed header is the TSV case. Lines are scanned one at a
 * time up to the first newline, so a 256 MB file costs no more than the two
 * rows that decide.
 */
export function detectDelimiter(text: string): '\t' | ',' {
  let tabs = 0;
  let commas = 0;
  let inQuotes = false;
  // Mirrors the splitter: a quote opens a field only at its start (after
  // optional whitespace), and `""` inside quotes is an escaped quote, not two
  // toggles. A stray quote mid-field is data in both readers.
  let fieldStart = true;
  let start = 0;
  let sampled = 0;
  while (start < text.length && sampled < 2) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(start, end);
    start = newline === -1 ? text.length : newline + 1;
    if (!inQuotes && (!line.trim() || line.startsWith('#'))) continue;
    // A record cannot span lines outside quotes, so each new line starts a
    // field; inside quotes the field continues.
    if (!inQuotes) fieldStart = true;
    let lineTabs = 0;
    let lineCommas = 0;
    for (let i = 0; i < line.length; i += 1) {
      const ch = at(line, i);
      if (inQuotes) {
        if (ch === '"') {
          if (line[i + 1] === '"') i += 1;
          else inQuotes = false;
        }
        continue;
      }
      if (ch === '"' && fieldStart) {
        inQuotes = true;
        fieldStart = false;
      } else if (ch === '\t') {
        lineTabs += 1;
        fieldStart = true;
      } else if (ch === ',') {
        lineCommas += 1;
        fieldStart = true;
      } else if (!/\s/.test(ch)) {
        fieldStart = false;
      }
    }
    tabs += lineTabs;
    commas += lineCommas;
    sampled += 1;
    // One delimiter only: nothing a later line could say would change it.
    if (sampled === 1 && (lineTabs === 0 || lineCommas === 0)) break;
  }
  return tabs > 0 && tabs >= commas ? '\t' : ',';
}

/**
 * Split a delimited table into records, honouring quoted fields.
 *
 * The app's own CSV export quotes labels and genes that contain commas,
 * quotes or line breaks, so re-importing that file with a naive split would
 * shift every column after the first quoted one.
 */
export function splitRecords(
  text: string,
  delimiter: string,
  maxRecords = Number.POSITIVE_INFINITY,
  maxFields = MAX_IMPORT_FIELDS,
): {
  records: string[][];
  /** Source line each record started on, parallel to `records`. */
  recordLines: number[];
  unterminatedQuote: boolean;
  truncated: boolean;
  /** A record held more than `maxFields` fields; parsing stopped there. */
  oversized: boolean;
} {
  const records: string[][] = [];
  const recordLines: number[] = [];
  let record: string[] = [];
  let field = '';
  let fieldQuoted = false;
  let inQuotes = false;
  let comment = false;
  let truncated = false;
  let oversized = false;
  let lineNo = 1;
  let recordLine = 1;
  const pushField = () => {
    // A quoted field is data as written: trimming it would eat a deliberate
    // leading space that the exporter quoted to preserve.
    if (record.length >= maxFields) {
      oversized = true;
    } else {
      record.push(fieldQuoted ? field : field.trim());
    }
    field = '';
    fieldQuoted = false;
  };
  const pushRecord = () => {
    pushField();
    // A comment line is prose, not a record. It was read literally (so a comma
    // or quote in it could not swallow the file) and is dropped here; an
    // unquoted line in the data would otherwise vanish silently. The exporter
    // quotes a cell that starts with `#`, so a real `#p1` row survives.
    if (!comment) {
      records.push(record);
      recordLines.push(recordLine);
    }
    record = [];
    comment = false;
  };
  let i = 0;
  while (i < text.length && !oversized) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        if (ch === '\n') lineNo += 1;
        field += ch;
        i += 1;
      }
    } else if (ch === '"' && field.trim() === '') {
      inQuotes = true;
      field = '';
      fieldQuoted = true;
      i += 1;
    } else if (ch === '#' && field === '' && record.length === 0) {
      // A comment line is prose, not a record: read it to the end of the line
      // literally, so a comma or a quote in it cannot open a quoted field that
      // swallows the rest of the file.
      comment = true;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') {
        field += text[i];
        i += 1;
      }
    } else if (ch === delimiter) {
      pushField();
      i += 1;
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      pushRecord();
      i += 1;
      lineNo += 1;
      recordLine = lineNo;
      if (records.length > maxRecords) {
        truncated = true;
        break;
      }
    } else if (ch === '\n') {
      pushRecord();
      i += 1;
      lineNo += 1;
      recordLine = lineNo;
      if (records.length > maxRecords) {
        truncated = true;
        break;
      }
    } else {
      field += ch;
      i += 1;
    }
  }
  if (!truncated && !oversized && (field !== '' || record.length > 0 || comment)) pushRecord();
  return { records, recordLines, unterminatedQuote: inQuotes, truncated, oversized };
}

/**
 * Undo the spreadsheet formula guard `csvCell` adds on export.
 *
 * A text cell beginning with `=`, `+`, `-`, `@`, `|` or `%` is written as
 * `'=…` so a spreadsheet does not execute it. The apostrophe is
 * presentation, not part of the value, so it must not come back on
 * re-import. The character class must mirror `csvCell` exactly: `|cmd`
 * guarded on export but not unguarded here would come back as `'|cmd`.
 */
export function unescapeFormulaGuard(value: string): string {
  // One apostrophe is the guard `csvCell` added; any before it were data,
  // written one longer on export, so exactly one comes off.
  const match = /^(\s*)('+)([=+@|%-])/.exec(value);
  if (!match) return value;
  const [whole, leading, guards] = match;
  if (whole === undefined || leading === undefined || guards === undefined) return value;
  return `${leading}${guards.slice(1)}${value.slice(whole.length - 1)}`;
}

function nullable(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = unescapeFormulaGuard(value.trim());
  return trimmed === '' ? null : trimmed;
}

/**
 * A REF/ALT cell, where `.` is the VCF spelling of "not stated".
 *
 * Tables and VCF must agree: a `.` allele must become null rather than a
 * literal dot, or `0/1` resolves against nothing and stores `.G`.
 */
function allele(value: string | undefined): string | null {
  const text = nullable(value);
  return text === null || text === '.' ? null : text;
}

function parsePosition(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const cleaned = unescapeFormulaGuard(raw).replace(/[,_\s]/g, '');
  // A leading `+` is an ordinary positive sign; a hex or exponent form is not
  // a coordinate. Separators are conventions in genomic tables, not maths.
  if (!/^\+?\d+$/.test(cleaned)) return null;
  const value = Number(cleaned);
  // A position beyond 2^53 cannot be stored exactly in a number: accepting it
  // would silently record a different coordinate than the file states.
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseQuality(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const token = unescapeFormulaGuard(raw).trim();
  if (token === '') return null;
  // One strict grammar: no hex, no exponent, no thousands separators. A
  // malformed quality is absent, not silently rounded into a low one.
  if (!/^[+-]?\d+(\.\d+)?$/.test(token)) return null;
  const value = Number(token);
  return Number.isFinite(value) ? value : null;
}

/**
 * Canonical stored genotype: sorted alleles.
 *
 * A pair of single-base alleles keeps the historical compact form (`AG`) so
 * existing rows and readers are unchanged. Anything involving an indel is
 * separated (`A/AT`), because concatenating it would be ambiguous: `AAT` could
 * be `A` + `AT`, `AA` + `T` or one haploid token. Since every multi-character
 * allele is separated, a bare two-character token can only mean two bases.
 */
function canonicalGenotype(alleles: string[]): string {
  const sorted = alleles.map((allele) => allele.toUpperCase()).sort();
  return sorted.every((allele) => allele.length === 1) ? sorted.join('') : sorted.join('/');
}

/**
 * Normalise a genotype token to the store's canonical form.
 *
 * `A/G` and `G|A` are both `AG`; a heterozygous indel is `A/AT`, never the
 * ambiguous `AAT`. A bare `AT` is read as two one-character alleles; a longer
 * single token is treated as a homozygous indel allele, which is what the
 * common exports mean by it.
 */
export function normaliseGenotype(
  raw: string,
  ref?: string | null,
  alt?: string | null,
): { genotype: string | null; phased: boolean } {
  const trimmed = unescapeFormulaGuard(raw.trim()).toUpperCase();
  if (!trimmed) return { genotype: null, phased: false };
  // `.` is the VCF (and table) spelling of "not stated": it must never be
  // resolved as an allele, or `0/1` against `ref=.` would store `.G`.
  const reference = ref && ref !== '.' ? ref.toUpperCase() : null;
  const alternate = alt && alt !== '.' ? alt.toUpperCase() : null;
  if (trimmed.includes('/') || trimmed.includes('|')) {
    const phased = trimmed.includes('|');
    const alleles = trimmed
      .split(/[/|]/)
      .map((allele) => allele.trim())
      .filter((allele) => allele !== '');
    // The store is diploid: a tri-allelic token cannot be stored honestly.
    if (alleles.length > 2) return { genotype: null, phased };
    if (alleles.length === 0) return { genotype: null, phased };
    // VCF-style `0/1` in a delimited table: map the indices, never keep digits.
    if (alleles.every((allele) => /^\d+$/.test(allele))) {
      if (!reference || !alternate) return { genotype: null, phased };
      // The store names one REF and one ALT, so a second alternate allele
      // cannot be represented: dropping the call is honest, mapping it to
      // ALT1 would label the wrong genotype.
      if (alleles.some((allele) => Number(allele) > 1)) return { genotype: null, phased };
      const mapped = alleles.map((allele) => (allele === '0' ? reference : alternate));
      return { genotype: canonicalGenotype(mapped), phased };
    }
    const readable = alleles.every(
      (allele) =>
        /^[ACGTN]+$/.test(allele) || allele === reference || allele === alternate,
    );
    if (!readable) return { genotype: null, phased };
    return { genotype: canonicalGenotype(alleles), phased };
  }
  if (reference && alternate) {
    // Alleles written out in full, e.g. `A` vs `AT`.
    if (trimmed === reference || trimmed === alternate) {
      return { genotype: canonicalGenotype([trimmed, trimmed]), phased: false };
    }
  }
  if (trimmed.length === 2 && /^[ACGTN]{2}$/.test(trimmed)) {
    return { genotype: canonicalGenotype(trimmed.split('')), phased: false };
  }
  // A bare two-character token of known alleles, e.g. the store's `*A` for a
  // symbolic REF `*` and ALT `A`: each half must be a base or this marker's own
  // (possibly symbolic) allele.
  if (trimmed.length === 2) {
    const pair = trimmed.split('');
    if (
      pair.every(
        (allele) =>
          /^[ACGTN]$/.test(allele) || allele === reference || allele === alternate,
      )
    ) {
      return { genotype: canonicalGenotype(pair), phased: false };
    }
  }
  if (/^[ACGTN]+$/.test(trimmed)) {
    // A lone single-base (or longer nucleotide) allele: a homozygous/haploid
    // call. Anything else is a word like `failed` or `HET`, never a genotype,
    // and must not be doubled into a confident homozygote.
    return { genotype: canonicalGenotype([trimmed, trimmed]), phased: false };
  }
  return { genotype: null, phased: false };
}

/**
 * What one cell resolved to.
 *
 * The same discriminated union as `GenotypeCall`: an observed cell carries its
 * genotype and phase flag, a cell with no observation carries neither, so a
 * status and a genotype cannot contradict each other.
 */
type CellResolution =
  | { status: 'Called' | 'LowQuality'; genotype: string; phased: boolean; unrecognised: boolean }
  | { status: 'NoCall' | 'NotTested' | 'Missing'; unrecognised: boolean };

/** The fields every parsed call carries besides what its status decides. */
interface CallIdentity {
  markerId: string;
  sample: string;
  quality: number | null;
  chromosome: string;
  position: number;
  gene: string | null;
}

/**
 * Build one parsed call from a resolution.
 *
 * The only place a resolution becomes a stored call, so a non-observed cell
 * can never be stored with a genotype or a phase flag.
 */
function parsedCall(identity: CallIdentity, resolution: CellResolution): ParsedImport['calls'][number] {
  if (resolution.status === 'Called' || resolution.status === 'LowQuality') {
    return {
      ...identity,
      status: resolution.status,
      genotype: resolution.genotype,
      phased: resolution.phased,
    };
  }
  return { ...identity, status: resolution.status };
}

/** Resolve one genotype cell, honouring the distinct missing states. */
export function resolveCell(
  raw: string | undefined,
  ref?: string | null,
  alt?: string | null,
  quality?: number | null,
  qualityFloor = DEFAULT_QUALITY_FLOOR,
): CellResolution {
  const token = unescapeFormulaGuard((raw ?? '').trim());
  const lower = token.toLowerCase();

  if (NOCALL_TOKENS.has(lower)) return { status: 'NoCall', unrecognised: false };
  if (NOT_TESTED_TOKENS.has(lower)) return { status: 'NotTested', unrecognised: false };
  if (MISSING_TOKENS.has(lower)) return { status: 'Missing', unrecognised: false };

  const normalised = normaliseGenotype(token, ref, alt);
  if (!normalised.genotype) {
    return { status: 'Missing', unrecognised: true };
  }
  const lowQuality = quality !== null && quality !== undefined && quality < qualityFloor;
  return {
    status: lowQuality ? 'LowQuality' : 'Called',
    genotype: normalised.genotype,
    phased: normalised.phased,
    unrecognised: false,
  };
}

function markerFrom(parts: {
  rsid: string | null;
  chromosome: string;
  position: number;
  ref: string | null;
  alt: string | null;
  gene: string | null;
  assembly: string | null;
  explicitId: string | null;
}): Marker {
  const id =
    parts.explicitId ||
    parts.rsid ||
    // Upper-cased alleles: `sameVariantIdentity` compares alleles in upper case,
    // so `a>g` and `A>G` must not become two ids for one variant.
    `${parts.chromosome}:${parts.position}${parts.ref ? `:${parts.ref.toUpperCase()}>${(parts.alt ?? '?').toUpperCase()}` : ''}`;
  return {
    id,
    rsid: parts.rsid,
    chromosome: parts.chromosome,
    position: parts.position,
    ref: parts.ref,
    alt: parts.alt,
    gene: parts.gene,
    assembly: parts.assembly,
  };
}
/**
 * True when two rows describe the same variant: same place, same alleles.
 *
 * Annotation (gene, rsID, assembly) is deliberately not part of it. A long
 * table often states a marker's annotation on its first row and leaves later
 * rows blank; comparing annotation here dropped every later call.
 */
function sameVariantIdentity(a: Marker, b: Marker): boolean {
  return (
    a.chromosome === b.chromosome &&
    a.position === b.position &&
    (a.ref ?? '').toUpperCase() === (b.ref ?? '').toUpperCase() &&
    (a.alt ?? '').toUpperCase() === (b.alt ?? '').toUpperCase()
  );
}

/** The place alone: what a row stating no allele can still be matched on. */
function coordinateKey(marker: Marker): string {
  return `${marker.chromosome}\u0000${marker.position}`;
}

/**
 * True when `b` repeats `a`'s place and every allele it does state agrees.
 *
 * A blank REF/ALT cell states nothing, so it is never a disagreement; two
 * stated alleles must match exactly. Used to read a repeat row that leaves the
 * alleles blank against the marker already stored, instead of minting a second
 * marker (with no alleles) whose numeric genotype cannot be resolved.
 */
function sameVariantOrUnstated(a: Marker, b: Marker): boolean {
  if (a.chromosome !== b.chromosome || a.position !== b.position) return false;
  const agrees = (x: string | null, y: string | null) =>
    x === null || y === null || x.toUpperCase() === y.toUpperCase();
  return agrees(a.ref, b.ref) && agrees(a.alt, b.alt);
}

/**
 * Fill annotation a repeated row adds to the stored marker.
 *
 * A blank cell is not a disagreement: it states nothing. Two different
 * non-blank values are, and are returned so the caller can say the first was
 * kept instead of silently choosing one.
 */
function mergeAnnotation(
  stored: Marker,
  incoming: Marker,
): { marker: Marker; conflicts: string[] } {
  const conflicts: string[] = [];
  const pick = (field: 'gene' | 'rsid' | 'assembly'): string | null => {
    const first = stored[field];
    const next = incoming[field];
    if (first && next && first !== next) conflicts.push(field);
    return first ?? next;
  };
  const pickAllele = (field: 'ref' | 'alt'): string | null => {
    const first = stored[field];
    const next = incoming[field];
    if (first && next && first.toUpperCase() !== next.toUpperCase()) conflicts.push(field);
    return first ?? next;
  };
  const merged = {
    ...stored,
    ref: pickAllele('ref'),
    alt: pickAllele('alt'),
    gene: pick('gene'),
    rsid: pick('rsid'),
    assembly: pick('assembly'),
  };
  const changed =
    merged.ref !== stored.ref ||
    merged.alt !== stored.alt ||
    merged.gene !== stored.gene ||
    merged.rsid !== stored.rsid ||
    merged.assembly !== stored.assembly;
  return { marker: changed ? merged : stored, conflicts };
}

/**
 * The variant identity `sameVariantIdentity` compares, as one string: chromosome,
 * position and upper-cased alleles. A Set of these answers “have I seen this
 * exact variant under any id?” in O(1) instead of rescanning every marker.
 */
function variantKey(marker: Marker): string {
  return [
    marker.chromosome,
    marker.position,
    (marker.ref ?? '').toUpperCase(),
    (marker.alt ?? '').toUpperCase(),
  ].join('\u0000');
}

function finish(
  markers: Marker[],
  calls: ParsedImport['calls'],
  samples: string[],
  warnings: string[],
  format: ParsedImport['format'],
  assembly: string | null,
): ParseOutcome {
  if (markers.length === 0) {
    return { ok: false, error: 'The header was read, but it holds no marker rows.' };
  }
  const byStatus = emptyStatusCounts();
  for (const call of calls) byStatus[call.status] += 1;
  return {
    ok: true,
    result: {
      markers,
      calls,
      samples,
      warnings,
      format,
      assembly,
      stats: { markers: markers.length, calls: calls.length, byStatus },
    },
  };
}

/** VCF: `#CHROM POS ID REF ALT QUAL FILTER INFO FORMAT SAMPLE…` */
function parseVcf(text: string, options: ImportOptions): ParseOutcome {
  const qualityFloor = options.qualityFloor ?? DEFAULT_QUALITY_FLOOR;
  const warnings: string[] = [];
  let statedAssembly: string | null = null;
  const limits = limitsOf(options);
  const { lines, truncated } = splitLines(text, limits.rows);
  if (truncated) return { ok: false, error: tooManyRows(limits.rows) };
  let headerIndex = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = at(lines, i);
    if (line.startsWith('##reference=')) statedAssembly = line.slice('##reference='.length).trim();
    if (line.startsWith('##assembly=')) statedAssembly = line.slice('##assembly='.length).trim();
    if (line.startsWith('##contig=<') && !statedAssembly) {
      const contigAssembly = /assembly=([^,>]+)/.exec(line)?.[1];
      if (contigAssembly) statedAssembly = contigAssembly;
    }
    if (line.startsWith('#CHROM')) {
      headerIndex = i;
      break;
    }
  }
  if (headerIndex === -1) return { ok: false, error: 'This VCF has no #CHROM header line.' };

  const fieldCap = fieldLimit(limits);
  const header = at(lines, headerIndex)
    .replace(/^#/, '')
    .split('\t', fieldCap + 1)
    .map((cell) => cell.trim());
  // Counted before deduplicating: a header repeating one name costs a column
  // per repeat, and a header with millions of cells must be refused before the
  // sample list is materialised.
  if (header.length > fieldCap) return { ok: false, error: tooManyFields(fieldCap) };
  // Keep the `#` on the first cell: it is what the source says, and the mapping
  // layer matches headers verbatim.
  const sourceHeader = ['#CHROM', ...header.slice(1)];
  const sampleColumns = header.slice(9);
  if (sampleColumns.length === 0) return { ok: false, error: 'This VCF has no sample columns.' };
  // The raw column count, before duplicates collapse: a header repeating one
  // name 100k times names one sample but still costs 100k columns.
  if (sampleColumns.length > limits.samples) {
    return { ok: false, error: tooManySamples(limits.samples) };
  }
  // A repeated or unnamed sample column is one sample: the call key already
  // collapses it, and listing it twice makes the sample picker show it twice.
  const samples = [...new Set(sampleColumns.filter((sample) => sample !== ''))];
  if (samples.length > limits.samples) {
    return { ok: false, error: tooManySamples(limits.samples) };
  }
  if (samples.length !== sampleColumns.length) {
    const duplicateColumns = sampleColumns.length - samples.length;
    warnings.push(
      `${plural(duplicateColumns, 'duplicate or unnamed sample column')} ${duplicateColumns === 1 ? 'was' : 'were'} collapsed into one sample.`,
    );
  }

  const markers: Marker[] = [];
  const calls: ParsedImport['calls'] = [];
  const seenMarkers = new Map<string, Marker>();
  // Every variant kept so far, by identity: the collision scan below is then
  // one Map lookup instead of rescanning every prior marker per row.
  const seenVariants = new Map<string, Marker>();
  // One call per marker/sample pair, but a repeated sample column may still
  // carry a real genotype after a missing one: the first non-missing wins.
  const callIndexByKey = new Map<string, number>();
  let duplicates = 0;
  let disambiguated = 0;
  let unrepresentedAlleles = 0;
  let unrecognisedVcf = 0;
  const rowNotes = rowWarnings();

  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const line = at(lines, i);
    if (line.startsWith('#CHROM')) {
      // A second header means concatenated VCFs: the records after it carry
      // their own sample columns, and reading them against the first header
      // would silently attribute genotypes to the wrong person.
      return {
        ok: false,
        error: `This VCF has a second #CHROM header (line ${i + 1}), so it looks like several VCF files concatenated. Import each file separately, or merge them into one VCF first.`,
      };
    }
    if (!line.trim() || line.startsWith('#')) continue;
    const cells = line.split('\t', fieldCap + 1);
    if (cells.length > fieldCap) return { ok: false, error: tooManyFields(fieldCap) };
    if (cells.length < 8) {
      rowNotes.add(`Line ${i + 1} has ${cells.length} columns; skipped.`);
      continue;
    }
    // A line with more sample columns than the header names would have its
    // extra genotypes silently dropped; say so instead.
    const expectedCells = 9 + sampleColumns.length;
    if (cells.length > expectedCells) {
      const extraCells = cells.length - expectedCells;
      rowNotes.add(
        `Line ${i + 1} has ${cells.length} columns but the header names ${expectedCells}; the extra ${countWord(extraCells, 'cell')} ${extraCells === 1 ? 'was' : 'were'} ignored.`,
      );
    }
    const chromosome = normaliseChromosome(unescapeFormulaGuard(at(cells, 0)));
    if (!chromosome) {
      rowNotes.add(`Line ${i + 1} has no chromosome; skipped.`);
      continue;
    }
    const position = parsePosition(cells[1]);
    if (position === null) {
      rowNotes.add(`Line ${i + 1} has a position of "${cells[1]}"; skipped.`);
      continue;
    }
    const ref = allele(cells[3]);
    const altField = allele(cells[4]);
    const alt = altField ? at(altField.split(','), 0).trim() : null;
    const info = cells[7] ?? '';
    const geneMatch = /(?:^|;)GENE(?:INFO)?=([^;]+)/.exec(info);
    const geneCapture = geneMatch?.[1];
    const gene = geneCapture
      ? geneCapture
          .split(/[:,|]/)
          .map((value) => value.trim())
          .filter((value) => value && !/^\d+$/.test(value))[0] ?? null
      : null;
    let marker = markerFrom({
      rsid: nullable(cells[2]) && cells[2] !== '.' ? nullable(cells[2]) : null,
      chromosome,
      position,
      ref,
      alt,
      gene,
      assembly: options.assembly ?? statedAssembly,
      explicitId: null,
    });
    const existingMarker = seenMarkers.get(marker.id);
    if (existingMarker) {
      if (sameVariantIdentity(existingMarker, marker)) {
        duplicates += 1;
        continue;
      }
      // An exact repeat of a record already disambiguated is still a duplicate.
      if (seenVariants.has(variantKey(marker))) {
        duplicates += 1;
        continue;
      }
      // A split multi-allelic site repeats its ID on several records. Dropping
      // the later ones would lose their calls, so keep every record under a
      // coordinate-qualified id instead.
      const base = marker.id;
      let candidate = `${base}:${marker.chromosome}:${marker.position}:${marker.ref ?? '?'}>${marker.alt ?? '?'}`;
      let suffix = 2;
      while (seenMarkers.has(candidate)) {
        candidate = `${base}:${marker.chromosome}:${marker.position}:${marker.ref ?? '?'}>${marker.alt ?? '?'}#${suffix}`;
        suffix += 1;
      }
      marker = { ...marker, id: candidate };
      disambiguated += 1;
      seenMarkers.set(marker.id, marker);
      seenVariants.set(variantKey(marker), marker);
      markers.push(marker);
    } else {
      const sameVariant = seenVariants.get(variantKey(marker));
      if (sameVariant) {
        // Same locus and alleles under another id: read against the stored
        // marker instead of duplicating the variant and its calls.
        marker = sameVariant;
      } else {
        seenMarkers.set(marker.id, marker);
        seenVariants.set(variantKey(marker), marker);
        markers.push(marker);
      }
    }

    const format = (cells[8] ?? '').split(':');
    const gtIndex = format.indexOf('GT');
    if (gtIndex === -1) {
      rowNotes.add(`Line ${i + 1} has no GT field; calls skipped.`);
      continue;
    }
    const filterField = (cells[6] ?? '').toUpperCase();
    for (let s = 0; s < sampleColumns.length; s += 1) {
      const sample = sampleColumns[s];
      if (!sample) continue;
      // A sample column the line does not carry is an unreadable cell, not an
      // absent person: record it as missing so the dataset stays complete.
      const sampleField = cells[9 + s] ?? '.';
      const values = sampleField.split(':');
      const rawGt = values[gtIndex];
      const quality = parseQuality(values[format.indexOf('GQ')]);
      const key = pairKey(marker.id, sample);
      const phased = Boolean(rawGt && rawGt.includes('|'));
      const alleles = rawGt ? rawGt.split(/[/|]/) : [];

      let resolution: CellResolution;
      if (!rawGt || alleles.length === 0 || alleles.every((allele) => allele === '.')) {
        resolution = {
          status: alleles.length > 0 ? 'NoCall' : 'Missing',
          unrecognised: false,
        };
      } else if (alleles.some((allele) => allele === '.')) {
        resolution = { status: 'Missing', unrecognised: false };
      } else if (alleles.length > 2) {
        // The store is diploid: a tri-allelic GT cannot be kept honestly.
        resolution = { status: 'Missing', unrecognised: true };
      } else {
        const resolved = alleles.map((allele) => {
          if (allele === '0') return ref;
          const index = Number(allele);
          if (!Number.isFinite(index) || index <= 0) return null;
          if (index === 1) return alt ?? null;
          // A second ALT is a different allele, not the first one. Reading it as
          // ALT1 would silently change the genotype, so the call is unusable.
          unrepresentedAlleles += 1;
          return null;
        });
        if (resolved.some((allele) => allele === null)) {
          resolution = { status: 'Missing', unrecognised: true };
        } else {
          // The store is diploid. A haploid GT (`1`, `0`) names one allele, not
          // one character: doubling it here matches normaliseGenotype, and a
          // re-import of the stored form then reads `GG`, not `G`. The null
          // check above guarantees no null survives; filtering restates that
          // for the type system.
          const alleleNames = resolved.filter((allele): allele is string => allele !== null);
          const pair =
            alleleNames.length === 1
              ? [at(alleleNames, 0), at(alleleNames, 0)]
              : alleleNames;
          const genotype = canonicalGenotype(pair);
          const flagFailed = filterField !== '' && filterField !== 'PASS' && filterField !== '.';
          const lowQuality = flagFailed || (quality !== null && quality < qualityFloor);
          resolution = {
            status: lowQuality ? 'LowQuality' : 'Called',
            genotype,
            phased,
            unrecognised: false,
          };
        }
      }

      if (resolution.unrecognised) unrecognisedVcf += 1;
      const existingIndex = callIndexByKey.get(key);
      if (existingIndex !== undefined) {
        const existing = at(calls, existingIndex);
        // A repeated sample column: keep one call, but let a later real
        // genotype replace a missing one (the table path does the same).
        if (!hasObservation(existing.status) && hasObservation(resolution.status)) {
          calls[existingIndex] = parsedCall(
            {
              markerId: existing.markerId,
              sample: existing.sample,
              quality,
              chromosome: existing.chromosome,
              position: existing.position,
              gene: existing.gene,
            },
            resolution,
          );
        } else {
          duplicates += 1;
        }
        continue;
      }
      if (calls.length >= limits.calls) return { ok: false, error: tooManyCalls(limits.calls) };
      callIndexByKey.set(key, calls.length);
      calls.push(
        parsedCall(
          {
            markerId: marker.id,
            sample,
            quality,
            chromosome: marker.chromosome,
            position: marker.position,
            gene: marker.gene,
          },
          resolution,
        ),
      );
    }
  }

  if (duplicates > 0) {
    warnings.push(
      `${plural(duplicates, 'duplicate marker/call record')} ${duplicates === 1 ? 'was' : 'were'} skipped.`,
    );
  }
  if (disambiguated > 0) {
    warnings.push(
      `${plural(disambiguated, 'VCF record')} reused a marker ID for a different variant; they were kept under a coordinate-qualified ID.`,
    );
  }
  if (unrepresentedAlleles > 0) {
    warnings.push(
      `${plural(unrepresentedAlleles, 'call')} carried a second ALT allele this import cannot name; they were recorded as missing rather than mapped onto ALT1.`,
    );
  }
  if (unrecognisedVcf > 0) {
    warnings.push(
      `${plural(unrecognisedVcf, 'genotype cell')} could not be read and ${unrecognisedVcf === 1 ? 'was' : 'were'} recorded as Missing.`,
    );
  }
  if (!statedAssembly && !options.assembly) {
    warnings.push('The VCF does not state a reference assembly. Set one before comparing coordinates.');
  }
  warnings.push(...rowNotes.flush());
  const outcome = finish(markers, calls, samples, warnings, 'vcf', options.assembly ?? statedAssembly);
  if (outcome.ok) outcome.result.columns = sourceHeader;
  return outcome;
}

/**
 * A leading `#` line that is really the header, with the text after it.
 *
 * Only the first non-blank line is considered, and only when its first cell
 * names a known header field (`#CHROM` -> chromosome): a prose comment is left
 * to the splitter. A quoted line is already kept by the splitter, so it is not
 * handled here.
 */
export function leadingCommentHeader(
  text: string,
  delimiter: string,
): { cells: string[]; line: number; rest: string } | null {
  let start = 0;
  let lineNo = 1;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(start, end).replace(/\r$/, '');
    if (line.trim() !== '') {
      if (!line.startsWith('#') || line.startsWith('##')) return null;
      if (line.trimStart().startsWith('"')) return null;
      const cells = line.split(delimiter);
      if (canonicalHeader(cells[0] ?? '') === null) return null;
      return {
        cells,
        line: lineNo,
        rest: text.slice(newline === -1 ? text.length : newline + 1),
      };
    }
    start = newline === -1 ? text.length : newline + 1;
    lineNo += 1;
  }
  return null;
}

function parseTable(text: string, options: ImportOptions): ParseOutcome {
  const qualityFloor = options.qualityFloor ?? DEFAULT_QUALITY_FLOOR;
  const limits = limitsOf(options);
  const delimiter = options.delimiter ?? detectDelimiter(text);
  // `splitRecords` drops an unquoted `#` line as a comment. That is right for
  // prose, but a comma-separated `#CHROM,POS,...` header is a real header (VCF
  // detection needs a tab), so put it back before splitting the rest.
  const rescued = leadingCommentHeader(text, delimiter);
  const { records, recordLines, unterminatedQuote, truncated, oversized } = splitRecords(
    rescued ? rescued.rest : text,
    delimiter,
    limits.rows,
    fieldLimit(limits),
  );
  if (oversized) return { ok: false, error: tooManyFields(fieldLimit(limits)) };
  if (rescued) {
    records.unshift(rescued.cells);
    recordLines.unshift(rescued.line);
  }
  if (truncated || records.length > limits.rows) {
    return { ok: false, error: tooManyRows(limits.rows) };
  }
  // Comments are already gone: `splitRecords` drops an unquoted `#` line and
  // keeps a quoted one, so a data row beginning with `#` is not mistaken for
  // prose here. The one exception is the rescued header above.
  const headerIndex = records.findIndex((record) =>
    record.some((cell) => cell.trim() !== ''),
  );
  if (headerIndex === -1) return { ok: false, error: 'The file is empty.' };

  const header = at(records, headerIndex);
  const fields: Record<string, number> = {};
  const sampleColumns: { label: string; index: number }[] = [];
  const duplicateFields = new Set<string>();
  const metadataColumns = new Set<string>();

  header.forEach((cell, index) => {
    const label = unescapeFormulaGuard(cell.trim());
    const field = canonicalHeader(label);
    if (field) {
      if (fields[field] === undefined) fields[field] = index;
      else duplicateFields.add(label);
    } else if (label && METADATA_HEADERS.has(label.toLowerCase())) {
      // FILTER, INFO and FORMAT name no person: importing one as a sample would
      // invent a person whose "genotype" is a metadata word.
      metadataColumns.add(label);
    } else if (label) {
      // Anything that is not a known column is read as a sample.
      sampleColumns.push({ label, index });
    }
  });

  if (fields.chromosome === undefined || fields.position === undefined) {
    return {
      ok: false,
      error:
        'This file needs at least a chromosome column and a position column. Found: ' +
        header.join(', '),
    };
  }

  const longFormat = fields.sample !== undefined && fields.genotype !== undefined;
  const sampleField = fields.sample;
  const genotypeField = fields.genotype;
  if (!longFormat && sampleColumns.length === 0) {
    return { ok: false, error: 'No per-individual genotype columns were found.' };
  }

  const warnings: string[] = [];
  if (duplicateFields.size > 0) {
    const fields = [...duplicateFields];
    warnings.push(
      `The header repeats the ${fields.join(', ')} ${countWord(fields.length, 'column')}; only the first was used.`,
    );
  }
  if (metadataColumns.size > 0) {
    const fields = [...metadataColumns];
    warnings.push(
      `The header ${countWord(fields.length, 'column')} ${fields.join(', ')} ${fields.length === 1 ? 'names' : 'name'} file metadata, not a person, and ${fields.length === 1 ? 'was' : 'were'} not imported.`,
    );
  }
  if (!longFormat) {
    // A wide table writes calls in sample columns; a canonical call column is
    // silently unusable there, which is exactly what a sample named
    // `genotype` or `status` looks like. Say so rather than dropping it.
    const ignored = (['sample', 'genotype', 'status', 'quality'] as const).filter(
      (field) => fields[field] !== undefined,
    );
    if (ignored.length > 0) {
      warnings.push(
        `The header ${countWord(ignored.length, 'column')} ${ignored.join(', ')} ${ignored.length === 1 ? 'names' : 'name'} call fields, but a wide table writes calls in sample columns; ${ignored.length === 1 ? 'it was' : 'they were'} ignored.`,
      );
    }
  }
  const markers: Marker[] = [];
  const calls: ParsedImport['calls'] = [];
  const markerById = new Map<string, Marker>();
  // The same variant may come back under another id: a later long-table row
  // leaves the rsID/marker cell blank, or writes the alleles in another case.
  // Identity is the variant, not its label.
  const markerByVariant = new Map<string, Marker>();
  // Marker ids at each chromosome/position, so a row that states no allele can
  // still be read against the one variant stored there.
  const markerIdsByCoordinate = new Map<string, string[]>();
  // Where each stored marker sits in `markers`, so a merged annotation can
  // replace it without rescanning the array.
  const markerIndexById = new Map<string, number>();
  // Where each stored call sits in `calls`, so a repeat can replace a
  // non-observational cell with a real genotype instead of being dropped.
  const callIndexByKey = new Map<string, number>();
  // Calls grouped by marker: filling a marker's gene onto its calls touches
  // only that marker's rows instead of rescanning every call in the file.
  const callIndicesByMarker = new Map<string, number[]>();
  // One entry per distinct person, in file order: a repeated header name names
  // the same sample, and the call key already keeps only its first call.
  const samples = longFormat
    ? []
    : [...new Set(sampleColumns.map((column) => column.label))];
  // Raw columns first: a header repeating one sample name costs a column per
  // repeat, and deduplicating before the cap would hide that. A long table
  // names its sample in one canonical column; extra header cells there are
  // ignored metadata, not samples.
  if (
    !longFormat &&
    (sampleColumns.length > limits.samples || samples.length > limits.samples)
  ) {
    return { ok: false, error: tooManySamples(limits.samples) };
  }
  // Membership twin of `samples` for the long-format accumulation below: one
  // Set lookup per row instead of scanning every sample seen so far.
  const seenSamples = new Set(samples);
  if (!longFormat && samples.length !== sampleColumns.length) {
    warnings.push(
      `${plural(sampleColumns.length - samples.length, 'duplicate sample column name')} ${sampleColumns.length - samples.length === 1 ? 'was' : 'were'} collapsed into one sample.`,
    );
  }
  let statedAssembly: string | null = null;
  let duplicates = 0;
  let disambiguated = 0;
  let unrecognised = 0;
  const rowNotes = rowWarnings();

  for (let i = headerIndex + 1; i < records.length; i += 1) {
    const cells = at(records, i);
    if (cells.every((cell) => cell.trim() === '')) {
      continue;
    }
    const chromosome = normaliseChromosome(
      unescapeFormulaGuard(cells[fields.chromosome] ?? ''),
    );
    const position = parsePosition(cells[fields.position]);
    if (!chromosome || position === null) {
      rowNotes.add(`Line ${recordLines[i] ?? i + 1} has no usable chromosome/position; skipped.`);
      continue;
    }
    const ref = fields.ref !== undefined ? allele(cells[fields.ref]) : null;
    const alt = fields.alt !== undefined ? allele(cells[fields.alt]) : null;
    const gene = fields.gene !== undefined ? nullable(cells[fields.gene]) : null;
    const rowAssembly = fields.assembly !== undefined ? nullable(cells[fields.assembly]) : null;
    let marker = markerFrom({
      rsid: fields.rsid !== undefined ? nullable(cells[fields.rsid]) : null,
      chromosome,
      position,
      ref,
      alt,
      gene,
      assembly: options.assembly ?? rowAssembly ?? statedAssembly,
      explicitId: fields.markerId !== undefined ? nullable(cells[fields.markerId]) : null,
    });
    let storedMarker = markerById.get(marker.id);
    if (storedMarker && !sameVariantIdentity(storedMarker, marker)) {
      if (sameVariantOrUnstated(storedMarker, marker)) {
        // The id repeats a stored marker but leaves REF/ALT blank: a blank
        // cell states nothing, so read the row against the stored alleles
        // rather than minting a second marker that cannot resolve `0/1`.
      } else {
        const sameVariant = markerByVariant.get(variantKey(marker));
        if (sameVariant) {
          // The id names another variant, but this variant is already stored
          // under a different id: read the row against the stored marker.
          storedMarker = sameVariant;
        } else {
          // A split multi-allelic site reuses one ID for several records.
          // Dropping the later ones would lose their calls, so keep every
          // record under a coordinate-qualified id instead, as the VCF path
          // does.
          const base = marker.id;
          let candidate = `${base}:${marker.chromosome}:${marker.position}:${marker.ref ?? '?'}>${marker.alt ?? '?'}`;
          let suffix = 2;
          while (markerById.has(candidate)) {
            candidate = `${base}:${marker.chromosome}:${marker.position}:${marker.ref ?? '?'}>${marker.alt ?? '?'}#${suffix}`;
            suffix += 1;
          }
          marker = { ...marker, id: candidate };
          disambiguated += 1;
          storedMarker = undefined;
        }
      }
    } else if (!storedMarker) {
      storedMarker = markerByVariant.get(variantKey(marker));
      if (!storedMarker && marker.ref === null && marker.alt === null) {
        // No id and no alleles: if one variant is stored at this place, the
        // row can only describe it.
        const atCoordinate = markerIdsByCoordinate.get(coordinateKey(marker));
        if (atCoordinate && atCoordinate.length === 1) {
          storedMarker = markerById.get(at(atCoordinate, 0));
        }
      }
    }
    if (storedMarker) {
      if (
        storedMarker.assembly &&
        marker.assembly &&
        storedMarker.assembly !== marker.assembly
      ) {
        // Assembly is the coordinate space, not annotation: the same numbers
        // under GRCh37 and GRCh38 are not the same place.
        rowNotes.add(
          `Line ${recordLines[i] ?? i + 1} repeats marker ${storedMarker.id} with a different assembly (${storedMarker.assembly} vs ${marker.assembly}); skipped.`,
        );
        continue;
      }
      // Annotation differences are not a new variant: fill what the stored
      // marker lacks, and report a real disagreement instead of dropping the
      // row (which used to lose every later call in a long table).
      const merged = mergeAnnotation(storedMarker, marker);
      if (merged.conflicts.length > 0) {
        rowNotes.add(
          `Line ${recordLines[i] ?? i + 1} repeats marker ${storedMarker.id} with a different ${merged.conflicts.join('/')} annotation; the first was kept.`,
        );
      }
      if (merged.marker !== storedMarker) {
        const previousVariant = variantKey(storedMarker);
        const nextVariant = variantKey(merged.marker);
        markerById.set(merged.marker.id, merged.marker);
        if (previousVariant !== nextVariant) markerByVariant.delete(previousVariant);
        markerByVariant.set(nextVariant, merged.marker);
        const markerIndex = markerIndexById.get(merged.marker.id);
        if (markerIndex === undefined) {
          throw new Error(`Marker ${merged.marker.id} has no stored index`);
        }
        markers[markerIndex] = merged.marker;
        if (merged.marker.gene && merged.marker.gene !== storedMarker.gene) {
          const markerCalls = callIndicesByMarker.get(merged.marker.id);
          if (markerCalls) {
            for (const c of markerCalls) {
              const call = at(calls, c);
              if (call.gene === null) {
                calls[c] = { ...call, gene: merged.marker.gene };
              }
            }
          }
        }
        // A kept repeat stating an assembly is as good a default as a first
        // row: later rows without one must agree with this marker.
        if (statedAssembly === null && merged.marker.assembly !== null) {
          statedAssembly = merged.marker.assembly;
        }
      }
      // In a long table a marker repeats once per individual; that is not a
      // duplicate. Every call is read against the marker that was stored.
      marker = merged.marker;
    } else {
      // The assembly becomes the file's default only when a *kept* row states
      // it. A skipped collision must not lend its assembly to every marker.
      if (statedAssembly === null && rowAssembly !== null) statedAssembly = rowAssembly;
      markerIndexById.set(marker.id, markers.length);
      markerById.set(marker.id, marker);
      markerByVariant.set(variantKey(marker), marker);
      const atCoordinate = markerIdsByCoordinate.get(coordinateKey(marker));
      if (atCoordinate) atCoordinate.push(marker.id);
      else markerIdsByCoordinate.set(coordinateKey(marker), [marker.id]);
      markers.push(marker);
    }

    if (longFormat) {
      const sample = sampleField === undefined ? '' : (nullable(at(cells, sampleField)) ?? '');
      if (!sample) {
        rowNotes.add(`Line ${recordLines[i] ?? i + 1} has no individual identifier; skipped.`);
        continue;
      }
      if (!seenSamples.has(sample)) {
        seenSamples.add(sample);
        samples.push(sample);
        if (samples.length > limits.samples) {
          return { ok: false, error: tooManySamples(limits.samples) };
        }
      }
      const key = pairKey(marker.id, sample);
      const quality = fields.quality !== undefined ? parseQuality(at(cells, fields.quality)) : null;
      const resolution = resolveCell(
        genotypeField === undefined ? undefined : at(cells, genotypeField),
        marker.ref,
        marker.alt,
        quality,
        qualityFloor,
      );
      const statusToken =
        fields.status !== undefined
          ? unescapeFormulaGuard((at(cells, fields.status) ?? '').trim()).toLowerCase()
          : '';
      // A status column can override or downgrade the cell, but the outcome is
      // still one resolution: the stored call never pairs a status with a
      // genotype it cannot carry.
      let stored: CellResolution = resolution;
      if (statusToken === 'nocall' || statusToken === 'no call' || statusToken === 'nc') {
        stored = { status: 'NoCall', unrecognised: resolution.unrecognised };
      } else if (['nottested', 'not tested', 'nt', 'untested'].includes(statusToken)) {
        // The view export writes `NotTested` with an empty genotype. Without
        // this branch the empty cell would re-import as `Missing`, and the
        // README promises the two states stay distinct.
        stored = { status: 'NotTested', unrecognised: resolution.unrecognised };
      } else if (
        statusToken &&
        !['pass', 'passed', 'ok', 'called', '.', 'true', '1', 'missing', 'unknown', 'not tested', 'nt', 'untested'].includes(statusToken) &&
        (resolution.status === 'Called' || resolution.status === 'LowQuality')
      ) {
        // Any other explicit status (fail, low quality, …) is a doubtful call,
        // but a passing word must never downgrade a good genotype.
        stored = { ...resolution, status: 'LowQuality' };
      }
      const existingIndex = callIndexByKey.get(key);
      if (existingIndex !== undefined) {
        const existing = at(calls, existingIndex);
        if (!hasObservation(existing.status) && hasObservation(stored.status)) {
          // The first row carried no observed genotype; the repeat does.
          calls[existingIndex] = parsedCall(
            {
              markerId: existing.markerId,
              sample: existing.sample,
              quality,
              chromosome: existing.chromosome,
              position: existing.position,
              gene: existing.gene,
            },
            stored,
          );
        } else {
          duplicates += 1;
        }
        // Counted even though the call was not stored: the cell was still
        // unreadable, and the summary must not hide it as a mere duplicate.
        if (resolution.unrecognised) unrecognised += 1;
        continue;
      }
      if (resolution.unrecognised) unrecognised += 1;
      if (calls.length >= limits.calls) return { ok: false, error: tooManyCalls(limits.calls) };
      const callIndex = calls.length;
      callIndexByKey.set(key, callIndex);
      const markerCalls = callIndicesByMarker.get(marker.id);
      if (markerCalls) markerCalls.push(callIndex);
      else callIndicesByMarker.set(marker.id, [callIndex]);
      calls.push(
        parsedCall(
          {
            markerId: marker.id,
            sample,
            quality,
            chromosome: marker.chromosome,
            position: marker.position,
            gene: marker.gene,
          },
          stored,
        ),
      );
      continue;
    }

    for (const column of sampleColumns) {
      const key = pairKey(marker.id, column.label);
      // The stored marker's alleles win: a repeat row may leave REF/ALT blank
      // while its numeric genotype still refers to the variant already stored.
      const resolution = resolveCell(
        at(cells, column.index),
        marker.ref,
        marker.alt,
        null,
        qualityFloor,
      );
      const existingIndex = callIndexByKey.get(key);
      if (existingIndex !== undefined) {
        const existing = at(calls, existingIndex);
        // A repeated marker row may carry the real genotypes after a row whose
        // cells were blank (stored as Missing): merge per sample instead of
        // discarding the repeat before its cells are read.
        if (!hasObservation(existing.status) && hasObservation(resolution.status)) {
          calls[existingIndex] = parsedCall(
            {
              markerId: existing.markerId,
              sample: existing.sample,
              quality: null,
              chromosome: existing.chromosome,
              position: existing.position,
              gene: existing.gene,
            },
            resolution,
          );
        } else {
          duplicates += 1;
        }
        if (resolution.unrecognised) unrecognised += 1;
        continue;
      }
      if (resolution.unrecognised) unrecognised += 1;
      if (calls.length >= limits.calls) return { ok: false, error: tooManyCalls(limits.calls) };
      const callIndex = calls.length;
      callIndexByKey.set(key, callIndex);
      const markerCalls = callIndicesByMarker.get(marker.id);
      if (markerCalls) markerCalls.push(callIndex);
      else callIndicesByMarker.set(marker.id, [callIndex]);
      calls.push(
        parsedCall(
          {
            markerId: marker.id,
            sample: column.label,
            quality: null,
            // The marker's fields, not the repeated row's: a row that repeats a
            // stored marker with a different gene must not re-attribute its calls.
            chromosome: marker.chromosome,
            position: marker.position,
            gene: marker.gene,
          },
          resolution,
        ),
      );
    }
  }

  // The file-level assembly a kept row stated also covers markers whose own
  // row carried none: a later marker must not stay `null` while earlier ones
  // inherit it.
  const fileAssembly = options.assembly ?? statedAssembly;
  if (fileAssembly) {
    for (const marker of markers) {
      if (marker.assembly === null) marker.assembly = fileAssembly;
    }
  }

  if (duplicates > 0) {
    warnings.push(
      `${plural(duplicates, 'duplicate marker/call record')} ${duplicates === 1 ? 'was' : 'were'} skipped.`,
    );
  }
  if (disambiguated > 0) {
    warnings.push(
      `${plural(disambiguated, 'marker row')} reused a marker ID for a different variant; they were kept under a coordinate-qualified ID.`,
    );
  }
  if (unterminatedQuote) {
    warnings.push('A quoted field was never closed; the last record may be incomplete.');
  }
  if (unrecognised > 0) {
    warnings.push(
      `${plural(unrecognised, 'genotype cell')} could not be read and ${unrecognised === 1 ? 'was' : 'were'} recorded as Missing.`,
    );
  }
  if (!statedAssembly && !options.assembly) {
    warnings.push('The file does not state a reference assembly. Set one before comparing coordinates.');
  }
  warnings.push(...rowNotes.flush());
  const unannotated = markers.filter((marker) => !marker.gene).length;
  if (unannotated > 0) {
    warnings.push(
      `${plural(unannotated, 'marker')} ${unannotated === 1 ? 'carries' : 'carry'} no gene annotation. They stay searchable and filterable.`,
    );
  }
  const outcome = finish(
    markers,
    calls,
    samples,
    warnings,
    longFormat ? 'long' : 'wide',
    options.assembly ?? statedAssembly,
  );
  if (outcome.ok) outcome.result.columns = header;
  return outcome;
}

/** Entry point. Detects VCF, then wide/long delimited tables. */
export function parseGenomicFile(text: string, options: ImportOptions = {}): ParseOutcome {
  // A UTF-8 BOM before `##fileformat=VCF` would otherwise hide the header.
  const body = text.replace(/^\uFEFF/, '');
  if (!body.trim()) return { ok: false, error: 'The file is empty.' };
  if (/^##fileformat=VCF/m.test(body.slice(0, 4096)) || /^#CHROM\t/m.test(body)) {
    return parseVcf(body, options);
  }
  return parseTable(body, options);
}

/**
 * A mapped call that remembers the source sample label it survived from.
 *
 * `applySampleMap` keeps one call per marker and person, so when two samples
 * map to one person, the surviving call can come from a different sample for
 * different markers. The store keys its library rows by this label, never by
 * inverting the map per person.
 */
export type AppliedCall = GenotypeCall & {
  /**
   * The source sample label. Optional: calls written before it was kept, and
   * hand-built ones, have only their person id, and readers fall back to the
   * attachment's map for those.
   */
  sample?: string;
};

export interface AppliedImport {
  markers: Marker[];
  /** Scoped by the store on the way in; `scope` is a placeholder until then. */
  calls: AppliedCall[];
  warnings: string[];
  individuals: string[];
  chromosomeCounts: { chromosome: string; count: number }[];
  genes: string[];
  assembly: string | null;
  format: ParsedImport['format'];
  stats: ImportStats;
}

/**
 * Bind sample labels to pedigree person ids.
 *
 * Unmapped samples are dropped with a warning rather than guessed, so a
 * `SAMPLE_01` column never silently lands on whoever happens to be selected.
 */
export function applySampleMap(
  parsed: ParsedImport,
  sampleMap: Record<string, string>,
): { applied: AppliedImport; warnings: string[] } {
  const warnings = [...parsed.warnings];
  const calls: AppliedCall[] = [];
  const dropped = new Set<string>();
  const individuals = new Set<string>();
  const seenCallIds = new Set<string>();
  let duplicateCalls = 0;

  for (const call of parsed.calls) {
    // A plain object lookup would read inherited members, so a sample named
    // `constructor` would come back as a function and be stored as a person id.
    const individualId = Object.hasOwn(sampleMap, call.sample)
      ? sampleMap[call.sample]
      : undefined;
    if (!individualId) {
      dropped.add(call.sample);
      continue;
    }
    individuals.add(individualId);
    const callId = callIdFor(call.markerId, individualId);
    if (seenCallIds.has(callId)) {
      // Two samples mapped to one person: keeping both would double-count in
      // one backend and silently overwrite in the other.
      duplicateCalls += 1;
      continue;
    }
    seenCallIds.add(callId);
    // The stored call keeps the sample label it survived from, and its
    // genotype and phase flag only when the source observed one.
    const identity = {
      // Placeholder scope: the store rewrites the id and stamps the chart
      // workbench when it persists the import.
      id: callId,
      scope: '',
      markerId: call.markerId,
      individualId,
      // Kept per call, not per person: the call that survived the dedupe above
      // is the only authority on which sample this genotype came from.
      sample: call.sample,
      quality: call.quality,
      chromosome: call.chromosome,
      position: call.position,
      gene: call.gene,
    };
    calls.push(
      call.status === 'Called' || call.status === 'LowQuality'
        ? { ...identity, status: call.status, genotype: call.genotype, phased: call.phased }
        : { ...identity, status: call.status },
    );
  }

  if (dropped.size > 0) {
    warnings.push(
      `${plural(dropped.size, 'sample column')} ${dropped.size === 1 ? 'was' : 'were'} not mapped to a person and ${dropped.size === 1 ? 'was' : 'were'} skipped: ${[...dropped]
        .slice(0, 6)
        .join(', ')}${dropped.size > 6 ? '…' : ''}`,
    );
  }
  if (duplicateCalls > 0) {
    warnings.push(
      `${plural(duplicateCalls, 'call')} ${duplicateCalls === 1 ? 'was a duplicate' : 'were duplicates'} after sample mapping (two samples mapped to one person); the first was kept.`,
    );
  }

  const chromosomeCounts = new Map<string, number>();
  const genes = new Set<string>();
  for (const marker of parsed.markers) {
    chromosomeCounts.set(marker.chromosome, (chromosomeCounts.get(marker.chromosome) ?? 0) + 1);
    if (marker.gene) genes.add(marker.gene);
  }

  const byStatus = emptyStatusCounts();
  for (const call of calls) byStatus[call.status] += 1;
  const stats: ImportStats = { markers: parsed.markers.length, calls: calls.length, byStatus };

  return {
    applied: {
      markers: parsed.markers,
      calls,
      warnings,
      individuals: [...individuals],
      chromosomeCounts: [...chromosomeCounts.entries()]
        .map(([chromosome, count]) => ({ chromosome, count }))
        .sort((a, b) => a.chromosome.localeCompare(b.chromosome, undefined, { numeric: true })),
      genes: [...genes].sort(),
      assembly: parsed.assembly,
      format: parsed.format,
      stats,
    },
    warnings,
  };
}

/**
 * The other sample already mapped to a person, if any.
 *
 * Two samples mapped to one person is not a second observation: the import
 * keeps one call per marker and person, and the store keys calls by id, so the
 * second sample would overwrite (IndexedDB) or double-count (memory) the
 * first. The selectors use this to disable a person another sample already
 * holds instead of silently letting the mapping collide.
 */
export function personTakenBy(
  sampleMap: Record<string, string>,
  personId: string,
  exceptSample: string,
): string | null {
  for (const [sample, mapped] of Object.entries(sampleMap)) {
    if (sample !== exceptSample && mapped === personId) return sample;
  }
  return null;
}

/**
 * Suggest person ids for sample labels: exact id, then exact label, then
 * nothing. A person is suggested at most once: the first sample that matches
 * keeps them, and the rest stay unmapped rather than colliding on one person.
 */
export function suggestSampleMap(
  samples: string[],
  people: { id: string; label: string }[],
): Record<string, string> {
  // Null prototype: a sample may literally be named "__proto__", and a plain
  // object would swallow that assignment instead of recording the mapping.
  const suggestion: Record<string, string> = Object.create(null);
  const taken = new Set<string>();
  for (const sample of samples) {
    const byId = people.find((person) => person.id === sample);
    const byLabel = people.find((person) => person.label.toLowerCase() === sample.toLowerCase());
    const match = byId ?? byLabel;
    if (match && !taken.has(match.id)) {
      suggestion[sample] = match.id;
      taken.add(match.id);
    }
  }
  return suggestion;
}

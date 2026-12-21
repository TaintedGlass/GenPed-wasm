/**
 * What a parsed import actually contains, counted rather than assumed.
 *
 * Validation never drops anything: a duplicate marker is listed by id, an
 * unreadable genotype is counted, and a source column nobody mapped is named.
 * The caller decides what to do with the report.
 */
import { emptyStatusCounts, hasObservation, type CallStatus } from '../types/genomics';
import type { ParsedImport } from './import';
import type { ColumnMapping } from './mapping';
import { allelesOf } from './markerEvidence';
import { plural } from '../utils/plural';

export interface ImportValidation {
  records: number;
  valid: number;
  missingValues: number;
  /**
   * Every call by its status, so "tested, no call" (NoCall), "never tested"
   * (NotTested) and "missing" stay distinguishable instead of collapsing into
   * the one `missingValues` number.
   */
  byStatus: Record<CallStatus, number>;
  duplicateMarkers: string[];
  invalidGenotypes: number;
  unrecognisedColumns: string[];
  warnings: string[];
}

/** Columns that name file metadata, never a person or a marker. */
const METADATA_HEADERS = new Set(['filter', 'info', 'format']);

/**
 * A stored genotype: one or two allele groups the evidence reader can split.
 *
 * The store keeps any allele the marker names, including symbolic ones
 * (`<DEL>/A` from a VCF ALT of `<DEL>`), so the grammar is `allelesOf`'s, not an
 * ACGTN-only regex that called real calls invalid. Each allele must still be a
 * nucleotide run or one of the marker's own alleles: `failed` and an
 * unnormalised `0/1` are words, not genotypes.
 */
function isReadableGenotype(
  value: string,
  marker?: { ref: string | null; alt: string | null },
): boolean {
  const alleles = allelesOf(value, marker?.ref, marker?.alt);
  if (alleles === null) return false;
  const reference = marker?.ref?.toUpperCase() ?? '';
  const alternate = marker?.alt?.toUpperCase() ?? '';
  return alleles.every(
    (allele) =>
      /^[ACGTN]+$/.test(allele) ||
      (allele !== '' && (allele === reference || allele === alternate)),
  );
}

function headerKey(value: string): string {
  return value.trim().replace(/^#/, '').toLowerCase();
}

function unclaimedColumns(parsed: ParsedImport, mapping: ColumnMapping): string[] {
  const claimed = new Set<string>();
  for (const field of [
    mapping.chromosome,
    mapping.position,
    mapping.rsid,
    mapping.markerId,
    mapping.gene,
    mapping.ref,
    mapping.alt,
    mapping.assembly,
    mapping.sample,
    mapping.genotype,
    mapping.status,
    mapping.quality,
  ]) {
    if (field) claimed.add(headerKey(field));
  }
  for (const source of Object.keys(mapping.samples)) claimed.add(headerKey(source));

  const unrecognised: string[] = [];
  const seen = new Set<string>();
  for (const column of parsed.columns ?? []) {
    const key = headerKey(column);
    if (!key || claimed.has(key) || METADATA_HEADERS.has(key)) continue;
    const label = column.trim();
    // A Set keeps the scan linear: a 100,000-column header made the
    // `includes` dedupe quadratic on a file the importer accepts.
    if (seen.has(label)) continue;
    seen.add(label);
    unrecognised.push(label);
  }
  return unrecognised;
}

/**
 * Count a parsed import against the mapping that produced it.
 *
 * `records` is every call read; `valid`, `missingValues` and `invalidGenotypes`
 * partition it. A call is valid when it carries a readable allele pair under a
 * status that observed it, missing when the source had no genotype, and
 * invalid when the genotype is malformed, claims to be called without one, or
 * contradicts a no-call status. `byStatus` keeps the three missing states
 * apart for the caller that renders them.
 */
export function validateParsed(parsed: ParsedImport, mapping: ColumnMapping): ImportValidation {
  const markerCounts = new Map<string, number>();
  for (const marker of parsed.markers) {
    markerCounts.set(marker.id, (markerCounts.get(marker.id) ?? 0) + 1);
  }
  const duplicateMarkers = [...markerCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id);

  // Symbolic alleles (`<DEL>`) are only readable as genotypes when the marker
  // says they are its own alleles, so keep the first record of each id.
  const markerById = new Map<string, { ref: string | null; alt: string | null }>();
  for (const marker of parsed.markers) {
    if (!markerById.has(marker.id)) markerById.set(marker.id, marker);
  }

  const byStatus = emptyStatusCounts();
  let valid = 0;
  let missingValues = 0;
  let invalidGenotypes = 0;
  for (const call of parsed.calls) {
    byStatus[call.status] += 1;
    // Read the stored field without trusting the union: an import can be
    // hand-built, and the runtime object may carry a genotype the type does
    // not allow. `in` narrows the typed call and still sees the extra field.
    const genotype: string | null = 'genotype' in call ? call.genotype : null;
    if (genotype === null) {
      if (call.status === 'Called' || call.status === 'LowQuality') invalidGenotypes += 1;
      else missingValues += 1;
    } else if (
      !isReadableGenotype(genotype, markerById.get(call.markerId)) ||
      !hasObservation(call.status)
    ) {
      // A genotype next to NoCall/NotTested/Missing is a contradiction: the
      // status says nothing was observed, so it is not a usable call.
      invalidGenotypes += 1;
    } else {
      valid += 1;
    }
  }

  const unrecognisedColumns = unclaimedColumns(parsed, mapping);
  const warnings = [...parsed.warnings];
  if (duplicateMarkers.length > 0) {
    const shown = duplicateMarkers.slice(0, 6).join(', ');
    warnings.push(
      `${plural(duplicateMarkers.length, 'marker id')} ${duplicateMarkers.length === 1 ? 'appears' : 'appear'} more than once: ${shown}${duplicateMarkers.length > 6 ? '…' : ''}`,
    );
  }
  if (invalidGenotypes > 0) {
    warnings.push(
      `${plural(invalidGenotypes, 'genotype value')} could not be read and ${invalidGenotypes === 1 ? 'is' : 'are'} not usable calls.`,
    );
  }
  if (missingValues > 0) {
    const breakdown = [
      byStatus.NoCall > 0 ? `no call ${byStatus.NoCall}` : '',
      byStatus.NotTested > 0 ? `not tested ${byStatus.NotTested}` : '',
      byStatus.Missing > 0 ? `missing ${byStatus.Missing}` : '',
    ].filter((part) => part !== '');
    warnings.push(
      `${plural(missingValues, 'call')} ${missingValues === 1 ? 'carries' : 'carry'} no genotype (${breakdown.length > 0 ? breakdown.join(', ') : 'no-call, not tested or missing'}).`,
    );
  }
  if (unrecognisedColumns.length > 0) {
    warnings.push(
      `${plural(unrecognisedColumns.length, 'column')} ${unrecognisedColumns.length === 1 ? 'was' : 'were'} not mapped: ${unrecognisedColumns.slice(0, 6).join(', ')}${unrecognisedColumns.length > 6 ? '…' : ''}`,
    );
  }

  return {
    records: parsed.calls.length,
    valid,
    missingValues,
    byStatus,
    duplicateMarkers,
    invalidGenotypes,
    unrecognisedColumns,
    warnings,
  };
}

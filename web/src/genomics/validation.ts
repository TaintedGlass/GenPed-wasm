/**
 * What a parsed import actually contains, counted rather than assumed.
 *
 * Validation never drops anything: a duplicate marker is listed by id, an
 * unreadable genotype is counted, and a source column nobody mapped is named.
 * The caller decides what to do with the report.
 */
import { hasObservation } from '../types/genomics';
import type { ParsedImport } from './import';
import type { ColumnMapping } from './mapping';
import { plural } from '../utils/plural';

export interface ImportValidation {
  records: number;
  valid: number;
  missingValues: number;
  duplicateMarkers: string[];
  invalidGenotypes: number;
  unrecognisedColumns: string[];
  warnings: string[];
}

/** Columns that name file metadata, never a person or a marker. */
const METADATA_HEADERS = new Set(['filter', 'info', 'format']);

/**
 * A stored genotype: one or two allele groups, each ACGTN, separated by `/`
 * when an indel makes concatenation ambiguous.
 */
function isReadableGenotype(value: string): boolean {
  if (!/^[ACGTN]+(?:\/[ACGTN]+)?$/i.test(value)) return false;
  const parts = value.split('/');
  return parts.every((part) => part.length > 0);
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
  for (const column of parsed.columns ?? []) {
    const key = headerKey(column);
    if (!key || claimed.has(key) || METADATA_HEADERS.has(key)) continue;
    if (!unrecognised.includes(column.trim())) unrecognised.push(column.trim());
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
 * contradicts a no-call status.
 */
export function validateParsed(parsed: ParsedImport, mapping: ColumnMapping): ImportValidation {
  const markerCounts = new Map<string, number>();
  for (const marker of parsed.markers) {
    markerCounts.set(marker.id, (markerCounts.get(marker.id) ?? 0) + 1);
  }
  const duplicateMarkers = [...markerCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id);

  let valid = 0;
  let missingValues = 0;
  let invalidGenotypes = 0;
  for (const call of parsed.calls) {
    if (call.genotype === null) {
      if (call.status === 'Called' || call.status === 'LowQuality') invalidGenotypes += 1;
      else missingValues += 1;
    } else if (!isReadableGenotype(call.genotype) || !hasObservation(call.status)) {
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
    warnings.push(
      `${plural(missingValues, 'call')} ${missingValues === 1 ? 'carries' : 'carry'} no genotype (no-call, not tested or missing).`,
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
    duplicateMarkers,
    invalidGenotypes,
    unrecognisedColumns,
    warnings,
  };
}

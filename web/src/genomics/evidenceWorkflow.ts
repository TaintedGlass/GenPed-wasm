/**
 * The draft → validation step of declaring a marker as evidence.
 *
 * A draft is what the user typed: which marker, which allele is disease, how
 * wrong a call may be, and how poor a call may score before it is ignored.
 * Validation answers what that draft would actually read from the loaded
 * calls, before anything is applied to the solve.
 *
 * The calls are read by {@link observeDosages}, the same reader
 * `collectDeclaredEvidence` hands the solver. This module never re-interprets
 * a genotype itself: a second interpretation is exactly how the unseparated
 * `AG` calls once became "does not match REF/ALT" for every imported table.
 */
import type { CallRow, Marker } from '../types/genomics';
import { observeDosages } from './markerEvidence';

export interface EvidenceDraft {
  markerId: string;
  diseaseAllele: 'REF' | 'ALT';
  /** Per-call error rate, clamped to [0, 0.5]. */
  errorRate: number;
  /** Calls below this Phred score are not read. */
  minQuality: number;
}

export interface EvidenceValidation {
  markerId: string;
  /** Calls that can be read as a dosage. */
  usable: number;
  /** Calls that cannot, and why, in one sentence per kind. */
  unusable: number;
  /** People with a record for the marker but no usable call. */
  noUsableCall: string[];
  /** True when the marker has no record in the loaded dataset at all. */
  notInDataset: boolean;
  warnings: string[];
}

/**
 * Chart labels for the people in one chart scope.
 *
 * Validation runs inside the evidence wizard, which hands this module calls,
 * not people. The workspace that renders the wizard registers its chart's
 * labels here, keyed by the scope every call carries, so a warning can name a
 * person the way the chart does instead of leaking a store id. Nothing
 * registered (a test, a detached reader) falls back to the id: never wrong,
 * only less friendly.
 */
const personLabelsByScope = new Map<string, ReadonlyMap<string, string>>();

/** Register one chart's person labels. */
export function registerPersonLabels(
  scope: string,
  labels: ReadonlyMap<string, string>,
): void {
  personLabelsByScope.set(scope, labels);
}

/** Drop one chart's person labels when its workspace unmounts. */
export function unregisterPersonLabels(scope: string): void {
  personLabelsByScope.delete(scope);
}

function labelFor(scope: string, id: string): string {
  return personLabelsByScope.get(scope)?.get(id) ?? id;
}

/**
 * Read a draft against the calls loaded for its marker.
 *
 * `rows` is expected to be the calls for `draft.markerId`; rows for another
 * marker are ignored rather than read under the wrong REF/ALT. `marker` is the
 * marker record, or null when the dataset does not contain it.
 *
 * Nothing is silently dropped. A call that cannot become a dosage is counted
 * in `unusable` and described in `warnings`; a person left with no dosage at
 * all is named in `noUsableCall`.
 */
export function validateEvidenceDraft(
  draft: EvidenceDraft,
  marker: Marker | null,
  rows: CallRow[],
): EvidenceValidation {
  const markerRows = rows.filter((row) => row.call.markerId === draft.markerId);
  const table = observeDosages(markerRows, marker, {
    markerId: draft.markerId,
    diseaseAllele: draft.diseaseAllele,
    errorRate: draft.errorRate,
    minQuality: draft.minQuality,
  });

  // One entry per person the reader kept, which is one readable call each: a
  // second call for the same person is not evidence the solver reads.
  const usable = Object.keys(table.observed_dosages).length;
  // Every row that did not become one of those dosages is unusable: a missing
  // genotype, a call under the floor, a genotype the marker cannot explain, a
  // duplicate, or any call at all when the marker itself is unreadable. Derived
  // from the rows rather than the table's counter so the missing-marker and
  // no-alleles branches, which stop before counting, still report honestly.
  const unusable = markerRows.length - usable;

  const noUsableCall: string[] = [];
  const seen = new Set<string>();
  for (const row of markerRows) {
    const id = row.call.individualId;
    if (seen.has(id)) continue;
    seen.add(id);
    if (!Object.hasOwn(table.observed_dosages, id)) noUsableCall.push(id);
  }

  const warnings = [...table.warnings];
  if (noUsableCall.length > 0) {
    const scope = markerRows[0]?.call.scope ?? '';
    warnings.push(
      `${noUsableCall.map((id) => labelFor(scope, id)).join(', ')} ${
        noUsableCall.length === 1 ? 'has' : 'have'
      } a record for ${draft.markerId} but no usable call.`,
    );
  }

  return {
    markerId: draft.markerId,
    usable,
    unusable,
    noUsableCall,
    notInDataset: marker === null,
    warnings,
  };
}

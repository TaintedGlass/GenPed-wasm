/**
 * Genomic records.
 *
 * These types are deliberately separate from `types/genetics.ts`: a pedigree
 * never carries marker data, and a genotype call never carries a display label.
 * The only thing the two halves share is `Person.id`, the stable individual id.
 *
 * Nothing here is clinical. A marker count is not a risk figure, and a shared
 * genotype is not a proven inheritance path.
 */

/** How a genotype cell in the source data was resolved. */
export type CallStatus = 'Called' | 'LowQuality' | 'NoCall' | 'NotTested' | 'Missing';

export const CALL_STATUSES: CallStatus[] = [
  'Called',
  'LowQuality',
  'NoCall',
  'NotTested',
  'Missing',
];

export const CALL_STATUS_LABEL: Record<CallStatus, string> = {
  Called: 'Called',
  LowQuality: 'Low quality',
  NoCall: 'No call',
  NotTested: 'Not tested',
  Missing: 'Missing',
};

/**
 * A single character per status, so the pedigree overlay and the legend never
 * rely on colour alone.
 */
export const CALL_STATUS_CODE: Record<CallStatus, string> = {
  Called: 'C',
  LowQuality: 'Q',
  NoCall: 'Ø',
  NotTested: 'N',
  Missing: '?',
};

/** True when the source data recorded an actual genotype call. */
export function hasObservation(status: CallStatus): boolean {
  return isObservedStatus(status);
}

/** The status half of the call union: only these carry a genotype. */
export function isObservedStatus(status: CallStatus): status is 'Called' | 'LowQuality' {
  return status === 'Called' || status === 'LowQuality';
}

/**
 * True when this call carries a genotype.
 *
 * The discriminated union already guarantees that an observed status holds a
 * genotype; this guard is what lets a reader of a `GenotypeCall` reach it. It
 * is generic so it also narrows the parser's call shape, which has the same
 * discriminant but not yet a store identity.
 */
export function isObservedCall<T extends { status: CallStatus }>(
  call: T,
): call is T & { status: 'Called' | 'LowQuality'; genotype: string; phased: boolean } {
  return hasObservation(call.status);
}

/**
 * The genotype a call carries, or null when the cell was not observed.
 *
 * The display and filter paths want the old nullable column shape; this keeps
 * them from reaching into a member the union does not share.
 */
export function callGenotype(call: {
  status: CallStatus;
  genotype?: string | undefined;
}): string | null {
  return isObservedCall(call) ? call.genotype : null;
}

/** A marker, variant or SNP record. One row of the genomic table. */
export interface Marker {
  /** Stable record id: the rsID when present, otherwise `chr:pos:ref>alt`. */
  id: string;
  rsid: string | null;
  /** No `chr` prefix. `1`–`22`, `X`, `Y`, `MT`, or whatever the source said. */
  chromosome: string;
  position: number;
  ref: string | null;
  alt: string | null;
  /** Gene symbol when the source annotated one. Never invented. */
  gene: string | null;
  /** Reference assembly. `null` means the source did not state one. */
  assembly: string | null;
}

/**
 * `Omit` that keeps each member of a union apart instead of merging their
 * keys: omitting from `GenotypeCall` must not lose the genotype of the
 * observed branch.
 */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * One observed cell: this individual, this marker.
 *
 * A marker with no row for an individual means "no record in this dataset",
 * which is a different state from `NoCall`, `NotTested` and `Missing`.
 *
 * The fields every call carries, whatever its status.
 */
interface GenotypeCallBase {
  /** Length-prefixed scope/marker/individual store key; see `callKey`. */
  id: string;
  /**
   * The chart workbench this call was imported into. Person ids are local to a
   * chart, so without this a call for `n1` in one family would be read as a call
   * for `n1` in another.
   */
  scope: string;
  markerId: string;
  /** `Person.id` from the pedigree. Never a label. */
  individualId: string;
  quality: number | null;
  /**
   * Denormalised so one index cursor can answer a filtered query without a
   * join. Kept to short strings on purpose; `rsid`, `ref`, `alt` and `assembly`
   * stay in the marker record and are fetched for the visible window only.
   */
  chromosome: string;
  position: number;
  gene: string | null;
}

/**
 * A call the source actually made.
 *
 * Only an observed call carries a genotype and a phase flag: a `NoCall` can
 * never hold one, so status and genotype cannot contradict each other.
 */
export interface ObservedGenotypeCall extends GenotypeCallBase {
  status: 'Called' | 'LowQuality';
  /** Normalised allele pair in sorted order, e.g. `AG`. */
  genotype: string;
  /** True when the source used `|`, i.e. phase is known. */
  phased: boolean;
}

/** A cell that was read but holds no genotype: no call, not tested, missing. */
export interface UnobservedGenotypeCall extends GenotypeCallBase {
  status: 'NoCall' | 'NotTested' | 'Missing';
}

export type GenotypeCall = ObservedGenotypeCall | UnobservedGenotypeCall;

/**
 * One marker drawn on the pedigree chart.
 *
 * A person missing from `byIndividual` has no record at all, which the chart
 * shows differently from a record that exists but was not called.
 */
export interface MarkerOverlay {
  markerId: string;
  byIndividual: Record<string, { genotype: string | null; status: CallStatus }>;
}

/** A call joined with its marker record, for display. */
export interface CallRow {
  call: GenotypeCall;
  marker: Marker | null;
}

export interface ImportStats {
  markers: number;
  calls: number;
  byStatus: Record<CallStatus, number>;
}

/**
 * Provenance for one imported dataset.
 *
 * A dataset belongs to the library, not to a chart: `id` is the dataset's own
 * key, and several charts can attach it. The sample→person mapping belongs to
 * the chart and lives in `DatasetAttachment`, not here.
 */
export interface DatasetRecord {
  /** The dataset's own id in the library. */
  id: string;
  /**
   * @deprecated The chart workbench this record was written for before
   * datasets were shared. Kept so pre-library records stay readable; new
   * records leave it unset.
   */
  scope?: string;
  /** Source file name. */
  name: string;
  format: 'wide' | 'long' | 'vcf';
  /** As stated by the source. `null` when it stated nothing. */
  assembly: string | null;
  importedAt: number;
  markerCount: number;
  callCount: number;
  /**
   * Sample labels that received calls. Records written before the library
   * split hold person ids here instead; the chart mapping translates them.
   */
  individuals: string[];
  /**
   * @deprecated Sample label → person id as resolved by the importing chart.
   * Kept for pre-library records (it is what lets their calls be re-mapped);
   * new records leave it unset because the mapping belongs to the chart.
   */
  sampleMap?: Record<string, string>;
  /** Counted at import, so the genome overview never scans the store. */
  chromosomeCounts: { chromosome: string; count: number }[];
  /** Gene symbols present, sorted. Empty when the source had no annotations. */
  genes: string[];
  /** Stable fingerprint of the imported content, used to replace a re-import. */
  contentHash?: string;
  warnings: string[];
  /**
   * Approximate size of this dataset's master rows, in JSON characters,
   * recorded at import. Absent on records written before the library measured
   * itself: the UI says "size not recorded" rather than estimating.
   */
  storedBytes?: number;
}

/** One chart's attachment to a library dataset. */
export interface DatasetAttachment {
  /** The chart workbench this dataset is attached to. */
  scope: string;
  datasetId: string;
  /** Sample label in the dataset → person id in this chart. */
  sampleMap: Record<string, string>;
  attachedAt: number;
}

/** Per-individual summary, stored on the dataset so the badge is a single read. */
export interface IndividualGenomicSummary {
  individualId: string;
  markers: number;
  byStatus: Record<CallStatus, number>;
  /** Called / (called + every other state). `null` when nothing was imported. */
  completeness: number | null;
  genes: string[];
}

export function emptyStatusCounts(): Record<CallStatus, number> {
  return { Called: 0, LowQuality: 0, NoCall: 0, NotTested: 0, Missing: 0 };
}

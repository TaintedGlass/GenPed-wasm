/**
 * Pure filtering, sorting and aggregation over genotype calls.
 *
 * Kept free of React and of IndexedDB so it can be tested in the node
 * environment that the rest of the suite already uses.
 */
import {
  CALL_STATUSES,
  emptyStatusCounts,
  isObservedCall,
  type CallRow,
  type CallStatus,
  type GenotypeCall,
  type Marker,
} from '../types/genomics';
import { allelesOf } from './markerEvidence';
import { at } from '../utils/at';

export interface GenomicFilter {
  individualId: string | null;
  markerId: string | null;
  chromosome: string | null;
  gene: string | null;
  positionFrom: number | null;
  positionTo: number | null;
  genotype: string | null;
  status: CallStatus | 'Any';
  /** Raw search text, as typed. Resolution to marker ids lives in the store. */
  search: string;
  /** Marker ids the search resolved to. `null` means "search did not run". */
  markerIds: string[] | null;
}

export const EMPTY_FILTER: GenomicFilter = {
  individualId: null,
  markerId: null,
  chromosome: null,
  gene: null,
  positionFrom: null,
  positionTo: null,
  genotype: null,
  status: 'Any',
  search: '',
  markerIds: null,
};

export type SortKey = 'position' | 'markerId' | 'gene' | 'genotype' | 'status' | 'quality';
export type SortDir = 'asc' | 'desc';

export function filterIsActive(filter: GenomicFilter): boolean {
  return Boolean(
    filter.individualId ||
      filter.chromosome ||
      filter.gene ||
      filter.genotype ||
      filter.status !== 'Any' ||
      filter.search.trim() ||
      filter.positionFrom !== null ||
      filter.positionTo !== null ||
      filter.markerId,
  );
}

/** Human path for the breadcrumb: `Genome / Chr 17 / BRCA1`. */
export function filterPath(filter: GenomicFilter): string[] {
  const path = ['Genome'];
  if (filter.chromosome) path.push(`Chr ${filter.chromosome}`);
  if (filter.positionFrom !== null || filter.positionTo !== null) {
    path.push(`${filter.positionFrom ?? '…'}–${filter.positionTo ?? '…'}`);
  }
  if (filter.gene) path.push(filter.gene);
  if (filter.markerId) path.push(filter.markerId);
  if (filter.search.trim()) path.push(`“${filter.search.trim()}”`);
  return path;
}

/**
 * Does this call pass the filter?
 *
 * `marker` is only consulted for fields the call row does not carry. The store
 * passes the marker for the rows it materialises; a predicate-only pass over a
 * cursor may omit it, which is why every marker-dependent field is optional.
 */
export function matchesCall(call: GenotypeCall, marker: Marker | null, filter: GenomicFilter): boolean {
  if (filter.individualId && call.individualId !== filter.individualId) return false;
  if (filter.markerId && call.markerId !== filter.markerId) return false;
  if (filter.chromosome) {
    // The call carries its chromosome; the marker is the fallback for a stored
    // call row that predates the denormalised field. When neither carries it,
    // the row cannot be proven to match, so it is excluded.
    const chromosome = call.chromosome || marker?.chromosome || '';
    if (chromosome !== filter.chromosome) return false;
  }
  // Same fallback for the gene: a call row may be stored before its marker's
  // annotation is merged.
  if (filter.gene && (call.gene ?? marker?.gene ?? '') !== filter.gene) return false;
  if (filter.positionFrom !== null && call.position < filter.positionFrom) return false;
  if (filter.positionTo !== null && call.position > filter.positionTo) return false;
  if (filter.status !== 'Any' && call.status !== filter.status) return false;
  if (filter.genotype) {
    if (!isObservedCall(call)) return false;
    if (normaliseGenotypeKey(call.genotype) !== normaliseGenotypeKey(filter.genotype)) return false;
  }
  if (filter.markerIds && !filter.markerIds.includes(call.markerId)) return false;
  return true;
}

/** `A/G` and `GA` are the same call. Used for filter matching only. */
export function normaliseGenotypeKey(genotype: string): string {
  const trimmed = genotype.trim().toUpperCase();
  const alleles = allelesOf(trimmed);
  if (!alleles) return trimmed;
  // Length-prefix each allele before sorting: joining `A` + `AT` and `AA` + `T`
  // as plain text both read `AAT`, so two different genotypes filtered (and
  // counted) as one.
  return alleles
    .map((allele) => `${allele.length}:${allele}`)
    .sort()
    .join('/');
}

/**
 * Display a stored genotype with its alleles separated: `AG` → `A/G`.
 *
 * The same allele reading as {@link allelesOf}: a bare two-base token is two
 * single-base alleles, while a longer token is one indel allele, so `A/AT`
 * stays `A/AT` instead of becoming `A/A/T`.
 */
export function formatGenotype(genotype: string): string {
  const alleles = allelesOf(genotype);
  return alleles ? alleles.join('/') : genotype;
}

/** Strip a `chr` prefix and upper-case the sex/MT chromosomes. Never guesses. */
export function normaliseChromosome(raw: string): string {
  const trimmed = raw.trim().replace(/^chr/i, '');
  const upper = trimmed.toUpperCase();
  if (upper === 'M') return 'MT';
  if (upper === 'X' || upper === 'Y' || upper === 'MT') return upper;
  return upper;
}

const STATUS_ORDER: Record<CallStatus, number> = {
  Called: 0,
  LowQuality: 1,
  NoCall: 2,
  NotTested: 3,
  Missing: 4,
};

export function sortRows(rows: CallRow[], key: SortKey, dir: SortDir): CallRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  const value = (row: CallRow): string | number => {
    switch (key) {
      case 'position':
        return row.call.position;
      case 'markerId':
        return row.marker?.rsid ?? row.call.markerId;
      case 'gene':
        return row.call.gene ?? '\uffff';
      case 'genotype':
        return isObservedCall(row.call) ? row.call.genotype : '\uffff';
      case 'status':
        return STATUS_ORDER[row.call.status];
      case 'quality':
        return row.call.quality ?? -1;
    }
  };
  return [...rows].sort((a, b) => {
    const left = value(a);
    const right = value(b);
    if (typeof left === 'number' && typeof right === 'number') return (left - right) * sign;
    return String(left).localeCompare(String(right), undefined, { numeric: true }) * sign;
  });
}

export interface GenotypeSlice {
  genotype: string;
  label: string;
  count: number;
  individualIds: string[];
}

export function genotypeDistribution(rows: CallRow[]): GenotypeSlice[] {
  const byGenotype = new Map<string, GenotypeSlice>();
  for (const row of rows) {
    if (!isObservedCall(row.call)) continue;
    const key = normaliseGenotypeKey(row.call.genotype);
    const slice: GenotypeSlice = byGenotype.get(key) ?? {
      genotype: key,
      label: formatGenotype(row.call.genotype) || at(CALL_STATUSES, 0),
      count: 0,
      individualIds: [],
    };
    slice.count += 1;
    slice.individualIds.push(row.call.individualId);
    byGenotype.set(key, slice);
  }
  return [...byGenotype.values()].sort((a, b) => b.count - a.count || a.genotype.localeCompare(b.genotype));
}

export function statusCounts(rows: CallRow[]): Record<CallStatus, number> {
  const counts = emptyStatusCounts();
  for (const row of rows) counts[row.call.status] += 1;
  return counts;
}

/** Called ÷ recorded. `null` when there is nothing to divide by. */
export function completeness(rows: CallRow[]): number | null {
  if (rows.length === 0) return null;
  let called = 0;
  for (const row of rows) if (row.call.status === 'Called') called += 1;
  return called / rows.length;
}

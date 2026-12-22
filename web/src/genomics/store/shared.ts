/**
 * Backend-independent helpers: row shaping, paging, storage estimates and
 * search resolution, shared by the memory and IndexedDB stores.
 */
import type { GenotypeCall, Marker } from '../../types/genomics';
import {
  normaliseChromosome,
  sortRows,
  type GenomicFilter,
  type SortDir,
  type SortKey,
} from '../filters';
import type { MarkerSearchResult, StoredMarker } from './types';

export function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** A chart marker without its composite key and scope, for a backup. */
export function plainChartMarker(row: StoredMarker & { markerId?: string }): Marker {
  const { markerId, scope: _scope, ...marker } = row;
  return { ...marker, id: markerId ?? row.id };
}

export function isKeyOnlyFilter(filter: GenomicFilter): boolean {
  return (
    !filter.gene &&
    !filter.genotype &&
    filter.status === 'Any' &&
    !filter.search.trim() &&
    filter.positionFrom === null &&
    filter.positionTo === null &&
    filter.markerIds === null
  );
}

export function sortAndSlice(
  calls: GenotypeCall[],
  w: { offset: number; limit: number; sortKey: SortKey; sortDir: SortDir },
): GenotypeCall[] {
  const sorted = sortRows(
    calls.map((call) => ({ call, marker: null })),
    w.sortKey,
    w.sortDir,
  );
  return sorted.slice(w.offset, w.offset + w.limit).map((row) => row.call);
}

export async function estimateStorage(): Promise<{
  usage: number | null;
  quota: number | null;
  persisted: boolean | null;
}> {
  const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  if (!storage) return { usage: null, quota: null, persisted: null };
  let usage: number | null = null;
  let quota: number | null = null;
  let persisted: boolean | null = null;
  try {
    if (typeof storage.estimate === 'function') {
      const estimate = await storage.estimate();
      if (typeof estimate.usage === 'number') usage = estimate.usage;
      if (typeof estimate.quota === 'number') quota = estimate.quota;
    }
  } catch {
    // A refused estimate is unknown, not a failed library operation.
  }
  try {
    if (typeof storage.persisted === 'function') persisted = await storage.persisted();
  } catch {
    // Same here: the header degrades to no persistence claim.
  }
  return { usage, quota, persisted };
}

export const RSID = /^rs\d+$/i;

export function searchMarkers(markers: Marker[], text: string, limit: number): MarkerSearchResult {
  const query = text.trim();
  if (!query) return { ids: [], truncated: false };
  const lower = query.toLowerCase();
  const chromosome = normaliseChromosome(query).toLowerCase();
  const ids: string[] = [];
  const seen = new Set<string>();
  const hits = (marker: Marker) =>
    marker.id.toLowerCase().includes(lower) ||
    (marker.rsid ?? '').toLowerCase().includes(lower) ||
    (marker.gene ?? '').toLowerCase().includes(lower) ||
    marker.chromosome.toLowerCase() === chromosome ||
    String(marker.position).startsWith(query);
  for (const marker of markers) {
    if (!hits(marker) || seen.has(marker.id)) continue;
    // One more match than the cap means the result was cut, not complete.
    if (ids.length >= limit) return { ids, truncated: true };
    seen.add(marker.id);
    ids.push(marker.id);
  }
  return { ids, truncated: false };
}

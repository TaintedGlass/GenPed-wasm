/**
 * The store entry points: opening a backend for a chart, and running one paged
 * query against it.
 */
import type { GenomicFilter } from '../filters';
import { hasIndexedDb } from './idb';
import { IndexedDbGenomicStore } from './indexedDbStore';
import { MemoryGenomicStore } from './memoryStore';
import {
  LEGACY_SCOPE,
  type GenomicStore,
  type QueryOptions,
  type QueryPage,
} from './types';

/** IndexedDB when the browser offers it, otherwise the array backend. */
/** A store bound to one chart workbench. */
export function openGenomicStore(scope: string = LEGACY_SCOPE): GenomicStore {
  return hasIndexedDb() ? new IndexedDbGenomicStore(scope) : new MemoryGenomicStore(scope);
}

/** Resolve a search, then page the calls it matches. */
export async function runQuery(
  store: GenomicStore,
  filter: GenomicFilter,
  options: QueryOptions = {},
): Promise<QueryPage> {
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, options.limit ?? 50);
  const sortKey = options.sortKey ?? 'position';
  const sortDir = options.sortDir ?? 'asc';

  const text = filter.search.trim();
  let resolved = filter;
  let searchTruncated = false;
  if (text) {
    const search = await store.searchMarkerIds(text);
    if (search.ids.length === 0) return { rows: [], total: 0, offset, limit, truncated: false };
    searchTruncated = search.truncated;
    resolved = { ...filter, markerIds: search.ids };
  }

  const { calls, total, truncated } = await store.window(resolved, {
    offset,
    limit,
    sortKey,
    sortDir,
  });
  const markers = await store.markersByIds([...new Set(calls.map((call) => call.markerId))]);
  return {
    rows: calls.map((call) => ({ call, marker: markers.get(call.markerId) ?? null })),
    total,
    offset,
    limit,
    truncated: searchTruncated || truncated,
  };
}

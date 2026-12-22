/**
 * Storage keys and scopes for the genomic store.
 *
 * A separator like `::` is ambiguous, so keys length-prefix every variable
 * field; scopes keep chart rows from colliding, and library master rows live
 * under a `ds:` scope of their own.
 */
import type { GenotypeCall } from '../../types/genomics';
import { DATASET_SCOPE_PREFIX, LEGACY_SCOPE, type StoredMarker } from './types';

/** The dataset record key for a scope. Keeps the pre-split key for legacy rows. */
export function datasetKey(scope: string): string {
  return scope === LEGACY_SCOPE ? 'ds-current' : scope;
}

export function datasetScope(datasetId: string): string {
  return `${DATASET_SCOPE_PREFIX}${datasetId}`;
}

/**
 * Injective storage keys for calls and markers.
 *
 * A separator like `::` is ambiguous: marker `m` + sample `a::b` and marker
 * `m::a` + sample `b` both built `m::a::b`, so one record could overwrite the
 * other. Length-prefixing each variable field before the separator keeps the
 * key readable while making that collision impossible. The final field is raw:
 * nothing follows it, so its start is fixed by the preceding lengths.
 */
export function keyPart(value: string): string {
  return `${value.length}:${value}`;
}

export function callKey(scope: string, markerId: string, individualId: string): string {
  return `${keyPart(scope)}:${keyPart(markerId)}:${individualId}`;
}

let datasetSequence = 0;

/**
 * A library id. Identity of an import is its content hash, not this id: the
 * id only names the record, and a re-import of known content keeps the one
 * already stored under it.
 *
 * The random slice matters under concurrency: a per-load sequence resets on
 * reload, so two windows importing in the same millisecond used to mint the
 * same id and the second `replace()` overwrote the first's master rows.
 * `randomUUID` (the suffix the other id generators use) keeps ids unique
 * across windows; the sequence remains as a within-load monotonic tiebreak.
 */
export function newDatasetId(at: number = Date.now()): string {
  datasetSequence += 1;
  const cryptoApi = globalThis.crypto;
  const random =
    cryptoApi && typeof cryptoApi.randomUUID === 'function'
      ? cryptoApi.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `ds-${at.toString(36)}-${datasetSequence.toString(36)}-${random}`;
}

/** Marker records written before scoping have no scope and are shared. */
export function markerVisibleTo(marker: StoredMarker, scope: string): boolean {
  return marker.scope === undefined || marker.scope === scope;
}

export function markerKey(scope: string, id: string): string {
  return `${keyPart(scope)}:${keyPart(id)}`;
}

/** Marker keys written before length-prefixing; still read and cleaned up. */
export function legacyMarkerKey(scope: string, id: string): string {
  return `${scope}::${id}`;
}

/**
 * The plain marker id of a stored row.
 *
 * Rows written before markers were length-prefixed keep the storage key in
 * `id` and carry no `markerId`. That key is `${scope}::${id}`, so the id is
 * what follows the row's scope; returning the key instead would make a search
 * hit that can never join a call.
 */
export function markerPlainId(row: StoredMarker & { markerId?: string }, fallbackScope: string): string {
  if (row.markerId) return row.markerId;
  const prefix = legacyMarkerKey(row.scope ?? fallbackScope, '');
  return row.id.startsWith(prefix) ? row.id.slice(prefix.length) : row.id;
}

/** Scope a call row: the id has to carry it, or two charts collide on one key. */
export function scoped(call: GenotypeCall, scope: string): GenotypeCall {
  return {
    ...call,
    scope,
    id: callKey(scope, call.markerId, call.individualId),
  };
}

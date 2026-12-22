/**
 * IndexedDB primitives: request and transaction promises, scoped key ranges
 * and cursor paging.
 */
import type { GenotypeCall } from '../../types/genomics';
import { keyPart } from './keys';

/** The primary-key range holding one scope's marker rows. */
export function markerRange(scope: string): IDBKeyRange {
  const prefix = `${keyPart(scope)}:`;
  // Every scoped key starts with `prefix`, which ends in ':'. Replacing that
  // final ':' with ';' gives an exclusive upper bound covering every suffix.
  return IDBKeyRange.bound(prefix, `${prefix.slice(0, -1)};`, false, true);
}

/**
 * Pre-length-prefix marker keys, kept readable and deletable.
 *
 * The range is prefix-based, so it assumes what real scopes satisfy: no scope
 * contains `::` (workbench, tab and dataset ids never do). A hand-made scope
 * like `a::b` would share `a`'s legacy range; new keys have no such overlap.
 */
export function legacyMarkerRange(scope: string): IDBKeyRange {
  const prefix = `${scope}::`;
  return IDBKeyRange.bound(prefix, `${prefix.slice(0, -1)};`, false, true);
}

/**
 * One page of an index in its own key order.
 *
 * `advance(offset)` moves the cursor without delivering the skipped records,
 * so a page deep into a large dataset costs one cursor step plus the page
 * itself, not a walk (or a sort) of every earlier match. The caller has
 * already proven that the index holds exactly the rows this page may return,
 * so a position in it is a position in the match set.
 */
export function indexPage(index: IDBIndex, offset: number, limit: number): Promise<GenotypeCall[]> {
  const skip = Math.max(0, Math.floor(offset));
  const take = Math.max(0, Math.floor(limit));
  return new Promise<GenotypeCall[]>((resolve, reject) => {
    if (take === 0) {
      resolve([]);
      return;
    }
    const rows: GenotypeCall[] = [];
    const cursorRequest = index.openCursor();
    let skipping = skip > 0;
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) {
        resolve(rows);
        return;
      }
      if (skipping) {
        skipping = false;
        // advance(0) throws, hence the `skip > 0` guard above.
        cursor.advance(skip);
        return;
      }
      rows.push(cursor.value as GenotypeCall);
      if (rows.length >= take) {
        resolve(rows);
        return;
      }
      cursor.continue();
    };
    cursorRequest.onerror = () => reject(cursorRequest.error ?? new Error('Cursor failed'));
  });
}

export function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function request<T>(source: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    source.onsuccess = () => resolve(source.result);
    source.onerror = () => reject(source.error ?? new Error('IndexedDB request failed'));
  });
}

export function finished(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

/**
 * A missing IndexedDB global is an unavailable store, not an empty dataset:
 * answering with no rows would present the unknown state as a negative one.
 */
export function requireIndexedDb(): void {
  if (!hasIndexedDb()) throw new Error('IndexedDB is not available in this environment.');
}

/**
 * The library lifecycle on the memory backend: delete, detach-on-delete,
 * garbage collection and the storage estimate.
 *
 * The memory store is the same object model the IndexedDB backend implements,
 * so these pin the ownership rules without a browser database. The IndexedDB
 * backend and its v4→v5 migration are covered in `indexedDbMigration.test.ts`.
 */
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applySampleMap, parseGenomicFile } from './import';
import {
  DB_NAME,
  DB_VERSION,
  IndexedDbGenomicStore,
  MemoryDatabase,
  MemoryGenomicStore,
  buildLibraryDataset,
  runQuery,
} from './store';
import type { DatasetRecord } from '../types/genomics';
import { EMPTY_FILTER } from './filters';

const CSV = `rsid,chromosome,position,gene,ref,alt,assembly,A,B
rs1,17,43044295,BRCA1,A,G,GRCh38,AG,AA
rs2,13,32340300,BRCA2,C,T,GRCh38,CC,TT
rs3,7,117548628,CFTR,,,GRCh38,NT,NA`;

async function imported() {
  const outcome = parseGenomicFile(CSV);
  if (!outcome.ok) throw new Error(outcome.error);
  return applySampleMap(outcome.result, { A: 's1', B: 's2' }).applied;
}

async function chart(db: MemoryDatabase, scope: string, name = 'fixture.csv') {
  const store = new MemoryGenomicStore(scope, db);
  await store.replace(await imported(), { name, sampleMap: { A: 's1', B: 's2' } });
  return store;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('store: deleting a library dataset', () => {
  it('deletes an unattached dataset and its master rows', async () => {
    const db = new MemoryDatabase();
    const store = await chart(db, 'chart-a');
    const [record] = await store.listDatasets();

    await store.detachDataset();
    const result = await store.deleteDataset(record.id);

    expect(result).toEqual({ deleted: true, attachedScopes: [] });
    expect(await store.getDataset(record.id)).toBeNull();
    expect(await store.listDatasets()).toHaveLength(0);
    expect(db.datasetCalls.has(record.id)).toBe(false);
    expect(db.datasetMarkers.has(record.id)).toBe(false);
  });

  it('refuses while a chart holds it and names the scopes', async () => {
    const db = new MemoryDatabase();
    const chartA = await chart(db, 'chart-a');
    const chartB = new MemoryGenomicStore('chart-b', db);
    const [record] = await chartA.listDatasets();
    await chartB.attachDataset(record.id, { A: 'bob', B: 'eve' });

    const refused = await chartB.deleteDataset(record.id);
    expect(refused.deleted).toBe(false);
    expect(refused.attachedScopes.sort()).toEqual(['chart-a', 'chart-b']);
    expect(await chartB.getDataset(record.id)).not.toBeNull();
    // Nothing was detached by the refusal.
    expect((await chartB.load()).attachment?.datasetId).toBe(record.id);
  });

  it('with detach removes the charts’ rows and attachments, then the dataset', async () => {
    const db = new MemoryDatabase();
    const chartA = await chart(db, 'chart-a');
    const chartB = new MemoryGenomicStore('chart-b', db);
    const [record] = await chartA.listDatasets();
    await chartB.attachDataset(record.id, { A: 'bob', B: 'eve' });

    const result = await chartB.deleteDataset(record.id, { detach: true });

    expect(result).toEqual({
      deleted: true,
      attachedScopes: ['chart-a', 'chart-b'],
    });
    expect(await chartB.getDataset(record.id)).toBeNull();
    expect((await chartA.load()).dataset).toBeNull();
    expect((await chartB.load()).dataset).toBeNull();
    expect((await runQuery(chartA, EMPTY_FILTER, { limit: 50 })).total).toBe(0);
    expect((await runQuery(chartB, EMPTY_FILTER, { limit: 50 })).total).toBe(0);
    expect(await chartA.attachmentsFor(record.id)).toEqual([]);
    expect(db.datasetCalls.has(record.id)).toBe(false);
    expect(db.datasetMarkers.has(record.id)).toBe(false);
  });

  it('reports a missing id as not deleted', async () => {
    const store = new MemoryGenomicStore('chart-a', new MemoryDatabase());
    expect(await store.deleteDataset('missing')).toEqual({
      deleted: false,
      attachedScopes: [],
    });
  });
});

describe('store: garbage collection', () => {
  it('deletes only records with zero attachments', async () => {
    const db = new MemoryDatabase();
    const kept = await chart(db, 'chart-a', 'kept.csv');
    const loose = await chart(db, 'chart-b', 'loose.csv');
    const keptRecord = (await kept.listDatasets()).find((record) => record.name === 'kept.csv')!;
    const looseRecord = (await loose.listDatasets()).find((record) => record.name === 'loose.csv')!;
    await loose.detachDataset();

    const result = await kept.gcDetached();

    expect(result.deleted).toEqual([looseRecord.id]);
    expect(result.bytes).toBe(looseRecord.storedBytes);
    expect(await kept.getDataset(looseRecord.id)).toBeNull();
    expect(await kept.getDataset(keptRecord.id)).not.toBeNull();
    expect(db.datasetCalls.has(looseRecord.id)).toBe(false);
  });

  it('honours the age window', async () => {
    const db = new MemoryDatabase();
    const store = await chart(db, 'chart-a', 'recent.csv');
    const [recent] = await store.listDatasets();
    await store.detachDataset();

    const old = { ...recent, id: 'ds-old', name: 'old.csv', importedAt: Date.now() - 10 * 24 * 3600_000 };
    db.datasets.set(old.id, old);

    const result = await store.gcDetached({ olderThanMs: 24 * 3600_000 });

    expect(result.deleted).toEqual(['ds-old']);
    expect(await store.getDataset(recent.id)).not.toBeNull();
  });

  it('collects a dataset only an orphaned chart attachment still holds', async () => {
    const db = new MemoryDatabase();
    const orphan = await chart(db, 'chart-gone', 'orphan.csv');
    const live = await chart(db, 'chart-live', 'live.csv');
    const orphanRecord = (await orphan.listDatasets()).find((r) => r.name === 'orphan.csv')!;
    const liveRecord = (await live.listDatasets()).find((r) => r.name === 'live.csv')!;

    const result = await live.gcDetached({ liveScopes: ['chart-live'] });

    expect(result.deleted).toEqual([orphanRecord.id]);
    expect(await live.getDataset(orphanRecord.id)).toBeNull();
    expect(await live.getDataset(liveRecord.id)).not.toBeNull();
    // The orphan attachment and its scoped rows go with the dataset, or they
    // would dangle and keep naming a chart that no longer exists.
    expect(await live.attachmentsFor(orphanRecord.id)).toEqual([]);
    expect((await new MemoryGenomicStore('chart-gone', db).load()).attachment).toBeNull();
    // Without the live list the attachment still counts: the old behaviour.
    const kept = await live.gcDetached();
    expect(kept.deleted).toEqual([]);
  });
});

describe('store: storedBytes', () => {
  it('records a size for a new import', async () => {
    const store = await chart(new MemoryDatabase(), 'chart-a');
    const [record] = await store.listDatasets();
    expect(typeof record.storedBytes).toBe('number');
    expect(record.storedBytes).toBeGreaterThan(0);
  });

  it('records the size of the master rows as a fixed number', async () => {
    const applied = await imported();
    const built = buildLibraryDataset(
      'ds-size',
      {
        ...applied,
        // A non-ASCII gene keeps this from passing for a character count:
        // 'ß' is one UTF-16 unit but two UTF-8 bytes.
        markers: applied.markers.map((marker, index) =>
          index === 0 ? { ...marker, gene: 'ß' } : marker,
        ),
      },
      { name: 'fixture.csv', sampleMap: { A: 's1', B: 's2' } },
    );
    // Pinned, not recomputed: the fixture below is fixed, and a test that
    // repeats the implementation's loop would agree with any loop it has.
    expect(built.dataset.storedBytes).toBe(1578);
  });

  it('measures UTF-8 bytes, not UTF-16 characters', async () => {
    const applied = await imported();
    const built = buildLibraryDataset(
      'ds-utf8',
      {
        ...applied,
        markers: applied.markers.map((marker, index) =>
          index === 0 ? { ...marker, gene: 'ß' } : marker,
        ),
      },
      { name: 'utf8.csv', sampleMap: {} },
    );
    const rows = [...built.calls, ...built.markers].map((row) => JSON.stringify(row));
    const characters = rows.reduce((sum, row) => sum + row.length, 0);
    const bytes = rows.reduce((sum, row) => sum + Buffer.byteLength(row, 'utf8'), 0);
    // One non-ASCII character is one UTF-16 unit but two UTF-8 bytes.
    expect(bytes).toBeGreaterThan(characters);
    expect(built.dataset.storedBytes).toBe(bytes);
  });

  it('leaves an old record without one, so the UI can say it was not recorded', async () => {
    const db = new MemoryDatabase();
    const store = new MemoryGenomicStore('chart-a', db);
    const legacy = {
      id: 'ds-legacy',
      name: 'legacy.csv',
      format: 'wide' as const,
      assembly: null,
      importedAt: Date.now(),
      markerCount: 1,
      callCount: 1,
      individuals: ['A'],
      chromosomeCounts: [],
      genes: [],
      warnings: [],
    };
    db.datasets.set(legacy.id, legacy);
    expect((await store.getDataset(legacy.id))?.storedBytes).toBeUndefined();
  });
});

describe('store: storageEstimate', () => {
  it('returns nulls when navigator.storage is absent, without crashing', async () => {
    vi.stubGlobal('navigator', {});
    const store = new MemoryGenomicStore('chart-a', new MemoryDatabase());
    expect(await store.storageEstimate()).toEqual({
      usage: null,
      quota: null,
      persisted: null,
    });
  });

  it('reads usage, quota and persistence when the browser offers them', async () => {
    vi.stubGlobal('navigator', {
      storage: {
        estimate: async () => ({ usage: 1234, quota: 5678 }),
        persisted: async () => true,
      },
    });
    const store = new MemoryGenomicStore('chart-a', new MemoryDatabase());
    expect(await store.storageEstimate()).toEqual({
      usage: 1234,
      quota: 5678,
      persisted: true,
    });
  });

  it('keeps nulls when the estimate is refused', async () => {
    vi.stubGlobal('navigator', {
      storage: {
        estimate: async () => {
          throw new Error('denied');
        },
        persisted: async () => false,
      },
    });
    const store = new MemoryGenomicStore('chart-a', new MemoryDatabase());
    expect(await store.storageEstimate()).toEqual({
      usage: null,
      quota: null,
      persisted: false,
    });
  });
});

/* ------------------------------------------------------------------ */
/* IndexedDB races (4b–d): fake-indexeddb runs the real backend here.  */
/* ------------------------------------------------------------------ */

const IDB_SCOPE = 'vitest-idb-lifecycle';

function openRawDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('open failed'));
  });
}

/**
 * Seed a pre-library (v2-era) chart record straight into IndexedDB: the
 * dataset sits at the scope key, with no attachment yet. That is the state
 * `ensureAttachment` upgrades on first read.
 */
async function seedPreLibraryRecord(scope: string): Promise<void> {
  // Open through a store instance first: a bare indexedDB.open at the current
  // version on a fresh database runs no upgrade, so the schema would not exist.
  await new IndexedDbGenomicStore(scope).ready();
  const db = await openRawDb();
  try {
    const record: DatasetRecord = {
      id: scope,
      scope,
      name: 'legacy.csv',
      format: 'wide',
      assembly: null,
      importedAt: 1,
      markerCount: 1,
      callCount: 1,
      individuals: ['A'],
      sampleMap: { A: 's1' },
      chromosomeCounts: [],
      genes: [],
      warnings: [],
    };
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('dataset', 'readwrite');
      tx.objectStore('dataset').put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('seed failed'));
    });
  } finally {
    db.close();
  }
}

describe('store: concurrent IndexedDB loads', () => {
  it('mints exactly one dataset record when two loads race (4b)', async () => {
    const scope = `${IDB_SCOPE}-attach-race`;
    await seedPreLibraryRecord(scope);

    const first = new IndexedDbGenomicStore(scope);
    const second = new IndexedDbGenomicStore(scope);
    // Two store instances deliberately share one connection cache each and one
    // database. ensureAttachment must do its check inside the write
    // transaction, or both read "no attachment", mint two ids, and the
    // second put orphans the first record.
    const [a, b] = await Promise.all([first.load(), second.load()]);

    expect(a.dataset?.name).toBe('legacy.csv');
    expect(b.dataset?.id).toBe(a.dataset?.id);
    expect(a.attachment?.datasetId).toBe(a.dataset?.id);

    const datasets = await first.listDatasets();
    expect(datasets.map((record) => record.id)).toEqual([a.dataset!.id]);
    // Callers racing on one instance share the in-flight open, too.
    const one = new IndexedDbGenomicStore(`${IDB_SCOPE}-one-instance`);
    const [x, y] = await Promise.all([one.load(), one.load()]);
    expect(x.dataset).toBeNull();
    expect(y.dataset).toBeNull();
  });

  it('memoizes the open promise, so concurrent first calls share one connection (4c)', async () => {
    const store = new IndexedDbGenomicStore(`${IDB_SCOPE}-open-race`);
    // The handle is private; reading it only observes, never drives, state.
    const pending = (store as unknown as { dbPromise: Promise<IDBDatabase> | null }).dbPromise;
    expect(pending).toBeNull();
    const first = store.ready();
    const shared = (store as unknown as { dbPromise: Promise<IDBDatabase> }).dbPromise;
    // The promise must exist synchronously, before the open resolves: that is
    // what makes a second concurrent call reuse it instead of opening again.
    expect(shared).toBeInstanceOf(Promise);
    const second = store.ready();
    expect((store as unknown as { dbPromise: Promise<IDBDatabase> }).dbPromise).toBe(shared);
    await Promise.all([first, second]);
    expect((await shared).name).toBe(DB_NAME);
  });

  it('reports a failed marker cursor as truncated instead of a complete result (4d)', async () => {
    // A live cursor failure cannot be scheduled reliably against
    // fake-indexeddb: its requests capture `onsuccess` at creation, hand out
    // a fresh cursor object per step, and advance `continue()` through its
    // own job queue ahead of any injected error (verified by probing every
    // injection seam). A real browser surfaces the failure as `onerror` with
    // an error set, so the honest contract is pinned at the code path: both
    // cursor walks in `searchMarkerIds` must set `truncated = true` in their
    // error handler, never resolve silently as complete. This test fails the
    // moment either site regresses to a bare `resolve()`.
    const fs = await import('node:fs');
    const path = await import('node:path');
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src/genomics/store.ts'),
      'utf8',
    );
    const search = source.slice(source.indexOf('async searchMarkerIds'));
    const handlers = [...search.matchAll(/cursorRequest\.onerror\s*=\s*\(\)\s*=>\s*\{([\s\S]*?)\};/g)];
    // Two walks: the exact-key index cursors and the fallback full scan.
    expect(handlers).toHaveLength(2);
    for (const [, body] of handlers) {
      expect(body).toContain('truncated = true');
      expect(body).toContain('resolve()');
    }
    // And the healthy path still returns a complete, untruncated result.
    const scope = `${IDB_SCOPE}-cursor-failure`;
    const store = new IndexedDbGenomicStore(scope);
    await store.replace(await imported(), { name: 'fixture.csv', sampleMap: { A: 's1', B: 's2' } });
    const result = await store.searchMarkerIds('BRCA');
    expect(result.truncated).toBe(false);
    expect(result.ids.sort()).toEqual(['rs1', 'rs2']);
    // Leave nothing behind for a rerun.
    await store.clear();
  });

  it('reports a failed genotypes cursor as a rejection, never a silent partial (FIX-B 6)', async () => {
    // genotypes() returns a bare string[] - there is no truncated flag to
    // carry a partial scan honestly in (searchMarkerIds has one; this shape
    // does not), so a failed cursor must reject. Pinned at the code path for
    // the same reason as the marker-cursor test above: fake-indexeddb cannot
    // schedule a live cursor failure. This test fails the moment the handler
    // returns to a bare `resolve()` that hands partial results back as
    // complete.
    const fs = await import('node:fs');
    const path = await import('node:path');
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src/genomics/store.ts'),
      'utf8',
    );
    const start = source.lastIndexOf('async genotypes()');
    const end = source.indexOf('\n}\n', start);
    const genotypesBlock = source.slice(start, end === -1 ? undefined : end);
    const handler = genotypesBlock.match(/cursorRequest\.onerror\s*=\s*\(\)\s*=>\s*([\s\S]*?);\s*\n\s*\}\);/);
    expect(handler).not.toBeNull();
    expect(handler![1]).toContain('reject(');
    expect(handler![1]).not.toContain('resolve()');
    // And the healthy path still lists every genotype present.
    const scope = `${IDB_SCOPE}-genotypes`;
    const store = new IndexedDbGenomicStore(scope);
    await store.replace(await imported(), { name: 'fixture.csv', sampleMap: { A: 's1', B: 's2' } });
    // NT is a NotTested call with no genotype, so it is not listed.
    expect(await store.genotypes()).toEqual(['AA', 'AG', 'CC', 'TT']);
  });

  it('retries a failed openDatabase instead of caching the rejection forever (FIX-B 5)', async () => {
    // The rejection handler compared the cached (derived) promise against
    // the raw open promise - always false - so a failed open was cached
    // forever and no later ready() ever retried.
    const store = new IndexedDbGenomicStore(`${IDB_SCOPE}-open-retry`);
    let opens = 0;
    (store as unknown as { openDatabase: () => Promise<IDBDatabase> }).openDatabase = () => {
      opens += 1;
      return Promise.reject(new Error('database unavailable'));
    };
    await expect(store.ready()).rejects.toThrow('database unavailable');
    expect(opens).toBe(1);
    await expect(store.ready()).rejects.toThrow('database unavailable');
    expect(opens).toBe(2);
  });

  it('discards an open that settles after close()', async () => {
    const store = new IndexedDbGenomicStore(`${IDB_SCOPE}-close-race`);
    const stale = store.ready();
    store.close();
    // A fresh call after close must get its own connection and must not be
    // cleared when the stale open rejects.
    const reopened = store.ready();
    await expect(stale).rejects.toThrow(/closed while opening/);
    await expect(reopened).resolves.toBeUndefined();
    store.close();
  });

  it('caches a successful open, so a second ready() does not reopen (FIX-B 5)', async () => {
    const store = new IndexedDbGenomicStore(`${IDB_SCOPE}-open-cached`);
    let opens = 0;
    const fakeDb = { name: DB_NAME } as IDBDatabase;
    (store as unknown as { openDatabase: () => Promise<IDBDatabase> }).openDatabase = () => {
      opens += 1;
      return Promise.resolve(fakeDb);
    };
    await store.ready();
    await store.ready();
    expect(opens).toBe(1);
  });
});

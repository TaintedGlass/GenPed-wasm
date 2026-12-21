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
import { at } from '../utils/at';
import { applySampleMap, parseGenomicFile } from './import';
import {
  DB_NAME,
  DB_VERSION,
  IndexedDbGenomicStore,
  LEGACY_SCOPE,
  MemoryDatabase,
  MemoryGenomicStore,
  buildLibraryDataset,
  runQuery,
} from './store';
import type { DatasetAttachment, DatasetRecord, GenotypeCall } from '../types/genomics';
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
    const record = at(await store.listDatasets(), 0);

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
    const record = at(await chartA.listDatasets(), 0);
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
    const record = at(await chartA.listDatasets(), 0);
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
    const keptRecord = at(
      (await kept.listDatasets()).filter((record) => record.name === 'kept.csv'),
      0,
    );
    const looseRecord = at(
      (await loose.listDatasets()).filter((record) => record.name === 'loose.csv'),
      0,
    );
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
    const recent = at(await store.listDatasets(), 0);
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

  it('collects a dataset only an orphaned chart attachment still holds (IndexedDB)', async () => {
    const orphanScope = `${IDB_SCOPE}-gc-orphan`;
    const liveScope = `${IDB_SCOPE}-gc-live`;
    const orphan = new IndexedDbGenomicStore(orphanScope);
    const live = new IndexedDbGenomicStore(liveScope);
    const applied = await imported();
    const orphanLoaded = await orphan.replace(applied, {
      name: 'orphan.csv',
      sampleMap: { A: 's1', B: 's2' },
    });
    const liveLoaded = await live.replace(applied, {
      name: 'live.csv',
      sampleMap: { A: 's1', B: 's2' },
    });
    const orphanId = orphanLoaded.dataset!.id;
    const liveId = liveLoaded.dataset!.id;

    const result = await live.gcDetached({ liveScopes: [liveScope] });

    expect(result.deleted).toContain(orphanId);
    expect(result.deleted).not.toContain(liveId);
    expect(await live.getDataset(orphanId)).toBeNull();
    expect(await live.getDataset(liveId)).not.toBeNull();
    // The orphan attachment and its scoped rows go with the dataset, or they
    // would dangle and keep naming a chart that no longer exists.
    expect(await live.attachmentsFor(orphanId)).toEqual([]);
    expect((await new IndexedDbGenomicStore(orphanScope).load()).attachment).toBeNull();
    // Without the live list the attachment still counts: the old behaviour.
    expect((await live.gcDetached()).deleted).not.toContain(liveId);

    await live.deleteDataset(liveId, { detach: true });
  });

  it('does not collect a pre-library record while its chart rows exist (memory)', async () => {
    const db = new MemoryDatabase();
    const legacy = new MemoryGenomicStore(LEGACY_SCOPE, db);
    await legacy.replace(await imported(), { name: 'old.csv', sampleMap: { A: 's1', B: 's2' } });
    const chartStore = new MemoryGenomicStore('chart-a', db);

    // No attachment exists yet: the record must not be collected out from
    // under the chart that has not read it.
    expect((await chartStore.gcDetached()).deleted).toEqual([]);
    expect((await chartStore.legacy())?.dataset.name).toBe('old.csv');

    // With the rows gone the record is garbage.
    db.calls = db.calls.filter((call) => call.scope !== LEGACY_SCOPE);
    expect((await chartStore.gcDetached()).deleted).toEqual(['ds-current']);
  });
});

describe('store: storedBytes', () => {
  it('records a size for a new import', async () => {
    const store = await chart(new MemoryDatabase(), 'chart-a');
    const record = at(await store.listDatasets(), 0);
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
    expect(built.dataset.storedBytes).toBe(1516);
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
/* Pre-library records: the lazy upgrade, gc and adoption             */
/* ------------------------------------------------------------------ */

describe('store: pre-library records', () => {
  it('does not collect a pre-library record while its chart rows exist (IndexedDB)', async () => {
    const scope = `${IDB_SCOPE}-gc-pending`;
    const store = new IndexedDbGenomicStore(scope);
    await store.ready();
    const raw = await openRawDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = raw.transaction(['dataset', 'calls'], 'readwrite');
        tx.objectStore('dataset').put(preLibraryRecord(scope));
        tx.objectStore('calls').put(preLibraryCall(scope));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('seed failed'));
      });
    } finally {
      raw.close();
    }

    // No attachment exists yet: the record must not be collected out from
    // under the chart that has not read it.
    expect((await store.gcDetached()).deleted).not.toContain(scope);
    expect(await store.getDataset(scope)).not.toBeNull();

    const raw2 = await openRawDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = raw2.transaction('calls', 'readwrite');
        tx.objectStore('calls').delete(preLibraryCall(scope).id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('cleanup failed'));
      });
    } finally {
      raw2.close();
    }
    // With the rows gone the record is garbage.
    expect((await store.gcDetached()).deleted).toContain(scope);
    expect(await store.getDataset(scope)).toBeNull();
    store.close();
  });

  it('seeds the library copy when a pre-library record is upgraded (memory)', async () => {
    const db = new MemoryDatabase();
    const applied = await imported();
    const legacy = new MemoryGenomicStore(LEGACY_SCOPE, db);
    await legacy.replace(applied, { name: 'old.csv', sampleMap: { A: 's1', B: 's2' } });
    // A chart from before the library split: its record sits at its own key,
    // with its rows under its scope.
    const record = db.datasets.get('ds-current')!;
    db.datasets.delete('ds-current');
    db.datasets.set('chart-a', { ...record, id: 'chart-a', scope: 'chart-a' });
    db.calls = db.calls.map((call) => ({ ...call, scope: 'chart-a' }));

    const chartStore = new MemoryGenomicStore('chart-a', db);
    const loaded = await chartStore.load();
    expect(loaded.dataset?.name).toBe('old.csv');
    const id = loaded.attachment!.datasetId;
    await chartStore.detachDataset();

    // Detaching keeps the library record; its rows must still be there.
    const other = new MemoryGenomicStore('chart-b', db);
    await other.attachDataset(id, {});
    expect((await other.collect(EMPTY_FILTER)).total).toBe(applied.calls.length);
  });

  it('seeds the library copy when a pre-library chart record is upgraded (IndexedDB)', async () => {
    const scope = `${IDB_SCOPE}-lazy-upgrade`;
    await seedPreLibraryRecord(scope, true);
    const chartStore = new IndexedDbGenomicStore(scope);
    const loaded = await chartStore.load();
    expect(loaded.dataset?.name).toBe('legacy.csv');
    const id = loaded.attachment!.datasetId;
    await chartStore.detachDataset();

    // Detaching keeps the library record; its rows must still be there.
    const other = new IndexedDbGenomicStore(`${scope}-other`);
    try {
      await other.attachDataset(id, {});
      expect((await other.collect(EMPTY_FILTER)).total).toBe(1);
      expect((await other.markersByIds(['rs1'])).get('rs1')).toMatchObject({ rsid: 'rs1' });
    } finally {
      await other.deleteDataset(id, { detach: true });
      chartStore.close();
      other.close();
    }
  });

  it('adopts an old-format marker under its plain id (IndexedDB)', async () => {
    const legacy = new IndexedDbGenomicStore(LEGACY_SCOPE);
    await legacy.clear();
    const raw = await openRawDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = raw.transaction(['markers', 'calls'], 'readwrite');
        tx.objectStore('markers').put({
          id: '::rs1',
          scope: LEGACY_SCOPE,
          rsid: 'rs1',
          chromosome: '1',
          position: 100,
          ref: 'A',
          alt: 'G',
          gene: null,
          assembly: null,
        });
        tx.objectStore('calls').put(preLibraryCall(LEGACY_SCOPE));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('seed failed'));
      });
    } finally {
      raw.close();
    }

    const chart = new IndexedDbGenomicStore(`${IDB_SCOPE}-adopt-marker`);
    expect(await chart.adoptLegacy()).toBe(1);
    // The composite storage key must not become the marker id, or nothing can
    // ever look the marker up again.
    expect((await chart.markersByIds(['rs1'])).get('rs1')).toMatchObject({ rsid: 'rs1' });
    await chart.clear();
  });

  it('skips a mangled legacy row instead of half-clearing the chart (memory)', async () => {
    const db = new MemoryDatabase();
    const chartStore = new MemoryGenomicStore('chart-a', db);
    await chartStore.replace(await imported(), {
      name: 'mine.csv',
      sampleMap: { A: 's1', B: 's2' },
    });
    const source = at(
      db.calls.filter((call) => call.scope === 'chart-a'),
      0,
    );
    db.calls.push(
      { ...source, id: 'legacy-good', scope: LEGACY_SCOPE },
      {
        ...source,
        id: 'legacy-mangled',
        scope: LEGACY_SCOPE,
        markerId: undefined as unknown as string,
      },
    );

    await expect(chartStore.adoptLegacy()).resolves.toBe(1);

    // The valid row moved; the mangled one was dropped with its bucket.
    expect(db.calls.filter((call) => call.scope === LEGACY_SCOPE)).toEqual([]);
    expect(db.calls.some((call) => call.id === 'legacy-mangled')).toBe(false);
    expect((await chartStore.collect(EMPTY_FILTER)).total).toBe(1);
  });

  it('skips a mangled legacy row instead of hanging (IndexedDB)', async () => {
    const legacyStore = new IndexedDbGenomicStore(LEGACY_SCOPE);
    await legacyStore.clear();
    const raw = await openRawDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = raw.transaction('calls', 'readwrite');
        tx.objectStore('calls').put({
          ...preLibraryCall(LEGACY_SCOPE),
          id: 'legacy-mangled',
          markerId: undefined as unknown as string,
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('seed failed'));
      });
    } finally {
      raw.close();
    }

    const chartStore = new IndexedDbGenomicStore(`${IDB_SCOPE}-adopt-mangled`);
    // The IndexedDB skip branch exists because throwing inside the cursor's
    // onsuccess left the adoption promise pending forever: a resolution here
    // is the contract.
    await expect(chartStore.adoptLegacy()).resolves.toBe(0);

    const after = await openRawDb();
    try {
      const transaction = after.transaction('calls', 'readonly');
      const count = await new Promise<number>((resolve, reject) => {
        const request = transaction
          .objectStore('calls')
          .index('scope')
          .count(IDBKeyRange.only(LEGACY_SCOPE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('count failed'));
      });
      // The mangled row was dropped with its bucket, not left half-moved.
      expect(count).toBe(0);
    } finally {
      after.close();
    }
    await chartStore.clear();
  });

  it('drops a stale chart attachment when there is no legacy record to adopt (IndexedDB)', async () => {
    const legacy = new IndexedDbGenomicStore(LEGACY_SCOPE);
    await legacy.clear();
    const scope = `${IDB_SCOPE}-adopt-orphan`;
    const store = new IndexedDbGenomicStore(scope);
    await store.replace(await imported(), { name: 'mine.csv', sampleMap: { A: 's1', B: 's2' } });
    const record = at(await store.listDatasets(), 0);

    const raw = await openRawDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = raw.transaction('calls', 'readwrite');
        tx.objectStore('calls').put({ ...preLibraryCall(LEGACY_SCOPE), id: 'legacy-only-row' });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('seed failed'));
      });
    } finally {
      raw.close();
    }

    expect(await store.adoptLegacy()).toBe(1);
    // Nothing replaced the old dataset: the chart must not keep claiming it.
    const loaded = await store.load();
    expect(loaded.attachment).toBeNull();
    expect(loaded.dataset).toBeNull();
    await store.deleteDataset(record.id, { detach: true });
    await store.clear();
  });

  it('summarises the legacy scope from its declared individuals on both backends', async () => {
    const idb = new IndexedDbGenomicStore(LEGACY_SCOPE);
    await idb.clear();
    const applied = { ...(await imported()), individuals: ['s1', 's2', 'ghost'] };
    await idb.replace(applied, { name: 'old.csv', sampleMap: { A: 's1', B: 's2' } });

    const memory = new MemoryGenomicStore(LEGACY_SCOPE, new MemoryDatabase());
    await memory.replace(applied, { name: 'old.csv', sampleMap: { A: 's1', B: 's2' } });

    const fromIdb = await idb.load();
    const fromMemory = await memory.load();
    expect(Object.keys(fromIdb.summaries).sort()).toEqual(Object.keys(fromMemory.summaries).sort());
    // A declared person with no calls is still identified, on both backends:
    // asserting only the IndexedDB side would let a wrong memory value pass.
    expect(fromIdb.summaries.ghost).toMatchObject({ markers: 0, completeness: null });
    expect(fromMemory.summaries.ghost).toMatchObject({ markers: 0, completeness: null });
    await idb.clear();
  });
});

/* ------------------------------------------------------------------ */
/* Re-importing identical data                                        */
/* ------------------------------------------------------------------ */

describe('store: re-importing identical data', () => {
  it('reuses the library record on the IndexedDB backend too', async () => {
    const store = new IndexedDbGenomicStore(`${IDB_SCOPE}-content-hash`);
    const applied = await imported();
    const meta = { name: 'same.csv', sampleMap: { A: 's1', B: 's2' } };
    const first = await store.replace(applied, meta);
    const second = await store.replace(applied, meta);
    // The content fingerprint identifies the dataset: a re-import replaces its
    // master rows instead of stacking a second record per import.
    expect(second.dataset?.id).toBe(first.dataset?.id);
    expect(await store.listDatasets()).toHaveLength(1);
    await store.deleteDataset(first.dataset!.id, { detach: true });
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
 * Make the next cursor request on any object store or index fail.
 *
 * fake-indexeddb cannot be handed a live cursor error directly, so the
 * transaction the request belongs to is aborted on the next microtask: the
 * pending request then fires the same `onerror` a browser fires, and the
 * store's own handler runs for real instead of being matched as source text.
 */
function abortNextCursor(): () => void {
  const targets = [IDBObjectStore.prototype, IDBIndex.prototype] as unknown as {
    openCursor: (...args: unknown[]) => IDBRequest;
  }[];
  const originals = targets.map((target) => target.openCursor);
  targets.forEach((target, index) => {
    target.openCursor = function (this: unknown, ...args: unknown[]): IDBRequest {
      const request = at(originals, index).apply(this, args);
      const transaction = request.transaction;
      // Swallow the transaction's abort event: the request's onerror is the
      // behaviour under test, not the abort report.
      transaction?.addEventListener('abort', () => {});
      queueMicrotask(() => {
        try {
          transaction?.abort();
        } catch {
          // The cursor already finished: nothing left to fail.
        }
      });
      return request;
    };
  });
  return () => {
    targets.forEach((target, index) => {
      target.openCursor = at(originals, index);
    });
  };
}

/**
 * Seed a pre-library (v2-era) chart record straight into IndexedDB: the
 * dataset sits at the scope key, with no attachment yet. That is the state
 * `ensureAttachment` upgrades on first read.
 */
function preLibraryRecord(scope: string): DatasetRecord {
  return {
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
}

function preLibraryCall(scope: string): GenotypeCall {
  return {
    id: `${scope}::rs1::s1`,
    scope,
    markerId: 'rs1',
    individualId: 's1',
    genotype: 'AA',
    status: 'Called',
    phased: false,
    quality: 50,
    chromosome: '1',
    position: 100,
    gene: null,
  };
}

async function seedPreLibraryRecord(scope: string, withRows = false): Promise<void> {
  // Open through a store instance first: a bare indexedDB.open at the current
  // version on a fresh database runs no upgrade, so the schema would not exist.
  await new IndexedDbGenomicStore(scope).ready();
  const db = await openRawDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(
        ['dataset', ...(withRows ? ['calls', 'markers'] : [])],
        'readwrite',
      );
      tx.objectStore('dataset').put(preLibraryRecord(scope));
      if (withRows) {
        tx.objectStore('calls').put(preLibraryCall(scope));
        tx.objectStore('markers').put({
          id: `${scope}::rs1`,
          scope,
          rsid: 'rs1',
          chromosome: '1',
          position: 100,
          ref: 'A',
          alt: 'G',
          gene: null,
          assembly: null,
        });
      }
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
    const scope = `${IDB_SCOPE}-cursor-failure`;
    const store = new IndexedDbGenomicStore(scope);
    await store.replace(await imported(), { name: 'fixture.csv', sampleMap: { A: 's1', B: 's2' } });

    const restore = abortNextCursor();
    try {
      const failed = await store.searchMarkerIds('BRCA');
      // The ids found before the failure stay usable, but the result must say
      // it was cut short instead of resolving as if every marker was checked.
      expect(failed.truncated).toBe(true);
    } finally {
      restore();
    }

    // And the healthy path still returns a complete, untruncated result.
    const result = await store.searchMarkerIds('BRCA');
    expect(result.truncated).toBe(false);
    expect(result.ids.sort()).toEqual(['rs1', 'rs2']);
    // Leave nothing behind for a rerun.
    await store.clear();
  });

  it('rejects a failed genotypes cursor instead of a silent partial (FIX-B 6)', async () => {
    // genotypes() returns a bare string[] - there is no truncated flag to
    // carry a partial scan honestly in - so a failed cursor must reject.
    const scope = `${IDB_SCOPE}-genotypes`;
    const store = new IndexedDbGenomicStore(scope);
    await store.replace(await imported(), { name: 'fixture.csv', sampleMap: { A: 's1', B: 's2' } });

    const restore = abortNextCursor();
    try {
      await expect(store.genotypes()).rejects.toThrow();
    } finally {
      restore();
    }

    // NT is a NotTested call with no genotype, so it is not listed.
    expect(await store.genotypes()).toEqual(['AA', 'AG', 'CC', 'TT']);
    await store.clear();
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

  it('stops a load chain that reopens after close() instead of installing a connection', async () => {
    const store = new IndexedDbGenomicStore(`${IDB_SCOPE}-close-chain`);
    await store.ready();
    // Close after the first open of the chain: load opens once for the
    // attachment and once for the rows, and the second open must not run.
    const internals = store as unknown as {
      ensureAttachment: (generation: number) => Promise<DatasetAttachment | null>;
    };
    const original = internals.ensureAttachment.bind(store);
    internals.ensureAttachment = async (generation: number) => {
      const attachment = await original(generation);
      store.close();
      return attachment;
    };

    await expect(store.load()).rejects.toThrow(/closed/);
    const state = store as unknown as {
      db: IDBDatabase | null;
      dbPromise: Promise<IDBDatabase> | null;
    };
    expect(state.db).toBeNull();
    expect(state.dbPromise).toBeNull();
  });

  it('closes the connection when a blocked open finally succeeds', async () => {
    const store = new IndexedDbGenomicStore(`${IDB_SCOPE}-blocked`);
    const closed: boolean[] = [];
    const fakeRequest = {
      result: { close: () => closed.push(true) } as unknown as IDBDatabase,
      error: null,
    } as unknown as IDBOpenDBRequest;
    const factory = indexedDB as unknown as { open: typeof indexedDB.open };
    const original = factory.open;
    factory.open = (() => fakeRequest) as typeof indexedDB.open;
    try {
      const pending = store.ready();
      fakeRequest.onblocked?.(new Event('blocked') as IDBVersionChangeEvent);
      await expect(pending).rejects.toThrow(/Close the other GenPed tabs/);
      // The request keeps running past the rejection; its late success must
      // close the handle instead of leaking it.
      fakeRequest.onsuccess?.(new Event('success'));
      expect(closed).toEqual([true]);
    } finally {
      factory.open = original;
    }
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

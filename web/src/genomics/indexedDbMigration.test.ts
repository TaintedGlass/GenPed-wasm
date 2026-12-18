/**
 * The real IndexedDB backend across the v4 → v5 upgrade.
 *
 * `fake-indexeddb` runs the same code path a browser does, including
 * `onupgradeneeded`. A v4 database is seeded by hand first (the schema as it
 * existed before this change), then the store opens it and must keep every row
 * while adding the attachment.datasetId index. Delete and GC are exercised on
 * the upgraded database, not a fresh one.
 */
import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it } from 'vitest';
import { applySampleMap, parseGenomicFile } from './import';
import { DB_NAME, IndexedDbGenomicStore, datasetScope, runQuery } from './store';
import { EMPTY_FILTER } from './filters';
import type { DatasetRecord } from '../types/genomics';

const CSV = `rsid,chromosome,position,gene,ref,alt,assembly,A,B
rs1,17,43044295,BRCA1,A,G,GRCh38,AG,AA
rs2,13,32340300,BRCA2,C,T,GRCh38,CC,TT`;

const SCOPE = 'chart-migration';

function openRaw(version?: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request =
      version === undefined ? indexedDB.open(DB_NAME) : indexedDB.open(DB_NAME, version);
    request.onupgradeneeded = () => {
      const database = request.result;
      const markers = database.createObjectStore('markers', { keyPath: 'id' });
      markers.createIndex('chromosome', 'chromosome');
      markers.createIndex('gene', 'gene');
      markers.createIndex('rsid', 'rsid');
      markers.createIndex('position', 'position');
      const calls = database.createObjectStore('calls', { keyPath: 'id' });
      calls.createIndex('individualId', 'individualId');
      calls.createIndex('markerId', 'markerId');
      calls.createIndex('chromosome', 'chromosome');
      calls.createIndex('position', 'position');
      calls.createIndex('scope', 'scope');
      database.createObjectStore('dataset', { keyPath: 'id' });
      const masterCalls = database.createObjectStore('datasetCalls', { keyPath: 'id' });
      masterCalls.createIndex('datasetId', 'datasetId');
      const masterMarkers = database.createObjectStore('datasetMarkers', { keyPath: 'id' });
      masterMarkers.createIndex('datasetId', 'datasetId');
      // v4: one attachment per chart, no datasetId index yet.
      database.createObjectStore('attachment', { keyPath: 'scope' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('raw open failed'));
  });
}

function write(
  db: IDBDatabase,
  stores: string[],
  fill: (transaction: IDBTransaction) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(stores, 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('seed failed'));
    fill(transaction);
  });
}

const SEED_DATASET: DatasetRecord = {
  id: 'ds-v4',
  name: 'seeded-v4.csv',
  format: 'wide',
  assembly: 'GRCh38',
  importedAt: Date.now() - 60_000,
  markerCount: 1,
  callCount: 2,
  individuals: ['A', 'B'],
  chromosomeCounts: [{ chromosome: '17', count: 1 }],
  genes: ['BRCA1'],
  warnings: [],
};

const CALL = {
  id: `${datasetScope('ds-v4')}::rs1::A`,
  scope: datasetScope('ds-v4'),
  markerId: 'rs1',
  individualId: 'A',
  genotype: 'AG',
  status: 'Called' as const,
  phased: false,
  quality: 40,
  chromosome: '17',
  position: 43044295,
  gene: 'BRCA1',
};

const MARKER = {
  id: 'ds-v4::rs1',
  markerId: 'rs1',
  datasetId: 'ds-v4',
  scope: datasetScope('ds-v4'),
  rsid: 'rs1',
  chromosome: '17',
  position: 43044295,
  ref: 'A',
  alt: 'G',
  gene: 'BRCA1',
  assembly: 'GRCh38',
};

let store: IndexedDbGenomicStore;

async function seededV4(): Promise<void> {
  const db = await openRaw(4);
  await write(
    db,
    ['dataset', 'datasetCalls', 'datasetMarkers', 'attachment', 'calls', 'markers'],
    (transaction) => {
      transaction.objectStore('dataset').put(SEED_DATASET);
      transaction.objectStore('datasetCalls').put({ ...CALL, datasetId: 'ds-v4' });
      transaction.objectStore('datasetCalls').put({
        ...CALL,
        id: `${datasetScope('ds-v4')}::rs1::B`,
        individualId: 'B',
        genotype: 'AA',
        datasetId: 'ds-v4',
      });
      transaction.objectStore('datasetMarkers').put(MARKER);
      transaction.objectStore('attachment').put({
        scope: SCOPE,
        datasetId: 'ds-v4',
        sampleMap: { A: 'p1', B: 'p2' },
        attachedAt: Date.now() - 30_000,
      });
      transaction.objectStore('markers').put({ ...MARKER, id: `${SCOPE}::rs1`, scope: SCOPE });
      transaction.objectStore('calls').put({
        ...CALL,
        id: `${SCOPE}::rs1::p1`,
        scope: SCOPE,
        individualId: 'p1',
      });
      transaction.objectStore('calls').put({
        ...CALL,
        id: `${SCOPE}::rs1::p2`,
        scope: SCOPE,
        individualId: 'p2',
        genotype: 'AA',
      });
    },
  );
  db.close();
}

function countIndex(objectStore: IDBObjectStore): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = objectStore.index('datasetId').count();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('count failed'));
  });
}

beforeAll(async () => {
  await seededV4();
  store = new IndexedDbGenomicStore(SCOPE);
  // Opening through the store runs the v5 upgrade.
  await store.getDataset('ds-v4');
});

describe('IndexedDB v4 → v5', () => {
  it('keeps the v4 data and adds the attachment datasetId index', async () => {
    expect(await store.getDataset('ds-v4')).toMatchObject({
      id: 'ds-v4',
      name: 'seeded-v4.csv',
    });
    expect((await store.load()).attachment?.sampleMap).toEqual({ A: 'p1', B: 'p2' });
    const page = await runQuery(store, EMPTY_FILTER, { limit: 50 });
    expect(page.total).toBe(2);
    // v4 marker rows were keyed `${scope}::${id}` and must still resolve.
    expect(page.rows.every((row) => row.marker?.rsid === 'rs1')).toBe(true);
    // The v4 row carries its storage key as id and no markerId: a search must
    // still resolve the plain id, or its hits can never join a call.
    expect((await store.searchMarkerIds('rs1')).ids).toEqual(['rs1']);
    expect(
      (await runQuery(store, { ...EMPTY_FILTER, search: 'rs1' }, { limit: 50 })).total,
    ).toBe(2);

    const raw = await openRaw();
    const transaction = raw.transaction('attachment', 'readonly');
    expect(transaction.objectStore('attachment').indexNames.contains('datasetId')).toBe(true);
    raw.close();

    expect(await store.attachmentsFor('ds-v4')).toMatchObject([{ scope: SCOPE }]);
  });

  it('refuses to delete the attached v4 record, then deletes it with detach', async () => {
    const refused = await store.deleteDataset('ds-v4');
    expect(refused).toEqual({ deleted: false, attachedScopes: [SCOPE] });
    expect(await store.getDataset('ds-v4')).not.toBeNull();

    const deleted = await store.deleteDataset('ds-v4', { detach: true });
    expect(deleted).toEqual({ deleted: true, attachedScopes: [SCOPE] });
    expect(await store.getDataset('ds-v4')).toBeNull();
    expect((await runQuery(store, EMPTY_FILTER, { limit: 50 })).total).toBe(0);

    const raw = await openRaw();
    const transaction = raw.transaction(
      ['datasetCalls', 'datasetMarkers', 'markers'],
      'readonly',
    );
    expect(await countIndex(transaction.objectStore('datasetCalls'))).toBe(0);
    expect(await countIndex(transaction.objectStore('datasetMarkers'))).toBe(0);
    const markers = await new Promise<number>((resolve, reject) => {
      const request = transaction.objectStore('markers').count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('count failed'));
    });
    expect(markers).toBe(0);
    raw.close();
  });

  it('garbage-collects detached records on the upgraded database', async () => {
    const outcome = parseGenomicFile(CSV);
    if (!outcome.ok) throw new Error(outcome.error);
    const applied = applySampleMap(outcome.result, { A: 'p1', B: 'p2' }).applied;
    const fresh = await store.replace(applied, { name: 'fresh.csv', sampleMap: { A: 'p1' } });
    const freshId = fresh.dataset!.id;
    const freshBytes = fresh.dataset!.storedBytes;
    await store.detachDataset();

    const raw = await openRaw();
    await write(raw, ['dataset'], (transaction) => {
      transaction.objectStore('dataset').put({
        ...SEED_DATASET,
        id: 'ds-old',
        name: 'old.csv',
        importedAt: Date.now() - 10 * 24 * 3600_000,
        storedBytes: 42,
      });
    });
    raw.close();

    const recent = await store.gcDetached({ olderThanMs: 24 * 3600_000 });
    expect(recent).toEqual({ deleted: ['ds-old'], bytes: 42 });
    expect(await store.getDataset('ds-old')).toBeNull();
    expect(await store.getDataset(freshId)).not.toBeNull();

    const all = await store.gcDetached();
    expect(all).toEqual({ deleted: [freshId], bytes: freshBytes });
    expect(await store.listDatasets()).toHaveLength(0);
  });
});

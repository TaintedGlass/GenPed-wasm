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
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applySampleMap, parseGenomicFile } from './import';
import {
  DB_NAME,
  IndexedDbGenomicStore,
  LEGACY_SCOPE,
  datasetScope,
  runQuery,
} from './store';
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

const SEED_STORES = ['dataset', 'datasetCalls', 'datasetMarkers', 'attachment', 'calls', 'markers'];

/** The v4 rows, written into whatever schema is already open. */
function seedInto(transaction: IDBTransaction): void {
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
}

async function seededV4(): Promise<void> {
  const db = await openRaw(4);
  await write(db, SEED_STORES, seedInto);
  db.close();
}

/** Put the v4 rows back through the current schema, so tests are order-free. */
async function reseedRows(): Promise<void> {
  const db = await openRaw();
  await write(db, SEED_STORES, seedInto);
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
  // The suite shares one upgraded database, so each test gets the seeded rows
  // back instead of depending on what the previous test deleted.
  beforeEach(reseedRows);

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
    // The re-seeded v4 record is detached now (replace re-pointed the chart's
    // attachment), so this sweep collects it too: it has no storedBytes.
    expect(all.deleted.sort()).toEqual([freshId, 'ds-v4'].sort());
    expect(all.bytes).toBe(freshBytes);
    expect(await store.listDatasets()).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* A user who skipped releases: the v2 database upgrades in one open. */
/* ------------------------------------------------------------------ */

describe('IndexedDB v2 → v5', () => {
  const V2_SCOPE = 'chart-v2';

  function openRawV2(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 2);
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
        database.createObjectStore('dataset', { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('raw open failed'));
    });
  }

  function deleteDatabase(): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(DB_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error('delete failed'));
      request.onblocked = () => reject(new Error('delete blocked'));
    });
  }

  beforeAll(async () => {
    // Release the v5 connection from the suite above, then rebuild the
    // database as a v2 one (no scope index, calls without a scope field).
    store.close();
    await deleteDatabase();
    const db = await openRawV2();
    await write(db, ['dataset', 'calls', 'markers'], (transaction) => {
      transaction.objectStore('dataset').put({
        ...SEED_DATASET,
        id: 'ds-current',
        name: 'v2.csv',
        sampleMap: { A: 'p1', B: 'p2' },
      });
      transaction.objectStore('calls').put({
        ...CALL,
        id: 'rs1::p1',
        scope: undefined as unknown as string,
        individualId: 'p1',
      });
      transaction.objectStore('calls').put({
        ...CALL,
        id: 'rs1::p2',
        scope: undefined as unknown as string,
        individualId: 'p2',
        genotype: 'AA',
      });
      transaction.objectStore('markers').put({
        ...MARKER,
        id: 'rs1',
        markerId: 'rs1',
        scope: undefined as unknown as string,
      });
    });
    db.close();
    store = new IndexedDbGenomicStore(V2_SCOPE);
    // Opening through the store runs the v2 → v5 upgrade.
    await store.ready();
  });

  it('keeps every v2 row and stamps the legacy scope on the calls', async () => {
    const raw = await openRaw();
    try {
      const calls = await new Promise<{ scope?: string; genotype: string | null }[]>(
        (resolve, reject) => {
          const request = raw.transaction('calls', 'readonly').objectStore('calls').getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error ?? new Error('read failed'));
        },
      );
      // The migration backfills the scope instead of dropping the rows, and
      // the rows are offered for adoption rather than guessed into a chart.
      expect(calls).toHaveLength(2);
      expect(calls.map((call) => call.scope)).toEqual([LEGACY_SCOPE, LEGACY_SCOPE]);
      expect(calls.map((call) => call.genotype).sort()).toEqual(['AA', 'AG']);
      // The later schema objects were created by the same upgrade.
      expect(raw.objectStoreNames.contains('attachment')).toBe(true);
      expect(raw.objectStoreNames.contains('datasetCalls')).toBe(true);
      expect(raw.objectStoreNames.contains('datasetMarkers')).toBe(true);
    } finally {
      raw.close();
    }

    expect(await store.legacy()).toMatchObject({ dataset: { name: 'v2.csv' }, calls: 2 });
    await new IndexedDbGenomicStore(LEGACY_SCOPE).clear();
  });
});

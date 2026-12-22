/**
 * The dataset library: one copy of an import, attached to many charts.
 *
 * The memory store is the same object model the IndexedDB backend implements,
 * so these tests pin the ownership rules - who may delete a library record,
 * what detaching means, how a pre-library dataset is adopted - without a
 * browser database.
 */
import { describe, expect, it } from 'vitest';
import { at } from '../utils/at';
import { applySampleMap, parseGenomicFile } from './import';
import { LEGACY_SCOPE, MemoryDatabase, MemoryGenomicStore, runQuery } from './store';
import { EMPTY_FILTER } from './filters';

const CSV = `rsid,chromosome,position,gene,ref,alt,assembly,A,B
rs1,17,43044295,BRCA1,A,G,GRCh38,AG,AA
rs2,13,32340300,BRCA2,C,T,GRCh38,CC,TT
rs3,7,117548628,CFTR,,,GRCh38,NT,NA`;

async function imported() {
  const outcome = parseGenomicFile(CSV);
  if (!outcome.ok) throw new Error(outcome.error);
  const { applied } = applySampleMap(outcome.result, { A: 's1', B: 's2' });
  return applied;
}

async function chart(db: MemoryDatabase, scope: string) {
  const store = new MemoryGenomicStore(scope, db);
  await store.replace(await imported(), {
    name: 'fixture.csv',
    sampleMap: { A: 's1', B: 's2' },
  });
  return store;
}

describe('store: the dataset library', () => {
  it('keeps one library record and attaches it to a second chart by mapping', async () => {
    const db = new MemoryDatabase();
    const chartA = await chart(db, 'chart-a');
    const chartB = new MemoryGenomicStore('chart-b', db);

    const record = at(await chartA.listDatasets(), 0);
    expect(record).toBeDefined();
    expect(await chartA.getDataset(record.id)).toMatchObject({ name: 'fixture.csv' });
    expect(await chartB.getDataset('nope')).toBeNull();

    // Chart B materialises its own rows under its own person ids.
    // The library keeps the original sample labels (A/B); each chart maps
    // them to its own people.
    const attached = await chartB.attachDataset(record.id, { A: 'bob', B: 'eve' });
    expect(attached.dataset?.id).toBe(record.id);
    expect(attached.attachment?.sampleMap).toEqual({ A: 'bob', B: 'eve' });
    const page = await runQuery(chartB, EMPTY_FILTER, { limit: 50 });
    expect(page.total).toBe(6);
    expect(new Set(page.rows.map((row) => row.call.individualId))).toEqual(
      new Set(['bob', 'eve']),
    );

    // Detaching leaves the library untouched.
    await chartB.detachDataset();
    expect(await chartB.load()).toMatchObject({ dataset: null, attachment: null });
    expect(await chartB.listDatasets()).toHaveLength(1);
  });

  it('keeps one row per call when two samples map to one person', async () => {
    const db = new MemoryDatabase();
    const chartA = await chart(db, 'chart-a');
    const record = at(await chartA.listDatasets(), 0);
    const chartB = new MemoryGenomicStore('chart-b', db);
    await chartB.attachDataset(record.id, { A: 'bob', B: 'bob' });

    const page = await runQuery(chartB, EMPTY_FILTER, { limit: 50 });
    // Three markers, one person: the second sample overwrites the first by id,
    // exactly as the IndexedDB backend's keyed put does.
    expect(page.total).toBe(3);
    expect(new Set(page.rows.map((row) => row.call.id)).size).toBe(page.rows.length);
    expect(new Set(page.rows.map((row) => row.call.individualId))).toEqual(new Set(['bob']));
  });

  it('drops the library copy on clear only when no other chart shares it', async () => {
    const db = new MemoryDatabase();
    const chartA = await chart(db, 'chart-a');
    const chartB = new MemoryGenomicStore('chart-b', db);
    const record = at(await chartA.listDatasets(), 0);
    await chartB.attachDataset(record.id, { A: 'bob', B: 'eve' });

    // A still holds it, so B clearing its rows must not delete the library.
    await chartB.clear();
    expect(await chartB.listDatasets()).toHaveLength(1);

    // A is the last holder: its clear takes the record with it.
    await chartA.clear();
    expect(await chartA.listDatasets()).toHaveLength(0);
  });

  it('refuses to attach an id the library does not have', async () => {
    const db = new MemoryDatabase();
    const store = await chart(db, 'chart-a');
    await expect(store.attachDataset('missing', {})).rejects.toThrow('not in the library');
  });

  it('offers a legacy dataset to a chart and adopts it once', async () => {
    const db = new MemoryDatabase();
    const legacy = new MemoryGenomicStore(LEGACY_SCOPE, db);
    await legacy.replace(await imported(), {
      name: 'old.csv',
      sampleMap: { A: 's1', B: 's2' },
    });

    const chartStore = new MemoryGenomicStore('chart', db);
    const offered = await chartStore.legacy();
    expect(offered?.dataset.name).toBe('old.csv');
    expect(offered?.calls).toBe(6);

    expect(await chartStore.adoptLegacy()).toBe(6);
    expect(await chartStore.legacy()).toBeNull();
    expect((await chartStore.load()).dataset?.name).toBe('old.csv');

    // A second chart has nothing left to adopt, and must keep what it has.
    const other = new MemoryGenomicStore('other', db);
    expect(await other.adoptLegacy()).toBe(0);
  });

  it('answers marker search, genotype and marker lookups from the chart scope', async () => {
    const db = new MemoryDatabase();
    const store = await chart(db, 'chart-a');

    expect(await store.genotypes()).toEqual(['AA', 'AG', 'CC', 'TT']);
    const search = await store.searchMarkerIds('BRCA');
    expect(search.ids.sort()).toEqual(['rs1', 'rs2']);
    expect(search.truncated).toBe(false);
    const markers = await store.markersByIds(['rs1', 'rs2']);
    expect([...markers.keys()].sort()).toEqual(['rs1', 'rs2']);
    expect(markers.get('rs1')?.gene).toBe('BRCA1');
  });

  it('deduplicates a re-imported file to one library record', async () => {
    const db = new MemoryDatabase();
    const first = await chart(db, 'chart-a');
    const record = at(await first.listDatasets(), 0);

    // A second chart imports the very same file: content identity, not a
    // fresh random id, decides that the library already holds it.
    const second = await chart(db, 'chart-b');
    const records = await second.listDatasets();
    expect(records).toHaveLength(1);
    expect(at(records, 0).id).toBe(record.id);

    // Master rows are shared by both charts, not stacked once per import.
    expect(db.datasetCalls.get(record.id)).toHaveLength(6);
    expect(db.datasetMarkers.get(record.id)).toHaveLength(3);
  });

  it('caps a collect and still reports the full match count', async () => {
    const db = new MemoryDatabase();
    const store = await chart(db, 'chart-a');
    const capped = await store.collect(EMPTY_FILTER, 2);
    expect(capped.calls).toHaveLength(2);
    expect(capped.total).toBe(6);
    expect(capped.scanned).toBe(6);
  });
});

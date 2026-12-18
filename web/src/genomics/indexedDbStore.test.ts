/**
 * The IndexedDB backend - the store the browser actually uses.
 *
 * `fake-indexeddb` supplies the database API in Node, so the real
 * `IndexedDbGenomicStore` runs here: opening the schema, writing chart rows,
 * the cursor-backed window, marker search and detaching. The memory store
 * covers the shared object model; this covers the half that only exists on a
 * browser.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applySampleMap, parseGenomicFile } from './import';
import { IndexedDbGenomicStore, runQuery } from './store';
import { EMPTY_FILTER } from './filters';

const CSV = `rsid,chromosome,position,gene,ref,alt,assembly,A,B
rs1,17,43044295,BRCA1,A,G,GRCh38,AG,AA
rs2,13,32340300,BRCA2,C,T,GRCh38,CC,TT
rs3,7,117548628,CFTR,,,GRCh38,NT,NA`;

const SCOPE = 'vitest-idb-store';

async function applied() {
  const outcome = parseGenomicFile(CSV);
  if (!outcome.ok) throw new Error(outcome.error);
  return applySampleMap(outcome.result, { A: 's1', B: 's2' }).applied;
}

let store: IndexedDbGenomicStore;

beforeAll(() => {
  store = new IndexedDbGenomicStore(SCOPE);
});

afterAll(async () => {
  // Remove the chart's rows and library record so a rerun starts clean.
  await store.clear();
});

describe('the IndexedDB store', () => {
  it('reports itself as the browser backend', () => {
    expect(store.kind).toBe('indexeddb');
    expect(store.scope).toBe(SCOPE);
  });

  it('offers ready() so a release can re-check leases after opening', async () => {
    // A release opens the store, waits here, then re-checks the leases before
    // detaching. ready() must resolve only once the database is usable.
    const fresh = new IndexedDbGenomicStore(`${SCOPE}-ready`);
    await expect(fresh.ready()).resolves.toBeUndefined();
    // The database really is open afterwards: a detach on the empty scope is
    // a no-op transaction rather than an error.
    await expect(fresh.detachDataset()).resolves.toBeUndefined();
  });

  it('imports and reads back a dataset', async () => {
    const loaded = await store.replace(await applied(), {
      name: 'fixture.csv',
      sampleMap: { A: 's1', B: 's2' },
    });
    expect(loaded.dataset).toMatchObject({ name: 'fixture.csv', markerCount: 3 });
    expect(loaded.attachment?.sampleMap).toEqual({ A: 's1', B: 's2' });
    expect(loaded.summaries.s1.markers).toBe(3);

    const reread = await store.load();
    expect(reread.dataset?.id).toBe(loaded.dataset?.id);
    expect(await store.listDatasets()).toHaveLength(1);
    expect(await store.getDataset(loaded.dataset!.id)).toMatchObject({ name: 'fixture.csv' });
  });

  it('windows, filters and collects through the cursor', async () => {
    const page = await runQuery(store, EMPTY_FILTER, { limit: 2 });
    expect(page.total).toBe(6);
    expect(page.rows).toHaveLength(2);

    const byPerson = await runQuery(store, { ...EMPTY_FILTER, individualId: 's1' }, { limit: 50 });
    expect(byPerson.total).toBe(3);
    expect(byPerson.rows.every((row) => row.call.individualId === 's1')).toBe(true);

    const collected = await store.collect(EMPTY_FILTER, 2);
    expect(collected.calls).toHaveLength(2);
    expect(collected.total).toBe(6);
    expect(collected.scanned).toBe(6);

    const ascending = await store.window(EMPTY_FILTER, {
      offset: 0,
      limit: 2,
      sortKey: 'position',
      sortDir: 'asc',
    });
    expect(ascending.calls).toHaveLength(2);
    expect(ascending.truncated).toBe(false);
  });

  it('reports a window cut short by the collect cap', async () => {
    const full = await store.collect(EMPTY_FILTER);
    vi.spyOn(store, 'collect').mockResolvedValue({
      ...full,
      calls: full.calls.slice(0, 1),
    });
    try {
      const page = await store.window(EMPTY_FILTER, {
        offset: 0,
        limit: 50,
        sortKey: 'position',
        sortDir: 'desc',
      });
      expect(page.truncated).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('searches markers and lists the genotypes present', async () => {
    const search = await store.searchMarkerIds('BRCA');
    expect(search.ids.sort()).toEqual(['rs1', 'rs2']);
    expect(await store.searchMarkerIds('')).toEqual({ ids: [], truncated: false });

    const markers = await store.markersByIds(['rs1']);
    expect(markers.get('rs1')).toMatchObject({ gene: 'BRCA1' });
    expect(await store.genotypes()).toEqual(['AA', 'AG', 'CC', 'TT']);
  });

  it('keeps the library record when the chart detaches', async () => {
    const [record] = await store.listDatasets();
    await store.detachDataset();
    expect((await store.load()).dataset).toBeNull();
    expect(await store.getDataset(record.id)).not.toBeNull();

    // Reattaching materialises the rows again under a new mapping.
    const attached = await store.attachDataset(record.id, { A: 'x', B: 'y' });
    expect(attached.attachment?.sampleMap).toEqual({ A: 'x', B: 'y' });
    expect((await runQuery(store, EMPTY_FILTER, { limit: 50 })).total).toBe(6);
  });

  it('has nothing to offer from the legacy bucket once adopted', async () => {
    // The legacy bucket is empty in this database: the offer is honest about it.
    expect(await store.legacy()).toBeNull();
  });
});

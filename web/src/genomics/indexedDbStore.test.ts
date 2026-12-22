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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { at, entry } from '../utils/at';
import { applySampleMap, parseGenomicFile } from './import';
import { IndexedDbGenomicStore, LEGACY_SCOPE, runQuery } from './store';
import { EMPTY_FILTER, sortRows } from './filters';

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

// Each test starts from the same imported fixture: the earlier suite shared one
// mutable store, so a test that ran alone or shuffled saw no data.
beforeEach(async () => {
  store = new IndexedDbGenomicStore(SCOPE);
  await store.replace(await applied(), {
    name: 'fixture.csv',
    sampleMap: { A: 's1', B: 's2' },
  });
});

afterEach(async () => {
  // Remove the chart's rows and library record so the next test starts clean.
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

  it('reads back the imported dataset', async () => {
    const loaded = await store.load();
    expect(loaded.dataset).toMatchObject({ name: 'fixture.csv', markerCount: 3 });
    expect(loaded.attachment?.sampleMap).toEqual({ A: 's1', B: 's2' });
    expect(entry(loaded.summaries, 's1').markers).toBe(3);

    const reread = await store.load();
    expect(reread.dataset?.id).toBe(loaded.dataset?.id);
    expect(await store.listDatasets()).toHaveLength(1);
    expect(await store.getDataset(loaded.dataset!.id)).toMatchObject({ name: 'fixture.csv' });
  });

  it('reuses one library record when the same import is stored twice', async () => {
    const first = await store.load();
    const second = await store.replace(await applied(), {
      name: 'fixture.csv',
      sampleMap: { A: 's1', B: 's2' },
    });
    // The content fingerprint identifies the dataset, so a re-import replaces
    // its rows instead of stacking a second copy of the same file.
    expect(second.dataset?.id).toBe(first.dataset?.id);
    expect(await store.listDatasets()).toHaveLength(1);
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

  it('pages a key-only query straight from the ordered index', async () => {
    const all = await store.collect(EMPTY_FILTER);
    const ordered = sortRows(
      all.calls.map((call) => ({ call, marker: null })),
      'position',
      'asc',
    ).map((row) => row.call);
    const collect = vi.spyOn(store, 'collect');
    try {
      for (const offset of [0, 1, 2, 5, 6, 20]) {
        for (const limit of [1, 2, 50]) {
          const page = await store.window(EMPTY_FILTER, {
            offset,
            limit,
            sortKey: 'position',
            sortDir: 'asc',
          });
          expect(page.total).toBe(all.total);
          expect(page.truncated).toBe(false);
          // The same slice the full collect and sort would produce.
          expect(page.calls.map((call) => call.id)).toEqual(
            ordered.slice(offset, offset + limit).map((call) => call.id),
          );
        }
      }
      // The fast path never materialises the match set: no collect, no sort.
      expect(collect).not.toHaveBeenCalled();
    } finally {
      collect.mockRestore();
    }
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
    const record = at(await store.listDatasets(), 0);
    await store.detachDataset();
    expect((await store.load()).dataset).toBeNull();
    expect(await store.getDataset(record.id)).not.toBeNull();

    // Reattaching materialises the rows again under a new mapping.
    const attached = await store.attachDataset(record.id, { A: 'x', B: 'y' });
    expect(attached.attachment?.sampleMap).toEqual({ A: 'x', B: 'y' });
    expect((await runQuery(store, EMPTY_FILTER, { limit: 50 })).total).toBe(6);
  });

  it('offers a legacy dataset and its call count, then nothing once cleared', async () => {
    const legacyStore = new IndexedDbGenomicStore(LEGACY_SCOPE);
    await legacyStore.clear();
    await legacyStore.replace(await applied(), {
      name: 'old.csv',
      sampleMap: { A: 's1', B: 's2' },
    });

    // The positive branch of the offer: the adopt UI reads both fields.
    expect(await store.legacy()).toMatchObject({ dataset: { name: 'old.csv' }, calls: 6 });

    await legacyStore.clear();
    expect(await store.legacy()).toBeNull();
  });
});

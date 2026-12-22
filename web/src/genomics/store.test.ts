import { at, entry } from '../utils/at';
import { describe, expect, it, vi } from 'vitest';
import { applySampleMap, parseGenomicFile } from './import';
import {
  MemoryDatabase,
  MemoryGenomicStore,
  LEGACY_SCOPE,
  buildDataset,
  newDatasetId,
  runQuery,
} from './store';
import type { AppliedImport } from './import';
import { callGenotype, type GenotypeCall, type Marker } from '../types/genomics';
import { EMPTY_FILTER, type GenomicFilter } from './filters';

const CSV = `rsid,chromosome,position,gene,ref,alt,assembly,A,B,C
rs1,17,43044295,BRCA1,A,G,GRCh38,AG,AA,GG
rs2,13,32340300,BRCA2,C,T,GRCh38,CC,.,TT
rs3,7,117548628,CFTR,,,GRCh38,NT,NA,AG
rs4,17,43044300,BRCA1,A,G,GRCh38,GG,AG,AG`;

async function seededStore() {
  const outcome = parseGenomicFile(CSV);
  if (!outcome.ok) throw new Error(outcome.error);
  const { applied } = applySampleMap(outcome.result, { A: 'p1', B: 'p2', C: 'p3' });
  const store = new MemoryGenomicStore();
  await store.replace(applied, { name: 'fixture.csv', sampleMap: { A: 'p1', B: 'p2', C: 'p3' } });
  return { store, applied };
}

function filter(patch: Partial<GenomicFilter>): GenomicFilter {
  return { ...EMPTY_FILTER, ...patch };
}

describe('store: dataset and provenance', () => {
  it('records what was imported and what it could not resolve', async () => {
    const { store } = await seededStore();
    const { dataset } = await store.load();
    expect(dataset).toMatchObject({
      name: 'fixture.csv',
      format: 'wide',
      assembly: 'GRCh38',
      markerCount: 4,
      callCount: 12,
      individuals: ['p1', 'p2', 'p3'],
      sampleMap: { A: 'p1', B: 'p2', C: 'p3' },
    });
    expect(dataset?.chromosomeCounts).toEqual([
      { chromosome: '7', count: 1 },
      { chromosome: '13', count: 1 },
      { chromosome: '17', count: 2 },
    ]);
    expect(dataset?.genes).toEqual(['BRCA1', 'BRCA2', 'CFTR']);
  });

  it('summarises each individual with completeness from their own cells', async () => {
    const { store } = await seededStore();
    const { summaries } = await store.load();
    expect(entry(summaries, 'p1')).toMatchObject({ markers: 4, completeness: 0.75 });
    expect(entry(summaries, 'p1').byStatus).toMatchObject({ Called: 3, NotTested: 1 });
    expect(entry(summaries, 'p2').byStatus).toMatchObject({ Called: 2, NoCall: 1, Missing: 1 });
    expect(entry(summaries, 'p2').completeness).toBe(0.5);
    expect(entry(summaries, 'p3').byStatus).toMatchObject({ Called: 4, Missing: 0, NotTested: 0 });
  });
});

describe('store: queries', () => {
  it('scopes a query to one individual', async () => {
    const { store } = await seededStore();
    const page = await runQuery(store, filter({ individualId: 'p1' }), { limit: 50 });
    expect(page.total).toBe(4);
    // Default order is genomic position, not file order.
    expect(page.rows.map((row) => row.call.markerId)).toEqual(['rs2', 'rs1', 'rs4', 'rs3']);
  });

  it('joins markers only for the visible window', async () => {
    const { store } = await seededStore();
    const page = await runQuery(store, filter({ individualId: 'p1' }), {
      limit: 2,
      sortKey: 'markerId',
    });
    expect(page.rows).toHaveLength(2);
    expect(at(page.rows, 0).marker).toMatchObject({ rsid: 'rs1', gene: 'BRCA1', ref: 'A' });
    expect(page.total).toBe(4);
    expect(page.truncated).toBe(false);
  });

  it('pages without re-collecting the whole set into the UI', async () => {
    const { store } = await seededStore();
    const first = await runQuery(store, filter({ individualId: 'p1' }), {
      limit: 2,
      offset: 0,
      sortKey: 'markerId',
    });
    const second = await runQuery(store, filter({ individualId: 'p1' }), {
      limit: 2,
      offset: 2,
      sortKey: 'markerId',
    });
    expect(first.rows.map((row) => row.call.markerId)).toEqual(['rs1', 'rs2']);
    expect(second.rows.map((row) => row.call.markerId)).toEqual(['rs3', 'rs4']);
  });

  it('filters by chromosome, gene and position', async () => {
    const { store } = await seededStore();
    const chr17 = await runQuery(store, filter({ chromosome: '17' }));
    expect(chr17.total).toBe(6);
    const brca1 = await runQuery(store, filter({ gene: 'BRCA1' }));
    expect(brca1.total).toBe(6);
    const window = await runQuery(store, filter({ positionFrom: 43044296 }));
    expect(window.total).toBe(6);
    const narrow = await runQuery(store, filter({ positionFrom: 1, positionTo: 40000000 }));
    expect(narrow.total).toBe(3);
  });

  it('keeps non-called states queryable and distinct', async () => {
    const { store } = await seededStore();
    expect((await runQuery(store, filter({ status: 'NoCall' }))).total).toBe(1);
    expect((await runQuery(store, filter({ status: 'NotTested' }))).total).toBe(1);
    expect((await runQuery(store, filter({ status: 'Missing' }))).total).toBe(1);
  });

  it('returns an empty page for a genotype nobody carries', async () => {
    const { store } = await seededStore();
    const page = await runQuery(store, filter({ genotype: 'CT' }));
    expect(page.total).toBe(0);
    expect(page.rows).toEqual([]);
  });

  it('resolves a search to marker ids, then filters', async () => {
    const { store } = await seededStore();
    const byRsid = await runQuery(store, filter({ search: 'rs2' }));
    expect(byRsid.total).toBe(3);
    const byGene = await runQuery(store, filter({ search: 'CFTR' }));
    expect(byGene.total).toBe(3);
    const byPosition = await runQuery(store, filter({ search: '43044295' }));
    expect(byPosition.total).toBe(3);
    const nothing = await runQuery(store, filter({ search: 'rs999' }));
    expect(nothing.total).toBe(0);
  });

  it('sorts before slicing so a window is not just the first rows', async () => {
    const { store } = await seededStore();
    const desc = await runQuery(store, filter({ individualId: 'p1' }), {
      limit: 2,
      sortKey: 'position',
      sortDir: 'desc',
    });
    expect(desc.rows.map((row) => row.call.position)).toEqual([117548628, 43044300]);
  });

  it('reports the full match count while returning one page', async () => {
    const { store } = await seededStore();
    const page = await runQuery(store, EMPTY_FILTER, { limit: 5 });
    expect(page.total).toBe(12);
    expect(page.rows).toHaveLength(5);
  });

  it('caps the calls it returns but still counts every match', async () => {
    const { store } = await seededStore();
    const collected = await store.collect(EMPTY_FILTER, 2);
    expect(collected.calls).toHaveLength(2);
    expect(collected.total).toBe(12);
    expect(collected.scanned).toBe(12);
  });
});

describe('store: marker genotype distribution', () => {
  it('returns every individual observed at one marker, with its missing states', async () => {
    const { store } = await seededStore();
    const page = await runQuery(store, filter({ markerId: 'rs2' }), { limit: 10 });
    expect(page.total).toBe(3);
    expect(page.rows.map((row) => [row.call.individualId, callGenotype(row.call), row.call.status])).toEqual([
      ['p1', 'CC', 'Called'],
      ['p2', null, 'NoCall'],
      ['p3', 'TT', 'Called'],
    ]);
  });
});

describe('store: replacement and reset', () => {
  it('replaces the previous dataset instead of merging into it', async () => {
    const { store } = await seededStore();
    const outcome = parseGenomicFile('rsid,chromosome,position,gene\nrsX,1,1000,G1');
    // No sample columns: this file is unusable, and the store must be untouched.
    expect(outcome.ok).toBe(false);
    expect((await store.load()).dataset?.markerCount).toBe(4);

    const second = parseGenomicFile('rsid,chromosome,position,gene,A\nrsY,2,2000,G2,AG');
    if (!second.ok) throw new Error(second.error);
    const applied = applySampleMap(second.result, { A: 'p1' }).applied;
    await store.replace(applied, { name: 'second.csv', sampleMap: { A: 'p1' } });

    const { dataset } = await store.load();
    expect(dataset?.markerCount).toBe(1);
    expect((await runQuery(store, EMPTY_FILTER)).total).toBe(1);
  });

  it('pages a window without collecting the whole match set', async () => {
    const { store } = await seededStore();

    const first = await store.window(EMPTY_FILTER, {
      offset: 0,
      limit: 2,
      sortKey: 'position',
      sortDir: 'asc',
    });
    expect(first.total).toBe(12);
    expect(first.truncated).toBe(false);
    expect(first.calls).toHaveLength(2);
    expect(first.calls.map((call) => call.position)).toEqual([32340300, 32340300]);

    const last = await store.window(EMPTY_FILTER, {
      offset: 10,
      limit: 2,
      sortKey: 'position',
      sortDir: 'asc',
    });
    expect(last.calls).toHaveLength(2);
    expect(last.calls.map((call) => call.markerId)).toEqual(['rs3', 'rs3']);

    const descending = await store.window(EMPTY_FILTER, {
      offset: 0,
      limit: 1,
      sortKey: 'position',
      sortDir: 'desc',
    });
    expect(at(descending.calls, 0).position).toBe(117548628);
  });

  it('reports a window cut short by the collect cap', async () => {
    const { store } = await seededStore();
    const full = await store.collect(EMPTY_FILTER);
    vi.spyOn(store, 'collect').mockResolvedValue({
      ...full,
      calls: full.calls.slice(0, 1),
    });
    const page = await store.window(EMPTY_FILTER, {
      offset: 0,
      limit: 50,
      sortKey: 'position',
      sortDir: 'asc',
    });
    expect(page.truncated).toBe(true);
  });

  it('pages a key-only query into identical ordered slices', async () => {
    const { store } = await seededStore();
    // Genomic position order; ties stay in stored (primary-key) order, which
    // is what the position index and the stable sort both produce.
    const expected = [
      'rs2', 'rs2', 'rs2',
      'rs1', 'rs1', 'rs1',
      'rs4', 'rs4', 'rs4',
      'rs3', 'rs3', 'rs3',
    ];
    const paged: string[] = [];
    for (let offset = 0; offset < 12; offset += 5) {
      const page = await store.window(EMPTY_FILTER, {
        offset,
        limit: 5,
        sortKey: 'position',
        sortDir: 'asc',
      });
      expect(page.total).toBe(12);
      expect(page.truncated).toBe(false);
      expect(page.calls).toHaveLength(Math.min(5, 12 - offset));
      paged.push(...page.calls.map((call) => call.markerId));
    }
    // Every page is the slice of the one ordered sequence, not a re-sort of
    // the page: concatenating the pages reconstructs the full order.
    expect(paged).toEqual(expected);

    const beyond = await store.window(EMPTY_FILTER, {
      offset: 40,
      limit: 5,
      sortKey: 'position',
      sortDir: 'asc',
    });
    expect(beyond).toMatchObject({ calls: [], total: 12, truncated: false });
  });

  it('keeps the total honest when a filter narrows the window', async () => {
    const { store } = await seededStore();
    const page = await runQuery(store, filter({ chromosome: '17' }), { limit: 2, offset: 2 });
    expect(page.total).toBe(6);
    expect(page.rows).toHaveLength(2);
    expect(page.rows.every((row) => row.call.chromosome === '17')).toBe(true);
  });

  it('clears back to empty', async () => {
    const { store } = await seededStore();
    await store.clear();
    const empty = await store.load();
    expect(empty).toMatchObject({ dataset: null, summaries: {} });
    // The empty map is null-prototype like every other summaries map: a
    // plain {} would read Object.prototype back for "__proto__" (F13).
    expect(Object.getPrototypeOf(empty.summaries)).toBeNull();
    // The read timing is part of the contract: the Genomics header shows it.
    expect(Number.isFinite(empty.loadMs)).toBe(true);
    expect((await runQuery(store, EMPTY_FILTER)).total).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Chart workbenches                                                   */
/* ------------------------------------------------------------------ */

/**
 * Person ids are local to a chart, so two charts both have an `n1`. These tests
 * are why calls carry a scope: without it, one family's calls are read as
 * another family's. The two stores share one database, so a leak is visible
 * here — which it would not be with separate storage.
 */
describe('one workbench per chart', () => {
  const call = (markerId: string, individualId: string, genotype: string): GenotypeCall => ({
    id: `${markerId}::${individualId}`,
    scope: '',
    markerId,
    individualId,
    genotype,
    status: 'Called',
    phased: false,
    quality: 50,
    chromosome: '1',
    position: 100,
    gene: null,
  });
  const marker = (id: string): Marker => ({
    id,
    rsid: id,
    chromosome: '1',
    position: 100,
    ref: 'A',
    alt: 'G',
    gene: null,
    assembly: null,
  });
  const applied = (markerId: string, genotype: string): AppliedImport => ({
    markers: [marker(markerId)],
    calls: [call(markerId, 'n1', genotype)],
    warnings: [],
    individuals: ['n1'],
    chromosomeCounts: [{ chromosome: '1', count: 1 }],
    genes: [],
    assembly: null,
    format: 'wide',
    stats: {} as AppliedImport['stats'],
  });
  const firstPage = (store: MemoryGenomicStore) =>
    store.window(EMPTY_FILTER, { offset: 0, limit: 10, sortKey: 'position', sortDir: 'asc' });

  it('keeps two charts’ calls apart even when person and marker ids match', async () => {
    const db = new MemoryDatabase();
    const a = new MemoryGenomicStore('family-a', db);
    const b = new MemoryGenomicStore('family-b', db);
    await a.replace(applied('rs1', 'AA'), { name: 'a.csv', sampleMap: {} });
    await b.replace(applied('rs1', 'GG'), { name: 'b.csv', sampleMap: {} });

    const mine = await firstPage(a);
    expect(mine.calls).toHaveLength(1);
    expect(callGenotype(at(mine.calls, 0))).toBe('AA');
    expect(at(mine.calls, 0).scope).toBe('family-a');
    expect((await a.load()).dataset?.name).toBe('a.csv');

    expect((await b.load()).dataset?.name).toBe('b.csv');
    expect(await b.genotypes()).toEqual(['GG']);
    expect(await a.genotypes()).toEqual(['AA']);
  });

  it('scopes the call key, so the same person and marker can exist twice', async () => {
    const db = new MemoryDatabase();
    const a = new MemoryGenomicStore('family-a', db);
    const b = new MemoryGenomicStore('family-b', db);
    await a.replace(applied('rs1', 'AA'), { name: 'a.csv', sampleMap: {} });
    await b.replace(applied('rs1', 'GG'), { name: 'b.csv', sampleMap: {} });
    expect(at((await firstPage(a)).calls, 0).id).toBe('8:family-a:3:rs1:n1');
    expect(at((await firstPage(b)).calls, 0).id).toBe('8:family-b:3:rs1:n1');
    // One database, two rows: neither replaced the other.
    expect(db.calls).toHaveLength(2);
  });

  it('replaces and clears only its own workbench', async () => {
    const db = new MemoryDatabase();
    const a = new MemoryGenomicStore('family-a', db);
    const b = new MemoryGenomicStore('family-b', db);
    await a.replace(applied('rs1', 'AA'), { name: 'a.csv', sampleMap: {} });
    await b.replace(applied('rs1', 'GG'), { name: 'b.csv', sampleMap: {} });

    await a.replace(applied('rs2', 'AT'), { name: 'a2.csv', sampleMap: {} });
    expect((await a.load()).dataset?.name).toBe('a2.csv');
    expect((await b.load()).dataset?.name).toBe('b.csv');

    await a.clear();
    expect((await a.load()).dataset).toBeNull();
    expect(await firstPage(a).then((page) => page.calls)).toEqual([]);
    expect((await b.load()).dataset?.name).toBe('b.csv');
    expect(await b.genotypes()).toEqual(['GG']);
  });

  it('keeps an unscoped earlier import out of a chart until it is adopted', async () => {
    const db = new MemoryDatabase();
    const legacy = new MemoryGenomicStore(LEGACY_SCOPE, db);
    await legacy.replace(applied('rs1', 'AA'), { name: 'old.csv', sampleMap: {} });

    const chart = new MemoryGenomicStore('family-a', db);
    expect((await chart.load()).dataset).toBeNull();
    expect(await chart.legacy()).toEqual({
      dataset: expect.objectContaining({ name: 'old.csv', id: 'ds-current' }),
      calls: 1,
    });

    expect(await chart.adoptLegacy()).toBe(1);
    const adopted = await chart.load();
    expect(adopted.dataset?.name).toBe('old.csv');
    // The adopted dataset is a library record now; the chart keeps the mapping.
    expect(adopted.attachment).toMatchObject({ scope: 'family-a', sampleMap: {} });
    expect(at((await firstPage(chart)).calls, 0).id).toBe('8:family-a:3:rs1:n1');
    // The legacy bucket is empty afterwards, so it cannot be adopted twice.
    expect(await chart.legacy()).toBeNull();
    expect(await chart.adoptLegacy()).toBe(0);
    // The second call had nothing to adopt, so it must not have dropped what
    // the first one attached.
    expect((await chart.load()).dataset?.name).toBe('old.csv');
    expect((await firstPage(chart)).calls).toHaveLength(1);
  });

  it('leaves a chart alone when there is nothing left to adopt', async () => {
    const db = new MemoryDatabase();
    const chart = new MemoryGenomicStore('family-a', db);
    await chart.replace(applied('rs1', 'AA'), { name: 'mine.csv', sampleMap: {} });

    expect(await chart.legacy()).toBeNull();
    expect(await chart.adoptLegacy()).toBe(0);
    expect((await chart.load()).dataset?.name).toBe('mine.csv');
    expect(await firstPage(chart).then((page) => page.calls)).toHaveLength(1);
  });

  it('adopts a row written before scoping without losing its marker', async () => {
    const db = new MemoryDatabase();
    // A v2 database after the migration: canonical ids, no scope prefix.
    const old = (markerId: string): GenotypeCall => ({
      id: `${markerId}::n1`,
      scope: '',
      markerId,
      individualId: 'n1',
      genotype: 'AA',
      status: 'Called',
      phased: false,
      quality: 50,
      chromosome: '1',
      position: 100,
      gene: null,
    });
    db.calls.push(old('rs1'), old('rs2'));

    const chart = new MemoryGenomicStore('family-a', db);
    expect(await chart.adoptLegacy()).toBe(2);
    const ids = (await firstPage(chart)).calls.map((call) => call.id).sort();
    expect(ids).toEqual(['8:family-a:3:rs1:n1', '8:family-a:3:rs2:n1']);
  });

  it('offers a legacy dataset stored under the key the IndexedDB backend writes', async () => {
    const db = new MemoryDatabase();
    // IndexedDB keeps the pre-split dataset under "ds-current" (its id), not
    // under the empty scope string. The memory backend must read the same key
    // or the two backends disagree about what a legacy import is.
    const { dataset } = buildDataset(applied('rs1', 'AA'), { name: 'old.csv', sampleMap: {} }, LEGACY_SCOPE);
    db.datasets.set('ds-current', dataset);
    db.calls.push(call('rs1', 'n1', 'AA'));

    const chart = new MemoryGenomicStore('family-a', db);
    expect(await chart.legacy()).toMatchObject({ dataset: { name: 'old.csv' }, calls: 1 });
  });
});

/* ------------------------------------------------------------------ */
/* Dataset library                                                     */
/* ------------------------------------------------------------------ */

describe('dataset library', () => {
  const marker = (id: string): Marker => ({
    id,
    rsid: id,
    chromosome: '1',
    position: 100,
    ref: 'A',
    alt: 'G',
    gene: null,
    assembly: null,
  });
  const call = (markerId: string, individualId: string, genotype = 'AA'): GenotypeCall => ({
    id: `${markerId}::${individualId}`,
    scope: '',
    markerId,
    individualId,
    genotype,
    status: 'Called',
    phased: false,
    quality: 40,
    chromosome: '1',
    position: 100,
    gene: null,
  });
  const applied = (
    entries: [markerId: string, person: string, genotype?: string][],
  ): AppliedImport => ({
    markers: [...new Set(entries.map(([markerId]) => markerId))].map(marker),
    calls: entries.map(([markerId, person, genotype]) => call(markerId, person, genotype)),
    warnings: [],
    individuals: [...new Set(entries.map(([, person]) => person))],
    chromosomeCounts: [{ chromosome: '1', count: 1 }],
    genes: [],
    assembly: null,
    format: 'wide',
    stats: {} as AppliedImport['stats'],
  });

  async function imported() {
    const db = new MemoryDatabase();
    const a = new MemoryGenomicStore('family-a', db);
    const b = new MemoryGenomicStore('family-b', db);
    const loaded = await a.replace(applied([['rs1', 'n1']]), {
      name: 'a.csv',
      sampleMap: { S1: 'n1' },
    });
    if (!loaded.dataset) throw new Error('no dataset');
    return { db, a, b, id: loaded.dataset.id, loaded };
  }

  it('keys a dataset by its own id and lists it from another chart', async () => {
    const { b, id, loaded } = await imported();
    expect(id.startsWith('ds-')).toBe(true);
    // The record describes the dataset's samples, not the importing chart's people.
    expect(loaded.dataset?.individuals).toEqual(['S1']);
    expect(loaded.attachment).toMatchObject({ scope: 'family-a', datasetId: id });
    // Another chart sees the library but has nothing attached.
    expect((await b.load()).dataset).toBeNull();
    expect((await b.listDatasets()).map((dataset) => dataset.id)).toEqual([id]);
    expect((await b.getDataset(id))?.name).toBe('a.csv');
  });

  it('reuses one library record when the same import is stored twice', async () => {
    const db = new MemoryDatabase();
    const store = new MemoryGenomicStore('family-a', db);
    const data = applied([['rs1', 'n1']]);
    const meta = { name: 'same.csv', sampleMap: { S1: 'n1' } };

    const first = await store.replace(data, meta);
    const second = await store.replace(data, meta);

    // The content fingerprint identifies the dataset, so a re-import replaces
    // its rows instead of stacking a second copy of the same file.
    expect(second.dataset?.id).toBe(first.dataset?.id);
    expect(await store.listDatasets()).toHaveLength(1);
    expect(db.datasetCalls.get(first.dataset!.id)).toHaveLength(1);
    expect(db.datasetMarkers.get(first.dataset!.id)).toHaveLength(1);
  });

  it('hashes an import to one dataset with or without WebCrypto', async () => {
    const db = new MemoryDatabase();
    const store = new MemoryGenomicStore('family-a', db);
    const data = applied([['rs1', 'n1']]);
    const meta = { name: 'same.csv', sampleMap: { S1: 'n1' } };

    const first = await store.replace(data, meta);
    expect(first.dataset?.contentHash).toMatch(/^[0-9a-f]{64}$/);

    // A non-secure context has no crypto.subtle: the pure-JS digest must
    // produce the same identity, or the same import would become two records.
    vi.stubGlobal('crypto', {});
    try {
      const second = await store.replace(data, meta);
      expect(second.dataset?.id).toBe(first.dataset?.id);
      expect(await store.listDatasets()).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('attaches an existing dataset to another chart with its own mapping', async () => {
    const { a, b, id } = await imported();
    const attached = await b.attachDataset(id, { S1: 'q9' });
    expect(attached.dataset?.id).toBe(id);
    expect(attached.attachment).toMatchObject({
      scope: 'family-b',
      datasetId: id,
      sampleMap: { S1: 'q9' },
    });
    expect(attached.summaries.q9).toMatchObject({ markers: 1, completeness: 1 });

    const page = await runQuery(b, EMPTY_FILTER);
    expect(page.rows[0]?.call).toMatchObject({
      individualId: 'q9',
      genotype: 'AA',
      scope: 'family-b',
    });
    // Markers came from the library copy, not a re-import.
    expect(page.rows[0]?.marker).toMatchObject({ rsid: 'rs1', ref: 'A', alt: 'G' });

    // The importing chart is untouched.
    expect((await runQuery(a, EMPTY_FILTER)).rows[0]?.call.individualId).toBe('n1');
    expect((await a.markersByIds(['rs1'])).get('rs1')).toMatchObject({ ref: 'A' });
  });

  it('drops samples the attaching chart does not map', async () => {
    const db = new MemoryDatabase();
    const a = new MemoryGenomicStore('family-a', db);
    const b = new MemoryGenomicStore('family-b', db);
    const loaded = await a.replace(
      applied([
        ['rs1', 'n1'],
        ['rs1', 'n2'],
      ]),
      { name: 'two.csv', sampleMap: { S1: 'n1', S2: 'n2' } },
    );
    const attached = await b.attachDataset(loaded.dataset!.id, { S1: 'q1' });
    expect(Object.keys(attached.summaries)).toEqual(['q1']);
    expect((await runQuery(b, EMPTY_FILTER)).total).toBe(1);
  });

  it('detaches without deleting the library copy', async () => {
    const { b, id } = await imported();
    await b.attachDataset(id, { S1: 'q9' });
    await b.detachDataset();
    expect((await b.load()).dataset).toBeNull();
    expect(await b.listDatasets()).toHaveLength(1);

    await b.attachDataset(id, { S1: 'q9' });
    await b.clear();
    expect((await b.load()).dataset).toBeNull();
    // a still shares it, so clearing b keeps the library copy.
    expect((await b.getDataset(id))?.name).toBe('a.csv');
    expect((await runQuery(b, EMPTY_FILTER)).total).toBe(0);
  });

  it('discards a dataset on clear only when no chart shares it', async () => {
    const db = new MemoryDatabase();
    const a = new MemoryGenomicStore('family-a', db);
    const b = new MemoryGenomicStore('family-b', db);
    const loaded = await a.replace(applied([['rs1', 'n1']]), {
      name: 'only.csv',
      sampleMap: { S1: 'n1' },
    });
    const id = loaded.dataset!.id;
    await b.attachDataset(id, { S1: 'q9' });

    await a.clear();
    expect((await b.getDataset(id))?.name).toBe('only.csv');
    expect(db.datasetCalls.get(id)).toBeDefined();

    await b.clear();
    expect(await b.getDataset(id)).toBeNull();
    expect(db.datasetCalls.get(id)).toBeUndefined();
    expect(db.datasetMarkers.get(id)).toBeUndefined();
  });

  it('rejects attaching a dataset that is not in the library', async () => {
    const store = new MemoryGenomicStore('family-a');
    await expect(store.attachDataset('ds-missing', {})).rejects.toThrow(
      /not in the library/,
    );
  });

  it('migrates a pre-library scoped record on first read and shares its rows', async () => {
    const db = new MemoryDatabase();
    // State written before v4: the record is keyed by the chart scope and the
    // chart's rows are the only copy of the calls and markers.
    const { dataset } = buildDataset(
      applied([['rs1', 'n1']]),
      { name: 'old.csv', sampleMap: { S1: 'n1' } },
      'family-a',
    );
    db.datasets.set('family-a', dataset);
    db.calls.push({ ...call('rs1', 'n1'), scope: 'family-a', id: 'family-a::rs1::n1' });
    db.markers.push({ ...marker('rs1'), scope: 'family-a' });

    const a = new MemoryGenomicStore('family-a', db);
    const loaded = await a.load();
    expect(loaded.dataset?.name).toBe('old.csv');
    expect(loaded.dataset?.id.startsWith('ds-')).toBe(true);
    expect(loaded.attachment?.sampleMap).toEqual({ S1: 'n1' });
    // The old key is gone, so detaching cannot re-adopt it.
    expect(db.datasets.has('family-a')).toBe(false);

    // A second chart can attach it: the library copy is seeded from family-a.
    const b = new MemoryGenomicStore('family-b', db);
    await b.attachDataset(loaded.dataset!.id, { S1: 'q1' });
    const page = await runQuery(b, EMPTY_FILTER);
    expect(page.rows[0]?.call.individualId).toBe('q1');
    expect(page.rows[0]?.marker).toMatchObject({ rsid: 'rs1' });
  });
});

describe('a person id that collides with Object.prototype', () => {
  const person = '__proto__';
  const marker: Marker = {
    id: 'rs1',
    rsid: 'rs1',
    chromosome: '1',
    position: 100,
    ref: 'A',
    alt: 'G',
    gene: 'G1',
    assembly: null,
  };
  const applied: AppliedImport = {
    markers: [marker],
    calls: [
      {
        id: `rs1::${person}`,
        scope: '',
        markerId: 'rs1',
        individualId: person,
        genotype: 'AG',
        status: 'Called',
        phased: false,
        quality: 50,
        chromosome: '1',
        position: 100,
        gene: 'G1',
      },
    ],
    warnings: [],
    individuals: [person],
    chromosomeCounts: [{ chromosome: '1', count: 1 }],
    genes: ['G1'],
    assembly: null,
    format: 'wide',
    stats: {} as AppliedImport['stats'],
  };

  it('summarises "__proto__" as a person, not as the object prototype', async () => {
    const store = new MemoryGenomicStore('family-a');
    await store.replace(applied, { name: 'x.csv', sampleMap: {} });
    const { summaries } = await store.load();
    expect(Object.hasOwn(summaries, person)).toBe(true);
    expect(summaries[person]).toMatchObject({ individualId: person, markers: 1, completeness: 1, genes: ['G1'] });
  });

  it('keeps that summary when a legacy dataset is adopted', async () => {
    const db = new MemoryDatabase();
    const legacy = new MemoryGenomicStore(LEGACY_SCOPE, db);
    await legacy.replace(applied, { name: 'old.csv', sampleMap: {} });

    const chart = new MemoryGenomicStore('family-a', db);
    expect(await chart.adoptLegacy()).toBe(1);
    const { summaries } = await chart.load();
    expect(Object.hasOwn(summaries, person)).toBe(true);
    expect(summaries[person]).toMatchObject({ markers: 1, completeness: 1 });
  });
});

describe('newDatasetId', () => {
  it('carries a random suffix, so two windows in the same millisecond cannot collide', () => {
    // A per-load sequence resets on reload; two windows importing at the same
    // timestamp would mint the same id and the second replace() would
    // overwrite the first's master rows. The suffix must differ even when the
    // timestamp is pinned.
    const a = newDatasetId(1_700_000_000_000);
    const b = newDatasetId(1_700_000_000_000);
    expect(a).not.toBe(b);
    expect(a.startsWith('ds-')).toBe(true);
    expect(a).toMatch(/^ds-[a-z0-9]+-[a-z0-9]+-[0-9a-f]{4,}$/);
  });

  it('still mints unique ids in bulk at one timestamp', () => {
    const ids = new Set(Array.from({ length: 500 }, () => newDatasetId(42)));
    expect(ids.size).toBe(500);
  });
});

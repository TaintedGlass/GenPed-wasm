/**
 * Marker records belong to the chart that imported them.
 *
 * Before this, markers were stored globally by id: a second chart importing
 * the same rsID with a different REF/ALT overwrote the first chart's alleles,
 * and the first chart's declared evidence was silently dropped because its
 * genotypes no longer matched the marker. These tests use one shared database
 * so a leak between scopes would be visible.
 */
import { describe, expect, it } from 'vitest';
import { EMPTY_FILTER } from './filters';
import {
  LEGACY_SCOPE,
  MAX_COLLECT,
  MemoryDatabase,
  MemoryGenomicStore,
  runQuery,
  type GenomicStore,
} from './store';
import type { AppliedImport } from './import';
import type { GenotypeCall, Marker } from '../types/genomics';

function marker(id: string, ref: string | null, alt: string | null, position = 100): Marker {
  return {
    id,
    rsid: id,
    chromosome: '1',
    position,
    ref,
    alt,
    gene: null,
    assembly: null,
  };
}

function call(markerId: string, individualId = 'n1'): GenotypeCall {
  return {
    id: `${markerId}::${individualId}`,
    scope: '',
    markerId,
    individualId,
    genotype: 'AA',
    status: 'Called',
    phased: false,
    quality: 50,
    chromosome: '1',
    position: 100,
    gene: null,
  };
}

function applied(markers: Marker[]): AppliedImport {
  return {
    markers,
    calls: markers.map((entry) => call(entry.id)),
    warnings: [],
    individuals: ['n1'],
    chromosomeCounts: [{ chromosome: '1', count: markers.length }],
    genes: [],
    assembly: null,
    format: 'wide',
    stats: {} as AppliedImport['stats'],
  };
}

describe('markers are scoped to their chart workbench', () => {
  it('keeps the same rsID with different REF/ALT in two charts apart', async () => {
    const db = new MemoryDatabase();
    const a = new MemoryGenomicStore('family-a', db);
    const b = new MemoryGenomicStore('family-b', db);
    await a.replace(applied([marker('rs1', 'A', 'G')]), { name: 'a.csv', sampleMap: {} });
    await b.replace(applied([marker('rs1', 'C', 'T')]), { name: 'b.csv', sampleMap: {} });

    // Importing b must not overwrite what a's evidence reads.
    expect((await a.markersByIds(['rs1'])).get('rs1')).toMatchObject({ ref: 'A', alt: 'G' });
    expect((await b.markersByIds(['rs1'])).get('rs1')).toMatchObject({ ref: 'C', alt: 'T' });
    expect(db.markers).toHaveLength(2);
  });

  it('searches only the markers of the chart and clears only its own', async () => {
    const db = new MemoryDatabase();
    const a = new MemoryGenomicStore('family-a', db);
    const b = new MemoryGenomicStore('family-b', db);
    await a.replace(applied([marker('rs1', 'A', 'G')]), { name: 'a.csv', sampleMap: {} });
    await b.replace(applied([marker('rs2', 'C', 'T')]), { name: 'b.csv', sampleMap: {} });

    expect((await a.searchMarkerIds('rs2')).ids).toEqual([]);
    expect((await a.searchMarkerIds('rs1')).ids).toEqual(['rs1']);

    await a.clear();
    expect((await a.markersByIds(['rs1'])).size).toBe(0);
    expect((await b.markersByIds(['rs2'])).get('rs2')).toMatchObject({ ref: 'C', alt: 'T' });
  });

  it('moves the legacy markers with the calls they adopted', async () => {
    const db = new MemoryDatabase();
    const legacy = new MemoryGenomicStore(LEGACY_SCOPE, db);
    await legacy.replace(applied([marker('rs1', 'A', 'G')]), { name: 'old.csv', sampleMap: {} });

    const chart = new MemoryGenomicStore('family-a', db);
    expect(await chart.adoptLegacy()).toBe(1);
    expect((await chart.markersByIds(['rs1'])).get('rs1')).toMatchObject({ ref: 'A', alt: 'G' });
    expect(db.markers.filter((entry) => entry.scope === LEGACY_SCOPE)).toEqual([]);
  });

  it('still reads markers written before scoping as a shared catalogue', async () => {
    const db = new MemoryDatabase();
    // A v3 row: plain id, no scope.
    db.markers.push(marker('rs1', 'A', 'G'));
    const chart = new MemoryGenomicStore('family-a', db);
    expect((await chart.markersByIds(['rs1'])).get('rs1')).toMatchObject({ ref: 'A', alt: 'G' });

    // A chart's own record wins over the shared one for the same id.
    await chart.replace(applied([marker('rs1', 'C', 'T')]), { name: 'a.csv', sampleMap: {} });
    expect((await chart.markersByIds(['rs1'])).get('rs1')).toMatchObject({ ref: 'C', alt: 'T' });
  });
});

describe('marker search reports its cap', () => {
  const five = ['rs1', 'rs2', 'rs3', 'rs4', 'rs5'].map((id) => marker(id, 'A', 'G'));

  it('flags a result cut by the limit instead of dropping the rest silently', async () => {
    const store = new MemoryGenomicStore('family-a');
    await store.replace(applied(five), { name: 'a.csv', sampleMap: {} });

    expect(await store.searchMarkerIds('rs', 2)).toEqual({ ids: ['rs1', 'rs2'], truncated: true });
    // Exactly the cap is complete, not truncated.
    expect(await store.searchMarkerIds('rs', 5)).toEqual({
      ids: ['rs1', 'rs2', 'rs3', 'rs4', 'rs5'],
      truncated: false,
    });
    expect((await store.searchMarkerIds('rs', 9)).truncated).toBe(false);
  });

  it('reports the truncation on the query page', async () => {
    const store = new MemoryGenomicStore('family-a');
    await store.replace(applied(five), { name: 'a.csv', sampleMap: {} });
    // The default cap is far above five, so this page is complete.
    const page = await runQuery(store, { ...EMPTY_FILTER, search: 'rs' });
    expect(page.truncated).toBe(false);
    expect(page.total).toBe(5);
  });

  it('uses the window truncation flag rather than inferring it from the total', async () => {
    const fake = (window: {
      calls: [];
      total: number;
      truncated: boolean;
    }) =>
      ({
        window: async () => window,
        markersByIds: async () => new Map(),
        searchMarkerIds: async () => ({ ids: [], truncated: false }),
      }) as unknown as GenomicStore;

    const exact = await runQuery(
      fake({ calls: [], total: MAX_COLLECT + 1, truncated: false }),
      EMPTY_FILTER,
    );
    expect(exact.truncated).toBe(false);

    const cut = await runQuery(
      fake({ calls: [], total: 1, truncated: true }),
      EMPTY_FILTER,
    );
    expect(cut.truncated).toBe(true);
  });
});

describe('marker id ordering', () => {
  it('sorts numerically, not as raw strings', async () => {
    const store = new MemoryGenomicStore('family-a');
    await store.replace(applied([marker('rs2', 'A', 'G'), marker('rs10', 'A', 'G')]), {
      name: 'a.csv',
      sampleMap: {},
    });
    const page = await runQuery(store, EMPTY_FILTER, { sortKey: 'markerId' });
    expect(page.rows.map((row) => row.call.markerId)).toEqual(['rs2', 'rs10']);
  });
});

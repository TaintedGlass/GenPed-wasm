/**
 * Stored marker and call keys are injective.
 *
 * Joining variable-length ids with `::` let two different rows build the same
 * primary key, so one silently overwrote the other in IndexedDB and a library
 * attach dropped a person's call. These tests use separator text inside ids
 * to pin the length-prefixed key format.
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { EMPTY_FILTER } from './filters';
import type { AppliedImport } from './import';
import {
  IndexedDbGenomicStore,
  MemoryDatabase,
  MemoryGenomicStore,
  buildLibraryDataset,
  runQuery,
} from './store';
import type { GenotypeCall, Marker } from '../types/genomics';

function marker(id: string, gene: string): Marker {
  return {
    id,
    rsid: id,
    chromosome: '1',
    position: 100,
    ref: 'A',
    alt: 'G',
    gene,
    assembly: null,
  };
}

function call(markerId: string, individualId: string): GenotypeCall {
  return {
    id: `${markerId.length}:${markerId}:${individualId}`,
    scope: '',
    markerId,
    individualId,
    genotype: 'AA',
    status: 'Called',
    phased: false,
    quality: 40,
    chromosome: '1',
    position: 100,
    gene: null,
  };
}

function applied(entries: { marker: Marker; person: string }[]): AppliedImport {
  const markers = [...new Map(entries.map(({ marker }) => [marker.id, marker])).values()];
  const calls = entries.map(({ marker, person }) => call(marker.id, person));
  return {
    markers,
    calls,
    warnings: [],
    individuals: [...new Set(entries.map(({ person }) => person))],
    chromosomeCounts: [{ chromosome: '1', count: markers.length }],
    genes: [],
    assembly: null,
    format: 'wide',
    stats: {} as AppliedImport['stats'],
  };
}

describe('injective stored keys', () => {
  it('does not let scoped marker keys collide across chart scopes', async () => {
    // Old format: scope 'a' + marker 'b::c' and scope 'a::b' + marker 'c'
    // both built `a::b::c`.
    const a = new IndexedDbGenomicStore('a');
    const b = new IndexedDbGenomicStore('a::b');
    try {
      await a.replace(applied([{ marker: marker('b::c', 'G1'), person: 'n1' }]), {
        name: 'a.csv',
        sampleMap: {},
      });
      await b.replace(applied([{ marker: marker('c', 'G2'), person: 'n1' }]), {
        name: 'b.csv',
        sampleMap: {},
      });
      expect((await a.markersByIds(['b::c'])).get('b::c')).toMatchObject({
        gene: 'G1',
        ref: 'A',
      });
      expect((await b.markersByIds(['c'])).get('c')).toMatchObject({
        gene: 'G2',
        ref: 'A',
      });
    } finally {
      await a.clear();
      await b.clear();
    }
  });

  it('keeps library and chart call keys distinct for separator text', async () => {
    const built = buildLibraryDataset(
      'ds-keys',
      applied([
        { marker: marker('rs1::A', 'G1'), person: 'B' },
        { marker: marker('rs1', 'G2'), person: 'A::B' },
      ]),
      { name: 'keys.csv', sampleMap: {} },
    );
    expect(new Set(built.calls.map((row) => row.id)).size).toBe(2);

    const db = new MemoryDatabase();
    const a = new MemoryGenomicStore('chart-a', db);
    const b = new MemoryGenomicStore('chart-b', db);
    const loaded = await a.replace(
      applied([
        { marker: marker('rs1::A', 'G1'), person: 'B' },
        { marker: marker('rs1', 'G2'), person: 'A::B' },
      ]),
      { name: 'keys.csv', sampleMap: {} },
    );
    await b.attachDataset(loaded.dataset!.id, {});
    const page = await runQuery(b, EMPTY_FILTER, { limit: 50 });
    expect(page.total).toBe(2);
    expect(new Set(page.rows.map((row) => row.call.id)).size).toBe(2);
  });

  it('stores both master calls in IndexedDB so a later attach keeps both', async () => {
    const a = new IndexedDbGenomicStore('vitest-idb-master-keys-a');
    const b = new IndexedDbGenomicStore('vitest-idb-master-keys-b');
    let id: string | null = null;
    try {
      const loaded = await a.replace(
        applied([
          { marker: marker('rs1::A', 'G1'), person: 'B' },
          { marker: marker('rs1', 'G2'), person: 'A::B' },
        ]),
        { name: 'keys.csv', sampleMap: {} },
      );
      id = loaded.dataset!.id;
      await b.attachDataset(id, {});
      const page = await runQuery(b, EMPTY_FILTER, { limit: 50 });
      expect(page.total).toBe(2);
      expect(new Set(page.rows.map((row) => row.call.id)).size).toBe(2);
    } finally {
      if (id) {
        await b.deleteDataset(id, { detach: true });
        await a.clear();
      }
    }
  });
});

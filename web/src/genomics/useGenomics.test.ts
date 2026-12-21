/**
 * The pure parts of the genomics hook.
 *
 * The hook itself needs a React renderer and a browser store, so what can be
 * tested in the node environment is the data shaping it hands to the UI.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  emptySummaries,
  isCurrentScope,
  overlayByIndividual,
  runRefreshMeta,
  summaryFor,
} from './useGenomics';
import type { LoadedGenomics } from './store';
import type { CallRow } from '../types/genomics';

function row(individualId: string, genotype: string | null = 'AG'): CallRow {
  const identity = {
    id: `rs1::${individualId}`,
    scope: 'chart-a',
    markerId: 'rs1',
    individualId,
    quality: 40,
    chromosome: '1',
    position: 100,
    gene: 'G1',
  };
  return {
    marker: null,
    call:
      genotype === null
        ? { ...identity, status: 'NoCall' }
        : { ...identity, status: 'Called', genotype, phased: false },
  };
}

describe('overlayByIndividual', () => {
  it('keeps a person whose id collides with Object.prototype', () => {
    const overlay = overlayByIndividual([row('__proto__'), row('p1', null)]);
    expect(Object.hasOwn(overlay, '__proto__')).toBe(true);
    expect(overlay['__proto__']).toEqual({ genotype: 'AG', status: 'Called' });
    expect(overlay.p1).toEqual({ genotype: null, status: 'NoCall' });
  });
});

describe('empty summaries (F13, FIX-B 7)', () => {
  it('reads no summary for __proto__ before any load, not Object.prototype', () => {
    // A plain {} initial state makes summaries['__proto__'] the prototype
    // itself: individualSummary would hand back a non-null "summary" for a
    // person who was never read.
    const empty = emptySummaries();
    expect(Object.getPrototypeOf(empty)).toBeNull();
    expect(summaryFor(empty, '__proto__')).toBeNull();
    expect(summaryFor(empty, 'constructor')).toBeNull();
    expect(summaryFor(empty, 'toString')).toBeNull();
    expect(summaryFor(empty, 'p1')).toBeNull();
    expect(summaryFor(empty, null)).toBeNull();
  });

  it('still returns a loaded summary, including for a __proto__ person', () => {
    const summary = {
      individualId: '__proto__',
      markers: 1,
      byStatus: { Called: 1 } as never,
      completeness: 1,
      genes: [],
    } as never;
    const loaded: Record<string, never> = Object.create(null);
    loaded['__proto__'] = summary;
    expect(summaryFor(loaded, '__proto__')).toBe(summary);
  });
});

describe('isCurrentScope', () => {
  it('lets a result in only while its chart is still the active one', () => {
    // A read started for the released chart may not write to the new one.
    expect(isCurrentScope('wb-old', 'wb-new')).toBe(false);
    expect(isCurrentScope('wb-same', 'wb-same')).toBe(true);
  });
});

describe('runRefreshMeta', () => {
  const loaded: LoadedGenomics = {
    dataset: null,
    attachment: null,
    summaries: {},
    loadMs: 3,
  };

  it('writes a read whose chart is still the active one', async () => {
    const applyDataset = vi.fn();
    const applyGenotypes = vi.fn();
    await runRefreshMeta({
      scope: 'wb-1',
      currentScope: () => 'wb-1',
      load: async () => loaded,
      genotypes: async () => ['AG'],
      applyDataset,
      applyGenotypes,
      refreshShared: async () => {},
    });
    expect(applyDataset).toHaveBeenCalledWith(loaded);
    expect(applyGenotypes).toHaveBeenCalledWith(['AG']);
  });

  it('drops a late read but still refreshes the shared figures', async () => {
    const applyDataset = vi.fn();
    const applyGenotypes = vi.fn();
    const refreshShared = vi.fn(async () => {});
    await runRefreshMeta({
      scope: 'wb-old',
      // The user switched charts while the store was reading.
      currentScope: () => 'wb-new',
      load: async () => loaded,
      genotypes: async () => ['AG'],
      applyDataset,
      applyGenotypes,
      refreshShared,
    });
    // Chart-scoped state belongs to the chart that asked; it must not land.
    expect(applyDataset).not.toHaveBeenCalled();
    expect(applyGenotypes).not.toHaveBeenCalled();
    // The library and storage figures are shared, so they still refresh.
    expect(refreshShared).toHaveBeenCalledTimes(1);
  });

  it('drops a read superseded by a newer one for the same chart', async () => {
    // The scope alone cannot order two reads of one chart: a slower earlier
    // read (Refresh, then a Remove that completes, then the first read)
    // would land last and resurrect the dataset the user just cleared.
    let latest = true;
    const applyDataset = vi.fn();
    const applyGenotypes = vi.fn();
    const refreshShared = vi.fn(async () => {});
    await runRefreshMeta({
      scope: 'wb-1',
      currentScope: () => 'wb-1',
      latest: () => latest,
      load: async () => {
        // A newer read (or a clear) starts while this one is loading.
        latest = false;
        return loaded;
      },
      genotypes: async () => ['AG'],
      applyDataset,
      applyGenotypes,
      refreshShared,
    });
    expect(applyDataset).not.toHaveBeenCalled();
    expect(applyGenotypes).not.toHaveBeenCalled();
    // The shared figures belong to no chart, so they still refresh.
    expect(refreshShared).toHaveBeenCalledTimes(1);
  });

  it('guards a genotypes read that lands after a scope switch', async () => {
    let current = 'wb-1';
    const applyGenotypes = vi.fn();
    const refreshShared = vi.fn(async () => {});
    await runRefreshMeta({
      scope: 'wb-1',
      currentScope: () => current,
      load: async () => loaded,
      genotypes: async () => {
        current = 'wb-2';
        return ['AG'];
      },
      applyDataset: () => {},
      applyGenotypes,
      refreshShared,
    });
    expect(applyGenotypes).not.toHaveBeenCalled();
    expect(refreshShared).toHaveBeenCalledTimes(1);
  });

  it('still refreshes the shared figures when the read fails', async () => {
    const refreshShared = vi.fn(async () => {});
    await expect(
      runRefreshMeta({
        scope: 'wb-1',
        currentScope: () => 'wb-1',
        load: async () => {
          throw new Error('store unavailable');
        },
        genotypes: async () => [],
        applyDataset: () => {},
        applyGenotypes: () => {},
        refreshShared,
      }),
    ).rejects.toThrow('store unavailable');
    expect(refreshShared).toHaveBeenCalledTimes(1);
  });
});

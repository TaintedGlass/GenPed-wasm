import { describe, expect, it, vi } from 'vitest';
import { at } from '../utils/at';
import {
  GeneCatalogue,
  INHERITANCE_LABEL,
  loadGeneCatalogue,
  loadedGeneCatalogue,
  lookupCuratedMarker,
  significanceLabel,
  type CuratedGene,
} from './catalogue';

const gene = (symbol: string, inheritance: CuratedGene['inheritance']): CuratedGene => ({
  gene: symbol,
  inheritance,
  diseases: [
    {
      omim: '219700',
      cui: 'C0010674',
      name: 'Cystic fibrosis',
      inheritance: ['AutosomalRecessive'],
    },
  ],
  markers: ['rs113993960'],
});

const catalogue = new GeneCatalogue({
  schema: 1,
  generated: '2026-12-12',
  sources: ['test'],
  genes: [
    gene('CFTR', ['AutosomalRecessive']),
    gene('F8', ['XLinkedRecessive']),
    gene('HBB', ['AutosomalDominant', 'AutosomalRecessive']),
  ],
});

describe('GeneCatalogue', () => {
  it('looks a gene up by symbol', () => {
    expect(catalogue.gene('CFTR')?.inheritance).toEqual(['AutosomalRecessive']);
    expect(catalogue.gene('NOSUCH')).toBeNull();
  });

  it('lists only the genes a dataset actually names', () => {
    const found = catalogue.genesInUse(['HBB', 'NOTAGENE', 'CFTR']);
    expect(found.map((entry) => entry.gene)).toEqual(['CFTR', 'HBB']);
  });

  it('finds the genes behind one mode of inheritance', () => {
    const recessive = catalogue.genesForMode('AutosomalRecessive');
    expect(recessive.map((entry) => entry.gene).sort()).toEqual(['CFTR', 'HBB']);
    expect(catalogue.genesForMode('YLinked')).toEqual([]);
  });

  it('reports every mode the catalogue uses', () => {
    expect(catalogue.modesInUse().sort()).toEqual([
      'AutosomalDominant',
      'AutosomalRecessive',
      'XLinkedRecessive',
    ]);
  });
});

describe('labels', () => {
  it('writes each mode the way the rest of the app writes it', () => {
    expect(INHERITANCE_LABEL.AutosomalRecessive).toBe('Autosomal recessive');
    expect(INHERITANCE_LABEL.XLinkedDominant).toBe('X-linked dominant');
  });

  it('spells a significance out rather than echoing the raw value', () => {
    expect(significanceLabel('Pathogenic/Likely pathogenic')).toBe('Pathogenic / likely pathogenic');
    expect(significanceLabel('Uncertain significance')).toBe('Uncertain significance');
    // An unknown value is shown as it stands, not silently dropped.
    expect(significanceLabel('Conflicting')).toBe('Conflicting');
  });
});

describe('marker shard retry', () => {
  it('retries the marker shard after a failed chunk load', async () => {
    // Smallest keys live in shard 00, so rs661 is guaranteed to be in it.
    vi.resetModules();
    let fail = true;
    vi.doMock('./curated-markers/00.json', () => {
      if (fail) throw new Error('chunk failed');
      return { default: { schema: 1, generated: '', markers: {} } };
    });
    const fresh = await import('./catalogue');
    expect(await fresh.lookupCuratedMarker('rs661')).toEqual({ ok: false, marker: null });
    fail = false;
    expect(await fresh.lookupCuratedMarker('rs661')).toEqual({ ok: true, marker: null });
    vi.doUnmock('./curated-markers/00.json');
  });
});

describe('the shipped catalogue', () => {
  it('loads the gene half once and keeps it', async () => {
    expect(loadedGeneCatalogue()).toBeNull();
    const loaded = await loadGeneCatalogue();
    expect(loaded.listGenes().length).toBeGreaterThan(0);
    expect(loaded.sources.length).toBeGreaterThan(0);
    expect(loaded.generated).toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(loadedGeneCatalogue()).toBe(loaded);
    expect(await loadGeneCatalogue()).toBe(loaded);
  });

  it('drops ClinVar rsID sentinels from a gene', () => {
    const withSentinels = new GeneCatalogue({
      schema: 1,
      generated: '',
      sources: [],
      genes: [{ ...gene('X', []), markers: ['-1', '0', '', 'rs12', '12'] }],
    });
    expect(withSentinels.gene('X')?.markers).toEqual(['12']);
  });

  it('reads a marker by either spelling from its range shard', async () => {
    const shard = (await import('./curated-markers/00.json')).default as unknown as {
      markers: Record<string, unknown>;
    };
    const key = at(Object.keys(shard.markers), 0);
    const bare = await lookupCuratedMarker(key);
    expect(bare.ok).toBe(true);
    expect(bare.marker?.rs).toBe(key);
    // The shards key markers by bare number; the app talks in rsIDs.
    const prefixed = await lookupCuratedMarker(`rs${key}`);
    expect(prefixed).toEqual(bare);
    // A second lookup reuses the cached shard (same marker object).
    expect((await lookupCuratedMarker(`rs${key}`)).marker).toBe(bare.marker);
    expect(await lookupCuratedMarker('rs-not-there')).toEqual({ ok: true, marker: null });
    expect(await lookupCuratedMarker('rs99999999999999')).toEqual({ ok: true, marker: null });
  });
});

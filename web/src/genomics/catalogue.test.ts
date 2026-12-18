import { describe, expect, it, vi } from 'vitest';
import {
  GeneCatalogue,
  INHERITANCE_LABEL,
  curatedMarker,
  loadGeneCatalogue,
  loadMarkerCatalogue,
  loadedGeneCatalogue,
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

describe('marker chunk retry', () => {
  it('retries the marker file after a failed chunk load', async () => {
    // A fresh module instance: the shared one may already hold the real file.
    vi.resetModules();
    let fail = true;
    vi.doMock('./curated-markers.json', () => {
      if (fail) throw new Error('chunk failed');
      return { default: { schema: 1, generated: '', markers: {} } };
    });
    const fresh = await import('./catalogue');
    expect(await fresh.loadMarkerCatalogue()).toBeNull();
    fail = false;
    expect(await fresh.loadMarkerCatalogue()).not.toBeNull();
    vi.doUnmock('./curated-markers.json');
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

  it('reads a marker by either spelling after the marker file loads', async () => {
    expect(curatedMarker('rs121918547')).toBeNull();
    const file = await loadMarkerCatalogue();
    expect(file).not.toBeNull();
    const key = Object.keys(file!.markers)[0];
    expect(curatedMarker(key)?.rs).toBe(file!.markers[key].rs);
    // The file keys markers by bare number; the app talks in rsIDs.
    expect(curatedMarker(`rs${key}`)).toEqual(file!.markers[key]);
    expect(curatedMarker('rs-not-there')).toBeNull();
    // A second call is the same cached file.
    expect(await loadMarkerCatalogue()).toBe(file);
  });
});

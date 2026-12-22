import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Person } from '../types/genetics';
import type { GenomicsApi } from './useGenomics';
import { loadBundledDemo } from './bundledDemo';

const DEMO_CSV = [
  'Marker,Chr,Pos,Ref,Alt,Gene,Assembly,Sample,Genotype,Quality',
  'rs1,1,100,A,G,GENE,GRCh38,S-01,A|G,60',
  'rs1,1,100,A,G,GENE,GRCh38,S-02,GG,60',
].join('\n');

function person(id: string, label: string): Person {
  return {
    id,
    label,
    sex: 'Unknown',
    affected: null,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('loading the bundled demo', () => {
  it('parses, maps samples to the first people and commits in one call', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, text: async () => DEMO_CSV })),
    );
    let pending: unknown = null;
    let seenMap: Record<string, string> | null = null;
    const api = {
      persons: [person('p1', 'I-1'), person('p2', 'I-2')],
      scope: 'wb-1',
      beginParsedImport: vi.fn((parsed: unknown, fileName: string) => {
        pending = { parsed, fileName };
        return { ok: true, message: 'pending', warnings: [] };
      }),
      commitImport: vi.fn(async (map: Record<string, string>) => {
        expect(pending).not.toBeNull();
        seenMap = map;
        return { ok: true, message: 'Imported 1 marker and 2 calls.', warnings: [] };
      }),
    } as unknown as GenomicsApi;

    const result = await loadBundledDemo(api);
    expect(result.ok).toBe(true);
    expect(result.markerId).toBe('rs1');
    expect(seenMap).toEqual({ 'S-01': 'p1', 'S-02': 'p2' });
    expect(api.beginParsedImport).toHaveBeenCalledTimes(1);
    expect(api.commitImport).toHaveBeenCalledTimes(1);
  });

  it('refuses an empty chart and surfaces a failed fetch or parse', async () => {
    const empty = {
      persons: [],
      scope: 'wb-1',
      beginParsedImport: vi.fn(),
      commitImport: vi.fn(),
    } as unknown as GenomicsApi;
    expect((await loadBundledDemo(empty)).ok).toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 404, text: async () => '' })),
    );
    const api = {
      persons: [person('p1', 'I-1')],
      scope: 'wb-1',
      beginParsedImport: vi.fn(),
      commitImport: vi.fn(),
    } as unknown as GenomicsApi;
    expect((await loadBundledDemo(api)).ok).toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, text: async () => 'not,genomic\n1,2' })),
    );
    expect((await loadBundledDemo(api)).ok).toBe(false);
  });
});

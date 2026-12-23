import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, type Person } from '../types/genetics';
import {
  decodeChartShare,
  encodeChartShare,
  readCasePresetId,
  shareUrlForChart,
  SHARE_HASH_PREFIX,
} from './shareUrl';

function trio(): Person[] {
  return [
    {
      id: 'p1',
      label: 'I-1',
      sex: 'Male',
      affected: false,
      obligate_carrier: false,
      deceased: false,
      mother_id: null,
      father_id: null,
    },
    {
      id: 'p2',
      label: 'I-2',
      sex: 'Female',
      affected: false,
      obligate_carrier: false,
      deceased: false,
      mother_id: null,
      father_id: null,
    },
    {
      id: 'p3',
      label: 'II-1',
      sex: 'Unknown',
      affected: true,
      obligate_carrier: false,
      deceased: false,
      mother_id: 'p2',
      father_id: 'p1',
    },
  ];
}

describe('chart share links', () => {
  it('round-trips a pedigree through the compressed hash payload', async () => {
    const config = { ...DEFAULT_CONFIG, allele_freq_q: 0.002, penetrance: 0.9 };
    const hash = await encodeChartShare(trio(), config, ['p1|p2']);
    expect(hash).not.toBeNull();
    expect(hash?.startsWith(SHARE_HASH_PREFIX)).toBe(true);
    const decoded = await decodeChartShare(hash ?? '');
    expect(decoded).not.toBeNull();
    expect(decoded?.persons.map((person) => person.id)).toEqual(['p1', 'p2', 'p3']);
    expect(decoded?.config.allele_freq_q).toBe(0.002);
    expect(decoded?.config.penetrance).toBe(0.9);
    expect(decoded?.couples).toEqual([['p1', 'p2']]);
  });

  it('refuses corrupt, oversized or non-share hashes', async () => {
    expect(await decodeChartShare('#v1=not-base64!')).toBeNull();
    expect(await decodeChartShare('#v1=AAAA')).toBeNull();
    expect(await decodeChartShare('#nope')).toBeNull();
    expect(await decodeChartShare(`${SHARE_HASH_PREFIX}${'A'.repeat(9000)}`)).toBeNull();
  });

  it('returns null when a chart exceeds the share size cap', async () => {
    const huge = Array.from({ length: 400 }, (_, index) => ({
      id: `person-${index}`,
      label: `A very long label for person ${index}`,
      sex: 'Unknown' as const,
      affected: null,
      obligate_carrier: false,
      deceased: false,
      mother_id: null,
      father_id: null,
    }));
    expect(await encodeChartShare(huge, DEFAULT_CONFIG)).toBeNull();
  });

  it('stops pulling decompressed chunks as soon as the text cap is exceeded', async () => {
    const chunk = new TextEncoder().encode(' '.repeat(100_000));
    let reads = 0;
    let cancellations = 0;
    class FakeDecompressionStream {
      readable: ReadableStream<Uint8Array>;
      writable: WritableStream<Uint8Array>;
      constructor() {
        this.readable = new ReadableStream<Uint8Array>({
          pull: (controller) => {
            reads += 1;
            if (reads > 8) {
              controller.close();
              return;
            }
            controller.enqueue(chunk);
          },
          cancel: () => {
            cancellations += 1;
          },
        });
        this.writable = new WritableStream<Uint8Array>();
      }
    }
    vi.stubGlobal('DecompressionStream', FakeDecompressionStream);
    try {
      expect(await decodeChartShare('#v1=AAAA')).toBeNull();
      // Two chunks fit, the third crosses the cap. Piping may prefetch, but
      // the reader must cancel rather than consume the whole eight-chunk body.
      expect(cancellations).toBe(1);
      expect(reads).toBeGreaterThan(2);
      expect(reads).toBeLessThan(9);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('builds a full URL and strips query/hash state from the base', async () => {
    const url = await shareUrlForChart(
      'https://example.test/genped-wasm/?case=xld#old',
      trio(),
      DEFAULT_CONFIG,
    );
    expect(url).toMatch(/^https:\/\/example\.test\/genped-wasm\/#v1=/);
    expect(url).not.toContain('case=xld');
  });

  it('reads only a non-empty ?case param', () => {
    expect(readCasePresetId('?case=starter')).toBe('starter');
    expect(readCasePresetId('?case=%20')).toBeNull();
    expect(readCasePresetId('?other=1')).toBeNull();
  });
});

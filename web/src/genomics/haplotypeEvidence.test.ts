/**
 * Haplotype groups: a burden summary per person, and every reason a person or
 * the group was not read.
 *
 * The numbers are hand-computed from the definition, not copied from the
 * implementation: w(h) is the fraction of readable markers on haplotype h that
 * carry the declared disease allele, and the vector is the two-haplotype
 * k-subset sum.
 */
import { at, entry } from '../utils/at';
import { describe, expect, it } from 'vitest';
import type { CallRow, CallStatus, GenotypeCall, Marker } from '../types/genomics';
import type { EvidenceDraft } from './evidenceWorkflow';
import {
  buildHaplotypeGroup,
  expectedDiseaseCopies,
  vectorSum,
} from './haplotypeEvidence';

function marker(id: string, position: number, chromosome = '1'): Marker {
  return {
    id,
    rsid: id,
    chromosome,
    position,
    ref: 'A',
    alt: 'G',
    gene: null,
    assembly: 'GRCh38',
  };
}

const M1 = marker('rs1', 100);
const M2 = marker('rs2', 200);
const M3 = marker('rs3', 300);

function call(
  markerRecord: Marker,
  individualId: string,
  genotype: string,
  options: { phased?: boolean; status?: CallStatus; quality?: number | null } = {},
): CallRow {
  const entry: GenotypeCall = {
    id: `${individualId}-${markerRecord.id}`,
    scope: 'chart-a',
    individualId,
    markerId: markerRecord.id,
    chromosome: markerRecord.chromosome,
    position: markerRecord.position,
    gene: null,
    status: options.status ?? 'Called',
    genotype,
    phased: options.phased ?? true,
    quality: options.quality ?? null,
  };
  return { call: entry, marker: markerRecord };
}

function rows(entries: CallRow[]): Map<string, CallRow[]> {
  const byMarker = new Map<string, CallRow[]>();
  for (const row of entries) {
    const list = byMarker.get(row.call.markerId) ?? [];
    list.push(row);
    byMarker.set(row.call.markerId, list);
  }
  return byMarker;
}

function draft(markerId: string, diseaseAllele: 'REF' | 'ALT' = 'ALT', minQuality?: number): EvidenceDraft {
  return { markerId, diseaseAllele, errorRate: 0.001, minQuality: minQuality ?? 0 };
}

const THREE = [M1, M2, M3];

describe('buildHaplotypeGroup', () => {
  it('reads the two stored haplotypes and sums to one per person', () => {
    const result = buildHaplotypeGroup({
      markers: THREE,
      rowsByMarker: rows([
        call(M1, 'P', 'AG'),
        call(M2, 'P', 'AG'),
        call(M3, 'P', 'AA'),
      ]),
      drafts: [draft('rs1'), draft('rs2'), draft('rs3')],
    });
    expect(result.viable).toBe(true);
    expect(result.persons).toEqual(['P']);
    // w = [0/3, 2/3]: l = [(1)(1/3), (2/3)(1), 0] = [1/3, 2/3, 0].
    expect(at(entry(result.likelihoods, 'P'), 0)).toBeCloseTo(1 / 3, 12);
    expect(at(entry(result.likelihoods, 'P'), 1)).toBeCloseTo(2 / 3, 12);
    expect(at(entry(result.likelihoods, 'P'), 2)).toBeCloseTo(0, 12);
    expect(vectorSum(entry(result.likelihoods, 'P'))).toBeCloseTo(1, 12);
    expect(expectedDiseaseCopies(entry(result.likelihoods, 'P'))).toBeCloseTo(2 / 3, 12);
    expect(result.markers).toEqual(['rs1', 'rs2', 'rs3']);
  });

  it('puts both disease alleles on one haplotype when a call is homozygous', () => {
    const result = buildHaplotypeGroup({
      markers: [M1, M2],
      rowsByMarker: rows([call(M1, 'P', 'GG'), call(M2, 'P', 'AG')]),
      drafts: [draft('rs1'), draft('rs2')],
    });
    // w = [1/2, 1]: [0, 1/2, 1/2].
    expect(at(entry(result.likelihoods, 'P'), 0)).toBeCloseTo(0, 12);
    expect(at(entry(result.likelihoods, 'P'), 1)).toBeCloseTo(0.5, 12);
    expect(at(entry(result.likelihoods, 'P'), 2)).toBeCloseTo(0.5, 12);
  });

  it('sorts the group by position, not by declaration order', () => {
    const result = buildHaplotypeGroup({
      markers: [M3, M1, M2],
      rowsByMarker: rows([call(M1, 'P', 'AG'), call(M2, 'P', 'AA'), call(M3, 'P', 'AA')]),
      drafts: [draft('rs3'), draft('rs1'), draft('rs2')],
    });
    expect(result.markers).toEqual(['rs1', 'rs2', 'rs3']);
    expect(result.viable).toBe(true);
  });

  it('skips an unphased person and says so', () => {
    const result = buildHaplotypeGroup({
      markers: [M1, M2],
      rowsByMarker: rows([
        call(M1, 'P', 'AG'),
        call(M2, 'P', 'AG', { phased: false }),
        call(M1, 'Q', 'AG'),
        call(M2, 'Q', 'AG'),
      ]),
      drafts: [draft('rs1'), draft('rs2')],
    });
    expect(result.persons).toEqual(['Q']);
    expect(result.warnings.join(' ')).toContain('unphased');
    expect(result.likelihoods.P).toBeUndefined();
  });

  it('does not need phase for a homozygous call', () => {
    const result = buildHaplotypeGroup({
      markers: [M1, M2],
      rowsByMarker: rows([
        call(M1, 'P', 'GG', { phased: false }),
        call(M2, 'P', 'AG'),
      ]),
      drafts: [draft('rs1'), draft('rs2')],
    });
    // w = [1/2, 1]: the homozygous call reads the same either way.
    expect(result.persons).toEqual(['P']);
    expect(at(entry(result.likelihoods, 'P'), 1)).toBeCloseTo(0.5, 12);
    expect(at(entry(result.likelihoods, 'P'), 2)).toBeCloseTo(0.5, 12);
    expect(result.warnings.join(' ')).not.toContain('unphased');
  });

  it('skips an unphased NoCall row instead of dropping the person', () => {
    const result = buildHaplotypeGroup({
      markers: [M1, M2],
      rowsByMarker: rows([
        call(M1, 'P', 'AG'),
        call(M2, 'P', '', { phased: false, status: 'NoCall' }),
      ]),
      drafts: [draft('rs1'), draft('rs2')],
    });
    // One missing genotype is not a phase violation: rs1 still reads.
    expect(result.persons).toEqual(['P']);
    expect(result.warnings.join(' ')).toContain('NoCall');
    expect(result.warnings.join(' ')).not.toContain('unphased');
  });

  it('refuses a group whose markers are on different chromosomes', () => {
    const elsewhere = marker('rs2', 200, '2');
    const result = buildHaplotypeGroup({
      markers: [M1, elsewhere],
      rowsByMarker: rows([call(M1, 'P', 'AG'), call(elsewhere, 'P', 'AG')]),
      drafts: [draft('rs1'), draft('rs2')],
    });
    expect(result.viable).toBe(false);
    expect(result.markers).toEqual([]);
    expect(result.warnings.join(' ')).toContain('different chromosomes');
  });

  it('needs at least two declared markers', () => {
    const result = buildHaplotypeGroup({
      markers: [M1],
      rowsByMarker: rows([call(M1, 'P', 'AG')]),
      drafts: [draft('rs1')],
    });
    expect(result.viable).toBe(false);
    expect(result.warnings.join(' ')).toContain('at least two declared markers');
  });

  it('drops an unreadable allele from the burden denominator and names it', () => {
    const result = buildHaplotypeGroup({
      markers: [M1, M2],
      rowsByMarker: rows([
        // C is neither REF (A) nor ALT (G) at rs1.
        call(M1, 'P', 'AC'),
        call(M2, 'P', 'AG'),
      ]),
      drafts: [draft('rs1'), draft('rs2')],
    });
    // Only rs2 is readable: w = [0, 1] → [0, 1, 0].
    expect(result.persons).toEqual(['P']);
    expect(entry(result.likelihoods, 'P')).toEqual([0, 1, 0]);
    expect(result.warnings.join(' ')).toContain('does not match A/G');
  });

  it('honours the quality floor like the dosage reader', () => {
    const result = buildHaplotypeGroup({
      markers: [M1, M2],
      rowsByMarker: rows([
        call(M1, 'P', 'AG', { quality: 20 }),
        call(M2, 'P', 'AG', { quality: 60 }),
      ]),
      drafts: [draft('rs1', 'ALT', 30), draft('rs2')],
    });
    expect(result.persons).toEqual(['P']);
    expect(result.warnings.join(' ')).toContain('below the quality floor');
    // One readable marker (rs2): w = [0, 1].
    expect(entry(result.likelihoods, 'P')).toEqual([0, 1, 0]);
  });

  it('does not invent a vector for someone with no readable call', () => {
    const result = buildHaplotypeGroup({
      markers: [M1, M2],
      rowsByMarker: rows([
        call(M1, 'P', 'AC'),
        call(M2, 'P', 'AC'),
      ]),
      drafts: [draft('rs1'), draft('rs2')],
    });
    expect(result.viable).toBe(false);
    expect(result.persons).toEqual([]);
    expect(result.warnings.join(' ')).toContain('no readable phased marker');
  });

  it('states that cross-marker phase orientation is not stored', () => {
    const result = buildHaplotypeGroup({
      markers: [M1, M2],
      rowsByMarker: rows([call(M1, 'P', 'AG'), call(M2, 'P', 'AG')]),
      drafts: [draft('rs1'), draft('rs2')],
    });
    expect(result.warnings[0]).toContain('not a linkage or recombination model');
  });

  it('keeps the first call per person and marker, like the old per-marker filter', () => {
    // The reader indexes each marker's rows once by person. A duplicate call
    // must not be read twice or override the first, and unrelated later rows
    // must leave the answer byte-identical: both are what the old
    // filter-then-[0] lookup did.
    const base = [
      call(M1, 'p1', 'A/G'),
      call(M2, 'p1', 'G/G'),
      call(M3, 'p1', 'A/G'),
      call(M1, 'p2', 'G/G'),
      call(M2, 'p2', 'A/G'),
      call(M3, 'p2', 'A/G'),
    ];
    const drafts = THREE.map((entry) => draft(entry.id));
    const withDuplicates = [
      ...base,
      call(M1, 'p1', 'G/G'),
      ...Array.from({ length: 300 }, (_, index) =>
        call(at(THREE, index % 3), index % 2 ? 'p1' : 'p2', 'G/G'),
      ),
    ];
    const plain = buildHaplotypeGroup({ markers: THREE, rowsByMarker: rows(base), drafts });
    const noisy = buildHaplotypeGroup({
      markers: THREE,
      rowsByMarker: rows(withDuplicates),
      drafts,
    });
    expect(noisy).toEqual(plain);
    // p1's rs1 call is A/G, not the later G/G: w = [1/3, 1].
    expect(at(entry(plain.likelihoods, 'p1'), 0)).toBeCloseTo(0);
    expect(at(entry(plain.likelihoods, 'p1'), 1)).toBeCloseTo(2 / 3);
    expect(at(entry(plain.likelihoods, 'p1'), 2)).toBeCloseTo(1 / 3);
    // p2: the same w, from the same three calls.
    expect(at(entry(plain.likelihoods, 'p2'), 0)).toBeCloseTo(0);
    expect(at(entry(plain.likelihoods, 'p2'), 1)).toBeCloseTo(2 / 3);
    expect(at(entry(plain.likelihoods, 'p2'), 2)).toBeCloseTo(1 / 3);
  });

  it('keeps a person id that collides with Object.prototype', () => {
    const result = buildHaplotypeGroup({
      markers: [M1, M2],
      rowsByMarker: rows([
        call(M1, '__proto__', 'AG'),
        call(M2, '__proto__', 'AG'),
      ]),
      drafts: [draft('rs1'), draft('rs2')],
    });
    expect(Object.hasOwn(result.likelihoods, '__proto__')).toBe(true);
    expect(result.likelihoods['__proto__']).toHaveLength(3);
  });
});

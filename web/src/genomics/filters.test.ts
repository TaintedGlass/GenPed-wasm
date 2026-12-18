import { describe, expect, it } from 'vitest';
import type { CallRow, GenotypeCall, Marker } from '../types/genomics';
import {
  EMPTY_FILTER,
  completeness,
  filterIsActive,
  filterPath,
  formatGenotype,
  genotypeDistribution,
  matchesCall,
  normaliseChromosome,
  sortRows,
  statusCounts,
  type GenomicFilter,
} from './filters';

function marker(overrides: Partial<Marker> = {}): Marker {
  return {
    id: 'rs1',
    rsid: 'rs1',
    chromosome: '17',
    position: 43044295,
    ref: 'A',
    alt: 'G',
    gene: 'BRCA1',
    assembly: 'GRCh38',
    ...overrides,
  };
}

function call(overrides: Partial<GenotypeCall> = {}): GenotypeCall {
  const markerId = overrides.markerId ?? 'rs1';
  const individualId = overrides.individualId ?? 'p1';
  return {
    id: `chart-a::${markerId}::${individualId}`,
    scope: 'chart-a',
    markerId,
    individualId,
    genotype: 'AG',
    status: 'Called',
    phased: false,
    quality: 50,
    chromosome: '17',
    position: 43044295,
    gene: 'BRCA1',
    ...overrides,
  };
}

function row(overrides: Partial<GenotypeCall> = {}, markerOverrides: Partial<Marker> = {}): CallRow {
  const c = call(overrides);
  return { call: c, marker: marker({ id: c.markerId, ...markerOverrides }) };
}

function filter(patch: Partial<GenomicFilter>): GenomicFilter {
  return { ...EMPTY_FILTER, ...patch };
}

describe('matchesCall', () => {
  it('passes the empty filter', () => {
    expect(matchesCall(call(), null, EMPTY_FILTER)).toBe(true);
  });

  it('scopes to one individual', () => {
    expect(matchesCall(call({ individualId: 'p1' }), null, filter({ individualId: 'p2' }))).toBe(false);
  });

  it('filters by chromosome, gene and position window', () => {
    expect(matchesCall(call(), null, filter({ chromosome: '13' }))).toBe(false);
    expect(matchesCall(call(), null, filter({ chromosome: '17' }))).toBe(true);
    expect(matchesCall(call(), null, filter({ gene: 'BRCA2' }))).toBe(false);
    expect(matchesCall(call(), null, filter({ positionFrom: 43044296 }))).toBe(false);
    expect(matchesCall(call(), null, filter({ positionFrom: 43044200, positionTo: 43044300 }))).toBe(true);
  });

  it('falls back to the marker chromosome when the call carries none', () => {
    const bare = call({ chromosome: '' });
    expect(matchesCall(bare, marker({ chromosome: '17' }), filter({ chromosome: '17' }))).toBe(true);
    expect(matchesCall(bare, marker({ chromosome: '13' }), filter({ chromosome: '17' }))).toBe(false);
    // Neither carries a chromosome: the row cannot be proven to match.
    expect(matchesCall(bare, null, filter({ chromosome: '17' }))).toBe(false);
  });

  it('consults the marker gene when the call carries none', () => {
    expect(matchesCall(call({ gene: null }), marker({ gene: 'BRCA1' }), filter({ gene: 'BRCA1' }))).toBe(true);
    expect(matchesCall(call({ gene: null }), marker({ gene: 'BRCA2' }), filter({ gene: 'BRCA1' }))).toBe(false);
  });

  it('never matches an unannotated marker to a named gene', () => {
    expect(matchesCall(call({ gene: null }), null, filter({ gene: 'BRCA1' }))).toBe(false);
    // An empty gene is not a filter at all, so everything passes.
    expect(matchesCall(call({ gene: null }), null, filter({ gene: '' }))).toBe(true);
  });

  it('separates the non-called states', () => {
    for (const status of ['NoCall', 'NotTested', 'Missing', 'LowQuality'] as const) {
      expect(matchesCall(call({ status }), null, filter({ status }))).toBe(true);
      expect(matchesCall(call({ status }), null, filter({ status: 'Called' }))).toBe(false);
    }
  });

  it('matches a genotype written either way round', () => {
    expect(matchesCall(call({ genotype: 'AG' }), null, filter({ genotype: 'G/A' }))).toBe(true);
    expect(matchesCall(call({ genotype: 'AG' }), null, filter({ genotype: 'GG' }))).toBe(false);
    expect(matchesCall(call({ genotype: null }), null, filter({ genotype: 'AG' }))).toBe(false);
  });

  it('does not merge two indel genotypes that spell the same text', () => {
    // `A/AT` and `AA/T` both joined to `AAT` before: one filter matched both.
    expect(matchesCall(call({ genotype: 'A/AT' }), null, filter({ genotype: 'AA/T' }))).toBe(false);
    expect(matchesCall(call({ genotype: 'A/AT' }), null, filter({ genotype: 'A/AT' }))).toBe(true);
  });

  it('honours the marker ids a search resolved to', () => {
    expect(matchesCall(call(), null, filter({ markerIds: ['rs9'] }))).toBe(false);
    expect(matchesCall(call(), null, filter({ markerIds: ['rs1'] }))).toBe(true);
  });
});

describe('filter helpers', () => {
  it('knows when a filter is doing something', () => {
    expect(filterIsActive(EMPTY_FILTER)).toBe(false);
    expect(filterIsActive(filter({ search: '  ' }))).toBe(false);
    expect(filterIsActive(filter({ status: 'Any' }))).toBe(false);
    expect(filterIsActive(filter({ chromosome: 'X' }))).toBe(true);
    // A person-scoped filter is a filter: the panel sets individualId on every open.
    expect(filterIsActive(filter({ individualId: 'p1' }))).toBe(true);
  });

  it('builds the breadcrumb path', () => {
    expect(filterPath(EMPTY_FILTER)).toEqual(['Genome']);
    expect(filterPath(filter({ chromosome: '17', gene: 'BRCA1' }))).toEqual([
      'Genome',
      'Chr 17',
      'BRCA1',
    ]);
    expect(
      filterPath(filter({ chromosome: '17', positionFrom: 100, positionTo: 200, gene: 'BRCA1' })),
    ).toEqual(['Genome', 'Chr 17', '100–200', 'BRCA1']);
  });

  it('normalises chromosomes without guessing', () => {
    expect(normaliseChromosome('chr17')).toBe('17');
    expect(normaliseChromosome('chrM')).toBe('MT');
    expect(normaliseChromosome('m')).toBe('MT');
    expect(normaliseChromosome(' x ')).toBe('X');
    expect(normaliseChromosome('GL000191.1')).toBe('GL000191.1');
  });

  it('separates genotype alleles for display, keeping indels whole', () => {
    expect(formatGenotype('AG')).toBe('A/G');
    expect(formatGenotype('A/AT')).toBe('A/AT');
    expect(formatGenotype('AT/AT')).toBe('AT/AT');
    expect(formatGenotype('')).toBe('');
  });
});

describe('aggregation', () => {
  const rows = [
    row({ individualId: 'p1', genotype: 'AG' }),
    row({ individualId: 'p2', genotype: 'A/G' }),
    row({ individualId: 'p3', genotype: 'AA' }),
    row({ individualId: 'p4', genotype: null, status: 'NoCall' }),
  ];

  it('counts calls by genotype and ignores non-calls', () => {
    const slices = genotypeDistribution(rows);
    expect(slices.map((slice) => [slice.label, slice.count])).toEqual([
      ['A/G', 2],
      ['A/A', 1],
    ]);
    expect(slices[0].individualIds).toEqual(['p1', 'p2']);
  });

  it('labels an indel call without splitting its allele', () => {
    const slices = genotypeDistribution([row({ individualId: 'p5', genotype: 'A/AT' })]);
    expect(slices.map((slice) => [slice.label, slice.count])).toEqual([['A/AT', 1]]);
  });

  it('keeps indel genotypes that used to share one key apart', () => {
    const slices = genotypeDistribution([
      row({ individualId: 'p1', genotype: 'A/AT' }),
      row({ individualId: 'p2', genotype: 'AA/T' }),
    ]);
    expect(slices.map((slice) => [slice.label, slice.count])).toEqual([
      ['A/AT', 1],
      ['AA/T', 1],
    ]);
  });

  it('counts every status separately', () => {
    expect(statusCounts(rows)).toEqual({
      Called: 3,
      LowQuality: 0,
      NoCall: 1,
      NotTested: 0,
      Missing: 0,
    });
  });

  it('reports completeness against recorded cells, and null when there are none', () => {
    expect(completeness(rows)).toBe(0.75);
    expect(completeness([])).toBeNull();
  });
});

describe('sortRows', () => {
  const rows = [
    row({ markerId: 'rs3', position: 300, gene: 'CFTR', status: 'Missing', quality: null }),
    row({ markerId: 'rs1', position: 100, gene: 'BRCA1', status: 'Called', quality: 99 }),
    row({ markerId: 'rs2', position: 200, gene: null, status: 'LowQuality', quality: 5 }),
  ];

  it('sorts by position both ways', () => {
    expect(sortRows(rows, 'position', 'asc').map((r) => r.call.position)).toEqual([100, 200, 300]);
    expect(sortRows(rows, 'position', 'desc').map((r) => r.call.position)).toEqual([300, 200, 100]);
  });

  it('sorts unannotated genes last ascending', () => {
    expect(sortRows(rows, 'gene', 'asc').map((r) => r.call.gene)).toEqual(['BRCA1', 'CFTR', null]);
  });

  it('never mutates the input', () => {
    const before = rows.map((r) => r.call.markerId);
    sortRows(rows, 'markerId', 'asc');
    expect(rows.map((r) => r.call.markerId)).toEqual(before);
  });
});

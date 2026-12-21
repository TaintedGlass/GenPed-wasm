import { at } from '../utils/at';
import { describe, expect, it } from 'vitest';
import type {
  CallRow,
  CallStatus,
  GenotypeCall,
  Marker,
  ObservedGenotypeCall,
  UnobservedGenotypeCall,
} from '../types/genomics';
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

const identity = (markerId: string, individualId: string) => ({
  id: `chart-a::${markerId}::${individualId}`,
  scope: 'chart-a',
  markerId,
  individualId,
  quality: 50,
  chromosome: '17',
  position: 43044295,
  gene: 'BRCA1',
});

function observed(overrides: Partial<ObservedGenotypeCall> = {}): GenotypeCall {
  const markerId = overrides.markerId ?? 'rs1';
  const individualId = overrides.individualId ?? 'p1';
  return {
    ...identity(markerId, individualId),
    status: 'Called',
    genotype: 'AG',
    phased: false,
    ...overrides,
  };
}

function unobserved(overrides: Partial<UnobservedGenotypeCall> = {}): GenotypeCall {
  const markerId = overrides.markerId ?? 'rs1';
  const individualId = overrides.individualId ?? 'p1';
  return { ...identity(markerId, individualId), status: 'NoCall', ...overrides };
}

/** A call in whichever branch `status` selects. */
function callWithStatus(status: CallStatus): GenotypeCall {
  return status === 'Called' || status === 'LowQuality'
    ? observed({ status })
    : unobserved({ status });
}

function row(call: GenotypeCall = observed(), markerOverrides: Partial<Marker> = {}): CallRow {
  return { call, marker: marker({ id: call.markerId, ...markerOverrides }) };
}

function filter(patch: Partial<GenomicFilter>): GenomicFilter {
  return { ...EMPTY_FILTER, ...patch };
}

describe('matchesCall', () => {
  it('passes the empty filter', () => {
    expect(matchesCall(observed(), null, EMPTY_FILTER)).toBe(true);
  });

  it('scopes to one individual', () => {
    expect(matchesCall(observed({ individualId: 'p1' }), null, filter({ individualId: 'p2' }))).toBe(false);
  });

  it('filters by chromosome, gene and position window', () => {
    expect(matchesCall(observed(), null, filter({ chromosome: '13' }))).toBe(false);
    expect(matchesCall(observed(), null, filter({ chromosome: '17' }))).toBe(true);
    expect(matchesCall(observed(), null, filter({ gene: 'BRCA2' }))).toBe(false);
    expect(matchesCall(observed(), null, filter({ positionFrom: 43044296 }))).toBe(false);
    expect(matchesCall(observed(), null, filter({ positionFrom: 43044200, positionTo: 43044300 }))).toBe(true);
  });

  it('falls back to the marker chromosome when the call carries none', () => {
    const bare = observed({ chromosome: '' });
    expect(matchesCall(bare, marker({ chromosome: '17' }), filter({ chromosome: '17' }))).toBe(true);
    expect(matchesCall(bare, marker({ chromosome: '13' }), filter({ chromosome: '17' }))).toBe(false);
    // Neither carries a chromosome: the row cannot be proven to match.
    expect(matchesCall(bare, null, filter({ chromosome: '17' }))).toBe(false);
  });

  it('consults the marker gene when the call carries none', () => {
    expect(matchesCall(observed({ gene: null }), marker({ gene: 'BRCA1' }), filter({ gene: 'BRCA1' }))).toBe(true);
    expect(matchesCall(observed({ gene: null }), marker({ gene: 'BRCA2' }), filter({ gene: 'BRCA1' }))).toBe(false);
  });

  it('never matches an unannotated marker to a named gene', () => {
    expect(matchesCall(observed({ gene: null }), null, filter({ gene: 'BRCA1' }))).toBe(false);
    // An empty gene is not a filter at all, so everything passes.
    expect(matchesCall(observed({ gene: null }), null, filter({ gene: '' }))).toBe(true);
  });

  it('separates the non-called states', () => {
    for (const status of ['NoCall', 'NotTested', 'Missing', 'LowQuality'] as const) {
      expect(matchesCall(callWithStatus(status), null, filter({ status }))).toBe(true);
      expect(matchesCall(callWithStatus(status), null, filter({ status: 'Called' }))).toBe(false);
    }
  });

  it('matches a genotype written either way round', () => {
    expect(matchesCall(observed({ genotype: 'AG' }), null, filter({ genotype: 'G/A' }))).toBe(true);
    expect(matchesCall(observed({ genotype: 'AG' }), null, filter({ genotype: 'GG' }))).toBe(false);
    expect(matchesCall(unobserved(), null, filter({ genotype: 'AG' }))).toBe(false);
  });

  it('does not merge two indel genotypes that spell the same text', () => {
    // `A/AT` and `AA/T` both joined to `AAT` before: one filter matched both.
    expect(matchesCall(observed({ genotype: 'A/AT' }), null, filter({ genotype: 'AA/T' }))).toBe(false);
    expect(matchesCall(observed({ genotype: 'A/AT' }), null, filter({ genotype: 'A/AT' }))).toBe(true);
  });

  it('honours the marker ids a search resolved to', () => {
    expect(matchesCall(observed(), null, filter({ markerIds: ['rs9'] }))).toBe(false);
    expect(matchesCall(observed(), null, filter({ markerIds: ['rs1'] }))).toBe(true);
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
    row(observed({ individualId: 'p1' })),
    row(observed({ individualId: 'p2', genotype: 'A/G' })),
    row(observed({ individualId: 'p3', genotype: 'AA' })),
    row(unobserved({ individualId: 'p4' })),
  ];

  it('counts calls by genotype and ignores non-calls', () => {
    const slices = genotypeDistribution(rows);
    expect(slices.map((slice) => [slice.label, slice.count])).toEqual([
      ['A/G', 2],
      ['A/A', 1],
    ]);
    expect(at(slices, 0).individualIds).toEqual(['p1', 'p2']);
  });

  it('labels an indel call without splitting its allele', () => {
    const slices = genotypeDistribution([row(observed({ individualId: 'p5', genotype: 'A/AT' }))]);
    expect(slices.map((slice) => [slice.label, slice.count])).toEqual([['A/AT', 1]]);
  });

  it('keeps indel genotypes that used to share one key apart', () => {
    const slices = genotypeDistribution([
      row(observed({ individualId: 'p1', genotype: 'A/AT' })),
      row(observed({ individualId: 'p2', genotype: 'AA/T' })),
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
    row(unobserved({ markerId: 'rs3', position: 300, gene: 'CFTR', status: 'Missing', quality: null })),
    row(observed({ markerId: 'rs1', position: 100, gene: 'BRCA1', quality: 99 })),
    row(observed({ markerId: 'rs2', position: 200, gene: null, status: 'LowQuality', quality: 5 })),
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

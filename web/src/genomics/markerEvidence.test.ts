/**
 * Calls → dosages, before the solver sees them.
 *
 * The rule under test: only a resolved call on a marker with known alleles
 * contributes evidence, and every call that does not is named in `warnings`
 * rather than folded in as a guess.
 */
import { describe, expect, it } from 'vitest';
import { allelesOf, normaliseErrorRate, normaliseMinQuality, observeDosages } from './markerEvidence';
import type { CallRow, CallStatus, GenotypeCall, Marker } from '../types/genomics';

const MARKER: Marker = {
  id: 'rs334',
  rsid: 'rs334',
  chromosome: '11',
  position: 5227002,
  ref: 'T',
  alt: 'A',
  gene: 'HBB',
  assembly: 'GRCh38',
};

function call(
  individualId: string,
  genotype: string | null,
  status: CallStatus = 'Called',
): CallRow {
  const identity = {
    id: `${individualId}-rs334`,
    scope: 'chart-a',
    individualId,
    markerId: 'rs334',
    chromosome: '11',
    position: 5227002,
    gene: 'HBB',
    quality: null,
  };
  const entry: GenotypeCall =
    status === 'Called' || status === 'LowQuality'
      ? { ...identity, status, genotype: genotype ?? '', phased: false }
      : { ...identity, status };
  return { call: entry, marker: MARKER };
}

const ask = (
  rows: CallRow[],
  diseaseAllele: 'REF' | 'ALT' = 'ALT',
  errorRate = 0,
  minQuality?: number,
) =>
  observeDosages(rows, MARKER, { markerId: 'rs334', diseaseAllele, errorRate, minQuality });

/** A call that carries an assay quality score. */
function scored(individualId: string, genotype: string, quality: number): CallRow {
  const row = call(individualId, genotype);
  row.call = { ...row.call, quality };
  return row;
}

describe('allelesOf: the form the store actually keeps', () => {
  it('reads a bare two-character genotype as two alleles', () => {
    // The importer stores A/G as AG, so this is the normal case, not the odd one.
    expect(allelesOf('AG')).toEqual(['A', 'G']);
    expect(allelesOf('aa')).toEqual(['A', 'A']);
  });

  it('reads a separated genotype the same way', () => {
    expect(allelesOf('A/G')).toEqual(['A', 'G']);
    expect(allelesOf('G|A')).toEqual(['G', 'A']);
  });

  it('keeps a longer single token whole, because that is an indel allele', () => {
    expect(allelesOf('ATAT')).toEqual(['ATAT']);
  });

  it('reads a separated indel genotype as two alleles', () => {
    expect(allelesOf('A/AT')).toEqual(['A', 'AT']);
    expect(allelesOf('AT/A')).toEqual(['AT', 'A']);
    expect(allelesOf('AT/AT')).toEqual(['AT', 'AT']);
  });

  it('splits a compact symbolic call when the marker alleles say so', () => {
    // REF `*` / ALT `A` is stored as `*A`, the same compact form as `AG`.
    expect(allelesOf('*A', '*', 'A')).toEqual(['*', 'A']);
    // Without the marker, `*A` is indistinguishable from one indel allele.
    expect(allelesOf('*A')).toEqual(['*A']);
  });

  it('refuses a genotype with three alleles', () => {
    expect(allelesOf('A/G/T')).toBeNull();
  });
});

describe('observeDosages: the genotype form the importer writes', () => {
  it('counts copies of the declared allele in an unseparated call', () => {
    // THE bug this guards: AG, GT and GG are what a real import stores, and all
    // three used to be rejected as "does not match REF/ALT".
    const marker: Marker = { ...MARKER, ref: 'G', alt: 'A' };
    const table = observeDosages(
      [
        { ...call('p1', 'GG'), marker },
        { ...call('p2', 'AG'), marker },
        { ...call('p3', 'AA'), marker },
      ],
      marker,
      { markerId: 'rs334', diseaseAllele: 'ALT', errorRate: 0 },
    );
    expect(table.observed_dosages).toEqual({ p1: 0, p2: 1, p3: 2 });
    expect(table.warnings).toEqual([]);
    expect(table.unusable).toBe(0);
  });

  it('reports only the three copy counts the solver accepts', () => {
    // The dosage map is where the value is decided; every consumer (and the
    // Wasm boundary) trusts it. Whatever the call looks like, a produced
    // dosage is 0, 1 or 2 - never a count from a genotype the marker cannot
    // hold.
    for (const genotype of ['TT', 'TA', 'AA', 'T/A/G', 'GG', 'T']) {
      const table = ask([call('p1', genotype)]);
      for (const copies of Object.values(table.observed_dosages)) {
        expect([0, 1, 2]).toContain(copies);
      }
    }
  });
});

describe('observeDosages: symbolic alleles', () => {
  it('counts a symbolic REF/ALT call stored compactly', () => {
    const symbolic: Marker = { ...MARKER, ref: '*', alt: 'A' };
    const table = observeDosages([{ ...call('p1', '*A'), marker: symbolic }], symbolic, {
      markerId: 'rs334',
      diseaseAllele: 'ALT',
      errorRate: 0,
    });
    expect(table.observed_dosages).toEqual({ p1: 1 });
    expect(table.warnings).toEqual([]);
  });
});

describe('observeDosages: indel calls', () => {
  it('counts a heterozygous indel as one copy instead of dropping it', () => {
    const marker: Marker = { ...MARKER, ref: 'A', alt: 'AT' };
    const table = observeDosages([{ ...call('p1', 'A/AT'), marker }], marker, {
      markerId: 'rs334',
      diseaseAllele: 'ALT',
      errorRate: 0,
    });
    expect(table.observed_dosages).toEqual({ p1: 1 });
    expect(table.unusable).toBe(0);
    expect(table.warnings).toEqual([]);
  });
});

describe('observeDosages: quality floor', () => {
  it('drops a call the assay already doubted, and says how many', () => {
    const table = ask([scored('p1', 'A/A', 12), scored('p2', 'T/A', 55)], 'ALT', 0, 20);
    expect(table.observed_dosages).toEqual({ p2: 1 });
    expect(table.warnings.join(' ')).toContain('below the quality floor of 20');
    expect(table.warnings.join(' ')).toContain('1 call');
    // The count of unusable calls is a number, because one sentence can stand
    // for a whole batch dropped by the floor.
    expect(table.unusable).toBe(1);
  });

  it('keeps every call when no floor is set', () => {
    const table = ask([scored('p1', 'A/A', 12), scored('p2', 'T/A', 55)]);
    expect(table.observed_dosages).toEqual({ p1: 2, p2: 1 });
    expect(table.warnings).toEqual([]);
    expect(table.unusable).toBe(0);
  });

  it('never rejects a call for lacking a score', () => {
    const table = ask([call('p1', 'A/A'), scored('p2', 'T/A', 5)], 'ALT', 0, 20);
    expect(table.observed_dosages).toEqual({ p1: 2 });
    expect(table.warnings.join(' ')).toContain('1 call');
    expect(table.unusable).toBe(1);
  });

  it('keeps a call exactly at the floor and drops one below it', () => {
    const table = ask([scored('at', 'A/A', 20), scored('below', 'A/A', 19)], 'ALT', 0, 20);
    expect(table.observed_dosages).toEqual({ at: 2 });
    expect(table.unusable).toBe(1);
    expect(table.warnings.join(' ')).toContain('below the quality floor of 20');
  });

  it('clamps the floor: negative, NaN and absent all mean no floor', () => {
    expect(normaliseMinQuality(-5)).toBe(0);
    expect(normaliseMinQuality(Number.NaN)).toBe(0);
    expect(normaliseMinQuality(undefined)).toBe(0);
    expect(normaliseMinQuality(null)).toBe(0);
    expect(normaliseMinQuality(20)).toBe(20);
  });
});

describe('observeDosages', () => {
  it('counts copies of the declared allele', () => {
    const table = ask([call('p1', 'A/A'), call('p2', 'T/A'), call('p3', 'T/T')]);
    expect(table.observed_dosages).toEqual({ p1: 2, p2: 1, p3: 0 });
    expect(table.warnings).toEqual([]);
  });

  it('echoes the error rate even when no call can be read', () => {
    const bare: Marker = { ...MARKER, ref: '', alt: '' };
    const table = observeDosages([call('p1', 'A/A')], bare, {
      markerId: 'rs334',
      diseaseAllele: 'ALT',
      errorRate: 0.001,
    });
    expect(table.observed_dosages).toEqual({});
    expect(table.evidence_error_rate).toBe(0.001);
    expect(table.warnings.join(' ')).toContain('no REF/ALT alleles');
  });

  it('counts every call it could not use, one by one', () => {
    const table = ask([call('p1', 'A/A'), call('p2', null, 'NoCall'), call('p3', 'C/G')]);
    // p2 has no call, p3 carries alleles this marker does not list.
    expect(table.observed_dosages).toEqual({ p1: 2 });
    expect(table.unusable).toBe(2);
  });

  it('counts the other allele when REF is declared', () => {
    const table = ask([call('p1', 'A/A'), call('p2', 'T/A'), call('p3', 'T/T')], 'REF');
    expect(table.observed_dosages).toEqual({ p1: 0, p2: 1, p3: 2 });
  });

  it('reads a single-allele genotype without inventing a second copy', () => {
    const table = ask([call('son', 'A')]);
    expect(table.observed_dosages).toEqual({ son: 1 });
  });

  it('skips an unresolved call and says which one', () => {
    const table = ask([call('p1', 'A/A'), call('p2', null, 'NoCall')]);
    expect(table.observed_dosages).toEqual({ p1: 2 });
    expect(table.warnings).toHaveLength(1);
    expect(table.warnings[0]).toContain('p2');
    expect(table.warnings[0]).toContain('NoCall');
  });

  it('refuses a genotype carrying an allele the marker does not list', () => {
    const table = ask([call('p1', 'A/A'), call('p2', 'A/G')]);
    expect(table.observed_dosages).toEqual({ p1: 2 });
    expect(table.warnings[0]).toContain('A/G');
  });

  it('keeps the first call when one person has two', () => {
    const table = ask([call('p1', 'T/A'), call('p1', 'A/A')]);
    expect(table.observed_dosages).toEqual({ p1: 1 });
    expect(table.warnings[0]).toContain('more than one call');
  });

  it('refuses a marker with no alleles instead of guessing', () => {
    const unannotated: Marker = { ...MARKER, ref: null, alt: null };
    const table = observeDosages(
      [{ call: call('p1', 'A/A').call, marker: unannotated }],
      unannotated,
      { markerId: 'rs334', diseaseAllele: 'ALT', errorRate: 0 },
    );
    expect(table.observed_dosages).toEqual({});
    expect(table.warnings[0]).toContain('REF/ALT');
    // The row was not read, so it is counted, not silently dropped.
    expect(table.unusable).toBe(1);
  });

  it('counts every row as unusable when the marker is not in the dataset', () => {
    const table = observeDosages([call('p1', 'A/A'), call('p2', null, 'NoCall')], null, {
      markerId: 'rs-missing',
      diseaseAllele: 'ALT',
      errorRate: 0,
    });
    expect(table.observed_dosages).toEqual({});
    expect(table.unusable).toBe(2);
    expect(table.warnings.join(' ')).toContain('not in the loaded dataset');
  });

  it('gives each empty table its own dosage map', () => {
    const first = observeDosages([], null, {
      markerId: 'rs-first',
      diseaseAllele: 'ALT',
      errorRate: 0,
    });
    first.observed_dosages.p1 = 2;
    const second = observeDosages([], null, {
      markerId: 'rs-second',
      diseaseAllele: 'ALT',
      errorRate: 0,
    });
    expect(second.observed_dosages).toEqual({});
  });

  it('keeps a call for a person named like an Object.prototype member', () => {
    const table = ask([call('constructor', 'A/A'), call('toString', 'T/A')]);
    expect(table.observed_dosages).toEqual({ constructor: 2, toString: 1 });
    expect(table.unusable).toBe(0);
  });

  it('says so when nothing is usable, so the screen can still be trusted', () => {
    const table = ask([call('p1', null, 'Missing')]);
    expect(table.observed_dosages).toEqual({});
    expect(table.warnings.join(' ')).toContain('phenotype still drives the screen');
  });

  it('clamps the error rate', () => {
    expect(normaliseErrorRate(0)).toBe(0);
    expect(normaliseErrorRate(0.5)).toBe(0.5);
    expect(normaliseErrorRate(0.9)).toBe(0.5);
    expect(normaliseErrorRate(-1)).toBe(0);
    expect(normaliseErrorRate(Number.NaN)).toBe(0);
    expect(ask([call('p1', 'A/A')], 'ALT', 0).evidence_error_rate).toBe(0);
    expect(ask([call('p1', 'A/A')], 'ALT', 0.5).evidence_error_rate).toBe(0.5);
    expect(ask([call('p1', 'A/A')], 'ALT', 0.9).evidence_error_rate).toBe(0.5);
  });
});

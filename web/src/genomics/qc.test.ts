/**
 * Quality checks: the numbers a reviewer looks at before trusting a screen.
 *
 * Random genotypes come from a seeded generator so the kinship assertions are
 * reproducible; the statistical bands are wide enough that only a real change
 * in the estimator moves them.
 */
import { at } from '../utils/at';
import { describe, expect, it } from 'vitest';
import { bandOf, checkQuality } from './qc';
import { callGenotype, type CallRow, type CallStatus, type GenotypeCall, type Marker } from '../types/genomics';

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const marker = (index: number, chromosome = '1'): Marker => ({
  id: `m${index}`,
  rsid: `rs${index}`,
  chromosome,
  position: 1000 * index,
  ref: 'A',
  alt: 'B',
  gene: null,
  assembly: 'GRCh38',
});

function row(
  individualId: string,
  index: number,
  genotype: string | null,
  options: { chromosome?: string; status?: CallStatus; quality?: number | null } = {},
): CallRow {
  const chromosome = options.chromosome ?? '1';
  const identity = {
    id: `${individualId}-m${index}`,
    scope: 'chart-a',
    individualId,
    markerId: `m${index}`,
    chromosome,
    position: 1000 * index,
    gene: null,
    quality: options.quality ?? null,
  };
  const status = options.status ?? 'Called';
  const entry: GenotypeCall =
    status === 'Called' || status === 'LowQuality'
      ? { ...identity, status, genotype: genotype ?? '', phased: false }
      : { ...identity, status };
  return { call: entry, marker: marker(index, chromosome) };
}

/** One random diploid genotype, in the A/B alphabet. */
function genotype(next: () => number): string {
  const a = next() < 0.5 ? 'A' : 'B';
  const b = next() < 0.5 ? 'A' : 'B';
  return `${a}/${b}`;
}

describe('kinship from calls', () => {
  const sites = 400;
  const next = rng(42);

  // A parent, a child who inherits one allele from the parent, an unrelated
  // person, and a duplicate of the child.
  const parent: CallRow[] = [];
  const child: CallRow[] = [];
  const other: CallRow[] = [];
  for (let index = 0; index < sites; index += 1) {
    const fromParent = genotype(next).split('/');
    const maternal = next() < 0.5 ? 'A' : 'B';
    const inherited = fromParent[next() < 0.5 ? 0 : 1];
    parent.push(row('parent', index, fromParent.join('/')));
    child.push(row('child', index, `${inherited}/${maternal}`));
    other.push(row('other', index, genotype(next)));
  }
  const duplicate = child.map((entry) =>
    row('twin', Number(entry.call.markerId.slice(1)), callGenotype(entry.call)),
  );

  const report = checkQuality([...parent, ...child, ...other, ...duplicate], [
    { id: 'parent', sex: 'Male' },
    { id: 'child', sex: 'Female', father_id: 'parent' },
    { id: 'other', sex: 'Female' },
    { id: 'twin', sex: 'Female' },
  ]);

  const pair = (a: string, b: string) =>
    report.pairs.find((entry) => (entry.a === a && entry.b === b) || (entry.a === b && entry.b === a));

  // KING reports a kinship coefficient, where a parent-child pair sits at 0.25
  // and monozygotic twins at 0.5 — half the familiar "relatedness" number.
  it('puts a parent and child near 0.25', () => {
    const found = pair('child', 'parent');
    expect(found?.kinship).not.toBeNull();
    expect(found!.kinship!).toBeGreaterThan(0.15);
    expect(found!.kinship!).toBeLessThan(0.35);
    expect(found!.band).toBe('first-degree');
  });

  it('puts two unrelated samples near zero', () => {
    const found = pair('other', 'parent');
    // Two-sided: a badly negative estimate is as wrong as a too-positive one.
    expect(found!.kinship!).toBeGreaterThan(-0.15);
    expect(found!.kinship!).toBeLessThan(0.15);
    expect(found!.band).toBe('unrelated');
  });

  it('compares the genotype kinship with the pedigree', () => {
    const find = (a: string, b: string) =>
      report.relatedness.find(
        (entry) => (entry.a === a && entry.b === b) || (entry.a === b && entry.b === a),
      );
    // Parent and child: the genotypes say ~0.25 and the pedigree says 0.25.
    expect(find('child', 'parent')?.verdict).toBe('consistent');
    // The twin is a duplicate sample, not a pedigree relative: the genotypes
    // say ~0.5 while the pedigree says 0.
    expect(find('child', 'twin')?.verdict).toBe('more-related');
  });

  it('puts a duplicate at the top of the scale and warns', () => {
    const found = pair('child', 'twin');
    expect(found!.kinship!).toBeGreaterThan(0.45);
    expect(found!.band).toBe('identical or duplicate');
    expect(report.warnings.join(' ')).toContain('share almost all genotypes');
  });

  it('counts what it compared, so a thin overlap cannot look like evidence', () => {
    expect(pair('child', 'parent')!.sites).toBe(sites);
  });

  it('does not count N as an allele: two N-bearing samples are not identical', () => {
    const rows: CallRow[] = [];
    for (let index = 1; index <= 30; index += 1) {
      rows.push(row('p1', index, 'AN'));
      rows.push(row('p2', index, 'AN'));
    }
    const report = checkQuality(rows, [
      { id: 'p1', sex: 'Female' },
      { id: 'p2', sex: 'Female' },
    ]);
    // N is "unknown base": A/N is not a het, and N/N shared by both samples is
    // not identity. Counting it made an all-N pair look like duplicates.
    expect(at(report.pairs, 0).sites).toBe(0);
    expect(at(report.pairs, 0).kinship).toBeNull();
    expect(at(report.pairs, 0).band).toBe('unresolved');
    expect(at(report.samples, 0).heterozygosity).toBeNull();
  });

  it('ignores X for kinship', () => {
    const xRows = [
      row('a', 1, 'A/B', { chromosome: 'X' }),
      row('b', 1, 'A/B', { chromosome: 'X' }),
    ];
    const solo = checkQuality(xRows, [{ id: 'a', sex: 'Female' }, { id: 'b', sex: 'Female' }]);
    expect(at(solo.pairs, 0).sites).toBe(0);
    expect(at(solo.pairs, 0).kinship).toBeNull();
    expect(at(solo.pairs, 0).band).toBe('unresolved');
  });
});

describe('heterozygosity', () => {
  it('flags a sample far above the cohort median', () => {
    const rows: CallRow[] = [];
    for (let index = 0; index < 40; index += 1) {
      rows.push(row('mixed', index, index % 2 === 0 ? 'A/B' : 'A/A'));
      // The rest of the cohort is far less heterozygous, so the median is low
      // but non-zero — the case the outlier test is built for.
      rows.push(row('p2', index, index % 10 === 0 ? 'A/B' : 'A/A'));
      rows.push(row('p3', index, index % 10 === 0 ? 'A/B' : 'B/B'));
      rows.push(row('p4', index, index % 10 === 0 ? 'A/B' : 'A/A'));
    }
    const report = checkQuality(rows, []);
    const mixed = report.samples.find((sample) => sample.individualId === 'mixed');
    expect(mixed?.heterozygosity).toBeCloseTo(0.5, 6);
    expect(mixed?.outlier).toBe('high');
    expect(report.warnings.join(' ')).toContain('heterozygosity is far above');
  });

  it('refuses a rate from too few sites', () => {
    const report = checkQuality([row('p1', 1, 'A/B'), row('p1', 2, 'A/A')], []);
    expect(at(report.samples, 0).heterozygosity).toBeNull();
    expect(at(report.samples, 0).called).toBe(2);
  });

  it('splits a compact symbolic call with the marker alleles', () => {
    const rows: CallRow[] = [];
    for (let index = 1; index <= 30; index += 1) {
      const entry = row('p1', index, index % 2 === 0 ? '*A' : 'AA');
      entry.marker = { ...marker(index), ref: '*', alt: 'A' };
      rows.push(entry);
    }
    const report = checkQuality(rows, [{ id: 'p1', sex: 'Female' }]);
    // Without the marker context `*A` reads as one allele, so every call is a
    // homozygote and the heterozygosity is zero.
    expect(at(report.samples, 0).heterozygosity).toBeCloseTo(0.5, 9);
  });

  it('reads a separated indel call as heterozygous, not as one haploid token', () => {
    const rows = Array.from({ length: 20 }, (_, index) => row('p1', index + 1, 'A/AT'));
    const report = checkQuality(rows, [{ id: 'p1', sex: 'Female' }]);
    expect(at(report.samples, 0).heterozygosity).toBe(1);
    expect(at(report.samples, 0).called).toBe(20);
  });
});

describe('sex check', () => {
  const xCalls = (individualId: string, genotype: string) =>
    Array.from({ length: 10 }, (_, index) => row(individualId, index + 1, genotype, { chromosome: 'X', status: 'Called' }));

  it('calls a male with heterozygous X discordant', () => {
    const report = checkQuality(xCalls('son', 'A/B'), [{ id: 'son', sex: 'Male' }]);
    expect(at(report.sexChecks, 0).xHet).toBeCloseTo(1, 6);
    expect(at(report.sexChecks, 0).verdict).toBe('discordant');
    expect(report.warnings.join(' ')).toContain('do not match the recorded sex');
  });

  it('says what the calls suggest when the chart records no sex', () => {
    const report = checkQuality(xCalls('p1', 'A/A'), [{ id: 'p1', sex: 'Unknown' }]);
    const check = at(report.sexChecks, 0);
    expect(check.verdict).toBe('not recorded');
    expect(check.inferred).toBe('Male');
    expect(report.warnings.join(' ')).toContain('the X/Y calls read as male');
    // It is a suggestion for the chart, never a finding about the person.
    expect(report.warnings.join(' ')).not.toMatch(/diagnos/i);
  });

  it('infers a female from a high X heterozygosity', () => {
    const report = checkQuality(xCalls('p2', 'A/B'), [{ id: 'p2', sex: 'Unknown' }]);
    expect(at(report.sexChecks, 0).inferred).toBe('Female');
    expect(at(report.sexChecks, 0).verdict).toBe('not recorded');
  });

  it('stays quiet when there is too little to read', () => {
    const thin = checkQuality([row('p3', 1, 'A/B', { chromosome: 'X', status: 'Called' })], [
      { id: 'p3', sex: 'Unknown' },
    ]);
    expect(at(thin.sexChecks, 0).inferred).toBeNull();
    expect(at(thin.sexChecks, 0).verdict).toBe('insufficient data');
    expect(thin.warnings.join(' ')).not.toContain('no sex is recorded');
  });

  it('accepts a male whose non-PAR X calls are hemizygous', () => {
    const report = checkQuality(xCalls('son', 'A/A'), [{ id: 'son', sex: 'Male' }]);
    expect(at(report.sexChecks, 0).verdict).toBe('concordant');
  });

  it('does not score pseudoautosomal hets against a male', () => {
    const parRows = Array.from({ length: 10 }, (_, index) => {
      const entry = row('son', index + 1, 'A/B', { chromosome: 'X', status: 'Called' });
      entry.call.position = 1_500_000; // inside PAR1
      return entry;
    });
    const report = checkQuality(parRows, [{ id: 'son', sex: 'Male' }]);
    expect(at(report.sexChecks, 0).xHet).toBeNull();
    expect(at(report.sexChecks, 0).verdict).toBe('insufficient data');
  });

  it('uses Y presence as a fallback signal', () => {
    const rows = Array.from({ length: 10 }, (_, index) =>
      row('kid', index + 1, 'A/A', { chromosome: 'Y', status: index === 0 ? 'NotTested' : 'Called' }),
    );
    const report = checkQuality(rows, [{ id: 'kid', sex: 'Female' }]);
    expect(at(report.sexChecks, 0).yCallRate).toBeCloseTo(0.9, 6);
    expect(at(report.sexChecks, 0).verdict).toBe('discordant');
  });
});

describe('report shape', () => {
  it('says when it only saw part of the dataset', () => {
    const report = checkQuality([row('p1', 1, 'A/A')], [], { truncated: true });
    expect(report.truncated).toBe(true);
    expect(report.warnings.join(' ')).toContain('only part of the dataset');
  });

  it('is empty, not wrong, for no rows', () => {
    const report = checkQuality([], []);
    expect(report.samples).toEqual([]);
    expect(report.pairs).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('reads the unseparated genotypes the importer stores', () => {
    // Real imports store `AG`/`AA`, never `A/G`. A reader that only splits on
    // separators calls every such site unusable.
    const rows: CallRow[] = [];
    for (let index = 1; index <= 30; index += 1) {
      const genotype = index % 2 === 0 ? 'AG' : 'AA';
      rows.push(row('p1', index, genotype));
      rows.push(row('p2', index, genotype));
    }
    const report = checkQuality(rows, [
      { id: 'p1', sex: 'Female' },
      { id: 'p2', sex: 'Female' },
    ]);
    const sample = report.samples.find((entry) => entry.individualId === 'p1');
    expect(sample?.heterozygosity).toBeCloseTo(0.5, 9);
    const pair = at(report.pairs, 0);
    expect(pair.ibs2).toBe(30);
    expect(pair.kinship).toBeCloseTo(0.5, 9);
  });

  it('bands a null estimate as unresolved rather than unrelated', () => {
    expect(bandOf(null)).toBe('unresolved');
    expect(bandOf(0)).toBe('unrelated');
    expect(bandOf(0.25)).toBe('first-degree');
  });
});

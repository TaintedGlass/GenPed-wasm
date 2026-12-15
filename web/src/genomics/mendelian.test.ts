import { describe, expect, it } from 'vitest';
import type { Person } from '../types/genetics';
import type { CallRow } from '../types/genomics';
import { checkMendel } from './mendelian';

function person(
  id: string,
  extra: Partial<Person> = {},
): Person {
  return {
    id,
    label: id,
    sex: 'Unknown',
    affected: null,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
    ...extra,
  };
}

function row(
  individualId: string,
  markerId: string,
  genotype: string | null,
  extra: { chromosome?: string; status?: CallRow['call']['status'] } = {},
): CallRow {
  return {
    marker: null,
    call: {
      id: `${markerId}::${individualId}`,
      scope: '',
      markerId,
      individualId,
      genotype,
      status: extra.status ?? 'Called',
      phased: false,
      quality: null,
      chromosome: extra.chromosome ?? '1',
      position: 100,
      gene: null,
    },
  };
}

describe('checkMendel', () => {
  const trio = [
    person('M', { sex: 'Female' }),
    person('F', { sex: 'Male' }),
    person('C', { mother_id: 'M', father_id: 'F' }),
  ];

  it('accepts a child whose alleles come from the parents', () => {
    const report = checkMendel(
      [row('M', 'rs1', 'AG'), row('F', 'rs1', 'GG'), row('C', 'rs1', 'AG')],
      trio,
    );
    expect(report.violations).toEqual([]);
    expect(report.checked).toBe(1);
  });

  it('flags a child that cannot be formed from the parents', () => {
    const report = checkMendel(
      [row('M', 'rs1', 'AA'), row('F', 'rs1', 'AA'), row('C', 'rs1', 'GG')],
      trio,
    );
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]).toMatchObject({
      markerId: 'rs1',
      childId: 'C',
      reason: 'not-from-parents',
    });
  });

  it('checks a child against the one called parent', () => {
    const report = checkMendel(
      [row('M', 'rs1', 'AA'), row('C', 'rs1', 'GG')],
      trio,
    );
    expect(report.violations[0]?.reason).toBe('shares-no-allele');
    expect(report.violations[0]?.fatherId).toBeNull();
  });

  it('skips sex chromosomes and non-called rows', () => {
    const report = checkMendel(
      [
        row('M', 'rsX', 'AA', { chromosome: 'X' }),
        row('C', 'rsX', 'aa', { chromosome: 'X' }),
        row('M', 'rs2', 'AA'),
        row('C', 'rs2', 'GG', { status: 'NoCall' }),
      ],
      trio,
    );
    expect(report.checked).toBe(0);
    expect(report.violations).toEqual([]);
  });

  it('caps the list and says so', () => {
    const report = checkMendel(
      [
        row('M', 'rs1', 'AA'),
        row('C', 'rs1', 'GG'),
        row('M', 'rs2', 'AA'),
        row('C', 'rs2', 'GG'),
        row('M', 'rs3', 'AA'),
        row('C', 'rs3', 'GG'),
      ],
      trio,
      { limit: 2 },
    );
    expect(report.violations).toHaveLength(2);
    expect(report.truncated).toBe(true);
    expect(report.warnings.some((w) => w.includes('first 2'))).toBe(true);
  });
});

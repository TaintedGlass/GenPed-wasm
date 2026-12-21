import { describe, expect, it } from 'vitest';
import type { Person } from '../types/genetics';
import type { CallRow, Marker } from '../types/genomics';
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
  extra: {
    chromosome?: string;
    status?: CallRow['call']['status'];
    marker?: Marker | null;
  } = {},
): CallRow {
  const identity = {
    id: `${markerId}::${individualId}`,
    scope: '',
    markerId,
    individualId,
    quality: null,
    chromosome: extra.chromosome ?? '1',
    position: 100,
    gene: null,
  };
  const status = extra.status ?? 'Called';
  return {
    marker: extra.marker ?? null,
    call:
      status === 'Called' || status === 'LowQuality'
        ? { ...identity, status, genotype: genotype ?? '', phased: false }
        : { ...identity, status },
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

  it('treats an unknown base as uninformative, not a violation', () => {
    // N is "no base read", not an allele: a child AN against AA parents is
    // not evidence that the parent link is wrong.
    const report = checkMendel(
      [row('M', 'rs1', 'AA'), row('F', 'rs1', 'AA'), row('C', 'rs1', 'AN')],
      trio,
    );
    expect(report.violations).toEqual([]);
  });

  it('splits a compact symbolic call with the marker alleles', () => {
    // REF `*` / ALT `A` is stored as `*A`; without the marker it reads as one
    // allele and a valid het child looks like a homozygote no parent can make.
    const symbolic: Marker = {
      id: 'rs1',
      rsid: 'rs1',
      chromosome: '1',
      position: 100,
      ref: '*',
      alt: 'A',
      gene: null,
      assembly: 'GRCh38',
    };
    const report = checkMendel(
      [
        row('M', 'rs1', '**', { marker: symbolic }),
        row('F', 'rs1', 'AA', { marker: symbolic }),
        row('C', 'rs1', '*A', { marker: symbolic }),
      ],
      trio,
    );
    expect(report.violations).toEqual([]);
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
    // A zero comparison count is unknown, not clean: the report says so.
    expect(report.warnings).toContain(
      'No child had a call at the same autosomal marker as a called parent, so there was nothing to compare.',
    );
  });

  it('says when the rows are only part of the dataset', () => {
    // The store can hand over a capped sample; the report must never imply a
    // sweep it did not do.
    const report = checkMendel([row('M', 'rs1', 'AA'), row('C', 'rs1', 'GG')], trio, {
      partial: true,
    });
    expect(report.warnings).toContain(
      'These checks cover only part of the dataset; the store holds more calls than were read.',
    );
    // The check itself still runs on what was read.
    expect(report.violations).toHaveLength(1);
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

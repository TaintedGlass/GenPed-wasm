import { describe, expect, it } from 'vitest';
import { emptyStatusCounts, type CallStatus, type Marker } from '../types/genomics';
import { applyMapping, type ColumnMapping } from './mapping';
import type { ParsedImport } from './import';
import { validateParsed } from './validation';

function mappingOf(partial: Partial<ColumnMapping>): ColumnMapping {
  return {
    chromosome: null,
    position: null,
    rsid: null,
    markerId: null,
    gene: null,
    ref: null,
    alt: null,
    assembly: null,
    sample: null,
    genotype: null,
    status: null,
    quality: null,
    samples: {},
    ...partial,
  };
}

function markerOf(id: string): Marker {
  return {
    id,
    rsid: id,
    chromosome: '1',
    position: 100,
    ref: 'A',
    alt: 'G',
    gene: null,
    assembly: null,
  };
}

function parsedOf(partial: Partial<ParsedImport>): ParsedImport {
  return {
    markers: [],
    calls: [],
    samples: [],
    warnings: [],
    format: 'long',
    assembly: null,
    stats: { markers: 0, calls: 0, byStatus: emptyStatusCounts() },
    ...partial,
  };
}

type CallFields = {
  markerId?: string;
  sample?: string;
  quality?: number | null;
  chromosome?: string;
  position?: number;
  gene?: string | null;
};

type Observation =
  | { status: 'Called' | 'LowQuality'; genotype: string }
  | { status: 'NoCall' | 'NotTested' | 'Missing' };

function callOf(
  fields: CallFields = {},
  observation: Observation = { status: 'Called', genotype: 'AG' },
): ParsedImport['calls'][number] {
  const identity = {
    markerId: 'rs1',
    sample: 'p1',
    quality: null,
    chromosome: '1',
    position: 100,
    gene: null,
    ...fields,
  };
  return observation.status === 'Called' || observation.status === 'LowQuality'
    ? { ...identity, status: observation.status, genotype: observation.genotype, phased: false }
    : { ...identity, status: observation.status };
}

/**
 * A call built from deliberately contradictory fields.
 *
 * `ParsedImport` is exported and can be hand-built, so `validateParsed` still
 * has to partition a status/genotype pair the parser itself cannot produce.
 */
function rawCall(
  markerId: string,
  status: CallStatus,
  genotype: string | null,
): ParsedImport['calls'][number] {
  return {
    markerId,
    sample: 'p1',
    quality: null,
    chromosome: '1',
    position: 100,
    gene: null,
    status,
    genotype,
    phased: false,
  } as unknown as ParsedImport['calls'][number];
}

describe('validateParsed', () => {
  it('partitions records into valid, missing and invalid', () => {
    const report = validateParsed(
      parsedOf({
        calls: [
          callOf(),
          callOf({ markerId: 'rs2' }, { status: 'Missing' }),
          callOf({ markerId: 'rs3' }, { status: 'Called', genotype: '0/1' }),
          rawCall('rs4', 'Called', null),
        ],
      }),
      mappingOf({}),
    );
    expect(report.records).toBe(4);
    expect(report.valid).toBe(1);
    expect(report.missingValues).toBe(1);
    expect(report.invalidGenotypes).toBe(2);
  });

  it('lists duplicate marker ids instead of hiding them', () => {
    const report = validateParsed(
      parsedOf({ markers: [markerOf('rs1'), markerOf('rs2'), markerOf('rs1')] }),
      mappingOf({}),
    );
    expect(report.duplicateMarkers).toEqual(['rs1']);
    expect(report.warnings.join(' ')).toMatch(/rs1/);
  });

  it('names source columns that no mapping field claimed', () => {
    const outcome = applyMapping(
      'marker,chromosome,position,individual,genotype,note\nrs1,1,100,p1,AG,hello\n',
      mappingOf({ sample: 'individual', genotype: 'genotype' }),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    const report = validateParsed(
      outcome.result,
      mappingOf({ markerId: 'marker', chromosome: 'chromosome', position: 'position', sample: 'individual', genotype: 'genotype' }),
    );
    expect(report.unrecognisedColumns).toEqual(['note']);
  });

  it('does not call a mapped sample column unrecognised', () => {
    const outcome = applyMapping(
      'rsid,chromosome,position,S1\nrs1,1,100,AG\n',
      mappingOf({ samples: { S1: 'p1' } }),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    const report = validateParsed(
      outcome.result,
      mappingOf({ rsid: 'rsid', chromosome: 'chromosome', position: 'position', samples: { S1: 'p1' } }),
    );
    expect(report.unrecognisedColumns).toEqual([]);
  });

  it('carries the parser warnings into the report', () => {
    const report = validateParsed(
      parsedOf({ warnings: ['The file does not state a reference assembly.'] }),
      mappingOf({}),
    );
    expect(report.warnings).toContain('The file does not state a reference assembly.');
  });

  it('does not count a readable genotype under a non-observing status as valid', () => {
    // The status says the cell was not observed; a genotype next to it is a
    // contradiction, not a usable call. The union cannot hold it, but a
    // hand-built import can, so the partition still has to refuse it.
    const report = validateParsed(
      parsedOf({ calls: [rawCall('rs1', 'NoCall', 'AG')] }),
      mappingOf({}),
    );
    expect(report.valid).toBe(0);
    expect(report.invalidGenotypes).toBe(1);
  });

  it('does not report PLINK metadata and dosage columns as unmapped', () => {
    // The PLINK reader consumes FID/PAT/… and the per-allele dosage columns:
    // reporting them as unmapped warns about a clean import.
    const text = 'FID IID PAT MAT SEX PHENOTYPE rs1_A rs1_G\nF1 S1 0 0 1 -9 1 1\n';
    const mapping = mappingOf({ sample: 'IID' });
    const outcome = applyMapping(text, mapping);
    if (!outcome.ok) throw new Error(outcome.error);
    const report = validateParsed(outcome.result, mapping);
    expect(report.unrecognisedColumns).toEqual([]);
  });

  it('accepts indel genotypes with a separator and rejects junk', () => {
    const report = validateParsed(
      parsedOf({
        calls: [
          callOf({}, { status: 'Called', genotype: 'A/AT' }),
          callOf({ markerId: 'rs2' }, { status: 'Called', genotype: 'ATAT/ATAT' }),
          callOf({ markerId: 'rs3' }, { status: 'Called', genotype: 'failed' }),
        ],
      }),
      mappingOf({}),
    );
    expect(report.valid).toBe(2);
    expect(report.invalidGenotypes).toBe(1);
  });

  it('always partitions records into valid, missing and invalid', () => {
    const statuses: CallStatus[] = ['Called', 'LowQuality', 'NoCall', 'NotTested', 'Missing'];
    const calls = statuses.flatMap((status, index) => [
      rawCall(`called-${index}`, status, 'AG'),
      rawCall(`null-${index}`, status, null),
      rawCall(`junk-${index}`, status, 'failed'),
    ]);
    const report = validateParsed(parsedOf({ calls }), mappingOf({}));
    expect(report.records).toBe(calls.length);
    expect(report.valid + report.missingValues + report.invalidGenotypes).toBe(report.records);
  });
});

/**
 * Draft validation: what a declared marker would actually read, before apply.
 *
 * The point of these tests is that validation is the solver's own reader with
 * a report attached, not a second opinion about genotypes.
 */
import { describe, expect, it } from 'vitest';
import { observeDosages } from './markerEvidence';
import { validateEvidenceDraft, type EvidenceDraft } from './evidenceWorkflow';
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
  quality: number | null = null,
  markerId = 'rs334',
): CallRow {
  const identity = {
    id: `${individualId}-${markerId}`,
    scope: 'chart-a',
    individualId,
    markerId,
    chromosome: '11',
    position: 5227002,
    gene: 'HBB',
    quality,
  };
  const entry: GenotypeCall =
    status === 'Called' || status === 'LowQuality'
      ? { ...identity, status, genotype: genotype ?? '', phased: false }
      : { ...identity, status };
  return { call: entry, marker: MARKER };
}

const draft = (patch: Partial<EvidenceDraft> = {}): EvidenceDraft => ({
  markerId: 'rs334',
  diseaseAllele: 'ALT',
  errorRate: 0.001,
  minQuality: 0,
  ...patch,
});

describe('validateEvidenceDraft: empty and missing', () => {
  it('validates an empty call list without inventing a problem', () => {
    const validation = validateEvidenceDraft(draft(), MARKER, []);
    expect(validation.markerId).toBe('rs334');
    expect(validation.usable).toBe(0);
    expect(validation.unusable).toBe(0);
    expect(validation.noUsableCall).toEqual([]);
    expect(validation.notInDataset).toBe(false);
    expect(validation.warnings.join(' ')).toContain('No call for rs334 is usable');
  });

  it('flags a marker the dataset does not contain, and still names the records', () => {
    const validation = validateEvidenceDraft(draft(), null, [
      call('p1', 'T/A'),
      call('p2', null, 'NoCall'),
    ]);
    expect(validation.notInDataset).toBe(true);
    expect(validation.usable).toBe(0);
    expect(validation.unusable).toBe(2);
    expect(validation.noUsableCall).toEqual(['p1', 'p2']);
    expect(validation.warnings.join(' ')).toContain('not in the loaded dataset');
  });
});

describe('validateEvidenceDraft: every call is accounted for', () => {
  it('counts usable and unusable calls and names the people left without one', () => {
    const validation = validateEvidenceDraft(draft({ minQuality: 20 }), MARKER, [
      call('p1', 'A/A'),
      call('p2', null, 'NoCall'),
      call('p3', 'C/G'),
      call('p4', 'T/A', 'Called', 5),
    ]);
    expect(validation.usable).toBe(1);
    expect(validation.unusable).toBe(3);
    expect(validation.noUsableCall).toEqual(['p2', 'p3', 'p4']);
    const warnings = validation.warnings.join(' ');
    expect(warnings).toContain('p2');
    expect(warnings).toContain('NoCall');
    expect(warnings).toContain('C/G');
    expect(warnings).toContain('below the quality floor of 20');
    expect(warnings).toContain('p2, p3, p4 have a record for rs334 but no usable call');
  });

  it('does not call a person unusable when a second call for them was used', () => {
    const validation = validateEvidenceDraft(draft(), MARKER, [
      call('p1', 'T/A'),
      call('p1', 'A/A'),
    ]);
    expect(validation.usable).toBe(1);
    expect(validation.unusable).toBe(1);
    expect(validation.noUsableCall).toEqual([]);
    expect(validation.warnings.join(' ')).toContain('more than one call');
  });

  it('lists a person once even when all their calls are unusable', () => {
    const validation = validateEvidenceDraft(draft(), MARKER, [
      call('p1', null, 'NoCall'),
      call('p1', 'G/G'),
    ]);
    expect(validation.noUsableCall).toEqual(['p1']);
    expect(validation.unusable).toBe(2);
  });

  it('ignores rows that belong to another marker', () => {
    const validation = validateEvidenceDraft(draft(), MARKER, [
      call('p1', 'A/A'),
      call('p2', 'A/A', 'Called', null, 'rs-other'),
    ]);
    expect(validation.usable).toBe(1);
    expect(validation.unusable).toBe(0);
    expect(validation.noUsableCall).toEqual([]);
  });

  it('keeps a call exactly at the quality floor and drops one below it', () => {
    const validation = validateEvidenceDraft(draft({ minQuality: 20 }), MARKER, [
      call('at', 'A/A', 'Called', 20),
      call('below', 'A/A', 'Called', 19),
    ]);
    expect(validation.usable).toBe(1);
    expect(validation.unusable).toBe(1);
    expect(validation.noUsableCall).toEqual(['below']);
  });

  it('keeps the second call when the first for a person was unusable', () => {
    const validation = validateEvidenceDraft(draft(), MARKER, [
      call('p1', null, 'NoCall'),
      call('p1', 'A/A'),
    ]);
    expect(validation.usable).toBe(1);
    expect(validation.unusable).toBe(1);
    // The person does have a usable call, so they must not be named as lacking one.
    expect(validation.noUsableCall).toEqual([]);
  });
});

describe('validateEvidenceDraft: the same reader the solver uses', () => {
  it('reads the unseparated genotype the importer stores', () => {
    // The historical bug: AG from a real import was rejected as REF/ALT mismatch.
    const marker: Marker = { ...MARKER, ref: 'G', alt: 'A' };
    const validation = validateEvidenceDraft(draft(), marker, [call('p1', 'AG')]);
    expect(validation.usable).toBe(1);
    expect(validation.unusable).toBe(0);
  });

  it('agrees with observeDosages on which people carry a dosage', () => {
    const rows = [call('p1', 'A/A'), call('p2', 'T/A'), call('p3', 'C/C')];
    const table = observeDosages(rows, MARKER, {
      markerId: 'rs334',
      diseaseAllele: 'ALT',
      errorRate: 0.001,
    });
    const validation = validateEvidenceDraft(draft(), MARKER, rows);
    expect(validation.usable).toBe(Object.keys(table.observed_dosages).length);
    expect(validation.noUsableCall).toEqual(['p3']);
  });

  it('treats a negative quality floor as no floor, the shared clamp', () => {
    const validation = validateEvidenceDraft(draft({ minQuality: -10 }), MARKER, [
      call('p1', 'T/A', 'Called', 3),
    ]);
    expect(validation.usable).toBe(1);
    expect(validation.unusable).toBe(0);
  });

  it('reports a marker with no REF/ALT instead of guessing a dosage', () => {
    const bare: Marker = { ...MARKER, ref: null, alt: null };
    const validation = validateEvidenceDraft(draft(), bare, [call('p1', 'A/A')]);
    expect(validation.notInDataset).toBe(false);
    expect(validation.usable).toBe(0);
    expect(validation.unusable).toBe(1);
    expect(validation.noUsableCall).toEqual(['p1']);
    expect(validation.warnings.join(' ')).toContain('no REF/ALT alleles');
  });
});

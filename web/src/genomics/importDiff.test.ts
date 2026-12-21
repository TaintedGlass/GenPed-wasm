import { describe, expect, it } from 'vitest';
import { describeDiff, diffImports, signatureOf } from './importDiff';
import type { GenotypeCall } from '../types/genomics';

const call = (
  markerId: string,
  individualId: string,
  genotype: string | null,
  status: GenotypeCall['status'] = 'Called',
): GenotypeCall => {
  const identity = {
    id: `${individualId}-${markerId}`,
    scope: 'chart-a',
    individualId,
    markerId,
    chromosome: '1',
    position: 1,
    gene: null,
    quality: null,
  };
  return status === 'Called' || status === 'LowQuality'
    ? { ...identity, status, genotype: genotype ?? '', phased: false }
    : { ...identity, status };
};

const markers = (ids: string[]) => ({ before: ids, after: ids });

describe('diffImports', () => {
  it('counts a first import as a first import, not as a diff', () => {
    const diff = diffImports([], [signatureOf(call('rs1', 'p1', 'AA'))], { before: [], after: ['rs1'] });
    expect(diff.callsBefore).toBe(0);
    expect(diff.callsAfter).toBe(1);
    expect(describeDiff(diff).join(' ')).toContain('First dataset in this browser');
  });

  it('separates added, removed and changed calls', () => {
    const before = [
      signatureOf(call('rs1', 'p1', 'AA')),
      signatureOf(call('rs1', 'p2', 'AG')),
      signatureOf(call('rs2', 'p1', 'GG')),
    ];
    const after = [
      signatureOf(call('rs1', 'p1', 'AG')), // changed
      signatureOf(call('rs1', 'p2', 'AG')), // unchanged
      signatureOf(call('rs3', 'p1', 'TT')), // added, and rs2 for p1 is gone
    ];
    const diff = diffImports(before, after, { before: ['rs1', 'rs2'], after: ['rs1', 'rs3'] });
    expect(diff.callsGained).toBe(1);
    expect(diff.callsLost).toBe(1);
    expect(diff.callsChanged).toBe(1);
    expect(diff.markersGained).toBe(1);
    expect(diff.markersLost).toBe(1);
    const lines = describeDiff(diff).join(' ');
    expect(lines).toContain('1 call added, 1 removed, 1 changed');
    expect(lines).toContain('stop being evidence');
  });

  it('treats a status change as a change, not as an add and a remove', () => {
    const before = [signatureOf(call('rs1', 'p1', 'AA', 'Called'))];
    // A different genotype AND a different status in one call.
    const after = [signatureOf(call('rs1', 'p1', 'AG', 'LowQuality'))];
    const diff = diffImports(before, after, markers(['rs1']));
    expect(diff.callsChanged).toBe(1);
    expect(diff.callsGained).toBe(0);
    expect(diff.callsLost).toBe(0);
  });

  it('says when the previous set was read through a cap', () => {
    const diff = diffImports(
      [signatureOf(call('rs1', 'p1', 'AA'))],
      [signatureOf(call('rs1', 'p1', 'AA'))],
      markers(['rs1']),
      { truncated: true },
    );
    expect(diff.truncated).toBe(true);
    expect(describeDiff(diff).join(' ')).toContain('lower bound');
  });

  it('reports a re-import of the same file as no change at all', () => {
    const same = [signatureOf(call('rs1', 'p1', 'AA')), signatureOf(call('rs1', 'p2', 'AT'))];
    const diff = diffImports(same, same, markers(['rs1']));
    expect([diff.callsGained, diff.callsLost, diff.callsChanged]).toEqual([0, 0, 0]);
    expect(describeDiff(diff).join(' ')).not.toContain('stop being evidence');
  });
});

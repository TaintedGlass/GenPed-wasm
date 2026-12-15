/**
 * The merged haplotype record as the solver receives it.
 *
 * Goes through the importer, like declareEvidence.test.ts, because the record
 * shape is the contract between the UI and the solver: one record for the
 * group, carrying a direct likelihood table, and no individual member records
 * beside it.
 */
import { describe, expect, it } from 'vitest';
import type { MarkerEvidenceRecord } from '../types/genetics';
import { collectDeclaredEvidence, type DeclaredMarker } from './declaredEvidence';
import { applySampleMap, parseGenomicFile } from './import';
import { MemoryGenomicStore } from './store';

const VCF = [
  '##fileformat=VCFv4.2',
  '##reference=GRCh38',
  '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tp1\tp2\tp3',
  '1\t1000\trs1\tA\tG\t60\tPASS\t.\tGT:GQ\t0|1:60\t1|0:55\t0|0:50',
  '1\t2000\trs2\tC\tT\t60\tPASS\t.\tGT:GQ\t1|0:60\t0|1:55\t0|1:50',
].join('\n');

const GROUP: DeclaredMarker = {
  markerId: 'haplotype:rs1,rs2',
  diseaseAllele: 'ALT',
  errorRate: 0.001,
  minQuality: 0,
  haplotype: {
    members: [
      { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.001, minQuality: 0 },
      { markerId: 'rs2', diseaseAllele: 'ALT', errorRate: 0.001, minQuality: 0 },
    ],
  },
};

async function storeFromVcf(): Promise<MemoryGenomicStore> {
  const outcome = parseGenomicFile(VCF);
  if (!outcome.ok) throw new Error(outcome.error);
  const { applied } = applySampleMap(
    outcome.result,
    Object.fromEntries(outcome.result.samples.map((sample) => [sample, sample])),
  );
  const store = new MemoryGenomicStore();
  await store.replace(applied, { name: 'phased.vcf', sampleMap: {} });
  return store;
}

describe('a haplotype group as one solver record', () => {
  it('emits one record with the group marker id list and a likelihood table', async () => {
    const store = await storeFromVcf();
    const evidence = await collectDeclaredEvidence(store, [GROUP]);
    expect(evidence.requests).toHaveLength(1);
    expect(evidence.records).toHaveLength(1);
    const record = evidence.records[0] as MarkerEvidenceRecord & {
      likelihoods?: Record<string, number[]>;
    };
    expect(record.marker_id).toBe('rs1,rs2');
    expect(record.observed_dosages).toEqual({});
    expect(Object.keys(record.likelihoods ?? {}).sort()).toEqual(['p1', 'p2', 'p3']);
    for (const vector of Object.values(record.likelihoods ?? {})) {
      expect(vector).toHaveLength(3);
      expect(vector.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 12);
    }
    // p3 is homozygous REF at rs1 and het at rs2: w = [0, 1/2].
    expect(record.likelihoods?.p3).toEqual([0.5, 0.5, 0]);
  });

  it('drops an individual record for a marker already inside the group', async () => {
    const store = await storeFromVcf();
    const evidence = await collectDeclaredEvidence(store, [
      GROUP,
      { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.002 },
    ]);
    expect(evidence.requests.map((entry) => entry.markerId)).toEqual(['haplotype:rs1,rs2']);
    expect(evidence.records).toHaveLength(1);
  });
});

/**
 * The merged haplotype record as the solver receives it.
 *
 * Goes through the importer, like declareEvidence.test.ts, because the record
 * shape is the contract between the UI and the solver: one record for the
 * group, carrying a direct likelihood table, and no individual member records
 * beside it.
 */
import { at } from '../utils/at';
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

async function storeFromVcf(text = VCF): Promise<MemoryGenomicStore> {
  const outcome = parseGenomicFile(text);
  if (!outcome.ok) throw new Error(outcome.error);
  const { applied } = applySampleMap(
    outcome.result,
    Object.fromEntries(outcome.result.samples.map((sample) => [sample, sample])),
  );
  const store = new MemoryGenomicStore();
  await store.replace(applied, { name: 'phased.vcf', sampleMap: {} });
  return store;
}

// Neither marker has a readable allele for p1, so the group below has no
// person and no solver record - but it keeps a table for the interface.
const UNREADABLE_VCF = [
  '##fileformat=VCFv4.2',
  '##reference=GRCh38',
  '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tp1',
  '1\t1000\trs1\tA\tG\t60\tPASS\t.\tGT\tAC',
  '1\t2000\trs2\tC\tT\t60\tPASS\t.\tGT\tAC',
  '1\t3000\trs3\tA\tG\t60\tPASS\t.\tGT\t0/1',
].join('\n');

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

  it('keeps a slot for a non-viable group so later records stay aligned', async () => {
    const store = await storeFromVcf(UNREADABLE_VCF);
    const evidence = await collectDeclaredEvidence(store, [
      GROUP,
      { markerId: 'rs3', diseaseAllele: 'ALT', errorRate: 0.002, minQuality: 0 },
    ]);
    expect(evidence.requests.map((entry) => entry.markerId)).toEqual([
      'haplotype:rs1,rs2',
      'rs3',
    ]);
    // The group contributes no solver record, so `records` is shorter than
    // `requests`; only the aligned list keeps rs3's record with rs3.
    expect(evidence.records).toHaveLength(1);
    expect(evidence.recordsByRequest).toHaveLength(2);
    expect(evidence.recordsByRequest[0]).toBeNull();
    expect(evidence.recordsByRequest[1]).toBe(evidence.records[0]);
  });

  it('reads a one-member group as its marker, not as the group key', async () => {
    // A saved group that lost a member still names one marker. The group key
    // is not a marker id, so reading it as an individual request queried
    // nothing and dropped all of the evidence.
    const store = await storeFromVcf();
    const evidence = await collectDeclaredEvidence(store, [
      {
        markerId: 'haplotype:rs1',
        diseaseAllele: 'ALT',
        errorRate: 0.001,
        haplotype: { members: [{ markerId: 'rs1', diseaseAllele: 'ALT' }] },
      },
    ]);
    expect(evidence.requests.map((entry) => entry.markerId)).toEqual(['rs1']);
    expect(evidence.records).toHaveLength(1);
    expect(at(evidence.records, 0).marker_id).toBe('rs1');
    expect(at(evidence.records, 0).observed_dosages).toEqual({ p1: 1, p2: 1, p3: 0 });
    expect(at(evidence.tables, 0).warnings.join(' ')).not.toContain('not in the loaded dataset');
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

/**
 * Import a table, declare a marker from it, and check that the call reaches the
 * solver — the whole path, not the parts.
 *
 * This exists because a bug survived both a code review and a green unit suite:
 * the dosage reader split genotypes on "/" or "|", while the importer stores a
 * diploid call unseparated, so every imported call was rejected as "does not
 * match REF/ALT" and the evidence feature did nothing at all. Every unit test
 * passed because they were written with the separated form the importer never
 * produces. A test that goes through the importer cannot make that mistake.
 */
import { at, entry } from '../utils/at';
import { describe, expect, it } from 'vitest';
import { analyzePedigree } from '../engine/genetics';
import { DEFAULT_CONFIG, type Person } from '../types/genetics';
import { collectDeclaredEvidence } from './declaredEvidence';
import { applySampleMap, parseGenomicFile } from './import';
import { MemoryGenomicStore } from './store';

/** A table written the way a real export is: unseparated genotypes, qualities. */
const TABLE = `marker,chromosome,position,gene,ref,alt,assembly,individual,genotype,quality
rs334,11,5227002,HBB,T,A,GRCh38,I-1,AA,55
rs334,11,5227002,HBB,T,A,GRCh38,I-2,TT,40
rs334,11,5227002,HBB,T,A,GRCh38,II-1,TA,55
rs1801133,1,11856378,MTHFR,G,A,GRCh38,I-1,GG,20
rs1801133,1,11856378,MTHFR,G,A,GRCh38,I-2,GA,60
rs1801133,1,11856378,MTHFR,G,A,GRCh38,II-1,GG,55`;

const person = (
  id: string,
  label: string,
  sex: Person['sex'],
  affected: boolean,
  mother: string | null = null,
  father: string | null = null,
): Person => ({
  id,
  label,
  sex,
  affected,
  obligate_carrier: false,
  deceased: false,
  mother_id: mother,
  father_id: father,
});

const PEOPLE = [
  person('I-1', 'I-1', 'Male', false),
  person('I-2', 'I-2', 'Female', false),
  person('II-1', 'II-1', 'Male', true, 'I-2', 'I-1'),
];

/**
 * The whole path: text -> parse -> sample map -> store -> declared evidence.
 * `sampleMap` is keyed by the sample label the file uses, which here is already
 * the person id.
 */
async function declared(
  requests: { markerId: string; diseaseAllele: 'REF' | 'ALT'; errorRate: number; minQuality?: number }[],
  weighByQuality = false,
) {
  const outcome = parseGenomicFile(TABLE);
  if (!outcome.ok) throw new Error(`the fixture table must parse: ${outcome.error}`);
  const { applied } = applySampleMap(outcome.result, Object.fromEntries(
    outcome.result.samples.map((sample) => [sample, sample]),
  ));
  const store = new MemoryGenomicStore();
  await store.replace(applied, { name: 'fixture.csv', sampleMap: {} });
  return collectDeclaredEvidence(store, requests, { weighByQuality });
}

describe('importing a table, then declaring a marker from it', () => {
  it('reads the unseparated genotypes the importer stores as dosages', async () => {
    const evidence = await declared([{ markerId: 'rs1801133', diseaseAllele: 'ALT', errorRate: 0.001 }]);
    // ALT is A. GG is zero copies, GA is one, and the second GG is zero too.
    expect(at(evidence.records, 0).observed_dosages).toEqual({ 'I-1': 0, 'I-2': 1, 'II-1': 0 });
    expect(at(evidence.records, 0).error_rate).toBe(0.001);
    expect(at(evidence.tables, 0).warnings).toEqual([]);
  });

  it('stops the call being evidence when the quality floor drops it', async () => {
    const evidence = await declared([
      { markerId: 'rs1801133', diseaseAllele: 'ALT', errorRate: 0.001, minQuality: 30 },
    ]);
    // I-1's call is Q20, below the floor.
    expect(at(evidence.records, 0).observed_dosages).toEqual({ 'I-2': 1, 'II-1': 0 });
    expect(at(evidence.tables, 0).unusable).toBe(1);
  });

  it('carries several markers into one payload, and the solver moves', async () => {
    const phenotypeOnly = analyzePedigree({
      schema_version: 1,
      persons: PEOPLE,
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
    });
    const evidence = await declared(
      [
        { markerId: 'rs334', diseaseAllele: 'ALT', errorRate: 0.01 },
        { markerId: 'rs1801133', diseaseAllele: 'ALT', errorRate: 0.01 },
      ],
      false,
    );
    expect(evidence.records).toHaveLength(2);

    const withCalls = analyzePedigree({
      schema_version: 1,
      persons: PEOPLE,
      config: { ...DEFAULT_CONFIG, allele_freq_q: 0.01 },
      marker_evidence: evidence.records,
    });

    // II-1 is affected, and the declared allele reads as two copies of T at
    // rs334 (AA at a T/A marker is zero copies of A, so the recessive reading
    // loses its homozygous child) — the point is only that the calls are read
    // at all, which they were not before.
    const adBefore = phenotypeOnly.modes.find((m) => m.mode === 'AutosomalRecessive')!.logLikelihood;
    const adAfter = withCalls.modes.find((m) => m.mode === 'AutosomalRecessive')!.logLikelihood;
    expect(adBefore).toBeGreaterThan(adAfter);
  });

  it('weighs each call by its own quality when asked', async () => {
    const batch = await declared([{ markerId: 'rs1801133', diseaseAllele: 'ALT', errorRate: 0.001 }]);
    const perCall = await declared(
      [{ markerId: 'rs1801133', diseaseAllele: 'ALT', errorRate: 0.001 }],
      true,
    );
    expect(at(batch.records, 0).error_rates).toBeUndefined();
    // Q20 is 1%, Q60 is a millionth: the stored quality says more about the call
    // than the batch rate does, so it wins, and the two calls stop being equal.
    const rates = at(perCall.records, 0).error_rates;
    if (!rates) throw new Error('expected per-call error rates');
    expect(rates['I-1']).toBeCloseTo(0.01, 6);
    expect(rates['I-2']).toBeCloseTo(1e-6, 9);
    expect(entry(rates, 'I-1')).toBeGreaterThan(entry(rates, 'I-2'));
  });

  it('says so instead of inventing a dosage when the marker lists no alleles', async () => {
    const outcome = parseGenomicFile(
      ['marker,chromosome,position,individual,genotype', 'rs9,1,100,I-1,GG', 'rs9,1,100,I-2,AG'].join('\n'),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    const { applied } = applySampleMap(outcome.result, Object.fromEntries(
      outcome.result.samples.map((sample) => [sample, sample]),
    ));
    const store = new MemoryGenomicStore();
    await store.replace(applied, { name: 'no-alleles.csv', sampleMap: {} });
    const evidence = await collectDeclaredEvidence(store, [
      { markerId: 'rs9', diseaseAllele: 'ALT', errorRate: 0.002 },
    ]);
    expect(at(evidence.records, 0).observed_dosages).toEqual({});
    expect(at(evidence.tables, 0).warnings.join(' ')).toContain('no REF/ALT alleles');
    // The rate the user set is echoed, not silently zeroed.
    expect(at(evidence.records, 0).error_rate).toBe(0.002);
  });

  it('reads a marker declared twice once, with the last settings', async () => {
    // Two entries for one marker are the same observation, not two independent
    // ones: keeping both would square its likelihood in the solver.
    const evidence = await declared([
      { markerId: 'rs1801133', diseaseAllele: 'ALT', errorRate: 0.001 },
      { markerId: 'rs1801133', diseaseAllele: 'REF', errorRate: 0.02 },
    ]);
    expect(evidence.requests).toHaveLength(1);
    expect(evidence.tables).toHaveLength(1);
    expect(evidence.records).toHaveLength(1);
    expect(at(evidence.records, 0).error_rate).toBe(0.02);
  });

  it('keeps a per-call rate for a person id that collides with Object.prototype', async () => {
    const outcome = parseGenomicFile(
      [
        'marker,chromosome,position,gene,ref,alt,assembly,individual,genotype,quality',
        'rs1,1,100,G1,A,G,GRCh38,__proto__,AG,60',
      ].join('\n'),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    // A plain object literal would set the prototype instead of a key.
    const sampleMap: Record<string, string> = Object.create(null);
    sampleMap['__proto__'] = '__proto__';
    const { applied } = applySampleMap(outcome.result, sampleMap);
    const store = new MemoryGenomicStore();
    await store.replace(applied, { name: 'proto.csv', sampleMap });

    const evidence = await collectDeclaredEvidence(
      store,
      [{ markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.001 }],
      { weighByQuality: true },
    );
    const rates = at(evidence.records, 0).error_rates ?? {};
    expect(Object.hasOwn(rates, '__proto__')).toBe(true);
    expect(rates['__proto__']).toBeCloseTo(1e-6, 9);
  });
});

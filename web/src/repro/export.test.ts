/**
 * The reproducibility bundle is the artefact someone else reads, so the tests
 * are about what it refuses to say as much as what it says: no labels when
 * redacted, no genotypes when withheld, and limitations always present.
 */
import { at } from '../utils/at';
import { describe, expect, it } from 'vitest';
import { buildSnapshot, methodsText, type SnapshotInput } from './export';
import type { AnalysisReport, Person, SolverConfig } from '../types/genetics';
import type { DatasetRecord } from '../types/genomics';

const config: SolverConfig = {
  penetrance: 0.9,
  phenocopy_rate: 0.01,
  de_novo_rate: 0.0001,
  allele_freq_q: 0.02,
  founder_inbreeding: null,
};

const person = (
  id: string,
  label: string,
  sex: Person['sex'],
  affected: boolean,
  mother_id: string | null = null,
  father_id: string | null = null,
): Person => ({ id, label, sex, affected, mother_id, father_id, obligate_carrier: false, deceased: false });

const persons: Person[] = [
  person('p1', 'I-1', 'Male', false),
  person('p2', 'I-2', 'Female', false),
  person('p3', 'II-1', 'Male', true, 'p2', 'p1'),
];

const report = {
  modes: [
    {
      mode: 'AutosomalRecessive',
      status: 'Compatible',
      strictFeasible: true,
      currentFeasible: true,
      conflicts: [],
      explanation: '',
      validAssignments: 4,
      truncated: false,
      logLikelihood: -4.123456789,
      individuals: [],
    },
    {
      mode: 'AutosomalDominant',
      status: 'RuledOut',
      strictFeasible: false,
      currentFeasible: false,
      conflicts: [],
      explanation: '',
      validAssignments: 0,
      truncated: false,
      logLikelihood: Number.NEGATIVE_INFINITY,
      individuals: [],
    },
  ],
  warnings: [],
  individuals: [],
  modelPosterior: [],
  targetModelPosterior: [],
} as unknown as AnalysisReport;

const dataset: DatasetRecord = {
  id: 'd1',
  scope: 'chart-a',
  name: 'genotypes.csv',
  format: 'wide',
  assembly: 'GRCh38',
  importedAt: 0,
  markerCount: 1,
  callCount: 3,
  individuals: ['p1', 'p2', 'p3'],
  sampleMap: {},
  chromosomeCounts: [],
  genes: [],
  warnings: [],
};

const base: SnapshotInput = {
  title: 'Starter trio',
  config,
  persons,
  report,
  dataset,
  evidence: [{ markerId: 'rs334', diseaseAllele: 'ALT', errorRate: 0.001 }],
  dosages: [
    {
      observed_dosages: { p1: 2, p2: 0, p3: 1 },
      evidence_error_rate: 0.001,
      unusable: 1,
      warnings: ['p2: no call for rs334 (NoCall)'],
    },
  ],
};

describe('buildSnapshot', () => {
  it('reads per-call rates by position, with null for a marker without a record', () => {
    const snapshot = buildSnapshot({
      ...base,
      evidence: [
        { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.001 },
        { markerId: 'rs2', diseaseAllele: 'ALT', errorRate: 0.001 },
      ],
      dosages: [
        { observed_dosages: {}, evidence_error_rate: 0.001, unusable: 0, warnings: [] },
        { observed_dosages: {}, evidence_error_rate: 0.001, unusable: 0, warnings: [] },
      ],
      records: [
        null,
        {
          marker_id: 'rs2',
          observed_dosages: {},
          error_rate: 0.001,
          error_rates: { p1: 0.2 },
        },
      ],
    });
    expect(at(snapshot.evidence, 0).perCallRates).toBeNull();
    expect(at(snapshot.evidence, 1).perCallRates).toEqual({ p1: 0.2 });
  });

  it('keeps the numbers that produced the verdict', () => {
    const snapshot = buildSnapshot(base);
    expect(snapshot.config).toEqual(config);
    expect(at(snapshot.models, 0).logLikelihood).toBeCloseTo(-4.123457, 6);
    expect(at(snapshot.models, 1).logLikelihood).toBeNull();
    expect(snapshot.evidence[0]?.markerId).toBe('rs334');
    expect(snapshot.evidence[0]?.individuals).toEqual(['p1', 'p2', 'p3']);
    expect(snapshot.evidence[0]?.dropped).toHaveLength(1);
    expect(snapshot.dataset?.assembly).toBe('GRCh38');
  });

  it('states its limitations instead of leaving them to the reader', () => {
    const snapshot = buildSnapshot(base);
    expect(snapshot.limitations.join(' ')).toContain('does not establish phase');
    expect(snapshot.limitations.join(' ')).toContain('not estimates from data');
  });

  it('omits an assignment count the engines cannot state exactly', () => {
    const inexact = {
      ...report,
      modes: [{ ...report.modes[0], validAssignments: 2 ** 53 }],
    } as unknown as AnalysisReport;
    const snapshot = buildSnapshot({ ...base, report: inexact });
    // Above 2^53 the double count has lost its low digits: no number is
    // published, and the limitation says why.
    expect(at(snapshot.models, 0).validAssignments).toBeNull();
    expect(snapshot.limitations.join(' ')).toMatch(/2\^53/);
    // Below the limit the exact count is kept.
    expect(at(buildSnapshot(base).models, 0).validAssignments).toBe(4);
  });

  it('pseudonymises labels but keeps the pedigree shape', () => {
    const snapshot = buildSnapshot({
      ...base,
      redaction: { pseudonymiseLabels: true, withholdGenotypes: false },
    });
    expect(snapshot.chart.title).toBe('redacted');
    expect(snapshot.individuals?.map((person) => person.label)).toEqual(['P01', 'P02', 'P03']);
    expect(snapshot.individuals?.map((person) => person.affected)).toEqual([false, false, true]);
    expect(snapshot.dataset?.name).toBe('redacted');
    expect(snapshot.evidence[0]?.individuals).toEqual(['P01', 'P02', 'P03']);
  });

  it('withholds genotype detail when asked, without losing the method', () => {
    const snapshot = buildSnapshot({
      ...base,
      redaction: { pseudonymiseLabels: true, withholdGenotypes: true },
    });
    expect(snapshot.individuals).toBeNull();
    expect(snapshot.evidence[0]?.individuals).toEqual(['withheld', 'withheld', 'withheld']);
    expect(snapshot.evidence[0]?.errorRate).toBe(0.001);
    expect(snapshot.models).toHaveLength(2);
    // Warning sentences name people; under redaction only the count survives.
    expect(snapshot.evidence[0]?.dropped.join(' ')).not.toContain('p2');
    expect(snapshot.evidence[0]?.droppedCount).toBe(1);
  });

  it('carries per-call rates and the quality floor under their own names', () => {
    const snapshot = buildSnapshot({
      ...base,
      evidence: [{ markerId: 'rs334', diseaseAllele: 'ALT', errorRate: 0.01, minQuality: 30 }],
      records: [
        {
          marker_id: 'rs334',
          observed_dosages: { p1: 2 },
          error_rate: 0.01,
          error_rates: { p1: 0.001 },
        },
      ],
    });
    expect(snapshot.evidence[0]?.perCallRates).toEqual({ p1: 0.001 });
    expect(snapshot.evidence[0]?.minQuality).toBe(30);
  });

  it('records an evidence-free run as evidence-free', () => {
    const snapshot = buildSnapshot({ ...base, evidence: [], dosages: [] });
    expect(snapshot.evidence).toHaveLength(0);
  });
});

describe('methodsText', () => {
  it('names the assumptions, the marker and the outcome in one paragraph', () => {
    const text = methodsText(buildSnapshot(base));
    expect(text).toContain('GenPed');
    expect(text).toContain('penetrance 90%');
    expect(text).toContain('phenocopy 1%');
    expect(text).toContain('q = 0.02');
    expect(text).toContain('rs334');
    expect(text).toContain('3 calls contributed');
    expect(text).toContain('AutosomalRecessive');
    expect(text).toContain('not a confirmed inheritance pattern');
    expect(text.split('\n')).toHaveLength(1);
  });

  it('does not silently leave conditional or too-complex models out', () => {
    const extended = {
      ...report,
      modes: [
        ...report.modes,
        {
          mode: 'XLinkedDominant',
          tooComplex: false,
          strictFeasible: false,
          currentFeasible: true,
          conflicts: [],
          explanation: '',
          validAssignments: 2,
          truncated: false,
          logLikelihood: -3,
          individuals: [],
        },
        {
          mode: 'YLinked',
          tooComplex: true,
          strictFeasible: false,
          currentFeasible: false,
          conflicts: [],
          explanation: '',
          validAssignments: 0,
          truncated: true,
          logLikelihood: Number.NEGATIVE_INFINITY,
          individuals: [],
        },
      ],
    } satisfies AnalysisReport;
    const text = methodsText(buildSnapshot({ ...base, report: extended }));
    expect(text).toContain('Possible only with incomplete penetrance');
    expect(text).toContain('XLinkedDominant');
    expect(text).toContain('exceeded the memory cap');
    expect(text).toContain('YLinked');
  });

  it('says so when no marker was used', () => {
    const text = methodsText(buildSnapshot({ ...base, evidence: [], dosages: [] }));
    expect(text).toContain('phenotypes only');
  });

  it('records the opt-in founder inbreeding coefficient and its prior', () => {
    const text = methodsText(
      buildSnapshot({ ...base, config: { ...config, founder_inbreeding: 0.25 } }),
    );
    expect(text).toContain('F = 0.25');
    expect(text).toContain('P(AA) = p² + pqF');
  });

  it('does not mention founder inbreeding when it is off', () => {
    expect(methodsText(buildSnapshot(base))).not.toContain('inbred');
  });

  it('does not leak a label that the snapshot redacted', () => {
    const snapshot = buildSnapshot({
      ...base,
      redaction: { pseudonymiseLabels: true, withholdGenotypes: true },
    });
    const text = methodsText(snapshot);
    expect(text).toContain('redacted');
    expect(text).not.toContain('I-1');
    expect(text).not.toContain('p1');
  });
});

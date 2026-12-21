/**
 * The brute-force oracle.
 *
 * Peeling is fast but easy to get subtly wrong: a factor built over the wrong
 * scope, a prior that is not halved for an unknown sex, a de novo mutation
 * applied to the wrong parent. This suite answers the same questions the slow
 * way - it walks every complete genotype assignment of a small pedigree and
 * sums the weights - and compares the answers against the solver.
 *
 * The enumerator is deliberately naive and shares nothing with the peeling
 * implementation except the local weight functions it is meant to check
 * (`transmission`, `isAtRisk`, `evidenceLikelihood`). The founder prior is
 * written out from the population formula below rather than imported, so a
 * mistake in the solver's prior cannot hide in both sides. It must never import
 * `./peeling`: an oracle that reuses the code under test checks nothing. The
 * first test below asserts that from the source text.
 *
 * Pedigrees here hold at most six people, so the largest assignment space is
 * 5^6 = 15,625, and the whole matrix runs well under ten seconds.
 */
import { describe, expect, it } from 'vitest';
import { at } from '../utils/at';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  analyzePedigree,
  genotypesFor,
  isAtRisk,
  normaliseParentSexes,
  transmission,
} from './genetics';
import { evidenceLikelihood, normaliseErrorRate, type MarkerEvidence } from './evidence';
import {
  type InheritanceMode,
  type MarkerEvidenceRecord,
  type Person,
  type SolverConfig,
} from '../types/genetics';

const ALL_MODES: InheritanceMode[] = [
  'AutosomalDominant',
  'AutosomalRecessive',
  'XLinkedDominant',
  'XLinkedRecessive',
  'YLinked',
  'Mitochondrial',
];

/** Modes whose genotype space is split by sex; the solver halves their prior. */
const SEX_LINKED_MODES = new Set<InheritanceMode>([
  'XLinkedDominant',
  'XLinkedRecessive',
  'YLinked',
]);

function person(
  id: string,
  sex: Person['sex'],
  affected: boolean | null,
  mother: string | null = null,
  father: string | null = null,
  obligateCarrier = false,
): Person {
  return {
    id,
    label: id,
    sex,
    affected,
    obligate_carrier: obligateCarrier,
    deceased: false,
    mother_id: mother,
    father_id: father,
  };
}

/**
 * The founder prior, written from the population formula instead of imported.
 *
 * F is applied to diploid genotypes only: P(AA) = p² + pqF,
 * P(Aa) = 2pq(1−F), P(aa) = q² + pqF. Hemizygous males keep p/q, and the
 * unknown-sex X-linked mixture keeps the male reading while applying F to the
 * female one, so it still sums to two before the solver's half prior.
 */
function oracleFounderPrior(
  mode: InheritanceMode,
  sex: Person['sex'],
  genotype: string,
  q: number,
  f: number,
): number {
  const p = 1 - q;
  const pq = p * q;
  const diploid = (g: string): number =>
    g === 'AA' ? p * p + pq * f : g === 'Aa' ? 2 * pq * (1 - f) : q * q + pq * f;
  switch (mode) {
    case 'AutosomalDominant':
    case 'AutosomalRecessive':
      return diploid(genotype);
    case 'XLinkedDominant':
    case 'XLinkedRecessive':
      if (sex === 'Male') return genotype === 'AY' ? p : q;
      if (sex === 'Female') return diploid(genotype);
      if (genotype === 'AY') return p;
      if (genotype === 'aY') return q;
      return diploid(genotype);
    case 'YLinked':
      if (sex === 'Male') return genotype === 'AY' ? p : q;
      if (sex === 'Female') return genotype === '--' ? 1 : 0;
      if (genotype === '--') return 1;
      return genotype === 'AY' ? p : q;
    case 'Mitochondrial':
      return genotype === 'A' ? p : q;
  }
}

/** The disease-allele test the solver's carrier rule uses. */
function hasDiseaseAllele(mode: InheritanceMode, genotype: string): boolean {
  if (mode === 'Mitochondrial') return genotype === 'a';
  if (mode === 'YLinked') return genotype === 'aY';
  return genotype.includes('a');
}

/**
 * The marker evidence the solver derives from a well-formed record, read
 * independently here so the oracle does not import the private filter.
 */
function oracleEvidence(
  persons: Person[],
  records: MarkerEvidenceRecord[] | undefined,
): MarkerEvidence[] {
  if (!records) return [];
  const known = new Set(persons.map((p) => p.id));
  const evidence: MarkerEvidence[] = [];
  for (const record of records) {
    const observations = new Map<string, number>();
    for (const [id, value] of Object.entries(record.observed_dosages ?? {})) {
      if (known.has(id) && Number.isInteger(value) && value >= 0 && value <= 2) {
        observations.set(id, value);
      }
    }
    evidence.push({
      markerId: record.marker_id ?? 'declared marker',
      diseaseAllele: 'ALT',
      errorRate: normaliseErrorRate(record.error_rate ?? 0),
      observations,
    });
  }
  return evidence;
}

interface OracleOutput {
  z: number;
  /** Per person, per genotype: summed weight, already divided by z. */
  marginals: Map<string, Map<string, number>>;
  /** The affected offspring risk, derived from the two-person joint. */
  childRisk: { son: number; daughter: number } | null;
  validAssignments: number;
}

/**
 * Enumerate every complete genotype assignment and sum its weight.
 *
 * The weight of one assignment is exactly the product the factor graph
 * encodes: each person's founder prior or transmission, the unknown-sex half
 * prior, the phenotype/obligate-carrier weight, and the marker likelihood.
 */
function enumerateOracle(
  mode: InheritanceMode,
  persons: Person[],
  config: SolverConfig,
  evidence: MarkerEvidence[],
  targetId: string | null,
  partnerId: string | null,
  mzPairs: Array<[number, number]> = [],
): OracleOutput {
  const index = new Map(persons.map((p, i) => [p.id, i]));
  const spaces = persons.map((p) => genotypesFor(mode, p.sex));
  const total = spaces.reduce((size, space) => size * space.length, 1);
  const marginalSums = persons.map(() => new Map<string, number>());
  const jointSums = new Map<string, number>();
  // MZ twins share one genotype, so one member's base factor is skipped and
  // the pair is multiplied by an equality indicator instead. One shared zygote
  // has one sex: when one member's sex is unknown and the other's is known,
  // the unknown member's half prior is the one that must be skipped.
  const skippedBase = new Set<number>();
  for (const [a, b] of mzPairs) {
    if (a === b) continue;
    if (at(persons, a).sex === 'Unknown' && at(persons, b).sex !== 'Unknown') skippedBase.add(a);
    else if (at(persons, b).sex === 'Unknown' && at(persons, a).sex !== 'Unknown') skippedBase.add(b);
    else skippedBase.add(Math.max(a, b));
  }
  let z = 0;
  let validAssignments = 0;

  for (let code = 0; code < total; code += 1) {
    let rest = code;
    const combo: string[] = [];
    for (const space of spaces) {
      combo.push(at(space, rest % space.length));
      rest = Math.floor(rest / space.length);
    }

    let weight = 1;
    for (let i = 0; i < persons.length; i += 1) {
      const p = at(persons, i);
      const motherIndex = p.mother_id != null ? index.get(p.mother_id) : undefined;
      const fatherIndex = p.father_id != null ? index.get(p.father_id) : undefined;
      const mother = motherIndex === undefined ? null : at(combo, motherIndex);
      const father = fatherIndex === undefined ? null : at(combo, fatherIndex);
      let local = 1;
      if (!skippedBase.has(i)) {
        local =
          mother === null && father === null
            ? oracleFounderPrior(
                mode,
                p.sex,
                at(combo, i),
                config.allele_freq_q,
                config.founder_inbreeding ?? 0,
              )
            : transmission(mode, at(combo, i), mother, father, config);
        if (p.sex === 'Unknown' && SEX_LINKED_MODES.has(mode)) local *= 0.5;
      }
      if (p.obligate_carrier && !hasDiseaseAllele(mode, at(combo, i))) local = 0;
      if (local <= 0) {
        weight = 0;
        break;
      }
      weight *= local;
      const probAffected = isAtRisk(mode, at(combo, i))
        ? config.penetrance
        : config.phenocopy_rate;
      if (p.affected !== null) weight *= p.affected ? probAffected : 1 - probAffected;
      if (weight <= 0) break;
      for (const record of evidence) {
        weight *= evidenceLikelihood(mode, p.sex, at(combo, i), [record], p.id);
      }
      if (weight <= 0) break;
    }
    for (const [a, b] of mzPairs) {
      if (at(combo, a) !== at(combo, b)) {
        weight = 0;
        break;
      }
    }

    if (!(weight > 0)) continue;
    z += weight;
    validAssignments += 1;
    for (let i = 0; i < persons.length; i += 1) {
      const bucket = at(marginalSums, i);
      bucket.set(at(combo, i), (bucket.get(at(combo, i)) ?? 0) + weight);
    }
    if (targetId != null && partnerId != null) {
      const target = index.get(targetId);
      const partner = index.get(partnerId);
      if (target !== undefined && partner !== undefined) {
        const key = `${at(combo, target)}|${at(combo, partner)}`;
        jointSums.set(key, (jointSums.get(key) ?? 0) + weight);
      }
    }
  }

  const marginals = new Map<string, Map<string, number>>();
  for (let i = 0; i < persons.length; i += 1) {
    const normalised = new Map<string, number>();
    for (const [genotype, sum] of at(marginalSums, i)) {
      normalised.set(genotype, z > 0 ? sum / z : 0);
    }
    marginals.set(at(persons, i).id, normalised);
  }

  // The joint itself is not part of the public report, so it is checked the
  // way the report exposes it: through the expected offspring risk, which
  // integrates every joint entry with the same transmission the solver uses.
  let childRisk: OracleOutput['childRisk'] = null;
  if (targetId != null && partnerId != null && jointSums.size > 0) {
    const targetIndex = index.get(targetId);
    if (targetIndex === undefined) throw new Error(`Target ${targetId} is not in the pedigree`);
    const target = at(persons, targetIndex);
    let targetIsFather = target.sex === 'Male';
    for (const child of persons) {
      if (child.mother_id === targetId && child.father_id === partnerId) targetIsFather = false;
      if (child.mother_id === partnerId && child.father_id === targetId) targetIsFather = true;
    }
    const entries = [...jointSums].map(([key, weight]) => {
      const pair = key.split('|');
      const targetGenotype = at(pair, 0);
      const partnerGenotype = at(pair, 1);
      return {
        mother: targetIsFather ? partnerGenotype : targetGenotype,
        father: targetIsFather ? targetGenotype : partnerGenotype,
        weight,
      };
    });
    const jointTotal = entries.reduce((sum, entry) => sum + entry.weight, 0);
    if (jointTotal > 0) {
      const risk = (childSex: 'Male' | 'Female') => {
        let affected = 0;
        for (const { mother, father, weight } of entries) {
          for (const childGenotype of genotypesFor(mode, childSex)) {
            const prob = transmission(mode, childGenotype, mother, father, config);
            if (prob <= 0) continue;
            affected +=
              (weight / jointTotal) *
              prob *
              (isAtRisk(mode, childGenotype) ? config.penetrance : config.phenocopy_rate);
          }
        }
        return Math.min(1, affected);
      };
      childRisk = { son: risk('Male'), daughter: risk('Female') };
    }
  }

  return { z, marginals, childRisk, validAssignments };
}

interface OracleCase {
  name: string;
  persons: Person[];
  target: string | null;
  partner: string | null;
  marker?: MarkerEvidenceRecord;
  /** MZ pairs, declared here independently of the solver's own derivation. */
  mzPairs?: [string, string][];
}

const CASES: OracleCase[] = [
  {
    name: 'trio',
    persons: [
      person('F', 'Male', false),
      person('M', 'Female', false),
      person('C', 'Male', true, 'M', 'F'),
    ],
    target: 'F',
    partner: 'M',
  },
  {
    name: 'two-siblings',
    persons: [
      person('F', 'Male', false),
      person('M', 'Female', false),
      person('S1', 'Male', true, 'M', 'F'),
      person('S2', 'Female', false, 'M', 'F'),
    ],
    target: 'S1',
    partner: null,
  },
  {
    // Two children of the same couple close a loop in the factor graph, so the
    // solver must eliminate instead of message-pass.
    name: 'four-person-consanguineous-loop',
    persons: [
      person('A', 'Male', false),
      person('B', 'Female', false),
      person('C', 'Female', true, 'B', 'A'),
      person('D', 'Male', false, 'B', 'A'),
    ],
    target: 'A',
    partner: 'B',
  },
  {
    name: 'unknown-sex-child',
    persons: [
      person('F', 'Male', false),
      person('M', 'Female', false),
      person('U', 'Unknown', true, 'M', 'F'),
    ],
    target: 'U',
    partner: null,
  },
  {
    name: 'obligate-carrier',
    persons: [
      person('F', 'Male', false),
      person('M', 'Female', false),
      person('C', 'Male', true, 'M', 'F', true),
    ],
    target: 'C',
    partner: null,
  },
  {
    name: 'marker-evidence',
    persons: [
      person('F', 'Male', false),
      person('M', 'Female', false),
      person('C', 'Male', true, 'M', 'F'),
    ],
    target: 'C',
    partner: null,
    marker: { marker_id: 'rs-oracle', observed_dosages: { F: 2, M: 1, C: 0 }, error_rate: 0 },
  },
  {
    // Monozygotic twins with discordant phenotypes: one shared genotype, two
    // phenotype observations. The equality closes a loop with the parents.
    name: 'mz-twins-discordant',
    persons: [
      person('F', 'Male', false),
      person('M', 'Female', false),
      {
        ...person('T1', 'Male', true, 'M', 'F'),
        twin: { id: 'T2', zygosity: 'MZ' },
      },
      {
        ...person('T2', 'Male', false, 'M', 'F'),
        twin: { id: 'T1', zygosity: 'MZ' },
      },
    ],
    target: 'T1',
    partner: null,
    mzPairs: [['T1', 'T2']],
  },
  {
    // One MZ member's sex is unknown. The shared zygote's sex is fixed by the
    // co-twin, so the answer must not depend on which member comes first.
    name: 'mz-twins-unknown-sex-first',
    persons: [
      person('F', 'Male', false),
      person('M', 'Female', false),
      {
        ...person('T1', 'Unknown', true, 'M', 'F'),
        twin: { id: 'T2', zygosity: 'MZ' },
      },
      {
        ...person('T2', 'Male', false, 'M', 'F'),
        twin: { id: 'T1', zygosity: 'MZ' },
      },
    ],
    target: 'T1',
    partner: null,
    mzPairs: [['T1', 'T2']],
  },
  {
    // The same pair with the members in the other order: identical numbers.
    name: 'mz-twins-unknown-sex-second',
    persons: [
      person('F', 'Male', false),
      person('M', 'Female', false),
      {
        ...person('T2', 'Male', false, 'M', 'F'),
        twin: { id: 'T1', zygosity: 'MZ' },
      },
      {
        ...person('T1', 'Unknown', true, 'M', 'F'),
        twin: { id: 'T2', zygosity: 'MZ' },
      },
    ],
    target: 'T1',
    partner: null,
    mzPairs: [['T1', 'T2']],
  },
  {
    // Dizygotic twins are ordinary siblings: the same case with no equality.
    name: 'dz-twins',
    persons: [
      person('F', 'Male', false),
      person('M', 'Female', false),
      {
        ...person('T1', 'Male', true, 'M', 'F'),
        twin: { id: 'T2', zygosity: 'DZ' },
      },
      {
        ...person('T2', 'Female', false, 'M', 'F'),
        twin: { id: 'T1', zygosity: 'DZ' },
      },
    ],
    target: 'T1',
    partner: null,
  },
];

function close(got: number, want: number, label: string): void {
  const scale = Math.max(Math.abs(want), 1e-300);
  expect(Math.abs(got - want) / scale, `${label}: ${got} vs ${want}`).toBeLessThan(1e-9);
}

describe('brute-force oracle', () => {
  it('never imports the peeling module', () => {
    const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    expect(source).not.toMatch(/from\s+['"]\.\/peeling['"]/);
    expect(source).not.toMatch(/import\(\s*['"]\.\/peeling['"]\s*\)/);
    expect(source).not.toMatch(/\bpeel\s*\(/);
  });

  it('agrees with the solver over the whole parameter matrix', () => {
    const qs = [0, 1e-9, 0.01, 0.5, 1];
    const penetrances = [0, 0.5, 1];
    const phenocopies = [0, 0.5];
    const deNovos = [0, 0.1];
    const markerErrors = [0, 0.25, 0.5];
    const founderInbreedings = [0, 0.25, 1];
    let modeChecks = 0;

    for (const entry of CASES) {
      // The solver reads sex through the parental role first; the oracle must
      // enumerate the same people the solver actually reasons about.
      const persons = normaliseParentSexes(entry.persons);
      for (const alleleFreq of qs) {
        for (const penetrance of penetrances) {
          for (const phenocopy of phenocopies) {
            for (const deNovo of deNovos) {
              // One loop instead of a nested F loop: the indentation of the
              // checked body stays readable, and every (error, F) pair runs.
              const variants = (entry.marker ? markerErrors : [null]).flatMap((error) =>
                founderInbreedings.map((founderInbreeding) => ({ error, founderInbreeding })),
              );
              for (const { error, founderInbreeding } of variants) {
                const config: SolverConfig = {
                  penetrance,
                  phenocopy_rate: phenocopy,
                  de_novo_rate: deNovo,
                  allele_freq_q: alleleFreq,
                  founder_inbreeding: founderInbreeding,
                };
                const marker: MarkerEvidenceRecord | null = entry.marker
                  ? { ...entry.marker, error_rate: error }
                  : null;
                const evidence = oracleEvidence(persons, marker ? [marker] : undefined);
                const report = analyzePedigree(
                  {
                    schema_version: 1,
                    persons: entry.persons,
                    config,
                    ...(entry.target ? { target_individual_id: entry.target } : {}),
                    ...(entry.partner ? { target_partner_id: entry.partner } : {}),
                    ...(marker ? { marker_evidence: [marker] } : {}),
                  },
                  // Conflict attribution explains a verdict; it cannot move a
                  // likelihood or a marginal, and the full search would make
                  // the matrix needlessly slow.
                  { conflictBudget: 0 },
                );

                for (const mode of ALL_MODES) {
                  const modeReport = report.modes.find((m) => m.mode === mode)!;
                  const label = `${entry.name}/${mode}/q=${alleleFreq}/pen=${penetrance}/pheno=${phenocopy}/denovo=${deNovo}/err=${error}/F=${founderInbreeding}`;
                  const want = enumerateOracle(
                    mode,
                    persons,
                    config,
                    evidence,
                    entry.target,
                    entry.partner,
                    (entry.mzPairs ?? []).map(([a, b]) => {
                      const ia = persons.findIndex((p) => p.id === a);
                      const ib = persons.findIndex((p) => p.id === b);
                      return ia <= ib ? [ia, ib] : [ib, ia];
                    }),
                  );

                  if (want.z > 0) {
                    close(Math.exp(modeReport.logLikelihood), want.z, `${label} z`);
                    expect(modeReport.currentFeasible, `${label} feasible`).toBe(true);
                  } else {
                    expect(modeReport.currentFeasible, `${label} infeasible`).toBe(false);
                    expect(modeReport.logLikelihood).toBe(Number.NEGATIVE_INFINITY);
                  }
                  expect(modeReport.validAssignments, `${label} valid`).toBe(
                    want.validAssignments,
                  );

                  for (const individual of modeReport.individuals) {
                    const expected = want.marginals.get(individual.id)!;
                    const total = individual.posteriors.reduce((sum, g) => sum + g.prob, 0);
                    if (want.z > 0) expect(total, `${label} ${individual.id} total`).toBeCloseTo(1, 9);
                    for (const genotype of individual.posteriors) {
                      close(
                        genotype.prob,
                        expected.get(genotype.genotype) ?? 0,
                        `${label} ${individual.id} ${genotype.genotype}`,
                      );
                    }
                  }

                  if (want.childRisk) {
                    expect(modeReport.couple, `${label} couple`).toBeTruthy();
                    close(modeReport.couple!.childRisk.son, want.childRisk.son, `${label} son`);
                    close(
                      modeReport.couple!.childRisk.daughter,
                      want.childRisk.daughter,
                      `${label} daughter`,
                    );
                  }
                  modeChecks += 1;
                }
              }
            }
          }
        }
      }
    }
    expect(modeChecks).toBeGreaterThan(2000);
    // The matrix is thousands of small solves; coverage instrumentation roughly
    // triples it, so the default five seconds is not enough.
  }, 30_000);
});

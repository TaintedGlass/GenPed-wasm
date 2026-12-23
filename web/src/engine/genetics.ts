import {
  evidenceLikelihood,
  logEvidenceLikelihood,
  normaliseErrorRate,
  type MarkerEvidence,
} from './evidence';
import {
  canBePartners,
  coupleKey,
  pairMemoKey,
  parentCycleProblem,
  partnerIds,
} from './relationships';
import { peel, type PeelModel, type PeelResult } from './peeling';
import { at } from '../utils/at';
import { formatPercent } from '../utils/percent';
import { modeStatusOf } from '../utils/modeStatus';
import {
  DEFAULT_CONFIG,
  MODES,
  isAffected,
  isDiseaseDosage,
  isUnaffected,
  phenotypeLabel,
  type AnalysisReport,
  type ChildRisk,
  type CouplePair,
  type GenotypeProbability,
  type IndividualPosterior,
  type InheritanceMode,
  type LeanModeSummary,
  type LeanReport,
  type ModeReport,
  type PedigreeInput,
  type Person,
  type Sex,
  type SolverConfig,
  type TargetModelPosterior,
  type TwinZygosity,
} from '../types/genetics';

const ALL_MODES = MODES.map((m) => m.id);
/** Total number of relaxed solves one mode may spend on conflict search. */
const MAX_RELAXATIONS = 240;
/** Above this pedigree size the pairwise conflict search is skipped as too costly. */
const MAX_PAIR_SEARCH_SIZE = 14;

type AlleleProbs = { A: number; a: number };

function clamp01(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

/**
 * The optional founder inbreeding coefficient: `null` (or anything that is not
 * a finite number) means off, and a number is clamped to [0, 1].
 */
function clampFounderInbreeding(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(1, Math.max(0, value));
}

export function clampConfig(config: Partial<SolverConfig> | undefined): SolverConfig {
  return {
    penetrance: clamp01(config?.penetrance ?? DEFAULT_CONFIG.penetrance, DEFAULT_CONFIG.penetrance),
    phenocopy_rate: clamp01(config?.phenocopy_rate ?? DEFAULT_CONFIG.phenocopy_rate, DEFAULT_CONFIG.phenocopy_rate),
    de_novo_rate: clamp01(config?.de_novo_rate ?? DEFAULT_CONFIG.de_novo_rate, DEFAULT_CONFIG.de_novo_rate),
    allele_freq_q: clamp01(config?.allele_freq_q ?? DEFAULT_CONFIG.allele_freq_q, DEFAULT_CONFIG.allele_freq_q),
    // A missing field from an old payload is null, which reads as F = 0.
    founder_inbreeding: clampFounderInbreeding(config?.founder_inbreeding),
  };
}

/**
 * The sex a genotype implies, for the models where sex changes the genotype.
 *
 * For X-linked and Y-linked models the genotype string carries the sex with it
 * (`AY` is a male, `AA` a female, `--` a female with no Y), so the solver never
 * has to guess.
 */
export function sexOfGenotype(mode: InheritanceMode, genotype: string): Sex | null {
  switch (mode) {
    case 'XLinkedDominant':
    case 'XLinkedRecessive':
      return genotype.includes('Y') ? 'Male' : 'Female';
    case 'YLinked':
      return genotype === '--' ? 'Female' : 'Male';
    default:
      return null;
  }
}

/**
 * The genotype space a person can hold.
 *
 * A person whose sex is *unknown* gets **both** spaces, weighted by a half
 * prior for each sex. Guessing a sex instead would silently change the answer:
 * treating an unknown-sex person as female would rule out X-linked recessive
 * inheritance for a pedigree whose unknown-sex individual is in fact male.
 * Marginalising over the sex keeps the verdict honest either way.
 */
export function genotypesFor(mode: InheritanceMode, sex: Sex): string[] {
  switch (mode) {
    case 'AutosomalDominant':
    case 'AutosomalRecessive':
      return ['AA', 'Aa', 'aa'];
    case 'XLinkedDominant':
    case 'XLinkedRecessive':
      if (sex === 'Male') return ['AY', 'aY'];
      if (sex === 'Female') return ['AA', 'Aa', 'aa'];
      return ['AY', 'aY', 'AA', 'Aa', 'aa'];
    case 'YLinked':
      if (sex === 'Female') return ['--'];
      if (sex === 'Male') return ['AY', 'aY'];
      return ['--', 'AY', 'aY'];
    case 'Mitochondrial':
      return ['A', 'a'];
  }
}

/** Does this genotype express the disease phenotype? */
export function isAtRisk(mode: InheritanceMode, genotype: string): boolean {
  switch (mode) {
    case 'AutosomalDominant':
      return genotype.includes('a');
    case 'AutosomalRecessive':
      return genotype === 'aa';
    case 'XLinkedDominant':
      return sexOfGenotype(mode, genotype) === 'Male'
        ? genotype === 'aY'
        : genotype.includes('a');
    case 'XLinkedRecessive':
      return sexOfGenotype(mode, genotype) === 'Male'
        ? genotype === 'aY'
        : genotype === 'aa';
    case 'YLinked':
      return genotype === 'aY';
    case 'Mitochondrial':
      return genotype === 'a';
  }
}

function hasDiseaseAllele(mode: InheritanceMode, genotype: string): boolean {
  if (mode === 'Mitochondrial') return genotype === 'a';
  if (mode === 'YLinked') return genotype === 'aY';
  return genotype.includes('a');
}

function isCarrier(mode: InheritanceMode, genotype: string): boolean {
  return hasDiseaseAllele(mode, genotype) && !isAtRisk(mode, genotype);
}

/**
 * Prior probability of a founder genotype.
 *
 * With a founder inbreeding coefficient F the diploid prior is
 * P(AA) = p² + pqF, P(Aa) = 2pq(1−F), P(aa) = q² + pqF, which sums to one for
 * any F in [0, 1] (F = 0 is plain Hardy–Weinberg). F describes the founders'
 * own inbreeding only: a non-founder's shared ancestry is already integrated by
 * the exact loop elimination, so applying F again would double-count it.
 *
 * X-linked males are hemizygous, so F does not touch their p/q prior; Y-linked
 * and mitochondrial founders have a single copy and are unchanged too. For a
 * person of unknown sex in a sex-linked model the prior is the mixture of the
 * two sex-specific priors, each weighted by a half. F applies to the female
 * genotypes only, so the mixture still sums to two before the half prior is
 * applied by the caller.
 */
export function founderPrior(
  mode: InheritanceMode,
  sex: Sex,
  genotype: string,
  q: number,
  founderInbreeding = 0,
): number {
  const p = 1 - q;
  const f = Math.min(1, Math.max(0, founderInbreeding));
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
      // Unknown sex: the mixture of the two sex-specific priors, with F on the
      // female reading only. Each reading is already a complete distribution
      // over its own genotype space, so the mixture sums to two; the half that
      // turns it into one proper prior over the latent sex is applied later.
      if (genotype === 'AY') return p;
      if (genotype === 'aY') return q;
      return diploid(genotype);
    case 'YLinked':
      if (sex === 'Male') return genotype === 'AY' ? p : q;
      if (sex === 'Female') return genotype === '--' ? 1 : 0;
      // Unknown sex: the female reading carries the Y-free genotype.
      if (genotype === '--') return 1;
      return genotype === 'AY' ? p : q;
    case 'Mitochondrial':
      return genotype === 'A' ? p : q;
  }
}

/** Allele frequency passed by one parent, before mutation. Missing parent = population prior. */
function passProbs(genotype: string | null, q: number): AlleleProbs {
  if (!genotype) return { A: 1 - q, a: q };
  switch (genotype) {
    case 'AA':
    case 'A':
    case 'AY':
      return { A: 1, a: 0 };
    case 'aa':
    case 'a':
    case 'aY':
      return { A: 0, a: 1 };
    case 'Aa':
      return { A: 0.5, a: 0.5 };
    default:
      return { A: 0.5, a: 0.5 };
  }
}

function mutate(probs: AlleleProbs, mu: number): AlleleProbs {
  if (mu <= 0) return probs;
  return {
    A: (1 - mu) * probs.A + mu * probs.a,
    a: (1 - mu) * probs.a + mu * probs.A,
  };
}

function autosomalKey(a: 'A' | 'a', b: 'A' | 'a'): string {
  return a === 'A' && b === 'A' ? 'AA' : a === 'a' && b === 'a' ? 'aa' : 'Aa';
}

/**
 * P(child genotype | parents), including de novo mutation in the transmitted
 * allele.
 *
 * The child's sex is read from the genotype, so a child of unknown sex is
 * transmitted as the sex its genotype implies.
 */
export function transmission(
  mode: InheritanceMode,
  childGenotype: string,
  motherGenotype: string | null,
  fatherGenotype: string | null,
  config: SolverConfig,
): number {
  const mu = config.de_novo_rate;
  const q = config.allele_freq_q;

  switch (mode) {
    case 'AutosomalDominant':
    case 'AutosomalRecessive': {
      const m = mutate(passProbs(motherGenotype, q), mu);
      const f = mutate(passProbs(fatherGenotype, q), mu);
      let prob = 0;
      const pairs: [keyof AlleleProbs, keyof AlleleProbs][] = [
        ['A', 'A'],
        ['A', 'a'],
        ['a', 'A'],
        ['a', 'a'],
      ];
      for (const [x, y] of pairs) {
        if (autosomalKey(x, y) === childGenotype) prob += m[x] * f[y];
      }
      return prob;
    }
    case 'XLinkedDominant':
    case 'XLinkedRecessive': {
      const m = mutate(passProbs(motherGenotype, q), mu);
      if (sexOfGenotype(mode, childGenotype) === 'Male') {
        if (childGenotype === 'AY') return m.A;
        if (childGenotype === 'aY') return m.a;
        return 0;
      }
      const f = mutate(passProbs(fatherGenotype, q), mu);
      if (childGenotype === 'AA') return m.A * f.A;
      if (childGenotype === 'Aa') return m.A * f.a + m.a * f.A;
      if (childGenotype === 'aa') return m.a * f.a;
      return 0;
    }
    case 'YLinked': {
      // A female carries no Y chromosome, so she transmits no Y allele at all.
      if (childGenotype === '--') return 1;
      if (childGenotype !== 'AY' && childGenotype !== 'aY') return 0;
      // The Y comes from the father. When the father is absent from the
      // pedigree his Y is unknown, not impossible, so the son draws from the
      // population prior, mutated exactly as every other mode mutates a
      // missing parent's allele.
      const father = fatherGenotype;
      if (!father || father === '--') {
        const prior = mutate(passProbs(null, q), mu);
        return childGenotype === 'AY' ? prior.A : prior.a;
      }
      const f = mutate(passProbs(father, q), mu);
      return childGenotype === 'AY' ? f.A : f.a;
    }
    case 'Mitochondrial': {
      if (childGenotype !== 'A' && childGenotype !== 'a') return 0;
      // Mitochondria come from the mother only. When the mother is absent from
      // the pedigree her mtDNA is unknown, not impossible, so the child draws
      // from the population prior — the same rule the other models use for a
      // missing parent.
      const m = mutate(passProbs(motherGenotype, q), mu);
      return childGenotype === 'A' ? m.A : m.a;
    }
  }
}

interface EnumOptions {
  /** People whose phenotype is left unconstrained. */
  ignorePhenotypes?: Set<string>;
  /** Observed marker dosages feeding the genotype likelihood, if any. */
  evidence?: MarkerEvidence[] | null;
  /** Person ids whose marginal genotype distribution is accumulated. */
  accumulate?: string[];
  /** Person ids whose joint distribution is accumulated, in order. */
  accumulateJoint?: string[];
  /** Only the likelihood is read; skip the marginals, joint and count. */
  likelihoodOnly?: boolean;
  /** Skip only the exact support count; keep the likelihood and marginals. */
  skipCounts?: boolean;
  /** MZ twin pairs, as person indices, sharing one genotype. */
  sameGenotypePairs?: Array<[number, number]>;
  /** Cap on one factor table, for pinning the partial-answer path in tests. */
  maxFactorEntries?: number;
}

/** Modes whose genotype space is split by sex. */
const SEX_LINKED_MODES = new Set<InheritanceMode>([
  'XLinkedDominant',
  'XLinkedRecessive',
  'YLinked',
]);

/**
 * Exact inference for one mode, without enumerating assignments.
 *
 * The model callbacks hold the only mode-specific knowledge: the state space,
 * the founder-or-transmission weight, and the phenotype likelihood. Peeling
 * multiplies those factors and sums people out, so the cost no longer scales
 * as `g^n`. The returned `z`, marginals and joint are the same quantities the
 * old backtracking search accumulated.
 */
function peelMode(
  mode: InheritanceMode,
  persons: Person[],
  config: SolverConfig,
  options: EnumOptions = {},
): PeelResult {
  const evidence = options.evidence ?? null;
  const model: PeelModel = {
    stateSpace: (sex) => genotypesFor(mode, sex),
    baseWeight: (sex, genotype, motherGenotype, fatherGenotype, hasParent) => {
      const weight = hasParent
        ? transmission(mode, genotype, motherGenotype, fatherGenotype, config)
        : founderPrior(
            mode,
            sex,
            genotype,
            config.allele_freq_q,
            config.founder_inbreeding ?? 0,
          );
      if (weight <= 0) return 0;

      // A person of unknown sex has both a male and a female reading, each
      // with a half prior over the latent sex. Halving leaves one proper
      // prior instead of charging the model twice for the same person.
      if (sex === 'Unknown' && SEX_LINKED_MODES.has(mode)) return weight * 0.5;
      return weight;
    },
    phenotypeWeight: (person, genotype) => {
      if (person.obligate_carrier && !hasDiseaseAllele(mode, genotype)) return 0;
      const probAffected = isAtRisk(mode, genotype)
        ? config.penetrance
        : config.phenocopy_rate;
      // An unrecorded phenotype is no evidence.
      if (person.affected === null) return 1;
      return person.affected ? probAffected : 1 - probAffected;
    },
    genotypeWeight:
      evidence && evidence.length > 0
        ? (person, genotype) => evidenceLikelihood(mode, person.sex, genotype, evidence, person.id)
        : undefined,
    logGenotypeWeight:
      evidence && evidence.length > 0
        ? (person, genotype) =>
            logEvidenceLikelihood(mode, person.sex, genotype, evidence, person.id)
        : undefined,
  };
  return peel(persons, model, options);
}

function genotypeLabel(mode: InheritanceMode, genotype: string): string {
  switch (mode) {
    case 'AutosomalDominant':
    case 'AutosomalRecessive':
      return genotype;
    case 'XLinkedDominant':
    case 'XLinkedRecessive':
      if (genotype === 'AY') return 'XᴬY';
      if (genotype === 'aY') return 'XᵃY';
      return genotype === 'AA' ? 'XᴬXᴬ' : genotype === 'Aa' ? 'XᴬXᵃ' : 'XᵃXᵃ';
    case 'YLinked':
      if (genotype === '--') return '—';
      return genotype === 'AY' ? 'Yᴬ' : 'Yᵃ';
    case 'Mitochondrial':
      return genotype === 'A' ? 'mtᴬ' : 'mtᵃ';
  }
}

function blameText(persons: Person[], conflictIds: string[]): string {
  const byId = new Map(persons.map((p) => [p.id, p]));
  return conflictIds
    .map((id) => byId.get(id))
    .filter((p): p is Person => Boolean(p))
    .map((p) => `${p.label} (${phenotypeLabel(p)})`)
    .join(', ');
}

function specificHint(
  mode: InheritanceMode,
  persons: Person[],
  conflictIds: string[],
): string | null {
  const byId = new Map(persons.map((p) => [p.id, p]));
  const conflicts = conflictIds
    .map((id) => byId.get(id))
    .filter((p): p is Person => Boolean(p));

  if (mode === 'AutosomalDominant') {
    const child = conflicts.find((p) => {
      const mother = p.mother_id ? byId.get(p.mother_id) : undefined;
      const father = p.father_id ? byId.get(p.father_id) : undefined;
      return isAffected(p) && mother && father && isUnaffected(mother) && isUnaffected(father);
    });
    if (child) {
      const mother = byId.get(child.mother_id!)!;
      const father = byId.get(child.father_id!)!;
      return `${child.label} is affected although both parents (${father.label} and ${mother.label}) are unaffected, and a dominant allele cannot appear from nothing.`;
    }
  }

  if (mode === 'XLinkedDominant') {
    const son = conflicts.find((p) => {
      const mother = p.mother_id ? byId.get(p.mother_id) : undefined;
      return isAffected(p) && p.sex === 'Male' && mother && isUnaffected(mother);
    });
    if (son) {
      return `${son.label} is an affected son of an unaffected mother (${byId.get(son.mother_id!)!.label}); an X-linked dominant allele would have made her affected too.`;
    }
  }

  if (mode === 'XLinkedRecessive') {
    const daughter = conflicts.find((p) => {
      const father = p.father_id ? byId.get(p.father_id) : undefined;
      return isAffected(p) && p.sex === 'Female' && father && isUnaffected(father);
    });
    if (daughter) {
      return `${daughter.label} is an affected daughter of an unaffected father (${byId.get(daughter.father_id!)!.label}), but she must inherit one X from him.`;
    }
  }

  if (mode === 'YLinked') {
    const female = conflicts.find((p) => isAffected(p) && p.sex === 'Female');
    if (female) return `${female.label} is affected but is not male; a Y-linked trait cannot be carried by a female.`;
    const son = conflicts.find((p) => {
      const father = p.father_id ? byId.get(p.father_id) : undefined;
      return isAffected(p) && p.sex === 'Male' && father && isUnaffected(father);
    });
    if (son) {
      return `${son.label} is an affected son of an unaffected father (${byId.get(son.father_id!)!.label}), yet a son inherits his Y from his father.`;
    }
  }

  if (mode === 'Mitochondrial') {
    const affected = conflicts.find((p) => {
      const mother = p.mother_id ? byId.get(p.mother_id) : undefined;
      return isAffected(p) && mother && isUnaffected(mother);
    });
    if (affected) {
      return `${affected.label} is affected while the mother (${byId.get(affected.mother_id!)!.label}) is unaffected; mitochondrial DNA comes from the mother.`;
    }
  }

  if (mode === 'AutosomalRecessive') {
    const child = conflicts.find((p) => {
      const mother = p.mother_id ? byId.get(p.mother_id) : undefined;
      const father = p.father_id ? byId.get(p.father_id) : undefined;
      return isUnaffected(p) && mother && father && isAffected(mother) && isAffected(father);
    });
    if (child) {
      return `${child.label} is unaffected although both parents are affected; two affected recessive parents can only pass disease alleles.`;
    }
  }

  return null;
}

/**
 * The largest assignment count both engines can print exactly.
 *
 * Both engines count through an IEEE double (`number` in TypeScript, an
 * `f64` elimination rounded into a `u64` in Rust), so the count is exact only
 * up to 2^53. The explanation therefore stops quoting a number at the limit,
 * in both engines, rather than letting the two disagree about the last digits.
 */
export const MAX_EXACT_ASSIGNMENTS = 2 ** 53;

/** A count for prose: exact below 2^53, a lower bound above it. */
export function formatValidAssignments(count: number): string {
  return count >= MAX_EXACT_ASSIGNMENTS ? '> 9e15' : count.toLocaleString('en-US');
}

/**
 * How far the conflict ids can be trusted.
 *
 * `tested` means the ids are the phenotypes the search tested (or no
 * attribution was needed). The others each explain why the ids are not a
 * tested minimal set, and each has its own sentence in the explanation.
 */
type ConflictCaveat = 'tested' | 'budget' | 'size' | 'markers';

function explanationFor(
  report: Pick<
    ModeReport,
    'tooComplex' | 'strictFeasible' | 'currentFeasible' | 'conflicts' | 'validAssignments'
  >,
  mode: InheritanceMode,
  persons: Person[],
  config: SolverConfig,
  caveat: ConflictCaveat = 'tested',
): string {
  const status = modeStatusOf(report);
  const rule = MODES.find((m) => m.id === mode)?.rule ?? '';
  const blamed = blameText(persons, report.conflicts);
  const hint = specificHint(mode, persons, report.conflicts);
  // Dropping the marker calls made the strict solve feasible, so the
  // phenotypes alone are consistent: blaming them would be false.
  const conflictSentence =
    caveat === 'markers'
      ? 'The observed phenotypes are consistent with a genotype assignment, but none satisfies them together with the declared marker calls under full penetrance. The marker calls force the contradiction.'
      : hint
        ? `The observed phenotypes force a genetic contradiction under full penetrance. ${hint}`
        : blamed
          ? `The observed phenotypes force a genetic contradiction under full penetrance. The individuals whose phenotypes force the contradiction are ${blamed}.`
          : 'No genotype assignment satisfies every observed phenotype under full penetrance.';
  // Said only when the attribution is not a tested minimal set, so the reader
  // knows how far the names can be trusted.
  const caveatSentence =
    caveat === 'budget'
      ? ' The conflict attribution is approximate: the relaxation budget ran out before every candidate phenotype was tested.'
      : caveat === 'size'
        ? ' The conflict attribution is approximate: the pedigree is too large for the pairwise search, so no pair of phenotypes was tested.'
        : '';

  if (report.strictFeasible) {
    if (status === 'RuledOut') {
      // Full penetrance can explain the phenotypes, but the configured model
      // cannot (zero penetrance on an affected person, say). Saying the
      // assignment is "consistent" alone read as a verdict the status denies.
      return `${rule} A complete genotype assignment is consistent with the observed phenotypes under full penetrance (${formatValidAssignments(report.validAssignments)} valid configurations), but the mode is ruled out under the configured parameters.${caveatSentence}`;
    }
    return `${rule} At least one complete genotype assignment is consistent with the observed phenotypes under full penetrance (${formatValidAssignments(report.validAssignments)} valid configurations).`;
  }
  if (status === 'PossibleWithIncompletePenetranceOrDeNovo') {
    return `${conflictSentence} It becomes possible only when incomplete penetrance (${formatPercent(config.penetrance)}), phenocopies (${formatPercent(config.phenocopy_rate)}) or de novo mutation (${formatPercent(config.de_novo_rate)}) are allowed.${caveatSentence}`;
  }
  return `${conflictSentence} ${rule}${caveatSentence}`;
}

/**
 * Which of two partners is recorded as the mother of a shared child.
 *
 * `true` means the first is the mother, `false` the second, `null` when no
 * child records a role or the children disagree. The recorded role is the only
 * fact that settles who transmits what; inferring it from sex or genotype
 * invents evidence the pedigree does not have.
 */
function sharedChildMother(persons: Person[], a: string, b: string): boolean | null {
  // An empty id is no person: matching a child's empty parent id would report
  // a parental role that the rest of the engine reads as no link.
  if (!a || !b) return null;
  let role: boolean | null = null;
  for (const child of persons) {
    let candidate: boolean | null = null;
    if (child.mother_id === a && child.father_id === b) candidate = true;
    else if (child.mother_id === b && child.father_id === a) candidate = false;
    if (candidate === null) continue;
    if (role === null) role = candidate;
    else if (role !== candidate) return null;
  }
  return role;
}

function childRiskFor(
  mode: InheritanceMode,
  config: SolverConfig,
  joint: Map<string, number>,
  aIsMother: boolean | null,
  personA: Person,
  personB: Person,
): ChildRisk {
  const empty: ChildRisk = { son: 0, daughter: 0, carrierSon: 0, carrierDaughter: 0 };
  // Two known men, or two known women, are not a couple that can have a child.
  // The pedigree is warned about, but no offspring risk is invented for it.
  if (!canBePartners(personA.sex, personB.sex)) return empty;

  // A recorded parental role settles who is the mother for every joint entry.
  // Without one, sex settles it when known; when both sexes are unknown, a
  // sex-linked genotype settles it entry by entry (AY is a father, Aa a
  // mother, and a both-male or both-female pairing cannot reproduce, so it
  // contributes nothing). For the other models the genotype says nothing
  // about sex, so both assignments carry half the weight each. For sex-linked
  // models each partner's joint states are restricted to genotypes their role
  // can actually hold: a mother has no Y, a father has one.
  const bothUnknown = personA.sex === 'Unknown' && personB.sex === 'Unknown';
  const sexLinked =
    mode === 'XLinkedDominant' || mode === 'XLinkedRecessive' || mode === 'YLinked';
  const declaredAMother =
    personA.sex === 'Female' || (personA.sex === 'Unknown' && personB.sex === 'Male');
  const roleCompatible = (motherGeno: string, fatherGeno: string) =>
    !sexLinked ||
    (sexOfGenotype(mode, motherGeno) === 'Female' &&
      sexOfGenotype(mode, fatherGeno) === 'Male');
  const contributions: Array<{ motherGeno: string; fatherGeno: string; weight: number }> = [];
  for (const [key, weight] of joint) {
    const parts = key.split('|');
    if (parts.length !== 2) continue;
    const genotypeA = at(parts, 0);
    const genotypeB = at(parts, 1);
    if (aIsMother !== null) {
      const motherGeno = aIsMother ? genotypeA : genotypeB;
      const fatherGeno = aIsMother ? genotypeB : genotypeA;
      if (roleCompatible(motherGeno, fatherGeno)) {
        contributions.push({ motherGeno, fatherGeno, weight });
      }
    } else if (bothUnknown && sexLinked) {
      const sexA = sexOfGenotype(mode, genotypeA);
      const sexB = sexOfGenotype(mode, genotypeB);
      if (sexA === 'Female' && sexB === 'Male') {
        contributions.push({ motherGeno: genotypeA, fatherGeno: genotypeB, weight });
      } else if (sexA === 'Male' && sexB === 'Female') {
        contributions.push({ motherGeno: genotypeB, fatherGeno: genotypeA, weight });
      }
    } else if (bothUnknown) {
      contributions.push(
        { motherGeno: genotypeA, fatherGeno: genotypeB, weight: weight / 2 },
        { motherGeno: genotypeB, fatherGeno: genotypeA, weight: weight / 2 },
      );
    } else {
      const motherGeno = declaredAMother ? genotypeA : genotypeB;
      const fatherGeno = declaredAMother ? genotypeB : genotypeA;
      if (roleCompatible(motherGeno, fatherGeno)) {
        contributions.push({ motherGeno, fatherGeno, weight });
      }
    }
  }
  const total = contributions.reduce((sum, entry) => sum + entry.weight, 0);
  if (total <= 0) return empty;

  const accumulate = (childSex: 'Male' | 'Female') => {
    let affected = 0;
    let carrier = 0;
    for (const { motherGeno, fatherGeno, weight } of contributions) {
      const share = weight / total;
      for (const childGenotype of genotypesFor(mode, childSex)) {
        const prob = transmission(mode, childGenotype, motherGeno, fatherGeno, config);
        if (prob <= 0) continue;
        const risk = isAtRisk(mode, childGenotype);
        affected += share * prob * (risk ? config.penetrance : config.phenocopy_rate);
        if (isCarrier(mode, childGenotype)) carrier += share * prob;
      }
    }
    return { affected: Math.min(1, affected), carrier: Math.min(1, carrier) };
  };

  const son = accumulate('Male');
  const daughter = accumulate('Female');
  return {
    son: son.affected,
    daughter: daughter.affected,
    carrierSon: son.carrier,
    carrierDaughter: daughter.carrier,
  };
}

interface ParentRoles {
  mother: boolean;
  father: boolean;
}

/**
 * The parental roles each person is recorded in, read from the child links.
 *
 * A person can be recorded as a mother, as a father, or (in a malformed
 * pedigree) as both. An id only counts as a role when it refers to someone who
 * is actually in the pedigree.
 */
function parentRolesById(persons: Person[]): Map<string, ParentRoles> {
  const ids = new Set(persons.map((p) => p.id));
  const roles = new Map<string, ParentRoles>();
  const record = (id: string | null | undefined, role: 'mother' | 'father') => {
    if (!id || !ids.has(id)) return;
    const entry = roles.get(id) ?? { mother: false, father: false };
    entry[role] = true;
    roles.set(id, entry);
  };
  for (const person of persons) {
    record(person.mother_id, 'mother');
    record(person.father_id, 'father');
  }
  return roles;
}

/** The sex a person's parental roles fix, when they fix one. */
function sexFromRoles(roles: ParentRoles | undefined): Sex | null {
  if (!roles) return null;
  if (roles.mother && !roles.father) return 'Female';
  if (roles.father && !roles.mother) return 'Male';
  return null;
}

/**
 * Read the pedigree with every single-role parent's sex fixed by that role.
 *
 * A mother is a woman and a father is a man: an unknown-sex person listed as a
 * father must get the male genotype space, not the mixed one, and the same
 * holds for the founder prior. Someone recorded in both roles has no fixed sex
 * to read, so their declared sex is kept and the conflict is warned about.
 */
export function normaliseParentSexes(persons: Person[]): Person[] {
  const roles = parentRolesById(persons);
  return persons.map((person) => {
    const sex = sexFromRoles(roles.get(person.id));
    return sex && sex !== person.sex ? { ...person, sex } : person;
  });
}

/**
 * Whether two MZ twins' effective sexes contradict one zygote.
 *
 * Sex is read the way the solver reads it, through the parental role: a twin
 * listed as a father is a man even when their declared sex is unknown. The
 * hint beside a twin link must agree with the model that downgrades the pair
 * to DZ, not with the raw form values.
 */
export function mzTwinSexConflict(a: Person, b: Person, persons: Person[]): boolean {
  const effective = new Map(
    normaliseParentSexes(persons).map((person) => [person.id, person.sex]),
  );
  const aSex = effective.get(a.id) ?? a.sex;
  const bSex = effective.get(b.id) ?? b.sex;
  return aSex !== 'Unknown' && bSex !== 'Unknown' && aSex !== bSex;
}

/**
 * Whether to show the sex-conflict hint beside a twin link.
 *
 * The model reads a pair as MZ only when *both* twins declare it; a
 * half-declared pair is DZ, and DZ twins may be a brother and a sister. Asking
 * `mzTwinSexConflict` off one side's declaration would warn about a conflict
 * the solver does not have.
 */
export function mzTwinSexConflictHint(a: Person, b: Person, persons: Person[]): boolean {
  return a.twin?.zygosity === 'MZ' && b.twin?.zygosity === 'MZ' && mzTwinSexConflict(a, b, persons);
}

/** One effective twin link: the zygosity is what the solver actually uses. */
export interface TwinPair {
  a: string;
  b: string;
  zygosity: TwinZygosity;
}

export interface TwinLinks {
  pairs: TwinPair[];
  warnings: string[];
}

const personName = (person: Person): string => person.label || person.id;

/**
 * The twin links the model can use, and every problem with the recorded ones.
 *
 * A twin link is symmetric: both twins record each other. A one-sided link, a
 * link to someone who is not in the pedigree, or one person claimed by several
 * "twins" is not a pair, so it is warned about and left out. Monozygotic (MZ)
 * twins share one genotype; dizygotic (DZ) twins are ordinary full siblings.
 *
 * Two data errors keep the link but change its reading:
 * - opposite recorded sexes cannot be one zygote, so MZ is read as DZ (a
 *   sex-linked model would otherwise be made impossible by a typo);
 * - a pair that disagrees about zygosity is read as DZ.
 *
 * Different recorded parents is warned about; an MZ link is then refused,
 * because one zygote cannot have two parentages (a DZ pair keeps both). A pair
 * that is also a couple is refused as twins for the same reason: the two
 * relations contradict.
 */
export function twinLinks(persons: Person[], couples: CouplePair[] = []): TwinLinks {
  const warnings: string[] = [];
  // Duplicate ids are malformed, but until the refusal reaches every caller
  // both engines must resolve them the same way: the last record wins, as in
  // Rust's `last_by_id`.
  const byId = new Map<string, Person>();
  for (const person of persons) byId.set(person.id, person);
  const coupleKeys = new Set(
    couples
      .filter((pair) => Array.isArray(pair) && pair.length === 2)
      .map(([a, b]) => pairMemoKey(a, b)),
  );
  const arePartners = (a: Person, b: Person): boolean => {
    // The Rust twin check returns false for empty ids; without this, a person
    // with id "" matched every child whose parent id was "".
    if (!a.id || !b.id) return false;
    if (coupleKeys.has(pairMemoKey(a.id, b.id))) return true;
    return persons.some(
      (child) =>
        (child.mother_id === a.id && child.father_id === b.id) ||
        (child.mother_id === b.id && child.father_id === a.id),
    );
  };

  // Everyone who names a given co-twin, in chart order.
  const claims = new Map<string, Person[]>();
  for (const person of persons) {
    const twinId = person.twin?.id;
    if (!twinId) continue;
    if (twinId === person.id) {
      warnings.push(`${personName(person)} is recorded as their own twin.`);
      continue;
    }
    if (!byId.has(twinId)) {
      warnings.push(
        `${personName(person)} references a twin that is not in the pedigree (${twinId}).`,
      );
      continue;
    }
    claims.set(twinId, [...(claims.get(twinId) ?? []), person]);
  }
  // One person claimed by several is not a pair: warn once per claimed person.
  for (const person of persons) {
    const claimants = claims.get(person.id) ?? [];
    if (claimants.length < 2) continue;
    warnings.push(
      `${personName(person)} is recorded as the twin of more than one person (${claimants.map(personName).join(', ')}).`,
    );
  }

  const pairs: TwinPair[] = [];
  const seen = new Set<string>();
  for (const person of persons) {
    const twinId = person.twin?.id;
    if (!twinId || twinId === person.id) continue;
    const twin = byId.get(twinId);
    if (!twin) continue;
    // An empty id is no person: the claims phase reads "" as no twin, so an
    // empty-id record never forms a pair the solver could use.
    if (!person.id || !twin.id) continue;
    if (twin.twin?.id !== person.id) {
      warnings.push(
        `${personName(person)} is recorded as the twin of ${personName(twin)}, but ${personName(twin)} does not record ${personName(person)} as a twin.`,
      );
      continue;
    }
    // Several claims on either end were already reported above.
    if ((claims.get(person.id)?.length ?? 0) > 1 || (claims.get(twin.id)?.length ?? 0) > 1) {
      continue;
    }
    const key = pairMemoKey(person.id, twin.id);
    if (seen.has(key)) continue;
    seen.add(key);

    if (arePartners(person, twin)) {
      warnings.push(
        `${personName(person)} and ${personName(twin)} are recorded as twins but also as partners.`,
      );
      continue;
    }

    let zygosity: TwinZygosity = 'DZ';
    if (person.twin?.zygosity === 'MZ' && twin.twin?.zygosity === 'MZ') {
      zygosity = 'MZ';
    } else if ((person.twin?.zygosity === 'MZ') !== (twin.twin?.zygosity === 'MZ')) {
      warnings.push(
        `${personName(person)} and ${personName(twin)} disagree about whether they are monozygotic; read as dizygotic.`,
      );
    }

    // One zygote has one sex. Opposite recorded sexes are a data error, so the
    // pair is read as DZ instead of making every sex-linked model impossible.
    if (
      zygosity === 'MZ' &&
      person.sex !== 'Unknown' &&
      twin.sex !== 'Unknown' &&
      person.sex !== twin.sex
    ) {
      warnings.push(
        `${personName(person)} and ${personName(twin)} are recorded as monozygotic twins but have different sexes; read as dizygotic.`,
      );
      zygosity = 'DZ';
    }

    // An MZ pair is one zygote from one conception. Two recorded parentages
    // contradict that, and modelling the equality while keeping only one
    // member's transmission would silently drop the other's parents, so the
    // MZ link is refused (like a pair that is also a couple). DZ twins are
    // ordinary siblings: each is transmitted from its own recorded parents.
    // An empty id is no parent, the rule the peeling and partner walks use:
    // compare the effective parent so "" and null/absent read as the same.
    if (
      (person.mother_id || null) !== (twin.mother_id || null) ||
      (person.father_id || null) !== (twin.father_id || null)
    ) {
      warnings.push(
        `${personName(person)} and ${personName(twin)} are recorded as twins but do not share the same parents.`,
      );
      if (zygosity === 'MZ') continue;
    }

    pairs.push({ a: person.id, b: twin.id, zygosity });
  }
  return { pairs, warnings };
}

export function validatePedigree(persons: Person[], couples: CouplePair[] = []): string[] {
  const warnings: string[] = [];
  const ids = new Set<string>();
  for (const p of persons) {
    if (!p.id) warnings.push('An individual is missing an id.');
    if (ids.has(p.id)) warnings.push(`Duplicate individual id: ${p.id}.`);
    ids.add(p.id);
  }
  const byIdForSex = new Map(persons.map((p) => [p.id, p]));
  for (const p of persons) {
    for (const parentId of [p.mother_id, p.father_id]) {
      if (parentId && !ids.has(parentId)) {
        warnings.push(`${p.label || p.id} references a parent that is not in the pedigree (${parentId}).`);
      }
    }
    if (p.mother_id && p.mother_id === p.father_id) {
      warnings.push(`${p.label || p.id} has the same person listed as both parents.`);
    }
    // Two men, or two women, cannot reproduce, so a child cannot have two
    // parents of the same sex.
    if (p.mother_id && p.father_id) {
      const mother = byIdForSex.get(p.mother_id);
      const father = byIdForSex.get(p.father_id);
      if (
        mother &&
        father &&
        !canBePartners(mother.sex, father.sex)
      ) {
        warnings.push(
          `${p.label || p.id} has two ${mother.sex === 'Male' ? 'male' : 'female'} parents (${mother.label} and ${father.label}), which cannot reproduce.`,
        );
      }
    }
  }

  // A parental role fixes sex; a person recorded in two roles, or in one
  // that contradicts the sex on their record, is a data-entry conflict the
  // user should see before trusting the solve.
  const rolesById = parentRolesById(persons);
  for (const p of persons) {
    const roles = rolesById.get(p.id);
    if (!roles) continue;
    const name = p.label || p.id;
    if (roles.mother && roles.father) {
      warnings.push(`${name} is recorded as both a mother and a father.`);
    } else if (roles.mother && p.sex === 'Male') {
      warnings.push(`${name} is recorded as a mother but is male.`);
    } else if (roles.father && p.sex === 'Female') {
      warnings.push(`${name} is recorded as a father but is female.`);
    }
  }

  // An explicit partner link is a claim that these two are a couple, and a
  // couple that cannot reproduce is the same contradiction as a child with two
  // same-sex parents - say it even when no child has been recorded yet.
  for (const pair of couples) {
    // An empty id is no couple: the model skips these too.
    if (!Array.isArray(pair) || pair.length !== 2 || !pair[0] || !pair[1]) continue;
    const a = byIdForSex.get(pair[0]);
    const b = byIdForSex.get(pair[1]);
    if (!a || !b || a.id === b.id) continue;
    if (!canBePartners(a.sex, b.sex)) {
      warnings.push(
        `${a.label || a.id} and ${b.label || b.id} are linked as partners but cannot reproduce.`,
      );
    }
  }

  // Twin links are validated as a graph of their own: symmetry, one co-twin,
  // shared parents, not a couple, and one sex for MZ. The same function gives
  // the inference layer the pairs it may model, so warnings and maths agree.
  // Sex is read the way the solver reads it - through the parental role - so a
  // father listed as unknown is a man here too; validating the declared sexes
  // instead let the warning and the model disagree about one pair.
  warnings.push(...twinLinks(normaliseParentSexes(persons), couples).warnings);

  // Cycle detection through the one shared check in relationships.ts (also
  // iterative, so a multi-thousand-generation chain cannot overflow the call
  // stack). The warning keeps its established wording; the shared check's
  // loop-naming text is for importers, which throw it.
  if (parentCycleProblem(persons)) {
    warnings.push('The parent links contain a cycle; parentage must form a directed acyclic graph.');
  }
  return warnings;
}

/**
 * The individuals blamed for a contradiction, and how much the list can be
 * trusted.
 *
 * A caveat other than `tested` means the ids are a fallback list, not a
 * tested attribution: the search stopped before it could name the set.
 */
interface ConflictAttribution {
  ids: string[];
  caveat: ConflictCaveat;
}

/**
 * Find the smallest set of phenotypes that makes the pedigree infeasible.
 *
 * A single relaxed solve per person finds every person whose phenotype
 * is individually load-bearing. When no single phenotype is enough — for
 * instance two affected daughters, each of whom needs her own father to be
 * affected — the search widens to pairs, so the contradiction is still named
 * instead of being reported as a bare "no genotype assignment".
 *
 * The search is bounded: at most `maxRelaxations` solves per model, and
 * the pairwise stage only runs on pedigrees small enough to afford it. When
 * the budget runs out, or the pair stage is skipped, the affected people are
 * returned as a best guess, with a caveat so the explanation can say so.
 */
function findConflicts(
  mode: InheritanceMode,
  persons: Person[],
  strictConfig: SolverConfig,
  strictZ: number,
  evidence: MarkerEvidence[] | null = null,
  maxRelaxations = MAX_RELAXATIONS,
  sameGenotypePairs: Array<[number, number]> = [],
): ConflictAttribution {
  // `strictZ` is a log likelihood: finite means at least one assignment.
  if (Number.isFinite(strictZ) || persons.length === 0) {
    return { ids: [], caveat: 'tested' };
  }

  let budget = maxRelaxations;
  /** True once a solve was asked for after the budget had run out. */
  let exhausted = false;
  const feasibleWithout = (ignored: Set<string>, markerEvidence: MarkerEvidence[] | null) => {
    if (budget <= 0) {
      exhausted = true;
      return false;
    }
    budget -= 1;
    // Only feasibility is read, so the peel may skip its extras.
    return Number.isFinite(
      peelMode(mode, persons, strictConfig, {
        ignorePhenotypes: ignored,
        evidence: markerEvidence,
        likelihoodOnly: true,
        sameGenotypePairs,
      }).logZ,
    );
  };
  const affectedIds = () => persons.filter(isAffected).map((p) => p.id);

  // Stage one: a single phenotype carries the contradiction.
  const singles: string[] = [];
  for (const p of persons) {
    if (feasibleWithout(new Set([p.id]), evidence)) singles.push(p.id);
  }
  if (singles.length) return { ids: singles, caveat: 'tested' };
  if (exhausted || budget <= 0) return { ids: affectedIds(), caveat: 'budget' };

  // Stage two: no single phenotype is enough, so look for a pair.
  if (persons.length > MAX_PAIR_SEARCH_SIZE) {
    return { ids: affectedIds(), caveat: 'size' };
  }
  const affected = persons.filter(isAffected);
  const candidates = affected.length ? affected : persons;
  const pairs: string[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      if (
        feasibleWithout(new Set([at(candidates, i).id, at(candidates, j).id]), evidence)
      ) {
        pairs.push(at(candidates, i).id, at(candidates, j).id);
      }
    }
  }
  if (pairs.length) {
    return { ids: [...new Set(pairs)], caveat: exhausted ? 'budget' : 'tested' };
  }
  // Stage three: no tested phenotype set restored feasibility. When marker
  // calls are declared, one solve without them separates the causes: if it is
  // feasible, the phenotypes alone are consistent and the markers are what
  // make the pedigree impossible.
  const markerConflict =
    evidence !== null && evidence.length > 0 && !exhausted
      ? feasibleWithout(new Set(), [])
      : false;
  return {
    ids: candidates.map((p) => p.id),
    caveat: exhausted ? 'budget' : markerConflict ? 'markers' : 'tested',
  };
}

/**
 * The individuals whose phenotypes carry evidence about the mode of
 * inheritance.
 *
 * Someone with no parent and no child inside the pedigree — an unrelated
 * visitor, or a married-in spouse with no descendants — carries no information
 * about how the trait is inherited. Their phenotype still matters for
 * *who is affected*, but it would otherwise penalise or reward a model purely
 * because of how it treats a lone unaffected person, which is not evidence
 * about segregation at all.
 *
 * The likelihood of the model comparison is therefore taken over the connected
 * structure only. The implementation relies on the fact that leaving a
 * person's phenotype unconstrained makes their contribution to the likelihood
 * exactly one: the genotype priors and the transmission probabilities each sum
 * to one over the genotype space.
 */
export function corePhenotypeIds(persons: Person[], couples: CouplePair[] = []): Set<string> {
  const ids = new Set(persons.map((p) => p.id));
  const core = new Set<string>();
  for (const p of persons) {
    if (p.mother_id && ids.has(p.mother_id)) {
      core.add(p.id);
      core.add(p.mother_id);
    }
    if (p.father_id && ids.has(p.father_id)) {
      core.add(p.id);
      core.add(p.father_id);
    }
  }
  // A mutual MZ twin link is a genetic relationship too: monozygotic twins
  // share one genotype, so their phenotypes are segregation evidence even when
  // they have no parent or child in the chart. DZ twins are ordinary siblings
  // and only connect through their parents, which the loop above already
  // covers. The validator is the one place that decides what counts as an MZ
  // pair, so a refused link (one-sided, a couple, different parents) never
  // connects anyone here either.
  for (const pair of twinLinks(persons, couples).pairs) {
    if (pair.zygosity !== 'MZ') continue;
    core.add(pair.a);
    core.add(pair.b);
  }
  return core;
}

function posteriorFor(
  mode: InheritanceMode,
  person: Person,
  marginal: Map<string, number> | undefined,
  total: number,
): IndividualPosterior {
  const posteriors: GenotypeProbability[] = genotypesFor(mode, person.sex).map((genotype) => ({
    genotype,
    label: genotypeLabel(mode, genotype),
    prob: total > 0 ? (marginal?.get(genotype) ?? 0) / total : 0,
    atRisk: isAtRisk(mode, genotype),
    carrier: isCarrier(mode, genotype),
  }));
  return {
    id: person.id,
    label: person.label,
    posteriors,
    carrierRisk: posteriors.reduce((sum, g) => sum + (g.carrier ? g.prob : 0), 0),
  };
}

/**
 * Read the marker records a pedigree payload carries as evidence.
 *
 * A dosage the model cannot represent, or one attached to a person who is not
 * in the pedigree, is dropped: a malformed call must never silently rule a
 * model out. A likelihood table is capped at three entries and keeps only
 * finite non-negative values at their own indices; an unknown person's table is
 * dropped, and a table whose every entry is unusable is kept as "no
 * observation" for that person rather than falling back to their dosage. A
 * record left with neither a usable call nor a usable table is dropped whole
 * rather than acting as a factor of one. The Rust engine applies the same
 * filter, so the two engines agree on the same payload.
 */
function evidenceFromInput(input: PedigreeInput, persons: Person[]): MarkerEvidence[] {
  // The Wasm boundary sanitises a malformed list before Rust sees it; the
  // reference engine must read the same payload the same way instead of
  // throwing on a non-array or on a null record inside an array.
  const records = Array.isArray(input.marker_evidence) ? input.marker_evidence : [];
  const known = new Set(persons.map((person) => person.id));
  const evidence: MarkerEvidence[] = [];

  for (const record of records) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    const observations = new Map<string, number>();
    for (const [id, value] of Object.entries(record.observed_dosages ?? {})) {
      if (!known.has(id) || !isDiseaseDosage(value)) continue;
      observations.set(id, value);
    }
    // The table is indexed by disease-copy count, so a value keeps its
    // position: only the first three can ever be read, and an entry that is
    // not a finite non-negative number is left out at its own index. Compacting
    // would move every later value to the wrong genotype. A declared table is
    // kept even when every entry is unusable: it is then no observation for
    // this person, never a fallback to their dosage.
    const likelihoods = new Map<string, number[]>();
    for (const [id, values] of Object.entries(record.likelihoods ?? {})) {
      if (!known.has(id) || !Array.isArray(values)) continue;
      const length = Math.min(values.length, 3);
      if (length === 0) continue;
      const kept: number[] = [];
      for (let index = 0; index < length; index += 1) {
        const value = values[index];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) kept[index] = value;
      }
      likelihoods.set(id, kept);
    }
    if (observations.size === 0 && likelihoods.size === 0) continue;
    const errorRates = new Map<string, number>();
    for (const [id, rate] of Object.entries(record.error_rates ?? {})) {
      if (!observations.has(id)) continue;
      // An unreadable per-call rate is no rate at all, so the batch error rate
      // stays the only one for this person. The Wasm boundary drops the same
      // entries; mapping them to 0 would claim a perfect assay on one engine
      // and fall back on the other.
      if (typeof rate !== 'number' || !Number.isFinite(rate)) continue;
      errorRates.set(id, normaliseErrorRate(rate));
    }
    evidence.push({
      markerId: record.marker_id ?? 'declared marker',
      diseaseAllele: 'ALT',
      errorRate: normaliseErrorRate(record.error_rate ?? 0),
      observations,
      ...(errorRates.size > 0 ? { errorRates } : {}),
      ...(likelihoods.size > 0 ? { likelihoods } : {}),
    });
  }
  return evidence;
}

export interface AnalyzeOptions {
  /**
   * Observed marker dosages, already reduced by `evidence.ts`. Null keeps the
   * previous behaviour: the phenotype is the only evidence the model sees.
   */
  evidence?: MarkerEvidence[] | null;
  /**
   * Recompute only the selection-dependent sections from an already-solved
   * report.
   *
   * `base` must be the report this same input produced without a target
   * individual. The per-mode graph evidence, posteriors, likelihoods, model
   * posterior and warnings are copied from it unchanged; only the target's
   * genotype posterior, the couple's offspring risk and the target model
   * posterior are solved again. Selecting a person therefore never repeats
   * the strict solve or the conflict search.
   */
  targetOnlyOf?: AnalysisReport;
  /**
   * Relaxed solves a conflict search may spend before it gives up. Defaults
   * to `MAX_RELAXATIONS`; the attribution is then reported as approximate.
   * Exposed so a caller can bound the cost, and so the exhausted branch is
   * testable without a 240-person pedigree.
   */
  conflictBudget?: number;
  /**
   * Cap on one factor table, for tests that pin the partial-answer path.
   *
   * The production default is `MAX_FACTOR_ENTRIES` in `peeling.ts`, chosen
   * from memory. Lowering it makes a modest pedigree report TooComplex, which
   * is the only way to exercise that branch without a pathological chart.
   */
  maxFactorEntries?: number;
}

/** The selected person's genotype posterior, from one peel's target marginal. */
function targetReportFor(
  mode: InheritanceMode,
  targetId: string,
  targetPerson: Person,
  marginal: Map<string, number> | undefined,
  marginalTotal: number,
): NonNullable<ModeReport['target']> {
  const posteriors: GenotypeProbability[] = genotypesFor(mode, targetPerson.sex).map(
    (genotype) => ({
      genotype,
      label: genotypeLabel(mode, genotype),
      prob: marginalTotal > 0 ? (marginal?.get(genotype) ?? 0) / marginalTotal : 0,
      atRisk: isAtRisk(mode, genotype),
      carrier: isCarrier(mode, genotype),
    }),
  );
  return {
    id: targetId,
    posteriors,
    carrierRisk: posteriors.reduce((sum, g) => sum + (g.carrier ? g.prob : 0), 0),
  };
}

/** The couple's offspring risk, from one peel's joint distribution. */
function coupleFor(
  mode: InheritanceMode,
  config: SolverConfig,
  persons: Person[],
  joint: Map<string, number>,
  targetId: string,
  targetPerson: Person,
  partner: Person,
): NonNullable<ModeReport['couple']> {
  return {
    partnerId: partner.id,
    childRisk: childRiskFor(
      mode,
      config,
      joint,
      sharedChildMother(persons, targetId, partner.id),
      targetPerson,
      partner,
    ),
  };
}

/**
 * The selected person's own evidence, normalised across the models the family
 * has not ruled out.
 *
 * Someone outside the connected structure has no segregation evidence, so
 * their weights are uniform over the feasible models. This is deliberately not
 * computed for everyone: each score costs a full solve, and the value is only
 * shown for the open screen.
 */
function targetModelPosteriorFor(
  modes: InheritanceMode[],
  modeReports: ModeReport[],
  targetId: string | null,
  targetPerson: Person | undefined,
  core: Set<string>,
  targetLogs: Map<InheritanceMode, number>,
): TargetModelPosterior[] {
  if (!targetId || !targetPerson) return [];
  const informative = core.has(targetId);
  const entries = modes.map((mode) => {
    const report = modeReports.find((r) => r.mode === mode);
    // "The models the family has not ruled out" is the documented gate, so a
    // ruled-out mode gets no weight even if the core-only likelihood is finite.
    if (!report || !report.currentFeasible) {
      return { mode, logEvidence: Number.NEGATIVE_INFINITY };
    }
    // A refused selection leaves `targetLogs` unset for its mode. Reading that
    // as 0 gave it the best possible evidence and could top the Inspector;
    // no computed evidence is -Infinity, exactly like a ruled-out mode.
    const logEvidence = informative
      ? (targetLogs.get(mode) ?? Number.NEGATIVE_INFINITY)
      : 0;
    return { mode, logEvidence };
  });
  const finite = entries.filter((entry) => Number.isFinite(entry.logEvidence));
  const maxLog = finite.length ? Math.max(...finite.map((entry) => entry.logEvidence)) : 0;
  const scaled = entries.map((entry) => ({
    mode: entry.mode,
    weight: Number.isFinite(entry.logEvidence)
      ? Math.exp(entry.logEvidence - maxLog)
      : 0,
  }));
  const total = scaled.reduce((sum, entry) => sum + entry.weight, 0);
  return [
    {
      id: targetId,
      label: targetPerson.label,
      informative,
      posterior: scaled.map((entry) => ({
        mode: entry.mode,
        weight: total > 0 ? entry.weight / total : 0,
      })),
    },
  ];
}

/**
 * Complete a cached report with the sections that depend on the selection.
 *
 * The graph evidence in `base` (verdicts, likelihoods, posteriors, conflicts,
 * explanations) is copied unchanged. Only the target's posterior, the couple's
 * offspring risk and the target model posterior are solved, each with the
 * cheapest peel that answers it: one accumulate/joint peel and one
 * leave-one-out peel per model, instead of the three full solves a complete
 * report costs.
 */
/**
 * The mode shown after a selection-only peel was refused.
 *
 * The chart's own solve is untouched: only the target/couple sections asked
 * for this selection could not be computed. Keeping the base verdict is the
 * deliberate choice here. The Rust engine has no selection-only entry point -
 * the wire protocol always asks for a full report - so there is no second
 * engine to align with, and the fused `TooComplex` it would produce belongs to
 * a whole-model refusal, not to one missing Inspector section. `truncated` is
 * what tells the Inspector the sections are missing rather than zero.
 */
export function refusedSelection(base: ModeReport, reason?: string): ModeReport {
  return {
    ...base,
    truncated: true,
    // Always set: `truncated` alone does not tell the reader *why* the
    // sections are missing, and a caller that has no reason (the peel refused
    // without naming a table) must still not read as a clean full answer.
    truncationReason:
      reason ??
      base.truncationReason ??
      'The selected person’s sections could not be computed exactly (memory cap).',
    target: null,
    couple: null,
  };
}

function completeTargetSections(
  base: AnalysisReport,
  persons: Person[],
  config: SolverConfig,
  modes: InheritanceMode[],
  evidence: MarkerEvidence[] | null,
  targetId: string | null,
  targetPerson: Person | undefined,
  partner: Person | undefined,
  sameGenotypePairs: Array<[number, number]> = [],
  couples: CouplePair[] = [],
  maxFactorEntries?: number,
): AnalysisReport {
  const cached = new Map(base.modes.map((report) => [report.mode, report]));
  const core = corePhenotypeIds(persons, couples);
  const nonCore = new Set(persons.filter((p) => !core.has(p.id)).map((p) => p.id));
  const targetLogs = new Map<InheritanceMode, number>();

  const modeReports = modes.map((mode) => {
    const previous = cached.get(mode);
    if (!previous) {
      throw new Error(`The cached report has no ${mode} section to complete.`);
    }
    if (!targetId || !targetPerson) {
      return { ...previous, target: null, couple: null };
    }
    // One peel answers both selection queries: the target's marginal and the
    // couple's joint.
    const selection = peelMode(mode, persons, config, {
      accumulate: [targetId],
      accumulateJoint: partner ? [targetId, partner.id] : [],
      evidence,
      sameGenotypePairs,
      ...(maxFactorEntries !== undefined ? { maxFactorEntries } : {}),
    });
    if (selection.tooComplex) {
      // The chart's report is fine; only the selection-dependent sections
      // could not be computed. Keep the cached ones and say the answer is
      // partial rather than showing zeroed posteriors as if they were real.
      return refusedSelection(previous, selection.truncationReason);
    }
    const marginalTotal = selection.marginalsNormalized ? 1 : selection.z;
    const target = targetReportFor(
      mode,
      targetId,
      targetPerson,
      selection.marginals.get(targetId),
      marginalTotal,
    );
    const couple =
      partner && selection.joint.size > 0
        ? coupleFor(mode, config, persons, selection.joint, targetId, targetPerson, partner)
        : undefined;

    // Leave-one-out evidence: the base report already holds the model's
    // likelihood for the whole connected family, so only the solve without the
    // target's phenotype is missing.
    const logAll = previous.logLikelihood;
    if (!Number.isFinite(logAll) || !core.has(targetId)) {
      targetLogs.set(mode, Number.NEGATIVE_INFINITY);
    } else {
      const ignore = new Set(nonCore);
      ignore.add(targetId);
      const logWithout = peelMode(mode, persons, config, {
        ignorePhenotypes: ignore,
        evidence,
        // Only logZ is read here.
        likelihoodOnly: true,
        sameGenotypePairs,
        ...(maxFactorEntries !== undefined ? { maxFactorEntries } : {}),
      }).logZ;
      targetLogs.set(
        mode,
        Number.isFinite(logWithout)
          ? Math.min(0, logAll - logWithout)
          : Number.NEGATIVE_INFINITY,
      );
    }
    return { ...previous, target: target ?? null, couple: couple ?? null };
  });

  return {
    ...base,
    modes: modeReports,
    targetModelPosterior: targetModelPosteriorFor(
      modes,
      modeReports,
      targetId,
      targetPerson,
      core,
      targetLogs,
    ),
  };
}

interface PreparedSolve {
  warnings: string[];
  persons: Person[];
  evidence: MarkerEvidence[] | null;
  config: SolverConfig;
  strictConfig: SolverConfig;
  configIsStrict: boolean;
  modes: InheritanceMode[];
  couplePairs: CouplePair[];
  sameGenotypePairs: Array<[number, number]>;
  targetId: string | null;
  targetPerson: Person | undefined;
  partner: Person | undefined;
  core: Set<string>;
  nonCore: Set<string>;
}

function prepareSolve(input: PedigreeInput, options: AnalyzeOptions = {}): PreparedSolve {
  const declared = input.persons ?? [];
  const warnings = validatePedigree(declared, input.couples ?? []);
  // The solve reads sex through the parental role (a mother is a woman, a
  // father is a man), so an unknown-sex parent still gets the right genotype
  // space. The warnings above describe the pedigree as it was declared.
  const persons = normaliseParentSexes(declared);
  // The payload may carry dosages itself, because that is the only thing the
  // Wasm backend reads. Deriving the evidence here keeps the two engines on the
  // same numbers when the module is unavailable. An explicit `null` means "no
  // evidence", as `AnalyzeOptions` documents; only `undefined` derives it.
  const evidence =
    options.evidence !== undefined ? options.evidence : evidenceFromInput(input, persons);
  const config = clampConfig(input.config);
  // The Wasm boundary drops unknown mode members and a non-array value
  // (sanitise.ts); do the same here so a stale payload cannot reach
  // genotypesFor with a mode it does not know. An empty list is no
  // restriction, exactly like an absent one.
  const requestedModes = Array.isArray(input.target_modes)
    ? input.target_modes.filter((mode) => ALL_MODES.includes(mode))
    : [];
  const modes = requestedModes.length ? requestedModes : ALL_MODES;

  // Explicit partner links are part of the model: a linked couple is a couple
  // even when they share no child yet. The original pair is kept, not only its
  // joined key: an id containing `|` makes the key ambiguous to read back, and
  // dropping such a couple would silently lose a link the Rust engine keeps.
  const couplePairs: CouplePair[] = [];
  const seenCouple = new Set<string>();
  const validIds = new Set(persons.map((p) => p.id));
  for (const pair of input.couples ?? []) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [a, b] = pair;
    if (!a || !b || a === b || !validIds.has(a) || !validIds.has(b)) continue;
    const key = coupleKey(a, b);
    if (seenCouple.has(key)) continue;
    seenCouple.add(key);
    couplePairs.push([a, b]);
  }

  // MZ twins share one genotype. The pair list comes from the same validator
  // that wrote the warnings and reads the same effective sexes as the solve,
  // so a refused link is never modelled. The pair is stored in index order;
  // peeling chooses which member's base factor to skip from the pair's sexes,
  // never from that order.
  const twin = twinLinks(persons, input.couples ?? []);
  const personIndex = new Map(persons.map((p, i) => [p.id, i]));
  const sameGenotypePairs: Array<[number, number]> = [];
  for (const pair of twin.pairs) {
    if (pair.zygosity !== 'MZ') continue;
    const a = personIndex.get(pair.a);
    const b = personIndex.get(pair.b);
    if (a === undefined || b === undefined || a === b) continue;
    sameGenotypePairs.push(a < b ? [a, b] : [b, a]);
  }
  sameGenotypePairs.sort((x, y) => x[0] - y[0] || x[1] - y[1]);

  const targetId =
    input.target_individual_id && persons.some((p) => p.id === input.target_individual_id)
      ? input.target_individual_id
      : null;
  const targetPerson = targetId ? persons.find((p) => p.id === targetId) : undefined;
  // Every partner: shared children first, then explicit links in input order,
  // the order the Rust partner walk uses. The links are read from the kept
  // pairs, so an id containing `|` cannot make one vanish.
  const targetPartners = targetId ? partnerIds(persons, [], targetId) : [];
  if (targetId) {
    for (const [a, b] of couplePairs) {
      if (a === targetId && !targetPartners.includes(b)) targetPartners.push(b);
      if (b === targetId && !targetPartners.includes(a)) targetPartners.push(a);
    }
  }
  const partnerId =
    targetId && input.target_partner_id && targetPartners.includes(input.target_partner_id)
      ? input.target_partner_id
      : targetPartners[0];
  const partner = partnerId ? persons.find((p) => p.id === partnerId) : undefined;

  const strictConfig: SolverConfig = {
    penetrance: 1,
    phenocopy_rate: 0,
    de_novo_rate: 0,
    allele_freq_q: config.allele_freq_q,
    // F is a population assumption like q, not a penetrance relaxation: the
    // strict Mendelian reading keeps it.
    founder_inbreeding: config.founder_inbreeding,
  };
  const configIsStrict =
    config.penetrance === 1 && config.phenocopy_rate === 0 && config.de_novo_rate === 0;

  // The model comparison uses the connected structure only, so that people
  // outside it cannot bias one model against another.
  const core = corePhenotypeIds(persons, couplePairs);
  const nonCore = new Set(persons.filter((p) => !core.has(p.id)).map((p) => p.id));

  return {
    warnings,
    persons,
    evidence,
    config,
    strictConfig,
    configIsStrict,
    modes,
    couplePairs,
    sameGenotypePairs,
    targetId,
    targetPerson,
    partner,
    core,
    nonCore,
  };
}

export function analyzePedigree(input: PedigreeInput, options: AnalyzeOptions = {}): AnalysisReport {
  // A lowered factor cap is for pinning the partial-answer path in tests; the
  // production default lives in peeling.ts.
  const factorLimit = options.maxFactorEntries;
  const withFactorLimit = (peelOptions: EnumOptions): EnumOptions =>
    factorLimit === undefined ? peelOptions : { ...peelOptions, maxFactorEntries: factorLimit };
  const {
    warnings,
    persons,
    evidence,
    config,
    strictConfig,
    configIsStrict,
    modes,
    couplePairs,
    sameGenotypePairs,
    targetId,
    targetPerson,
    partner,
    core,
    nonCore,
  } = prepareSolve(input, options);

  // Every person's genotype is accumulated, so the report can show a posterior
  // for anyone and not only for the selected individual.
  const allIds = persons.map((p) => p.id);

  // A selection-only request reuses the chart's evidence and solves just the
  // sections that changed with the selected person.
  if (options.targetOnlyOf) {
    return completeTargetSections(
      options.targetOnlyOf,
      persons,
      config,
      modes,
      evidence,
      targetId,
      targetPerson,
      partner,
      sameGenotypePairs,
      couplePairs,
      factorLimit,
    );
  }

  // Leave-one-out evidence about the mode for the selected person, filled
  // while each model is solved: log P(person's phenotype | everyone else,
  // model). Only the selected person is scored, because each score costs one
  // full solve and the value is only displayed for the open screen.
  const targetLogs = new Map<InheritanceMode, number>();

  const modeReports: ModeReport[] = modes.map((mode) => {
    const current = peelMode(
      mode,
      persons,
      config,
      withFactorLimit({
        accumulate: allIds,
        accumulateJoint: targetId && partner ? [targetId, partner.id] : [],
        evidence,
        sameGenotypePairs,
      }),
    );
    const strict = configIsStrict
      ? current
      : // The strict solve is read for its log-likelihood and its
        // valid-assignment count only: no marginal or joint is used, so none
        // is accumulated.
        peelMode(
          mode,
          persons,
          strictConfig,
          withFactorLimit({ evidence, sameGenotypePairs }),
        );

    // logZ, not z: z underflows to zero on extreme evidence, and a model that
    // is merely very unlikely is not RuledOut.
    const strictFeasible = Number.isFinite(strict.logZ);
    const currentFeasible = Number.isFinite(current.logZ);

    // A refused solve has no answer to explain: searching for a conflicting
    // phenotype would spend the whole relaxation budget on solves that refuse
    // in the same place.
    const attribution: ConflictAttribution =
      !strictFeasible && !strict.tooComplex && persons.length > 0
        ? findConflicts(
            mode,
            persons,
            strictConfig,
            strict.logZ,
            evidence,
            options.conflictBudget ?? MAX_RELAXATIONS,
            sameGenotypePairs,
          )
        : { ids: [], caveat: 'tested' };
    const conflicts = attribution.ids;

    // The likelihood used for the model comparison is taken over the connected
    // structure only. When every individual is part of it, the solve that
    // already ran is reused.
    const likelihoodLogZ =
      nonCore.size === 0
        ? current.logZ
        : peelMode(
            mode,
            persons,
            config,
            withFactorLimit({
              ignorePhenotypes: nonCore,
              evidence,
              likelihoodOnly: true,
              sameGenotypePairs,
            }),
          ).logZ;
    const logAll = likelihoodLogZ;

    // How much the selected person's own phenotype favours this model,
    // holding the rest of the connected family fixed. Ignoring a phenotype
    // relaxes a constraint, so `zWithout` is never smaller than `z`; the ratio
    // is a probability at most one.
    if (targetId && targetPerson) {
      if (!Number.isFinite(logAll) || !core.has(targetId)) {
        targetLogs.set(mode, Number.NEGATIVE_INFINITY);
      } else {
        const ignore = new Set(nonCore);
        ignore.add(targetId);
        const logWithout = peelMode(
          mode,
          persons,
          config,
          withFactorLimit({
            ignorePhenotypes: ignore,
            evidence,
            // Only logZ is read below.
            likelihoodOnly: true,
            sameGenotypePairs,
          }),
        ).logZ;
        targetLogs.set(
          mode,
          Number.isFinite(logWithout)
            ? Math.min(0, logAll - logWithout)
            : Number.NEGATIVE_INFINITY,
        );
      }
    }

    const tooComplex = Boolean(current.tooComplex || strict.tooComplex);

    // Underflow-normalised marginals are already probabilities, so their total is 1.
    const marginalTotal = current.marginalsNormalized ? 1 : current.z;
    const individuals: IndividualPosterior[] = persons.map((person) =>
      posteriorFor(mode, person, current.marginals.get(person.id), marginalTotal),
    );

    const targetReport =
      targetId && targetPerson && !current.tooComplex
        ? targetReportFor(
            mode,
            targetId,
            targetPerson,
            current.marginals.get(targetId),
            marginalTotal,
          )
        : undefined;

    const couple =
      targetId && targetPerson && partner && !current.tooComplex && current.joint.size > 0
        ? coupleFor(mode, config, persons, current.joint, targetId, targetPerson, partner)
        : undefined;

    const partial: Pick<
      ModeReport,
      'tooComplex' | 'strictFeasible' | 'currentFeasible' | 'conflicts' | 'validAssignments'
    > = {
      tooComplex,
      strictFeasible,
      currentFeasible,
      conflicts,
      validAssignments: current.validAssignments,
    };

    return {
      mode,
      ...partial,
      // The sentence is about full penetrance, so it quotes the strict count,
      // not the relaxed one the report carries.
      explanation: tooComplex
        ? `${current.truncationReason ?? strict.truncationReason ?? 'The exact answer is too large to compute.'} No verdict is claimed for this model.`
        : explanationFor(
            { ...partial, validAssignments: strict.validAssignments },
            mode,
            persons,
            config,
            attribution.caveat,
          ),
      truncated: current.truncated || strict.truncated,
      ...(current.truncationReason || strict.truncationReason
        ? { truncationReason: current.truncationReason ?? strict.truncationReason }
        : {}),
      logLikelihood: likelihoodLogZ,
      individuals,
      // Both engines write an absent section as null: the Wasm report
      // serialises the Rust Option that way, so the reference engine does too.
      target: targetReport ?? null,
      couple: couple ?? null,
    };
  });

  if (persons.length < 2) {
    warnings.push('Add at least two people to screen the inheritance models.');
  }

  // Posterior over inheritance models with equal priors. The marginal
  // likelihood of the observed phenotypes under each model is peeling's
  // `z`; normalising across models gives P(model | pedigree). A mode the same
  // report marks RuledOut has no weight even when the core-only likelihood is
  // finite: the posterior and the verdict must tell the same story.
  const eligible = modeReports.filter((r) => r.currentFeasible && Number.isFinite(r.logLikelihood));
  const maxLog = eligible.length ? Math.max(...eligible.map((r) => r.logLikelihood)) : 0;
  const scaled = modeReports.map((r) => ({
    mode: r.mode,
    weight:
      r.currentFeasible && Number.isFinite(r.logLikelihood)
        ? Math.exp(r.logLikelihood - maxLog)
        : 0,
  }));
  const totalWeight = scaled.reduce((sum, w) => sum + w.weight, 0);
  const modelPosterior = scaled.map((w) => ({
    mode: w.mode,
    weight: totalWeight > 0 ? w.weight / totalWeight : 0,
  }));

  // The selected person's own evidence, normalised across the models the
  // family has not ruled out. Someone outside the connected structure has no
  // segregation evidence, so their weights are uniform over the feasible
  // models. This is deliberately not computed for everyone: each score costs a
  // full solve, and the value is only shown for the open screen.
  const targetModelPosterior = targetModelPosteriorFor(
    modes,
    modeReports,
    targetId,
    targetPerson,
    core,
    targetLogs,
  );

  return {
    schemaVersion: 1,
    modes: modeReports,
    warnings,
    individuals: persons.map((p) => ({ id: p.id, label: p.label })),
    modelPosterior,
    targetModelPosterior,
  };
}

/**
 * Screen a pedigree for the live-update summary: verdict, score and target risk.
 *
 * The same exact inference as `analyzePedigree`, without the work only the
 * full report reads: no conflict attribution, no valid-assignment count, no
 * leave-one-out evidence and no couple joint. The likelihood, verdict and
 * focused person's carrier risk match the full report exactly.
 */
export function analyzePedigreeLean(
  input: PedigreeInput,
  options: AnalyzeOptions = {},
): LeanReport {
  const factorLimit = options.maxFactorEntries;
  const withFactorLimit = (peelOptions: EnumOptions): EnumOptions =>
    factorLimit === undefined ? peelOptions : { ...peelOptions, maxFactorEntries: factorLimit };
  const {
    persons,
    evidence,
    config,
    strictConfig,
    configIsStrict,
    modes,
    sameGenotypePairs,
    targetId,
    targetPerson,
    nonCore,
  } = prepareSolve(input, options);

  const summaries: LeanModeSummary[] = modes.map((mode) => {
    const current = peelMode(
      mode,
      persons,
      config,
      withFactorLimit({
        ...(targetId ? { accumulate: [targetId] } : { likelihoodOnly: true }),
        skipCounts: true,
        evidence,
        sameGenotypePairs,
      }),
    );
    const strict = configIsStrict
      ? current
      : peelMode(
          mode,
          persons,
          strictConfig,
          withFactorLimit({
            evidence,
            sameGenotypePairs,
            likelihoodOnly: true,
            skipCounts: true,
          }),
        );

    // logZ, not z: z underflows to zero on extreme evidence, and a model that
    // is merely very unlikely is not RuledOut.
    const strictFeasible = Number.isFinite(strict.logZ);
    const currentFeasible = Number.isFinite(current.logZ);
    const tooComplex = Boolean(current.tooComplex || strict.tooComplex);
    const status = modeStatusOf({ tooComplex, strictFeasible, currentFeasible });

    const likelihoodLogZ =
      nonCore.size === 0
        ? current.logZ
        : peelMode(
            mode,
            persons,
            config,
            withFactorLimit({
              ignorePhenotypes: nonCore,
              evidence,
              likelihoodOnly: true,
              skipCounts: true,
              sameGenotypePairs,
            }),
          ).logZ;

    const marginalTotal = current.marginalsNormalized ? 1 : current.z;
    const carrierRisk =
      targetId && targetPerson
        ? posteriorFor(
            mode,
            targetPerson,
            current.marginals.get(targetId),
            marginalTotal,
          ).carrierRisk
        : null;

    return {
      mode,
      status,
      logLikelihood: likelihoodLogZ,
      carrierRisk,
    };
  });

  return { targetId: targetId ?? null, modes: summaries };
}

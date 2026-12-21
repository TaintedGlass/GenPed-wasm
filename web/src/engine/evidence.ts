/**
 * Observed marker calls as *evidence* for a single-locus model.
 *
 * A genotype call says which alleles were assayed. It does not say which of
 * them the model calls "disease". That has to come from the user, per marker,
 * as `diseaseAllele` — the app never guesses it from frequency or annotation.
 *
 * Once declared, a call reduces to a dosage: the number of disease-allele
 * copies the individual carries (0, 1 or 2). The likelihood then carries a
 * per-call error rate instead of a hard zero:
 *
 *   P(dosage observed | genotype expected) = 1 - ε   when they agree
 *                                          = ε / k   when they do not
 *
 * where k is the number of *other dosages* that person could carry, so the
 * likelihoods sum to one per dosage class. Two genotypes can share one dosage
 * (an unknown-sex X-linked person: AY and AA both carry zero disease copies);
 * spreading over genotypes would double-count that dosage. ε = 0 reproduces a
 * perfect assay; the default keeps a single miscalled probe from ruling out
 * the true model on its own.
 */
import type { InheritanceMode, Sex } from '../types/genetics';
import { genotypesFor, sexOfGenotype } from './genetics';
import { at } from '../utils/at';

/**
 * Copies of the disease-associated allele a genotype represents.
 * `null` means the model gives this person no locus at all (a female in a
 * Y-linked model), so the observation cannot constrain them.
 */
export function diseaseCopiesFor(mode: InheritanceMode, genotype: string): number | null {
  switch (mode) {
    case 'AutosomalDominant':
    case 'AutosomalRecessive':
      return countAllele(genotype, 'a');
    case 'XLinkedDominant':
    case 'XLinkedRecessive':
      if (genotype === 'AY') return 0;
      if (genotype === 'aY') return 1;
      return countAllele(genotype, 'a');
    case 'YLinked':
      if (genotype === '--') return null;
      if (genotype === 'AY') return 0;
      if (genotype === 'aY') return 1;
      return null;
    case 'Mitochondrial':
      if (genotype === 'A') return 0;
      if (genotype === 'a') return 1;
      return null;
  }
}

function countAllele(genotype: string, allele: string): number {
  let n = 0;
  for (const base of genotype) if (base === allele) n += 1;
  return n;
}

/** Distinct disease-allele dosages the model allows this person. */
export function dosagesFor(mode: InheritanceMode, sex: Sex): number[] {
  const seen = new Set<number>();
  for (const genotype of genotypesFor(mode, sex)) {
    const copies = diseaseCopiesFor(mode, genotype);
    if (copies !== null) seen.add(copies);
  }
  return [...seen].sort((a, b) => a - b);
}

/**
 * Clamp user-supplied error rates into [0, 0.5]; a worse assay is not a
 * likelihood.
 *
 * `NaN` has no place on that scale and reads as `0` here (the existing
 * contract); every ordered value, including `Infinity`, is clamped, so an
 * unreadable rate above the cap can never become a perfect assay.
 */
export function normaliseErrorRate(errorRate: number): number {
  if (Number.isNaN(errorRate) || errorRate <= 0) return 0;
  return Math.min(errorRate, 0.5);
}

/** Likelihood of an observed dosage for one genotype. */
export function dosageLikelihood(
  mode: InheritanceMode,
  sex: Sex,
  genotype: string,
  observed: number,
  errorRate: number,
): number {
  const expected = diseaseCopiesFor(mode, genotype);
  if (expected === null) return 1;
  // An unreadable rate is not a perfect assay: `NaN` has no order to clamp,
  // so it is read as the least informative rate the contract allows instead
  // of the strongest possible evidence.
  const error = Number.isNaN(errorRate) ? 0.5 : normaliseErrorRate(errorRate);
  // The genotype itself can imply a sex the chart never recorded (`aY` is a
  // male, `AA` a female), and ploidy follows the genotype, not the label: a
  // diploid-written call at a hemizygous locus must read as the one X allele.
  const admissible = dosagesFor(mode, sexOfGenotype(mode, genotype) ?? sex);
  // A call written in diploid form ("GG") at a locus the model gives this
  // person only one copy says "as many as possible", not "an impossible
  // dosage": reading it as the largest admissible value keeps a formatting
  // choice from ruling the model out.
  const observedDosage = admissible.length
    ? Math.min(observed, at(admissible, admissible.length - 1))
    : observed;
  if (expected === observedDosage) return 1 - error;
  // Mismatch mass is spread evenly over the other dosage classes, so each
  // dosage column sums to one however many genotypes share a dosage.
  return error / Math.max(1, admissible.length - 1);
}

/** Everything one marker contributes to one solve. */
export interface MarkerEvidence {
  markerId: string;
  /** Which allele the user declared disease-associated. */
  diseaseAllele: 'ALT' | 'REF';
  errorRate: number;
  observations: Map<string, number>;
  /**
   * Optional per-person error rate, used when each call is weighed by the
   * quality it was reported with. A person missing from the map keeps
   * `errorRate`.
   */
  errorRates?: Map<string, number>;
  /**
   * Optional direct per-person likelihood table, indexed by disease-allele
   * copies. A person with an entry is scored from this table instead of the
   * dosage formula; a table entry that cannot be read is no observation for
   * that record and person, never a fallback to the dosage.
   */
  likelihoods?: Map<string, number[]>;
}

/**
 * Likelihood from a direct table for one genotype, or `null` when the table
 * has no usable entry: no locus for this person, a missing index, or a value
 * that is not finite and non-negative. Indices are meaningful, so an unusable
 * value is dropped at its own position rather than shifting later values.
 */
function tableLikelihood(
  mode: InheritanceMode,
  genotype: string,
  values: readonly number[],
): number | null {
  const copies = diseaseCopiesFor(mode, genotype);
  if (copies === null) return null;
  const value = values[copies];
  if (value === undefined || !Number.isFinite(value) || value < 0) return null;
  return value;
}

/** This record's likelihood for one person, or `null` when it observes nothing. */
function recordLikelihood(
  mode: InheritanceMode,
  sex: Sex,
  genotype: string,
  record: MarkerEvidence,
  personId: string,
): number | null {
  const table = record.likelihoods?.get(personId);
  if (table !== undefined) return tableLikelihood(mode, genotype, table);
  const observed = record.observations.get(personId);
  if (observed === undefined) return null;
  const rate = record.errorRates?.get(personId) ?? record.errorRate;
  return dosageLikelihood(mode, sex, genotype, observed, rate);
}

/**
 * Likelihood of one latent genotype against every declared marker.
 *
 * Each marker is one independent observation of the same allele count, so the
 * likelihoods multiply. An empty list is a factor of one, which leaves the
 * phenotype as the only evidence — the behaviour before any marker existed.
 *
 * A record that carries a direct likelihood table for this person is still one
 * observation: the table replaces the dosage formula for that record, it does
 * not add a second factor.
 *
 * This assumes the declared markers tag the same allele: they sharpen one
 * genotype rather than modelling linkage, so two markers in perfect linkage
 * disequilibrium are redundant instead of additive. The interface says so.
 */
export function evidenceLikelihood(
  mode: InheritanceMode,
  sex: Sex,
  genotype: string,
  evidence: readonly MarkerEvidence[],
  personId: string,
): number {
  let total = 1;
  for (const record of evidence) {
    const value = recordLikelihood(mode, sex, genotype, record, personId);
    if (value !== null) total *= value;
  }
  return total;
}

/**
 * `evidenceLikelihood` in log space.
 *
 * The linear product underflows once enough markers multiply together (1100
 * at error 0.5 is below the smallest double), so the solver's underflow
 * fallback reads this instead: a sum of logs stays representable.
 */
export function logEvidenceLikelihood(
  mode: InheritanceMode,
  sex: Sex,
  genotype: string,
  evidence: readonly MarkerEvidence[],
  personId: string,
): number {
  let total = 0;
  for (const record of evidence) {
    const value = recordLikelihood(mode, sex, genotype, record, personId);
    if (value === null) continue;
    total += value > 0 ? Math.log(value) : Number.NEGATIVE_INFINITY;
  }
  return total;
}

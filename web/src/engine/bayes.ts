/**
 * How strongly the observed data favour one inheritance model over another.
 *
 * The screen already reports a trichotomy — compatible, ruled out, conditional —
 * which throws away magnitude: "ruled out under strict penetrance but possible
 * with phenocopies" and "hopeless under every reading" print the same badge.
 * A Bayes factor keeps the number: how many times more probable the data are
 * under this model than under the best one.
 *
 * `log10` rather than `log`: the numbers are read by people, and a factor of
 * 10 vs 1000 should be readable at a glance.
 */
import type { InheritanceMode, ModeStatus } from '../types/genetics';

export interface ModeLikelihood {
  mode: InheritanceMode;
  /** Natural log of P(data | model), as the solver reported it. */
  logLikelihood: number;
  /**
   * The solver's verdict for this model, when the caller has one.
   *
   * A ruled-out mode can still carry a finite core-only likelihood (the
   * number before the phenotype is applied), and a refused peel can carry
   * `-Infinity` with status `TooComplex`. Without the verdict both would be
   * ranked as if they had been computed.
   */
  status?: ModeStatus;
}

export interface ModeBayesFactor {
  mode: InheritanceMode;
  logLikelihood: number;
  /** The solver's verdict, carried through for wording and rendering. */
  status?: ModeStatus;
  /**
   * log10 of P(data | model) / P(data | best model), so the best model is 0.
   * `null` when this model leaves the data impossible and the best does not:
   * a factor of zero is not a number on a log scale.
   */
  log10BF: number | null;
}

/**
 * True when a model's likelihood can be compared: it was computed and the
 * solver did not rule it out. Models with no verdict keep the old behaviour.
 */
function isRankable(entry: ModeLikelihood): boolean {
  if (entry.status === 'RuledOut' || entry.status === 'TooComplex') return false;
  return Number.isFinite(entry.logLikelihood);
}

/** log10 Bayes factors, normalised to the best-supported model. */
export function log10BayesFactors(entries: ModeLikelihood[]): ModeBayesFactor[] {
  const finite = entries.filter(isRankable).map((entry) => entry.logLikelihood);
  const best = finite.length > 0 ? Math.max(...finite) : Number.NEGATIVE_INFINITY;

  return entries.map((entry) => {
    const base = {
      mode: entry.mode,
      logLikelihood: entry.logLikelihood,
      ...(entry.status === undefined ? {} : { status: entry.status }),
    };
    if (!isRankable(entry)) {
      // A ruled-out or unevaluated model has no factor; the verdict decides
      // the wording, not the (possibly finite) core likelihood.
      return { ...base, log10BF: null };
    }
    if (!Number.isFinite(best)) {
      // Every model is impossible: there is nothing to normalise against.
      return { ...base, log10BF: null };
    }
    // Same log base as the solver's report, so the ratio is a difference.
    return {
      ...base,
      log10BF: (entry.logLikelihood - best) / Math.LN10,
    };
  });
}

/**
 * Widest gap in the set, in decades, capped at `span`. A ruled-out model has no
 * factor at all, so it counts as the full span rather than as a number.
 */
export function bayesSpread(entries: ModeBayesFactor[], span: number): number {
  const widest = entries.reduce(
    (widestSoFar, entry) =>
      Math.max(widestSoFar, entry.log10BF === null ? span : Math.abs(entry.log10BF)),
    0,
  );
  // The cap is part of the contract, not decoration: a chart axis that reads
  // "0 to 6+" must be told 6 when the real gap is twelve decades.
  return Math.min(widest, span);
}

/**
 * True when nothing separates the models. Below half a decade the bars of a
 * chart would be invisible, and the honest reading is that the data do not
 * distinguish the models at all.
 */
export function isTied(entries: ModeBayesFactor[], span: number, threshold = 0.5): boolean {
  return bayesSpread(entries, span) < threshold;
}

/**
 * How a Bayes factor is printed. A value inside the printed precision is a
 * tie, and `-0.00` reads as a number that went wrong rather than a number that
 * is zero.
 *
 * `status` separates "the model is ruled out" from "the model was never
 * computed" (a refused peel is `TooComplex`, not impossible).
 */
export function formatLog10BF(log10BF: number | null, status?: ModeStatus): string {
  if (log10BF === null) return status === 'TooComplex' ? 'too complex' : 'ruled out';
  return (Math.abs(log10BF) < 0.005 ? 0 : log10BF).toFixed(2);
}

/**
 * Wording for a Bayes factor that never claims more than the number says.
 *
 * The thresholds follow Jeffreys' descriptive bands (10^0.5 "barely worth
 * mentioning", 10^1 "substantial" printed as moderate, 10^2 "strong" and
 * beyond) but the printed words stop at "strongly less likely": this app
 * never upgrades a band into a verdict, so no stronger adverb is used no
 * matter how extreme the factor (README's honesty policy).
 *
 * `status` keeps an unevaluated model from being called impossible: only a
 * model the solver actually ruled out gets the "impossible" wording.
 */
export function describeBayesFactor(log10BF: number | null, status?: ModeStatus): string {
  if (log10BF === null) {
    if (status === 'TooComplex') return 'too complex to evaluate: no likelihood was computed';
    return 'no likelihood: the observations are impossible under this model';
  }
  if (log10BF > -0.05) return 'best supported by the observations';
  const magnitude = Math.abs(log10BF);
  if (magnitude < 0.5) return 'barely less likely than the best model';
  if (magnitude < 1) return 'moderately less likely than the best model';
  return 'strongly less likely than the best model';
}

/**
 * One wording for each solver reading.
 *
 * The same status appears as a chip in the inspector, as prose in the
 * inheritance screen and in the reproducibility methods paragraph. Keeping the
 * words here is what stops "too complex" from being printed as "conditional"
 * in one place and "too complex" in another.
 */
import type { ModeStatus } from '../types/genetics';

/** The facts a model's verdict is derived from. */
export interface ModeStatusFacts {
  tooComplex: boolean;
  strictFeasible: boolean;
  currentFeasible: boolean;
}

/**
 * The one verdict derivation.
 *
 * A report stores the facts, never the verdict, so it cannot claim
 * "Compatible" while the model is infeasible: every reader derives the same
 * status from the same flags.
 */
export function modeStatusOf(facts: ModeStatusFacts): ModeStatus {
  if (facts.tooComplex) return 'TooComplex';
  if (!facts.currentFeasible) return 'RuledOut';
  return facts.strictFeasible ? 'Compatible' : 'PossibleWithIncompletePenetranceOrDeNovo';
}

/**
 * The facts a status implies, for a summary that carries only the verdict.
 *
 * `TooComplex` says nothing about feasibility, so the previous flags are kept
 * and only the complexity is set.
 */
export function modeFactsFromStatus(
  status: ModeStatus,
  previous: ModeStatusFacts,
): ModeStatusFacts {
  switch (status) {
    case 'Compatible':
      return { tooComplex: false, strictFeasible: true, currentFeasible: true };
    case 'RuledOut':
      return { tooComplex: false, strictFeasible: false, currentFeasible: false };
    case 'PossibleWithIncompletePenetranceOrDeNovo':
      return { tooComplex: false, strictFeasible: false, currentFeasible: true };
    case 'TooComplex':
      return { ...previous, tooComplex: true };
  }
}

/** The chip label. */
export function modeStatusLabel(status: ModeStatus): string {
  switch (status) {
    case 'Compatible':
      return 'Compatible';
    case 'RuledOut':
      return 'Ruled out';
    case 'PossibleWithIncompletePenetranceOrDeNovo':
      return 'Conditional';
    case 'TooComplex':
      return 'Too complex';
  }
}

/** What the verdict means, for a title or an explanation. */
export function modeStatusMeaning(status: ModeStatus): string {
  switch (status) {
    case 'Compatible':
      return 'At least one genotype assignment explains the observations under full penetrance';
    case 'RuledOut':
      return 'No genotype assignment explains the observations under the current assumptions';
    case 'PossibleWithIncompletePenetranceOrDeNovo':
      return 'Possible only with incomplete penetrance, phenocopies or de novo mutation';
    case 'TooComplex':
      return 'The exact answer needs a factor table above the memory cap, so no verdict is claimed';
  }
}

/** The same verdict in running prose (lower case, a sentence fragment). */
export function modeStatusSummary(status: ModeStatus | undefined): string {
  if (!status) return 'not screened';
  switch (status) {
    case 'Compatible':
      return 'compatible';
    case 'RuledOut':
      return 'ruled out';
    case 'PossibleWithIncompletePenetranceOrDeNovo':
      return 'conditional — fits only with incomplete penetrance, a phenocopy, or a de novo mutation';
    case 'TooComplex':
      return 'too complex to evaluate';
  }
}

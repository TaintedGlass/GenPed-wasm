/**
 * One wording for each solver reading.
 *
 * The same status appears as a chip in the inspector, as prose in the
 * inheritance screen and in the reproducibility methods paragraph. Keeping the
 * words here is what stops "too complex" from being printed as "conditional"
 * in one place and "too complex" in another.
 */
import type { ModeStatus } from '../types/genetics';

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

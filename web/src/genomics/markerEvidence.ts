/**
 * Turn observed calls for one marker into the dosage table the solver reads.
 *
 * The app never decides which allele is *disease*. That is the user's
 * declaration, made per marker; this module only counts copies of the allele
 * they chose. A call that does not resolve — a missing call, a failed assay, a
 * genotype carrying alleles the marker does not list — contributes nothing
 * rather than a guess, and says so in `warnings`.
 */
import { isObservedCall, type CallRow, type Marker } from '../types/genomics';
import type { DiseaseDosage } from '../types/genetics';
import { plural } from '../utils/plural';
import { at } from '../utils/at';

/** Which allele the user has declared disease-associated. */
export type DiseaseAllele = 'REF' | 'ALT';

export interface MarkerEvidenceRequest {
  markerId: string;
  diseaseAllele: DiseaseAllele;
  /** Per-call genotyping error rate, clamped to [0, 0.5] by the solver. */
  errorRate: number;
  /**
   * Calls scoring below this are not read as evidence at all. The solver takes
   * one error rate for every call, so a call the assay already doubted is
   * dropped and named rather than averaged into a rate that flatters it.
   * `0` (the default) disables the floor.
   */
  minQuality?: number;
}

export interface DosageTable {
  /** Person id → copies of the declared disease allele (0, 1 or 2). */
  observed_dosages: Record<string, DiseaseDosage>;
  evidence_error_rate: number;
  /**
   * How many calls were NOT read as evidence. Kept as a number because
   * `warnings` is one sentence per *kind* of problem for the count-heavy cases
   * (a floor can drop five hundred calls), so its length is not a call count.
   */
  unusable: number;
  /** One sentence per call that could not be used, plus one per dropped batch. */
  warnings: string[];
}

/**
 * A fresh empty table.
 *
 * A shared constant would hand every early return the same nested
 * `observed_dosages` object: one caller adding a dosage to an empty table would
 * change the next marker's answer too. Each return gets its own.
 */
function emptyTable(): DosageTable {
  return {
    observed_dosages: Object.create(null) as Record<string, DiseaseDosage>,
    evidence_error_rate: 0,
    unusable: 0,
    warnings: [],
  };
}

/** Clamp a user-supplied error rate; a worse assay is not a likelihood. */
export function normaliseErrorRate(errorRate: number): number {
  if (!Number.isFinite(errorRate) || errorRate <= 0) return 0;
  return Math.min(errorRate, 0.5);
}

/**
 * Clamp a user-supplied quality floor: a negative score is not a floor.
 *
 * Kept beside {@link normaliseErrorRate} so the validation screen and the
 * solver's dosage reader agree on what a draft means before either reads a
 * call. `0` disables the floor.
 */
export function normaliseMinQuality(minQuality: number | null | undefined): number {
  if (typeof minQuality !== 'number' || !Number.isFinite(minQuality) || minQuality <= 0) return 0;
  return minQuality;
}

/**
 * The two alleles in a stored genotype, or null when it cannot be read.
 *
 * The store keeps a diploid call in canonical form: sorted alleles joined by
 * `/` (`A/G`, `A/AT`). Rows written before that form existed hold the two
 * alleles concatenated (`AG`), so a bare two-character token is still split
 * into its single-base alleles. A reader that only splits on `/` or `|`
 * rejected every real genotype, which is exactly what used to happen — every
 * call in every imported table came back as "does not match REF/ALT" the
 * moment it was declared as evidence.
 *
 * `ref`/`alt` are the marker's own alleles, when the caller has them. A
 * symbolic allele is stored compactly the same way (`*A` for REF `*`, ALT
 * `A`), and only the marker says that `*` is an allele rather than half of an
 * indel token.
 */
export function allelesOf(
  genotype: string,
  ref?: string | null,
  alt?: string | null,
): string[] | null {
  const trimmed = genotype.trim().toUpperCase();
  if (!trimmed) return null;
  const parts = trimmed
    .split(/[/|]/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (parts.length === 0 || parts.length > 2) return null;
  // One token of two single characters is a bare diploid call. A longer
  // single token is an indel allele in full, which is what an export means by
  // it, and it stays whole.
  // ponytail: a homozygous indel written unseparated (ref 'AT', call 'ATAT')
  // therefore reads as one allele that matches nothing and the call is dropped,
  // never miscounted. Widen this if an indel table ever has to be read as
  // evidence: pair the token against ref and alt before splitting.
  if (parts.length === 1 && at(parts, 0).length === 2) {
    const reference = ref?.toUpperCase() ?? '';
    const alternate = alt?.toUpperCase() ?? '';
    const known = (allele: string) =>
      /^[ACGTN]$/.test(allele) ||
      (allele !== '' && (allele === reference || allele === alternate));
    const token = at(parts, 0);
    const first = at(token, 0);
    const second = at(token, 1);
    if (known(first) && known(second)) return [first, second];
  }
  return parts;
}

/**
 * Copies of `allele` in a genotype string, or null when the genotype carries an
 * allele the marker does not list (a different variant, or a misaligned build).
 */
function copiesOf(
  genotype: string,
  allele: string,
  ref: string,
  alt: string,
): DiseaseDosage | null {
  const alleles = allelesOf(genotype, ref, alt);
  if (alleles === null) return null;
  let copies = 0;
  for (const base of alleles) {
    if (base === allele) {
      copies += 1;
      continue;
    }
    if (base === ref || base === alt) continue;
    return null;
  }
  // The one validation of the value every consumer downstream trusts: a
  // diploid genotype carries at most two copies, anything else is no call.
  return copies === 0 || copies === 1 || copies === 2 ? copies : null;
}

/**
 * Build the dosage table for one marker.
 *
 * `rows` may hold several calls per person (the same person in two datasets);
 * only the first usable call per person is kept, and the duplicate is reported.
 */
export function observeDosages(
  rows: CallRow[],
  marker: Marker | null,
  request: MarkerEvidenceRequest,
  /** Called once per kept call, so a caller can read that call's quality. */
  onKept?: (row: CallRow) => void,
): DosageTable {
  const warnings: string[] = [];
  // Even when nothing can be read, the table echoes the rate the user set: a
  // discarded setting displayed as `0` reads as if they had chosen no error.
  const echo = {
    evidence_error_rate: normaliseErrorRate(request.errorRate),
    unusable: 0,
  };
  if (!marker) {
    return {
      ...emptyTable(),
      ...echo,
      // Every row was a call for this marker that was not read: the marker
      // itself is unreadable, so none of them can become a dosage.
      unusable: rows.length,
      warnings: [`Marker ${request.markerId} is not in the loaded dataset.`],
    };
  }
  const ref = marker.ref?.toUpperCase() ?? '';
  const alt = marker.alt?.toUpperCase() ?? '';
  if (!ref || !alt) {
    return {
      ...emptyTable(),
      ...echo,
      unusable: rows.length,
      warnings: [
        `Marker ${marker.rsid || marker.id} has no REF/ALT alleles, so a call cannot be read as a dosage.`,
      ],
    };
  }
  const diseaseAllele = request.diseaseAllele === 'ALT' ? alt : ref;
  // A null prototype: a person id such as "constructor" must not look like a
  // key that is already present.
  const observed: Record<string, DiseaseDosage> = Object.create(null);
  const floor = normaliseMinQuality(request.minQuality);
  let belowFloor = 0;
  let unusable = 0;

  for (const row of rows) {
    const { call } = row;
    if (!isObservedCall(call) || call.status !== 'Called') {
      unusable += 1;
      warnings.push(
        `${row.marker?.rsid ?? call.markerId}: ${call.status} call for ${call.individualId} carries no evidence.`,
      );
      continue;
    }
    if (floor > 0 && typeof call.quality === 'number' && call.quality < floor) {
      belowFloor += 1;
      unusable += 1;
      continue;
    }
    const copies = copiesOf(call.genotype, diseaseAllele, ref, alt);
    if (copies === null) {
      unusable += 1;
      warnings.push(
        `${row.marker?.rsid ?? call.markerId}: genotype ${call.genotype} for ${call.individualId} does not match ${ref}/${alt}.`,
      );
      continue;
    }
    if (Object.hasOwn(observed, call.individualId)) {
      unusable += 1;
      warnings.push(
        `${row.marker?.rsid ?? call.markerId}: ${call.individualId} has more than one call; the first was kept.`,
      );
      continue;
    }
    observed[call.individualId] = copies;
    onKept?.(row);
  }

  if (belowFloor > 0) {
    warnings.push(
      `${plural(belowFloor, 'call')} scored below the quality floor of ${floor} and ${belowFloor === 1 ? 'was' : 'were'} not read as evidence.`,
    );
  }

  if (Object.keys(observed).length === 0) {
    warnings.push(
      `No call for ${marker.rsid || marker.id} is usable as evidence; the phenotype still drives the screen.`,
    );
  }

  return {
    observed_dosages: observed,
    evidence_error_rate: normaliseErrorRate(request.errorRate),
    unusable,
    warnings,
  };
}

/**
 * Parent-child genotype consistency.
 *
 * A child's two alleles must be drawable from its parents' alleles. When they
 * are not, one of four things is true: the parent link is wrong, a sample is
 * mislabelled, the call is a genotyping error, or the allele is de novo. This
 * module reports the inconsistency and never decides which of the four it is.
 *
 * Autosomes only. The sex chromosomes need hemizygosity rules per sex, which
 * is a different check; leaving them out is stated rather than silently
 * half-done.
 */
import type { Person } from '../types/genetics';
import { isObservedCall, type CallRow, type Marker } from '../types/genomics';
import { allelesOf } from './markerEvidence';
import { isAutosome } from './qc';
import { at } from '../utils/at';

export interface MendelianViolation {
  markerId: string;
  childId: string;
  childGenotype: string;
  motherId: string | null;
  motherGenotype: string | null;
  fatherId: string | null;
  fatherGenotype: string | null;
  /**
   * `not-from-parents`: with both parents called, no pair of transmitted
   * alleles makes the child's pair. `shares-no-allele`: the one called parent
   * shares no allele with the child.
   */
  reason: 'not-from-parents' | 'shares-no-allele';
}

export interface MendelianReport {
  /** Child-marker comparisons that had at least one called parent. */
  checked: number;
  violations: MendelianViolation[];
  /** The list was capped, so some inconsistencies are not shown. */
  truncated: boolean;
  warnings: string[];
}

export const EMPTY_MENDELIAN: MendelianReport = {
  checked: 0,
  violations: [],
  truncated: false,
  warnings: [],
};

/**
 * A two-allele reading of a stored genotype, or null when it cannot be read.
 *
 * The marker's own alleles are passed through so a symbolic REF/ALT stored
 * compactly (`*A`) is split like the importer split it. `N` (unknown base) is
 * not an allele: a call carrying it is uninformative, and treating it as a
 * concrete base reports false violations and can hide real ones.
 */
function allelePair(genotype: string | null, marker: Marker | null): [string, string] | null {
  if (!genotype) return null;
  const parts = allelesOf(genotype, marker?.ref, marker?.alt);
  if (!parts) return null;
  let pair: [string, string] | null = null;
  if (parts.length === 2) pair = [at(parts, 0), at(parts, 1)];
  // A single token is a haploid or unseparated call; read it as a homozygote,
  // as the QC checks do, rather than dropping a real record.
  else if (parts.length === 1) pair = [at(parts, 0), at(parts, 0)];
  if (!pair) return null;
  if (pair[0] === 'N' || pair[1] === 'N') return null;
  return pair;
}

const pairKey = ([a, b]: [string, string]): string => (a <= b ? `${a}/${b}` : `${b}/${a}`);

/**
 * Check every child against the calls of the parents recorded for it.
 *
 * `rows` may be a capped sample of the store; `partial` says so, so the report
 * never implies a sweep it did not do.
 */
export function checkMendel(
  rows: CallRow[],
  persons: Person[],
  options: { limit?: number; partial?: boolean } = {},
): MendelianReport {
  const limit = options.limit ?? 200;
  const byId = new Map(persons.map((person) => [person.id, person]));

  // Marker -> person -> the call, kept only where it can be compared.
  const calls = new Map<string, Map<string, { pair: [string, string]; raw: string }>>();
  for (const row of rows) {
    const { call } = row;
    if (!isObservedCall(call) || call.status !== 'Called' || !isAutosome(call.chromosome)) continue;
    const pair = allelePair(call.genotype, row.marker);
    if (!pair) continue;
    const perMarker = calls.get(call.markerId) ?? new Map();
    perMarker.set(call.individualId, { pair, raw: call.genotype });
    calls.set(call.markerId, perMarker);
  }

  const violations: MendelianViolation[] = [];
  let checked = 0;
  let truncated = false;

  for (const [markerId, perMarker] of calls) {
    for (const [childId, child] of perMarker) {
      const childPerson = byId.get(childId);
      if (!childPerson) continue;
      const motherId =
        childPerson.mother_id && perMarker.has(childPerson.mother_id)
          ? childPerson.mother_id
          : null;
      const fatherId =
        childPerson.father_id && perMarker.has(childPerson.father_id)
          ? childPerson.father_id
          : null;
      if (!motherId && !fatherId) continue;
      checked += 1;

      const mother = motherId ? perMarker.get(motherId)! : null;
      const father = fatherId ? perMarker.get(fatherId)! : null;

      let reason: MendelianViolation['reason'] | null = null;
      if (mother && father) {
        const possible = new Set<string>();
        for (const fromMother of mother.pair) {
          for (const fromFather of father.pair) {
            possible.add(pairKey([fromMother, fromFather]));
          }
        }
        if (!possible.has(pairKey(child.pair))) reason = 'not-from-parents';
      } else {
        const parent = (mother ?? father)!;
        if (!child.pair.some((allele) => parent.pair.includes(allele))) {
          reason = 'shares-no-allele';
        }
      }

      if (!reason) continue;
      if (violations.length >= limit) {
        truncated = true;
        continue;
      }
      violations.push({
        markerId,
        childId,
        childGenotype: child.raw,
        motherId,
        motherGenotype: mother?.raw ?? null,
        fatherId,
        fatherGenotype: father?.raw ?? null,
        reason,
      });
    }
  }

  const warnings: string[] = [];
  if (options.partial) {
    warnings.push('These checks cover only part of the dataset; the store holds more calls than were read.');
  }
  if (truncated) warnings.push(`Only the first ${limit} inconsistent calls are listed.`);
  if (checked === 0) {
    warnings.push(
      'No child had a call at the same autosomal marker as a called parent, so there was nothing to compare.',
    );
  }

  return { checked, violations, truncated, warnings };
}

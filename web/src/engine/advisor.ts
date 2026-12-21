/**
 * The next observation worth making.
 *
 * A pedigree screen is only as good as its phenotypes, and the app cannot ask
 * for them one by one the way a geneticist would. This does the asking
 * mechanically: for every person whose phenotype is not recorded, it re-solves
 * the focused model twice, once assuming the person is affected and once
 * unaffected, and reports which reading separates the model most.
 *
 * Each answer is an exact re-solve, not a heuristic, so it is deliberately
 * on-demand: one model, and a bounded number of people.
 */
import { analyzePedigree } from './genetics';
import { coupleFromKey } from './relationships';
import type {
  InheritanceMode,
  MarkerEvidenceRecord,
  ModeStatus,
  Person,
  SolverConfig,
} from '../types/genetics';
import { modeStatusOf } from '../utils/modeStatus';

export interface PhenotypeSuggestion {
  id: string;
  label: string;
  ifAffected: ModeStatus;
  ifUnaffected: ModeStatus;
  /**
   * How far apart the two readings are, in log-likelihood. Infinite when one
   * reading leaves the model possible and the other does not.
   */
  separation: number;
}

/** How many people one run shows, so a click stays instant. */
export const ADVISOR_MAX_PEOPLE = 6;

/**
 * How many unrecorded people one run re-solves.
 *
 * Each costs two solves, so this, not the shown count, bounds the work: a
 * chart with sixty unrecorded people used to run 120 solves and then keep six.
 * People past the shortlist are simply not scored in this run.
 */
export const ADVISOR_MAX_SCORED = 12;

export function phenotypeAdvisor(
  persons: Person[],
  couples: string[],
  config: SolverConfig,
  mode: InheritanceMode,
  options: {
    maxPeople?: number;
    /**
     * Declared marker evidence (`marker_evidence` — the same wire records the
     * chart solve carries, e.g. `declaredEvidence(...).records`). Threaded into
     * every re-solve so the advice is computed on the same evidence the chart
     * verdict shows. Absent (the default) keeps the phenotype-only behaviour.
     */
    marker_evidence?: MarkerEvidenceRecord[] | null;
  } = {},
): PhenotypeSuggestion[] {
  const maxPeople = options.maxPeople ?? ADVISOR_MAX_PEOPLE;
  const unknown = persons.filter((person) => person.affected === null);
  if (unknown.length === 0 || persons.length === 0) return [];
  // Bound the work before solving, not after: the cap below only bounds what
  // is shown, and every scored person costs two full re-solves.
  const shortlist = unknown.slice(0, ADVISOR_MAX_SCORED);

  const solve = (personId: string, affected: boolean) => {
    const report = analyzePedigree({
      schema_version: 1,
      persons: persons.map((person) =>
        person.id === personId ? { ...person, affected } : person,
      ),
      config,
      couples: couples.flatMap((key) => {
        const pair = coupleFromKey(key);
        return pair ? [pair] : [];
      }),
      // Only the focused model is asked, so this is one solve, not six.
      target_modes: [mode],
      // Declared markers are part of the evidence, not an optional extra: a
      // re-solve without them can flip the advice the other way from the
      // chart verdict. Absent when none are declared, which reproduces the
      // phenotype-only answer exactly.
      ...(options.marker_evidence && options.marker_evidence.length > 0
        ? { marker_evidence: options.marker_evidence }
        : {}),
    });
    const entry = report.modes[0];
    return {
      status: entry ? modeStatusOf(entry) : 'RuledOut',
      logLikelihood: entry?.logLikelihood ?? Number.NEGATIVE_INFINITY,
    };
  };

  const suggestions: PhenotypeSuggestion[] = shortlist.map((person) => {
    const affected = solve(person.id, true);
    const unaffected = solve(person.id, false);
    const bothFinite =
      Number.isFinite(affected.logLikelihood) && Number.isFinite(unaffected.logLikelihood);
    const separation = bothFinite
      ? Math.abs(affected.logLikelihood - unaffected.logLikelihood)
      : Number.isFinite(affected.logLikelihood) || Number.isFinite(unaffected.logLikelihood)
        ? Number.POSITIVE_INFINITY
        : 0;
    return {
      id: person.id,
      label: person.label,
      ifAffected: affected.status,
      ifUnaffected: unaffected.status,
      separation,
    };
  });

  return suggestions
    .filter((entry) => entry.separation > 1e-9 || entry.ifAffected !== entry.ifUnaffected)
    .sort((a, b) => b.separation - a.separation)
    .slice(0, maxPeople);
}

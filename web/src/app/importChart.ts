import { coupleKey } from '../engine/relationships';
import type { Person, SolverConfig } from '../types/genetics';
import { MAX_STORED_PERSONS, personCapRefusal } from '../utils/families';

/**
 * The most people one imported chart may hold.
 *
 * The 100 MB `MAX_IMPORT_BYTES` file cap is the only bound today, and it is
 * far past usability: ~1 MB of PED is several thousand people — several
 * thousand SVG nodes, each re-rendered on every drag frame, laid out over a
 * sheet no screen can show whole, and solved by peeling an elimination
 * graph whose scope grows with the cast. The solver only switches to the
 * worker at 30 people (`WORKER_THRESHOLD`), so a chart far past that is
 * already expected to be expensive; 1,000 is over thirty times that
 * threshold —
 * far beyond any pedigree drawn or solved interactively here (the largest
 * teaching case is a few dozen people) — while still refusing the hostile
 * pick before it can freeze the tab. The single home of the bound is
 * `MAX_STORED_PERSONS` (utils/families.ts), shared with the storage readers
 * so stored charts are held to the same cap as imported ones.
 */
export const MAX_IMPORTED_PERSONS = MAX_STORED_PERSONS;

/**
 * The sentence refusing an import past `MAX_IMPORTED_PERSONS`, or null.
 *
 * Delegates to `personCapRefusal` (utils/families.ts), the one home of the
 * wording, so the file parsers can throw the same sentence early without
 * importing this module.
 */
export function importedPersonRefusal(name: string, count: number): string | null {
  return personCapRefusal(name, count);
}

/**
 * The sentence refusing a quick-add paste that would take the open chart
 * past `MAX_IMPORTED_PERSONS`, or null (FINAL-FIX-IMPORT 1).
 *
 * The commit gate — the single refusal site for quick add. `parseQuickAdd`
 * deliberately stays a pure, uncapped reader (its warnings are for typos,
 * not limits, and the dialog previews whatever it returns), so the cap is
 * enforced here, before any of the pasted people are committed: past the
 * cap the stored-chart readers would drop the whole chart on reload, so
 * the batch is refused whole rather than trimmed. The count named is the
 * would-be chart size, which is the number the cap guards.
 */
export function quickAddPersonRefusal(existingCount: number, addedCount: number): string | null {
  return personCapRefusal('Quick add', existingCount + addedCount);
}

/**
 * Fingerprint what an import would put on screen: every person field and the
 * couple links, in an order-independent shape.
 *
 * F8: dedup used to match an open tab by title alone, so a *different* file
 * that happened to share a name was silently discarded. The fingerprint
 * covers the content the import creates: ids and labels included, since a
 * relabelled chart is a different chart to the genomic workbench and to the
 * solver, and the complete solver config, since editing only a probability
 * still changes the file. Overrides are omitted because every import starts
 * with an empty layout; a changed config is not.
 */
export function importedChartFingerprint(
  persons: Person[],
  couples: string[],
  config: SolverConfig,
): string {
  const rows = persons.map((person) => [
    person.id,
    person.label,
    person.sex,
    person.affected,
    person.obligate_carrier,
    person.deceased,
    person.mother_id ?? null,
    person.father_id ?? null,
    person.generation ?? null,
    person.twin?.id ?? null,
    person.twin?.zygosity ?? null,
  ]);
  rows.sort((a, b) => {
    const first = JSON.stringify(a);
    const second = JSON.stringify(b);
    return first < second ? -1 : first > second ? 1 : 0;
  });
  // Couple keys are directional in storage (`a|b`); either order names the
  // same link, so canonicalise through `coupleKey` before comparing.
  const links = couples.map((key) => {
    const [a, b] = key.split('|');
    return a && b ? coupleKey(a, b) : key;
  });
  links.sort();
  return JSON.stringify({
    persons: rows,
    couples: links,
    // An ordered tuple avoids making the answer depend on object key order.
    config: [
      config.penetrance,
      config.phenocopy_rate,
      config.de_novo_rate,
      config.allele_freq_q,
      config.founder_inbreeding,
    ],
  });
}

/** Whether two charts have the same imported people, links and solver settings. */
export function sameImportedContent(
  leftPersons: Person[],
  leftCouples: string[],
  rightPersons: Person[],
  rightCouples: string[],
  leftConfig: SolverConfig,
  rightConfig: SolverConfig,
): boolean {
  return (
    importedChartFingerprint(leftPersons, leftCouples, leftConfig) ===
    importedChartFingerprint(rightPersons, rightCouples, rightConfig)
  );
}

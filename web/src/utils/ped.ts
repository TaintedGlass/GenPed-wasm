/**
 * Six-column PED tables, the interchange every genetics tool speaks.
 *
 * `family individual father mother sex phenotype [genotypes…]` per row, with
 * `0` for a missing parent and the conventional sex/phenotype codes. The app
 * already writes this format, so reading it closes the round trip every other
 * pedigree tool expects.
 */
import {
  canBePartners,
  coupleKey,
  parentCycleProblem,
  personIdProblem,
  type CoupleEdge,
} from '../engine/relationships';
import type { Person, Sex } from '../types/genetics';
import { personCapRefusal } from './families';
import { at } from './at';

export interface PedImport {
  persons: Person[];
  /** Partner pairs implied by shared children, direction-free like the JSON import's couples. */
  couples: CoupleEdge[];
}

const missing = (value: string | undefined): boolean =>
  // -9 is the other standard PED/PLINK code for "missing". A parent id of -9
  // must mean no parent, not a person nobody has (the JSON import refuses a
  // dangling id, so this is the same refusal avoided one step earlier).
  value === undefined || value === '' || value === '0' || value === '-9';

/**
 * PLINK's six-column sex codes: 1 male, 2 female, 0 and -9 not recorded.
 * Anything else is refused rather than read as unknown, matching the JSON
 * import's refusal of an unrecognised sex.
 */
function sexOf(code: string | undefined, line: number): Sex {
  if (code === '1') return 'Male';
  if (code === '2') return 'Female';
  if (code === '0' || code === '-9') return 'Unknown';
  throw new Error(
    `Line ${line} has the unrecognised sex code "${String(code)}"; use 1 (male), 2 (female), or 0/-9 (not recorded).`,
  );
}

/** 2 = affected, 1 = unaffected, 0 / -9 = not recorded; anything else is refused. */
function phenotypeOf(code: string | undefined, line: number): boolean | null {
  if (code === '2') return true;
  if (code === '1') return false;
  if (code === '0' || code === '-9') return null;
  throw new Error(
    `Line ${line} has the unrecognised phenotype code "${String(code)}"; use 2 (affected), 1 (unaffected), or 0/-9 (not recorded).`,
  );
}

/**
 * Read a PED table into people and partner links.
 *
 * Throws on the same structural faults the JSON import rejects (duplicate ids,
 * a missing or self parent, a same-sex couple, a parent cycle), so a bad file
 * never reaches the solver, and refuses a table holding more than one family
 * (the app reads one family per file). Extra columns (genotypes, covariates)
 * are ignored.
 */
export function parsePed(text: string): PedImport {
  const persons: Person[] = [];
  const seen = new Set<string>();
  const parents: { child: string; father: string | null; mother: string | null }[] = [];
  // PED ids are scoped to their family column, but this app reads one family
  // per file and uses the ids as chart-wide ids. Two families in one table
  // therefore either collide on ids (a misleading duplicate error) or link a
  // child to a parent from another family. Refuse explicitly instead of
  // namespacing: changing the ids would change the chart the author wrote.
  let familyId: string | null = null;

  // A classic-Mac file ends rows with a bare CR; splitting only on LF would
  // read the whole table as one row and swallow every person after the first
  // as genotype columns.
  text.split(/\r\n|\r|\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const cells = trimmed.split(/\s+/);
    if (cells.length < 6) {
      throw new Error(
        `Line ${index + 1} has ${cells.length} columns; a PED row needs at least six (family, individual, father, mother, sex, phenotype).`,
      );
    }
    const family = at(cells, 0);
    const id = at(cells, 1);
    const father = at(cells, 2);
    const mother = at(cells, 3);
    const sexCode = at(cells, 4);
    const phenotypeCode = at(cells, 5);
    if (familyId === null) familyId = family;
    else if (family !== familyId) {
      throw new Error(
        `This PED table holds more than one family (“${familyId}” and “${family}”); the app reads one family per file. Split the file so each file holds one family.`,
      );
    }
    if (!id) throw new Error(`Line ${index + 1} has no individual id.`);
    const idProblem = personIdProblem(id);
    if (idProblem) {
      throw new Error(
        `Individual id "${id}" ${idProblem}; such an id cannot survive partner links or a PED table.`,
      );
    }
    if (seen.has(id)) throw new Error(`Duplicate individual id "${id}".`);
    seen.add(id);
    persons.push({
      id,
      label: id,
      sex: sexOf(sexCode, index + 1),
      affected: phenotypeOf(phenotypeCode, index + 1),
      obligate_carrier: false,
      deceased: false,
      mother_id: null,
      father_id: null,
    });
    parents.push({
      child: id,
      father: missing(father) ? null : father,
      mother: missing(mother) ? null : mother,
    });
    // Refuse on size as soon as a row tips the table past the cap, instead of
    // building every person and link first: throwing here aborts forEach. The
    // App re-checks with the real file name; the parser was never handed one,
    // so it says "This PED table".
    const tooMany = personCapRefusal('This PED table', persons.length);
    if (tooMany) throw new Error(tooMany);
  });

  if (persons.length === 0) {
    throw new Error('No PED rows were found.');
  }

  const byId = new Map(persons.map((person) => [person.id, person]));
  for (const link of parents) {
    const child = byId.get(link.child);
    if (!child) continue;
    for (const parentId of [link.mother, link.father]) {
      if (!parentId) continue;
      if (!byId.has(parentId)) {
        throw new Error(`"${child.label}" references missing parent "${parentId}".`);
      }
      if (parentId === child.id) {
        throw new Error(`"${child.label}" cannot be their own parent.`);
      }
    }
    if (link.mother && link.mother === link.father) {
      throw new Error(`"${child.label}" lists the same person as both parents.`);
    }
    child.mother_id = link.mother;
    child.father_id = link.father;
  }

  // Two men, or two women, cannot reproduce, so a child cannot have two
  // parents of the same sex. This runs before the cycle walk, the order the
  // JSON import uses, so a file that is both cyclic and same-sex reports the
  // same first fault in either format.
  for (const link of parents) {
    const child = byId.get(link.child);
    if (!child || !link.mother || !link.father) continue;
    const mother = byId.get(link.mother)!;
    const father = byId.get(link.father)!;
    if (!canBePartners(mother.sex, father.sex)) {
      throw new Error(
        `"${child.label}" has two ${mother.sex === 'Male' ? 'male' : 'female'} parents (${mother.label} and ${father.label}), which cannot reproduce.`,
      );
    }
  }

  // The same cycle refusal as the JSON import: a cyclic PED otherwise reaches
  // layout and the solver, which can only garble it rather than explain it.
  const cycle = parentCycleProblem(persons);
  if (cycle) throw new Error(cycle);

  const couples: CoupleEdge[] = [];
  const seenCouples = new Set<string>();
  for (const person of persons) {
    if (!person.mother_id || !person.father_id) continue;
    const key = coupleKey(person.mother_id, person.father_id);
    if (seenCouples.has(key)) continue;
    seenCouples.add(key);
    // Push the sorted pair directly, as the JSON parser does: the key is a
    // de-duplication token, never a way to read the couple back.
    couples.push(
      person.mother_id < person.father_id
        ? [person.mother_id, person.father_id]
        : [person.father_id, person.mother_id],
    );
  }

  return { persons, couples };
}

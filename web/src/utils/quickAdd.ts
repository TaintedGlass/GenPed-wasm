/**
 * Pedigree shorthand: turn a few typed lines into people and parent links.
 *
 * The manual path is click, click, click for every person and every parent
 * link. This reads the way a pedigree is dictated:
 *
 *   I-1 M unaffected
 *   I-2 F affected
 *   II-1 F affected : I-1, I-2
 *
 * One person per line (or per `;`). The first token is the name, then the sex
 * (`M`/`F`/`U`, or `male`/`female`/`unknown`), the phenotype (`A`/`U`/`?`, or
 * `affected`/`unaffected`), an optional `carrier`, and after `:` the names of
 * parents. Names resolve case-insensitively against the chart and against
 * people defined earlier in the same text. Anything that cannot be resolved is
 * a warning, never a guess: the line still adds the person, just without that
 * link.
 *
 * The person cap is not enforced here (FINAL-FIX-IMPORT 1): this reader
 * stays a pure transcription of the text — the dialog previews whatever it
 * returns, warnings and all — and the one refusal site is the App's commit
 * gate (`quickAddPersonRefusal`), which sees the chart this paste would
 * join. Capping here would need the same chart size anyway, and truncating
 * the preview would hide the over-size paste from the person fixing it.
 */
import type { Person, Sex } from '../types/genetics';
import { canBePartners } from '../engine/relationships';
import { at } from './at';

export interface QuickAddResult {
  persons: Person[];
  warnings: string[];
}

const MALE_SEX = /^(m|male|man|boy|1)$/i;
const FEMALE_SEX = /^(f|female|woman|girl|2)$/i;
const UNKNOWN_SEX = /^(u|unk|unknown|\?)$/i;

function parseSex(token: string | undefined): Sex {
  if (!token) return 'Unknown';
  if (MALE_SEX.test(token)) return 'Male';
  if (FEMALE_SEX.test(token)) return 'Female';
  return 'Unknown';
}

/** Whether a present token is an understood sex spelling, so a typo can warn. */
function knownSex(token: string): boolean {
  return MALE_SEX.test(token) || FEMALE_SEX.test(token) || UNKNOWN_SEX.test(token);
}

const AFFECTED_PHENOTYPE = /^(a|aff|affected|1|yes|y)$/i;
const UNAFFECTED_PHENOTYPE = /^(u|unaff|unaffected|0|no|n)$/i;
const UNRECORDED_PHENOTYPE = /^\?$/;

function parsePhenotype(token: string | undefined): boolean | null {
  if (!token) return null;
  if (AFFECTED_PHENOTYPE.test(token)) return true;
  if (UNAFFECTED_PHENOTYPE.test(token)) return false;
  return null;
}

/** Whether a present token is an understood phenotype spelling, so a typo can warn. */
function knownPhenotype(token: string): boolean {
  return AFFECTED_PHENOTYPE.test(token) || UNAFFECTED_PHENOTYPE.test(token) || UNRECORDED_PHENOTYPE.test(token);
}

function parseCarrier(token: string | undefined): boolean {
  return Boolean(token && /^(\*|c|carrier)$/i.test(token));
}

/**
 * A fresh person id.
 *
 * Never reused, even after a deletion: genomic calls and declared dosages are
 * stored under person ids, so a second `n2` would inherit the first one's data.
 * The numeric prefix keeps ids readable; the random suffix makes them unique.
 */
function nextId(taken: Set<string>): string {
  let index = 1;
  while (taken.has(`n${index}`)) index += 1;
  const cryptoApi = globalThis.crypto;
  for (;;) {
    const suffix =
      cryptoApi && typeof cryptoApi.randomUUID === 'function'
        ? cryptoApi.randomUUID().slice(0, 8)
        : Math.random().toString(36).slice(2, 10);
    const id = `n${index}-${suffix}`;
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

/**
 * Split one entry into its person part and its parent part at the `:`.
 *
 * A label may itself contain a colon (`II:1`), and so may a parent name, so
 * only a colon with whitespace on one side (or ending the line) separates:
 * a label's colon is glued to the rest of the label. `II:1 F affected` is
 * one person, `II:1 F affected : I:1` is a person and a parent.
 */
function splitParents(line: string): [head: string, parents: string] {
  const after = line.search(/:(?=\s|$)/);
  const before = line.search(/\s:/);
  const separator = after >= 0 ? after : before >= 0 ? before + 1 : -1;
  if (separator < 0) return [line, ''];
  return [line.slice(0, separator), line.slice(separator + 1)];
}

export function parseQuickAdd(text: string, existing: Person[]): QuickAddResult {
  const warnings: string[] = [];
  const persons: Person[] = [];
  const taken = new Set(existing.map((p) => p.id));
  // A repeated label is ambiguous, so lookups keep every match.
  const byLabel = new Map<string, Person[]>();
  const register = (person: Person) => {
    const key = person.label.trim().toLowerCase();
    byLabel.set(key, [...(byLabel.get(key) ?? []), person]);
  };
  for (const person of existing) register(person);

  const lines = text
    // Every line ending ped.ts accepts: a bare CR (classic Mac) would
    // otherwise merge rows and drop everyone after the first.
    .split(/\r\n|\r|\n/)
    .flatMap((line, lineIndex) =>
      line.split(';').map((segment) => ({ text: segment.trim(), line: lineIndex + 1 })),
    )
    .filter((entry) => entry.text && !entry.text.startsWith('#'));

  for (const { text: line, line: lineNumber } of lines) {
    const where = `Line ${lineNumber}`;
    const [headPart, parentPart] = splitParents(line);
    const tokens = headPart.trim().split(/\s+/).filter(Boolean);
    const label = tokens[0];
    if (!label) {
      warnings.push(`${where}: no name; line skipped.`);
      continue;
    }

    const sexToken = tokens[1];
    const sex = parseSex(sexToken);
    if (!sexToken) warnings.push(`${where}: "${label}" has no sex; read as unknown.`);
    // An unrecognised token must not pass as a deliberate "unknown": a typo
    // (`X`) or a word in the wrong slot (`carrier`) would otherwise change the
    // person with no trace.
    else if (!knownSex(sexToken)) {
      warnings.push(`${where}: "${sexToken}" is not a sex (use M, F or U); "${label}" read as unknown.`);
    }
    const phenotypeToken = tokens[2];
    const affected = parsePhenotype(phenotypeToken);
    // A carrier keyword in this slot is a modifier, not a bad phenotype.
    if (phenotypeToken && !knownPhenotype(phenotypeToken) && !parseCarrier(phenotypeToken)) {
      warnings.push(
        `${where}: "${phenotypeToken}" is not a phenotype (use A, U or ?); "${label}" left as not recorded.`,
      );
    }
    // The carrier flag may follow the phenotype (`I-2 F affected carrier`) or
    // stand in its place (`I-2 F carrier`), so every token after the label is
    // checked: reading only the fourth token silently dropped the flag when
    // the phenotype was omitted, and a flag in the sex slot was lost too.
    const carrier = tokens.slice(1).some((token) => parseCarrier(token));

    const parents: Person[] = [];
    for (const name of parentPart.split(/[,\s]+/).filter(Boolean)) {
      const matches = byLabel.get(name.toLowerCase()) ?? [];
      if (matches.length === 0) {
        warnings.push(`${where}: no person named "${name}" to link as a parent.`);
      } else if (matches.length > 1) {
        warnings.push(`${where}: "${name}" names ${matches.length} people; the parent link was left out.`);
      } else if (!parents.includes(at(matches, 0))) {
        parents.push(at(matches, 0));
      }
    }
    if (parents.length > 2) {
      warnings.push(`${where}: more than two parents; the extra ones were left out.`);
      parents.length = 2;
    }

    // Two men, or two women, cannot be a child's parents. Without this the
    // role loop below would put the second same-sex parent into the opposite
    // role, inventing a mother who is a man (or a father who is a woman). The
    // second link is dropped with a warning, like an unknown or ambiguous
    // name, rather than silently recorded as a fact the solver has to refute.
    if (parents.length === 2 && !canBePartners(at(parents, 0).sex, at(parents, 1).sex)) {
      const same = at(parents, 0).sex === 'Male' ? 'men' : 'women';
      warnings.push(
        `${where}: ${at(parents, 0).label} and ${at(parents, 1).label} are two ${same}; two ${same} cannot be parents, so the second link was left out.`,
      );
      parents.length = 1;
    }

    // The sex says which role a parent takes; an unknown-sex parent fills
    // whichever role is still free, in that order. Known sexes are assigned
    // first: a female listed after an unknown-sex parent must still be the
    // mother, not be pushed into the father slot by list order.
    let motherId: string | null = null;
    let fatherId: string | null = null;
    for (const parent of parents) {
      if (parent.sex === 'Female' && !motherId) motherId = parent.id;
      else if (parent.sex === 'Male' && !fatherId) fatherId = parent.id;
    }
    for (const parent of parents) {
      if (parent.id === motherId || parent.id === fatherId) continue;
      if (!motherId) motherId = parent.id;
      else if (!fatherId) fatherId = parent.id;
    }

    if ((byLabel.get(label.toLowerCase())?.length ?? 0) > 0) {
      warnings.push(`${where}: "${label}" already exists, so the label is now ambiguous.`);
    }
    const person: Person = {
      id: nextId(taken),
      label,
      sex,
      affected,
      obligate_carrier: carrier,
      deceased: false,
      mother_id: motherId,
      father_id: fatherId,
      generation: null,
      // Quick add has no twin shorthand: a twin is linked in the inspector.
    };
    persons.push(person);
    register(person);
  }

  return { persons, warnings };
}

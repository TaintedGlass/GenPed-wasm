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

export interface QuickAddResult {
  persons: Person[];
  warnings: string[];
}

function parseSex(token: string | undefined): Sex {
  if (!token) return 'Unknown';
  if (/^(m|male|man|boy|1)$/i.test(token)) return 'Male';
  if (/^(f|female|woman|girl|2)$/i.test(token)) return 'Female';
  return 'Unknown';
}

function parsePhenotype(token: string | undefined): boolean | null {
  if (!token) return null;
  if (/^(a|aff|affected|1|yes|y)$/i.test(token)) return true;
  if (/^(u|unaff|unaffected|0|no|n)$/i.test(token)) return false;
  return null;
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
  const at = after >= 0 ? after : before >= 0 ? before + 1 : -1;
  if (at < 0) return [line, ''];
  return [line.slice(0, at), line.slice(at + 1)];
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
    .split(/\r?\n/)
    .flatMap((line, lineIndex) =>
      line.split(';').map((segment) => ({ text: segment.trim(), line: lineIndex + 1 })),
    )
    .filter((entry) => entry.text && !entry.text.startsWith('#'));

  for (const { text: line, line: lineNumber } of lines) {
    const at = `Line ${lineNumber}`;
    const [headPart, parentPart] = splitParents(line);
    const tokens = headPart.trim().split(/\s+/).filter(Boolean);
    const label = tokens[0];
    if (!label) {
      warnings.push(`${at}: no name; line skipped.`);
      continue;
    }

    const sex = parseSex(tokens[1]);
    if (!tokens[1]) warnings.push(`${at}: "${label}" has no sex; read as unknown.`);
    const affected = parsePhenotype(tokens[2]);
    // The carrier flag may follow the phenotype (`I-2 F affected carrier`) or
    // stand in its place (`I-2 F carrier`), so every token after the sex is
    // checked: reading only the fourth token silently dropped the flag when
    // the phenotype was omitted.
    const carrier = tokens.slice(2).some((token) => parseCarrier(token));

    const parents: Person[] = [];
    for (const name of parentPart.split(/[,\s]+/).filter(Boolean)) {
      const matches = byLabel.get(name.toLowerCase()) ?? [];
      if (matches.length === 0) {
        warnings.push(`${at}: no person named "${name}" to link as a parent.`);
      } else if (matches.length > 1) {
        warnings.push(`${at}: "${name}" names ${matches.length} people; the parent link was left out.`);
      } else if (!parents.includes(matches[0])) {
        parents.push(matches[0]);
      }
    }
    if (parents.length > 2) {
      warnings.push(`${at}: more than two parents; the extra ones were left out.`);
      parents.length = 2;
    }

    // Two men, or two women, cannot be a child's parents. Without this the
    // role loop below would put the second same-sex parent into the opposite
    // role, inventing a mother who is a man (or a father who is a woman). The
    // second link is dropped with a warning, like an unknown or ambiguous
    // name, rather than silently recorded as a fact the solver has to refute.
    if (parents.length === 2 && !canBePartners(parents[0].sex, parents[1].sex)) {
      const same = parents[0].sex === 'Male' ? 'men' : 'women';
      warnings.push(
        `${at}: ${parents[0].label} and ${parents[1].label} are two ${same}; two ${same} cannot be parents, so the second link was left out.`,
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
      warnings.push(`${at}: "${label}" already exists, so the label is now ambiguous.`);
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
      twin_id: null,
      twin_zygosity: null,
    };
    persons.push(person);
    register(person);
  }

  return { persons, warnings };
}

import type { Person, Sex } from '../types/genetics';
import { at } from '../utils/at';

/** A partner edge stored as a stable, direction-free key. */
export type CoupleEdge = [string, string];

export function coupleKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * A direction-free pair key for in-memory memo and set keys only.
 *
 * {@link coupleKey} is readable but ambiguous when an id contains `|`:
 * `x|y` + `z` and `x` + `y|z` both read `x|y|z`. Stored couple edges keep that
 * form (and the importers refuse such ids), but a memo must never confuse two
 * pairs, so this length-prefixes each side.
 */
export function pairMemoKey(a: string, b: string): string {
  return a < b
    ? `${a.length}:${a}|${b.length}:${b}`
    : `${b.length}:${b}|${a.length}:${a}`;
}

/**
 * Read a partner key back into its pair, or null when the key is ambiguous.
 *
 * A key is exactly two non-empty parts joined by one `|`. An id containing a
 * `|` makes the key ambiguous (`x|y|z` could be any two of three ids), and a
 * `solo` key has no pair at all. Both importers refuse such ids, but a stored
 * chart written by an older build can still hold them, so a caller must skip
 * a null rather than guess a different couple.
 */
export function coupleFromKey(key: string): CoupleEdge | null {
  const parts = key.split('|');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return [parts[0], parts[1]];
}

/**
 * Why a person id cannot be used safely, or null.
 *
 * A partner edge is stored as `${a}|${b}`, so a `|` inside an id makes the key
 * ambiguous: the pair x + y|z reads back as x|y + z. Whitespace is refused
 * too, because a PED table is whitespace-delimited and such an id cannot
 * round-trip through it. Finally, PED spells “no person” as `0` (and PLINK as
 * `-9`), so an id of exactly `"0"` or `"-9"` would make the person's own row
 * and every parent link to them vanish on a PED round-trip.
 */
export function personIdProblem(id: string): string | null {
  if (id === '0') return 'is “0”, which PED reads as no person';
  if (id === '-9') return 'is “-9”, which PED reads as no person';
  if (id.includes('|')) return 'contains “|”';
  if (/\s/.test(id)) return 'contains whitespace';
  return null;
}

/**
 * The first parent cycle among `persons`, in words, or null when the parent
 * links are acyclic.
 *
 * Both importers (JSON in `utils/export.ts`, PED in `utils/ped.ts`) refuse
 * cycles through this one check, so the two readers cannot drift apart on
 * what a valid pedigree is. Labels are used in the message, falling back to
 * ids, because those are what a person sees when they open the file.
 */
export function parentCycleProblem(
  persons: { id: string; label: string; mother_id?: string | null; father_id?: string | null }[],
): string | null {
  const byId = new Map(persons.map((person) => [person.id, person]));
  const state = new Map<string, 'visiting' | 'done'>();
  // One explicit DFS stack replaces the recursive `visit` + path copying: a
  // file can chain thousands of parents, and the recursive walk overflowed
  // the call stack before any later size check could refuse the import. The
  // stack's ids are exactly the ancestor path the recursion carried, so a
  // back-edge still names the loop starting at the repeated person.
  type Frame = { id: string; parents: (string | null | undefined)[]; next: number };
  for (const start of persons) {
    if (state.get(start.id) === 'done') continue;
    const own = new Map<string, number>();
    const stack: Frame[] = [];
    const push = (id: string): void => {
      state.set(id, 'visiting');
      own.set(id, stack.length);
      const person = byId.get(id);
      stack.push({ id, parents: person ? [person.mother_id, person.father_id] : [], next: 0 });
    };
    push(start.id);
    while (stack.length) {
      const frame = at(stack, stack.length - 1);
      const parentId = frame.parents[frame.next];
      frame.next += 1;
      // An empty id is no link, the same rule the Rust validator applies; a
      // person literally named "" must not become everyone's parent.
      if (!parentId) {
        if (frame.next >= frame.parents.length) {
          state.set(frame.id, 'done');
          own.delete(frame.id);
          stack.pop();
        }
        continue;
      }
      const parentState = state.get(parentId);
      if (parentState === 'done') continue;
      if (parentState === 'visiting') {
        const at = own.get(parentId);
        const loopIds = at === undefined ? [parentId] : stack.slice(at).map((f) => f.id);
        const names = [...loopIds, parentId].map((pid) => byId.get(pid)?.label ?? pid);
        // Loops wider than 12 distinct people are elided rather than spelled
        // out (the closing repeat makes 13 rendered names at the threshold):
        // a 2000-person loop otherwise renders as a 22,000-character
        // message no reader can take in. The head, the tail, the closing
        // repeat and the rendered count still name the loop; short loops
        // keep the unchanged format, byte for byte.
        if (names.length <= 13) {
          return `Parent links form a cycle: ${names.join(' → ')}.`;
        }
        const head = names.slice(0, 6).join(' → ');
        const tail = names.slice(-3).join(' → ');
        return `Parent links form a cycle: ${head} → … → ${tail} (${names.length.toLocaleString('en-US')} people in the loop).`;
      }
      push(parentId);
    }
  }
  return null;
}

/** Person ids in a chart that cannot form an unambiguous couple key. */
export function ambiguousPersonIds(persons: { id: string }[]): string[] {
  return persons.map((person) => person.id).filter((id) => personIdProblem(id) !== null);
}

/**
 * Two people can be partners unless both are known to be the same sex.
 *
 * A man and a man, or a woman and a woman, cannot produce a child, so such a
 * couple is not a biological pairing and the solver would have to invent a
 * missing parent to make sense of their children.
 *
 * A person whose sex is unknown may be anybody, so an unknown-sex person may
 * partner with anyone.
 */
export function canBePartners(a: Sex, b: Sex): boolean {
  if (a === 'Male' && b === 'Male') return false;
  if (a === 'Female' && b === 'Female') return false;
  return true;
}

/**
 * The partner a person has whose sex conflicts with theirs, if any.
 *
 * Used when a person's sex changes: a couple that was valid can become
 * invalid, and the change must be refused rather than silently accepted.
 */
export function conflictingPartner(
  persons: Person[],
  couples: string[],
  id: string,
  sex: Sex,
): Person | null {
  const byId = new Map(persons.map((p) => [p.id, p]));
  const person = byId.get(id);
  if (!person) return null;
  for (const partnerId of partnerIds(persons, couples, id)) {
    const partner = byId.get(partnerId);
    if (partner && !canBePartners(sex, partner.sex)) return partner;
  }
  return null;
}

/**
 * The reason two people cannot be partners, in words.
 */
export function partnerSexConflict(a: Person, b: Person): string | null {
  if (canBePartners(a.sex, b.sex)) return null;
  const same = a.sex === 'Male' ? 'two men' : 'two women';
  return `${a.label} and ${b.label} are ${same}, and ${same} cannot reproduce. Change one person's sex, or link them another way.`;
}

/**
 * Every partner a person has, whether the link comes from a shared child or
 * from an explicit partner line. Missing people are ignored.
 */
export function partnerIds(persons: Person[], couples: string[], id: string): string[] {
  // An empty id is no person: the Rust partner walk filters it too, and every
  // child with no recorded parent has an empty/absent parent id.
  if (!id) return [];
  const valid = new Set(persons.map((p) => p.id));
  const ids = new Set<string>();
  for (const p of persons) {
    if (p.mother_id === id && p.father_id && valid.has(p.father_id)) ids.add(p.father_id);
    if (p.father_id === id && p.mother_id && valid.has(p.mother_id)) ids.add(p.mother_id);
  }
  for (const key of couples) {
    const pair = coupleFromKey(key);
    if (!pair) continue;
    const [a, b] = pair;
    if (a === id && valid.has(b)) ids.add(b);
    if (b === id && valid.has(a)) ids.add(a);
  }
  ids.delete(id);
  return [...ids];
}

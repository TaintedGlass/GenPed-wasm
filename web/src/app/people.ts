import { computeGenerations, roman } from '../engine/layout';
import type { Person } from '../types/genetics';
import { at } from '../utils/at';

/**
 * A fresh person id.
 *
 * An id must never be handed out twice, even after its person is deleted:
 * genomic calls, summaries and declared dosages are stored under it, so a
 * reused id would inherit the dead person's data. The numeric prefix keeps ids
 * readable; the random suffix is what makes them unique.
 */
export function uniqueId(persons: Person[]): string {
  const used = new Set(persons.map((p) => p.id));
  let index = 1;
  // Ids are `n<index>-<suffix>`, so the prefix is what has to be free: an exact
  // match alone would hand out `n1-…` forever, and a deleted person's prefix
  // would come back even though their stored calls are still under it.
  while (persons.some((p) => p.id === `n${index}` || p.id.startsWith(`n${index}-`))) index += 1;
  const cryptoApi = globalThis.crypto;
  for (;;) {
    const suffix =
      cryptoApi && typeof cryptoApi.randomUUID === 'function'
        ? cryptoApi.randomUUID().slice(0, 8)
        : Math.random().toString(36).slice(2, 10);
    const id = `n${index}-${suffix}`;
    if (!used.has(id)) return id;
  }
}

export function nextLabel(persons: Person[], generation: number): string {
  const prefix = `${roman(generation + 1)}-`;
  let max = 0;
  for (const p of persons) {
    if (!p.label.startsWith(prefix)) continue;
    const n = Number.parseInt(p.label.slice(prefix.length), 10);
    if (Number.isFinite(n)) max = Math.max(max, n);
  }
  return `${prefix}${max + 1}`;
}

/**
 * Keep auto-generated roman labels in step with a person's generation.
 *
 * The suffix is not carried over blindly: a parent-link edit can move this
 * person into a generation where their old number is already taken, which used
 * to leave two nodes reading "II-1". The lowest free suffix wins instead.
 */
export function relabelToGeneration(persons: Person[], id: string): Person[] {
  const person = persons.find((p) => p.id === id);
  if (!person) return persons;
  const match = /^([IVX]+)-(\d+)$/.exec(person.label);
  if (!match) return persons;
  const generation = computeGenerations(persons).get(id) ?? 0;
  const prefix = `${roman(generation + 1)}-`;
  const used = new Set(persons.filter((p) => p.id !== id).map((p) => p.label));
  let suffix = Number.parseInt(at(match, 2), 10);
  if (!Number.isFinite(suffix) || suffix < 1) suffix = 1;
  while (used.has(`${prefix}${suffix}`)) suffix += 1;
  const label = `${prefix}${suffix}`;
  if (label === person.label) return persons;
  return persons.map((p) => (p.id === id ? { ...p, label } : p));
}

/**
 * Whether a person patch would change anything.
 *
 * An `undefined` field is absence, not a value: it must not count as a change,
 * or a caller building a patch object with optional keys would push history for
 * nothing. Pure, tested in `appHistory.test.ts`.
 */
export function personPatchChanges(person: Person, patch: Partial<Person>): boolean {
  return Object.entries(patch).some(
    ([field, value]) => value !== undefined && person[field as keyof Person] !== value,
  );
}

/**
 * Stable projections for effects that read a derived slice of a value.
 *
 * React compares dependency arrays by identity. A parent that builds a fresh
 * `persons` array on every render (or an inspector table that rewrites the same
 * rows) would otherwise re-run expensive checks even when nothing they read
 * changed. `useStableValue` keeps the previous reference until the key built
 * from the fields the work reads actually changes, so the dependency array can
 * name the value honestly instead of suppressing exhaustive-deps.
 */
import { useRef } from 'react';
import type { Person } from '../types/genetics';

/** A collision-safe projection of the pedigree fields checks and kinship read. */
export function pedigreeTopologyKey(
  persons: readonly Person[],
  includeLabel = false,
): string {
  return JSON.stringify(
    persons.map((person) =>
      includeLabel
        ? [
            person.id,
            person.label,
            person.sex,
            person.mother_id ?? '',
            person.father_id ?? '',
          ]
        : [person.id, person.mother_id ?? '', person.father_id ?? ''],
    ),
  );
}

/** Return the previous value reference while `key` is unchanged. */
export function useStableValue<T>(value: T, key: string): T {
  const held = useRef({ key, value });
  if (held.current.key !== key) {
    held.current = { key, value };
  }
  return held.current.value;
}

/**
 * Building and counting a sample -> person map.
 *
 * Keys here are sample labels from the imported file, which is arbitrary
 * text: a sample may literally be named "__proto__". On a plain object,
 * `map['__proto__'] = personId` invokes the setter on Object.prototype
 * instead of creating an own property, so the assignment silently vanishes
 * (it does not pollute the prototype — the mapping is just lost). Every map
 * the UI builds therefore lives on a null prototype, the same discipline
 * `suggestSampleMap` (import.ts) and the store summaries already use.
 *
 * Note the split: *spreading* such a map into `{...map}` copies an own
 * "__proto__" key safely (spread defines, it does not assign), but the
 * result is a plain object again, so the next assignment is lost. Copies
 * must go through here, never through a spread followed by `next[sample] =`.
 */

/** An empty sample map, with a null prototype. */
export function emptySampleMap(): Record<string, string> {
  return Object.create(null);
}

/**
 * A null-prototype copy of `state` with `sample` mapped to `personId`.
 * The input is never mutated, whatever its prototype.
 */
export function withSampleMapping(
  state: Record<string, string>,
  sample: string,
  personId: string,
): Record<string, string> {
  const next: Record<string, string> = Object.assign(Object.create(null), state);
  next[sample] = personId;
  return next;
}

/** A null-prototype copy of `state` with `sample`'s mapping removed. */
export function withoutSampleMapping(
  state: Record<string, string>,
  sample: string,
): Record<string, string> {
  const next: Record<string, string> = Object.assign(Object.create(null), state);
  delete next[sample];
  return next;
}

/** How many samples are mapped. Counts own keys only. */
export function mappedSampleCount(sampleMap: Record<string, string>): number {
  return Object.keys(sampleMap).length;
}

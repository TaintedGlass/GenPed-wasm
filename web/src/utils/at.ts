/**
 * Read an array entry the caller has already proven to be in range.
 *
 * `noUncheckedIndexedAccess` types every index read as possibly undefined,
 * even when the index is a loop counter bounded by the same array's length or
 * a person index the caller validated. Callers use this instead of `!` so the
 * invariant is still checked at runtime: a violated invariant throws here
 * rather than leaking `undefined` into the arithmetic, where it would silently
 * become NaN and corrupt a likelihood or a posterior.
 */
export function at<T>(values: ArrayLike<T>, index: number): T {
  const value = values[index];
  if (value === undefined) {
    throw new RangeError(`Index ${index} is out of range (length ${values.length}).`);
  }
  return value;
}

/**
 * Read a record entry the caller has already proven to be present.
 *
 * Same contract as `at` for keyed lookups: a missing entry is a violated
 * invariant, not a reason to substitute a default that would change what a
 * clinical number means.
 */
export function entry<T>(record: Readonly<Record<string, T>>, key: string): T {
  const value = record[key];
  if (value === undefined) {
    throw new RangeError(`No entry for "${key}".`);
  }
  return value;
}

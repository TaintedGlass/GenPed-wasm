/** "1 marker" / "2 markers", with an optional irregular plural. */
export function plural(count: number, one: string, many?: string): string {
  return `${count.toLocaleString()} ${count === 1 ? one : (many ?? `${one}s`)}`;
}

/** Just the inflected noun, for sentences that show the count separately. */
export function countWord(count: number, one: string, many?: string): string {
  return count === 1 ? one : (many ?? `${one}s`);
}

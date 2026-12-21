/**
 * "1 marker" / "2 markers", with an optional irregular plural.
 *
 * The count is grouped in one fixed English locale: the sentence around it is
 * English, so a de-DE host must not render "2.500 markers" or an ar-EG host
 * Arabic-Indic digits.
 */
export function plural(count: number, one: string, many?: string): string {
  return `${count.toLocaleString('en-GB')} ${count === 1 ? one : (many ?? `${one}s`)}`;
}

/** Just the inflected noun, for sentences that show the count separately. */
export function countWord(count: number, one: string, many?: string): string {
  return count === 1 ? one : (many ?? `${one}s`);
}

/**
 * One percentage format for the whole app.
 *
 * A probability and a QC statistic are both printed as a percentage, but they
 * are not the same kind of number. A posterior of 0.0004 is a real, if tiny,
 * chance and must not read as "0.0%" beside "Compatible"; a call rate of
 * 0.0004 is a measurement that rounds to zero and should say so. That is the
 * one deliberate difference, and it is the `indicateBelow` option: on by
 * default, off where a QC statistic needs the plain rounded reading.
 *
 * `formatPercent` is the prose form; `formatPercentCell` is the table form,
 * where an em dash fits a column and "not available" does not. Both live here
 * so two panels cannot drift into two different numbers for one value.
 */
export interface PercentOptions {
  /** Decimal places. Default 1. */
  digits?: number;
  /** What a null value prints as. Default "not available". */
  nullText?: string;
  /** Drop a trailing ".0" (the reproducibility prose reads "50%", not "50.0%"). */
  trimZero?: boolean;
  /**
   * Keep a probability off both rounded extremes: a positive value that would
   * round to zero prints as "<0.1%", and one below 1 that would round to a
   * full 100% prints as ">99.9%". Default true; pass false for a QC
   * statistic, where 0.0% and 100.0% are the readings.
   */
  indicateBelow?: boolean;
}

export function formatPercent(value: number | null, options: PercentOptions = {}): string {
  const { digits = 1, nullText = 'not available', trimZero = false, indicateBelow = true } = options;
  // NaN and ±Infinity are not percentages: printing them as "NaN%" would put a
  // broken number in prose where a missing value belongs.
  if (value === null || !Number.isFinite(value)) return nullText;
  const scaled = value * 100;
  // The smallest value that still rounds up to one unit in the last place.
  const smallest = 10 ** -digits;
  if (indicateBelow && value > 0 && scaled < smallest / 2) {
    return `<${smallest.toFixed(digits)}%`;
  }
  const text = scaled.toFixed(digits);
  // A probability below one that rounds up to a full 100% would claim a
  // certainty it does not have: 0.995 at zero decimals, 0.9996 at one. Mirror
  // the below-zero guard with an open upper bound; exactly 1 still reads 100%.
  if (indicateBelow && value > 0 && value < 1 && text === (100).toFixed(digits)) {
    return `>${(100 - smallest).toFixed(digits)}%`;
  }
  return `${trimZero ? text.replace(/\.0+$/, '') : text}%`;
}

/** The table form. A missing value is a dash, never a zero. */
export function formatPercentCell(
  value: number | null,
  options: Omit<PercentOptions, 'nullText'> & { nullText?: string } = {},
): string {
  return formatPercent(value, { ...options, nullText: options.nullText ?? '—' });
}

/**
 * Human-readable probability percentages for controls and readouts.
 *
 * Small genetic rates (de novo mutation, allele frequency) are real numbers,
 * not zero: printing "0.00%" for 1e-5 would hide the value the user typed. The
 * display stays in percent, switches to scientific notation below 0.01%, and
 * keeps two significant digits so 0.0001 still reads as 0.01%.
 */
const SUPERSCRIPTS: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '-': '⁻',
  '+': '⁺',
};

function superscript(number: number): string {
  return String(number)
    .split('')
    .map((ch) => SUPERSCRIPTS[ch] ?? ch)
    .join('');
}

function trimNumber(text: string): string {
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

/** Format a probability in [0, 1] as a percentage without rounding it away. */
export function formatProbability(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value <= 0) return '0%';
  const pct = value * 100;
  if (pct >= 0.1) {
    const rounded = Number(pct.toFixed(2));
    // A probability below one that rounds to 100% must not claim certainty.
    if (value < 1 && rounded >= 100) return '>99.99%';
    return `${rounded}%`;
  }
  if (pct >= 0.01) return `${trimNumber(pct.toPrecision(2))}%`;
  const [mantissa, exponent] = pct.toExponential(1).split('e');
  return `${mantissa ?? '0'}×10${superscript(Number(exponent ?? 0))}%`;
}

/** A compact decimal for a numeric probability input (e.g. 1e-5, 0.25, 0). */
export function formatProbabilityInput(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (value === 0) return '0';
  if (value >= 0.001) return String(Number(value.toPrecision(6)));
  return value.toExponential();
}

/**
 * The chart's zoom range.
 *
 * The floor is a reading limit, not a numerical guard. At a quarter of the
 * fitted scale a pedigree is still a legible overview; below it the drawing is
 * a speck with no information in it, and the only way back is a control the
 * user can no longer see. The cap keeps one node from filling the frame.
 */
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 4;

export function clampZoom(value: number): number {
  // Math.min/max propagate NaN (and Infinity would pin to a bound); a
  // non-finite reading means the view state is already broken, so fall back
  // to the neutral zoom instead of poisoning the viewBox permanently.
  if (!Number.isFinite(value)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

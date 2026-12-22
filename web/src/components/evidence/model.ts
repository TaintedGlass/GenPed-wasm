/**
 * Shared vocabulary of the evidence wizard: its step list, the draft record
 * each marker keeps while being declared, and the small formatting and
 * clamping helpers every step uses.
 */
import type { Marker } from '../../types/genomics';

export const STEPS = [
  { id: 'source', label: 'Source' },
  { id: 'mapping', label: 'Mapping' },
  { id: 'validation', label: 'Validation' },
  { id: 'apply', label: 'Apply' },
] as const;

export type EvidenceWizardStep = (typeof STEPS)[number]['id'];

export interface Draft {
  diseaseAllele: 'REF' | 'ALT';
  errorRate: number;
  minQuality: number;
}

export type NumericDraftField = 'errorRate' | 'minQuality';

export const DEFAULT_DRAFT: Draft = { diseaseAllele: 'ALT', errorRate: 0.001, minQuality: 0 };

/** "1 marker" / "2 markers", with the irregular plural spelled out. */
export function plural(count: number, one: string, many?: string): string {
  return `${count.toLocaleString()} ${count === 1 ? one : (many ?? `${one}s`)}`;
}

export function labelOf(marker: Marker | null, id: string): string {
  return marker?.rsid ?? id;
}

export function clampErrorRate(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(0.5, Math.max(0, value));
}

export function clampQuality(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

/**
 * An empty draft set keyed by marker id.
 *
 * Marker ids are file data: on a plain `{}` a marker called `__proto__`
 * would set the prototype instead of storing its draft, and the draft
 * would silently vanish. A null-prototype object keeps every id as data.
 */
export function emptyDrafts(): Record<string, Draft> {
  return Object.create(null) as Record<string, Draft>;
}

/**
 * The text still being typed for a numeric field, per marker and field.
 *
 * A number input cannot hold a partial value like `0.`: it reports `''`, and
 * writing the parsed number back erases the decimal point mid-entry. The draft
 * keeps the raw text until it parses; only the committed number is what the
 * validation, save and apply steps read.
 */
export function emptyDraftText(): Record<string, Partial<Record<NumericDraftField, string>>> {
  return Object.create(null);
}

/**
 * Named import presets, remembered in localStorage.
 *
 * A configuration is a mapping plus a format, never a claim about the data:
 * loading one says "these columns mean these fields", not "this file has these
 * samples". The key is versioned so a future shape change can migrate instead
 * of reading old JSON as if it were new.
 */
import type { ImportFormat } from './formats';
import type { ColumnMapping } from './mapping';
import { emptySampleMap } from './sampleMap';

export interface SavedImportConfiguration {
  id: string;
  name: string;
  format: ImportFormat;
  mapping: ColumnMapping;
  savedAt: number;
}

export const IMPORT_CONFIGURATIONS_KEY = 'genped.import-configurations.v1';

const FORMATS: ImportFormat[] = ['auto', 'csv', 'tsv', 'vcf', 'vcf.gz', 'plink'];

const MAPPING_FIELDS = [
  'chromosome',
  'position',
  'rsid',
  'markerId',
  'gene',
  'ref',
  'alt',
  'assembly',
  'sample',
  'genotype',
  'status',
  'quality',
] as const;

import { defaultStorage } from '../utils/storage';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isImportFormat(value: unknown): value is ImportFormat {
  return typeof value === 'string' && (FORMATS as string[]).includes(value);
}

/** Fill every field of a mapping, so stored JSON from an older build still fits. */
function sanitiseMapping(value: unknown): ColumnMapping {
  const source = isRecord(value) ? value : {};
  const mapping: ColumnMapping = {
    chromosome: null,
    position: null,
    rsid: null,
    markerId: null,
    gene: null,
    ref: null,
    alt: null,
    assembly: null,
    sample: null,
    genotype: null,
    status: null,
    quality: null,
    // Null prototype: a saved header named "__proto__" must round-trip as
    // data, not hit the prototype setter below (see sampleMap.ts).
    samples: emptySampleMap(),
  };
  for (const field of MAPPING_FIELDS) {
    const cell = source[field];
    mapping[field] = typeof cell === 'string' && cell.trim() !== '' ? cell : null;
  }
  if (isRecord(source.samples)) {
    for (const [header, label] of Object.entries(source.samples)) {
      // An empty label means "skip this column", so it is kept as-is.
      if (typeof label === 'string') mapping.samples[header] = label;
    }
  }
  return mapping;
}

function newId(): string {
  const cryptoApi = typeof crypto === 'undefined' ? null : crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Read every saved configuration.
 *
 * Corrupt JSON or a malformed entry is skipped, never thrown: a bad preset
 * must not stop the import dialog from opening.
 */
export function loadImportConfigurations(storage: Storage | null = defaultStorage()): SavedImportConfiguration[] {
  if (!storage) return [];
  let raw: string | null;
  try {
    raw = storage.getItem(IMPORT_CONFIGURATIONS_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const configurations: SavedImportConfiguration[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry)) continue;
    const { id, name, format, mapping, savedAt } = entry;
    if (typeof id !== 'string' || !id) continue;
    if (typeof name !== 'string' || !name.trim()) continue;
    if (!isImportFormat(format)) continue;
    if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) continue;
    configurations.push({
      id,
      name: name.trim(),
      format,
      mapping: sanitiseMapping(mapping),
      savedAt,
    });
  }
  return configurations;
}

/** Append a named preset and return it, with the id and timestamp it was given. */
export function saveImportConfiguration(
  input: { name: string; format: ImportFormat; mapping: ColumnMapping },
  storage: Storage | null = defaultStorage(),
): SavedImportConfiguration {
  const name = input.name.trim();
  if (!name) throw new Error('An import configuration needs a name.');
  if (!isImportFormat(input.format)) {
    throw new Error('An import configuration needs a known file format.');
  }
  if (!storage) {
    throw new Error(
      'This browser cannot remember import configurations: localStorage is unavailable.',
    );
  }
  const configuration: SavedImportConfiguration = {
    id: newId(),
    name,
    format: input.format,
    mapping: sanitiseMapping(input.mapping),
    savedAt: Date.now(),
  };
  const existing = loadImportConfigurations(storage);
  try {
    storage.setItem(IMPORT_CONFIGURATIONS_KEY, JSON.stringify([...existing, configuration]));
  } catch (cause) {
    throw new Error(
      `The import configuration could not be saved: ${cause instanceof Error ? cause.message : 'storage refused it'}.`,
    );
  }
  return configuration;
}

/** Remove one preset. An unknown id is a no-op. */
export function deleteImportConfiguration(id: string, storage: Storage | null = defaultStorage()): void {
  if (!storage) return;
  const existing = loadImportConfigurations(storage);
  const next = existing.filter((configuration) => configuration.id !== id);
  if (next.length === existing.length) return;
  try {
    storage.setItem(IMPORT_CONFIGURATIONS_KEY, JSON.stringify(next));
  } catch (cause) {
    throw new Error(
      `The import configuration could not be deleted: ${cause instanceof Error ? cause.message : 'storage refused it'}.`,
    );
  }
}

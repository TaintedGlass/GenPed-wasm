/**
 * Remembered evidence draft sets for the Inheritance workbench.
 *
 * A configuration is a name and the drafts the user had declared at the time:
 * marker id, disease allele, error rate and quality floor. It is deliberately
 * *not* the outcome of reading those drafts. Dosages, usable counts and
 * warnings belong to the calls currently loaded, and storing them would let a
 * reopened configuration show yesterday's answer beside today's dataset.
 *
 * Everything lives in localStorage under one versioned key. Reads are
 * defensive: corrupt JSON, a shape from another version, or one bad entry
 * yields an empty or shorter list rather than an exception in the middle of a
 * render.
 */
import { normaliseErrorRate, normaliseMinQuality } from './markerEvidence';
import type { EvidenceDraft } from './evidenceWorkflow';

export const EVIDENCE_CONFIGURATIONS_STORE_KEY = 'genped.inheritance-configs.v1';

export interface SavedEvidenceConfiguration {
  id: string;
  name: string;
  drafts: EvidenceDraft[];
  savedAt: number;
}

/** The shape written under the store key. `version` makes a future migration honest. */
interface EvidenceConfigurationStore {
  version: 1;
  configurations: SavedEvidenceConfiguration[];
}

const DEFAULT_NAME = 'Untitled configuration';

import { defaultStorage } from '../utils/storage';

function newId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return `cfg-${cryptoApi.randomUUID()}`;
  }
  return `cfg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * One draft as it may be stored, or null when it does not name a marker and an
 * allele. Only the four draft fields are copied: anything else that reached
 * the object (a person's dosage, a solver record) is dropped here.
 */
function normaliseDraft(raw: unknown): EvidenceDraft | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Partial<EvidenceDraft>;
  const markerId = typeof item.markerId === 'string' ? item.markerId.trim() : '';
  if (!markerId) return null;
  if (item.diseaseAllele !== 'REF' && item.diseaseAllele !== 'ALT') return null;
  return {
    markerId,
    diseaseAllele: item.diseaseAllele,
    errorRate: normaliseErrorRate(
      typeof item.errorRate === 'number' ? item.errorRate : Number.NaN,
    ),
    minQuality: normaliseMinQuality(
      typeof item.minQuality === 'number' ? item.minQuality : undefined,
    ),
  };
}

/** A draft list with invalid entries dropped and one draft per marker kept. */
function normaliseDrafts(raw: unknown): EvidenceDraft[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const drafts: EvidenceDraft[] = [];
  for (const entry of raw) {
    const draft = normaliseDraft(entry);
    if (!draft || seen.has(draft.markerId)) continue;
    seen.add(draft.markerId);
    drafts.push(draft);
  }
  return drafts;
}

function normaliseConfiguration(raw: unknown): SavedEvidenceConfiguration | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Partial<SavedEvidenceConfiguration>;
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  if (!id) return null;
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  return {
    id,
    name: name || DEFAULT_NAME,
    drafts: normaliseDrafts(item.drafts),
    savedAt:
      typeof item.savedAt === 'number' && Number.isFinite(item.savedAt) && item.savedAt >= 0
        ? item.savedAt
        : 0,
  };
}

function readStore(storage: Storage | null): SavedEvidenceConfiguration[] {
  if (!storage) return [];
  try {
    const text = storage.getItem(EVIDENCE_CONFIGURATIONS_STORE_KEY);
    if (!text) return [];
    const raw = JSON.parse(text) as unknown;
    // Accept the versioned object this module writes, and a bare array from a
    // hand-edited or older store, so one shape change does not lose everything.
    // A store stamped with another version is not read as if it were this one:
    // its fields may mean something else.
    let entries: unknown[] = [];
    if (Array.isArray(raw)) {
      entries = raw;
    } else if (raw && typeof raw === 'object') {
      const store = raw as Partial<EvidenceConfigurationStore>;
      const sameShape = store.version === undefined || store.version === 1;
      if (sameShape && Array.isArray(store.configurations)) entries = store.configurations;
    }
    const seen = new Set<string>();
    const configurations: SavedEvidenceConfiguration[] = [];
    for (const entry of entries) {
      const configuration = normaliseConfiguration(entry);
      if (!configuration || seen.has(configuration.id)) continue;
      seen.add(configuration.id);
      configurations.push(configuration);
    }
    return configurations;
  } catch {
    return [];
  }
}

/**
 * Whether the stored payload is stamped with a version this build must not
 * write over.
 *
 * `readStore` deliberately reads a foreign version as no configurations; a
 * save that then wrote `version: 1` would destroy every entry of that newer
 * store. A bare array or an unstamped object is the shape this module and its
 * predecessor write, so those are still safe to rewrite; unreadable JSON is
 * left to the normal read/write path.
 */
function hasForeignVersion(storage: Storage | null): boolean {
  if (!storage) return false;
  try {
    const text = storage.getItem(EVIDENCE_CONFIGURATIONS_STORE_KEY);
    if (!text) return false;
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const version = (raw as { version?: unknown }).version;
    return version !== undefined && version !== 1;
  } catch {
    return false;
  }
}

/**
 * Write the store, reporting whether it landed.
 *
 * Returns false when there was nowhere to write or the write failed (quota,
 * blocked storage), like `persistFamilyStore`: a full localStorage must not
 * break the workbench, but it must not look like a save either, so the caller
 * can tell the user the configuration was not kept.
 */
function writeStore(configurations: SavedEvidenceConfiguration[], storage: Storage | null): boolean {
  if (!storage) return false;
  const store: EvidenceConfigurationStore = { version: 1, configurations };
  try {
    storage.setItem(EVIDENCE_CONFIGURATIONS_STORE_KEY, JSON.stringify(store));
    return true;
  } catch {
    return false;
  }
}

/** Every saved configuration, in the order it was saved. Corrupt storage reads as none. */
export function loadEvidenceConfigurations(
  storage: Storage | null = defaultStorage(),
): SavedEvidenceConfiguration[] {
  return readStore(storage);
}

/**
 * Save a named draft set, and say whether it was kept.
 *
 * The drafts are copied and clamped on the way in, so the stored configuration
 * is exactly what a reload will produce. The configuration is always returned
 * (the workbench can keep showing it for this session), but `persisted` is
 * false when there was nowhere to write (no storage, a full quota) - the
 * same honest shape the family and tab stores use, so a caller does not
 * announce "Saved" for a write that never landed.
 */
export function saveEvidenceConfiguration(
  input: { name: string; drafts: EvidenceDraft[] },
  storage: Storage | null = defaultStorage(),
): { configuration: SavedEvidenceConfiguration; persisted: boolean } {
  const configuration: SavedEvidenceConfiguration = {
    id: newId(),
    name: input.name.trim() || DEFAULT_NAME,
    drafts: normaliseDrafts(input.drafts),
    savedAt: Date.now(),
  };
  const configurations = readStore(storage);
  configurations.push(configuration);
  // Never overwrite a store of another version: readStore read it as empty, so
  // writing here would silently drop every configuration it still holds.
  const persisted = hasForeignVersion(storage) ? false : writeStore(configurations, storage);
  return { configuration, persisted };
}

/**
 * Forget one configuration, and say whether the delete landed.
 *
 * Returns true only when a write was needed and `writeStore` accepted it —
 * the same honesty `saveEvidenceConfiguration`'s `persisted` reports. An
 * unknown id deletes nothing (`false`: no write promised, nothing landed),
 * and unavailable or refusing storage is `false`, never a claimed success.
 * A caller must not infer deletion from a reload's absence alone: corrupt
 * storage reads as an empty list, so absence after reload proves nothing
 * (FINAL-FIX-STORAGE 4).
 */
export function deleteEvidenceConfiguration(
  id: string,
  storage: Storage | null = defaultStorage(),
): boolean {
  const configurations = readStore(storage);
  const kept = configurations.filter((configuration) => configuration.id !== id);
  if (kept.length === configurations.length) return false;
  return writeStore(kept, storage);
}

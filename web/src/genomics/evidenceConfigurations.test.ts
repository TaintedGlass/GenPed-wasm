/**
 * Remembered draft sets: what survives localStorage and what must not.
 *
 * A configuration is the user's settings, never the answer those settings
 * produced. These tests pin the round trip, the clamping, and the refusal to
 * trust anything a previous version (or a person with a text editor) stored.
 */
import { at } from '../utils/at';
import { describe, expect, it } from 'vitest';
import {
  EVIDENCE_CONFIGURATIONS_STORE_KEY,
  deleteEvidenceConfiguration,
  loadEvidenceConfigurations,
  saveEvidenceConfiguration,
} from './evidenceConfigurations';
import type { EvidenceDraft } from './evidenceWorkflow';

interface TestStorage extends Storage {
  readonly text: string | null;
}

/** A Storage that behaves like localStorage for the one key under test. */
function memoryStorage(initial?: string): TestStorage {
  const entries = new Map<string, string>();
  if (initial !== undefined) entries.set(EVIDENCE_CONFIGURATIONS_STORE_KEY, initial);
  return {
    get length() {
      return entries.size;
    },
    clear: () => entries.clear(),
    getItem: (key: string) => entries.get(key) ?? null,
    key: (index: number) => [...entries.keys()][index] ?? null,
    removeItem: (key: string) => {
      entries.delete(key);
    },
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
    get text() {
      return entries.get(EVIDENCE_CONFIGURATIONS_STORE_KEY) ?? null;
    },
  };
}

const draft = (patch: Partial<EvidenceDraft> = {}): EvidenceDraft => ({
  markerId: 'rs334',
  diseaseAllele: 'ALT',
  errorRate: 0.001,
  minQuality: 0,
  ...patch,
});

describe('saved evidence configurations', () => {
  it('round-trips a named draft set under the versioned key', () => {
    const storage = memoryStorage();
    const { configuration: saved, persisted } = saveEvidenceConfiguration(
      { name: '  HBB carrier run  ', drafts: [draft(), draft({ markerId: 'rs1801133', diseaseAllele: 'REF' })] },
      storage,
    );

    expect(persisted).toBe(true);
    expect(saved.id).toBeTruthy();
    expect(saved.name).toBe('HBB carrier run');
    expect(saved.savedAt).toBeGreaterThan(0);
    expect(storage.text).toContain('"version":1');

    const loaded = loadEvidenceConfigurations(storage);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toEqual(saved);
    expect(at(loaded, 0).drafts.map((entry) => entry.markerId)).toEqual(['rs334', 'rs1801133']);
  });

  it('clamps drafts on the way in, so a reload reads what was written', () => {
    const storage = memoryStorage();
    saveEvidenceConfiguration(
      { name: 'loud', drafts: [draft({ errorRate: 0.9, minQuality: -4 })] },
      storage,
    );
    const loaded = loadEvidenceConfigurations(storage);
    expect(at(at(loaded, 0).drafts, 0).errorRate).toBe(0.5);
    expect(at(at(loaded, 0).drafts, 0).minQuality).toBe(0);
  });

  it('never stores a person-level outcome that reached the draft', () => {
    const storage = memoryStorage();
    const leaky = {
      ...draft(),
      observed_dosages: { p1: 2 },
      noUsableCall: ['p2'],
      warnings: ['p2 has no usable call'],
    } as EvidenceDraft;
    saveEvidenceConfiguration({ name: 'leaky', drafts: [leaky] }, storage);

    expect(storage.text).not.toContain('observed_dosages');
    expect(storage.text).not.toContain('p1');
    expect(storage.text).not.toContain('noUsableCall');
    const loaded = loadEvidenceConfigurations(storage);
    expect(Object.keys(at(at(loaded, 0).drafts, 0)).sort()).toEqual([
      'diseaseAllele',
      'errorRate',
      'markerId',
      'minQuality',
    ]);
  });

  it('reads corrupt JSON as no configurations instead of throwing', () => {
    expect(loadEvidenceConfigurations(memoryStorage('{not json'))).toEqual([]);
    expect(loadEvidenceConfigurations(memoryStorage('"a string"'))).toEqual([]);
    expect(loadEvidenceConfigurations(memoryStorage('{"version":1,"configurations":"nope"}'))).toEqual([]);
  });

  it('does not read a store stamped with another version as this one', () => {
    const stored = JSON.stringify({
      version: 2,
      configurations: [{ id: 'a', name: 'future', drafts: [draft()], savedAt: 1 }],
    });
    expect(loadEvidenceConfigurations(memoryStorage(stored))).toEqual([]);
    // The bare array of an older store and an unstamped object still read.
    const entry = { id: 'a', name: 'old', drafts: [draft()], savedAt: 1 };
    expect(loadEvidenceConfigurations(memoryStorage(JSON.stringify([entry])))).toHaveLength(1);
    expect(
      loadEvidenceConfigurations(memoryStorage(JSON.stringify({ configurations: [entry] }))),
    ).toHaveLength(1);
  });

  it('keeps two configurations that share a name, each deleted by its id', () => {
    const storage = memoryStorage();
    const first = saveEvidenceConfiguration({ name: 'same', drafts: [draft()] }, storage).configuration;
    const second = saveEvidenceConfiguration(
      { name: 'same', drafts: [draft({ markerId: 'rs1801133' })] },
      storage,
    ).configuration;
    expect(loadEvidenceConfigurations(storage).map((entry) => entry.id)).toEqual([
      first.id,
      second.id,
    ]);
    deleteEvidenceConfiguration(first.id, storage);
    expect(loadEvidenceConfigurations(storage).map((entry) => entry.id)).toEqual([second.id]);
  });

  it('round-trips an empty draft set instead of losing the name', () => {
    const storage = memoryStorage();
    const saved = saveEvidenceConfiguration({ name: 'empty', drafts: [] }, storage).configuration;
    const loaded = loadEvidenceConfigurations(storage);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toEqual(saved);
    expect(at(loaded, 0).drafts).toEqual([]);
  });

  it('drops entries that do not name a marker and an allele, and duplicate ids', () => {
    const stored = JSON.stringify({
      version: 1,
      configurations: [
        { id: 'a', name: 'keep', drafts: [draft()], savedAt: 1 },
        { id: 'a', name: 'duplicate id', drafts: [draft()], savedAt: 2 },
        { id: '', name: 'no id', drafts: [draft()], savedAt: 3 },
        {
          id: 'b',
          name: '',
          drafts: [
            { markerId: 'rs1', diseaseAllele: 'ALT', errorRate: 0.01, minQuality: 0 },
            { markerId: '', diseaseAllele: 'ALT', errorRate: 0.01, minQuality: 0 },
            { markerId: 'rs2', diseaseAllele: 'NOPE', errorRate: 0.01, minQuality: 0 },
            { markerId: 'rs1', diseaseAllele: 'REF', errorRate: 0.02, minQuality: 0 },
          ],
          savedAt: 4,
        },
      ],
    });
    const loaded = loadEvidenceConfigurations(memoryStorage(stored));
    expect(loaded.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(at(loaded, 0).name).toBe('keep');
    expect(at(loaded, 1).name).toBe('Untitled configuration');
    expect(at(loaded, 1).drafts.map((entry) => entry.markerId)).toEqual(['rs1']);
  });

  it('deletes one configuration and leaves the rest', () => {
    const storage = memoryStorage();
    const first = saveEvidenceConfiguration({ name: 'one', drafts: [draft()] }, storage).configuration;
    const second = saveEvidenceConfiguration({ name: 'two', drafts: [draft()] }, storage).configuration;
    deleteEvidenceConfiguration(first.id, storage);
    expect(loadEvidenceConfigurations(storage).map((entry) => entry.id)).toEqual([second.id]);
    // An unknown id is a no-op, not an empty store.
    deleteEvidenceConfiguration('missing', storage);
    expect(loadEvidenceConfigurations(storage)).toHaveLength(1);
  });

  it('works without storage: the configuration is returned but not kept', () => {
    expect(loadEvidenceConfigurations(null)).toEqual([]);
    const { configuration: saved, persisted } = saveEvidenceConfiguration(
      { name: 'nowhere', drafts: [draft()] },
      null,
    );
    expect(saved.name).toBe('nowhere');
    // Like persistFamilyStore: nowhere to write is a failed write, reported.
    expect(persisted).toBe(false);
    expect(() => deleteEvidenceConfiguration(saved.id, null)).not.toThrow();
  });

  it('reports persisted:false when storage refuses the write (F9)', () => {
    const blocked = {
      ...memoryStorage(),
      setItem: () => {
        throw new Error('quota');
      },
      getItem: () => {
        throw new Error('blocked');
      },
    };
    expect(loadEvidenceConfigurations(blocked)).toEqual([]);
    let result: ReturnType<typeof saveEvidenceConfiguration> | undefined;
    // Still no throw out of a save: the wizard stays alive to explain itself,
    // but it must not announce "Saved" for a write that never landed.
    expect(() => {
      result = saveEvidenceConfiguration({ name: 'blocked', drafts: [draft()] }, blocked);
    }).not.toThrow();
    expect(result?.persisted).toBe(false);
    expect(result?.configuration.name).toBe('blocked');
    expect(() => deleteEvidenceConfiguration('anything', blocked)).not.toThrow();
  });

  it('delete reports whether the delete landed (FINAL-FIX-STORAGE 4)', () => {
    const storage = memoryStorage();
    const first = saveEvidenceConfiguration({ name: 'one', drafts: [draft()] }, storage).configuration;
    const second = saveEvidenceConfiguration({ name: 'two', drafts: [draft()] }, storage).configuration;
    expect(deleteEvidenceConfiguration(first.id, storage)).toBe(true);
    expect(loadEvidenceConfigurations(storage).map((entry) => entry.id)).toEqual([second.id]);
    // An unknown id deletes nothing: no write promised, nothing landed.
    expect(deleteEvidenceConfiguration('missing', storage)).toBe(false);
    expect(loadEvidenceConfigurations(storage)).toHaveLength(1);
    // Nowhere to write is a refused delete, reported — not a silent success.
    expect(deleteEvidenceConfiguration(second.id, null)).toBe(false);
  });

  it('delete reports false when storage refuses the write (FINAL-FIX-STORAGE 4)', () => {
    const seed = saveEvidenceConfiguration({ name: 'kept', drafts: [draft()] }, memoryStorage()).configuration;
    const refusing = {
      ...memoryStorage(JSON.stringify({ version: 1, configurations: [seed] })),
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(loadEvidenceConfigurations(refusing).map((entry) => entry.id)).toEqual([seed.id]);
    let result: boolean | undefined;
    expect(() => {
      result = deleteEvidenceConfiguration(seed.id, refusing);
    }).not.toThrow();
    expect(result).toBe(false);
    // Still there: the wizard must keep it listed and selected.
    expect(loadEvidenceConfigurations(refusing).map((entry) => entry.id)).toEqual([seed.id]);
  });

  it('reports persisted:true when the write lands', () => {
    const storage = memoryStorage();
    const result = saveEvidenceConfiguration({ name: 'kept', drafts: [draft()] }, storage);
    expect(result.persisted).toBe(true);
    expect(loadEvidenceConfigurations(storage).map((entry) => entry.id)).toEqual([
      result.configuration.id,
    ]);
  });
});

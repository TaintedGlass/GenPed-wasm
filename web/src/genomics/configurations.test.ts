import { describe, expect, it } from 'vitest';
import { at } from '../utils/at';
import type { ColumnMapping } from './mapping';
import type { ImportFormat } from './formats';
import {
  deleteImportConfiguration,
  IMPORT_CONFIGURATIONS_KEY,
  loadImportConfigurations,
  saveImportConfiguration,
} from './configurations';

class MemoryStorage implements Storage {
  private values = new Map<string, string>();
  readFails = false;
  writeFails = false;

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    if (this.readFails) throw new Error('storage is blocked');
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    if (this.writeFails) throw new Error('quota exceeded');
    this.values.set(key, value);
  }
}

const MAPPING: ColumnMapping = {
  chromosome: 'chr',
  position: 'pos',
  rsid: 'id',
  markerId: null,
  gene: 'gene',
  ref: null,
  alt: null,
  assembly: null,
  sample: 'person',
  genotype: 'call',
  status: null,
  quality: null,
  samples: { S1: 'p1' },
};

describe('import configurations', () => {
  it('starts empty', () => {
    expect(loadImportConfigurations(new MemoryStorage())).toEqual([]);
  });

  it('saves and loads a named preset under a versioned key', () => {
    const storage = new MemoryStorage();
    const saved = saveImportConfiguration({ name: '  Long table  ', format: 'tsv', mapping: MAPPING }, storage);
    expect(saved.name).toBe('Long table');
    expect(saved.id).not.toBe('');
    expect(saved.savedAt).toBeGreaterThan(0);
    expect(storage.getItem(IMPORT_CONFIGURATIONS_KEY)).not.toBeNull();
    expect(IMPORT_CONFIGURATIONS_KEY).toMatch(/\.v1$/);
    expect(loadImportConfigurations(storage)).toEqual([saved]);
  });

  it('keeps several presets and deletes one by id', () => {
    const storage = new MemoryStorage();
    const first = saveImportConfiguration({ name: 'First', format: 'csv', mapping: MAPPING }, storage);
    const second = saveImportConfiguration({ name: 'Second', format: 'vcf', mapping: MAPPING }, storage);
    expect(loadImportConfigurations(storage)).toHaveLength(2);

    deleteImportConfiguration(first.id, storage);
    expect(loadImportConfigurations(storage).map((entry) => entry.id)).toEqual([second.id]);

    // Deleting an unknown id changes nothing.
    deleteImportConfiguration('nope', storage);
    expect(loadImportConfigurations(storage)).toHaveLength(1);
  });

  it('requires a name', () => {
    expect(() =>
      saveImportConfiguration({ name: '   ', format: 'csv', mapping: MAPPING }, new MemoryStorage()),
    ).toThrow(/needs a name/);
  });

  it('refuses an unknown format instead of saving one that reload would drop', () => {
    // The loader drops entries whose format it does not know: saving one would
    // report success and lose the preset on the next read.
    const storage = new MemoryStorage();
    expect(() =>
      saveImportConfiguration(
        { name: 'Bad', format: 'excel' as ImportFormat, mapping: MAPPING },
        storage,
      ),
    ).toThrow(/format/);
    expect(loadImportConfigurations(storage)).toEqual([]);
  });

  it('survives corrupt or foreign JSON', () => {
    const storage = new MemoryStorage();
    storage.setItem(IMPORT_CONFIGURATIONS_KEY, '{not json');
    expect(loadImportConfigurations(storage)).toEqual([]);

    storage.setItem(IMPORT_CONFIGURATIONS_KEY, JSON.stringify({ not: 'an array' }));
    expect(loadImportConfigurations(storage)).toEqual([]);

    storage.setItem(
      IMPORT_CONFIGURATIONS_KEY,
      JSON.stringify([
        { id: 'ok', name: 'Good', format: 'csv', savedAt: 1, mapping: MAPPING },
        { id: 'bad-format', name: 'Bad', format: 'excel', savedAt: 1, mapping: MAPPING },
        { id: 'bad-name', name: '', format: 'csv', savedAt: 1, mapping: MAPPING },
        null,
      ]),
    );
    expect(loadImportConfigurations(storage).map((entry) => entry.id)).toEqual(['ok']);
  });

  it('fills a mapping stored by an older build', () => {
    const storage = new MemoryStorage();
    storage.setItem(
      IMPORT_CONFIGURATIONS_KEY,
      JSON.stringify([
        { id: 'old', name: 'Old', format: 'csv', savedAt: 1, mapping: { chromosome: 'chr' } },
      ]),
    );
    const configuration = at(loadImportConfigurations(storage), 0);
    expect(configuration.mapping).toMatchObject({
      chromosome: 'chr',
      position: null,
      samples: {},
    });
  });

  it('keeps a saved sample column literally named "__proto__"', () => {
    // The header is file data round-tripped through JSON: on a plain {} the
    // assignment in sanitiseMapping would set the prototype and lose it.
    const storage = new MemoryStorage();
    const saved = saveImportConfiguration(
      {
        name: 'Proto',
        format: 'csv',
        mapping: { ...MAPPING, samples: JSON.parse('{"__proto__":"p1","S1":"p2"}') as Record<string, string> },
      },
      storage,
    );
    expect(Object.hasOwn(saved.mapping.samples, '__proto__')).toBe(true);
    expect(saved.mapping.samples['__proto__']).toBe('p1');
    expect(saved.mapping.samples.S1).toBe('p2');
    expect(Object.getPrototypeOf(saved.mapping.samples)).toBeNull();

    // And it survives the write/read round trip through localStorage.
    const loaded = at(loadImportConfigurations(storage), 0);
    expect(loaded.mapping.samples['__proto__']).toBe('p1');
    expect(Object.getPrototypeOf(loaded.mapping.samples)).toBeNull();
  });

  it('does not pretend to persist without storage', () => {
    expect(loadImportConfigurations(null)).toEqual([]);
    expect(() => deleteImportConfiguration('x', null)).not.toThrow();
    expect(() =>
      saveImportConfiguration({ name: 'No storage', format: 'csv', mapping: MAPPING }, null),
    ).toThrow(/localStorage is unavailable/);
  });

  it('reads nothing when storage refuses the read', () => {
    const storage = new MemoryStorage();
    storage.setItem(IMPORT_CONFIGURATIONS_KEY, JSON.stringify([]));
    storage.readFails = true;
    expect(loadImportConfigurations(storage)).toEqual([]);
  });

  it('reports a write that storage refuses instead of pretending it saved', () => {
    const storage = new MemoryStorage();
    storage.writeFails = true;
    expect(() =>
      saveImportConfiguration({ name: 'Blocked', format: 'csv', mapping: MAPPING }, storage),
    ).toThrow(/could not be saved: quota exceeded/);
    expect(loadImportConfigurations(storage)).toEqual([]);
  });

  it('reports a delete that storage refuses, but leaves an unknown id a no-op', () => {
    const storage = new MemoryStorage();
    const saved = saveImportConfiguration({ name: 'Keep', format: 'csv', mapping: MAPPING }, storage);
    expect(() => deleteImportConfiguration('unknown', storage)).not.toThrow();
    storage.writeFails = true;
    expect(() => deleteImportConfiguration(saved.id, storage)).toThrow(/could not be deleted/);
    expect(loadImportConfigurations(storage).map((entry) => entry.id)).toEqual([saved.id]);
  });
});

import { describe, expect, it } from 'vitest';
import {
  decompressedTooLarge,
  formatImportBytes,
  importTooLarge,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_TEXT_BYTES,
} from './importSize';

describe('import size limits', () => {
  it('prints a readable size', () => {
    expect(formatImportBytes(512)).toBe('512 B');
    expect(formatImportBytes(1536)).toBe('1.5 KiB');
    expect(formatImportBytes(MAX_IMPORT_BYTES)).toBe('100 MiB');
    expect(formatImportBytes(MAX_IMPORT_TEXT_BYTES)).toBe('256 MiB');
  });

  it('promotes the unit after rounding', () => {
    // 1,048,570 bytes rounds to 1024 KiB, which must print as 1 MiB.
    expect(formatImportBytes(1_048_570)).toBe('1 MiB');
    expect(formatImportBytes(1024 * 1024 - 1)).toBe('1 MiB');
    expect(formatImportBytes(1023)).toBe('1023 B');
    expect(formatImportBytes(1024)).toBe('1 KiB');
  });

  it('accepts a file at the limit and refuses one over it', () => {
    expect(importTooLarge('chart.json', MAX_IMPORT_BYTES)).toBeNull();
    const refused = importTooLarge('chart.json', MAX_IMPORT_BYTES + 1);
    expect(refused).toContain('chart.json');
    expect(refused).toMatch(/larger than .*100 MiB/);
    // A custom limit is honoured too, for a small test or a future format.
    expect(importTooLarge('tiny.csv', 11, 10)).toMatch(/11 B/);
  });

  it('names the decompression cap', () => {
    expect(decompressedTooLarge()).toMatch(/larger than 256 MiB/);
    expect(decompressedTooLarge(1024)).toMatch(/1 KiB/);
  });
});

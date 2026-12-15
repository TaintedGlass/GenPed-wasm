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
    expect(formatImportBytes(1536)).toBe('1.5 KB');
    expect(formatImportBytes(MAX_IMPORT_BYTES)).toBe('100 MB');
    expect(formatImportBytes(MAX_IMPORT_TEXT_BYTES)).toBe('256 MB');
  });

  it('accepts a file at the limit and refuses one over it', () => {
    expect(importTooLarge('chart.json', MAX_IMPORT_BYTES)).toBeNull();
    const refused = importTooLarge('chart.json', MAX_IMPORT_BYTES + 1);
    expect(refused).toContain('chart.json');
    expect(refused).toMatch(/larger than .*100 MB/);
    // A custom limit is honoured too, for a small test or a future format.
    expect(importTooLarge('tiny.csv', 11, 10)).toMatch(/11 B/);
  });

  it('names the decompression cap', () => {
    expect(decompressedTooLarge()).toMatch(/larger than 256 MB/);
    expect(decompressedTooLarge(1024)).toMatch(/1 KB/);
  });
});

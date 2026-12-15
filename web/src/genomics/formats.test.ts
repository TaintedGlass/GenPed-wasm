import { describe, expect, it, vi } from 'vitest';
import { FORMAT_OPTIONS, readImportFile, type ImportFormat } from './formats';

const VCF = `##fileformat=VCFv4.2
#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1
1\t100\trs1\tA\tG\t50\tPASS\t.\tGT\t0/1
`;

const PLINK = `FID IID PAT MAT SEX PHENOTYPE rs1_A rs1_G
F1 S1 0 0 1 -9 1 1
`;

function fileOf(content: string | Uint8Array, name: string): File {
  const part: BlobPart =
    typeof content === 'string' ? content : (content.slice().buffer as ArrayBuffer);
  return new File([part], name);
}

async function gzip(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe('readImportFile', () => {
  it('detects a VCF from its header', async () => {
    const read = await readImportFile(fileOf(VCF, 'calls.vcf'), 'auto');
    expect(read.kind).toBe('vcf');
    expect(read.fileName).toBe('calls.vcf');
    expect(read.text).toContain('#CHROM');
  });

  it('detects a PLINK .raw export from its header', async () => {
    const read = await readImportFile(fileOf(PLINK, 'cohort.raw'), 'auto');
    expect(read.kind).toBe('plink');
  });

  it('treats anything else as a delimited table', async () => {
    const read = await readImportFile(fileOf('rsid,chromosome,position\nrs1,1,100\n', 'data.csv'), 'auto');
    expect(read.kind).toBe('table');
  });

  it('gunzips a VCF.gz and detects the VCF inside it', async () => {
    const compressed = await gzip(VCF);
    const read = await readImportFile(fileOf(compressed, 'calls.vcf.gz'), 'auto');
    expect(read.kind).toBe('vcf');
    expect(read.text.startsWith('##fileformat=VCF')).toBe(true);
  });

  it('gunzips even when the user chose auto and the name has no .gz', async () => {
    const read = await readImportFile(fileOf(await gzip(VCF), 'calls.vcf'), 'auto');
    expect(read.kind).toBe('vcf');
  });

  it('refuses a declared vcf.gz that is not gzip', async () => {
    await expect(readImportFile(fileOf(VCF, 'calls.vcf.gz'), 'vcf.gz')).rejects.toThrow(/not gzip-compressed/);
  });

  it('refuses a declared VCF without a #CHROM header', async () => {
    await expect(readImportFile(fileOf('a,b\n1,2\n', 'calls.vcf'), 'vcf')).rejects.toThrow(/#CHROM/);
  });

  it('refuses a declared PLINK file that is not a .raw export', async () => {
    await expect(readImportFile(fileOf('a,b\n1,2\n', 'cohort.raw'), 'plink')).rejects.toThrow(/FID and IID/);
  });

  it('refuses an empty file', async () => {
    await expect(readImportFile(fileOf('   \n', 'empty.csv'), 'auto')).rejects.toThrow(/empty/);
  });

  it('refuses a file over the import cap before reading it', async () => {
    await expect(
      readImportFile(fileOf(VCF, 'calls.vcf'), 'auto', { fileBytes: 10 }),
    ).rejects.toThrow(/larger than .*can read in one import/);
  });

  it('refuses a gzip payload that expands past the text cap', async () => {
    // Highly compressible: a few bytes on disk, far more once decoded. The cap
    // is read chunk by chunk, so this is the gzip-bomb refusal, not a crash.
    const compressed = await gzip('a'.repeat(10_000));
    await expect(
      readImportFile(fileOf(compressed, 'bomb.vcf.gz'), 'auto', { textBytes: 100 }),
    ).rejects.toThrow(/decompressed file is larger/);
  });

  it('explains when the browser has no DecompressionStream', async () => {
    const compressed = await gzip(VCF);
    vi.stubGlobal('DecompressionStream', undefined);
    try {
      await expect(readImportFile(fileOf(compressed, 'calls.vcf.gz'), 'vcf.gz')).rejects.toThrow(
        /cannot decompress/,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports corrupt gzip instead of decoding it as text', async () => {
    const corrupt = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02, 0x03]);
    await expect(readImportFile(fileOf(corrupt, 'calls.vcf.gz'), 'auto')).rejects.toThrow(
      /could not be decompressed/,
    );
  });

  it('refuses binary content instead of importing replacement characters', async () => {
    await expect(
      readImportFile(fileOf(new Uint8Array([0x00, 0x01, 0x02]), 'mystery.bin'), 'csv'),
    ).rejects.toThrow(/binary/);
  });

  it('refuses UTF-8 control bytes that never appear in a genomic text file', async () => {
    await expect(
      readImportFile(fileOf(new Uint8Array([0x01, 0x02, 0x03]), 'mystery.bin'), 'csv'),
    ).rejects.toThrow(/binary/);
  });

  it('refuses bytes that are not valid UTF-8 instead of importing U+FFFD', async () => {
    // A Latin-1 name or a binary blob decodes to replacement characters; the
    // values would be silently corrupted, so the file is rejected.
    await expect(
      readImportFile(fileOf(new Uint8Array([0x61, 0x2c, 0x62, 0x0a, 0xff]), 'latin1.csv'), 'csv'),
    ).rejects.toThrow(/binary|UTF-8/);
  });

  it('strips a UTF-8 BOM and honours an explicit table format', async () => {
    const read = await readImportFile(fileOf('\uFEFFa,b\n1,2\n', 'data.vcf'), 'csv');
    expect(read.kind).toBe('table');
    expect(read.text.startsWith('a,b')).toBe(true);
  });
});

describe('FORMAT_OPTIONS', () => {
  it('offers every format exactly once', () => {
    const ids = FORMAT_OPTIONS.map((option) => option.id);
    const expected: ImportFormat[] = ['auto', 'csv', 'tsv', 'vcf', 'vcf.gz', 'plink'];
    expect(ids.sort()).toEqual([...expected].sort());
    for (const option of FORMAT_OPTIONS) {
      expect(option.label).not.toBe('');
      expect(option.hint).not.toBe('');
      expect(option.accept).not.toBe('');
    }
  });

  it('names binary PLINK files as out of scope', () => {
    const plink = FORMAT_OPTIONS.find((option) => option.id === 'plink');
    expect(plink?.hint).toMatch(/\.bed\/\.bim\/\.fam/);
    expect(plink?.hint).toMatch(/not supported/);
  });
});

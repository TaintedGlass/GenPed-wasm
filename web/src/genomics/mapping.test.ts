import { at, entry } from '../utils/at';
import { describe, expect, it } from 'vitest';
import { applyMapping, suggestMapping, type ColumnMapping } from './mapping';
import { callGenotype } from '../types/genomics';

const WIDE_CSV = `rsid,chromosome,position,gene,ref,alt,assembly,II-1,II-2
rs1,17,43044295,BRCA1,A,G,GRCh38,AG,AA
rs2,13,32340300,BRCA2,C,T,GRCh38,CC,.
`;

const LONG_TSV = `marker\tchromosome\tposition\tindividual\tgenotype\tquality
rs10\t1\t1000\tIII-1\t0/1\t40
rs10\t1\t1000\tII-1\t1/1\t40
`;

const VCF = `##fileformat=VCFv4.2
##reference=GRCh37
#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1\tS2
1\t100\trs100\tA\tG\t50\tPASS\t.\tGT:GQ\t0/1:50\t0|0:50
`;

const PLINK = `FID IID PAT MAT SEX PHENOTYPE rs1_A rs1_G
F1 S1 0 0 1 -9 1 1
F2 S2 0 0 2 -9 2 0
F3 S3 0 0 1 -9 0 2
`;

function mappingOf(partial: Partial<ColumnMapping>): ColumnMapping {
  return {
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
    samples: {},
    ...partial,
  };
}

describe('suggestMapping', () => {
  it('detects canonical columns and treats the rest as samples in a wide table', () => {
    const suggestion = suggestMapping(WIDE_CSV);
    expect(suggestion.layout).toBe('wide');
    expect(suggestion.mapping).toMatchObject({
      rsid: 'rsid',
      chromosome: 'chromosome',
      position: 'position',
      gene: 'gene',
      ref: 'ref',
      alt: 'alt',
      assembly: 'assembly',
      samples: { 'II-1': 'II-1', 'II-2': 'II-2' },
    });
    expect(suggestion.unrecognised).toEqual([]);
  });

  it('detects a long table from a sample column plus a genotype column', () => {
    const suggestion = suggestMapping(LONG_TSV);
    expect(suggestion.layout).toBe('long');
    expect(suggestion.mapping).toMatchObject({
      markerId: 'marker',
      sample: 'individual',
      genotype: 'genotype',
      quality: 'quality',
      samples: {},
    });
  });

  it('reads the VCF header and its sample columns', () => {
    const suggestion = suggestMapping(VCF);
    expect(suggestion.layout).toBe('wide');
    expect(suggestion.header[0]).toBe('#CHROM');
    expect(suggestion.mapping).toMatchObject({
      chromosome: '#CHROM',
      position: 'POS',
      rsid: 'ID',
      ref: 'REF',
      alt: 'ALT',
      quality: 'QUAL',
      status: 'FILTER',
      genotype: 'FORMAT',
      samples: { S1: 'S1', S2: 'S2' },
    });
    expect(suggestion.unrecognised).toEqual([]);
  });

  it('reads a PLINK .raw header: IID names the sample, metadata is listed', () => {
    const suggestion = suggestMapping(PLINK);
    expect(suggestion.layout).toBe('long');
    expect(suggestion.mapping.sample).toBe('IID');
    expect(suggestion.unrecognised).toEqual(['PAT', 'MAT', 'SEX', 'PHENOTYPE']);
  });

  it('reads a PLINK .raw header that begins with #FID #IID', () => {
    // Some exports prefix every header cell with `#`; the leading `#` is not a
    // comment, and treating it as one made the first sample row the header.
    const text = '#FID IID PAT MAT SEX PHENOTYPE rs1_A rs1_G\nF1 S1 0 0 1 -9 1 1\n';
    const suggestion = suggestMapping(text);
    expect(suggestion.header[0]).toBe('#FID');
    expect(suggestion.mapping.sample).toBe('IID');
    const outcome = applyMapping(text, suggestion.mapping);
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['S1']);
    expect(outcome.result.calls[0]).toMatchObject({ sample: 'S1', genotype: 'AG' });
  });

  it('keeps a sample column literally named "__proto__" as an own property', () => {
    // A wide header is file data: on a plain {} the assignment would set the
    // prototype instead of storing the sample, and the column would vanish.
    const text = `rsid,chromosome,position,__proto__,S2
rs1,1,100,A/G,C/T
`;
    const suggestion = suggestMapping(text);
    expect(Object.hasOwn(suggestion.mapping.samples, '__proto__')).toBe(true);
    expect(suggestion.mapping.samples['__proto__']).toBe('__proto__');
    expect(suggestion.mapping.samples.S2).toBe('S2');
    expect(Object.getPrototypeOf(suggestion.mapping.samples)).toBeNull();
  });

  it('keeps a VCF sample literally named "__proto__"', () => {
    const text = `##fileformat=VCFv4.2
#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\t__proto__\tS2
1\t100\trs1\tA\tG\t50\tPASS\t.\tGT\t0/1\t0|0
`;
    const suggestion = suggestMapping(text);
    expect(Object.hasOwn(suggestion.mapping.samples, '__proto__')).toBe(true);
    expect(suggestion.mapping.samples['__proto__']).toBe('__proto__');
    expect(Object.getPrototypeOf(suggestion.mapping.samples)).toBeNull();
  });

  it('returns an empty suggestion for text with no header row', () => {
    expect(suggestMapping('   ')).toEqual({
      header: [],
      mapping: mappingOf({}),
      layout: 'wide',
      unrecognised: [],
    });
  });
});

describe('applyMapping: table', () => {
  it('maps a header the detector does not know', () => {
    const outcome = applyMapping('seq,loc,rs,ref,alt,S1\n1,100,rs1,A,G,AG\n', mappingOf({
      chromosome: 'seq',
      position: 'loc',
      samples: { S1: 'p1' },
    }));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers[0]).toMatchObject({ id: 'rs1', chromosome: '1', position: 100 });
    expect(outcome.result.samples).toEqual(['p1']);
    expect(outcome.result.calls[0]).toMatchObject({ sample: 'p1', genotype: 'AG' });
  });

  it('lets the override win over detection for one field', () => {
    const outcome = applyMapping(
      'chromosome,position,pos2,rsid,S1\n1,100,200,rs1,AG\n',
      mappingOf({ position: 'pos2' }),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(at(outcome.result.markers, 0).position).toBe(200);
  });

  it('reads a long table through an explicit sample and genotype mapping', () => {
    const outcome = applyMapping(
      'marker,chromosome,position,who,gt2\nrs1,1,100,p1,AG\nrs1,1,100,p2,GG\n',
      mappingOf({ sample: 'who', genotype: 'gt2' }),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.format).toBe('long');
    expect(outcome.result.samples).toEqual(['p1', 'p2']);
    expect(outcome.result.calls.map((call) => callGenotype(call))).toEqual(['AG', 'GG']);
  });

  it('renames wide sample columns to the labels the user chose', () => {
    const outcome = applyMapping(WIDE_CSV, mappingOf({ samples: { 'II-1': 'mother', 'II-2': 'father' } }));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['mother', 'father']);
    expect(outcome.result.calls.map((call) => call.sample)).toContain('mother');
  });

  it('skips a sample column mapped to an empty label', () => {
    const outcome = applyMapping(WIDE_CSV, mappingOf({ samples: { 'II-1': 'mother', 'II-2': '' } }));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['mother']);
  });

  it('refuses to import when no coordinate column is mapped', () => {
    const outcome = applyMapping('foo,bar\n1,2\n', mappingOf({}));
    expect(outcome).toEqual({ ok: false, error: 'Map a chromosome column before importing.' });
  });

  it('keeps an explicit empty sample selection empty', () => {
    // Unchecking every sample column is a choice, not the absence of one: the
    // detected columns must not be resurrected.
    const outcome = applyMapping('chromosome,position,S1\n1,100,AG\n', mappingOf({}), {
      samplesExplicit: true,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toMatch(/No sample columns/);
  });

  it('refuses to import when no sample column is mapped', () => {
    const outcome = applyMapping('rsid,chromosome,position\nrs1,1,100\n', mappingOf({}));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toMatch(/No sample columns/);
  });

  it('imports its own suggestion for a wide table with a lone sample column', () => {
    // `Individual` names a long-table sample column, but there is no genotype
    // column: the table is wide, and the lone field must be a warning, not a
    // hard error that refuses the mapping the detector itself proposed.
    const text = 'chromosome,position,Individual,S1,S2\n1,100,p1,AG,AA\n';
    const suggestion = suggestMapping(text);
    expect(suggestion.layout).toBe('wide');
    const outcome = applyMapping(text, suggestion.mapping);
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['S1', 'S2']);
    expect(outcome.result.warnings.join(' ')).toMatch(/Individual/);
  });

  it('warns about a mapped column that the header does not carry', () => {
    const outcome = applyMapping(WIDE_CSV, mappingOf({ gene: 'gene_symbol_missing' }));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.warnings.join(' ')).toMatch(/gene_symbol_missing.*not found/);
  });

  it('keeps integer-like sample labels in header order', () => {
    // JS enumerates integer-like object keys ascending, so iterating the sample
    // map would project `10`, `2` as `2`, `10` and contradict the "in file
    // order" promise. The projection must follow the header.
    const text = 'chromosome,position,10,2\n1,100,AG,AA\n';
    const suggestion = suggestMapping(text);
    const outcome = applyMapping(text, suggestion.mapping);
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['10', '2']);
    expect(outcome.result.calls.map((call) => call.sample)).toEqual(['10', '2']);
  });

  it('keeps sample labels that name canonical fields as people', () => {
    // Written verbatim into the projection header, `gene`, `individual`,
    // `genotype` and `info` are re-read as fields or metadata: the people
    // vanish, and individual+genotype even turns the wide table long.
    const outcome = applyMapping(
      'chromosome,position,S1,S2,S3,S4\n1,100,AG,AA,CC,GG\n',
      mappingOf({ samples: { S1: 'gene', S2: 'individual', S3: 'genotype', S4: 'info' } }),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.format).toBe('wide');
    expect(outcome.result.samples).toEqual(['gene', 'individual', 'genotype', 'info']);
    expect(outcome.result.calls.map((call) => [call.sample, callGenotype(call)])).toEqual([
      ['gene', 'AG'],
      ['individual', 'AA'],
      ['genotype', 'CC'],
      ['info', 'GG'],
    ]);
  });

  it('refuses a mapped sample or genotype column the header no longer has', () => {
    // A saved configuration naming a column this file lost must not stay long
    // and project empty cells: the calls would silently disappear.
    const noSample = applyMapping('chromosome,position,S1\n1,100,AG\n', mappingOf({
      sample: 'individual',
      genotype: 'genotype',
    }));
    expect(noSample).toEqual({
      ok: false,
      error: 'The sample column “individual” was not found in the header.',
    });

    const noGenotype = applyMapping('chromosome,position,individual,S1\n1,100,p1,AG\n', mappingOf({
      sample: 'individual',
      genotype: 'gt_missing',
    }));
    expect(noGenotype).toEqual({
      ok: false,
      error: 'The genotype column “gt_missing” was not found in the header.',
    });
  });

  it('keeps the source header on the result for validation', () => {
    const outcome = applyMapping(WIDE_CSV, mappingOf({}));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.columns).toEqual([
      'rsid',
      'chromosome',
      'position',
      'gene',
      'ref',
      'alt',
      'assembly',
      'II-1',
      'II-2',
    ]);
  });

  it('quotes sample labels with a comma or a line break when rebuilding the header', () => {
    const comma = applyMapping('chromosome,position,"I,1",S2\n1,100,AG,AA\n', mappingOf({}));
    if (!comma.ok) throw new Error(comma.error);
    expect(comma.result.samples).toEqual(['I,1', 'S2']);
    expect(comma.result.calls.map((call) => callGenotype(call))).toEqual(['AG', 'AA']);

    const newline = applyMapping('chromosome,position,"multi\nline"\n1,100,AG\n', mappingOf({}));
    if (!newline.ok) throw new Error(newline.error);
    expect(newline.result.samples).toEqual(['multi\nline']);
    expect(newline.result.calls[0]).toMatchObject({ sample: 'multi\nline', genotype: 'AG' });
  });

  it('imports a wide sample column literally named "__proto__"', () => {
    // End to end through the detected map: the column must survive detection
    // (null-prototype samples) and be read as a person, not dropped.
    const outcome = applyMapping('chromosome,position,__proto__,S2\n1,100,AG,AA\n', mappingOf({}));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['__proto__', 'S2']);
    expect(outcome.result.calls.map((call) => callGenotype(call))).toEqual(['AG', 'AA']);
  });

  it('warns when a repeated header name means its second column cannot be used', () => {
    const outcome = applyMapping('chromosome,position,S1,S1\n1,100,AG,AA\n', mappingOf({}));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.warnings.join(' ')).toMatch(/repeats S1/);
  });
});

describe('applyMapping: explicit table shape', () => {
  const MIXED = 'chromosome,position,individual,genotype,S1\n1,100,p1,AG,AA\n';

  it('lets a wide choice win over a detected long table', () => {
    const outcome = applyMapping(MIXED, mappingOf({ samples: { S1: 'p1' } }), { layout: 'wide' });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.format).toBe('wide');
    expect(outcome.result.samples).toEqual(['p1']);
    expect(outcome.result.warnings.join(' ')).toMatch(/set to wide/);
  });

  it('reads a long table when long is chosen explicitly', () => {
    const outcome = applyMapping(MIXED, mappingOf({}), { layout: 'long' });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.format).toBe('long');
    expect(outcome.result.samples).toEqual(['p1']);
  });

  it('refuses a long choice without a sample or genotype column', () => {
    const outcome = applyMapping('chromosome,position,S1\n1,100,AG\n', mappingOf({}), {
      layout: 'long',
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toMatch(/long table needs both/);
  });

  it('keeps the detected shape when no layout is passed', () => {
    const outcome = applyMapping(MIXED, mappingOf({}));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.format).toBe('long');
  });
});

describe('applyMapping: explicit delimiter', () => {
  it('lets an explicit tab delimiter win over detection', () => {
    // The header holds more commas (in the sample label) than tabs, so
    // detection alone would split on comma and lose the coordinate columns.
    const text = 'chromosome\tposition\tS1,a,b,c,d,e,f\n1\t100\tAG\n';
    expect(applyMapping(text, mappingOf({})).ok).toBe(false);
    const outcome = applyMapping(text, mappingOf({ samples: { 'S1,a,b,c,d,e,f': 'p1' } }), {
      delimiter: '\t',
    });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['p1']);
    expect(outcome.result.calls[0]).toMatchObject({ sample: 'p1', genotype: 'AG' });
  });

  it('lets an explicit csv delimiter win over detection', () => {
    // More tabs than commas on the header: detection would choose tab.
    const text = 'chromosome,position,S1\ta\tb\tc\td\te\n1,100,AG\n';
    expect(applyMapping(text, mappingOf({})).ok).toBe(false);
    const outcome = applyMapping(text, mappingOf({ samples: { 'S1\ta\tb\tc\td\te': 'p1' } }), {
      delimiter: ',',
    });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['p1']);
  });

  it('keeps detection when no delimiter is passed', () => {
    const outcome = applyMapping('chromosome\tposition\tS1\n1\t100\tAG\n', mappingOf({}));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['S1']);
  });
});

describe('applyMapping: VCF', () => {
  it('renames and drops samples through the mapping', () => {
    const outcome = applyMapping(VCF, mappingOf({ samples: { S1: 'p1', S2: '' } }));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['p1']);
    expect(outcome.result.calls.map((call) => call.sample)).toEqual(['p1']);
  });

  it('keeps the VCF samples when no sample mapping is given', () => {
    const outcome = applyMapping(VCF, mappingOf({}));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['S1', 'S2']);
  });

  it('drops every VCF sample when the explicit selection is empty', () => {
    const outcome = applyMapping(VCF, mappingOf({}), { samplesExplicit: true });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual([]);
    expect(outcome.result.calls).toEqual([]);
  });

  it('drops a VCF sample that is absent from an explicit sample map', () => {
    // The map replaces the proposal: unchecking S1 removes its key, so S1 must
    // not survive as an unmentioned column.
    const outcome = applyMapping(VCF, mappingOf({ samples: { S2: 'S2' } }));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['S2']);
    expect(outcome.result.calls.map((call) => call.sample)).toEqual(['S2']);
  });

  it('recounts stats after VCF samples are dropped or renamed', () => {
    const outcome = applyMapping(VCF, mappingOf({ samples: { S1: 'p1', S2: '' } }));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['p1']);
    expect(outcome.result.stats.calls).toBe(outcome.result.calls.length);
    expect(outcome.result.stats.byStatus.Called).toBe(outcome.result.calls.length);
  });

  it('warns when a non-sample override cannot change the fixed VCF layout', () => {
    const outcome = applyMapping(VCF, mappingOf({ chromosome: 'CHR', quality: 'GQX' }));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.warnings.join(' ')).toMatch(
      /VCF files have a fixed layout; the mapping for chromosome, quality was ignored/,
    );
  });

  it('stays quiet when the override names the column the VCF reader already uses', () => {
    const outcome = applyMapping(VCF, mappingOf({ chromosome: '#CHROM', rsid: 'ID' }));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.warnings.join(' ')).not.toMatch(/fixed layout/);
  });
});

describe('applyMapping: PLINK .raw', () => {
  it('reads allele-dosage pairs into genotypes', () => {
    const outcome = applyMapping(PLINK, mappingOf({}));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers).toHaveLength(1);
    expect(at(outcome.result.markers, 0).id).toBe('rs1');
    expect(outcome.result.samples).toEqual(['S1', 'S2', 'S3']);
    expect(outcome.result.calls.map((call) => callGenotype(call))).toEqual(['AG', 'AA', 'GG']);
  });

  it('says that variants without coordinates land on chromosome 0', () => {
    const outcome = applyMapping(PLINK, mappingOf({}));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers[0]).toMatchObject({ chromosome: '0', position: 0 });
    expect(outcome.result.warnings.join(' ')).toMatch(/no coordinates/);
  });

  it('reads coordinates and alleles out of a coordinate-style variant id', () => {
    const outcome = applyMapping(
      'FID IID PAT MAT SEX PHENOTYPE 1:100:A:G_A\nF1 S1 0 0 1 -9 1\n',
      mappingOf({}),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers[0]).toMatchObject({
      id: '1:100:A:G',
      chromosome: '1',
      position: 100,
      ref: 'A',
      alt: 'G',
    });
    expect(callGenotype(at(outcome.result.calls, 0))).toBe('AG');
  });

  it('keeps a homozygous single-allele dosage and reports the unnameable rest', () => {
    const outcome = applyMapping(
      'FID IID PAT MAT SEX PHENOTYPE rs2_A\nF1 S1 0 0 1 -9 2\nF2 S2 0 0 1 -9 1\n',
      mappingOf({}),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    const calls = outcome.result.calls;
    const bySample = Object.fromEntries(calls.map((call) => [call.sample, call]));
    expect(callGenotype(entry(bySample, 'S1'))).toBe('AA');
    expect(callGenotype(entry(bySample, 'S2'))).toBeNull();
    expect(entry(bySample, 'S2').status).toBe('Missing');
    expect(outcome.result.warnings.join(' ')).toMatch(/named only one allele/);
  });

  it('never reads a fractional dosage as a homozygous call', () => {
    const outcome = applyMapping(
      'FID IID PAT MAT SEX PHENOTYPE 1:100:A:G\nF1 S1 0 0 1 -9 0.5\nF2 S2 0 0 1 -9 1.5\nF3 S3 0 0 1 -9 2\n',
      mappingOf({}),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    const bySample = Object.fromEntries(outcome.result.calls.map((call) => [call.sample, call]));
    expect(callGenotype(entry(bySample, 'S1'))).toBeNull();
    expect(callGenotype(entry(bySample, 'S2'))).toBeNull();
    expect(callGenotype(entry(bySample, 'S3'))).toBe('GG');
  });

  it('disambiguates duplicated IID values with the family id', () => {
    const outcome = applyMapping(
      'FID IID PAT MAT SEX PHENOTYPE rs1_A rs1_G\nF1 S1 0 0 1 -9 1 1\nF2 S1 0 0 1 -9 2 0\n',
      mappingOf({}),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['F1:S1', 'F2:S1']);
  });

  it('gives each coordinate-less PLINK variant its own pseudo-coordinate', () => {
    // One shared 0:0 sentinel made the parser merge every coordinate-less
    // variant into the first marker and drop the rest's calls as duplicates.
    const outcome = applyMapping(
      'FID IID PAT MAT SEX PHENOTYPE rs1_A rs1_G rs2_C rs2_T\nF1 S1 0 0 1 -9 1 1 2 0\nF2 S2 0 0 2 -9 2 0 0 2\n',
      mappingOf({}),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(
      outcome.result.markers.map((marker) => [marker.id, marker.chromosome, marker.position]),
    ).toEqual([
      ['rs1', '0', 0],
      ['rs2', '0', 1],
    ]);
    expect(outcome.result.calls).toHaveLength(4);
    expect(
      Object.fromEntries(
        outcome.result.calls.map((call) => [`${call.sample}:${call.markerId}`, callGenotype(call)]),
      ),
    ).toEqual({ 'S1:rs1': 'AG', 'S1:rs2': 'CC', 'S2:rs1': 'AA', 'S2:rs2': 'TT' });
  });

  it('does not let a pseudo-coordinate shadow a variant actually named 0:0', () => {
    const outcome = applyMapping(
      'FID IID PAT MAT SEX PHENOTYPE 0:0_A rs1_A\nF1 S1 0 0 1 -9 2 2\n',
      mappingOf({}),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers.map((marker) => [marker.id, marker.position])).toEqual([
      ['0:0', 0],
      ['rs1', 1],
    ]);
    expect(outcome.result.calls.map((call) => [call.markerId, callGenotype(call)])).toEqual([
      ['0:0', 'AA'],
      ['rs1', 'AA'],
    ]);
  });

  it('reads hex, binary and octal dosage tokens as missing, not as calls', () => {
    // `Number('0x2')` is 2: a corrupt cell became a confident homozygous call.
    const outcome = applyMapping(
      'FID IID PAT MAT SEX PHENOTYPE 1:100:A:G\nF1 S1 0 0 1 -9 0x2\nF2 S2 0 0 1 -9 0b1\nF3 S3 0 0 1 -9 0o1\nF4 S4 0 0 1 -9 2\n',
      mappingOf({}),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    const bySample = Object.fromEntries(outcome.result.calls.map((call) => [call.sample, call]));
    expect(callGenotype(entry(bySample, 'S1'))).toBeNull();
    expect(entry(bySample, 'S1').status).toBe('Missing');
    expect(callGenotype(entry(bySample, 'S2'))).toBeNull();
    expect(callGenotype(entry(bySample, 'S3'))).toBeNull();
    expect(callGenotype(entry(bySample, 'S4'))).toBe('GG');
  });

  it('reads the sole allele column, not a plain column written before it', () => {
    // With `rs1` before `rs1_A`, `group.columns[0]` was the plain column: its
    // dosages were read and the allele column's silently ignored.
    const outcome = applyMapping(
      'FID IID PAT MAT SEX PHENOTYPE rs1 rs1_A\nF1 S1 0 0 1 -9 0 2\n',
      mappingOf({}),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(callGenotype(at(outcome.result.calls, 0))).toBe('AA');
    expect(outcome.result.warnings.join(' ')).toMatch(/not an allele column/);
  });

  it('writes a homozygous indel as a canonical pair, never one ambiguous allele', () => {
    // `AT` + `AT` concatenated is `ATAT`, which reads back as one allele.
    const outcome = applyMapping(
      'FID IID PAT MAT SEX PHENOTYPE 1:100:AT:A_A\nF1 S1 0 0 1 -9 0\nF2 S2 0 0 1 -9 2\n',
      mappingOf({}),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    const bySample = Object.fromEntries(outcome.result.calls.map((call) => [call.sample, call]));
    expect(callGenotype(entry(bySample, 'S1'))).toBe('AT/AT');
    expect(callGenotype(entry(bySample, 'S2'))).toBe('AA');
  });

  it('warns when a non-sample override cannot change the fixed PLINK layout', () => {
    const outcome = applyMapping(PLINK, mappingOf({ markerId: 'rs1' }));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.warnings.join(' ')).toMatch(
      /PLINK \.raw files have a fixed layout; the mapping for markerId was ignored/,
    );
  });

  it('warns that a wide sample mapping is ignored for PLINK .raw', () => {
    const outcome = applyMapping(PLINK, mappingOf({ samples: { rs1_A: 'p1' } }));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.warnings.join(' ')).toMatch(/wide sample mapping was ignored/);
  });
});

describe('applyMapping: bounded and injective projections', () => {
  it('keeps a marker id that starts with #', () => {
    const outcome = applyMapping('chrom,pos,marker,S1\n1,100,#rs1,AG\n', mappingOf({
      chromosome: 'chrom',
      position: 'pos',
      markerId: 'marker',
      samples: { S1: 'p1' },
    }));
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers.map((marker) => marker.id)).toEqual(['#rs1']);
    expect(outcome.result.calls).toHaveLength(1);
  });

  it('does not round a PLINK coordinate past 2^53', () => {
    const outcome = applyMapping(
      'FID IID PAT MAT SEX PHENOTYPE 1:9007199254740993\nF1 S1 0 0 1 -9 1\n',
      mappingOf({}),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers[0]).toMatchObject({ chromosome: '0', position: 0 });
    expect(outcome.result.warnings.join(' ')).toMatch(/no coordinates/);
  });

  it('refuses a projection past the row cap', () => {
    const outcome = applyMapping(
      'chrom,pos,S1\n1,100,AG\n1,200,AG\n',
      mappingOf({ chromosome: 'chrom', position: 'pos', samples: { S1: 'p1' } }),
      { limits: { rows: 1 } },
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain('more than 1 rows');
  });

  it('accepts a projection exactly at the row cap', () => {
    // Two source rows and two sample columns project to five records (header +
    // 4 calls): the source row cap is already enforced, so the re-parse must
    // not count the projection against it.
    const outcome = applyMapping(
      'chrom,pos,S1,S2\n1,100,AG,AA\n1,200,AG,AA\n',
      mappingOf({ chromosome: 'chrom', position: 'pos', samples: { S1: 'p1', S2: 'p2' } }),
      { limits: { rows: 2 } },
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.calls).toHaveLength(4);
  });

  it('accepts a PLINK projection exactly at the row cap', () => {
    const outcome = applyMapping(PLINK, mappingOf({}), { limits: { rows: 3 } });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.calls).toHaveLength(3);
  });

  it('refuses a projection past the call cap before writing every line', () => {
    const outcome = applyMapping(
      'chrom,pos,S1,S2,S3\n1,100,AG,AG,AG\n1,200,AG,AG,AG\n',
      mappingOf({ chromosome: 'chrom', position: 'pos', samples: { S1: 'p1', S2: 'p2', S3: 'p3' } }),
      { limits: { calls: 2 } },
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain('more than 2 calls');
  });
});

import { at } from '../utils/at';
import { describe, expect, it } from 'vitest';
import {
  applySampleMap,
  detectDelimiter,
  normaliseGenotype,
  parseGenomicFile,
  personTakenBy,
  resolveCell,
  splitLines,
  splitRecords,
  suggestSampleMap,
} from './import';
import { callGenotype } from '../types/genomics';

const WIDE_CSV = `rsid,chromosome,position,gene,ref,alt,assembly,II-1,II-2,III-1
rs1,17,43044295,BRCA1,A,G,GRCh38,AG,AA,GG
rs2,13,32340300,BRCA2,C,T,GRCh38,CC,.,TT
rs3,7,117548628,CFTR,,,GRCh38,NT,NA,--`;

const LONG_TSV = `marker	chromosome	position	gene	individual	genotype	quality	status
rs10	1	1000	GENE1	III-1	0/1	40	PASS
rs10	1	1000	GENE1	II-1	1/1	40	PASS
rs11	1	2000	GENE1	III-1	./.	.	PASS
rs12	2	3000		III-1	AG	5	PASS`;

const VCF = `##fileformat=VCFv4.2
##reference=GRCh37
##contig=<ID=1,assembly=GRCh37>
#CHROM	POS	ID	REF	ALT	QUAL	FILTER	INFO	FORMAT	II-1	III-1
1	100	rs100	A	G	50	PASS	GENE=GENEA	GT:GQ	0/1:50	0|0:50
1	200	rs200	C	T	10	PASS	GENE=GENEB	GT:GQ	0/1:10	./.:.
1	300	.	G	A	50	q10	.	GT:GQ	1/1:50	0/1:50
1	400	rs400	T	C	50	PASS	.	GT:GQ	./.:.	0/1:50`;

describe('normaliseGenotype', () => {
  it('sorts unphased allele pairs', () => {
    expect(normaliseGenotype('G/A')).toEqual({ genotype: 'AG', phased: false });
    expect(normaliseGenotype('GA')).toEqual({ genotype: 'AG', phased: false });
  });

  it('keeps phasing information', () => {
    expect(normaliseGenotype('A|G')).toEqual({ genotype: 'AG', phased: true });
  });

  it('resolves a single named allele against ref/alt', () => {
    expect(normaliseGenotype('G', 'A', 'G')).toEqual({ genotype: 'GG', phased: false });
  });

  it('refuses a second ALT index instead of labelling it ALT1', () => {
    expect(normaliseGenotype('0/1', 'A', 'T')).toEqual({ genotype: 'AT', phased: false });
    expect(normaliseGenotype('0/2', 'A', 'T')).toEqual({ genotype: null, phased: false });
    expect(normaliseGenotype('1/2', 'A', 'T')).toEqual({ genotype: null, phased: false });
  });

  it('keeps a heterozygous indel unambiguous', () => {
    // Concatenating these alleles gave `AAT`, which reads as one haploid token.
    expect(normaliseGenotype('0/1', 'A', 'AT')).toEqual({ genotype: 'A/AT', phased: false });
    expect(normaliseGenotype('A/AT')).toEqual({ genotype: 'A/AT', phased: false });
    expect(normaliseGenotype('AT/A')).toEqual({ genotype: 'A/AT', phased: false });
    expect(normaliseGenotype('ATAT')).toEqual({ genotype: 'ATAT/ATAT', phased: false });
  });

  it('is idempotent, so re-importing its own output does not double a token', () => {
    for (const raw of ['A', 'AT', 'A/AT', 'AG', 'A/A', 'AT/AT', 'ATAT']) {
      const once = normaliseGenotype(raw).genotype!;
      expect(normaliseGenotype(once).genotype).toBe(once);
    }
  });
});

describe('resolveCell', () => {
  it('distinguishes the four non-called states', () => {
    expect(resolveCell('.').status).toBe('NoCall');
    expect(resolveCell('./.').status).toBe('NoCall');
    expect(resolveCell('NT').status).toBe('NotTested');
    expect(resolveCell('-').status).toBe('NotTested');
    expect(resolveCell('NA').status).toBe('Missing');
    expect(resolveCell('?').status).toBe('Missing');
    expect(resolveCell('').status).toBe('Missing');
  });

  it('keeps the genotype but flags a low-quality call', () => {
    const resolved = resolveCell('0/1', 'A', 'G', 5, 20);
    expect(resolved).toEqual({
      genotype: 'AG',
      status: 'LowQuality',
      phased: false,
      unrecognised: false,
    });
  });

  it('carries a genotype and phase flag only on an observed call', () => {
    // The union's invariant: a non-observing status has no genotype to read,
    // so no consumer can pair the two by accident.
    for (const token of ['A/G', '0/1', 'failed', '', '.', 'NC', 'NT', '-']) {
      const resolved = resolveCell(token, 'A', 'G');
      if (resolved.status === 'Called' || resolved.status === 'LowQuality') {
        expect(typeof resolved.genotype).toBe('string');
        expect(typeof resolved.phased).toBe('boolean');
      } else {
        expect(resolved).not.toHaveProperty('genotype');
        expect(resolved).not.toHaveProperty('phased');
      }
    }
  });

  it('calls a genuine genotype', () => {
    expect(resolveCell('A/G')).toEqual({
      genotype: 'AG',
      status: 'Called',
      phased: false,
      unrecognised: false,
    });
  });

  it('never turns a junk token into a confident homozygote', () => {
    for (const junk of ['failed', 'HET', 'xyz', '1']) {
      const resolved = resolveCell(junk);
      expect(resolved).not.toHaveProperty('genotype');
      expect(resolved.status).toBe('Missing');
      expect(resolved.unrecognised).toBe(true);
    }
    // Numeric indices without REF/ALT have nothing to map against.
    expect(resolveCell('0/1').status).toBe('Missing');
    expect(resolveCell('0/1').unrecognised).toBe(true);
  });
});

describe('parseGenomicFile: wide CSV', () => {
  const outcome = parseGenomicFile(WIDE_CSV);
  if (!outcome.ok) throw new Error(`expected a parse, got ${outcome.error}`);
  const parsed = outcome.result;

  it('reads one marker per row and one sample column per person', () => {
    expect(parsed.format).toBe('wide');
    expect(parsed.markers.map((marker) => marker.id)).toEqual(['rs1', 'rs2', 'rs3']);
    expect(parsed.samples).toEqual(['II-1', 'II-2', 'III-1']);
    expect(parsed.calls).toHaveLength(9);
  });

  it('keeps the stated assembly and the annotations it found', () => {
    expect(parsed.assembly).toBe('GRCh38');
    expect(parsed.markers[0]).toMatchObject({
      rsid: 'rs1',
      chromosome: '17',
      position: 43044295,
      gene: 'BRCA1',
      ref: 'A',
      alt: 'G',
    });
  });

  it('keeps a gene it was given and leaves absent alleles absent', () => {
    expect(at(parsed.markers, 2).gene).toBe('CFTR');
    expect(at(parsed.markers, 2).ref).toBeNull();
    expect(at(parsed.markers, 2).alt).toBeNull();
  });

  it('separates no-call, not-tested and missing cells', () => {
    const statusOf = (markerId: string, sample: string) =>
      parsed.calls.find((call) => call.markerId === markerId && call.sample === sample)?.status;
    expect(statusOf('rs2', 'II-2')).toBe('NoCall');
    expect(statusOf('rs3', 'II-1')).toBe('NotTested');
    expect(statusOf('rs3', 'II-2')).toBe('Missing');
    expect(statusOf('rs3', 'III-1')).toBe('NotTested');
  });
});

describe('parseGenomicFile: quoted CSV', () => {
  it('reads quoted fields with commas, quotes and line breaks', () => {
    const outcome = parseGenomicFile(
      'rsid,chromosome,position,gene,assembly,"I,1"\n' +
        'rs1,1,1000,"GENE,""A""\ncontinued",GRCh38,AG\n',
    );
    if (!outcome.ok) throw new Error(`expected a parse, got ${outcome.error}`);
    expect(outcome.result.samples).toEqual(['I,1']);
    expect(outcome.result.markers[0]?.gene).toBe('GENE,"A"\ncontinued');
    expect(outcome.result.calls[0]).toMatchObject({ sample: 'I,1', genotype: 'AG' });
  });
});

describe('parseGenomicFile: long TSV', () => {
  const outcome = parseGenomicFile(LONG_TSV);
  if (!outcome.ok) throw new Error(`expected a parse, got ${outcome.error}`);
  const parsed = outcome.result;

  it('reads a tidy long table', () => {
    expect(parsed.format).toBe('long');
    expect(parsed.markers).toHaveLength(3);
    expect(parsed.samples).toEqual(['III-1', 'II-1']);
  });

  it('marks a real quality failure as low quality', () => {
    const low = parsed.calls.find((call) => call.markerId === 'rs12');
    expect(low?.status).toBe('LowQuality');
    expect(low && callGenotype(low)).toBe('AG');
  });

  it('does not state an assembly it was not given', () => {
    expect(parsed.assembly).toBeNull();
    expect(parsed.warnings.some((warning) => /reference assembly/i.test(warning))).toBe(true);
  });

  it('honours an explicit status word instead of treating it as a failure', () => {
    const outcome = parseGenomicFile(
      'marker\tchromosome\tposition\tindividual\tgenotype\tstatus\n' +
        'rs20\t1\t5000\tIII-1\tAG\tCalled\n' +
        'rs21\t1\t6000\tIII-1\tAG\tNoCall\n' +
        'rs22\t1\t7000\tIII-1\tfailed\tPASS\n',
    );
    if (!outcome.ok) throw new Error(`expected a parse, got ${outcome.error}`);
    const calls = outcome.result.calls;
    expect(calls.find((call) => call.markerId === 'rs20')).toMatchObject({
      genotype: 'AG',
      status: 'Called',
    });
    const noCall = calls.find((call) => call.markerId === 'rs21');
    expect(noCall).toMatchObject({ status: 'NoCall' });
    expect(noCall).not.toHaveProperty('genotype');
    const missing = calls.find((call) => call.markerId === 'rs22');
    expect(missing).toMatchObject({ status: 'Missing' });
    expect(missing).not.toHaveProperty('genotype');
    expect(
      outcome.result.warnings.some((warning) => /could not be read/i.test(warning)),
    ).toBe(true);
  });
});

describe('parseGenomicFile: VCF', () => {
  const outcome = parseGenomicFile(VCF);
  if (!outcome.ok) throw new Error(`expected a parse, got ${outcome.error}`);
  const parsed = outcome.result;

  it('detects VCF and reads the assembly from the header', () => {
    expect(parsed.format).toBe('vcf');
    expect(parsed.assembly).toBe('GRCh37');
    expect(parsed.samples).toEqual(['II-1', 'III-1']);
  });

  it('resolves allele indices against REF and ALT', () => {
    const het = parsed.calls.find((call) => call.markerId === 'rs100' && call.sample === 'II-1');
    expect(het).toMatchObject({ genotype: 'AG', status: 'Called' });
    const homRef = parsed.calls.find((call) => call.markerId === 'rs100' && call.sample === 'III-1');
    expect(homRef).toMatchObject({ genotype: 'AA', status: 'Called', phased: true });
  });

  it('reads a gene from INFO and leaves one absent when INFO has none', () => {
    expect(parsed.markers.find((marker) => marker.id === 'rs100')?.gene).toBe('GENEA');
    expect(parsed.markers.find((marker) => marker.id === 'rs400')?.gene).toBeNull();
  });

  it('flags a low GQ and a failing FILTER as low quality', () => {
    const lowGq = parsed.calls.find((call) => call.markerId === 'rs200' && call.sample === 'II-1');
    expect(lowGq?.status).toBe('LowQuality');
    const failedFilter = parsed.calls.find((call) => call.markerId.startsWith('1:300'));
    expect(failedFilter?.status).toBe('LowQuality');
  });

  it('uses a positional id when the record has no rsID', () => {
    expect(parsed.markers.some((marker) => marker.id === '1:300:G>A')).toBe(true);
  });

  it('treats a missing sample cell as no-call, not as a genotype', () => {
    const noCall = parsed.calls.find((call) => call.markerId === 'rs200' && call.sample === 'III-1');
    expect(noCall).toMatchObject({ status: 'NoCall' });
    expect(noCall).not.toHaveProperty('genotype');
  });
});

describe('parseGenomicFile: repeated sample columns', () => {
  it('names a repeated table sample once', () => {
    const outcome = parseGenomicFile('chromosome,position,S1,S1\n1,100,AG,AA\n');
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['S1']);
    expect(outcome.result.calls).toHaveLength(1);
    expect(outcome.result.warnings.join(' ')).toMatch(/duplicate sample column name/);
  });

  it('names a repeated VCF sample once and keeps its first call', () => {
    const outcome = parseGenomicFile(
      [
        '##fileformat=VCFv4.2',
        '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1\tS1',
        '1\t100\trs1\tA\tG\t50\tPASS\t.\tGT\t0/1\t1/1',
      ].join('\n'),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['S1']);
    expect(outcome.result.calls).toHaveLength(1);
    expect(outcome.result.calls[0]).toMatchObject({ sample: 'S1', genotype: 'AG' });
    expect(outcome.result.warnings.join(' ')).toMatch(/duplicate or unnamed sample column/);
  });
});

describe('unusable input', () => {
  it('rejects an empty file', () => {
    expect(parseGenomicFile('   ')).toEqual({ ok: false, error: 'The file is empty.' });
  });

  it('rejects a table with no coordinate columns', () => {
    const outcome = parseGenomicFile('gene,note\nBRCA1,hello');
    expect(outcome.ok).toBe(false);
  });

  it('rejects a table with no sample columns', () => {
    const outcome = parseGenomicFile('rsid,chromosome,position\nrs1,1,100');
    expect(outcome.ok).toBe(false);
  });
});

describe('applySampleMap', () => {
  const outcome = parseGenomicFile(WIDE_CSV);
  if (!outcome.ok) throw new Error('fixture failed');

  it('does not read an inherited Object member as a sample mapping', () => {
    const parsed = parseGenomicFile('rsid,chromosome,position,constructor\nrs1,1,100,A/G');
    if (!parsed.ok) throw new Error('fixture failed');
    // `constructor` is inherited from Object.prototype, not a mapping.
    const inherited = applySampleMap(parsed.result, {});
    expect(inherited.applied.calls).toEqual([]);
    expect(inherited.warnings.join(' ')).toContain('not mapped');
    // An own key with that name is a mapping like any other.
    const own = applySampleMap(parsed.result, { constructor: 'p1' });
    expect(own.applied.calls[0]).toMatchObject({ individualId: 'p1' });
  });

  it('drops unmapped samples and says so', () => {
    const { applied, warnings } = applySampleMap(outcome.result, { 'II-1': 'p1', 'III-1': 'p3' });
    expect(applied.individuals.sort()).toEqual(['p1', 'p3']);
    expect(applied.calls).toHaveLength(6);
    // The id is length-prefixed per component, so a `:` inside an id cannot
    // collide with another marker/sample pair.
    expect(at(applied.calls, 0).id).toBe('3:rs1:p1');
    expect(warnings.some((warning) => /not mapped/.test(warning))).toBe(true);
  });

  it('counts chromosomes and genes from the markers, not the calls', () => {
    const { applied } = applySampleMap(outcome.result, { 'II-1': 'p1', 'II-2': 'p2', 'III-1': 'p3' });
    expect(applied.chromosomeCounts).toEqual([
      { chromosome: '7', count: 1 },
      { chromosome: '13', count: 1 },
      { chromosome: '17', count: 1 },
    ]);
    expect(applied.genes).toEqual(['BRCA1', 'BRCA2', 'CFTR']);
  });
});

describe('parseGenomicFile: a second ALT allele', () => {
  // "2/2" at a two-ALT site is C/C. Reading it as ALT1 would switch the allele
  // silently, so the call has to be unusable rather than convenient.
  const outcome = parseGenomicFile(
    [
      '##fileformat=VCFv4.2',
      '##reference=GRCh38',
      '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1',
      '1\t1001\trs1\tA\tT,C\t50\tPASS\t.\tGT:GQ\t2/2:60',
      '1\t2002\trs2\tA\tT\t50\tPASS\t.\tGT:GQ\t0/1:60',
    ].join('\n'),
  );

  it('records the unrepresentable call as missing and says why', () => {
    if (!outcome.ok) throw new Error(`expected a parse, got ${outcome.error}`);
    const call = outcome.result.calls.find((entry) => entry.markerId === 'rs1');
    expect(call && callGenotype(call)).toBeNull();
    expect(call?.status).toBe('Missing');
    expect(outcome.result.warnings.join(' ')).toContain('second ALT allele');
  });

  it('leaves a single-ALT record beside it untouched', () => {
    if (!outcome.ok) throw new Error(`expected a parse, got ${outcome.error}`);
    const call = outcome.result.calls.find((entry) => entry.markerId === 'rs2');
    expect(call).toMatchObject({ genotype: 'AT', status: 'Called' });
  });
});

describe('parseGenomicFile: heterozygous indels', () => {
  it('keeps the two alleles distinct instead of reading one haploid token', () => {
    const outcome = parseGenomicFile(
      'marker,chromosome,position,ref,alt,individual,genotype\n' +
        'rs1,1,100,A,AT,p1,0/1\n' +
        'rs1,1,100,A,AT,p2,1/1\n',
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.calls.map((call) => callGenotype(call))).toEqual(['A/AT', 'AT/AT']);
  });
});

describe('parseGenomicFile: repeated long-format marker', () => {
  it('reads every call against the marker that was stored', () => {
    const outcome = parseGenomicFile(
      'marker,chromosome,position,ref,alt,individual,genotype\n' +
        'rs1,1,100,A,AT,p1,0/1\n' +
        'rs1,1,100,A,AT,p2,0/1\n',
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers).toHaveLength(1);
    expect(outcome.result.calls.map((call) => callGenotype(call))).toEqual(['A/AT', 'A/AT']);
  });

  it('keeps a repeated id that describes a different variant under a new id', () => {
    // A split multi-allelic site reuses one rsID per ALT. Dropping the later
    // record lost whole samples' genotypes; the VCF path already disambiguates.
    const outcome = parseGenomicFile(
      'marker,chromosome,position,ref,alt,individual,genotype\n' +
        'rs1,1,100,A,G,p1,0/1\n' +
        'rs1,1,100,A,T,p2,0/1\n',
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers).toHaveLength(2);
    expect(outcome.result.markers[0]).toMatchObject({ id: 'rs1', ref: 'A', alt: 'G' });
    expect(outcome.result.markers[1]).toMatchObject({ ref: 'A', alt: 'T' });
    expect(at(outcome.result.markers, 1).id).not.toBe('rs1');
    // Each call is read against its own record's alleles.
    expect(outcome.result.calls.map((call) => callGenotype(call))).toEqual(['AG', 'AT']);
    expect(outcome.result.warnings.join(' ')).toContain('coordinate-qualified ID');
  });
});

describe('parseGenomicFile: VCF records sharing an ID', () => {
  it('keeps each distinct variant under a disambiguated id', () => {
    const outcome = parseGenomicFile(
      [
        '##fileformat=VCFv4.2',
        '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1',
        '1\t100\trs1\tA\tG\t50\tPASS\t.\tGT\t0/1',
        '1\t200\trs1\tC\tT\t50\tPASS\t.\tGT\t0/1',
        // An exact repeat of the first record is still a duplicate, and so is
        // a repeat of the disambiguated second record.
        '1\t100\trs1\tA\tG\t50\tPASS\t.\tGT\t0/1',
        '1\t200\trs1\tC\tT\t50\tPASS\t.\tGT\t0/1',
      ].join('\n'),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers).toHaveLength(2);
    expect(at(outcome.result.markers, 0).id).toBe('rs1');
    expect(at(outcome.result.markers, 1).id).not.toBe('rs1');
    expect(outcome.result.markers[1]).toMatchObject({ rsid: 'rs1', position: 200, ref: 'C', alt: 'T' });
    expect(outcome.result.calls.map((call) => callGenotype(call))).toEqual(['AG', 'CT']);
    expect(outcome.result.warnings.join(' ')).toContain('coordinate-qualified');
  });
});

describe('suggestSampleMap', () => {
  it('prefers an exact id, then an exact label, and never guesses further', () => {
    const map = suggestSampleMap(['p1', 'II-2', 'SAMPLE_9'], [
      { id: 'p1', label: 'I-1' },
      { id: 'p2', label: 'II-2' },
    ]);
    expect(map).toEqual({ p1: 'p1', 'II-2': 'p2' });
  });

  it('never suggests one person for two samples', () => {
    const map = suggestSampleMap(['john', 'JOHN'], [{ id: 'p1', label: 'John' }]);
    expect(map).toEqual({ john: 'p1' });
  });
});

describe('suggestSampleMap: hostile sample names', () => {
  it('keeps a sample literally named "__proto__"', () => {
    // A plain object would swallow the assignment into Object.prototype.
    const map = suggestSampleMap(['__proto__', 'p1'], [{ id: '__proto__', label: 'Proto' }, { id: 'p1', label: 'One' }]);
    expect(Object.hasOwn(map, '__proto__')).toBe(true);
    expect(map['__proto__']).toBe('__proto__');
    expect(map.p1).toBe('p1');
  });
});

describe('parsePosition precision', () => {
  it('rejects a 20-digit position instead of silently rounding it', () => {
    const outcome = parseGenomicFile(
      'rsid,chromosome,position,S1\nrs1,1,12345678901234567890,AG\nrs2,1,100,AA\n',
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers.map((marker) => marker.id)).toEqual(['rs2']);
    expect(outcome.result.warnings.join(' ')).toMatch(/position/);
  });
});

describe('parseGenomicFile: many colliding VCF marker IDs', () => {
  it('dedups exact repeats and disambiguates distinct variants at scale', () => {
    const rows = ['##fileformat=VCFv4.2', '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1'];
    // 2,000 rows sharing one ID: even positions are distinct variants, odd
    // positions repeat the first variant exactly.
    for (let n = 0; n < 2000; n += 1) {
      rows.push(`1\t${n % 2 === 0 ? 1000 + n : 1000}\trsX\tA\tG\t50\tPASS\t.\tGT\t0/1`);
    }
    const outcome = parseGenomicFile(rows.join('\n'));
    if (!outcome.ok) throw new Error(outcome.error);
    // 1,000 distinct positions (1000, 1002, ...) kept, 1,000 exact repeats skipped.
    expect(outcome.result.markers).toHaveLength(1000);
    expect(at(outcome.result.markers, 0).id).toBe('rsX');
    expect(new Set(outcome.result.markers.map((marker) => marker.id)).size).toBe(1000);
    expect(outcome.result.calls).toHaveLength(1000);
    expect(outcome.result.warnings.join(' ')).toContain('coordinate-qualified');
    expect(outcome.result.warnings.join(' ')).toContain('duplicate marker/call');
  });
});

describe('personTakenBy', () => {
  it('names the other sample mapped to a person, and ignores itself', () => {
    const map = { A: 'bob', B: 'bob', C: 'eve' };
    expect(personTakenBy(map, 'bob', 'A')).toBe('B');
    expect(personTakenBy(map, 'bob', 'B')).toBe('A');
    expect(personTakenBy(map, 'eve', 'C')).toBeNull();
  });
});

describe('parseGenomicFile: annotation-only repeats in a long table', () => {
  it('keeps every call when a repeated marker differs only in annotation', () => {
    // The first row states the gene, the later ones leave it blank: the strict
    // variant check treated that as a different marker and dropped p2 and p3.
    const outcome = parseGenomicFile(
      'marker,chromosome,position,ref,alt,gene,individual,genotype\n' +
        'rs1,1,100,A,G,BRCA1,p1,0/1\n' +
        'rs1,1,100,A,G,,p2,1/1\n' +
        'rs1,1,100,A,G,,p3,0/0\n',
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers).toHaveLength(1);
    expect(at(outcome.result.markers, 0).gene).toBe('BRCA1');
    expect(outcome.result.calls.map((call) => call.sample)).toEqual(['p1', 'p2', 'p3']);
  });

  it('fills annotation a later row states', () => {
    const outcome = parseGenomicFile(
      'marker,chromosome,position,ref,alt,gene,individual,genotype\n' +
        'rs1,1,100,A,G,,p1,0/1\n' +
        'rs1,1,100,A,G,CFTR,p2,1/1\n',
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(at(outcome.result.markers, 0).gene).toBe('CFTR');
    // A later row's annotation also fills earlier calls, so gene filters and
    // per-person gene summaries see one annotation for the marker.
    expect(outcome.result.calls.map((call) => call.gene)).toEqual(['CFTR', 'CFTR']);
  });

  it('resolves an allele-less repeat after a merged row supplies the alleles', () => {
    // The merged marker gets a new variant key; the old allele-less key must
    // not keep pointing at the pre-merge marker, or the third row cannot use
    // the coordinate fallback to resolve 0/1 against the stored alleles.
    const outcome = parseGenomicFile(
      'marker,chromosome,position,ref,alt,gene,individual,genotype\n' +
        'rs1,1,100,,,,p1,\n' +
        'rs1,1,100,G,T,CFTR,p2,0/1\n' +
        'rs3,1,100,,,,p3,0/1\n',
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers).toHaveLength(1);
    expect(outcome.result.calls.map((call) => call.sample)).toEqual(['p1', 'p2', 'p3']);
    expect(outcome.result.calls.map((call) => call.markerId)).toEqual(['rs1', 'rs1', 'rs1']);
    expect(outcome.result.calls.map((call) => call.gene)).toEqual(['CFTR', 'CFTR', 'CFTR']);
    expect(outcome.result.calls.map((call) => callGenotype(call))).toEqual([null, 'GT', 'GT']);
  });

  it('warns but keeps the call when two rows state different annotation', () => {
    const outcome = parseGenomicFile(
      'marker,chromosome,position,ref,alt,gene,individual,genotype\n' +
        'rs1,1,100,A,G,BRCA1,p1,0/1\n' +
        'rs1,1,100,A,G,CFTR,p2,1/1\n',
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(at(outcome.result.markers, 0).gene).toBe('BRCA1');
    expect(outcome.result.calls.map((call) => call.sample)).toEqual(['p1', 'p2']);
    expect(outcome.result.warnings.join(' ')).toContain('different gene annotation');
  });
});

describe('parseGenomicFile: assembly conflicts', () => {
  it('skips a repeated variant stated under a different assembly', () => {
    // The same numbers under GRCh37 and GRCh38 are not the same place.
    const outcome = parseGenomicFile(
      'marker,chromosome,position,ref,alt,assembly,individual,genotype\n' +
        'rs1,1,100,A,G,GRCh38,p1,0/1\n' +
        'rs1,1,100,A,G,GRCh37,p2,0/1\n',
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers).toHaveLength(1);
    expect(at(outcome.result.markers, 0).assembly).toBe('GRCh38');
    expect(outcome.result.calls.map((call) => call.sample)).toEqual(['p1']);
    expect(outcome.result.warnings.join(' ')).toContain('different assembly');
  });
});

describe('parseGenomicFile: import caps', () => {
  it('refuses past the row cap without reading every record', () => {
    const outcome = parseGenomicFile(
      'chromosome,position,S1\n1,100,AG\n1,200,AG\n1,300,AG\n',
      { limits: { rows: 2 } },
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain('more than 2 rows');
  });

  it('refuses past the call cap', () => {
    const outcome = parseGenomicFile(
      'marker,chromosome,position,individual,genotype\n' +
        'rs1,1,100,p1,AG\nrs1,1,100,p2,AG\nrs1,1,100,p3,AG\n',
      { limits: { calls: 2 } },
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain('more than 2 calls');
  });

  it('counts repeated sample columns against the sample cap', () => {
    // One distinct name, three columns: deduplicating before the cap hid it.
    const outcome = parseGenomicFile('chromosome,position,S1,S1,S1\n1,100,AG,AG,AG\n', {
      limits: { samples: 2 },
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain('more than 2 samples');
  });

  it('stops the splitter once the record cap is passed', () => {
    const { records, truncated } = splitRecords('a\nb\nc\nd\n', ',', 2);
    expect(truncated).toBe(true);
    expect(records).toHaveLength(3);
  });

  it('stops the line splitter once the line cap is passed', () => {
    const { lines, truncated } = splitLines('a\nb\nc\nd', 2);
    expect(truncated).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(3);
  });
});

describe('parseGenomicFile: concatenated VCF', () => {
  it('refuses a second #CHROM header instead of misreading its samples', () => {
    // `cat a.vcf b.vcf`: records after the second header belong to its sample
    // columns, so skipping it as a comment would attribute genotypes to the
    // wrong person.
    const outcome = parseGenomicFile(
      [
        '##fileformat=VCFv4.2',
        '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1',
        '1\t100\trs1\tA\tG\t50\tPASS\t.\tGT\t0/1',
        '##fileformat=VCFv4.2',
        '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS2',
        '1\t200\trs2\tC\tT\t50\tPASS\t.\tGT\t1/1',
      ].join('\n'),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain('second #CHROM header');
  });
});

describe('parseGenomicFile: VCF lines wider than the header', () => {
  it('warns instead of silently dropping extra sample cells', () => {
    const outcome = parseGenomicFile(
      [
        '##fileformat=VCFv4.2',
        '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1',
        '1\t100\trs1\tA\tG\t50\tPASS\t.\tGT\t0/1\t1/1',
      ].join('\n'),
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.calls.map((call) => call.sample)).toEqual(['S1']);
    expect(outcome.result.warnings.join(' ')).toContain('extra cell was ignored');
  });
});

describe('parseGenomicFile: repeated variant under another label', () => {
  it('merges a later row whose rsID cell is blank', () => {
    const outcome = parseGenomicFile(
      'rsid,chromosome,position,ref,alt,individual,genotype\n' +
        'rs1,1,100,A,G,p1,0/1\n' +
        ',1,100,A,G,p2,1/1\n',
    );
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers).toHaveLength(1);
    expect(at(outcome.result.markers, 0).id).toBe('rs1');
    expect(outcome.result.calls.map((call) => [call.markerId, call.sample])).toEqual([
      ['rs1', 'p1'],
      ['rs1', 'p2'],
    ]);
  });

  it('keeps one marker when alleles differ only in case', () => {
    // The positional id used to keep the file's case while identity compared
    // upper-cased, so a>g and A>G became two markers for one variant.
    const outcome = parseGenomicFile('chromosome,position,ref,alt,S1\n1,100,a,g,AG\n1,100,A,G,AA\n');
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers).toHaveLength(1);
    expect(at(outcome.result.markers, 0).id).toBe('1:100:A>G');
  });
});

describe('parseGenomicFile: wide rows repeating a marker', () => {
  it('keeps the real genotype when the first row was blank', () => {
    const outcome = parseGenomicFile('chromosome,position,S1\n1,100,\n1,100,AG\n');
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.markers).toHaveLength(1);
    expect(outcome.result.calls).toHaveLength(1);
    expect(outcome.result.calls[0]).toMatchObject({
      sample: 'S1',
      genotype: 'AG',
      status: 'Called',
    });
  });

  it('still keeps the first call when both rows carry one', () => {
    const outcome = parseGenomicFile('chromosome,position,S1\n1,100,AG\n1,100,AA\n');
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.calls.map((call) => callGenotype(call))).toEqual(['AG']);
  });
});

describe('detectDelimiter', () => {
  it('reads tab-separated data even when header labels carry commas', () => {
    // One header row full of comma-laden sample labels: counting only the
    // first line tied or outvoted the tabs and the file was parsed as CSV.
    expect(detectDelimiter('chromosome, a\tposition, b\tS1, c\tS2, d\n1\t100\tAG\tAA\n')).toBe('\t');
    expect(detectDelimiter('chromosome\tposition\tS1, mother\tS2, father\n1\t100\tAG\tAA\n')).toBe('\t');
  });

  it('still picks comma for a comma-separated table', () => {
    expect(detectDelimiter('rsid,chromosome,position,S1\nrs1,1,100,AG\n')).toBe(',');
  });

  it('keeps a tab-separated header even when data cells contain commas', () => {
    // A gene cell such as "BRCA1, BRCA2" must not flip a TSV to CSV.
    expect(detectDelimiter('chromosome\tposition\tgene\n1\t100\tBRCA1, BRCA2\n')).toBe('\t');
  });

  it('stays comma when a CSV header label contains a tab', () => {
    expect(detectDelimiter('a\tb,c,d\n1,2,3\n')).toBe(',');
  });

  it('prefers tab on a tie when the file has tabs', () => {
    expect(detectDelimiter('a\tb,c\n')).toBe('\t');
  });

  it('honours an explicit delimiter over detection', () => {
    const text = 'chromosome\tposition\tS1, a, b, c, d, e\n1\t100\tAG\n';
    // Detection alone sees more commas than tabs and would read this as CSV.
    expect(detectDelimiter(text)).toBe(',');
    const outcome = parseGenomicFile(text, { delimiter: '\t' });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.result.samples).toEqual(['S1, a, b, c, d, e']);
    expect(outcome.result.calls.map((call) => callGenotype(call))).toEqual(['AG']);
  });
});

describe('splitLines: trailing newline', () => {
  it('does not count the empty tail against the cap', () => {
    // Exactly `max` lines plus the final newline used to be reported as
    // truncated.
    expect(splitLines('a\nb\n', 2)).toEqual({ lines: ['a', 'b'], truncated: false });
    expect(splitLines('a\nb', 2)).toEqual({ lines: ['a', 'b'], truncated: false });
    expect(splitLines('', 2)).toEqual({ lines: [], truncated: false });
    expect(splitLines('a\nb\nc\n', 2).truncated).toBe(true);
  });
});

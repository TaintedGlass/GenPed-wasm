/**
 * Sample-level and pair-level quality checks over an imported genotype table.
 *
 * These are the checks a genetics reviewer runs before trusting a screen:
 * is this sample's heterozygosity plausible, is the recorded sex consistent
 * with the calls, are two "people" actually one sample, and how related are
 * they. All of it is computed from the calls already in the store — nothing is
 * inferred from the pedigree and nothing is fetched.
 *
 * What this module deliberately does not do: name a relationship, diagnose
 * contamination, or claim a sample swap. It reports the statistic and the
 * threshold it crossed, and the reviewer decides.
 */
import type { Person } from '../types/genetics';
import { callGenotype, isObservedCall, type CallRow, type Marker } from '../types/genomics';
import { allelesOf } from './markerEvidence';
import { kinshipLookup } from '../engine/consanguinity';
import { at } from '../utils/at';

/** Genotype calls this thin say nothing trustworthy about a sample. */
const MIN_SITES = 20;
const MIN_SEX_SITES = 5;
/**
 * Heterozygosity a sample must exceed to be an outlier when the cohort median
 * is zero. Below it, a handful of het calls in an otherwise homozygous cohort
 * is noise rather than the mixed-sample signature.
 */
const HET_OUTLIER_FLOOR = 0.1;

/** Pseudoautosomal bounds by assembly, excluded so a male's X is not scored as het. */
const PAR_BY_ASSEMBLY: Record<'GRCh37' | 'GRCh38', Array<[number, number]>> = {
  GRCh38: [
    [10001, 2781479],
    [155701383, 156030895],
  ],
  GRCh37: [
    [60001, 2699520],
    [154931044, 155260560],
  ],
};

/** The PAR table for a stated assembly; GRCh38 when none is stated. */
export function parBounds(assembly: string | null | undefined): Array<[number, number]> {
  return assembly && /grch37|hg19|b37/i.test(assembly)
    ? PAR_BY_ASSEMBLY.GRCh37
    : PAR_BY_ASSEMBLY.GRCh38;
}

export interface SampleQc {
  individualId: string;
  called: number;
  /** Heterozygous fraction over autosomal calls, or `null` with too few sites. */
  heterozygosity: number | null;
  /** Called fraction over every row this sample appears in. */
  callRate: number | null;
  /** Mean base quality when the source provided one. */
  meanQuality: number | null;
  /** Set when heterozygosity is far from the cohort median. */
  outlier: 'high' | 'low' | null;
}

export interface PairQc {
  a: string;
  b: string;
  /** KING-robust kinship coefficient over autosomal sites both samples called. */
  kinship: number | null;
  ibs0: number;
  ibs1: number;
  ibs2: number;
  sites: number;
  /** Band the estimate falls in, as a range of relationships — never a diagnosis. */
  band:
    | 'identical or duplicate'
    | 'first-degree'
    | 'second-degree'
    | 'third-degree'
    | 'unrelated'
    | 'unresolved';
}

/**
 * Kinship the pedigree predicts beside the kinship the genotypes show.
 *
 * Both are φ, the chance that one allele from each person is identical by
 * descent, so they are directly comparable. A disagreement is a prompt: a
 * wrong parent link, a sample swap, or a very noisy estimate.
 */
export interface RelatednessCheck {
  a: string;
  b: string;
  /** φ from the genotypes (KING-robust). */
  observed: number;
  /** φ from the drawn pedigree. */
  expected: number;
  verdict: 'consistent' | 'more-related' | 'less-related';
}

export interface SexCheck {
  individualId: string;
  recorded: Person['sex'] | null;
  /** Heterozygous fraction across non-PAR X calls. */
  xHet: number | null;
  /** Called fraction across Y calls. */
  yCallRate: number | null;
  /**
   * What the calls alone say the sex is, when they say anything. Reported so a
   * chart with no sex recorded can still be told what its own data suggests —
   * the Y-linked and X-linked models need a sex to do anything.
   */
  inferred: 'Male' | 'Female' | null;
  verdict: 'concordant' | 'discordant' | 'not recorded' | 'insufficient data';
}

export interface QcReport {
  samples: SampleQc[];
  pairs: PairQc[];
  sexChecks: SexCheck[];
  /** Pedigree kinship beside genotype kinship, where both can be computed. */
  relatedness: RelatednessCheck[];
  /** One sentence per check that crossed a threshold, or an empty list. */
  warnings: string[];
  /** Autosomal site reads across all samples, so the report's weight is visible. */
  sites: number;
  truncated: boolean;
}

export const EMPTY_QC: QcReport = {
  samples: [],
  pairs: [],
  sexChecks: [],
  relatedness: [],
  warnings: [],
  sites: 0,
  truncated: false,
};

/** Autosomes only: the sex chromosomes need the sex-aware rules this check does not model. */
export const isAutosome = (chromosome: string) =>
  /^(chr)?([1-9]|1[0-9]|2[0-2])$/i.test(chromosome.trim());
const isX = (chromosome: string) => /^(chr)?x$/i.test(chromosome.trim());
const isY = (chromosome: string) => /^(chr)?y$/i.test(chromosome.trim());

const inPar = (position: number, bounds: Array<[number, number]>) =>
  bounds.some(([start, end]) => position >= start && position <= end);

/**
 * Two called alleles, or `null` for anything the statistics cannot use.
 *
 * The importer stores diploid calls as sorted alleles joined by `/`
 * (`A/G`, `A/AT`), and older rows as unseparated two-character calls (`AG`).
 * Reuse the evidence reader, which understands both, and pass the marker's
 * alleles so a symbolic call stored compactly (`*A`) is split too; a single
 * allele (a haploid call) reads as a homozygote of itself.
 *
 * `N` is "unknown base", not an allele. Counting it as one makes `A/N` look
 * heterozygous and two samples both called `N/N` look identical, which is how
 * an all-`N` pair reached the top of the kinship scale.
 */
function alleles(genotype: string | null, marker: Marker | null): [string, string] | null {
  if (!genotype) return null;
  const parts = allelesOf(genotype, marker?.ref, marker?.alt);
  if (!parts) return null;
  let pair: [string, string] | null = null;
  if (parts.length === 2) pair = [at(parts, 0), at(parts, 1)];
  else if (parts.length === 1) pair = [at(parts, 0), at(parts, 0)];
  if (!pair) return null;
  if (pair[0] === 'N' || pair[1] === 'N') return null;
  return pair;
}

/** IBS class with multiplicity: shared alleles counted as copies, not kinds. */
function ibsClass(a: [string, string], b: [string, string]): 0 | 1 | 2 {
  const remaining = new Map<string, number>();
  for (const allele of a) remaining.set(allele, (remaining.get(allele) ?? 0) + 1);
  let shared = 0;
  for (const allele of b) {
    const available = remaining.get(allele) ?? 0;
    if (available > 0) {
      remaining.set(allele, available - 1);
      shared += 1;
    }
  }
  return shared === 2 ? 2 : shared === 1 ? 1 : 0;
}

const het = (pair: [string, string]) => pair[0] !== pair[1];

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 0
    ? (at(sorted, middle - 1) + at(sorted, middle)) / 2
    : at(sorted, middle);
}

/**
 * Quality checks for one imported dataset.
 *
 * `rows` may be a capped sample of the store; `truncated` says so rather than
 * letting a partial sweep look like a genome-wide one.
 */
export function checkQuality(
  rows: CallRow[],
  persons: Array<Pick<Person, 'id' | 'sex' | 'mother_id' | 'father_id'>>,
  options: {
    truncated?: boolean;
    assembly?: string | null;
    /** Chart label for a person id, so warnings read like the tables beside them. */
    labelOf?: (id: string) => string;
  } = {},
): QcReport {
  const byPerson = new Map<string, CallRow[]>();
  for (const row of rows) {
    const list = byPerson.get(row.call.individualId);
    if (list) list.push(row);
    else byPerson.set(row.call.individualId, [row]);
  }

  // --- per sample ---------------------------------------------------------
  // Total autosomal calls read across samples. A per-sample maximum stated as
  // the total claimed the deepest sample's depth was the whole report's; each
  // sample's reads are its own contribution to the weight.
  let sites = 0;
  const samples: SampleQc[] = [];
  for (const [individualId, list] of [...byPerson.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const autosomes = list.filter((row) => isAutosome(row.call.chromosome));
    sites += autosomes.filter((row) => alleles(callGenotype(row.call), row.marker)).length;
    const called = autosomes.filter(
      (row) => row.call.status === 'Called' && alleles(callGenotype(row.call), row.marker),
    );
    const hetCount = called.filter((row) => {
      const pair = alleles(callGenotype(row.call), row.marker);
      return pair !== null && het(pair);
    }).length;
    const qualities = list
      .map((row) => row.call.quality)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));

    samples.push({
      individualId,
      called: called.length,
      heterozygosity: called.length >= MIN_SITES ? hetCount / called.length : null,
      callRate: list.length > 0 ? list.filter((row) => row.call.status === 'Called').length / list.length : null,
      meanQuality: qualities.length > 0 ? qualities.reduce((sum, value) => sum + value, 0) / qualities.length : null,
      outlier: null,
    });
  }

  // Heterozygosity outliers, against the cohort median. A sample far above it
  // is the usual signature of two samples in one well; far below it suggests a
  // wrong sample or a failed assay. Both are prompts to re-check, not findings.
  const rates = samples
    .map((sample) => sample.heterozygosity)
    .filter((value): value is number => value !== null);
  if (rates.length >= 3) {
    const centre = median(rates);
    for (const sample of samples) {
      if (sample.heterozygosity === null) continue;
      const deviation = Math.abs(sample.heterozygosity - centre);
      // A zero median means most samples are fully homozygous: the relative
      // threshold would then be zero too and never flag the mixed sample this
      // check exists for. An absolute floor keeps that case alive.
      const threshold = centre > 0 ? centre * 0.5 : HET_OUTLIER_FLOOR;
      if (deviation > threshold) {
        sample.outlier = sample.heterozygosity > centre ? 'high' : 'low';
      }
    }
  }

  // --- pairs -------------------------------------------------------------
  const ids = samples.map((sample) => sample.individualId);
  const pairs: PairQc[] = [];
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const a = byPerson.get(at(ids, i)) ?? [];
      const b = byPerson.get(at(ids, j)) ?? [];
      const other = new Map<string, CallRow>();
      for (const row of b) other.set(row.call.markerId, row);

      let ibs0 = 0;
      let ibs1 = 0;
      let ibs2 = 0;
      let sharedHet = 0;
      let oppositeHom = 0;
      let hetA = 0;
      let hetB = 0;

      for (const row of a) {
        if (!isAutosome(row.call.chromosome)) continue;
        if (!isObservedCall(row.call) || row.call.status !== 'Called') continue;
        const left = alleles(row.call.genotype, row.marker);
        if (!left) continue;
        const match = other.get(row.call.markerId);
        if (!match || !isObservedCall(match.call) || match.call.status !== 'Called') continue;
        const right = alleles(match.call.genotype, match.marker);
        if (!right) continue;

        const leftHet = het(left);
        const rightHet = het(right);
        if (leftHet) hetA += 1;
        if (rightHet) hetB += 1;
        if (leftHet && rightHet) sharedHet += 1;
        if (!leftHet && !rightHet && left[0] !== right[0]) oppositeHom += 1;

        const shared = ibsClass(left, right);
        if (shared === 2) ibs2 += 1;
        else if (shared === 1) ibs1 += 1;
        else ibs0 += 1;
      }

      const comparable = ibs0 + ibs1 + ibs2;
      // KING-robust: (shared hets − 2 × opposite homozygotes) / (hets in a + hets in b).
      const denominator = hetA + hetB;
      const kinship = comparable >= MIN_SITES && denominator > 0
        ? Math.max(-0.5, Math.min(1, (sharedHet - 2 * oppositeHom) / denominator))
        : null;

      pairs.push({
        a: at(ids, i),
        b: at(ids, j),
        kinship,
        ibs0,
        ibs1,
        ibs2,
        sites: comparable,
        band: bandOf(kinship),
      });
    }
  }

  // --- pedigree vs genotypes ---------------------------------------------
  // Both numbers are φ, so they are comparable directly. The pedigree's value
  // is exact; the genotype's is an estimate, so only a clear gap is reported.
  const relatedness: RelatednessCheck[] = [];
  const lookup = persons.some((person) => person.mother_id || person.father_id)
    ? kinshipLookup(persons)
    : null;
  if (lookup) {
    for (const pair of pairs) {
      // An estimate that could not be computed is not a number to compare.
      if (pair.kinship === null || !Number.isFinite(pair.kinship)) continue;
      const expected = lookup.of(pair.a, pair.b);
      if (expected === null) continue;
      const delta = pair.kinship - expected;
      relatedness.push({
        a: pair.a,
        b: pair.b,
        observed: pair.kinship,
        expected,
        verdict:
          Math.abs(delta) <= 0.1 ? 'consistent' : delta > 0 ? 'more-related' : 'less-related',
      });
    }
  }

  // --- sex check ---------------------------------------------------------
  const sexOf = new Map(persons.map((person) => [person.id, person.sex]));
  const par = parBounds(options.assembly);
  const sexChecks: SexCheck[] = [];
  for (const individualId of ids) {
    const list = byPerson.get(individualId) ?? [];
    const xCalls = list.filter(
      (row) => isX(row.call.chromosome) && !inPar(row.call.position, par) && row.call.status === 'Called',
    );
    const xPairs = xCalls
      .map((row) => alleles(callGenotype(row.call), row.marker))
      .filter((pair): pair is [string, string] => pair !== null);
    const yRows = list.filter((row) => isY(row.call.chromosome));

    const xHet = xPairs.length >= MIN_SEX_SITES ? xPairs.filter(het).length / xPairs.length : null;
    const yCallRate = yRows.length >= MIN_SEX_SITES
      ? yRows.filter((row) => row.call.status === 'Called').length / yRows.length
      : null;

    const recorded = sexOf.get(individualId) ?? null;
    // What the calls say on their own. A male's non-PAR X is hemizygous, so
    // heterozygosity there is the signal; a female has almost no Y calls.
    // One boundary, used everywhere: below 0.1 is male.
    let inferred: 'Male' | 'Female' | null = null;
    if (xHet !== null) inferred = xHet < 0.1 ? 'Male' : 'Female';
    else if (yCallRate !== null) inferred = yCallRate >= 0.2 ? 'Male' : 'Female';

    let verdict: SexCheck['verdict'] = 'insufficient data';
    if (xHet !== null && (recorded === 'Male' || recorded === 'Female')) {
      // A male has one X outside the PAR, so heterozygous calls there mean the
      // sample and the pedigree row disagree — or the call is poor.
      if (recorded === 'Male') verdict = xHet < 0.1 ? 'concordant' : 'discordant';
      else verdict = xHet >= 0.1 ? 'concordant' : 'discordant';
    } else if (yCallRate !== null && recorded === 'Male') {
      verdict = yCallRate >= 0.2 ? 'concordant' : 'discordant';
    } else if (yCallRate !== null && recorded === 'Female') {
      verdict = yCallRate <= 0.1 ? 'concordant' : 'discordant';
    } else if ((recorded === null || recorded === 'Unknown') && inferred !== null) {
      // The chart does not say, but the data does. That is worth telling the
      // reader, because the sex-dependent models currently screen as if the
      // person could be either.
      verdict = 'not recorded';
    }

    sexChecks.push({ individualId, recorded, xHet, yCallRate, inferred, verdict });
  }

  // --- warnings ----------------------------------------------------------
  // Warnings name people the way the tables do: a raw id means nothing to a
  // reader who only knows the chart's labels.
  const labelOf = options.labelOf ?? ((id: string) => id);
  const warnings: string[] = [];
  for (const sample of samples) {
    if (sample.called < MIN_SITES) {
      continue;
    }
    if (sample.outlier === 'high') {
      warnings.push(
        `${labelOf(sample.individualId)}: heterozygosity is far above the cohort median — check sample identity or a mixed sample.`,
      );
    }
    if (sample.outlier === 'low') {
      warnings.push(
        `${labelOf(sample.individualId)}: heterozygosity is far below the cohort median — check sample identity or assay quality.`,
      );
    }
  }
  for (const pair of pairs) {
    if (pair.band === 'identical or duplicate') {
      warnings.push(
        `${labelOf(pair.a)} and ${labelOf(pair.b)} share almost all genotypes — one sample may appear twice, or they are monozygotic twins.`,
      );
    }
  }
  for (const entry of relatedness) {
    if (entry.verdict === 'consistent') continue;
    warnings.push(
      `${labelOf(entry.a)} and ${labelOf(entry.b)}: the genotypes are ${
        entry.verdict === 'more-related' ? 'more' : 'less'
      } related (kinship ${entry.observed.toFixed(3)}) than the pedigree says (${entry.expected.toFixed(3)}) — check the parent links or the sample map.`,
    );
  }
  for (const check of sexChecks) {
    if (check.verdict === 'discordant') {
      warnings.push(
        `${labelOf(check.individualId)}: the X/Y calls do not match the recorded sex — check the sample map.`,
      );
    }
    if (check.verdict === 'not recorded') {
      warnings.push(
        `${labelOf(check.individualId)}: no sex is recorded on the chart, but the X/Y calls read as ${check.inferred?.toLowerCase()} — the Y-linked and X-linked models screen as if either were possible until it is set.`,
      );
    }
  }
  if (options.truncated) {
    warnings.push('These checks cover only part of the dataset; the store holds more calls than were read.');
  }

  return { samples, pairs, sexChecks, relatedness, warnings, sites, truncated: Boolean(options.truncated) };
}

/**
 * Relationship band for a kinship estimate. Bands, not names: the number is
 * the evidence.
 *
 * A null or non-finite estimate is `unresolved`, never `unrelated`: NaN means
 * the estimate could not be computed, and "unrelated" is a positive claim the
 * number would have to support.
 */
export function bandOf(kinship: number | null): PairQc['band'] {
  if (kinship === null || !Number.isFinite(kinship)) return 'unresolved';
  if (kinship >= 0.354) return 'identical or duplicate';
  if (kinship >= 0.177) return 'first-degree';
  if (kinship >= 0.0884) return 'second-degree';
  if (kinship >= 0.0442) return 'third-degree';
  return 'unrelated';
}

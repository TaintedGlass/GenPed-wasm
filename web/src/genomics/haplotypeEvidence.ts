/**
 * A haplotype-aware evidence summary for a group of phased markers.
 *
 * This is deliberately not a linkage model. It asks one narrow question: given
 * the phased calls a person already has across several markers on one
 * chromosome, how much of each of their two haplotypes carries the declared
 * disease allele? That burden is turned into a 0/1/2-copy likelihood vector,
 * which the solver reads as one observation for the group instead of one per
 * marker.
 *
 * The assumptions are stated where they bite:
 *   - the group sits on one chromosome and has at least two declared markers;
 *   - a person is read from their called, phased-where-heterozygous calls,
 *     readable against the marker's REF/ALT, and above the quality floor.
 *     Everyone else is named in `warnings` and the unreadable row is left out;
 *   - a haplotype's burden is `disease markers / readable markers`, so it is a
 *     fraction in [0, 1], not a recombination-aware probability;
 *   - the two haplotypes are read in the order the store keeps the alleles.
 *     The importer currently canonicalises a genotype by sorting its alleles,
 *     so the *orientation* between markers is not a stored fact: a group of
 *     heterozygous markers is read as if every disease allele sits on the same
 *     haplotype. If the store ever preserves phase order, this reader follows
 *     it unchanged.
 *
 * Nothing here decides pathogenicity: the disease allele is the user's
 * declaration, per marker, exactly as in the dosage reader.
 */
import { isObservedCall, type CallRow, type Marker } from '../types/genomics';
import type { EvidenceDraft } from './evidenceWorkflow';
import { allelesOf, normaliseMinQuality } from './markerEvidence';
import { at } from '../utils/at';

/** A group of declared markers read as one haplotype observation. */
export interface HaplotypeGroupInput {
  /** Marker records for the group; missing records are warned about. */
  markers: Marker[];
  /** The calls loaded for each marker id. */
  rowsByMarker: Map<string, CallRow[]>;
  /** The user's declaration for each marker (last one for an id wins). */
  drafts: EvidenceDraft[];
  /**
   * The recorded sex of a person, when the caller knows it. On the X it is what
   * says whether the locus is hemizygous (a male has one copy); without it, a
   * heterozygous call is the only proof of two copies the calls themselves
   * carry.
   */
  sexOf?: (personId: string) => 'Male' | 'Female' | 'Unknown' | null | undefined;
}

export interface HaplotypeGroupResult {
  /**
   * Person id → likelihood per disease-copy count, each vector summing to 1.
   * The vector is indexed in the solver's ploidy space: [P(0), P(1), P(2)] on a
   * diploid locus, [P(0), P(1)] where the most copies a person can hold is one
   * (the Y, mitochondrial DNA, a male's X) - the solver only ever reads
   * indices up to that maximum.
   */
  likelihoods: Record<string, number[]>;
  /** The marker ids of the group, in position order. */
  markers: string[];
  /** The people a vector was built for. */
  persons: string[];
  /** One sentence per problem: group-level first, then per person. */
  warnings: string[];
  /**
   * Calls examined for a group marker that produced no read: a NoCall, a call
   * below the quality floor, an allele the marker does not list, or an
   * unphased heterozygous call. Not a row count of the whole input - a call
   * after the kept one is a duplicate, not a second read.
   */
  unusable: number;
  /** True when at least one person has a usable vector. */
  viable: boolean;
}

/** A fresh result, with a null-prototype likelihood map (person ids are text). */
function emptyResult(): HaplotypeGroupResult {
  return {
    likelihoods: Object.create(null) as Record<string, number[]>,
    markers: [],
    persons: [],
    warnings: [],
    unusable: 0,
    viable: false,
  };
}

/** The expected number of disease copies under one normalised vector. */
export function expectedDiseaseCopies(likelihoods: readonly number[]): number {
  return (likelihoods[1] ?? 0) + 2 * (likelihoods[2] ?? 0);
}

/** "1 note" / "2 notes", used by the wizard and the workspace. */
export function vectorSum(likelihoods: readonly number[]): number {
  return likelihoods.reduce((sum, value) => sum + value, 0);
}

/** One call read as a pair of haplotype alleles, or a reason it cannot be. */
interface ReadCall {
  /** Per haplotype: does it carry the declared disease allele? */
  carries: [boolean, boolean];
  /** True when the two stored alleles differ (phase matters for this call). */
  heterozygous: boolean;
}

/**
 * Read one person's call at one marker.
 *
 * `null` means unreadable, with `reason` saying why. A haploid token is
 * unreadable rather than doubled: the store is diploid and guessing the second
 * copy would invent a haplotype.
 */
function readCall(
  row: CallRow | undefined,
  marker: Marker,
  diseaseAllele: 'REF' | 'ALT',
  minQuality: number,
): { read: ReadCall | null; reason: string | null } {
  if (!row) return { read: null, reason: 'has no call' };
  const { call } = row;
  if (!isObservedCall(call) || call.status !== 'Called') {
    return { read: null, reason: `has a ${call.status} call` };
  }
  if (!call.genotype) return { read: null, reason: 'has no genotype' };
  if (minQuality > 0 && typeof call.quality === 'number' && call.quality < minQuality) {
    return { read: null, reason: `scored below the quality floor of ${minQuality}` };
  }
  const ref = marker.ref?.toUpperCase() ?? '';
  const alt = marker.alt?.toUpperCase() ?? '';
  if (!ref || !alt) return { read: null, reason: 'has a marker with no REF/ALT alleles' };
  const disease = diseaseAllele === 'ALT' ? alt : ref;
  const alleles = allelesOf(call.genotype, ref, alt);
  if (alleles === null || alleles.length !== 2) {
    return { read: null, reason: `has genotype ${call.genotype}, which is not a diploid call` };
  }
  const carries: [boolean, boolean] = [false, false];
  for (let index = 0; index < 2; index += 1) {
    const allele = at(alleles, index).toUpperCase();
    if (allele !== ref && allele !== alt) {
      return {
        read: null,
        reason: `has allele ${at(alleles, index)} in ${call.genotype}, which does not match ${ref}/${alt}`,
      };
    }
    carries[index] = allele === disease;
  }
  return {
    read: {
      carries,
      heterozygous: at(alleles, 0).toUpperCase() !== at(alleles, 1).toUpperCase(),
    },
    reason: null,
  };
}

const isChrX = (chromosome: string) => /^(chr)?x$/i.test(chromosome.trim());
const isChrY = (chromosome: string) => /^(chr)?y$/i.test(chromosome.trim());
const isChrM = (chromosome: string) => /^(chr)?m(t)?$/i.test(chromosome.trim());

/**
 * The most disease copies this person's locus can hold: the ploidy ceiling the
 * solver indexes the likelihood table by.
 *
 * Two on an autosome and on a diploid X (a female); one on the Y, the
 * mitochondrial genome, and a hemizygous male X. Unknown sex on the X is read
 * from the calls: a heterozygous call can only come from two copies, and with
 * only homozygous calls a male's hemizygous read is assumed. A homozygous
 * female then has no entry at index 2, which the solver reads as no evidence
 * for a two-copy genotype - never as an impossible one.
 */
function maxCopiesFor(
  chromosome: string,
  person: string,
  reads: readonly ReadCall[],
  sexOf: HaplotypeGroupInput['sexOf'],
): 1 | 2 {
  if (isChrY(chromosome) || isChrM(chromosome)) return 1;
  if (!isChrX(chromosome)) return 2;
  const sex = sexOf?.(person);
  if (sex === 'Male') return 1;
  if (sex === 'Female') return 2;
  return reads.some((read) => read.heterozygous) ? 2 : 1;
}

/**
 * Build the group's per-person likelihood vectors.
 *
 * For a haplotype `h` with disease burden `w(h)` on a diploid locus, the
 * likelihood of `k` disease copies is the sum over `k`-subsets `S` of the two
 * haplotypes of `product(S, w) * product(not S, 1 - w)`. With two haplotypes
 * that gives `[ (1-w0)(1-w1), w0(1-w1) + w1(1-w0), w0*w1 ]`, normalised when
 * its sum is positive.
 *
 * Where the most copies a person can hold is one (see {@link maxCopiesFor}),
 * the vector is built in that one-copy space instead: `[1 - w, w]`. The solver
 * indexes a direct table by disease copies, so a two-copy vector would put the
 * disease mass at index 2, which it never reads for `aY` - silently zeroing the
 * X-linked model.
 */
export function buildHaplotypeGroup(input: HaplotypeGroupInput): HaplotypeGroupResult {
  const result = emptyResult();
  const warnings = result.warnings;

  // The last draft for a marker wins, matching the declared-evidence reader.
  const draftByMarker = new Map<string, EvidenceDraft>();
  for (const draft of input.drafts) draftByMarker.set(draft.markerId, draft);
  const markerById = new Map<string, Marker>();
  for (const marker of input.markers) markerById.set(marker.id, marker);

  const declared: { marker: Marker; draft: EvidenceDraft }[] = [];
  for (const [markerId, draft] of draftByMarker) {
    const marker = markerById.get(markerId);
    if (!marker) {
      warnings.push(`Marker ${markerId} is not in the loaded dataset; it is left out of the group.`);
      continue;
    }
    declared.push({ marker, draft });
  }

  if (declared.length < 2) {
    warnings.push(
      `A haplotype group needs at least two declared markers; ${declared.length} ${declared.length === 1 ? 'is' : 'are'} readable.`,
    );
    return result;
  }

  const chromosomes = [...new Set(declared.map((entry) => entry.marker.chromosome))];
  if (chromosomes.length > 1) {
    warnings.push(
      `The declared markers are on different chromosomes (${chromosomes.join(', ')}); a haplotype group must sit on one chromosome.`,
    );
    return result;
  }

  const group = [...declared].sort(
    (a, b) => a.marker.position - b.marker.position || a.marker.id.localeCompare(b.marker.id),
  );
  result.markers = group.map((entry) => entry.marker.id);

  // Every person any group marker has a call for is a candidate, and each
  // marker's rows are indexed once by person. The reader used to re-filter a
  // marker's whole row list (up to 50,000 rows) for every person × marker on
  // every draft change; this map is built once per marker and looked up per
  // person. A person can have several rows at one marker, so the list is kept
  // and read in order: the first call that can be read at the declared draft
  // wins, and a NoCall first row no longer hides a later usable one.
  const rowsByPerson = new Map<string, Map<string, CallRow[]>>();
  const candidates = new Set<string>();
  for (const entry of group) {
    const byPerson = new Map<string, CallRow[]>();
    for (const row of input.rowsByMarker.get(entry.marker.id) ?? []) {
      const individualId = row.call.individualId;
      candidates.add(individualId);
      const list = byPerson.get(individualId);
      if (list) list.push(row);
      else byPerson.set(individualId, [row]);
    }
    rowsByPerson.set(entry.marker.id, byPerson);
  }

  const chromosome = chromosomes[0];
  let sawHeterozygous = false;
  for (const person of [...candidates].sort()) {
    // A chromosome is read from the first declared marker; with no declared
    // marker there is no candidate person either.
    if (chromosome === undefined) continue;
    const personWarnings: string[] = [];
    const reads: ReadCall[] = [];
    let unphased = false;

    for (const { marker, draft } of group) {
      const rows = rowsByPerson.get(marker.id)?.get(person) ?? [];
      if (rows.length === 0) {
        personWarnings.push(`${marker.id}: ${person} has no call.`);
        continue;
      }
      const floor = normaliseMinQuality(draft.minQuality);
      let chosen: CallRow | null = null;
      let chosenRead: ReadCall | null = null;
      let firstReason: string | null = null;
      for (const row of rows) {
        const { read, reason } = readCall(row, marker, draft.diseaseAllele, floor);
        if (read) {
          chosen = row;
          chosenRead = read;
          break;
        }
        result.unusable += 1;
        firstReason ??= reason;
      }
      if (!chosen || !chosenRead) {
        // A NoCall row has no phase to violate: skip it like any other
        // unreadable row instead of dropping the whole person. Every row was
        // counted unusable above; the first reason is the one named.
        personWarnings.push(`${marker.id}: ${person} ${firstReason ?? 'has no call'}.`);
        continue;
      }
      // readCall only reads a Called row, so this is always an observed call.
      if (isObservedCall(chosen.call) && !chosen.call.phased && chosenRead.heterozygous) {
        // Phase only matters when the two stored alleles differ; a homozygous
        // call reads the same either way.
        unphased = true;
        result.unusable += 1;
        personWarnings.push(
          `${marker.id}: ${person}'s call is unphased, so the two haplotypes cannot be read.`,
        );
        continue;
      }
      reads.push(chosenRead);
      if (chosenRead.heterozygous) sawHeterozygous = true;
    }

    if (unphased) {
      warnings.push(...personWarnings);
      continue;
    }
    if (reads.length === 0) {
      warnings.push(...personWarnings, `${person}: no readable phased marker; no likelihood was built.`);
      continue;
    }

    const diseaseOn: [number, number] = [0, 0];
    for (const read of reads) {
      if (read.carries[0]) diseaseOn[0] += 1;
      if (read.carries[1]) diseaseOn[1] += 1;
    }
    const w0 = diseaseOn[0] / reads.length;
    const w1 = diseaseOn[1] / reads.length;
    const maxCopies = maxCopiesFor(chromosome, person, reads, input.sexOf);
    const raw =
      maxCopies === 1
        ? // One haplotype: the stored pair is one allele written twice, so the
          // burden is read once. Averaging is only for a contradictory het.
          [1 - (w0 + w1) / 2, (w0 + w1) / 2]
        : [
            (1 - w0) * (1 - w1),
            w0 * (1 - w1) + w1 * (1 - w0),
            w0 * w1,
          ];
    const sum = raw.reduce((total, value) => total + value, 0);
    if (!(sum > 0) || !raw.every((value) => Number.isFinite(value))) {
      warnings.push(...personWarnings, `${person}: the likelihood vector is all zeros; no vector was kept.`);
      continue;
    }
    warnings.push(...personWarnings);
    // A one-copy vector is one short of the diploid one: the solver reads only
    // indices up to the person's maximum, so no entry is ever left to mean
    // "impossible" at an index it does read.
    result.likelihoods[person] = raw.map((value) => value / sum);
    result.persons.push(person);
  }

  if (sawHeterozygous) {
    // Honest labelling, once per group: the store's canonical order is not a
    // phase orientation across markers.
    warnings.unshift(
      'Heterozygous alleles are stored in canonical order, so the two haplotypes are read in stored order: cross-marker phase orientation is an assumption, and this is a burden summary, not a linkage or recombination model.',
    );
  }

  result.viable = result.persons.length > 0;
  if (!result.viable) {
    warnings.push('No person has a usable phased haplotype in this group.');
  }
  return result;
}

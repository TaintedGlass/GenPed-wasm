/**
 * Dataset records, per-person summaries and content hashing, shared by both
 * backends: a library record is built the same way whether its rows live in
 * IndexedDB or in a plain array.
 */
import {
  emptyStatusCounts,
  isObservedCall,
  type DatasetRecord,
  type GenotypeCall,
  type IndividualGenomicSummary,
  type Marker,
} from '../../types/genomics';
import type { AppliedImport } from '../import';
import { at } from '../../utils/at';
import { callKey, datasetKey, datasetScope } from './keys';
import { LEGACY_SCOPE } from './types';

export function sampleByPerson(sampleMap: Record<string, string>): Map<string, string> {
  const byPerson = new Map<string, string>();
  for (const [sample, person] of Object.entries(sampleMap)) {
    if (!byPerson.has(person)) byPerson.set(person, sample);
  }
  return byPerson;
}

type SampledCall = GenotypeCall & { sample?: string };

/**
 * The sample label a call belongs to.
 *
 * `applySampleMap` records it on every call it keeps, so a many-to-one
 * sample→person map cannot relabel a genotype with a sample whose call was
 * dropped. Rows written before the label was kept only carry the chart person
 * id; for those the attachment's map is inverted as a best effort.
 */
export function sampleOf(call: SampledCall, byPerson: Map<string, string>): string {
  return call.sample ?? byPerson.get(call.individualId) ?? call.individualId;
}

/**
 * A master row without the source label: its `individualId` already is the
 * sample, so storing both would duplicate it.
 */
export function withoutSample(call: SampledCall): GenotypeCall {
  const { sample: _sample, ...rest } = call;
  return rest;
}

/**
 * The person a dataset sample becomes in this chart.
 *
 * An empty mapping means "the sample labels are already person ids", which is
 * how test fixtures and hand-built imports with no sample columns behave. A
 * partial mapping is honest about what it covers: an unmapped sample is
 * dropped, exactly as `applySampleMap` drops it at import.
 */
export function personForSample(
  sample: string,
  mapping: Record<string, string>,
): string | undefined {
  if (Object.hasOwn(mapping, sample)) return mapping[sample];
  return Object.keys(mapping).length === 0 ? sample : undefined;
}

/** A chart row materialised from a library master call. */
export function chartCall(call: SampledCall, person: string, scope: string): SampledCall {
  return {
    ...call,
    scope,
    individualId: person,
    // A master row is keyed by its sample, so its person field is the label.
    // Carrying it lets a later library seed recover the sample of this row
    // instead of inverting the attachment's map.
    sample: call.sample ?? call.individualId,
    id: callKey(scope, call.markerId, person),
  };
}

export function buildLibraryDataset(
  id: string,
  applied: AppliedImport,
  meta: { name: string; sampleMap: Record<string, string> },
  contentHash: string = datasetSignatureSync(applied, meta),
): { dataset: DatasetRecord; calls: GenotypeCall[]; markers: Marker[] } {
  const byPerson = sampleByPerson(meta.sampleMap);
  const calls = applied.calls.map((call) => {
    const sample = sampleOf(call, byPerson);
    // The source label is dropped from the master row: `individualId` *is*
    // the sample there, so keeping both would store it twice.
    const rest = withoutSample(call);
    return {
      ...rest,
      scope: datasetScope(id),
      individualId: sample,
      id: callKey(datasetScope(id), call.markerId, sample),
    };
  });
  // Measured row by row, not by serialising the whole library into one string:
  // a 250k-call dataset would allocate a copy bigger than the data itself just
  // to measure it. UTF-8 byte length, not string length: a genotype or a gene
  // name can be non-ASCII, and the browser stores bytes, so a character count
  // would understate the size it is presented as.
  const encoder = new TextEncoder();
  let storedBytes = 0;
  for (const call of calls) storedBytes += encoder.encode(JSON.stringify(call)).length;
  for (const marker of applied.markers) {
    storedBytes += encoder.encode(JSON.stringify(marker)).length;
  }
  const dataset: DatasetRecord = {
    id,
    name: meta.name,
    format: applied.format,
    assembly: applied.assembly,
    importedAt: Date.now(),
    markerCount: applied.markers.length,
    callCount: applied.calls.length,
    individuals: [...new Set(calls.map((call) => call.individualId))],
    chromosomeCounts: applied.chromosomeCounts,
    genes: applied.genes,
    contentHash,
    warnings: applied.warnings,
    storedBytes,
  };
  return { dataset, calls, markers: applied.markers };
}

function datasetFingerprint(
  applied: AppliedImport,
  meta: { name: string; sampleMap: Record<string, string> },
): string {
  const byPerson = sampleByPerson(meta.sampleMap);
  const parts = [meta.name, applied.format, applied.assembly ?? ''];
  for (const marker of applied.markers) {
    parts.push(
      `${marker.id}|${marker.rsid ?? ''}|${marker.chromosome}|${marker.position}|${marker.ref ?? ''}|${marker.alt ?? ''}|${marker.gene ?? ''}|${marker.assembly ?? ''}`,
    );
  }
  for (const call of applied.calls) {
    const sample = sampleOf(call, byPerson);
    parts.push(
      `${call.markerId}|${sample}|${isObservedCall(call) ? call.genotype : ''}|${call.status}|${call.quality ?? ''}|${isObservedCall(call) ? call.phased : ''}`,
    );
  }
  // Length-prefix every part, like the storage keys: a file name or marker id
  // may itself contain the separator, and two different imports must never
  // hash alike (that would silently merge two datasets).
  return parts.map((part) => `${part.length}:${part}`).join('');
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/**
 * SHA-256 in plain JavaScript.
 *
 * WebCrypto's `subtle` only exists in secure contexts, so a test runner or a
 * page served over plain http has no digest at all. This fallback must agree
 * with `crypto.subtle` byte for byte: a different digest would make the same
 * import one library record in a browser and two in a test.
 */
function sha256HexFallback(bytes: Uint8Array): string {
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  // The length field is 64 bits big-endian. A JS array cannot reach 2^53
  // bits, so splitting it into two 32-bit halves is exact.
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_0000_0000));
  view.setUint32(paddedLength - 4, bitLength >>> 0);

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = view.getUint32(offset + index * 4);
    }
    for (let index = 16; index < 64; index += 1) {
      const x = at(words, index - 15);
      const y = at(words, index - 2);
      const s0 = rotateRight(x, 7) ^ rotateRight(x, 18) ^ (x >>> 3);
      const s1 = rotateRight(y, 17) ^ rotateRight(y, 19) ^ (y >>> 10);
      words[index] = (at(words, index - 16) + s0 + at(words, index - 7) + s1) >>> 0;
    }
    let a = at(hash, 0);
    let b = at(hash, 1);
    let c = at(hash, 2);
    let d = at(hash, 3);
    let e = at(hash, 4);
    let f = at(hash, 5);
    let g = at(hash, 6);
    let h = at(hash, 7);
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + choice + at(SHA256_K, index) + at(words, index)) >>> 0;
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (at(hash, 0) + a) >>> 0;
    hash[1] = (at(hash, 1) + b) >>> 0;
    hash[2] = (at(hash, 2) + c) >>> 0;
    hash[3] = (at(hash, 3) + d) >>> 0;
    hash[4] = (at(hash, 4) + e) >>> 0;
    hash[5] = (at(hash, 5) + f) >>> 0;
    hash[6] = (at(hash, 6) + g) >>> 0;
    hash[7] = (at(hash, 7) + h) >>> 0;
  }
  return [...hash].map((word) => word.toString(16).padStart(8, '0')).join('');
}

/** Lower-case hex, the form both digest paths return. */
function hex(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += byte.toString(16).padStart(2, '0');
  return text;
}

/**
 * SHA-256 of a text, as lower-case hex.
 *
 * `crypto.subtle` is the browser's native digest; without it (a non-secure
 * context, or a test environment that does not provide one) the pure-JS
 * implementation answers instead. A WebCrypto that exists but refuses the
 * digest falls back too: hashing must never be the reason an import fails.
 */
async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      return hex(new Uint8Array(await subtle.digest('SHA-256', bytes)));
    } catch {
      // Fall through to the plain-JS digest.
    }
  }
  return sha256HexFallback(bytes);
}

function datasetSignatureSync(
  applied: AppliedImport,
  meta: { name: string; sampleMap: Record<string, string> },
): string {
  return sha256HexFallback(new TextEncoder().encode(datasetFingerprint(applied, meta)));
}

/** SHA-256 of an import's canonical content, as lower-case hex. */
export async function datasetSignature(
  applied: AppliedImport,
  meta: { name: string; sampleMap: Record<string, string> },
): Promise<string> {
  return sha256Hex(datasetFingerprint(applied, meta));
}

export function summariseScoped(calls: Iterable<GenotypeCall>): Record<string, IndividualGenomicSummary> {
  const rows = [...calls];
  return summariseCalls([...new Set(rows.map((call) => call.individualId))], rows);
}

/**
 * Summaries for the pre-library bucket.
 *
 * The record's declared individuals are the set, not the rows: a person whose
 * calls were all dropped is still part of the dataset, and both backends must
 * agree on it.
 */
export function summariseLegacy(
  dataset: DatasetRecord,
  calls: GenotypeCall[],
): Record<string, IndividualGenomicSummary> {
  return summariseCalls(dataset.individuals, calls);
}

function summariseCalls(
  individuals: string[],
  calls: Iterable<GenotypeCall>,
): Record<string, IndividualGenomicSummary> {
  const summaries: Record<string, IndividualGenomicSummary> = Object.create(null);
  for (const individualId of individuals) {
    summaries[individualId] = {
      individualId,
      markers: 0,
      byStatus: emptyStatusCounts(),
      completeness: null,
      genes: [],
    };
  }
  const genesByIndividual = new Map<string, Set<string>>();
  for (const call of calls) {
    // A call whose person is no longer in the dataset is not counted: the
    // summary describes the dataset, not the orphan.
    const summary = summaries[call.individualId];
    if (!summary) continue;
    summary.markers += 1;
    summary.byStatus[call.status] += 1;
    if (call.gene) {
      const genes = genesByIndividual.get(call.individualId) ?? new Set<string>();
      genes.add(call.gene);
      genesByIndividual.set(call.individualId, genes);
    }
  }
  for (const summary of Object.values(summaries)) {
    const called = summary.byStatus.Called;
    summary.completeness = summary.markers > 0 ? called / summary.markers : null;
    summary.genes = [...(genesByIndividual.get(summary.individualId) ?? [])].sort();
  }
  return summaries;
}

export function buildDataset(
  applied: AppliedImport,
  meta: { name: string; sampleMap: Record<string, string> },
  scope: string = LEGACY_SCOPE,
): { dataset: DatasetRecord; summaries: Record<string, IndividualGenomicSummary> } {
  const summaries = summariseCalls(applied.individuals, applied.calls);

  const dataset: DatasetRecord = {
    id: datasetKey(scope),
    scope,
    name: meta.name,
    format: applied.format,
    assembly: applied.assembly,
    importedAt: Date.now(),
    markerCount: applied.markers.length,
    callCount: applied.calls.length,
    individuals: applied.individuals,
    sampleMap: meta.sampleMap,
    chromosomeCounts: applied.chromosomeCounts,
    genes: applied.genes,
    warnings: applied.warnings,
  };
  return { dataset, summaries };
}

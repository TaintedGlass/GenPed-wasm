/**
 * Reading several declared markers out of the store, ready for one solve.
 *
 * A marker only becomes evidence once the user says which allele is the
 * disease allele; this module then reduces each declared marker's calls to a
 * dosage table and hands the solver one record per marker.
 *
 * The markers are read as independent observations of the same latent allele
 * count, so their likelihoods multiply. That is the assumption the interface
 * states: two markers in perfect linkage disequilibrium sharpen one genotype
 * rather than adding a second kind of evidence, and two markers that disagree
 * make the reading noisier rather than impossible.
 *
 * A group the user chose to read as one haplotype is different: its members
 * become a single record carrying a direct per-person likelihood table instead
 * of one record each. The group is a phase-based burden summary (see
 * `haplotypeEvidence.ts`), not a linkage model, and grouping travels with the
 * declaration so the chart state keeps it.
 */
import type { MarkerEvidenceRecord } from '../types/genetics';
import { plural } from '../utils/plural';
import type { CallRow } from '../types/genomics';
import type { EvidenceDraft } from './evidenceWorkflow';
import { EMPTY_FILTER } from './filters';
import { buildHaplotypeGroup } from './haplotypeEvidence';
import {
  normaliseErrorRate,
  observeDosages,
  type DiseaseAllele,
  type DosageTable,
  type MarkerEvidenceRequest,
} from './markerEvidence';
import { runQuery, MAX_COLLECT, type GenomicStore } from './store';

/** One marker inside a haplotype group, with the declaration it was read at. */
export interface HaplotypeMember {
  markerId: string;
  diseaseAllele: DiseaseAllele;
  /** Per-member settings, so reopening the group restores each draft. */
  errorRate?: number;
  minQuality?: number;
}

/** The group metadata a merged declaration carries. */
export interface HaplotypeDeclaration {
  members: HaplotypeMember[];
}

/**
 * One marker the user has declared, with the settings they chose for it.
 *
 * A merged haplotype group is a declaration too: `markerId` is a group key and
 * `haplotype.members` names the markers it was built from. The key is prefixed
 * so it can never collide with a real marker id.
 */
export type DeclaredMarker = MarkerEvidenceRequest & {
  haplotype?: HaplotypeDeclaration | null;
};

/** The stable key of a haplotype group declaration. */
export function haplotypeGroupId(members: readonly { markerId: string }[]): string {
  return `haplotype:${members.map((member) => member.markerId).join(',')}`;
}

/** The marker ids a declaration covers: itself, or the group's members. */
export function declaredMarkerIds(entry: DeclaredMarker): string[] {
  const members = entry.haplotype?.members;
  return members && members.length > 0 ? members.map((member) => member.markerId) : [entry.markerId];
}

/** True when `markerId` is inside `entry`, either directly or as a group member. */
export function declarationCovers(entry: DeclaredMarker, markerId: string): boolean {
  return declaredMarkerIds(entry).includes(markerId);
}

export interface DeclaredEvidence {
  requests: DeclaredMarker[];
  /** One table per declared request, in the same order. */
  tables: DosageTable[];
  /** What the solver reads: one record per marker, or one per haplotype group. */
  records: MarkerEvidenceRecord[];
  /**
   * One entry per request, in the same order: the solver record it
   * contributed, or null when it contributed none (a non-viable haplotype
   * group keeps its table for display but is not sent as evidence).
   * `records` omits the nulls, so only this list may be zipped with
   * `requests`.
   */
  recordsByRequest: (MarkerEvidenceRecord | null)[];
}

/**
 * A dosage table for a merged group.
 *
 * `observed_dosages` is empty: the group does not produce integer dosages. The
 * vectors, the people and the warnings are what the interface shows instead.
 */
export interface HaplotypeDosageTable extends DosageTable {
  haplotype?: {
    markers: string[];
    persons: string[];
    likelihoods: Record<string, number[]>;
  };
}

export const EMPTY_EVIDENCE: DeclaredEvidence = {
  requests: [],
  tables: [],
  records: [],
  recordsByRequest: [],
};

/**
 * The error rate a call's own quality implies.
 *
 * Phred quality is a base-call error probability, `10^(-Q/10)`: Q20 is 1%,
 * Q30 is 0.1%, Q60 is a millionth. A stored quality is the better statement of
 * how much that call can be trusted, so it wins over the batch rate, which is
 * then only the fallback for calls that carry no quality at all. Clamped at the
 * same ceiling the solver uses, because a "rate" above a half says nothing.
 */
export function errorRateForQuality(quality: number | null | undefined, batchRate: number): number {
  if (typeof quality !== 'number' || !Number.isFinite(quality) || quality < 0) return batchRate;
  const implied = 10 ** (-quality / 10);
  if (!Number.isFinite(implied) || implied <= 0) return 0;
  return Math.min(0.5, implied);
}

/** A solver record that may carry the direct likelihood table. */
type HaplotypeRecord = MarkerEvidenceRecord & { likelihoods: Record<string, number[]> };

interface PreparedGroup {
  table: HaplotypeDosageTable;
  record: HaplotypeRecord | null;
}

/**
 * Read every declared marker and build the solver payload.
 *
 * `weighByQuality` fills the per-person rates from the stored call quality, so
 * two calls reported at Q20 and Q60 stop weighing the same. Without it every
 * call for a marker is read at the batch rate, which is one rate for the lot.
 *
 * A haplotype group is read once, from its members' calls, and its members'
 * individual records are dropped: the group's likelihood already contains
 * them, and multiplying both would count the same observation twice.
 */
export async function collectDeclaredEvidence(
  store: GenomicStore,
  requests: DeclaredMarker[],
  options: { weighByQuality: boolean } = { weighByQuality: false },
): Promise<DeclaredEvidence> {
  if (requests.length === 0) return EMPTY_EVIDENCE;

  // A saved group can lose members (a stored entry that no longer validates),
  // and a legacy one can hold a single marker. That is not a haplotype any
  // more: read the marker it still names as an individual declaration. The
  // group key is not a marker id, so keeping it would query calls that cannot
  // exist and silently drop the declaration's evidence.
  const readable = requests.map((request): DeclaredMarker => {
    const members = request.haplotype?.members ?? [];
    if (members.length !== 1) return request;
    const [member] = members;
    return {
      markerId: member.markerId,
      diseaseAllele: member.diseaseAllele,
      errorRate: member.errorRate ?? request.errorRate,
      minQuality: member.minQuality ?? request.minQuality,
    };
  });

  // One record per marker. Two entries for the same marker are the same
  // observation, not two independent ones: counting both would square its
  // likelihood and sharpen a genotype the calls do not support. The last
  // declaration wins, matching the interface, which updates a declared marker
  // in place instead of listing it twice.
  const unique: DeclaredMarker[] = [];
  const positionOf = new Map<string, number>();
  for (const request of readable) {
    const at = positionOf.get(request.markerId);
    if (at === undefined) {
      positionOf.set(request.markerId, unique.length);
      unique.push(request);
    } else {
      unique[at] = request;
    }
  }

  // Read the haplotype groups first: a viable group claims its members, and an
  // individual declaration of one of those members must not be read beside it.
  const groups = new Map<number, PreparedGroup>();
  const covered = new Set<string>();
  for (let index = 0; index < unique.length; index += 1) {
    const request = unique[index];
    const members = request.haplotype?.members ?? [];
    if (members.length < 2) continue;
    const memberIds = members.map((member) => member.markerId);
    const markerMap = await store.markersByIds(memberIds);
    const rowsByMarker = new Map<string, CallRow[]>();
    for (const markerId of memberIds) {
      const result = await runQuery(
        store,
        { ...EMPTY_FILTER, markerId },
        { limit: MAX_COLLECT },
      );
      rowsByMarker.set(markerId, result.rows);
    }
    const drafts: EvidenceDraft[] = members.map((member) => ({
      markerId: member.markerId,
      diseaseAllele: member.diseaseAllele,
      errorRate: member.errorRate ?? request.errorRate,
      minQuality: member.minQuality ?? request.minQuality ?? 0,
    }));
    const result = buildHaplotypeGroup({
      markers: [...markerMap.values()],
      rowsByMarker,
      drafts,
    });
    const table: HaplotypeDosageTable = {
      observed_dosages: Object.create(null) as Record<string, number>,
      evidence_error_rate: normaliseErrorRate(request.errorRate),
      unusable: 0,
      warnings: result.warnings,
      haplotype: {
        markers: result.markers,
        persons: result.persons,
        likelihoods: result.likelihoods,
      },
    };
    const record: HaplotypeRecord | null = result.viable
      ? {
          marker_id: result.markers.join(','),
          observed_dosages: {},
          error_rate: normaliseErrorRate(request.errorRate),
          likelihoods: result.likelihoods,
        }
      : null;
    if (result.viable) for (const memberId of memberIds) covered.add(memberId);
    groups.set(index, { table, record });
  }

  const markers = await store.markersByIds(
    unique.filter((request) => !request.haplotype).map((request) => request.markerId),
  );
  const kept: DeclaredMarker[] = [];
  const tables: DosageTable[] = [];
  const records: MarkerEvidenceRecord[] = [];
  const recordsByRequest: (MarkerEvidenceRecord | null)[] = [];

  for (let index = 0; index < unique.length; index += 1) {
    const request = unique[index];
    const group = groups.get(index);
    if (group) {
      // A non-viable group is kept with its warnings but contributes no
      // record: falling back to independent dosages would silently change
      // what the user asked to read.
      kept.push(request);
      tables.push(group.table);
      recordsByRequest.push(group.record);
      if (group.record) records.push(group.record);
      continue;
    }
    if (!request.haplotype && covered.has(request.markerId)) {
      // The same call is already inside a merged group's likelihood.
      continue;
    }

    // Read as many calls as the query layer allows (it caps the collected set
    // itself); a shortfall is reported on the table instead of vanishing.
    const result = await runQuery(
      store,
      { ...EMPTY_FILTER, markerId: request.markerId },
      { limit: MAX_COLLECT },
    );
    const marker = markers.get(request.markerId) ?? null;
    // The kept call per person, so a per-call error rate describes the call
    // whose dosage the solver actually reads.
    const keptRows: Record<string, CallRow> = Object.create(null);
    const table = observeDosages(result.rows, marker, request, (row) => {
      const id = row.call.individualId;
      if (!Object.hasOwn(keptRows, id)) keptRows[id] = row;
    });
    if (result.total > result.rows.length) {
      const shortfall = result.total - result.rows.length;
      table.unusable += shortfall;
      table.warnings.push(
        `${plural(shortfall, 'call')} for ${request.markerId} ${shortfall === 1 ? 'was' : 'were'} not read: the query stopped at ${result.rows.length} rows.`,
      );
    }
    kept.push(request);
    tables.push(table);

    // A null prototype: a person id such as "constructor" must not look like
    // a key that is already present, and "__proto__" must not set the
    // prototype instead of storing a rate.
    const errorRates: Record<string, number> = Object.create(null);
    if (options.weighByQuality) {
      for (const [id, row] of Object.entries(keptRows)) {
        errorRates[id] = errorRateForQuality(row.call.quality, table.evidence_error_rate);
      }
    }

    const record: MarkerEvidenceRecord = {
      marker_id: request.markerId,
      observed_dosages: table.observed_dosages,
      error_rate: table.evidence_error_rate,
      ...(Object.keys(errorRates).length > 0 ? { error_rates: errorRates } : {}),
    };
    records.push(record);
    recordsByRequest.push(record);
  }

  return { requests: kept, tables, records, recordsByRequest };
}

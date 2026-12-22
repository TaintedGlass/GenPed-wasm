/**
 * A record of what the screen was shown, in a form someone else can check.
 *
 * Two artefacts, because two audiences read them: a JSON bundle a collaborator
 * can re-run, and a methods paragraph a paper or a teaching note can paste. Both
 * carry the numbers that produced the verdict — penetrance, phenocopy, de novo
 * rate, allele frequency, which marker was used as evidence and how many calls
 * backed it — and both say what the analysis does not establish.
 *
 * Redaction exists because a pedigree with genotype calls is identifiable data.
 * Dropping labels and calls keeps the *method* reproducible while removing the
 * people: the config, the model list and the verdict survive.
 */
import type { AnalysisReport, MarkerEvidenceRecord, Person, SolverConfig } from '../types/genetics';
import type { DatasetRecord } from '../types/genomics';
import type { DosageTable, MarkerEvidenceRequest } from '../genomics/markerEvidence';
import { MAX_EXACT_ASSIGNMENTS } from '../engine/genetics';
import { formatPercent } from '../utils/percent';
import { plural } from '../utils/plural';
import { modeStatusOf } from '../utils/modeStatus';

/** Injected by vite.config.ts from web/package.json, so the version cannot drift. */
export const APP_VERSION = __APP_VERSION__;

export interface EvidenceSnapshot {
  markerId: string;
  diseaseAllele: MarkerEvidenceRequest['diseaseAllele'];
  errorRate: number;
  /**
   * Per-call error rates, when the caller weighed each call by its quality
   * instead of using one rate for the batch. Empty means the single rate above
   * applied to every call.
   */
  perCallRates?: Record<string, number> | null;
  /** The quality floor the caller set for this marker, if any. */
  minQuality?: number | null;
  /** Person ids that contributed a usable dosage. */
  individuals: string[];
  /** Calls that could not be used, as sentences, so the bundle explains itself. */
  dropped: string[];
  /**
   * How many calls were not read as evidence. Separate from `dropped.length`,
   * which counts sentences: one sentence can describe a whole batch of calls
   * dropped by the quality floor.
   */
  droppedCount: number;
}

export interface Redaction {
  /** Replace every person label with a stable pseudonym. */
  pseudonymiseLabels: boolean;
  /** Withhold person ids and genotype calls; keep counts. */
  withholdGenotypes: boolean;
}

export const NO_REDACTION: Redaction = { pseudonymiseLabels: false, withholdGenotypes: false };

export interface SnapshotInput {
  title: string;
  config: SolverConfig;
  persons: Person[];
  report: AnalysisReport;
  dataset: DatasetRecord | null;
  /** Every marker the user declared as evidence, in the order they added them. */
  evidence: MarkerEvidenceRequest[];
  /** One dosage table per declared marker, in the same order. */
  dosages: DosageTable[];
  /**
   * One entry per declared marker, in the same order: its solver record, or
   * null when it contributed none. Per-call rates are read by position, so a
   * marker without a record must keep its slot instead of shifting the rest.
   */
  records?: (MarkerEvidenceRecord | null)[];
  redaction?: Redaction;
}

export interface ReproducibilitySnapshot {
  schema_version: 1;
  generated_at: string;
  application: { name: string; version: string };
  chart: { title: string; individuals: number };
  config: SolverConfig;
  models: Array<{
    mode: string;
    status: string;
    strictFeasible: boolean;
    currentFeasible: boolean;
    logLikelihood: number | null;
    /**
     * The counted assignments, or null when the count is at or above 2^53:
     * both engines count in a double there, so the digits are not meaningful.
     */
    validAssignments: number | null;
  }>;
  evidence: EvidenceSnapshot[];
  dataset: {
    name: string | null;
    format: string | null;
    assembly: string | null;
    markerCount: number;
    callCount: number;
  } | null;
  individuals: Array<{ id: string; label: string; sex: string; affected: boolean | null }> | null;
  redaction: Redaction;
  limitations: string[];
}

const LIMITATIONS = [
  'One locus, one model at a time: the report compares models rather than proving one.',
  'A shared genotype does not establish phase, parental origin, pathogenicity or a diagnosis.',
  'Marker evidence is read only for the markers the user declared, and only as copies of the declared allele; several declared markers are treated as independent observations of the same allele count, not as a haplotype.',
  'Penetrance, phenocopy and de novo rates are the values in this chart, not estimates from data.',
  'Assignment counts at or above 2^53 are omitted: both engines count in floating point there, so the low digits are not exact.',
];

/** Stable pseudonym: P1P2… in input order, so two exports of one chart line up. */
function pseudonym(index: number): string {
  return `P${String(index + 1).padStart(2, '0')}`;
}

export function buildSnapshot(input: SnapshotInput): ReproducibilitySnapshot {
  const redaction = input.redaction ?? NO_REDACTION;
  const index = new Map(input.persons.map((person, position) => [person.id, position]));
  const snapshotId = (id: string): string => {
    if (redaction.withholdGenotypes) return 'withheld';
    if (!redaction.pseudonymiseLabels) return id;
    const at = index.get(id);
    return at === undefined ? 'withheld' : pseudonym(at);
  };
  const snapshotRates = (
    rates: Record<string, number> | null | undefined,
  ): Record<string, number> | null => {
    if (!rates) return null;
    // Copied even unredacted: the snapshot must not alias the caller's live
    // marker record, which a consumer could then mutate through the bundle.
    if (!redaction.pseudonymiseLabels && !redaction.withholdGenotypes) return { ...rates };
    return Object.fromEntries(
      Object.entries(rates).map(([id, rate], ratePosition) => {
        const key = snapshotId(id);
        // Distinct anonymous keys, so withholding ids does not collapse every
        // per-call rate onto the last person's value.
        return [key === 'withheld' ? `withheld-${ratePosition + 1}` : key, rate];
      }),
    );
  };

  const individuals = redaction.withholdGenotypes
    ? null
    : input.persons.map((person, position) => ({
        id: redaction.pseudonymiseLabels ? pseudonym(position) : person.id,
        label: redaction.pseudonymiseLabels ? pseudonym(position) : person.label,
        sex: person.sex,
        affected: person.affected,
      }));

  // One snapshot entry per declared marker. The solver multiplies these markers
  // as independent observations of the same allele, so the bundle has to say how
  // many there were: a second marker is another look at one genotype, not a
  // different quantity.
  const evidence: EvidenceSnapshot[] = input.evidence.map((request, position) => {
    const table = input.dosages[position] ?? null;
    const usable = table ? Object.keys(table.observed_dosages) : [];
    const redacted = redaction.withholdGenotypes || redaction.pseudonymiseLabels;
    // Warning sentences name people and the calls that were dropped. Under
    // redaction they would leak exactly what redaction removed, so only the
    // count — which droppedCount already carries — survives.
    const dropped = redacted
      ? table && table.unusable > 0
        ? [
            `${plural(table.unusable, 'call')} ${table.unusable === 1 ? 'was' : 'were'} not read as evidence.`,
          ]
        : []
      : [...(table?.warnings ?? [])];
    return {
      markerId: request.markerId,
      diseaseAllele: request.diseaseAllele,
      errorRate: table?.evidence_error_rate ?? request.errorRate,
      perCallRates: snapshotRates(input.records?.[position]?.error_rates),
      minQuality: request.minQuality ?? null,
      individuals: usable.map(snapshotId),
      dropped,
      droppedCount: table?.unusable ?? 0,
    };
  });

  return {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    application: { name: 'GenPed', version: APP_VERSION },
    chart: {
      title: redaction.pseudonymiseLabels ? 'redacted' : input.title,
      individuals: input.persons.length,
    },
    // Copies, not aliases: the shared limitation list and the app's live
    // config object must survive a consumer mutating the snapshot.
    config: { ...input.config },
    models: input.report.modes.map((mode) => ({
      mode: mode.mode,
      status: modeStatusOf(mode),
      strictFeasible: mode.strictFeasible,
      currentFeasible: mode.currentFeasible,
      logLikelihood: Number.isFinite(mode.logLikelihood) ? Number(mode.logLikelihood.toFixed(6)) : null,
      validAssignments:
        mode.validAssignments >= MAX_EXACT_ASSIGNMENTS ? null : mode.validAssignments,
    })),
    evidence,
    dataset: input.dataset
      ? {
          name: redaction.pseudonymiseLabels ? 'redacted' : input.dataset.name,
          format: input.dataset.format,
          assembly: input.dataset.assembly,
          markerCount: input.dataset.markerCount,
          callCount: input.dataset.callCount,
        }
      : null,
    individuals,
    redaction: { ...redaction },
    limitations: [...LIMITATIONS],
  };
}

const percent = (value: number) => formatPercent(value, { trimZero: true });

/** The paragraph a methods section or a teaching note can paste unchanged. */
export function methodsText(snapshot: ReproducibilitySnapshot): string {
  const config = snapshot.config;
  const lines: string[] = [];

  lines.push(
    `Inheritance screening was run in GenPed ${snapshot.application.version} on ${snapshot.chart.individuals} individuals, comparing ${snapshot.models.length} single-locus models by exact likelihood over the pedigree (Elston–Stewart peeling, with variable elimination where a loop closes).`,
  );
  lines.push(
    `Assumptions: penetrance ${percent(config.penetrance)}, phenocopy ${percent(config.phenocopy_rate)}, de novo rate ${percent(config.de_novo_rate)}, disease-allele frequency q = ${config.allele_freq_q}.`,
  );
  if (config.founder_inbreeding !== null) {
    lines.push(
      `Founders were assumed inbred with F = ${config.founder_inbreeding}: P(AA) = p² + pqF, P(Aa) = 2pq(1−F), P(aa) = q² + pqF, with p = 1 − q.`,
    );
  }

  const markers = snapshot.evidence;
  if (markers.length === 0) {
    lines.push('No genotype call was entered as evidence; the screen used phenotypes only.');
  } else {
    for (const marker of markers) {
      const used = marker.individuals.length;
      const weighting =
        marker.perCallRates && Object.keys(marker.perCallRates).length > 0
          ? 'with each call weighted by the error rate its reported quality implies'
          : `with a per-call error rate of ${marker.errorRate}`;
      lines.push(
        `Genotype calls at ${marker.markerId} were entered as observed dosages of the ${marker.diseaseAllele} allele ${weighting}; ${used} call${used === 1 ? '' : 's'} contributed${marker.droppedCount > 0 ? `, and ${marker.droppedCount} could not be used` : ''}.`,
      );
    }
    if (markers.length > 1) {
      lines.push(
        `${markers.length} markers were declared. They were read as independent observations of the same allele count, so their likelihoods multiply: markers in linkage disequilibrium sharpen one genotype rather than adding a second kind of evidence.`,
      );
    }
  }

  const compatible = snapshot.models.filter((model) => model.status === 'Compatible').map((model) => model.mode);
  const ruledOut = snapshot.models.filter((model) => model.status === 'RuledOut').map((model) => model.mode);
  const conditional = snapshot.models
    .filter((model) => model.status === 'PossibleWithIncompletePenetranceOrDeNovo')
    .map((model) => model.mode);
  const tooComplex = snapshot.models.filter((model) => model.status === 'TooComplex').map((model) => model.mode);
  if (compatible.length > 0) lines.push(`Compatible under the stated assumptions: ${compatible.join(', ')}.`);
  if (ruledOut.length > 0) lines.push(`Ruled out under the stated assumptions: ${ruledOut.join(', ')}.`);
  if (conditional.length > 0) {
    lines.push(
      `Possible only with incomplete penetrance, phenocopies or de novo mutation: ${conditional.join(', ')}.`,
    );
  }
  if (tooComplex.length > 0) {
    lines.push(
      `Not evaluated because the exact computation exceeded the memory cap: ${tooComplex.join(', ')}.`,
    );
  }

  lines.push(
    `Marker set: ${snapshot.dataset ? `${snapshot.dataset.markerCount} markers, ${snapshot.dataset.callCount} calls, ${snapshot.dataset.assembly ?? 'assembly not stated'}` : 'none loaded'}.`,
  );
  lines.push(
    `A shared genotype does not establish pathogenicity, phase or a diagnosis, and a compatible model is not a confirmed inheritance pattern. Generated from chart "${snapshot.chart.title}".`,
  );

  return lines.join(' ');
}

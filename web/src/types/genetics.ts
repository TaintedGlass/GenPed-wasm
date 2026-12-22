export type Sex = 'Male' | 'Female' | 'Unknown';

/**
 * MZ twins share one genotype (they came from one zygote); DZ twins are
 * ordinary full siblings who happen to be born together.
 */
export type TwinZygosity = 'MZ' | 'DZ';

/**
 * A co-twin link, recorded on both twins.
 *
 * One field instead of two independent optionals: a half-link (an id with no
 * zygosity, or a zygosity with no id) cannot be represented, so no consumer
 * has to repair one.
 */
export interface TwinLink {
  /** The co-twin's id. */
  id: string;
  /** How the pair shares a genotype. */
  zygosity: TwinZygosity;
}

export type InheritanceMode =
  | 'AutosomalDominant'
  | 'AutosomalRecessive'
  | 'XLinkedDominant'
  | 'XLinkedRecessive'
  | 'YLinked'
  | 'Mitochondrial';

export type ModeStatus =
  | 'Compatible'
  | 'RuledOut'
  | 'PossibleWithIncompletePenetranceOrDeNovo'
  /** The exact answer would need a factor table above the memory cap. */
  | 'TooComplex';

export interface Person {
  id: string;
  label: string;
  sex: Sex;
  /**
   * `null` means the phenotype was never recorded, which is not the same as
   * unaffected: both engines treat it as carrying no phenotype evidence.
   */
  affected: boolean | null;
  obligate_carrier: boolean;
  deceased: boolean;
  mother_id?: string | null;
  father_id?: string | null;
  generation?: number | null;
  /**
   * The co-twin link, recorded on both twins. Absent means no twin.
   * A one-sided or dangling link is ignored by the solver and warned about.
   */
  twin?: TwinLink;
}

export const isAffected = (p: Person): boolean => p.affected === true;
export const isUnaffected = (p: Person): boolean => p.affected === false;

/** Wording for every surface that states a phenotype. */
export function phenotypeLabel(p: Person): string {
  if (p.affected === true) return 'affected';
  if (p.affected === false) return 'unaffected';
  return 'not recorded';
}

export interface SolverConfig {
  penetrance: number;
  phenocopy_rate: number;
  de_novo_rate: number;
  allele_freq_q: number;
  /**
   * Optional inbreeding coefficient of the founders themselves, clamped to
   * [0, 1]. `null` means off: founders are unrelated (F = 0), which is how every
   * payload written before this setting existed is read.
   *
   * This is the founders' own inbreeding, not the shared-ancestry F displayed
   * for the drawn pedigree: the solver already integrates the latter through
   * the loops in the graph.
   */
  founder_inbreeding: number | null;
}

/** A direction-free pair of person ids describing a partner link. */
export type CouplePair = [string, string];

/**
 * Copies of the declared disease allele a call can report: one per allele a
 * diploid genotype carries. The schema and the Rust solver agree on these three
 * values, so the type is the contract and the import boundaries validate once.
 */
export type DiseaseDosage = 0 | 1 | 2;

/** True when a stored value is a disease-allele copy count. */
export function isDiseaseDosage(value: unknown): value is DiseaseDosage {
  return value === 0 || value === 1 || value === 2;
}

/**
 * One declared marker as the solver reads it. This is the wire shape: snake
 * case, because the Wasm engine deserialises it directly.
 */
export interface MarkerEvidenceRecord {
  marker_id?: string | null;
  /** Person id -> copies of the declared disease allele (0, 1 or 2). */
  observed_dosages: Record<string, DiseaseDosage>;
  /** Error rate for the batch, clamped to [0, 0.5]. */
  error_rate?: number | null;
  /** Optional per-person override, for weighing each call by its quality. */
  error_rates?: Record<string, number> | null;
  /**
   * Optional direct per-person likelihood table, indexed by copies of the
   * disease allele (0, 1, 2). A person with an entry is scored from this table
   * instead of `observed_dosages` for this record; everyone else keeps the
   * dosage path. Values are read at the genotype's copy count, so positions
   * matter: a missing index, or a value that is not finite and non-negative,
   * is no observation rather than a different genotype's likelihood. Only
   * indices 0-2 are ever read; both engines ignore entries past the third, and
   * `schema/solver-input.json` caps the array at three.
   */
  likelihoods?: Record<string, number[]> | null;
}

export interface PedigreeInput {
  /**
   * Schema version of the wire payload. Only 1 is legal (both schemas pin it)
   * and readers reject any other, but the value stays `number` because the
   * boundary is also handed stale-store payloads and `sanitiseInput` pins them
   * to 1 rather than trusting the caller.
   */
  schema_version: number;
  persons: Person[];
  config: SolverConfig;
  target_modes?: InheritanceMode[] | null;
  target_individual_id?: string | null;
  /** Which partner of the target to report offspring risk for. */
  target_partner_id?: string | null;
  /** Explicit partner links, for couples that share no child yet. */
  couples?: CouplePair[] | null;
  /**
   * Marker evidence: copies of the user-declared disease allele each person's
   * assay reports. Absent means the phenotype is the only evidence, which is
   * how every earlier payload is read by both engines.
   */
  /**
   * One record per declared marker, or absent when the phenotype is the only
   * evidence. Several markers are read as independent observations of the same
   * allele count, so they sharpen one genotype rather than modelling linkage.
   */
  marker_evidence?: MarkerEvidenceRecord[] | null;
}

export interface GenotypeProbability {
  genotype: string;
  label: string;
  prob: number;
  atRisk: boolean;
  carrier: boolean;
}

export interface ChildRisk {
  son: number;
  daughter: number;
  carrierSon: number;
  carrierDaughter: number;
}

/**
 * The genotype with the highest posterior, or null when none of them is worth
 * printing. The posterior list comes out of the solver in genotype-space order,
 * not sorted, so taking the first entry above a threshold would call a 0.1%
 * genotype "top" whenever it happened to come first.
 */
export function topGenotype(
  posteriors: GenotypeProbability[],
  floor = 0.001,
): GenotypeProbability | null {
  let best: GenotypeProbability | null = null;
  for (const entry of posteriors) {
    if (!(entry.prob > 0)) continue;
    if (best === null || entry.prob > best.prob) best = entry;
  }
  return best !== null && best.prob >= floor ? best : null;
}

/** Genotype posterior for one person under one inheritance model. */
export interface IndividualPosterior {
  id: string;
  label: string;
  posteriors: GenotypeProbability[];
  carrierRisk: number;
}

export interface ModeReport {
  mode: InheritanceMode;
  /**
   * The answer is partial because a cap or budget was hit. The verdict
   * (`status`) is derived from this and the feasibility flags by
   * `modeStatusOf`, so a report cannot say "Compatible" while it is
   * infeasible: there is one stored source of truth.
   */
  tooComplex: boolean;
  strictFeasible: boolean;
  currentFeasible: boolean;
  conflicts: string[];
  explanation: string;
  /**
   * Complete genotype assignments the solver counted.
   *
   * Both engines count through a floating-point factor table, so the value is
   * exact below 2^53 only. The Rust port carries it in a `u64` on the wire,
   * but that integer is a rounded double: above 2^53 its last digits are not
   * meaningful either. The explanation prints "> 9e15" at and above 2^53 in
   * both engines, and the reproducibility bundle omits the field there.
   */
  validAssignments: number;
  truncated: boolean;
  /** Why the answer is partial, when it is (a cap or a budget was hit). */
  truncationReason?: string;
  /** Natural log of P(phenotypes | model) under the current configuration. */
  logLikelihood: number;
  /** Genotype posterior for every person in the pedigree, under this model. */
  individuals: IndividualPosterior[];
  /**
   * The selected person's genotype posterior. Both engines write `null` when
   * there is no target (the Wasm report serialises the Rust Option that way,
   * and the reference engine now matches it), so the shape is the same.
   */
  target?: {
    id: string;
    posteriors: GenotypeProbability[];
    carrierRisk: number;
  } | null;
  couple?: {
    partnerId: string;
    childRisk: ChildRisk;
  } | null;
}

/** One mode's live summary: the verdict, the score and the focused person. */
export interface LeanModeSummary {
  mode: InheritanceMode;
  status: ModeStatus;
  logLikelihood: number;
  /** The focused person's carrier risk under this mode, or null without one. */
  carrierRisk: number | null;
}

/** The live-update projection of a solve: verdict, score and target risk. */
export interface LeanReport {
  /** The person the carrier risks belong to, when the request focused one. */
  targetId: string | null;
  modes: LeanModeSummary[];
}

/**
 * How much one person's phenotype favours each inheritance model, holding the
 * rest of the pedigree fixed.
 *
 * This is a leave-one-out comparison: `P(phenotype_i | everyone else, model)`
 * normalised across models. It is a different question from the pedigree-wide
 * `modelPosterior`, which asks how much the *whole* family favours a model.
 * Someone with no parent or child inside the pedigree carries no segregation
 * evidence, so `informative` is false and their weights are uniform across the
 * models the family has not ruled out.
 */
export interface TargetModelPosterior {
  id: string;
  label: string;
  informative: boolean;
  posterior: { mode: InheritanceMode; weight: number }[];
}

/**
 * One model's report as it crosses the Wasm boundary, before normalisation.
 *
 * JSON cannot carry `-Infinity`, so an impossible model's log-likelihood
 * arrives as `null`. The Rust report also still carries the flat `status`
 * instead of `tooComplex`; `normaliseReport` narrows the likelihood, derives
 * `tooComplex`, refuses a status the feasibility flags contradict, and drops
 * the wire status before any consumer sees it.
 */
export interface WireModeReport extends Omit<ModeReport, 'logLikelihood' | 'tooComplex'> {
  status: ModeStatus;
  logLikelihood: number | null;
}

/** The report as the Wasm module serialises it: every mode is still wire-shaped. */
export interface WireAnalysisReport extends Omit<AnalysisReport, 'modes'> {
  modes: WireModeReport[];
}

export interface AnalysisReport {
  /** Schema version of the report; only 1 is read (isUsableReport refuses others). */
  schemaVersion: 1;
  modes: ModeReport[];
  warnings: string[];
  individuals: { id: string; label: string }[];
  /**
   * Posterior probability of each inheritance model given the pedigree, with
   * equal model priors. `z` from the enumeration is P(phenotypes | model), so
   * normalising it across models yields the model posterior.
   */
  modelPosterior: { mode: InheritanceMode; weight: number }[];
  /** Each person's own evidence about the mode of inheritance. */
  targetModelPosterior: TargetModelPosterior[];
}

export const DEFAULT_CONFIG: SolverConfig = {
  penetrance: 1,
  phenocopy_rate: 0,
  de_novo_rate: 0,
  allele_freq_q: 0.01,
  founder_inbreeding: null,
};

export const MODES: {
  id: InheritanceMode;
  short: string;
  name: string;
  examples: string;
  rule: string;
}[] = [
  {
    id: 'AutosomalDominant',
    short: 'AD',
    name: 'Autosomal dominant',
    examples: 'Huntington disease · Marfan syndrome',
    rule: 'An affected person needs at least one affected parent, unless the allele arose de novo.',
  },
  {
    id: 'AutosomalRecessive',
    short: 'AR',
    name: 'Autosomal recessive',
    examples: 'Cystic fibrosis · sickle-cell anaemia',
    rule: 'An affected child inherits one disease allele from each parent; two affected parents have only affected children.',
  },
  {
    id: 'XLinkedDominant',
    short: 'XLD',
    name: 'X-linked dominant',
    examples: 'Hypophosphataemic rickets · fragile X',
    rule: 'An affected son needs an affected mother; an affected father passes the allele to every daughter and no son.',
  },
  {
    id: 'XLinkedRecessive',
    short: 'XLR',
    name: 'X-linked recessive',
    examples: 'Haemophilia A · Duchenne muscular dystrophy',
    rule: 'An affected daughter inherits a disease allele from her father, who would himself be affected; an affected son needs a carrier or affected mother.',
  },
  {
    id: 'YLinked',
    short: 'Y',
    name: 'Y-linked (holandric)',
    examples: 'Y-linked male infertility',
    rule: 'Only males are affected; an affected father passes the allele to every son.',
  },
  {
    id: 'Mitochondrial',
    short: 'MT',
    name: 'Mitochondrial (maternal)',
    examples: 'LHON · MELAS',
    rule: 'Mitochondrial disease is transmitted by the mother to all of her children; an affected father transmits none.',
  },
];

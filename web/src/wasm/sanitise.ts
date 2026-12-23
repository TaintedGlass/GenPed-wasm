/**
 * The pure transformations applied at the Wasm boundary.
 *
 * The Rust deserialiser is strict: one fractional generation or one rate
 * outside [0, 1] rejects the whole payload, which would retire the fast path
 * for the session over a single stale stored value. The reference engine
 * clamps and drops bad fields instead, so the boundary does the same before
 * the payload is serialised. Kept in its own module because both the main
 * thread (`engine.ts`) and the worker (`solver.worker.ts`) cross the same
 * boundary and must sanitise identically.
 */
import type {
  AnalysisReport,
  InheritanceMode,
  LeanModeSummary,
  LeanReport,
  ModeReport,
  PedigreeInput,
  Person,
  TwinZygosity,
  WireAnalysisReport,
} from "../types/genetics";
import { isDiseaseDosage, MODES } from "../types/genetics";
import { modeStatusOf } from "../utils/modeStatus";

const SEXES: ReadonlySet<unknown> = new Set(["Male", "Female", "Unknown"]);
const KNOWN_MODES: ReadonlySet<unknown> = new Set(MODES.map((mode) => mode.id));
// The ModeStatus union: a status becomes a label and a summary line.
const KNOWN_STATUSES: ReadonlySet<unknown> = new Set([
  "Compatible",
  "RuledOut",
  "PossibleWithIncompletePenetranceOrDeNovo",
  "TooComplex",
]);

/**
 * Keep a likelihood table's usable entries at their own indices.
 *
 * The table is indexed by copies of the disease allele, so a value may never
 * move to another index. Both engines keep only finite non-negative numbers and
 * read a missing index as no observation; JSON has no holes, so an unusable
 * index is sent as -1, which both engines reject as an observation, and
 * trailing ones are trimmed. Without this a `null`/NaN entry stringified to
 * `null`, the strict Rust deserialiser rejected the whole payload, and the
 * Wasm path was retired for the session.
 *
 * A declared table whose every entry is unusable still crosses as one -1:
 * dropping it would make the Rust side fall back to that person's dosage,
 * while the reference engine treats the declared table as no observation.
 */
function sanitiseLikelihoods(values: unknown): number[] {
  if (!Array.isArray(values)) return [];
  const kept: number[] = [];
  const length = Math.min(values.length, 3);
  for (let index = 0; index < length; index += 1) {
    const value: unknown = values[index];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0)
      kept[index] = value;
  }
  const encoded = Array.from({ length }, (_, index) => kept[index] ?? -1);
  let end = encoded.length;
  while (end > 0 && encoded[end - 1] === -1) end -= 1;
  return encoded.slice(0, Math.max(end, encoded.length > 0 ? 1 : 0));
}

/**
 * The payload the Rust module deserialises.
 *
 * The app model nests the twin link (`twin`), while the Rust wire structs
 * still read the flat `twin_id`/`twin_zygosity` pair. This projection is the
 * one place that translates between them, so no app code has to know the old
 * spelling. When the Rust model learns `twin`, only this type changes.
 */
export type SolverPerson = Omit<Person, "twin"> & {
  twin_id?: string | null;
  twin_zygosity?: TwinZygosity | null;
};

export type SolverInput = Omit<PedigreeInput, "persons"> & { persons: SolverPerson[] };

/**
 * Make the payload the strict Rust deserialiser accepts.
 *
 * Rates are clamped to [0, 1]; a generation that is not an integer becomes
 * null (the field is optional); a dosage that is not 0, 1 or 2 is dropped, as
 * is an error rate that is not a finite number. Likelihood tables keep their
 * indices but only their usable values. Ids are coerced to text (the solver
 * drops calls for people who are not in the pedigree itself), `persons` and
 * `marker_evidence` are treated as lists, and `schema_version` is pinned to 1,
 * the only version the Rust deserialiser knows.
 *
 * The strict Rust enums are guarded the same way: an unrecognised `sex`
 * becomes 'Unknown' (the reference engine reads anything but Male/Female as
 * unknown, and Rust's `Default` agrees), unknown `target_modes` members are
 * dropped, and a non-absent `affected` is coerced by truthiness — exactly
 * how the reference engine reads it (`null` stays "not recorded").
 *
 * Every object is rebuilt field by field: the Rust wire structs deny unknown
 * fields, so an extra runtime-only key on a stored payload must be dropped
 * here rather than reject the whole input.
 */
export function sanitiseInput(input: PedigreeInput): SolverInput {
  const rate = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value)
      ? Math.min(1, Math.max(0, value))
      : fallback;
  // A string field the React side reads as text: a number or an object that a
  // stale store wrote becomes its string form, and absent/null stays null.
  const text = (value: unknown): string | null =>
    typeof value === "string"
      ? value
      : value === undefined || value === null
        ? null
        : String(value);
  const id = (value: unknown): string => text(value) ?? "";
  // An optional id keeps its absence: undefined is "not sent", null is "none".
  const optionalId = (value: unknown): string | null | undefined =>
    value === undefined ? undefined : text(value);
  // The boundary modules index `persons` and `marker_evidence` directly. A
  // non-array (a stale store or a hand-built payload) used to throw before
  // the engine fallback could run; an empty list is the safe reading. Entries
  // that are not objects are dropped one by one: one null person must not
  // retire the Wasm path for the session.
  const persons = (Array.isArray(input.persons) ? input.persons : []).filter(
    (person) =>
      person !== null && typeof person === "object" && !Array.isArray(person),
  );
  // One null record must not reject the whole payload either.
  const evidenceRecords = Array.isArray(input.marker_evidence)
    ? input.marker_evidence.filter(
        (record) =>
          record !== null &&
          typeof record === "object" &&
          !Array.isArray(record),
      )
    : input.marker_evidence;
  // Every field is rebuilt by name. The Rust wire structs deny unknown
  // fields, so spreading the stored object (or a person, or a marker record)
  // would let one runtime-only extra key reject the whole payload - the exact
  // failure this module exists to prevent.
  return {
    // Pinned: the Rust deserialiser only knows version 1, and a stored chart
    // carrying another number would reject the whole payload.
    schema_version: 1,
    persons: persons.map((person) => {
      // The app model nests the twin link, but the Rust wire structs still
      // read the flat pair. A stored payload may carry the old spelling, so
      // both are read here: a link with an id but no zygosity keeps the id
      // (the Rust validator warns about it), and a zygosity with no id is
      // dropped because it names no pair.
      const stored = person as Person & {
        twin_id?: unknown;
        twin_zygosity?: unknown;
      };
      // A nested empty id is no link, so the flat field may still name one,
      // matching the pedigree-file reader.
      const twinId = text(stored.twin?.id) || text(stored.twin_id) || null;
      const zygosity = stored.twin?.zygosity ?? stored.twin_zygosity;
      return {
        id: id(person.id),
        label: id(person.label),
        // The Rust Sex enum rejects any other spelling ("male", "M") and with
        // it the whole payload. Anything unrecognised reads as Unknown,
        // mirroring the reference engine and Rust's Default.
        sex: SEXES.has(person.sex) ? person.sex : "Unknown",
        // `affected: null` is "not recorded" and stays null; the reference
        // engine treats null as no evidence and reads every other value by
        // truthiness, so a non-boolean is coerced the same way. Rust's
        // `Option<bool>` rejects anything else outright.
        affected:
          person.affected === null
            ? null
            : typeof person.affected === "boolean"
              ? person.affected
              : Boolean(person.affected),
        obligate_carrier:
          typeof person.obligate_carrier === "boolean"
            ? person.obligate_carrier
            : Boolean(person.obligate_carrier),
        deceased:
          typeof person.deceased === "boolean"
            ? person.deceased
            : Boolean(person.deceased),
        mother_id: text(person.mother_id),
        father_id: text(person.father_id),
        generation:
          typeof person.generation === "number" &&
          Number.isInteger(person.generation)
            ? person.generation
            : null,
        // The Rust enum only knows the two zygosities: anything else is no
        // twin link.
        twin_id: twinId,
        twin_zygosity:
          twinId !== null && (zygosity === "MZ" || zygosity === "DZ")
            ? zygosity
            : null,
      };
    }),
    config: {
      penetrance: rate(input.config?.penetrance, 1),
      phenocopy_rate: rate(input.config?.phenocopy_rate, 0),
      de_novo_rate: rate(input.config?.de_novo_rate, 0),
      allele_freq_q: rate(input.config?.allele_freq_q, 0.01),
      // Off stays null (the Rust field is Option); a number is clamped.
      founder_inbreeding:
        typeof input.config?.founder_inbreeding === "number" &&
        Number.isFinite(input.config.founder_inbreeding)
          ? rate(input.config.founder_inbreeding, 0)
          : null,
    },
    // Unknown mode members reject the payload in Rust. Drop them; when none
    // survive the list is empty, which both engines read as all six modes.
    target_modes: Array.isArray(input.target_modes)
      ? (input.target_modes.filter((mode) =>
          KNOWN_MODES.has(mode),
        ) as InheritanceMode[])
      : input.target_modes === null
        ? null
        : undefined,
    target_individual_id: optionalId(input.target_individual_id),
    target_partner_id: optionalId(input.target_partner_id),
    // Couples are [string, string] pairs to Rust. A stale or hand-built
    // payload can hold anything here; keep the well-shaped pairs and drop the
    // rest instead of rejecting the whole payload.
    couples: Array.isArray(input.couples)
      ? input.couples
          .filter((pair) => Array.isArray(pair) && pair.length === 2)
          .map(([a, b]) => [id(a), id(b)] as [string, string])
      : input.couples === null
        ? null
        : undefined,
    // A non-array marker_evidence used to make `.map` throw before the engine
    // fallback could run; absent or null keeps its meaning, anything else is
    // dropped as the strict deserialiser would refuse it.
    marker_evidence: Array.isArray(evidenceRecords)
      ? evidenceRecords.map((record) => ({
          marker_id: text(record.marker_id),
          observed_dosages: Object.fromEntries(
            Object.entries(record.observed_dosages ?? {}).filter(
              ([, dosage]) => isDiseaseDosage(dosage),
            ),
          ),
          error_rate:
            record.error_rate === null ||
            record.error_rate === undefined ||
            (typeof record.error_rate === "number" &&
              Number.isFinite(record.error_rate))
              ? (record.error_rate ?? null)
              : null,
          // The Rust field is an optional map, so anything that is not one
          // must cross as null: a falsy non-null value (0, false, "") would be
          // rejected by serde and retire the whole Wasm path.
          error_rates:
            record.error_rates && typeof record.error_rates === "object"
              ? Object.fromEntries(
                  Object.entries(record.error_rates).filter(
                    ([, value]) =>
                      typeof value === "number" && Number.isFinite(value),
                  ),
                )
              : null,
          likelihoods: record.likelihoods
            ? Object.fromEntries(
                Object.entries(record.likelihoods)
                  .map(
                    ([key, values]) =>
                      [key, sanitiseLikelihoods(values)] as const,
                  )
                  .filter(([, values]) => values.length > 0),
              )
            : record.likelihoods,
        }))
      : evidenceRecords === null
        ? null
        : undefined,
  };
}

/**
 * A report the UI can render.
 *
 * The report crosses a boundary, so its shape is checked before it reaches
 * the components. A stale module or a renamed field must degrade to the
 * reference engine, never to a blank page: every field the UI reads without a
 * guard is checked here, not just the arrays at the top level.
 */
export function isUsableReport(report: unknown): report is WireAnalysisReport {
  if (!report || typeof report !== "object") return false;
  const candidate = report as Partial<WireAnalysisReport>;
  // Only version 1 is known: a future version may rename the fields the
  // checks below read, so it must fall back rather than pass by accident.
  if (candidate.schemaVersion !== 1) return false;
  if (!Array.isArray(candidate.modes) || candidate.modes.length === 0)
    return false;
  // The App renders each warning and conflict as a React child; an object
  // element would throw into the ErrorBoundary instead of showing a notice.
  if (!Array.isArray(candidate.warnings)) return false;
  if (!candidate.warnings.every((warning) => typeof warning === "string"))
    return false;
  if (!Array.isArray(candidate.individuals)) return false;
  if (!Array.isArray(candidate.modelPosterior)) return false;
  if (!Array.isArray(candidate.targetModelPosterior)) return false;
  if (
    !candidate.individuals.every(
      (person) =>
        person &&
        typeof person.id === "string" &&
        typeof person.label === "string",
    )
  ) {
    return false;
  }
  // A weight becomes "37%" prose. A NaN or Infinity would print as such, and a
  // structured-cloned worker reply really can carry either, so both posterior
  // lists are refused unless every weight is finite.
  if (
    !candidate.modelPosterior.every(
      (entry) =>
        entry &&
        typeof entry.mode === "string" &&
        typeof entry.weight === "number" &&
        Number.isFinite(entry.weight),
    )
  ) {
    return false;
  }
  if (
    !candidate.targetModelPosterior.every(
      (entry) =>
        entry &&
        typeof entry.id === "string" &&
        typeof entry.label === "string" &&
        Array.isArray(entry.posterior) &&
        entry.posterior.every(
          (weight) =>
            weight &&
            typeof weight.mode === "string" &&
            typeof weight.weight === "number" &&
            Number.isFinite(weight.weight),
        ),
    )
  ) {
    return false;
  }
  return candidate.modes.every(
    (mode) =>
      mode &&
      // The Inspector looks both up in a map and dereferences the result, so
      // an unknown mode or status from a stale module would crash the render.
      KNOWN_MODES.has(mode.mode) &&
      KNOWN_STATUSES.has(mode.status) &&
      // JSON writes an impossible model's -Infinity as null; any other
      // non-number is refused by normaliseReport, but the predicate must not
      // claim the wire shape for it.
      (mode.logLikelihood === null || typeof mode.logLikelihood === "number") &&
      // The verdict is checked against these, so they must be real booleans.
      typeof mode.strictFeasible === "boolean" &&
      typeof mode.currentFeasible === "boolean" &&
      Array.isArray(mode.conflicts) &&
      mode.conflicts.every((conflict) => typeof conflict === "string") &&
      Array.isArray(mode.individuals) &&
      mode.individuals.every(
        (person) =>
          person &&
          typeof person.id === "string" &&
          Array.isArray(person.posteriors) &&
          typeof person.carrierRisk === "number",
      ) &&
      typeof mode.explanation === "string" &&
      (mode.target == null ||
        (typeof mode.target.id === "string" &&
          Array.isArray(mode.target.posteriors))) &&
      (mode.couple == null ||
        (typeof mode.couple.partnerId === "string" &&
          Boolean(mode.couple.childRisk))),
  );
}

/**
 * Check and normalise a report crossing the boundary.
 *
 * JSON cannot carry `-Infinity`: an impossible model's log-likelihood arrives
 * as `null`. Turn it back before the UI does arithmetic on it. Any other
 * non-finite value means the report is not trustworthy, so reject it and let
 * the reference engine answer instead. A worker reply is structured-cloned,
 * not parsed, so it really can carry NaN or +Infinity here.
 *
 * Returns a new report with every log-likelihood narrowed to a number, or null
 * when it must not be used. The wire report is left untouched.
 */
export function normaliseReport(report: WireAnalysisReport): AnalysisReport | null {
  /** A number the UI can print and compare: NaN and Infinity are not. */
  const finite = (value: unknown): boolean =>
    typeof value === "number" && Number.isFinite(value);
  const posteriorsFinite = (
    posteriors: { prob: number }[] | undefined,
  ): boolean =>
    Array.isArray(posteriors) &&
    posteriors.every((entry) => finite(entry?.prob));

  const modes: ModeReport[] = [];
  for (const mode of report.modes) {
    let logLikelihood: number;
    if (mode.logLikelihood === null) {
      logLikelihood = Number.NEGATIVE_INFINITY;
    } else if (
      typeof mode.logLikelihood !== "number" ||
      Number.isNaN(mode.logLikelihood) ||
      mode.logLikelihood === Number.POSITIVE_INFINITY
    ) {
      // The TypeScript worker emits -Infinity directly for a ruled-out model;
      // that is a legitimate value. NaN and +Infinity are not.
      return null;
    } else {
      logLikelihood = mode.logLikelihood;
    }
    // The verdict crosses the wire as a stored status, but the app model keeps
    // the facts and derives it. Refuse a status the feasibility flags
    // contradict rather than painting "Compatible" over an infeasible model.
    const tooComplex = mode.status === "TooComplex";
    if (
      mode.status !==
      modeStatusOf({
        tooComplex,
        strictFeasible: mode.strictFeasible,
        currentFeasible: mode.currentFeasible,
      })
    ) {
      return null;
    }
    // A carrier risk or genotype probability becomes prose ("37%") and is
    // summed into the posterior total. A NaN would print as "NaN%" and make
    // every comparison against it false, so the report is refused here and the
    // reference engine answers instead.
    for (const individual of mode.individuals ?? []) {
      if (
        !finite(individual.carrierRisk) ||
        !posteriorsFinite(individual.posteriors)
      ) {
        return null;
      }
    }
    if (mode.target) {
      if (
        !finite(mode.target.carrierRisk) ||
        !posteriorsFinite(mode.target.posteriors)
      ) {
        return null;
      }
    }
    if (mode.couple?.childRisk) {
      const risk = mode.couple.childRisk;
      if (
        !finite(risk.son) ||
        !finite(risk.daughter) ||
        !finite(risk.carrierSon) ||
        !finite(risk.carrierDaughter)
      ) {
        return null;
      }
    }
    // Drop the wire-only status: the model stores the facts instead.
    const { status, ...rest } = mode;
    modes.push({ ...rest, tooComplex: status === "TooComplex", logLikelihood });

  }
  return { ...report, modes };
}

/**
 * Check and normalise a lean summary crossing the boundary.
 *
 * The same contract as `normaliseReport`: JSON writes an impossible model's
 * -Infinity as `null`, so turn it back; any other non-finite likelihood or
 * carrier risk, an unknown mode or status, or a malformed target id refuses
 * the summary and lets the reference engine answer instead.
 */
export function normaliseLeanReport(
  report: unknown,
  fallbackTargetId: string | null = null,
): LeanReport | null {
  if (!report || typeof report !== "object") return null;
  const candidate = report as Record<string, unknown>;
  const targetId =
    candidate.targetId === undefined ? fallbackTargetId : candidate.targetId;
  if (targetId !== null && typeof targetId !== "string") return null;
  if (!Array.isArray(candidate.modes)) return null;
  const modes: LeanModeSummary[] = [];
  for (const entry of candidate.modes) {
    if (!entry || typeof entry !== "object") return null;
    const mode = entry as Record<string, unknown>;
    if (!KNOWN_MODES.has(mode.mode)) return null;
    if (!KNOWN_STATUSES.has(mode.status)) return null;
    let logLikelihood: number;
    if (mode.logLikelihood === null) {
      logLikelihood = Number.NEGATIVE_INFINITY;
    } else if (
      typeof mode.logLikelihood !== "number" ||
      Number.isNaN(mode.logLikelihood) ||
      mode.logLikelihood === Number.POSITIVE_INFINITY
    ) {
      return null;
    } else {
      logLikelihood = mode.logLikelihood;
    }
    const carrierRisk = mode.carrierRisk;
    if (
      carrierRisk !== null &&
      (typeof carrierRisk !== "number" || !Number.isFinite(carrierRisk))
    ) {
      return null;
    }
    modes.push({
      mode: mode.mode as InheritanceMode,
      status: mode.status as LeanModeSummary["status"],
      logLikelihood,
      carrierRisk: carrierRisk as number | null,
    });
  }
  return { targetId, modes };
}

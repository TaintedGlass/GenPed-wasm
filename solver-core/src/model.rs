//! The JSON contract shared with the TypeScript reference engine.
//!
//! Field names and semantics match `web/src/types/genetics.ts` exactly, so a
//! payload written by the web app is read by this crate without translation,
//! and a report produced here is consumed by the UI unchanged.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Sex {
    Male,
    Female,
    Unknown,
}

/// MZ twins share one genotype; DZ twins are ordinary full siblings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TwinZygosity {
    MZ,
    DZ,
}

impl Default for Sex {
    /// A missing sex is read as unknown, which the engine marginalises over
    /// rather than guessing.
    fn default() -> Self {
        Sex::Unknown
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum InheritanceMode {
    AutosomalDominant,
    AutosomalRecessive,
    XLinkedDominant,
    XLinkedRecessive,
    YLinked,
    Mitochondrial,
}

impl InheritanceMode {
    pub const ALL: [InheritanceMode; 6] = [
        InheritanceMode::AutosomalDominant,
        InheritanceMode::AutosomalRecessive,
        InheritanceMode::XLinkedDominant,
        InheritanceMode::XLinkedRecessive,
        InheritanceMode::YLinked,
        InheritanceMode::Mitochondrial,
    ];

    pub fn id(&self) -> &'static str {
        match self {
            InheritanceMode::AutosomalDominant => "AutosomalDominant",
            InheritanceMode::AutosomalRecessive => "AutosomalRecessive",
            InheritanceMode::XLinkedDominant => "XLinkedDominant",
            InheritanceMode::XLinkedRecessive => "XLinkedRecessive",
            InheritanceMode::YLinked => "YLinked",
            InheritanceMode::Mitochondrial => "Mitochondrial",
        }
    }

    /// The rule sentence the TypeScript engine shows under the mode.
    pub fn rule(&self) -> &'static str {
        match self {
            InheritanceMode::AutosomalDominant => {
                "An affected person needs at least one affected parent, unless the allele arose de novo."
            }
            InheritanceMode::AutosomalRecessive => {
                "An affected child inherits one disease allele from each parent; two affected parents have only affected children."
            }
            InheritanceMode::XLinkedDominant => {
                "An affected son needs an affected mother; an affected father passes the allele to every daughter and no son."
            }
            InheritanceMode::XLinkedRecessive => {
                "An affected daughter inherits a disease allele from her father, who would himself be affected; an affected son needs a carrier or affected mother."
            }
            InheritanceMode::YLinked => {
                "Only males are affected; an affected father passes the allele to every son."
            }
            InheritanceMode::Mitochondrial => {
                "Mitochondrial disease is transmitted by the mother to all of her children; an affected father transmits none."
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ModeStatus {
    Compatible,
    RuledOut,
    PossibleWithIncompletePenetranceOrDeNovo,
    /// The exact answer would need a factor table above the memory cap.
    TooComplex,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Person {
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub sex: Sex,
    /// `None` means the phenotype was never recorded. That is not the same as
    /// unaffected: the inference treats it as carrying no evidence.
    #[serde(default)]
    pub affected: Option<bool>,
    #[serde(default)]
    pub obligate_carrier: bool,
    /// Carried, not solved: read from the wire and written back, but the
    /// solver never reads it (a deceased founder's prior is the same as a
    /// living one's). Kept so the field survives a round trip; if a future
    /// feature gives it meaning, implement it in the solver and the web
    /// engine together rather than one side only.
    #[serde(default)]
    pub deceased: bool,
    #[serde(default)]
    pub mother_id: Option<String>,
    #[serde(default)]
    pub father_id: Option<String>,
    /// Carried, not solved: read from the wire and written back, but layout
    /// and generation numbering are the web app's business; the solver infers
    /// ancestry from the parent links alone. Same warning as `deceased`: a
    /// future feature must implement both engines, not one side only.
    #[serde(default, deserialize_with = "deserialize_generation")]
    pub generation: Option<i64>,
    /// The co-twin's id, recorded on both twins. `None` means no twin.
    #[serde(default)]
    pub twin_id: Option<String>,
    /// How the twin pair shares a genotype; `None` when not a twin.
    #[serde(default)]
    pub twin_zygosity: Option<TwinZygosity>,
}

impl Person {
    pub fn is_affected(&self) -> bool {
        self.affected == Some(true)
    }

    pub fn is_unaffected(&self) -> bool {
        self.affected == Some(false)
    }

    /// Wording used in explanations and conflict blames.
    pub fn phenotype_label(&self) -> &'static str {
        match self.affected {
            Some(true) => "affected",
            Some(false) => "unaffected",
            None => "not recorded",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SolverConfig {
    #[serde(
        default = "default_penetrance",
        deserialize_with = "deserialize_penetrance"
    )]
    pub penetrance: f64,
    #[serde(default, deserialize_with = "deserialize_optional_f64")]
    pub phenocopy_rate: f64,
    #[serde(default, deserialize_with = "deserialize_optional_f64")]
    pub de_novo_rate: f64,
    #[serde(
        default = "default_allele_freq_q",
        deserialize_with = "deserialize_allele_freq_q"
    )]
    pub allele_freq_q: f64,
    /// Optional inbreeding coefficient of the founders themselves, clamped to
    /// `[0, 1]`. `None` means off: founders are unrelated (F = 0), which is how
    /// every payload written before this setting existed is read.
    ///
    /// This is distinct from the shared-ancestry F displayed for the drawn
    /// pedigree: the solver already integrates that through loops in the graph.
    #[serde(default, deserialize_with = "deserialize_founder_inbreeding")]
    pub founder_inbreeding: Option<f64>,
}

impl Default for SolverConfig {
    fn default() -> Self {
        Self {
            penetrance: 1.0,
            phenocopy_rate: 0.0,
            de_novo_rate: 0.0,
            allele_freq_q: 0.01,
            founder_inbreeding: None,
        }
    }
}

impl SolverConfig {
    /// The strict Mendelian reading: full penetrance, no phenocopies, no de
    /// novo mutation, the same allele frequency and founder inbreeding.
    ///
    /// F is a population assumption like q, not a penetrance relaxation, so it
    /// is deliberately kept here.
    pub fn strict(&self) -> Self {
        Self {
            penetrance: 1.0,
            phenocopy_rate: 0.0,
            de_novo_rate: 0.0,
            allele_freq_q: self.allele_freq_q,
            founder_inbreeding: self.founder_inbreeding,
        }
    }

    pub fn is_strict(&self) -> bool {
        self.penetrance == 1.0 && self.phenocopy_rate == 0.0 && self.de_novo_rate == 0.0
    }

    /// Every rate is a probability, so anything outside `[0, 1]` is clamped.
    pub fn clamped(&self) -> Self {
        let c = |v: f64, fallback: f64| {
            if v.is_finite() {
                v.clamp(0.0, 1.0)
            } else {
                fallback
            }
        };
        Self {
            penetrance: c(self.penetrance, 1.0),
            phenocopy_rate: c(self.phenocopy_rate, 0.0),
            de_novo_rate: c(self.de_novo_rate, 0.0),
            allele_freq_q: c(self.allele_freq_q, 0.01),
            // Off is the fallback for a non-finite value, matching the field
            // default: an old payload reads as unrelated founders.
            founder_inbreeding: self
                .founder_inbreeding
                .filter(|f| f.is_finite())
                .map(|f| f.clamp(0.0, 1.0)),
        }
    }
}

/// The wire type permits `null` for "no rate given"; read it as zero here so
/// one record cannot reject the whole payload.
fn deserialize_optional_f64<'de, D>(deserializer: D) -> Result<f64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<f64>::deserialize(deserializer)?.unwrap_or(0.0))
}

/// Penetrance is the one rate whose "not given" value is one, not zero: a null
/// must not silently mean that nobody expresses the disease. This matches the
/// field default and the TypeScript engine's `clampConfig`.
fn deserialize_penetrance<'de, D>(deserializer: D) -> Result<f64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<f64>::deserialize(deserializer)?.unwrap_or(1.0))
}

/// The allele frequency's "not given" value is its default, 0.01, not zero: a
/// null must not mean the disease allele does not exist. Matches the field
/// default and `clampConfig` in the TypeScript engine.
fn deserialize_allele_freq_q<'de, D>(deserializer: D) -> Result<f64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<f64>::deserialize(deserializer)?.unwrap_or(0.01))
}

/// The founder inbreeding coefficient is optional: a missing or `null` field
/// means off (F = 0), so every payload written before the setting existed is
/// read unchanged. A value that is not a number is treated the same way rather
/// than rejecting the whole payload, matching the TypeScript engine's
/// `clampFounderInbreeding`.
fn deserialize_founder_inbreeding<'de, D>(deserializer: D) -> Result<Option<f64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<serde_json::Value>::deserialize(deserializer)?.and_then(|value| value.as_f64()))
}

/// Read a JSON number as an integer when it is integral.
///
/// JSON does not distinguish `2` from `2.0`, and a Python exporter writes the
/// latter; the TypeScript engine's `Number.isInteger` accepts both. Integral
/// finite floats that fit `i64` are accepted here too.
fn json_integer(value: &serde_json::Value) -> Option<i64> {
    if let Some(integer) = value.as_i64() {
        return Some(integer);
    }
    let number = value.as_f64()?;
    if !number.is_finite()
        || number.fract() != 0.0
        || number < i64::MIN as f64
        || number >= 9223372036854775808.0
    {
        return None;
    }
    Some(number as i64)
}

/// Dosages outside `0..=2` (or not integers at all) are dropped entry by
/// entry, exactly as the reference engine's `evidenceFromInput` does, rather
/// than making the entire payload unreadable.
fn deserialize_dosages<'de, D>(
    deserializer: D,
) -> Result<std::collections::HashMap<String, u8>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = std::collections::HashMap::<String, serde_json::Value>::deserialize(deserializer)?;
    Ok(raw
        .into_iter()
        .filter_map(|(id, value)| {
            let copies = json_integer(&value)?;
            if (0..=2).contains(&copies) {
                Some((id, copies as u8))
            } else {
                None
            }
        })
        .collect())
}

/// Likelihood tables are read entry by entry, matching `evidenceFromInput` in
/// the TypeScript engine: non-array tables and empty tables are skipped, a
/// table is capped at three entries, and an unusable entry stays at its own
/// index as `-1` (no observation) instead of shifting later indices or
/// rejecting the whole payload. Keeping the table present also blocks falling
/// back to the person's dosage.
fn deserialize_likelihoods<'de, D>(
    deserializer: D,
) -> Result<Option<std::collections::HashMap<String, Vec<f64>>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    let Some(object) = raw.as_ref().and_then(|value| value.as_object()) else {
        return Ok(None);
    };
    let mut tables = std::collections::HashMap::new();
    for (id, values) in object {
        let Some(values) = values.as_array() else {
            continue;
        };
        let length = values.len().min(3);
        if length == 0 {
            continue;
        }
        let kept: Vec<f64> = values[..length]
            .iter()
            .map(|value| {
                value
                    .as_f64()
                    .filter(|number| number.is_finite() && *number >= 0.0)
                    .unwrap_or(-1.0)
            })
            .collect();
        tables.insert(id.clone(), kept);
    }
    Ok(if tables.is_empty() {
        None
    } else {
        Some(tables)
    })
}

/// Per-person rates that cannot be read as numbers are dropped entry by entry;
/// a null or string rate falls back to the batch rate instead of rejecting
/// the whole payload.
fn deserialize_error_rates<'de, D>(
    deserializer: D,
) -> Result<Option<std::collections::HashMap<String, f64>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw =
        Option::<std::collections::HashMap<String, serde_json::Value>>::deserialize(deserializer)?;
    let Some(raw) = raw else { return Ok(None) };
    let rates: std::collections::HashMap<String, f64> = raw
        .into_iter()
        .filter_map(|(id, value)| {
            value
                .as_f64()
                .filter(|rate| rate.is_finite())
                .map(|rate| (id, rate))
        })
        .collect();
    Ok(if rates.is_empty() { None } else { Some(rates) })
}

/// A fractional, negative or non-numeric generation is not a generation; the
/// schema declares `minimum: 0`, so read it as absent, matching the bridge
/// sanitiser, instead of rejecting the payload or carrying a value no
/// consumer should trust.
fn deserialize_generation<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<serde_json::Value>::deserialize(deserializer)?
        .as_ref()
        .and_then(json_integer)
        .filter(|generation| *generation >= 0))
}

/// A schema version written as `1.0` is still version 1.
///
/// JSON does not distinguish the two, the JSON Schema calls 1.0 an integer, and
/// the TypeScript reader accepts it, so a Python exporter must not be rejected.
fn deserialize_schema_version<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    json_integer(&value)
        .ok_or_else(|| serde::de::Error::custom("schema_version must be an integer"))
}

/// Couple pairs are read one by one: a pair that is not two strings is dropped
/// instead of rejecting the whole payload, exactly as the TypeScript engine
/// filters them.
fn deserialize_couples<'de, D>(deserializer: D) -> Result<Option<Vec<Vec<String>>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<Vec<serde_json::Value>>::deserialize(deserializer)?;
    let Some(raw) = raw else { return Ok(None) };
    let pairs = raw
        .into_iter()
        .filter_map(|pair| {
            let items = pair.as_array()?;
            if items.len() != 2 {
                return None;
            }
            let a = items[0].as_str()?;
            let b = items[1].as_str()?;
            Some(vec![a.to_string(), b.to_string()])
        })
        .collect();
    Ok(Some(pairs))
}

fn default_penetrance() -> f64 {
    1.0
}

fn default_allele_freq_q() -> f64 {
    0.01
}

/// One declared marker's calls, as the solver reads them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct MarkerEvidence {
    /// For the report and the export; the maths never looks at it.
    #[serde(default)]
    pub marker_id: Option<String>,
    /// Person id -> copies of the declared disease allele (0, 1 or 2).
    #[serde(default, deserialize_with = "deserialize_dosages")]
    pub observed_dosages: std::collections::HashMap<String, u8>,
    /// Error rate for this marker's calls, clamped to `[0, 0.5]`: anything
    /// worse than a coin flip is not a likelihood.
    #[serde(default, deserialize_with = "deserialize_optional_f64")]
    pub error_rate: f64,
    /// Optional per-person override, used when the caller weighs each call by
    /// the quality it was reported with instead of one rate for the batch. A
    /// person missing from this map keeps `error_rate`.
    #[serde(default, deserialize_with = "deserialize_error_rates")]
    pub error_rates: Option<std::collections::HashMap<String, f64>>,
    /// Optional direct per-person likelihood table, indexed by copies of the
    /// disease allele (0, 1, 2). A person with an entry is scored from this
    /// table instead of `observed_dosages`; everyone else keeps the dosage
    /// path. Indices are meaningful, so a missing index or a value that is not
    /// finite and non-negative is no observation rather than another
    /// genotype's likelihood.
    #[serde(default, deserialize_with = "deserialize_likelihoods")]
    pub likelihoods: Option<std::collections::HashMap<String, Vec<f64>>>,
}

/// The solver's wire payload.
///
/// Unknown fields are refused (`deny_unknown_fields`): a misspelled field
/// would otherwise be ignored and the evidence it carried silently lost.
/// Absent fields that document a default (`#[serde(default)]`) stay lenient -
/// an old payload that never sent them still reads.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PedigreeInput {
    #[serde(deserialize_with = "deserialize_schema_version")]
    pub schema_version: i64,
    pub persons: Vec<Person>,
    pub config: SolverConfig,
    #[serde(default)]
    pub target_modes: Option<Vec<InheritanceMode>>,
    #[serde(default)]
    pub target_individual_id: Option<String>,
    #[serde(default)]
    pub target_partner_id: Option<String>,
    /// Marker evidence: one record per declared marker, each holding the copies
    /// of the disease allele every person's assay reports and the error rate of
    /// those calls.
    ///
    /// Absent or empty means the phenotype is the only evidence the model sees.
    /// Several markers are read as independent observations of the same latent
    /// allele count, so they sharpen one genotype rather than modelling linkage:
    /// two markers in perfect linkage disequilibrium are redundant, not a second
    /// kind of evidence, and the interface says so.
    ///
    /// This replaces the older `observed_dosages` / `evidence_error_rate` pair
    /// rather than aliasing it: the two shapes mean different things, and a
    /// silently ignored field would drop evidence instead of failing loudly.
    #[serde(default)]
    pub marker_evidence: Option<Vec<MarkerEvidence>>,
    /// Explicit partner links, for couples that share no child yet.
    ///
    /// The pairs are read leniently: a malformed pair is skipped rather than
    /// failing the whole payload, which is what the TypeScript engine does.
    #[serde(default, deserialize_with = "deserialize_couples")]
    pub couples: Option<Vec<Vec<String>>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenotypeProbability {
    pub genotype: String,
    pub label: String,
    pub prob: f64,
    pub at_risk: bool,
    pub carrier: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildRisk {
    pub son: f64,
    pub daughter: f64,
    pub carrier_son: f64,
    pub carrier_daughter: f64,
}

impl Default for ChildRisk {
    fn default() -> Self {
        Self {
            son: 0.0,
            daughter: 0.0,
            carrier_son: 0.0,
            carrier_daughter: 0.0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndividualPosterior {
    pub id: String,
    pub label: String,
    pub posteriors: Vec<GenotypeProbability>,
    pub carrier_risk: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetReport {
    pub id: String,
    pub posteriors: Vec<GenotypeProbability>,
    pub carrier_risk: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoupleReport {
    pub partner_id: String,
    pub child_risk: ChildRisk,
}

/// A likelihood that may be absent.
///
/// A model with no possible assignment has a likelihood of zero, and the log
/// of zero is `-Infinity`, which JSON cannot carry. The report writes `null`
/// for it, and this reads `null` back as `-Infinity`.
fn null_as_neg_infinity<'de, D>(deserializer: D) -> Result<f64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<f64>::deserialize(deserializer)?.unwrap_or(f64::NEG_INFINITY))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeReport {
    pub mode: InheritanceMode,
    pub status: ModeStatus,
    pub strict_feasible: bool,
    pub current_feasible: bool,
    pub conflicts: Vec<String>,
    pub explanation: String,
    /// Complete genotype assignments the solver counted.
    ///
    /// The count is an `f64` from the elimination, rounded into a `u64` here:
    /// exact below 2^53 only. Above it the double has already lost the low
    /// digits, so the integer is a rounded value, not an exact count. The
    /// explanation prints "> 9e15" past the limit in both engines, and the
    /// reproducibility bundle omits the field there instead of publishing
    /// digits neither engine knows.
    pub valid_assignments: u64,
    pub truncated: bool,
    /// Why the answer is partial, when it is (a cap or a budget was hit).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncation_reason: Option<String>,
    /// Natural log of P(phenotypes | model) under the current configuration.
    #[serde(deserialize_with = "null_as_neg_infinity")]
    pub log_likelihood: f64,
    pub individuals: Vec<IndividualPosterior>,
    pub target: Option<TargetReport>,
    pub couple: Option<CoupleReport>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeanModeSummary {
    pub mode: InheritanceMode,
    pub status: ModeStatus,
    #[serde(deserialize_with = "null_as_neg_infinity")]
    pub log_likelihood: f64,
    /// The focused person's carrier risk under this mode, or `None`.
    pub carrier_risk: Option<f64>,
}

/// The live-update projection of a report: verdict, score and target risk.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeanReport {
    pub target_id: Option<String>,
    pub modes: Vec<LeanModeSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModePosterior {
    pub mode: InheritanceMode,
    pub weight: f64,
}

/// How much one person's phenotype favours each inheritance model, holding the
/// rest of the pedigree fixed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndividualModePosterior {
    pub mode: InheritanceMode,
    pub weight: f64,
}

/// A person's own evidence about the mode of inheritance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetModelPosterior {
    pub id: String,
    pub label: String,
    /// False when the person has no parent or child in the pedigree and so
    /// carries no segregation evidence.
    pub informative: bool,
    pub posterior: Vec<IndividualModePosterior>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisReport {
    pub schema_version: i64,
    pub modes: Vec<ModeReport>,
    pub warnings: Vec<String>,
    pub individuals: Vec<PersonSummary>,
    pub model_posterior: Vec<ModePosterior>,
    /// One entry for the selected person, if there is one.
    pub target_model_posterior: Vec<TargetModelPosterior>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonSummary {
    pub id: String,
    pub label: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// No wildcard arm on purpose: a seventh `InheritanceMode` fails to
    /// compile here, which is the reminder to extend `ALL` (and the web
    /// preset tables) in the same change.
    fn is_listed(mode: InheritanceMode) -> bool {
        match mode {
            InheritanceMode::AutosomalDominant
            | InheritanceMode::AutosomalRecessive
            | InheritanceMode::XLinkedDominant
            | InheritanceMode::XLinkedRecessive
            | InheritanceMode::YLinked
            | InheritanceMode::Mitochondrial => InheritanceMode::ALL.contains(&mode),
        }
    }

    #[test]
    fn all_lists_every_mode_exactly_once() {
        // `inference` uses `ALL` as the default mode list when the caller
        // names none, so a forgotten variant is silently never analysed.
        let mut ids = std::collections::HashSet::new();
        for mode in InheritanceMode::ALL {
            assert!(is_listed(mode), "{mode:?} is missing from ALL");
            assert!(ids.insert(mode.id()), "{} appears twice in ALL", mode.id());
            // Mode ids cross the Wasm boundary and index the TypeScript
            // tables, so each listed variant must also round-trip.
            let json = serde_json::to_string(&mode).expect("a mode serialises");
            let back: InheritanceMode = serde_json::from_str(&json).expect("a mode deserialises");
            assert_eq!(back, mode);
        }
    }

    #[test]
    fn a_misspelled_wire_field_is_refused_not_ignored() {
        // One typo in a stored payload must fail loudly: dropping it would
        // silently discard the evidence it was meant to carry.
        let person: Result<Person, _> = serde_json::from_value(serde_json::json!({
            "id": "A",
            "labell": "I-1",
        }));
        assert!(person.is_err(), "a misspelled person field must be refused");

        let config: Result<SolverConfig, _> =
            serde_json::from_value(serde_json::json!({ "penetrancee": 0.5 }));
        assert!(config.is_err(), "a misspelled config field must be refused");

        let marker: Result<MarkerEvidence, _> = serde_json::from_value(serde_json::json!({
            "observed_dosages": { "A": 1 },
            "error_rat": 0.01,
        }));
        assert!(
            marker.is_err(),
            "a misspelled evidence field must be refused"
        );

        let input: Result<PedigreeInput, _> = serde_json::from_value(serde_json::json!({
            "schema_version": 1,
            "persons": [],
            "config": {},
            "target_mode": ["YLinked"],
        }));
        assert!(
            input.is_err(),
            "a misspelled top-level field must be refused"
        );
    }

    #[test]
    fn absent_defaulted_fields_stay_lenient() {
        // The deny is for unknown names, not for fields an older payload
        // never sent: everything but `id` has a documented default.
        let person: Person = serde_json::from_value(serde_json::json!({ "id": "A" }))
            .expect("a bare person still parses");
        assert_eq!(person.sex, Sex::Unknown);
        assert_eq!(person.affected, None);
        let config: SolverConfig =
            serde_json::from_value(serde_json::json!({})).expect("an empty config still parses");
        assert_eq!(config.penetrance, 1.0);
    }

    #[test]
    fn a_negative_generation_is_read_as_absent() {
        // The schema declares `minimum: 0`; a carried negative would lie to
        // any consumer that trusts it.
        let person: Person = serde_json::from_value(serde_json::json!({
            "id": "p1",
            "generation": -3,
        }))
        .expect("a person with a negative generation still parses");
        assert_eq!(person.generation, None);
        let person: Person = serde_json::from_value(serde_json::json!({
            "id": "p1",
            "generation": 2,
        }))
        .expect("a person with a generation parses");
        assert_eq!(person.generation, Some(2));
    }
}

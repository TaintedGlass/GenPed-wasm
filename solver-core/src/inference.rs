//! Exact factor-graph peeling, posteriors and conflict attribution.
//!
//! The Rust counterpart of the TypeScript reference engine. Inference is exact,
//! not Monte Carlo: the factors are multiplied and people are summed out, with
//! no enumeration of complete genotype assignments.

use crate::model::{
    AnalysisReport, ChildRisk, CoupleReport, GenotypeProbability, IndividualModePosterior,
    IndividualPosterior, InheritanceMode, LeanModeSummary, LeanReport, ModePosterior, ModeReport,
    ModeStatus, PedigreeInput, Person, Sex, SolverConfig, TargetModelPosterior, TargetReport,
};
use crate::modes::{genotype_label, is_at_risk, is_carrier, transmission};
use crate::peeling::{peel, PeelOptions, PeelResult};
use std::collections::{HashMap, HashSet};

/// Total number of relaxed solves one mode may spend on conflict search.
const MAX_RELAXATIONS: u32 = 240;
/// Above this pedigree size the pairwise conflict search is skipped as too costly.
const MAX_PAIR_SEARCH_SIZE: usize = 14;

struct EnumOptions<'a> {
    /// People whose phenotype is left unconstrained.
    ignore_phenotypes: HashSet<&'a str>,
    /// Person ids whose marginal genotype distribution is accumulated.
    accumulate: Vec<String>,
    /// Person ids whose joint distribution is accumulated, in order.
    accumulate_joint: Vec<String>,
    /// One record per declared marker. Empty when none is attached.
    evidence: &'a [crate::model::MarkerEvidence],
    /// The caller reads only the likelihood, so the peel may skip the
    /// marginals, the joint and the exact count.
    likelihood_only: bool,
    /// The caller reads the likelihood and selected marginals, not the exact
    /// support count, so the second elimination over the support is skipped.
    skip_counts: bool,
    /// MZ twin pairs, as person indices, sharing one genotype.
    same_genotype_pairs: Vec<(usize, usize)>,
    /// Cap on one factor table. The production default is
    /// `peeling::MAX_FACTOR_ENTRIES`; a test lowers it to pin the partial
    /// answer without a pathological chart.
    max_factor_entries: usize,
}

impl<'a> EnumOptions<'a> {
    fn empty() -> Self {
        Self {
            ignore_phenotypes: HashSet::new(),
            accumulate: Vec::new(),
            accumulate_joint: Vec::new(),
            evidence: &[],
            likelihood_only: false,
            skip_counts: false,
            same_genotype_pairs: Vec::new(),
            max_factor_entries: crate::peeling::MAX_FACTOR_ENTRIES,
        }
    }
}

/// Run the peeling engine with the search options the inference layer uses.
fn solve_mode(
    mode: InheritanceMode,
    persons: &[Person],
    config: &SolverConfig,
    options: &EnumOptions<'_>,
) -> PeelResult {
    let peel_options = PeelOptions {
        ignore_phenotypes: options.ignore_phenotypes.clone(),
        accumulate: options.accumulate.clone(),
        accumulate_joint: options.accumulate_joint.clone(),
        evidence: options.evidence,
        likelihood_only: options.likelihood_only,
        skip_counts: options.skip_counts,
        max_factor_entries: options.max_factor_entries,
        same_genotype_pairs: options.same_genotype_pairs.clone(),
    };
    peel(mode, persons, config, &peel_options)
}

/// Every partner of a person: the other parent of a shared child, plus any
/// explicit partner link.
pub fn partners_of(persons: &[Person], couples: &[Vec<String>], id: &str) -> Vec<String> {
    if id.is_empty() {
        return Vec::new();
    }
    let valid: HashSet<&str> = persons.iter().map(|p| p.id.as_str()).collect();
    let mut ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for person in persons {
        if person.mother_id.as_deref() == Some(id) {
            if let Some(f) = person.father_id.as_deref().filter(|f| !f.is_empty()) {
                if valid.contains(f) && seen.insert(f.to_string()) {
                    ids.push(f.to_string());
                }
            }
        }
        if person.father_id.as_deref() == Some(id) {
            if let Some(m) = person.mother_id.as_deref().filter(|m| !m.is_empty()) {
                if valid.contains(m) && seen.insert(m.to_string()) {
                    ids.push(m.to_string());
                }
            }
        }
    }
    for pair in couples {
        if pair.len() != 2 {
            continue;
        }
        let (a, b) = (&pair[0], &pair[1]);
        if a.is_empty() || b.is_empty() {
            continue;
        }
        if a == id && valid.contains(b.as_str()) && seen.insert(b.clone()) {
            ids.push(b.clone());
        }
        if b == id && valid.contains(a.as_str()) && seen.insert(a.clone()) {
            ids.push(a.clone());
        }
    }
    ids.retain(|x| x != id);
    ids
}

/// Format a finite number the way JavaScript's `Number.prototype.toFixed`
/// does: exact decimal rounding of the binary value, ties away from zero.
///
/// Rust's `{:.1}` rounds ties to even, so 0.25 prints "0.2" here and "0.3" in
/// the browser. The explanations are compared word for word between the two
/// engines, so the Rust formatter has to match the reference.
fn js_to_fixed(value: f64, digits: usize) -> String {
    if !value.is_finite() {
        return value.to_string();
    }
    let negative = value < 0.0;
    let magnitude = value.abs();
    // At 1e21 JS switches to exponential notation; a percentage never gets
    // there. Very large digit counts are outside what the explanation uses.
    if magnitude >= 1e21 || digits > 15 {
        return format!("{}{}", if negative { "-" } else { "" }, magnitude);
    }
    let bits = magnitude.to_bits();
    let biased = ((bits >> 52) & 0x7ff) as i32;
    let fraction = bits & ((1u64 << 52) - 1);
    // The exact value is mantissa * 2^exponent.
    let (mantissa, exponent) = if biased == 0 {
        (fraction, -1074)
    } else {
        (fraction | (1u64 << 52), biased - 1075)
    };
    let mut numerator = mantissa as u128;
    for _ in 0..digits {
        numerator *= 10;
    }
    let rounded: u128 = if exponent >= 0 {
        numerator.saturating_mul(1u128 << exponent.min(127))
    } else {
        let shift = (-exponent) as u32;
        if shift >= 128 {
            // The remainder is far below half a unit.
            0
        } else {
            let quotient = numerator >> shift;
            let remainder = numerator & ((1u128 << shift) - 1);
            let half = 1u128 << (shift - 1);
            if remainder >= half {
                quotient + 1
            } else {
                quotient
            }
        }
    };
    let mut text = rounded.to_string();
    if digits > 0 {
        if text.len() <= digits {
            text.insert_str(0, &"0".repeat(digits + 1 - text.len()));
        }
        let split = text.len() - digits;
        text.insert(split, '.');
    }
    if negative {
        format!("-{text}")
    } else {
        text
    }
}

/// One percentage, matching the web app's `formatPercent`.
///
/// A positive value that would round to 0.0% prints as "<0.1%" instead: a de
/// novo rate of 0.0001 is a real possibility, not none. The threshold is the
/// same half-unit rule as the TypeScript formatter, so the two engines print
/// the same sentence.
fn pct(value: f64) -> String {
    let scaled = value * 100.0;
    if value > 0.0 && scaled < 0.05 {
        return "<0.1%".to_string();
    }
    let text = js_to_fixed(scaled, 1);
    // Mirror the open upper bound: a probability below one that rounds to a
    // full 100% must not claim certainty. Exactly 1 still reads 100.0%.
    if value > 0.0 && value < 1.0 && text == "100.0" {
        return ">99.9%".to_string();
    }
    format!("{text}%")
}

fn blame_text(persons: &[Person], conflict_ids: &[String]) -> String {
    conflict_ids
        .iter()
        .filter_map(|id| persons.iter().find(|p| &p.id == id))
        .map(|p| format!("{} ({})", p.label, p.phenotype_label()))
        .collect::<Vec<_>>()
        .join(", ")
}

/// The specific rule the contradiction breaks, when one can be named.
fn specific_hint(
    mode: InheritanceMode,
    persons: &[Person],
    conflict_ids: &[String],
) -> Option<String> {
    let conflicts: Vec<&Person> = conflict_ids
        .iter()
        .filter_map(|id| persons.iter().find(|p| &p.id == id))
        .collect();
    let by_id: HashMap<&str, &Person> = persons.iter().map(|p| (p.id.as_str(), p)).collect();
    // An empty id is no link at all: the reference engine reads it as absent.
    let parent = |id: Option<&str>| -> Option<&Person> {
        let id = id.filter(|id| !id.is_empty())?;
        by_id.get(id).copied()
    };

    match mode {
        InheritanceMode::AutosomalDominant => {
            let child = conflicts.iter().find(|p| {
                p.is_affected()
                    && parent(p.mother_id.as_deref()).is_some_and(|m| m.is_unaffected())
                    && parent(p.father_id.as_deref()).is_some_and(|f| f.is_unaffected())
            })?;
            let mother = parent(child.mother_id.as_deref())?;
            let father = parent(child.father_id.as_deref())?;
            Some(format!(
                "{} is affected although both parents ({} and {}) are unaffected, and a dominant allele cannot appear from nothing.",
                child.label, father.label, mother.label
            ))
        }
        InheritanceMode::XLinkedDominant => {
            let son = conflicts.iter().find(|p| {
                p.is_affected()
                    && p.sex == Sex::Male
                    && parent(p.mother_id.as_deref()).is_some_and(|m| m.is_unaffected())
            })?;
            let mother = parent(son.mother_id.as_deref())?;
            Some(format!(
                "{} is an affected son of an unaffected mother ({}); an X-linked dominant allele would have made her affected too.",
                son.label, mother.label
            ))
        }
        InheritanceMode::XLinkedRecessive => {
            let daughter = conflicts.iter().find(|p| {
                p.is_affected()
                    && p.sex == Sex::Female
                    && parent(p.father_id.as_deref()).is_some_and(|f| f.is_unaffected())
            })?;
            let father = parent(daughter.father_id.as_deref())?;
            Some(format!(
                "{} is an affected daughter of an unaffected father ({}), but she must inherit one X from him.",
                daughter.label, father.label
            ))
        }
        InheritanceMode::YLinked => {
            if let Some(female) = conflicts
                .iter()
                .find(|p| p.is_affected() && p.sex == Sex::Female)
            {
                return Some(format!(
                    "{} is affected but is not male; a Y-linked trait cannot be carried by a female.",
                    female.label
                ));
            }
            let son = conflicts.iter().find(|p| {
                p.is_affected()
                    && p.sex == Sex::Male
                    && parent(p.father_id.as_deref()).is_some_and(|f| f.is_unaffected())
            })?;
            let father = parent(son.father_id.as_deref())?;
            Some(format!(
                "{} is an affected son of an unaffected father ({}), yet a son inherits his Y from his father.",
                son.label, father.label
            ))
        }
        InheritanceMode::Mitochondrial => {
            let affected = conflicts.iter().find(|p| {
                p.is_affected() && parent(p.mother_id.as_deref()).is_some_and(|m| m.is_unaffected())
            })?;
            let mother = parent(affected.mother_id.as_deref())?;
            Some(format!(
                "{} is affected while the mother ({}) is unaffected; mitochondrial DNA comes from the mother.",
                affected.label, mother.label
            ))
        }
        InheritanceMode::AutosomalRecessive => {
            let child = conflicts.iter().find(|p| {
                p.is_unaffected()
                    && parent(p.mother_id.as_deref()).is_some_and(|m| m.is_affected())
                    && parent(p.father_id.as_deref()).is_some_and(|f| f.is_affected())
            })?;
            Some(format!(
                "{} is unaffected although both parents are affected; two affected recessive parents can only pass disease alleles.",
                child.label
            ))
        }
    }
}

/// A count with the thousands separators the TypeScript engine writes.
///
/// The reference implementation formats with `toLocaleString`, so the
/// fixture text carries `6,561` rather than `6561`.
fn format_count(value: u64) -> String {
    let digits = value.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

/// The largest assignment count the engines can print exactly.
///
/// Both count in an IEEE double: the TypeScript engine carries it as one, and
/// this port rounds the `f64` elimination into a `u64`. Past the limit both
/// explanations say "> 9e15" instead of letting the two engines disagree
/// about the last digits.
const MAX_EXACT_ASSIGNMENTS: u64 = 1 << 53;

/// A count for prose: exact below 2^53, a lower bound above it.
fn format_assignments(value: u64) -> String {
    if value >= MAX_EXACT_ASSIGNMENTS {
        "> 9e15".to_string()
    } else {
        format_count(value)
    }
}

#[allow(clippy::too_many_arguments)]
fn explanation_for(
    status: ModeStatus,
    strict_feasible: bool,
    conflicts: &[String],
    valid_assignments: u64,
    mode: InheritanceMode,
    persons: &[Person],
    config: &SolverConfig,
    caveat: ConflictCaveat,
) -> String {
    let rule = mode.rule();
    let blamed = blame_text(persons, conflicts);
    let hint = specific_hint(mode, persons, conflicts);
    let conflict_sentence = if caveat == ConflictCaveat::MarkerConflict {
        // Dropping the marker calls makes the strict solve feasible, so the
        // phenotypes alone are consistent: blaming them would be false.
        "The observed phenotypes are consistent with a genotype assignment, but none satisfies them together with the declared marker calls under full penetrance. The marker calls force the contradiction.".to_string()
    } else if let Some(hint) = hint {
        format!(
            "The observed phenotypes force a genetic contradiction under full penetrance. {hint}"
        )
    } else if !blamed.is_empty() {
        format!(
            "The observed phenotypes force a genetic contradiction under full penetrance. The individuals whose phenotypes force the contradiction are {blamed}."
        )
    } else {
        "No genotype assignment satisfies every observed phenotype under full penetrance."
            .to_string()
    };
    // Said only when the attribution is not a tested minimal set, so the
    // reader knows how far the names can be trusted.
    let caveat_sentence = match caveat {
        ConflictCaveat::Tested | ConflictCaveat::MarkerConflict => "",
        ConflictCaveat::BudgetExhausted => " The conflict attribution is approximate: the relaxation budget ran out before every candidate phenotype was tested.",
        ConflictCaveat::SizeCapped => " The conflict attribution is approximate: the pedigree is too large for the pairwise search, so no pair of phenotypes was tested.",
    };

    if strict_feasible {
        if status == ModeStatus::RuledOut {
            // Full penetrance can explain the phenotypes, but the configured
            // model cannot (zero penetrance on an affected person, say).
            // Saying the assignment is "consistent" alone read as a verdict
            // the status denies.
            return format!(
                "{rule} A complete genotype assignment is consistent with the observed phenotypes under full penetrance ({} valid configurations), but the mode is ruled out under the configured parameters.{caveat_sentence}",
                format_assignments(valid_assignments)
            );
        }
        return format!(
            "{rule} At least one complete genotype assignment is consistent with the observed phenotypes under full penetrance ({} valid configurations).",
            format_assignments(valid_assignments)
        );
    }
    if status == ModeStatus::PossibleWithIncompletePenetranceOrDeNovo {
        return format!(
            "{conflict_sentence} It becomes possible only when incomplete penetrance ({}), phenocopies ({}) or de novo mutation ({}) are allowed.{caveat_sentence}",
            pct(config.penetrance),
            pct(config.phenocopy_rate),
            pct(config.de_novo_rate)
        );
    }
    format!("{conflict_sentence} {rule}{caveat_sentence}")
}

/// The individuals whose phenotypes carry evidence about the mode.
///
/// Someone with no parent and no child inside the pedigree carries no
/// information about how the trait is inherited.
fn core_phenotype_ids(persons: &[Person], couples: &[Vec<String>]) -> HashSet<String> {
    let ids: HashSet<&str> = persons.iter().map(|p| p.id.as_str()).collect();
    let mut core = HashSet::new();
    for person in persons {
        for parent_id in [person.mother_id.as_deref(), person.father_id.as_deref()]
            .into_iter()
            .flatten()
            .filter(|parent_id| !parent_id.is_empty())
        {
            if ids.contains(parent_id) {
                core.insert(person.id.clone());
                core.insert(parent_id.to_string());
            }
        }
    }
    // A mutual MZ twin link is a genetic relationship too: monozygotic twins
    // share one genotype, so their phenotypes are segregation evidence even
    // when they have no parent or child in the chart. DZ twins are ordinary
    // siblings and only connect through their parents, which the loop above
    // already covers. The validator is the one place that decides what counts
    // as an MZ pair, so a refused link never connects anyone here either.
    let (twin_pairs, _) = crate::validate::twin_links(persons, couples);
    for pair in twin_pairs {
        if pair.zygosity != crate::model::TwinZygosity::MZ {
            continue;
        }
        core.insert(pair.a);
        core.insert(pair.b);
    }
    core
}

fn posterior_for(
    mode: InheritanceMode,
    person: &Person,
    marginal: Option<&HashMap<String, f64>>,
    total: f64,
) -> IndividualPosterior {
    let posteriors: Vec<GenotypeProbability> = crate::modes::genotypes_for(mode, person.sex)
        .into_iter()
        .map(|genotype| {
            let prob = if total > 0.0 {
                marginal
                    .and_then(|m| m.get(genotype))
                    .copied()
                    .unwrap_or(0.0)
                    / total
            } else {
                0.0
            };
            GenotypeProbability {
                genotype: genotype.to_string(),
                label: genotype_label(mode, genotype),
                prob,
                at_risk: is_at_risk(mode, genotype),
                carrier: is_carrier(mode, genotype),
            }
        })
        .collect();
    let carrier_risk = posteriors
        .iter()
        .filter(|g| g.carrier)
        .map(|g| g.prob)
        .sum();
    IndividualPosterior {
        id: person.id.clone(),
        label: person.label.clone(),
        posteriors,
        carrier_risk,
    }
}

/// Why the conflict ids are not a tested minimal set, when they are not.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ConflictCaveat {
    /// The ids are the phenotypes the search tested (or no attribution was
    /// needed).
    Tested,
    /// The relaxation budget ran out before every candidate phenotype was
    /// tested: the ids are the fallback list, not a tested attribution.
    BudgetExhausted,
    /// The pair search was skipped because the pedigree is above its size
    /// cap: no pair of phenotypes was tested.
    SizeCapped,
    /// No phenotype relaxation restored feasibility, but dropping the
    /// declared marker calls did: the markers carry the contradiction.
    MarkerConflict,
}

/// The individuals blamed for a contradiction, and how much the list can be
/// trusted.
struct ConflictAttribution {
    ids: Vec<String>,
    caveat: ConflictCaveat,
}

/// The smallest set of phenotypes that makes the pedigree infeasible.
#[allow(clippy::too_many_arguments)]
fn find_conflicts(
    mode: InheritanceMode,
    persons: &[Person],
    strict_config: &SolverConfig,
    strict_z: f64,
    evidence: &[crate::model::MarkerEvidence],
    max_relaxations: u32,
    same_genotype_pairs: &[(usize, usize)],
) -> ConflictAttribution {
    // `strict_z` is a log likelihood: finite means at least one assignment.
    if strict_z.is_finite() || persons.is_empty() {
        return ConflictAttribution {
            ids: Vec::new(),
            caveat: ConflictCaveat::Tested,
        };
    }

    let mut budget = max_relaxations;
    // True once a solve was asked for after the budget had run out.
    let mut exhausted = false;
    let feasible_without = |ignored: &HashSet<&str>,
                            marker_evidence: &[crate::model::MarkerEvidence],
                            budget: &mut u32,
                            exhausted: &mut bool|
     -> bool {
        if *budget == 0 {
            *exhausted = true;
            return false;
        }
        *budget -= 1;
        let options = EnumOptions {
            ignore_phenotypes: ignored.clone(),
            accumulate: Vec::new(),
            accumulate_joint: Vec::new(),
            evidence: marker_evidence,
            // Only feasibility is read, so the peel may skip its extras.
            likelihood_only: true,
            skip_counts: false,
            same_genotype_pairs: same_genotype_pairs.to_vec(),
            // The conflict search keeps the production cap: it only runs
            // when the strict solve was feasible, so a lowered test cap
            // has already refused that solve.
            max_factor_entries: crate::peeling::MAX_FACTOR_ENTRIES,
        };
        solve_mode(mode, persons, strict_config, &options)
            .log_z
            .is_finite()
    };
    let affected_ids = || -> Vec<String> {
        persons
            .iter()
            .filter(|p| p.is_affected())
            .map(|p| p.id.clone())
            .collect()
    };

    // Stage one: a single phenotype carries the contradiction.
    let mut singles = Vec::new();
    for person in persons {
        let ignored: HashSet<&str> = HashSet::from([person.id.as_str()]);
        if feasible_without(&ignored, evidence, &mut budget, &mut exhausted) {
            singles.push(person.id.clone());
        }
    }
    if !singles.is_empty() {
        return ConflictAttribution {
            ids: singles,
            caveat: ConflictCaveat::Tested,
        };
    }
    if exhausted || budget == 0 {
        return ConflictAttribution {
            ids: affected_ids(),
            caveat: ConflictCaveat::BudgetExhausted,
        };
    }

    // Stage two: no single phenotype is enough, so look for a pair.
    if persons.len() > MAX_PAIR_SEARCH_SIZE {
        return ConflictAttribution {
            ids: affected_ids(),
            caveat: ConflictCaveat::SizeCapped,
        };
    }
    let affected: Vec<&Person> = persons.iter().filter(|p| p.is_affected()).collect();
    let candidates: Vec<&Person> = if affected.is_empty() {
        persons.iter().collect()
    } else {
        affected
    };
    let mut pairs: Vec<String> = Vec::new();
    for i in 0..candidates.len() {
        for j in (i + 1)..candidates.len() {
            let ignored: HashSet<&str> =
                HashSet::from([candidates[i].id.as_str(), candidates[j].id.as_str()]);
            if feasible_without(&ignored, evidence, &mut budget, &mut exhausted) {
                pairs.push(candidates[i].id.clone());
                pairs.push(candidates[j].id.clone());
            }
        }
    }
    if !pairs.is_empty() {
        let mut seen = HashSet::new();
        return ConflictAttribution {
            ids: pairs
                .into_iter()
                .filter(|p| seen.insert(p.clone()))
                .collect(),
            caveat: if exhausted {
                ConflictCaveat::BudgetExhausted
            } else {
                ConflictCaveat::Tested
            },
        };
    }
    // Stage three: no phenotype set tested restored feasibility. When marker
    // calls are declared, one solve without them separates the causes: if it
    // is feasible, the phenotypes alone are consistent and the marker calls
    // are what make the pedigree impossible.
    let marker_conflict = if !evidence.is_empty() && !exhausted {
        let none: HashSet<&str> = HashSet::new();
        feasible_without(&none, &[], &mut budget, &mut exhausted)
    } else {
        false
    };
    ConflictAttribution {
        ids: candidates.iter().map(|p| p.id.clone()).collect(),
        caveat: if exhausted {
            ConflictCaveat::BudgetExhausted
        } else if marker_conflict {
            ConflictCaveat::MarkerConflict
        } else {
            ConflictCaveat::Tested
        },
    }
}

/// Which of two partners is recorded as the mother of a shared child.
///
/// `Some(true)` means the first is the mother, `Some(false)` the second, `None`
/// when no child records a role or the children disagree. The recorded role is
/// the only fact that settles who transmits what; inferring it from sex or
/// genotype invents evidence the pedigree does not have.
fn shared_child_mother(persons: &[Person], a: &str, b: &str) -> Option<bool> {
    let mut role: Option<bool> = None;
    for child in persons {
        let mother = child.mother_id.as_deref().filter(|id| !id.is_empty());
        let father = child.father_id.as_deref().filter(|id| !id.is_empty());
        let candidate = if mother == Some(a) && father == Some(b) {
            Some(true)
        } else if mother == Some(b) && father == Some(a) {
            Some(false)
        } else {
            None
        };
        let Some(candidate) = candidate else { continue };
        match role {
            None => role = Some(candidate),
            Some(existing) if existing != candidate => return None,
            _ => {}
        }
    }
    role
}

/// Offspring risk, integrated over every joint parental genotype.
fn child_risk_for(
    mode: InheritanceMode,
    config: &SolverConfig,
    joint: &HashMap<String, f64>,
    a_is_mother: Option<bool>,
    person_a: &Person,
    person_b: &Person,
) -> ChildRisk {
    // Two known men, or two known women, are not a couple that can have a
    // child. The pedigree is warned about, but no offspring risk is invented
    // for it.
    if !crate::validate::can_be_partners(person_a.sex, person_b.sex) {
        return ChildRisk::default();
    }
    // A recorded parental role settles who is the mother for every joint entry.
    // Without one, sex settles it when known; when both sexes are unknown, a
    // sex-linked genotype settles it entry by entry (and a both-male or
    // both-female pairing contributes nothing); for the other models both
    // assignments carry half the weight each. For sex-linked models each
    // partner's joint states are restricted to genotypes their role can
    // actually hold: a mother has no Y, a father has one. Matches the
    // TypeScript reference in web/src/engine/genetics.ts.
    let both_unknown = person_a.sex == Sex::Unknown && person_b.sex == Sex::Unknown;
    let sex_linked = matches!(
        mode,
        InheritanceMode::XLinkedDominant
            | InheritanceMode::XLinkedRecessive
            | InheritanceMode::YLinked
    );
    let declared_a_mother =
        person_a.sex == Sex::Female || (person_a.sex == Sex::Unknown && person_b.sex == Sex::Male);
    let role_compatible = |mother: &str, father: &str| -> bool {
        !sex_linked
            || (crate::modes::sex_of_genotype(mode, mother) == Some(Sex::Female)
                && crate::modes::sex_of_genotype(mode, father) == Some(Sex::Male))
    };
    let mut contributions: Vec<(String, String, f64)> = Vec::new();
    for (key, weight) in joint {
        let parts: Vec<&str> = key.split('|').collect();
        if parts.len() != 2 {
            continue;
        }
        let (genotype_a, genotype_b) = (parts[0], parts[1]);
        if let Some(a_is_mother) = a_is_mother {
            let (mother, father) = if a_is_mother {
                (genotype_a, genotype_b)
            } else {
                (genotype_b, genotype_a)
            };
            if role_compatible(mother, father) {
                contributions.push((mother.to_string(), father.to_string(), *weight));
            }
        } else if both_unknown && sex_linked {
            let sex_a = crate::modes::sex_of_genotype(mode, genotype_a);
            let sex_b = crate::modes::sex_of_genotype(mode, genotype_b);
            if sex_a == Some(Sex::Female) && sex_b == Some(Sex::Male) {
                contributions.push((genotype_a.to_string(), genotype_b.to_string(), *weight));
            } else if sex_a == Some(Sex::Male) && sex_b == Some(Sex::Female) {
                contributions.push((genotype_b.to_string(), genotype_a.to_string(), *weight));
            }
        } else if both_unknown {
            contributions.push((genotype_a.to_string(), genotype_b.to_string(), weight / 2.0));
            contributions.push((genotype_b.to_string(), genotype_a.to_string(), weight / 2.0));
        } else {
            let (mother, father) = if declared_a_mother {
                (genotype_a, genotype_b)
            } else {
                (genotype_b, genotype_a)
            };
            if role_compatible(mother, father) {
                contributions.push((mother.to_string(), father.to_string(), *weight));
            }
        }
    }
    let total: f64 = contributions.iter().map(|entry| entry.2).sum();
    if total <= 0.0 {
        return ChildRisk::default();
    }

    let accumulate = |child_sex: Sex| -> (f64, f64) {
        let mut affected = 0.0;
        let mut carrier = 0.0;
        for (mother_geno, father_geno, weight) in &contributions {
            let share = weight / total;
            for child_genotype in crate::modes::genotypes_for(mode, child_sex) {
                let prob = transmission(
                    mode,
                    child_genotype,
                    Some(mother_geno),
                    Some(father_geno),
                    config,
                );
                if prob <= 0.0 {
                    continue;
                }
                let risk = is_at_risk(mode, child_genotype);
                affected += share
                    * prob
                    * if risk {
                        config.penetrance
                    } else {
                        config.phenocopy_rate
                    };
                if is_carrier(mode, child_genotype) {
                    carrier += share * prob;
                }
            }
        }
        (affected.min(1.0), carrier.min(1.0))
    };

    let (son, carrier_son) = accumulate(Sex::Male);
    let (daughter, carrier_daughter) = accumulate(Sex::Female);
    ChildRisk {
        son,
        daughter,
        carrier_son,
        carrier_daughter,
    }
}

/// How one analysis runs, for settings that are not part of the wire payload.
///
/// `PedigreeInput` is the JSON contract both engines read; this carries the
/// knobs a caller inside Rust may want to bound, without changing that
/// contract or the report shape.
#[derive(Clone, Copy, Debug)]
pub struct AnalyzeOptions {
    /// Relaxed solves a conflict search may spend before it reports its
    /// attribution as approximate. The default is the full budget.
    pub conflict_budget: u32,
    /// Cap on one factor table, for tests that pin the partial-answer path.
    /// The production default is `peeling::MAX_FACTOR_ENTRIES`.
    pub max_factor_entries: usize,
}

impl Default for AnalyzeOptions {
    fn default() -> Self {
        Self {
            conflict_budget: MAX_RELAXATIONS,
            max_factor_entries: crate::peeling::MAX_FACTOR_ENTRIES,
        }
    }
}

/// Screen a pedigree against every inheritance model.
///
/// Only `schema_version` 1 is understood. The signature cannot return an
/// error, so an unsupported version is refused with a warning-only report
/// (no modes) that echoes the version back; it is never analysed under v1
/// rules and stamped as a v1 report.
pub fn analyze_pedigree(input: &PedigreeInput) -> AnalysisReport {
    analyze_pedigree_with(input, AnalyzeOptions::default())
}

/// The refusal for an input this build cannot read.
///
/// `modes` is empty on purpose: screening a v2 payload with v1 semantics would
/// produce a plausible-looking but wrong verdict. `schema_version` is the
/// input's, not a hardcoded 1, so the report cannot pass for an analysis of
/// the version this build does read.
fn unsupported_schema_report(input: &PedigreeInput) -> AnalysisReport {
    AnalysisReport {
        schema_version: input.schema_version,
        modes: Vec::new(),
        warnings: vec![format!(
            "Unsupported schema_version {}. This build reads version 1.",
            input.schema_version
        )],
        individuals: Vec::new(),
        model_posterior: Vec::new(),
        target_model_posterior: Vec::new(),
    }
}

fn collect_couple_keys(input: &PedigreeInput, persons: &[Person]) -> Vec<Vec<String>> {
    // Explicit partner links are part of the model: a linked couple is a couple
    // even when they share no child yet.
    let valid_ids: HashSet<&str> = persons.iter().map(|p| p.id.as_str()).collect();
    let mut couple_keys: Vec<Vec<String>> = Vec::new();
    let mut seen_couple: HashSet<String> = HashSet::new();
    for pair in input.couples.iter().flatten() {
        if pair.len() != 2 {
            continue;
        }
        let (a, b) = (&pair[0], &pair[1]);
        if a.is_empty() || b.is_empty() || a == b {
            continue;
        }
        if !valid_ids.contains(a.as_str()) || !valid_ids.contains(b.as_str()) {
            continue;
        }
        let key = if a < b {
            format!("{a}|{b}")
        } else {
            format!("{b}|{a}")
        };
        if seen_couple.insert(key.clone()) {
            couple_keys.push(vec![a.clone(), b.clone()]);
        }
    }
    couple_keys
}

fn collect_same_genotype_pairs(persons: &[Person], couples: &[Vec<String>]) -> Vec<(usize, usize)> {
    // MZ twins share one genotype. The pair list comes from the same validator
    // that wrote the warnings and reads the same effective sexes as the solve,
    // so a refused link is never modelled. The pair is stored in index order;
    // peeling chooses which member's base factor to skip from the pair's sexes,
    // never from that order.
    let (twin_pairs, _) = crate::validate::twin_links(persons, couples);
    let person_index: HashMap<&str, usize> = persons
        .iter()
        .enumerate()
        .map(|(i, p)| (p.id.as_str(), i))
        .collect();
    let mut same_genotype_pairs: Vec<(usize, usize)> = twin_pairs
        .iter()
        .filter(|pair| pair.zygosity == crate::model::TwinZygosity::MZ)
        .filter_map(|pair| {
            let a = *person_index.get(pair.a.as_str())?;
            let b = *person_index.get(pair.b.as_str())?;
            if a == b {
                None
            } else if a < b {
                Some((a, b))
            } else {
                Some((b, a))
            }
        })
        .collect();
    same_genotype_pairs.sort_unstable();
    same_genotype_pairs.dedup();
    same_genotype_pairs
}

fn collect_evidence(
    input: &PedigreeInput,
    persons: &[Person],
) -> Vec<crate::model::MarkerEvidence> {
    // Marker evidence, if the caller declared one for this solve.
    //
    // Only dosages the model can represent are kept: anything above two copies,
    // or attached to a person who is not in the pedigree, is dropped, so a
    // malformed call can never silently rule a model out. A direct likelihood
    // table is capped at three entries (the copy counts that exist) and keeps
    // only people in the pedigree; its values are validated where they are
    // read, so an unusable index stays an absent observation instead of
    // shifting the rest of the table. A table with no usable entry is still an
    // entry: it means no observation for that person, never a fallback to
    // their dosage. A marker left with neither a usable call nor a table is
    // dropped whole rather than acting as a factor of one.
    input
        .marker_evidence
        .iter()
        .flatten()
        .map(|record| {
            let kept: HashMap<String, u8> = record
                .observed_dosages
                .iter()
                .filter(|(id, dosage)| **dosage <= 2 && persons.iter().any(|p| &&p.id == id))
                .map(|(id, dosage)| (id.clone(), *dosage))
                .collect();
            let rates: Option<HashMap<String, f64>> = record.error_rates.as_ref().map(|rates| {
                rates
                    .iter()
                    .filter(|(id, _)| kept.contains_key(id.as_str()))
                    .map(|(id, rate)| (id.clone(), crate::modes::normalise_error_rate(*rate)))
                    .collect()
            });
            let likelihoods: Option<HashMap<String, Vec<f64>>> = record
                .likelihoods
                .as_ref()
                .map(|tables| {
                    tables
                        .iter()
                        .filter(|(id, _)| persons.iter().any(|p| &&p.id == id))
                        .filter_map(|(id, values)| {
                            let mut values = values.clone();
                            values.truncate(3);
                            if values.is_empty() {
                                None
                            } else {
                                Some((id.clone(), values))
                            }
                        })
                        .collect()
                })
                .filter(|tables: &HashMap<String, Vec<f64>>| !tables.is_empty());
            crate::model::MarkerEvidence {
                marker_id: record.marker_id.clone(),
                observed_dosages: kept,
                error_rate: crate::modes::normalise_error_rate(record.error_rate),
                error_rates: rates,
                likelihoods,
            }
        })
        .filter(|record| {
            !record.observed_dosages.is_empty()
                || record
                    .likelihoods
                    .as_ref()
                    .is_some_and(|tables| !tables.is_empty())
        })
        .collect()
}

/// Screen a pedigree against every inheritance model, with bounded options.
pub fn analyze_pedigree_with(input: &PedigreeInput, options: AnalyzeOptions) -> AnalysisReport {
    // The JSON wrapper is not the only entry point: a native caller can build
    // `PedigreeInput` with any version. Enforce the contract here too.
    if input.schema_version != 1 {
        return unsupported_schema_report(input);
    }
    let declared = &input.persons;
    let mut warnings =
        crate::validate::validate_pedigree(declared, input.couples.as_deref().unwrap_or_default());
    // The solve reads sex through the parental role (a mother is a woman, a
    // father is a man), so an unknown-sex parent still gets the right genotype
    // space. The warnings above describe the pedigree as it was declared.
    let normalised = crate::validate::normalise_parent_sexes(declared);
    let persons: &[Person] = &normalised;
    let config = input.config.clamped();

    let modes: Vec<InheritanceMode> = match &input.target_modes {
        Some(list) if !list.is_empty() => list.clone(),
        _ => InheritanceMode::ALL.to_vec(),
    };

    let couple_keys = collect_couple_keys(input, persons);
    let same_genotype_pairs =
        collect_same_genotype_pairs(persons, input.couples.as_deref().unwrap_or_default());

    let target_id = input
        .target_individual_id
        .as_ref()
        .filter(|id| !id.is_empty() && persons.iter().any(|p| &p.id == *id))
        .cloned();
    let target_person = target_id
        .as_ref()
        .and_then(|id| persons.iter().find(|p| &p.id == id));
    let target_partners = target_id
        .as_ref()
        .map(|id| partners_of(persons, &couple_keys, id))
        .unwrap_or_default();
    let partner_id = input
        .target_partner_id
        .as_ref()
        .filter(|id| !id.is_empty() && target_partners.contains(id))
        .cloned()
        .or_else(|| target_partners.first().cloned());
    let partner = partner_id
        .as_ref()
        .and_then(|id| persons.iter().find(|p| &p.id == id));

    let strict_config = config.strict();
    let config_is_strict = config.is_strict();

    let evidence = collect_evidence(input, persons);

    // Every person contributes a factor, including an isolated unknown-sex
    // founder: their Hardy-Weinberg prior and phenotype are evidence, and
    // skipping them made their own posteriors zero. Peeling handles a unary
    // factor cheaply; excluding a parent silently dropped the child's
    // transmission factor too.
    let computable_ids: Vec<String> = persons.iter().map(|p| p.id.clone()).collect();

    let core = core_phenotype_ids(persons, &couple_keys);
    let non_core: HashSet<&str> = persons
        .iter()
        .filter(|p| !core.contains(&p.id))
        .map(|p| p.id.as_str())
        .collect();

    // Leave-one-out evidence about the mode for the selected person, filled
    // while each model is solved: log P(person's phenotype | everyone
    // else, model). Only the selected person is scored, because each score
    // costs one full solve and the value is only shown on the open
    // screen.
    let mut target_logs: Vec<f64> = vec![f64::NEG_INFINITY; modes.len()];

    let mode_reports: Vec<ModeReport> = modes
        .iter()
        .enumerate()
        .map(|(mode_index, &mode)| {
            let mut current_options = EnumOptions::empty();
            current_options.max_factor_entries = options.max_factor_entries;
            current_options.accumulate = computable_ids.clone();
            // A declared marker is data, so it counts towards the likelihood
            // and the posteriors, and the strict and leave-one-out solves below
            // read the same evidence.
            current_options.evidence = &evidence;
            current_options.same_genotype_pairs = same_genotype_pairs.clone();
            if let (Some(t), Some(p)) = (target_id.as_ref(), partner.as_ref()) {
                current_options.accumulate_joint = vec![t.clone(), p.id.clone()];
            }
            let current = solve_mode(mode, persons, &config, &current_options);

            let strict = if config_is_strict {
                PeelResult {
                    z: current.z,
                    log_z: current.log_z,
                    marginals_normalized: false,
                    valid_assignments: current.valid_assignments,
                    truncated: current.truncated,
                    too_complex: current.too_complex,
                    truncation_reason: current.truncation_reason.clone(),
                    joint: HashMap::new(),
                    marginals: HashMap::new(),
                }
            } else {
                // The strict solve is read for its log-likelihood and its
                // valid-assignment count only: no marginal or joint is used,
                // so none is accumulated.
                let mut strict_options = EnumOptions::empty();
                strict_options.max_factor_entries = options.max_factor_entries;
                strict_options.evidence = &evidence;
                strict_options.same_genotype_pairs = same_genotype_pairs.clone();
                solve_mode(mode, persons, &strict_config, &strict_options)
            };

            // log_z, not z: z underflows to zero on extreme evidence, and a
            // model that is merely very unlikely is not RuledOut.
            let strict_feasible = strict.log_z.is_finite();
            let current_feasible = current.log_z.is_finite();

            // A refused solve has no answer to explain: searching for a
            // conflicting phenotype would spend the whole relaxation budget on
            // solves that refuse in the same place.
            let attribution = if !strict_feasible && !strict.too_complex && !persons.is_empty() {
                find_conflicts(
                    mode,
                    persons,
                    &strict_config,
                    strict.log_z,
                    &evidence,
                    options.conflict_budget,
                    &same_genotype_pairs,
                )
            } else {
                ConflictAttribution {
                    ids: Vec::new(),
                    caveat: ConflictCaveat::Tested,
                }
            };
            let caveat = attribution.caveat;
            let conflicts = attribution.ids;

            // The likelihood used for the model comparison is taken over the
            // connected structure only.
            let likelihood_log_z = if non_core.is_empty() {
                current.log_z
            } else {
                let options = EnumOptions {
                    ignore_phenotypes: non_core.clone(),
                    accumulate: Vec::new(),
                    accumulate_joint: Vec::new(),
                    evidence: &evidence,
                    // Only log_z is read below.
                    likelihood_only: true,
                    skip_counts: false,
                    same_genotype_pairs: same_genotype_pairs.clone(),
                    max_factor_entries: options.max_factor_entries,
                };
                solve_mode(mode, persons, &config, &options).log_z
            };
            let log_all = likelihood_log_z;

            // How much the selected person's own phenotype favours this model,
            // holding the rest of the connected family fixed.
            if let (Some(target), Some(_)) = (target_id.as_ref(), target_person) {
                let log_evidence = if !log_all.is_finite() || !core.contains(target) {
                    f64::NEG_INFINITY
                } else {
                    let mut ignore: HashSet<&str> = non_core.clone();
                    ignore.insert(target.as_str());
                    // This solve asks "how much does this person's *phenotype*
                    // favour the model, holding the rest of the pedigree
                    // fixed". The markers stay in, exactly as they are in the
                    // solve this is subtracted from; dropping them here would
                    // fold the marker's own likelihood ratio into a number the
                    // interface labels as the person's phenotype evidence.
                    let options = EnumOptions {
                        ignore_phenotypes: ignore,
                        accumulate: Vec::new(),
                        accumulate_joint: Vec::new(),
                        evidence: &evidence,
                        // Only log_z is read below.
                        likelihood_only: true,
                        skip_counts: false,
                        same_genotype_pairs: same_genotype_pairs.clone(),
                        max_factor_entries: options.max_factor_entries,
                    };
                    let log_without = solve_mode(mode, persons, &config, &options).log_z;
                    if log_without.is_finite() {
                        (log_all - log_without).min(0.0)
                    } else {
                        f64::NEG_INFINITY
                    }
                };
                target_logs[mode_index] = log_evidence;
            }

            let too_complex = current.too_complex || strict.too_complex;
            let status = if too_complex {
                ModeStatus::TooComplex
            } else if !current_feasible {
                ModeStatus::RuledOut
            } else if strict_feasible {
                ModeStatus::Compatible
            } else {
                ModeStatus::PossibleWithIncompletePenetranceOrDeNovo
            };

            // Underflow-normalised marginals are already probabilities, so their
            // total is 1.
            let marginal_total = if current.marginals_normalized {
                1.0
            } else {
                current.z
            };
            let individuals: Vec<IndividualPosterior> = persons
                .iter()
                .map(|person| {
                    posterior_for(
                        mode,
                        person,
                        current.marginals.get(&person.id),
                        marginal_total,
                    )
                })
                .collect();

            let target = match (target_id.as_ref(), target_person) {
                _ if current.too_complex => None,
                (Some(id), Some(person)) => {
                    let marginal = current.marginals.get(id);
                    let posteriors: Vec<GenotypeProbability> =
                        crate::modes::genotypes_for(mode, person.sex)
                            .into_iter()
                            .map(|genotype| {
                                let prob = if marginal_total > 0.0 {
                                    marginal
                                        .and_then(|m| m.get(genotype))
                                        .copied()
                                        .unwrap_or(0.0)
                                        / marginal_total
                                } else {
                                    0.0
                                };
                                GenotypeProbability {
                                    genotype: genotype.to_string(),
                                    label: genotype_label(mode, genotype),
                                    prob,
                                    at_risk: is_at_risk(mode, genotype),
                                    carrier: is_carrier(mode, genotype),
                                }
                            })
                            .collect();
                    let carrier_risk = posteriors
                        .iter()
                        .filter(|g| g.carrier)
                        .map(|g| g.prob)
                        .sum();
                    Some(TargetReport {
                        id: id.clone(),
                        posteriors,
                        carrier_risk,
                    })
                }
                _ => None,
            };

            let couple = match (target_id.as_ref(), target_person, partner.as_ref()) {
                _ if current.too_complex => None,
                (Some(t), Some(tp), Some(p)) if !current.joint.is_empty() => Some(CoupleReport {
                    partner_id: p.id.clone(),
                    child_risk: child_risk_for(
                        mode,
                        &config,
                        &current.joint,
                        shared_child_mother(persons, t, &p.id),
                        tp,
                        p,
                    ),
                }),
                _ => None,
            };

            let truncation_reason = current
                .truncation_reason
                .clone()
                .or_else(|| strict.truncation_reason.clone());
            let explanation = if too_complex {
                format!(
                    "{} No verdict is claimed for this model.",
                    truncation_reason
                        .clone()
                        .unwrap_or_else(|| "The exact answer is too large to compute.".to_string())
                )
            } else {
                explanation_for(
                    status,
                    strict_feasible,
                    &conflicts,
                    // The sentence is about full penetrance, so it quotes the
                    // strict count, not the relaxed one the report carries.
                    strict.valid_assignments,
                    mode,
                    persons,
                    &config,
                    caveat,
                )
            };

            ModeReport {
                mode,
                status,
                strict_feasible,
                current_feasible,
                conflicts,
                explanation,
                valid_assignments: current.valid_assignments,
                truncated: current.truncated || strict.truncated,
                truncation_reason,
                log_likelihood: likelihood_log_z,
                individuals,
                target,
                couple,
            }
        })
        .collect();

    if persons.len() < 2 {
        warnings.push("Add at least two people to screen the inheritance models.".to_string());
    }

    // Posterior over inheritance models with equal priors. A mode the same
    // report marks RuledOut has no weight even when the core-only likelihood is
    // finite: the posterior and the verdict must tell the same story.
    let mut max_log = f64::NEG_INFINITY;
    for report in &mode_reports {
        if report.current_feasible
            && report.log_likelihood.is_finite()
            && report.log_likelihood > max_log
        {
            max_log = report.log_likelihood;
        }
    }
    let scaled: Vec<(InheritanceMode, f64)> = mode_reports
        .iter()
        .map(|r| {
            let weight = if r.current_feasible && r.log_likelihood.is_finite() {
                (r.log_likelihood - max_log).exp()
            } else {
                0.0
            };
            (r.mode, weight)
        })
        .collect();
    let total_weight: f64 = scaled.iter().map(|(_, w)| w).sum();
    let model_posterior: Vec<ModePosterior> = scaled
        .into_iter()
        .map(|(mode, weight)| ModePosterior {
            mode,
            weight: if total_weight > 0.0 {
                weight / total_weight
            } else {
                0.0
            },
        })
        .collect();

    // The selected person's own evidence, normalised across the models the
    // family has not ruled out. Someone outside the connected structure has no
    // segregation evidence, so their weights are uniform over the feasible
    // models. This is deliberately not computed for everyone: each score costs
    // a full solve, and the value is only shown on the open screen.
    let mut target_model_posterior: Vec<TargetModelPosterior> = Vec::new();
    if let (Some(target), Some(target_person)) = (target_id.as_ref(), target_person) {
        let informative = core.contains(target);
        let entries: Vec<(InheritanceMode, f64)> = modes
            .iter()
            .enumerate()
            .map(|(index, &mode)| {
                // "The models the family has not ruled out" is the documented
                // gate, so a ruled-out mode gets no weight even when the
                // core-only likelihood is finite.
                let feasible = mode_reports[index].current_feasible;
                let log_evidence = if !feasible {
                    f64::NEG_INFINITY
                } else if informative {
                    target_logs.get(index).copied().unwrap_or(f64::NEG_INFINITY)
                } else {
                    0.0
                };
                (mode, log_evidence)
            })
            .collect();
        let mut max_log = f64::NEG_INFINITY;
        for (_, log_evidence) in &entries {
            if log_evidence.is_finite() && *log_evidence > max_log {
                max_log = *log_evidence;
            }
        }
        let scaled: Vec<(InheritanceMode, f64)> = entries
            .iter()
            .map(|(mode, log_evidence)| {
                let weight = if log_evidence.is_finite() {
                    (*log_evidence - max_log).exp()
                } else {
                    0.0
                };
                (*mode, weight)
            })
            .collect();
        let total: f64 = scaled.iter().map(|(_, weight)| *weight).sum();
        target_model_posterior.push(TargetModelPosterior {
            id: target.clone(),
            label: target_person.label.clone(),
            informative,
            posterior: scaled
                .into_iter()
                .map(|(mode, weight)| IndividualModePosterior {
                    mode,
                    weight: if total > 0.0 { weight / total } else { 0.0 },
                })
                .collect(),
        });
    }

    AnalysisReport {
        schema_version: 1,
        modes: mode_reports,
        warnings,
        individuals: persons
            .iter()
            .map(|p| crate::model::PersonSummary {
                id: p.id.clone(),
                label: p.label.clone(),
            })
            .collect(),
        model_posterior,
        target_model_posterior,
    }
}

/// Screen a pedigree for the live-update summary: verdict, score and target risk.
///
/// The same exact inference as `analyze_pedigree`, without the work only the
/// full report reads: no conflict attribution, no valid-assignment count, no
/// leave-one-out evidence and no couple joint. The likelihood, verdict and
/// focused person's carrier risk match the full report exactly.
pub fn analyze_pedigree_lean(input: &PedigreeInput) -> LeanReport {
    if input.schema_version != 1 {
        return LeanReport {
            target_id: None,
            modes: Vec::new(),
        };
    }
    let normalised = crate::validate::normalise_parent_sexes(&input.persons);
    let persons: &[Person] = &normalised;
    let config = input.config.clamped();
    let modes: Vec<InheritanceMode> = match &input.target_modes {
        Some(list) if !list.is_empty() => list.clone(),
        _ => InheritanceMode::ALL.to_vec(),
    };
    let couple_keys = collect_couple_keys(input, persons);
    let same_genotype_pairs =
        collect_same_genotype_pairs(persons, input.couples.as_deref().unwrap_or_default());
    let evidence = collect_evidence(input, persons);
    let target_id = input
        .target_individual_id
        .as_ref()
        .filter(|id| !id.is_empty() && persons.iter().any(|p| &p.id == *id))
        .cloned();
    let target_person = target_id
        .as_ref()
        .and_then(|id| persons.iter().find(|p| &p.id == id));
    let core = core_phenotype_ids(persons, &couple_keys);
    let non_core: HashSet<&str> = persons
        .iter()
        .filter(|p| !core.contains(&p.id))
        .map(|p| p.id.as_str())
        .collect();

    let strict_config = config.strict();
    let config_is_strict = config.is_strict();

    let modes_out: Vec<LeanModeSummary> = modes
        .iter()
        .map(|&mode| {
            let mut current_options = EnumOptions::empty();
            current_options.evidence = &evidence;
            current_options.same_genotype_pairs = same_genotype_pairs.clone();
            current_options.skip_counts = true;
            if let Some(id) = target_id.as_ref() {
                current_options.accumulate = vec![id.clone()];
            } else {
                current_options.likelihood_only = true;
            }
            let current = solve_mode(mode, persons, &config, &current_options);

            let (strict_feasible, strict_too_complex) = if config_is_strict {
                (current.log_z.is_finite(), current.too_complex)
            } else {
                let mut strict_options = EnumOptions::empty();
                strict_options.evidence = &evidence;
                strict_options.same_genotype_pairs = same_genotype_pairs.clone();
                strict_options.likelihood_only = true;
                strict_options.skip_counts = true;
                let strict = solve_mode(mode, persons, &strict_config, &strict_options);
                (strict.log_z.is_finite(), strict.too_complex)
            };

            let current_feasible = current.log_z.is_finite();
            let too_complex = current.too_complex || strict_too_complex;
            let status = if too_complex {
                ModeStatus::TooComplex
            } else if !current_feasible {
                ModeStatus::RuledOut
            } else if strict_feasible {
                ModeStatus::Compatible
            } else {
                ModeStatus::PossibleWithIncompletePenetranceOrDeNovo
            };

            let likelihood_log_z = if non_core.is_empty() {
                current.log_z
            } else {
                let mut options = EnumOptions::empty();
                options.ignore_phenotypes = non_core.clone();
                options.evidence = &evidence;
                options.likelihood_only = true;
                options.skip_counts = true;
                options.same_genotype_pairs = same_genotype_pairs.clone();
                solve_mode(mode, persons, &config, &options).log_z
            };

            let marginal_total = if current.marginals_normalized {
                1.0
            } else {
                current.z
            };
            let carrier_risk = match (target_id.as_ref(), target_person) {
                (Some(id), Some(person)) => Some(
                    posterior_for(mode, person, current.marginals.get(id), marginal_total)
                        .carrier_risk,
                ),
                _ => None,
            };

            LeanModeSummary {
                mode,
                status,
                log_likelihood: likelihood_log_z,
                carrier_risk,
            }
        })
        .collect();

    LeanReport {
        target_id,
        modes: modes_out,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(
        id: &str,
        sex: Sex,
        affected: Option<bool>,
        mother: Option<&str>,
        father: Option<&str>,
    ) -> Person {
        Person {
            id: id.to_string(),
            label: id.to_string(),
            sex,
            affected,
            obligate_carrier: false,
            deceased: false,
            mother_id: mother.map(str::to_string),
            father_id: father.map(str::to_string),
            generation: None,
            twin_id: None,
            twin_zygosity: None,
        }
    }

    #[test]
    fn only_mz_twins_count_as_core_evidence_without_parents() {
        let twin = |id: &str, twin_id: &str, zygosity: crate::model::TwinZygosity| {
            let mut person = p(id, Sex::Male, Some(true), None, None);
            person.twin_id = Some(twin_id.to_string());
            person.twin_zygosity = Some(zygosity);
            person
        };
        let dz = [
            twin("T1", "T2", crate::model::TwinZygosity::DZ),
            twin("T2", "T1", crate::model::TwinZygosity::DZ),
        ];
        assert!(core_phenotype_ids(&dz, &[]).is_empty());
        let mz = [
            twin("T1", "T2", crate::model::TwinZygosity::MZ),
            twin("T2", "T1", crate::model::TwinZygosity::MZ),
        ];
        let core = core_phenotype_ids(&mz, &[]);
        assert!(core.contains("T1") && core.contains("T2"));
    }

    #[test]
    fn assignment_counts_stop_at_the_double_limit() {
        assert_eq!(format_assignments(1234), "1,234");
        assert_eq!(format_assignments((1 << 53) - 1), "9,007,199,254,740,991");
        // At 2^53 the TypeScript engine's double can no longer name the
        // count, so both explanations stop quoting digits there.
        assert_eq!(format_assignments(1 << 53), "> 9e15");
        assert_eq!(format_assignments(u64::MAX), "> 9e15");
    }

    #[test]
    fn percent_formatting_matches_the_typescript_reference() {
        // The grid is written by `web/src/utils/percent.test.ts`: every
        // k/10000 value and the string the browser's `toFixed` produces. Ties
        // are where Rust's half-to-even and JS's half-away-from-zero differ.
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/percent-grid.json");
        let text =
            std::fs::read_to_string(&path).expect("percent-grid.json is written by the web suite");
        let grid: Vec<serde_json::Value> =
            serde_json::from_str(&text).expect("the percentage grid is valid JSON");
        assert_eq!(grid.len(), 10_001);
        for entry in grid {
            let value = entry["value"].as_f64().unwrap();
            let expected = entry["expected"].as_str().unwrap();
            assert_eq!(pct(value), expected, "pct({value})");
        }
    }

    #[test]
    fn a_refused_query_keeps_the_core_only_likelihood() {
        // P0 is an affected mother, C0 her affected son, P1 an unrelated woman
        // declared as P0's partner. The couple's joint query is 3 * 3 = 9
        // entries, over the cap (8), while the likelihood factors fit it (the
        // X-linked mother-son transmission is 3 * 2 = 6). So the X-linked
        // modes are TooComplex after their likelihood was already computed:
        // the partial answer must keep that value, not reset it with the
        // refused query.
        let persons = vec![
            p("P0", Sex::Female, Some(true), None, None),
            p("P1", Sex::Female, Some(false), None, None),
            p("C0", Sex::Male, Some(true), Some("P0"), None),
        ];
        let input = PedigreeInput {
            schema_version: 1,
            persons,
            config: SolverConfig::default(),
            target_modes: None,
            target_individual_id: Some("P0".to_string()),
            target_partner_id: Some("P1".to_string()),
            couples: Some(vec![vec!["P0".to_string(), "P1".to_string()]]),
            marker_evidence: None,
        };
        let report = analyze_pedigree_with(
            &input,
            AnalyzeOptions {
                max_factor_entries: 8,
                ..AnalyzeOptions::default()
            },
        );
        let xd = report
            .modes
            .iter()
            .find(|mode| mode.mode == InheritanceMode::XLinkedDominant)
            .expect("every mode is reported");
        assert_eq!(xd.status, ModeStatus::TooComplex);
        assert!(
            xd.truncation_reason
                .as_deref()
                .unwrap_or_default()
                .contains("memory cap"),
            "reason: {:?}",
            xd.truncation_reason
        );
        // The same chart without the query, under the same cap: its
        // likelihood is the core-only value the refused query has to keep.
        // Comparing the exact number (not merely "finite") fails if the
        // refusal path resets it to 0.
        let plain = analyze_pedigree_with(
            &PedigreeInput {
                target_individual_id: None,
                target_partner_id: None,
                couples: None,
                ..input.clone()
            },
            AnalyzeOptions {
                max_factor_entries: 8,
                ..AnalyzeOptions::default()
            },
        );
        let plain_xd = plain
            .modes
            .iter()
            .find(|mode| mode.mode == InheritanceMode::XLinkedDominant)
            .expect("every mode is reported");
        assert!(
            plain_xd.log_likelihood.is_finite() && plain_xd.log_likelihood < 0.0,
            "a distinctive value, not the 0 default: {}",
            plain_xd.log_likelihood
        );
        assert_eq!(xd.log_likelihood, plain_xd.log_likelihood);
        // And the posterior agrees with the verdict: a too-complex mode keeps
        // the weight its likelihood earned.
        let weight = |report: &AnalysisReport| {
            report
                .model_posterior
                .iter()
                .find(|entry| entry.mode == InheritanceMode::XLinkedDominant)
                .map(|entry| entry.weight)
                .unwrap()
        };
        assert_eq!(weight(&report), weight(&plain));
    }

    #[test]
    fn an_unsupported_schema_version_is_refused_not_analysed() {
        // The public API can be called with any version, not only through the
        // JSON wrapper. A v2 payload must not come back as a v1-stamped report.
        let input = PedigreeInput {
            schema_version: 2,
            persons: vec![p("A", Sex::Female, Some(true), None, None)],
            config: SolverConfig::default(),
            target_modes: None,
            target_individual_id: None,
            target_partner_id: None,
            couples: None,
            marker_evidence: None,
        };
        let report = analyze_pedigree(&input);
        assert_eq!(report.schema_version, 2, "the report must not claim v1");
        assert!(report.modes.is_empty(), "no model may be screened");
        assert_eq!(
            report.warnings,
            ["Unsupported schema_version 2. This build reads version 1."]
        );
    }

    #[test]
    fn empty_parent_ids_are_not_links_in_graph_lookups() {
        // An empty parent id is absent, not a reference to a person whose id
        // is "". Every graph lookup must agree on that.
        let ghost = p("", Sex::Unknown, Some(false), None, None);
        let father = p("F", Sex::Male, Some(false), None, None);
        let child = p("C", Sex::Male, Some(true), Some(""), Some("F"));
        let persons = vec![ghost, father, child];
        assert!(partners_of(&persons, &[], "F").is_empty());
        assert!(shared_child_mother(&persons, "", "F").is_none());
        assert!(!core_phenotype_ids(&persons, &[]).contains(""));
        assert!(specific_hint(
            InheritanceMode::AutosomalDominant,
            &persons,
            &["C".to_string()]
        )
        .is_none());
    }

    #[test]
    fn an_exhausted_relaxation_budget_returns_the_affected_fallback() {
        // Two independent dominant contradictions: no single relaxed phenotype
        // can explain both, so a small budget runs out during the single stage.
        let persons = vec![
            p("F1", Sex::Male, Some(false), None, None),
            p("M1", Sex::Female, Some(false), None, None),
            p("C1", Sex::Male, Some(true), Some("M1"), Some("F1")),
            p("F2", Sex::Male, Some(false), None, None),
            p("M2", Sex::Female, Some(false), None, None),
            p("C2", Sex::Male, Some(true), Some("M2"), Some("F2")),
        ];
        let config = SolverConfig::default();
        let strict = config.strict();
        let attribution = find_conflicts(
            InheritanceMode::AutosomalDominant,
            &persons,
            &strict,
            f64::NEG_INFINITY,
            &[],
            2,
            &[],
        );
        assert_eq!(attribution.caveat, ConflictCaveat::BudgetExhausted);
        assert_eq!(attribution.ids, vec!["C1".to_string(), "C2".to_string()]);
        let text = explanation_for(
            ModeStatus::RuledOut,
            false,
            &attribution.ids,
            0,
            InheritanceMode::AutosomalDominant,
            &persons,
            &config,
            attribution.caveat,
        );
        assert!(text.contains("conflict attribution is approximate"));
    }

    #[test]
    fn a_skipped_pair_search_says_so() {
        // Five independent dominant contradictions: no single relaxed
        // phenotype can explain them all, and 15 people is above the pairwise
        // search cap, so no pair is even tested.
        let mut persons = Vec::new();
        for k in 0..5 {
            let father = format!("F{k}");
            let mother = format!("M{k}");
            let child = format!("C{k}");
            persons.push(p(&father, Sex::Male, Some(false), None, None));
            persons.push(p(&mother, Sex::Female, Some(false), None, None));
            persons.push(p(
                &child,
                Sex::Male,
                Some(true),
                Some(&mother),
                Some(&father),
            ));
        }
        let config = SolverConfig::default();
        let strict = config.strict();
        let attribution = find_conflicts(
            InheritanceMode::AutosomalDominant,
            &persons,
            &strict,
            f64::NEG_INFINITY,
            &[],
            MAX_RELAXATIONS,
            &[],
        );
        assert_eq!(attribution.caveat, ConflictCaveat::SizeCapped);
        let text = explanation_for(
            ModeStatus::RuledOut,
            false,
            &attribution.ids,
            0,
            InheritanceMode::AutosomalDominant,
            &persons,
            &config,
            attribution.caveat,
        );
        assert!(text.contains("too large for the pairwise search"), "{text}");
        assert!(!text.contains("relaxation budget"), "{text}");
    }

    #[test]
    fn a_marker_only_contradiction_is_not_blamed_on_the_phenotypes() {
        // Both parents carry no disease allele while the child is homozygous
        // for it: with an error-free marker call no assignment satisfies the
        // evidence. Every phenotype is unknown, so the phenotypes alone are
        // consistent and the explanation must blame the marker calls.
        let persons = vec![
            p("F", Sex::Male, None, None, None),
            p("M", Sex::Female, None, None, None),
            p("C", Sex::Male, None, Some("M"), Some("F")),
        ];
        let input = PedigreeInput {
            schema_version: 1,
            persons,
            config: SolverConfig::default(),
            target_modes: Some(vec![InheritanceMode::AutosomalRecessive]),
            target_individual_id: None,
            target_partner_id: None,
            couples: None,
            marker_evidence: Some(vec![crate::model::MarkerEvidence {
                marker_id: Some("rs-test".to_string()),
                observed_dosages: HashMap::from([
                    ("F".to_string(), 0),
                    ("M".to_string(), 0),
                    ("C".to_string(), 2),
                ]),
                error_rate: 0.0,
                error_rates: None,
                likelihoods: None,
            }]),
        };
        let report = analyze_pedigree_with(&input, AnalyzeOptions::default());
        let ar = report
            .modes
            .iter()
            .find(|mode| mode.mode == InheritanceMode::AutosomalRecessive)
            .expect("every mode is reported");
        assert_eq!(ar.status, ModeStatus::RuledOut);
        assert!(
            !ar.explanation.contains("The observed phenotypes force"),
            "{}",
            ar.explanation
        );
        assert!(
            ar.explanation.contains("marker calls"),
            "{}",
            ar.explanation
        );
    }

    #[test]
    fn the_lean_screen_matches_the_full_report_for_every_preset() {
        for preset in crate::presets::presets() {
            let input = PedigreeInput {
                schema_version: 1,
                persons: preset.persons.clone(),
                config: preset.config,
                target_modes: None,
                target_individual_id: Some(preset.proband_id.to_string()),
                target_partner_id: None,
                couples: None,
                marker_evidence: None,
            };
            let full = analyze_pedigree(&input);
            let lean = analyze_pedigree_lean(&input);
            assert_eq!(lean.target_id.as_deref(), Some(preset.proband_id));
            assert_eq!(lean.modes.len(), full.modes.len(), "{}", preset.id);
            for (summary, mode) in lean.modes.iter().zip(full.modes.iter()) {
                assert_eq!(summary.mode, mode.mode, "{}", preset.id);
                assert_eq!(summary.status, mode.status, "{}", preset.id);
                match (summary.log_likelihood, mode.log_likelihood) {
                    (a, b) if !a.is_finite() || !b.is_finite() => {
                        assert_eq!(a.is_infinite(), b.is_infinite(), "{}", preset.id);
                        assert_eq!(a.is_sign_negative(), b.is_sign_negative(), "{}", preset.id);
                    }
                    (a, b) => assert!((a - b).abs() <= 1e-12, "{}: {a} vs {b}", preset.id),
                }
                let risk = mode
                    .target
                    .as_ref()
                    .map(|target| target.carrier_risk)
                    .or_else(|| {
                        mode.individuals
                            .iter()
                            .find(|person| person.id == preset.proband_id)
                            .map(|person| person.carrier_risk)
                    });
                match (summary.carrier_risk, risk) {
                    (Some(a), Some(b)) => {
                        assert!((a - b).abs() <= 1e-12, "{}: {a} vs {b}", preset.id)
                    }
                    (None, None) => {}
                    (a, b) => panic!("{}: lean carrier risk {a:?} vs full {b:?}", preset.id),
                }
            }

            let mut untargeted = input.clone();
            untargeted.target_individual_id = None;
            let lean = analyze_pedigree_lean(&untargeted);
            assert!(lean.target_id.is_none());
            assert!(lean.modes.iter().all(|mode| mode.carrier_risk.is_none()));
        }
    }
}

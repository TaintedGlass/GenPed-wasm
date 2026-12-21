//! Genotype spaces, priors, transmission and phenotype weights.
//!
//! This is the Rust counterpart of `web/src/engine/genetics.ts`. The genotype
//! strings are the same, so the fixtures written by the TypeScript suite are
//! read by the Rust suite unchanged.

use crate::model::{InheritanceMode, Sex, SolverConfig};

/// The genotype space a person can hold.
///
/// A person whose sex is *unknown* gets both spaces. Guessing a sex instead
/// would silently change the answer: treating an unknown-sex person as female
/// would rule out X-linked recessive inheritance for a pedigree whose
/// unknown-sex individual is in fact male.
pub fn genotypes_for(mode: InheritanceMode, sex: Sex) -> Vec<&'static str> {
    match mode {
        InheritanceMode::AutosomalDominant | InheritanceMode::AutosomalRecessive => {
            vec!["AA", "Aa", "aa"]
        }
        InheritanceMode::XLinkedDominant | InheritanceMode::XLinkedRecessive => match sex {
            Sex::Male => vec!["AY", "aY"],
            Sex::Female => vec!["AA", "Aa", "aa"],
            Sex::Unknown => vec!["AY", "aY", "AA", "Aa", "aa"],
        },
        InheritanceMode::YLinked => match sex {
            Sex::Female => vec!["--"],
            Sex::Male => vec!["AY", "aY"],
            Sex::Unknown => vec!["--", "AY", "aY"],
        },
        InheritanceMode::Mitochondrial => vec!["A", "a"],
    }
}

/// The sex a genotype implies, for the models where sex changes the genotype.
pub fn sex_of_genotype(mode: InheritanceMode, genotype: &str) -> Option<Sex> {
    match mode {
        InheritanceMode::XLinkedDominant | InheritanceMode::XLinkedRecessive => {
            if genotype.contains('Y') {
                Some(Sex::Male)
            } else {
                Some(Sex::Female)
            }
        }
        InheritanceMode::YLinked => {
            if genotype == "--" {
                Some(Sex::Female)
            } else {
                Some(Sex::Male)
            }
        }
        // Spelled out, not `_`, so a new mode cannot silently inherit "sex
        // does not change the genotype".
        InheritanceMode::AutosomalDominant
        | InheritanceMode::AutosomalRecessive
        | InheritanceMode::Mitochondrial => None,
    }
}

/// Copies of the disease allele a genotype holds, as an assay reports them.
///
/// `None` means the model gives this person no locus at all (a female in a
/// Y-linked model), so a call cannot constrain them. Matches
/// `diseaseCopiesFor` in `web/src/engine/evidence.ts`.
pub fn disease_copies_for(mode: InheritanceMode, genotype: &str) -> Option<u8> {
    match mode {
        InheritanceMode::AutosomalDominant | InheritanceMode::AutosomalRecessive => {
            Some(genotype.chars().filter(|c| *c == 'a').count() as u8)
        }
        InheritanceMode::XLinkedDominant | InheritanceMode::XLinkedRecessive => match genotype {
            "AY" => Some(0),
            "aY" => Some(1),
            other => Some(other.chars().filter(|c| *c == 'a').count() as u8),
        },
        InheritanceMode::YLinked => match genotype {
            "--" => None,
            "AY" => Some(0),
            "aY" => Some(1),
            _ => None,
        },
        InheritanceMode::Mitochondrial => match genotype {
            "A" => Some(0),
            "a" => Some(1),
            _ => None,
        },
    }
}

/// Distinct disease-allele dosages this person could carry, matching the
/// reference engine. Two genotypes can share one dosage (an unknown-sex
/// X-linked person: `AY` and `AA` both carry zero), so spreading over
/// genotypes would double-count that dosage class.
fn admissible_dosages(mode: InheritanceMode, sex: Sex) -> Vec<u8> {
    let mut seen: Vec<u8> = Vec::new();
    for genotype in genotypes_for(mode, sex) {
        if let Some(copies) = disease_copies_for(mode, genotype) {
            if !seen.contains(&copies) {
                seen.push(copies);
            }
        }
    }
    seen.sort_unstable();
    seen
}

/// Clamp a user-supplied error rate into `[0, 0.5]`.
pub fn normalise_error_rate(error_rate: f64) -> f64 {
    if !error_rate.is_finite() || error_rate <= 0.0 {
        0.0
    } else {
        error_rate.min(0.5)
    }
}

/// Likelihood of an observed dosage given one genotype, with a per-call error.
///
/// A matching call keeps mass `1 - ε`; a mismatch spreads `ε` over the other
/// dosages the model allows, so each person's column sums to one.
pub fn dosage_likelihood(
    mode: InheritanceMode,
    sex: Sex,
    genotype: &str,
    observed: u8,
    error_rate: f64,
) -> f64 {
    let Some(expected) = disease_copies_for(mode, genotype) else {
        return 1.0;
    };
    let admissible = admissible_dosages(mode, sex_of_genotype(mode, genotype).unwrap_or(sex));
    // A call written in diploid form ("GG") at a locus the model gives this
    // person only one copy says "as many as possible", not "an impossible
    // dosage": reading it as the largest admissible value keeps a formatting
    // choice from ruling the model out.
    let observed = admissible
        .last()
        .map(|&max| observed.min(max))
        .unwrap_or(observed);
    let error = normalise_error_rate(error_rate);
    if expected == observed {
        return 1.0 - error;
    }
    error / (admissible.len().saturating_sub(1).max(1) as f64)
}

/// Likelihood from a direct table for one genotype, or `None` when the table
/// has no usable entry: no locus for this person, a missing index, or a value
/// that is not finite and non-negative. Indices are meaningful, so an unusable
/// value is dropped at its own position rather than shifting later values.
fn table_likelihood(mode: InheritanceMode, genotype: &str, values: &[f64]) -> Option<f64> {
    let copies = disease_copies_for(mode, genotype)? as usize;
    let value = *values.get(copies)?;
    (value.is_finite() && value >= 0.0).then_some(value)
}

/// This record's likelihood for one person, or `None` when it observes nothing.
fn record_likelihood(
    mode: InheritanceMode,
    sex: Sex,
    genotype: &str,
    record: &crate::model::MarkerEvidence,
    person_id: &str,
) -> Option<f64> {
    if let Some(values) = record
        .likelihoods
        .as_ref()
        .and_then(|tables| tables.get(person_id))
    {
        return table_likelihood(mode, genotype, values);
    }
    let dosage = record.observed_dosages.get(person_id)?;
    // A per-person rate wins over the batch rate: it is what the assay
    // actually reported for this call.
    let rate = record
        .error_rates
        .as_ref()
        .and_then(|rates| rates.get(person_id).copied())
        .unwrap_or(record.error_rate);
    Some(dosage_likelihood(mode, sex, genotype, *dosage, rate))
}

/// Joint likelihood of one latent genotype against every declared marker.
///
/// Each marker is one independent observation of the same allele count, so the
/// likelihoods multiply. No markers is a factor of one, which leaves the
/// phenotype as the only evidence, exactly as before the feature existed.
pub fn evidence_likelihood(
    mode: InheritanceMode,
    sex: Sex,
    genotype: &str,
    evidence: &[crate::model::MarkerEvidence],
    person_id: &str,
) -> f64 {
    evidence
        .iter()
        .filter_map(|record| record_likelihood(mode, sex, genotype, record, person_id))
        .product()
}

/// `evidence_likelihood` in log space.
///
/// The linear product underflows once enough markers multiply together (1100
/// at error 0.5 is below the smallest double), so the solver's underflow
/// fallback reads this instead: a sum of logs stays representable.
pub fn log_evidence_likelihood(
    mode: InheritanceMode,
    sex: Sex,
    genotype: &str,
    evidence: &[crate::model::MarkerEvidence],
    person_id: &str,
) -> f64 {
    evidence
        .iter()
        .map(
            |record| match record_likelihood(mode, sex, genotype, record, person_id) {
                Some(value) if value > 0.0 => value.ln(),
                Some(_) => f64::NEG_INFINITY,
                None => 0.0,
            },
        )
        .sum()
}

/// Does this genotype express the disease phenotype?
pub fn is_at_risk(mode: InheritanceMode, genotype: &str) -> bool {
    match mode {
        InheritanceMode::AutosomalDominant => genotype.contains('a'),
        InheritanceMode::AutosomalRecessive => genotype == "aa",
        InheritanceMode::XLinkedDominant => {
            if sex_of_genotype(mode, genotype) == Some(Sex::Male) {
                genotype == "aY"
            } else {
                genotype.contains('a')
            }
        }
        InheritanceMode::XLinkedRecessive => {
            if sex_of_genotype(mode, genotype) == Some(Sex::Male) {
                genotype == "aY"
            } else {
                genotype == "aa"
            }
        }
        InheritanceMode::YLinked => genotype == "aY",
        InheritanceMode::Mitochondrial => genotype == "a",
    }
}

pub fn has_disease_allele(mode: InheritanceMode, genotype: &str) -> bool {
    match mode {
        InheritanceMode::Mitochondrial => genotype == "a",
        InheritanceMode::YLinked => genotype == "aY",
        // Spelled out, not `_`, so a new mode cannot silently inherit the
        // diploid reading.
        InheritanceMode::AutosomalDominant
        | InheritanceMode::AutosomalRecessive
        | InheritanceMode::XLinkedDominant
        | InheritanceMode::XLinkedRecessive => genotype.contains('a'),
    }
}

pub fn is_carrier(mode: InheritanceMode, genotype: &str) -> bool {
    has_disease_allele(mode, genotype) && !is_at_risk(mode, genotype)
}

/// The display label for a genotype.
pub fn genotype_label(mode: InheritanceMode, genotype: &str) -> String {
    match mode {
        InheritanceMode::AutosomalDominant | InheritanceMode::AutosomalRecessive => {
            genotype.to_string()
        }
        InheritanceMode::XLinkedDominant | InheritanceMode::XLinkedRecessive => match genotype {
            "AY" => "X\u{1d2c}Y".to_string(),
            "aY" => "X\u{1d43}Y".to_string(),
            "AA" => "X\u{1d2c}X\u{1d2c}".to_string(),
            "Aa" => "X\u{1d2c}X\u{1d43}".to_string(),
            "aa" => "X\u{1d43}X\u{1d43}".to_string(),
            other => other.to_string(),
        },
        InheritanceMode::YLinked => match genotype {
            "--" => "\u{2014}".to_string(),
            "AY" => "Y\u{1d2c}".to_string(),
            "aY" => "Y\u{1d43}".to_string(),
            other => other.to_string(),
        },
        InheritanceMode::Mitochondrial => match genotype {
            "A" => "mt\u{1d2c}".to_string(),
            "a" => "mt\u{1d43}".to_string(),
            other => other.to_string(),
        },
    }
}

/// Prior probability of a founder genotype.
///
/// With a founder inbreeding coefficient F the diploid prior is
/// P(AA) = p² + pqF, P(Aa) = 2pq(1−F), P(aa) = q² + pqF, which sums to one for
/// any F in [0, 1] (F = 0 is plain Hardy–Weinberg). F describes the founders'
/// own inbreeding only: a non-founder's shared ancestry is already integrated
/// by the exact loop elimination, so applying F again would double-count it.
///
/// X-linked males are hemizygous, so F leaves their p/q prior alone; Y-linked
/// and mitochondrial founders have a single copy and are unchanged too. For an
/// unknown-sex person in a sex-linked model F applies to the female genotypes
/// only, so the mixture still sums to two before the caller halves it.
fn founder_prior(mode: InheritanceMode, sex: Sex, genotype: &str, q: f64, f: f64) -> f64 {
    let p = 1.0 - q;
    let f = f.clamp(0.0, 1.0);
    let pq = p * q;
    let diploid = |g: &str| match g {
        "AA" => p * p + pq * f,
        "Aa" => 2.0 * pq * (1.0 - f),
        _ => q * q + pq * f,
    };
    match mode {
        InheritanceMode::AutosomalDominant | InheritanceMode::AutosomalRecessive => {
            diploid(genotype)
        }
        InheritanceMode::XLinkedDominant | InheritanceMode::XLinkedRecessive => match sex {
            Sex::Male => {
                if genotype == "AY" {
                    p
                } else {
                    q
                }
            }
            Sex::Female => diploid(genotype),
            // Unknown sex: the mixture of the two sex-specific priors, with F
            // on the female reading only. The caller halves it, because the
            // mixture sums to two.
            Sex::Unknown => match genotype {
                "AY" => p,
                "aY" => q,
                _ => diploid(genotype),
            },
        },
        InheritanceMode::YLinked => match sex {
            Sex::Male => {
                if genotype == "AY" {
                    p
                } else {
                    q
                }
            }
            Sex::Female => {
                if genotype == "--" {
                    1.0
                } else {
                    0.0
                }
            }
            Sex::Unknown => match genotype {
                "--" => 1.0,
                "AY" => p,
                _ => q,
            },
        },
        InheritanceMode::Mitochondrial => {
            if genotype == "A" {
                p
            } else {
                q
            }
        }
    }
}

/// Allele frequency passed by one parent, before mutation.
fn pass_probs(genotype: Option<&str>, q: f64) -> (f64, f64) {
    match genotype {
        None => (1.0 - q, q),
        Some("AA") | Some("A") | Some("AY") => (1.0, 0.0),
        Some("aa") | Some("a") | Some("aY") => (0.0, 1.0),
        Some("Aa") => (0.5, 0.5),
        Some(_) => (0.5, 0.5),
    }
}

fn mutate(probs: (f64, f64), mu: f64) -> (f64, f64) {
    if mu <= 0.0 {
        return probs;
    }
    (
        (1.0 - mu) * probs.0 + mu * probs.1,
        (1.0 - mu) * probs.1 + mu * probs.0,
    )
}

fn autosomal_key(a: char, b: char) -> &'static str {
    match (a, b) {
        ('A', 'A') => "AA",
        ('a', 'a') => "aa",
        _ => "Aa",
    }
}

/// P(child genotype | parents), including de novo mutation in the transmitted
/// allele.
pub fn transmission(
    mode: InheritanceMode,
    child_genotype: &str,
    mother_genotype: Option<&str>,
    father_genotype: Option<&str>,
    config: &SolverConfig,
) -> f64 {
    let mu = config.de_novo_rate;
    let q = config.allele_freq_q;

    match mode {
        InheritanceMode::AutosomalDominant | InheritanceMode::AutosomalRecessive => {
            let m = mutate(pass_probs(mother_genotype, q), mu);
            let f = mutate(pass_probs(father_genotype, q), mu);
            let pairs = [('A', 'A'), ('A', 'a'), ('a', 'A'), ('a', 'a')];
            let mut prob = 0.0;
            for (x, y) in pairs {
                if autosomal_key(x, y) == child_genotype {
                    prob += match (x, y) {
                        ('A', 'A') => m.0 * f.0,
                        ('A', 'a') => m.0 * f.1,
                        ('a', 'A') => m.1 * f.0,
                        _ => m.1 * f.1,
                    };
                }
            }
            prob
        }
        InheritanceMode::XLinkedDominant | InheritanceMode::XLinkedRecessive => {
            let m = mutate(pass_probs(mother_genotype, q), mu);
            if sex_of_genotype(mode, child_genotype) == Some(Sex::Male) {
                return match child_genotype {
                    "AY" => m.0,
                    "aY" => m.1,
                    _ => 0.0,
                };
            }
            let f = mutate(pass_probs(father_genotype, q), mu);
            match child_genotype {
                "AA" => m.0 * f.0,
                "Aa" => m.0 * f.1 + m.1 * f.0,
                "aa" => m.1 * f.1,
                _ => 0.0,
            }
        }
        InheritanceMode::YLinked => {
            // A female carries no Y chromosome, so she transmits no Y allele.
            if child_genotype == "--" {
                return 1.0;
            }
            if child_genotype != "AY" && child_genotype != "aY" {
                return 0.0;
            }
            // The Y comes from the father. When the father is absent from the
            // pedigree his Y is unknown, not impossible, so the son draws from
            // the population prior, mutated as every other mode mutates a
            // missing parent's allele.
            let father = father_genotype.filter(|g| *g != "--");
            let f = match father {
                None => mutate(pass_probs(None, q), mu),
                Some(g) => mutate(pass_probs(Some(g), q), mu),
            };
            if child_genotype == "AY" {
                f.0
            } else {
                f.1
            }
        }
        InheritanceMode::Mitochondrial => {
            if child_genotype != "A" && child_genotype != "a" {
                return 0.0;
            }
            // Mitochondria come from the mother only. When the mother is
            // absent her mtDNA is unknown, not impossible.
            let m = mutate(pass_probs(mother_genotype, q), mu);
            if child_genotype == "A" {
                m.0
            } else {
                m.1
            }
        }
    }
}

/// The founder prior for one genotype, exposed for the inference engine.
/// `founder_inbreeding` is F: pass 0.0 for unrelated founders.
pub fn founder_prior_for(
    mode: InheritanceMode,
    sex: Sex,
    genotype: &str,
    q: f64,
    founder_inbreeding: f64,
) -> f64 {
    founder_prior(mode, sex, genotype, q, founder_inbreeding)
}

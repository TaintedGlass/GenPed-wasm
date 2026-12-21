//! The brute-force oracle.
//!
//! Peeling is fast but easy to get subtly wrong: a factor built over the wrong
//! scope, a prior that is not halved for an unknown sex, a de novo mutation
//! applied to the wrong parent. This suite answers the same questions the slow
//! way - it walks every complete genotype assignment of a small pedigree and
//! sums the weights - and compares the answers against the solver.
//!
//! The enumerator is deliberately naive and shares nothing with the peeling
//! implementation except the local weight functions it is meant to check:
//! `genotypes_for`, `has_disease_allele`, `is_at_risk`, `evidence_likelihood`
//! and `transmission` from the model, plus `normalise_parent_sexes` so both
//! sides read an unknown-sex parent the same way. The founder prior is
//! written out from the population formula below rather than imported, so a
//! mistake in the solver's prior cannot hide in both sides. It must never
//! import `crate::peeling`: an oracle that reuses the code under test checks
//! nothing. The first test below asserts that from the source text.
//!
//! The matrix pedigrees hold at most six people (largest space 5^6 = 15,625);
//! the dedicated first-cousin case holds nine (3^9 = 19,683). The whole suite
//! runs well under ten seconds.

use genped_solver_core::inference::{analyze_pedigree_with, AnalyzeOptions};
use genped_solver_core::model::{
    InheritanceMode, MarkerEvidence, PedigreeInput, Person, Sex, SolverConfig,
};
use genped_solver_core::modes::{
    evidence_likelihood, genotypes_for, has_disease_allele, is_at_risk, sex_of_genotype,
    transmission,
};
use genped_solver_core::validate::normalise_parent_sexes;
use std::collections::HashMap;

fn person(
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

/// The founder prior, written from the population formula instead of imported.
///
/// F applies to diploid genotypes only: P(AA) = p² + pqF,
/// P(Aa) = 2pq(1−F), P(aa) = q² + pqF. Hemizygous males keep p/q, and the
/// unknown-sex X-linked mixture keeps the male reading while applying F to the
/// female one, so it still sums to two before the solver's half prior.
fn oracle_founder_prior(mode: InheritanceMode, sex: Sex, genotype: &str, q: f64, f: f64) -> f64 {
    let p = 1.0 - q;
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

fn sex_linked(mode: InheritanceMode) -> bool {
    matches!(
        mode,
        InheritanceMode::XLinkedDominant
            | InheritanceMode::XLinkedRecessive
            | InheritanceMode::YLinked
    )
}

struct OracleOutput {
    z: f64,
    /// Per person, per genotype: summed weight, already divided by z.
    marginals: HashMap<String, HashMap<String, f64>>,
    /// The affected offspring risk, derived from the two-person joint.
    child_risk: Option<(f64, f64)>,
    valid_assignments: u64,
}

/// Enumerate every complete genotype assignment and sum its weight.
///
/// The weight of one assignment is exactly the product the factor graph
/// encodes: each person's founder prior or transmission, the unknown-sex half
/// prior, the phenotype/obligate-carrier weight, and the marker likelihood.
fn enumerate_oracle(
    mode: InheritanceMode,
    persons: &[Person],
    config: &SolverConfig,
    evidence: &[MarkerEvidence],
    target: Option<&str>,
    partner: Option<&str>,
    mz_pairs: &[(usize, usize)],
) -> OracleOutput {
    let index: HashMap<&str, usize> = persons
        .iter()
        .enumerate()
        .map(|(i, p)| (p.id.as_str(), i))
        .collect();
    let spaces: Vec<Vec<&'static str>> =
        persons.iter().map(|p| genotypes_for(mode, p.sex)).collect();
    let total: usize = spaces.iter().map(|s| s.len()).product();
    let mut marginal_sums: Vec<HashMap<String, f64>> = vec![HashMap::new(); persons.len()];
    let mut joint_sums: HashMap<String, f64> = HashMap::new();
    // MZ twins share one genotype, so one member's base factor is skipped and
    // the pair is multiplied by an equality indicator instead. One shared
    // zygote has one sex: when one member's sex is unknown and the other's is
    // known, the unknown member's half prior is the one that must be skipped.
    let mut skipped_base: std::collections::HashSet<usize> = std::collections::HashSet::new();
    for &(a, b) in mz_pairs {
        if a == b {
            continue;
        }
        if persons[a].sex == Sex::Unknown && persons[b].sex != Sex::Unknown {
            skipped_base.insert(a);
        } else if persons[b].sex == Sex::Unknown && persons[a].sex != Sex::Unknown {
            skipped_base.insert(b);
        } else {
            skipped_base.insert(a.max(b));
        }
    }
    let mut z = 0.0f64;
    let mut valid_assignments = 0u64;

    for code in 0..total {
        let mut rest = code;
        let mut combo: Vec<&str> = Vec::with_capacity(persons.len());
        for space in &spaces {
            combo.push(space[rest % space.len()]);
            rest /= space.len();
        }

        let mut weight = 1.0f64;
        for (i, p) in persons.iter().enumerate() {
            let mother = p
                .mother_id
                .as_deref()
                .and_then(|id| index.get(id))
                .map(|&j| combo[j]);
            let father = p
                .father_id
                .as_deref()
                .and_then(|id| index.get(id))
                .map(|&j| combo[j]);
            let mut local = 1.0f64;
            if !skipped_base.contains(&i) {
                local = if mother.is_none() && father.is_none() {
                    oracle_founder_prior(
                        mode,
                        p.sex,
                        combo[i],
                        config.allele_freq_q,
                        config.founder_inbreeding.unwrap_or(0.0),
                    )
                } else {
                    transmission(mode, combo[i], mother, father, config)
                };
                if p.sex == Sex::Unknown && sex_linked(mode) {
                    local *= 0.5;
                }
            }
            if p.obligate_carrier && !has_disease_allele(mode, combo[i]) {
                local = 0.0;
            }
            if local <= 0.0 {
                weight = 0.0;
                break;
            }
            weight *= local;
            let prob_affected = if is_at_risk(mode, combo[i]) {
                config.penetrance
            } else {
                config.phenocopy_rate
            };
            if let Some(affected) = p.affected {
                weight *= if affected {
                    prob_affected
                } else {
                    1.0 - prob_affected
                };
            }
            if weight <= 0.0 {
                break;
            }
            for record in evidence {
                weight *=
                    evidence_likelihood(mode, p.sex, combo[i], std::slice::from_ref(record), &p.id);
            }
            if weight <= 0.0 {
                break;
            }
        }
        for &(a, b) in mz_pairs {
            if combo[a] != combo[b] {
                weight = 0.0;
                break;
            }
        }

        if weight <= 0.0 {
            continue;
        }
        z += weight;
        valid_assignments += 1;
        for i in 0..persons.len() {
            *marginal_sums[i].entry(combo[i].to_string()).or_insert(0.0) += weight;
        }
        if let (Some(t), Some(pa)) = (target, partner) {
            if let (Some(&ti), Some(&pi)) = (index.get(t), index.get(pa)) {
                *joint_sums
                    .entry(format!("{}|{}", combo[ti], combo[pi]))
                    .or_insert(0.0) += weight;
            }
        }
    }

    let marginals = persons
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let normalised = marginal_sums[i]
                .iter()
                .map(|(genotype, sum)| (genotype.clone(), if z > 0.0 { sum / z } else { 0.0 }))
                .collect();
            (p.id.clone(), normalised)
        })
        .collect();

    // The joint itself is not part of the public report, so it is checked the
    // way the report exposes it: through the expected offspring risk, which
    // integrates every joint entry with the same transmission the solver uses.
    let mut child_risk = None;
    if let (Some(t), Some(pa)) = (target, partner) {
        if !joint_sums.is_empty() {
            let target_person = &persons[index[t]];
            let partner_person = &persons[index[pa]];
            // Sex settles the roles when one partner's is known: a woman can
            // only be the mother and a man only the father, so an unknown-sex
            // target beside a female partner is read as the father. A recorded
            // parental role of a shared child overrides that reading.
            let mut target_is_father = target_person.sex == Sex::Male
                || (target_person.sex == Sex::Unknown && partner_person.sex == Sex::Female);
            for child in persons {
                if child.mother_id.as_deref() == Some(t) && child.father_id.as_deref() == Some(pa) {
                    target_is_father = false;
                }
                if child.mother_id.as_deref() == Some(pa) && child.father_id.as_deref() == Some(t) {
                    target_is_father = true;
                }
            }
            let entries: Vec<(String, String, f64)> = joint_sums
                .iter()
                .filter_map(|(key, weight)| {
                    let parts: Vec<&str> = key.split('|').collect();
                    if parts.len() != 2 {
                        return None;
                    }
                    let (mother, father) = if target_is_father {
                        (parts[1], parts[0])
                    } else {
                        (parts[0], parts[1])
                    };
                    // A role the genotype cannot hold contributes no offspring:
                    // a mother has no Y and a father has one.
                    if sex_linked(mode)
                        && (sex_of_genotype(mode, mother) != Some(Sex::Female)
                            || sex_of_genotype(mode, father) != Some(Sex::Male))
                    {
                        return None;
                    }
                    Some((mother.to_string(), father.to_string(), *weight))
                })
                .collect();
            let joint_total: f64 = entries.iter().map(|entry| entry.2).sum();
            if joint_total > 0.0 {
                let risk = |child_sex: Sex| -> f64 {
                    let mut affected = 0.0;
                    for (mother, father, weight) in &entries {
                        for child_genotype in genotypes_for(mode, child_sex) {
                            let prob = transmission(
                                mode,
                                child_genotype,
                                Some(mother),
                                Some(father),
                                config,
                            );
                            if prob <= 0.0 {
                                continue;
                            }
                            affected += weight / joint_total
                                * prob
                                * if is_at_risk(mode, child_genotype) {
                                    config.penetrance
                                } else {
                                    config.phenocopy_rate
                                };
                        }
                    }
                    affected.min(1.0)
                };
                child_risk = Some((risk(Sex::Male), risk(Sex::Female)));
            }
        }
    }

    OracleOutput {
        z,
        marginals,
        child_risk,
        valid_assignments,
    }
}

struct OracleCase {
    name: &'static str,
    persons: Vec<Person>,
    target: Option<&'static str>,
    partner: Option<&'static str>,
    marker: bool,
    /// MZ pairs, declared here independently of the solver's own derivation.
    mz_pairs: &'static [(&'static str, &'static str)],
}

fn cases() -> Vec<OracleCase> {
    vec![
        OracleCase {
            name: "trio",
            persons: vec![
                person("F", Sex::Male, Some(false), None, None),
                person("M", Sex::Female, Some(false), None, None),
                person("C", Sex::Male, Some(true), Some("M"), Some("F")),
            ],
            target: Some("F"),
            partner: Some("M"),
            marker: false,
            mz_pairs: &[],
        },
        OracleCase {
            name: "two-siblings",
            persons: vec![
                person("F", Sex::Male, Some(false), None, None),
                person("M", Sex::Female, Some(false), None, None),
                person("S1", Sex::Male, Some(true), Some("M"), Some("F")),
                person("S2", Sex::Female, Some(false), Some("M"), Some("F")),
            ],
            target: Some("S1"),
            partner: None,
            marker: false,
            mz_pairs: &[],
        },
        // Two children of the same couple close a loop in the factor graph, so
        // the solver must eliminate instead of message-pass.
        OracleCase {
            name: "four-person-sibling-loop",
            persons: vec![
                person("A", Sex::Male, Some(false), None, None),
                person("B", Sex::Female, Some(false), None, None),
                person("C", Sex::Female, Some(true), Some("B"), Some("A")),
                person("D", Sex::Male, Some(false), Some("B"), Some("A")),
            ],
            target: Some("A"),
            partner: Some("B"),
            marker: false,
            mz_pairs: &[],
        },
        OracleCase {
            name: "unknown-sex-child",
            persons: vec![
                person("F", Sex::Male, Some(false), None, None),
                person("M", Sex::Female, Some(false), None, None),
                person("U", Sex::Unknown, Some(true), Some("M"), Some("F")),
            ],
            target: Some("U"),
            partner: None,
            marker: false,
            mz_pairs: &[],
        },
        // An isolated unknown-sex founder: the only case that reaches the
        // unknown-sex branches of the founder prior with no parent to fix sex.
        // No phenotype, because an isolated person's phenotype is deliberately
        // left out of the report's model-comparison likelihood.
        OracleCase {
            name: "unknown-sex-founder",
            persons: vec![person("U", Sex::Unknown, None, None, None)],
            target: Some("U"),
            partner: None,
            marker: false,
            mz_pairs: &[],
        },
        // An unknown-sex target beside a female partner and no recorded child:
        // a woman can only be the mother, so the unknown partner is the father.
        OracleCase {
            name: "unknown-target-female-partner",
            persons: vec![
                person("U", Sex::Unknown, None, None, None),
                person("P", Sex::Female, None, None, None),
            ],
            target: Some("U"),
            partner: Some("P"),
            marker: false,
            mz_pairs: &[],
        },
        OracleCase {
            name: "obligate-carrier",
            persons: vec![
                person("F", Sex::Male, Some(false), None, None),
                person("M", Sex::Female, Some(false), None, None),
                {
                    let mut child = person("C", Sex::Male, Some(true), Some("M"), Some("F"));
                    child.obligate_carrier = true;
                    child
                },
            ],
            target: Some("C"),
            partner: None,
            marker: false,
            mz_pairs: &[],
        },
        OracleCase {
            name: "marker-evidence",
            persons: vec![
                person("F", Sex::Male, Some(false), None, None),
                person("M", Sex::Female, Some(false), None, None),
                person("C", Sex::Male, Some(true), Some("M"), Some("F")),
            ],
            target: Some("C"),
            partner: None,
            marker: true,
            mz_pairs: &[],
        },
        // Monozygotic twins with discordant phenotypes: one shared genotype,
        // two phenotype observations. The equality closes a loop with the
        // parents.
        OracleCase {
            name: "mz-twins-discordant",
            persons: vec![
                person("F", Sex::Male, Some(false), None, None),
                person("M", Sex::Female, Some(false), None, None),
                {
                    let mut twin = person("T1", Sex::Male, Some(true), Some("M"), Some("F"));
                    twin.twin_id = Some("T2".to_string());
                    twin.twin_zygosity = Some(genped_solver_core::model::TwinZygosity::MZ);
                    twin
                },
                {
                    let mut twin = person("T2", Sex::Male, Some(false), Some("M"), Some("F"));
                    twin.twin_id = Some("T1".to_string());
                    twin.twin_zygosity = Some(genped_solver_core::model::TwinZygosity::MZ);
                    twin
                },
            ],
            target: Some("T1"),
            partner: None,
            marker: false,
            mz_pairs: &[("T1", "T2")],
        },
        // One MZ member's sex is unknown. The shared zygote's sex is fixed by
        // the co-twin, so the answer must not depend on which member comes
        // first.
        OracleCase {
            name: "mz-twins-unknown-sex-first",
            persons: vec![
                person("F", Sex::Male, Some(false), None, None),
                person("M", Sex::Female, Some(false), None, None),
                {
                    let mut twin = person("T1", Sex::Unknown, Some(true), Some("M"), Some("F"));
                    twin.twin_id = Some("T2".to_string());
                    twin.twin_zygosity = Some(genped_solver_core::model::TwinZygosity::MZ);
                    twin
                },
                {
                    let mut twin = person("T2", Sex::Male, Some(false), Some("M"), Some("F"));
                    twin.twin_id = Some("T1".to_string());
                    twin.twin_zygosity = Some(genped_solver_core::model::TwinZygosity::MZ);
                    twin
                },
            ],
            target: Some("T1"),
            partner: None,
            marker: false,
            mz_pairs: &[("T1", "T2")],
        },
        // The same pair with the members in the other order: identical numbers.
        OracleCase {
            name: "mz-twins-unknown-sex-second",
            persons: vec![
                person("F", Sex::Male, Some(false), None, None),
                person("M", Sex::Female, Some(false), None, None),
                {
                    let mut twin = person("T2", Sex::Male, Some(false), Some("M"), Some("F"));
                    twin.twin_id = Some("T1".to_string());
                    twin.twin_zygosity = Some(genped_solver_core::model::TwinZygosity::MZ);
                    twin
                },
                {
                    let mut twin = person("T1", Sex::Unknown, Some(true), Some("M"), Some("F"));
                    twin.twin_id = Some("T2".to_string());
                    twin.twin_zygosity = Some(genped_solver_core::model::TwinZygosity::MZ);
                    twin
                },
            ],
            target: Some("T1"),
            partner: None,
            marker: false,
            mz_pairs: &[("T1", "T2")],
        },
        // Dizygotic twins are ordinary siblings: the same case with no equality.
        OracleCase {
            name: "dz-twins",
            persons: vec![
                person("F", Sex::Male, Some(false), None, None),
                person("M", Sex::Female, Some(false), None, None),
                {
                    let mut twin = person("T1", Sex::Male, Some(true), Some("M"), Some("F"));
                    twin.twin_id = Some("T2".to_string());
                    twin.twin_zygosity = Some(genped_solver_core::model::TwinZygosity::DZ);
                    twin
                },
                {
                    let mut twin = person("T2", Sex::Female, Some(false), Some("M"), Some("F"));
                    twin.twin_id = Some("T1".to_string());
                    twin.twin_zygosity = Some(genped_solver_core::model::TwinZygosity::DZ);
                    twin
                },
            ],
            target: Some("T1"),
            partner: None,
            marker: false,
            mz_pairs: &[],
        },
    ]
}

fn marker_record(error_rate: f64) -> MarkerEvidence {
    MarkerEvidence {
        marker_id: Some("rs-oracle".to_string()),
        observed_dosages: [
            ("F".to_string(), 2u8),
            ("M".to_string(), 1u8),
            ("C".to_string(), 0u8),
        ]
        .into_iter()
        .collect(),
        error_rate,
        error_rates: None,
        likelihoods: None,
    }
}

fn close(got: f64, want: f64) {
    let scale = want.abs().max(1e-300);
    assert!(
        (got - want).abs() / scale < 1e-9,
        "{got} vs {want} (relative {})",
        (got - want).abs() / scale
    );
}

#[test]
fn the_oracle_never_imports_the_peeling_module() {
    let source = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/oracle.rs"))
        .expect("the oracle source is readable");
    // Comments may name the module; code must not.
    let code: String = source
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n");
    // Built from pieces so the check's own source cannot match itself.
    let needles = [["peel", "ing::"].concat(), ["mod ", "peeling"].concat()];
    for needle in &needles {
        assert!(
            !code.contains(needle),
            "the oracle must not import or call the implementation it checks"
        );
    }
}

/// Compare one case under one configuration against the oracle.
///
/// Returns the number of mode reports checked.
fn check_case(case: &OracleCase, config: &SolverConfig, evidence: &[MarkerEvidence]) -> usize {
    // The solver reads sex through the parental role first; the oracle must
    // enumerate the same people the solver actually reasons about.
    let persons = normalise_parent_sexes(&case.persons);
    let mz_pairs: Vec<(usize, usize)> = case
        .mz_pairs
        .iter()
        .map(|(a, b)| {
            let ia = persons
                .iter()
                .position(|p| p.id == *a)
                .expect("twin a exists");
            let ib = persons
                .iter()
                .position(|p| p.id == *b)
                .expect("twin b exists");
            if ia <= ib {
                (ia, ib)
            } else {
                (ib, ia)
            }
        })
        .collect();
    let input = PedigreeInput {
        schema_version: 1,
        persons: case.persons.clone(),
        config: *config,
        target_modes: None,
        target_individual_id: case.target.map(str::to_string),
        target_partner_id: case.partner.map(str::to_string),
        // A declared target and partner are a couple even when they share no
        // child yet, exactly as the app sends them.
        couples: match (case.target, case.partner) {
            (Some(target), Some(partner)) => {
                Some(vec![vec![target.to_string(), partner.to_string()]])
            }
            _ => None,
        },
        marker_evidence: if case.marker {
            Some(evidence.to_vec())
        } else {
            None
        },
    };
    // Conflict attribution explains a verdict; it cannot move a likelihood or
    // a marginal, and the full search would make the matrix needlessly slow.
    let report = analyze_pedigree_with(
        &input,
        AnalyzeOptions {
            conflict_budget: 0,
            ..AnalyzeOptions::default()
        },
    );

    let mut mode_checks = 0usize;
    for mode in InheritanceMode::ALL {
        let mode_report = report
            .modes
            .iter()
            .find(|m| m.mode == mode)
            .expect("every model is reported");
        let label = format!(
            "{}/{mode:?}/q={}/pen={}/pheno={}/denovo={}/err={:?}/F={:?}",
            case.name,
            config.allele_freq_q,
            config.penetrance,
            config.phenocopy_rate,
            config.de_novo_rate,
            evidence.first().map(|record| record.error_rate),
            config.founder_inbreeding
        );
        let want = enumerate_oracle(
            mode,
            &persons,
            config,
            evidence,
            case.target,
            case.partner,
            &mz_pairs,
        );
        // A declared couple with a possible pedigree must leave the oracle at
        // least one role-compatible joint entry: otherwise the child-risk
        // comparison below would silently check nothing.
        if case.partner.is_some() && want.z > 0.0 {
            assert!(
                want.child_risk.is_some(),
                "{label}: no joint entry survived the parental roles"
            );
        }

        if want.z > 0.0 {
            close(mode_report.log_likelihood.exp(), want.z);
            assert!(mode_report.current_feasible, "{label}: feasible");
        } else {
            assert!(!mode_report.current_feasible, "{label}: infeasible");
            assert_eq!(
                mode_report.log_likelihood,
                f64::NEG_INFINITY,
                "{label}: log likelihood"
            );
        }
        assert_eq!(
            mode_report.valid_assignments, want.valid_assignments,
            "{label}: valid assignments"
        );

        // The report must name exactly the people the oracle enumerated:
        // iterating the report alone would miss an individual it dropped.
        let mut got_ids: Vec<&str> = mode_report
            .individuals
            .iter()
            .map(|individual| individual.id.as_str())
            .collect();
        let mut want_ids: Vec<&str> = want.marginals.keys().map(String::as_str).collect();
        got_ids.sort_unstable();
        want_ids.sort_unstable();
        assert_eq!(got_ids, want_ids, "{label}: individuals");

        for individual in &mode_report.individuals {
            let expected = &want.marginals[&individual.id];
            let total: f64 = individual.posteriors.iter().map(|g| g.prob).sum();
            if want.z > 0.0 {
                assert!(
                    (total - 1.0).abs() < 1e-9,
                    "{label}/{}: posterior total {total}",
                    individual.id
                );
            }
            for genotype in &individual.posteriors {
                let want_prob = expected.get(&genotype.genotype).copied().unwrap_or(0.0);
                close(genotype.prob, want_prob);
            }
        }

        if let Some((son, daughter)) = want.child_risk {
            let couple = mode_report
                .couple
                .as_ref()
                .expect("a joint was accumulated");
            close(couple.child_risk.son, son);
            close(couple.child_risk.daughter, daughter);
        }
        mode_checks += 1;
    }
    mode_checks
}

#[test]
fn the_oracle_agrees_with_the_solver_over_the_whole_matrix() {
    let qs = [0.0, 1e-9, 0.01, 0.5, 1.0];
    let penetrances = [0.0, 0.5, 1.0];
    let phenocopies = [0.0, 0.5];
    let de_novos = [0.0, 0.1];
    let marker_errors = [0.0, 0.25, 0.5];
    let founder_inbreedings = [0.0, 0.25, 1.0];
    let mut mode_checks = 0usize;

    for case in cases() {
        for &q in &qs {
            for &penetrance in &penetrances {
                for &phenocopy in &phenocopies {
                    for &de_novo in &de_novos {
                        let errors: &[Option<f64>] = if case.marker {
                            &[
                                Some(marker_errors[0]),
                                Some(marker_errors[1]),
                                Some(marker_errors[2]),
                            ]
                        } else {
                            &[None]
                        };
                        for &error in errors {
                            for &founder_inbreeding in &founder_inbreedings {
                                let config = SolverConfig {
                                    penetrance,
                                    phenocopy_rate: phenocopy,
                                    de_novo_rate: de_novo,
                                    allele_freq_q: q,
                                    founder_inbreeding: Some(founder_inbreeding),
                                };
                                let evidence: Vec<MarkerEvidence> = match error {
                                    Some(rate) => vec![marker_record(rate)],
                                    None => Vec::new(),
                                };
                                mode_checks += check_case(&case, &config, &evidence);
                            }
                        }
                    }
                }
            }
        }
    }
    assert!(mode_checks > 2000, "checked {mode_checks} mode reports");
}

#[test]
fn the_oracle_agrees_on_first_cousins() {
    // Real consanguinity, not just a sibling loop: K's parents are first
    // cousins, so the factor graph has a long cycle that only elimination
    // resolves. 3^9 = 19,683 assignments fit the oracle's budget; the full
    // configuration matrix would not, so one representative config is used.
    let case = OracleCase {
        name: "first-cousins",
        persons: vec![
            person("GF", Sex::Male, Some(false), None, None),
            person("GM", Sex::Female, Some(false), None, None),
            person("P1", Sex::Female, Some(false), Some("GM"), Some("GF")),
            person("O1", Sex::Male, Some(false), None, None),
            person("P2", Sex::Male, Some(false), Some("GM"), Some("GF")),
            person("O2", Sex::Female, Some(false), None, None),
            person("C1", Sex::Female, Some(false), Some("P1"), Some("O1")),
            person("C2", Sex::Male, Some(false), Some("P2"), Some("O2")),
            person("K", Sex::Male, Some(true), Some("C1"), Some("C2")),
        ],
        target: Some("K"),
        partner: None,
        marker: false,
        mz_pairs: &[],
    };
    let config = SolverConfig {
        penetrance: 0.8,
        phenocopy_rate: 0.0,
        de_novo_rate: 0.0,
        allele_freq_q: 0.01,
        founder_inbreeding: Some(0.0),
    };
    assert_eq!(check_case(&case, &config, &[]), InheritanceMode::ALL.len());
}

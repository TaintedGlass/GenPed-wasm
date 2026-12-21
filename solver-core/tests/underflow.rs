//! Extreme evidence must not read as impossible.
//!
//! The likelihood is a product over every call, so 1100 markers at error 0.5
//! multiply below the smallest double. Before the log-space fallback that made
//! `z` exactly zero and every model was reported RuledOut.

use genped_solver_core::analyze_pedigree;
use genped_solver_core::model::{ModeStatus, PedigreeInput, Person, Sex, SolverConfig};

fn person(id: &str, sex: Sex, affected: Option<bool>) -> Person {
    Person {
        id: id.into(),
        label: id.into(),
        sex,
        affected,
        obligate_carrier: false,
        deceased: false,
        mother_id: None,
        father_id: None,
        generation: None,
        twin_id: None,
        twin_zygosity: None,
    }
}

#[test]
fn underflowing_marker_evidence_is_not_ruled_out() {
    let marker_evidence = (0..1100)
        .map(|index| genped_solver_core::model::MarkerEvidence {
            marker_id: Some(format!("rs{index}")),
            observed_dosages: [
                ("F".to_string(), 1u8),
                ("M".to_string(), 1u8),
                ("C".to_string(), 1u8),
            ]
            .into_iter()
            .collect(),
            error_rate: 0.5,
            error_rates: None,
            likelihoods: None,
        })
        .collect();
    let input = PedigreeInput {
        schema_version: 1,
        persons: vec![
            person("F", Sex::Male, Some(false)),
            person("M", Sex::Female, Some(false)),
            person("C", Sex::Male, Some(true)),
        ],
        config: SolverConfig {
            penetrance: 0.8,
            phenocopy_rate: 0.0,
            de_novo_rate: 0.0,
            allele_freq_q: 0.01,
            founder_inbreeding: None,
        },
        target_modes: None,
        target_individual_id: Some("C".into()),
        target_partner_id: None,
        couples: None,
        marker_evidence: Some(marker_evidence),
    };

    let report = analyze_pedigree(&input);
    for mode in &report.modes {
        assert_ne!(
            mode.status,
            ModeStatus::RuledOut,
            "{:?} was ruled out on underflowing evidence",
            mode.mode
        );
        assert!(
            mode.log_likelihood.is_finite(),
            "{:?} has no finite log likelihood",
            mode.mode
        );
        for individual in &mode.individuals {
            let total: f64 = individual.posteriors.iter().map(|entry| entry.prob).sum();
            assert!(
                (total - 1.0).abs() < 1e-6,
                "{}'s posteriors sum to {total}",
                individual.id
            );
        }
    }
}

#[test]
fn an_overflowing_evidence_table_is_not_ruled_out() {
    use std::collections::HashMap;

    // 1e308 per person multiplies past the largest double in linear space:
    // z is Infinity, and every posterior would be Infinity/Infinity = NaN.
    // The log-space fallback must keep the model usable instead.
    let marker_evidence = vec![genped_solver_core::model::MarkerEvidence {
        marker_id: Some("rs-overflow".to_string()),
        observed_dosages: HashMap::new(),
        error_rate: 0.0,
        error_rates: None,
        likelihoods: Some(HashMap::from([
            ("F".to_string(), vec![1e308, 1e308, 1e308]),
            ("M".to_string(), vec![1e308, 1e308, 1e308]),
        ])),
    }];
    let input = PedigreeInput {
        schema_version: 1,
        persons: vec![
            person("F", Sex::Male, Some(false)),
            person("M", Sex::Female, Some(false)),
            person("C", Sex::Male, Some(true)),
        ],
        config: SolverConfig::default(),
        target_modes: None,
        target_individual_id: None,
        target_partner_id: None,
        couples: None,
        marker_evidence: Some(marker_evidence),
    };

    let report = analyze_pedigree(&input);
    for mode in &report.modes {
        assert_ne!(
            mode.status,
            ModeStatus::RuledOut,
            "{:?} was ruled out",
            mode.mode
        );
        assert!(
            mode.log_likelihood.is_finite(),
            "{:?} has no finite log likelihood",
            mode.mode
        );
        for individual in &mode.individuals {
            let total: f64 = individual.posteriors.iter().map(|entry| entry.prob).sum();
            assert!(
                (total - 1.0).abs() < 1e-6,
                "{}'s posteriors sum to {total}",
                individual.id
            );
            for entry in &individual.posteriors {
                assert!(
                    !entry.prob.is_nan(),
                    "{} {} is NaN",
                    individual.id,
                    entry.genotype
                );
            }
        }
    }
}

#[test]
fn the_log_space_fallback_matches_the_analytic_likelihood() {
    use genped_solver_core::model::MarkerEvidence;
    use std::collections::HashMap;

    let persons = || {
        vec![
            person("F", Sex::Male, Some(false)),
            person("M", Sex::Female, Some(false)),
            person("C", Sex::Male, Some(true)),
        ]
    };
    let config = SolverConfig {
        penetrance: 0.8,
        phenocopy_rate: 0.0,
        de_novo_rate: 0.0,
        allele_freq_q: 0.01,
        founder_inbreeding: None,
    };
    let base = analyze_pedigree(&PedigreeInput {
        schema_version: 1,
        persons: persons(),
        config,
        target_modes: None,
        target_individual_id: None,
        target_partner_id: None,
        couples: None,
        marker_evidence: None,
    });

    // 1100 markers, each giving C - and only C - a flat 0.5 likelihood for
    // every genotype. The exact answer is therefore 0.5^1100 times the
    // no-marker answer: far below the smallest normal double, so the
    // likelihood can only come from the log-space re-elimination.
    const MARKERS: usize = 1100;
    let halving_markers: Vec<MarkerEvidence> = (0..MARKERS)
        .map(|index| MarkerEvidence {
            marker_id: Some(format!("rs{index}")),
            observed_dosages: HashMap::new(),
            error_rate: 0.0,
            error_rates: None,
            likelihoods: Some(HashMap::from([("C".to_string(), vec![0.5, 0.5, 0.5])])),
        })
        .collect();
    let with_markers = analyze_pedigree(&PedigreeInput {
        schema_version: 1,
        persons: persons(),
        config,
        target_modes: None,
        target_individual_id: None,
        target_partner_id: None,
        couples: None,
        marker_evidence: Some(halving_markers),
    });

    let extra_log = MARKERS as f64 * 0.5f64.ln();
    for (base_mode, mode) in base.modes.iter().zip(&with_markers.modes) {
        assert_eq!(base_mode.mode, mode.mode);
        // The point of the case: below the underflow floor, so the answer can
        // only come from the log-space re-elimination.
        assert!(
            mode.log_likelihood < 1e-300f64.ln(),
            "{:?}: {} is above the underflow floor; the fallback never ran",
            mode.mode,
            mode.log_likelihood
        );
        if !base_mode.log_likelihood.is_finite() {
            assert_eq!(
                mode.log_likelihood,
                f64::NEG_INFINITY,
                "{:?}: an impossible model stays impossible",
                mode.mode
            );
            continue;
        }
        let expected = base_mode.log_likelihood + extra_log;
        assert!(
            (mode.log_likelihood - expected).abs() < 1e-9 * expected.abs().max(1.0),
            "{:?}: log likelihood {} vs analytic {expected}",
            mode.mode,
            mode.log_likelihood
        );
        // A factor that is constant over every genotype cannot move a
        // posterior: the log-space marginals must equal the linear ones.
        assert_eq!(mode.individuals.len(), base_mode.individuals.len());
        for (got, want) in mode.individuals.iter().zip(&base_mode.individuals) {
            assert_eq!(got.id, want.id);
            assert_eq!(got.posteriors.len(), want.posteriors.len(), "{}", got.id);
            for (got_genotype, want_genotype) in got.posteriors.iter().zip(&want.posteriors) {
                assert_eq!(got_genotype.genotype, want_genotype.genotype);
                assert!(
                    (got_genotype.prob - want_genotype.prob).abs() < 1e-9,
                    "{} {}: {} vs {}",
                    got.id,
                    got_genotype.genotype,
                    got_genotype.prob,
                    want_genotype.prob
                );
            }
        }
    }
}

#[test]
fn a_parent_cycle_is_refused_instead_of_peeling_forever() {
    use genped_solver_core::model::InheritanceMode;
    use genped_solver_core::peeling::{peel, PeelOptions};

    // A is B's parent and B is A's parent: no topological order exists.
    let cyclic = vec![
        {
            let mut a = person("A", Sex::Male, None);
            a.mother_id = Some("B".into());
            a
        },
        {
            let mut b = person("B", Sex::Female, None);
            b.mother_id = Some("A".into());
            b
        },
    ];
    let refused = peel(
        InheritanceMode::AutosomalDominant,
        &cyclic,
        &SolverConfig::default(),
        &PeelOptions::empty(),
    );
    // The refusal is an empty answer, not a verdict: nothing was counted.
    assert_eq!(refused.z, 0.0);
    assert_eq!(refused.log_z, f64::NEG_INFINITY);
    assert_eq!(refused.valid_assignments, 0);
    assert!(refused.marginals.is_empty());
    assert!(refused.joint.is_empty());
    assert!(!refused.truncated);
    assert!(!refused.too_complex);

    // The full solve reports the cycle and refuses every model, without
    // recursing until the stack dies.
    let report = analyze_pedigree(&PedigreeInput {
        schema_version: 1,
        persons: cyclic,
        config: SolverConfig::default(),
        target_modes: None,
        target_individual_id: None,
        target_partner_id: None,
        couples: None,
        marker_evidence: None,
    });
    assert_eq!(report.modes.len(), 6);
    assert!(
        report
            .modes
            .iter()
            .all(|mode| mode.log_likelihood == f64::NEG_INFINITY && !mode.current_feasible),
        "every model must be refused on a parent cycle"
    );
    assert!(
        report.warnings.iter().any(|w| w.contains("cycle")),
        "the cycle must be reported: {:?}",
        report.warnings
    );
}

#[test]
fn a_pathological_loop_is_refused_before_allocating_past_the_cap() {
    use genped_solver_core::peeling::{peel, PeelOptions};

    let loop_persons = vec![
        person("A", Sex::Male, None),
        person("B", Sex::Female, None),
        {
            let mut child = person("C", Sex::Female, None);
            child.mother_id = Some("B".into());
            child.father_id = Some("A".into());
            child
        },
        {
            let mut child = person("D", Sex::Male, None);
            child.mother_id = Some("B".into());
            child.father_id = Some("A".into());
            child
        },
        {
            let mut child = person("E", Sex::Female, None);
            child.mother_id = Some("D".into());
            child.father_id = Some("C".into());
            child
        },
        {
            let mut child = person("F", Sex::Male, None);
            child.mother_id = Some("D".into());
            child.father_id = Some("C".into());
            child
        },
    ];
    let tree_persons: Vec<Person> = vec![
        person("A", Sex::Male, None),
        person("B", Sex::Female, None),
        {
            let mut child = person("C", Sex::Female, None);
            child.mother_id = Some("B".into());
            child.father_id = Some("A".into());
            child
        },
        {
            let mut child = person("D", Sex::Male, None);
            child.mother_id = Some("B".into());
            child.father_id = Some("A".into());
            child
        },
        {
            let mut child = person("E", Sex::Female, None);
            child.mother_id = Some("B".into());
            child.father_id = Some("A".into());
            child
        },
        {
            let mut child = person("F", Sex::Male, None);
            child.mother_id = Some("B".into());
            child.father_id = Some("A".into());
            child
        },
    ];
    let config = SolverConfig::default();
    let mut options = PeelOptions::empty();
    options.max_factor_entries = 30;

    let refused = peel(
        genped_solver_core::model::InheritanceMode::AutosomalDominant,
        &loop_persons,
        &config,
        &options,
    );
    assert!(refused.too_complex, "the loop must be refused");
    assert!(refused.truncated, "a refusal is a partial answer");
    assert!(
        refused
            .truncation_reason
            .as_deref()
            .unwrap_or_default()
            .contains("memory cap"),
        "reason: {:?}",
        refused.truncation_reason
    );
    assert_eq!(refused.valid_assignments, 0);

    // The same number of people without the loop peels under the same cap:
    // it is the loop's intermediate factor, not the pedigree size, that is
    // refused.
    let tree = peel(
        genped_solver_core::model::InheritanceMode::AutosomalDominant,
        &tree_persons,
        &config,
        &options,
    );
    assert!(!tree.too_complex, "the tree must not be refused");
    assert!(!tree.truncated);
    assert!(tree.log_z < 0.0);
}

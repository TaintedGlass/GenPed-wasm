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

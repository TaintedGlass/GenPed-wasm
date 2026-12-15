//! Two men, or two women, cannot reproduce.
//!
//! The rule is enforced where a pedigree is built (the app refuses the link)
//! and reported where one is merely handed to the engine (a warning), so the
//! solver never quietly reasons about a couple that could not exist.

use genped_solver_core::model::{InheritanceMode, PedigreeInput, Person, Sex, SolverConfig};
use genped_solver_core::validate::can_be_partners;
use genped_solver_core::{analyze_pedigree, evaluate_pedigree_json};

fn person(id: &str, sex: Sex) -> Person {
    Person {
        id: id.to_string(),
        label: id.to_string(),
        sex,
        affected: Some(false),
        obligate_carrier: false,
        deceased: false,
        mother_id: None,
        father_id: None,
        generation: None,
        twin_id: None,
        twin_zygosity: None,
    }
}

fn input_with_parents(mother: Sex, father: Sex) -> PedigreeInput {
    let mut mother = person("M", mother);
    let mut father = person("F", father);
    let mut child = person("C", Sex::Male);
    child.mother_id = Some("M".to_string());
    child.father_id = Some("F".to_string());
    mother.id = "M".to_string();
    father.id = "F".to_string();
    PedigreeInput {
        schema_version: 1,
        persons: vec![mother, father, child],
        config: SolverConfig::default(),
        target_modes: None,
        target_individual_id: None,
        target_partner_id: None,
        couples: None,
        marker_evidence: None,
    }
}

#[test]
fn two_men_and_two_women_cannot_be_partners() {
    assert!(!can_be_partners(Sex::Male, Sex::Male));
    assert!(!can_be_partners(Sex::Female, Sex::Female));
}

#[test]
fn a_man_and_a_woman_can_be_partners() {
    assert!(can_be_partners(Sex::Male, Sex::Female));
    assert!(can_be_partners(Sex::Female, Sex::Male));
}

#[test]
fn an_unknown_sex_person_may_partner_with_anyone() {
    assert!(can_be_partners(Sex::Unknown, Sex::Male));
    assert!(can_be_partners(Sex::Unknown, Sex::Female));
    assert!(can_be_partners(Sex::Male, Sex::Unknown));
    assert!(can_be_partners(Sex::Unknown, Sex::Unknown));
}

#[test]
fn a_child_with_two_same_sex_parents_is_warned_about() {
    let report = analyze_pedigree(&input_with_parents(Sex::Male, Sex::Male));
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.contains("cannot reproduce")),
        "expected a warning about the impossible parents, got: {:?}",
        report.warnings
    );
}

#[test]
fn a_child_with_one_male_and_one_female_parent_is_not_warned_about() {
    let report = analyze_pedigree(&input_with_parents(Sex::Female, Sex::Male));
    assert!(
        !report
            .warnings
            .iter()
            .any(|w| w.contains("cannot reproduce")),
        "expected no warning, got: {:?}",
        report.warnings
    );
}

#[test]
fn the_warning_matches_the_typescript_engine_word_for_word() {
    // The TypeScript engine writes the same sentence, so the two engines give
    // the user the same message.
    let report = analyze_pedigree(&input_with_parents(Sex::Male, Sex::Male));
    let expected = "C has two male parents (M and F), which cannot reproduce.";
    assert!(
        report.warnings.iter().any(|w| w == expected),
        "expected exactly {expected:?}, got: {:?}",
        report.warnings
    );
}

#[test]
fn the_json_boundary_carries_the_same_warning() {
    let payload = serde_json::to_string(&input_with_parents(Sex::Female, Sex::Female))
        .expect("the input serialises");
    let json = evaluate_pedigree_json(&payload).expect("the payload is screened");
    assert!(
        json.contains("which cannot reproduce"),
        "the warning is missing from the report"
    );
}

fn input_with_couple(a: Sex, b: Sex) -> PedigreeInput {
    PedigreeInput {
        schema_version: 1,
        persons: vec![person("A", a), person("B", b)],
        config: SolverConfig::default(),
        target_modes: None,
        target_individual_id: Some("A".to_string()),
        target_partner_id: None,
        couples: Some(vec![vec!["A".to_string(), "B".to_string()]]),
        marker_evidence: None,
    }
}

#[test]
fn an_explicit_same_sex_couple_is_warned_about_and_gets_no_offspring_risk() {
    for (a, b) in [(Sex::Male, Sex::Male), (Sex::Female, Sex::Female)] {
        let report = analyze_pedigree(&input_with_couple(a, b));
        let expected = "A and B are linked as partners but cannot reproduce.";
        assert!(
            report.warnings.iter().any(|w| w == expected),
            "expected exactly {expected:?}, got: {:?}",
            report.warnings
        );
        let ad = report
            .modes
            .iter()
            .find(|m| m.mode == InheritanceMode::AutosomalDominant)
            .expect("every model is reported");
        let risk = &ad
            .couple
            .as_ref()
            .expect("a joint was accumulated")
            .child_risk;
        assert_eq!(risk.son, 0.0);
        assert_eq!(risk.daughter, 0.0);
        assert_eq!(risk.carrier_son, 0.0);
        assert_eq!(risk.carrier_daughter, 0.0);
    }
}

#[test]
fn an_explicit_mixed_sex_couple_is_not_warned_about() {
    let report = analyze_pedigree(&input_with_couple(Sex::Male, Sex::Female));
    assert!(
        !report
            .warnings
            .iter()
            .any(|w| w.contains("cannot reproduce")),
        "expected no warning, got: {:?}",
        report.warnings
    );
}

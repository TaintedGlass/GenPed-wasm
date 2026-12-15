//! Regression tests for unknown-sex founders.
//!
//! An unknown-sex person was once dropped from the solve entirely when they
//! had no parents and no explicit partner link. That zeroed their own
//! posteriors and silently removed a single parent's transmission factor.

use genped_solver_core::{analyze_pedigree, InheritanceMode, PedigreeInput};

fn solve(payload: &str) -> genped_solver_core::AnalysisReport {
    let input: PedigreeInput = serde_json::from_str(payload).expect("the test payload must parse");
    analyze_pedigree(&input)
}

fn posterior(
    report: &genped_solver_core::AnalysisReport,
    mode: InheritanceMode,
    id: &str,
) -> Vec<f64> {
    let individual = report
        .modes
        .iter()
        .find(|entry| entry.mode == mode)
        .expect("the model must be in the report")
        .individuals
        .iter()
        .find(|person| person.id == id)
        .expect("the person must be in the report");
    individual
        .posteriors
        .iter()
        .map(|genotype| genotype.prob)
        .collect()
}

#[test]
fn an_isolated_unknown_person_keeps_their_hardy_weinberg_prior() {
    let report = solve(
        r#"{
          "schema_version": 1,
          "persons": [
            {"id": "X", "label": "I-1", "sex": "Unknown", "affected": null,
             "obligate_carrier": false, "deceased": false}
          ],
          "config": {"penetrance": 1.0, "phenocopy_rate": 0.0, "de_novo_rate": 0.0,
                     "allele_freq_q": 0.01},
          "target_modes": ["AutosomalRecessive"]
        }"#,
    );
    let probs = posterior(&report, InheritanceMode::AutosomalRecessive, "X");
    assert_eq!(probs.len(), 3);
    assert!((probs[0] - 0.9801).abs() < 1e-9, "AA = {probs:?}");
    assert!((probs[1] - 0.0198).abs() < 1e-9, "Aa = {probs:?}");
    assert!((probs[2] - 0.0001).abs() < 1e-9, "aa = {probs:?}");
}

#[test]
fn an_unknown_sex_single_parent_still_transmits() {
    // F has no partner and no parents, so the old exclusion dropped F and
    // with it the child's transmission factor. An affected AR child needs an
    // `a` from F, so F is almost certainly a carrier.
    let report = solve(
        r#"{
          "schema_version": 1,
          "persons": [
            {"id": "F", "label": "I-1", "sex": "Unknown", "affected": null,
             "obligate_carrier": false, "deceased": false},
            {"id": "C", "label": "II-1", "sex": "Male", "affected": true,
             "obligate_carrier": false, "deceased": false, "father_id": "F"}
          ],
          "config": {"penetrance": 1.0, "phenocopy_rate": 0.0, "de_novo_rate": 0.0,
                     "allele_freq_q": 0.01},
          "target_modes": ["AutosomalRecessive"]
        }"#,
    );
    let probs = posterior(&report, InheritanceMode::AutosomalRecessive, "F");
    assert!(probs[0].abs() < 1e-9, "AA = {probs:?}");
    assert!((probs[1] - 0.99).abs() < 1e-6, "Aa = {probs:?}");
    assert!((probs[2] - 0.01).abs() < 1e-6, "aa = {probs:?}");
}

#[test]
fn x_linked_labels_use_the_reference_glyphs() {
    // U+1D2C (ᴬ) and U+1D43 (ᵃ), matching web/src/engine/genetics.ts.
    let report = solve(
        r#"{
          "schema_version": 1,
          "persons": [
            {"id": "M", "label": "I-1", "sex": "Male", "affected": false,
             "obligate_carrier": false, "deceased": false},
            {"id": "F", "label": "I-2", "sex": "Female", "affected": false,
             "obligate_carrier": false, "deceased": false}
          ],
          "config": {"penetrance": 1.0, "phenocopy_rate": 0.0, "de_novo_rate": 0.0,
                     "allele_freq_q": 0.01},
          "target_modes": ["XLinkedRecessive"]
        }"#,
    );
    let mode_report = report
        .modes
        .iter()
        .find(|entry| entry.mode == InheritanceMode::XLinkedRecessive)
        .unwrap();
    let male = mode_report
        .individuals
        .iter()
        .find(|p| p.id == "M")
        .unwrap();
    let labels: Vec<&str> = male.posteriors.iter().map(|g| g.label.as_str()).collect();
    assert_eq!(labels, ["X\u{1d2c}Y", "X\u{1d43}Y"]);
    let female = mode_report
        .individuals
        .iter()
        .find(|p| p.id == "F")
        .unwrap();
    let labels: Vec<&str> = female.posteriors.iter().map(|g| g.label.as_str()).collect();
    assert_eq!(
        labels,
        [
            "X\u{1d2c}X\u{1d2c}",
            "X\u{1d2c}X\u{1d43}",
            "X\u{1d43}X\u{1d43}"
        ]
    );
}

#[test]
fn a_null_error_rate_and_a_bad_dosage_do_not_reject_the_payload() {
    // The wire type allows `error_rate: null`, and the reference engine drops
    // a single out-of-range dosage instead of failing the whole solve.
    let input: Result<PedigreeInput, _> = serde_json::from_str(
        r#"{
          "schema_version": 1,
          "persons": [
            {"id": "C", "label": "I-1", "sex": "Male", "affected": true,
             "obligate_carrier": false, "deceased": false}
          ],
          "config": {"penetrance": 1.0, "phenocopy_rate": 0.0, "de_novo_rate": 0.0,
                     "allele_freq_q": 0.01},
          "target_modes": ["AutosomalRecessive"],
          "marker_evidence": [
            {"marker_id": "rs-test", "observed_dosages": {"C": 300, "Z": 1.5},
             "error_rate": null}
          ]
        }"#,
    );
    let input = input.expect("the lenient payload must parse");
    let evidence = input
        .marker_evidence
        .as_ref()
        .expect("the records must be present");
    assert_eq!(evidence.len(), 1);
    assert!(evidence[0].observed_dosages.is_empty());
    let report = analyze_pedigree(&input);
    let mode = report
        .modes
        .iter()
        .find(|mode| mode.mode == InheritanceMode::AutosomalRecessive)
        .expect("the model must be in the report");
    assert!(mode.log_likelihood.is_finite());
}

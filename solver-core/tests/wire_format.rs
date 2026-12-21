//! The report's wire format.
//!
//! The TypeScript app reads the report as JSON, so the field names the Wasm
//! module writes must be the camelCase names in `web/src/types/genetics.ts`.
//! A snake_case slip here would blank the app rather than fail a test, so the
//! names are pinned.

use genped_solver_core::model::{AnalysisReport, PedigreeInput, Person, Sex, SolverConfig};
use genped_solver_core::{analyze_pedigree, evaluate_pedigree_json};

fn sample_input() -> PedigreeInput {
    PedigreeInput {
        schema_version: 1,
        persons: vec![
            Person {
                id: "F".into(),
                label: "I-1".into(),
                sex: Sex::Male,
                affected: Some(false),
                obligate_carrier: false,
                deceased: false,
                mother_id: None,
                father_id: None,
                generation: None,
                twin_id: None,
                twin_zygosity: None,
            },
            Person {
                id: "M".into(),
                label: "I-2".into(),
                sex: Sex::Female,
                affected: Some(false),
                obligate_carrier: false,
                deceased: false,
                mother_id: None,
                father_id: None,
                generation: None,
                twin_id: None,
                twin_zygosity: None,
            },
            Person {
                id: "C".into(),
                label: "II-1".into(),
                sex: Sex::Male,
                affected: Some(true),
                obligate_carrier: false,
                deceased: false,
                mother_id: Some("M".into()),
                father_id: Some("F".into()),
                generation: None,
                twin_id: None,
                twin_zygosity: None,
            },
        ],
        config: SolverConfig::default(),
        target_modes: None,
        target_individual_id: Some("F".into()),
        target_partner_id: Some("M".into()),
        couples: Some(vec![vec!["F".to_string(), "M".to_string()]]),
        marker_evidence: None,
    }
}

#[test]
fn the_report_uses_the_camel_case_names_the_app_reads() {
    let report = analyze_pedigree(&sample_input());
    let json = serde_json::to_string(&report).expect("the report serialises");

    for name in [
        "schemaVersion",
        "modelPosterior",
        "targetModelPosterior",
        "strictFeasible",
        "currentFeasible",
        "validAssignments",
        "logLikelihood",
        "carrierRisk",
        "atRisk",
        "partnerId",
        "childRisk",
        "carrierSon",
        "carrierDaughter",
    ] {
        assert!(
            json.contains(&format!("\"{name}\"")),
            "the report is missing the field \"{name}\""
        );
    }

    // The snake_case spellings must not appear.
    for name in [
        "strict_feasible",
        "valid_assignments",
        "log_likelihood",
        "carrier_risk",
    ] {
        assert!(
            !json.contains(&format!("\"{name}\"")),
            "the report still uses the field name \"{name}\""
        );
    }
}

#[test]
fn the_input_uses_the_snake_case_names_the_schema_declares() {
    let payload = serde_json::to_string(&sample_input()).expect("the input serialises");
    for name in [
        "schema_version",
        "target_individual_id",
        "target_partner_id",
        "mother_id",
        "father_id",
        "obligate_carrier",
        "allele_freq_q",
        "phenocopy_rate",
        "de_novo_rate",
        "founder_inbreeding",
    ] {
        assert!(
            payload.contains(&format!("\"{name}\"")),
            "the input is missing the field \"{name}\""
        );
    }
}

/// The JSON boundary cannot carry `-Infinity`, so a mode with no possible
/// assignment serialises as `null` for its likelihood. The web app reads that
/// as "no evidence", which is what the value means.
#[test]
fn an_impossible_model_serialises_its_likelihood_as_null() {
    let mut input = sample_input();
    // An affected daughter of an unaffected father rules out X-linked recessive.
    input.persons[2].sex = Sex::Female;
    input.persons[2].affected = Some(true);

    let payload = serde_json::to_string(&input).expect("the input serialises");
    let json = evaluate_pedigree_json(&payload).expect("the payload is screened");
    assert!(
        json.contains("\"logLikelihood\":null"),
        "an impossible model must write a null likelihood"
    );
}

#[test]
fn the_json_boundary_round_trips_a_report() {
    let payload = serde_json::to_string(&sample_input()).expect("the input serialises");
    let json = evaluate_pedigree_json(&payload).expect("the payload is screened");
    let parsed: AnalysisReport = serde_json::from_str(&json).expect("the report parses back");
    assert_eq!(parsed.modes.len(), 6);
    assert_eq!(parsed.individuals.len(), 3);
}

#[test]
fn the_json_boundary_rejects_a_malformed_payload_without_panicking() {
    assert!(evaluate_pedigree_json("{not json").is_err());
    assert!(evaluate_pedigree_json("{}").is_err());
    assert!(evaluate_pedigree_json(
        r#"{"schema_version":2,"persons":[],"config":{"penetrance":1,"phenocopy_rate":0,"de_novo_rate":0,"allele_freq_q":0.01}}"#
    )
    .is_err());
}

/// Malformed parentage beyond a same-sex couple: the boundary must warn and
/// still return a report, never panic or loop.
#[test]
fn impossible_parentage_is_warned_about_not_a_panic() {
    let report = |payload: &str| -> AnalysisReport {
        let json = evaluate_pedigree_json(payload).expect("the payload is screened");
        serde_json::from_str(&json).expect("the report parses back")
    };

    // The same person is listed as both parents.
    let same_parent = report(
        r#"{
          "schema_version": 1,
          "persons": [
            {"id": "P", "label": "I-1", "sex": "Female", "affected": false},
            {"id": "C", "label": "II-1", "sex": "Male", "affected": true,
             "mother_id": "P", "father_id": "P"}
          ],
          "config": {"penetrance": 1, "phenocopy_rate": 0, "de_novo_rate": 0, "allele_freq_q": 0.01}
        }"#,
    );
    assert_eq!(same_parent.modes.len(), 6);
    assert!(
        same_parent
            .warnings
            .iter()
            .any(|w| w.contains("same person listed as both parents")),
        "warnings: {:?}",
        same_parent.warnings
    );

    // Two people share an id.
    let duplicate = report(
        r#"{
          "schema_version": 1,
          "persons": [
            {"id": "A", "label": "I-1", "sex": "Female", "affected": false},
            {"id": "A", "label": "I-2", "sex": "Male", "affected": false},
            {"id": "B", "label": "II-1", "sex": "Male", "affected": true,
             "mother_id": "A", "father_id": "A"}
          ],
          "config": {"penetrance": 1, "phenocopy_rate": 0, "de_novo_rate": 0, "allele_freq_q": 0.01}
        }"#,
    );
    assert_eq!(duplicate.modes.len(), 6);
    assert!(
        duplicate
            .warnings
            .iter()
            .any(|w| w == "Duplicate individual id: A."),
        "warnings: {:?}",
        duplicate.warnings
    );

    // A person is their own parent: the cycle is reported and every model is
    // refused instead of the walk recursing forever.
    let self_parent = report(
        r#"{
          "schema_version": 1,
          "persons": [
            {"id": "A", "label": "I-1", "sex": "Female", "affected": false, "mother_id": "A"}
          ],
          "config": {"penetrance": 1, "phenocopy_rate": 0, "de_novo_rate": 0, "allele_freq_q": 0.01}
        }"#,
    );
    assert_eq!(self_parent.modes.len(), 6);
    assert!(
        self_parent.warnings.iter().any(|w| w.contains("cycle")),
        "warnings: {:?}",
        self_parent.warnings
    );
    assert!(self_parent
        .modes
        .iter()
        .all(|mode| mode.log_likelihood == f64::NEG_INFINITY));
}

#[test]
fn a_null_penetrance_reads_as_full_penetrance() {
    use genped_solver_core::SolverConfig;
    let config: SolverConfig = serde_json::from_str(
        r#"{"penetrance":null,"phenocopy_rate":null,"de_novo_rate":null,"allele_freq_q":null}"#,
    )
    .expect("nulls are tolerated");
    assert_eq!(config.penetrance, 1.0);
    assert_eq!(config.phenocopy_rate, 0.0);
    assert_eq!(config.de_novo_rate, 0.0);
    assert_eq!(config.allele_freq_q, 0.01);
}

#[test]
fn founder_inbreeding_is_optional_clamped_and_kept_in_the_strict_reading() {
    let old: SolverConfig = serde_json::from_str(
        r#"{"penetrance":1,"phenocopy_rate":0,"de_novo_rate":0,"allele_freq_q":0.01}"#,
    )
    .expect("a missing founder_inbreeding is fine");
    assert_eq!(old.founder_inbreeding, None);

    let null: SolverConfig = serde_json::from_str(
        r#"{"penetrance":1,"phenocopy_rate":0,"de_novo_rate":0,"allele_freq_q":0.01,"founder_inbreeding":null}"#,
    )
    .expect("null is off");
    assert_eq!(null.founder_inbreeding, None);

    let mut config: SolverConfig = serde_json::from_str(
        r#"{"penetrance":1,"phenocopy_rate":0,"de_novo_rate":0,"allele_freq_q":0.01,"founder_inbreeding":2.5}"#,
    )
    .expect("a number is read");
    assert_eq!(config.founder_inbreeding, Some(2.5));
    config = config.clamped();
    assert_eq!(config.founder_inbreeding, Some(1.0));
    // F is a population assumption like q, not a penetrance relaxation.
    assert_eq!(config.strict().founder_inbreeding, Some(1.0));

    // A malformed value is off, not a rejected payload.
    let bad: SolverConfig = serde_json::from_str(
        r#"{"penetrance":1,"phenocopy_rate":0,"de_novo_rate":0,"allele_freq_q":0.01,"founder_inbreeding":"high"}"#,
    )
    .expect("a non-numeric F is off");
    assert_eq!(bad.founder_inbreeding, None);
}

#[test]
fn the_json_boundary_accepts_a_payload_with_missing_optional_fields() {
    // The web app sends the full shape, but an exported file may not.
    let payload = r#"{
      "schema_version": 1,
      "persons": [{"id":"A","sex":"Male","affected":true}],
      "config": {"penetrance":1,"phenocopy_rate":0,"de_novo_rate":0,"allele_freq_q":0.01}
    }"#;
    let json = evaluate_pedigree_json(payload).expect("the payload is screened");
    let parsed: AnalysisReport = serde_json::from_str(&json).expect("the report parses back");
    assert_eq!(parsed.modes.len(), 6);
}

#[test]
fn a_malformed_couple_pair_is_skipped_not_rejected() {
    // The TypeScript engine drops a pair that is not two person ids; the Rust
    // reader documents the same leniency, so serde must not reject the payload.
    let payload = r#"{
      "schema_version": 1,
      "persons": [{"id":"A"},{"id":"B"},{"id":"C"}],
      "config": {"penetrance":1,"phenocopy_rate":0,"de_novo_rate":0,"allele_freq_q":0.01},
      "couples": [["A","B"], ["A", null], ["B"], ["C", 7], ["B","C","A"]]
    }"#;
    let input: PedigreeInput =
        serde_json::from_str(payload).expect("malformed pairs are skipped, not fatal");
    assert_eq!(
        input.couples,
        Some(vec![vec!["A".to_string(), "B".to_string()]])
    );
}

#[test]
fn integral_floats_read_as_generation_and_schema_version() {
    // JSON does not distinguish `1` from `1.0`; the TypeScript engine reads
    // both as integers, so a Python exporter must not be rejected.
    let payload = r#"{
      "schema_version": 1.0,
      "persons": [
        {"id": "A", "label": "I-1", "sex": "Female", "affected": false,
         "obligate_carrier": false, "deceased": false, "generation": 2.0}
      ],
      "config": {"penetrance": 1.0, "phenocopy_rate": 0.0, "de_novo_rate": 0.0,
                 "allele_freq_q": 0.01}
    }"#;
    let input: PedigreeInput = serde_json::from_str(payload).expect("integral floats are integers");
    assert_eq!(input.schema_version, 1);
    assert_eq!(input.persons[0].generation, Some(2));
}

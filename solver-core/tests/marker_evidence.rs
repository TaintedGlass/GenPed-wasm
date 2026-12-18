//! Observed marker calls as evidence in the solver.
//!
//! A call only becomes evidence once the user declares which allele is the
//! disease allele; the solver then reads the call as a dosage and weights it by
//! a per-call error rate. These tests pin the three behaviours that matter:
//! phenotype-only stays unchanged, a dosage can rule a model out, and a
//! non-zero error rate softens that verdict instead of flipping it.

use genped_solver_core::{analyze_pedigree, InheritanceMode, ModeStatus, PedigreeInput};

/// An autosomal-recessive-shaped family: two unaffected parents, one affected
/// child. Phenotype alone admits AR; a homozygous disease-allele call in an
/// unaffected parent does not.
const FAMILY: &str = r#"{
  "schema_version": 1,
  "persons": [
    {"id": "F", "label": "I-1", "sex": "Male", "affected": false, "obligate_carrier": false, "deceased": false},
    {"id": "M", "label": "I-2", "sex": "Female", "affected": false, "obligate_carrier": false, "deceased": false},
    {"id": "C", "label": "II-1", "sex": "Male", "affected": true, "obligate_carrier": false, "deceased": false,
     "mother_id": "M", "father_id": "F"}
  ],
  "config": {"penetrance": 1.0, "phenocopy_rate": 0.0, "de_novo_rate": 0.0, "allele_freq_q": 0.01},
  "target_modes": ["AutosomalRecessive", "AutosomalDominant"],
  "couples": [["F", "M"]]
}"#;

fn solve(extra: &str) -> genped_solver_core::AnalysisReport {
    let payload = if extra.is_empty() {
        FAMILY.to_string()
    } else {
        // Splice the evidence fields into the payload's top level.
        FAMILY.replacen("\"couples\"", &format!("{extra}, \"couples\""), 1)
    };
    evaluate(payload)
}

fn evaluate(payload: String) -> genped_solver_core::AnalysisReport {
    let input: PedigreeInput =
        serde_json::from_str(&payload).expect("the fixture payload must parse");
    analyze_pedigree(&input)
}

fn mode(
    report: &genped_solver_core::AnalysisReport,
    want: InheritanceMode,
) -> &genped_solver_core::ModeReport {
    report
        .modes
        .iter()
        .find(|entry| entry.mode == want)
        .expect("the model must be in the report")
}

#[test]
fn phenotype_only_is_unchanged_without_a_declared_marker() {
    let report = solve("");
    let ar = mode(&report, InheritanceMode::AutosomalRecessive);
    assert_eq!(ar.status, ModeStatus::Compatible);
    let ad = mode(&report, InheritanceMode::AutosomalDominant);
    assert_eq!(ad.status, ModeStatus::RuledOut);
}

#[test]
fn a_homozygous_call_in_an_unaffected_parent_rules_out_recessive() {
    // I-1 carries two disease alleles but is recorded unaffected.
    let report = solve(
        r#""marker_evidence": [{"marker_id": "rs-test", "observed_dosages": {"F": 2}, "error_rate": 0.0}]"#,
    );
    let ar = mode(&report, InheritanceMode::AutosomalRecessive);
    assert_eq!(ar.status, ModeStatus::RuledOut);
    assert!(!ar.strict_feasible);
    assert!(!ar.current_feasible);
    assert!(!ar.log_likelihood.is_finite());
}

#[test]
fn an_error_rate_softens_the_call_instead_of_ruling_the_model_out() {
    let report = solve(
        r#""marker_evidence": [{"marker_id": "rs-test", "observed_dosages": {"F": 2}, "error_rate": 0.05}]"#,
    );
    let ar = mode(&report, InheritanceMode::AutosomalRecessive);
    // A single miscalled probe cannot rule out the true model on its own.
    assert!(ar.current_feasible);
    assert!(ar.log_likelihood.is_finite());
    // The verdict is still "does not fit cleanly", because the phenotype
    // reading of the same person now disagrees with the call.
    assert!(ar.strict_feasible, "the strict reading ignores the call");
}

#[test]
fn a_consistent_call_lowers_the_likelihood() {
    let clean = solve("");
    let with_call = solve(
        r#""marker_evidence": [{"marker_id": "rs-test", "observed_dosages": {"C": 2, "F": 1, "M": 1}, "error_rate": 0.01}]"#,
    );
    let clean_ar = mode(&clean, InheritanceMode::AutosomalRecessive);
    let call_ar = mode(&with_call, InheritanceMode::AutosomalRecessive);
    // Dosages that agree with the AR reading cost only the error rate, so the
    // likelihood drops but stays feasible.
    assert!(call_ar.log_likelihood.is_finite());
    assert!(call_ar.log_likelihood <= clean_ar.log_likelihood);
    assert_eq!(call_ar.status, ModeStatus::Compatible);
}

#[test]
fn a_malformed_or_unknown_dosage_is_dropped() {
    // Person not in the pedigree, and a dosage the genotype space cannot hold.
    let report = solve(
        r#""marker_evidence": [{"marker_id": "rs-test", "observed_dosages": {"nobody": 2, "F": 7}, "error_rate": 0.0}]"#,
    );
    let ar = mode(&report, InheritanceMode::AutosomalRecessive);
    assert_eq!(ar.status, ModeStatus::Compatible);
}

#[test]
fn two_markers_that_agree_are_a_stronger_reading_of_the_same_call() {
    // Both markers tag the same allele, so each one is another independent
    // look at the same dosage. Two agreeing calls cost two error-rate terms,
    // which makes the same evidence sharper, not different in kind.
    let one = solve(
        r#""marker_evidence": [{"marker_id": "rs-a", "observed_dosages": {"F": 2}, "error_rate": 0.05}]"#,
    );
    let two = solve(
        r#""marker_evidence": [{"marker_id": "rs-a", "observed_dosages": {"F": 2}, "error_rate": 0.05}, {"marker_id": "rs-b", "observed_dosages": {"F": 2}, "error_rate": 0.05}]"#,
    );
    let one_ar = mode(&one, InheritanceMode::AutosomalRecessive);
    let two_ar = mode(&two, InheritanceMode::AutosomalRecessive);
    assert!(one_ar.log_likelihood.is_finite() && two_ar.log_likelihood.is_finite());
    assert!(
        two_ar.log_likelihood < one_ar.log_likelihood,
        "each agreeing marker pays its own error-rate term, so the likelihood drops"
    );
}

#[test]
fn calls_that_agree_with_the_model_beat_calls_that_contradict_it() {
    // The child is affected, so recessive reading wants two disease alleles in
    // II-1. Two markers that both report two copies must be more likely than a
    // pair where one of them reports one copy.
    let agreeing = solve(
        r#""marker_evidence": [{"marker_id": "rs-a", "observed_dosages": {"C": 2}, "error_rate": 0.05}, {"marker_id": "rs-b", "observed_dosages": {"C": 2}, "error_rate": 0.05}]"#,
    );
    let disagreeing = solve(
        r#""marker_evidence": [{"marker_id": "rs-a", "observed_dosages": {"C": 2}, "error_rate": 0.05}, {"marker_id": "rs-b", "observed_dosages": {"C": 1}, "error_rate": 0.05}]"#,
    );
    let agree_ar = mode(&agreeing, InheritanceMode::AutosomalRecessive);
    let disagree_ar = mode(&disagreeing, InheritanceMode::AutosomalRecessive);
    assert!(
        disagree_ar.log_likelihood < agree_ar.log_likelihood,
        "a pair where one marker contradicts the model must score lower"
    );
    // Both are still feasible: one bad call is not a contradiction.
    assert!(disagree_ar.current_feasible);
}

#[test]
fn a_per_call_error_rate_overrides_the_batch_rate() {
    // The batch rate says the call is perfect, so the model is ruled out. The
    // person's own rate is poor, so the same call no longer rules it out.
    let batch_clean = solve(
        r#""marker_evidence": [{"marker_id": "rs-test", "observed_dosages": {"F": 2}, "error_rate": 0.0}]"#,
    );
    let per_call_noisy = solve(
        r#""marker_evidence": [{"marker_id": "rs-test", "observed_dosages": {"F": 2}, "error_rate": 0.0, "error_rates": {"F": 0.4}}]"#,
    );
    assert_eq!(
        mode(&batch_clean, InheritanceMode::AutosomalRecessive).status,
        ModeStatus::RuledOut
    );
    let noisy = mode(&per_call_noisy, InheritanceMode::AutosomalRecessive);
    assert!(
        noisy.current_feasible,
        "a doubtful call must not rule the model out"
    );
    assert!(noisy.log_likelihood.is_finite());
}

#[test]
fn an_empty_marker_list_is_the_phenotype_only_answer() {
    let none = solve("");
    let empty = solve(r#""marker_evidence": []"#);
    let a = mode(&none, InheritanceMode::AutosomalRecessive);
    let b = mode(&empty, InheritanceMode::AutosomalRecessive);
    assert_eq!(a.status, b.status);
    assert_eq!(a.log_likelihood, b.log_likelihood);
}

#[test]
fn a_diploid_written_dosage_at_a_hemizygous_locus_reads_as_the_max_admissible() {
    use genped_solver_core::modes::dosage_likelihood;
    use genped_solver_core::Sex;
    // A male at an X-linked locus carries one copy at most. A table that writes
    // the call in diploid form ("GG") means "the one X allele", not an
    // impossible observation that rules the model out at error rate zero.
    assert_eq!(
        dosage_likelihood(InheritanceMode::XLinkedRecessive, Sex::Male, "aY", 2, 0.0),
        1.0
    );
    // A call that really disagrees still costs the error mass.
    assert_eq!(
        dosage_likelihood(InheritanceMode::XLinkedRecessive, Sex::Male, "AY", 2, 0.0),
        0.0
    );
    // The autosomal space still holds two copies.
    assert_eq!(
        dosage_likelihood(InheritanceMode::AutosomalRecessive, Sex::Male, "aa", 2, 0.0),
        1.0
    );
}

#[test]
fn the_wire_format_accepts_the_new_fields() {
    let payload = solve(
        r#""marker_evidence": [{"marker_id": "rs-test", "observed_dosages": {"C": 2}, "error_rate": 0.02}]"#,
    );
    let json = serde_json::to_string(&payload).expect("the report must serialise");
    let round: genped_solver_core::AnalysisReport =
        serde_json::from_str(&json).expect("the report must round-trip");
    assert_eq!(round.modes.len(), payload.modes.len());
}

/// One marker record carrying only a direct likelihood table.
fn table(entries: &[(&str, &[f64])]) -> genped_solver_core::model::MarkerEvidence {
    genped_solver_core::model::MarkerEvidence {
        marker_id: Some("rs-haplotype".into()),
        observed_dosages: std::collections::HashMap::new(),
        error_rate: 0.0,
        error_rates: None,
        likelihoods: Some(
            entries
                .iter()
                .map(|(id, values)| ((*id).to_string(), values.to_vec()))
                .collect(),
        ),
    }
}

#[test]
fn a_two_copy_genotype_reads_the_third_table_entry() {
    use genped_solver_core::modes::evidence_likelihood;
    use genped_solver_core::Sex;

    let record = table(&[("C", &[0.1, 0.2, 0.9])]);
    let likelihood = |genotype: &str| {
        evidence_likelihood(
            InheritanceMode::AutosomalRecessive,
            Sex::Female,
            genotype,
            std::slice::from_ref(&record),
            "C",
        )
    };
    assert_eq!(likelihood("AA"), 0.1);
    assert_eq!(likelihood("Aa"), 0.2);
    assert_eq!(likelihood("aa"), 0.9);
}

#[test]
fn a_hemizygous_male_maps_to_one_copy() {
    use genped_solver_core::modes::evidence_likelihood;
    use genped_solver_core::Sex;

    let record = table(&[("S", &[0.25, 0.75])]);
    let likelihood = |genotype: &str| {
        evidence_likelihood(
            InheritanceMode::XLinkedRecessive,
            Sex::Male,
            genotype,
            std::slice::from_ref(&record),
            "S",
        )
    };
    assert_eq!(likelihood("AY"), 0.25);
    assert_eq!(likelihood("aY"), 0.75);
}

#[test]
fn a_missing_index_and_a_bad_value_are_dropped_at_their_own_index() {
    use genped_solver_core::modes::evidence_likelihood;
    use genped_solver_core::Sex;

    let record = table(&[("C", &[0.5, f64::NAN, -1.0])]);
    let likelihood = |genotype: &str| {
        evidence_likelihood(
            InheritanceMode::AutosomalRecessive,
            Sex::Female,
            genotype,
            std::slice::from_ref(&record),
            "C",
        )
    };
    assert_eq!(likelihood("AA"), 0.5);
    assert_eq!(likelihood("Aa"), 1.0, "a NaN entry is no observation");
    assert_eq!(likelihood("aa"), 1.0, "a negative entry is no observation");
    // An unusable value must not shift a later one onto a different genotype.
    let hole = table(&[("C", &[0.5, f64::NAN, 0.9])]);
    assert_eq!(
        evidence_likelihood(
            InheritanceMode::AutosomalRecessive,
            Sex::Female,
            "aa",
            &[hole],
            "C"
        ),
        0.9
    );
    let short = table(&[("C", &[0.5])]);
    assert_eq!(
        evidence_likelihood(
            InheritanceMode::AutosomalRecessive,
            Sex::Female,
            "aa",
            &[short],
            "C"
        ),
        1.0,
        "an out-of-range index is no observation"
    );
}

#[test]
fn a_payload_without_likelihoods_behaves_exactly_as_before() {
    use genped_solver_core::model::MarkerEvidence;
    use genped_solver_core::modes::{
        dosage_likelihood, evidence_likelihood, log_evidence_likelihood,
    };
    use genped_solver_core::Sex;
    use std::collections::HashMap;

    let dosage = MarkerEvidence {
        marker_id: Some("rs-test".into()),
        observed_dosages: HashMap::from([("C".to_string(), 2)]),
        error_rate: 0.1,
        error_rates: None,
        likelihoods: None,
    };
    let empty = MarkerEvidence {
        likelihoods: Some(HashMap::new()),
        ..dosage.clone()
    };
    let plain = evidence_likelihood(
        InheritanceMode::AutosomalRecessive,
        Sex::Female,
        "aa",
        std::slice::from_ref(&dosage),
        "C",
    );
    assert_eq!(
        plain,
        dosage_likelihood(
            InheritanceMode::AutosomalRecessive,
            Sex::Female,
            "aa",
            2,
            0.1
        )
    );
    assert_eq!(
        plain,
        evidence_likelihood(
            InheritanceMode::AutosomalRecessive,
            Sex::Female,
            "aa",
            std::slice::from_ref(&empty),
            "C"
        )
    );
    assert_eq!(
        log_evidence_likelihood(
            InheritanceMode::AutosomalRecessive,
            Sex::Female,
            "aa",
            std::slice::from_ref(&empty),
            "C"
        ),
        plain.ln()
    );
}

#[test]
fn a_likelihood_table_without_dosages_is_read_from_the_wire() {
    // F is unaffected, but the table says two disease copies: AR is ruled out.
    // A record with no dosages must survive on its table alone.
    let report = solve(
        r#""marker_evidence": [{"marker_id": "rs-hap", "observed_dosages": {}, "likelihoods": {"F": [0.0, 0.0, 1.0]}}]"#,
    );
    assert_eq!(
        mode(&report, InheritanceMode::AutosomalRecessive).status,
        ModeStatus::RuledOut
    );
}

#[test]
fn an_unknown_persons_table_is_dropped_and_the_table_is_capped() {
    let unknown = solve(
        r#""marker_evidence": [{"marker_id": "rs-hap", "observed_dosages": {}, "likelihoods": {"nobody": [0.0, 0.0, 1.0]}}]"#,
    );
    let plain = solve("");
    assert_eq!(
        mode(&unknown, InheritanceMode::AutosomalRecessive).log_likelihood,
        mode(&plain, InheritanceMode::AutosomalRecessive).log_likelihood
    );
    // A fourth entry is capped, but the third still forces two copies.
    let capped = solve(
        r#""marker_evidence": [{"marker_id": "rs-hap", "observed_dosages": {}, "likelihoods": {"F": [0.0, 0.0, 1.0, 0.0]}}]"#,
    );
    assert_eq!(
        mode(&capped, InheritanceMode::AutosomalRecessive).status,
        ModeStatus::RuledOut
    );
}

#[test]
fn a_rejected_likelihood_index_is_no_observation_not_a_shifted_table() {
    // The TS boundary encodes an unusable index as -1 so every later value
    // keeps its index. Both engines must reject that index alone: a table with
    // no usable entry for this genotype is no observation, never another
    // genotype's likelihood.
    let sentinel = solve(
        r#""marker_evidence": [{"marker_id": "rs-hap", "observed_dosages": {}, "likelihoods": {"F": [-1.0, 1.0, 1.0]}}]"#,
    );
    let plain = solve("");
    assert_eq!(
        mode(&sentinel, InheritanceMode::AutosomalRecessive).log_likelihood,
        mode(&plain, InheritanceMode::AutosomalRecessive).log_likelihood
    );
    // The sentinel is not compacted away: index 1 still holds its 1.0. If it
    // were dropped, the trailing 0.0 would move to index 1 and rule AR out
    // (the affected child means an unaffected F must be a carrier).
    let not_shifted = solve(
        r#""marker_evidence": [{"marker_id": "rs-hap", "observed_dosages": {}, "likelihoods": {"F": [-1.0, 1.0, 0.0]}}]"#,
    );
    assert_eq!(
        mode(&not_shifted, InheritanceMode::AutosomalRecessive).status,
        ModeStatus::Compatible
    );
}

#[test]
fn an_unusable_table_is_no_observation_even_when_a_dosage_exists() {
    // F has a dosage call that would constrain AR, but a declared table with
    // no usable entry replaces it for this record: no observation, never a
    // fallback to the dosage.
    let with_table = solve(
        r#""marker_evidence": [{"marker_id": "rs-hap", "observed_dosages": {"F": 2}, "likelihoods": {"F": [-1.0]}}]"#,
    );
    let plain = solve("");
    for want in [
        InheritanceMode::AutosomalRecessive,
        InheritanceMode::AutosomalDominant,
    ] {
        assert_eq!(
            mode(&with_table, want).log_likelihood,
            mode(&plain, want).log_likelihood,
            "{}: the dosage must not come back",
            want.id()
        );
    }
}

#[test]
fn a_null_likelihood_table_is_the_same_payload() {
    let plain = solve(
        r#""marker_evidence": [{"marker_id": "rs-test", "observed_dosages": {"F": 2}, "error_rate": 0.05}]"#,
    );
    let nulled = solve(
        r#""marker_evidence": [{"marker_id": "rs-test", "observed_dosages": {"F": 2}, "error_rate": 0.05, "likelihoods": null}]"#,
    );
    assert_eq!(
        mode(&plain, InheritanceMode::AutosomalRecessive).log_likelihood,
        mode(&nulled, InheritanceMode::AutosomalRecessive).log_likelihood
    );
}

#[test]
fn malformed_likelihood_entries_are_no_observation_not_a_rejected_payload() {
    // Non-array tables and empty tables are skipped, unusable entries stay at
    // their own index, and the record survives on its table alone.
    let input: PedigreeInput = serde_json::from_str(
        r#"{
          "schema_version": 1,
          "persons": [
            {"id": "F", "label": "I-1", "sex": "Male", "affected": false},
            {"id": "M", "label": "I-2", "sex": "Female", "affected": false}
          ],
          "config": {"penetrance": 1.0, "phenocopy_rate": 0.0, "de_novo_rate": 0.0,
                     "allele_freq_q": 0.01},
          "marker_evidence": [{
            "marker_id": "rs-hap",
            "observed_dosages": {},
            "likelihoods": {
              "F": [null, 0.5, "bad", 0.9],
              "M": "not-an-array",
              "empty": []
            }
          }]
        }"#,
    )
    .expect("malformed tables must not reject the payload");
    let record = &input.marker_evidence.as_ref().expect("record kept")[0];
    let tables = record.likelihoods.as_ref().expect("tables kept");
    assert_eq!(tables.len(), 1);
    assert_eq!(tables["F"], vec![-1.0, 0.5, -1.0]);
    assert!(!tables.contains_key("M"));
    assert!(!tables.contains_key("empty"));
}

#[test]
fn an_all_unusable_likelihood_table_blocks_dosage_fallback() {
    // A declared table with only nulls is present as "no observation", so the
    // dosage beside it must not come back.
    let with_table = solve(
        r#""marker_evidence": [{"marker_id": "rs-hap", "observed_dosages": {"F": 2}, "likelihoods": {"F": [null, null]}}]"#,
    );
    let plain = solve("");
    for want in [
        InheritanceMode::AutosomalRecessive,
        InheritanceMode::AutosomalDominant,
    ] {
        assert_eq!(
            mode(&with_table, want).log_likelihood,
            mode(&plain, want).log_likelihood,
            "{}: the dosage must not come back",
            want.id()
        );
    }
}

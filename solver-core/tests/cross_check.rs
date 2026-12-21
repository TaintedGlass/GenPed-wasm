//! The cross-check against the TypeScript reference engine.
//!
//! `tests/fixtures.json` is written by the Vitest suite in
//! `web/src/engine/fixtures.test.ts`. The TypeScript engine is the reference
//! implementation; this suite reads the same file and checks that the Rust port
//! agrees with it on every verdict, posterior and likelihood.
//!
//! A disagreement means one of the two engines is wrong, however it is
//! written.

use genped_solver_core::inference::{analyze_pedigree_with, AnalyzeOptions};
use genped_solver_core::model::{AnalysisReport, PedigreeInput};
use genped_solver_core::{analyze_pedigree, presets};
use serde_json::Value;

fn fixtures_path() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures.json")
}

fn load_fixtures() -> Vec<Value> {
    let text = std::fs::read_to_string(fixtures_path()).expect("fixtures.json is readable");
    serde_json::from_str(&text).expect("fixtures.json is valid JSON")
}

/// The number at a pointer, or `-inf` when the fixture holds `null`.
///
/// The TypeScript suite writes the report with `JSON.stringify`, which turns
/// `-Infinity` into `null`. The Rust side reads the same convention.
fn number(value: &Value, pointer: &str) -> f64 {
    match value.pointer(pointer) {
        Some(Value::Number(n)) => n.as_f64().expect("a finite number"),
        Some(Value::Null) | None => f64::NEG_INFINITY,
        Some(other) => panic!("expected a number at {pointer}, found {other}"),
    }
}

#[test]
fn fixtures_file_exists_and_is_not_empty() {
    let fixtures = load_fixtures();
    assert!(!fixtures.is_empty(), "the fixture file must hold cases");
}

#[test]
fn rust_engine_matches_the_typescript_reference() {
    let fixtures = load_fixtures();
    let mut checked = 0usize;

    for case in &fixtures {
        let name = case["name"].as_str().unwrap_or("(unnamed)");
        let input: PedigreeInput =
            serde_json::from_value(case["input"].clone()).expect("the fixture input parses");
        let expected = &case["expected"];

        // A fixture may carry test-only solver options (a lowered factor cap)
        // that are not part of the wire payload.
        let options = AnalyzeOptions {
            max_factor_entries: case["options"]["maxFactorEntries"]
                .as_u64()
                .map(|cap| cap as usize)
                .unwrap_or_else(|| genped_solver_core::peeling::MAX_FACTOR_ENTRIES),
            ..AnalyzeOptions::default()
        };
        let report: AnalysisReport = analyze_pedigree_with(&input, options);

        assert_eq!(
            report.modes.len(),
            expected["modes"].as_array().unwrap().len(),
            "{name}: mode count"
        );

        for (i, mode) in report.modes.iter().enumerate() {
            let want = &expected["modes"][i];
            assert_eq!(
                mode.mode.id(),
                want["mode"].as_str().unwrap(),
                "{name}: mode order"
            );
            assert_eq!(
                format!("{:?}", mode.status),
                want["status"].as_str().unwrap(),
                "{name}/{}: status",
                mode.mode.id()
            );
            assert_eq!(
                mode.strict_feasible,
                want["strictFeasible"].as_bool().unwrap(),
                "{name}/{}: strictFeasible",
                mode.mode.id()
            );
            assert_eq!(
                mode.current_feasible,
                want["currentFeasible"].as_bool().unwrap(),
                "{name}/{}: currentFeasible",
                mode.mode.id()
            );
            // No fixture sits near 2^53: the count is a product of per-person
            // genotype spaces, so reaching it needs a pedigree far larger than
            // any test can enumerate, and both engines count through an f64
            // there anyway. The conversion is pinned by peeling's unit test
            // and the shared "> 9e15" prose by the web suite; every fixture
            // here is well below the limit and compared exactly.
            assert_eq!(
                mode.valid_assignments,
                want["validAssignments"].as_u64().unwrap(),
                "{name}/{}: validAssignments",
                mode.mode.id()
            );
            assert_eq!(
                mode.truncated,
                want["truncated"].as_bool().unwrap(),
                "{name}/{}: truncated",
                mode.mode.id()
            );
            assert_eq!(
                mode.truncation_reason,
                want["truncationReason"].as_str().map(str::to_string),
                "{name}/{}: truncationReason",
                mode.mode.id()
            );
            assert_eq!(
                mode.explanation,
                want["explanation"].as_str().unwrap(),
                "{name}/{}: explanation",
                mode.mode.id()
            );

            let want_conflicts: Vec<String> = want["conflicts"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect();
            assert_eq!(
                mode.conflicts,
                want_conflicts,
                "{name}/{}: conflicts",
                mode.mode.id()
            );

            // The likelihood may be -inf, so it is compared with a tolerance
            // rather than for exact equality.
            let want_ll = number(want, "/logLikelihood");
            assert!(
                (mode.log_likelihood - want_ll).abs() < 1e-9
                    || (mode.log_likelihood.is_infinite() && want_ll.is_infinite()),
                "{name}/{}: logLikelihood {} vs {want_ll}",
                mode.mode.id(),
                mode.log_likelihood
            );

            // Every individual's genotype distribution. The expected list is
            // asserted first: iterating the Rust report alone would never
            // notice an individual it dropped.
            let want_individuals = want["individuals"].as_array().unwrap();
            assert_eq!(
                mode.individuals.len(),
                want_individuals.len(),
                "{name}/{}: individuals length",
                mode.mode.id()
            );
            let mut got_ids: Vec<&str> = mode
                .individuals
                .iter()
                .map(|person| person.id.as_str())
                .collect();
            let mut want_ids: Vec<&str> = want_individuals
                .iter()
                .map(|person| person["id"].as_str().unwrap())
                .collect();
            got_ids.sort_unstable();
            want_ids.sort_unstable();
            assert_eq!(
                got_ids,
                want_ids,
                "{name}/{}: individuals ids",
                mode.mode.id()
            );
            for person in &mode.individuals {
                let want_person = want_individuals
                    .iter()
                    .find(|p| p["id"] == person.id.as_str())
                    .unwrap_or_else(|| panic!("{name}: no expected individual {}", person.id));
                assert_eq!(
                    person.posteriors.len(),
                    want_person["posteriors"].as_array().unwrap().len(),
                    "{name}/{}: {} posterior count",
                    mode.mode.id(),
                    person.id
                );
                for (j, genotype) in person.posteriors.iter().enumerate() {
                    let want_genotype = &want_person["posteriors"][j];
                    assert_eq!(
                        genotype.genotype,
                        want_genotype["genotype"].as_str().unwrap(),
                        "{name}/{}: {} genotype order",
                        mode.mode.id(),
                        person.id
                    );
                    assert_eq!(
                        genotype.label,
                        want_genotype["label"].as_str().unwrap(),
                        "{name}/{}: {} genotype label",
                        mode.mode.id(),
                        person.id
                    );
                    assert!(
                        (genotype.prob - number(want_genotype, "/prob")).abs() < 1e-9,
                        "{name}/{}: {} {} probability {} vs {}",
                        mode.mode.id(),
                        person.id,
                        genotype.genotype,
                        genotype.prob,
                        number(want_genotype, "/prob")
                    );
                    assert_eq!(
                        genotype.at_risk,
                        want_genotype["atRisk"].as_bool().unwrap(),
                        "{name}/{}: {} atRisk",
                        mode.mode.id(),
                        person.id
                    );
                    assert_eq!(
                        genotype.carrier,
                        want_genotype["carrier"].as_bool().unwrap(),
                        "{name}/{}: {} carrier",
                        mode.mode.id(),
                        person.id
                    );
                }
                assert!(
                    (person.carrier_risk - number(want_person, "/carrierRisk")).abs() < 1e-9,
                    "{name}/{}: {} carrierRisk",
                    mode.mode.id(),
                    person.id
                );
            }

            // The focused individual's report.
            match &mode.target {
                None => assert!(
                    want["target"].is_null(),
                    "{name}/{}: unexpected target",
                    mode.mode.id()
                ),
                Some(target) => {
                    let want_target = &want["target"];
                    assert_eq!(
                        target.id,
                        want_target["id"].as_str().unwrap(),
                        "{name}/{}: target id",
                        mode.mode.id()
                    );
                    assert_eq!(
                        target.posteriors.len(),
                        want_target["posteriors"].as_array().unwrap().len(),
                        "{name}/{}: target posterior count",
                        mode.mode.id()
                    );
                    for (j, genotype) in target.posteriors.iter().enumerate() {
                        let want_genotype = &want_target["posteriors"][j];
                        assert_eq!(
                            genotype.genotype,
                            want_genotype["genotype"].as_str().unwrap(),
                            "{name}/{}: target genotype order",
                            mode.mode.id()
                        );
                        assert_eq!(
                            genotype.label,
                            want_genotype["label"].as_str().unwrap(),
                            "{name}/{}: target genotype label",
                            mode.mode.id()
                        );
                        assert!(
                            (genotype.prob - number(want_genotype, "/prob")).abs() < 1e-9,
                            "{name}/{}: target {} probability",
                            mode.mode.id(),
                            genotype.genotype
                        );
                        assert_eq!(
                            genotype.at_risk,
                            want_genotype["atRisk"].as_bool().unwrap(),
                            "{name}/{}: target {} atRisk",
                            mode.mode.id(),
                            genotype.genotype
                        );
                        assert_eq!(
                            genotype.carrier,
                            want_genotype["carrier"].as_bool().unwrap(),
                            "{name}/{}: target {} carrier",
                            mode.mode.id(),
                            genotype.genotype
                        );
                    }
                    assert!(
                        (target.carrier_risk - number(want_target, "/carrierRisk")).abs() < 1e-9,
                        "{name}/{}: target carrierRisk",
                        mode.mode.id()
                    );
                }
            }

            // The couple's offspring risk.
            match &mode.couple {
                None => assert!(
                    want["couple"].is_null(),
                    "{name}/{}: unexpected couple",
                    mode.mode.id()
                ),
                Some(couple) => {
                    let want_couple = &want["couple"];
                    assert_eq!(
                        couple.partner_id,
                        want_couple["partnerId"].as_str().unwrap(),
                        "{name}/{}: partnerId",
                        mode.mode.id()
                    );
                    for (field, got) in [
                        ("son", couple.child_risk.son),
                        ("daughter", couple.child_risk.daughter),
                        ("carrierSon", couple.child_risk.carrier_son),
                        ("carrierDaughter", couple.child_risk.carrier_daughter),
                    ] {
                        let want_value = number(want_couple, &format!("/childRisk/{field}"));
                        assert!(
                            (got - want_value).abs() < 1e-9,
                            "{name}/{}: childRisk {field} {got} vs {want_value}",
                            mode.mode.id()
                        );
                    }
                }
            }
        }

        // The model posterior.
        let want_posterior = expected["modelPosterior"].as_array().unwrap();
        assert_eq!(
            report.model_posterior.len(),
            want_posterior.len(),
            "{name}: modelPosterior length"
        );
        for (i, entry) in report.model_posterior.iter().enumerate() {
            assert_eq!(
                entry.mode.id(),
                want_posterior[i]["mode"].as_str().unwrap(),
                "{name}: modelPosterior order"
            );
            assert!(
                (entry.weight - number(&want_posterior[i], "/weight")).abs() < 1e-9,
                "{name}: modelPosterior {} weight {} vs {}",
                entry.mode.id(),
                entry.weight,
                number(&want_posterior[i], "/weight")
            );
        }

        // The warnings.
        let want_warnings: Vec<String> = expected["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        assert_eq!(report.warnings, want_warnings, "{name}: warnings");
        assert_eq!(
            report.schema_version,
            expected["schemaVersion"].as_i64().unwrap(),
            "{name}: schemaVersion"
        );

        // The person summary the UI lists names and ids from.
        let want_individuals = expected["individuals"].as_array().unwrap();
        assert_eq!(
            report.individuals.len(),
            want_individuals.len(),
            "{name}: individuals length"
        );
        for (i, person) in report.individuals.iter().enumerate() {
            assert_eq!(
                person.id,
                want_individuals[i]["id"].as_str().unwrap(),
                "{name}: individuals order"
            );
            assert_eq!(
                person.label,
                want_individuals[i]["label"].as_str().unwrap(),
                "{name}/{}: individuals label",
                person.id
            );
        }

        // The selected person's own evidence about the mode.
        if let Some(want_target) = expected.get("targetModelPosterior") {
            let want_target = want_target.as_array().unwrap();
            assert_eq!(
                report.target_model_posterior.len(),
                want_target.len(),
                "{name}: targetModelPosterior length"
            );
            for (i, person) in report.target_model_posterior.iter().enumerate() {
                let want_person = &want_target[i];
                assert_eq!(
                    person.id,
                    want_person["id"].as_str().unwrap(),
                    "{name}: targetModelPosterior order"
                );
                assert_eq!(
                    person.informative,
                    want_person["informative"].as_bool().unwrap(),
                    "{name}/{}: informative",
                    person.id
                );
                let want_posterior = want_person["posterior"].as_array().unwrap();
                assert_eq!(
                    person.posterior.len(),
                    want_posterior.len(),
                    "{name}/{}: target posterior length",
                    person.id
                );
                for (j, entry) in person.posterior.iter().enumerate() {
                    assert_eq!(
                        entry.mode.id(),
                        want_posterior[j]["mode"].as_str().unwrap(),
                        "{name}/{}: target posterior order",
                        person.id
                    );
                    assert!(
                        (entry.weight - number(&want_posterior[j], "/weight")).abs() < 1e-9,
                        "{name}/{} {} weight {} vs {}",
                        person.id,
                        entry.mode.id(),
                        entry.weight,
                        number(&want_posterior[j], "/weight")
                    );
                }
            }
        }

        checked += 1;
    }

    assert!(checked >= 9, "expected at least the nine preset cases");
}

#[test]
fn the_nine_presets_are_present_and_analysable() {
    let fixtures = load_fixtures();
    for preset in presets() {
        let name = format!("preset:{}", preset.id);
        assert!(
            fixtures.iter().any(|f| f["name"] == name.as_str()),
            "the fixture file must contain {name}"
        );
    }
}

#[test]
fn every_preset_matches_its_typescript_fixture() {
    // The preset table is a hand-kept mirror of the TypeScript one. Comparing
    // the pedigree, config and proband against fixtures generated from it is
    // what makes that claim checkable: a tag drifted before and nothing
    // noticed.
    let fixtures = load_fixtures();
    for preset in presets() {
        let name = format!("preset:{}", preset.id);
        let fixture = fixtures
            .iter()
            .find(|f| f["name"] == name.as_str())
            .unwrap_or_else(|| panic!("the fixture file must contain {name}"));
        let input: PedigreeInput =
            serde_json::from_value(fixture["input"].clone()).expect("fixture input");
        assert_eq!(
            preset.name,
            fixture["preset"]["name"].as_str().unwrap_or_default(),
            "{name}: display name"
        );
        assert_eq!(
            preset.tag,
            fixture["preset"]["tag"].as_str().unwrap_or_default(),
            "{name}: tag"
        );
        assert_eq!(preset.persons, input.persons, "{name}: persons");
        assert_eq!(preset.config, input.config, "{name}: config");
        assert_eq!(
            Some(preset.proband_id.to_string()),
            input.target_individual_id,
            "{name}: proband"
        );
    }
}

#[test]
fn every_preset_leads_with_its_focus_mode() {
    for preset in presets() {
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
        let report = analyze_pedigree(&input);
        let mut sorted = report.model_posterior.clone();
        sorted.sort_by(|a, b| b.weight.partial_cmp(&a.weight).unwrap());
        if preset.id == "starter" {
            // The starter trio carries no phenotype at all, so no model wins it.
            assert!(sorted[0].weight < 0.4, "starter: no model should win");
            continue;
        }
        assert_eq!(
            sorted[0].mode.id(),
            preset.focus_mode.id(),
            "{}: posterior order",
            preset.id
        );
    }
}

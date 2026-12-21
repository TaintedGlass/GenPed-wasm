//! The nine authored teaching cases.
//!
//! The pedigree, config and proband mirror `web/src/engine/presets.ts`. The
//! TypeScript-generated fixtures in `tests/fixtures.json` are checked against
//! this table from both sides: `cross_check.rs` compares each preset's fields
//! with its fixture, and the unit test below asserts the id sequence here is
//! exactly the fixture id sequence, so a preset added, dropped or reordered on
//! either side fails a test. Name and tag are display metadata only.

use crate::model::{InheritanceMode, Person, Sex, SolverConfig};

#[derive(Debug, Clone)]
pub struct Preset {
    pub id: &'static str,
    pub name: &'static str,
    pub tag: &'static str,
    pub focus_mode: InheritanceMode,
    pub proband_id: &'static str,
    pub config: SolverConfig,
    pub persons: Vec<Person>,
}

fn person(
    id: &str,
    label: &str,
    sex: Sex,
    affected: bool,
    mother_id: Option<&str>,
    father_id: Option<&str>,
) -> Person {
    Person {
        id: id.to_string(),
        label: label.to_string(),
        sex,
        affected: Some(affected),
        obligate_carrier: false,
        deceased: false,
        mother_id: mother_id.map(str::to_string),
        father_id: father_id.map(str::to_string),
        generation: None,
        twin_id: None,
        twin_zygosity: None,
    }
}

/// Public API: exercised only by tests/cross_check.rs to cross-check TS↔Rust preset tables. Do not delete.
/// The nine cases, in the order the web app lists them.
pub fn presets() -> Vec<Preset> {
    vec![
        Preset {
            id: "starter",
            name: "Starter trio",
            tag: "TRIO",
            focus_mode: InheritanceMode::AutosomalDominant,
            proband_id: "p3",
            config: SolverConfig::default(),
            persons: vec![
                person("p1", "I-1", Sex::Male, false, None, None),
                person("p2", "I-2", Sex::Female, false, None, None),
                person("p3", "II-1", Sex::Unknown, false, Some("p2"), Some("p1")),
            ],
        },
        Preset {
            id: "ar-skip",
            name: "Recessive, one generation skipped",
            tag: "AR",
            focus_mode: InheritanceMode::AutosomalRecessive,
            proband_id: "p6",
            config: SolverConfig {
                allele_freq_q: 0.02,
                ..SolverConfig::default()
            },
            persons: vec![
                person("p1", "I-1", Sex::Male, false, None, None),
                person("p2", "I-2", Sex::Female, false, None, None),
                person("p3", "II-1", Sex::Female, false, Some("p2"), Some("p1")),
                person("p4", "II-2", Sex::Male, false, None, None),
                person("p5", "II-3", Sex::Male, false, Some("p2"), Some("p1")),
                person("p6", "III-1", Sex::Male, true, Some("p3"), Some("p4")),
                person("p7", "III-2", Sex::Female, true, Some("p3"), Some("p4")),
            ],
        },
        Preset {
            id: "xlr-hemophilia",
            name: "X-linked recessive bleeding disorder",
            tag: "XLR",
            focus_mode: InheritanceMode::XLinkedRecessive,
            proband_id: "p5",
            config: SolverConfig {
                allele_freq_q: 0.01,
                ..SolverConfig::default()
            },
            persons: vec![
                person("p1", "I-1", Sex::Male, false, None, None),
                person("p2", "I-2", Sex::Female, false, None, None),
                person("p3", "II-1", Sex::Male, true, Some("p2"), Some("p1")),
                person("p4", "II-2", Sex::Female, false, Some("p2"), Some("p1")),
                person("p5", "II-3", Sex::Male, true, Some("p2"), Some("p1")),
                person("p6", "III-1", Sex::Male, true, Some("p4"), Some("p7")),
                person("p7", "II-4", Sex::Male, false, None, None),
                person("p8", "III-2", Sex::Female, false, Some("p4"), Some("p7")),
            ],
        },
        Preset {
            id: "xld",
            name: "X-linked dominant, father to daughters",
            tag: "XLD",
            focus_mode: InheritanceMode::XLinkedDominant,
            proband_id: "p3",
            config: SolverConfig {
                allele_freq_q: 0.005,
                ..SolverConfig::default()
            },
            persons: vec![
                person("p1", "I-1", Sex::Male, true, None, None),
                person("p2", "I-2", Sex::Female, false, None, None),
                person("p3", "II-1", Sex::Female, true, Some("p2"), Some("p1")),
                person("p4", "II-2", Sex::Male, false, Some("p2"), Some("p1")),
                person("p5", "II-3", Sex::Female, true, Some("p2"), Some("p1")),
            ],
        },
        Preset {
            id: "ylinked",
            name: "Y-linked, father to every son",
            tag: "Y",
            focus_mode: InheritanceMode::YLinked,
            proband_id: "p1",
            config: SolverConfig {
                allele_freq_q: 0.01,
                ..SolverConfig::default()
            },
            persons: vec![
                person("p1", "I-1", Sex::Male, true, None, None),
                person("p2", "I-2", Sex::Female, false, None, None),
                person("p3", "II-1", Sex::Male, true, Some("p2"), Some("p1")),
                person("p4", "II-2", Sex::Male, true, Some("p2"), Some("p1")),
                person("p5", "II-3", Sex::Female, false, Some("p2"), Some("p1")),
                person("p6", "III-1", Sex::Male, true, None, Some("p3")),
            ],
        },
        Preset {
            id: "mitochondrial",
            name: "Mitochondrial, maternal inheritance",
            tag: "MT",
            focus_mode: InheritanceMode::Mitochondrial,
            proband_id: "p1",
            config: SolverConfig {
                allele_freq_q: 0.02,
                ..SolverConfig::default()
            },
            persons: vec![
                person("p1", "I-1", Sex::Female, true, None, None),
                person("p2", "I-2", Sex::Male, false, None, None),
                person("p3", "II-1", Sex::Male, true, Some("p1"), Some("p2")),
                person("p4", "II-2", Sex::Female, true, Some("p1"), Some("p2")),
                person("p5", "II-3", Sex::Male, false, None, None),
                person("p6", "III-1", Sex::Male, true, Some("p4"), Some("p5")),
                person("p7", "III-2", Sex::Female, true, Some("p4"), Some("p5")),
            ],
        },
        Preset {
            id: "consanguineous",
            name: "First-cousin mating",
            tag: "AR",
            focus_mode: InheritanceMode::AutosomalRecessive,
            proband_id: "p9",
            config: SolverConfig {
                allele_freq_q: 0.01,
                ..SolverConfig::default()
            },
            persons: vec![
                person("p1", "I-1", Sex::Male, false, None, None),
                person("p2", "I-2", Sex::Female, false, None, None),
                person("p3", "II-1", Sex::Female, false, Some("p2"), Some("p1")),
                person("p4", "II-2", Sex::Male, false, Some("p2"), Some("p1")),
                person("p5", "II-3", Sex::Male, false, None, None),
                person("p6", "II-4", Sex::Female, false, None, None),
                person("p7", "III-1", Sex::Female, false, Some("p3"), Some("p5")),
                person("p8", "III-2", Sex::Male, false, Some("p6"), Some("p4")),
                person("p9", "IV-1", Sex::Male, true, Some("p7"), Some("p8")),
                person("p10", "IV-2", Sex::Female, true, Some("p7"), Some("p8")),
            ],
        },
        Preset {
            id: "ad-incomplete",
            name: "Dominant with incomplete penetrance",
            tag: "AD",
            focus_mode: InheritanceMode::AutosomalDominant,
            proband_id: "p5",
            config: SolverConfig {
                penetrance: 0.65,
                allele_freq_q: 0.005,
                ..SolverConfig::default()
            },
            persons: vec![
                person("p1", "I-1", Sex::Male, true, None, None),
                person("p2", "I-2", Sex::Female, false, None, None),
                person("p3", "II-1", Sex::Male, false, Some("p2"), Some("p1")),
                person("p4", "II-2", Sex::Female, false, None, None),
                person("p5", "III-1", Sex::Male, true, Some("p4"), Some("p3")),
                person("p6", "III-2", Sex::Female, true, Some("p4"), Some("p3")),
                person("p7", "III-3", Sex::Female, false, Some("p4"), Some("p3")),
            ],
        },
        Preset {
            id: "mixed",
            name: "Consanguinity plus a de novo allele",
            tag: "AD / AR",
            focus_mode: InheritanceMode::AutosomalDominant,
            proband_id: "p9",
            config: SolverConfig {
                penetrance: 0.9,
                de_novo_rate: 0.004,
                allele_freq_q: 0.003,
                ..SolverConfig::default()
            },
            persons: vec![
                person("p1", "I-1", Sex::Male, false, None, None),
                person("p2", "I-2", Sex::Female, false, None, None),
                person("p3", "II-1", Sex::Female, false, Some("p2"), Some("p1")),
                person("p4", "II-2", Sex::Male, false, Some("p2"), Some("p1")),
                person("p5", "II-3", Sex::Male, false, None, None),
                person("p6", "II-4", Sex::Female, false, None, None),
                person("p7", "III-1", Sex::Female, false, Some("p3"), Some("p5")),
                person("p8", "III-2", Sex::Male, false, Some("p6"), Some("p4")),
                person("p9", "IV-1", Sex::Male, true, Some("p7"), Some("p8")),
                person("p10", "IV-2", Sex::Female, true, Some("p7"), Some("p8")),
            ],
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_names() -> Vec<String> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures.json");
        let text = std::fs::read_to_string(path).expect("fixtures.json is readable");
        let fixtures: Vec<serde_json::Value> =
            serde_json::from_str(&text).expect("fixtures.json is valid JSON");
        fixtures
            .iter()
            .filter_map(|fixture| fixture["name"].as_str())
            .map(str::to_string)
            .collect()
    }

    #[test]
    fn the_preset_table_matches_the_typescript_fixture_set() {
        // `cross_check.rs` looks fixtures up starting from this table, so on
        // its own it cannot see a TS-only preset or a dropped Rust preset.
        // Exact sequence equality closes both directions; the order is the
        // order the web app lists them.
        let fixture_ids: Vec<String> = fixture_names()
            .iter()
            .filter_map(|name| name.strip_prefix("preset:"))
            .map(str::to_string)
            .collect();
        let preset_ids: Vec<String> = presets()
            .iter()
            .map(|preset| preset.id.to_string())
            .collect();
        assert_eq!(preset_ids, fixture_ids);
    }

    #[test]
    fn the_starter_preset_focuses_on_autosomal_dominant() {
        // The starter trio carries no phenotype, so `cross_check.rs` skips it
        // in the posterior-order check: pin the Rust side of its focus mode
        // here. The TypeScript side still needs the same assertion.
        let starter = presets()
            .into_iter()
            .find(|preset| preset.id == "starter")
            .expect("the starter preset exists");
        assert_eq!(starter.focus_mode, InheritanceMode::AutosomalDominant);
    }
}

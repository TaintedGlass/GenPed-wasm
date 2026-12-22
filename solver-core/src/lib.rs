//! GenPed solver core: exact Bayesian pedigree inference.
//!
//! The crate is the Rust/Wasm port of the TypeScript reference engine in
//! `web/src/engine/genetics.ts`. Both engines are checked against the same
//! fixture file, `tests/fixtures.json`, which the TypeScript suite writes.
//!
//! # Example
//!
//! ```
//! use genped_solver_core::{analyze_pedigree, PedigreeInput, Person, Sex, SolverConfig};
//!
//! let input = PedigreeInput {
//!     schema_version: 1,
//!     persons: vec![Person {
//!         id: "C".into(),
//!         label: "II-1".into(),
//!         sex: Sex::Male,
//!         affected: Some(true),
//!         obligate_carrier: false,
//!         deceased: false,
//!         mother_id: Some("M".into()),
//!         father_id: Some("F".into()),
//!         generation: None,
//!         twin_id: None,
//!         twin_zygosity: None,
//!     }],
//!     config: SolverConfig::default(),
//!     target_modes: None,
//!     target_individual_id: Some("C".into()),
//!     target_partner_id: None,
//!     couples: None,
//!     marker_evidence: None,
//! };
//! let report = analyze_pedigree(&input);
//! assert_eq!(report.modes.len(), 6);
//! ```

pub mod inference;
pub mod model;
pub mod modes;
pub mod peeling;
pub mod presets;
pub mod validate;

pub use inference::{analyze_pedigree, analyze_pedigree_lean, partners_of};
pub use model::{
    AnalysisReport, ChildRisk, CoupleReport, GenotypeProbability, IndividualPosterior,
    InheritanceMode, LeanModeSummary, LeanReport, ModePosterior, ModeReport, ModeStatus,
    PedigreeInput, Person, Sex, SolverConfig, TargetReport,
};
pub use presets::presets;

/// Install the console panic hook exactly once (wasm32 only).
///
/// It logs any panic to `console.error` before the trap, so a solver bug
/// surfaces a message in the browser console instead of only an opaque
/// `RuntimeError: unreachable`. It does not prevent the trap: in wasm a
/// panic still unwinds to `unreachable` and the `JsValue` error path cannot
/// recover from it, so the caller falls back to the TypeScript engine.
#[cfg(target_arch = "wasm32")]
fn install_panic_hook_once() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        console_error_panic_hook::set_once();
    });
}

/// Parse a JSON payload and screen it.
///
/// Parse and screen failures are error strings, never panics, so a malformed
/// payload from the browser cannot take the module down. A panic *inside*
/// the solver is different, though: in wasm it traps as `unreachable` even
/// with the console panic hook installed above (the hook only adds the
/// diagnostic). The TypeScript boundary catches that trap and falls back.
pub fn evaluate_pedigree_json(payload: &str) -> Result<String, String> {
    #[cfg(target_arch = "wasm32")]
    install_panic_hook_once();
    let input: PedigreeInput = serde_json::from_str(payload)
        .map_err(|error| format!("The pedigree payload could not be parsed: {error}"))?;
    if input.schema_version != 1 {
        return Err(format!(
            "Unsupported schema_version {}. This build reads version 1.",
            input.schema_version
        ));
    }
    let report = analyze_pedigree(&input);
    serde_json::to_string(&report)
        .map_err(|error| format!("The analysis report could not be serialised: {error}"))
}

/// Parse a JSON payload and return the live-update summary as JSON.
///
/// The lean report is the projection a slider drag needs: each mode's verdict,
/// score and the focused person's carrier risk, without conflict attribution or
/// the rest of the full report.
pub fn evaluate_pedigree_lean_json(payload: &str) -> Result<String, String> {
    #[cfg(target_arch = "wasm32")]
    install_panic_hook_once();
    let input: PedigreeInput = serde_json::from_str(payload)
        .map_err(|error| format!("The pedigree payload could not be parsed: {error}"))?;
    if input.schema_version != 1 {
        return Err(format!(
            "Unsupported schema_version {}. This build reads version 1.",
            input.schema_version
        ));
    }
    let report = analyze_pedigree_lean(&input);
    serde_json::to_string(&report)
        .map_err(|error| format!("The lean report could not be serialised: {error}"))
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use wasm_bindgen::prelude::*;

    /// Screen a pedigree given as a JSON string, and return the report as JSON.
    #[wasm_bindgen]
    pub fn evaluate_pedigree(payload: &str) -> Result<String, JsValue> {
        super::evaluate_pedigree_json(payload).map_err(|message| JsValue::from_str(&message))
    }

    /// Screen a pedigree and return the live-update summary as JSON.
    #[wasm_bindgen]
    pub fn evaluate_pedigree_lean(payload: &str) -> Result<String, JsValue> {
        super::evaluate_pedigree_lean_json(payload).map_err(|message| JsValue::from_str(&message))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lean_json_writes_an_impossible_likelihood_as_null() {
        // Two unaffected parents with an affected son rule out autosomal
        // dominant under full penetrance. JSON cannot carry -Infinity, so the
        // wire writes null and the browser boundary turns it back.
        let input = serde_json::json!({
            "schema_version": 1,
            "persons": [
                {"id": "F", "label": "I-1", "sex": "Male", "affected": false},
                {"id": "M", "label": "I-2", "sex": "Female", "affected": false},
                {
                    "id": "C",
                    "label": "II-1",
                    "sex": "Male",
                    "affected": true,
                    "mother_id": "M",
                    "father_id": "F"
                }
            ],
            "config": {"penetrance": 1.0, "phenocopy_rate": 0.0, "de_novo_rate": 0.0, "allele_freq_q": 0.01},
            "target_individual_id": "C"
        });
        let payload = serde_json::to_string(&input).expect("the test input serialises");
        let json = evaluate_pedigree_lean_json(&payload).expect("the lean solve succeeds");
        let value: serde_json::Value = serde_json::from_str(&json).expect("the lean JSON parses");
        assert_eq!(value["targetId"], "C");
        let modes = value["modes"].as_array().expect("modes is an array");
        let dominant = modes
            .iter()
            .find(|mode| mode["mode"] == "AutosomalDominant")
            .expect("every mode is reported");
        assert_eq!(dominant["status"], "RuledOut");
        assert!(dominant["logLikelihood"].is_null());
        assert!(dominant["carrierRisk"].is_number());
    }
}

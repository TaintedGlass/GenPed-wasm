//! `genped` — the headless entry point to the solver.
//!
//! The browser gets the same engine through the Wasm module, so the report
//! this prints is the report the app renders. It exists so the solver can be
//! used where a browser cannot: a pipeline, a test, a diff between two
//! pedigrees.
//!
//! Exit codes are part of the interface: a script has to tell "the pedigree
//! is impossible" from "the payload is broken" without parsing stdout.

use std::io::Read;
use std::process::ExitCode;

use genped_solver_core::model::PedigreeInput;
use genped_solver_core::{analyze_pedigree, validate::validate_pedigree};

const USAGE: &str = "\
genped — the GenPed pedigree solver, headless

USAGE:
    genped eval [FILE] [--pretty]

    FILE is a solver-input JSON document (schema/solver-input.json).
    Omit it, or pass `-`, to read stdin.

OPTIONS:
    --pretty    indent the report JSON
    -h, --help  this text
    -V, --version

EXIT CODES:
    0  the report was written to stdout
    1  usage error (unknown subcommand or flag, unreadable file)
    2  the input is not valid JSON, or does not match the input schema
    3  the pedigree failed validation; the messages are on stderr

The report on stdout is the same AnalysisReport the Wasm build returns to the
web app. Not a clinical device.
";

const VERSION: &str = concat!("genped ", env!("CARGO_PKG_VERSION"));

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "-h" || a == "--help") {
        print!("{USAGE}");
        return ExitCode::SUCCESS;
    }
    if args.iter().any(|a| a == "-V" || a == "--version") {
        println!("{VERSION}");
        return ExitCode::SUCCESS;
    }
    let mut pretty = false;
    let mut path: Option<&str> = None;
    let mut rest = args.iter();
    match rest.next().map(String::as_str) {
        Some("eval") => {}
        Some(other) => {
            eprintln!("Unknown subcommand: {other}. Try `genped --help`.");
            return ExitCode::from(1);
        }
        None => {
            eprintln!("Missing subcommand. Try `genped eval --help`.");
            return ExitCode::from(1);
        }
    }
    for arg in rest {
        match arg.as_str() {
            "--pretty" => pretty = true,
            "-" => path = Some("-"),
            flag if flag.starts_with('-') => {
                eprintln!("Unknown flag: {flag}. Try `genped eval --help`.");
                return ExitCode::from(1);
            }
            file if path.is_none() => path = Some(file),
            extra => {
                eprintln!("Unexpected extra argument: {extra}.");
                return ExitCode::from(1);
            }
        }
    }

    let payload = if path.unwrap_or("-") == "-" {
        let mut buffer = String::new();
        if let Err(error) = std::io::stdin().read_to_string(&mut buffer) {
            eprintln!("Could not read stdin: {error}");
            return ExitCode::from(1);
        }
        buffer
    } else {
        let file = path.unwrap_or_default();
        match std::fs::read_to_string(file) {
            Ok(text) => text,
            Err(error) => {
                eprintln!("Could not read {file}: {error}");
                return ExitCode::from(1);
            }
        }
    };

    // The same parse the Wasm boundary does: a field the schema does not know
    // is an error, so a typo cannot silently drop evidence.
    let input: PedigreeInput = match serde_json::from_str(&payload) {
        Ok(input) => input,
        Err(error) => {
            eprintln!("The pedigree payload could not be parsed: {error}");
            return ExitCode::from(2);
        }
    };
    if input.schema_version != 1 {
        eprintln!(
            "Unsupported schema_version {}. This build reads version 1.",
            input.schema_version
        );
        return ExitCode::from(2);
    }

    // Validation is a refusal, not a warning: the app can render a half-drawn
    // pedigree and let the user fix it, a batch caller has nobody to ask.
    let problems = validate_pedigree(&input.persons, input.couples.as_deref().unwrap_or_default());
    if !problems.is_empty() {
        eprintln!(
            "{}",
            serde_json::to_string(&problems).unwrap_or_else(|_| "[]".into())
        );
        return ExitCode::from(3);
    }

    let report = analyze_pedigree(&input);
    let text = if pretty {
        serde_json::to_string_pretty(&report)
    } else {
        serde_json::to_string(&report)
    };
    match text {
        Ok(text) => {
            println!("{text}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("The analysis report could not be serialised: {error}");
            ExitCode::from(1)
        }
    }
}

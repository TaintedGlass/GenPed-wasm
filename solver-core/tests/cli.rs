//! The CLI's contract: the JSON it prints, and the exit code a script reads.
//!
//! Every case here is one a pipeline would hit: a good payload, a typo in a
//! field name, a pedigree that cannot exist, a flag that does not exist.

use std::io::Write;
use std::process::{Command, Stdio};

/// Run `genped` with `args`, feeding `stdin`, and return (exit code, stdout, stderr).
fn run(args: &[&str], stdin: &str) -> (i32, String, String) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_genped"))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("the binary is built by cargo for this test");
    child
        .stdin
        .take()
        .expect("stdin was piped")
        .write_all(stdin.as_bytes())
        .expect("write stdin");
    let out = child.wait_with_output().expect("wait for genped");
    (
        out.status
            .code()
            .expect("genped exits with a code, never a signal"),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

/// A trio: unaffected parents, one affected son. Valid on every field.
const TRIO: &str = r#"{
  "schema_version": 1,
  "persons": [
    {"id": "F", "label": "I-1", "sex": "Male", "affected": false},
    {"id": "M", "label": "I-2", "sex": "Female", "affected": false},
    {"id": "C", "label": "II-1", "sex": "Male", "affected": true, "father_id": "F", "mother_id": "M"}
  ],
  "config": {"penetrance": 1.0, "phenocopy_rate": 0.0, "de_novo_rate": 0.0, "allele_freq_q": 0.01}
}"#;

#[test]
fn a_valid_pedigree_on_stdin_prints_the_six_mode_report() {
    let (code, stdout, stderr) = run(&["eval"], TRIO);
    assert_eq!(code, 0, "stderr: {stderr}");
    let report: serde_json::Value = serde_json::from_str(&stdout).expect("stdout is JSON");
    assert_eq!(
        report["modes"].as_array().expect("modes is an array").len(),
        6
    );
    assert_eq!(report["schemaVersion"], 1);
    // the phenotype evidence must have ruled the dominant models out
    let ad = report["modes"]
        .as_array()
        .expect("modes")
        .iter()
        .find(|m| m["mode"] == "AutosomalDominant")
        .expect("AD is analysed");
    assert_eq!(ad["status"], "RuledOut");
}

#[test]
fn a_file_argument_reads_the_same_payload() {
    let dir = std::env::temp_dir().join(format!("genped-cli-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("scratch dir");
    let path = dir.join("trio.json");
    std::fs::write(&path, TRIO).expect("write payload");
    let (code, stdout, stderr) = run(&["eval", path.to_str().expect("utf-8 path")], "");
    assert_eq!(code, 0, "stderr: {stderr}");
    assert!(stdout.contains("\"modes\""));
}

#[test]
fn broken_json_is_exit_2() {
    let (code, stdout, stderr) = run(&["eval"], "{not json");
    assert_eq!(code, 2);
    assert!(stdout.is_empty(), "nothing may reach stdout on failure");
    assert!(stderr.contains("could not be parsed"), "stderr: {stderr}");
}

#[test]
fn a_field_the_schema_does_not_know_is_exit_2() {
    // `male` instead of `Male`, the mistake the schema exists to catch
    let payload = TRIO.replace("\"sex\": \"Male\"", "\"sex\": \"male\"");
    let (code, _, stderr) = run(&["eval"], &payload);
    assert_eq!(code, 2);
    assert!(stderr.contains("unknown variant"), "stderr: {stderr}");
}

#[test]
fn an_unsupported_schema_version_is_exit_2() {
    let payload = TRIO.replace("\"schema_version\": 1", "\"schema_version\": 2");
    let (code, _, stderr) = run(&["eval"], &payload);
    assert_eq!(code, 2);
    assert!(
        stderr.contains("Unsupported schema_version 2"),
        "stderr: {stderr}"
    );
}

#[test]
fn an_impossible_pedigree_is_exit_3_with_json_messages() {
    // C is its own mother: the validator refuses it, so does the CLI
    let payload = TRIO.replace("\"id\": \"M\"", "\"id\": \"M\", \"mother_id\": \"C\"");
    let (code, stdout, stderr) = run(&["eval"], &payload);
    assert_eq!(code, 3, "stdout: {stdout}");
    let messages: Vec<String> =
        serde_json::from_str(stderr.trim()).expect("stderr is a JSON array");
    assert!(!messages.is_empty());
}

#[test]
fn pretty_output_is_still_json() {
    let (code, stdout, _) = run(&["eval", "--pretty"], TRIO);
    assert_eq!(code, 0);
    assert!(stdout.contains("\n  "), "expected indentation");
    serde_json::from_str::<serde_json::Value>(&stdout).expect("pretty output parses");
}

#[test]
fn an_unknown_subcommand_or_flag_is_exit_1() {
    let (code, _, stderr) = run(&["analyse"], TRIO);
    assert_eq!(code, 1);
    assert!(stderr.contains("Unknown subcommand"), "stderr: {stderr}");

    let (code, _, stderr) = run(&["eval", "--nope"], TRIO);
    assert_eq!(code, 1);
    assert!(stderr.contains("Unknown flag"), "stderr: {stderr}");
}

#[test]
fn help_and_version_exit_0() {
    let (code, stdout, _) = run(&["--help"], "");
    assert_eq!(code, 0);
    assert!(stdout.contains("EXIT CODES"));

    let (code, stdout, _) = run(&["--version"], "");
    assert_eq!(code, 0);
    assert!(stdout.starts_with("genped "));
}

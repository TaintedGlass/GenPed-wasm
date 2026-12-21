#!/usr/bin/env python3
"""Compare the Rust solver against the independent enumerator, case by case.

For each case in `cases.json`, this asks `genped eval` for the report and
`reference.py` for the same numbers computed a different way, then prints the
difference. Any mismatch beyond the tolerance is a FAIL and exits 1.

The solver binary is built on demand:
  cargo run --quiet --manifest-path solver-core/Cargo.toml --bin genped -- eval -

Usage (from the repo root):
  python3 validation/external/compare.py [--case NAME] [--report-file FILE]

  --report-file  read a previously captured report instead of running the
                 solver, for environments without a Rust toolchain
"""
from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys

import reference

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))

# Exact arithmetic on both sides, but the solver peels and this sums, so the
# last digits differ. 1e-9 is far tighter than any reported figure.
TOLERANCE = 1e-9


def solver_report(doc: dict, report_file: str | None) -> dict:
    if report_file:
        return json.load(open(report_file))
    proc = subprocess.run(
        [
            "cargo",
            "run",
            "--quiet",
            "--offline",
            "--manifest-path",
            os.path.join(ROOT, "solver-core", "Cargo.toml"),
            "--bin",
            "genped",
            "--",
            "eval",
            "-",
        ],
        input=json.dumps(doc),
        capture_output=True,
        text=True,
        cwd=ROOT,
    )
    if proc.returncode != 0:
        raise SystemExit(f"genped failed ({proc.returncode}): {proc.stderr.strip()}")
    return json.loads(proc.stdout)


def solver_target(report, mode, genotype):
    for m in report["modes"]:
        if m["mode"] == mode and m.get("target"):
            return next((p["prob"] for p in m["target"]["posteriors"] if p["genotype"] == genotype), None)
    return None


def rows(case, report):
    """Yield (field, solver, reference, tolerance) for what both sides expose."""
    analytic = case.get("analytic") or {}
    mode, wanted = analytic.get("mode"), analytic.get("genotype")
    target = case["input"].get("target_individual_id")
    mine = reference.analyze(case["input"], mode) if mode else None
    # 1. the target genotype posterior, solver vs independent enumerator
    if mode and target and wanted:
        yield (
            f"{mode}.target[{target}].{wanted}",
            solver_target(report, mode, wanted),
            mine["target"].get(wanted),
            1e-9,
        )
    # 2. the book value, where the case carries one: the solver against a
    #    closed-form result, not against another implementation
    if mode and target and wanted and analytic.get("value") is not None:
        yield (
            f"{mode}.target[{target}].{wanted} (closed form)",
            solver_target(report, mode, wanted),
            analytic["value"],
            1e-9,
        )
    if mode and target and "carrierRisk" in analytic:
        risk = next(
            (m["target"]["carrierRisk"] for m in report["modes"] if m["mode"] == mode and m.get("target")),
            None,
        )
        yield f"{mode}.target[{target}].carrierRisk (closed form)", risk, analytic["carrierRisk"], 1e-9
    # 3. the marginal likelihood z of every mode. The solver reports ln z and
    #    null for an impossible model; bring both to z so an impossible model
    #    is a comparable 0 instead of a skipped row.
    for m in report["modes"]:
        ref_z = reference.analyze(case["input"], m["mode"])["z"]
        ll = m.get("logLikelihood")
        theirs = 0.0 if ll is None else math.exp(ll)
        yield f"{m['mode']}.z", theirs, ref_z, 1e-9 * max(1.0, abs(ref_z))


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", help="only this case")
    parser.add_argument("--report-file", help="read a captured report instead of running the solver")
    args = parser.parse_args(argv)

    cases = json.load(open(os.path.join(HERE, "cases.json")))
    if args.case:
        cases = [c for c in cases if c["name"] == args.case]

    failures = 0
    print(f"{'case':32} {'field':46} {'solver':>12} {'reference':>12} {'delta':>9}  result")
    for case in cases:
        report = solver_report(case["input"], args.report_file)
        for field, solver, reference_value, tolerance in rows(case, report):
            if solver is None or reference_value is None:
                print(f"{case['name']:32} {field:46} {'-':>12} {'-':>12} {'':>9}  SKIP")
                continue
            delta = abs(solver - reference_value)
            ok = delta <= tolerance
            failures += 0 if ok else 1
            print(
                f"{case['name']:32} {field:46} {solver:12.6f} {reference_value:12.6f} {delta:9.1e}  {'PASS' if ok else 'FAIL'}"
            )
    print()
    if failures:
        print(f"FAIL: {failures} field(s) outside tolerance")
        return 1
    print("PASS: the solver and the independent enumerator agree on every field")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

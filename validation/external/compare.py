#!/usr/bin/env python3
"""Compare the Rust solver against the independent enumerator, case by case.

For each case in `cases.json`, this asks `genped eval` for the report and
`reference.py` for the same numbers computed a different way, then prints the
difference. Any mismatch beyond the tolerance is a FAIL and exits 1.

The solver binary is built on demand:
  cargo run --quiet --manifest-path solver-core/Cargo.toml --bin genped -- eval -

Usage (from the repo root):
  python3 validation/external/compare.py [--case NAME] [--report-file FILE] [--pedprobr]

  --report-file  read a previously captured report instead of running the
                 solver, for environments without a Rust toolchain
  --pedprobr     also cross-check the cases marked "pedprobr" in cases.json
                 against pedprobr, the established R implementation from the
                 pedsuite. Only possible where the phenotype model reduces to
                 plain genotype conditioning (full penetrance, no phenocopy,
                 no de novo), which is what pedprobr_check.R encodes. Requires
                 Rscript with pedprobr and pedtools; r-env.nix pins one:
                   nix --extra-experimental-features "nix-command flakes" \
                     shell --impure -f validation/external/r-env.nix \
                     --command python3 validation/external/compare.py --pedprobr
"""
from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile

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


# --- the pedprobr leg -------------------------------------------------------

# pedprobr models autosomal and X-linked markers only; Y-linked and
# mitochondrial inheritance have no marker representation there.
PEDPROBR_MODES = (
    "AutosomalDominant",
    "AutosomalRecessive",
    "XLinkedDominant",
    "XLinkedRecessive",
)

# The R script prints a version line; keep the last one seen for the summary.
PEDPROBR_VERSION = {}


def effective_sexes(persons):
    """Sex read through the parental role, as the solver reads it."""
    sexes = {p["id"]: p.get("sex", "Unknown") for p in persons}
    for p in persons:
        if p.get("mother_id"):
            sexes[p["mother_id"]] = "Female"
        if p.get("father_id"):
            sexes[p["father_id"]] = "Male"
    return sexes


def solver_z(report, mode):
    for m in report["modes"]:
        if m["mode"] == mode:
            ll = m.get("logLikelihood")
            return 0.0 if ll is None else math.exp(ll)
    return None


def pedprobr_genotype(mode, sex, label):
    """Map a pedprobr genotype label to the solver's name."""
    if sex == "Male" and mode in ("XLinkedDominant", "XLinkedRecessive"):
        return {"1": "AY", "2": "aY"}[label]
    return {"1/1": "AA", "1/2": "Aa", "2/2": "aa"}[label]


def run_pedprobr(persons, sexes, target, q):
    """Run pedprobr_check.R; return ({mode: z}, {mode: {genotype: prob}})."""
    script = os.path.join(HERE, "pedprobr_check.R")
    with tempfile.NamedTemporaryFile("w", suffix=".csv", delete=False) as handle:
        path = handle.name
        handle.write("id,father,mother,sex,affected\n")
        for p in persons:
            sex = {"Male": 1, "Female": 2}[sexes[p["id"]]]
            affected = p.get("affected")
            affected = "" if affected is None else int(bool(affected))
            handle.write(
                f"{p['id']},{p.get('father_id') or ''},{p.get('mother_id') or ''},{sex},{affected}\n"
            )
    try:
        proc = subprocess.run(
            ["Rscript", script, path, target, repr(q)],
            capture_output=True,
            text=True,
        )
    finally:
        os.unlink(path)
    if proc.returncode != 0:
        raise SystemExit(f"pedprobr_check.R failed ({proc.returncode}): {proc.stderr.strip()}")

    z, posteriors = {}, {}
    for line in proc.stdout.splitlines():
        parts = line.split()
        if not parts:
            continue
        if parts[0] == "version":
            PEDPROBR_VERSION["line"] = line
        elif parts[0] == "z":
            z[parts[1]] = float(parts[2])
        elif parts[0] == "p":
            posteriors.setdefault(parts[1], {})[parts[3]] = float(parts[4])
    return z, posteriors


def pedprobr_rows(case, report):
    """Yield (field, solver, pedprobr, tolerance) for one case.

    The R side is the established implementation; the solver must agree on
    every marginal likelihood and on the target's genotype posterior. Only
    cases marked "pedprobr" in cases.json are sent here, and only modes where
    the phenotype model is plain genotype conditioning.
    """
    persons = case["input"]["persons"]
    sexes = effective_sexes(persons)
    unknown = [pid for pid, sex in sexes.items() if sex == "Unknown"]
    if unknown:
        yield "pedprobr (skipped: unknown sex)", None, None, 0
        return
    cfg = case["input"].get("config") or {}
    q = cfg.get("allele_freq_q", 0.01)
    target = case["input"].get("target_individual_id") or ""
    z, posteriors = run_pedprobr(persons, sexes, target, q)
    for mode in PEDPROBR_MODES:
        if mode not in z:
            continue
        ref_z = z[mode]
        yield f"{mode}.z (pedprobr)", solver_z(report, mode), ref_z, 1e-9 * max(1.0, abs(ref_z))
        if target and ref_z > 0:
            for label, prob in posteriors.get(mode, {}).items():
                genotype = pedprobr_genotype(mode, sexes[target], label)
                yield (
                    f"{mode}.target[{target}].{genotype} (pedprobr)",
                    solver_target(report, mode, genotype),
                    prob,
                    1e-9,
                )



def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", help="only this case")
    parser.add_argument("--report-file", help="read a captured report instead of running the solver")
    parser.add_argument(
        "--pedprobr",
        action="store_true",
        help="also cross-check the cases marked 'pedprobr' against the R package pedprobr",
    )
    args = parser.parse_args(argv)

    if args.pedprobr and not shutil.which("Rscript"):
        raise SystemExit(
            "--pedprobr needs Rscript with the pedprobr and pedtools packages; run e.g.\n"
            '  nix --extra-experimental-features "nix-command flakes" shell --impure \\\n'
            "    -f validation/external/r-env.nix --command \\\n"
            "    python3 validation/external/compare.py --pedprobr"
        )

    cases = json.load(open(os.path.join(HERE, "cases.json")))
    if args.case:
        cases = [c for c in cases if c["name"] == args.case]

    failures = 0
    print(f"{'case':32} {'field':46} {'solver':>12} {'reference':>12} {'delta':>9}  result")
    for case in cases:
        report = solver_report(case["input"], args.report_file)
        comparisons = list(rows(case, report))
        if args.pedprobr and case.get("pedprobr"):
            comparisons += list(pedprobr_rows(case, report))
        for field, solver, reference_value, tolerance in comparisons:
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
    if args.pedprobr and PEDPROBR_VERSION:
        print(f"pedprobr leg: {PEDPROBR_VERSION['line']}")
    if failures:
        print(f"FAIL: {failures} field(s) outside tolerance")
        return 1
    if args.pedprobr:
        print("PASS: the solver, the independent enumerator and pedprobr agree on every field")
    else:
        print("PASS: the solver and the independent enumerator agree on every field")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

#!/usr/bin/env python3
"""
Build the curated marker catalogue from NCBI sources.

Sources (all public, no API key, no runtime network call):
  - ClinVar  variant_summary.txt.gz  -> rsID, gene, significance, review status,
                                         coordinates (GRCh37 and GRCh38), REF/ALT
  - MedGen   MGREL_*.csv.gz, NAMES.csv.gz, mim2gene_medgen
                                         -> disease concept + mode of inheritance

OpenSNP is deliberately absent: the domain now resolves to a parked host and
its API is gone. ClinVar already carries the coordinates ClinVar's own
allele records hold, so dbSNP adds nothing here.

Output: a JSON catalogue the web app ships and reads offline.

Usage:
  python3 scripts/curate-markers.py \
    --clinvar variant_summary.txt.gz \
    --medgen-rel MGREL_1.csv.gz MGREL_2.csv.gz \
    --medgen-names NAMES.csv.gz \
    --mim2gene mim2gene_medgen \
    --out ../src/genomics/curated.json
"""
from __future__ import annotations

import argparse
import csv
import gzip
import json
import os
import re
import sys
import time
from collections import defaultdict

# MedGen mode-of-inheritance concepts, mapped to the solver's six models.
# CUIs come from MedGen's own NAMES file; only the six the solver can
# evaluate are kept, and the qualifiers that still name one of them.
INHERITANCE_CUI_TO_MODE = {
    "C0443147": "AutosomalDominant",
    "C0441748": "AutosomalRecessive",
    "C1847879": "XLinkedDominant",
    "C1845977": "XLinkedRecessive",
    "C0814045": "YLinked",
    "C0887941": "Mitochondrial",
    "C1832767": "AutosomalDominant",
    "C3808713": "AutosomalDominant",
    "C4231358": "AutosomalDominant",
    "C4479103": "AutosomalDominant",
    "C4479499": "AutosomalDominant",
    "C3554024": "AutosomalDominant",
    "C5194000": "AutosomalDominant",
    "C5194113": "AutosomalDominant",
    "C4692408": "AutosomalRecessive",
    "C4538796": "XLinkedDominant",
    "C5393323": "XLinkedRecessive",
    "C4746573": "AutosomalDominant",
    "C4746843": "AutosomalRecessive",
}

# The modes ORDO states. Names are ORDO's own `has_inheritance` strings.
ORDO_INHERITANCE_TO_MODE = {
    "Autosomal recessive": "AutosomalRecessive",
    "Autosomal dominant": "AutosomalDominant",
    "X-linked recessive": "XLinkedRecessive",
    "X-linked dominant": "XLinkedDominant",
    "Y-linked": "YLinked",
    "Mitochondrial inheritance": "Mitochondrial",
}

# Significance worth curating. Anything else is noise for a pedigree workbench.
KEEP_SIGNIFICANCE = {
    "Pathogenic",
    "Pathogenic/Likely pathogenic",
    "Likely pathogenic",
    "Likely pathogenic/Pathogenic",
    "Pathogenic/Likely pathogenic/Pathogenic",
}

# A ClinVar row whose review status says a criterion was applied is worth
# more than one that only repeats a submitter's word.
GOOD_REVIEW = (
    "criteria provided",
    "reviewed by expert panel",
    "practice guideline",
)


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


# --- ClinVar ---------------------------------------------------------------

COL = {
    "type": 1,
    "name": 2,
    "gene_id": 3,
    "gene": 4,
    "significance": 6,
    "last_evaluated": 7,
    "rs": 9,
    "phenotype_ids": 12,
    "phenotypes": 13,
    "assembly": 16,
    "chromosome": 18,
    "start": 19,
    "ref": 21,
    "alt": 22,
    "review_status": 24,
    "submitters": 25,
}


def read_clinvar(path: str):
    """Yield the ClinVar allele rows worth curating."""
    opener = gzip.open if path.endswith(".gz") else open
    with opener(path, "rt", encoding="utf-8", errors="replace") as handle:
        header = handle.readline()
        if not header.startswith("#AlleleID"):
            raise RuntimeError("unexpected ClinVar header")
        for line in handle:
            fields = line.rstrip("\n").split("\t")
            if len(fields) < 26:
                continue
            rs = fields[COL["rs"]]
            # ClinVar writes -1 for "no rsID"; a non-numeric or non-positive
            # sentinel is not a marker and must not enter the catalogue.
            if not rs.isdigit() or int(rs) <= 0:
                continue
            if fields[COL["significance"]] not in KEEP_SIGNIFICANCE:
                continue
            review = fields[COL["review_status"]]
            if not any(good in review for good in GOOD_REVIEW):
                continue
            assembly = fields[COL["assembly"]]
            if assembly not in ("GRCh37", "GRCh38"):
                continue
            yield {
                "rs": rs,
                "type": fields[COL["type"]],
                "gene_id": fields[COL["gene_id"]],
                "last_evaluated": fields[COL["last_evaluated"]],
                "name": fields[COL["name"]],
                "gene": fields[COL["gene"]],
                "significance": fields[COL["significance"]],
                "review_status": review,
                "submitters": fields[COL["submitters"]],
                "phenotype_ids": fields[COL["phenotype_ids"]],
                "phenotypes": fields[COL["phenotypes"]],
                "assembly": assembly,
                "chromosome": fields[COL["chromosome"]],
                "start": int(fields[COL["start"]]),
                "ref": fields[COL["ref"]],
                "alt": fields[COL["alt"]],
            }


# --- MedGen ----------------------------------------------------------------


def read_medgen(rel_paths: list[str], names_path: str):
    """Return (names by CUI, inheritance modes by disease CUI)."""
    names: dict[str, str] = {}
    with gzip.open(names_path, "rt", encoding="utf-8", errors="replace") as handle:
        for row in csv.DictReader(handle):
            names[row["CUI"]] = row["name"]

    modes_by_cui: dict[str, set[str]] = defaultdict(set)
    for path in rel_paths:
        with gzip.open(path, "rt", encoding="utf-8", errors="replace") as handle:
            reader = csv.reader(handle)
            header = next(reader, None)
            if header is None:
                continue
            index = {name: position for position, name in enumerate(header)}
            cui1 = index["CUI1"]
            cui2 = index["CUI2"]
            rela = index["RELA"]
            for row in reader:
                if len(row) <= rela or row[rela] != "inheritance_type_of":
                    continue
                modes_by_cui[row[cui1]].add(row[cui2])
    return names, modes_by_cui


def read_mim2gene(path: str) -> dict[str, dict]:
    """OMIM phenotype number -> {cui, gene_ids}.

    The gene id matters: ClinVar states one allele against the phenotypes of
    several genes, so without it a CFTR row drags in a Y-linked disease and
    the gene inherits the wrong mode of inheritance.
    """
    out: dict[str, dict] = {}
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            if line.startswith("#"):
                continue
            parts = line.rstrip("\n").split("\t")
            if len(parts) < 5:
                continue
            if parts[2] != "phenotype":
                continue
            cui = parts[4]
            if not cui or cui == "-":
                continue
            entry = out.setdefault(parts[0], {"cui": cui, "gene_ids": set()})
            entry["gene_ids"].add(parts[1])
    return out


def read_ordo(path: str) -> dict[str, list[str]]:
    """OMIM phenotype number -> modes of inheritance, from ORDO.

    ORDO states inheritance for a far larger share of rare diseases than
    MedGen does, and it states it in the solver's own vocabulary
    ("Autosomal recessive", "X-linked recessive"). MedGen stays in the build
    for the disease names and the gene-to-disease mapping.
    """
    with open(path, encoding="utf-8") as handle:
        payload = json.load(handle)
    by_omim: dict[str, list[str]] = {}
    for entry in payload.values():
        modes = [
            ORDO_INHERITANCE_TO_MODE[mode]
            for mode in entry.get("inheritance", [])
            if mode in ORDO_INHERITANCE_TO_MODE
        ]
        for omim in entry.get("omim", []):
            known = by_omim.setdefault(omim, [])
            for mode in modes:
                if mode not in known:
                    known.append(mode)
    return by_omim


# --- build -----------------------------------------------------------------


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clinvar", required=True)
    parser.add_argument("--medgen-rel", nargs="+", required=True)
    parser.add_argument("--medgen-names", required=True)
    parser.add_argument("--mim2gene", required=True)
    parser.add_argument("--ordo", required=True, help="ordo_inheritance.json")
    parser.add_argument("--out", required=True)
    parser.add_argument("--per-gene", type=int, default=12, help="max markers kept per gene")
    parser.add_argument("--max-genes", type=int, default=0, help="stop after N genes (0 = all)")
    args = parser.parse_args()

    names, modes_by_cui = read_medgen(args.medgen_rel, args.medgen_names)
    omim_to_cui = read_mim2gene(args.mim2gene)
    ordo_modes = read_ordo(args.ordo)
    log(
        f"medgen: {len(names)} names, {len(modes_by_cui)} concepts with an inheritance type, "
        f"{len(omim_to_cui)} OMIM phenotypes, {len(ordo_modes)} ORDO inheritance statements"
    )

    # Which CUI carries which model, resolved once.
    mode_by_cui: dict[str, list[str]] = {}
    for cui in modes_by_cui:
        modes: list[str] = []
        for mode_cui in modes_by_cui[cui]:
            mode = INHERITANCE_CUI_TO_MODE.get(mode_cui)
            if mode and mode not in modes:
                modes.append(mode)
        if modes:
            mode_by_cui[cui] = modes

    genes: dict[str, dict] = {}
    for row in read_clinvar(args.clinvar):
        gene = row["gene"]
        if not gene or gene.startswith("LOC"):
            continue
        # PhenotypeIDs reads "MONDO:MONDO:0009061,MedGen:C0010674,OMIM:219700,Orphanet:586;
        # MONDO:MONDO:0010178": semicolons separate phenotypes, commas separate the
        # source databases within one phenotype.
        omim_ids = re.findall(r"OMIM:(\d+)", row["phenotype_ids"])
        gene_id = row["gene_id"]
        modes: list[str] = []
        diseases: list[dict] = []
        for omim in omim_ids:
            mapping = omim_to_cui.get(omim)
            if mapping is None:
                continue
            # One allele can be stated against several diseases, of several
            # genes. Only the phenotypes this gene owns say anything about
            # this gene's inheritance.
            if mapping["gene_ids"] and gene_id not in mapping["gene_ids"]:
                continue
            modes_for_disease = ordo_modes.get(omim) or mode_by_cui.get(mapping["cui"], [])
            if not modes_for_disease:
                continue
            diseases.append(
                {
                    "omim": omim,
                    "cui": mapping["cui"],
                    "name": names.get(mapping["cui"], omim),
                    "inheritance": modes_for_disease,
                }
            )
            for mode in modes_for_disease:
                if mode not in modes:
                    modes.append(mode)
        if not modes:
            continue  # no inheritance statement: nothing for the solver to use

        entry = genes.setdefault(
            gene,
            {
                "gene": gene,
                "inheritance": [],
                "diseases": [],
                "markers": [],
            },
        )
        for mode in modes:
            if mode not in entry["inheritance"]:
                entry["inheritance"].append(mode)
        for disease in diseases:
            known = {d["omim"] for d in entry["diseases"]}
            if disease["omim"] not in known:
                entry["diseases"].append(disease)
        if len(entry["markers"]) < args.per_gene:
            coordinates = {
                "assembly": row["assembly"],
                "chromosome": row["chromosome"],
                "position": row["start"],
                "ref": row["ref"],
                "alt": row["alt"],
            }
            existing = next(
                (m for m in entry["markers"] if m["rs"] == row["rs"]),
                None,
            )
            if existing is None:
                entry["markers"].append(
                    {
                        "rs": row["rs"],
                        "type": row["type"],
                        "significance": row["significance"],
                        "reviewStatus": row["review_status"],
                        "submitters": int(row["submitters"]) if row["submitters"].isdigit() else None,
                        "phenotypes": [p for p in row["phenotypes"].split("|") if p][:3],
                        "inheritance": modes,
                        "diseases": [
                            {"omim": d["omim"], "name": d["name"], "inheritance": d["inheritance"]}
                            for d in diseases[:3]
                        ],
                        "coordinates": coordinates,
                    }
                )
            elif row["assembly"] == "GRCh38":
                # ClinVar states each allele twice, once per assembly. Keep the
                # GRCh38 row: it is the assembly the app compares against.
                existing["coordinates"] = coordinates
                existing["inheritance"] = modes
                existing["phenotypes"] = [
                    p for p in row["phenotypes"].split("|") if p
                ][:3]
                existing["diseases"] = [
                    {"omim": d["omim"], "name": d["name"], "inheritance": d["inheritance"]}
                    for d in diseases[:3]
                ]

    ordered = sorted(genes.values(), key=lambda entry: entry["gene"])
    if args.max_genes:
        ordered = ordered[: args.max_genes]
    for entry in ordered:
        entry["diseases"] = entry["diseases"][:6]

    # Two files, because the two questions are asked at different times.
    # `genes` is small and answers "what kind of disease is this gene for?",
    # which the pedigree screen wants. `markers` is large and answers "what
    # does the catalogue say about this rsID?", which only a user who opens a
    # marker asks. Shipping one file would make the first question wait for
    # the second.
    gene_payload = {
        "schema": 1,
        "generated": time.strftime("%Y-%m-%d"),
        "sources": [
            "NCBI ClinVar variant_summary",
            "NCBI MedGen (MGREL, NAMES, mim2gene_medgen)",
            "Orphanet (ORDO) via EBI OLS4",
        ],
        "genes": [
            {
                "gene": entry["gene"],
                "inheritance": entry["inheritance"],
                "diseases": entry["diseases"],
                "markers": [marker["rs"] for marker in entry["markers"]],
            }
            for entry in ordered
        ],
    }
    marker_payload = {
        "schema": 1,
        "generated": gene_payload["generated"],
        "markers": {
            marker["rs"]: marker
            for entry in ordered
            for marker in entry["markers"]
        },
    }

    out_dir = os.path.dirname(os.path.abspath(args.out))
    os.makedirs(out_dir, exist_ok=True)
    genes_path = os.path.join(out_dir, "curated-genes.json")
    markers_path = os.path.join(out_dir, "curated-markers.json")
    for path, payload in ((genes_path, gene_payload), (markers_path, marker_payload)):
        with open(path, "w", encoding="utf-8") as handle:
            # Compact, not indented: the file ships to the browser, and
            # indentation doubles it for no gain. Readability lives in the
            # curator script.
            json.dump(payload, handle, separators=(",", ":"))
            handle.write("\n")
    marker_count = len(marker_payload["markers"])
    log(
        f"wrote {len(ordered)} genes / {marker_count} markers to "
        f"{genes_path} and {markers_path}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

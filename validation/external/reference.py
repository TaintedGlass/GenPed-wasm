#!/usr/bin/env python3
"""Independent reference for the GenPed likelihood, by plain enumeration.

The solver in `solver-core` peels a factor graph; this file does the opposite:
it writes down every joint genotype assignment, weights each one, and sums.
Two different algorithms, two different languages, the same model -- if they
agree, the arithmetic is right; if they agree with a closed-form textbook value
as well, the model is right too.

The model, as `docs/architecture.md` states it:

  P(data) = sum over assignments  prod(founder prior) * prod(transmission)
                                * prod(phenotype factor)

  founder prior     HW, optionally with founder inbreeding F
  transmission      P(child | parents), de novo allele flip on each allele
  phenotype factor  obligate carrier excludes no-disease-allele genotypes,
                    then P(affected | genotype) = penetrance if at risk else
                    phenocopy, and the complement for unaffected.
                    An unrecorded phenotype contributes exactly 1.

Sex is part of the genotype space: a person of unknown sex gets both spaces at
half prior each, exactly as `genotypesFor` documents.

Usage:
  python3 reference.py PEDIGREE.json     # a solver-input document
  python3 reference.py --case NAME      # one case from cases.json
"""
from __future__ import annotations

import itertools
import json
import os
import sys

# --- genotype spaces --------------------------------------------------------


def genotypes_for(mode: str, sex: str) -> list[str]:
    if mode in ("AutosomalDominant", "AutosomalRecessive"):
        return ["AA", "Aa", "aa"]
    if mode in ("XLinkedDominant", "XLinkedRecessive"):
        if sex == "Male":
            return ["AY", "aY"]
        if sex == "Female":
            return ["AA", "Aa", "aa"]
        return ["AY", "aY", "AA", "Aa", "aa"]
    if mode == "YLinked":
        if sex == "Female":
            return ["--"]
        if sex == "Male":
            return ["AY", "aY"]
        return ["--", "AY", "aY"]
    if mode == "Mitochondrial":
        return ["A", "a"]
    raise ValueError(f"unknown mode {mode}")


def sex_of_genotype(mode: str, genotype: str) -> str | None:
    if mode in ("XLinkedDominant", "XLinkedRecessive"):
        return "Male" if "Y" in genotype else "Female"
    if mode == "YLinked":
        return "Female" if genotype == "--" else "Male"
    return None


def is_at_risk(mode: str, genotype: str) -> bool:
    if mode == "AutosomalDominant":
        return "a" in genotype
    if mode == "AutosomalRecessive":
        return genotype == "aa"
    if mode == "XLinkedDominant":
        return genotype == "aY" if sex_of_genotype(mode, genotype) == "Male" else "a" in genotype
    if mode == "XLinkedRecessive":
        return genotype == "aY" if sex_of_genotype(mode, genotype) == "Male" else genotype == "aa"
    if mode == "YLinked":
        return genotype == "aY"
    if mode == "Mitochondrial":
        return genotype == "a"
    raise ValueError(mode)


def has_disease_allele(mode: str, genotype: str) -> bool:
    if mode == "Mitochondrial":
        return genotype == "a"
    if mode == "YLinked":
        return genotype == "aY"
    return "a" in genotype


# --- the two factor kinds ---------------------------------------------------


def founder_prior(mode: str, sex: str, genotype: str, q: float, f: float) -> float:
    p = 1 - q
    pq = p * q

    def diploid(g: str) -> float:
        return p * p + pq * f if g == "AA" else 2 * pq * (1 - f) if g == "Aa" else q * q + pq * f

    if mode in ("AutosomalDominant", "AutosomalRecessive"):
        return diploid(genotype)
    if mode in ("XLinkedDominant", "XLinkedRecessive"):
        if sex == "Male":
            return p if genotype == "AY" else q
        if sex == "Female":
            return diploid(genotype)
        if genotype == "AY":
            return p
        if genotype == "aY":
            return q
        return diploid(genotype)
    if mode == "YLinked":
        if sex == "Male":
            return p if genotype == "AY" else q
        if sex == "Female":
            return 1.0 if genotype == "--" else 0.0
        if genotype == "--":
            return 1.0
        return p if genotype == "AY" else q
    if mode == "Mitochondrial":
        return p if genotype == "A" else q
    raise ValueError(mode)


def pass_probs(genotype: str | None, q: float) -> dict[str, float]:
    if genotype is None:
        return {"A": 1 - q, "a": q}
    if genotype in ("AA", "A", "AY"):
        return {"A": 1.0, "a": 0.0}
    if genotype in ("aa", "a", "aY"):
        return {"A": 0.0, "a": 1.0}
    return {"A": 0.5, "a": 0.5}  # Aa, and the Y-less "--" reading


def mutate(probs: dict[str, float], mu: float) -> dict[str, float]:
    if mu <= 0:
        return probs
    return {"A": (1 - mu) * probs["A"] + mu * probs["a"], "a": (1 - mu) * probs["a"] + mu * probs["A"]}


def autosomal_key(a: str, b: str) -> str:
    if a == "A" and b == "A":
        return "AA"
    if a == "a" and b == "a":
        return "aa"
    return "Aa"


def transmission(mode: str, child: str, mother: str | None, father: str | None, cfg: dict) -> float:
    mu = cfg["de_novo_rate"]
    q = cfg["allele_freq_q"]
    m = mutate(pass_probs(mother, q), mu)
    f = mutate(pass_probs(father, q), mu)

    if mode in ("AutosomalDominant", "AutosomalRecessive"):
        total = 0.0
        for am, af in itertools.product("Aa", repeat=2):
            if autosomal_key(am, af) == child:
                total += m[am] * f[af]
        return total

    if mode in ("XLinkedDominant", "XLinkedRecessive"):
        if "Y" in child:  # son: X from the mother, Y from the father
            return m["A" if child == "AY" else "a"]
        # daughter: one X from each parent
        total = 0.0
        for am, af in itertools.product("Aa", repeat=2):
            if autosomal_key(am, af) == child:
                total += m[am] * f[af]
        return total

    if mode == "YLinked":
        if child == "--":  # a daughter has no Y
            return 1.0
        return f["a" if child == "aY" else "A"]

    if mode == "Mitochondrial":  # from the mother only
        return m["A" if child == "A" else "a"]

    raise ValueError(mode)


def phenotype_weight(mode: str, person: dict, genotype: str, cfg: dict) -> float:
    if person.get("obligate_carrier") and not has_disease_allele(mode, genotype):
        return 0.0
    prob = cfg["penetrance"] if is_at_risk(mode, genotype) else cfg["phenocopy_rate"]
    affected = person.get("affected")
    if affected is None:
        return 1.0
    return prob if affected else 1 - prob


# --- the model ---------------------------------------------------------------


def effective_sexes(persons: list[dict]) -> dict[str, str]:
    """Sex read through the parental role, as the solver reads it.

    A mother is a woman and a father is a man whatever the record says; the
    declared sex only decides people with no parental role. Guessing instead
    would change the genotype space, and with it the answer.
    """
    sexes = {p["id"]: p.get("sex", "Unknown") for p in persons}
    for p in persons:
        if p.get("mother_id"):
            sexes[p["mother_id"]] = "Female"
        if p.get("father_id"):
            sexes[p["father_id"]] = "Male"
    return sexes


def mz_pairs(persons: list[dict]) -> list[tuple[int, int, int]]:
    """(i, j, skipped) for every monozygotic pair; `skipped` drops its base factor.

    The solver keeps one base factor per MZ pair plus an equality factor: the
    pair shares one genotype, so charging two priors would count it twice.
    """
    index = {p["id"]: i for i, p in enumerate(persons)}
    pairs, seen = [], set()
    for i, p in enumerate(persons):
        if p.get("twin_zygosity") != "MZ" or not p.get("twin_id"):
            continue
        j = index.get(p["twin_id"])
        if j is None or i == j or (min(i, j), max(i, j)) in seen:
            continue
        seen.add((min(i, j), max(i, j)))
        twin = persons[j]
        if twin.get("twin_zygosity") != "MZ":
            continue  # a half-declared link is DZ
        # drop the unknown-sex member when the co-twin's sex is known, else the
        # larger index -- sex first so a sex-linked model never empties the pair
        def known(k):
            return persons[k].get("sex", "Unknown") != "Unknown"
        if known(i) != known(j):
            skipped = i if not known(i) else j
        else:
            skipped = max(i, j)
        pairs.append((min(i, j), max(i, j), skipped))
    return pairs


MODES = [
    "AutosomalDominant",
    "AutosomalRecessive",
    "XLinkedDominant",
    "XLinkedRecessive",
    "YLinked",
    "Mitochondrial",
]
SEX_LINKED = {"XLinkedDominant", "XLinkedRecessive", "YLinked"}


def config_of(doc: dict) -> dict:
    raw = doc.get("config") or {}
    return {
        "penetrance": raw.get("penetrance", 1.0),
        "phenocopy_rate": raw.get("phenocopy_rate", 0.0),
        "de_novo_rate": raw.get("de_novo_rate", 0.0),
        "allele_freq_q": raw.get("allele_freq_q", 0.01),
        "founder_inbreeding": raw.get("founder_inbreeding") or 0.0,
    }


def analyze(doc: dict, mode: str) -> dict:
    """z, the per-person marginals, and the target's genotype posterior."""
    cfg = config_of(doc)
    persons = doc["persons"]
    by_id = {p["id"]: p for p in persons}
    sexes = effective_sexes(persons)
    spaces = [genotypes_for(mode, sexes[p["id"]]) for p in persons]
    index = {p["id"]: i for i, p in enumerate(persons)}
    twins = mz_pairs(persons)
    skipped = {k for _, _, k in twins}

    total = 0.0
    marginals = [{g: 0.0 for g in space} for space in spaces]
    target_id = doc.get("target_individual_id")

    for assignment in itertools.product(*spaces):
        if any(assignment[i] != assignment[j] for i, j, _ in twins):
            continue  # the equality factor: MZ twins share one genotype
        weight = 1.0
        for i, (person, genotype) in enumerate(zip(persons, assignment)):
            mother = person.get("mother_id")
            father = person.get("father_id")
            if i in skipped:
                pass  # the pair's other twin carries the base factor
            elif mother or father:
                weight *= transmission(
                    mode,
                    genotype,
                    assignment[index[mother]] if mother else None,
                    assignment[index[father]] if father else None,
                    cfg,
                )
            else:
                weight *= founder_prior(mode, sexes[person["id"]], genotype, cfg["allele_freq_q"], cfg["founder_inbreeding"])
            if i not in skipped and sexes[person["id"]] == "Unknown" and mode in SEX_LINKED:
                weight *= 0.5
            weight *= phenotype_weight(mode, person, genotype, cfg)
            if weight == 0:
                break
        if weight == 0:
            continue
        total += weight
        for i, genotype in enumerate(assignment):
            marginals[i][genotype] += weight

    out = {"z": total, "marginals": {}}
    for person, marginal in zip(persons, marginals):
        out["marginals"][person["id"]] = (
            {g: v / total for g, v in marginal.items()} if total > 0 else dict(marginal)
        )
    if target_id and target_id in out["marginals"]:
        out["target"] = out["marginals"][target_id]
    return out


def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__, file=sys.stderr)
        return 1
    if argv[0] == "--case":
        here = os.path.dirname(os.path.abspath(__file__))
        cases = json.load(open(os.path.join(here, "cases.json")))
        case = next(c for c in cases if c["name"] == argv[1])
        doc = case["input"]
    else:
        doc = json.load(open(argv[0]))
    for mode in MODES:
        result = analyze(doc, mode)
        print(mode, "z =", f"{result['z']:.6g}")
        for person_id, posterior in list(result["marginals"].items())[:3]:
            top = sorted(posterior.items(), key=lambda kv: -kv[1])[:3]
            print("   ", person_id, ", ".join(f"{g} {p:.4f}" for g, p in top))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

# External validation

The solver's own tests check it against a brute-force oracle written by the
same author, from the same model: that proves the arithmetic, not the model.
This page records a second check with two independent legs.

## What was checked, and how

1. **An independent enumerator, in another language, with another algorithm.**
   `validation/external/reference.py` is plain Python: it writes down every
   joint genotype assignment, multiplies the founder priors, transmission
   probabilities and phenotype factors, and sums. No factor graph, no peeling,
   no shared code with `solver-core`. The solver peels; this counts. If both
   agree on the marginal likelihood of every model, the arithmetic is right.
2. **Closed-form textbook results.** For the cases where a hand derivation
   exists, `validation/external/cases.json` pins the expected number with a
   one-line derivation, and the solver is compared to *that*, not to another
   implementation.

The model is the one `docs/architecture.md` states: biallelic Mendelian
disease, one locus, penetrance, phenocopy, de novo mutation, Hardy–Weinberg
founders with optional founder inbreeding `F`. Sex is read through the
parental role (a mother is a woman, a father is a man); monozygotic twins share
one genotype; a person of unknown sex in a sex-linked model carries both
genotype spaces at a half prior each.

## Closed forms

| Pedigree | Result | Derivation |
|---|---|---|
| Affected son, unaffected parents, AR | son is `aa` with probability 1 | AR at-risk genotype is `aa` |
| Unaffected brother of that son, AR carrier risk | 2/3 | Parents are obligate carriers; a sib is `AA`:`Aa`:`aa` = 1:2:1, conditioned on unaffected → `Aa`/(`AA`+`Aa`) = 2/3 |
| Recurrence risk for two carrier parents | 1/4 | `aa` is one of four equiprobable gamete pairs |
| Carrier mother, XLR | each son 1/2 affected, each daughter 1/2 carrier | Hemizygous son inherits her X or not; daughters get one X from each parent |
| Carrier-mother posterior after one affected son | `1/(1+q)`, not 2/3 | Prior ~2q: Bayes on P(son affected \| carrier)=1/2 vs =q |
| Affected father, XLD | every daughter at risk | He has one X and passes it to all daughters |
| Affected father, Y-linked | every son at risk | He passes his Y to all sons |
| Affected mother, mitochondrial | every child at risk | Only the mother transmits mitochondrial genotype |
| Affected person, AR | `aa` with probability 1 | penetrance 1, phenocopy 0 |
| Consanguineous parents, F=1/16 | recessive risk `qF + q²(1−F)` | Alleles identical by descent with probability `F`, else by chance |

The last row is the population-level statement; the solver integrates the
drawn shared ancestry through the loop in the graph instead, so it is checked
there as an agreement test, not as a closed form.

## Results

Run from the repo root:

```sh
python3 validation/external/compare.py
```

91 field comparisons across 13 cases, all within 1e-9: every mode's marginal
likelihood against the enumerator (exact agreement to ~1e-18), the target's
genotype posterior, and 6 closed-form values. Exit code 0.

Cases cover a trio, a recessive case skipping a generation, X-linked recessive
and dominant, Y-linked, mitochondrial, a first-cousin mating (a graph loop, so
the solver takes its variable-elimination path), incomplete penetrance, a de
novo rate, a case with penetrance + phenocopy + de novo + founder inbreeding
all non-default, monozygotic twins, unknown sex, and an obligate carrier.

## What is not validated

No comparison against an established implementation (R `pedprobr`, MERLIN,
LINKAGE) was possible here: none is installed in this environment. That is the
next step for a reader with R available, and the enumerator makes it a small
one: export the same cases and diff the numbers.

The enumerator also shares one thing with the solver: the author's reading of
`docs/architecture.md`. Disagreement would show a coding error, not a
misreading of the model; that is what the closed-form column is for.

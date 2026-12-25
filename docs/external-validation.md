# External validation

The solver's own tests check it against a brute-force oracle written by the
same author, from the same model: that proves the arithmetic, not the model.
This page records a second check with three independent legs.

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
3. **An established implementation.** R `pedprobr` from the pedsuite (Elston-
   Stewart peeling, loop breaking, X-linked support), on the same pedigrees,
   where the phenotype model reduces to plain genotype conditioning. See
   [Compared against pedprobr](#compared-against-pedprobr).

The model is the one `docs/architecture.md` states: biallelic Mendelian
disease, one locus, penetrance, phenocopy, de novo mutation, Hardy–Weinberg
founders with optional founder inbreeding `F`. Sex is read through the
parental role (a mother is a woman, a father is a man); monozygotic twins share
one genotype; a person of unknown sex in a sex-linked model carries both
genotype spaces at a half prior each. The formal statement of the model, with
its explicit boundaries, is in [math.md](math.md).

## Closed forms

| Pedigree | Result | Derivation |
|---|---|---|
| Affected son, unaffected parents, AR | son is `aa` with probability 1 | AR at-risk genotype is `aa` |
| Unaffected brother of that son, AR carrier risk | 2/3 | Parents are obligate carriers; a sib is `AA`:`Aa`:`aa` = 1:2:1, conditioned on unaffected → `Aa`/(`AA`+`Aa`) = 2/3 |
| Recurrence risk for two carrier parents | 1/4 | `aa` is one of four equiprobable gamete pairs |
| Carrier mother, XLR | each son 1/2 affected, each daughter 1/2 carrier | Hemizygous son inherits her X or not; daughters get one X from each parent |
| Carrier-mother posterior after one affected son, her phenotype unrecorded | `1−q`, not 2/3 | Prior ~2q; Bayes on P(son affected \| carrier)=1/2 vs 1 for `aa`. If she is recorded unaffected the answer is 1: an `aa` female is affected under XLR |
| Affected father, XLD | every daughter at risk | He has one X and passes it to all daughters |
| Affected father, Y-linked | every son at risk | He passes his Y to all sons |
| Affected mother, mitochondrial | every child at risk | Only the mother transmits mitochondrial genotype |
| Affected person, AR | `aa` with probability 1 | penetrance 1, phenocopy 0 |
| Consanguineous parents, F=1/16 | recessive risk `qF + q²(1−F)` | Alleles identical by descent with probability `F`, else by chance |

The last row is the population-level statement; the solver integrates the
drawn shared ancestry through the loop in the graph instead, so it is checked
there as an agreement test, not as a closed form.

## Compared against pedprobr

R `pedprobr` is the pedsuite's pedigree-likelihood engine (Vigeland, 2021):
Elston–Stewart peeling (Elston & Stewart, 1971) with loop breaking, X-linked
markers included. It shares no code and no author with GenPed or with the
Python enumerator, so agreement is evidence about the model, not just the
arithmetic.

A comparison is exact only where the GenPed phenotype model reduces to plain
genotype conditioning: with full penetrance, no phenocopy and no de novo
mutation, `P(affected | genotype)` is 0 or 1, which is exactly a partial
genotype on a biallelic marker whose disease allele has frequency `q`.
`validation/external/pedprobr_check.R` encodes that mapping (affected dominant
`2/-`, unaffected dominant `1/1`, affected recessive `2/2`, unaffected
recessive `1/-`; X-linked males hemizygous), and `compare.py --pedprobr` diffs
it against the solver.

Five cases in `cases.json` are marked `"pedprobr": true`: a trio, a recessive
case skipping a generation, X-linked recessive and dominant cases, and the
first-cousin consanguineous loop (so pedprobr's loop handling is exercised
too). That yields **53 field comparisons** (the marginal likelihood for
autosomal dominant/recessive and X-linked dominant/recessive, plus the
target's genotype posterior): all within the `1e-9` tolerance, largest
observed difference `1.1e-16`, 23 of the 53 fields non-zero on at least one
side. For example, on `XLR_affected_son` pedprobr gives XLR `z =
0.0009980010000000001` and the mother `Aa` with probability 1, matching the
solver.

Exact command and versions, from the repo root:

```sh
nix --extra-experimental-features "nix-command flakes" shell --impure \
  -f validation/external/r-env.nix --command \
  python3 validation/external/compare.py --pedprobr
```

`r-env.nix` pins nixpkgs revision `1e69be93`, which provides R 4.6.1,
pedprobr 1.1.1 and pedtools 2.11.0. Without R, `compare.py` (no flag) still
runs the enumerator and closed-form legs.

What this leg does not cover: pedprobr models autosomal and X-linked markers
only, so the Y-linked and mitochondrial cases are not compared against it;
unknown sex, monozygotic twins, and the non-default penetrance, phenocopy, de
novo and founder-inbreeding configurations cannot be expressed as marker
genotypes either. Those cases rest on the enumerator and closed forms. And
both implementations encode the same reading of what each mode means (which
genotypes are at risk), so a shared misreading of the mode would not show up
here.

This page checks the numbers, not the cost. The solver's asymptotic bounds and
its numerical fallback are in [Complexity & Numerical
Stability](architecture.md#complexity--numerical-stability).

## Results

Run from the repo root:

```sh
python3 validation/external/compare.py            # enumerator + closed forms
python3 validation/external/compare.py --pedprobr  # + pedprobr, needs R
```

143 field comparisons across 13 cases (90 against the enumerator and closed
forms, 53 against pedprobr), all within 1e-9: every mode's marginal likelihood
(agreement to within `1.1e-16`), the target's genotype posterior, and 6
closed-form values. Exit code 0.

Cases cover a trio, a recessive case skipping a generation, X-linked recessive
and dominant, Y-linked, mitochondrial, a first-cousin mating (a graph loop, so
the solver takes its variable-elimination path), incomplete penetrance, a de
novo rate, a case with penetrance + phenocopy + de novo + founder inbreeding
all non-default, monozygotic twins, unknown sex, and an obligate carrier.

## What is not validated

The established-tool leg is limited to models pedprobr can express as markers
(see above): full penetrance, no phenocopy, no de novo, autosomal or X-linked,
known sexes, no twins. MERLIN and LINKAGE were not run; pedprobr was chosen
because it installs from nixpkgs and handles X-linked markers and consanguinity
loops directly.

The enumerator also shares one thing with the solver: the author's reading of
`docs/architecture.md`. Disagreement would show a coding error, not a
misreading of the model; that is what the closed-form column and pedprobr are
for.

## Model scope

This page checks numbers; it does not widen the model. The scope is the one
stated in [math.md](math.md): one biallelic locus, penetrance and phenocopy
constants, de novo mutation, Hardy–Weinberg founders with optional founder
inbreeding, unphased markers read as independent observations of one latent
genotype, no genetic linkage or recombination, no age-dependent penetrance, no
locus heterogeneity, and no imprinting or mosaicism.

## References

- Elston, R. C., & Stewart, J. (1971). A general model for the genetic analysis
  of pedigree data. *Human Heredity*, 21(6), 523-542.
- Vigeland, M. D. (2021). *Pedigree Analysis in R*. Academic Press (`pedsuite` /
  `pedprobr`).

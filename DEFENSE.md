# GenPed — Project Defence

**Project.** GenPed is a browser-local pedigree workbench. A user draws a family, records phenotypes and optional marker calls, and compares six single-locus Mendelian inheritance models with exact Bayesian inference.

**Base revision verified.** `f218797` (25 December 2026). The evidence counts in this note come from commands run at that revision. This document and the matching count corrections in `README.md` and `docs/external-validation.md` are documentation-only additions.

**Intended use.** Teaching, case discussion, and computational exploration of segregation analysis. GenPed is **not** a clinical device and must not be used for diagnosis, treatment, or reproductive decisions.

> **Provenance of this note.** This defence note was drafted by an AI assistant at the author's request from the repository's code, documentation and actual command runs. It records the author's declared division of labour; it is not an independent audit or a witnessed attestation. The author must read it, edit it to their own voice, rerun the checks, and personally endorse every statement before submission.

---

## 1. The short defence

GenPed asks a narrow, well-posed question: **given a drawn pedigree, recorded phenotypes and optional marker evidence, which of six single-locus Mendelian models best explains the data under a stated set of assumptions?** It answers by exact inference on a factor graph. Tree-like structure is handled by peeling (message passing on a clique tree); consanguinity loops are handled by the same variable-elimination machinery, which remains exact on cyclic factor graphs.

The scientific and design work was directed and checked by me. Generative AI wrote implementation code under that direction. The numerical core agrees with an independent brute-force enumerator and with R's established `pedprobr` package on the subset both can express. That is evidence that the arithmetic and model implementation are correct within the stated model. It is **not** evidence that the model is clinically valid, that it handles linkage or phase, or that arbitrary large and highly inbred pedigrees will solve within the memory cap. The full list of assumptions and non-claims is below.

---

## 2. Model assumptions

### 2.1 What the solver models

The pedigree has people $i \in \mathcal V = \{1,\dots,N\}$, each with a sex, a phenotype $P_i \in \{\text{affected},\text{unaffected},\text{unrecorded}\}$, optional parent links $m(i),f(i)$, and optional dual-marker evidence. Each person has one latent genotype $G_i$. The parameters are fixed by the user:

| Symbol | Meaning |
|---|---|
| $q$ | disease-allele frequency |
| $F$ | inbreeding coefficient of the **founders themselves** (optional, default 0) |
| $\mu$ | symmetric de novo mutation rate per transmitted allele |
| $\pi$ | penetrance: probability an at-risk genotype is affected |
| $\phi$ | phenocopy rate: probability a non-at-risk genotype is affected |
| $\varepsilon$ | marker error rate, global or per call/person |

The six models are AD (autosomal dominant), AR (autosomal recessive), XLD and XLR (X-linked dominant and recessive), Y (Y-linked), and MT (mitochondrial). Parameters are **not estimated** and their uncertainty is not integrated out; the result is conditional on the values supplied.

### 2.2 Genotype spaces

| Mode | Male | Female | At-risk genotype(s) |
|---|---|---|---|
| AD | `AA`, `Aa`, `aa` | `AA`, `Aa`, `aa` | `Aa`, `aa` |
| AR | `AA`, `Aa`, `aa` | `AA`, `Aa`, `aa` | `aa` |
| XLD | `AY`, `aY` | `AA`, `Aa`, `aa` | male `aY`; female `Aa`, `aa` |
| XLR | `AY`, `aY` | `AA`, `Aa`, `aa` | male `aY`; female `aa` |
| Y | `AY`, `aY` | `--` | `aY` |
| MT | `A`, `a` | `A`, `a` | `a` |

A person of **unknown sex** in a sex-linked model is not guessed to be male or female. Their state space is the disjoint union of the male and female readings, with half prior mass on each sex reading (`AY`/`aY` versus the diploid or `--` states as appropriate).

Sex is read through the parental role first: a person recorded only as a mother is a woman, and one recorded only as a father is a man. Declared sex decides only people with no such role (or with both roles at once).

### 2.3 Joint distribution

For one model $M$ and fixed $\theta$, the solver builds the factorized joint weight

$$
P(\mathbf G,\mathbf P,\mathbf E\mid M,\theta) =
\prod_i b_i(G_i\mid G_{m(i)},G_{f(i)})^{\kappa_i}
\;
\prod_i w_i(P_i\mid G_i)
\;
\prod_i e_i(E_i\mid G_i)
\prod_{(a,b)\in\mathcal T_{\mathrm{MZ}}}\mathbf 1[G_a=G_b].
$$

- $b_i$ is a **founder prior** if $i$ has no parent in the pedigree, or the **transmission** probability from its present parents otherwise. For an unknown-sex person in X-linked or Y-linked modes, $b_i$ carries the extra factor $1/2$ for the latent sex reading.
- $\kappa_i=0$ for the non-keeper members of an MZ twin component and $1$ otherwise, so a shared zygote contributes one prior, not one per twin.
- $w_i$ is the phenotype factor (including the obligate-carrier hard constraint).
- $e_i$ is the product of that person's declared-marker likelihoods (1 when no marker is declared).
- The final product is 1 when an MZ pair has equal genotype labels and 0 otherwise.

The marginal likelihood of the observed data is

$$
Z_M(\theta)=\sum_{\mathbf G}P(\mathbf G,\mathbf P,\mathbf E\mid M,\theta),
$$

and a person's posterior genotype distribution is the corresponding sum divided by $Z_M$. Both are computed by exact inference when the solver returns an answer.

### 2.4 Founder priors and founder inbreeding

For a diploid founder with disease-allele frequency $q$, let $p=1-q$. The prior is

$$
P(AA)=p^2+pqF,\qquad
P(Aa)=2pq(1-F),\qquad
P(aa)=q^2+pqF.
$$

At $F=0$ this is Hardy–Weinberg. Hemizygous/haploid founders use $P(A)=p$ and $P(a)=q$. An unknown-sex founder in a sex-linked mode gets half of each sex reading.

$F$ applies **only to founders**. Shared ancestry drawn inside the pedigree (for example, a first-cousin mating) is not represented by $F$; it is integrated exactly through the loop in the graph. Adding $F$ on top of a drawn loop would count the same coancestry twice.

### 2.5 Transmission and de novo mutation

- **Autosomal:** a child receives one allele from each parent. A missing parent's allele is drawn from the population distribution $(1-q,q)$.
- **X-linked:** a son receives his X from his mother; a daughter receives one X from each parent.
- **Y-linked:** a son receives his father's Y; a daughter is `--`.
- **Mitochondrial:** only the mother transmits.

Each transmitted allele then flips symmetrically with probability $\mu$: $A\to a$ and $a\to A$ each have probability $\mu$. The flip is applied separately in every child's transmission factor, including to an allele drawn for an absent parent. Mutation is therefore a per-transmission event, not one shared family mutation.

### 2.6 Phenotype model

For each person, with obligate-carrier flag $OC_i$:

- If $OC_i$ is set, genotypes carrying no disease allele get weight 0.
- If $P_i$ is recorded **affected**, an at-risk genotype gets weight $\pi$ and a non-at-risk genotype gets weight $\phi$.
- If $P_i$ is recorded **unaffected**, those weights are $1-\pi$ and $1-\phi$.
- If $P_i$ is **unrecorded**, the phenotype weight is 1. Unrecorded means "no evidence", not "unaffected".

Penetrance and phenocopy are constants: the same for every person, genotype, sex and age. "At risk" follows the genotype table above; an unaffected carrier is therefore possible in recessive models and impossible under a fully penetrant dominant model.

### 2.7 Marker evidence

Each declared marker is treated as **one independent observation of the same latent disease-allele dosage** $d_M(G_i)$:

- An observed dosage is compared with the dosage the genotype implies.
- An observed dosage above the maximum admissible dosage for that person's sex/mode is clamped to the maximum.
- The error rate is clamped to $[0,\tfrac12]$. The matching dosage gets weight $1-\bar\varepsilon$; a mismatch spreads $\bar\varepsilon$ evenly over the other admissible dosage classes. A per-call error rate overrides the batch rate.
- A caller may instead supply a direct per-person likelihood table $(L_0,L_1,L_2)$ indexed by disease-allele copies.
- For a person with no locus for that marker (for example, a woman under Y-linked inheritance), the factor is 1.

Calls are **unphased**. A genotype's allele order is canonicalised, no phase is stored, and markers are multiplied as independent observations of one genotype. This is not a haplotype model.

### 2.8 Twins

An MZ twin pair shares one genotype through an equality factor. Both twins keep their phenotype and marker factors, so discordant phenotypes are genuine evidence about one shared genotype. DZ twins add no special factor and are ordinary siblings. Inconsistent twin declarations are warned about and not modelled as MZ (or are read as DZ where the rules say so).

### 2.9 Model comparison, verdicts and interpretation

- The six models are scored separately with **equal prior model probabilities**.
- For comparing models, phenotypes are included only for people in $\mathcal C$: endpoints of a resolved parent–child link, plus both members of a resolved MZ pair. A person with no parent, child or MZ co-twin provides no segregation information, so their phenotype is omitted from the model-comparison likelihood. Marker evidence stays in for everyone.
- The reported model posterior is proportional to $\mathbf 1[\log Z_M(\theta)\text{ finite}]\exp(\ell_M)$, where $\ell_M$ is the log of the likelihood with phenotype factors restricted to $\mathcal C$. A model whose **full** solve is impossible gets zero weight even if its core-only likelihood is finite.
- The reported model posterior is a **share among these six models under equal priors and fixed parameters**. It is not the probability that a disease is genetic, nor a diagnosis, nor a disease risk for a person.
- The **strict Mendelian** solve uses $\pi=1,\phi=0,\mu=0$ with the same $q$ and $F$, separately from the user's current settings. It does not change the posterior; it drives the verdict:
  - strict feasible and current feasible → **Compatible**;
  - strict infeasible but current feasible → **Conditional** (needs incomplete penetrance, phenocopy, or de novo mutation);
  - both infeasible → **Ruled out**.
- **Per-person evidence** for a selected person $t\in\mathcal C$ is the leave-one-out phenotype evidence $\log P(P_t\mid \mathbf P_{-t},\mathbf E,M,\theta)$, capped at 0 as a numerical guard. A person outside $\mathcal C$ has zero evidence for every feasible model, so their model weights are uniform.
- **Conflict attribution** runs only after strict failure. It ignores one person's phenotype, then pairs of phenotypes when $N\le 14$, and looks for restored feasibility. A flagged person belongs to at least one conflicting set; the list is not guaranteed to contain every minimal set. The search is capped at 240 relaxed solves per failed model, and the explanation is marked approximate if the cap or size limit stops it.
- **Offspring risk** integrates over the joint posterior of the selected person and a partner, transmits to a hypothetical son and daughter under the same model and settings, and averages penetrance/phenocopy over the resulting genotypes.

### 2.10 What is deliberately outside the model

The solver assumes or excludes the following. These are modelling boundaries, not bugs to be explained away:

- **No linkage, recombination, phase, haplotypes, marker order or linkage disequilibrium.** Markers are independent observations of one dosage given the genotype. Multiplying markers in linkage disequilibrium sharpens one genotype; it does not add a second kind of evidence.
- **No age-dependent, sex-dependent, genotype-specific or parent-of-origin penetrance.** $\pi$ and $\phi$ are constants.
- **No locus heterogeneity.** The six hypotheses are scored separately, never mixed into one likelihood.
- **No polygenic background, quantitative trait, or continuous phenotype.**
- **No imprinting or somatic/germline mosaicism.** One genotype per person and no parent-of-origin effect.
- **No mutational model beyond a symmetric per-transmission flip.** No recurrent expansion, mutational spectrum, or parent-age effect.
- **No population structure beyond the single founder $F$ parameter**, and no migration, selection, or assortative mating.
- **No parameter uncertainty or model averaging.** Point values are supplied by the user; equal model priors are a reporting convention, not empirical estimates.
- **No unrecorded-phenotype mechanism.** Unrecorded is simply uninformative.
- **No genotype error on phenotype calls.** Errors are modelled only for marker calls, through the stated error model.
- **No clinical validity.** See §5 for what the validation does and does not establish.

---

## 3. Why peeling?

### 3.1 Exhaustive summation does not scale

The exact answer is a sum over all joint genotype assignments. With $N$ people and $g$ genotype states per person, the brute-force cost is $g^N$. For autosomal states $g=3$: at 20 people that is already

$$3^{20}=3{,}486{,}784{,}401$$

complete assignments, and at 30 people $3^{30}\approx 2.06\times 10^{14}$. For unknown-sex X-linked cases $g=5$, so $5^{20}\approx 9.5\times 10^{13}$. Exhaustive enumeration is not a viable exact method for ordinary pedigrees, and truncating it produces partial posteriors — which is why the old capped enumeration engine was replaced.

### 3.2 Local factors and variable elimination

The joint weight is a product of **local factors**: a founder prior touches one person, a transmission factor touches a child and its present parents, a phenotype/marker factor touches one person, and an MZ equality factor touches two. Conditional on the parents' genotypes, a child's genotype does not depend on the rest of the pedigree. That local structure is what peeling exploits.

Variable elimination makes the idea precise. To eliminate person $v$, take every current factor whose scope contains $v$, multiply them, and sum over $v$'s genotype space:

$$
\psi_v(\mathbf G_{U(v)\setminus\{v\}}) =
\sum_{g\in\mathcal G_M(s_v)}
\prod_{\psi\in\Phi_v}\psi(\mathbf G_{U(v)\setminus\{v\}},g),
$$

where $U(v)$ is the union of the scopes of the factors containing $v$. The result is one new factor over the remaining people in that union. Repeat until the requested variable or variables are the only ones left; the final table (or scalar) is the likelihood, marginal, or joint.

If the order is $v_1,\dots,v_N$ and $w$ is the largest number of remaining neighbours/scope variables produced by any step (the induced width for that order), the dominant cost is

$$O\!\left(N\,|G|^{w+1}\right)$$

time and space, up to the usual lower-order bookkeeping. The cost is governed by the **largest intermediate table**, not by $|G|^N$. For a fixed $w$, this is linear in the number of people. For tree-like pedigrees, tables stay small (at most a person and local parents/siblings); the current solver uses a greedy **minimum-size** elimination order to keep them small.

The implementation has three related uses of the same idea:

1. **Likelihood:** one variable elimination over the factor graph produces $Z_M$.
2. **All marginals and the couple joint:** the same elimination order is replayed symbolically to build a **clique tree** (junction tree). One collect pass and one distribute pass then give every person's marginal and the selected couple's joint at once, instead of running a separate full elimination per person.
3. **Valid assignment count:** a second elimination over the 0/1 support of the factors counts non-zero-weight complete assignments without enumerating them. The count is exact only below $2^{53}$ because it is carried in `f64`.

This is why peeling is the right choice for GenPed: it gives **exact** posteriors, likelihoods, model comparisons and offspring risks on the same local model, with no Monte Carlo noise or sampling error. It is not an approximation that "usually works": for a completed solve, it is exact up to floating-point arithmetic.

### 3.3 Numerical safety and the hard limit

Two boundaries keep "exact" honest:

- **Underflow/overflow fallback.** The fast path uses linear `f64`. If the result is non-finite, is at or below $10^{-300}$, or an intermediate table lost entries, the same graph is re-eliminated in log space using log-sum-exp. Marginals lost in a linear query are likewise redone in log space. A genuinely impossible model remains impossible (`log Z = -inf`); a very small but possible model is not reported as ruled out merely because the raw likelihood underflows.
- **Memory cap, not approximation.** Each intermediate table is checked against a hard cap of **8,000,000 entries** before allocation. A solve that would exceed it is refused and reported `TooComplex`/`truncated` with a reason. The solver never silently returns an approximate number in place of an oversized exact table.

The cost is exponential in the induced width, not polynomial in pedigree size. Peeling makes ordinary tree-like pedigrees cheap; it does not make arbitrarily large or highly inbred pedigrees cheap.

---

## 4. Why variable elimination for loops?

### 4.1 What a loop does to peeling

A consanguineous mating closes a loop. In a first-cousin mating, the two cousins are connected through two paths that meet at their shared grandparents. In the undirected version of the pedigree/factor graph this is a cycle. A person on the loop can be reached from both directions, and the genotypes of the two branches are statistically coupled through the shared ancestors.

Simple leaf-to-root peeling assumes a tree: each branch sends one message and there is a unique path between any two parts. With a loop, that assumption fails. Naively passing messages around the loop double-counts shared evidence or fails to represent the correlation between the two paths. Treating the child of cousins as unrelated, or substituting only the child's inbreeding coefficient $F$, loses the genotype information carried by everyone else in the loop.

### 4.2 Why variable elimination is the general exact fix

For a loop, break nothing: eliminate variables on the loop in turn. When a shared ancestor or another person on the loop is summed out, the new factor is a table over the remaining boundary variables. That table explicitly records the coupling between the two branches. Later eliminations multiply it in, so shared ancestry is counted once and every genotype assignment is still summed exactly once.

Variable elimination is therefore the general form of peeling:

- on a tree, elimination in leaf-to-root order produces the usual peeling messages;
- on a cyclic pedigree, the same multiply-and-sum-out rule produces larger intermediate tables, but the answer is still exact;
- the clique tree is built from the same elimination order, so loops are handled by **wider cliques**, not by an approximation.

The order changes the cost, not the answer. Minimum-size ordering is a heuristic to delay table growth. On a loop, a good order can still keep the frontier small; a dense network of overlapping loops raises the induced width and can exceed the memory cap. That failure is reported as `TooComplex`, never hidden as a plausible-looking number.

### 4.3 The founder $F$ distinction

If the common ancestor is **drawn**, the loop is in the graph and variable elimination integrates it. If the shared ancestor is **not drawn**, or the founder population itself is inbred, there is no loop to sum over; that is what the optional founder $F$ parameter is for. For example, the child of two full siblings ($F=1/4$ for that mating, $q=0.1$) has recessive genotype probability $q^2+Fq(1-q)=0.0325$ from the drawn transmissions, not the unrelated $q^2=0.01$. Setting a founder $F$ term for the same drawn coancestry on top would double-count it.

The first-cousin case in `validation/external/cases.json` is a loop case and is compared against both the independent enumerator and `pedprobr`'s loop handling.

---

## 5. Validation: what was checked, and what was not

### 5.1 Verification run for this note

All rows below were executed on 25 December 2026 at base revision `f218797`.

| Check | Command | Observed result |
|---|---|---|
| Independent Python enumerator + closed forms | `python3 validation/external/compare.py` | exit 0, **PASS**: 90/90 fields across 13 cases; largest absolute difference 1.1e-16 against a 1e-9 tolerance |
| R `pedprobr` overlap | `nix --extra-experimental-features "nix-command flakes" shell --impure -f validation/external/r-env.nix --command python3 validation/external/compare.py --pedprobr` | exit 0, **PASS**: 143/143 fields total; **53** `pedprobr` fields across 5 cases; R 4.6.1, `pedprobr` 1.1.1, `pedtools` 2.11.0; largest absolute difference 1.1e-16 |
| Rust solver suite | `cd solver-core && cargo test` | **118 passed**, 11 suites |
| Web regression suite | `cd web && bun run test` | **1,368 passed**, 95 files |
| Strict TypeScript | `cd web && bun run typecheck` | passed |

The 90 enumerator/closed-form rows are 78 marginal-likelihood comparisons (13 cases × 6 modes), 6 target-genotype posterior comparisons, and 6 closed-form checks (five values equal to 1 plus the AR carrier risk 2/3). The `pedprobr` leg adds 53 fields, giving 143 total. The `pedprobr` leg covers the five cases marked `"pedprobr": true`: the AD-ruled-out trio, AR skipping a generation, XLR affected son, XLD father-to-daughters, and the first-cousin loop.

For reference, the repository's `docs/external-validation.md` explains the model-to-marker mapping used for `pedprobr`. The comparison is exact only where GenPed reduces to plain genotype conditioning: full penetrance, no phenocopy, no de novo mutation, known sexes, no twins, autosomal or X-linked inheritance. `pedprobr` has no Y-linked or mitochondrial marker mode.

**Not rerun for this note:** coverage thresholds, Rust formatting/clippy, headless-Chrome interaction/tab/accessibility checks, the Wasm rebuild reproducibility diff, and benchmarks. Those have CI gates in `.github/workflows/ci.yml`; this note does not claim a fresh local pass for them.

### 5.2 What each layer of evidence establishes

| Layer | Independence | What it supports | What it cannot establish |
|---|---|---|---|
| Web and Rust regression suites | Same author, same model | No regression in covered behaviour; edge cases; UI data flow and solver contracts | Not external validation; tests can encode the same misunderstanding as the code |
| TypeScript ↔ Rust fixture parity | Two implementations, same author and model | The Rust/Wasm port agrees with the TypeScript reference on shipped fixtures | Does not catch a mistake shared by both engines |
| Python enumerator | Different language and algorithm (writes out every assignment and sums; no factor graph) | Arithmetic and inference agree with a brute-force sum of the stated factorization, including founder $F$, de novo, twins, unknown sex and loop case | Same author and same reading of the model; catches coding errors, not a shared biological misreading; does not consume marker calls; cases are small |
| Closed forms | Hand-derived values | Sanity checks against simple textbook results | Limited: the six checks are mostly simple values of 1 plus the 2/3 carrier risk; not a systematic validation of every feature |
| R `pedprobr` | Independent established implementation and author, with loop breaking and X-linked support | Strongest external check: marginal likelihoods and target genotype posteriors agree on 53 fields in the overlap | Only 5 cases, 4 modes, full penetrance, no phenocopy, no de novo, known sexes, no twins, no founder $F$; mode semantics are still interpreted by a human mapping on both sides |
| `validation-cases.md` hand-solved cases | Same author | Regression anchors for the stated teaching scenarios | Not independent external validation |

### 5.3 What was **not** externally validated

Do not claim more than the table above supports. In particular:

- **Non-default penetrance, phenocopy, de novo mutation, and founder inbreeding** are not checked against `pedprobr`; they rest on the Python enumerator, the small closed-form set and same-author tests.
- **Y-linked, mitochondrial, unknown-sex, MZ-twin, and obligate-carrier behaviour** are not checked against `pedprobr`; they rest on the enumerator, simple closed forms and same-author tests.
- **Marker evidence is not in the external enumerator or the `pedprobr` test.** The marker likelihood, dosage clamping, batch/per-call error rates, direct likelihood tables, and the hidden phase/haplotype code are covered by same-author tests only. The `pedprobr` leg encodes phenotypes as partial genotypes; it does not test GenPed's marker-error model.
- **Genomic data handling** — file parsing, catalogue provenance, QC, KING-robust kinship, dataset storage and import workflows — has no external numerical validation in this repository.
- **Large pedigrees, dense multi-loop consanguinity, the 8,000,000-entry cap, worker/Wasm boundary, and performance numbers** are not externally validated. The external cases are small (the largest has 9 people, with a single first-cousin loop). Benchmarks are self-measured.
- **Real families, clinical penetrance estimates, parameter estimation, and clinical utility** were not studied. No prospective or diagnostic accuracy claim is possible.
- **MERLIN and LINKAGE** were not run as additional established-tool comparators.
- **Usability and accessibility** have automated browser/axe coverage in CI, but no manual screen-reader audit, physical-device study, or formal user study is included here. The AI-agent UI review notes under `.planning/` are internal QA, not independent human review.
- **No validation establishes the biological truth of the assumptions.** External agreement checks the implementation of a model, not whether real inheritance is always one of these six single-locus models.

### 5.4 Safe claims and claims to avoid

| Say this | Not this |
|---|---|
| "Exact inference within the stated factor model, up to floating point, when the solve completes." | "Exact for any pedigree" or "exact for real inheritance" |
| "Agrees with an independent enumerator on 90 fields and with `pedprobr` on 53 overlapping fields." | "Independently validated for all models and features." |
| "A teaching and exploration tool for six single-locus Mendelian models." | "Clinical decision support" or "predicts real disease risk." |
| "Markers are unphased independent observations of one disease-allele dosage; linkage and phase are out of scope." | "Haplotype-aware" or "linkage analysis." |
| "Model posterior is the share among six models with equal priors and fixed parameters." | "The probability the disease is genetic" or "the probability this model is true in reality." |
| "Loops are handled exactly by variable elimination until the memory cap." | "Peeling works on all loops with no cost" or "loops never hit limits." |

---

## 6. Authorship, direction and verification

### 6.1 The distinction I am defending

The relevant distinction is not who typed every character. It is **who set the scientific problem, specified and checked the model and evidence, and is accountable for the claims**. On that distinction, my declaration is:

- **I originated GenPed and set its scope and intended use.** The teaching/exploration purpose, the six-model comparison, the local-first browser design, and the "not a clinical device" boundary are my decisions.
- **I directed and verified the mathematics and model assumptions.** I specified the genotype spaces, founder priors, transmission/mutation rules, phenotype and marker likelihoods, the founder $F$ versus drawn-loop distinction, and the limits of the model. I checked the formulas and their consequences.
- **I chose the algorithm direction.** The reason for peeling is to avoid assigning every genotype combination; the reason for variable elimination is that tree-only peeling is not valid once consanguinity closes a loop. I directed the replacement of the capped enumerator with a factor-graph/clique-tree solver and accepted its exactness and refusal conditions.
- **I set the validation contract and accepted the evidence.** I decided what would count as a check (independent enumerator, hand solutions, `pedprobr` overlap), what comparisons mattered, what limitations had to be stated, and when a claim was allowed. I verified that the numbers and boundaries matched what I was willing to defend.
- **I designed and directed the UI/UX and scientific safeguards.** The pedigree notation, model comparison workflow, explicit strict-versus-current verdicts, conflict ring and explanations, carrier/offspring panels, equal-prior posterior wording, "not clinical" messages, and observed-versus-inferred distinctions are my product decisions.
- **Generative AI wrote the implementation code under my direction.** This covers TypeScript/React UI, Rust/Wasm solver, tests, validation scripts, CSS, build/CI configuration, and packaging. AI also drafted or edited technical prose under my direction. I do **not** claim to have hand-typed every line of code or every word of documentation.
- **I retain final judgement and responsibility.** AI tools did not independently choose the scientific model, invent the validation standards, or decide what the project may claim. Every claim, limitation and submission decision is mine.

In short: **AI wrote code to my specification; I directed the science, validation, and product, and I am accountable for the result.** "AI wrote code" here means implementation text, not independent scientific authorship. It does not mean every word of prose in the repository was hand-typed by me.

### 6.2 What the repository itself shows about provenance

- Git history is under the single account `TaintedGlass`. **22 commits carry a `Co-authored-by: CommandCodeBot <noreply@commandcode.ai>` trailer**, covering code, tests, CI and documentation commits. That is evidence of tool assistance; it does not tell a reader which individual lines or paragraphs were typed by a human.
- **CommandCode** (recorded in commit trailers as `CommandCodeBot`) maintains git pushes and pull-request audits for the project, in addition to its contribution to code, tests, CI and documentation commits. The README contributor list records CommandCode explicitly.
- Later maintenance, documentation and CI work was carried out with **OpenCode**, an AI coding assistant, under my direction. Those commits carry the repository account with no co-author trailer, so the README contributor list records OpenCode explicitly.
- The `.planning/` notes record AI-agent code reviews, UI audits and bug-fix passes. They are internal tool-assisted QA records, not external peer review or independent human validation.
- No prompt transcripts or session logs are tracked in the repository. If the university requires process evidence, the author should preserve and supply the relevant AI sessions alongside this document.
- This note itself was drafted with AI assistance from repository evidence and the author's account. It should be edited and signed by the author; it is not a substitute for being able to explain the work.

### 6.3 Short answer if asked in the viva

> "I conceived GenPed and set the model, assumptions, algorithm choices, UI behaviour and validation criteria. I checked the mathematics and the evidence, including the independent enumerator and the `pedprobr` cross-check. I used generative AI to turn my specifications into implementation code and to help draft and edit technical text. I do not claim to have hand-typed every line; I claim the scientific and design direction and take responsibility for every claim. The repository records tool co-authorship on 22 commits, and I can walk through the code, equations, tests and limits."

---

## 7. Likely viva questions

**Why not just enumerate all genotype combinations?**
Because the exact sum grows as $|G|^N$: $3^{20}\approx3.5$ billion assignments for 20 people, worse for unknown-sex X-linked pedigrees. Peeling/VE exploits the local factor structure and is exact without visiting every joint assignment.

**Why isn't ordinary tree peeling enough?**
Consanguinity closes loops. A loop has two paths between parts of the graph, so a single upward/downward message cannot summarise the shared ancestry; evidence would be double-counted or correlations lost. Variable elimination sums shared people out while keeping a factor over the frontier; it is exact on the cyclic graph. The clique tree is built from the same elimination order, so loops only widen cliques.

**Why not just put the inbreeding coefficient $F$ on the child of cousins?**
Because the common ancestors are drawn, so the loop already carries the shared ancestry. Adding $F$ there double-counts it. The founder $F$ option is for inbreeding in the founders themselves, where no ancestor is drawn.

**Is "exact" without qualification?**
Exact for the stated model, up to floating-point arithmetic, when the solve completes. A table over 8 million entries is refused as `TooComplex`; linear underflow/overflow triggers a log-space rerun. It is not an exact method for arbitrary pedigree size or arbitrary induced width.

**Is the model posterior the probability that a disease is genetic?**
No. It is a share among six single-locus models with equal priors and fixed user-supplied parameters, using phenotype evidence from people who carry segregation information and full-model feasibility. Genotype probabilities, carrier risks and offspring risks are separate quantities.

**What is the strongest external evidence?**
Agreement with R `pedprobr` on 53 overlapping fields across 5 cases, including the first-cousin loop (R 4.6.1, `pedprobr` 1.1.1). That is independent implementation evidence within the overlap. It does not cover Y-linked, mitochondrial, unknown sex, twins, incomplete penetrance, phenocopy, de novo mutation, founder $F$, or marker-error modelling; those rely on the independent enumerator, small closed forms and same-author tests.

**What did AI do?**
AI wrote implementation code — solver, UI, tests, validation scripts, build/CI text — under my direction, and helped draft/edit technical prose. I directed and verified the model, mathematics, algorithm requirements, validation strategy and UI decisions, and I am responsible for every claim.

---

## 8. Author declaration

I have read this document, I can explain its model, algorithm and validation claims, and I accept responsibility for GenPed and for the limits stated here.

Name: ______________________________

Signature: ___________________________

Date: _______________________________

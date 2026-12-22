# Mathematical specification

GenPed evaluates six single-locus Mendelian inheritance models against a drawn pedigree, a set of
recorded phenotypes and, optionally, marker genotypes. This page states the model formally: the
likelihood it defines, the genotype spaces, the founder priors, the transmission probabilities, the
phenotype and marker likelihoods, the model comparison, and the kinship estimator used by sample QC.
It describes the code: every formula below is implemented in both engines, the TypeScript reference
engine (`web/src/engine/genetics.ts`, `web/src/engine/evidence.ts`,
`web/src/engine/peeling.ts`) and the Rust/Wasm solver (`solver-core/src/modes.rs`,
`solver-core/src/peeling/`, `solver-core/src/inference.rs`).

Notation follows the code where the code names a quantity: `q` is the disease-allele frequency, `F`
the founder inbreeding coefficient, `mu` the de novo rate, `penetrance` and `phenocopy_rate` the two
phenotype rates. Modes are abbreviated AD (autosomal dominant), AR (autosomal recessive), XLD and
XLR (X-linked dominant and recessive), Y (Y-linked) and MT (mitochondrial).

## 1. Pedigree and notation

| Symbol | Meaning |
|---|---|
| $\mathcal V = \{1,\dots,N\}$ | the people in the pedigree |
| $m(i), f(i) \in \mathcal V \cup \{\bot\}$ | mother and father of $i$, or $\bot$ when absent |
| $\mathcal F = \{i : m(i) = f(i) = \bot\}$ | founders |
| $s_i$ | sex after parental-role normalisation |
| $\mathcal G_M(s)$ | genotype space of a person of sex $s$ under mode $M$ |
| $G_i \in \mathcal G_M(s_i)$ | latent genotype |
| $P_i$ | recorded phenotype |
| $E_i = (E_{i,1},\dots,E_{i,K})$ | calls at the $K$ declared markers |
| $\theta = (q, F, \mu, \pi, \phi, \varepsilon)$ | the solver parameters |

A parent link counts only when it resolves to a person in the pedigree: a dangling id is treated as
absent (`present_parent`). Sex is read through the parental role before anything else: a person
recorded only as a mother is a woman and only as a father is a man, and otherwise the declared sex
stands, so `Sex::Unknown` survives only where the roles do not fix a sex - no parental role, or both
roles at once (`normalise_parent_sexes` in `solver-core/src/validate.rs`).

The phenotype is $P_i \in \{\text{affected}, \text{unaffected}, \text{unrecorded}\}$. Each marker
$k$ contributes one call $E_{i,k}$ for person $i$: a disease-allele dosage, or nothing when the
source has no usable call for that person. Marker calls are unordered allele pairs; phenotypes are
recorded as the usual affected / unaffected / unknown states of a pedigree drawing
(Bennett et al., 2008).

## 2. Joint likelihood factorization

For one mode $M$ and parameters $\theta$, the model is a factor graph over the latent genotypes. Its
joint distribution over genotypes, phenotypes and marker evidence is

$$
\begin{aligned}
P(\mathbf G, \mathbf P, \mathbf E \mid M, \theta)
={}& \prod_{i \in \mathcal F} P_M(G_i \mid q, F)
   \prod_{i \notin \mathcal F} P_M(G_i \mid G_{m(i)}, G_{f(i)}, \mu) \\
&\quad \times \prod_{i \in \mathcal V} P_M(P_i \mid G_i, \pi, \phi)
   \prod_{i \in \mathcal V} \prod_{k=1}^{K} P_M(E_{i,k} \mid G_i, \varepsilon_{i,k})
   \prod_{(a,b) \in \mathcal T_{\mathrm{MZ}}} \mathbb 1[G_a = G_b],
\end{aligned}
\tag{1}
$$

where $\mathcal T_{\mathrm{MZ}}$ is the set of monozygotic twin pairs. The five factors are:

1. **founder prior** $P_M(G_i \mid q, F)$ (§4) for a person with no parent in the pedigree;
2. **transmission** $P_M(G_i \mid G_{m(i)}, G_{f(i)}, \mu)$ (§5) otherwise. An absent parent's
   transmitted allele is drawn from the population allele distribution $(1-q,\,q)$ and mutated like
   any other gamete, so a person with one recorded parent is still a non-founder;
3. **phenotype likelihood** $P_M(P_i \mid G_i, \pi, \phi)$ (§6), which also carries the
   obligate-carrier constraint;
4. **marker likelihood** $P_M(E_{i,k} \mid G_i, \varepsilon_{i,k})$ (§7), one per declared marker;
5. **MZ equality** $\mathbb 1[G_a = G_b]$, one per monozygotic twin pair.

Two implementation details complete the definition. First, for a person of unknown sex in a
sex-linked mode each base factor is multiplied by $\tfrac12$: the space is the disjoint union of a
male and a female reading and the half is the prior over the latent sex (§3). Second, one member of
each MZ pair does not contribute a base factor, because the zygote needs one prior, not two: the
equality factor supplies the other member's genotype. The exact form the solver builds is therefore

$$
P(\mathbf G, \mathbf P, \mathbf E \mid M, \theta)
= \prod_{i \in \mathcal V} b_i(G_i \mid G_{m(i)}, G_{f(i)})^{\kappa_i}
  \prod_{i \in \mathcal V} w_i(P_i \mid G_i)\, e_i(E_i \mid G_i)
  \prod_{(a,b) \in \mathcal T_{\mathrm{MZ}}} \mathbb 1[G_a = G_b],
\tag{2}
$$

with $b_i = 2^{-h_i}$ times the founder prior or transmission weight,

$$
h_i = \begin{cases} 1 & s_i = \text{Unknown and } M \in \{\mathrm{XLD}, \mathrm{XLR}, \mathrm{Y}\},\\ 0 & \text{otherwise,} \end{cases}
\tag{3}
$$

and $\kappa_i = 0$ for the non-keeper members of each connected component of MZ pairs (one keeper
per component: a known-sex member if the component has one, otherwise the lowest index).

The marginal likelihood of the observed data under the model is

$$
Z_M(\theta) = \sum_{\mathbf G} P(\mathbf G, \mathbf P, \mathbf E \mid M, \theta),
\tag{4}
$$

and the posterior marginal of one person is

$$
P(G_i = g \mid \mathbf P, \mathbf E, M, \theta)
= \frac{1}{Z_M(\theta)} \sum_{\mathbf G\,:\,G_i = g} P(\mathbf G, \mathbf P, \mathbf E \mid M, \theta).
\tag{5}
$$

Both are computed exactly (§11). The same founder, transmission and phenotype
factorization - without marker evidence - is what the independent Python enumerator in
`validation/external/reference.py` sums explicitly, and it supports founder $F$ too.

## 3. Genotype spaces

The genotype space depends on the mode and on the person's sex. `Sex::Unknown` gets the union of the
male and female readings rather than a guess, because treating an unknown-sex person as female
would rule out X-linked recessive inheritance for a pedigree whose person is in fact male.

| Mode | Male | Female | Unknown | At risk |
|---|---|---|---|---|
| AD | $\mathtt{AA}, \mathtt{Aa}, \mathtt{aa}$ | same | same | $\mathtt{Aa}, \mathtt{aa}$ |
| AR | $\mathtt{AA}, \mathtt{Aa}, \mathtt{aa}$ | same | same | $\mathtt{aa}$ |
| XLD | $\mathtt{AY}, \mathtt{aY}$ | $\mathtt{AA}, \mathtt{Aa}, \mathtt{aa}$ | both (5 states) | male $\mathtt{aY}$; female $\mathtt{Aa}, \mathtt{aa}$ |
| XLR | $\mathtt{AY}, \mathtt{aY}$ | $\mathtt{AA}, \mathtt{Aa}, \mathtt{aa}$ | both (5 states) | male $\mathtt{aY}$; female $\mathtt{aa}$ |
| Y | $\mathtt{AY}, \mathtt{aY}$ | $\mathtt{--}$ | $\mathtt{--}, \mathtt{AY}, \mathtt{aY}$ | $\mathtt{aY}$ |
| MT | $\mathtt{A}, \mathtt{a}$ | $\mathtt{A}, \mathtt{a}$ | $\mathtt{A}, \mathtt{a}$ | $\mathtt{a}$ |

Write $r_M(g)$ for the at-risk indicator of a genotype (the last column) and $h_M(g)$ for
"carries a disease allele": $g = \mathtt a$ for MT, $g = \mathtt{aY}$ for Y, and "$g$ contains
`a`" for the other four modes. A **carrier** is $h_M(g) \wedge \neg r_M(g)$: it carries the allele
without expressing the phenotype.

For marker evidence (§7), a genotype also has a **disease-copy count** $d_M(g)$:

| Mode | $d_M(g)$ |
|---|---|
| AD, AR | number of `a` characters (0, 1, 2) |
| XLD, XLR | $\mathtt{AY} \mapsto 0$, $\mathtt{aY} \mapsto 1$, otherwise number of `a` (0, 1, 2) |
| Y | $\mathtt{--} \mapsto \bot$ (no locus), $\mathtt{AY} \mapsto 0$, $\mathtt{aY} \mapsto 1$ |
| MT | $\mathtt A \mapsto 0$, $\mathtt a \mapsto 1$ |

### Latent sex

For a person of unknown sex in a sex-linked mode, the genotype itself determines which sex reading
applies: in X-linked modes $\mathtt{AY}$ and $\mathtt{aY}$ are male and the diploid genotypes are
female; in the Y-linked mode $\mathtt{--}$ is female and the others male. The model gives each
reading prior mass $\tfrac12$:

$$
P_M(G_i = g \mid s_i = \text{Unknown}, \cdot)
= \tfrac12\, P_M(G_i = g \mid s_i = \operatorname{sex}_M(g), \cdot),
\qquad M \in \{\mathrm{XLD}, \mathrm{XLR}, \mathrm{Y}\},
\tag{6}
$$

where $\operatorname{sex}_M(g)$ is the sex the genotype implies (`sex_of_genotype`). This is exactly
the factor $2^{-h_i}$ of Eq. (2): it applies to founders and non-founders alike, and the
sex-conditional weights in Eq. (6) each sum to one over their own space.

## 4. Founder priors

For a founder with inbreeding coefficient $F$, let $p = 1-q$. On a diploid locus

$$
P(AA) = p^2 + pqF, \qquad P(Aa) = 2pq(1-F), \qquad P(aa) = q^2 + pqF.
\tag{7}
$$

The two alleles are identical by descent with probability $F$ - one allele is then drawn from the
population, giving $AA$ with probability $p$ and $aa$ with probability $q$ - and are independent
draws otherwise:

$$
(1-F)\,\bigl(p^2,\; 2pq,\; q^2\bigr) + F\,\bigl(p,\; 0,\; q\bigr).
$$

Eq. (7) is Hardy–Weinberg at $F = 0$ and sums to one for every $F \in [0,1]$ (`founder_prior` in
`solver-core/src/modes.rs`, `founderPrior` in `web/src/engine/genetics.ts`).

The hemizygous and haploid readings are:

| Mode | Sex | Prior |
|---|---|---|
| AD, AR | any | Eq. (7) |
| XLD, XLR | Male | $P(\mathtt{AY}) = p$, $P(\mathtt{aY}) = q$ |
| XLD, XLR | Female | Eq. (7) |
| XLD, XLR | Unknown | Eq. (6): half of the male reading or of Eq. (7), by genotype |
| Y | Male | $P(\mathtt{AY}) = p$, $P(\mathtt{aY}) = q$ |
| Y | Female | $P(\mathtt{--}) = 1$ |
| Y | Unknown | Eq. (6): $P(\mathtt{--}) = \tfrac12$, $P(\mathtt{AY}) = \tfrac p2$, $P(\mathtt{aY}) = \tfrac q2$ |
| MT | any | $P(\mathtt A) = p$, $P(\mathtt a) = q$ |

For X-linked unknown sex this reads $P(\mathtt{AY}) = p/2$, $P(\mathtt{aY}) = q/2$,
$P(AA) = (p^2+pqF)/2$, $P(Aa) = pq(1-F)$, $P(aa) = (q^2+pqF)/2$.

$F$ is clamped to $[0,1]$ and applies to founders only. Shared ancestry that is drawn in the
pedigree closes a loop, and the solver integrates it exactly by variable elimination; adding $F$ on
top of the drawn pedigree would count it twice.

## 5. Transmission with de novo mutation

A parent of genotype $g$ passes one allele with distribution

$$
\gamma(g) =
\begin{cases}
(1-q,\; q) & g = \bot \text{ (absent)},\\
(1,\; 0) & g \in \{\mathtt{AA}, \mathtt A, \mathtt{AY}\},\\
(0,\; 1) & g \in \{\mathtt{aa}, \mathtt a, \mathtt{aY}\},\\
(\tfrac12,\; \tfrac12) & g = \mathtt{Aa} \text{ (or any other value)},
\end{cases}
\tag{8}
$$

as $(\gamma_A, \gamma_a)$. Each transmitted allele then flips with the de novo rate $\mu$:

$$
\gamma^\mu(g) = \bigl((1-\mu)\gamma_A(g) + \mu\,\gamma_a(g),\;
(1-\mu)\gamma_a(g) + \mu\,\gamma_A(g)\bigr),
\tag{9}
$$

unchanged when $\mu \le 0$. The flip is symmetric - $A \to a$ and $a \to A$ both have probability
$\mu$ - and it is applied to the transmitted allele of every parent, including an absent one whose
allele comes from the population prior.

Write $m$ for the mother's genotype (or $\bot$) and $f$ for the father's, and let
$\gamma^\mu_m = \gamma^\mu(m)$, $\gamma^\mu_f = \gamma^\mu(f)$. The per-mode rules are:

**Autosomal (AD, AR).** The child receives one allele from each parent:

$$
T(\mathtt{AA}) = \gamma^\mu_{m,A}\,\gamma^\mu_{f,A},\quad
T(\mathtt{Aa}) = \gamma^\mu_{m,A}\,\gamma^\mu_{f,a} + \gamma^\mu_{m,a}\,\gamma^\mu_{f,A},\quad
T(\mathtt{aa}) = \gamma^\mu_{m,a}\,\gamma^\mu_{f,a}.
\tag{10}
$$

**X-linked (XLD, XLR).** A son takes the mother's X only; a daughter takes one X from each parent:

$$
T(\mathtt{AY}) = \gamma^\mu_{m,A},\quad
T(\mathtt{aY}) = \gamma^\mu_{m,a},
\tag{11}
$$

$$
T(\mathtt{AA}) = \gamma^\mu_{m,A}\,\gamma^\mu_{f,A},\quad
T(\mathtt{Aa}) = \gamma^\mu_{m,A}\,\gamma^\mu_{f,a} + \gamma^\mu_{m,a}\,\gamma^\mu_{f,A},\quad
T(\mathtt{aa}) = \gamma^\mu_{m,a}\,\gamma^\mu_{f,a}.
\tag{12}
$$

**Y-linked.** A daughter carries no Y and a son takes the father's Y; a father with genotype
$\mathtt{--}$ is read as absent:

$$
T(\mathtt{--}) = 1,\qquad
T(\mathtt{AY}) = \gamma^\mu_{\tilde f,A},\qquad
T(\mathtt{aY}) = \gamma^\mu_{\tilde f,a},
\qquad \tilde f = \begin{cases} f & f \notin \{\bot, \mathtt{--}\},\\ \bot & \text{otherwise.}\end{cases}
\tag{13}
$$

**Mitochondrial.** Only the mother transmits:

$$
T(\mathtt A) = \gamma^\mu_{m,A},\qquad T(\mathtt a) = \gamma^\mu_{m,a}.
\tag{14}
$$

## 6. Phenotype model

With penetrance $\pi$ and phenocopy rate $\phi$, an at-risk genotype is affected with probability
$\pi$ and any other genotype with probability $\phi$ (a phenocopy: the phenotype without the
disease genotype). The obligate-carrier flag $OC_i$ is a hard constraint that the person carries a
disease allele. The phenotype factor is

$$
w_i(P_i \mid G_i) =
\mathbb 1\bigl[OC_i \Rightarrow h_M(G_i)\bigr]
\cdot
\begin{cases}
\pi & P_i = \text{affected}, \quad r_M(G_i),\\
1-\pi & P_i = \text{unaffected}, \quad r_M(G_i),\\
\phi & P_i = \text{affected}, \quad \neg r_M(G_i),\\
1-\phi & P_i = \text{unaffected}, \quad \neg r_M(G_i),\\
1 & P_i = \text{unrecorded}.
\end{cases}
\tag{15}
$$

An unrecorded phenotype is no evidence. The obligate-carrier constraint does not force the person
to be affected: under a recessive model a carrier is unaffected, and the flag only removes
genotypes with no disease allele. Penetrance and phenocopy are constants - the same for every
person, every genotype and every age.

## 7. Marker evidence

A marker call is read as an observation of the disease-allele dosage. For a genotype $g$ of a
person of sex $s$, let $\mathcal D_M(s) = \{\,d_M(g) : g \in \mathcal G_M(s),\; d_M(g) \ne \bot\,\}$
be the distinct dosages the model allows, let $\sigma$ be the sex the genotype implies or, when it
implies none, the recorded sex $s$, and let

$$
\hat e = \begin{cases}\min\bigl(e,\; \max \mathcal D_M(\sigma)\bigr) & \mathcal D_M(\sigma) \ne \emptyset,\\ e & \text{otherwise,}\end{cases}
\tag{16}
$$

where an observed dosage $e$ is clamped to the largest admissible value: a diploid-written call at
a hemizygous locus says "as many as possible", not "an impossible dosage". With the error rate
clamped to $[0,\tfrac12]$ (the payload carries finite rates),

$$
\bar\varepsilon = \begin{cases}0 & \varepsilon \le 0,\\ \min(\varepsilon,\; \tfrac12) & \varepsilon > 0,\end{cases}
$$

the dosage likelihood of one marker is

$$
\ell_M(g; e, \varepsilon) =
\begin{cases}
1 & d_M(g) = \bot \text{ (no locus for this person)},\\
1-\bar\varepsilon & d_M(g) = \hat e,\\
\dfrac{\bar\varepsilon}{\max\bigl(\lvert \mathcal D_M(\sigma) \rvert - 1,\; 1\bigr)} & \text{otherwise.}
\end{cases}
\tag{17}
$$

A mismatch spreads its mass evenly over the other admissible dosage classes, so each dosage column
sums to one however many genotypes share a dosage. A per-person error rate, when the source reports
one, replaces the batch rate for that call.

A caller may instead supply a direct per-person likelihood table $L = (L_0, L_1, L_2)$ indexed by
disease-allele copies:

$$
\ell^{\mathrm{table}}_M(g; L) =
\begin{cases}
L_{d_M(g)} & d_M(g) \ne \bot \text{ and } L_{d_M(g)} \text{ finite and } \ge 0,\\
\text{no observation (factor 1)} & \text{otherwise.}
\end{cases}
\tag{18}
$$

The joint likelihood of one person's latent genotype against every declared marker is the product

$$
e_i(E_i \mid G_i) = \prod_{k=1}^{K} \ell_{M,k}(G_i; E_{i,k}),
\tag{19}
$$

which is one for no markers. Each marker is one independent observation of the same allele count:
the product is not a haplotype model and carries no phase (see §12).

## 8. Model posterior and Bayes factor

Let $\mathcal C$ be the people who carry segregation information: the endpoints of a resolved
parent-child link, plus both members of a mutual MZ twin pair (`core_phenotype_ids`). A person with
no parent, child or MZ co-twin in the chart has no information about how the trait is inherited, so
their phenotype is left out of the likelihood used to compare models. Marker evidence stays in for
everyone. Define

$$
L_M = \sum_{\mathbf G}
\Bigl(\prod_{i \in \mathcal V} b_i^{\kappa_i}\Bigr)
\Bigl(\prod_{i \in \mathcal C} w_i\Bigr)
\Bigl(\prod_{i \in \mathcal V} e_i\Bigr)
\Bigl(\prod_{(a,b) \in \mathcal T_{\mathrm{MZ}}} \mathbb 1[G_a = G_b]\Bigr),
\qquad \ell_M = \log L_M,
\tag{20}
$$

i.e. Eq. (4) with $w_i \equiv 1$ for $i \notin \mathcal C$. The solved models (all six by default)
are compared with equal priors, and a model the full solve rules out gets no weight even when its
core-only likelihood is finite:

$$
P(M \mid \mathbf P, \mathbf E)
= \frac{\mathbb 1\bigl[\log Z_M(\theta) \text{ finite}\bigr]\, \exp(\ell_M)}
       {\sum_{M'} \mathbb 1\bigl[\log Z_{M'}(\theta) \text{ finite}\bigr]\, \exp(\ell_{M'})},
\tag{21}
$$

where the common equal prior cancels; every weight is zero when the denominator is zero. The
$\log_{10}$ Bayes factor shown for a model is relative to the best-supported model $m^\ast$:

$$
\log_{10} \mathrm{BF}_{m,m^\ast} = \frac{\ell_m - \ell_{m^\ast}}{\ln 10},
\qquad m^\ast = \arg\max_{M \text{ rankable}} \ell_M,
\tag{22}
$$

(Kass & Raftery, 1995). It is undefined - shown as *ruled out* or *too complex* - when $m$ has no
rankable likelihood (a ruled-out or refused model, or a non-finite $\ell_M$). Both Eq. (21) and
Eq. (22) are evaluated with the maximum subtracted in log space, so an underflowing likelihood does
not become an artificial zero.

Feasibility is decided on the full model: $\log Z_M(\theta)$ finite. The strict Mendelian reading
($\pi = 1$, $\phi = 0$, $\mu = 0$, same $q$ and $F$) is solved separately for the verdict and
conflict attribution (`Compatible` vs `PossibleWithIncompletePenetranceOrDeNovo`); it does not
change the posterior.

## 9. Per-person (leave-one-out) evidence

For the selected person $t \in \mathcal C$ and one model $M$, the leave-one-out evidence is that
person's phenotype contribution with everyone else held fixed:

$$
\ell_t(M) = \min\bigl(0,\; \ell_M - \ell_M^{(-t)}\bigr)
= \log P\bigl(P_t \mid \mathbf P_{\mathcal C \setminus \{t\}}, \mathbf E, M, \theta\bigr),
\tag{23}
$$

where $\ell_M^{(-t)}$ is Eq. (20) with $w_t \equiv 1$. Marker evidence is kept in both solves, so
the ratio isolates the phenotype; the cap at zero is a numerical guard, since the ratio is a
probability and cannot exceed one.

The per-person model posterior normalises $\exp(\ell_t(M))$ over the feasible models:

$$
P(M \mid P_t, \mathbf P_{-t}, \mathbf E)
= \frac{\mathbb 1[\log Z_M \text{ finite}]\, \exp(\ell_t(M))}
       {\sum_{M'} \mathbb 1[\log Z_{M'} \text{ finite}]\, \exp(\ell_t(M'))}.
\tag{24}
$$

A person outside $\mathcal C$ has $\ell_t(M) = 0$ for every feasible model, so their weights are
uniform over the feasible models: there is no segregation evidence to prefer one. The value is
computed only for the selected person, because each score costs one solve per model.

## 10. KING-robust kinship

For a pair of samples $(a,b)$, let $\mathcal S_{ab}$ be the autosomal sites where both have a usable
observed call: a parsed two-allele genotype, with `N` (unknown base) excluded. Over
$\mathcal S_{ab}$ count

$$
n^{a}_{\mathrm{het}} = \sum_{s} \mathbb 1[a \text{ het}], \quad
n^{b}_{\mathrm{het}} = \sum_{s} \mathbb 1[b \text{ het}], \quad
n_{\mathrm{het,het}} = \sum_{s} \mathbb 1[a \text{ het} \wedge b \text{ het}], \quad
n_{\mathrm{opp}} = \sum_{s} \mathbb 1[\text{both hom} \wedge \text{different alleles}].
$$

The KING-robust kinship estimate is

$$
\hat\varphi_{ab} =
\operatorname{clamp}\!\left(
\frac{n_{\mathrm{het,het}} - 2\,n_{\mathrm{opp}}}
     {n^{a}_{\mathrm{het}} + n^{b}_{\mathrm{het}}},
\; -0.5,\; 1
\right),
\tag{25}
$$

defined when $\lvert \mathcal S_{ab} \rvert \ge 20$ and the denominator is positive, and
undefined (`null`) otherwise (Manichaikul et al., 2010). Shared heterozygotes count positively,
opposite homozygotes negatively with weight two, and the denominator is the pair's total
heterozygosity, so $\hat\varphi_{ab}$ estimates the kinship coefficient $\varphi$ - the probability
that one allele from each person is identical by descent - and is robust to population structure.
Alleles are unphased; each site is read as an unordered pair.

The estimate is banded, never diagnosed:

| $\hat\varphi_{ab}$ | Band |
|---|---|
| undefined | `unresolved` |
| $\ge 0.354$ | identical or duplicate |
| $\ge 0.177$ | first-degree |
| $\ge 0.0884$ | second-degree |
| $\ge 0.0442$ | third-degree |
| otherwise | unrelated |

The cut-offs sit at the geometric midpoints of the nominal kinship coefficients $0.5$ (duplicate
sample or MZ twin), $0.25$ (first-degree), $0.125$ (second-degree), $0.0625$ (third-degree) and
$0.03125$ (fourth-degree), rounded: $\sqrt{0.5 \cdot 0.25} \approx 0.354$, and likewise for the
rest. An uncomputable estimate is `unresolved`, never `unrelated`.

## 11. Exact inference

Write the factors of Eq. (2) as $\psi_f$ with scopes $\mathcal S_f \subseteq \mathcal V$. The
marginal likelihood is

$$
Z_M(\theta) = \sum_{\mathbf G} \prod_{f} \psi_f(\mathbf G_{\mathcal S_f}).
\tag{26}
$$

It is computed by variable elimination: choose a person $v$, pool every factor whose scope contains
$v$, multiply them, and sum over $\mathcal G_M(s_v)$, producing one new factor on the rest of the
union of their scopes:

$$
\psi_v\bigl(\mathbf G_{U(v)\setminus\{v\}}\bigr)
= \sum_{g \in \mathcal G_M(s_v)} \prod_{\psi \in \Phi_v} \psi\bigl(\mathbf G_{U(v)\setminus\{v\}}, g\bigr),
\tag{27}
$$

where $U(v)$ is the union of the scopes in the pool $\Phi_v$.

The order is chosen greedily to minimise the size of the next table (minimum degree), so the cost is
governed by the largest intermediate table, not by $\lvert \mathcal G \rvert^N$. When the factor
graph is a forest, one upward and one downward message pass yields every marginal at once
(Elston & Stewart, 1971; Lauritzen & Spiegelhalter, 1988). The same elimination is exact on a graph
with cycles; each person's marginal is then one query elimination.

The solver works in linear `f64` for speed. If the result is not finite or not above
$10^{-300}$, or an intermediate table lost entries, the same graph is re-eliminated in log space
with log-sum-exp. A per-factor memory cap (`MAX_FACTOR_ENTRIES`, 8,000,000 entries) refuses an
oversized table instead of allocating it; a mode that hits the cap is reported `TooComplex` with a
truncation reason rather than a verdict. `valid_assignments` is the number of genotype assignments
with non-zero weight, obtained by a second elimination over the 0/1 support of the factors; it is
exact below $2^{53}$.

Numerical agreement with an independent enumerator, closed forms and R's `pedprobr`
(Vigeland, 2021) is recorded in [external-validation.md](external-validation.md).

## 12. Modelling boundaries

The model is deliberately narrow. It assumes:

- **No genetic linkage or recombination.** The parameter vector $\theta$ contains no recombination
  fraction, and markers are conditionally independent observations of $G_i$ given the genotype
  (§7). There is no haplotype state, no phase, and no marker order. Calls are unphased: alleles of
  a genotype are unordered and only the disease-allele dosage is read.
- **No age-dependent penetrance.** $\pi$ and $\phi$ are constants (§6): no age of onset, no
  genotype-specific penetrance, no sex-specific penetrance.
- **No locus heterogeneity.** One biallelic locus per solve. The six models are alternative
  single-locus hypotheses scored separately; they are never mixed into one likelihood.
- **No imprinting or mosaicism.** There are no parent-of-origin effects and one genotype per
  person; somatic mosaicism is not represented.
- **No polygenic background or quantitative trait.** The phenotype is affected / unaffected /
  unrecorded; there is no quantitative trait.
- **Mutation is a per-transmission flip.** Each transmitted allele flips with probability $\mu$ in
  each child's factor, so siblings do not share one de novo event, and there is no mutation model
  beyond the symmetric flip of Eq. (9).
- **$F$ is the founders' own inbreeding.** Shared ancestry drawn in the pedigree is integrated by
  exact loop elimination, not by $F$ (§4).
- **Couples are a man and a woman.** A person of unknown sex may partner with anyone; a same-sex
  parent link is reported as a warning rather than reasoned about.

## References

- Elston, R. C., & Stewart, J. (1971). A general model for the genetic analysis of pedigree data.
  *Human Heredity*, 21(6), 523-542.
- Lauritzen, S. L., & Spiegelhalter, D. J. (1988). Local computations with probabilities on
  graphical structures and their application to expert systems. *Journal of the Royal Statistical
  Society: Series B (Methodological)*, 50(2), 157-194.
- Manichaikul, A., Mychaleckyj, J. C., Rich, S. S., Daly, K., Sale, M., & Chen, W.-M. (2010).
  Robust relationship inference in genome-wide association studies. *Bioinformatics*, 26(22),
  2867-2873.
- Kass, R. E., & Raftery, A. E. (1995). Bayes factors. *Journal of the American Statistical
  Association*, 90(430), 773-795.
- Vigeland, M. D. (2021). *Pedigree Analysis in R*. Academic Press (`pedsuite` / `pedprobr`).
- Bennett, R. L., French, K. S., Resta, R. G., & Doyle, D. L. (2008). Standardized human pedigree
  nomenclature: update and assessment of the recommendations of the National Society of Genetic
  Counselors. *Journal of Genetic Counseling*, 17(5), 424-433.
- Bennett, R. L., French, K. S., Resta, R. G., & Austin, J. (2022). Practice resource-focused
  revision: Standardized pedigree nomenclature update centered on sex and gender inclusivity: a
  practice resource of the National Society of Genetic Counselors. *Journal of Genetic Counseling*,
  31(6), 1238-1248.

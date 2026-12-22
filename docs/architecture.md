# Architecture

## Overview

GenPed is a client-only React application. A pedigree is a small directed acyclic graph of people
with optional mother/father links, a phenotype, and a solver configuration. The inference engine
turns that graph into six independent mode reports. The UI renders the graph as an SVG chart, the
verdict matrix, and the focused model's posterior and offspring risk.

```
Pedigree + config + target
           │
           ▼
   validatePedigree()            duplicate ids, dangling links, parent cycles
           │
           ▼
   buildFactorGraph()            founder/transmission factors + phenotype factors
           │
           ▼
   peel(mode, config)            tree message passing, or variable elimination on a loop
           │
           ├── z, marginals, couple joint
           ├── target posteriors (normalise over z)
           ├── couple child risk (integrate over joint parental genotypes)
           └── conflict attribution (relax one phenotype at a time)
           │
           ▼
      AnalysisReport ──────────► React state ──► chart, matrix, inspector
```

The solver has two implementations that share one contract:

| Implementation | Where | Role |
|---|---|---|
| TypeScript reference engine | `web/src/engine/genetics.ts` | The reference. Readable, and the fallback when the module cannot load. |
| Rust/Wasm solver | `solver-core/src/` | The engine the app actually runs. |

Both take the same `PedigreeInput` and return the same `AnalysisReport`, so the UI reads them
identically and no translation layer sits between them. `solver-core/tests/cross_check.rs` reads
the fixture file the TypeScript suite writes and asserts that the two agree on every verdict,
conflict list, likelihood, posterior and offspring risk, so a change to one cannot silently diverge
from the other.

## Solver design

The formal specification of this model - the likelihood factorization, genotype spaces, founder
priors, transmission, phenotype and marker likelihoods, model posterior and the explicit modelling
boundaries - is in [math.md](math.md). This section describes how it is implemented.

### Genotype spaces

| Mode | Male | Female | At risk |
|------|------|--------|---------|
| Autosomal dominant | `AA`, `Aa`, `aa` | same | any genotype containing `a` |
| Autosomal recessive | `AA`, `Aa`, `aa` | same | `aa` |
| X-linked dominant | `AY`, `aY` | `AA`, `Aa`, `aa` | male `aY`; female contains `a` |
| X-linked recessive | `AY`, `aY` | `AA`, `Aa`, `aa` | male `aY`; female `aa` |
| Y-linked | `AY`, `aY` | `--` | male `aY` |
| Mitochondrial | `A`, `a` | `A`, `a` | `a` |

### Peeling

The solver no longer walks every complete assignment. It builds a factor graph:

1. One **base factor** per person — a founder Hardy–Weinberg prior, or the
   mode's transmission `P(child | parents)`, with de novo mutation applied to
   the transmitted allele. A missing parent is integrated out as the population
   prior, as before.
2. One **phenotype factor** per person — penetrance for at-risk genotypes,
   phenocopy otherwise, the unaffected complement, and the obligate-carrier
   rule. An unrecorded phenotype contributes exactly one.
3. One **equality factor** per monozygotic twin pair, over the two people's
   genotypes: 1 when the genotype labels agree, 0 otherwise. The pair also
   drops the base factor of one deterministic member: an unknown-sex member
   when the co-twin's sex is known, otherwise the larger person index. The
   equality fixes that member's genotype, and the skip is based on sex rather
   than pair order so a sex-linked model never makes the pair impossible; both
   phenotype and marker factors stay on both twins. Dizygotic twins add
   nothing, so they are ordinary siblings.

Genotype *states* are small integer indices in `Uint8Array`; probability tables
are `Float64Array`. The scalar `z` is computed by bucket elimination with a
min-size variable order (the same elimination is exact on trees and loops). To
get every marginal and the couple joint without one elimination per person, the
same order is replayed symbolically to build a **clique tree** (junction tree):

1. One clique per elimination step, carrying the union of the factors that
   merge when its variable is removed, and connected to the clique that
   eliminates the earliest variable of its separator (the running-intersection
   property holds by construction).
2. Each factor is assigned to one clique containing its scope and multiplied
   into that clique's potential.
3. One upward (collect) and one downward (distribute) message pass over the
   clique tree produces every person's marginal and the couple joint at once.

A factor forest is just the case where the cliques are tiny; a couple with two
or more children closes a sibling 4-cycle in the raw factor graph, which only
makes its cliques slightly larger instead of forcing per-person elimination.
Consanguinity loops are exact too: the same elimination order supplies the
clique tree. `validAssignments` is still preserved by running a second
elimination over the 0/1 support of the factors, so it counts non-zero-weight
assignments without visiting them.

The reference engine (`web/src/engine/peeling.ts`) and the Rust core
(`solver-core/src/peeling/`) implement the same clique-tree path and are
cross-checked on every fixture.

### Verdicts

Each mode is evaluated twice:

- **Current assumptions** — the user's penetrance, phenocopy, de novo rate, allele frequency, and
  optional founder inbreeding coefficient.
- **Strict Mendelian** — penetrance 1, phenocopy 0, de novo 0, with the same allele frequency.

| Strict feasible | Current feasible | Status |
|-----------------|------------------|--------|
| yes | yes | `Compatible` |
| no | yes | `PossibleWithIncompletePenetranceOrDeNovo` (shown as *Conditional*) |
| no | no | `RuledOut` |

`RuledOut` means no genotype assignment can explain the phenotypes even with the current
assumptions. `Conditional` means the model only works if incomplete penetrance, phenocopy, or de
novo mutation is allowed.

### Conflict attribution

For a mode that fails strict Mendelian screening, the engine repeats the strict solve once per
person with that person's phenotype ignored. If the relaxed graph becomes feasible, that person is a
member of at least one minimal conflicting set. The list is used for the conflict ring on the chart,
the clickable conflict chips, and the mode explanation. The explanation also tries to name the
specific rule violation (for example an affected daughter with an unaffected father under X-linked
recessive inheritance).

### Offspring risk

For a selected person with a partner, peeling returns the joint distribution over both parental
genotypes. For each joint assignment, the engine transmits alleles to a hypothetical son and
daughter, applies penetrance/phenocopy, and sums the probability of an affected child. The result is
an expected risk integrated over all parental genotype uncertainty.

### Couple compatibility

A couple needs a man and a woman to reproduce, so the app refuses to link two men or two women.
The rule is enforced in four places, so it cannot be sidestepped:

- the *Link people* action on the chart and the *Link* button in the inspector;
- a sex change, which is refused while the person holds a conflicting partner link, and while
  they hold a parent role that fixes their sex (a mother is a woman, a father is a man);
- the partner dropdown, which does not offer a person who could not be a partner;
- import, which rejects a pedigree with same-sex parents or a same-sex partner link.

A person whose sex is *unknown* may be anybody, so they may partner with anyone. Where a
pedigree with same-sex parents reaches the engine anyway — an old file, a hand-edited file — the
solver reports it as a warning rather than reasoning about a couple that could not exist. Both
engines write the same warning sentence.

## UI architecture

- **Tabs.** `App.tsx` owns a list of open charts. A tab is a view of a chart, so several can be
  open at once and the user can move between them without losing anything. The open tabs live in
  `utils/tabs.ts` and are kept in this browser, so a reload brings them back. Undo and redo are
  per tab, since each chart has its own history.
- **What counts as an edit.** A tab is dirty when its people, partner links, solver settings or
  node positions differ from its baseline. Selecting someone or switching the focused model is
  *not* an edit, so comparing models never marks a chart as unsaved. Loading a preset becomes the
  new baseline, so skimming the teaching cases never raises a prompt.
- **The library.** `utils/families.ts` holds the charts the user has explicitly saved. A preset is
  a template, not a saved chart, so opening one never writes to the library. Pinned charts sit in
  their own group at the top of the rail.
- **State.** `App.tsx` owns the joint history of people and explicit couple links (past/present/future),
  solver config, focused mode, selection, and drag overrides. Undo/redo covers person edits, partner
  links, generation changes, and solver config together (slider pulls coalesce per control).
- **Family store.** `utils/families.ts` manages a localStorage-backed library of named families
  (`genped.families.v1`). Each family stores persons, explicit couples, solver config, focused mode,
  selection, and drag overrides. The autosave timer (280 ms) persists the open tabs
  (`utils/tabs.ts`, full chart state), not the library; the library is written only
  on an explicit save. `pagehide` and a hidden `visibilitychange` flush immediately. Closing or
  replacing a chart with unsaved edits guards with a “Save your changes?” dialog (Save / Discard /
  Cancel); a failed automatic write is recorded (`utils/persist.ts`) and surfaced, not silent.
- **Layout.** `layout.ts` computes generations from parent links, explicit rows, and roman-numeral
  labels, then places couples and siblings with a deterministic spacing pass. Users can drag nodes;
  overrides are cleared by *Auto layout* or by loading a preset.
- **Chart.** `PedigreeCanvas.tsx` is a hand-authored SVG with clinical symbols, relationship lines,
  consanguinity double lines, carrier dots, deceased slashes, a proband arrow, conflict rings, and
  compact MZ/DZ badges on twin nodes (the key explains the badge; the sibling descent lines are
  unchanged). Shapes use inline attributes so SVG export is self-contained. Zoom mode: click the magnifier
  button below the chart, then click anywhere on the pedigree to zoom in on that point. Inline
  controls show zoom level, zoom in/out, and reset.
- **Inspector.** `Inspector.tsx` renders the mode matrix, focused explanation, genotype bars, carrier
  risk, offspring table, sliders, and the selected-person editor.
- **Exports.** `utils/export.ts` serialises the chart, rasterises PNG through a canvas, writes the
  schema-v1 JSON including explicit partner pairs, and writes a PED table. Import validates schema
  version, ids, parent references, parent cycles, partner pairs, sex values, and ranges before
  replacing the current case. Printing uses a dedicated `PrintReport` section visible only on paper:
  title/date/version, the clean unzoomed SVG captured just before printing, a six-model
  verdict/posterior/Bayes-factor table, selected-person and offspring risk tables, and the generated
  methods paragraph.

## Accessibility and safety

- SVG nodes are focusable, labelled, and operable with Enter/Space plus arrow-key nudging.
- Live regions announce imports, errors, and solver changes; focus rings are never removed.
- Colours are paired with text labels and shapes, never used as the sole signal.
- `prefers-reduced-motion`, `prefers-contrast`-friendly borders, print styles, and responsive layouts
  are included.
- The app has no network calls with pedigree or genomic data after assets load, and nothing
  leaves the browser: open tabs and saved charts live in localStorage (`utils/tabs.ts`,
  `utils/families.ts`), genomic calls and markers in IndexedDB (`genomics/store.ts`), and a
  record reaches disk only through an export the user asks for.

## Product and design principles

These are the lasting product and visual decisions; they replace the earlier
internal `PRODUCT.md` and `DESIGN.md` notes.

- **Local-first, no backend.** No network calls after assets load; no account, key, or remote
  service is needed at runtime. Solver, storage, exports, and fonts are local (self-hosted Public
  Sans and JetBrains Mono subsets). There is deliberately no analytics or CDN dependency.
- **Epistemic honesty.** Observed and inferred states are never merged: unrecorded phenotypes stay
  dashed/open, an empty chart reports "Not screened" and `—`, genomic cell statuses are named
  (`Call`, `Low quality`, `No call`, `Not tested`, `Missing`), pedigree-implied and genotype-implied
  kinship are shown side by side, and declared markers are described as independent observations of
  one allele count, not a haplotype or phase-aware reading.
- **Education, not diagnosis.** The footer carries the standing disclaimer, Bayes-factor wording
  stays descriptive ("strongly less likely"), and the interface never implies a clinical
  determination. The voice is precise, plain, and honest about limits.
- **Desktop-first workbench.** The primary layout is a fixed three-column desktop shell: saved-chart
  rail (`--rail-w`, 240px), chart workspace, and a 340px Inspector rail under a top bar. Breakpoints
  at 1320/1120/840/460 keep narrower windows usable, but desktop is the portfolio target. Every
  operation is keyboard operable (focusable SVG nodes with arrow-key nudging, `Ctrl+K` command
  palette, visible focus rings, ARIA live regions for imports/errors/solver changes), with
  `prefers-reduced-motion` and forced-colours support.
- **Design system.** One `light-dark()` token block drives both themes and print forces the light
  side: one botanical-green accent, three text roles (`--ink`, `--ink-soft`, `--muted`), three
  hairline grades, a 4px spacing scale, 4/8/12px radii, and a six-step type ramp. Shapes carry
  meaning before colour (square/circle/diamond for sex; filled/hollow/dashed/dot for phenotype;
  dashed border for `TooComplex`), so the interface survives greyscale and forced-colours mode.
  Surfaces are flat at rest; shadows belong only to floating menus, dialogs, and pressed states.
- **Print is a layout.** The print stylesheet hides the interactive shell and shows the dedicated
  report: light tokens forced, chart title/date/version, clean unzoomed pedigree SVG, six-model
  verdict/posterior/Bayes-factor table, selected-person and offspring risk tables, and the generated
  methods paragraph. Rows avoid page breaks and table heads repeat.

## Wasm boundary

The Rust crate mirrors the TS modules:

```
solver-core/src/
├── model.rs       serde types, same JSON field names
├── validate.rs    graph validation
├── modes.rs       genotype spaces, priors, transmission, phenotype weights
├── peeling.rs     factor graph, tree message passing, variable elimination
├── inference.rs   posteriors, conflict attribution, offspring risk
├── presets.rs     the nine authored cases
└── lib.rs         evaluate_pedigree(payload) -> Result<String, JsValue>
```

The boundary keeps `schema_version` on every payload, clamps out-of-range config values, and
returns an error string rather than panicking on a malformed payload. The `.wasm` ships as a
separate hashed asset built by `web/scripts/build-wasm.mjs`.

`web/src/wasm/engine.ts` wraps the module and exposes four entry points. `evaluatePedigree(input)`
is the synchronous path on the main thread. `evaluatePedigreeAsync(input)` returns the same report
shape plus the backend that answered: below `WORKER_THRESHOLD` (30 people, in
`web/src/wasm/engine.ts`) it is the synchronous path wrapped in a promise, and at or above that
threshold the solve runs in `engine/solver.worker.ts`, which loads its own Wasm instance and
falls back to the TypeScript
reference engine the same way. `evaluatePedigreeLean(input, onUpdate)` is the live-summary path
for slider drags: it needs no threshold of its own in the wrapper — the worker coalesces a burst
to at most one solve per frame and only the newest reply reaches the caller — and `App.tsx` only
asks for it when a config-only change lands on a pedigree of `WORKER_THRESHOLD` or more with a
`Worker` available (`leanEligible` in `App.tsx`); without a worker the summary is
projected locally from the full report. `loadSolver()` loads the module at most once and resolves
to the backend in use; `solverBackend()` reads the backend that produced the reports on screen.
Two guards make the boundary safe:

- If the module cannot be loaded, the reference engine answers and the app shows a banner.
- If the module returns a report in an unexpected shape, it is retired for the session and the
  reference engine takes over. A mismatched build can degrade the speed, never the result.

The input wire format is snake_case (`schema_version`, `mother_id`, `allele_freq_q`), matching
`schema/solver-input.json` (the file format the user imports/exports is `schema/pedigree.json`).
The output report is camelCase (`schemaVersion`, `logLikelihood`,
`modelPosterior`), matching the TypeScript types the UI reads. `solver-core/tests/wire_format.rs`
pins both spellings.

## Complexity & Numerical Stability

Peeling cost is driven by the size of the largest intermediate factor, not by
`g^n`: the old 400,000-assignment cap is gone and large posteriors are no
longer partial. A sibling family with no shared ancestry peels in roughly
linear work in the number of people because its clique tree stays narrow
(measured at 5.5 ms for a 10-person tree solve in the TypeScript engine and
350.4 ms for 94, with the Wasm path faster still); a consanguinity loop raises
the induced width and is the case to watch. This section makes the bounds
precise, then the numerical limits.

Write `N` for the number of people and `|G|` for the genotype states one person
can take under one mode: 3 autosomal, up to 5 for an unknown-sex person in an
X-linked mode (3 female + 2 male), 2 mitochondrial. `|G|` is a small constant
independent of `N`; no bound here is `|G|^N`.

### Factor graph

A base factor spans a person and their parents (at most 3 variables), a
phenotype factor spans one, an MZ equality factor spans two. Building the graph
costs `O(N·|G|³)` time and, worst case, `O(N·|G|³)` stored entries, since each
person's base table can hold `|G|³`.

### Bucket elimination and the clique tree

Both trees and consanguinity loops use the same bucket elimination: repeatedly
pick the variable whose elimination creates the smallest table (minimum
degree), multiply every factor containing it, and sum it out. Eliminating `v`
leaves one table over the union `U(v)` of its factors' scopes, costing
`O(|G|^{|U(v)|})` time and space. With `w = max_v (|U(v)| − 1)`, the induced
width of the order the heuristic produced:

- likelihood elimination: `O(N·|G|^{w+1})` time and `O(N·|G|^{w+1})` worst-case
  space;
- exact support count: one more elimination at the same bound, skipped by the
  lean solve;
- marginals and the couple joint: replaying the order as a clique tree and
  running one collect and one distribute pass costs the same `O(N·|G|^{w+1})`
  bound, instead of one full elimination per accumulated person.

That is an upper bound for the order chosen, not a property of the pedigree:
minimum degree is a heuristic and the graph's treewidth is at most `w`. The
order search keeps variable-to-factor adjacency lists, so scoring a candidate's
union costs its degree rather than a rescan of the whole pool; discovering the
candidates still scans the live pool once per step, `O(N²)` overhead across a
solve (with `O(N)` live factors). That term is separate from and usually small
beside the table arithmetic when `|G|^{w+1}` is large.

Person count and graph shape both matter: the 31-person chain-shaped loop still
beats the 46-person branching tree on a full report (Wasm in-page `40.1 ms` vs
`76.4 ms`; TypeScript `203.6 ms` vs `704.5 ms`, [benchmarks](benchmarks.md))
because the loop's frontier and clique width stay small, while the branching
tree has wider local cliques and its full report also runs conflict attribution.
The cost tracks the induced width and the number of re-solves, not `N` alone.

### Numerical stability

Peeling accumulates weights in linear `f64` for speed. `UNDERFLOW_FLOOR =
1e-300` in `engine/peeling.ts` and the `peeling` module of `solver-core/src`
decides when that is no longer trustworthy: unless the result is finite and
strictly above the floor, and no intermediate table lost entries, the same
factor graph is re-eliminated in log space with log-sum-exp. The comparison is strict, so `z =
1e-300` exactly falls back while a small but comfortably representable `z` does
not. The floor is conservative on purpose, and a separate per-table flag
catches a product that underflowed while the final `z` still looks ordinary.
An extreme pedigree - 1100 declared markers at error rate 0.5, or a large
family in which everyone must carry a very rare allele - keeps a finite
likelihood instead of reading as ruled out. The fallback is exact for the
accumulated posteriors and the couple joint; it skips the tree message-passing
sweep (one log elimination per accumulated person is used instead), so it is
slower, but it only runs on pedigrees that would otherwise have underflowed.
Asymptotically it is the same elimination bound with one extra pass, and
log-sum-exp sweeps the eliminated variable twice per output entry.

The 8,000,000-entry factor threshold is a memory cap, not a reporting flag: the
size of the next table is computed first, and a table above the cap is refused
instead of being allocated (`MAX_FACTOR_ENTRIES` in `engine/peeling.ts` and the
`peeling` module of `solver-core/src`). It bounds `|G|^{w+1}` in practice, so a
pedigree whose order needs a wider table is refused rather than run. Factor
sizes are computed with saturating arithmetic, so on wasm32 an overflowing
product fails loudly instead of wrapping to a short table that would be read
out of bounds.

A refusal has two shapes, by backend — a deliberate, documented divergence. In
the TypeScript engine a refusal of a *selection-only* peel (the target/couple
sections computed after a chart's base solve) keeps the cached base verdict and
nulls only those sections, marked `truncated` with a `truncationReason`
(`refusedSelection` in `engine/genetics.ts`); the Rust wire protocol has no
selection-only entry point, so its fused solve reports the whole mode
`TooComplex`. The Inspector surfaces `truncated` in both cases.

`validAssignments` is exact only below 2^53: both engines count through an
IEEE double (the Rust port stores the rounded value in a `u64`). Both
explanations print `> 9e15` at and above 2^53 instead of a number the two would
report differently, and the reproducibility bundle omits the field there.

### Conflict attribution budget

For a mode that fails strict screening, the search re-solves with one person's
phenotype ignored, then with pairs when `N <= MAX_PAIR_SEARCH_SIZE` (14), each
relaxation a likelihood-only peel. `MAX_RELAXATIONS = 240` solves per failed
model caps it (`engine/genetics.ts`), so attribution adds at most
`O(240·N·|G|^{w+1})` time per failed model on top of the base solve; when the
cap or the size limit stops it early, the explanation says the attribution is
approximate.

### Where the solve runs

Pedigrees of 30 or more people are solved in `engine/solver.worker.ts` and the report
is applied through `requestAnimationFrame`, so the chart stays responsive. The
worker returns the same report shape as the synchronous path. The leaner
message for live sliders calls a dedicated lean entry point: a config-only
change on a pedigree of `WORKER_THRESHOLD` or more asks for
`evaluatePedigreeLean` (`leanEligible` in `App.tsx`); the worker calls Wasm's
`evaluate_pedigree_lean` (or `analyzePedigreeLean` in the reference engine)
instead of solving the full report, returns each mode's status, log likelihood
and focused person's carrier risk only, and coalesces a burst to at most one
solve per frame with only the newest reply painting. The full report catches
up once the drag settles (the settle timer in `App.tsx`).

The lean solve skips conflict attribution, the support count (a separate
`skipCounts` option in both peeling engines), leave-one-out evidence and the
couple joint, while still computing the strict likelihood needed for an exact
verdict. It is tested against the full report's summary on every teaching
preset in both engines.

## Modelling decisions

### Inbreeding: displayed for the drawn pedigree, optional for founders

`engine/consanguinity.ts` computes each person's inbreeding coefficient `F` and
an extra recessive risk from the drawn pedigree, and the chart shows both. That
`F` is **not** passed into the solver as a parameter.

That does not mean shared ancestry is ignored. When the common ancestor is in
the pedigree, the mating closes a loop, and the solver's exact variable
elimination already integrates over the identity-by-descent paths: the child of
two full siblings gets `P(aa) = q² + Fq(1−q)` with `F = 1/4` from the
transmission factors alone (checked numerically at `q = 0.1`: 0.0325 versus
0.01 for unrelated parents). Adding an explicit `F` term on top of the drawn
pedigree would double-count that.

What is now supported is a different number: `SolverConfig.founder_inbreeding`,
the inbreeding coefficient of the *founders themselves* (people with no
recorded parents), off by default. A founder has no parents in the graph, so no
loop can carry the population's inbreeding for them. When it is enabled the
diploid founder prior becomes

```
P(AA) = p² + pqF    P(Aa) = 2pq(1−F)    P(aa) = q² + pqF      (p = 1 − q)
```

which is Hardy–Weinberg at `F = 0` and sums to one for every `F` in `[0, 1]`.
The formula lives in `founderPrior` (`engine/genetics.ts`) and `founder_prior`
(`solver-core/src/modes.rs`), with the same branches in both:

- autosomal founders (AD and AR share the prior) and X-linked female founders
  use the diploid formula;
- X-linked male founders are hemizygous and keep `p`/`q`;
- Y-linked and mitochondrial founders have a single copy and are unchanged;
- a sex-linked founder of unknown sex gets `F` on the female genotypes only,
  and the mixture still sums to two before the existing half prior.

`F` applies only to founders. The strict Mendelian solve keeps it, because it
is a population assumption like `q`, not a penetrance relaxation.

Decision: the drawn pedigree's `F` stays a displayed risk figure, and founder
`F` is an explicit opt-in prior (the UI checkbox defaults the number to
0.0625, the child of first cousins, as a teaching value). Consequence: when the
shared ancestor is not drawn, or the population is inbred, the user can now
model that; when the ancestor is drawn, enabling founder `F` adds a separate
assumption instead of re-counting the loop.

### Twins: MZ shares one genotype, DZ is an ordinary sibling

A person may record `twin_id` (the co-twin) and `twin_zygosity` (`MZ` or `DZ`). The link is
symmetric and both engines validate it the same way (`twinLinks` in `engine/genetics.ts`,
`twin_links` in `solver-core/src/validate.rs`): a one-sided link, a dangling co-twin, a person
claimed by several twins, or a twin pair that is also a couple is warned about and not modelled.
Different recorded parents are warned about; an MZ pair is then refused too (one zygote cannot
have two parentages, and keeping the equality while dropping one transmission would silently lose
parents), while a DZ pair stays an ordinary sibling pair with both parentages. Opposite sexes keep
the pair but read MZ as DZ, because one zygote has one sex and a sex-linked model must not be made
impossible by a typo. Sex is read the way the solver reads it - fixed by a parental role when it is
not declared - and both the warnings and the modelled pair use that one reading, so a twin who is
recorded as a mother cannot stay MZ with a male co-twin. A pair that disagrees about zygosity is also read as DZ.

In the factor graph, an MZ pair drops one member's base factor and adds one equality factor over
the pair, whose table is 1 exactly when the two genotype *labels* match. The label comparison is
what lets an unknown-sex twin (a larger mixed space) equal a known-sex co-twin. The pair is stored
in index order, but the skip is chosen from the sexes, never from that order: the unknown-sex
member is skipped when exactly one sex is known (the shared zygote's sex is fixed by the co-twin,
and keeping the half prior would make the answer depend on person order). With both sexes unknown
(or both known) the larger index is skipped deterministically.
Both twins keep their phenotype and marker factors, so discordant phenotypes are real evidence about
one shared genotype rather than two independent draws; `validAssignments` counts each shared
configuration once because the equality factor is part of the support. DZ pairs add no factor: they
are ordinary siblings.

The chart draws a compact MZ/DZ badge on each twin's node and lists it in the pedigree key; it does
not redraw the sibling descent tree. Layout pulls a twin's unit next to its co-twin's after the usual
ordering. PED export cannot carry twins, so the JSON pedigree is the round-tripping format.



Each declared marker is read as one independent observation of the same latent
allele count, so the per-marker likelihoods multiply
(`evidenceLikelihood` in `engine/evidence.ts`). This is not a haplotype model
and not phase-aware: markers in linkage disequilibrium sharpen one genotype
instead of adding a second kind of evidence.

A haplotype model would need the marker order and genetic distances, a
recombination fraction between each pair, population haplotype frequencies (or
phased reference data), a joint haplotype state per person instead of one
genotype state, and a transmission model that passes whole haplotypes through
the pedigree (an HMM or Lander–Green-style factor, not a product of
single-locus factors).

The assumption is stated on screen because it is easy to read a multiplied
likelihood as independent evidence: the Inheritance help says "not a haplotype
and not a phase-aware reading", and the reproducibility methods text repeats
that markers in linkage disequilibrium sharpen one genotype rather than adding
a second kind of evidence.

A hidden phase-based allele-burden summary also exists in
`web/src/genomics/haplotypeEvidence.ts`. It is not exposed in the wizard (a
compile-time flag in `web/src/components/advancedFlags.ts` keeps it off):
`canonicalGenotype` sorts a call's alleles at import, so the store cannot
orient the two haplotypes across markers, and a group of heterozygous markers
would be read as if every disease allele sat on one haplotype. The engine stays
for existing saved `DeclaredMarker.haplotype` declarations, which remain valid
and still solve.

## Genomic datasets

### Reusable datasets

A genomic dataset used to belong to one chart workbench. It now belongs to a
library: `DatasetRecord` is keyed by its own id, its calls are stored once with
the sample label from the source file, and the sample→person mapping belongs to
the chart in `DatasetAttachment`.

What the store API makes possible now (`genomics/store.ts`): `listDatasets()`
and `getDataset(id)` read the library; `attachDataset(id, mapping)` materialises
a chart's rows from the library copy with that chart's mapping;
`detachDataset()` removes them again; `attachmentsFor(id)` names the charts
holding one dataset. `load`, `replace`, `clear`, `adoptLegacy`, `runQuery` and
`markersByIds` keep their old contracts, and a pre-library scoped record is
migrated lazily on first read.

The library has an explicit lifecycle. `deleteDataset(id, {detach})` refuses
while any chart holds the dataset, returning the chart scopes; with
`detach: true` it removes each holding chart's rows and attachment first, then
the dataset record and its master calls/markers. `gcDetached({olderThanMs, liveScopes})`
deletes only records no chart has attached, honouring an age window, and is
never called on its own. Passing the live workbench list lets it collect a
dataset that only an orphaned attachment still pins (its chart was closed or
deleted long ago) and remove that dangling attachment with it. The list is what
this window has rendered, but the action re-reads the cross-window leases at
click time, so a chart open in another window is protected even before it is
saved. `clear()` keeps its older chart-scoped meaning:
detach this chart, and drop the library copy only when nobody else shares it.
`storageEstimate()` reports the browser's usage/quota and whether this origin
may keep its data persistently; the library header shows it and offers
"Keep this data", which asks the browser once. `DatasetRecord.storedBytes`
records the master rows' JSON size at import, measured row by row; records
written before it existed say "size not recorded" rather than showing an
estimate.

### Workbench ownership and release

A genomic workbench belongs to a chart and travels with the open tab and with
the saved family (`utils/workbench.ts`). Closing a tab, loading a preset or
deleting a saved chart releases the workbench only when no tab or family holds
it. Two details make that safe:

- The save prompt's pending action runs before React has rendered the family it
  just saved, so it receives that family explicitly; without it the old holder
  list said "unused" and detached the workbench the new library entry still
  referenced (losing its sample mapping).
- Windows share localStorage but not memory, so each window renews a lease for
  the workbenches it holds under its own key
  (`genped.workbench.lease.v1.<window-owner>`). The TTL is 10 minutes and a
  window renews every 60 seconds: a hidden tab's throttled timers must not lose
  its claim between renewals, while a crashed window's lease still expires. A
  release is skipped while another window's lease is live, and is retried after
  the TTL so a later close still detaches the workbench. Renewal prunes keys of
  dead windows and removes the old single-record `genped.workbench.leases.v1`
  key once. The race that remains is at the edges: a window that has opened a
  chart but not yet written its lease can still be detached under, which is the
  documented cross-window caveat.

The family library is merged, not overwritten. Every window merges its
families with the stored ones by family id and `updatedAt`,
so a stale window cannot erase another window's save or rename, and deletions
carry tombstones (`deleted`) so a stale array cannot resurrect a deleted chart.
A `storage` event pulls other windows' changes into this one; the merge is
last-writer-wins per family, not a CRDT.

IndexedDB is at v5. The upgrade adds an index on `attachment.datasetId`, so
"which charts hold this dataset?" is a key range instead of a scan, and keeps
every existing row.

What remains: content hashing (ids are generated, so importing the same file
twice creates two records) and the storage cost of materialising a chart's
rows from the library copy.


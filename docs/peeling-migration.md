# Diagnosis: how GenPed computes inheritance today, and why we are replacing it

This note records how the running webpage actually works, where the enumeration
lives, and the contract the new peeling engine must satisfy. It is the
diagnosis that precedes the migration described at the bottom.

> **Status: superseded — worker + lean path landed (see §5).** The diagnosis in
> §§1–3 is kept as written at the time: it describes the synchronous,
> enumeration-based engine and the state before the migration. Peeling replaced
> the enumeration, pedigrees of 50+ people now solve in a worker, and the lean
> live-summary message exists (§5). §4 remains the target design the landed
> engine was built against.

## 1. The page in one pass

```
user edits a chart
        │
        ▼
App.tsx (single React shell)
  · tabs / library / history / presets live in App state
  · people + explicit couples + solver config = the active tab
        │  useEffect on [persons, config, couples]
        ▼
evaluatePedigree(input)              web/src/wasm/engine.ts
  · if the Wasm module loaded → solver_core.evaluate_pedigree(JSON)
  · otherwise                  → analyzePedigree(input) in genetics.ts
        │
        ▼
AnalysisReport (types/genetics.ts)
  · modes[6] = { status, strictFeasible, currentFeasible, conflicts,
                 explanation, validAssignments, truncated, logLikelihood,
                 individuals[], target?, couple? }
  · warnings[]
  · modelPosterior[]
  · targetModelPosterior[]
        │
        ├── Inspector.tsx   matrix, genotype bars, carrier risk, offspring risk
        └── PedigreeCanvas  conflict rings, genotype chips, carrier dots
```

The solver is called **synchronously on the main thread** after a
`setTimeout(0)` that only exists to let the loading text paint. Everything the
report contains is recomputed from scratch; there is no worker and no cache
between evaluations except a JSON-string hash of the active tab.

### What triggers a solve

`App.tsx` hashes `{ persons, couples, config }`. Selecting a person or changing
the focused model does **not** rerun the solver. Any edit of a person,
relationship, or slider does. Everything else — layout, dragging, tab
persistence — is independent of inference.

### What the report is used for

- **Verdict matrix** — one of six models: autosomal dominant, autosomal
  recessive, X-linked dominant, X-linked recessive, Y-linked, mitochondrial.
- **Strict vs current** — each model is solved twice: once with the user's
  penetrance/phenocopy/de-novo values, once with `penetrance=1`,
  `phenocopy=0`, `de novo=0`. `Compatible`, `Conditional`, `RuledOut` follow
  from those two feasibilities.
- **Conflicts** — for a strict failure, re-solve with one phenotype (then a
  pair) ignored until the graph becomes feasible. The named people get a ring.
- **Posteriors for every person** — each person's marginal genotype
  distribution under the current config.
- **Target screen** — the selected person's genotype, carrier risk, and a
  leave-one-out model evidence score.
- **Offspring risk** — for the selected person and a partner, the joint
  distribution over both parental genotypes is collapsed into affected/carrier
  risk for a hypothetical son and daughter.

## 2. Where the enumeration is

Both engines are exhaustive backtracking searches. They are the same algorithm
in two languages:

| Layer | TypeScript | Rust |
|---|---|---|
| state spaces / priors / transmission | `web/src/engine/genetics.ts` (`genotypesFor`, `founderPrior`, `transmission`) | `solver-core/src/modes.rs` |
| backtracking enumeration | `enumerate()` + `weightForPerson()` | `Enumerator::walk()` |
| posteriors / conflict search / offspring risk | `analyzePedigree()` | `analyze_pedigree()` |
| Wasm boundary | `web/src/wasm/engine.ts` | `solver-core/src/lib.rs` |

The search in `genetics.ts` is:

1. `topologicalOrder()` gives parent-before-child order (or `null` on a cycle).
2. `walk(index, weight)` chooses each person's genotype from
   `genotypesFor(mode, sex)`.
3. `weightForPerson()` multiplies a founder Hardy–Weinberg prior or a
   mode-specific transmission probability, applies the unknown-sex half prior,
   then applies obligate-carrier and phenotype weights.
4. At a full assignment, adds the weight to `z` and to the requested marginals
   / joint distribution.
5. Stops after `MAX_ASSIGNMENTS = 100_000` complete assignments (TS; Rust uses
   400_000).

The cost is `O(g^n)` in the number of people `n`, where `g` is 2–5 (unknown sex
has the union of both spaces). Phenotypes and zero transmissions prune heavily,
but the cap is still reached on ordinary pedigrees well before 50 people.

### Consequences of the current design

- Every mode is enumerated several times: current, strict, connectivity-only,
  target leave-one-out, and up to 240 relaxed enumerations for conflicts.
- The full marginal matrix is materialised even when the UI only needs the
  focused person's carrier risk.
- Beyond ~15 people the main thread can stall; the 400k cap turns that into
  silently partial posteriors (`truncated`).
- `validAssignments` is an artefact of the search, not a property of the model,
  but it is printed in the explanation text and pinned by the Rust/TS fixtures.

## 3. Contract the replacement must keep

The UI and the Rust cross-check read the same report. A new engine must still
produce, for each mode:

- `z` (the marginal likelihood) and `logLikelihood = ln z`;
- marginal genotype weight per person, and the two-person joint for a couple;
- strict/current feasibility for the verdict;
- conflict sets (feasibility after ignoring one/two phenotypes);
- `validAssignments` (currently a count of non-zero-weight complete
  assignments) and `truncated`.

The fixtures in `solver-core/tests/fixtures.json` are written by the TypeScript
suite and compared exactly (1e-9) by the Rust suite, so the two implementations
must keep agreeing on values, not only verdicts.

## 4. Target design

### a. State representation

Store genotype **state indices** in `Uint8Array`, not strings and not a full
matrix of assignments:

| Model | Male | Female | Unknown |
|---|---|---|---|
| Autosomal | 0=AA, 1=Aa, 2=aa | same | same |
| X-linked | 0=X^A Y, 1=X^a Y | 0=X^A X^A, 1=X^A X^a, 2=X^a X^a | male ∪ female (5 states) |
| Mitochondrial | 0=wt, 1=mut | same | same |
| Y-linked (kept) | 0=Y^A, 1=Y^a | 0=— | female ∪ male |

A person's state space is a `Uint8Array` of indices into a small genotype
table. Probability tables are `Float64Array`; the two are kept separate because
probabilities are not bits.

### b. Transmission `P(child | parents)`

Transmission becomes a small factor table indexed by child state and the
present parents' states. The existing rules are already the ones we want:

- autosomal: one allele from each parent (0, ½, 1);
- X-linked son: mother's X only, father ignored;
- X-linked daughter: mother's X × father's X;
- mitochondrial: mother only, father ignored;
- missing parent: population prior (as today).

De-novo mutation is applied to the transmitted allele exactly as today, so the
fixtures stay comparable.

### c. Peeling (Elston–Stewart)

Build a factor graph:

- one base factor per person: founder prior, or transmission given parents;
- one phenotype factor per person: `L(g) = penetrance / phenocopy / 1 / 0`,
  including the obligate-carrier rule;
- multiply and sum out people in a good elimination order.

The upward message for a nuclear family is

```
L_parent(g) = ∏_kids Σ_gk P(kid | g) · L_kid(gk)
```

and is memoised per `(mode, mom_id, dad_id, parents' states)`. A downward pass
(or, for the first cut, one elimination per query) gives each person's marginal
and the couple joint. This is exact — no Monte Carlo, no assignment cap.

The pedigree may contain consanguinity loops (the project has a first-cousin
preset and supports arbitrary linking). Plain tree peeling is only valid on a
tree, so the implementation has two exact paths:

- **tree / forest** — two-pass message passing (the classic peeling);
- **loops** — bucket elimination (variable elimination) over the same factors.
  This is the general form of peeling and is exact for the cyclic case.

`validAssignments` is preserved without enumeration by running the same
elimination over the 0/1 support of the factors and summing the final scalar.

### d. 50+ people

- Keep state indices in `Uint8Array` and probability tables in `Float64Array`.
- Move the solve into a worker (`SharedArrayBuffer` where cross-origin
  isolation is available) and send back only the fields the UI currently reads.
- Coalesce worker → main messages with `requestAnimationFrame` and at most
  ~10 updates per second.
- For the live-inspection path, return only likelihood + carrier risk; the full
  per-person matrix is built on demand for the focused screen.

## 5. What landed in this change

- `web/src/engine/peeling.ts` — factor graph, `Uint8Array` state indices,
  `Float64Array` tables, forest message passing, bucket elimination for loops,
  and a support-count pass that preserves `validAssignments`.
- `solver-core/src/peeling.rs` — the same engine in Rust; `inference.rs` now
  calls it, and the old `Enumerator::walk` search is gone. The Wasm module was
  rebuilt, so the running app uses peeling too.
- `web/src/engine/solver.worker.ts` and `evaluatePedigreeAsync` — pedigrees of
  50+ people solve off the main thread; the report is applied on an animation
  frame.
- The lean worker message (done): `evaluatePedigreeLean` in
  `web/src/wasm/engine.ts` asks the worker for only each mode's status, log
  likelihood and the focused person's carrier risk (`summariseReport` in
  `solver.worker.ts`); the worker coalesces a burst to at most one solve per
  frame and only the newest reply paints, and `App.tsx` takes that path for
  config-only changes at 50+ people (`leanEligible`, `App.tsx:1075-1076`),
  with the full report catching up once the drag settles. Without a worker the
  same summary is projected locally from the full report.
- The report shape is unchanged, so the UI, the fallback and the Rust
  cross-check keep working. The full TypeScript and Rust suites pass.

Still to do for the full part d: `SharedArrayBuffer` where cross-origin
isolation is available. The lean message above landed without it, and the
worker still sends one final full report per settled edit alongside the lean
summaries.

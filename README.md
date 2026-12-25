# GenPed — pedigree workbench

[![CI](https://github.com/TaintedGlass/GenPed-wasm/actions/workflows/ci.yml/badge.svg)](https://github.com/TaintedGlass/GenPed-wasm/actions/workflows/ci.yml)

**Live demo:** <https://taintedglass.github.io/GenPed-wasm/>

![GenPed focusing a ruled-out model: the conflict ring on the chart, then the explanation](docs/img/conflict-attribution.gif)

GenPed is a local-first pedigree workbench that runs entirely in the browser. Draw a family,
record phenotypes and optional marker calls, and compare six single-locus Mendelian inheritance
models with exact Bayesian inference. The solver runs as Rust/Wasm in the browser; pedigrees and
genomic records are not uploaded or stored on a server.

GenPed is for teaching, case discussion, and computational exploration of segregation analysis.
It is **not** a clinical device and must not be used to guide diagnosis, treatment, or
reproductive decisions.

## Why it exists

Pedigree likelihood software tends to be either a command-line package (LINKAGE, MERLIN, R's
`pedprobr`) or locked inside a clinical system. GenPed puts exact inference in a browser tab: no
install, no account, no upload, and an explanation of why a model fails, not only that it does.

## What it does

- **Six models, one screen.** Autosomal dominant, autosomal recessive, X-linked dominant,
  X-linked recessive, Y-linked, and mitochondrial inheritance are screened independently and
  labelled **Compatible**, **Conditional**, or **Ruled out**. GenPed reports posteriors over the
  six models, log10 Bayes factors relative to the best-supported model, and the assumptions behind
  each result.
- **Exact inference, not sampling.** A factor graph over founder priors, transmissions, phenotype
  likelihoods, marker likelihoods, and monozygotic-twin equality constraints is solved by peeling
  on trees and variable elimination on consanguinity loops. A clique tree produces all marginals
  and the couple joint in one collect/distribute pass instead of one elimination per query.
  Linear-space results that underflow or overflow are re-run in log space.
- **Explainable conflicts.** When a model fails under strict Mendelian inheritance, GenPed relaxes
  phenotypes and identifies people who belong to at least one conflicting set. The chart rings
  them and the explanation names the rule violation where it can. The search is bounded, and the
  UI marks when an explanation is approximate.
- **Person and family analysis.** Selecting a person shows their genotype and carrier risks under
  each model, their leave-one-out evidence, the pedigree-wide posterior, and offspring risks for a
  selected couple. Every person carries a six-model genotype strip. “What should I record next?”
  scores unrecorded phenotypes by exact re-solve.
- **Pedigree editing and case workflow.** Draw people and relationships, link existing people,
  mark twins, undo/redo, use the quick-add shorthand, or open the nine authored teaching presets.
  Tabs and saved charts persist in the browser; JSON is the round-tripping export format, while PED
  import/export covers the six-column format except for twins.
- **Genomic records beside the pedigree.** Import CSV, TSV, or VCF into IndexedDB and browse calls
  in a paged table. The app runs sample checks, Mendelian consistency checks, a KING-robust kinship
  comparison, and an X/Y sex check, and reports statistics rather than verdicts. Declared markers
  enter the inheritance screen as dosage evidence with batch or per-call error rates and optional
  Phred-based weighting.
- **Reproducible exports.** Export SVG, 2x PNG, pedigree JSON, PED, CSV, a methods paragraph, a
  reproducibility bundle, a redacted bundle, and a print/PDF case report.
- **Local-first and accessible.** No account, key, or network service is needed at runtime.
  Pedigree editing is keyboard-operable with visible focus, ARIA labels, reduced-motion support,
  and a print stylesheet.

The full feature inventory is in [docs/features.md](docs/features.md).

## Architecture

```mermaid
flowchart LR
  UI["React UI<br/>Pedigree · Genomics · Inheritance"]
  Worker["Web Worker<br/>solves at 30+ people"]
  Wasm["Rust/Wasm solver<br/>peeling + clique tree"]
  TS["TypeScript reference engine<br/>fallback and parity reference"]
  Store[("IndexedDB<br/>genomic datasets")]
  Validate["Validation<br/>Python enumerator · closed forms<br/>R pedprobr cross-check"]

  UI --> Store
  UI -->|under 30 people| Wasm
  UI -->|30+ people| Worker
  Worker --> Wasm
  UI -->|Wasm or worker unavailable| TS
  Wasm -. committed fixtures .-> TS
  TS -. external cross-checks .-> Validate
```

The Rust crate in `solver-core/` is the engine the browser runs as WebAssembly and the engine
behind the native `genped` CLI. The TypeScript engine in `web/src/engine/` is the readable reference
implementation and the fallback when the Wasm module or worker cannot be used. Committed fixture
files keep the two engines in agreement: CI regenerates them from the TypeScript suite, checks that
the committed files did not drift, and runs the Rust cross-check against them.

Each intermediate factor table is capped at **8,000,000 entries**. A solve that would exceed the
cap is refused and reported as too complex rather than silently approximated. Details of the
factorization, elimination order, clique tree, and numerical fallback are in
[docs/architecture.md](docs/architecture.md) and [docs/math.md](docs/math.md).

## Run it

### Browser app

The committed Wasm bundle and generated glue let the app run without a Rust toolchain.

```bash
cd web
bun install
bun run dev
```

`npm` works too: `cd web && npm install`, then `npx vite` (or `npm run test`, `npm run build`).
No terminal? [start-server/starter-guide.html](start-server/starter-guide.html) launches everything
with a double-click.

Run the main checks from `web/`:

```bash
bun run test        # Vitest suite
bun run typecheck   # strict TypeScript
bun run build       # typecheck and production bundle in web/dist
```

Coverage, schema checks, browser interaction/tab/accessibility checks, and the Rust formatting,
clippy, and test commands are documented in [CONTRIBUTING.md](CONTRIBUTING.md).

### Headless solver

The CLI reads the same `solver-input` JSON document (`schema/solver-input.json`) as the Wasm
module and prints the same `AnalysisReport`:

```bash
cd solver-core
cargo run --quiet --bin genped -- eval /path/to/solver-input.json --pretty
```

Omit the file or pass `-` to read from stdin. Usage, a worked example, and exit codes are in
[docs/cli.md](docs/cli.md). Run the Rust suite with `cargo test`.

## Validation

Validation is deliberately layered. The repository separates checking the implementation against
independent computation from claiming that the biological model is clinically valid.

At base revision `f218797` (25 December 2026), the core checks gave:

| Check | Result |
|---|---|
| Independent enumerator and closed forms (`python3 validation/external/compare.py`) | **90/90** comparisons passed across 13 cases; largest absolute difference `1.1e-16` against a `1e-9` tolerance |
| R `pedprobr` leg (`compare.py --pedprobr` with the pinned Nix environment) | **143/143** total comparisons passed; **53** `pedprobr` comparisons across 5 cases; R 4.6.1, `pedprobr` 1.1.1, `pedtools` 2.11.0; largest absolute difference `1.1e-16` |
| Rust solver tests (`cargo test`) | **118 passed** across 11 suites |
| Web tests (`bun run test`) | **1,368 passed** across 95 files |
| Strict TypeScript (`bun run typecheck`) | passed |

The 90 non-R comparisons are 78 marginal-likelihood comparisons (13 cases × 6 modes), 6 target
genotype posteriors, and 6 closed-form checks. The independent Python enumerator writes out every
genotype assignment and sums; it shares no algorithm or code with the solver. The `pedprobr` leg
checks the five cases where the GenPed phenotype model reduces to partial marker genotypes: full
penetrance, no phenocopy, no de novo mutation, known sexes, no twins, autosomal or X-linked only.

Reproduce from the repository root:

```bash
python3 validation/external/compare.py

nix --extra-experimental-features "nix-command flakes" shell --impure \
  -f validation/external/r-env.nix --command \
  python3 validation/external/compare.py --pedprobr
```

CI runs typecheck, Vitest with coverage thresholds, fixture-drift checks, schema validation, the
production build, Rust formatting/clippy/tests, the Wasm target build, the independent
enumerator/closed-form comparison, and headless-Chrome checks for app startup, interactions, tabs,
and accessibility. The `pedprobr` leg is pinned by `validation/external/r-env.nix` and run on
demand; it is not currently part of the CI workflow.

### What validation does not establish

- The `pedprobr` cross-check does not cover Y-linked or mitochondrial inheritance, unknown sex,
  monozygotic twins, non-default penetrance, phenocopy, de novo mutation, or founder inbreeding.
  Those rest on the independent enumerator, closed forms, and same-author tests.
- The external enumerator does not consume marker calls. Marker likelihoods, dosage handling,
  per-call error rates, and direct likelihood tables are covered by same-author tests only.
- The enumerator shares the project author's reading of the model. It catches implementation
  disagreements, not a shared biological misreading.
- Large pedigrees, dense multi-loop consanguinity, the 8,000,000-entry cap, worker/Wasm boundary
  behaviour, and performance numbers are not externally validated.
- MERLIN and LINKAGE were not run as additional comparators, and the genomic data-handling
  features have no external numerical validation here.
- No validation establishes clinical validity, parameter estimation, or diagnostic utility.

See [docs/external-validation.md](docs/external-validation.md) for the method, mappings, and full
coverage boundary, and [docs/validation-cases.md](docs/validation-cases.md) for hand-solved cases.

## Model assumptions and limits

GenPed models **one biallelic Mendelian locus** under six possible inheritance modes. The user
supplies the disease-allele frequency, penetrance, phenocopy rate, symmetric per-transmission de
novo rate, and optional founder inbreeding coefficient; values are fixed, not estimated, and their
uncertainty is not integrated out.

- Founders follow a Hardy–Weinberg prior, optionally with founder inbreeding `F`. `F` applies only
  to founders: shared ancestry drawn inside the pedigree is integrated through the loop in the
  factor graph. Applying founder `F` to already-drawn consanguinity would double-count it.
- Phenotype probabilities are constant across people, sexes, ages, and genotypes. Unrecorded means
  uninformative, not unaffected. An unaffected carrier is possible in recessive models and
  impossible under a fully penetrant dominant model.
- Markers are unphased, independent observations of the **same** latent disease-allele dosage. Their
  likelihoods multiply, which sharpens one genotype; they are not haplotypes and not separate
  linked loci. There is no linkage, recombination, phase, marker order, or linkage disequilibrium.
- Monozygotic twins share one genotype through an equality factor; dizygotic twins are ordinary
  siblings. Unknown sex in a sex-linked mode carries both sex genotype spaces at half prior each;
  a person whose sex is fixed only by a parental role is read through that role.
- A couple is a man and a woman; a person of unknown sex may partner with anyone.
- The model assumes no locus heterogeneity, polygenic background, quantitative trait, age- or
  sex-dependent penetrance, imprinting, mosaicism, or population structure beyond founder `F`.
- The reported model posterior is a share among these six models under equal priors and fixed
  parameters. It is not the probability that a disease is genetic, a diagnosis, or a person's
  disease risk. Offspring and carrier risks are conditional on the stated model and settings.

The formal factorization, genotype spaces, transmission rules, and evidence model are in
[docs/math.md](docs/math.md).

## Performance

The solver's cost is governed by the largest intermediate factor table (the induced width for the
chosen elimination order), not by the number of people alone. Tree-like pedigrees keep tables small;
consanguinity loops widen them. The app solves pedigrees under 30 people on the main thread and
hands 30 or more people to a Web Worker so the interface stays responsive. Machine-specific
TypeScript, native Rust, and Wasm-in-Chrome timings are recorded in
[docs/benchmarks.md](docs/benchmarks.md).

## Deploy

The app is a static Vite build in `web/dist`. The GitHub Pages workflow in
`.github/workflows/pages.yml` builds and publishes it after a successful CI run on `master`, or on
manual dispatch. The repository setting it requires is **Settings → Pages → Source: GitHub
Actions**.

## Contributors

- **TaintedGlass** — project author and maintainer.
- **CommandCode** — AI coding agent: maintains git pushes and pull-request audits.
- **OpenCode** — AI coding assistant: implementation, documentation, and CI maintenance under the author's direction.

## More

- [docs/features.md](docs/features.md) — full feature inventory
- [docs/architecture.md](docs/architecture.md) — solver design, peeling, clique tree, numerical
  stability, and product principles
- [docs/math.md](docs/math.md) — formal model specification and references
- [docs/cli.md](docs/cli.md) — headless solver input, output, and exit codes
- [docs/external-validation.md](docs/external-validation.md) — independent enumerator, closed
  forms, and `pedprobr` cross-check
- [docs/validation-cases.md](docs/validation-cases.md) — hand-solved regression cases
- [docs/benchmarks.md](docs/benchmarks.md) — benchmark method and raw tables
- [docs/data-provenance.md](docs/data-provenance.md) and [NOTICE](NOTICE) — bundled gene/marker
  catalogue provenance and licensing
- [CONTRIBUTING.md](CONTRIBUTING.md) — setup, tests, parity fixture rule, and review workflow
- [SECURITY.md](SECURITY.md) — data handling and vulnerability reporting
- [CITATION.cff](CITATION.cff) — citation metadata
- [LICENSE](LICENSE) — MIT for the code

## License

MIT for the code. The bundled ClinVar/MedGen/Orphanet-derived catalogue is derived data and is not
covered by the MIT License; see [NOTICE](NOTICE).

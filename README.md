# GenPed — pedigree workbench

[![CI](https://github.com/TaintedGlass/GenPed-wasm/actions/workflows/ci.yml/badge.svg)](https://github.com/TaintedGlass/GenPed-wasm/actions/workflows/ci.yml)

**Live demo:** <https://taintedglass.github.io/GenPed-wasm/>

![GenPed focusing a ruled-out model: the conflict ring on the chart, then the explanation](docs/img/conflict-attribution.gif)

Draw a family, mark phenotypes, and interrogate six Mendelian inheritance models
side by side. Exact Bayesian posteriors, explainable conflicts, and a Wasm solver
that runs entirely in the browser: nothing is uploaded or stored server-side.

It is a local-first tool for teaching, case discussion, and computational
exploration of segregation analysis. It is not a clinical device.

## Why it exists

Pedigree likelihood software is either a command-line package
(LINKAGE, MERLIN, R's pedprobr) or locked inside a clinic's system. GenPed is
the same inference in a browser tab: no install, no account, no upload, and it
says why a model fails instead of only that it does.

## Architecture

```mermaid
flowchart LR
  UI["React desktop UI<br/>Pedigree · Genomics · Inheritance"]
  Worker["Solver Worker<br/>full + lean solves, coalesced"]
  Wasm["Rust/Wasm peeling core<br/>clique tree + variable elimination"]
  TS["TypeScript reference engine<br/>fallback and parity check"]
  Store[("IndexedDB<br/>genomic datasets")]
  Validate["Independent validation<br/>Python enumerator · R pedprobr"]

  UI --> Worker
  UI --> Store
  UI -->|no worker / module fallback| TS
  Worker --> Wasm
  Worker -->|Wasm unavailable| TS
  Wasm -. shared fixtures .-> TS
  TS -. external cross-checks .-> Validate
```

## Numbers

Median of 5 runs, one full report (conflict attribution included), one affected
person so the attribution actually runs. `solve` is the six-mode inference
alone. Loop pedigrees close a first-cousin mating, so they exercise the wider
clique-tree path. Reproduce with
`cd web && bun scripts/bench.mjs --runs 5` for the native numbers and
`bun scripts/bench-browser.mjs --runs 5` for the Wasm-in-Chrome table; method
and the raw tables in [docs/benchmarks.md](docs/benchmarks.md).

| shape | people | loop | TS solve (ms) | TS full (ms) | Rust native full (ms) |
|---|---:|:---:|---:|---:|---:|
| tree | 10 | no | 5.5 | 17.7 | 6.7 |
| tree | 22 | no | 18.0 | 106.6 | 24.5 |
| tree | 46 | no | 68.0 | 892.3 | 98.2 |
| tree | 94 | no | 350.4 | 9003.1 | 404.6 |
| loop | 11 | yes | 5.8 | 27.1 | 9.0 |
| loop | 19 | yes | 14.8 | 78.1 | 17.1 |
| loop | 31 | yes | 18.9 | 224.9 | 37.4 |

The native numbers include process start-up and the JSON round trip, so on
small pedigrees they mostly measure the process, not the solver; at the largest
tree the Rust solver is about 22x faster than the TypeScript full report. The
Wasm build the app actually runs in the browser is timed too: in-page Wasm is
about 3x faster than the TypeScript engine on the smallest pedigrees and 5-17x
on the larger shapes in this run. At 30+ people (`WORKER_THRESHOLD`) a solve is
handed to a Web Worker instead: that costs wall-clock time (204.8 ms vs 76.4 ms
at 46 people, 849.5 ms vs 409.1 ms at 94, about 2-3x the in-page Wasm time) in
exchange for keeping the UI responsive while a large pedigree solves. See
[docs/benchmarks.md](docs/benchmarks.md).

## Reproducibility & academic exports

- **Methods paragraph** — Export → *Methods paragraph* copies a publication-ready prose
  summary of the model, assumptions, marker calls and verdicts for a teaching note or paper.
- **Reproducibility bundle** — Export → *Reproducibility bundle* writes a JSON record of the
  config, per-model likelihoods, evidence and limitations; the *Redacted bundle* keeps the
  method reproducible while withholding labels and genotype calls.
- **Independent cross-checks** — the solver is checked against a from-scratch Python enumerator
  and R's `pedprobr` on every build; see [docs/external-validation.md](docs/external-validation.md).
- **Citation metadata** — see [CITATION.cff](CITATION.cff).

## Screenshots

![GenPed workbench showing a consanguineous cousin-loop case with a de novo allele: the pedigree canvas with the conflict ring and model-status strip, and the Models rail with active assumptions, all six posterior probabilities, the conflict call and the selected person's inheritance analysis](docs/img/workbench.png)

## Run it

```bash
cd web && bun install && bun run dev   # the app
cd solver-core && cargo test           # the solver's own suite
```

`npm` works too even though `web/package.json`'s `packageManager` names Bun: `cd web && npm install`, then `npx vite` (or `npm run test`, `npm run build`).

Run the checks from `web/`:

```bash
cd web
bun run test        # Vitest: solver + import/export regression suite
bun run typecheck   # strict TypeScript
bun run build       # production bundle in web/dist
```

Run the solver headless from `solver-core/` (no install step; Cargo builds it):

```bash
cd solver-core
cargo run --quiet --bin genped -- eval /path/to/solver-input.json --pretty
```

Or install the binary once with `cargo install --path solver-core` and call
`genped eval …` directly. Input shape, a worked example and exit codes are in
[docs/cli.md](docs/cli.md).

No native toolchain, account, key, or network service is needed at runtime. No
terminal? [start-server/starter-guide.html](start-server/starter-guide.html)
launches everything with a double-click.

## Deploy

The app deploys to GitHub Pages through `.github/workflows/pages.yml`, which
builds `web/` and publishes it once CI succeeds on `master` (or on manual
dispatch). The one repository setting it needs: **Settings → Pages → Source:
GitHub Actions**. After the first successful deploy the site is live at the
demo URL linked under the title.

## Evidence

- **1,328 web tests** (91 files) and **118 Rust tests** (11 suites), plus
  clippy/fmt/coverage gates and headless-Chrome interaction checks in CI.
- **Two engines, cross-checked**: the TypeScript reference engine and the
  Rust/Wasm solver agree on every fixture, every build.
- **An independent enumerator, and pedprobr**: a from-scratch Python
  brute-force implementation agrees with the solver on 91 fields across 13
  cases, and 6 closed-form textbook results agree too. Where the models
  overlap, R's pedsuite `pedprobr` (peeling with loop breaking, X-linked)
  agrees on 53 more fields across 5 cases, largest difference 3.5e-18. See
  [docs/external-validation.md](docs/external-validation.md).
- **Exact, not approximate**: factor-graph peeling, variable elimination where
  consanguinity closes a loop, posteriors normalised over the whole model.

The pedprobr cross-check covers only what pedprobr can express as marker
genotypes: full penetrance, no phenocopy, no de novo mutation, autosomal or
X-linked inheritance, known sexes, no twins. Y-linked, mitochondrial,
unknown-sex, twin, and non-default-penetrance cases are validated by the
independent enumerator and closed forms only; MERLIN and LINKAGE were not run.

## More

- [docs/features.md](docs/features.md) — the full feature inventory
- [docs/architecture.md](docs/architecture.md) — solver design, assumptions, and the [complexity & numerical stability](docs/architecture.md#complexity--numerical-stability) analysis
- [docs/math.md](docs/math.md) — the formal model specification: likelihood factorization, genotype spaces, priors, transmission, evidence, Bayes factors, and references
- [CITATION.cff](CITATION.cff) — citation metadata for course projects and papers
- [docs/cli.md](docs/cli.md) — the headless solver and its exit codes
- [docs/external-validation.md](docs/external-validation.md) — the independent check
- [docs/validation-cases.md](docs/validation-cases.md) — hand-solved regression cases
- [NOTICE](NOTICE) / [docs/data-provenance.md](docs/data-provenance.md) — where the bundled catalogue comes from
- [CONTRIBUTING.md](CONTRIBUTING.md) — setup, tests, the parity fixture rule, review workflow
- [SECURITY.md](SECURITY.md) — data handling and how to report a vulnerability
- [LICENSE](LICENSE) — MIT

## Model assumptions

Biallelic Mendelian disease, one locus, penetrance, phenocopy, de novo mutation,
Hardy–Weinberg founders with an optional founder inbreeding coefficient F, MZ
twins sharing one genotype. Multi-marker evidence treats markers as unphased,
independent loci (linkage equilibrium): a genotype's allele order is
canonicalised, so `A|G` and `G|A` are the same stored call, and no phase is
carried across markers. No linkage, polygenic effects, imprinting, or
mosaicism. A couple is a man and a woman; unknown sex may partner with anyone.
The full list is in [docs/architecture.md](docs/architecture.md), and the formal
formulation with its references is in [docs/math.md](docs/math.md).

## Intended use

GenPed is for education and computational exploration. It is **not** a clinical
decision-support device and must not be used to guide diagnosis, treatment, or
reproductive decisions.

## License

MIT for the code. The bundled ClinVar/MedGen/Orphanet-derived catalogue is not
covered by it: see [NOTICE](NOTICE).

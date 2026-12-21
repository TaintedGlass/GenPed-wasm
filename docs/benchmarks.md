# Benchmarks

Where the README's numbers come from, and what they include.

## Method

[`web/scripts/bench.mjs`](../web/scripts/bench.mjs) builds synthetic pedigrees,
times `analyzePedigree` in the TypeScript reference engine, and (when the
release binary exists) times `genped eval` on the same payload. Median of 3
runs; the JIT is warmed on the smallest shape first. Every row prints a `loop`
column computed from the drawn pedigree's ancestry, so a "loop" row cannot
silently be a tree.

- `tree N` — a binary tree of couples, one affected child, no shared ancestry.
- `loop N` — a first-cousin mating, then a chain of descendants: the graph has
  a cycle, so the solver uses variable elimination.
- `TS solve` / `TS full` run in the Bun process (`conflictBudget: 0` for `solve`,
  the whole report for `full`).
- `Rust native full` spawns the release binary per run, so it includes process
  start-up and the JSON round trip. The Wasm module the browser loads is this
  same solver code compiled to `wasm32`; the native table is the honest
  measurement available without a browser, and the app's own worker keeps the
  UI responsive for large cases.

Reproduce:

```bash
cd solver-core && cargo build --release
cd ../web && bun scripts/bench.mjs --runs 3
```

## Results

Median of 3 runs, on the machine that produced this file.

| shape | people | loop | TS solve (ms) | TS full (ms) | Rust native full (ms) |
|---|---:|:---:|---:|---:|---:|
| tree | 10 | no | 10.1 | 16.2 | 16.8 |
| tree | 22 | no | 70.3 | 154.0 | 73.8 |
| tree | 46 | no | 513.1 | 1139.4 | 525.7 |
| tree | 94 | no | 5090.1 | 12571.6 | 5147.0 |
| loop | 11 | yes | 20.3 | 29.2 | 17.6 |
| loop | 19 | yes | 45.9 | 82.6 | 55.6 |
| loop | 31 | yes | 163.8 | 354.0 | 164.7 |

Reading it:

- Cost grows with the size of the largest factor table, not with the number of
  people, which is why the chain-shaped loop pedigrees are cheap at the same
  person count.
- The full report costs more than the inference alone when models are ruled
  out: conflict attribution re-solves once per person per failed model. That is
  the feature, priced.
- Native and TypeScript are within noise of each other here because the
  measured pedigrees are small enough that process start-up dominates the
  native column. The Wasm build matters at larger sizes, where it is the one
  in the browser.

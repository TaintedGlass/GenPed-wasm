# Benchmarks

Where the README's numbers come from, and what they include.

## Method

[`web/scripts/bench.mjs`](../web/scripts/bench.mjs) builds synthetic pedigrees,
times `analyzePedigree` in the TypeScript reference engine, and (when the
release binary exists) times `genped eval` on the same payload. Median of 3
runs; the JIT is warmed on the smallest shape first. Every row prints a `loop`
column computed from the drawn pedigree's ancestry, so a "loop" row cannot
silently be a tree.

[`web/scripts/bench-browser.mjs`](../web/scripts/bench-browser.mjs) draws the
same shapes (it imports the builders from `bench.mjs`) and times the solver the
app actually runs in a browser, driven over the DevTools protocol with headless
Chrome (the `check-app.mjs`/`shots.mjs` pattern, no Playwright):

- `TS full` calls `analyzePedigree` directly in the page.
- `Wasm main` calls `evaluatePedigree` from `web/src/wasm/engine.ts` - the Wasm
  module plus the JSON round trip and report normalisation the app performs on
  the page thread for pedigrees under 30 people.
- `Wasm worker` calls `evaluatePedigreeAsync` on the same input - the solver
  worker, used at 30+ people, including the postMessage round trip. Below the
  threshold the app never sends the solve to the worker, so the cell is `n/a`.

The browser page is a same-origin module page served by the app's Vite dev
server. A production build bundles the modules into hashed chunks with no
importable handles, while the dev server serves the exact modules the app runs
at stable URLs; the Wasm binary is the shipped one either way, and the React
shell is not involved in a solve. The script starts the dev server on port
4180 when nothing is listening, launches Chrome from `CHROME_PATH` on port 9560
with its own profile, and reports the median of 3 runs per cell.

- `tree N` — a binary tree of couples, one affected child, no shared ancestry.
- `loop N` — a first-cousin mating, then a chain of descendants: the graph has
  a cycle, so the solver uses variable elimination.
- `TS solve` / `TS full` run in the Bun process (`conflictBudget: 0` for `solve`,
  the whole report for `full`).
- `Rust native full` spawns the release binary per run, so it includes process
  start-up and the JSON round trip. The Wasm module the browser loads is this
  same solver code compiled to `wasm32`; the browser table below measures it
  directly.

Reproduce:

```bash
cd solver-core && cargo build --release
cd ../web && bun scripts/bench.mjs --runs 3
CHROME_PATH=$HOME/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome \
  bun scripts/bench-browser.mjs --runs 3
```

## Results

### TypeScript vs native Rust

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
- The native column includes process start-up and the JSON round trip, so on
  the small pedigrees it mostly measures the process, not the solver. At the
  largest tree the gap is real: the Rust solver is about 2.4x faster than the
  TypeScript engine. Compare rows within one table only - the same TS engine
  runs at a different speed under Bun and under Chrome.

### Wasm in the browser

Medians of 3 runs. Chrome for Testing 156.0.8078.4 (headless), 14-core Intel
Core Ultra 5 225H, the shipped `genped_solver_core_bg.wasm` (592 KiB) served by
the app's dev server.

| shape | people | loop | TS full (ms) | Wasm main full (ms) | Wasm worker full (ms) |
|---|---:|:---:|---:|---:|---:|
| tree | 10 | no | 35.9 | 11.7 | n/a |
| tree | 22 | no | 109.8 | 55.4 | n/a |
| tree | 46 | no | 850.0 | 422.9 | 884.0 |
| tree | 94 | no | 9255.3 | 4897.9 | 9462.0 |
| loop | 11 | yes | 25.6 | 11.2 | n/a |
| loop | 19 | yes | 72.0 | 38.5 | n/a |
| loop | 31 | yes | 231.1 | 135.3 | 295.1 |

Startup, measured in the same session: a cold Wasm load (`loadSolver`: module
fetch, compile, instantiate) took 37.0 ms, and the worker's first solve took
1056.2 ms against 884.0 ms warm for the same 46-person tree - roughly 170 ms of
worker script plus its own Wasm instance on top of the solve.

Reading it:

- In-page Wasm is consistently faster than the TypeScript reference engine:
  2.3-3x on the smallest pedigrees, about 2x in the middle, and 1.7-1.9x on
  the largest shapes. The margin is widest when the TypeScript engine's fixed
  setup cost dominates, and settles around 1.8x once the factor tables do.
- The worker round trip came out about twice the in-page Wasm solve on this
  machine (884 vs 423 ms at 46 people, 9462 vs 4898 at 94), i.e. roughly level
  with the TypeScript engine on the page thread. The gap scales with the solve,
  not with the report (tens of kilobytes), so it is the worker thread executing
  the Wasm slower rather than the message copy - most plausibly scheduling on a
  slower core of this hybrid CPU. The worker exists to keep the page
  responsive, not to make one solve faster; below 30 people the app does not
  use it at all.
- Startup is cheap: tens of milliseconds for the Wasm load, about 170 ms extra
  for the worker's first solve. It is visible on a tiny pedigree and
  irrelevant on the ones where a solve takes seconds.

Why Wasm matters even when the numbers look close: it is the same
`solver-core` Rust engine as the CLI, so the page, the worker and the native
binary run one implementation instead of two that have to be kept in agreement;
its performance is steady run to run (no type-feedback deopts, no warm-up curve
falling off); and its memory is the module's linear memory rather than the
JavaScript heap. Speed is the least interesting of those - the honest claim from
the table is about 2x over the reference engine, not an order of magnitude.

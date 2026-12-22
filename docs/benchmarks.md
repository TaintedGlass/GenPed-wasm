# Benchmarks

Where the README's numbers come from, and what they include.

## Method

[`web/scripts/bench.mjs`](../web/scripts/bench.mjs) builds synthetic pedigrees,
times `analyzePedigree` in the TypeScript reference engine, and (when the
release binary exists) times `genped eval` on the same payload. Median of 5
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
with its own profile, and reports the median of 5 runs per cell.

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
cd ../web && bun scripts/bench.mjs --runs 5
CHROME_PATH=$HOME/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome \
  bun scripts/bench-browser.mjs --runs 5
```

## Results

### TypeScript vs native Rust

Median of 5 runs, on the machine that produced this file.

| shape | people | loop | TS solve (ms) | TS full (ms) | Rust native full (ms) |
|---|---:|:---:|---:|---:|---:|
| tree | 10 | no | 5.5 | 17.7 | 6.7 |
| tree | 22 | no | 18.0 | 106.6 | 24.5 |
| tree | 46 | no | 68.0 | 892.3 | 98.2 |
| tree | 94 | no | 350.4 | 9003.1 | 404.6 |
| loop | 11 | yes | 5.8 | 27.1 | 9.0 |
| loop | 19 | yes | 14.8 | 78.1 | 17.1 |
| loop | 31 | yes | 18.9 | 224.9 | 37.4 |

Reading it:

- Cost grows with the size of the largest factor table, not with the number of
  people alone, which is why the chain-shaped loop pedigrees are cheap at the
  same person count.
- The full report costs more than the inference alone when models are ruled
  out: conflict attribution re-solves once per person per failed model. That is
  the feature, priced.
- The native column includes process start-up and the JSON round trip, so on
  the smallest pedigrees it mostly measures the process, not the solver. At the
  largest tree the full-report gap is real and wide: the Rust solver is about
  9x faster than the TypeScript engine at 46 people and 22x faster at 94. Compare
  rows within one table only - the same TS engine runs at a different speed
  under Bun and under Chrome.

### Wasm in the browser

Medians of 5 runs. Google Chrome 159.0.8154.112 (headless), 14 logical cores,
the shipped `genped_solver_core_bg.wasm` (417 KiB) served by the app's dev
server.

| shape | people | loop | TS full (ms) | Wasm main full (ms) | Wasm worker full (ms) |
|---|---:|:---:|---:|---:|---:|
| tree | 10 | no | 18.7 | 6.4 | n/a |
| tree | 22 | no | 128.1 | 23.3 | n/a |
| tree | 46 | no | 704.5 | 76.4 | 204.8 |
| tree | 94 | no | 7035.4 | 409.1 | 849.5 |
| loop | 11 | yes | 18.2 | 5.0 | n/a |
| loop | 19 | yes | 61.0 | 12.9 | n/a |
| loop | 31 | yes | 203.6 | 40.1 | 78.2 |

Startup, measured in the same session: a cold Wasm load (`loadSolver`: module
fetch, compile, instantiate) took 98.0 ms, and the worker's first solve took
273.9 ms against 204.8 ms warm for the same 46-person tree - roughly 69 ms of
worker script plus its own Wasm instance on top of the solve.

Reading it:

- In-page Wasm is consistently faster than the TypeScript reference engine:
  2.9-3.6x on the smallest pedigrees, 4.7-9.2x in the middle, and 8-17x on the
  largest shapes. The margin is widest where the TypeScript engine's setup and
  report work dominate, and stays several times even once the factor tables do.
- The worker round trip came out about 2.7x the in-page Wasm solve at 46 people
  (204.8 vs 76.4 ms) and 2.1x at 94 (849.5 vs 409.1 ms): the worker thread runs
  the Wasm slower rather than the message copy (tens of kilobytes) being the
  cost - most plausibly scheduling on a slower core of this hybrid CPU. The
  worker exists to keep the page responsive, not to make one solve faster; below
  30 people the app does not use it at all.
- Startup is cheap: tens of milliseconds for the Wasm load, about 70 ms extra
  for the worker's first solve. It is visible on a tiny pedigree and
  irrelevant on the ones where a solve takes seconds.

Why Wasm matters even when the numbers look close: it is the same
`solver-core` Rust engine as the CLI, so the page, the worker and the native
binary run one implementation instead of two that have to be kept in agreement;
its performance is steady run to run (no type-feedback deopts, no warm-up curve
falling off); and its memory is the module's linear memory rather than the
JavaScript heap. Speed is the least interesting of those - the honest claim from
the table is several times over the reference engine, not a fixed order of
magnitude.

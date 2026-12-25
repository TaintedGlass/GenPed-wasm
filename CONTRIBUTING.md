# Contributing to GenPed

GenPed is two codebases in one repository:

- `web/` — the React 19 + TypeScript app, and the TypeScript reference engine in `web/src/engine/`.
- `solver-core/` — the Rust crate: the solver the app runs as Wasm, plus the native `genped` CLI.

The TypeScript engine is the reference implementation. The Rust port is checked against
fixtures the TypeScript suite generates, so a solver change usually touches both sides.

## Prerequisites

| Tool | Version | Why |
|---|---|---|
| [Bun](https://bun.sh/) | 1.4.5 | `packageManager` in `web/package.json`; CI pins the same version. Installs and runs the web workspace. |
| Node.js | `^22.12.0 \|\| ^24.0.0 \|\| >=26.0.0` | `engines` in `web/package.json` (Vite/Vitest floor). The `scripts/*.mjs` browser checks also run as `node` and use the global `WebSocket`, which needs Node 22+. |
| Rust | stable, MSRV 1.81; CI pins 1.100.1 | `rust-version` in `solver-core/Cargo.toml`. CI pins 1.100.1 because the committed Wasm bundle is byte-compared; adopt a new Rust release together with a rebuilt bundle. |
| Chrome or Chromium | optional | Only for the browser checks, which drive headless Chrome over the DevTools protocol. |

Only needed if you rebuild the committed Wasm bundle:

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130
```

`wasm-bindgen-cli` must match the `wasm-bindgen` crate in `solver-core/Cargo.lock`: the CLI
refuses a module built by a different bindgen schema.

## Setup

```bash
cd web
bun install
```

CI installs with `bun install --frozen-lockfile`, so keep `web/bun.lock` committed. The Rust
dependencies need no separate install step; `cargo` reads `solver-core/Cargo.lock`.

`npm` is a working alternative to the declared package manager: `cd web && npm install`, then
`npx vite` for the dev server (or `npm run build`, `npm run test`).

## Run the app

From `web/`:

```bash
bun run dev          # Vite dev server
bun run build        # tsc --noEmit && vite build -> web/dist
bun run preview      # serve web/dist
bun run start        # vite preview --open
```

No terminal? `start-server/starter-guide.html` launches everything with a double-click.

Run the solver headless from `solver-core/`:

```bash
cargo run --quiet --bin genped -- eval pedigree.json --pretty
cargo build --release    # target/release/genped
```

Usage and exit codes are documented in [docs/cli.md](docs/cli.md).

## Tests

These are the checks CI runs, and how to run each locally.

### Web (from `web/`)

```bash
bun run typecheck        # strict TypeScript, tsc --noEmit
bun run test             # Vitest, src/**/*.test.ts, node environment
bun run test:coverage    # same suite with V8 coverage
bun run build            # typecheck + production bundle
bun run check:schema     # validate solver fixtures and pedigree exports against schema/*.json
```

Coverage thresholds live in `web/vite.config.ts` (85% lines, 75% branches) over
`src/engine`, `src/genomics`, `src/wasm` and `src/utils`. CI runs `test:coverage` because the
plain `test` command does not collect coverage.

### Rust (from `solver-core/`)

```bash
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

Or from `web/`: `bun run test:rust` (`cargo test --manifest-path ../solver-core/Cargo.toml`).

### Browser checks

They need a Chrome binary and a production preview server:

```bash
cd web
bun run build
bun run preview                              # http://127.0.0.1:4173/

CHROME_PATH=/path/to/chrome bun run check:app -- http://127.0.0.1:4173/
CHROME_PATH=/path/to/chrome bun run check:interactions -- http://127.0.0.1:4173/
CHROME_PATH=/path/to/chrome bun run check:tabs -- http://127.0.0.1:4173/
CHROME_PATH=/path/to/chrome bun run check:a11y -- http://127.0.0.1:4173/
```

The scripts look for `CHROME_PATH`, then `/usr/bin/google-chrome`, `/usr/bin/chromium`,
`/usr/bin/chromium-browser`. `check:app` verifies the page renders, the Wasm solver loads
(instead of falling back), the chart draws, and the mode matrix is populated.
`check:interactions` drives the real UI (zoom, linking, editing, undo/redo, autosave, export);
`check:tabs` checks the tabs and the saved-chart rail; `check:a11y` runs axe-core over the three
workspaces and the main dialogs and fails on any serious or critical violation.

Optional: `bun run shots` (screenshots into `shots/`, gitignored) and
`bun scripts/bench.mjs` (the README benchmark table; the native column needs
`solver-core/target/release/genped`).

## The parity fixture rule

The two engines must agree, and the check runs through committed files:

1. **TS generates.** `web/src/engine/fixtures.test.ts` runs the TypeScript reference engine and
   writes verdicts, posteriors, likelihoods and offspring risks to
   `solver-core/tests/fixtures.json`. `web/src/utils/percent.test.ts` writes
   `solver-core/tests/percent-grid.json`.
2. **Rust replays.** `solver-core/tests/cross_check.rs` reads the same file and asserts the Rust
   port matches on every field.
3. **CI diffs.** The web CI job runs
   `git diff --exit-code -- solver-core/tests/fixtures.json solver-core/tests/percent-grid.json`.
   A diff means the committed fixtures no longer describe the solver.

Rules:

- Never hand-edit `fixtures.json` or `percent-grid.json`.
- If your change moves the numbers, run the TypeScript suite, then `cargo test`, and commit the
  regenerated fixtures with the change that moved them.
- A green Vitest fixture run alone does not mean the engines agree: that suite is a generator
  (it asserts only that it wrote something). The Rust cross-check is the oracle.

The Wasm bundle follows the same pattern: `web/src/wasm/generated/` is committed so the app and
the tests run without a Rust toolchain. After changing `solver-core/`, rebuild with
`bun run build:wasm` and commit the output; CI diffs it too.

## Code style

### TypeScript

- Strict, not approximately strict: `web/tsconfig.json` sets `strict`,
  `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters` and
  `noFallthroughCasesInSwitch`. Treat those errors as real.
- Immutability: return new objects and arrays instead of mutating inputs or shared state
  (`{ ...person, affected: true }`, not `person.affected = true`).
- Keep modules focused. Some engine files are necessarily large
  (`web/src/engine/genetics.ts` is about 1.8k lines); prefer extending the existing structure over
  duplicating solver logic in a second place.
- Tests are `*.test.ts` next to the code: Vitest includes only `src/**/*.test.ts`, in a node
  environment. The React shell is covered by the browser checks instead.
- The app is local-first: no remote assets, and no network calls carrying pedigree or genomic data.
- Generated files (`web/src/wasm/generated/**`, the two fixture files) are build outputs. Change
  the source, regenerate, commit the result.

### Rust

- `rustfmt` and `clippy -D warnings` are CI gates. Run both before opening a PR.
- Edition 2021, MSRV 1.81.
- The crate mirrors the TypeScript modules (`model`, `validate`, `modes`, `peeling`,
  `inference`). Keep the wire contract: snake_case input, camelCase report;
  `solver-core/tests/wire_format.rs` pins both spellings.
- Parse and validation failures return error strings, not panics: a malformed payload from the
  browser must not take the module down.

## Review workflow

1. Branch from `master`. CI runs on pull requests and on pushes to `main`/`master`; GitHub Pages
   deploys from `master` only, after a successful CI run.
2. Keep the change scoped. Solver changes should say which engine changed and show the parity
   check passing. UI changes should keep the existing accessibility behaviour (keyboard
   operation, visible focus, text labels beside colour) and the observed/inferred distinction
   the app is built around (see [docs/architecture.md](docs/architecture.md#product-and-design-principles)).
3. Run the checks above locally. CI has four jobs: Web (typecheck, test, coverage, fixture diff,
   schema, build), Rust solver core (fmt, clippy, test, wasm target build), External validation
   (independent Python enumerator and closed forms), and Wasm bundle (build, committed-bundle
   diff, app build, Chrome checks). The R `pedprobr` comparison is run separately with the pinned
   environment in `validation/external/r-env.nix`.
4. Open a PR against `master`. The history follows Conventional Commits
   (`feat:`, `fix:`, `perf:`, `refactor:`, `docs:`, `chore:`), so use that shape for the title.
5. A merge to `master` is a release: add or update tests with the change, and give a bug fix a
   regression test that fails before it.

No account, key, or `.env` file is needed to build or test.

## Security

Do not open a public issue for a vulnerability. The reporting process and scope are in
[SECURITY.md](SECURITY.md).

## License

MIT for the code ([LICENSE](LICENSE)). The bundled ClinVar/MedGen/Orphanet-derived catalogue is
not covered by it: see [NOTICE](NOTICE).

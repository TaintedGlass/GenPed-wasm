# GenPed — pedigree workbench

A local-first clinical pedigree builder and Bayesian inheritance screener. Draw a family, mark
phenotypes, and compare six Mendelian models side by side. Every calculation runs in the browser;
nothing leaves the browser: charts, tabs and genomic datasets are kept in this browser's local
storage / IndexedDB.

Built from the GenPed-Wasm engineering blueprint. The web app is a complete, working reference
implementation with a framework-agnostic TypeScript inference engine, and `solver-core/` holds the
Rust/Wasm port of that engine. The two are checked against each other on every build, so the
answers cannot drift apart; see [Roadmap](#roadmap).

## Run it

### The easy way (no terminal)

Double-click `start server/starter-guide.html` and follow the card for your system:
`START-Windows.bat`, `START-macOS.command`, or `START-Linux.desktop` (all in `start server/`).
The launcher checks Node.js, installs the web
dependencies the first time, starts Vite and opens the app in your browser. Node.js
(<https://nodejs.org/>) is the only thing you need to install yourself.

### From a terminal

```bash
cd web
bun install
bun run dev
```

Open the URL printed by Vite (by default <http://localhost:5173>). The interface is supported from
320px to 1440px wide, with the phone layout verified at 320, 390, 768, 1024 and 1440px.

```bash
bun run test          # Vitest: solver + import/export regression suite
bun run typecheck     # strict TypeScript
bun run build         # production bundle in web/dist
bun run preview       # serve the production bundle
```

Requirements: Bun 1.x (package scripts) and Node 22.12+ (browser-check scripts). No native toolchain, account, key, or network service is needed at
runtime.

Once the app has loaded it works entirely offline; there is no service worker, so reloading while fully offline needs the local server running again.

**Fonts and scientific glyphs.** Public Sans and JetBrains Mono are shipped as self-hosted
Latin subsets. They omit a few scientific characters (for example superscript A/a, φ, ≥ and ≤).
The CSS stacks and the SVG export attrs fall back to symbol-capable system families
(Segoe UI Symbol, Apple Symbols, DejaVu Sans/Mono, Noto Sans/Noto Sans Mono and
Noto Sans Symbols2), so those glyphs are borrowed from the system instead of rendering as tofu
where one of those families exists. The source `.ttf`/`.otf` files are not in this repository,
so the subsets are shipped as-is and cannot be rebuilt here; on a machine with none of these
fallback families a missing glyph may still show as a box.

### The Rust/Wasm solver

The solver core is a Rust crate in `solver-core/`. It is the engine the app actually runs; the
TypeScript engine in `web/src/engine/genetics.ts` stays as the reference implementation and as the
fallback when the module cannot be loaded.

```bash
cd solver-core
cargo test         # cross-checks the port against the TypeScript fixtures
cargo clippy --all-targets -- -D warnings
```

To rebuild the module the web bundle ships:

```bash
cd web
bun run build:wasm   # needs cargo, the wasm32 target, and wasm-bindgen
bun run build
```

The app loads the module at start-up. If it cannot load — no WebAssembly support, a blocked fetch,
a mismatched build — the reference engine answers instead and the app says so in the footer and a
banner. Both engines return the same report, so nothing else changes.

## What it does

- **Six inheritance models** — autosomal dominant, autosomal recessive, X-linked dominant, X-linked
  recessive, Y-linked, and mitochondrial. Each is screened independently and marked compatible,
  ruled out, or conditional.
- **Exact Bayesian posteriors** — factor-graph peeling (Elston–Stewart on a family tree, variable elimination where consanguinity closes a loop), with founder Hardy–Weinberg priors (optionally with a founder inbreeding coefficient F), Mendelian transmission, de novo mutation, penetrance, phenocopy, and obligate-carrier constraints. Probabilities are normalised over the whole model.
- **Explainable conflicts** — when a model fails under full penetrance, the engine re-runs the
  analysis while relaxing one phenotype at a time and names the individuals that force the
  contradiction. Conflicting nodes are ringed on the chart.
- **Person-scoped inheritance screen** — selecting a person shows, for each of the six models, what
  that model predicts for them (genotype, carrier and affected risk, conflict status), their own
  leave-one-out evidence for the model, and the separate pedigree-wide posterior. *Every
  individual* carries a six-chip genotype strip so each person's model-by-model answer is visible
  at a glance.
- **Offspring risk** — selecting a person in a couple integrates over every joint parental genotype
  to report affected and carrier risk for a future son or daughter.
- **Nine authored presets** — a starter father–mother–child trio plus eight teaching cases, each
  with a hand-checked expected verdict so the whole feature set can be demonstrated in about two
  minutes.
- **Tabs and a saved-chart rail** — the saved charts sit directly under the GenPed logo, and the
  active tabs begin to the right of that rail. Each tab has an underline when active, a dot when it
  has unsaved edits, a visible close button, and middle-click to close. The strip scrolls with the
  wheel (or its scrollbar), and selecting a tab brings it into view. The open tabs are kept in this
  browser, so a reload brings them back.
- **Saved-chart rail** — the charts you have saved, on the left, with pinned ones in their own
  group at the top. Right-click a row for rename, pin and delete; the menu floats above the chart
  so it is never clipped.
- **Chart name and notes** — under the *MY* label the chart name is a plain underlined line.
  Right-click it to rename; a long name scrolls sideways under the wheel instead of pushing the
  layout, and *Save* sits immediately after it. A *Notes* chip opens a per-chart notepad with
  bold/italic/colour/heading/list controls, pictures, mouse zoom and automatic saving. While the
  notepad is open the rest of the app is deliberately inactive except for the notepad's own
  undo/redo; only its × closes it, so a stray click cannot lose a note.
- **Choosing a preset is not an edit.** Opening a teaching case fills the current chart without
  writing anything to the library, so skimming through the cases leaves the list clean. A chart
  with unsaved edits asks before it is replaced, closed or overwritten.
- **Editor** — change label, sex, affected status, known-carrier status, and deceased status; add a
  partner or child; remove a person; link any two existing people with a partner line or parent
  selects; drag nodes or reset to the computed layout.
- **Twins** — link a person to a sibling as monozygotic (MZ, one shared genotype) or dizygotic
  (DZ, ordinary siblings) in the inspector. MZ twins are forced to one genotype by the solver; DZ
  twins change nothing. The chart badges the pair and the pedigree key explains it. A one-sided
  link, a twin who is also a partner, or a pair with different parents is warned about rather than
  silently modelled (an MZ link with two parentages is refused; DZ twins stay ordinary siblings),
  and opposite recorded sexes downgrade MZ to DZ.
- **Undo / redo** — the buttons beside *Open* and *Export* (and Ctrl+Z / Ctrl+Y) undo and redo every
  chart change: people, relationships, children, sliders, node positions, model settings, the chart
  name and a loaded preset. One drag or slider pull is a single step.
- **Arbitrary linking** — parent selects and *Link people* connect existing nodes across generations,
  including multiple partners and consanguineous or incestuous loops. When two people are selected
  the app asks whether they are partners, the parents of a new baby, or one parent of a child whose
  other parent is unknown. Parent cycles are rejected and explicit partner links survive JSON
  export/import.
- **Zoom & magnify** — scroll the mouse wheel over the chart to zoom in and out around the pointer;
  long-press and drag the background to move the whole chart. A magnifier button still enters
  click-to-zoom mode, and inline controls show the level, zoom in/out, and reset.
- **Exports** — publication-clean SVG, 2× PNG, round-trippable pedigree JSON (schema v1, includes
  explicit partner pairs and twin links), and a 6-column tab-delimited PED table. PED has no twin
  column, so a twin relationship is lost there; the JSON export is the round-tripping format.
  Import accepts the same JSON after validation.
- **Accessibility** — keyboard-selectable nodes, visible focus rings, ARIA labels and live regions,
  a skip-free reading order, reduced-motion support, and a print stylesheet.
- **Genomic records, kept beside the pedigree** — import CSV, TSV or VCF into IndexedDB and browse
  thousands to 100k+ calls in a paged table, filtered by chromosome, position, gene, genotype or call
  status. Every imported cell becomes a named status (`Call`, `Low quality`, `No call`, `Not tested`,
  `Missing`) instead of a guess, and a cell the file does not explain stays unexplained.
- **Quick add** — type a family in pedigree shorthand (`I-1 M unaffected`, `I-2 F affected`,
  `II-1 F affected : I-1, I-2`) with a live preview. Names resolve against the chart and earlier
  lines; an unknown or ambiguous parent is a warning, never a guess.
- **PED tables in and out** — the six-column PED format every genetics tool speaks is imported
  beside JSON, with the same validation (ids, parents, cycles, same-sex couples). The app's own PED
  export round-trips except for twins, which PED cannot express.
- **Mendelian consistency** — every imported autosomal call is checked against the calls of the
  parents recorded for it, and each inconsistency is listed with the genotypes behind it. It is a
  prompt (a genotyping error, a de novo allele and a wrong parent look alike), not a verdict.
- **Pedigree vs genotypes** — the KING-robust kinship the calls show is printed beside the kinship
  the drawn pedigree predicts. A clear disagreement points at a parent link or a sample map, and the
  two are never silently reconciled.
- **What should I record next** — for the focused model, exact re-solves score every unrecorded
  phenotype: "if II-1 were affected: ruled out; if unaffected: compatible". It is the question a
  geneticist would ask next, computed instead of guessed.
- **Calls as evidence, once you say which allele matters** — declare one or more markers and their
  disease allele and those calls enter the screen as dosages, weighted by an error rate. Every call
  that cannot be used is listed rather than dropped silently. Declared markers are read as
  independent observations of the *same* allele count, so their likelihoods multiply: two markers
  sharpen one genotype, they are not a haplotype and not two kinds of evidence. This is stated on
  screen, not just here.
- **Per-call weighting, from the quality already stored** — one switch turns Phred quality into each
  call's own error rate (Q20 is 1%, Q30 is 0.1%), so two calls no longer weigh the same; calls with no
  quality fall back to the batch rate. A floor can also drop calls below a quality you name.
- **A model's calls, on demand** — pick a row in the support chart and the calls behind it open
  underneath: every declared marker, every person, the dosage that was read and the rate that was
  used. That is the whole set of calls that can move the comparison, and the panel says so instead of
  inventing a per-model attribution the maths does not make.
- **How much the data favour each model** — log10 Bayes factors relative to the best-supported model,
  with wording that stops at "strongly less likely" and never implies a diagnosis.
- **Gene-informed model suggestions** — the modes the dataset's own genes point at (from the curated
  ClinVar/MedGen/Orphanet catalogue), as chips that focus the model. A suggestion from the data, not
  a verdict.
- **Sample checks before interpretation** — per-sample heterozygosity, call rate and mean quality, a
  KING-robust kinship coefficient per pair with IBS counts, and an X/Y sex check that excludes the
  pseudoautosomal regions. The panel reports statistics and thresholds, never verdicts.
- **An import that says what it changed** — re-importing compares the incoming calls with the ones
  already in the browser and reports calls added, removed and changed, and markers in and out. A
  genotype or status that moved counts as a change, not as an add plus a remove. The notice stays up
  after the dialog closes, and it says out loud that a call which is gone stops being evidence.
- **Reproducibility exports** — a methods paragraph and a JSON bundle carrying the config, per-model
  likelihoods, the declared markers and the calls behind them, plus a redacted variant that drops
  labels and genotypes while keeping the method. The view itself exports as CSV with the filter, the
  sort and the row count written into the header, because a CSV outlives the screen that made it.
- **Shared ancestry** — the inbreeding coefficient of any person, computed from the pedigree itself,
  with the recessive addition `q·F` that a model of unrelated founders leaves out. A coefficient is
  refused rather than guessed when the pedigree loops. Separately, Model settings has an opt-in
  founder inbreeding coefficient F (off by default) for inbreeding in the founders' own population;
  it is applied to founders only, because the drawn pedigree's shared ancestry is already integrated
  by the solver's loop elimination.
- **Light and dark** — every colour comes from one token set, so the dark theme is one block of
  tokens and the pedigree drawing follows it.

## Presets and expected verdicts

| # | Case | Teaching point |
|---|------|----------------|
| 1 | New family | Starter father–mother–child trio; add relatives or link existing people |
| 2 | Recessive, one generation skipped | AR compatible; AD ruled out by an affected child of unaffected parents |
| 3 | X-linked recessive bleeding disorder | XLR compatible; XLD ruled out by affected sons of an unaffected mother |
| 4 | X-linked dominant, father to daughters | XLD compatible; an affected father passes the allele to every daughter |
| 5 | Y-linked, father to every son | Y-linked compatible; MT and XLD ruled out |
| 6 | Mitochondrial, maternal inheritance | MT compatible; XLR ruled out by an affected daughter of an unaffected father |
| 7 | First-cousin mating | The inspector reports the inbreeding coefficient (F = 1/16 here) and the recessive addition `q·F` that an unrelated-founder model leaves out |
| 8 | Dominant with incomplete penetrance | Penetrance turns a ruled-out dominant model into a conditional one |
| 9 | Consanguinity plus a de novo allele | A de novo rate and a consanguineous mating are separate settings; the model posterior still treats F as zero, and the inspector says so |

Selecting a preset resets the model to its teaching focus. Slider changes are live and never mutate
the preset itself.

## Project layout

```
genped-wasm/
├── web/
│   ├── src/
│   │   ├── App.tsx                  application shell, history, presets, export/import
│   │   ├── components/
│   │   │   ├── PedigreeCanvas.tsx   accessible SVG chart, drag + keyboard interaction
│   │   │   ├── TabStrip.tsx         the open-chart tabs
│   │   │   ├── LibraryRail.tsx      the saved-chart rail and its right-click menu
│   │   │   ├── Notebook.tsx         the per-chart rich-text notepad
│   │   │   ├── PresetPicker.tsx     the teaching-case dropdown
│   │   │   ├── QuickAdd.tsx         pedigree shorthand with a live preview
│   │   │   ├── MendelianPanel.tsx   parent-child call consistency
│   │   │   ├── Inspector.tsx        mode matrix, posteriors, offspring risk, editor
│   │   │   └── icons.tsx            inline icon set
│   │   ├── engine/
│   │   │   ├── genetics.ts          validation, posteriors, conflict attribution
│   │   │   ├── peeling.ts           exact factor-graph inference
│   │   │   ├── advisor.ts           which unrecorded phenotype to ask for next
│   │   │   ├── presets.ts           nine authored cases
│   │   │   ├── layout.ts            generations, couple layout, consanguinity
│   │   │   ├── relationships.ts     partner edge keys and partner lookup
│   │   │   └── genetics.test.ts     solver regression suite
│   │   ├── genomics/               import, IndexedDB store, QC, Mendelian check, catalogue
│   │   ├── types/genetics.ts        shared model + mode metadata
│   │   ├── utils/export.ts          SVG / PNG / JSON / PED export + validated import
│   │   ├── utils/ped.ts             six-column PED import
│   │   ├── utils/quickAdd.ts        pedigree shorthand parser
│   │   ├── utils/tabs.ts            the open tabs and what counts as an edit
│   │   ├── wasm/engine.ts            Wasm boundary with a reference-engine fallback
│   │   ├── styles.css               design system and responsive layout
│   │   └── assets/fonts/            self-hosted Public Sans subset
│   ├── scripts/                     wasm build, headless-Chrome app checks
│   └── package.json
├── solver-core/                     the Rust/Wasm solver
│   ├── src/                         model, validate, modes, inference, presets
│   └── tests/                       cross-check against the TypeScript fixtures
├── schema/pedigree.json             JSON Schema for the pedigree FILE (v1)
├── schema/solver-input.json         JSON Schema for the solver wire payload
├── docs/
│   ├── architecture.md              data flow, solver design, assumptions
│   └── validation-cases.md          hand-solved regression cases
├── .gitignore
├── LICENSE
└── README.md
```

There is deliberately no backend, database, analytics, or remote font/CDN dependency.

## Deploy

`.github/workflows/pages.yml` publishes the web app to GitHub Pages after the CI workflow
succeeds on `master` (it runs on CI completion, not on the push itself), and on demand from the
Actions tab; a manual dispatch may deploy any ref. It checks out the commit CI validated,
installs `web/` with `bun install --frozen-lockfile`, runs `bun run build`, uploads
`web/dist` as the Pages artifact, and deploys it with `actions/deploy-pages`. The app is static,
so there is no server to configure; enable *Settings → Pages → Build and deployment → Source:
GitHub Actions* once in the repository.

The app needs no base path: `web/vite.config.ts` sets Vite's `base` to `'./'`, so the build requests
its assets relatively and works both at the domain root and under a project subpath such as
`/genped-wasm/`. It is a single page with no history-API deep links, so relative URLs resolve
correctly without a per-deployment setting.

## Model assumptions

The engine is a reference implementation for teaching and analysis, not a clinical device.

- Biallelic Mendelian disease with complete or incomplete penetrance.
- A couple is a man and a woman. Two men, or two women, cannot reproduce, so the app refuses to
  link them as partners, and a pedigree handed to the engine with same-sex parents is reported as a
  warning. A person whose sex is unknown may be anybody, so they may partner with anyone.
- Founders in Hardy–Weinberg equilibrium; `q` is the disease-allele frequency. An optional founder
  inbreeding coefficient F (off by default) replaces the diploid founder prior with
  `P(AA) = p² + pqF`, `P(Aa) = 2pq(1−F)`, `P(aa) = q² + pqF`. It applies to founders only:
  shared ancestry inside the drawn pedigree is already integrated exactly by the solver.
- One disease locus; no linkage, polygenic effects, imprinting, anticipation, or mosaicism.
- X-linked males are hemizygous; Y-linked genotypes are `Yᴬ` / `Yᵃ`; mitochondrial genotypes are
  `mtᴬ` / `mtᵃ`.
- De novo mutation is modelled as a per-transmission allele flip at rate `de_novo_rate`.
- Phenocopy is modelled as the probability that a non-at-risk genotype is affected.
- Exhaustive enumeration has been replaced by exact factor-graph peeling. A family tree peels in
  one upward and one downward sweep; a consanguinity loop falls back to variable elimination. No
  assignment cap is needed, so large pedigrees no longer produce partial posteriors.
- Pedigrees of 30 or more people are solved in a background worker and the result is applied on an
  animation frame, so the chart does not freeze while a large case is analysed.
- Unknown sex is treated conservatively in layout and genotype display.

## Roadmap

1. **Rust/Wasm core** — done: `genetics.ts` is ported to `solver-core/` (`model`, `validate`,
   `modes`, `inference`, `presets`) with `evaluate_pedigree(payload_json)` returning the same report
   JSON. The TypeScript engine stays as the reference implementation, and both are cross-checked
   against the same fixtures.
2. **Wasm boundary hardening** — done: `Result<String, JsValue>` from the Wasm export, panic hook,
   config clamping, separate hashed `.wasm` asset, and a graceful fallback banner if the module
   fails to load.
3. **Broader validation** — done: hand-solved case histories in `docs/validation-cases.md`, the
   Rust cross-check against the TypeScript fixtures, an independent brute-force oracle, property
   tests (normalised posteriors, monotonicity in `q`), layout tests, and headless-Chrome passes in
   CI. Still open: property fuzzing beyond the current generated panels.
4. **Distribution** — CI (Rust + Vitest + build) and the GitHub Pages deploy are in place; what
   remains is publishing the MIT-licensed repository publicly.

## Intended use

GenPed models Mendelian and Bayesian inheritance under the assumptions the user sets, for education
and computational exploration. It is **not** a clinical decision-support device and must not be used
to guide diagnosis, treatment, or reproductive decisions. Genetic counselling decisions require
clinical evaluation, confirmatory testing, and qualified professional judgement.

## License

MIT. See [LICENSE](LICENSE).

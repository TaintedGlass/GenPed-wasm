# GenPed — Work plan

The plan is a record of what is done and what is still open. The "verified bugs" list below was
written against an earlier revision of the source; every item on it has since been fixed, and the
notes say what the fix is.

## Closed bugs

| # | Where | Bug | Status |
|---|-------|-----|--------|
| B1 | `engine/genetics.ts` | Explicit partner links (`couples`) were never passed to the solver. | Fixed — `analyzePedigree` reads `couples`, and an explicitly linked couple gets an offspring risk. |
| B2 | `engine/genetics.ts` `findPartner` | Only the first partner of a person was returned; explicit links were invisible. | Fixed — `partnersOf` returns every partner, from shared children and from explicit links. |
| B3 | `engine/genetics.ts` | Unknown sex was treated as female for Y-linked, ruling it out over-strictly. | Fixed — an unknown-sex person gets both genotype spaces, weighted by a half prior over the latent sex. |
| B4 | `engine/genetics.ts` | Conflict attribution ran one full enumeration per person per mode. | Fixed — the search is bounded by a relaxation budget, widens to pairs only on small pedigrees, and now uses peeling instead of enumeration. |
| B5 | `components/PedigreeCanvas.tsx` | The zoom-mode overlay covered the chart and swallowed the zoom click. | Fixed — the overlay is `pointer-events: none`. |
| B6 | `components/PedigreeCanvas.tsx` | Pointer-down and click both selected, so every link attempt raised an error toast. | Fixed — selection happens once, on pointer-up. |
| B7 | `App.tsx` | Autosave was documented but did not exist. | Fixed — a 280 ms debounced autosave of the open tabs, flushed on `pagehide` and `visibilitychange`. |
| B8 | `utils/export.ts` | Export used the live, zoomed `viewBox`, so a zoomed chart exported cropped. | Fixed — the SVG carries `data-chart-box`, and exports always cover the whole pedigree. |
| B9 | `App.tsx` `addChild` | A child could not be added without a partner, though the chart and solver support single parents. | Fixed — a child with one known parent is allowed. |
| B10 | `utils/export.ts` | Import did not reject the same person as both parents. | Fixed — `parsePedigreeFile` rejects it. |
| B11 | `layout.ts` | Sibling-spread anchoring. | Checked and dismissed — no change needed. |

## New substance

- **N1** Bayesian **model posterior** over the six models, with equal priors. Done — shown on every
  mode row and in the inspector.
- **N2** **Genotype posterior for every individual**, not only the selected one. Done — the
  *Every individual* panel, plus a person-scoped *Inheritance screen* that shows what every model
  predicts for the selected person.
- **N2b** **Per-person model evidence**. Done — a leave-one-out comparison (`P(person's phenotype |
  everyone else, model)`) scores the selected person against all six models, distinct from the
  pedigree-wide posterior.
- **N3** **Minimal conflicting sets** of size 1–2. Done — a bounded single-then-pair search.
- **N4** **Partner selector** in the inspector for people with more than one partner. Done.
- **N5** **Error boundary** so a render fault shows a message instead of a blank page. Done.
- **N6** **CI workflow** with no new dependencies. Done — Rust fmt/clippy/test, web typecheck/test/
  build, and a headless-Chrome pass over the built app.

## Added since

- **Peeling replaced enumeration** — `web/src/engine/peeling.ts` and
  `solver-core/src/peeling.rs` build a factor graph, run Elston–Stewart message passing on a family
  tree, and fall back to variable elimination when consanguinity closes a loop. Genotype states are
  `Uint8Array` indices; probability tables are `Float64Array`. `validAssignments` is preserved by a
  second elimination over the 0/1 support, so the fixtures and the Rust cross-check still pass.
- **Large pedigrees solve off the main thread** — `web/src/engine/solver.worker.ts` handles 30+
  people; the report is applied through `requestAnimationFrame`.
- **The Rust/Wasm solver** (`solver-core/`) — the port of the TypeScript engine, cross-checked
  against the same fixtures on every build. The app runs it and falls back to the reference engine
  if it cannot load.
- **The Wasm boundary** — a `Result` at every export, config clamping, a malformed payload rejected
  without a panic, a separate hashed `.wasm` asset, and a visible fallback banner.
- **A report-shape guard** at the boundary. A mismatched build now degrades to the reference
  engine rather than blanking the page. This was added after a real crash: the report serialised in
  snake_case while the UI reads camelCase.
- **Wire-format tests** pinning the camelCase output and the snake_case input.
- **Headless-Chrome checks** — three: `web/scripts/check-app.mjs` (render, Wasm in use, layout),
  `web/scripts/check-interactions.mjs` (zoom, editing, undo, adding, autosave, model switching,
  export, reload, same-sex couples) and `web/scripts/check-tabs.mjs` (the tab strip, the
  saved-chart rail and the edit guard), plus the schema check below.
- **Same-sex couples refused** — a couple must be a man and a woman, since two men or two women
  cannot reproduce. Enforced on linking, on a sex change, in the partner dropdown and on import;
  reported as a warning by both engines when a pedigree carries same-sex parents anyway.
- **Tabs, a saved-chart rail and a real edit guard** — the app now opens an empty chart, and the
  teaching cases fill it in place without writing to the library, so skimming the presets no
  longer fills the list with empty copies. Several charts can be open at once, each in its own
  tab, and a chart with unsaved edits asks before it is replaced, closed or overwritten. The
  library is a left rail with pinned charts first and a rename/pin/delete menu per row.
- **Property tests** (`web/src/engine/properties.test.ts`) pin the solver invariants: every
  individual posterior and the model posterior normalise to 1 on generated pedigrees, and the
  marginal likelihood is monotone in `q` (non-increasing for an unaffected family, non-decreasing
  for an affected child of unaffected parents). `web/src/engine/layout.test.ts` covers generations,
  couple pairing, sibling spread, consanguinity detection and the sheet geometry;
  `web/src/engine/presets.test.ts` re-checks the README's expected verdict for every teaching case.
- **GitHub Pages deploy** — `.github/workflows/pages.yml` builds `web/` with
  `bun install --frozen-lockfile` and `bun run build`, then publishes `dist` with
  `actions/deploy-pages` once CI succeeds on `master` (or on manual dispatch); the
  README's *Deploy* section covers the one repository setting it needs.

### Fixed in the UI audit

- The app opened on an empty chart but still showed six green *compatible* badges and a
  posterior percentage for each model. An empty pedigree carries no evidence, so the models now
  read *not screened* and the percentages are replaced by a dash. The verdict strip says how many
  people are needed instead of showing a meaningless count.
- The posterior was rounded to whole numbers, so six models showed 17% each — 102%. It now shows
  one decimal, which adds up.
- The *Save* button only appeared once a chart was dirty, so the empty state's instruction to
  choose *Save* pointed at nothing. It is always visible, quiet until there is something to save.
- The rename/pin/delete button was revealed on hover only, so it was unreachable on a touch
  device. It is always visible where there is no hover.
- The *beforeunload* guard was lost in the tab rewrite, so closing the tab lost an unsaved chart.
- The tab strip used `role="tab"` with no panel, no `aria-controls` and no arrow-key navigation.
  The workspace is now the panel, the tabs point at it, and the arrow keys move between tabs.
- The dialogs did not hold focus or stop the page scrolling behind them.
- The chart's focus ring was a soft glow, and the symbol's inline stroke beat the CSS rule, so
  keyboard focus on a node was invisible. The ring is now the accent colour on the symbol itself.
- The secondary text colour failed WCAG AA on two of the grounds it sits on (4.21:1 and 4.38:1).
  It is now 5.04:1 at worst.
- The *Every individual* panel collapsed every person to a single top genotype. On a ruled-out model
  that was the first genotype at 0% for everyone, which read as one global answer. It now shows each
  person's nonzero genotype distribution and an explicit *no fit* state. The mode explanation also
  no longer claims a model is consistent when there are too few people to screen.
- The *Inheritance screen* was pedigree-global. Selecting a person now scopes it: each mode row shows
  that person's genotype, carrier and affected risk, whether their phenotype is the conflict, and
  their own leave-one-out evidence beside the family posterior. *Every individual* carries a
  six-chip genotype strip so each person's model-by-model answer is visible without selecting them.
- The tab close button was 18px and the sliders 18px, under the 24px minimum target.
- `autoFocus` on the rename field popped the keyboard on a phone.
- The *…*, *×* and *▾* marks were raw glyphs; they are drawn icons now, like the rest of the set.

### Fixed in the tab work

- The app grid declared three rows for four children, so the footer overlapped the content.
- Choosing a preset made the chart look dirty, so the *next* preset raised a save prompt. Loading
  a preset is not an edit: it becomes the chart's new baseline.
- The responsive rules still styled the old preset list in the library rail.
- Opening a saved chart always made a new tab, so clicking it repeatedly filled the strip with
  copies of one chart. A chart that is already open is now focused instead, and its unsaved edits
  are left alone. The same applies to importing the same file twice.

## Added after the genomic layer

- **Genomic records** — CSV, TSV and VCF import into IndexedDB, browsable as a paged table with
  filters for chromosome, position, gene, genotype and call status. Every cell becomes a named
  status (`Call`, `Low quality`, `No call`, `Not tested`, `Missing`) rather than a guess. One
  import is bounded to 2,000,000 rows, 100,000 samples and 2,000,000 calls (a wide table is
  rows × samples, so the call cap is the one that binds); a file past any of them is refused
  with a message naming the limit, before the whole table is materialised.
- **Calls as evidence** — declaring a marker and a disease allele puts that marker's calls into the
  screen as dosages, weighted by a per-call error rate, with a quality floor that drops calls the
  assay already doubted. Every unusable call is named in a list instead of being folded in.
- **Magnitude, not a verdict** — log10 Bayes factors per model, printed as a ranked bar chart with
  the best-supported model carrying the accent. Below half a decade the chart draws no bars and
  says the data do not separate the models; a tie prints as `0.00`, never `-0.00`.
- **Sample and pair checks** — per-sample heterozygosity, call rate and mean quality, cohort-median
  outlier flags, KING-robust kinship with IBS counts, and a sex check that excludes the PAR. A
  chart with no sex recorded is now told what its own X/Y calls suggest, because the Y-linked and
  X-linked models screen as if either sex were possible until it is set.
- **Shared ancestry** — `engine/consanguinity.ts` computes the inbreeding coefficient from the
  pedigree by the standard kinship recursion, refuses a value when the pedigree loops, and reports
  the recessive addition `q·F` the unrelated-founder model leaves out. First cousins come out at
  1/16, which is one of the teaching cases the app ships.
- **Reproducibility exports** — a methods paragraph and a JSON bundle carrying the config, per-model
  likelihoods, the declared marker and its calls, with a redacted variant that keeps the method and
  drops the labels and genotypes.
- **Dark theme** — every colour already came from a token, so the dark palette is one token block.
  The pedigree drawing reads the same tokens at paint time, because an SVG attribute cannot inherit
  a CSS variable.
- **Deleted**: the AI workspace (fixed queries over the loaded data, dressed as an assistant) with
  its query engine and its eleven tests, and `store.page()`, which nothing called.

## Measured

- **Dataset read at 60,000 calls** (20,000 markers, 3 people, Wasm solver, dev server): 4.74–4.96 s
  over three cold reloads before, 2.79–2.85 s after, because the store read the call store once
  instead of opening a cursor per individual. Store read is shown in the Genomics header, so the
  number stays visible.
- The rest of the first paint at that size is the initial unfiltered page: the query collects and
  sorts every matching call before slicing the first 50. That is the next thing to fix — the
  position index already exists, and `isKeyOnlyFilter` already knows when the count can come from
  `count()`.
- **The `mixed` preset** takes about 54 ms per analysis against under 2 ms for the others, because
  its conflict attribution spends its whole relaxation budget. It is fast enough to feel instant,
  but it is the case to look at if the sliders ever feel heavy.

## Open

- **A public repository** for the MIT-licensed source.
- **Consanguinity and the model posterior**: drawn consanguinity loops are already part of the
  exact likelihood, not an approximation: the loop is closed by variable elimination, and the
  solver integrates the drawn shared ancestry directly (`docs/external-validation.md` checks the
  consanguineous case against pedprobr for that reason). An optional founder inbreeding
  coefficient F is wired through too: `founder_inbreeding` (`solver-core/src/model.rs`) enters
  `founder_prior` (`solver-core/src/modes.rs`) and the peeling engine passes it into the factor
  graph. The inspector's inbreeding coefficient and `q·F` addition are the population-level
  summary of the same shared ancestry, shown beside the exact answer. What is still true: with
  equal model priors the posterior is dominated by which models are *feasible*, so a
  consanguineous pedigree and an unrelated one with the same affected children give the same
  model posterior when the same models remain compatible. Worth deciding whether the posterior
  should distinguish them more.
- **Multi-marker evidence**: several markers can be declared in one apply. Each becomes its own
  record and their likelihoods multiply, which is the unphased model: markers are independent
  loci in linkage equilibrium, and the importer canonicalises allele order, so no phase order
  survives across markers. The haplotype-group entry point is therefore flag-off
  (`HAPLOTYPE_MODE_ADVANCED = false` in `components/advancedFlags.ts`): a merged group could only
  be an allele-burden summary, not the two oriented haplotypes its wording suggests. The engine
  for saved groups still reads an existing `DeclaredMarker.haplotype` declaration, so an
  already-saved phase-sensitive group keeps working but cannot be newly declared.

## Verification

`bun run test` (Vitest), `bun run typecheck` (tsc --noEmit), `bun run build`, `cargo test` (the Rust
cross-check against the TypeScript fixtures), `cargo clippy --all-targets -- -D warnings`, three
headless-Chrome passes over the built app — `check-app` for rendering and layout,
`check-interactions` for interaction, `check-tabs` for the tab strip, the saved-chart rail and
the edit guard — and the schema check (`web/scripts/check-schema.mjs`, validating the solver
payload and the pedigree exports against the two JSON schemas).

## The review-and-automation pass

Six independent read-only reviews (Rust core, TypeScript parity, UI, genomics,
Wasm wire format, build/CI) ran against the whole tree. Every finding was
re-checked against the code before a change; the fixes below are the confirmed
ones.

### Semi-automation added

- **Quick add** (`utils/quickAdd.ts`, `components/QuickAdd.tsx`) - pedigree
  shorthand with a live preview; unresolvable parent names are warnings.
- **PED import** (`utils/ped.ts`) - the six-column table, validated like JSON
  import; the app's own PED export round-trips.
- **Mendelian consistency** (`genomics/mendelian.ts`, `components/MendelianPanel.tsx`)
  - every autosomal call checked against the recorded parents' calls.
- **Pedigree vs genotypes** (`engine/consanguinity.ts` `kinshipLookup`,
  `genomics/qc.ts`) - KING kinship beside pedigree kinship, with a prompt when
  they disagree.
- **Next-observation advisor** (`engine/advisor.ts`, in the Inspector) - exact
  one-model re-solves score which unrecorded phenotype would separate the model.
- **Gene-informed model chips** - the modes the dataset's genes point at, in the
  Inheritance workspace.

### Fixed in this pass

- A stale checked-in Wasm artifact (rebuilt, and the source/artifact order is
  now part of CI hygiene).
- The report cache was not scoped to its tab, and the backend was not part of
  the solve key.
- The solver worker could reject and leave the chart with no report; it now
  falls back to the main thread.
- CI: the wasm32 target was missing in the Rust job, Node 20 could not run the
  browser checks (WebSocket) or vitest 5, and the wasm-bindgen CLI was unpinned.
- The three Chrome checks (app, interactions, tabs) were stale or flaky: footer text, `pagehide`
  re-persisting the tab store after a "clear", and vacuous assertions.
- Kinship recursion gave half the right value for an ancestor-descendant pair
  when the ancestor had parents; it now expands the younger side.
- Wire format: malformed couple pairs are skipped as documented, empty parent
  ids are ignored as the TS engine does, and `1.0` reads as the integer 1.
- Genomic import: indel genotypes are stored unambiguously, repeated marker
  rows resolve against the stored marker, shared VCF ids are kept, the CSV
  formula guard is undone, and metadata columns no longer become samples.
- UI: person ids are never reused, a report is tagged with the selection it was
  solved for, dosage tables are keyed by marker, the active tab is persisted,
  undo restores a chart's family/workbench identity, and stale link ids are
  dropped.
- Engine (both implementations): a parental role fixes sex for the genotype
  space and prior; offspring risk uses the recorded role; a ruled-out mode gets
  no model-posterior weight; factor-size arithmetic saturates instead of
  wrapping; the locale-dependent assignment count is gone.

### Known limits recorded, not changed

- Likelihoods are multiplied in linear `f64` space first; below `z <= 1e-300`
  the same factor graph is re-eliminated in log space, so an extreme pedigree
  keeps a finite likelihood instead of reading as ruled out (see
  `docs/architecture.md`, Numerical limits).
- `validAssignments` is an `f64` count: exact only below 2^53 (the Rust port
  stores the rounded value in a `u64`); both engines print `> 9e15` above it.
- Marker and call keys are scoped per chart with length-prefixed ids in
  `genomics/store.ts`: the same rsID imported with different REF/ALT in another
  chart no longer overwrites the first chart's alleles, and separator text in
  ids cannot build the same key. Pre-scope rows and old `::` keys stay readable;
  scoped rows (old or new key format) are cleaned up with their chart, while
  pre-scope markers remain visible to every chart.
- The store's marker-id search caps its collect set, and says so: the result
  carries `truncated: true` when the cap cuts it (`storeScope.test.ts`).
- A failed localStorage write is no longer silent: `utils/persist.ts` records
  which store failed (`tabs`/`families`), and the app surfaces it.
- The JSON Schema is validated in CI (`web/scripts/check-schema.mjs` checks the
  solver payload the engines produce and the pedigree exports) and on import:
  `parsePedigreeFile` runs `schema/pedigree.json` through the shared validator
  in `utils/schemaValidate.ts` before accepting a chart file.

## Reusable genomic datasets

Dataset records are keyed by their own id, the master calls and markers are
stored once with sample labels, and a per-chart `DatasetAttachment` holds the
sample-to-person mapping. `listDatasets`, `getDataset`, `attachDataset(id,
mapping)` and `detachDataset` read and share the library, and the Genomics
workspace has a library browser that attaches one to the current chart with a
mapping, detaches it, or deletes it.

The library lifecycle is explicit now: `deleteDataset(id, {detach})` refuses
while a chart holds the dataset (unless detaching from those charts is
confirmed), `gcDetached` removes only unused records, and the library header
reports browser storage and offers persistent storage.
`DatasetRecord.storedBytes` records the size at import; older records say it
was not recorded. IndexedDB is at v5 (the attachment datasetId index; v4 data is kept
and migrated in place, memory backend included).

What remains: content hashing (ids are generated, so importing the same file
twice creates two records), and the storage cost of materialising a chart's
rows from the library copy.

# Code review — 2026-12-14

Method: the `requesting-code-review` skill from `~/.hermes` (Steps 1–6; Steps 7–8 skipped —
no fixes applied, this is a report). Baseline gates run first on the dirty tree, then three
independent reviewers (TS↔Rust contract, state/persistence, rendering/security) with the
skill's data-contract clause, then every load-bearing finding re-verified by hand.

**Baseline (uncommitted tree, HEAD `1641e01` + 6 modified files): all green.**
790/790 Vitest (67 files) · 65/65 cargo tests · clippy `-D warnings` clean · `tsc --noEmit`
clean. There is a dirty tree: `App.tsx`, `Inspector.tsx`, `LibraryRail.tsx`,
`PedigreeCanvas.tsx`, `styles.css`, `genomics.css` (+323/−162). Reviewing a green-but-dirty
tree is exactly the skill's "latent bug" case: nothing below is a red test.

Overall: this codebase is unusually well-hardened (seven review rounds show). **Zero
security-critical findings** (no secrets, no eval/innerHTML additions in the diff, sanitiser
is a real allowlist, SVG/CSV exports escape by construction). What remains clusters in four
places: (1) divergent reader normalizers, (2) a handful of hostile-input bounds nobody owns,
(3) one silent solver-evidence divergence, (4) the uncommitted diff itself.

Legend: **Fix** = behaviour bug or data-loss risk · **Rewrite** = needs restructuring ·
**Polish** = cleanup/consistency.

---

## Fix — behaviour bugs & data-loss risks

### F1. PED import never checks parent cycles (docs claim it does)
- `web/src/utils/ped.ts` — zero cycle logic; `ped.test.ts` has no cycle case. JSON import
  checks (`export.ts:280-299`); README promises PED gets "the same validation (ids, parents,
  cycles, same-sex couples)".
- Effect: a cyclic PED imports, generations collapse to 0 (`layout.ts:38` visiting-guard),
  chart garbles, solver emits numbers behind a warning instead of refusing.
- Fix: extract the cycle check from `export.ts` into a shared helper both importers call;
  add a cyclic-PED test.

### F2. `generation: 1000000000` in an imported file freezes the tab — and can poison the saved tab
- `web/src/utils/export.ts:243` passes `generation` through unvalidated →
  `web/src/engine/layout.ts:52-55` accepts any finite number →
  `layout.ts:99-101` `Array.from({length: maxGen+1})` during render → OOM/ErrorBoundary.
  The pagehide flush can then persist the poisoned tab, so it crashes on every boot.
  Same missing cap on the storage path (`families.ts:153-156`).
- Fix: clamp in `computeGenerations` to `[0, persons.length]` (layout must never trust the
  field), and validate integer range in both importers.

### F3. `readTabs` trusts stored tabs verbatim — corrupt `genped.tabs.v1` crashes boot permanently
- `web/src/utils/tabs.ts:330-341`: `persons: tab.persons` unvalidated (a `null` entry throws
  in render), `couples` verbatim (non-string entries throw in `coupleFromKey`), `config`
  raw-spread, `focusedMode`/`overrides` unchecked. The families reader normalizes all of
  this (`families.ts:128-198`); even `sheet` is validated in the same function
  (`tabs.ts:353-359`).
- Fix: run stored fields through the same normalizers as families (see R2).

### F4. The phenotype advisor silently re-solves *without* declared marker evidence
- `web/src/engine/advisor.ts:43-53` builds `{persons, config, couples, target_modes}` and
  calls the TS engine directly — no `marker_evidence` parameter exists. `Inspector.tsx:217`
  passes four args.
- Effect: with markers declared, the chart verdict includes them and the advisor's
  "record II-1 as affected → Compatible" does not. The two can flip in opposite directions —
  advice computed on different evidence than the screen shows.
- Fix: thread `evidence.records` into `phenotypeAdvisor` and include `marker_evidence` in
  the re-solve payload; test that a declared marker changes the top suggestion. Minimum:
  annotate/disable the panel while markers are declared.

### F5. Drag-and-drop bypasses the notebook sanitiser (paste doesn't)
- `web/src/components/Notebook.tsx:217-227` sanitises paste via `execCommand('insertHTML')`;
  there is no `onDrop` handler anywhere in `components/`. HTML dragged into the
  `contentEditable` lands unsanitised and live until the next commit (250 ms debounce) — a
  dropped `<img onerror>` executes on insertion.
- Fix: mirror `onPaste` — `onDrop` + `preventDefault()` + insert sanitised HTML.

### F6. Escape does not close four dialogs the shortcuts sheet says it closes
- Global handler early-returns while any dialog is open (`App.tsx:2612`, verified).
  `QuickAdd.tsx`, `ShortcutsDialog.tsx`, save-prompt/rename/link modals in `App.tsx` define
  no Escape handler. But `ShortcutsDialog.tsx:21` advertises "Esc — close a dialog or menu".
- Fix: add Escape to those four (ideally via `useDialogFocus`, R3) or correct the sheet text.

### F7. Person id `"0"` imports via JSON but is silently destroyed by PED round-trip
- `relationships.ts:23-27` (`personIdProblem`) rejects `|` and whitespace but not `"0"`.
  PED export (`export.ts:133-140`) writes it literally; the PED reader treats `"0"` as
  missing (`ped.ts:18-19`) — the person's own row fails re-import, parent links to it drop.
- Fix: reject `"0"` in `personIdProblem`.

### F8. Import dedup matches on title only — a different file with the same name is discarded
- `App.tsx:2379-2384`: `tabs.find(t => t.title === title && !t.familyId)` → focuses the old
  tab, never reads the new file. Verified.
- Fix: compare content, or always import as a new tab.

### F9. Evidence-configuration save reports success when the write failed
- `web/src/genomics/evidenceConfigurations.ts:131-170`: `writeStore` swallows quota/blocked
  errors; `saveEvidenceConfiguration` returns the config regardless; the wizard announces
  `Saved "…".` unconditionally. Its sibling `configurations.ts` throws honestly.
- Fix: return a boolean (like `persistFamilyStore`) and let the wizard say so.

### F10. Tabs have no cross-window merge — two windows clobber each other's tab strips
- Only the families key has a `storage` listener (`App.tsx:403`); tabs persist as one whole
  array (`tabs.ts:454`). Window B's next persist erases window A's unsaved draft tab from
  storage; if A crashes before rewriting, it's gone.
- Fix: `storage` handling for `genped.tabs.v1` (merge by tab id) or per-tab keys.

### F11. Bayes-factor wording contradicts the stated honesty policy
- `web/src/engine/bayes.ts:104` says "decisively less likely than the best model" (≤ −2
  log₁₀BF, deliberate per the `:90-94` comment). README:152 says the wording "stops at
  'strongly less likely' and never implies a diagnosis".
- Fix: align them — cap at "strongly" per the README, or own the Jeffreys bands in the docs.

### F12. Two quadratic scans in genomic import (hostile-file DoS)
- `genomics/import.ts:481`: marker-ID collision scan is `[...seen.values()].some(...)` over
  every prior marker — O(n²) on a crafted file repeating one ID (~1.2 s at 20k rows in
  simulation, worse toward the 100 MB cap). `:718` `samples.includes()` per row likewise.
- Fix: a `Set` of variant keys and a `Set` for sample dedup alongside the maps.

### F13. Three plain-object `__proto__` keying bugs amid exemplary null-prototype discipline
- `genomics/import.ts:969` (`suggestion[sample]` — a sample named `__proto__` silently
  vanishes), `EvidenceWizard.tsx:290` (same with marker IDs), `useGenomics.ts:134/680`
  (pre-load read returns `Object.prototype` as a "summary").
- Fix: `Object.create(null)` at the three sites.

### F14. Rust `strides_of` multiplies unchecked — the saturating guard has a hole
- `solver-core/src/peeling.rs:156-164` uses plain `*`; its sibling `size_of` saturates.
  Elimination paths cap-check before calling, but `build_factor`/`build_log_factor`
  (`:173-174`, `:317-318`) call it with no limit check. Unreachable today (scopes ≤3,
  cardinality ≤5), but in release (opt-level z, LTO) an overflow wraps silently → short
  strides → out-of-bounds indexing instead of the intended `FactorTooLarge`. This is the
  one place the "saturating arithmetic" claim (`docs/architecture.md:244-246`) isn't enforced.
- Fix: saturating multiply in `strides_of`, mirroring `size_of`; one synthetic-scope test.

### F15. Recursive parent-cycle detection on both engines — deep pedigrees overflow the stack
- Rust `validate.rs:408-437` and TS `genetics.ts:977-994` both recurse over parent links
  with no depth bound. Byte caps bound file size, not persons or lineage depth: a
  10,000-generation chain (~1 MB JSON) recurses 10,000 deep — JS throws `RangeError`
  (caught, fallback banner), wasm32 aborts the module and kills the worker. Different
  failure per backend is itself a parity break.
- Fix: iterative explicit-stack DFS on both sides (~15 lines each), or a persons/depth cap
  at import with a clear refusal.

### F16. No panic hook in the wasm module; the doc comment overstates the guarantee
- `solver-core/src/lib.rs:71-86`: only parse errors become `Result`. Any panic in
  `analyze_pedigree` traps as opaque `RuntimeError: unreachable`; the TS boundary catches it
  and falls back, but with zero diagnostics. `lib.rs:55-56` claims it "can never take the
  module down". README Roadmap item 2 promises a panic hook that was never installed.
- Fix: `console_error_panic_hook` (or a logging `set_hook`) behind a once-guard; correct
  the comment; split remaining Roadmap item 2 work honestly.

---

## Rewrite — structural problems behind the fixes above

### R1. `App.tsx` is a 3,867-line monolith (the tangle the diff extends)
Owns boot reads, both stores' sync effects, solver orchestration (5 refs, `:645-968`),
history, all editing ops, import/export, lease/release orchestration (`:1664-1741`, only the
pure `planRelease` half is unit-tested), and ~1,000 lines of JSX. Four interacting
family/tabs writers (storage effect `:375-405`, persist effect `:411-447`, reconcile effect
`:1120-1145`, `saveTabAsFamily :1397-1513`) make every F-class bug above a "which writer?"
question. Extract, in dependency order: (a) persistence hooks (tabs + families), (b) history
hook, (c) solver orchestration hook, (d) lease orchestration. Also two parallel mutation
paths exist — ref-based `commitChart` (`:1280`) and closure-based `commit` (`:1310`, reads
render-scope `persons`, the stale-closure risk the former was built to avoid). Delete one.

### R2. Four divergent person normalizers — the root cause of F1, F3, F7
Person-shape validation is reimplemented in `families.ts:128-162`, `tabs.ts:330-341`,
`export.ts:233-249`, `ped.ts:66-75`, each with different strictness; couple-key formatting
likewise four times (`relationships.ts`, `export.ts:159-183` — despite already importing
from `relationships` — `families.ts:164-183`, `ped.ts:120-123`). Every missed normalisation
(F1's cycle check, F3's verbatim read, F2's `generation` cap) is this divergence surfacing.
Fix: one `normalizePerson` / `normalizeCouples` with an explicit strictness parameter, used
by every reader (storage, JSON import, PED import, tabs).

### R3. Three focus-trap implementations
App-shell trap keyed on `.family-modal`/`.gx-dialog` class selectors (`App.tsx:2513-2581`),
`useDialogFocus` (`utils/dialogFocus.ts:59-110`), and a hand-rolled copy in EvidenceWizard
(`:393-422`). Consolidate on `useDialogFocus`; the class-selector coupling breaks silently
the first time a dialog forgets `.gx-dialog`. F6's missing Escape handlers live here too.

### R4. `schema/pedigree.json` describes the solver wire format, not the file format
Downgraded from MUST: the schema *is* validated in CI (`check-schema.mjs` checks fixtures +
`toPedigreeFile` output for every preset). But it includes wire-only fields
(`marker_evidence`, `target_*_id`) never present in exports, so (a) a schema-valid file
carrying `marker_evidence` imports with the evidence silently discarded
(`export.ts:333-349`), and (b) the importer accepts what the schema forbids (non-integer
`generation`, non-finite config numbers — only `founder_inbreeding` is finite-checked).
Fix: split wire vs file schema, or strip+warn on wire-only fields at import; validate
`generation` range in the importer (F2).

### R5. Mode tables duplicated TS↔Rust with fixtures as the only lockstep
Genotype spaces/priors/transmission in `genetics.ts:93-196,260-303` and `modes.rs:15-365`;
rule sentences in `types/genetics.ts:245-294` and `model.rs:63-84`; five constants
(`MAX_RELAXATIONS`, `MAX_PAIR_SEARCH_SIZE`, `MAX_FACTOR_ENTRIES`, `UNDERFLOW_FLOOR`,
`MAX_EXACT_ASSIGNMENTS`) verified equal today but enforced nowhere. Drift shows up first as
"same pedigree is `TooComplex` in one engine, solved in the other" with no fixture at the
boundary to catch it. Rust `presets()` (`presets.rs:43`) is a second, unused preset table
(exported in `lib.rs:51`, never exposed through wasm). Fix: generate one side from the
other (or a shared JSON both consume); at minimum a CI step diffing the five constants.
Delete or wasm-expose `presets()`.

### R6. `styles.css` (5,240 lines): dead rules + conflicting duplicates, no boundary to notice them
Verified dead after this diff: `.verdict-note` (its only tsx use was deleted by the diff),
`.case-head/.case-tag/.case-tag-line/.edited-tag`, `.family-bar/.family-picker`,
`.chart-history`, `.topbar-context/*`, `.legend-block`, `.preset-list`, `.library-foot`
(~15 groups, zero tsx references). Conflicting duplicates: `.mode-row:hover`/`.is-focused`
defined twice (`:2081/:2136`, `:2085/:2140` — the later block silently wins, muddying the
hover/focus intent), `.gx-empty-actions` in both files with load order deciding the winner.
No forced-colors rules for `gx-*` elements (Bayes bars/status chips lose encoding in
Windows High Contrast; `styles.css:3718` has the pattern, `genomics.css` doesn't). Print
stylesheet misses `.gx-dialog-backdrop` — printing with a wizard open prints the modal.
Suggested split: `tokens.css` / `shell.css` / `canvas.css` / `inspector.css` /
`dialogs.css`, keeping `genomics.css` for `gx-*`.

### R7. Wasm freshness is enforced in CI but invisible locally
Verified (git timestamps, correcting the mtime alarm): the committed blob (`33b518d`) *was*
built from current production sources — the only post-blob `solver-core/src/` change
(rounds 6–7) is +85 lines inside `#[cfg(test)]`. CI rebuilds + diffs, so production is safe.
But `npm run dev` never rebuilds or warns: edit `solver-core/src/`, run dev, silently get
the old solver. `solverVersion()` (`wasm/engine.ts:35-37`) exists, is called by nothing, and
returns static `"0.1.0"` — it cannot detect staleness. Fix: `predev` freshness check
(rebuild if cargo present, else warn), or stamp `version()` with a source hash and show it
in the footer. Delete the export if neither.

---

## Polish

- **Selection-completion divergence** (`genetics.ts:1367-1375` vs `inference.rs:1107-1116`):
  when a factor-cap refuses a *selection* query, TS keeps the base verdict with sections
  nulled; Rust's fused solve reports `TooComplex`. Same input, different `status` per
  backend. Mitigated (Inspector surfaces `truncated`), but pick one semantic and document it.
- **Randomise `newDatasetId`** (`genomics/store.ts:98-101`): `ds-<base36 ms>-<per-load sequence>`
  resets on reload; two windows importing in the same millisecond collide and the second
  `replace()` overwrites the first's master rows. Every other id generator uses
  `randomUUID`. Also `ensureAttachment` (:1133-1157) reads/writes in separate transactions —
  concurrent loads mint two ids and orphan a dataset record; check inside the write tx.
  And `open()` memoizes only after awaiting (:1000-1001) — concurrent first calls leak a
  duplicate connection.
- **History coalescing is wall-clock, not gesture** (`App.tsx:1259`): same key + <700 ms
  sliding window. A drag pause >700 ms splits one drag into multiple undo steps (README
  promises one step); all sliders share key `'config'` so two slider pulls within 700 ms
  merge and revert together. Coalesce by pointerdown→pointerup session, per-control keys.
- **`searchMarkerIds` swallows cursor errors** (`store.ts:1864,1901`): resolves with partial
  results and `truncated: false`.
- **Rename/pin/delete toasts claim success before the write lands** (`App.tsx:1939-1960`) —
  on quota failure the user sees "Deleted" plus a separate storage banner. Route through
  the checked persist like `saveTabAsFamily`.
- **No person-count cap**: the 100 MB file cap is the only bound — a ~1 MB PED
  already yields thousands of SVG nodes and an unusable chart. Cap persons with a clear
  refusal message (`App.tsx:2349`).
- **Dead code**: `loadTabs`/`loadFamilyStore` footguns with no production callers
  (`tabs.ts:436-439`, `families.ts:476-485` — rename `*ForTest` or delete); unused
  `IconMore`/`IconFocus` (`icons.tsx:152,205`), `DosageObservation`, `solverVersion`;
  `GenomicImport.tsx` is a 21-line pass-through earning nothing; Rust `presets()` (R5).
- **No ESLint**: 8 `exhaustive-deps` suppressions sit unchecked (`App.tsx:446,1114,1144,1168`,
  `GenomeWorkspace.tsx:147`, `EvidenceWizard.tsx:269`, `ImportWizard.tsx:185`), plus two
  effects that re-subscribe every render (chart wheel `PedigreeCanvas.tsx:494-504`, global
  keydown `App.tsx:~2590`). Each suppression has a plausible comment; nothing enforces them.
- **`deceased`/`generation` are wire fields Rust deserialises but never reads**
  (`model.rs:110,115-116`); `generation: 1.5` drops to null on the wasm path but rounds in
  layout (`layout.ts:51-52`) — same payload, different display per backend. Document as
  "carried, not solved" or drop from the solver payload.
- **`Person.sex` unguarded by the sanitiser** (`sanitise.ts:59-72`): an unexpected value
  (`"male"`, `"M"`) rejects the whole payload in Rust (no serde default on `Sex`) and
  retires wasm for the session. Unreachable from the UI; one-line guard mirrors the twin
  treatment. Same for unknown `target_modes` members.
- **`clampZoom` propagates NaN** (`engine/zoom.ts:12-14`): `Math.min/max` with NaN is NaN
  and would poison the viewBox permanently. One-line `Number.isFinite` guard; also the pan
  long-press timer isn't cleared on unmount (`PedigreeCanvas.tsx:438-442`).
- **Wording/consistency**: "Verdict" column header in `QcPanel.tsx:150-161` (its own file
  and README promise "never verdicts"; the sibling table already says "Reading");
  `.status` chips convey verdict by colour + `title` only for screen readers
  (`Inspector.tsx:1301-1308` — add per-chip `aria-label`); canvas node `aria-label` omits
  the marker overlay (`PedigreeCanvas.tsx:835-837`); `InheritanceWorkspace.tsx:598-608`
  clickable `<tr>` rows lack button semantics (Inspector's real `<button>` is the pattern).
- **Defence in depth**: CSV formula guard (`csv.ts:22`) covers `= + @ -` but not `|`/`%`
  leads some spreadsheet locales treat as DDE triggers; `parsePosition` accepts >2⁵³
  integers that lose precision (`import.ts:205-211` — reject non-safe integers like
  `peeling.ts:165` does); `<script/>` in notes leaks its body as visible text instead of
  dropping it (`noteHtml.ts:212,274` — inert, just surprising).
- **Stale docs**: `docs/peeling-migration.md` claims "All 66 TypeScript tests" (now 790);
  `architecture.md:158-165` says sliders are outside history (they're in it); `work-plan.md`
  known-limits partially superseded; README Roadmap item 2 lists done work as to-do (F16).
- **Missing tests**: no cycle case in `ped.test.ts` (F1); no SVG-export escaping test —
  safe by construction (`XMLSerializer`), but lock it in; v1→v3 IDB migration has no seed
  (v4→v5 verified); `clampZoom` NaN case.

---

## The uncommitted diff (6 files, +323/−162) — reviewed fresh

A header-compaction pass: case blurb onto the owner line, case note moved into the
inspector column, verdict strip pinned to one line, mode rows rebuilt as a two-row grid
with the posterior bar spanning the row, roving-tabindex canvas keyboard model, mobile
reading order swapped (inspector before library), empty library hidden on mobile, type
ramp comments. Mostly careful work. Issues:

1. **CSS cascade bug** — `.mode-tail { grid-column: 3 / -1 }` (`styles.css:2041`) spans to
   the last line, but `.mode-tail` is itself a 2-track grid (`112px 52px`), so the
   `position:absolute; width:1px` `.status-label` (visually-hidden at ≤1320px) positions
   against... the nearest positioned ancestor — `.status` is `inline-flex`, not positioned —
   so it anchors to some ancestor up the tree. Today the net effect is "hidden anyway," but
   the intent (icon-only chip) is not what the CSS says. Give `.status` `position: relative`
   in that breakpoint, or scope the hide to `.mode-tail .status-label` with its own anchor.
2. **Roving tabindex fights the mouse** — `onFocus={() => setFocusId(person.id)}` records
   every *mouse* focus too, so after clicking person B, `focusId` stays B while the
   keyboard roving stop remains B even after selecting A by click (selection doesn't reset
   `focusId`; only `rovingId`'s fallback chain prefers `focusId` over `selectedId`). Tab
   back into the chart lands on the last-clicked node, not the selected one. Also every
   node focus triggers a React state update + re-render of the canvas. Track keyboard focus
   only (e.g. set `focusId` in the keydown handler, not `onFocus`), or clear it on select.
3. **Layout-shift risk at 768px** — verdict strip is now `nowrap` + `overflow:hidden` with
   `.verdict-mode` ellipsized (`flex: 0 1 200px`); at 320px the counts span can't shrink
   (`white-space: nowrap`), so the strip clips counts instead of wrapping. Verify at 320/390
   (the README claims those widths are verified — re-verify after this diff).
4. **Dead CSS created by the diff** — `.verdict-note` and `.case-head` loses its only
   consumer; `.case-head` rules now orphaned (R6 list). Delete in the same commit.
5. **`.library.is-empty { display:none }` on mobile** — hiding the *only* path to saved
   charts behind "nothing saved yet" is defensible, but a user with saved charts in another
   window (library empty here) loses the rail entirely with no way back. Consider a
   collapsed rail instead of `display:none`.
6. The rest — grid restructure, `allSixFit` footnote relocation (`Inspector.tsx:250-256,991`),
   status-label spans, fs ramp — is sound; the `--accent` fix for `.processing-note`
   (was 1.04:1) is a genuine improvement.

---

## Checked and clean (verified by reading, not just green tests)

- **TS↔Rust payload/report parity**, field by field both directions — including
  `marker_evidence` (`likelihoods` −1-encoding, `error_rates` override filtering),
  `founder_inbreeding` null-off semantics, couple leniency, `-Infinity` log-likelihood
  round-trip (Rust `null` ↔ TS restore), ≥2⁵³ `validAssignments`, zero-likelihood models
  (never NaN), the 1e-300 underflow floor identical on both sides.
- **Worker protocol**: three independent stale-result guards (baseHash, selectionHash,
  sequence counter), request-id monotonicity, queue deadlines with worker replacement,
  deadline abandonment refusing main-thread re-run.
- **Notebook**: allowlist sanitiser (21 tags, colour-only styles, data-URL images,
  drop-content elements), commit on blur/close/Escape/switch/unmount/pagehide, idempotence
  + linear-time property-tested. No script/handler/`javascript:` breakout found.
- **Exports**: SVG via `XMLSerializer` on a React-built DOM (labels escape by construction);
  CSV formula-injection guard incl. leading-whitespace deception, RFC-4180 quoting,
  `#`-header `oneLine` protection; filenames via `slug()` + `download` property; gzip-bomb
  streaming cap with `reader.cancel()`.
- **Persistence core**: families unreadable≠absent boot protection, tombstone/lease TTL
  interplay documented, IDB mutations single-transaction with `finished()` awaited, quota
  errors propagating on the main save path, notebook-flush coverage complete.
- **Canvas/a11y**: zoom bounds, sheet clamping, `pointercancel` handling, roving-tabindex
  model (modulo diff issue 2), live regions, focus rings, reduced-motion, print stylesheet
  (modulo R6's backdrop gap).
- **CI**: coverage thresholds enforced (not just promised), fixture-freshness diff,
  schema check, wasm rebuild+diff, three headless-Chrome app checks. Pages deploys only
  CI-green commits, at the exact validated SHA.

## Deliberately set aside

- Performance of the conflict search (`MAX_RELAXATIONS` × full peel) on 50+ person
  pedigrees — bounded by worker deadlines; correctness unaffected.
- The hidden haplotype engine behind `advancedFlags` — documented as intentionally
  unexposed because import canonicalisation destroys phase; flag handling read, consistent.
- Deep-recursion in the JSON import cycle check — throws `RangeError`, caught, shown as an
  error notice; user-visible, not silent (unlike F15's wasm abort).
- Live browser rendering (forced-colors appearance, print pagination) — assessed
  statically; no browser was run for this review.

---

**Verdict: mergeable core, fix-list before more features.** The fix items above are mostly
small (F1/F2/F3/F5/F7 are each <30 lines plus tests); R1/R2 are the structural work that
prevents the next round of the same bugs. Nothing here needs a rewrite of the solver,
store, or sanitiser — they are the well-built parts.

---

## Swarm-loop addendum (2026-12-14, Steps 0–1)

All F-items fixed and committed (`780c9c4`, `d479309`; 894 tests). Two adversarial
review cycles followed. Cycle 1: 8 attacker findings + 11 reviewer logic errors — all
fixed. Cycle 2: prior 9 defects verified fixed; 4 fresh errors — fixed. Final re-review:
3 sibling gaps remain, carried as residue into Step 3 (skill caps auto-fix at 2 cycles):

- **S3-1** Non-handler `setTabsNow` paths (sheet-fit patchTab effect, family-reconcile)
  still flip `mergeWriteBack.origin` to 'local' after a merge arms suppression → next
  persist can resurrect a tab closed in another window. Fix: don't flip origin for
  non-chart patches, or re-arm suppression after such effects.
- **S3-2** `persistTabsNow` never re-reads storage synchronously (unlike the families
  persist effect) — trusts the async-updated `tabsUnreadable` flag; a pagehide/debounce
  flush racing another window's over-cap write can overwrite the protected entry.
  Fix: mirror the families pattern (`readTabsFrom` + `storeReadProtected` before write).
- **S3-3** Keyboard move sessions end only on arrow keyup; window blur while holding
  Shift+Arrow loses the keyup → session stays open. Fix: blur/visibilitychange fallback
  in the sessions effect. (Also: arrow keyups from text inputs shouldn't split an
  in-progress pointer-drag step — check the target.)

These close in Step 3's requesting-code-review cycle with fresh fixers + re-review.

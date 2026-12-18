# Code review — 2026-12-18

Method: 20 parallel review subagents, one lane per module cluster (4 Rust solver, 4 TS engine/wasm,
4 genomics data layer, 3 utils, 5 components). Each lane read its files fully and cross-checked
against types, callers and tests. Findings below are as reported per lane, deduplicated only where
two lanes describe the same root cause (noted inline). Severities: HIGH > MEDIUM > LOW; no CRITICAL
was reported. Several findings were verified dynamically (store findings executed against
fake-indexeddb; import/mapping bugs probed with crafted files; peeling fuzzed against a brute-force
oracle; Rust fuzzed with 40,000 malformed pedigrees) — noted where applicable.

Totals: 8 HIGH, 42 MEDIUM, 76 LOW.

---

## HIGH

1. **web/src/components/Inspector.tsx:1607** — Founder-inbreeding number input commits a clamped
   number on every keystroke. Typing `0.5` collapses at `0.` (re-rendered as `0`), the next digit
   becomes `05` and clamps to `1`, silently storing F=1. Clearing stores F=0; unchecking then
   rechecking discards a typed value and resets to 0.0625. Fix: local draft string, parse/clamp on
   blur/Enter, ignore empty, keep last value across the checkbox.

2. **web/src/genomics/store.ts:1574** — `gcDetached` collects pending pre-library records. Only
   attachment rows protect a dataset, but the legacy record (`ds-current`) and records still at a
   chart's scope key have no attachment until first load, so "delete unused" (no age window) deletes
   them while their calls/markers stay behind. Verified: `ds-current` and `chart-b` deleted;
   `legacy()` returns null; chart reloads with `dataset: null` and empty summaries. Fix: skip
   pending pre-library records until their scope's calls are gone. Memory twin at :769.

3. **web/src/genomics/store.ts:1274** — Lazy upgrade re-keys a pre-library record and writes an
   attachment but never seeds `datasetCalls`/`datasetMarkers` from the chart's rows, so the library
   copy is empty; `detachDataset` (documented to keep "the library record and its rows") then
   deletes the only copy and every later `attachDataset` throws "has no stored calls to attach".
   Verified end to end. Fix: seed master rows inside the upgrade transaction, or seed in
   `detachDataset` before dropping rows. Memory twin at :615.

4. **web/src/genomics/formats.ts:101** — Multi-member gzip (BGZF, i.e. almost every real `.vcf.gz`
   from bcftools/tabix) is rejected: `DecompressionStream('gzip')` stops at the first member and
   treats the rest as trailing junk (verified in headless Chrome and Node), producing a misleading
   "could not be decompressed" error. Fix: decompress member by member (BGZF BSIZE in the BC extra
   field gives block boundaries) or use a library that handles concatenated members; add a
   two-member test.

5. **web/src/genomics/import.ts:688** — A second `#CHROM` header inside the file is skipped as a
   comment, so records of a concatenated VCF are matched against the first header's sample columns
   and silently attributed to the wrong person (probe: S2's `1/1` stored as S1's call). `cat a.vcf
   b.vcf` is a common mistake and nothing detects it. Fix: after the first header, refuse (or
   restart) on another `#CHROM` line.

6. **web/src/genomics/mapping.ts:467** — In the plain-dosage branch, any value `dosage()` accepted
   that is not exactly 0 or 1 becomes ALT/ALT. `dosage()` (:385) admits every real in [0,2], so a
   0.5 or 1.5 dosage is stored as a *Called* homozygous ALT instead of missing (probed: `1:100:A:G`
   with 0.5 → `GG`). Fix: require `Number.isInteger(value)` in `dosage()`, or return unreadable for
   non-integers.

7. **web/src/utils/tabs.ts:861** — A clean tab opened since the last write is silently closed after
   the first storage merge: callers refresh `syncedIds` from the merged strip (App.tsx:1876), so the
   next merge/persist sees the id in `syncedIds` but absent from storage and drops it
   (`takeLocal`, :977) while pruning its undo history. A dirty never-persisted draft is instead
   held back from storage forever (:905) and dies on reload. The merge cannot tell "closed
   elsewhere" from "never persisted". Fix: keep `syncedIds` to ids actually present in the persisted
   strip (track merged-only/held-back ids separately), or only drop local-only tabs whose id the
   previous persisted value listed.

8. **web/src/engine/peeling.ts:899** — The underflow fallback is gated only on the final `z`, so an
   intermediate product that underflows to 0 silently drops terms while `z` stays above
   `UNDERFLOW_FLOOR`. Repro: base(X)=1e-200, evidence(X)=1e-200, transmission(X|X)=1e200, child
   evidence(X)=1e200 weighs exactly 1, but base×evidence underflows first and never recovers; peel
   returns z=1e-16, logZ=-36.8, and the log pass never runs. Fix: detect underflow inside
   `multiplyMany` (product 0 while every input > 0) and rerun in log space, or normalize factors and
   carry a log scale.

---

## MEDIUM

### Engine / wasm boundary
- **web/src/engine/peeling.ts:700** — Unnormalized message/factor products can overflow to
  Infinity; Infinity×0 then yields NaN (or Infinity) beliefs and joint entries even though `z` is
  finite and no fallback runs. Repro: 2-person model, base [1e-200,0,1e-8], evidence 1e-200,
  transmission 1e200. Fix: per-table normalization or log scales; redo the query in log space when
  any table entry is non-finite.
- **web/src/engine/genetics.ts:880** — Twin parentage compares raw ids with `?? null`, so
  `mother_id: ""` counts as different from `null`/absent; an MZ pair with the same absent parents is
  warned about and its equality refused, silently modelling one zygote as two independent people
  (discordant XLR twins: logZ flips from `-Infinity` to `0`). Fix: normalize each side (`id ||
  null`).
- **web/src/engine/layout.ts:123** — Extra couple links can claim an already-paired partner:
  `partners.has(a)` and `partners.has(b)` are tested independently, so layout can draw b with a and
  split b's real couple, contrary to the documented "extra links only for people who would
  otherwise be unpaired". Fix: link only when both sides are free; always set both directions.
- **web/src/engine/layout.ts:117** — Shared-child pairing is one-sided when a parent has children
  with two partners: the first child sets m↔f1, a later child sets f2→m without m→f2, so `partners`
  is not an involution and which partner is drawn beside m depends on `persons` order. Fix: only
  record a pair when neither person is paired yet, or require `partners.get(partner.id) === p.id`
  before forming a unit.

### Genomics store
- **web/src/genomics/store.ts:1985** — Old-format marker rows (pre length-prefix) surface their
  composite storage key as the marker id (`markerId ?? row.id`): `searchMarkerIds('rs1')` returns
  `chart-oldkeys::rs1` and `runQuery` matches zero calls even though `markersByIds('rs1')` resolves.
  Verified; `markersForScope:1232` and `adoptLegacy:1750` propagate the composite id into master
  rows. Fix: strip the known scope prefix when `markerId` is absent.
- **web/src/genomics/store.ts:1173** — `open.onblocked` rejects, but the IDBOpenDBRequest keeps
  running: onsuccess fires on a settled promise (`resolve` no-op) and the connection is never
  closed, leaking a handle that causes spurious "blocked" failures for later upgrades; a retry also
  starts a second request. Fix: settled flag; close the database in onsuccess if already rejected.
- **web/src/genomics/store.ts:948** — Memory `adoptLegacy` re-keys rows without the mangled-row
  guard the IndexedDB path has (:1771): a legacy call with no markerId makes `scoped()` throw
  `TypeError` after `removeChartRows()` and `attachments.delete()` already ran, leaving the chart
  half-cleared. Verified. Fix: skip rows missing markerId/individualId before mapping.

### Genomics import
- **web/src/genomics/import.ts:1004** — Table markers are keyed by id only: one variant whose later
  rows leave the rsID cell blank becomes two markers (`rs1` and `1:100:A>G`) and its calls are split
  across them with no warning. Fix: variant-key → marker map; merge repeats by
  chromosome/position/ref/alt regardless of id.
- **web/src/genomics/import.ts:1049** — In a wide table a repeated marker row is discarded wholesale
  before its cells are read, so when the first row's cells were empty (stored as `Missing`) the
  second row's real genotypes are lost (probe keeps only `[S1, null, Missing]`). Fix: merge per
  sample, replacing a non-observational call with a `Called`/`LowQuality` one.
- **web/src/genomics/import.ts:231** — Delimiter detection reads only the first line: a TSV whose
  header labels contain commas ties or outvotes its tabs and is parsed as CSV; the user's explicit
  TSV choice is never passed to the parser (dropped in `useGenomics` before
  `parseGenomicFile`). Fix: feed the chosen format through; prefer tab on a tie when tabs exist.
- **web/src/genomics/import.ts:1010** — A repeated marker id naming a different variant
  (multi-allelic long tables reuse one rsID per ALT) is skipped together with its calls, losing
  whole samples' genotypes that the VCF path keeps under a disambiguated id
  (`parseVcf`:735-743). Fix: disambiguate and keep, as the VCF path does.

### Genomics mapping / validation
- **web/src/genomics/mapping.ts:252** — `suggestTable` proposes `wide` when only a sample column is
  detected, but `applyTableMapping:678` treats *either* sample or genotype as "long requested" and
  errors: a wide table with an `Individual` column cannot be imported using its own suggested
  mapping (probe: suggestion `wide`, apply "A long table needs both a sample column and a genotype
  column"). Fix: one rule in both places; a lone field is a warning, not a hard error.
- **web/src/genomics/mapping.ts:202** — An explicit empty samples map is read as "no override", so
  unchecking every sample column resurrects them all (`mergeMapping`), and for VCF keeps every
  sample (`applyVcfMapping:342`); the "No sample columns are mapped" error is unreachable from the
  wizard. Fix: distinguish absent from empty (optional field/flag). Related: ImportWizard.tsx:482.
- **web/src/genomics/validation.ts:59** — PLINK `.raw` metadata and dosage columns are reported as
  unmapped: a clean PLINK import warns "7 column(s) were not mapped: FID, PAT, MAT, SEX, PHENOTYPE,
  rs1_A, rs1_G" although they were consumed. Fix: have the PLINK path mark consumed columns, or
  report only columns the parser did not consume.

### Genomics evidence / hooks / QC
- **web/src/genomics/declaredEvidence.ts:225** — A haplotype declaration with fewer than two members
  is processed as an individual request, but its marker is excluded from `markersByIds` (filter
  `!request.haplotype`); every call is then rejected as "Marker haplotype:rs1 is not in the loaded
  dataset". `normalizeDeclaredMarkers` keeps a haplotype whenever `members.length > 0`, so a stored
  group that lost a member (or a 1-member legacy group) silently loses all its evidence. Fix: fetch
  markers for every request that did not become a group (`groups.has(index)`), or strip
  `haplotype` when `members.length < 2`.
- **web/src/genomics/useGenomics.ts:640** — `attachDataset` writes dataset/attachment/summaries
  without bumping `metaSeq`; `detachDataset`/`deleteDataset` do the same through `clearChartState`
  (:702/:745). An in-flight `refreshMeta` started before the action still passes `latest()` and can
  overwrite the view with the pre-action dataset — exactly the resurrection the `latest` comment
  says the generation exists to prevent. Fix: bump `metaSeq.current` before these writes, or call
  `refreshMeta` after them.
- **web/src/genomics/useGenomics.ts:319** — The mount/scope effect writes
  dataset/summaries/genotypes and library/storage without joining `metaSeq`/`sharedSeq`; a load
  started before a newer refresh/import/attach can resolve last and restore an older snapshot. It
  is the only reader outside both generation guards. Fix: capture the generation at effect start,
  drop the writes if it changed.
- **web/src/genomics/haplotypeEvidence.ts:210** — Any row with `phased === false` drops the whole
  person, including a `NoCall` row (no phase to violate) and homozygous calls (phase irrelevant);
  one missing genotype erases all of that person's haplotype evidence. Fix: check phase only after
  `readCall` and only for heterozygous calls; skip unreadable rows instead of poisoning the person.

### Utils / persistence
- **web/src/utils/export.ts:203** — `pedigreeExportBlockers` only checks id syntax, so
  `toPedigreeFile` can write a JSON file its own importer refuses (dangling `mother_id`/`father_id`,
  self-parent, same-sex parents, cycle). `normalizePersons` keeps dangling parent ids from stored
  charts; the PED writer degrades a dangling parent to `0` while the JSON writer keeps it verbatim,
  so the export reimports as an error. Fix: run the importer's structural checks (or a shared
  validator) before writing.
- **web/src/utils/export.ts:575** — `parsePedigreeFile` refuses `couples: null`, but
  `schema/pedigree.json` (`"type": ["array","null"]`) and `PedigreeInput.couples` both define null
  as "no couples"; a schema-valid file fails with "must be an array of partner pairs". Fix: allow
  null (`candidate.couples ?? []` already handles it); keep the refusal for strings/objects.

### App shell
- **web/src/App.tsx:4779** — Quick add drops the whole pasted family when no tab is open, yet closes
  the dialog and toasts "N individuals added." `commitChart` returns early when `activeTabId` is
  null (the last tab can be closed) and `quickAddPersonRefusal` passes because it only checks the
  cap. Fix: create a tab as `addPerson` does, or disable Quick add with no chart.
- **web/src/App.tsx:3081** — `addPartner` (and `addChild`, :3110) prefer the stored `person.generation`
  over `computeGenerations`, but that field is written only at creation and never updated when
  parent links change. After linking someone to parents, the new partner/child gets a too-low roman
  label and is laid out in a different generation row (layout keeps a couple in one unit only when
  both generations match). Fix: use `computeGenerations(persons).get(id) ?? 0` (or the max, as
  layout does).
- **web/src/App.tsx:2929** — `renameFamily` rewrites the tab's `title` and `baseline.title` but not
  its undo snapshots; the next Ctrl+Z spreads an old snapshot back, reverting the visible title
  while `familyId` points at the renamed family, and a later save writes the old title back. The
  adopted rename at :1944 has the same hole. Fix: rewrite title/baseline in every history entry,
  mirroring `saveTabAsFamily`'s `withBaseline` pass.
- **web/src/App.tsx:1987** — The sheet auto-fit effect runs on every `persons` change, including
  undo, so undoing a deliberate "grow chart" immediately re-grows the sheet whenever the people
  still don't fit. `sheet` is in `Snapshot` specifically so growing is undoable, but this
  out-of-history patch puts the space back and Ctrl+Z appears to do nothing. Fix: suppress auto-grow
  for snapshots applied by undo/redo, or only grow for people added after the last layout.
- **web/src/App.tsx:2201** — After a gesture's session ends, `pushHistory` still coalesces through
  the 700 ms window, so two drags (or Shift+Arrow nudges) of the same person <700 ms apart become
  one undo step. `endMoveSessions`/`endHistorySessionKey` remove the session on pointerup/keyup, but
  History's `lastKey`/`lastAt` remain, so the next gesture's first move merges into the previous
  entry, contradicting the FIX-C 1 comment. Fix: clear `lastKey`/`lastAt` when a session ends.

### Inspector
- **web/src/components/Inspector.tsx:439** — `hasEvidence` ignores declared marker evidence: with
  markers and no recorded phenotype the engine still moves model posteriors (verified AD/AR 0.088
  vs 0.206 for the others) and can rule a model out (error_rate 0, father 0 copies, child 1 leaves
  YLinked RuledOut), yet every mode renders "Not screened" and every posterior "—". Fix: include
  `markerEvidence?.length` in the gate and the `allSixFit` message.
- **web/src/components/Inspector.tsx:133** — `Slider` clamps only the range input while the output
  at :125 prints the raw value: a valid imported/stored config above the cap (`allele_freq_q` up to
  1 vs max 0.1; de novo/phenocopy up to 1 vs 0.05/0.1) shows two numbers for one value and the first
  drag overwrites it with the clamped one. Fix: widen max to the solver's [0,1] range, or surface/
  disable the clamp.
- **web/src/components/Inspector.tsx:266** — `runAdvisor`'s `window.setTimeout` is never tracked or
  cancelled: if persons/config/markerEvidence change before it fires (async evidence read,
  unmount), the effect at :257 has cleared the panel and the old-input result is written
  afterwards. Fix: run token or timeout ref; drop the result unless inputs still match; clear on
  unmount.
- **web/src/components/Inspector.tsx:522** — `aria-live="polite"` wraps `selected.label`, so every
  keystroke in the Label input (:559) rewrites the live region and screen readers re-announce the
  whole person line while typing. Fix: announce selection changes only (separate live region keyed
  on `selected.id`), or drop `aria-live`.
- **web/src/components/Inspector.tsx:260** — The advisor-reset effect omits `couples` although
  `runAdvisor` passes couples to `phenotypeAdvisor`; linking/unlinking a partner leaves suggestions
  computed on the old couple set. Fix: add `couples` to the dependency array.

### Pedigree canvas
- **web/src/components/PedigreeCanvas.tsx:871** — `pointercancel` is wired to `handlePointerUp`: an
  aborted gesture still reports the last coordinates, so a pending paper press calls
  `onSelect(null)`, an unmoved node drag calls `onSelect(id)`, and pan state is finalized as if the
  gesture completed. Fix: a real `handlePointerCancel` that only clears drag/pan/timer and releases
  capture.
- **web/src/components/PedigreeCanvas.tsx:1082** — `handledByPointer` is never cleared in Chromium:
  `startPan`'s `setPointerCapture` (:638) retargets the follow-up click to the `<svg>`, so the node
  `onClick` that resets the flag never fires and the next AT/programmatic click (`detail === 0`) on
  any node is swallowed. Fix: bypass the flag when `event.detail === 0`, or clear after pointerup.
- **web/src/components/PedigreeCanvas.tsx:620** — `startPan` overwrites `pan.current` without
  clearing the previous long-press timer, and drag/pan are not keyed by pointerId: a second finger's
  pointerdown leaks the first timer (which later marks the new gesture active) and any pointerup
  tears down the other finger's drag. Fix: ignore non-primary pointers, store pointerId, clear the
  old timer.
- **web/src/components/PedigreeCanvas.tsx:766** — `handlePointerMove` never checks `event.buttons`
  and there is no `lostpointercapture`/blur cleanup: if pointerup is missed (release outside the
  window, capture lost, alt-tab) `drag.current` survives and the node keeps following the cursor
  with no button held. Fix: bail when `buttons === 0`; clear drag/pan on lostpointercapture.
- **web/src/components/PedigreeCanvas.tsx:522** — On a chart identity change a zoomed-in center is
  kept unclamped; loading a preset or undoing to a different cast with a smaller sheet can leave the
  viewBox off the new paper (blank chart until Reset). Fix: clamp or reset the center against the
  new box when the identity changes.

### Wizards
- **web/src/components/ImportWizard.tsx:482** — Unchecking every sample column imports all of them:
  `applyMapping` treats an empty `mapping.samples` as "no override" (`mergeMapping`) or "keep every
  sample" (`applyVcfMapping`), so the checkbox state is inverted at the extreme and calls for
  explicitly excluded people are imported. Fix: reject a wide-layout parse with zero checked
  samples in `previewValidation`, or add an explicit "samples cleared" option.
- **web/src/components/ImportWizard.tsx:421** — The Wide/Long toggle (and "Not in file" in
  `setField`, :397) cannot override detection: `changeLayout` stores nulls and `mergeMapping`
  refills them from `suggestTable`/`suggestPlink`, so a file with sample/genotype header columns is
  still parsed long while the UI shows Wide and the checked sample boxes are ignored. Fix: let
  `applyMapping` take an explicit layout (or a no-fallback flag); show the effective mapping.
- **web/src/components/EvidenceWizard.tsx:752** — The error-rate input loses the decimal point:
  `type="number"` reports `''` for partial values like `0.`, `Number('')` is 0, the controlled
  re-render overwrites the field, so typing `0.05` ends as `5` and clamps to `0.5` on blur. Fix:
  per-field string draft, commit parsed value on blur (same for the quality-floor field at :764).

### Remaining components
- **web/src/components/InheritanceWorkspace.tsx:382** — "Inspect" on a merged haplotype declaration
  sets `openMarker` to the group key (`haplotype:m1,m2`), but `declaredMarkerIds` of a group returns
  only member ids, so `declarationCovers(entry, openMarker)` (:187) is false: the haplotype detail
  block (:723) never opens for the group; instead the normal marker block renders for a
  non-existent marker, says "No called genotype", and offers "Declare in evidence wizard" with the
  group key as a marker id, which can create a bogus declaration. Fix: match the group key too
  (`entry.markerId === openMarker || declarationCovers(...)`), or include the group key in the
  lookup.
- **web/src/components/Notebook.tsx:119** — The html-sync effect runs on every `html` prop change
  and does `commits.cancel()` then rewrites `editor.innerHTML = safe` (:125) whenever the editor
  differs. After a debounced commit renders, a keystroke typed before the passive effect runs
  creates a new pending draft that is cancelled and overwritten by the committed html: typed text
  silently lost, caret moved. Fix: skip cancel/rewrite when `commits.pending()` exists, or track the
  last html this editor committed and only mirror genuinely external changes.
- **web/src/components/GenomeWorkspace.tsx:157** — The stale-scope guard is a no-op: `api` is the
  props object captured at render, so `api.scope !== askedFor` (also :165) compares a value with
  itself and can never be true. After a chart switch mid sample-load, `setDemoError` and the queued
  import intent/`onOpenImport()` land on the chart now in front (the internal `beginImport` guard
  only turns it into a misleading error). Fix: keep a scope ref updated each render, as
  DatasetLibrary.tsx:84 does, and compare against `scopeRef.current`.
- **web/src/components/InheritanceWorkspace.tsx:836** — `markerRead.error` is never rendered: a
  failed marker read leaves `rows` empty, so the block prints "No called genotype for this marker."
  and an empty people list. A failed read is presented as no data, exactly what useMarkerRead.ts's
  contract says must not happen. Fix: render an error line (or replace the list) and distinguish
  the loading state.

---

## LOW

### Rust solver
- peeling.rs:1001 — Overlapping MZ pairs leave two base priors for one shared zygote; z depends on
  index order (0.375 vs 1 for the same three MZ people, q=0.5). One zygote must contribute one
  prior. Fix: connected components of the pair graph, skip all but one member each (prefer the
  known-sex member). `twin_links` never emits overlaps, so only direct `peel()` callers hit it.
- peeling.rs:1256 — A refusal after the likelihood stage sets `too_complex` and
  `truncation_reason` but never `truncated` (repro cap=10, 5-person pedigree: too_complex=true,
  truncated=false, joint missing): a partial answer is reported as complete. Fix: set
  `truncated = true` wherever `too_complex` is set post-likelihood (:1256, :1271, :1324/:1352,
  :1413).
- peeling.rs:996 — `persons[a]`/`spaces[a]` indexed without a bounds check from the public
  `PeelOptions::same_genotype_pairs`: bad caller input panics instead of being ignored (also the
  equality-factor build, :1138). Fix: skip pairs with out-of-range indices.
- inference.rs:561 — The pair-search size cap (and fallback :594) returns the affected list with
  `approximate: false`; the caveat is gated on `approximate` and only mentions the budget, so the
  explanation asserts those people's phenotypes force the contradiction although no pair was
  tested. Fix: carry a skip reason (budget vs size) and say so.
- inference.rs:351 — The explanation always blames phenotypes, but the strict solve it explains
  includes marker evidence: a marker-only contradiction (error_rate 0, both parents AA, child aa)
  exhausts every phenotype relaxation, then names affected/innocent people and claims "The observed
  phenotypes force a genetic contradiction" while the phenotypes are consistent. Fix: when no
  phenotype relaxation restores feasibility, attribute the conflict to the declared marker calls
  (or relax marker records too).
- validate.rs:191 — The twin-symmetry check reads a co-twin's empty `twin_id` as a mutual link to
  the person whose id is `""`, while the claims phase (:139) treats `""` as no twin:
  `twin_links` returns `TwinPair { a: "", b: "F", zygosity: MZ }` with no warning for F, so the
  solver wrongly equates two genotypes. Fix: filter the co-twin id and skip pairs with an empty
  member.
- validate.rs:264 — Parentage equality compares raw `Option<String>`, so `Some("")` vs `None` counts
  as different parents and refuses an MZ pair with the misleading "do not share the same parents"
  warning even though an empty parent id is absent everywhere else (present_parent, parent_roles,
  has_parent_cycle filter it). Fix: compare filtered ids.
- validate.rs:211 — Pair keys are the plain `"{a}|{b}"` form (also :110-114, :120-124), ambiguous
  when an id contains `|`; the TS reference deliberately uses a length-prefixed `pairMemoKey`.
  Verified: a couple `("x|y","z")` makes the real twin pair `("x","y|z")` be refused as "twins but
  also as partners", and two distinct twin pairs colliding in `seen` silently drop the second.
  Fix: length-prefixed key.
- validate.rs:366 — The couples loop resolves empty id strings against a person whose id is `""`,
  while `analyze_pedigree` skips empty-id couples; verified it emits `" and F are linked as partners
  but cannot reproduce."` (empty name) for a couple the model ignores. Fix: skip pairs with an
  empty id, as inference.rs:806 does.

### TS engine
- peeling.ts:861 — A refused joint (or message sweep) sets `tooComplex` but leaves `truncated`
  false, contradicting the cap contract ("truncated and tooComplex"). Repro: 4 persons,
  maxFactorEntries=6, accumulateJoint=[p0,p1]: z and all 4 marginals returned, joint empty,
  truncated=false, tooComplex=true. Fix: set `truncated` whenever the guard catches
  `FactorTooLargeError` (or document that truncated only covers the likelihood).
- peeling.ts:957 — `isForest` rejects any couple with two or more children (factors T1[M,F,C1] and
  T2[M,F,C2] close a cycle), so `messageBeliefs` never runs for ordinary sibling pedigrees although
  the module doc (:17-22) claims the factors are a tree whenever the pedigree is. Bucket
  elimination stays exact, so it is a dead fast path, not a wrong result. Fix: correct the claim,
  or give each couple a shared family factor.
- peeling.ts:820 — The evidence factor is gated on `genotypeWeight`, so a model supplying only
  `logGenotypeWeight` loses marker evidence whenever the phenotype is ignored (leave-one-out,
  conflict search), though the interface documents both callbacks as optional and independent.
  Fix: gate on `genotypeWeight || logGenotypeWeight`.
- peeling.ts:775 — Overlapping `sameGenotypePairs` can keep two full base priors or skip one person
  twice: sexes Male/Unknown/Male with pairs (0,1),(1,2) skip person 1 twice and keep both male
  priors, double-weighting the shared zygote. Fix: union pairs into equivalence classes, one base
  factor per class.
- peeling.ts:1014 — `accumulateJoint` is silently ignored unless it has exactly two ids; the option
  is documented with no length limit, so a 1- or 3-id request returns an empty joint with no flag.
  Fix: document the 2-id limit or support the general query.
- peeling.ts:1009 — Marginals are keyed by person id, so duplicate ids (warned but still solved)
  overwrite each other: with 'D' Male then 'D' Female the male reads the female bucket and every Y
  posterior is 0. Fix: key by person index, or reject duplicate ids before solving.
- peeling.ts:114 — The `joint` doc says keys are "the accumulate ids joined with '|'", but entries
  are keyed by genotype labels (`spaces[a][state]|spaces[b][state]`), which is what `childRiskFor`
  splits; a caller trusting the doc always misses. Fix: correct the comment.
- genetics.ts:1489 — `target_modes` is used verbatim: an unknown member (or non-array) leaves
  `genotypesFor` undefined and peeling throws on `space.length`, while the wasm boundary drops
  unknown members, so the fallback engine crashes on a payload the wasm engine accepts. Fix:
  validate/filter to known modes and require an array.
- genetics.ts:563 — `sharedChildMother` compares parent ids directly, so an empty id matches an
  empty partner id and reports a parental role the "empty id is no link" rule (peeling, partnerIds,
  Rust port) says does not exist; latent today because callers pass non-empty ids. Fix: treat empty
  ids as absent.

### wasm boundary
- wasm/engine.ts:261 — Lean worker replies bypass validation: `lean` is spread straight into the
  callback while every full reply goes through `isUsableReport` + `normaliseReport`, so a
  stale/buggy module can paint a NaN/Infinity carrier risk or an unknown mode/status into the live
  report. Fix: validate the LeanReport (finite carrierRisk/logLikelihood, known mode/status) first.
- wasm/engine.ts:40 — `loadSolver` returns a stale backend after retirement: `loading` is the
  promise settled by the first call, so once `evaluatePedigree` retires the module and sets
  `backend = 'typescript'`, a later `loadSolver()` still resolves `'wasm'` and callers relabel the
  UI. Fix: `if (loading) { await loading; return backend; }`.

### Genomics store
- store.ts:1740 — IndexedDB `adoptLegacy` leaves this chart's existing attachment in place when
  there is no legacy dataset record (`dropScope` touches only rows and the scope-key record), while
  the memory backend deletes it (:940); the chart then reports the old dataset over the adopted
  calls and keeps it pinned in the library. Fix: delete the attachment for this scope as part of
  adoption.
- store.ts:1309 — The two backends summarize the legacy scope differently: IndexedDB derives the
  individual set from call rows, memory (:636) uses `dataset.individuals`, so a legacy person with
  zero calls is listed on one backend and vanishes on the other. Fix: one shared helper.
- store.ts:2098 — `close()` is not final: an in-flight load/query chain that calls `open()` after
  `close()` (load opens twice; useGenomics closes on unmount/scope switch while its chain runs)
  silently reopens a connection nothing will close again, blocking another tab's upgrade. Fix:
  make operations started before a close observe the generation and stop (explicit post-close
  calls may still reopen, as the lifecycle test pins).

### Genomics import
- import.ts:146 — `splitLines` pushes the empty line after a trailing newline, so a file with
  exactly `max` lines is reported truncated and refused by the row cap. Fix: don't push the final
  empty segment, or don't count it.
- import.ts:756 — VCF sample cells beyond the header's sample count are silently ignored (extra
  genotypes lost) while short lines are filled; malformed/concatenated lines hide their extra data.
  Fix: warn or refuse when `cells.length > 9 + sampleColumns.length`.
- import.ts:524 — The positional marker id keeps ref/alt verbatim while `sameVariantIdentity`
  compares upper-cased, so `a>g` and `A>G` rows become two markers for one variant. Fix:
  upper-case alleles when building the id (or dedupe by variant key).
- import.ts:216 — `detectDelimiter` splits the whole text into lines just to read the first one,
  materializing millions of substrings for a file up to the 256 MB text cap, defeating the
  bounded-memory design of `splitLines`. Fix: scan to the first newline with `indexOf`.

### Genomics mapping / filters / catalogue
- mapping.ts:739 — The call-cap pre-check allows exactly N projected calls, but the re-parse at
  :766 counts the generated header against `limits.rows`: a file with exactly N rows and limit N is
  refused with "more than N rows" (probe: PLINK 2 rows fails with limit 2, passes with 3). Fix:
  pass `{ ...options.limits, rows: rowCap + 1 }`.
- filters.ts:97 — The marker-chromosome fallback can never run: :85 already rejects a call with an
  empty chromosome whenever a chromosome filter is set, and every caller passes `marker = null`.
  Fix: reject at :85 only when `call.chromosome` is non-empty, then fall back to
  `marker.chromosome`.
- filters.ts:86 — The gene filter ignores `marker.gene` although the doc says the marker is
  consulted for fields the call does not carry; a call stored with a null gene (annotation merged
  later) is excluded from a filter it belongs to. Fix: `(call.gene ?? marker?.gene ?? '')`.
- filters.ts:50 — `filterIsActive` omits `individualId`: a person-scoped filter (GenomicPanel sets
  it on every open) reads as "no filter active". Fix: add it to the predicate.
- configurations.ts:147 — `saveImportConfiguration` stores `input.format` unvalidated; an invalid
  runtime format is persisted then silently dropped by `loadImportConfigurations`'s
  `isImportFormat` check on reload (probe: saved 'excel', reloaded `[]`). Fix: validate and throw.
- validation.ts:94 — A call with a readable genotype but a non-observing status
  (NoCall/NotTested/Missing) is counted `valid`; the report overstates usable calls and contradicts
  the call's own status. Fix: require `hasObservation(status)` for the valid bucket.
- catalogue.ts:210 — A failed marker-file chunk import is cached forever (`markerLoad` resolves
  null and is never reset): one transient failure disables the marker catalogue for the session
  with no retry. Fix: reset `markerLoad` in the catch.

### Genomics evidence / QC
- useGenomics.ts:846 — `clearOverlay` only nulls the overlay and never bumps `overlaySeq`, so an
  in-flight `showMarkerOnPedigree` query still passes its seq check and re-displays the overlay
  after the user cleared it (same on scope switch away and back). Fix: increment `overlaySeq` in
  `clearOverlay` and on scope changes.
- useGenomics.ts:699 — When the chart changed during `detachDataset`, the early return skips
  `refreshShared`, so the library keeps listing the dataset as attached to the chart just detached
  from. Fix: `await refreshShared()` before returning.
- mendelian.ts:51 — `allelePair` treats `N` (unknown base) as a concrete allele: child `AN` against
  parents `AA`/`AA` is reported `not-from-parents` though `N` is uninformative (and `N`/`N` can mask
  a real violation). Fix: return null when any allele is `N`.
- qc.ts:147 — `alleles` likewise accepts `N`, so N-bearing calls count as real hets and IBS
  alleles: two samples both called `AN` at every site get kinship 0.5 and the "identical or
  duplicate" band. Fix: drop calls containing `N` before the het/IBS/KING counts.
- markerEvidence.ts:103 — A stored two-character symbolic diploid call such as `*A` (REF `*`,
  ALT `A`, produced by the importer) is not split because only `[ACGTN]{2}` is; it is read as one
  allele, rejected as "does not match */A" by the evidence reader, and misread as a homozygote by
  the QC/Mendelian readers. Fix: split a two-character token when each half is a base or the
  marker's own REF/ALT (pass marker context in).

### Utils
- quickAdd.ts:97 — `line.split(':')` splits on the first colon, so a label containing one
  (`II:1 F affected : I:1, I:2`) becomes person "II" with the rest misread as parent names and
  bogus warnings. Fix: split on the last ':' or require ' : '.
- quickAdd.ts:108 — Carrier is read only from `tokens[3]`, so `I-1 M carrier` (phenotype omitted)
  silently drops the carrier flag with no warning. Fix: scan trailing tokens for a carrier keyword,
  or warn when `tokens[3]` is a carrier word but `tokens[2]` did not parse as a phenotype.
- noteHtml.ts:244 — Comment handling only looks for `-->`; a browser also closes `<!-->` and
  `--!>`, so a stored note containing either loses everything after it when sanitised on
  load/commit (silent truncation). Fix: recognise those terminators too.
- theme.ts:81 — The `fallback` argument is unreachable: a missing/renamed CSS token makes
  `var(--x)` invalid at computed-value time, so `getComputedStyle(probe).color` returns the
  inherited body colour (non-empty instead of ''), and the drawing silently paints with the wrong
  colour. Fix: read `var(${token}, <sentinel>)` and compare against the sentinel's resolved value.
- importSize.ts:28 — The unit is chosen before rounding: 1,048,570 bytes prints "1024 KB" instead
  of "1 MB". Fix: round first, then promote the unit at 1024.
- ped.ts:75 — Splitting only on `/\r?\n/` leaves classic-Mac CR line endings: the whole table
  becomes one row and every person after the first is swallowed as "genotype columns" (silent data
  loss). Fix: split on `/\r\n|\r|\n/`.
- export.ts:625 — A `config` that is present but not an object (string, number, array) is silently
  read as all defaults; the parser refuses malformed config numbers but not a malformed container,
  so a typo'd file imports as a different pedigree. Fix: keep absent/null as defaults but throw
  when present and not an object.

### Families / workbench
- families.ts:364 — Haplotype members keep empty/untrimmed marker ids while the top-level marker id
  is trimmed and required non-empty; a corrupted stored group keeps a member naming no marker
  (queried as markerId ''), can make the whole group non-viable, and silently contributes no
  evidence. Fix: same trim/non-empty check (and dedupe by markerId) for members.
- families.ts:496 — `readFamilyStore` returns families whose tombstone still suppresses them
  (`readFamilyHolders` and `mergeFamilyStores` both filter): a chart deleted in another window
  boots into the library and can be the active chart until the first write-effect merge drops it.
  Fix: filter `deleted[id] >= updatedAt` in the reader.
- workbench.ts:585 — `createReleaseRetryQueue.schedule` registers the entry in `timersById` only
  after `timers.set` returns; a synchronous timer callback (allowed by the injected RetryTimers
  type) fires `run()` first, and a re-schedule made inside `run()` is overwritten by the stale
  entry: `pending()` forever lists an id with no timer and later `schedule()` calls no-op. Fix:
  insert the entry before calling `timers.set`, then assign its handle.

### App shell
- App.tsx:3781 — The `typing` guard treats a focused range (or checkbox) input as text entry, so
  Ctrl+Z/Ctrl+Y right after pulling a slider do nothing; a range input has no native undo to
  protect. Fix: narrow the guard to text-entry elements (`textarea, select, [contenteditable],
  input` except `range`/`checkbox`/`radio`/`button`).
- App.tsx:2501 — Enter/Escape in the inline chart-name editor unmount the focused input without
  restoring focus (`commitTitleEdit`, and `cancelTitleEdit` at :2508): keyboard users end up on
  `<body>` and the next Tab restarts at the top. Fix: refocus `chartNameRef` after
  `setTitleEditing(false)`.
- App.tsx:3728 — Ctrl+S saves the active chart while another dialog is open; only `pendingAction`
  is guarded. With Rename, Link people, Quick add, the palette, the shortcuts sheet or the import
  wizard open, the save runs behind the modal and its toast is invisible, while Ctrl+Z is
  correctly blocked in the same states. Fix: same dialog guard as undo/redo.
- Config note: the project has no ESLint setup, so `react-hooks/rules-of-hooks` and
  `react-hooks/exhaustive-deps` are not enforced; the five `eslint-disable` comments in App.tsx are
  inert and hook rules go unchecked.

### Inspector
- Inspector.tsx:819 — `partnerChoice` (and `twinChoice`, :719) is reset only on selection change,
  not when the option list changes: after undo or another edit removes/absorbs the chosen person,
  the select renders blank while state stays truthy, leaving Link armed to silently no-op or link
  a missing id. Fix: clear or validate the choice against current options.
- Inspector.tsx:234 — The mode-detail disclosure closes on any selection change; clicking a
  conflict chip or advisor entry inside it selects a person and immediately closes the panel you
  clicked from. Fix: don't reset `modeDetailOpen` when the selection came from inside the detail.
- Inspector.tsx:701 — The Co-twin chip reads `linkedTwin.twin_zygosity` while the Zygosity select
  (:669) reads `selected.twin_zygosity`: a half-declared/imported pair can show MZ and DZ at once,
  and the solver honours MZ only when both sides agree. Fix: display the effective zygosity in
  both.
- Inspector.tsx:873 — The remove confirmation's open state is synced only on close (:874-884) and
  `confirmRemove` is not reset when the rail section changes: a native summary open is invisible to
  state, and leaving/re-entering the Person section remounts the details with open=true and
  autoFocus on Cancel, which the :217 comment says must not happen. Fix: drive open fully from
  state and reset on section change.
- Inspector.tsx:1338 — `partners.get(couple.partnerId)` can be undefined because the map is built
  only from `report.individuals`; the line then reads "with " and no name. Fix: fall back to
  `byId.get(couple.partnerId)?.label` or the raw id.
- Inspector.tsx:1398 — The Everyone list (and per-mode readouts at :452/:461/:969) read the report
  without `reportMatchesSelection`, unlike `selectedReport`/`couple` at :301-308: after a failed
  solve the list still names deleted people and `selectFromRail` (:1419) writes a dangling
  selectedId that silently deselects the chart. Fix: gate report-derived rows or ignore ids absent
  from persons.

### Pedigree canvas
- PedigreeCanvas.tsx:773 — The pan-pending branch returns for moves ≤ 8px before drag handling
  runs: the 3px moved threshold at :804 is unreachable for pointer drags and the node snaps by the
  full offset when it finally starts. Fix: let drag handling run while the pan is pending.
- PedigreeCanvas.tsx:1056 — The inline ref callback is a new function every render, so React
  detaches and reattaches every node ref on each render, including every pointermove of a pan/drag.
  Fix: stable per-node callback, or fill `nodeRefs` in an effect.
- PedigreeCanvas.tsx:1044 — The label truncation budget assumes 6.4px per char at font-size 12.5,
  but the label font is counter-scaled up to 2.2× (:470): on a zoomed-out or wide chart a truncated
  label still overlaps its neighbours. Fix: divide the slot width by `labelFontScale`.
- PedigreeCanvas.tsx:835 — A long-press that activated a pan but never moved still selects the node
  because the `!moved` branch ignores `wasPan`; inconsistent with a long-press on paper, which does
  not click. Fix: skip selection when `wasPan`.
- PedigreeCanvas.tsx:801 — A wheel zoom during a node drag changes the viewBox while
  `drag.startX/startY` (and `startPan`'s scale/viewW) stay in the old transform: the next
  pointermove maps the same screen point differently and the node jumps. Fix: re-anchor on zoom or
  ignore wheel during a gesture.
- PedigreeCanvas.tsx:683 — When zoom is already at MIN/MAX, `next === current` but `applyView` still
  writes a clamped non-null center; `zoomed` (:455) treats `center !== null` as a deviation, so the
  pill shows 100% and window-resize refit is disabled though the view is unchanged. Fix: return
  early when `clampZoom(next) === current`; derive `zoomed` from the viewBox.

### Wizards
- ImportWizard.tsx:367 — A loaded configuration's `samples` are applied to the next file read;
  configurations are documented as column meanings, not sample claims, so reading a different file
  after Load can drop every sample (VCF filters to none; tables error). Fix: apply the config's
  field columns but re-seed samples from the new file's suggestion.
- ImportWizard.tsx:519 — `backFromImport` does not clear `report`/`error`: a failed import's message
  persists and reappears at step 4, reading as the new attempt's verdict. Fix: clear both on Back.
- ImportWizard.tsx:223 — The wizard does not reset when the chart scope changes while open
  (EvidenceWizard does, :194): after a cross-window tab switch the sample selects can refer to
  persons who no longer exist and Import fails with "Nothing to import". Fix: same `api.scope`
  guard.
- EvidenceWizard.tsx:797 — On a failed read the note still asserts "None of the selected markers has
  a usable call" beside "Reading the calls failed": the store failure is presented as a marker
  verdict. Fix: render the verdict note only when `!readError`.
- EvidenceWizard.tsx:362 — `patchDraft`'s state updater reads `draftFor` from the render closure
  instead of the updater's `current`: if two patches to one marker are batched or an update is
  replayed, the second merges the first away. Fix: merge from `current[id]` inside the updater.
- EvidenceWizard.tsx:391 — `saveConfig` leaves the name and selection in place, so a second click
  appends an identical configuration; duplicate presets with the same name are indistinguishable
  in the select. Fix: clear the name after a successful save.

### Remaining components
- CatalogueGenes.tsx:47 — `loadGeneCatalogue().then(...)` has no catch; the loader is a dynamic
  import and can reject (offline, stale chunk after deploy), producing an unhandled rejection while
  the panel silently never renders (`catalogue` stays null). Fix: add `.catch` (InheritanceWorkspace
  :140 was fixed for exactly this) and optionally a note.
- CatalogueNote.tsx:35 — `loadMarkerCatalogue()` resolves `null` when the chunk fails
  (catalogue.ts catches internally), but the result is ignored and `curatedMarker(rs)` returns
  null, so the UI states the catalogue "has no entry ... no recorded association": a failed load is
  reported as no association. The previous marker's note also flashes for one render when `rs`
  changes because `ready` is only cleared in the effect. Fix: check the resolved value; derive the
  note from `{rs, marker}` in state.
- MarkerTable.tsx:97 — The empty-page early return renders no pager, so an `offset` past a shrunken
  `total` is a dead end with no way back to page 1; reachable from GenomicPanel, whose reset effect
  (GenomicPanel.tsx:41) does not run when the attached dataset changes, so a deep offset can
  outlive the dataset it was valid for. Fix: render the pager in the empty branch, or clamp
  `offset` when `total` shrinks.
- GenomicControls.tsx:221 — MarkerDetail has no loading or error state: callers pass
  `hasMarkerData={rows.length > 0}` with no loading flag, so while useMarkerRead is in flight the
  detail asserts "No record for this marker in the loaded dataset"; in GenomicPanel.tsx:208 it says
  that directly under "The calls for this marker could not be read". Fix: add loading/error props,
  render three distinct states.
- GenomeWorkspace.tsx:213 — DatasetLibrary is mounted at two different tree positions across the
  `!api.dataset` early return and the populated return, so React remounts it when the dataset
  appears/disappears; the post-await `setNotice(...)` in DatasetLibrary's attach/detach handlers
  (DatasetLibrary.tsx:127/:141) then writes to an unmounted instance and the success confirmation
  is silently dropped. Fix: render DatasetLibrary once outside the conditional, or lift the notices
  into api state.

---

## Clean lanes

No bugs found in: solver-core/src/model.rs, solver-core/src/modes.rs, solver-core/src/presets.rs,
solver-core/src/lib.rs; web/src/engine/bayes.ts, consanguinity.ts, evidence.ts, advisor.ts,
presets.ts, relationships.ts; web/src/engine/zoom.ts, solver.worker.ts; web/src/genomics/csv.ts,
sampleMap.ts, importDiff.ts.

## Notes on confidence

- The Rust solver lanes ran `cargo test` (78 passed), clippy `-D warnings`, fmt, a differential fuzz
  against brute force (peeling), and a 40,000-pedigree malformed-input fuzz (no panics).
- The store lane executed its high findings against fake-indexeddb / the memory backend; the
  import, mapping and tabs findings were probed with crafted inputs; the TS peeling lane checked
  factor math against a brute-force oracle on 5,000 random pedigrees.
- Most component findings are static analysis (hook/state reasoning), each traced through the
  relevant code path. No browser was run for the React lanes.

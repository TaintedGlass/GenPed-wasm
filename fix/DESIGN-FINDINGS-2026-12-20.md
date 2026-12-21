# Design findings - unslop + impeccable pass, 2026-12-20

Second design-only review of the rendered UI (preview at 127.0.0.1:4173, light theme, 1440x900 and 390x844), by 7 agents: pedigree, genomics, inheritance and dialogs critiques, plus type/spacing, color/icons/motion and copy/empty-state audits. Every entry was verified by DOM measurement (getComputedStyle, getBoundingClientRect), not by eyeballing. Screenshots live under /tmp/opencode/design/<area>/.

Severity: high = broken layout users hit; medium = a visible defect or a violated design rule; low = polish/edge case. Entries marked **[judgement]** are opinions about design direction, not measured defects - do not "fix" them without a decision.

IDs are stable. Fix agents: fix the entries in your assigned sections; if you touch CSS, change the declaration in place, never append an override block, and delete rules a fix orphans.

---

## PED - Pedigree workspace critique

- **PED-1 [MEDIUM]** `web/src/components/PedigreeCanvas.tsx` - four chart-size buttons (`.grow-btn`, 28x28) render the same plus glyph `M12 5v14M5 12h14`; the direction exists only in `aria-label`/`title` ("Add a column on the left/right", "Add a row above/below"). Give each a distinct directional icon from the existing set.
- **PED-2 [MEDIUM]** `web/src/components/PedigreeCanvas.tsx` - the canvas-hint dismiss is a text "x" (12px mono, 11.2x16.8 visual; the hit area was already enlarged to 24px via a pseudo-element), while tab close is a 24x24 button holding a 16x16/1.5 SVG X. Use `IconX` inside the button, keep the 24px hit area.
- **PED-3 [LOW] [judgement]** `PedigreeCanvas` - at 1440 the sheet fills 369.3 of 810px (46%), 220.4px blank paper per side; at 390 it is 84%. Whether the default sheet should be wider is a design decision.
- **PED-4 [LOW] [judgement]** `.canvas-empty` is top-anchored (`place-items: start center`): 25px above / 274.8px below the card at 1440. Centering is a design decision.
- **PED-5 [LOW]** `styles.css` - two control heights in one row: Zoom button 35.4px vs 28px `.grow-btn`s in the same 206.4px cluster. Unify.
- **PED-6 [LOW]** `styles.css` - `.zoom-controls` radius 4px with 4px 8px padding around `.zoom-btn` radius 4px; nested radius should be outer - padding (0) or the outer raised.
- **PED-7 [LOW]** `styles.css` - segmented controls disagree: rail tab "Person" is accent-soft with no shadow, while Sex "Unknown"/Phenotype "Unaffected" are accent-soft plus `inset 0 -2px 0 accent`. Pick one treatment.
- **PED-8 [LOW]** `styles.css` - `.chart-footer` `padding: 6px 0 2px` is off the 4px scale (row gaps are 8/12px).
- **PED-9 [LOW]** `styles.css` - the canvas hint wraps mid-phrase at 1440 ("...scroll to / zoom x") inside an 812px-wide canvas; give it a sensible max-width or no mid-phrase break.
- **PED-10 [LOW]** `styles.css` - at 390 the fixed toast (150.7x36.2 at y 731.8) overlaps the chart canvas by 150.7x32.6 with `pointer-events: auto`, intercepting drags/clicks while visible. Move it clear of the canvas or make it click-through except its dismiss control.

## GEN - Genomics workspace critique

- **GEN-1 [MEDIUM]** `web/src/genomics.css` - at 390 the tables still overflow after responsive column hiding with no affordance at rest: `.gx-marker-scroll` 498 vs 364 client (Call status clipped), QC wrappers 443/387/516 vs 338 ("Reading" cut mid-word). Add a visible scroll affordance (fade/scrollbar) or further reduce columns.
- **GEN-2 [MEDIUM]** `styles.css` tokens - semantic tints are indistinguishable: Called chip `rgb(215,233,223)` (ok-soft) vs mode chip/selected row `rgb(216,232,224)` (accent-soft), 1/255 apart per channel, so status, inheritance mode and selection share one pale green. Differentiate the tokens.
- **GEN-3 [LOW]** `GenomeWorkspace.tsx` / `genomics.css` - sibling section headings disagree: Dataset library h3 13px/600, Sample checks h3 17px/500 (equal to the workspace h2), QC/Mendelian summaries 13px/600. Unify sub-section headings.
- **GEN-4 [LOW]** `genomics.css` - at 390 summary rows squeeze headings to two lines (Sample checks h3 91.7x49.3 beside a 249.9px hint; Dataset library h3 138.6x37.7 beside a 169px storage line). Allow the hint to wrap below or shrink.
- **GEN-5 [LOW]** `styles.css` - the wizard focuses its step heading and the global focus ring paints a full 2px accent outline around it, so headings and whole evidence-wizard sections read as editable fields. Give programmatic focus (`[tabindex="-1"]:focus`) no ring, or only `:focus-visible`.
- **GEN-6 [LOW]** `styles.css` + `GenomicControls`/`CatalogueNote` - three affordance glyph systems on one surface: info is an italic ui-serif "i" 11px in an 18px circle, details use mono "+"/"-" 14px, the delete-dialog close is the text "x" while the marker close is a 16x16/1.5 SVG. Unify on the icon set (an `IconInfo` if one exists, else one glyph style).
- **GEN-7 [LOW]** `genomics.css` - `.gx-marker-id{font-weight:600}` is overridden by `.gx-row-select{font:inherit}` (same specificity, later), so the primary identifier renders at 400 with only an underline. Restore the intended weight.
- **GEN-8 [LOW]** `genomics.css` - QC tables cap at 780px inside a 1142px panel (362px unused, 31.7%) while the marker table above runs 1130px in the same workspace. Widen.
- **GEN-9 [LOW]** `genomics.css` - the attach panel's primary action is right-aligned at 1440 but left-aligned on its own row at 390 (Cancel x=25 y=783; primary x=25 y=827). Keep one alignment rule.
- **GEN-10 [LOW]** `genomics.css` - spacing off the 4px scale: 10px top padding on `.gx-attach`, `.gx-library-unused`, `.gx-wizard-actions`, plus UA paragraph margins of 13px/14px inside the QC and library bodies.

## INH - Inheritance workspace critique

- **INH-1 [MEDIUM]** `InheritanceWorkspace.tsx` - the accent never lands on the number that matters: `--accent` paints zero text elements (only a 9x9 leader square and a 0px bar fill), while the leader's `0.00` and every `ruled out` are ink-soft. Accent the leader's figure.
- **INH-2 [MEDIUM]** `InheritanceWorkspace.tsx` - the longest bars belong to the weakest models: track 277.8px, five ruled-out rows fill 277.8px (100%), the leader fills 0px; only the axis caption ("0 to 6+ decades below it") reverses the at-a-glance reading. Invert the fill so support, not distance, is the length, and update the caption.
- **INH-3 [MEDIUM]** `InheritanceWorkspace.tsx` - one number, two treatments: `Aa 98.4%` in the inferred cell is Public Sans 13px normal figures, the `98.4%` beside it in the carrier column is JetBrains Mono 13px tabular. Use mono tabular for inferred-genotype percentages.
- **INH-4 [MEDIUM]** `InheritanceWorkspace.tsx` - the Bayes row's number is its smallest text: value `0.00` 12px ink-soft, gloss 13px muted, model name 13px ink. Make the value 13px mono tabular ink.
- **INH-5 [LOW]** `styles.css`/`genomics.css` - UA paragraph margins (13px 0) break the 16px rhythm: h3->caption and caption->filters gaps measure 29px (16px flex gap + 13px margin); the drilldown mixes 8px heading margins with the same 13px p margins. Zero the margins where a flex gap already spaces items.
- **INH-6 [LOW]** `genomics.css` - hover and selection are the same state in the Bayes list (hovered `rgb(242,245,240)` equals the selected row's). Differentiate.
- **INH-7 [LOW]** `genomics.css` - nested radii ignore their inset: `.gx-drilldown` 8px with 12px padding contains `.gx-table-scroll` 8px; `.gx-segregation` 8px/12px contains `.gx-evidence` 8px. Inner should be max(4, outer - padding).
- **INH-8 [LOW] [judgement]** - `--accent #0d5f4c` vs the Called-chip green `#146b4f`: whether that is drift or deliberate token use is a decision.
- **INH-9 [LOW]** `genomics.css` - motion is inconsistent: text/small buttons 0.12s cubic-bezier(.16,1,.3,1), the Bayes row press transform 0s. Use one duration/easing.
- **INH-10 [LOW]** `genomics.css` - at 390 the Bayes header keeps its two-column split: title 98.3px (3 lines, 56.5px tall) vs axis caption 251.7px. Stack below ~460px.
- **INH-11 [LOW]** `genomics.css` - heading levels collapse: h2 17px/500, `.gx-subhead` 13px/600, drilldown h4 13px/600, segregation h4 mono 13px/600. Give level distinction by size or spacing.
- **INH-12 [LOW]** `InheritanceWorkspace.tsx` - the count footer runs two clauses together: "Showing 50 of 96 matching records page 1 of 2" (two spans, no separator).
- **INH-13 [LOW]** `InheritanceWorkspace.tsx` - re-check the Bayes ordering claim from the copy audit ("Autosomal dominant -0.02 listed above Y-linked 0.00", i.e. worst-first): a previous browser re-verification measured the leader first. Verify in the current build; fix only if the current DOM really violates best-first.

## TYP - Typography and spacing audit

- **TYP-1 [MEDIUM]** `styles.css` - `p.gx-muted.gx-small` keeps the UA `1em` margin: 13px top + 13px bottom, 13 elements each in Genomics and Inheritance (26 sides per workspace), off the 4px scale. Set an explicit margin from the scale.
- **TYP-2 [MEDIUM]** `styles.css` - no line-height ramp: 12px text renders at 9 distinct line-heights (12, 13.2, 15, 16.2, 16.8, 17.04, 17.4, 18, 19.2), 13px at 6; the same ramp step splits by component (22px title 25.3px vs 31.9px; 17px brand 18.7px vs h2 24.65px). Introduce line-height tokens per size step and apply them.
- **TYP-3 [LOW]** `styles.css` - a third font family outside the two shipped families and documented symbol fallbacks: `.info-glyph` declares `ui-serif, Georgia, 'Times New Roman', serif` (styles.css:641) and really renders Liberation Serif Italic.
- **TYP-4 [LOW]** `styles.css` - 276 padded sides at 2px across 6 views on `.gx-legend-item`, `.gx-chip`, `button.is-active`, `.verdict-mode`, `.notes-chip`, `.chart-owner`, `.evidence-chip.*`. DESIGN.md documents `2px 4px` for chips; the rest is off-scale.
- **TYP-5 [LOW]** `styles.css`/`PedigreeCanvas.tsx` - ad-hoc letter-spacing beyond `--track-label` (0.02em): 0.03em on `span.mode-code`, 0.06em on SVG generation labels (inline), 0.005em on `span.mode-example`.
- **TYP-6 [LOW]** `MarkerTable.tsx`/`QcPanel.tsx` - one quantity, two number formats: call quality prints integer `60` in the marker table but mean quality `60.0` in the QC table.
- **TYP-7 [LOW]** - same as INH-3 (non-tabular inferred-genotype figures); track it there.

## COL - Color audit

- **COL-1 [LOW]** `styles.css` - the disabled primary button (`opacity: 0.38`) composites paper-on-accent to 1.33:1; WCAG-exempt as inactive, but it reads as a broken control. Raise the disabled treatment (state colors or a higher opacity that reaches ~3:1).
- Everything else passed: one green-tinted neutral ramp, one accent, no gradients/glows/colored shadows, semantic red only on destructive controls, all 18 text pairs >= 5.04:1, 61 uniform icons, one easing curve, no layout-property transitions, reduced-motion honoured, dark Pedigree pairs >= 6.76:1.

## CPY - Copy and empty states

- **CPY-1 [MEDIUM]** `App.tsx` - "Nothing saved yet" + "Saved charts 0" (library rail) and "Saved to charts" (chart header) sit beside the banner "Saved charts in this browser could not be read": the empty state asserts nothing is saved when the store was never read. Show an unknown state instead.
- **CPY-2 [MEDIUM]** `QuickAdd.tsx` - help text reads "...phenotype (A/U/?), optionalcarrier, then : parent names." - missing spaces after "optional" and before ":".
- **CPY-3 [MEDIUM]** `ImportWizard.tsx` - "garbage.txt · delimited table · 1 columns" - plural with 1.
- **CPY-4 [MEDIUM]** `App.tsx` - link mode says four different things for one action: banner "...choose partners, their baby, or a one-parent child." vs status "...choose how they are related.", then "...add a child with an unknown other parent." with button "Child of I-1 only"; two cancels ("Cancel link", "Cancel"). Unify.
- **CPY-5 [MEDIUM]** multiple - one thing, many names: "No genomic dataset is loaded" (Genomics) vs "No dataset loaded" (Inheritance) vs "No marker dataset is loaded" (Genomic data inspector) vs "no data" (workspace tabs); "Import genotype data" / "Import genotype table" / "Import a dataset" / "Import another"; Person vs sample vs Individual for the same people. Pick one term per concept.
- **CPY-6 [MEDIUM]** `CatalogueNote.tsx`/`InheritanceWorkspace.tsx` - inline labels concatenate with no separator: "Autosomal dominantAutosomal recessiveX-linked recessiveMitochondrial" and "AA 100.0%inferred". Add separators.
- **CPY-7 [MEDIUM]** `presets.ts`/`CatalogueNote` - teaching-case blurb contradicts its expectation: menu and Case note say "Two unaffected parents have two affected grandchildren." while the expanded Case note says "affected children of two unaffected parents". Reconcile with the actual AR preset.
- **CPY-8 [LOW]** `GenomicPanel.tsx` - "No record matches these filters" / "Widen the filters..." / "Showing 0 of 0 matching records" shown under "This individual has no records in the dataset...": no filter is set and widening cannot help.
- **CPY-9 [LOW]** `App.tsx` - "Reset library" button on the tabs-only banner "Open tabs in this browser could not be read...": the label names the wrong store.
- **CPY-10 [LOW]** `GenomeWorkspace.tsx` - "genomics-sample.csv · LONG · 24 markers..." - an ordinary word shouted as an acronym; the wizard prints "long layout".
- **CPY-11 [LOW]** `QcPanel.tsx` - "Sample checks" (fold heading) vs "Sample and pair checks" (section heading) with a subtitle repeating it.
- **CPY-12 [LOW]** `App.tsx` - "Bundle, redacted" (Export menu) vs "Redacted bundle" (Commands palette).
- **CPY-13 [LOW]** `Inspector` - "II-1 / Unknown · unaffected": the sex is unlabeled, and the same person reads "unknown · unaffected" in the Genotypes rail.
- **CPY-14 [LOW]** - Bayes order claim; re-check and track as INH-13.

## DLG - Dialogs and overlays critique

- **DLG-1 [HIGH]** `ImportWizard.tsx` + `styles.css` - the import wizard footer overlaps its own body at 390px: step 1 dropzone ends at 787.5 while the footer starts at 712.5 (75px overlap) covering the 32px "Choose file" input (738.5-770.5); on step 2 the section is 865.9px tall inside a 524.6px body (dialog scrollHeight 973 vs clientHeight 707). Fix the dialog body/footer layout so the footer never covers content.
- **DLG-2 [MEDIUM]** `styles.css` - import step 4 at 390: the footer wraps and the primary action loses the trailing edge - "Done"/"Import 3 samples" at x=41, left-aligned under the summary, vs right-aligned at 1440.
- **DLG-3 [MEDIUM]** - programmatic focus paints a 2px accent outline around full-width step headings and evidence-wizard sections, so they read as editable fields. Same as GEN-5; fix once in CSS.
- **DLG-4 [MEDIUM]** `styles.css` - the import file picker is the only UA-styled control: `::file-selector-button` is `appearance: auto`, 12px, 4px 8px padding, gray fill, against the app's 13px/36px small button.
- **DLG-5 [LOW]** `QuickAdd.tsx` - the disabled primary reads "Add  people" (double space in the DOM) and at opacity .38 composites to ~1.9:1.
- **DLG-6 [LOW]** `EvidenceWizard.tsx`/`styles.css` - the evidence footer mixes control heights: Cancel is a 32px text button beside 36px Back/Next.
- **DLG-7 [LOW]** delete confirmation (`App.tsx` or its owner) - closes with a literal "x" text glyph while import/evidence/shortcuts dialogs use the SVG `IconX`.
- **DLG-8 [LOW]** shortcuts sheet at 390 - 789px of content in a 638px viewport, cut mid-table with no visible scrollbar or fade cue.
- **DLG-9 [LOW]** command palette empty state - styled like a form control (1px border, panel fill, 8px radius), reading as a disabled input rather than a message.
- **DLG-10 [LOW]** `EvidenceWizard.tsx` - at 390 in step 2, "Delete" wraps onto its own line under the configuration select, detached from "Load".

# Features

The full feature inventory. [README.md](../README.md) keeps the short version:
this is every capability, as the app implements it.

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
- **Chart name** — in the chart header the chart name is a plain underlined line. Click
  it (or double-click, or press F2) to rename; a long name truncates with an ellipsis and keeps
  the rename pencil visible (the full name stays in the tooltip and the rename popover), and
  *Save to charts* follows the name, with the case actions filling the row.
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
- **Open a chart file** — the *Open* button in the top bar (or Ctrl/Cmd+K → *Open a chart file*)
  loads a pedigree JSON or PED file after validation.
- **Undo / redo** — the top-bar undo and redo buttons, right of the GenPed logo (and Ctrl+Z / Ctrl+Y),
  undo and redo every chart change: people, relationships, children, sliders, node positions, model
  settings, the chart name and a loaded preset. One drag or slider pull is a single step.
- **Arbitrary linking** — parent selects and *Link people* connect existing nodes across generations,
  including multiple partners and consanguineous or incestuous loops. When two people are selected
  the app asks whether they are partners, the parents of a new baby, or one parent of a child whose
  other parent is unknown. Parent cycles are rejected and explicit partner links survive JSON
  export/import.
- **Zoom & magnify** — scroll the mouse wheel over the chart to zoom in and out around the pointer;
  long-press and drag the background to move the whole chart. A magnifier button still enters
  click-to-zoom mode, and inline controls show the level, zoom in/out, and reset.
- **Exports** — publication-clean SVG, 2× PNG, round-trippable pedigree JSON (schema v1, includes
  explicit partner pairs and twin links), a 6-column tab-delimited PED table, methods paragraph,
  and reproducibility/redacted bundles. PED has no twin
  column, so a twin relationship is lost there; the JSON export is the round-tripping format.
  Import accepts the same JSON after validation.
- **Print / Save as PDF report** — Export → *Print / Save as PDF report* prints a paper-only case
  report: title, date and version; the clean unzoomed pedigree SVG; a six-model table with status,
  posterior, log10 Bayes factor and conflicts; selected-person carrier risk and offspring risk;
  and the generated methods paragraph.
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

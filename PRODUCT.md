# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Clinicians and genetics students *(inferred from README.md's "local-first clinical pedigree builder" framing and the teaching presets; the docs do not name a surveyed user population)*. The primary job is to draw a family pedigree, mark phenotypes, and interrogate six Mendelian inheritance models against it — for teaching, case discussion, and computational exploration. A genomics workspace beside the pedigree imports CSV/TSV/VCF genotype calls and checks them against the drawn family.

## Product Purpose

GenPed is a local-first pedigree workbench: draw a family, mark phenotypes, and compare six Mendelian models (autosomal dominant/recessive, X-linked dominant/recessive, Y-linked, mitochondrial) side by side with exact Bayesian posteriors. Success means the numbers are exact, explainable, and identical between the Rust/Wasm solver and the TypeScript reference engine that cross-checks it on every build — and that uncertainty is shown as uncertainty, never dressed as a verdict.

## Positioning

A complete, working reference implementation, not a prototype: a framework-agnostic TypeScript inference engine plus its Rust/Wasm port, checked against each other on every build so the answers cannot drift apart. Every calculation runs in the browser; nothing is uploaded or stored server-side. There is deliberately no backend, database, analytics, or remote font/CDN dependency.

## Operating Context

- The app is driven from the browser at 320–1440px wide (verified at 320, 390, 768, 1024, 1440); the phone layout is a first-class layout, not a squeezed desktop.
- Charts live in tabs kept in this browser (a reload brings them back); saved charts sit in a library rail with pinned groups; per-chart notes autosave. Genomic datasets persist in IndexedDB beside the pedigree.
- Nine authored teaching presets (starter trio plus eight cases with hand-checked expected verdicts) let the whole feature set be demonstrated in about two minutes.
- Exports: publication-clean SVG, 2× PNG, round-trippable pedigree JSON (schema v1), and a 6-column PED table. Import accepts the same JSON/PED after validation, plus CSV/TSV/VCF genomic records.
- Deployed as a static bundle to GitHub Pages (`web/dist`); no server configuration.

## Capabilities and Constraints

- **Local-first, no backend.** No network calls after assets load; no account, key, or service is needed at runtime. Solver, storage, exports, and fonts are all local (self-hosted Public Sans subset).
- **Epistemic honesty — observed vs inferred are never merged.** Unrecorded phenotypes stay unrecorded (dashed outline, not "unaffected"); an empty chart reports "Not screened" and `—`, never six compatible badges; every imported genomic cell becomes a named status (`Call`, `Low quality`, `No call`, `Not tested`, `Missing`) and a cell the file does not explain stays unexplained; pedigree-implied kinship and genotype-implied kinship (KING-robust) are printed side by side and never silently reconciled; an inconsistency is a prompt, not a verdict. Declared-marker evidence is stated on screen as independent observations of the same allele count — "not a haplotype and not a phase-aware reading".
- **No diagnostic claims.** The app is an educational/reference tool, not a clinical device: it must not guide diagnosis, treatment, or reproductive decisions. Bayes-factor wording stops at "strongly less likely" and never implies a diagnosis.
- **Model assumptions are explicit and user-set:** biallelic Mendelian disease with penetrance, phenocopy, de novo mutation, founder Hardy–Weinberg priors (optional founder inbreeding coefficient F, off by default), one locus, no linkage/imprinting/mosaicism. A couple is a man and a woman; unknown sex may partner with anyone. MZ twins share one genotype (enforced by an equality factor); DZ twins are ordinary siblings.
- **Exact inference, reproducible provenance:** factor-graph peeling (variable elimination where consanguinity closes a loop), explainable conflicts (relax one phenotype at a time and name the individuals forcing the contradiction), offspring risk integrated over joint parental genotypes, and reproducibility exports carrying config, per-model likelihoods, and the calls behind them.

## Brand Commitments

- Name: **GenPed** ("GenPed — pedigree workbench"). MIT licensed.
- The footer carries the standing disclaimer verbatim: *"Educational use only. GenPed models Mendelian and Bayesian inheritance under the assumptions the user sets. It is not a clinical device and must not guide diagnosis, treatment, or reproductive decisions."* plus version, "no telemetry", and the live solver backend name ("Wasm solver" or the TypeScript reference engine).
- Voice: precise, plain, and honest about limits — statistics and thresholds are reported, verdicts are not invented; limits (memory cap, PED's missing twin column, independent-marker assumption) are stated on screen where they apply.

## Evidence on Hand

- `README.md` (feature inventory, preset table with expected verdicts, model assumptions, intended-use statement), `docs/architecture.md` (solver design, UI architecture, accessibility/safety, numerical limits), `docs/validation-cases.md` (hand-solved regression cases).
- The nine authored presets in `web/src/engine/presets.ts` / `solver-core/src/presets.rs`, each with a hand-checked expected verdict.
- No testimonials, customer logos, benchmarks, pricing, or press assets exist; future work must not fabricate them. Numerical claims that do exist (peeling timings, valid-assignment limit below 2^53, the 8,000,000-entry factor cap) are documented in `docs/architecture.md`.

## Product Principles

1. **Exact over plausible.** Posteriors are computed exactly (peeling/variable elimination), normalised over the whole model; partial or capped results are surfaced as such, never silently approximated.
2. **Observed stays observed.** Unknown, unrecorded, and unexplained are first-class states rendered distinctly; the UI never upgrades a guess into a fact.
3. **Explain the disagreement.** When evidence conflicts, name the individuals and the rule broken; show both kinships, both engines, both numbers — let the user reconcile.
4. **Local-first.** The browser is the whole system: no backend, no telemetry, no remote dependencies; data stays in the browser's storage.
5. **Education, not diagnosis.** The tool teaches inheritance reasoning under explicit assumptions and says so on every screen; it never implies a clinical determination.

## Accessibility & Inclusion

- Keyboard-selectable nodes with arrow-key nudging, visible focus rings (never removed), ARIA labels and live regions for imports/errors/solver changes, a skip-free reading order, and `prefers-reduced-motion` support.
- Colour is never the sole signal: statuses pair colour with text labels and shapes (filled/open/dashed pedigree marks), and forced-colours mode swaps the palette for system colours while keeping shapes distinguishable.
- Supported from 320px wide upward; a print stylesheet prints the chart and the analysis on light paper.

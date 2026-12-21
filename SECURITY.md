# Security policy

GenPed is a local-first browser app: the pedigree workbench and the Rust/Wasm solver run in the
user's browser, and there is no backend. Nothing is uploaded or stored server-side.

## Supported versions

**Current `master` only.** The project is at version 0.1.0 and has no tagged releases; security
fixes land on `master` and are deployed from it. Older commits and forks are not supported.

## What the app handles

All user data stays on the device:

- **Pedigree data** — people, phenotypes, sex, partner and twin links, solver configuration,
  rich-text notes, saved charts and open tabs. Persisted in `localStorage` (`genped.families.v1`,
  the tab state, workbench leases).
- **Genomic data** — imported CSV/TSV/VCF records, the marker catalogue, and the sample-to-person
  mapping. Persisted in `IndexedDB` (schema v5), with a library of reusable datasets.
- **Files** — pedigree JSON (schema v1) and PED on import/export; SVG, PNG, JSON and PED exports
  written only when the user asks for one.

The boundaries that matter:

- **Network.** The app is served as a static bundle. It makes no network calls carrying pedigree or
  genomic data, and there is no analytics or telemetry.
- **Wasm.** The browser passes the pedigree as a JSON string to `evaluate_pedigree` in
  `solver-core/src/lib.rs` and receives the report JSON back. The module is the solver library;
  the CLI binary is gated off `wasm32`. Malformed payloads return an error string rather than
  panicking, and the TypeScript boundary (`web/src/wasm/engine.ts`) validates the report shape,
  retiring a module that returns something unexpected and falling back to the TypeScript engine.
- **Notes.** Stored note HTML is untrusted (it can come from `localStorage`, a saved family, or a
  file another build wrote). It is written with `innerHTML`, so it passes through an allowlist
  tokenizer in `web/src/utils/noteHtml.ts` on the way in and out.

## Reporting a vulnerability

Email **sou.workflow@gmail.com**. Do not open a public issue for a vulnerability before it is fixed.

Include:

- the commit or version,
- browser and operating system,
- what you did (prefer a synthetic pedigree or file),
- what happened, and what an attacker gains.

Do not send real patient or genomic data. Reproduce with synthetic data.

This is a small project: there is no formal SLA and no bug bounty. Reports are triaged on their
merits; confirmed issues are fixed on `master` and credited by name if you want credit.

## In scope

- **XSS / script execution** through imported pedigree JSON or PED, genomic CSV/TSV/VCF, saved
  charts, or notes — including a file written by another build.
- **Data loss or corruption** in the browser stores: the IndexedDB genomics store (attachments,
  leases, delete/GC paths) or the `localStorage` family library and tabs (merge and tombstones,
  autosave, cross-window leases).
- **The Wasm boundary:** a malformed or adversarial payload that traps the module, a wrong report
  shape that the boundary fails to catch, or Rust code acting outside its input contract.
- **Privacy violations:** any code path that sends pedigree, genomic, marker or note data off the
  device, adds telemetry, or leaves user data somewhere the user did not choose.

A solver returning a numerically wrong result for a valid pedigree is a **correctness bug**, not a
security issue: report it in the issue tracker with the pedigree and the expected answer.

## Out of scope

- The static hosting (GitHub Pages) and the browser or operating system itself.
- The provenance or accuracy of the bundled ClinVar/MedGen/Orphanet-derived catalogue (see
  [NOTICE](NOTICE) and [docs/data-provenance.md](docs/data-provenance.md)).
- Clinical misuse: GenPed is not a clinical device (see the "Intended use" section of
  [README.md](README.md)).
- Hardening suggestions with no demonstrated impact.

Dependency vulnerabilities are welcome if GenPed's use of the dependency is actually reachable.

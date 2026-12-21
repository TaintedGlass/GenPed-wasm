# genped: the headless solver

`genped` is the solver as a command. It reads a solver-input JSON document
(`schema/solver-input.json`), runs the same `analyze_pedigree` the Wasm module
exposes to the browser, and prints the `AnalysisReport` as JSON. Nothing about
the report depends on which entry point produced it.

## Usage

```
genped eval [FILE] [--pretty]
```

`FILE` is a solver-input document. Omit it, or pass `-`, to read stdin.

```sh
cargo run --quiet --bin genped -- eval pedigree.json --pretty
```

A worked example, inline, so it needs no file:

```sh
printf '%s' '{
  "schema_version": 1,
  "persons": [
    {"id": "F", "label": "I-1", "sex": "Male",   "affected": false},
    {"id": "M", "label": "I-2", "sex": "Female", "affected": false},
    {"id": "C", "label": "II-1", "sex": "Male",  "affected": true,
     "father_id": "F", "mother_id": "M"}
  ],
  "config": {"penetrance": 1.0, "phenocopy_rate": 0.0, "de_novo_rate": 0.0, "allele_freq_q": 0.01}
}' | cargo run --quiet --bin genped -- eval -
```

The report lists all six models. In this trio the affected son of unaffected
parents rules out the dominant ones, so `AutosomalDominant` comes back
`RuledOut` while `AutosomalRecessive` stays `Compatible`.

## Exit codes

| Code | Meaning |
|---:|---|
| 0 | The report was written to stdout. |
| 1 | Usage error: unknown subcommand or flag, or a file that cannot be read. |
| 2 | The input is not valid JSON, does not match the schema, or has an unsupported `schema_version`. |
| 3 | The pedigree failed validation. The messages are a JSON array on stderr. |

The split matters to a script: 2 means the payload is broken, 3 means the
pedigree is (a parent cycle, a duplicate id), and 0 with a `RuledOut` mode means
the data is fine and the model is not.

## What it is not

Not a clinical device: it models Mendelian inheritance under the assumptions in
`docs/architecture.md` and must not guide diagnosis, treatment, or reproductive
decisions.

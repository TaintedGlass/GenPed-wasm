# Data provenance

The app ships a curated gene/marker catalogue so it can suggest models offline.
This page is how it was made, so a reader can check it instead of trusting it.

## What ships

| File | What it is |
|---|---|
| `web/src/genomics/curated-genes.json` | the catalogue: genes with their markers, ClinVar significance, coordinates (GRCh37/GRCh38), alleles, and the modes of inheritance known for the associated disease |
| `web/src/genomics/curated-markers/NN.json` | the same markers, sharded by rsID range so a lookup loads one shard instead of 1.4MB |
| `web/src/genomics/curated-marker-shards.ts` | the shard index (rsID range → file) |

Header fields in `curated-genes.json`: `schema`, `generated` (2026-12-13) and
`sources`. See [NOTICE](../NOTICE) for licensing.

## Regeneration

Inputs are downloads and are **not** in this repository.

```bash
# 1. Orphanet inheritance via EBI OLS4 -> ordo_inheritance.json
python3 web/scripts/fetch-ordo.py --out ordo_inheritance.json

# 2. Build the catalogue from the NCBI files (see the script's docstring
#    for where each comes from: ClinVar variant_summary.txt.gz, MedGen
#    MGREL_*.csv.gz / NAMES.csv.gz, mim2gene_medgen)
python3 web/scripts/curate-markers.py \
  --clinvar variant_summary.txt.gz \
  --medgen-rel MGREL_1.csv.gz MGREL_2.csv.gz \
  --medgen-names NAMES.csv.gz \
  --mim2gene mim2gene_medgen \
  --ordo ordo_inheritance.json \
  --out web/src/genomics/curated-genes.json

# 3. Shard it for lazy loading
node web/scripts/shard-markers.mjs
```

The committed catalogue was generated 2026-12-13. Re-running the pipeline
against newer downloads changes the counts, so commit the regenerated files
with the date bumped in the header in the same change.

## Verify

- Each shard entry must exist in `curated-genes.json` (shards are a partition,
  not a second source): load both and diff the rsID sets. As committed: 24,060
  shard keys against 25,517 gene→marker references (24,061 unique rsIDs). The
  one rsID without a shard is the sentinel `-1`, a marker with no rsID, which is
  deliberately not sharded; nothing else is missing.
- The shard index `MARKER_SHARD_RANGES` must cover every sharded rsID exactly
  once.
- The counts and the `generated` date are in the JSON header; if they do not
  match the files, the commit is inconsistent.

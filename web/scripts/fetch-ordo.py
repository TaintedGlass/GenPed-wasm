#!/usr/bin/env python3
"""
Fetch Orphanet's mode of inheritance for every disease ORDO states one for.

The catalogue needs to know which mode of inheritance a disease carries.
MedGen states inheritance for only a few thousand concepts and misses the
common ones (cystic fibrosis has no MedGen inheritance row at all), while
ORDO states it for most rare diseases and in the vocabulary the solver uses
("Autosomal recessive", "X-linked recessive").

Output: a JSON map of ORDO term id -> {label, inheritance[], omim[]} which
`curate-markers.py` turns into an OMIM id -> modes table.

Usage:
  python3 scripts/fetch-ordo.py --out ordo_inheritance.json
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.request

OLS = "https://www.ebi.ac.uk/ols4/api/ontologies/ordo/terms?rows=50&page={page}"
PAGE_SIZE = 50


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def get_page(page: int, attempts: int = 6):
    """One page of ORDO terms, retried: the API throttles under load."""
    url = OLS.format(page=page)
    for attempt in range(attempts):
        try:
            request = urllib.request.Request(url, headers={"Accept": "application/json"})
            with urllib.request.urlopen(request, timeout=90) as response:
                payload = json.load(response)
            if "_embedded" not in payload:
                raise RuntimeError("no _embedded in response")
            return payload
        except Exception as exc:  # noqa: BLE001 - the API fails in many ways
            log(f"  retry page {page} ({attempt + 1}/{attempts}): {exc}")
            time.sleep(10)
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True)
    parser.add_argument("--max-pages", type=int, default=0, help="0 = every page")
    parser.add_argument(
        "--allow-partial",
        action="store_true",
        help="write the file even when a page could not be fetched",
    )
    args = parser.parse_args()

    out: dict[str, dict] = {}
    # OLS4 pagination is zero-based: page 0 is the first page.
    page = 0
    total_pages = 0
    missing = 0
    while True:
        payload = get_page(page)
        if payload is None:
            missing += 1
            log(f"giving up on page {page}; continuing without it")
            if total_pages == 0:
                # The API never answered, so there is no page count to walk to.
                break
            page += 1
            if page >= total_pages:
                break
            continue
        total_pages = payload["page"]["totalPages"]
        for term in payload["_embedded"]["terms"]:
            annotation = term.get("annotation", {})
            inheritance = annotation.get("has_inheritance")
            omim = [
                value.split(":", 1)[1]
                for value in annotation.get("database_cross_reference", [])
                if value.startswith("OMIM:")
            ]
            # "Not applicable" is a statement that inheritance does not apply,
            # which is not the same as a mode of inheritance.
            if not inheritance or inheritance == ["Not applicable"] or not omim:
                continue
            out[term["obo_id"]] = {
                "label": term["label"],
                "inheritance": inheritance,
                "omim": omim,
            }
        if page % 40 == 0:
            log(f"page {page + 1}/{total_pages}: {len(out)} diseases with an inheritance")
        if page >= total_pages - 1:
            break
        page += 1
        if args.max_pages and page >= args.max_pages:
            break

    if missing and not args.allow_partial:
        log(
            f"{missing} page(s) could not be fetched; refusing to write a partial "
            f"{args.out} (use --allow-partial to write it anyway)"
        )
        return 1

    os.makedirs(os.path.dirname(os.path.abspath(args.out)) or ".", exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as handle:
        json.dump(out, handle, separators=(",", ":"))
        handle.write("\n")
    log(f"wrote {len(out)} diseases to {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

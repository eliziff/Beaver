#!/usr/bin/env python3
"""
Audit and clean `official-structure` statute gold in `benchmarks/local-data/gold`.

Checks and (with `--apply`) repairs:
  1. Broken placement (`zero_provision` / `placed == 0`) — listed or written to `--exclusions`.
  2. Convention mismatches (`postcorrect.apply(gold)`).
  3. Recurring edge-line drift (`gold_checks.recurring`): majority-vote region per normalized
     edge pattern (`3+` pages in first/last 3 lines of page), unifying inconsistent
     `furniture`/`page_label` vs `text` labels across pages.
"""

from __future__ import annotations

import argparse
import collections
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "legal_pdf_corpus"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import gold_checks  # noqa: E402
import gold_store  # noqa: E402
import postcorrect  # noqa: E402


def _norm_edge(text: str) -> str:
    return re.sub(r"\d+", "#", " ".join(text.lower().split()))


def normalize_recurring_edges(gold: dict) -> int:
    """Unify region labels across recurring top/bottom lines (3+ pages) by majority vote."""
    repeated_ids = gold_checks.recurring(gold.get("lines", []))
    if not repeated_ids:
        return 0
    by_line_id = {l["id"]: l for l in gold.get("lines", [])}
    line_to_typed: dict[str, list[int]] = {}
    for ti, t in enumerate(gold.get("typed", [])):
        for sp in t.get("spans", []):
            line_to_typed.setdefault(sp["line_id"], []).append(ti)

    groups: dict[str, list[str]] = collections.defaultdict(list)
    for lid in repeated_ids:
        ln = by_line_id.get(lid)
        if ln:
            k = _norm_edge(ln["text"])
            if k:
                groups[k].append(lid)

    fixes = 0
    typed = gold.get("typed", [])
    for _, lids in groups.items():
        if len(lids) < 3:
            continue
        votes: collections.Counter[str] = collections.Counter()
        for lid in lids:
            for ti in line_to_typed.get(lid, []):
                votes[typed[ti]["region"]] += 1
        if len(votes) <= 1:
            continue
        winner, w_cnt = votes.most_common(1)[0]
        # Only rewrite when one edge/non-body class clearly wins or furniture/page_label is majority.
        if winner not in ("furniture", "page_label", "header", "footer", "title") and w_cnt * 2 <= sum(votes.values()):
            continue
        for lid in lids:
            for ti in line_to_typed.get(lid, []):
                if typed[ti]["region"] != winner:
                    typed[ti]["region"] = winner
                    fixes += 1
    return fixes


def audit_and_clean(apply_changes: bool = False, exclusions_out: Path | None = None):
    broken_shas: list[str] = []
    stats = collections.Counter()
    totals = collections.Counter()

    for entry in os.scandir(gold_store.ROOT):
        if not entry.is_dir():
            continue
        sha = entry.name
        src_file = os.path.join(entry.path, "source.json")
        if not os.path.exists(src_file):
            continue
        src = gold_store.source(sha)
        if not src or src.get("genre_group") != "legislation" or src.get("label_source") != "official-structure":
            continue
        runs = gold_store.structure_runs(Path(entry.path))
        if not runs:
            continue
        path = runs[0] / "gold.json.gz"
        stats["scanned"] += 1
        if stats["scanned"] % 2000 == 0:
            print(f"  ... scanned {stats['scanned']}", flush=True)
        gold = gold_store.read(path)
        typed = gold.get("typed", [])
        regs = collections.Counter(x.get("region") for x in typed)

        if regs.get("provision", 0) == 0:
            stats["zero_provision_broken"] += 1
            broken_shas.append(sha)
            continue

        if regs.get("page_label", 0) == 0:
            stats["missing_page_label"] += 1
        if regs.get("table", 0) == 0 and regs.get("quote", 0) == 0 and regs.get("list_item", 0) == 0:
            stats["missing_table_quote_list"] += 1

        pc_done = postcorrect.apply(gold)
        rec_done = normalize_recurring_edges(gold)

        if pc_done:
            stats["docs_postcorrect_fixed"] += 1
            totals["postcorrect_edits"] += len(pc_done)
        if rec_done:
            stats["docs_recurring_fixed"] += 1
            totals["recurring_edits"] += rec_done

        if apply_changes and (pc_done or rec_done):
            postcorrect.write(path, gold)
            stats["files_written"] += 1

    if exclusions_out is not None:
        exclusions_out.parent.mkdir(parents=True, exist_ok=True)
        exclusions_out.write_text("\n".join(sorted(broken_shas)) + ("\n" if broken_shas else ""), encoding="utf-8")
        print(f"Wrote {len(broken_shas)} broken SHAs to {exclusions_out}")

    print(f"Audit complete ({'APPLIED' if apply_changes else 'DRY-RUN'}):")
    for k, v in sorted(stats.items()):
        print(f"  {k:28s}: {v}")
    for k, v in sorted(totals.items()):
        print(f"  {k:28s}: {v}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true", help="Write postcorrect + recurring edge repairs back to gold.json.gz")
    parser.add_argument("--exclusions", type=Path, help="Write broken zero-provision SHAs to this file")
    args = parser.parse_args()
    audit_and_clean(apply_changes=args.apply, exclusions_out=args.exclusions)


if __name__ == "__main__":
    main()

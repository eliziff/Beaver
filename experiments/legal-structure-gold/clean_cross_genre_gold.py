#!/usr/bin/env python3
"""
Audit and clean non-`official-structure` gold genres in `benchmarks/local-data/legal-structure-gold/store`:
unifies recurring top/bottom edge-line labels (`furniture`/`page_label` vs `text` drift across pages)
using `clean_official_gold.normalize_recurring_edges`.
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

import clean_official_gold  # noqa: E402
import gold_checks  # noqa: E402
import gold_store  # noqa: E402
import postcorrect  # noqa: E402

_ROMAN_RE = re.compile(r"^[ivxlcdm]+$", re.IGNORECASE)


def _is_folio_text(text: str) -> bool:
    s = text.strip()
    return 0 < len(s) <= 24 and (any(c.isdigit() for c in s) or bool(_ROMAN_RE.match(s)))


def normalize_cross_genre_edges(gold: dict) -> int:
    """Strictly unify recurring edge-line labels on non-statute genres: only promote into
    `furniture`/`page_label` when >= 2/3 of recurring instances agree, never overwriting back to prose."""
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
            k = clean_official_gold._norm_edge(ln["text"])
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
        total = sum(votes.values())
        if len(votes) <= 1 or total < 3:
            continue
        winner, w_cnt = votes.most_common(1)[0]
        if winner not in ("furniture", "page_label") or w_cnt * 3 < total * 2:
            continue
        allowed_src = (
            {"text", "furniture", "line_label", "contents", "note"}
            if winner == "page_label"
            else {"text", "page_label", "contents", "note"}
        )
        for lid in lids:
            if winner == "page_label":
                txt = (by_line_id.get(lid) or {}).get("text", "")
                if not _is_folio_text(txt):
                    continue
            for ti in line_to_typed.get(lid, []):
                if typed[ti]["region"] in allowed_src:
                    typed[ti]["region"] = winner
                    fixes += 1
    return fixes


def audit_and_clean(apply_changes: bool = False, genres: set[str] | None = None, sample_limit: int = 10):
    stats = collections.Counter()
    by_genre: dict[str, collections.Counter] = collections.defaultdict(collections.Counter)
    samples: list[str] = []

    for entry in os.scandir(gold_store.ROOT):
        if not entry.is_dir():
            continue
        sha = entry.name
        if not os.path.exists(os.path.join(entry.path, "source.json")):
            continue
        src = gold_store.source(sha)
        if not src:
            continue
        genre = src.get("genre_group") or "unknown"
        label_source = src.get("label_source") or "unknown"
        if genre == "legislation" and label_source == "official-structure":
            continue
        if genres is None and genre == "transcript":
            continue
        if genres and genre not in genres:
            continue
        runs = gold_store.structure_runs(Path(entry.path))
        if not runs:
            continue
        path = runs[0] / "gold.json.gz"
        stats["scanned"] += 1
        by_genre[genre]["scanned"] += 1
        if stats["scanned"] % 1000 == 0:
            print(f"  ... scanned {stats['scanned']}", flush=True)

        gold = gold_store.read(path)
        before_regions = [t.get("region") for t in gold.get("typed", [])] if len(samples) < sample_limit else None
        rec_done = normalize_cross_genre_edges(gold)
        if rec_done:
            stats["docs_recurring_fixed"] += 1
            stats["recurring_edits"] += rec_done
            by_genre[genre]["docs_recurring_fixed"] += 1
            by_genre[genre]["recurring_edits"] += rec_done
            if before_regions is not None and len(samples) < sample_limit:
                by_lid = {l["id"]: l["text"] for l in gold.get("lines", [])}
                changed = []
                for old_r, t in zip(before_regions, gold.get("typed", [])):
                    if old_r != t.get("region"):
                        lid = (t.get("spans") or [{}])[0].get("line_id", "")
                        txt = " ".join(by_lid.get(lid, "").split())[:60]
                        changed.append(f"{old_r}->{t.get('region')}: {txt!r}")
                        if len(changed) >= 3:
                            break
                samples.append(f"  [{genre}/{label_source}] {sha[:12]} ({rec_done} edits): " + "; ".join(changed))
            if apply_changes:
                postcorrect.write(path, gold)
                stats["files_written"] += 1

    print(f"Cross-genre audit complete ({'APPLIED' if apply_changes else 'DRY-RUN'}):")
    for k, v in sorted(stats.items()):
        print(f"  {k:24s}: {v}")
    print("By genre:")
    for g in sorted(by_genre):
        c = by_genre[g]
        print(f"  {g:18s}: scanned={c['scanned']:5d}  fixed_docs={c['docs_recurring_fixed']:4d}  edits={c['recurring_edits']:5d}")
    if samples:
        print("Sample changes:")
        for s in samples:
            print(s)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true", help="Write recurring edge repairs back to gold.json.gz")
    parser.add_argument("--genres", help="Comma-separated genre_group filter (default: all non-official-statute)")
    args = parser.parse_args()
    genres = {g.strip() for g in args.genres.split(",") if g.strip()} if args.genres else None
    audit_and_clean(apply_changes=args.apply, genres=genres)


if __name__ == "__main__":
    main()

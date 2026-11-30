"""Audit error concentration by metric and genre across a structure-gold grade report
to calibrate T3 selective page/document escalation budgets and expected ceiling gains.

Usage:
  python router_audit.py GRADE_JSON [--compare OTHER_GRADE_JSON]
"""

import json
import sys


KEY_METRICS = [
    "roles",
    "groups",
    "joins",
    "continuations",
    "page_numbers",
    "table",
    "table_cells",
    "units_table",
    "heading_steps",
    "hierarchy",
    "depth_steps",
    "document",
    "document_ownership",
    "speakers",
]


def load_report(path: str) -> dict:
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def error_count(m: dict) -> float:
    if not m:
        return 0.0
    exp = float(m.get("expected", 0))
    pred = float(m.get("predicted", 0))
    ok = float(m.get("correct", 0))
    return (exp - ok) + (pred - ok)


def audit(path: str) -> None:
    d = load_report(path)
    runs = d.get("per_run", [])
    totals = d.get("totals", {})
    n_docs = len(runs)
    total_ms = sum(float(r.get("parse_ms", 0.0)) for r in runs)
    print(f"Report: {path} ({n_docs} docs, mean parse={total_ms / max(n_docs, 1):.1f} ms/doc)")
    print("-" * 86)
    print(f"{'Metric':20s} {'F1':>8s} {'Exp':>9s} {'Pred':>9s} {'ErrDocs':>8s} {'Top15%ErrShare':>15s}")
    print("-" * 86)

    for metric in KEY_METRICS:
        t = totals.get(metric)
        if not t:
            continue
        per_doc_err = []
        for r in runs:
            m = r.get("metrics", {}).get(metric)
            err = error_count(m)
            if err > 0:
                per_doc_err.append((err, r.get("source_sha256", "")[:12], r.get("genre_group", "")))
        per_doc_err.sort(reverse=True)
        tot_err = sum(e for e, _, _ in per_doc_err)
        top_k = max(1, round(0.15 * n_docs)) if per_doc_err else 0
        top_err = sum(e for e, _, _ in per_doc_err[:top_k])
        share = (top_err / tot_err * 100.0) if tot_err > 0 else 0.0
        print(
            f"{metric:20s} {t['f1']:8.4f} {t['expected']:9d} {t['predicted']:9d} "
            f"{len(per_doc_err):8d} {share:14.1f}%"
        )

    print("\n=== Error Concentration by Genre (Combined Key Metrics) ===")
    by_genre: dict[str, dict[str, float]] = {}
    for r in runs:
        g = r.get("genre_group") or "unknown"
        st = by_genre.setdefault(g, {"docs": 0.0, "parse_ms": 0.0, "err": 0.0})
        st["docs"] += 1.0
        st["parse_ms"] += float(r.get("parse_ms", 0.0))
        for k in ("table", "heading_steps", "hierarchy", "document", "page_numbers", "groups"):
            st["err"] += error_count(r.get("metrics", {}).get(k))
    for g, st in sorted(by_genre.items(), key=lambda kv: -kv[1]["err"]):
        print(
            f"  {g:16s} docs={int(st['docs']):3d}  mean_ms={st['parse_ms']/st['docs']:6.1f}  "
            f"key_errors={st['err']:8.0f} ({st['err']/st['docs']:5.1f}/doc)"
        )

    # Simulate routing top-20% hardest docs by combined uncertainty/error proxy (table + heading + doc + page)
    hard = []
    for r in runs:
        e = sum(error_count(r.get("metrics", {}).get(k)) for k in ("table_cells", "heading_steps", "document_ownership", "page_numbers", "roles"))
        hard.append((e, r))
    hard.sort(key=lambda x: -x[0])
    k20 = max(1, round(0.20 * n_docs))
    tot_all = sum(e for e, _ in hard)
    tot_20 = sum(e for e, _ in hard[:k20])
    print(f"\nOracle Escalation Efficiency: Top 20% docs ({k20}/{n_docs}) hold {tot_20/max(tot_all,1)*100:.1f}% of all target T3 errors.")
    print("Suggested CPU T3 Budget: T2 runs in ~{:.0f}ms avg/doc; routing ~15-20% hard docs/pages to Granite-Docling-258M + T-MAC Judge targets <1.2s amortized/doc.".format(total_ms / max(n_docs, 1)))


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(__doc__.strip())
        sys.exit(2)
    audit(sys.argv[1])

"""Post-training val manifest builder, Core Legal Scorecard evaluator for C++ JSONL, and entropy-cascade calibrator."""
import argparse
import json
import sys
from pathlib import Path

REGIONS = [
    "text", "provision", "list_item", "title", "heading", "quote", "note",
    "note_quote", "table", "contents", "headnote", "marginal_note",
    "furniture", "page_label", "line_label",
]
REG2ID = {r: i for i, r in enumerate(REGIONS)}
CORE_REGIONS = ("text", "provision", "list_item", "heading", "title", "note", "furniture")


def compact_prompt(full_prompt: str, mode: str = "", max_chars: int = 9500, strip_prevnext: bool = False, text_only: bool = False) -> str:
    if strip_prevnext:
        idx = full_prompt.find("TARGET_PAGE:")
        if idx < 0: idx = full_prompt.find("TARGET_LINES")
    else:
        idx = full_prompt.find("PREV_PAGE_TAIL:")
        if idx < 0: idx = full_prompt.find("NEXT_PAGE_HEAD:")
        if idx < 0: idx = full_prompt.find("TARGET_PAGE:")
    tail = full_prompt[idx:] if idx >= 0 else full_prompt
    if len(tail) > max_chars:
        tp_idx = tail.find("TARGET_PAGE:")
        if tp_idx > 0:
            ctx, target = tail[:tp_idx], tail[tp_idx:]
            budget = max(0, max_chars - len(target))
            if budget <= 64:
                tail = target
            else:
                kept, cur = [], 0
                for ln in reversed(ctx.splitlines()):
                    if cur + len(ln) + 1 > budget:
                        break
                    kept.append(ln)
                    cur += len(ln) + 1
                tail = ("\n".join(reversed(kept)) + "\n" if kept else "") + target
    mode_line = f"MODE: {mode}\n" if mode else ""
    if text_only:
        return "<|im_start|>user\nClassify each line in TARGET_LINES.\n" + mode_line + tail + "<|im_end|>\n"
    return "<|im_start|>user\n<__media__>Read the page image and classify each line in TARGET_LINES.\n" + mode_line + tail + "<|im_end|>\n"


def prepare_manifest(data_dir: Path, out_manifest: Path, prompt_dir: Path, strip_prevnext: bool = False, text_only: bool = False):
    prompt_dir.mkdir(parents=True, exist_ok=True)
    rows = [json.loads(l) for l in (data_dir / "val.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    lines_out = []
    for i, r in enumerate(rows):
        pfile = prompt_dir / f"v{i:04d}.txt"
        pfile.write_text(compact_prompt(r["prompt"], r.get("mode", ""), strip_prevnext=strip_prevnext, text_only=text_only), encoding="utf-8")
        lines_out.append(f"{data_dir / r['image']}\t{pfile}")
    out_manifest.write_text("\n".join(lines_out) + "\n", encoding="utf-8")
    print(f"Prepared {len(lines_out)} val manifest entries -> {out_manifest} (strip_prevnext={strip_prevnext}, text_only={text_only})", flush=True)


def _load_jsonl_preds(path: Path) -> dict[int, dict]:
    preds = {}
    for ln in path.read_text(encoding="utf-8").splitlines():
        if not ln.strip():
            continue
        obj = json.loads(ln)
        preds[obj["idx"]] = obj
    return preds


def evaluate_preds(val_rows: list[dict], preds: dict[int, dict]) -> dict:
    n_c = len(REGIONS)
    tp = [0] * n_c; fp = [0] * n_c; fn = [0] * n_c
    tot_l = ok_l = sta_tp = sta_fp = sta_fn = m_tp = m_fp = m_fn = r_tp = r_fp = r_fn = 0
    ord_pages = ord_ok = ord_nat = 0
    ents = []

    for idx, r in enumerate(val_rows):
        pr = preds.get(idx)
        if not pr:
            continue
        ents.append((pr.get("max_ent", 0.0), pr.get("mean_ent", 0.0)))
        gt_obj = json.loads(r["response"])
        gt_lines = [l for l in gt_obj.get("lines", []) if int(l.get("line", 0)) > 0]
        gt_by_ln = {int(l["line"]): l for l in gt_lines}
        pr_lines = pr.get("lines", [])
        pr_by_ln = {int(l["line"]): l for l in pr_lines}

        for ln_num, gl in gt_by_ln.items():
            pl = pr_by_ln.get(ln_num)
            if not pl:
                continue
            gi = REG2ID.get(gl.get("region", "text"), 0)
            pi = REG2ID.get(pl.get("region", "text"), 0)
            tot_l += 1
            if pi == gi:
                ok_l += 1; tp[gi] += 1
            else:
                fp[pi] += 1; fn[gi] += 1

            gs, ps = bool(gl.get("starts")), bool(pl.get("starts"))
            if ps and gs: sta_tp += 1
            elif ps and not gs: sta_fp += 1
            elif not ps and gs: sta_fn += 1

            gm, pm = bool(gl.get("markers")), bool(pl.get("m"))
            if pm and gm: m_tp += 1
            elif pm and not gm: m_fp += 1
            elif not pm and gm: m_fn += 1

            gr, prf = bool(gl.get("references")), bool(pl.get("r"))
            if prf and gr: r_tp += 1
            elif prf and not gr: r_fp += 1
            elif not prf and gr: r_fn += 1

        if len(gt_lines) >= 2:
            ord_pages += 1
            gt_ord = [int(l["line"]) for l in gt_lines]
            pr_ord = [int(l["line"]) for l in pr_lines if int(l["line"]) in gt_by_ln]
            nat_ord = sorted(gt_ord)
            if pr_ord == gt_ord: ord_ok += 1
            if nat_ord == gt_ord: ord_nat += 1

    f1s = [2 * tp[c] / max(2 * tp[c] + fp[c] + fn[c], 1) for c in range(n_c) if tp[c] + fn[c] > 0]
    core_f1s = [2 * tp[REG2ID[nm]] / max(2 * tp[REG2ID[nm]] + fp[REG2ID[nm]] + fn[REG2ID[nm]], 1) for nm in CORE_REGIONS if tp[REG2ID[nm]] + fn[REG2ID[nm]] > 0]
    key_cls = {nm: round(2 * tp[REG2ID[nm]] / max(2 * tp[REG2ID[nm]] + fp[REG2ID[nm]] + fn[REG2ID[nm]], 1), 4) for nm in CORE_REGIONS}
    return {
        "n": len(preds),
        "n_total": len(val_rows),
        "acc": ok_l / max(tot_l, 1),
        "coreF1": sum(core_f1s) / max(len(core_f1s), 1),
        "mF1": sum(f1s) / max(len(f1s), 1),
        "staF1": 2 * sta_tp / max(2 * sta_tp + sta_fp + sta_fn, 1),
        "mrkF1": 2 * m_tp / max(2 * m_tp + m_fp + m_fn, 1),
        "refF1": 2 * r_tp / max(2 * r_tp + r_fp + r_fn, 1),
        "ord_ok": ord_ok,
        "ord_pages": ord_pages,
        "ord_nat": ord_nat,
        "keyF1": key_cls,
        "ents": ents,
    }


def score_jsonl(data_dir: Path, pred_jsonl: Path):
    val_rows = [json.loads(l) for l in (data_dir / "val.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    preds = _load_jsonl_preds(pred_jsonl)
    m = evaluate_preds(val_rows, preds)
    print(
        f"CPP_SCORECARD ({m['n']}/{m['n_total']}p) | acc={m['acc']:.4f} "
        f"coreF1={m['coreF1']:.4f} mF1={m['mF1']:.4f} "
        f"| staF1={m['staF1']:.4f} mrkF1={m['mrkF1']:.4f} refF1={m['refF1']:.4f} "
        f"| ord={m['ord_ok']}/{m['ord_pages']} (nat={m['ord_nat']}/{m['ord_pages']}) | keyF1={m['keyF1']}",
        flush=True,
    )
    ents = m["ents"]
    if ents:
        mx = sorted(e[0] for e in ents)
        mn = sorted(e[1] for e in ents)
        n = len(mx)
        print(f"ENTROPY quantiles: max_ent p50={mx[n//2]:.3f} p80={mx[int(0.8*n)]:.3f} p90={mx[int(0.9*n)]:.3f} | mean_ent p50={mn[n//2]:.3f} p80={mn[int(0.8*n)]:.3f}", flush=True)


def calibrate_cascade(data_dir: Path, fast_jsonl: Path, teacher_jsonl: Path, fast_ms: float, teacher_ms: float):
    val_rows = [json.loads(l) for l in (data_dir / "val.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    fast_preds = _load_jsonl_preds(fast_jsonl)
    teacher_preds = _load_jsonl_preds(teacher_jsonl)
    n_pages = len(val_rows)
    t_metrics = evaluate_preds(val_rows, teacher_preds)
    f_metrics = evaluate_preds(val_rows, fast_preds)
    print(
        f"TEACHER ({teacher_ms:.1f} ms/p, {3600000.0/teacher_ms:.0f} p/hr): "
        f"acc={t_metrics['acc']:.4f} coreF1={t_metrics['coreF1']:.4f} mF1={t_metrics['mF1']:.4f} "
        f"staF1={t_metrics['staF1']:.4f} mrkF1={t_metrics['mrkF1']:.4f} refF1={t_metrics['refF1']:.4f} "
        f"ord={t_metrics['ord_ok']}/{t_metrics['ord_pages']}",
        flush=True,
    )
    print(
        f"FAST    ({fast_ms:.1f} ms/p, {3600000.0/fast_ms:.0f} p/hr): "
        f"acc={f_metrics['acc']:.4f} coreF1={f_metrics['coreF1']:.4f} mF1={f_metrics['mF1']:.4f} "
        f"staF1={f_metrics['staF1']:.4f} mrkF1={f_metrics['mrkF1']:.4f} refF1={f_metrics['refF1']:.4f} "
        f"ord={f_metrics['ord_ok']}/{f_metrics['ord_pages']}",
        flush=True,
    )

    mx_vals = sorted({float(p.get("max_ent", 0.0)) for p in fast_preds.values()})
    # Build threshold sweep: 0.0 (all teacher), quantile grid over max_ent, and inf (all fast)
    taus = [0.0]
    for q in range(98, 40, -2):
        idx = min(len(mx_vals) - 1, max(0, int(len(mx_vals) * q / 100.0)))
        taus.append(mx_vals[idx])
    taus.append(999.0)
    seen = set()
    uniq_taus = []
    for t in taus:
        r = round(t, 4)
        if r not in seen:
            seen.add(r); uniq_taus.append(t)

    print("\n--- Cascade Sweep (route to teacher if max_ent >= tau) ---", flush=True)
    best_hits = []
    for tau in uniq_taus:
        routed = 0
        blended = {}
        for idx in range(n_pages):
            fp = fast_preds.get(idx)
            tp = teacher_preds.get(idx)
            if fp is None and tp is None:
                continue
            use_teacher = fp is None or float(fp.get("max_ent", 0.0)) >= tau
            if use_teacher and tp is not None:
                routed += 1
                blended[idx] = tp
            else:
                blended[idx] = fp if fp is not None else tp
        m = evaluate_preds(val_rows, blended)
        frac = routed / max(len(blended), 1)
        blend_ms = fast_ms + frac * teacher_ms
        phr = 3600000.0 / max(blend_ms, 1e-6)
        hit = phr >= 15000.0 and m["acc"] >= t_metrics["acc"] and m["coreF1"] >= t_metrics["coreF1"]
        mark = " *HIT*" if hit else ""
        if hit:
            best_hits.append((tau, frac, phr, m))
        print(
            f"tau={tau:6.3f} route={frac*100:5.1f}% ({routed:3d}/{len(blended)}) | "
            f"{blend_ms:6.1f} ms/p ({phr:6.0f} p/hr) | "
            f"acc={m['acc']:.4f} coreF1={m['coreF1']:.4f} mF1={m['mF1']:.4f} "
            f"staF1={m['staF1']:.4f} mrkF1={m['mrkF1']:.4f} refF1={m['refF1']:.4f} "
            f"ord={m['ord_ok']}/{m['ord_pages']}{mark}",
            flush=True,
        )
    print(f"\nOperating points >= 15,000 p/hr & >= teacher acc/coreF1: {len(best_hits)}", flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-dir", type=Path, default=Path("/root/qwen_infer/v5_data"))
    ap.add_argument("--prepare-manifest", action="store_true")
    ap.add_argument("--strip-prevnext", action="store_true")
    ap.add_argument("--text-only", action="store_true")
    ap.add_argument("--out-manifest", type=Path, default=Path("/root/qwen_infer/val200_manifest.tsv"))
    ap.add_argument("--prompt-dir", type=Path, default=Path("/root/qwen_infer/val200_prompts"))
    ap.add_argument("--score-jsonl", type=Path, default=None)
    ap.add_argument("--calibrate-cascade", nargs=4, metavar=("FAST_JSONL", "TEACHER_JSONL", "FAST_MS", "TEACHER_MS"))
    args = ap.parse_args()
    if args.prepare_manifest:
        prepare_manifest(args.data_dir, args.out_manifest, args.prompt_dir, strip_prevnext=args.strip_prevnext, text_only=args.text_only)
    if args.score_jsonl:
        score_jsonl(args.data_dir, args.score_jsonl)
    if args.calibrate_cascade:
        f_j, t_j, f_ms, t_ms = args.calibrate_cascade
        calibrate_cascade(args.data_dir, Path(f_j), Path(t_j), float(f_ms), float(t_ms))


if __name__ == "__main__":
    main()

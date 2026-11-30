"""Export Sol-authored train pages to a compact Qwen2.5-VL QLoRA SFT dataset (.tar.gz).

Each sample is one target page:
  - JPEG image (long side <= 1024px)
  - User prompt: prompts.LINES + TARGET_LINES (extracted lines for that page)
  - Assistant target: exact JSON {"lines": [{"line": n, "text": null|str, "region": str, "starts": bool, "cell": int, "markers": [...], "references": [...]}]}

Strictly excludes partition == "test". Balances across genre_group.
"""
import argparse
from concurrent.futures import ProcessPoolExecutor
import gzip
import json
import os
import random
import tarfile
from collections import Counter, defaultdict
from pathlib import Path
import sys

import fitz  # PyMuPDF

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import prompts  # noqa: E402


def load_gold(path: Path) -> dict:
    raw = path.read_bytes()
    return json.loads(gzip.decompress(raw) if path.suffix == ".gz" else raw)


def build_page_samples(sha: str, gold: dict, pdf_path: Path, max_pages: int = 12, seed: int = 42, max_long_side: int = 1024):
    """Build (page_num, jpeg_bytes, user_prompt, assistant_json) for up to max_pages sampled BEFORE rendering."""
    # Group extracted lines by page
    lines_by_page = defaultdict(list)
    for ln in gold.get("lines", []):
        lines_by_page[ln["page"]].append(ln)

    # Group typed lines by page (in reading order)
    typed_by_page = defaultdict(list)
    for t in gold.get("typed", []):
        typed_by_page[t["page"]].append(t)

    if not lines_by_page or not typed_by_page:
        return []

    samples = []
    with fitz.open(pdf_path) as doc:
        page_count = len(doc)
        # Doc-level stats: median line height + repeating header/footer y-bands across >= 3 pages
        all_heights = []
        band_pages = defaultdict(set)
        for pno_all, lns_all in lines_by_page.items():
            if not (1 <= pno_all <= page_count):
                continue
            ph_all = max(doc[pno_all - 1].rect.height, 1.0)
            for ln in lns_all:
                bb = ln.get("bbox")
                if bb and len(bb) >= 4:
                    h = bb[3] - bb[1]
                    if h > 1.0:
                        all_heights.append(h)
                    y0_pct = int(round(100.0 * bb[1] / ph_all))
                    if y0_pct <= 12 or y0_pct >= 88:
                        ntxt = "".join("#" if c.isdigit() else c for c in (ln.get("text") or "").strip().lower())[:40]
                        band_pages[(y0_pct // 2, ntxt)].add(pno_all)
        all_heights.sort()
        med_h = all_heights[len(all_heights) // 2] if all_heights else 0.0

        cand_pages = [pno for pno in sorted(typed_by_page) if 1 <= pno <= page_count and lines_by_page.get(pno)]
        if len(cand_pages) > max_pages:
            cand_pages = sorted(random.Random(f"{seed}:{sha}").sample(cand_pages, max_pages))
        for pno in cand_pages:
            ext_lines = lines_by_page[pno]
            page = doc[pno - 1]
            rect = page.rect
            pw, ph = max(rect.width, 1.0), max(rect.height, 1.0)

            # Map line_id -> 1-based line number and original text, with normalized x0%,y0% + style/repeat hints
            id_to_num = {}
            id_to_text = {}
            numbered_lines = []
            for idx, ln in enumerate(ext_lines, 1):
                lid = ln.get("id")
                if lid:
                    id_to_num[lid] = idx
                    id_to_text[lid] = ln.get("text", "")
                bbox = ln.get("bbox")
                if bbox and len(bbox) >= 2:
                    x0 = int(round(100.0 * bbox[0] / pw))
                    y0 = int(round(100.0 * bbox[1] / ph))
                    hints = []
                    if len(bbox) >= 4 and med_h > 1.0:
                        hr = (bbox[3] - bbox[1]) / med_h
                        if hr >= 1.18 or hr <= 0.85:
                            hints.append(f"{hr:.1f}x")
                    if y0 <= 12 or y0 >= 88:
                        ntxt = "".join("#" if c.isdigit() else c for c in (ln.get("text") or "").strip().lower())[:40]
                        if len(band_pages.get((y0 // 2, ntxt), ())) >= 3:
                            hints.append("R")
                    hstr = ("," + ",".join(hints)) if hints else ""
                    numbered_lines.append(f"{idx} | {x0},{y0}{hstr} | {ln.get('text', '')}")
                else:
                    numbered_lines.append(f"{idx} | - | {ln.get('text', '')}")

            # Previous-page tail + next-page head (2 lines each) for cross-page continuity
            prev_tail = []
            if pno > 1 and typed_by_page.get(pno - 1):
                for pt in typed_by_page[pno - 1][-2:]:
                    prev_tail.append(f"{pt.get('region', 'text')} | {pt.get('text', '')}")
            next_head = []
            if pno < page_count and lines_by_page.get(pno + 1):
                for nl in lines_by_page[pno + 1][:2]:
                    next_head.append(nl.get("text", ""))

            # Build target lines array
            target_lines = []
            seen_nums = set()
            for t in typed_by_page[pno]:
                spans = t.get("spans") or []
                lid = spans[0].get("line_id") if spans else None
                num = id_to_num.get(lid, 0)
                if num != 0 and num in seen_nums:
                    continue
                if num != 0:
                    seen_nums.add(num)
                orig_text = id_to_text.get(lid, "") if num != 0 else ""
                t_text = t.get("text", "")
                corr_text = None if (num != 0 and t_text == orig_text) else t_text
                target_lines.append({
                    "line": num,
                    "text": corr_text,
                    "region": t.get("region", "text"),
                    "starts": bool(t.get("start", False)),
                    "cell": int(t.get("cell", 0) or 0),
                    "markers": t.get("markers") or [],
                    "references": t.get("references") or [],
                })

            if not target_lines:
                continue

            # Render page JPEG
            scale = min(max_long_side / max(rect.width, rect.height, 1.0), 2.0)
            pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
            jpeg_bytes = pix.tobytes("jpeg", jpg_quality=85)

            prev_block = ("\nPREV_PAGE_TAIL:\n" + "\n".join(prev_tail)) if prev_tail else ""
            next_block = ("\nNEXT_PAGE_HEAD:\n" + "\n".join(next_head)) if next_head else ""
            user_prompt = (
                prompts.LINES
                + f"\n\nTARGET_PAGE: page {pno} of {page_count}{prev_block}{next_block}\n\nTARGET_LINES (n | x0%,y0% | text):\n"
                + "\n".join(numbered_lines)
            )
            assistant_json = json.dumps({"page": pno, "lines": target_lines}, ensure_ascii=False)
            samples.append((pno, jpeg_bytes, user_prompt, assistant_json))
    return samples


def _export_doc_worker(task):
    """Top-level worker for ProcessPoolExecutor: renders up to max_pages of one doc."""
    sha, gold_p_str, pdf_path_str, genre, max_pages, seed = task
    try:
        samples = build_page_samples(sha, load_gold(Path(gold_p_str)), Path(pdf_path_str), max_pages=max_pages, seed=seed)
        return sha, genre, samples, None
    except Exception as exc:
        return sha, genre, [], str(exc)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--gold-root", type=Path, default=Path("benchmarks/local-data/gold"))
    ap.add_argument("--out", type=Path, default=Path(".tmp/vlm_sft_2k.tar.gz"))
    ap.add_argument("--max-train-pages", type=int, default=2000)
    ap.add_argument("--max-val-pages", type=int, default=150)
    ap.add_argument("--max-pages-per-doc", type=int, default=12)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--seed", type=int, default=42)
    args = ap.parse_args()

    old_root = Path(os.environ["LOCALAPPDATA"]) / "OpenLegalData"
    rng = random.Random(args.seed)

    # Collect Sol-authored train and development docs
    train_by_genre = defaultdict(list)
    val_docs = []

    for src_p in sorted(args.gold_root.glob("*/source.json")):
        sha_dir = src_p.parent
        sha = sha_dir.name
        src = json.loads(src_p.read_text(encoding="utf-8"))
        part = src.get("partition")
        if part not in ("train", "development"):
            continue
        pdf_rel = src.get("pdf")
        if not pdf_rel:
            continue
        pdf_path = old_root / pdf_rel
        if not pdf_path.exists():
            continue
        # Find a Sol-authored *-a gold
        sdir = sha_dir / "structure"
        if not sdir.exists():
            continue
        gold_p = None
        for run_dir in sorted(sdir.glob("*-a")):
            rec_p = run_dir / "receipt.json"
            if not rec_p.exists():
                continue
            rec = json.loads(rec_p.read_text(encoding="utf-8"))
            if "sol" not in str(rec.get("model", "")).lower():
                continue
            gp = run_dir / "gold.json.gz"
            if not gp.exists():
                gp = run_dir / "gold.json"
            if gp.exists():
                gold_p = gp
                break
        if gold_p is None:
            continue

        item = (sha, gold_p, pdf_path, src.get("genre_group", "unknown"))
        if part == "train":
            train_by_genre[item[3]].append(item)
        else:
            val_docs.append(item)

    print("Sol train docs by genre:", {k: len(v) for k, v in train_by_genre.items()})
    print("Sol dev docs:", len(val_docs))

    # Round-robin across genres for balanced train set
    for v in train_by_genre.values():
        rng.shuffle(v)
    rng.shuffle(val_docs)

    genres = sorted(train_by_genre.keys())
    train_queue = []
    idx = 0
    while any(train_by_genre.values()):
        g = genres[idx % len(genres)]
        if train_by_genre[g]:
            train_queue.append(train_by_genre[g].pop())
        idx += 1

    args.out.parent.mkdir(parents=True, exist_ok=True)
    train_records = []
    val_records = []
    genre_pages = Counter()

    with tarfile.open(args.out, "w") as tar, ProcessPoolExecutor(max_workers=args.workers) as pool:
        def add_bytes(arcname: str, data: bytes):
            import io
            ti = tarfile.TarInfo(name=arcname)
            ti.size = len(data)
            tar.addfile(ti, io.BytesIO(data))

        def run_split(queue, max_pages_total, split_name, records):
            tasks = [(sha, str(gp), str(pp), genre, args.max_pages_per_doc, args.seed) for sha, gp, pp, genre in queue]
            for sha, genre, samples, err in pool.map(_export_doc_worker, tasks, chunksize=2):
                if len(records) >= max_pages_total:
                    break
                if err:
                    print(f"skip {split_name} {sha[:12]}: {err}")
                    continue
                for pno, jpg, prompt, ans in samples:
                    if len(records) >= max_pages_total:
                        break
                    img_name = f"images/{split_name}/{sha[:12]}_p{pno:04d}.jpg"
                    add_bytes(img_name, jpg)
                    records.append({
                        "id": f"{sha[:12]}_p{pno:04d}",
                        "sha256": sha,
                        "page": pno,
                        "genre": genre,
                        "image": img_name,
                        "prompt": prompt,
                        "response": ans,
                    })
                    if split_name == "train":
                        genre_pages[genre] += 1

        run_split(train_queue, args.max_train_pages, "train", train_records)
        run_split(val_docs, args.max_val_pages, "val", val_records)

        add_bytes("train.jsonl", ("\n".join(json.dumps(r, ensure_ascii=False) for r in train_records) + "\n").encode("utf-8"))
        add_bytes("val.jsonl", ("\n".join(json.dumps(r, ensure_ascii=False) for r in val_records) + "\n").encode("utf-8"))

    size_mb = args.out.stat().st_size / 1e6
    print(f"Wrote {args.out} ({size_mb:.1f} MB): train={len(train_records)} pages, val={len(val_records)} pages")
    print("Train pages by genre:", dict(genre_pages.most_common()))


if __name__ == "__main__":
    main()

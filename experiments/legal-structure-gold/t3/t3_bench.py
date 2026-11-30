#!/usr/bin/env python3
"""
Phase B benchmark for T3-SpecVision on CPU:
Measures real per-page CPU latency and detection/rule-line yield of:
  1. Page bitmap render via pypdfium2
  2. heron-int8 (RT-DETR 640x640 INT8 ONNX) visual layout boxes
  3. Vectorized pixel ink rule-line + shaded-band projection features

Reads the asset manifest at legal-pdf-parser/runtime/layout/heron-int8/manifest.json.
"""

from __future__ import annotations

import glob
import json
import os
import statistics
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
import pypdfium2 as pdfium
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[3]
HERON_DIR = REPO_ROOT / "legal-pdf-parser" / "runtime" / "layout" / "heron-int8"


def load_heron(threads: int | None = None):
    manifest = json.loads((HERON_DIR / "manifest.json").read_text(encoding="utf-8"))
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    if threads is not None:
        opts.intra_op_num_threads = threads
        opts.inter_op_num_threads = 1
    sess = ort.InferenceSession(
        str(HERON_DIR / manifest["model"]["file"]),
        sess_options=opts,
        providers=["CPUExecutionProvider"],
    )
    return sess, manifest


def extract_pixel_rule_features(gray: np.ndarray) -> dict[str, int | float]:
    """
    Fast 1-pass pixel projection approximating Rust's bitmap rule-line & shading pass:
      - horizontal rule lines (continuous dark spans >= 25% page width)
      - vertical rule lines (continuous dark spans >= 12% page height)
      - shaded fill strips (rows whose 10th-percentile background gray is noticeably < 245)
    """
    h, w = gray.shape
    ink = gray < 180
    row_dark = ink.sum(axis=1) / float(w)
    col_dark = ink.sum(axis=0) / float(h)
    h_rules = int(np.sum(row_dark >= 0.25))
    v_rules = int(np.sum(col_dark >= 0.12))
    # Row background proxy using 75th percentile (white ~255, shaded table header ~210-240)
    row_bg = np.percentile(gray, 75, axis=1)
    shaded_rows = int(np.sum((row_bg < 242) & (row_bg > 80)))
    return {
        "h_rules": h_rules,
        "v_rules": v_rules,
        "shaded_rows": shaded_rows,
        "ink_frac": float(ink.mean()),
    }


def decode_heron_outputs(logits: np.ndarray, boxes: np.ndarray, labels: list[str], thresh: float):
    # logits: [1, 300, C], boxes: [1, 300, 4] (cx, cy, w, h normalized)
    probs = 1.0 / (1.0 + np.exp(-np.clip(logits[0], -30.0, 30.0)))
    cls_idx = probs.argmax(axis=-1)
    cls_score = probs[np.arange(probs.shape[0]), cls_idx]
    keep = cls_score >= thresh
    hits: dict[str, int] = {}
    for c in cls_idx[keep]:
        name = labels[int(c)] if int(c) < len(labels) else f"cls_{c}"
        hits[name] = hits.get(name, 0) + 1
    return hits


def benchmark(pdf_paths: list[Path], max_pages_per_pdf: int = 4, threads: int | None = None):
    sess, manifest = load_heron(threads=threads)
    labels = manifest["labels"]
    target_w, target_h = manifest["input"]["target_size"]
    scale = float(manifest["input"]["scale"])
    thresh = float(manifest["postprocess"]["score_threshold"])
    in_name = manifest["model"]["inputs"][0]
    boxes_name = manifest["model"]["outputs"]["boxes"]
    logits_name = manifest["model"]["outputs"]["logits"]

    # Warmup run on dummy tensor
    dummy = np.zeros((1, 3, target_h, target_w), dtype=np.float32)
    sess.run([logits_name, boxes_name], {in_name: dummy})

    render_ms, heron_ms, pixel_ms, total_ms = [], [], [], []
    summaries = []

    for pdf_path in pdf_paths:
        doc = pdfium.PdfDocument(str(pdf_path))
        n_pages = min(len(doc), max_pages_per_pdf)
        for pno in range(n_pages):
            t0 = time.perf_counter()
            page = doc[pno]
            w_pt, h_pt = page.get_size()
            # Render directly near 640px max side (~72-96 DPI) for 1-pass visual sight
            zoom = 640.0 / max(w_pt, h_pt, 1.0)
            pil = page.render(scale=zoom).to_pil().convert("RGB")
            t1 = time.perf_counter()

            # Pixel rule/shading probe on rendered bitmap
            gray = np.asarray(pil.convert("L"), dtype=np.uint8)
            px = extract_pixel_rule_features(gray)
            t2 = time.perf_counter()

            # Resize to exact 640x640 NCHW float32 for heron-int8
            resized = pil.resize((target_w, target_h), Image.BILINEAR)
            arr = np.asarray(resized, dtype=np.float32) * scale
            nchw = np.transpose(arr, (2, 0, 1))[None, ...]
            logits, boxes = sess.run([logits_name, boxes_name], {in_name: nchw})
            hits = decode_heron_outputs(logits, boxes, labels, thresh)
            t3 = time.perf_counter()

            rm = (t1 - t0) * 1000.0
            pm = (t2 - t1) * 1000.0
            hm = (t3 - t2) * 1000.0
            tm = (t3 - t0) * 1000.0
            render_ms.append(rm)
            pixel_ms.append(pm)
            heron_ms.append(hm)
            total_ms.append(tm)
            summaries.append((pdf_path.name, pno + 1, len(doc), rm, pm, hm, tm, px, hits))
        doc.close()

    print(f"T3-SpecVision CPU Benchmark (threads={threads or 'default'}, pages={len(total_ms)} across {len(pdf_paths)} PDFs)")
    print(f"  Render : mean={statistics.mean(render_ms):6.1f} ms  median={statistics.median(render_ms):6.1f} ms")
    print(f"  Pixel  : mean={statistics.mean(pixel_ms):6.1f} ms  median={statistics.median(pixel_ms):6.1f} ms")
    print(f"  Heron8 : mean={statistics.mean(heron_ms):6.1f} ms  median={statistics.median(heron_ms):6.1f} ms")
    print(f"  TOTAL  : mean={statistics.mean(total_ms):6.1f} ms  median={statistics.median(total_ms):6.1f} ms  max={max(total_ms):6.1f} ms")
    print("\nSample page visual signals (rules/shading + heron boxes):")
    for name, pno, totp, rm, pm, hm, tm, px, hits in summaries[:10]:
        print(f"  {name} p{pno}/{totp}: {tm:5.1f}ms (H={hm:4.1f} R={rm:4.1f} P={pm:3.1f}) "
              f"rules=({px['h_rules']}h,{px['v_rules']}v,shade={px['shaded_rows']}) boxes={hits}")


def main():
    candidates = [
        Path(p)
        for p in sorted(glob.glob(r"E:\OpenLegalData\official-gold\pdfs\byid\*.pdf"))[:5]
    ]
    wayback = Path(r"C:\Users\elias\AppData\Local\OpenLegalData\corpus\decisia\wayback\8662-en.pdf")
    if wayback.exists():
        candidates.append(wayback)
    if not candidates:
        raise SystemExit("No local sample PDFs found.")
    for th in (None, 4):
        benchmark(candidates, max_pages_per_pdf=3, threads=th)
        print()


if __name__ == "__main__":
    main()

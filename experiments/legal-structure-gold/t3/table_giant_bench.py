#!/usr/bin/env python3
"""
Phase B benchmark for decoupled CPU Table Recognition ("shoulders of giants"):
Uses heron-int8 to crop `table` regions (or page fallback) and runs SLANet_plus (7.76 MB ONNX)
on CPUExecutionProvider to measure ms/table and decoded HTML grid structure.
"""

from __future__ import annotations

import glob
import json
import statistics
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
import pypdfium2 as pdfium
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[3]
HERON_DIR = REPO_ROOT / "legal-pdf-parser" / "runtime" / "layout" / "heron-int8"
SLANET_URL = "https://www.modelscope.cn/models/RapidAI/RapidTable/resolve/v2.0.0/slanet-plus.onnx"
SLANET_SHA256 = "d57a942af6a2f57d6a4a0372573c696a2379bf5857c45e2ac69993f3b334514b"
SLANET_PATH = REPO_ROOT / ".tmp" / "slanet-plus.onnx"

MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)


def build_vocab(meta_chars: str) -> list[str]:
    chars = [c for c in meta_chars.splitlines() if c != ""]
    if "<td></td>" not in chars:
        chars.append("<td></td>")
    if "<td>" in chars:
        chars.remove("<td>")
    return ["sos"] + chars + ["eos"]


def preprocess_slanet(crop: Image.Image, max_len: int = 488):
    w, h = crop.size
    ratio = max_len / max(h, w)
    rw, rh = max(1, int(w * ratio)), max(1, int(h * ratio))
    resized = np.asarray(crop.resize((rw, rh), Image.BILINEAR), dtype=np.float32) / 255.0
    normed = (resized - MEAN) / STD
    canvas = np.zeros((max_len, max_len, 3), dtype=np.float32)
    canvas[:rh, :rw, :] = normed
    return np.transpose(canvas, (2, 0, 1))[None, ...], (h, w, ratio)


def decode_slanet(bbox_preds: np.ndarray, probs: np.ndarray, vocab: list[str], hw_ratio):
    h, w, _ = hw_ratio
    ratio = min(488.0 / h, 488.0 / w)
    w_ratio = 488.0 / (w * ratio)
    h_ratio = 488.0 / (h * ratio)

    end_idx = len(vocab) - 1
    ignored = {0, end_idx}
    idx_seq = probs[0].argmax(axis=-1)
    max_p = probs[0].max(axis=-1)

    tokens, boxes, scores = [], [], []
    td_set = {"<td>", "<td", "<td></td>"}
    for i, cid in enumerate(idx_seq):
        cid = int(cid)
        if i > 0 and cid == end_idx:
            break
        if cid in ignored or cid >= len(vocab):
            continue
        tok = vocab[cid]
        tokens.append(tok)
        scores.append(float(max_p[i]))
        if tok in td_set:
            b = bbox_preds[0, i].copy()
            b[0::2] *= w * w_ratio
            b[1::2] *= h * h_ratio
            if not np.all(b == 0):
                boxes.append(b)
    return tokens, boxes, float(np.mean(scores)) if scores else 0.0


def find_table_crops_with_heron(pdf_paths: list[Path], max_pages: int = 5):
    manifest = json.loads((HERON_DIR / "manifest.json").read_text(encoding="utf-8"))
    labels = manifest["labels"]
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    heron = ort.InferenceSession(str(HERON_DIR / manifest["model"]["file"]), opts, providers=["CPUExecutionProvider"])
    in_name = manifest["model"]["inputs"][0]
    b_name = manifest["model"]["outputs"]["boxes"]
    l_name = manifest["model"]["outputs"]["logits"]

    crops = []
    for pdf_path in pdf_paths:
        doc = pdfium.PdfDocument(str(pdf_path))
        for pno in range(min(len(doc), max_pages)):
            page = doc[pno]
            w_pt, h_pt = page.get_size()
            det_pil = page.render(scale=640.0 / max(w_pt, h_pt, 1.0)).to_pil().convert("RGB")
            arr = np.asarray(det_pil.resize((640, 640), Image.BILINEAR), dtype=np.float32) * float(manifest["input"]["scale"])
            logits, boxes = heron.run([l_name, b_name], {in_name: np.transpose(arr, (2, 0, 1))[None, ...]})
            probs = 1.0 / (1.0 + np.exp(-np.clip(logits[0], -30.0, 30.0)))
            cls_idx = probs.argmax(axis=-1)
            cls_sc = probs[np.arange(probs.shape[0]), cls_idx]
            hi_pil = None
            for qi in np.where((cls_sc >= 0.35) & np.array([labels[int(c)] == "table" for c in cls_idx]))[0]:
                if hi_pil is None:
                    hi_pil = page.render(scale=2.0).to_pil().convert("RGB")  # 144 DPI for sharp table crop
                cx, cy, bw, bh = boxes[0, qi]
                W, H = hi_pil.size
                x0 = max(0, int((cx - 0.5 * bw) * W) - 8)
                y0 = max(0, int((cy - 0.5 * bh) * H) - 8)
                x1 = min(W, int((cx + 0.5 * bw) * W) + 8)
                y1 = min(H, int((cy + 0.5 * bh) * H) + 8)
                if x1 - x0 >= 40 and y1 - y0 >= 40:
                    crops.append((f"{pdf_path.name}:p{pno+1}", float(cls_sc[qi]), hi_pil.crop((x0, y0, x1, y1))))
        doc.close()
    return crops


def ensure_slanet() -> Path:
    if SLANET_PATH.exists():
        return SLANET_PATH
    import hashlib
    import requests
    SLANET_PATH.parent.mkdir(parents=True, exist_ok=True)
    r = requests.get(SLANET_URL, stream=True, timeout=60)
    r.raise_for_status()
    h = hashlib.sha256()
    with open(SLANET_PATH, "wb") as f:
        for chunk in r.iter_content(1048576):
            f.write(chunk)
            h.update(chunk)
    if h.hexdigest() != SLANET_SHA256:
        SLANET_PATH.unlink(missing_ok=True)
        raise RuntimeError("SHA256 mismatch for slanet-plus.onnx")
    return SLANET_PATH


def main():
    slanet_path = ensure_slanet()
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    sess = ort.InferenceSession(str(slanet_path), opts, providers=["CPUExecutionProvider"])
    vocab = build_vocab(sess.get_modelmeta().custom_metadata_map["character"])
    in_name = sess.get_inputs()[0].name
    out_names = [o.name for o in sess.get_outputs()]

    pdfs = [Path(p) for p in sorted(glob.glob(r"E:\OpenLegalData\official-gold\pdfs\byid\*.pdf"))[:8]]
    crops = find_table_crops_with_heron(pdfs, max_pages=5)
    print(f"Found {len(crops)} table crops across {len(pdfs)} PDFs")
    if not crops:
        return

    # Warmup
    dummy = np.zeros((1, 3, 488, 488), dtype=np.float32)
    sess.run(out_names, {in_name: dummy})

    latencies = []
    for tag, det_sc, crop in crops:
        t0 = time.perf_counter()
        inp, hw_ratio = preprocess_slanet(crop)
        bbox_preds, struct_probs = sess.run(out_names, {in_name: inp})
        tokens, cell_boxes, conf = decode_slanet(bbox_preds, struct_probs, vocab, hw_ratio)
        ms = (time.perf_counter() - t0) * 1000.0
        latencies.append(ms)
        rows = tokens.count("<tr>")
        spans = sum(1 for t in tokens if "span=" in t)
        print(f"  {tag:18s} det={det_sc:.2f} size={crop.size[0]}x{crop.size[1]:4d} -> {ms:5.1f}ms | rows={rows:2d} cells={len(cell_boxes):3d} spans={spans} conf={conf:.3f} head={''.join(tokens[:14])}")

    print(f"\nSLANet_plus CPU Latency (N={len(latencies)}): mean={statistics.mean(latencies):.1f} ms  median={statistics.median(latencies):.1f} ms  max={max(latencies):.1f} ms")


if __name__ == "__main__":
    main()

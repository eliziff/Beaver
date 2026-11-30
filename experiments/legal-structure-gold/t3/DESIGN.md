# T3 CPU-Native High-Accuracy Tier (`T3-SpecVision` + `T3-Judge`)

Goal: reach **VLM-level layout, table, hierarchy, and multi-doc accuracy** on CPU while staying **fast (~0.5–1.5s/PDF amortized)** and reusing `legal-pdf-parser`'s pure-Rust extraction + `doc2` draft.

Unlike naive VLM OCR pipelines that burn ~25–50s/page autoregressively re-transcribing text on CPU, T3 never re-transcribes already-extracted PDF lines. Every operation predicts structured labels, column grids, or **constrained Line-ID delta ops** over `doc2`'s draft.

---

## Architecture Overview

### Prong 1: 1-Pass Visual Sight (`T3-SpecVision`, ~40–80ms/page on CPU)
Even with `doc2` v3's cross-page and global-block transformers, `doc2` is text+geometry blind to pixels (drawn cell borders, shaded headers, thin horizontal rules, double-column gutters, visual drop-caps).

1. **Already-Shipped Asset Reuse (`legal-pdf-parser/runtime/layout/heron-int8/model.onnx`):**
   - Run RT-DETR `heron-int8` (`640x640`, INT8 ONNX) **only on pages routed to T3** (or cached per page) to extract visual boxes (`table`, `footnote`, `paragraph_title`, `header`, `footer`, `list`, `caption`, `doc_title`).
2. **Rust Pixel Projection Features (sub-5ms/page):**
   - From the rendered page bitmap (already rendered when visual layout runs), compute per-line visual statistics in Rust (`legal-pdf-extraction-processor`):
     - horizontal/vertical ink rule-line alignment around the bbox (top/bottom/left/right rule strength -> crisp table grid & footnote separator detection)
     - background fill luminance delta (shaded table headers / sidebars / exhibit stamps)
     - stroke density / boldness contrast vs page median font
3. **Lightweight RoIAlign Cross-Head (`Detect` Visual Adapter):**
   - Concatenate `[heron_iou_scores (7), pixel_rule_feats (8)]` into a compact linear projection added at `Detect`'s line representation for T3-routed pages, OR directly feed them into the T3 grid/region refiner.

### Prong 2: Selective Line-ID Delta Judge (`T3-Judge`, ~0.5–1.5s/PDF on CPU)
Only ~15–20% of pages contain true structural ambiguity (tables, TOCs, front-matter/multi-doc transitions, complex nested headings, marginalia). On clean body prose, `doc2` already clears `~0.97+`.

1. **Uncertainty & Structural Gate (`router_audit.py`):**
   - Compute per-page routing score from:
     - low marginal entropy / top-2 margin on `detect.role`, `order.role_head`, `order.goes_on`, `order.successor`, `headings.parent`
     - presence of `TABLE`, `CONTENTS`, `NOTE`, `START`, or `PAGE_LABEL` transition anomalies
2. **CPU-Optimal Model Family + Kernels:**
   - **Visual Hard Pages (Tables / Multi-Col / Exhibits):** **Granite-Docling-258M** (Q4_K / W8A8, ~180 MB) or **PaddleOCR-VL-0.9B** (Q4_K / 1.58-bit, ~550 MB), LoRA-finetuned on `[page_image + indexed line list]` -> emits **only** JSON/grammar-constrained **Line-ID ops** (`cell(k, row, col)`, `role(k, R)`, `join(k1, k2)`) instead of full Markdown text (~20–60 output tokens vs 700!).
   - **Document Outline / Multi-Doc Boundary / Statute Tree Judge:** **BitNet-b1.58-2B** with **T-MAC LUT kernels** (`bitnet.cpp`, AVX2/AVX-512/NEON, ~50–100 tok/s CPU) or **Qwen3-1.7B Q4_K** (`llama.cpp` + KleidiAI), fed a compressed sketch of ONLY headings + doc-boundary candidates + first lines (`~400–1200` tokens for an entire 100-page PDF) -> outputs depth/parent/doc-start fixes in **< 0.8s** on CPU.

---

## Implementation Phases

1. **Phase A (Data & Routing Calibration — Zero Rust risk):** Run `router_audit.py` on development grade outputs (`oracle14-model.json`) to quantify exact headroom per layer (`table`, `heading_steps`, `document`, `page_numbers`) and verify escalation hit rates at 10% / 20% page budgets.
2. **Phase B (1-Pass Visual Sight Proof):** Build a Rust/Python feature probe extracting `heron-int8` IoU + bitmap rule/shading features over dev pages and measure lift on `table`, `table_cells`, and `page_numbers` when fused into `Detect`/linear calibrator.
3. **Phase C (Line-ID LoRA Teacher/Student Distill + T-MAC Benchmark):** Generate `(page_image + numbered lines) -> Line-ID delta ops` SFT pairs from `gold_store`, LoRA-finetune `Granite-Docling-258M` + `Qwen3-1.7B`/`BitNet-2B` on Colab, and benchmark end-to-end CPU tok/s + F1 on `store-dev`.

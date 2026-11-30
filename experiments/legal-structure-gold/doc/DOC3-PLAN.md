# Doc3 + DocSplit v2 + VLM Flywheel Architecture Plan

Goal: Close the gap between the CPU-bound structured parser and frontier multimodal VLM quality while preserving deterministic PDF span grounding, zero text hallucination, and fast local inference.

## Verified Progress & Observed Metrics (2026-11-28)

### Phase 1: Deterministic Runtime Fixes & Hierarchy Pretraining (Verified)
- **Exact Goracle Gate**: `oracle23b-goracle` (`329` docs, `0` errors) matched `oracle20-goracle` identically across all `41/41` metrics (`transcription f1 = 0.9999963991660726`, `diffs = {}`).
- **`reader.rs` Table & Boundary Decode Fixes (`legal-pdf-doc`)**:
  - Added `in_table_context` guard in `clamp_mid_page_notes` so 1–3 digit `TABLE` cells next to/aligned with `TABLE` lines are not demoted to `TEXT`, plus trapped 1–3 line gap bridging.
  - Updated `decode.cells` in `reader.rs` to preserve visual row membership (`opens` / `resumes`) across fragmented lines while preserving oracle paths.
  - Relaxed `starts` decoding gate (`combined > decode.start + 0.15 && det_s > -1.5 && ord_s > -0.7`).
- **End-to-End `584`-Doc Development Grade (`oracle23` vs `oracle23b`, `C:\Users\elias\fable\grader_v5.exe`)**:
  - `oracle23` (`t2_doc2_v4c`, `64k` vocab, pre-fix): `roles 0.9653`, `hierarchy 0.7804`, `document 0.3877`, `table 0.0354`, `table_cells 0.0825`, `units_table 0.3204`.
  - `oracle23b` (`t2_doc2_v4c`, `64k` vocab, with `reader.rs` fixes): `roles 0.9653`, `hierarchy 0.7927`, `hierarchy_units 0.9231`, `hierarchy_roles 0.8608`, `document 0.3987`, `table 0.1062` (**3.0x** total F1), `table_cells 0.1386`, `units_table 0.4927` (`+0.1723`), `units_text 0.7962`, `groups 0.8724`.

### Phase 2: Doc3Vision (`MobileNetV3-Small FPN`) + `packs_v5` + `t2_doc3_v5`
- **QA-Verified Vision Shards (`structure-gold vision-data`)**:
  - Exported `18,335` train + `1,665` dev pages (`table=661`, `starts=678`, `72` train shards, `7` dev shards, `0` test pages, `skipped_missing_pdf=0`, `skipped_missing_inputs=0`, `skipped_blank=680`, `skipped_no_lines=1`) into `D:\docfit\doc3_vision_data`.
- **`Doc3Vision` (`vision_backbone.py`, `doc3_vision_train.py`, `doc3_vision_colab.ipynb`)**:
  - Pretrained `MobileNetV3-Small` top-down FPN (`1,168,001` params, `bf16`) trained 20 epochs on RTX 3080 Ti over pure rendered `512x384` RGB images (zero text inputs).
  - Best checkpoint (`D:\docfit\doc3_vision_run\doc3_vision.pt`): dev `tbl_dice 0.6045`, `tbl_iou 0.4332`, `line_acc 0.7320`, `start_f1 0.3367`, `kind_acc 0.4811` (peak `tbl_dice 0.6218`, `line_acc 0.7352` at ep 15).
  - Exported `doc3_vision.onnx` (`4,684,959` bytes), verified via CUDA ONNX Runtime.
- **Vision-Enriched Packs & `t2_doc3_v5` (`enrich_packs_vision.py`, `docparse.py`)**:
  - Enriched all `809` packs (`772` train + `37` dev) into `C:\docdata\packs_v5` (`vis_dim=64`, `91.55%` non-zero `line_vis`, `int8` scaled `127/4`, 0 NaNs).
  - Trained `t2_doc3_v5` 20 epochs (`--init dom_construct.pt`, `--max-body-nodes 2048` `crop_tree`) with zero OOMs; best epoch 18 (`development 0.8976`).
  - Pack-level dev vs `t2_doc2_v4c` (ep 19): `body_parent` `0.9439 -> 0.9480` whole, `body_parent_links` `0.8628 -> 0.8742` whole (`0.8645 -> 0.8757` dev), `heading_openings_f1` `0.8442 -> 0.8515` whole (`0.8367 -> 0.8446` dev), `note_of` `0.9513 -> 0.9555` whole.
  - Exported `D:\docfit\t2_doc3_v5\export_v64k\doc.safetensors` (`14.91 MB`, active `detect.vis.*` `int8`/`f32` weights verified).
  - End-to-end `oracle24` (`584` docs, `0` errors) ran without runtime `doc3_vision.onnx` wired into `grader_v5.exe` (`line_vis=None` -> `detect.vis` saw zeros at inference), dropping `roles 0.9382` and `document 0.1362`. **Next action before re-grading `oracle24`:** wire `doc3_vision.onnx` execution into `legal-pdf-structure` / `legal-pdf-doc` `Inputs::of` AND add visual modality dropout (`drop_vis`) in `docparse.py::line_states`.

### Dedicated Multimodal Document Splitter (`DocSplit v2`, `docsplit_multimodal.py`)
- Consolidated **2,592** zero-leakage multi-source packets (`0` test SHAs/families; `1,767` train across `pss_unassigned=444`, `pss_train=369`, `b7=58`, `b11=15`, `b12=33`, `store_v4_train=275`, `store_single=573`; `300` `pss_development`; `525` `store_v4_dev`) with `Doc3Vision` (`64d`) + `intfloat/multilingual-e5-small` (`top 384d + bot 384d`) + `36d` page geometry + `8d` pairwise deltas + Bidirectional Transformer.
- **`docsplit_v2_run` (`dim=256, layers=3, dropout=0.15, wd=0.02, 2,988,802 params`)**:
  - Best `cal_f1 = 0.4599 @ 0.35` (ep 13); peak `pss_dev f1 = 0.4476` (ep 11, `P=0.381 R=0.542`, beating the `0.424` baseline); peak `store_dev f1 = 0.3711` (ep 2, `P=0.277 R=0.562`).
  - Exported and ORT-verified `D:\docfit\docsplit_v2_run\docsplit_seq.onnx`.
- **Ablation (`docsplit_v2_reg`, `dim=128, layers=2, dropout=0.35, wd=0.10, 640,770 params`)**: underfit (`cal_f1 = 0.4104 @ 0.65`, `pss_dev f1 = 0.4031`).

### Phase 3: VLM LoRA Teacher & Knowledge Distillation (`doc3_vlm_colab.ipynb`)
- Staged Colab A100 LoRA fine-tuning notebook for `Qwen/Qwen2.5-VL-3B-Instruct` targeting up to `6,000` hard `train`-split pages (complex tables, court forms, compilations, document boundaries) using deterministic `L<idx>` line box anchors.

## Next Immediate Engineering Steps
1. Wire `doc3_vision.onnx` + `roi_align_lines` into `legal-pdf-doc::Inputs::of` / `legal-pdf-structure` (matching `vision.rs::quantize_vis` & `resize_pixmap_rgb`) and add `drop_vis` (`p=0.25`) in `docparse.py::line_states` so pure-CPU fallback and vision-enabled runtime both score accurately on `oracle24+`.
2. Wire `docsplit_seq.onnx` into the document-splitting pipeline (`legal-pdf-doc` / `split`) as a sequence boundary stage alongside Viterbi/region starts.
3. Run `doc3_vlm_colab.ipynb` on Colab A100 over `doc3_vision_data` uploaded to Drive `docfit_v4` (`1gxp5ce084q0G3JUSlPTL_cyN8U2Rltdx`) to distill hard-page pseudo-labels (`--distill`).

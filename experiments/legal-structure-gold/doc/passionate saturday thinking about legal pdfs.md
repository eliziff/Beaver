# Passionate Saturday Thinking About Legal PDFs

## Core Goal
Mid-to-high 90s (~95–98%+) on legal-specific structure metrics — **provisions**, **numbered paragraphs** (`starts` + `markers`), **headings / `heading_steps`**, **footnotes / `note_references`**, **page numbers** (`page_label`), **marginal notes**, **reading order**, and **document splitting** — while keeping runtime inference fast and CPU-bound on a normal laptop.

## The `wedit` Split: Mechanical Rust vs. Semantic LLM
Borrowing the core design principle from `wedit` (separate fast mechanical execution from short, targeted semantic judgments):

1. **Within-document legal structure → 100% fast CPU Rust (`legal-pdf-doc` + `Indra` + `pdf-inspector`)**
   - `provisions`, `numbered paragraphs`, `headings`/`heading_steps`, `footnotes`/`note_references`, `page numbers`, `marginal_note`, and `reading order` are strongly grounded in geometry, typography, numbering syntax, and local phrasing.
   - A distilled contextual CPU model in Rust (replacing frozen `Model2Vec` unigrams) can reach mid-to-high 90s on these without an LLM at inference time.
   - Keep `net.rs`'s existing 6×16 AVX2+FMA `f32` microkernel (benchmarked `4.59 ms` vs `4.69 ms` for plain AVX2 `maddubs` on `256×384 → 1536`; only use INT8 on hardware VNNI or memory-bound small-batch layers).

2. **Hard same-case document splitting → empirically test Rust pre-filter recall vs. 1-call whole-bundle LLM summary**
   - Real same-case multi-document bundles (e.g. the 156-page RCMP occurrence bundle `26091460`) share the same file number, accused, officers, and templates. Pure-CPU `DocSplit v3` stalled at `0.466` F1 on `pss_dev` (`0.3955` on `oracle23b`), largely because train only has **`1,280` real positive boundaries** (vs. 500k+ lines for within-document structure).
   - **Open empirical question**: Can a fast Rust geometric/header pre-filter hit **≥99% recall** on same-case bundles where consecutive documents share the same template? If not, don't risk dropping boundaries — instead, extract a compact 2-line-per-page digest in Rust (~6k tokens for a 150-page bundle) and send the **whole bundle in 1 single LLM call** (~3 seconds on `gemini-4-hydrogen`) with zero pre-filter recall loss.
   - Any robust pure-CPU splitter will need **5k–10k+ real multi-doc boundaries** (same-case disclosure, court records, exhibits — not synthetic stapled PDFs).

3. **OCR arbitration (already fixed in `recognition.rs`)**
   - 55% of `units_provision` errors in `oracle23b` (`1,473 / 2,669`) came from 37 degraded-transcription PDFs where `recognize_pdf` threw away clean Indra OCR in favor of garbled embedded text layers.
   - Fixed via `keep_native_layer(...)` in `legal-pdf-parser/legal-pdf-extraction-processor/src/pdf/recognition.rs` (`10 passed; 0 failed`).

## Teacher Quality & Training Data Factory
Never compromise training data quality. Measured head-to-head on paired non-test `b5-a` docs:

| Teacher | Line-role acc vs Sol `b5-a` | Notes |
|---|---|---|
| **`gemini/gemini-4-hydrogen`** (`hydro-a`, 5-doc probe) | **`0.9873`** | Highest of all (beat Sol `0.9810`, Claude `0.9778`, Spark `0.9778`); 2,000 RPD on Google AI Ultra |
| **`claude/claude-opus-5-5 (high)`** (`claude-c`, 21 docs) | **`0.9687`** | Strongest full-21-doc baseline |
| **`opencode-go/muse-spark-1.3-contributor (none)`** (`go-e`, 21 docs) | **`0.9486`** | ~62 docs / ~1,100 pages per 5h window; `effort=max` overthought (`-0.75 pp`) |
| `gpt-6.1-sol (low)` (`b5-b`, 21 docs) | `0.9440` | Sol self-consistency baseline |
| `opencode-go/deepseek-v4.1-flash` (`ds-d`, 20 docs) | `0.8900` | Too weak — do not use |

### In-House VLM Teacher (`Qwen3-VL-8B` LoRA) Gate
- **v2** (2k pages, 1-letter codes, `512px`, frozen vision projector, `markers`/`references` `line_id` bug) was **not** Sol tier (`region 0.8959`, `heading 0.70`, `note 0.77`, `page_label 0.83`, `references 0.04`).
- **v3** (training on `16,703` Sol `train` pages, natural region names, `768px`, `rsLoRA r=64`, `finetune_vision_layers=True`, `LengthGroupedTrainer`, fixed `markers`/`references`, CER + false-edit eval): **hard gate — only use for bulk authoring if it clears `≥0.95` across all key metrics** (with bottom-10% logprob escalated to Hydrogen / Claude / Sol). Otherwise stick strictly to subscription teachers (`gemini-4-hydrogen`, Claude Opus, Sol, Muse Spark).

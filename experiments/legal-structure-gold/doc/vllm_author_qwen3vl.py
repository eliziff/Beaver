"""High-throughput batched vLLM bulk authoring for fine-tuned Qwen3-VL LoRA.

Runs continuous-batched vLLM inference with prefix caching and token logprobs over a
packed .tar of target pages, decodes the 2-char compact TSV back to exact LINES JSON,
and emits an escalation list for any page that fails schema validation or falls below
the confidence threshold (mean logprob).
"""
import argparse
import json
import math
import tarfile
from pathlib import Path

from PIL import Image
from vllm import LLM, SamplingParams
from vllm.lora.request import LoRARequest

VALID_REGIONS = (
    "text", "provision", "list_item", "title", "heading",
    "quote", "note", "note_quote", "table", "contents",
    "headnote", "marginal_note", "furniture", "page_label", "line_label",
)
VALID_REGION_SET = set(VALID_REGIONS)


class PageTSVLogitsProcessor:
    """O(1)-per-token stateful constrained decoder for compact TSV output.

    Enforces:
      1. Exact bijection of line IDs {1..N} in any reading order (forces EOS once empty).
      2. Only the 15 valid region names after the first tab on each line.
    Avoids re-decoding `generated_ids` on every token by tracking incremental state.
    """

    def __init__(self, tokenizer, expected_lines: int):
        self.tok = tokenizer
        self.expected = expected_lines
        self.eos_id = tokenizer.eos_token_id
        self._id_cache = {}
        self._tok_str_cache = {}
        self._region_first_ids = list({
            tokenizer.encode(r, add_special_tokens=False)[0] for r in VALID_REGIONS
        })
        self._remaining = set(range(1, expected_lines + 1))
        self._last_len = 0
        self._cur_line = ""
        self._tab_count = 0

    def _tok_str(self, tid: int) -> str:
        s = self._tok_str_cache.get(tid)
        if s is None:
            s = self.tok.decode([tid], skip_special_tokens=False)
            self._tok_str_cache[tid] = s
        return s

    def _first_tokens_for_ints(self, nums: set[int]) -> list[int]:
        out = set()
        for n in nums:
            tid = self._id_cache.get(n)
            if tid is None:
                tid = self.tok.encode(str(n), add_special_tokens=False)[0]
                self._id_cache[n] = tid
            out.add(tid)
        return list(out)

    def _advance(self, generated_ids):
        if len(generated_ids) < self._last_len:
            self._remaining = set(range(1, self.expected + 1))
            self._last_len = 0
            self._cur_line = ""
            self._tab_count = 0
        for tid in generated_ids[self._last_len:]:
            chunk = self._tok_str(tid)
            if "\n" in chunk:
                parts = chunk.split("\n")
                self._cur_line += parts[0]
                if "\t" in self._cur_line:
                    try:
                        self._remaining.discard(int(self._cur_line.split("\t", 1)[0]))
                    except ValueError:
                        pass
                for mid in parts[1:-1]:
                    if "\t" in mid:
                        try:
                            self._remaining.discard(int(mid.split("\t", 1)[0]))
                        except ValueError:
                            pass
                self._cur_line = parts[-1]
                self._tab_count = self._cur_line.count("\t")
            else:
                self._cur_line += chunk
                self._tab_count += chunk.count("\t")
        self._last_len = len(generated_ids)

    def __call__(self, prompt_ids, generated_ids, logits):
        if self.expected <= 0:
            return logits
        self._advance(generated_ids)
        if self._cur_line == "":
            allowed = [self.eos_id] if not self._remaining else self._first_tokens_for_ints(self._remaining)
            mask = logits.new_full(logits.shape, float("-inf"))
            mask[allowed] = logits[allowed]
            return mask
        if self._tab_count == 1 and self._cur_line.endswith("\t"):
            mask = logits.new_full(logits.shape, float("-inf"))
            mask[self._region_first_ids] = logits[self._region_first_ids]
            return mask
        return logits


def decode_compact_tsv(text: str, expected_lines: int) -> tuple[list[dict], bool]:
    """Decode compact TSV into exact LINES objects; returns (lines, is_valid)."""
    out = []
    seen = set()
    for raw in text.splitlines():
        raw = raw.strip()
        if not raw:
            continue
        parts = raw.split("\t")
        if len(parts) < 2:
            continue
        try:
            ln = int(parts[0])
        except ValueError:
            continue
        reg = parts[1].strip()
        if reg not in VALID_REGION_SET:
            return out, False
        if ln > 0:
            if ln in seen:
                return out, False
            seen.add(ln)
        extras = parts[2:]
        starts = False
        if extras and extras[0].strip() in ("S", "1", "0"):
            starts = extras[0].strip() in ("S", "1")
            extras = extras[1:]
        row = {
            "line": ln,
            "text": None,
            "region": reg,
            "starts": starts,
            "cell": 0,
            "markers": [],
            "references": [],
        }
        for extra in extras:
            if extra.startswith("t="):
                try:
                    row["text"] = json.loads(extra[2:])
                except Exception:
                    return out, False
            elif extra.startswith("c="):
                try:
                    row["cell"] = int(extra[2:])
                except ValueError:
                    return out, False
            elif extra.startswith("m="):
                try:
                    row["markers"] = json.loads(extra[2:])
                except Exception:
                    return out, False
            elif extra.startswith("r="):
                try:
                    row["references"] = json.loads(extra[2:])
                except Exception:
                    return out, False
        out.append(row)
    valid = (len(seen) == expected_lines) if expected_lines > 0 else bool(out)
    return out, valid


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="Qwen/Qwen3-VL-8B-Instruct")
    ap.add_argument("--lora", required=True, help="Path to saved LoRA adapter directory")
    ap.add_argument("--data-dir", type=Path, required=True, help="Directory with pages.jsonl and images/")
    ap.add_argument("--out", type=Path, required=True, help="Output JSONL of decoded pages + confidence")
    ap.add_argument("--escalate-quantile", type=float, default=0.10)
    ap.add_argument("--batch-size", type=int, default=32)
    args = ap.parse_args()

    rows = [json.loads(l) for l in (args.data_dir / "pages.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    # Sort by prompt length so short pages don't stall behind dense pages in the same vLLM batch.
    rows.sort(key=lambda r: len(r.get("c_prompt", "")))
    llm = LLM(
        model=args.model,
        enable_lora=True,
        max_lora_rank=64,
        enable_prefix_caching=True,
        dtype="bfloat16",
        max_model_len=4096,
        limit_mm_per_prompt={"image": 1},
    )
    tok = llm.get_tokenizer()
    lora_req = LoRARequest("legal_gold", 1, args.lora)

    results = []
    for start in range(0, len(rows), args.batch_size):
        chunk = rows[start:start + args.batch_size]
        inputs = [
            {
                "prompt": f"<|im_start|>user\n<|vision_start|><|image_pad|><|vision_end|>{r['c_prompt']}<|im_end|>\n<|im_start|>assistant\n",
                "multi_modal_data": {"image": Image.open(args.data_dir / r["image"]).convert("RGB")},
            }
            for r in chunk
        ]
        samplings = [
            SamplingParams(
                temperature=0.0,
                max_tokens=max(256, r.get("expected_lines", 64) * 14),
                logprobs=1,
                logits_processors=[PageTSVLogitsProcessor(tok, r.get("expected_lines", 0))],
            )
            for r in chunk
        ]
        outputs = llm.generate(inputs, sampling_params=samplings, lora_request=lora_req)
        for r, out in zip(chunk, outputs):
            seq = out.outputs[0]
            lines, valid = decode_compact_tsv(seq.text, r.get("expected_lines", 0))
            lps = [next(iter(lp.values())).logprob for lp in (seq.logprobs or []) if lp]
            mean_lp = sum(lps) / len(lps) if lps else -99.0
            results.append({
                "id": r["id"],
                "sha256": r["sha256"],
                "page": r["page"],
                "valid": valid,
                "mean_logprob": round(mean_lp, 4),
                "lines": lines,
            })

    # Flag invalid pages + lowest-confidence quantile for Sol/Spark escalation
    valid_lps = sorted(r["mean_logprob"] for r in results if r["valid"])
    thresh = valid_lps[int(len(valid_lps) * args.escalate_quantile)] if valid_lps else -99.0
    escalated = 0
    with args.out.open("w", encoding="utf-8") as f:
        for r in results:
            r["escalate"] = (not r["valid"]) or (r["mean_logprob"] <= thresh)
            if r["escalate"]:
                escalated += 1
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    print(f"Wrote {len(results)} pages to {args.out} | valid={len(valid_lps)}/{len(results)} | escalate={escalated} (lp<={thresh:.4f})")


if __name__ == "__main__":
    main()

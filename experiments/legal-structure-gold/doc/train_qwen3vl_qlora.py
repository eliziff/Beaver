"""Fast bf16 LoRA training for Qwen/Qwen3-VL-8B-Instruct on Sol-authored train pages.

Optimizations over naive QLoRA:
  1. Compact 1-line prompt (drops 1,200-token zero-shot rubric essay).
  2. Lossless compact TSV output format (only emits text/cell/markers/refs when non-empty -> ~4x fewer output tokens).
  3. Native bf16 LoRA (eliminates 4-bit NF4 dequant overhead on A100) + PyTorch SDPA FlashAttention.
  4. 1 epoch over 2,000 pages (effective batch 8 = bs 2 x grad_accum 4) + 768 max vision tokens.
"""
import json
import os
import subprocess
import sys
import tarfile
from collections import Counter
from pathlib import Path

def pip_install(*pkgs):
    subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", "-U", *pkgs])

pip_install("unsloth", "transformers", "peft", "accelerate", "qwen-vl-utils")

try:
    import unsloth  # noqa: F401
    from unsloth import FastVisionModel
    HAS_UNSLOTH = True
except Exception as exc:
    print(f"Unsloth unavailable ({exc}), falling back to native bf16 LoRA", flush=True)
    HAS_UNSLOTH = False

import torch
from PIL import Image
from torch.utils.data import Dataset
from transformers import (
    AutoProcessor,
    Qwen3VLForConditionalGeneration,
    Trainer,
    TrainingArguments,
)
from peft import LoraConfig, get_peft_model

torch.backends.cuda.matmul.allow_tf32 = True
torch.backends.cudnn.allow_tf32 = True
print("GPU:", torch.cuda.get_device_name(0) if torch.cuda.is_available() else "CPU", flush=True)

DRIVE_DIR = Path(os.environ.get("DRIVE_DIR", "/content/drive/MyDrive/docfit_v4"))
TAR_NAME = os.environ.get("VLM_TAR_NAME", "vlm_sft_2k.tar")
DATA_DIR = Path(os.environ.get("VLM_DATA_DIR", "/content/vlm_sft_2k"))
TAR_PATH = Path(f"/content/{TAR_NAME}")
if os.environ.get("VLM_TAR_DRIVE_ID") and os.environ.get("GDRIVE_TOKEN") and not TAR_PATH.exists():
    import urllib.request
    fid = os.environ["VLM_TAR_DRIVE_ID"]
    req = urllib.request.Request(
        f"https://www.googleapis.com/drive/v3/files/{fid}?alt=media",
        headers={"Authorization": f"Bearer {os.environ['GDRIVE_TOKEN']}"},
    )
    print(f"Downloading {TAR_NAME} from Drive ({fid})...", flush=True)
    with urllib.request.urlopen(req) as resp, open(TAR_PATH, "wb") as out_f:
        while True:
            buf = resp.read(16 * 1024 * 1024)
            if not buf:
                break
            out_f.write(buf)
    print(f"Downloaded {TAR_PATH.stat().st_size / 1e6:.1f} MB", flush=True)
elif sorted(Path("/content").glob("vlm_sft_2k.part*")):
    import shutil
    shutil.rmtree(DATA_DIR, ignore_errors=True)
    with open(TAR_PATH, "wb") as out_f:
        for p in sorted(Path("/content").glob("vlm_sft_2k.part*")):
            out_f.write(p.read_bytes())
            p.unlink()
if not TAR_PATH.exists():
    TAR_PATH = DRIVE_DIR / TAR_NAME
OUT_DIR = (DRIVE_DIR / "qwen3vl_8b_gold_lora") if DRIVE_DIR.exists() else Path("/content/qwen3vl_8b_gold_lora")

assert TAR_PATH.exists(), f"Missing {TAR_PATH}"
if not (DATA_DIR / "train.jsonl").exists():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with tarfile.open(TAR_PATH, "r") as tf:
        tf.extractall(DATA_DIR)


REG_TO_CODE = {
    "text": "T", "provision": "P", "list_item": "L", "title": "I", "heading": "H",
    "quote": "Q", "note": "N", "note_quote": "O", "table": "B", "contents": "C",
    "headnote": "E", "marginal_note": "M", "furniture": "F", "page_label": "G", "line_label": "R",
}
CODE_TO_REG = {v: k for k, v in REG_TO_CODE.items()}


COMPACT_REGION = os.environ.get("VLM_COMPACT_REGION", "0") == "1"


def compact_prompt(full_prompt: str, mode: str = "") -> str:
    idx = full_prompt.find("PREV_PAGE_TAIL:")
    if idx < 0:
        idx = full_prompt.find("NEXT_PAGE_HEAD:")
    if idx < 0:
        idx = full_prompt.find("TARGET_PAGE:")
    tail = full_prompt[idx:] if idx >= 0 else full_prompt
    mode_line = f"MODE: {mode}\n" if mode else ""
    fmt = (
        "Read the page image and output each line in reading order as: line[\\tregion][\\tS][\\tt=...][\\tc=...][\\tm=...][\\tr=...] (omit region if same as previous line)\n"
        if COMPACT_REGION
        else "Read the page image and output each line in reading order as: line\\tregion[\\tS][\\tt=...][\\tc=...][\\tm=...][\\tr=...]\n"
    )
    return (
        fmt
        + "regions: text, provision, list_item, title, heading, quote, note, note_quote, table, contents, headnote, marginal_note, furniture, page_label, line_label\n"
        + mode_line
        + tail
    )


def _norm_markers(markers):
    out = []
    for g in (markers or []):
        if isinstance(g, list) and len(g) == 2 and all(isinstance(v, int) for v in g):
            out.append(g)
        elif isinstance(g, list):
            for s in g:
                if isinstance(s, dict) and "start" in s and "end" in s:
                    out.append([int(s["start"]), int(s["end"])])
        elif isinstance(g, dict) and "start" in g and "end" in g:
            out.append([int(g["start"]), int(g["end"])])
    return out


def _norm_refs(refs):
    out = []
    for x in (refs or []):
        if isinstance(x, dict):
            out.append(str(x.get("label") or x.get("mark") or ""))
        else:
            out.append(str(x))
    return [r for r in out if r]


def compact_response(json_str: str) -> str:
    obj = json.loads(json_str)
    out = []
    prev_reg = None
    for l in obj.get("lines", []):
        reg = l["region"]
        if COMPACT_REGION and reg == prev_reg:
            parts = [str(l["line"])]
        else:
            parts = [str(l["line"]), reg]
            prev_reg = reg
        if l.get("starts"):
            parts.append("S")
        if l.get("text") is not None:
            parts.append("t=" + json.dumps(l["text"], ensure_ascii=False))
        if l.get("cell"):
            parts.append(f"c={l['cell']}")
        mks = _norm_markers(l.get("markers"))
        if mks:
            parts.append("m=" + json.dumps(mks, separators=(",", ":")))
        refs = _norm_refs(l.get("references"))
        if refs:
            parts.append("r=" + json.dumps(refs, ensure_ascii=False, separators=(",", ":")))
        out.append("\t".join(parts))
    return "\n".join(out)


def parse_compact_full(text: str):
    """Parse compact TSV back to (order_list, {line_num: {region, starts, text, markers, references}})."""
    order = []
    res = {}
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
        if ln <= 0:
            continue
        reg = parts[1].strip()
        starts = False
        extras = parts[2:]
        if extras and extras[0].strip() in ("S", "1", "0"):
            starts = extras[0].strip() in ("S", "1")
            extras = extras[1:]
        markers, refs, corr_text = [], [], None
        for extra in extras:
            if extra.startswith("t="):
                try:
                    corr_text = json.loads(extra[2:])
                except Exception:
                    pass
            elif extra.startswith("m="):
                try:
                    markers = json.loads(extra[2:])
                except Exception:
                    pass
            elif extra.startswith("r="):
                try:
                    refs = json.loads(extra[2:])
                except Exception:
                    pass
        order.append(ln)
        res[ln] = {"region": reg, "starts": starts, "text": corr_text, "markers": markers, "references": refs}
    return order, res


train_rows = [json.loads(l) for l in (DATA_DIR / "train.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
num_shards = int(os.environ.get("VLM_NUM_SHARDS", "1"))
shard_idx = int(os.environ.get("VLM_SHARD_IDX", "0"))
if num_shards > 1:
    import random
    random.Random(42).shuffle(train_rows)
    train_rows = train_rows[shard_idx::num_shards]
    print(f"Shard {shard_idx}/{num_shards}: {len(train_rows)} train pages", flush=True)
max_train = int(os.environ.get("VLM_MAX_TRAIN", "0"))
if max_train > 0 and len(train_rows) > max_train:
    import random
    random.Random(42).shuffle(train_rows)
    train_rows = train_rows[:max_train]
val_rows = [json.loads(l) for l in (DATA_DIR / "val.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
for r in train_rows + val_rows:
    r["c_prompt"] = compact_prompt(r["prompt"], r.get("mode", ""))
    r["c_response"] = compact_response(r["response"])

avg_orig = sum(len(r["prompt"]) + len(r["response"]) for r in train_rows[:100]) / 100
avg_comp = sum(len(r["c_prompt"]) + len(r["c_response"]) for r in train_rows[:100]) / 100
print(f"Loaded {len(train_rows)} train, {len(val_rows)} val | chars/sample: {avg_orig:.0f} -> {avg_comp:.0f} ({avg_orig/avg_comp:.1f}x smaller)", flush=True)

MODEL_ID = os.environ.get("VLM_MODEL_ID", "Qwen/Qwen3-VL-8B-Instruct")
vram_gb = (torch.cuda.get_device_properties(0).total_memory / 1e9) if torch.cuda.is_available() else 0
use_4bit = vram_gb < 32
use_gc = vram_gb < 70
bs = 1 if use_4bit else 4
ga = 8 // bs
LORA_R = int(os.environ.get("VLM_LORA_R", "32" if use_4bit else "64"))
print(f"Model={MODEL_ID} | VRAM={vram_gb:.1f}GB | unsloth={HAS_UNSLOTH} | 4bit={use_4bit} | grad_ckpt={use_gc} | r={LORA_R} | bs={bs}x{ga}", flush=True)
if HAS_UNSLOTH:
    model, processor = FastVisionModel.from_pretrained(
        MODEL_ID,
        load_in_4bit=use_4bit,
        dtype=torch.bfloat16,
        use_gradient_checkpointing="unsloth" if use_gc else False,
    )
    processor.image_processor.size = {"shortest_edge": 256 * 28 * 28, "longest_edge": 768 * 28 * 28}
    model = FastVisionModel.get_peft_model(
        model,
        finetune_vision_layers=True,
        finetune_language_layers=True,
        finetune_attention_modules=True,
        finetune_mlp_modules=True,
        r=LORA_R,
        lora_alpha=LORA_R,
        lora_dropout=0.0,
        use_rslora=False,
        bias="none",
        random_state=42,
    )
    FastVisionModel.for_training(model)
else:
    processor = AutoProcessor.from_pretrained(MODEL_ID, min_pixels=256 * 28 * 28, max_pixels=512 * 28 * 28)
    model = Qwen3VLForConditionalGeneration.from_pretrained(
        MODEL_ID,
        device_map="auto",
        torch_dtype=torch.bfloat16,
        attn_implementation="sdpa",
    )
    model.config.use_cache = False
    model.enable_input_require_grads()
    lora_cfg = LoraConfig(
        r=32,
        lora_alpha=64,
        lora_dropout=0.05,
        bias="none",
        task_type="CAUSAL_LM",
        target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj", "linear_fc1", "linear_fc2"],
    )
    model = get_peft_model(model, lora_cfg)
model.print_trainable_parameters()


# Sort by approximate length for length-grouped batching (eliminates ~30% padding waste)
train_rows.sort(key=lambda r: len(r["c_prompt"]) + len(r["c_response"]))

# Find assistant turn header token sequence once so collate_fn only runs processor() ONCE per batch
_asst_ids = processor.tokenizer.encode("<|im_start|>assistant\n", add_special_tokens=False)


class PageSFTDataset(Dataset):
    def __init__(self, rows):
        self.rows = rows
        self.lengths = [len(r["c_prompt"]) + len(r["c_response"]) for r in rows]

    def __len__(self):
        return len(self.rows)

    def __getitem__(self, idx):
        r = self.rows[idx]
        return {
            "image": Image.open(DATA_DIR / r["image"]).convert("RGB"),
            "c_prompt": r["c_prompt"],
            "c_response": r["c_response"],
        }


def collate_fn(batch):
    texts, images = [], []
    for r in batch:
        images.append(r["image"])
        msgs = [
            {"role": "user", "content": [{"type": "image"}, {"type": "text", "text": r["c_prompt"]}]},
            {"role": "assistant", "content": [{"type": "text", "text": r["c_response"]}]},
        ]
        texts.append(processor.apply_chat_template(msgs, tokenize=False, add_generation_prompt=False))

    enc = processor(text=texts, images=images, padding=True, truncation=True, max_length=4096, return_tensors="pt")
    labels = enc["input_ids"].clone()
    labels[enc["attention_mask"] == 0] = -100
    k = len(_asst_ids)
    for i in range(labels.size(0)):
        ids = enc["input_ids"][i].tolist()
        pos = -1
        for j in range(len(ids) - k, -1, -1):
            if ids[j:j + k] == _asst_ids:
                pos = j + k
                break
        if pos > 0:
            labels[i, :pos] = -100
        else:
            labels[i, :] = -100
    enc["labels"] = labels
    return enc


training_args = TrainingArguments(
    output_dir="/content/qwen3vl_ckpt_fast",
    num_train_epochs=1,
    per_device_train_batch_size=bs,
    gradient_accumulation_steps=ga,
    learning_rate=1e-4,
    lr_scheduler_type="cosine",
    warmup_steps=100,
    max_grad_norm=1.0,
    bf16=True,
    optim="adamw_8bit" if use_4bit else "adamw_torch_fused",
    logging_steps=10,
    save_strategy="steps",
    save_steps=100,
    save_total_limit=3,
    dataloader_num_workers=4,
    dataloader_pin_memory=True,
    dataloader_persistent_workers=True,
    remove_unused_columns=False,
    gradient_checkpointing=use_gc,
    gradient_checkpointing_kwargs={"use_reentrant": False} if use_gc else None,
    report_to="none",
)

class LengthGroupedTrainer(Trainer):
    """Restores length-grouped batching (removed in transformers 5.17) and skips `lm_head`
    projection on masked (`-100`) prompt/vision tokens (~7x less lm_head FLOPs + logit VRAM,
    mathematically identical gradients while keeping Unsloth's compiled transformer blocks)."""

    def _get_train_sampler(self, train_dataset=None):
        import random
        ds = train_dataset if train_dataset is not None else self.train_dataset
        order = sorted(range(len(ds)), key=lambda i: ds.lengths[i])
        batches = [order[i:i + bs] for i in range(0, len(order), bs)]
        random.Random(42).shuffle(batches)
        flat = [idx for b in batches for idx in b]
        return flat

    def compute_loss(self, model, inputs, return_outputs=False, num_items_in_batch=None):
        labels = inputs.get("labels")
        base = model.base_model.model if hasattr(model, "base_model") else model
        if labels is None or return_outputs or not (hasattr(base, "model") and hasattr(base, "lm_head")):
            return super().compute_loss(model, inputs, return_outputs=return_outputs, num_items_in_batch=num_items_in_batch)
        model_inputs = {k: v for k, v in inputs.items() if k != "labels"}
        outputs = base.model(**model_inputs, use_cache=False, return_dict=True)
        hidden = outputs.last_hidden_state[:, :-1, :]
        shift_labels = labels[:, 1:]
        mask = shift_labels != -100
        if not mask.any():
            return hidden.sum() * 0.0
        logits = base.lm_head(hidden[mask])
        if num_items_in_batch is not None:
            loss = torch.nn.functional.cross_entropy(logits.float(), shift_labels[mask], reduction="sum") / num_items_in_batch
        else:
            loss = torch.nn.functional.cross_entropy(logits.float(), shift_labels[mask])
        return loss


trainer = LengthGroupedTrainer(
    model=model,
    args=training_args,
    train_dataset=PageSFTDataset(train_rows),
    data_collator=collate_fn,
)
trainer.train(resume_from_checkpoint=bool(os.environ.get("VLM_RESUME")))

OUT_DIR.mkdir(parents=True, exist_ok=True)
model.save_pretrained(str(OUT_DIR))
processor.save_pretrained(str(OUT_DIR))
print("Saved LoRA adapter to", OUT_DIR, flush=True)

# Batched evaluation on first 40 held-out val pages (bs=8, left-padded)
if HAS_UNSLOTH:
    FastVisionModel.for_inference(model)
else:
    model.eval()
    model.config.use_cache = True
processor.tokenizer.padding_side = "left"

valid_pages = order_exact = tot_lines = match_lines = 0
st_tp = st_fp = st_fn = 0
mk_tp = mk_fp = mk_fn = 0
rf_tp = rf_fp = rf_fn = 0
clean_lines = false_edits = ocr_err_lines = ocr_fixed_exact = 0
cer_chars = cer_errs = 0
by_reg_tot = Counter()
by_reg_ok = Counter()

def _levenshtein(a: str, b: str) -> int:
    if a == b:
        return 0
    if len(a) < len(b):
        a, b = b, a
    prev = list(range(len(b) + 1))
    for ca in a:
        curr = [prev[0] + 1]
        for j, cb in enumerate(b, 1):
            curr.append(min(prev[j] + 1, curr[-1] + 1, prev[j - 1] + (ca != cb)))
        prev = curr
    return prev[-1]

eval_rows = val_rows[:40]
eval_bs = 8
for start in range(0, len(eval_rows), eval_bs):
    chunk = eval_rows[start:start + eval_bs]
    imgs = [Image.open(DATA_DIR / r["image"]).convert("RGB") for r in chunk]
    txts = [
        processor.apply_chat_template(
            [{"role": "user", "content": [{"type": "image"}, {"type": "text", "text": r["c_prompt"]}]}],
            tokenize=False,
            add_generation_prompt=True,
        )
        for r in chunk
    ]
    inp = processor(text=txts, images=imgs, padding=True, return_tensors="pt").to(model.device)
    with torch.no_grad():
        out = model.generate(**inp, max_new_tokens=1536, do_sample=False)
    in_len = inp["input_ids"].shape[1]
    for r, seq in zip(chunk, out):
        gen = processor.decode(seq[in_len:], skip_special_tokens=True).strip()
        porder, pmap = parse_compact_full(gen)
        if pmap:
            valid_pages += 1
        gold = json.loads(r["response"])
        gorder = [l["line"] for l in gold.get("lines", []) if l.get("line")]
        gmap = {l["line"]: l for l in gold.get("lines", []) if l.get("line")}
        if porder == gorder:
            order_exact += 1
        for k, gl in gmap.items():
            tot_lines += 1
            greg = gl["region"]
            by_reg_tot[greg] += 1
            pl = pmap.get(k)
            if pl and pl["region"] == greg:
                match_lines += 1
                by_reg_ok[greg] += 1
            gs, ps = bool(gl.get("starts")), bool(pl["starts"]) if pl else False
            if gs and ps: st_tp += 1
            elif ps and not gs: st_fp += 1
            elif gs and not ps: st_fn += 1
            gm = {tuple(m) for m in _norm_markers(gl.get("markers"))}
            pm = {tuple(m) for m in _norm_markers(pl["markers"] if pl else [])}
            mk_tp += len(gm & pm); mk_fp += len(pm - gm); mk_fn += len(gm - pm)
            gr = set(_norm_refs(gl.get("references")))
            pr = set(_norm_refs(pl["references"] if pl else []))
            rf_tp += len(gr & pr); rf_fp += len(pr - gr); rf_fn += len(gr - pr)
            g_corr = gl.get("text")
            p_corr = pl.get("text") if pl else None
            if g_corr is None:
                clean_lines += 1
                if p_corr is not None:
                    false_edits += 1
            else:
                ocr_err_lines += 1
                cer_chars += max(len(g_corr), 1)
                if p_corr == g_corr:
                    ocr_fixed_exact += 1
                elif p_corr is not None:
                    cer_errs += _levenshtein(p_corr, g_corr)
                else:
                    cer_errs += len(g_corr)
    done_n = min(start + eval_bs, len(eval_rows))
    print(f"Val {done_n}/{len(eval_rows)}: parsed={valid_pages}/{done_n} reg={match_lines/tot_lines if tot_lines else 0:.4f} order={order_exact}/{done_n}", flush=True)

def f1(tp, fp, fn):
    return (2 * tp / (2 * tp + fp + fn)) if (2 * tp + fp + fn) else 1.0

print(f"\nFINAL Val parsed: {valid_pages}/40 | reading-order exact: {order_exact}/40 ({order_exact/40:.4f})")
if tot_lines:
    print(f"FINAL Val region acc : {match_lines/tot_lines:.4f} ({match_lines}/{tot_lines})")
    print(f"FINAL Val starts F1  : {f1(st_tp, st_fp, st_fn):.4f} (tp={st_tp} fp={st_fp} fn={st_fn})")
    print(f"FINAL Val markers F1 : {f1(mk_tp, mk_fp, mk_fn):.4f} (tp={mk_tp} fp={mk_fp} fn={mk_fn})")
    print(f"FINAL Val refs F1    : {f1(rf_tp, rf_fp, rf_fn):.4f} (tp={rf_tp} fp={rf_fp} fn={rf_fn})")
    if clean_lines:
        print(f"FINAL Val false edits: {false_edits}/{clean_lines} ({false_edits/clean_lines:.4f})")
    if ocr_err_lines:
        print(f"FINAL Val OCR fixes  : exact={ocr_fixed_exact}/{ocr_err_lines} | CER_on_err_lines={cer_errs/max(cer_chars,1):.4f}")
    for reg, cnt in by_reg_tot.most_common():
        if cnt >= 10:
            print(f"  {reg:14s} (n={cnt:4}): {by_reg_ok[reg]/cnt:.4f}")

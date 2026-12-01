"""Rolling Chunked Memmap-Slab BF16 Prefix-Streaming Trainer for Unquantized Qwen3-VL-8B + HeadV7.

Trains unquantized BF16 `Qwen/Qwen3-VL-8B-Instruct` top layers (`layers[24..35]` LoRA + `norm`)
and `SinglePassLegalHead` (`HeadV7`) end-to-end on a 12 GB RTX 3080 Ti using fast Kingston SSD (`/mnt/d`):
  - Persistent `val` slab (~3.0 GB) built once at `--cache-root/val/{h_slab.bin,meta.pt}`.
  - Rolling `M`-page training chunks streamed in 2 low-VRAM BF16 substages:
      * Stage 1a: `visual + embed + L0..2` (~3.5 GB VRAM) -> sequential `h_slab.bin` write
      * Stage 1b: packed `L3..23` (~8.5 GB VRAM, 0-pad block-diagonal) -> in-place `h_slab.bin` memmap update
  - Stage 2: Top-12-layer (`L24..35`) LoRA + `HeadV7` trained with packed BF16 batches + Flash/SDPA
    zero-copy from `h_slab.bin` (~5 GB weights, <9.5 GB peak VRAM), then evaluated on `val`.
"""
import argparse
import concurrent.futures
import copy
import gc
import glob
import json
import math
import os
import shutil
import sys
import time
from pathlib import Path

# Keep Triton/Inductor caches persistent across chunks & restarts; avoid expandable_segments on WSL2 WDDM.
os.environ.setdefault("TORCHINDUCTOR_CACHE_DIR", "/root/.cache/torch_inductor")
os.environ.setdefault("TRITON_CACHE_DIR", "/root/.cache/triton")

import bitsandbytes as bnb
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from peft import LoraConfig, PeftModel, get_peft_model
from PIL import Image
from safetensors import safe_open
from torch.utils.data import DataLoader, Dataset
from transformers import AutoConfig, AutoProcessor
import transformers.models.qwen3_vl.modeling_qwen3_vl as q3vl

sys.path.insert(0, str(Path(__file__).resolve().parent))
from fast_kernels_bf16 import (
    AsyncLayerStreamer,
    BatchedMuon,
    build_packed_block_mask,
    cast_lora_to_bf16,
    forward_decoder_layer_residual,
    forward_last_layer_sparse,
    patch_mlp_only_checkpointing,
    patch_qwen3_fused_qkv_gateup,
    patch_qwen3_triton_kernels,
)
from train_singlepass_v5 import (
    REG2ID,
    REGIONS,
    SinglePassLegalHead,
    compact_prompt,
    extract_line_geom,
    extract_targets,
    find_line_end_positions,
    focal_bce_with_logits,
    focal_cross_entropy,
    precompute_nl_token_ids,
)

torch.backends.cuda.matmul.allow_tf32 = True
torch.backends.cudnn.allow_tf32 = True
CORE_REGIONS = ("text", "provision", "list_item", "heading", "title", "note", "furniture")


def resolve_hf_snapshot(model_id: str) -> Path:
    p = Path(model_id)
    if p.exists():
        return p
    slug = "models--" + model_id.replace("/", "--")
    snaps = sorted(glob.glob(f"/root/.cache/huggingface/hub/{slug}/snapshots/*"))
    if not snaps:
        raise FileNotFoundError(f"Snapshot not found for {model_id} in /root/.cache/huggingface/hub")
    return Path(snaps[-1])


def load_weights_from_safetensors(
    module: nn.Module,
    key_map: dict[str, str],
    snap_dir: Path,
    weight_map: dict[str, str],
    device: str = "cuda:0",
    dtype: torch.dtype = torch.bfloat16,
):
    """Load `key_map[rel_mod_key] = safetensors_key` via 4-thread CPU shard reads -> `device`."""
    by_shard: dict[str, list[tuple[str, str]]] = {}
    for mod_k, st_k in key_map.items():
        shard = weight_map.get(st_k)
        if shard is None:
            raise KeyError(f"Missing weight key in safetensors index: {st_k}")
        by_shard.setdefault(shard, []).append((mod_k, st_k))

    def _read_shard(item):
        shard, pairs = item
        out = {}
        with safe_open(str(snap_dir / shard), framework="pt", device="cpu") as f:
            for mod_k, st_k in pairs:
                out[mod_k] = f.get_tensor(st_k).to(dtype=dtype)
        return out

    sd = {}
    items = list(by_shard.items())
    if len(items) > 1:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, len(items))) as io_pool:
            for shard_sd in io_pool.map(_read_shard, items):
                for mod_k, t in shard_sd.items():
                    sd[mod_k] = t.to(device=device) if t.device.type != device.split(":")[0] else t
    else:
        for mod_k, t in _read_shard(items[0]).items():
            sd[mod_k] = t.to(device=device) if t.device.type != device.split(":")[0] else t
    missing, unexpected = module.load_state_dict(sd, strict=False, assign=True)
    sd.clear()
    if unexpected:
        raise RuntimeError(f"Unexpected keys loading submodule: {unexpected[:5]}")
    return missing


def build_decoder_block(text_cfg, layer_indices: range, snap_dir: Path, weight_map: dict[str, str], device="cuda:0"):
    with torch.device("meta"):
        layers = nn.ModuleDict({str(i): q3vl.Qwen3VLTextDecoderLayer(text_cfg, i) for i in layer_indices})
    key_map = {}
    for i in layer_indices:
        pfx = f"model.language_model.layers.{i}."
        for st_k in weight_map:
            if st_k.startswith(pfx):
                key_map[f"{i}." + st_k[len(pfx):]] = st_k
    load_weights_from_safetensors(layers, key_map, snap_dir, weight_map, device=device)
    layers.eval()
    for p in layers.parameters():
        p.requires_grad_(False)
    assert not any(t.is_meta for t in layers.parameters())
    return layers


class PrefixVisionStage(nn.Module):
    """Holds `visual`, `embed_tokens`, `rotary_emb`, and layers `0..deepstack_layers-1` in BF16."""

    def __init__(self, cfg, snap_dir: Path, weight_map: dict[str, str], n_early_layers: int = 3, device="cuda:0"):
        super().__init__()
        with torch.device("meta"):
            full = q3vl.Qwen3VLModel(cfg)
            self.visual = full.visual
            self.embed_tokens = full.language_model.embed_tokens
            self.layers = nn.ModuleList([full.language_model.layers[i] for i in range(n_early_layers)])
            self.get_rope_index = full.get_rope_index
            self._deepstack_process = full.language_model._deepstack_process
            self.config = cfg
        self.visual.rotary_pos_emb = q3vl.Qwen3VLVisionRotaryEmbedding(cfg.vision_config).to(device)
        self.rotary_emb = q3vl.Qwen3VLTextRotaryEmbedding(cfg.text_config).to(device)

        key_map = {}
        for st_k in weight_map:
            if st_k.startswith("model.visual."):
                key_map["visual." + st_k[len("model.visual."):]] = st_k
            elif st_k == "model.language_model.embed_tokens.weight":
                key_map["embed_tokens.weight"] = st_k
            elif st_k.startswith("model.language_model.layers."):
                lnum = int(st_k.split("model.language_model.layers.")[1].split(".")[0])
                if lnum < n_early_layers:
                    tail = st_k.split(f"model.language_model.layers.{lnum}.", 1)[1]
                    key_map[f"layers.{lnum}.{tail}"] = st_k
        load_weights_from_safetensors(self, key_map, snap_dir, weight_map, device=device)
        self.eval()
        for p in self.parameters():
            p.requires_grad_(False)
        assert not any(t.is_meta for t in self.parameters())
        assert not any(t.is_meta for t in self.buffers())

    def get_image_features(self, pixel_values, image_grid_thw):
        pixel_values = pixel_values.to(self.visual.patch_embed.proj.weight.dtype)
        return self.visual(pixel_values, grid_thw=image_grid_thw, return_dict=True)


def prepare_row_sample(row: dict, data_dir: Path, processor, nl_ids: set[int], strip_prevnext: bool):
    n_lines, reg_ids, starts, rank, (hm, hr) = extract_targets(row["prompt"], row["response"])
    if n_lines == 0:
        return None
    geom = extract_line_geom(row["prompt"], n_lines)
    p_str = compact_prompt(row["prompt"], row.get("mode", ""), strip_prevnext=strip_prevnext, text_only=False)
    img = Image.open(data_dir / row["image"]).convert("RGB")
    msgs = [{"role": "user", "content": [{"type": "image", "image": img}, {"type": "text", "text": p_str}]}]
    text = processor.apply_chat_template(msgs, tokenize=False, add_generation_prompt=False)
    batch = processor(text=[text], images=[img], truncation=True, max_length=4096, return_tensors="pt")
    ids = batch["input_ids"][0].tolist()
    pos, _ = find_line_end_positions(ids, processor.tokenizer, n_lines, nl_ids=nl_ids)
    if len(pos) != n_lines:
        return None
    vr = [j for j, v in enumerate(rank) if v >= 0]
    needs_reord = len(vr) >= 2 and sorted(range(len(vr)), key=lambda j: rank[vr[j]]) != list(range(len(vr)))
    return {
        "batch": batch,
        "pos": torch.tensor(pos, dtype=torch.int32),
        "geom": torch.tensor(geom, dtype=torch.float16),
        "reg": torch.tensor(reg_ids, dtype=torch.int16),
        "sta": torch.tensor(starts, dtype=torch.float16),
        "rank": torch.tensor(rank, dtype=torch.int16),
        "hm": torch.tensor(hm, dtype=torch.uint8),
        "hr": torch.tensor(hr, dtype=torch.uint8),
        "needs_reord": bool(needs_reord),
        "pw": float(row.get("_pw", 1.0)),
    }


def load_layer_sds_cpu(layer_indices: range, snap_dir: Path, weight_map: dict[str, str], dtype: torch.dtype = torch.bfloat16):
    """Load decoder layer state_dicts onto CPU RAM once for AsyncLayerStreamer."""
    out = {i: {} for i in layer_indices}
    by_shard: dict[str, list[tuple[int, str, str]]] = {}
    for i in layer_indices:
        pfx = f"model.language_model.layers.{i}."
        for st_k, shard in weight_map.items():
            if st_k.startswith(pfx):
                by_shard.setdefault(shard, []).append((i, st_k[len(pfx):], st_k))
    for shard, triples in by_shard.items():
        with safe_open(str(snap_dir / shard), framework="pt", device="cpu") as f:
            for i, rel_k, st_k in triples:
                out[i][rel_k] = f.get_tensor(st_k).to(dtype=dtype).contiguous()
    return out


def snap_bucket_len(t_sum: int, enabled: bool = True) -> int:
    if not enabled:
        return t_sum
    for b in (2048, 3072, 4096, 6144):
        if t_sum <= b:
            return b
    return ((t_sum + 127) // 128) * 128


def _make_packed_mask(t_lens: list[int], total_len: int, device: str, use_flex: bool):
    if use_flex:
        return build_packed_block_mask(t_lens, total_len=total_len, device=device)
    if len(t_lens) == 1 and total_len == t_lens[0]:
        return None
    doc_ids = torch.full((total_len,), -1, device=device, dtype=torch.long)
    cur = 0
    for di, tj in enumerate(t_lens):
        doc_ids[cur:cur + tj] = di
        cur += tj
    idx_t = torch.arange(total_len, device=device)
    return ((doc_ids[:, None] >= 0) & (doc_ids[:, None] == doc_ids[None, :]) & (idx_t[None, :] <= idx_t[:, None])).unsqueeze(0).unsqueeze(0)


def _fadvise_dontneed(path: Path):
    if hasattr(os, "posix_fadvise"):
        try:
            with open(path, "rb") as f:
                os.posix_fadvise(f.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
        except OSError:
            pass


def build_prefix_slab(
    rows: list[dict],
    out_dir: Path,
    snap_dir: Path,
    weight_map: dict[str, str],
    cfg,
    processor,
    nl_ids: set[int],
    data_dir: Path,
    freeze_below: int = 24,
    cache_pack_tokens: int = 4096,
    strip_prevnext: bool = False,
    use_triton: bool = True,
    use_flex: bool = True,
    bucket_pack: bool = True,
    stream_prefix: bool = False,
    single_pass_prefix: bool = False,
    prep_workers: int = 4,
    vit_batch: int = 4,
    device: str = "cuda:0",
):
    """Stream `rows` into one contiguous BF16 `h_slab.bin` + `meta.pt` with async prep, ViT batching, Triton & FlexAttention."""
    t0 = time.time()
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    n_deepstack = len(getattr(cfg.vision_config, "deepstack_visual_indexes", [8, 16, 24]))
    d_in = int(cfg.text_config.hidden_size)
    slab_path = out_dir / "h_slab.bin"
    meta_path = out_dir / "meta.pt"

    # Stage 1a: sdpa (unpadded) + async ThreadPool PIL/AutoProcessor + multi-image cu_seqlens ViT batching
    t_a = time.time()
    torch.cuda.reset_peak_memory_stats()
    cfg_a = copy.deepcopy(cfg)
    cfg_a.text_config._attn_implementation = "sdpa"
    stage_a = PrefixVisionStage(cfg_a, snap_dir, weight_map, n_early_layers=n_deepstack, device=device)
    if use_flex:
        cfg_a.text_config._attn_implementation = "flex_attention"
    if use_triton:
        patch_qwen3_triton_kernels(stage_a, patch_rope=True, fuse_frozen_mlp=True)
    merge2 = int(getattr(stage_a.visual, "spatial_merge_size", 2)) ** 2
    img_tok_id = getattr(cfg, "image_token_id", processor.image_token_id)
    metas: list[dict] = []
    tok_cursor = 0

    def _flush_stage_a_batch(samps: list[dict], f_slab):
        nonlocal tok_cursor
        if not samps:
            return
        with_img = [idx for idx, s in enumerate(samps) if s["batch"].get("pixel_values") is not None]
        split_img_emb = {}
        split_ds = {}
        if with_img:
            pvs = [samps[idx]["batch"]["pixel_values"].to(device) for idx in with_img]
            grids = [samps[idx]["batch"]["image_grid_thw"].to(device) for idx in with_img]
            splits = [int((g.prod(-1) // merge2).sum().item()) for g in grids]
            cat_pv = torch.cat(pvs, dim=0) if len(pvs) > 1 else pvs[0]
            cat_grid = torch.cat(grids, dim=0) if len(grids) > 1 else grids[0]
            img_out = stage_a.get_image_features(cat_pv, cat_grid)
            embs_sp = img_out.pooler_output.split(splits, dim=0)
            ds_sp = [feat.split(splits, dim=0) for feat in img_out.deepstack_features]
            for pos_i, orig_idx in enumerate(with_img):
                split_img_emb[orig_idx] = embs_sp[pos_i]
                split_ds[orig_idx] = [d[pos_i] for d in ds_sp]

        prepared = []
        for idx, samp in enumerate(samps):
            b = samp["batch"]
            input_ids = b["input_ids"].to(device)
            attention_mask = b.get("attention_mask")
            if attention_mask is not None:
                attention_mask = attention_mask.to(device)
            image_grid_thw = b.get("image_grid_thw")
            if image_grid_thw is not None:
                image_grid_thw = image_grid_thw.to(device)
            mm_token_type_ids = b.get("mm_token_type_ids")
            if mm_token_type_ids is not None:
                mm_token_type_ids = mm_token_type_ids.to(device)

            hs = stage_a.embed_tokens(input_ids).to(torch.bfloat16)
            vis_mask = None
            ds_feats = split_ds.get(idx)
            if idx in split_img_emb:
                img_emb = split_img_emb[idx].to(hs.device, hs.dtype)
                img_tok_mask = (input_ids == img_tok_id).unsqueeze(-1).expand_as(hs)
                hs = hs.masked_scatter(img_tok_mask, img_emb)
                vis_mask = img_tok_mask[..., 0]

            pos_ids, _ = stage_a.get_rope_index(
                input_ids,
                image_grid_thw=image_grid_thw,
                attention_mask=attention_mask,
                mm_token_type_ids=mm_token_type_ids,
            )
            rpos = pos_ids[1:] if (pos_ids.ndim == 3 and pos_ids.shape[0] == 4) else pos_ids
            prepared.append((samp, hs, rpos, vis_mask, ds_feats))

        # Pack consecutive prepared pages up to cache_pack_tokens through L0..2 + DeepStack simultaneously
        sub_packs: list[list] = []
        cur_p, cur_t = [], 0
        max_a = max(cache_pack_tokens, 4096)
        for item in prepared:
            tl = int(item[1].shape[1])
            if cur_p and cur_t + tl > max_a:
                sub_packs.append(cur_p)
                cur_p, cur_t = [item], tl
            else:
                cur_p.append(item)
                cur_t += tl
        if cur_p:
            sub_packs.append(cur_p)

        for grp in sub_packs:
            t_lens_g = [int(it[1].shape[1]) for it in grp]
            t_sum_g = sum(t_lens_g)
            b_len_g = snap_bucket_len(t_sum_g, enabled=(bucket_pack or use_flex)) if len(grp) > 1 or use_flex else t_sum_g
            hs_cat = torch.cat([it[1] for it in grp], dim=1) if len(grp) > 1 else grp[0][1]
            rpos_cat = torch.cat([it[2] for it in grp], dim=2) if len(grp) > 1 else grp[0][2]
            if b_len_g > t_sum_g:
                hs_cat = F.pad(hs_cat, (0, 0, 0, b_len_g - t_sum_g))
                rpos_cat = F.pad(rpos_cat, (0, b_len_g - t_sum_g))
            has_vis = any(it[4] is not None for it in grp)
            if has_vis:
                vm_parts = [
                    it[3] if it[3] is not None else torch.zeros((1, tl), device=device, dtype=torch.bool)
                    for it, tl in zip(grp, t_lens_g)
                ]
                vis_mask_cat = torch.cat(vm_parts, dim=1) if len(vm_parts) > 1 else vm_parts[0]
                if b_len_g > t_sum_g:
                    vis_mask_cat = F.pad(vis_mask_cat, (0, b_len_g - t_sum_g), value=False)
            pos_emb = stage_a.rotary_emb(hs_cat, rpos_cat)
            attn_mask = _make_packed_mask(t_lens_g, b_len_g, device, use_flex=use_flex)
            for l_i in range(n_deepstack):
                hs_cat = stage_a.layers[l_i](
                    hs_cat,
                    position_embeddings=pos_emb,
                    attention_mask=attn_mask,
                    position_ids=None,
                    past_key_values=None,
                    use_cache=False,
                )
                if has_vis:
                    cat_ds = torch.cat([it[4][l_i] for it in grp if it[4] is not None and l_i < len(it[4])], dim=0)
                    hs_cat = stage_a._deepstack_process(hs_cat, vis_mask_cat, cat_ds)

            raw_bytes = hs_cat[0, :t_sum_g].contiguous().cpu().view(torch.uint16).numpy().tobytes()
            if w_fut_a[0] is not None:
                w_fut_a[0].result()
            w_fut_a[0] = write_pool.submit(f_slab.write, raw_bytes)
            for (samp, _, rpos_i, _, _), t_len in zip(grp, t_lens_g):
                metas.append({
                    "off": tok_cursor,
                    "len": t_len,
                    "rpos": rpos_i[:, 0, :].cpu().to(torch.int16),
                    "pos": samp["pos"],
                    "geom": samp["geom"],
                    "reg": samp["reg"],
                    "sta": samp["sta"],
                    "rank": samp["rank"],
                    "hm": samp["hm"],
                    "hr": samp["hr"],
                    "needs_reord": samp["needs_reord"],
                    "pw": samp["pw"],
                })
                tok_cursor += t_len
                if len(metas) % 50 == 0:
                    print(f"  stage1a {out_dir.name}: {len(metas)}/{len(rows)}p ({time.time()-t_a:.1f}s)", flush=True)

    w_fut_a = [None]
    with (
        open(slab_path, "wb") as f_slab,
        torch.inference_mode(),
        concurrent.futures.ThreadPoolExecutor(max_workers=max(1, prep_workers)) as pool,
        concurrent.futures.ThreadPoolExecutor(max_workers=1) as write_pool,
    ):
        iter_rows = iter(rows)
        pending_futs = []
        prefetch = max(4, prep_workers * 3)
        for _ in range(prefetch):
            try:
                r = next(iter_rows)
                pending_futs.append(pool.submit(prepare_row_sample, r, data_dir, processor, nl_ids, strip_prevnext))
            except StopIteration:
                break

        vb_buf: list[dict] = []
        while pending_futs:
            fut = pending_futs.pop(0)
            try:
                r = next(iter_rows)
                pending_futs.append(pool.submit(prepare_row_sample, r, data_dir, processor, nl_ids, strip_prevnext))
            except StopIteration:
                pass
            samp = fut.result()
            if samp is not None:
                vb_buf.append(samp)
                if len(vb_buf) >= max(1, vit_batch):
                    _flush_stage_a_batch(vb_buf, f_slab)
                    vb_buf.clear()
        if vb_buf:
            _flush_stage_a_batch(vb_buf, f_slab)
            vb_buf.clear()
        if w_fut_a[0] is not None:
            w_fut_a[0].result()
            w_fut_a[0] = None
    peak_a = torch.cuda.max_memory_allocated() / 1e9
    dt_a = time.time() - t_a
    del stage_a
    gc.collect()
    torch.cuda.empty_cache()

    # Pack pages in sorted length order when bucketing to minimize pad waste
    sorted_idxs = sorted(range(len(metas)), key=lambda i: metas[i]["len"]) if bucket_pack else list(range(len(metas)))
    batches: list[list[int]] = []
    cur_b, cur_t = [], 0
    for idx in sorted_idxs:
        tl = metas[idx]["len"]
        if cur_b and cur_t + tl > cache_pack_tokens:
            batches.append(cur_b)
            cur_b, cur_t = [idx], tl
        else:
            cur_b.append(idx)
            cur_t += tl
    if cur_b:
        batches.append(cur_b)

    rotary = q3vl.Qwen3VLTextRotaryEmbedding(cfg.text_config).to(device)
    mm = np.memmap(str(slab_path), dtype=np.uint16, mode="r+", shape=(tok_cursor, d_in))
    stage_stats = []
    max_b_len = snap_bucket_len(max((sum(metas[g]["len"] for g in b) for b in batches), default=2048), enabled=(bucket_pack or use_flex))
    ws_hs = torch.empty((1, max_b_len, d_in), device=device, dtype=torch.bfloat16)
    ws_rpos = torch.empty((3, 1, max_b_len), device=device, dtype=torch.long)

    write_pool_b = concurrent.futures.ThreadPoolExecutor(max_workers=1)
    w_fut_b = [None]

    def _flush_mm_slices(spans: list[tuple[int, int]], arr_u16: np.ndarray):
        c = 0
        for off, tl in spans:
            mm[off:off + tl] = arr_u16[c:c + tl]
            c += tl

    def _run_packed_batch(b_idxs: list[int], runner_fn):
        t_sum = sum(metas[gi]["len"] for gi in b_idxs)
        b_len = snap_bucket_len(t_sum, enabled=(bucket_pack or use_flex))
        cur = 0
        tl_l = []
        spans = []
        for gi in b_idxs:
            m = metas[gi]
            off, tl = m["off"], m["len"]
            ws_hs[0, cur:cur + tl].copy_(torch.from_numpy(mm[off:off + tl]).view(torch.bfloat16))
            ws_rpos[:, 0, cur:cur + tl].copy_(m["rpos"].to(dtype=torch.long))
            tl_l.append(tl)
            spans.append((off, tl))
            cur += tl
        if b_len > t_sum:
            ws_hs[0, t_sum:b_len].zero_()
            ws_rpos[:, 0, t_sum:b_len].zero_()
        hs_in = ws_hs[:, :b_len]
        rp_in = ws_rpos[:, :, :b_len]
        pos_emb = rotary(hs_in, rp_in)
        attn_mask = _make_packed_mask(tl_l, b_len, device, use_flex=use_flex)
        hs_out = runner_fn(hs_in, pos_emb, attn_mask)
        out_u16 = hs_out[0, :t_sum].contiguous().cpu().view(torch.uint16).numpy()
        if w_fut_b[0] is not None:
            w_fut_b[0].result()
        w_fut_b[0] = write_pool_b.submit(_flush_mm_slices, spans, out_u16)

    def _sync_mm_writer():
        if w_fut_b[0] is not None:
            w_fut_b[0].result()
            w_fut_b[0] = None
        mm.flush()

    if stream_prefix:
        t_b = time.time()
        torch.cuda.reset_peak_memory_stats()
        lrng = range(n_deepstack, freeze_below)
        cpu_sds = load_layer_sds_cpu(lrng, snap_dir, weight_map, dtype=torch.bfloat16)
        if use_triton:
            for sd in cpu_sds.values():
                if "mlp.gate_proj.weight" in sd and "mlp.up_proj.weight" in sd:
                    sd["mlp.gate_up_weight"] = torch.cat(
                        [sd.pop("mlp.gate_proj.weight"), sd.pop("mlp.up_proj.weight")], dim=0
                    ).contiguous()

        def _mk_slot():
            lyr = q3vl.Qwen3VLTextDecoderLayer(cfg.text_config, 0).to(dtype=torch.bfloat16)
            if use_triton:
                patch_qwen3_triton_kernels(lyr, patch_rope=True, fuse_frozen_mlp=False)
                # Switch template slot's MLP to read `gate_up_weight` matching fused `cpu_sds`
                mlp = lyr.mlp
                gu_buf = torch.empty((mlp.intermediate_size * 2, mlp.hidden_size), dtype=torch.bfloat16)
                mlp.register_buffer("gate_up_weight", gu_buf, persistent=False)
                del mlp.gate_proj, mlp.up_proj
                import types as _types
                from fast_kernels_bf16 import triton_swiglu as _tri_swi
                mlp.forward = _types.MethodType(lambda self, x: self.down_proj(_tri_swi(*F.linear(x, self.gate_up_weight).chunk(2, dim=-1))), mlp)
            return lyr

        streamer = AsyncLayerStreamer(_mk_slot, cpu_sds, device=device)
        with torch.inference_mode():
            for b_idxs in batches:
                _run_packed_batch(b_idxs, lambda hs, pe, am: streamer.forward_range(lrng, hs, pe, am))
        _sync_mm_writer()
        pk = torch.cuda.max_memory_allocated() / 1e9
        dt_sub = time.time() - t_b
        stage_stats.append(f"streamL{lrng.start}..{lrng.stop-1}={dt_sub:.1f}s@{pk:.2f}GB(pin={streamer.pinned_mb:.0f}MB)")
        print(f"  stage1.stream {out_dir.name}: {stage_stats[-1]}", flush=True)
        del streamer, cpu_sds
        gc.collect()
        torch.cuda.empty_cache()
    else:
        if single_pass_prefix:
            layer_ranges = [range(n_deepstack, freeze_below)]
        else:
            mid = n_deepstack + (freeze_below - n_deepstack + 1) // 2
            layer_ranges = [r for r in (range(n_deepstack, mid), range(mid, freeze_below)) if len(r) > 0]
        for s_idx, lrng in enumerate(layer_ranges):
            t_b = time.time()
            torch.cuda.reset_peak_memory_stats()
            block = build_decoder_block(cfg.text_config, lrng, snap_dir, weight_map, device=device)
            if use_triton:
                patch_qwen3_triton_kernels(block, patch_rope=True, fuse_frozen_mlp=True)

            def _run_blk(hs, pe, am, _blk=block, _rng=lrng):
                if use_triton:
                    res, delta = hs, None
                    for l_i in _rng:
                        res, delta = forward_decoder_layer_residual(_blk[str(l_i)], res, delta, pe, am)
                    return res + delta if delta is not None else res
                for l_i in _rng:
                    hs = _blk[str(l_i)](hs, position_embeddings=pe, attention_mask=am, position_ids=None, past_key_values=None, use_cache=False)
                return hs

            with torch.inference_mode():
                for b_idxs in batches:
                    _run_packed_batch(b_idxs, _run_blk)
            _sync_mm_writer()
            pk = torch.cuda.max_memory_allocated() / 1e9
            dt_sub = time.time() - t_b
            stage_stats.append(f"L{lrng.start}..{lrng.stop-1}={dt_sub:.1f}s@{pk:.2f}GB")
            print(f"  stage1.{s_idx+1} {out_dir.name}: {stage_stats[-1]}", flush=True)
            del block
            gc.collect()
            torch.cuda.empty_cache()

    write_pool_b.shutdown(wait=True)
    del mm, ws_hs, ws_rpos, rotary
    _fadvise_dontneed(slab_path)
    gc.collect()
    torch.cuda.empty_cache()

    torch.save({"total_t": tok_cursor, "d_in": d_in, "metas": metas}, meta_path)
    gb = (slab_path.stat().st_size + meta_path.stat().st_size) / 1e9
    dt = time.time() - t0
    print(
        f"SLAB_BUILT {out_dir.name}: {len(metas)}/{len(rows)}p in {dt:.1f}s ({dt/max(len(metas),1):.2f}s/p | "
        f"L0..2={dt_a:.1f}s@{peak_a:.2f}GB {' '.join(stage_stats)}) | size={gb:.2f} GB",
        flush=True,
    )
    return slab_path, meta_path


class _DummyTextShell(nn.Module):
    """Canonical `model.language_model.{layers[24..35], norm}` container for zero-shim PEFT checkpoints."""

    def __init__(self, text_cfg, freeze_below: int, n_layers: int, snap_dir: Path, weight_map: dict[str, str], device="cuda:0"):
        super().__init__()
        self.rotary_emb = q3vl.Qwen3VLTextRotaryEmbedding(text_cfg).to(device)
        with torch.device("meta"):
            self.norm = q3vl.Qwen3VLTextRMSNorm(text_cfg.hidden_size, eps=text_cfg.rms_norm_eps)
            self.layers = nn.ModuleList([
                nn.Identity() if i < freeze_below else q3vl.Qwen3VLTextDecoderLayer(text_cfg, i)
                for i in range(n_layers)
            ])

        key_map = {}
        for st_k in weight_map:
            if st_k.startswith("model.language_model.norm."):
                key_map["norm." + st_k[len("model.language_model.norm."):]] = st_k
            elif st_k.startswith("model.language_model.layers."):
                lnum = int(st_k.split("model.language_model.layers.")[1].split(".")[0])
                if lnum >= freeze_below:
                    tail = st_k.split(f"model.language_model.layers.{lnum}.", 1)[1]
                    key_map[f"layers.{lnum}.{tail}"] = st_k
        load_weights_from_safetensors(self, key_map, snap_dir, weight_map, device=device)
        assert not any(t.is_meta for t in self.parameters())


class Top8BWrapper(nn.Module):
    """Matches full `Qwen3VLForConditionalGeneration` attr hierarchy: `.model.language_model.layers.{i}`."""

    def __init__(self, cfg, freeze_below: int, snap_dir: Path, weight_map: dict[str, str], device="cuda:0"):
        super().__init__()
        self.config = cfg
        n_layers = int(cfg.text_config.num_hidden_layers)
        inner = nn.Module()
        inner.language_model = _DummyTextShell(cfg.text_config, freeze_below, n_layers, snap_dir, weight_map, device=device)
        self.model = inner

    def prepare_inputs_for_generation(self, *args, **kwargs):
        return {}


class CachedSlabDS(Dataset):
    """Zero-copy memmap reader over `(h_slab.bin, meta.pt)`."""

    def __init__(self, slab_path: Path, meta_path: Path):
        self.slab_path = str(slab_path)
        info = torch.load(meta_path, map_location="cpu", weights_only=True)
        self.shape = (int(info["total_t"]), int(info["d_in"]))
        self.metas = info["metas"]
        self._mm = None

    def __len__(self):
        return len(self.metas)

    def __getitem__(self, idx):
        if self._mm is None:
            self._mm = np.memmap(self.slab_path, dtype=np.uint16, mode="r", shape=self.shape)
        m = self.metas[idx]
        off, tl = m["off"], m["len"]
        h = torch.from_numpy(self._mm[off:off + tl]).view(torch.bfloat16)
        needs_reord = m.get("needs_reord")
        if needs_reord is None:
            rv_l = [int(v) for v in m["rank"].tolist() if v >= 0]
            needs_reord = len(rv_l) >= 2 and sorted(range(len(rv_l)), key=lambda j: rv_l[j]) != list(range(len(rv_l)))
        return {
            "h": h,
            "rpos": m["rpos"],
            "pos": m["pos"],
            "geom": m["geom"],
            "reg": m["reg"],
            "sta": m["sta"],
            "rank": m["rank"],
            "hm": m["hm"],
            "hr": m["hr"],
            "needs_reord": bool(needs_reord),
            "pw": float(m.get("pw", 1.0)),
        }


class PackSlabDS(Dataset):
    """DataLoader-compatible dataset yielding pre-packed lists of records for Stage 2."""

    def __init__(self, page_ds: CachedSlabDS, packs: list[list[int]]):
        self.page_ds = page_ds
        self.packs = packs

    def __len__(self):
        return len(self.packs)

    def __getitem__(self, idx):
        return [self.page_ds[pi] for pi in self.packs[idx]]


def collate_cached(samples):
    return samples


def collate_pack(samples):
    return samples[0]


def build_binpacked_packs(metas: list[dict], pack_tokens: int) -> list[list[int]]:
    """First-fit decreasing bin packing of chunk pages into <= `pack_tokens` packs (100% page coverage)."""
    idxs = sorted(range(len(metas)), key=lambda i: int(metas[i]["len"]), reverse=True)
    bins: list[list[int]] = []
    bin_lens: list[int] = []
    for i in idxs:
        tl = int(metas[i]["len"])
        placed = False
        for bi, bl in enumerate(bin_lens):
            if bl + tl <= pack_tokens:
                bins[bi].append(i)
                bin_lens[bi] = bl + tl
                placed = True
                break
        if not placed:
            bins.append([i])
            bin_lens.append(tl)
    return bins


def forward_top_gather(
    lm,
    recs: list[dict],
    freeze_below: int,
    n_layers: int,
    tap2: int,
    grad_ckpt_layers: int = 0,
    training: bool = True,
    use_flex: bool = True,
    use_triton: bool = True,
    bucket_pack: bool = True,
    ws_hs: torch.Tensor | None = None,
    ws_rpos: torch.Tensor | None = None,
    hs_preloaded: bool = False,
    device: str = "cuda:0",
):
    """Run L[freeze_below..34] (cross-layer fused) + sparse L35 (`all_pos` only for Q/O/MLP) and gather before `lm.norm`."""
    t_lens = [int(r["h"].shape[0]) for r in recs]
    t_sum = sum(t_lens)
    b_len = snap_bucket_len(t_sum, enabled=bucket_pack)

    if ws_hs is not None and b_len <= ws_hs.shape[1]:
        if not hs_preloaded:
            cur = 0
            with torch.no_grad():
                for r, tl in zip(recs, t_lens):
                    ws_hs[0, cur:cur + tl].copy_(r["h"], non_blocking=True)
                    ws_rpos[:, 0, cur:cur + tl].copy_(r["rpos"], non_blocking=True)
                    cur += tl
                if b_len > t_sum:
                    ws_hs[0, t_sum:b_len].zero_()
                    ws_rpos[:, 0, t_sum:b_len].zero_()
        hs = ws_hs[:, :b_len].clone() if training else ws_hs[:, :b_len]
        rpos = ws_rpos[:, :, :b_len]
    else:
        hs_l = [r["h"].unsqueeze(0).to(device, dtype=torch.bfloat16) for r in recs]
        rp_l = [r["rpos"].unsqueeze(1).to(device, dtype=torch.long) for r in recs]
        hs = torch.cat(hs_l, dim=1) if len(hs_l) > 1 else hs_l[0]
        rpos = torch.cat(rp_l, dim=2) if len(rp_l) > 1 else rp_l[0]
        if b_len > t_sum:
            hs = F.pad(hs, (0, 0, 0, b_len - t_sum))
            rpos = F.pad(rpos, (0, b_len - t_sum))

    if training:
        hs = hs.requires_grad_(True)
    pos_emb = lm.rotary_emb(hs, rpos)
    attn_mask = _make_packed_mask(t_lens, b_len, device, use_flex=use_flex)

    pos_parts = []
    ns = []
    cur = 0
    for r, tl in zip(recs, t_lens):
        lp = r["pos"].to(device, dtype=torch.long)
        pos_parts.append(cur + lp)
        ns.append(int(lp.shape[0]))
        cur += tl
    all_pos = torch.cat(pos_parts, dim=0) if len(pos_parts) > 1 else pos_parts[0]

    h24_l = hs[:, all_pos, :]
    h30_l = None
    last_li = n_layers - 1
    if use_triton:
        res, delta = hs, None
        for li in range(freeze_below, last_li):
            lyr = lm.layers[li]
            is_ckpt = training and li < freeze_below + grad_ckpt_layers
            if hasattr(lyr, "mlp"):
                lyr.mlp._outer_ckpt = is_ckpt
            if is_ckpt:
                if delta is None:
                    res, delta = torch.utils.checkpoint.checkpoint(
                        lambda r, _l=lyr: forward_decoder_layer_residual(_l, r, None, pos_emb, attn_mask),
                        res, use_reentrant=False,
                    )
                else:
                    res, delta = torch.utils.checkpoint.checkpoint(
                        lambda r, d, _l=lyr: forward_decoder_layer_residual(_l, r, d, pos_emb, attn_mask),
                        res, delta, use_reentrant=False,
                    )
            else:
                res, delta = forward_decoder_layer_residual(lyr, res, delta, pos_emb, attn_mask)
            if li == tap2:
                h30_l = res[:, all_pos, :] + delta[:, all_pos, :]
        # Sparse final layer (L35): compute K/V on T, Q/O/post-norm/MLP ONLY on line tokens `all_pos`
        last_lyr = lm.layers[last_li]
        if hasattr(last_lyr, "mlp"):
            last_lyr.mlp._outer_ckpt = False
        h_last_l = forward_last_layer_sparse(last_lyr, res, delta, all_pos, t_lens, pos_emb)
        h36_l = lm.norm(h_last_l)
    else:
        for li in range(freeze_below, n_layers):
            lyr = lm.layers[li]
            if training and li < freeze_below + grad_ckpt_layers:
                def _fn(x, _l=lyr):
                    return _l(x, position_embeddings=pos_emb, attention_mask=attn_mask, position_ids=None, past_key_values=None, use_cache=False)
                hs = torch.utils.checkpoint.checkpoint(_fn, hs, use_reentrant=False)
            else:
                hs = lyr(hs, position_embeddings=pos_emb, attention_mask=attn_mask, position_ids=None, past_key_values=None, use_cache=False)
            if li == tap2:
                h30_l = hs[:, all_pos, :]
        h36_l = lm.norm(hs[:, all_pos, :])
    return h24_l, h30_l, h36_l, ns


def compute_batched_pack_loss(head: SinglePassLegalHead, h24_l, h30_l, h36_l, ns: list[int], pack: list[dict], cls_w, pw_m, pw_r, pw_reord, flip_w, device="cuda:0"):
    """Fuse gathered line tokens ONCE and run HeadV7's 3L bidirectional Transformer once across the packed micro-batch."""
    raw_head = head._orig_mod if hasattr(head, "_orig_mod") else head
    h_fused = raw_head.fuse(h24_l, h30_l, h36_l)[0]  # [sum(ns), d_in]
    h_chunks = h_fused.split(ns, dim=0)
    k = len(pack)
    n_max = max(ns)
    d_in = h_fused.shape[1]

    if k == 1:
        x_in = raw_head.proj(raw_head.in_drop(h_chunks[0].unsqueeze(0))) + raw_head.geom_proj(
            pack[0]["geom"].to(device, dtype=h_fused.dtype).unsqueeze(0)
        )
        x_enc = raw_head.enc(x_in)
    else:
        h_pad = torch.zeros((k, n_max, d_in), device=device, dtype=h_fused.dtype)
        g_pad = torch.zeros((k, n_max, 9), device=device, dtype=h_fused.dtype)
        pad_mask = torch.ones((k, n_max), device=device, dtype=torch.bool)
        for i, (hc, rec, ni) in enumerate(zip(h_chunks, pack, ns)):
            h_pad[i, :ni] = hc
            g_pad[i, :ni] = rec["geom"].to(device, dtype=h_fused.dtype)
            pad_mask[i, :ni] = False
        x_in = raw_head.proj(raw_head.in_drop(h_pad)) + raw_head.geom_proj(g_pad)
        x_enc = raw_head.enc(x_in, src_key_padding_mask=pad_mask)

    from train_singlepass_v5 import focal_bce_with_logits, focal_cross_entropy
    # Vectorize token-wise region/starts/mref heads once across concatenated line embeddings
    x_flat = torch.cat([x_enc[i, :ni] for i, ni in enumerate(ns)], dim=0) if k > 1 else x_enc[0, :ns[0]]
    reg_splits = raw_head.region_head(x_flat).split(ns, dim=0)
    sta_splits = raw_head.starts_head(x_flat)[:, 0].split(ns, dim=0)
    mref_splits = raw_head.mref_head(x_flat).split(ns, dim=0)
    pw_reord_t = torch.tensor(pw_reord, device=device, dtype=torch.float32)

    tot = torch.zeros((), device=device, dtype=torch.float32)
    for i, (rec, ni) in enumerate(zip(pack, ns)):
        x0 = x_enc[i, :ni]
        reg_l = reg_splits[i]
        sta_l = sta_splits[i]
        mref_l = mref_splits[i]
        q_o, k_o = raw_head.ord_q(x0), raw_head.ord_k(x0)
        delta_ord = (q_o @ k_o.T) / math.sqrt(128.0)
        g = rec["geom"].to(device, dtype=torch.float32, non_blocking=True)
        x0_g, y0_g = g[:, 0], g[:, 1]
        xi = x0_g[:, None].expand(ni, ni)
        yi = y0_g[:, None].expand(ni, ni)
        xj = x0_g[None, :].expand(ni, ni)
        yj = y0_g[None, :].expand(ni, ni)
        dx = xj - xi
        dy = yj - yi
        idx = torch.arange(ni, device=device, dtype=torch.float32)
        di = (idx[None, :] - idx[:, None]) / max(ni - 1, 1)
        i_lt_j = (idx[:, None] < idx[None, :]).float()
        same_col = (dx.abs() < 0.08).float()
        pair_f = torch.stack([i_lt_j, di, dx, dy, dx.abs(), dy.abs(), same_col, xi, yi, xj, yj], dim=-1).to(x0.dtype)
        delta_ord = delta_ord + raw_head.ord_pair_bias(pair_f)[..., 0]
        delta_skew = 0.5 * (delta_ord - delta_ord.T)
        native_sign = (idx[None, :] - idx[:, None]).sign()
        ord_l = F.softplus(raw_head.native_ord_logit) * native_sign + delta_skew
        pooled = torch.cat([x0.mean(dim=0), x0.max(dim=0).values], dim=-1)
        reord_logit = raw_head.reorder_gate(pooled)[0]

        reg_t = rec["reg"].to(device, dtype=torch.long, non_blocking=True)
        sta_t = rec["sta"].to(device, dtype=torch.float32, non_blocking=True)
        rank_t = rec["rank"].to(device, dtype=torch.long, non_blocking=True)
        hm_t = rec["hm"].to(device, dtype=torch.float32, non_blocking=True)
        hr_t = rec["hr"].to(device, dtype=torch.float32, non_blocking=True)

        loss_reg = focal_cross_entropy(reg_l.float(), reg_t, gamma=1.5, ignore_index=-100, weight=cls_w)
        sta_mask = sta_t >= 0
        loss_sta = F.binary_cross_entropy_with_logits(sta_l[sta_mask].float(), sta_t[sta_mask]) if sta_mask.any() else 0.0
        loss_m = focal_bce_with_logits(mref_l[:, 0].float(), hm_t, pos_weight=pw_m, gamma=1.5)
        loss_r = focal_bce_with_logits(mref_l[:, 1].float(), hr_t, pos_weight=pw_r, gamma=1.5)
        valid_r = rank_t >= 0
        if valid_r.sum() >= 2:
            rv = rank_t[valid_r]
            nr = int(rv.shape[0])
            om = ord_l[valid_r][:, valid_r].float()
            target_ord = (rv[:, None] < rv[None, :]).float()
            eye = torch.eye(nr, device=device, dtype=torch.bool)
            idx_r = torch.arange(nr, device=device, dtype=torch.float32)
            dist = (idx_r[:, None] - idx_r[None, :]).abs().clamp_min(1.0)
            flipped = (idx_r[:, None] < idx_r[None, :]) != (rv[:, None] < rv[None, :])
            pw_ord = (1.0 / dist.sqrt()) * torch.where(flipped, flip_w, 1.0)
            bce_o = F.binary_cross_entropy_with_logits(om[~eye], target_ord[~eye], reduction="none")
            w_o = pw_ord[~eye]
            loss_ord = (bce_o * w_o).sum() / w_o.sum().clamp_min(1e-6)
            needs_reord = torch.tensor(float(rec["needs_reord"]), device=device, dtype=torch.float32)
            loss_gate = F.binary_cross_entropy_with_logits(reord_logit.float(), needs_reord, pos_weight=pw_reord_t)
        else:
            loss_ord = 0.0
            loss_gate = 0.0
        page_pw = float(rec.get("pw", 1.0))
        tot = tot + page_pw * (loss_reg + 0.5 * loss_sta + 0.6 * loss_m + 0.8 * loss_r + 1.0 * loss_ord + 0.3 * loss_gate)
    return tot


@torch.inference_mode()
def evaluate_cached_val(peft_model, head: SinglePassLegalHead, val_slab: Path, val_meta: Path, freeze_below: int, n_layers: int, tap2: int, step_num: int, use_flex: bool = True, use_triton: bool = True):
    peft_model.eval()
    head.eval()
    lm = peft_model.base_model.model.model.language_model
    t_ev = time.time()
    n_c = len(REGIONS)
    tp = [0] * n_c; fp = [0] * n_c; fn = [0] * n_c
    tot_l = ok_l = sta_tp = sta_fp = sta_fn = 0
    m_tp = m_fp = m_fn = r_tp = r_fp = r_fn = 0
    ord_pages = ord_ok = ord_gated_ok = ord_nat_ok = 0
    in_ord_kept = in_ord_tot = reord_fixed = reord_tot = 0
    entropies = []
    val_ds = CachedSlabDS(val_slab, val_meta)
    val_loader = DataLoader(val_ds, batch_size=1, shuffle=False, num_workers=2, pin_memory=False, collate_fn=collate_cached)
    raw_head = head._orig_mod if hasattr(head, "_orig_mod") else head
    merged = False
    try:
        if hasattr(peft_model, "merge_adapter"):
            peft_model.merge_adapter()
            merged = True
        with torch.amp.autocast("cuda", dtype=torch.bfloat16):
            for recs in val_loader:
                rec = recs[0]
                h24_l, h30_l, h36_l, ns = forward_top_gather(lm, [rec], freeze_below, n_layers, tap2, grad_ckpt_layers=0, training=False, use_flex=use_flex, use_triton=use_triton, bucket_pack=True)
                h_fused_l = raw_head.fuse(h24_l, h30_l, h36_l)
                geom = rec["geom"].to("cuda:0", dtype=torch.float32)
                reg_l, sta_l, mref_l, ord_l, reord_logit = raw_head.forward_lines(h_fused_l, geom.unsqueeze(0))
                probs = torch.softmax(reg_l.float(), dim=-1)
                entropies.append(float(-(probs * probs.clamp_min(1e-9).log()).sum(dim=-1).max()))

                pred = reg_l.argmax(dim=-1).cpu()
                gt = rec["reg"].long()
                m = gt != -100
                for p_i, g_i in zip(pred[m].tolist(), gt[m].tolist()):
                    tot_l += 1
                    if p_i == g_i: ok_l += 1; tp[g_i] += 1
                    else: fp[p_i] += 1; fn[g_i] += 1

                sp_b = torch.sigmoid(sta_l).cpu() >= 0.5
                sg = rec["sta"] >= 0.5
                sm = rec["sta"] >= 0
                sta_tp += int((sp_b & sg & sm).sum())
                sta_fp += int((sp_b & ~sg & sm).sum())
                sta_fn += int((~sp_b & sg & sm).sum())

                mp = torch.sigmoid(mref_l.float()).cpu()
                mp_m = mp[:, 0] >= 0.5; mg_m = rec["hm"] >= 1
                m_tp += int((mp_m & mg_m).sum()); m_fp += int((mp_m & ~mg_m).sum()); m_fn += int((~mp_m & mg_m).sum())
                mp_r = mp[:, 1] >= 0.5; mg_r = rec["hr"] >= 1
                r_tp += int((mp_r & mg_r).sum()); r_fp += int((mp_r & ~mg_r).sum()); r_fn += int((~mp_r & mg_r).sum())

                rv = rec["rank"].long()
                vr = rv >= 0
                if vr.sum() >= 2:
                    ord_pages += 1
                    p_reord = float(torch.sigmoid(reord_logit.float()).cpu())
                    om = ord_l[vr][:, vr].float().cpu()
                    score = om - om.T
                    gt_ord = torch.argsort(rv[vr]).tolist()
                    pred_ord = torch.argsort(-torch.sigmoid(score).sum(dim=-1)).tolist()
                    nat_ord = list(range(len(gt_ord)))
                    g_ord = nat_ord if p_reord < 0.5 else pred_ord
                    if nat_ord == gt_ord:
                        ord_nat_ok += 1; in_ord_tot += 1
                        if g_ord == gt_ord: in_ord_kept += 1
                    else:
                        reord_tot += 1
                        if g_ord == gt_ord: reord_fixed += 1
                    if pred_ord == gt_ord: ord_ok += 1
                    if g_ord == gt_ord: ord_gated_ok += 1
    finally:
        if merged and hasattr(peft_model, "unmerge_adapter"):
            peft_model.unmerge_adapter()

    val_ds._mm = None
    dt = time.time() - t_ev
    f1s = [2 * tp[c] / max(2 * tp[c] + fp[c] + fn[c], 1) for c in range(n_c) if tp[c] + fn[c] > 0]
    macro_f1 = sum(f1s) / max(len(f1s), 1)
    w_f1 = sum(2 * tp[c] / max(2 * tp[c] + fp[c] + fn[c], 1) * (tp[c] + fn[c]) for c in range(n_c) if tp[c] + fn[c] > 0) / max(tot_l, 1)
    sta_f1 = 2 * sta_tp / max(2 * sta_tp + sta_fp + sta_fn, 1)
    mrk_f1 = 2 * m_tp / max(2 * m_tp + m_fp + m_fn, 1)
    ref_f1 = 2 * r_tp / max(2 * r_tp + r_fp + r_fn, 1)
    core_f1s = [2 * tp[REG2ID[nm]] / max(2 * tp[REG2ID[nm]] + fp[REG2ID[nm]] + fn[REG2ID[nm]], 1) for nm in CORE_REGIONS if tp[REG2ID[nm]] + fn[REG2ID[nm]] > 0]
    core_f1 = sum(core_f1s) / max(len(core_f1s), 1)
    key_cls = {nm: round(2 * tp[REG2ID[nm]] / max(2 * tp[REG2ID[nm]] + fp[REG2ID[nm]] + fn[REG2ID[nm]], 1), 4) for nm in CORE_REGIONS}
    print(
        f"EVAL step {step_num} | {len(val_ds)}p in {dt:.1f}s ({dt/max(len(val_ds),1):.3f}s/p) "
        f"| acc={ok_l/max(tot_l,1):.4f} coreF1={core_f1:.4f} mF1={macro_f1:.4f} wF1={w_f1:.4f} | staF1={sta_f1:.4f} mrkF1={mrk_f1:.4f} refF1={ref_f1:.4f} "
        f"| ord={ord_ok}/{ord_pages} gated={ord_gated_ok}/{ord_pages} nat={ord_nat_ok}/{ord_pages} (kept={in_ord_kept}/{in_ord_tot}, fixed={reord_fixed}/{reord_tot}) "
        f"| keyF1={key_cls} | ent={sum(entropies)/max(len(entropies),1):.3f}",
        flush=True,
    )
    peft_model.train()
    head.train()
    torch.cuda.empty_cache()
    return 0.35 * core_f1 + 0.25 * sta_f1 + 0.15 * mrk_f1 + 0.15 * ref_f1 + 0.10 * (ord_gated_ok / max(ord_pages, 1))


def compute_loss_stats(train_rows: list[dict]):
    cls_counts = torch.zeros(len(REGIONS), dtype=torch.float32)
    rare_ids = {REG2ID[n] for n in ("provision", "note", "heading", "title", "headnote", "quote", "line_label") if n in REG2ID}
    page_weights = []
    n_pos_m = n_pos_r = n_lines_tot = n_reord = n_ord_p = 0
    for r in train_rows:
        nl, rids, _, rk, (hm_l, hr_l) = extract_targets(r["prompt"], r["response"])
        if nl == 0:
            page_weights.append(1.0)
            continue
        n_lines_tot += nl
        has_rare = False
        for rid in rids:
            if 0 <= rid < len(REGIONS):
                cls_counts[rid] += 1
                if rid in rare_ids:
                    has_rare = True
        n_pos_m += sum(hm_l)
        n_pos_r += sum(hr_l)
        vr_idx = [j for j, v in enumerate(rk) if v >= 0]
        is_reord = False
        if len(vr_idx) >= 2:
            n_ord_p += 1
            if sorted(range(len(vr_idx)), key=lambda j: rk[vr_idx[j]]) != list(range(len(vr_idx))):
                n_reord += 1
                is_reord = True
        page_weights.append(2.0 if (has_rare or is_reord) else 1.0)
    med = cls_counts[cls_counts > 0].median()
    cls_w = (med / cls_counts.clamp_min(1.0)).sqrt().clamp(0.5, 4.0)
    cls_w = cls_w / cls_w.mean()
    pw_m = min(20.0, max(1.0, (n_lines_tot - n_pos_m) / max(n_pos_m, 1)))
    pw_r = min(25.0, max(1.0, (n_lines_tot - n_pos_r) / max(n_pos_r, 1)))
    pw_reord = min(4.0, max(1.0, (n_ord_p - n_reord) / max(n_reord, 1)))
    return cls_w, pw_m, pw_r, pw_reord, page_weights


def _detach_fused_views(peft_model):
    for mod in peft_model.modules():
        if hasattr(mod, "_w_qkv"):
            e = mod._w_qkv[:0]
            mod.q_proj.base_layer.weight.data = e
            mod.k_proj.base_layer.weight.data = e
            mod.v_proj.base_layer.weight.data = e
        elif hasattr(mod, "_w_gu"):
            e = mod._w_gu[:0]
            mod.gate_proj.base_layer.weight.data = e
            mod.up_proj.base_layer.weight.data = e


def _rebind_fused_views(peft_model):
    for mod in peft_model.modules():
        if hasattr(mod, "_w_qkv"):
            dq, dk, _ = mod._qkv_dims
            mod.q_proj.base_layer.weight.data = mod._w_qkv[:dq]
            mod.k_proj.base_layer.weight.data = mod._w_qkv[dq:dq + dk]
            mod.v_proj.base_layer.weight.data = mod._w_qkv[dq + dk:]
        elif hasattr(mod, "_w_gu"):
            dg, _ = mod._gu_dims
            mod.gate_proj.base_layer.weight.data = mod._w_gu[:dg]
            mod.up_proj.base_layer.weight.data = mod._w_gu[dg:]


def _move_opt_state(opt, device: str):
    if opt is None:
        return
    for st in opt.state.values():
        for k, v in list(st.items()):
            if isinstance(v, torch.Tensor):
                st[k] = v.to(device)


def _dynamic_ckpt_k(t_sum: int, ckpt_full_bottom: int) -> int:
    if ckpt_full_bottom >= 0:
        return ckpt_full_bottom
    if t_sum <= 2048:
        return 6
    if t_sum <= 2560:
        return 9
    if t_sum <= 3072:
        return 10
    return 11


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-model", type=str, default="Qwen/Qwen3-VL-8B-Instruct")
    ap.add_argument("--data-dir", type=Path, default=Path("/root/qwen_infer/v5_data"))
    ap.add_argument("--cache-root", type=Path, default=Path("/mnt/d/prefix_cache_8b"))
    ap.add_argument("--out-dir", type=Path, default=Path("/mnt/d/prefix_cache_8b/run_8b_bf16"))
    ap.add_argument("--freeze-below", type=int, default=24)
    ap.add_argument("--chunk-size", type=int, default=512)
    ap.add_argument("--chunk-epochs", type=int, default=1)
    ap.add_argument("--max-chunks", type=int, default=0, help="0 = all chunks")
    ap.add_argument("--ga", type=int, default=8)
    ap.add_argument("--pack-tokens", type=int, default=3072)
    ap.add_argument("--cache-pack-tokens", type=int, default=3072)
    ap.add_argument("--grad-ckpt-layers", type=int, default=11, help="Checkpoint first K layers of [freeze_below..35]")
    ap.add_argument("--lora-r", type=int, default=64)
    ap.add_argument("--d-hid", type=int, default=512)
    ap.add_argument("--enc-layers", type=int, default=3)
    ap.add_argument("--lr-lora", type=float, default=5e-5)
    ap.add_argument("--lr-head", type=float, default=3e-4)
    ap.add_argument("--warmup-steps", type=int, default=50)
    ap.add_argument("--flip-weight", type=float, default=4.0)
    ap.add_argument("--weighted-sampler", action="store_true")
    ap.add_argument("--strip-prevnext", action="store_true")
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--bench-pages", type=int, default=0, help="If >0, benchmark Stage 1+2 on N pages only (skipping val slab build)")
    ap.add_argument("--compile", action="store_true", help="Compile SinglePassLegalHead with torch.compile")
    ap.add_argument("--compile-layers", action="store_true", help="Compile trainable top decoder layers with torch.compile")
    ap.add_argument("--flex-attn", action="store_true", help="Use block-sparse FlexAttention for packed sequences")
    ap.add_argument("--triton-kernels", action="store_true", help="Use fused Triton RMSNorm + SwiGLU kernels")
    ap.add_argument("--fused-proj", action="store_true", help="Fuse QKV and Gate/Up base + LoRA-A projections")
    ap.add_argument("--bucket-pack", action="store_true", help="Pad packed sequences to fixed buckets {2048,3072,4096,6144}")
    ap.add_argument("--stream-prefix", action="store_true", help="Stream L3..23 via 2-slot AsyncLayerStreamer instead of loading halves")
    ap.add_argument("--single-pass-prefix", action="store_true", help="Run frozen L3..23 in a single Stage-1 pass")
    ap.add_argument("--chunk-cache-dir", type=Path, default=None, help="Directory for rolling chunk_cur slab (e.g. /dev/shm/chunk_cur_8b)")
    ap.add_argument("--eval-every", type=int, default=1, help="Run val200 evaluation every N chunks")
    ap.add_argument("--ckpt-mlp-only", action="store_true", help="Checkpoint ONLY layer MLPs so FlexAttention stays un-recomputed")
    ap.add_argument("--ckpt-full-bottom", type=int, default=-1, help="Full-layer ckpt for bottom K layers (-1 = auto dynamic by t_sum)")
    ap.add_argument("--vit-batch", type=int, default=4, help="Multi-image cu_seqlens batch size for Stage 1a ViT")
    ap.add_argument("--no-kahan", action="store_true", help="Disable Kahan BF16 compensation in BatchedMuon")
    ap.add_argument("--prep-workers", type=int, default=4, help="Async CPU worker threads for PIL/AutoProcessor")
    args = ap.parse_args()

    args.cache_root.mkdir(parents=True, exist_ok=True)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    snap_dir = resolve_hf_snapshot(args.base_model)
    weight_map = json.load(open(snap_dir / "model.safetensors.index.json"))["weight_map"]
    cfg = AutoConfig.from_pretrained(snap_dir)
    cfg.text_config._attn_implementation = "flex_attention" if args.flex_attn else "sdpa"
    cfg.vision_config._attn_implementation = "sdpa"
    n_layers = int(cfg.text_config.num_hidden_layers)
    d_in = int(cfg.text_config.hidden_size)
    tap2 = (n_layers * 5) // 6

    processor = AutoProcessor.from_pretrained(snap_dir)
    processor.tokenizer.padding_side = "right"
    nl_ids = precompute_nl_token_ids(processor.tokenizer)

    train_rows = [json.loads(l) for l in open(args.data_dir / "train.jsonl", encoding="utf-8")]
    val_rows = [json.loads(l) for l in open(args.data_dir / "val.jsonl", encoding="utf-8")]
    cls_w_cpu, pw_m, pw_r, pw_reord, page_weights = compute_loss_stats(train_rows)
    print(
        f"Streaming Memmap-Slab BF16 8B init: train={len(train_rows)} val={len(val_rows)} cache={args.cache_root} "
        f"freeze_below={args.freeze_below} taps=({args.freeze_below},{tap2},{n_layers}) lora_r={args.lora_r} "
        f"flex={args.flex_attn} triton={args.triton_kernels} bucket={args.bucket_pack} stream={args.stream_prefix} compile={args.compile} "
        f"pw_m={pw_m:.1f} pw_r={pw_r:.1f} pw_reord={pw_reord:.2f}",
        flush=True,
    )

    val_slab = val_meta = None
    if args.bench_pages <= 0:
        val_cache_dir = args.cache_root / "val"
        val_slab = val_cache_dir / "h_slab.bin"
        val_meta = val_cache_dir / "meta.pt"
        if not ((val_cache_dir / "READY").exists() and val_slab.exists() and val_meta.exists()):
            val_slab, val_meta = build_prefix_slab(
                val_rows, val_cache_dir, snap_dir, weight_map, cfg, processor, nl_ids,
                args.data_dir, freeze_below=args.freeze_below, cache_pack_tokens=args.cache_pack_tokens,
                strip_prevnext=args.strip_prevnext, use_triton=args.triton_kernels, use_flex=args.flex_attn,
                bucket_pack=args.bucket_pack, stream_prefix=args.stream_prefix, prep_workers=args.prep_workers,
                vit_batch=args.vit_batch,
            )
            (val_cache_dir / "READY").write_text("ok")
        print(f"Persistent val slab ready at {val_cache_dir}", flush=True)

    rng = torch.Generator().manual_seed(args.seed)
    order = torch.randperm(len(train_rows), generator=rng).tolist()
    if args.weighted_sampler:
        mean_pw = sum(page_weights) / max(len(page_weights), 1)
        norm_pws = [w / max(mean_pw, 1e-6) for w in page_weights]
    else:
        norm_pws = [1.0] * len(train_rows)

    if args.bench_pages > 0:
        chunks = [order[:args.bench_pages]]
    else:
        chunks = [order[i:i + args.chunk_size] for i in range(0, len(order), args.chunk_size)]
        if args.max_chunks > 0:
            chunks = chunks[:args.max_chunks]
    est_total_steps = max(1, (sum(len(c) for c in chunks) * args.chunk_epochs) // args.ga)

    state_file = args.out_dir / "trainer_state.json"
    start_chunk = 0
    global_step = 0
    best_score = -1.0
    if args.resume and state_file.exists():
        st = json.loads(state_file.read_text())
        start_chunk = int(st["next_chunk"])
        global_step = int(st["global_step"])
        best_score = float(st["best_score"])
        print(f"Resuming from chunk {start_chunk}/{len(chunks)} global_step={global_step} best_score={best_score:.4f}", flush=True)

    chunk_dir = args.chunk_cache_dir if args.chunk_cache_dir is not None else (args.cache_root / "chunk_cur")
    latest_dir = args.out_dir / "latest"
    best_dir = args.out_dir / "best"

    peft_model = head = raw_head = opt = opt_1d = sched = sched_1d = cls_w = lm = None

    for c_idx in range(start_chunk, len(chunks)):
        c_rows = [{**train_rows[idx], "_pw": norm_pws[idx]} for idx in chunks[c_idx]]
        vram_pre = torch.cuda.memory_allocated() / 1e9
        print(f"\n=== CHUNK {c_idx + 1}/{len(chunks)} ({len(c_rows)} pages | pre_vram={vram_pre:.2f}GB) ===", flush=True)
        tr_slab, tr_meta = build_prefix_slab(
            c_rows, chunk_dir, snap_dir, weight_map, cfg, processor, nl_ids,
            args.data_dir, freeze_below=args.freeze_below, cache_pack_tokens=args.cache_pack_tokens,
            strip_prevnext=args.strip_prevnext, use_triton=args.triton_kernels, use_flex=args.flex_attn,
            bucket_pack=args.bucket_pack, stream_prefix=args.stream_prefix, single_pass_prefix=args.single_pass_prefix,
            prep_workers=args.prep_workers, vit_batch=args.vit_batch,
        )

        torch.cuda.reset_peak_memory_stats()
        if peft_model is None:
            top_wrap = Top8BWrapper(cfg, args.freeze_below, snap_dir, weight_map, device="cuda:0")
            if latest_dir.exists() and (latest_dir / "adapter_config.json").exists():
                peft_model = PeftModel.from_pretrained(top_wrap, str(latest_dir), is_trainable=True)
            else:
                lcfg = LoraConfig(
                    r=args.lora_r,
                    lora_alpha=args.lora_r,
                    lora_dropout=0.0,
                    bias="none",
                    target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
                )
                peft_model = get_peft_model(top_wrap, lcfg)
            peft_model.peft_config["default"].base_model_name_or_path = args.base_model
            if args.fused_proj:
                cast_lora_to_bf16(peft_model)
                patch_qwen3_fused_qkv_gateup(peft_model)
            if args.triton_kernels or args.fused_proj:
                patch_qwen3_triton_kernels(peft_model, patch_rope=args.triton_kernels, fuse_frozen_mlp=False)
            if args.ckpt_mlp_only:
                patch_mlp_only_checkpointing(peft_model.base_model.model.model.language_model.layers, args.freeze_below, n_layers - 1)

            head = SinglePassLegalHead(d_in=d_in, d_hid=args.d_hid, enc_layers=args.enc_layers, n_regions=len(REGIONS)).to("cuda:0", dtype=torch.bfloat16)
            if latest_dir.exists() and (latest_dir / "singlepass_head.pt").exists():
                head.load_state_dict(torch.load(latest_dir / "singlepass_head.pt", map_location="cuda:0", weights_only=True))

            raw_head = head
            if args.compile:
                head = torch.compile(head, dynamic=True)
            head_2d = [p for p in head.parameters() if p.ndim == 2]
            lora_2d = [p for p in peft_model.parameters() if p.requires_grad and p.ndim == 2]
            adam_head = [p for p in head.parameters() if p.ndim != 2]
            adam_lora = [p for p in peft_model.parameters() if p.requires_grad and p.ndim != 2]
            opt = BatchedMuon([{"params": head_2d, "lr": args.lr_head}, {"params": lora_2d, "lr": args.lr_lora}], kahan=not args.no_kahan)
            adam_groups = []
            if adam_head: adam_groups.append({"params": adam_head, "lr": args.lr_head})
            if adam_lora: adam_groups.append({"params": adam_lora, "lr": args.lr_lora})
            opt_1d = bnb.optim.AdamW8bit(adam_groups) if adam_groups else None

            def lr_lambda(s: int) -> float:
                if args.warmup_steps > 0 and s < args.warmup_steps:
                    return max(1e-2, float(s + 1) / float(args.warmup_steps))
                prog = min(1.0, max(0.0, (s - args.warmup_steps) / max(1, est_total_steps - args.warmup_steps)))
                return 0.01 + 0.99 * 0.5 * (1.0 + math.cos(math.pi * prog))

            sched = torch.optim.lr_scheduler.LambdaLR(opt, lr_lambda)
            sched_1d = torch.optim.lr_scheduler.LambdaLR(opt_1d, lr_lambda) if opt_1d is not None else None
            if latest_dir.exists() and (latest_dir / "opt_state.pt").exists():
                os_d = torch.load(latest_dir / "opt_state.pt", map_location="cpu")
                opt.load_state_dict(os_d["opt"])
                if opt_1d is not None and os_d.get("opt_1d") is not None:
                    opt_1d.load_state_dict(os_d["opt_1d"])
                sched.load_state_dict(os_d["sched"])
                if sched_1d is not None and os_d.get("sched_1d") is not None:
                    sched_1d.load_state_dict(os_d["sched_1d"])
            lm = peft_model.base_model.model.model.language_model
        else:
            peft_model.to("cuda:0")
            if args.fused_proj:
                _rebind_fused_views(peft_model)
            head.to("cuda:0")
            _move_opt_state(opt, "cuda:0")
            _move_opt_state(opt_1d, "cuda:0")

        cls_w = cls_w_cpu.to("cuda:0")
        peft_model.train(); head.train()
        train_ds = CachedSlabDS(tr_slab, tr_meta)
        base_packs = build_binpacked_packs(train_ds.metas, args.pack_tokens)
        assert sum(len(p) for p in base_packs) == len(train_ds), "Bin-pack dropped pages!"
        ws_max = snap_bucket_len(max(args.pack_tokens, 4096), enabled=True)
        ws_hs_slots = [torch.empty((1, ws_max, d_in), device="cuda:0", dtype=torch.bfloat16) for _ in range(2)]
        ws_rpos_slots = [torch.empty((3, 1, ws_max), device="cuda:0", dtype=torch.long) for _ in range(2)]
        copy_stream = torch.cuda.Stream(device="cuda:0")
        copy_events = [torch.cuda.Event(), torch.cuda.Event()]
        read_done_events = [None, None]

        def _prefetch_pack(slot_idx: int, recs: list[dict]):
            t_lens = [int(r["h"].shape[0]) for r in recs]
            t_sum = sum(t_lens)
            b_len = snap_bucket_len(t_sum, enabled=args.bucket_pack)
            if b_len > ws_hs_slots[slot_idx].shape[1]:
                return False
            with torch.cuda.stream(copy_stream):
                if read_done_events[slot_idx] is not None:
                    copy_stream.wait_event(read_done_events[slot_idx])
                cur = 0
                for r, tl in zip(recs, t_lens):
                    ws_hs_slots[slot_idx][0, cur:cur + tl].copy_(r["h"], non_blocking=True)
                    ws_rpos_slots[slot_idx][:, 0, cur:cur + tl].copy_(r["rpos"], non_blocking=True)
                    cur += tl
                if b_len > t_sum:
                    ws_hs_slots[slot_idx][0, t_sum:b_len].zero_()
                    ws_rpos_slots[slot_idx][:, 0, t_sum:b_len].zero_()
            copy_events[slot_idx].record(copy_stream)
            return True

        for ep_i in range(args.chunk_epochs):
            perm_p = torch.randperm(len(base_packs)).tolist()
            shuf_packs = [base_packs[pi] for pi in perm_p]
            steps: list[list[list[int]]] = []
            cur_sp: list[list[int]] = []
            cur_pgs = 0
            for pk in shuf_packs:
                if cur_sp and cur_pgs + len(pk) > args.ga:
                    steps.append(cur_sp)
                    cur_sp, cur_pgs = [pk], len(pk)
                else:
                    cur_sp.append(pk)
                    cur_pgs += len(pk)
            if cur_sp:
                steps.append(cur_sp)

            flat_packs = [pk for sp in steps for pk in sp]
            pack_loader = DataLoader(
                PackSlabDS(train_ds, flat_packs), batch_size=1, shuffle=False,
                num_workers=2, pin_memory=False, collate_fn=collate_pack,
            )
            it = iter(pack_loader)
            cur_pack = next(it, None)
            slot = 0
            cur_preloaded = _prefetch_pack(slot, cur_pack) if cur_pack is not None else False
            for sp in steps:
                t_s = time.time()
                opt.zero_grad(set_to_none=True)
                if opt_1d is not None: opt_1d.zero_grad(set_to_none=True)
                step_pages = sum(len(pk) for pk in sp)
                step_loss_t = torch.zeros((), device="cuda:0", dtype=torch.float32)
                for _ in range(len(sp)):
                    nxt_pack = next(it, None)
                    nxt_slot = slot ^ 1
                    nxt_preloaded = _prefetch_pack(nxt_slot, nxt_pack) if nxt_pack is not None else False
                    if cur_preloaded:
                        torch.cuda.current_stream().wait_event(copy_events[slot])
                    t_sum_p = sum(int(r["h"].shape[0]) for r in cur_pack)
                    dyn_ckpt_k = _dynamic_ckpt_k(t_sum_p, args.ckpt_full_bottom) if args.ckpt_mlp_only else args.grad_ckpt_layers
                    with torch.amp.autocast("cuda", dtype=torch.bfloat16):
                        h24_l, h30_l, h36_l, ns = forward_top_gather(
                            lm, cur_pack, args.freeze_below, n_layers, tap2, grad_ckpt_layers=dyn_ckpt_k,
                            training=True, use_flex=args.flex_attn, use_triton=args.triton_kernels,
                            bucket_pack=args.bucket_pack, ws_hs=ws_hs_slots[slot],
                            ws_rpos=ws_rpos_slots[slot], hs_preloaded=cur_preloaded,
                        )
                        mb_loss = compute_batched_pack_loss(
                            head, h24_l, h30_l, h36_l, ns, cur_pack,
                            cls_w=cls_w, pw_m=pw_m, pw_r=pw_r, pw_reord=pw_reord, flip_w=args.flip_weight,
                        )
                        loss = mb_loss / step_pages
                    loss.backward()
                    if cur_preloaded:
                        ev = torch.cuda.Event()
                        ev.record(torch.cuda.current_stream())
                        read_done_events[slot] = ev
                    step_loss_t = step_loss_t + loss.detach()
                    cur_pack, slot, cur_preloaded = nxt_pack, nxt_slot, nxt_preloaded

                opt.step()
                if opt_1d is not None: opt_1d.step()
                sched.step()
                if sched_1d is not None: sched_1d.step()
                global_step += 1
                if global_step <= 5 or global_step % 10 == 0:
                    vram = torch.cuda.max_memory_allocated() / 1e9
                    print(f"step {global_step:4d} (chunk {c_idx+1} ep {ep_i+1}) | loss={float(step_loss_t.item()):.4f} | {time.time()-t_s:.2f}s/step | vram={vram:.2f} GB", flush=True)

            del it, pack_loader

        do_eval = (val_slab is not None) and ((c_idx + 1) % max(1, args.eval_every) == 0 or (c_idx + 1) == len(chunks))
        sc = (
            evaluate_cached_val(peft_model, head, val_slab, val_meta, args.freeze_below, n_layers, tap2, global_step, use_flex=args.flex_attn, use_triton=args.triton_kernels)
            if do_eval else -1.0
        )
        if args.bench_pages <= 0:
            latest_dir.mkdir(parents=True, exist_ok=True)
            peft_model.save_pretrained(str(latest_dir))
            torch.save(raw_head.state_dict(), latest_dir / "singlepass_head.pt")
            torch.save(
                {
                    "opt": opt.state_dict(),
                    "opt_1d": opt_1d.state_dict() if opt_1d is not None else None,
                    "sched": sched.state_dict(),
                    "sched_1d": sched_1d.state_dict() if sched_1d is not None else None,
                },
                latest_dir / "opt_state.pt",
            )
            if sc > best_score:
                best_score = sc
                best_dir.mkdir(parents=True, exist_ok=True)
                peft_model.save_pretrained(str(best_dir))
                torch.save(raw_head.state_dict(), best_dir / "singlepass_head.pt")
                print(f"NEW BEST score={sc:.4f} (step {global_step}) -> {best_dir}", flush=True)
            state_file.write_text(json.dumps({"next_chunk": c_idx + 1, "global_step": global_step, "best_score": best_score}))

        # Close mmap handles & offload Stage 2 model/optimizer cleanly to CPU before next Stage 1
        train_ds._mm = None
        del train_ds, base_packs, ws_hs_slots, ws_rpos_slots, copy_stream, copy_events, read_done_events, cls_w
        if c_idx + 1 < len(chunks):
            if args.fused_proj:
                _detach_fused_views(peft_model)
            peft_model.to("cpu")
            head.to("cpu")
            _move_opt_state(opt, "cpu")
            _move_opt_state(opt_1d, "cpu")
        else:
            del opt, opt_1d, head, raw_head, peft_model, sched, sched_1d
        gc.collect()
        torch.cuda.empty_cache()
        if chunk_dir.exists():
            shutil.rmtree(chunk_dir)


if __name__ == "__main__":
    main()

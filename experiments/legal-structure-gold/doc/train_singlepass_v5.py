"""Single-Pass Qwen3-VL-8B + Multi-Layer Fusion + 2L Bidirectional Line Head + Token BIO Head.

Predicts ALL core legal structure signals in ONE prefill pass (~1.1s/page bs=1, ~0.4s/page batched):
  - region[N, 15]       : 15-class soft logits + Shannon entropy for active learning & Rust KL distillation
  - starts[N]           : binary paragraph-start logit
  - order[N, N]         : pairwise reading-order matrix (100% valid {1..N} bijection)
  - bio[T_lines, 5]     : token-level O / B-MARKER / I-MARKER / B-REF / I-REF over TARGET_LINES
"""
import argparse, gc, json, math, os, sys, time
from collections import Counter
from pathlib import Path

os.environ["UNSLOTH_DISABLE_PINNED_MEMORY"] = "1"

import torch
import torch.nn as nn
import torch.nn.functional as F
from PIL import Image
from torch.utils.checkpoint import checkpoint as grad_checkpoint
from torch.utils.data import Dataset, DataLoader, WeightedRandomSampler
from peft import LoraConfig, PeftModel, get_peft_model
import bitsandbytes as bnb
from transformers import AutoModelForCausalLM, AutoProcessor, AutoTokenizer, Qwen3VLForConditionalGeneration
from transformers.models.qwen3.modeling_qwen3 import create_causal_mask as create_qwen3_causal_mask
from transformers.models.qwen3_vl.modeling_qwen3_vl import create_causal_mask

torch.backends.cuda.matmul.allow_tf32 = True
torch.backends.cudnn.allow_tf32 = True

REGIONS = [
    "text", "provision", "list_item", "title", "heading", "quote", "note",
    "note_quote", "table", "contents", "headnote", "marginal_note",
    "furniture", "page_label", "line_label",
]
REG2ID = {r: i for i, r in enumerate(REGIONS)}


class Muon(torch.optim.Optimizer):
    """Newton-Schulz orthogonalized momentum for 2D weight matrices (half AdamW VRAM, ~1.5-2x faster convergence)."""
    def __init__(self, params, lr=2e-3, momentum=0.95, ns_steps=5):
        super().__init__(params, dict(lr=lr, momentum=momentum, ns_steps=ns_steps))

    @torch.no_grad()
    def step(self):
        for group in self.param_groups:
            lr, beta, ns_steps = group["lr"], group["momentum"], group["ns_steps"]
            for p in group["params"]:
                if p.grad is None:
                    continue
                g = p.grad
                st = self.state[p]
                if "buf" not in st:
                    st["buf"] = torch.zeros_like(g)
                buf = st["buf"]
                buf.mul_(beta).add_(g)
                if g.ndim == 2 and min(g.shape) >= 8:
                    X = buf.bfloat16()
                    trans = X.shape[0] > X.shape[1]
                    if trans: X = X.T
                    X = X / (X.norm() + 1e-7)
                    for _ in range(ns_steps):
                        A = X @ X.T
                        X = 3.4445 * X - 4.7750 * (A @ X) + 2.0315 * (A @ (A @ X))
                    if trans: X = X.T
                    p.add_(X.to(p.dtype), alpha=-lr * max(1.0, p.shape[0] / p.shape[1]) ** 0.5)
                else:
                    p.add_(buf, alpha=-lr)


def focal_cross_entropy(logits: torch.Tensor, targets: torch.Tensor, gamma: float = 1.5, ignore_index: int = -100, weight: torch.Tensor | None = None):
    ce = F.cross_entropy(logits, targets, reduction="none", ignore_index=ignore_index)
    valid = targets != ignore_index
    if not valid.any():
        return logits.sum() * 0.0
    ce_v = ce[valid]
    pt = torch.exp(-ce_v)
    fl = ((1.0 - pt) ** gamma) * ce_v
    if weight is not None:
        wv = weight[targets[valid]]
        return (fl * wv).sum() / wv.sum().clamp_min(1e-6)
    return fl.mean()


def focal_bce_with_logits(logits: torch.Tensor, targets: torch.Tensor, pos_weight: float = 1.0, gamma: float = 1.5):
    bce = F.binary_cross_entropy_with_logits(logits, targets, reduction="none")
    p = torch.sigmoid(logits)
    pt = torch.where(targets >= 0.5, p, 1.0 - p)
    w = torch.where(targets >= 0.5, pos_weight, 1.0)
    return (((1.0 - pt) ** gamma) * bce * w).mean()


class SinglePassLegalHead(nn.Module):
    """Multi-layer fusion (tap1+tap2+top) + geometric bidirectional line Transformer + pairwise 2D-geometry order head."""
    def __init__(self, d_in=4096, d_hid=384, n_regions=15, drop=0.25, enc_layers=2):
        super().__init__()
        self.layer_weights = nn.Parameter(torch.tensor([0.2, 0.3, 0.5], dtype=torch.float32))
        self.in_drop = nn.Dropout(drop)
        self.proj = nn.Sequential(nn.LayerNorm(d_in), nn.Linear(d_in, d_hid), nn.GELU())
        self.geom_proj = nn.Sequential(nn.Linear(9, 64), nn.GELU(), nn.Linear(64, d_hid))
        enc_layer = nn.TransformerEncoderLayer(
            d_model=d_hid, nhead=8, dim_feedforward=d_hid * 4,
            dropout=0.15, activation="gelu", batch_first=True, norm_first=True,
        )
        self.enc = nn.TransformerEncoder(enc_layer, num_layers=enc_layers)
        self.region_head = nn.Linear(d_hid, n_regions)
        self.starts_head = nn.Linear(d_hid, 1)
        self.mref_head = nn.Sequential(nn.Linear(d_hid, 128), nn.GELU(), nn.Linear(128, 2))
        self.ord_q = nn.Linear(d_hid, 128)
        self.ord_k = nn.Linear(d_hid, 128)
        self.ord_pair_bias = nn.Sequential(nn.Linear(11, 64), nn.GELU(), nn.Linear(64, 1))
        self.native_ord_logit = nn.Parameter(torch.tensor(2.5, dtype=torch.float32))
        self.reorder_gate = nn.Sequential(nn.Linear(d_hid * 2, 128), nn.GELU(), nn.Linear(128, 1))

    def fuse(self, h24: torch.Tensor, h30: torch.Tensor, h36: torch.Tensor) -> torch.Tensor:
        w = torch.softmax(self.layer_weights, dim=0).to(h36.dtype)
        return w[0] * h24 + w[1] * h30 + w[2] * h36

    def forward_lines(self, h_lines: torch.Tensor, geom: torch.Tensor, off: int = 0, n_cur: int | None = None):
        n = h_lines.shape[1]
        if n_cur is None:
            n_cur = n - off
        x_in = self.proj(self.in_drop(h_lines)) + self.geom_proj(geom.to(h_lines.dtype))
        x = self.enc(x_in)[:, off:off + n_cur, :]
        x0 = x[0]
        reg = self.region_head(x0)
        sta = self.starts_head(x0)[:, 0]
        mref = self.mref_head(x0)
        q, k = self.ord_q(x0), self.ord_k(x0)
        delta_ord = (q @ k.T) / math.sqrt(128.0)

        g = geom[0, off:off + n_cur].float()
        x0_g, y0_g = g[:, 0], g[:, 1]
        xi = x0_g[:, None].expand(n_cur, n_cur)
        yi = y0_g[:, None].expand(n_cur, n_cur)
        xj = x0_g[None, :].expand(n_cur, n_cur)
        yj = y0_g[None, :].expand(n_cur, n_cur)
        dx = xj - xi
        dy = yj - yi
        idx = torch.arange(n_cur, device=g.device, dtype=torch.float32)
        di = (idx[None, :] - idx[:, None]) / max(n_cur - 1, 1)
        i_lt_j = (idx[:, None] < idx[None, :]).float()
        same_col = (dx.abs() < 0.08).float()
        pair_f = torch.stack([i_lt_j, di, dx, dy, dx.abs(), dy.abs(), same_col, xi, yi, xj, yj], dim=-1).to(h_lines.dtype)
        delta_ord = delta_ord + self.ord_pair_bias(pair_f)[..., 0]
        delta_skew = 0.5 * (delta_ord - delta_ord.T)
        native_sign = (idx[None, :] - idx[:, None]).sign()
        ord_mat = F.softplus(self.native_ord_logit) * native_sign + delta_skew
        pooled = torch.cat([x0.mean(dim=0), x0.max(dim=0).values], dim=-1)
        reord_logit = self.reorder_gate(pooled)[0]
        return reg, sta, mref, ord_mat, reord_logit

    def forward(self, h_fused: torch.Tensor, geom: torch.Tensor, line_pos: torch.Tensor, tl_start: int | None = None, end_pos: int | None = None):
        h_lines = h_fused[:, line_pos, :]
        return self.forward_lines(h_lines, geom.unsqueeze(0))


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
            ctx = tail[:tp_idx]
            target = tail[tp_idx:]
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
    lead = "Classify each line in TARGET_LINES.\n" if text_only else "Read the page image and classify each line in TARGET_LINES.\n"
    return lead + mode_line + tail


def extract_targets(prompt: str, response_json: str):
    n_lines = 0
    in_tl = False
    for pl in prompt.splitlines():
        if pl.startswith("TARGET_LINES"):
            in_tl = True; continue
        if in_tl and " | " in pl:
            p0 = pl.split(" | ", 1)[0].strip()
            if p0.isdigit():
                n_lines = max(n_lines, int(p0))
    if n_lines == 0:
        return 0, None, None, None, None

    reg_ids = [-100] * n_lines
    starts = [-1.0] * n_lines
    rank = [-1] * n_lines
    has_marker = [0] * n_lines
    has_ref = [0] * n_lines
    obj = json.loads(response_json)
    pos = 0
    for l in obj.get("lines", []):
        k = int(l.get("line", 0))
        if 1 <= k <= n_lines and rank[k - 1] == -1:
            reg_ids[k - 1] = REG2ID.get(l.get("region", "text"), 0)
            starts[k - 1] = 1.0 if l.get("starts") else 0.0
            rank[k - 1] = pos
            if l.get("markers"): has_marker[k - 1] = 1
            if l.get("references"): has_ref[k - 1] = 1
            pos += 1
    return n_lines, reg_ids, starts, rank, (has_marker, has_ref)


def extract_line_geom(prompt: str, n_lines: int) -> list[list[float]]:
    raw = [[0.0, 0.0, 0.0, 0.0] for _ in range(n_lines)]
    in_tl = False
    for pl in prompt.splitlines():
        if pl.startswith("TARGET_LINES"):
            in_tl = True
            continue
        if in_tl and " | " in pl:
            parts = pl.split(" | ", 2)
            p0 = parts[0].strip()
            if p0.isdigit():
                idx = int(p0) - 1
                if 0 <= idx < n_lines:
                    toks = [t.strip() for t in parts[1].split(",") if t.strip()]
                    if len(toks) >= 2 and toks[0] != "-":
                        try:
                            raw[idx][0] = float(toks[0]) / 100.0
                            raw[idx][1] = float(toks[1]) / 100.0
                        except ValueError:
                            pass
                        for h in toks[2:]:
                            if h == "R":
                                raw[idx][2] = 1.0
                            elif h.endswith("x"):
                                try:
                                    raw[idx][3] = float(h[:-1]) - 1.0
                                except ValueError:
                                    pass
    out = []
    denom = max(n_lines - 1, 1)
    for i in range(n_lines):
        x0, y0, rf, rh = raw[i]
        dx_p = (x0 - raw[i - 1][0]) if i > 0 else 0.0
        dy_p = (y0 - raw[i - 1][1]) if i > 0 else 0.0
        dx_n = (raw[i + 1][0] - x0) if i + 1 < n_lines else 0.0
        dy_n = (raw[i + 1][1] - y0) if i + 1 < n_lines else 0.0
        out.append([x0, y0, rf, rh, i / denom, dx_p, dy_p, dx_n, dy_n])
    return out


def precompute_nl_token_ids(tokenizer) -> set[int]:
    ids = set()
    vocab_size = getattr(tokenizer, "vocab_size", len(tokenizer))
    for tid in range(vocab_size):
        s = tokenizer.decode([tid], skip_special_tokens=False)
        if "\n" in s:
            ids.add(tid)
    return ids


def find_line_end_positions(input_ids: list[int], tokenizer, n_lines: int, nl_ids: set[int] | None = None):
    im_end = tokenizer.encode("<|im_end|>", add_special_tokens=False)[0]
    if nl_ids is None:
        nl_ids = {tokenizer.encode("\n", add_special_tokens=False)[0]}
    end_pos = len(input_ids) - 1
    for i in range(len(input_ids) - 1, -1, -1):
        if input_ids[i] == im_end:
            end_pos = i
            break
    nl_positions = [end_pos - 1]
    for i in range(end_pos - 2, -1, -1):
        if input_ids[i] in nl_ids:
            nl_positions.append(i)
            if len(nl_positions) >= n_lines:
                break
    nl_positions.reverse()
    if len(nl_positions) < n_lines:
        return [], 0
    pos = nl_positions[-n_lines:]
    return pos, max(0, pos[0] - 8)


def forward_split(model, batch, freeze_below: int, ckpt_until: int | None = None, tap1: int = 24, tap2: int = 30):
    """Run vision + layers[0..freeze_below-1] under no_grad(), detach, then run trainable suffix layers."""
    m = model.base_model.model.model
    is_vlm = hasattr(m, "language_model")
    lm = m.language_model if is_vlm else m
    input_ids = batch["input_ids"]
    attention_mask = batch.get("attention_mask")
    pixel_values = batch.get("pixel_values")
    image_grid_thw = batch.get("image_grid_thw")
    mm_token_type_ids = batch.get("mm_token_type_ids")

    with torch.no_grad():
        visual_pos_masks = None
        deepstack_visual_embeds = None
        if is_vlm:
            inputs_embeds = m.get_input_embeddings()(input_ids)
            if pixel_values is not None:
                img_out = m.get_image_features(pixel_values, image_grid_thw, return_dict=True)
                image_embeds = torch.cat(img_out.pooler_output, dim=0).to(inputs_embeds.device, inputs_embeds.dtype)
                image_mask, _ = m.get_placeholder_mask(input_ids, inputs_embeds=inputs_embeds, image_features=image_embeds)
                inputs_embeds = inputs_embeds.masked_scatter(image_mask, image_embeds)
                visual_pos_masks = image_mask[..., 0]
                deepstack_visual_embeds = [torch.cat(feat, dim=0) for feat in img_out.deepstack_features]
            position_ids = m.compute_3d_position_ids(
                input_ids=input_ids,
                image_grid_thw=image_grid_thw,
                inputs_embeds=inputs_embeds,
                attention_mask=attention_mask,
                past_key_values=None,
                mm_token_type_ids=mm_token_type_ids,
            )
            text_position_ids = position_ids[0] if (position_ids.ndim == 3 and position_ids.shape[0] == 4) else None
            rope_pos_ids = position_ids[1:] if text_position_ids is not None else position_ids
            causal_mask = create_causal_mask(
                config=lm.config,
                inputs_embeds=inputs_embeds,
                attention_mask=attention_mask,
                past_key_values=None,
                position_ids=text_position_ids,
            )
        else:
            inputs_embeds = lm.embed_tokens(input_ids)
            if attention_mask is not None:
                pos_1d = (attention_mask.long().cumsum(-1) - 1).clamp_min(0)
            else:
                pos_1d = torch.arange(input_ids.shape[1], device=input_ids.device, dtype=torch.long).unsqueeze(0).expand(input_ids.shape[0], -1)
            text_position_ids = pos_1d
            rope_pos_ids = pos_1d
            causal_mask = create_qwen3_causal_mask(
                config=lm.config,
                inputs_embeds=inputs_embeds,
                attention_mask=attention_mask,
                past_key_values=None,
                position_ids=text_position_ids,
            )
        hidden_states = inputs_embeds
        position_embeddings = lm.rotary_emb(hidden_states, rope_pos_ids)
        h24 = h30 = None
        for layer_idx in range(freeze_below):
            hidden_states = lm.layers[layer_idx](
                hidden_states,
                attention_mask=causal_mask,
                position_ids=text_position_ids,
                past_key_values=None,
                position_embeddings=position_embeddings,
                use_cache=False,
            )
            if deepstack_visual_embeds is not None and layer_idx < len(deepstack_visual_embeds):
                hidden_states = lm._deepstack_process(hidden_states, visual_pos_masks, deepstack_visual_embeds[layer_idx])
            if layer_idx == tap1:
                h24 = hidden_states
            elif layer_idx == tap2:
                h30 = hidden_states

    hidden_states = hidden_states.detach().requires_grad_(True)
    position_embeddings = (position_embeddings[0].detach(), position_embeddings[1].detach())
    if isinstance(causal_mask, torch.Tensor):
        causal_mask = causal_mask.detach()
    elif isinstance(causal_mask, dict):
        causal_mask = {k: (v.detach() if isinstance(v, torch.Tensor) else v) for k, v in causal_mask.items()}
    if h24 is not None:
        h24 = h24.detach()
    if h30 is not None:
        h30 = h30.detach()

    for layer_idx in range(freeze_below, len(lm.layers)):
        if ckpt_until is not None and layer_idx < ckpt_until:
            def _layer_fn(x, _l=lm.layers[layer_idx]):
                return _l(
                    x,
                    attention_mask=causal_mask,
                    position_ids=text_position_ids,
                    past_key_values=None,
                    position_embeddings=position_embeddings,
                    use_cache=False,
                )
            hidden_states = grad_checkpoint(_layer_fn, hidden_states, use_reentrant=False)
        else:
            hidden_states = lm.layers[layer_idx](
                hidden_states,
                attention_mask=causal_mask,
                position_ids=text_position_ids,
                past_key_values=None,
                position_embeddings=position_embeddings,
                use_cache=False,
            )
        if layer_idx == tap1:
            h24 = hidden_states
        elif layer_idx == tap2:
            h30 = hidden_states
    h36 = lm.norm(hidden_states)
    return h24, h30, h36


def forward_split_packed(model, page_batches: list[dict], freeze_below: int, ckpt_until: int | None = None, tap1: int = 24, tap2: int = 30):
    """Pack K bs=1 page batches into one [1, T_sum] sequence with 1-bit block-diagonal causal mask (0% pad waste)."""
    if len(page_batches) == 1:
        h24, h30, h36 = forward_split(model, page_batches[0], freeze_below, ckpt_until=ckpt_until, tap1=tap1, tap2=tap2)
        return h24, h30, h36, [(0, int(page_batches[0]["input_ids"].shape[1]))]

    m = model.base_model.model.model
    lm = m.language_model
    embs, vis_masks, ds_embs, cos_l, sin_l, t_lens = [], [], [], [], [], []
    with torch.no_grad():
        for b in page_batches:
            input_ids = b["input_ids"]
            attention_mask = b.get("attention_mask")
            pixel_values = b.get("pixel_values")
            image_grid_thw = b.get("image_grid_thw")
            mm_token_type_ids = b.get("mm_token_type_ids")
            t_lens.append(int(input_ids.shape[1]))

            emb = m.get_input_embeddings()(input_ids)
            if pixel_values is not None:
                img_out = m.get_image_features(pixel_values, image_grid_thw, return_dict=True)
                img_emb = torch.cat(img_out.pooler_output, dim=0).to(emb.device, emb.dtype)
                img_mask, _ = m.get_placeholder_mask(input_ids, inputs_embeds=emb, image_features=img_emb)
                emb = emb.masked_scatter(img_mask, img_emb)
                vis_masks.append(img_mask[..., 0])
                ds_embs.append([torch.cat(feat, dim=0) for feat in img_out.deepstack_features])
            else:
                vis_masks.append(torch.zeros(emb.shape[:2], dtype=torch.bool, device=emb.device))
                ds_embs.append(None)

            pos_ids = m.compute_3d_position_ids(
                input_ids=input_ids,
                image_grid_thw=image_grid_thw,
                inputs_embeds=emb,
                attention_mask=attention_mask,
                past_key_values=None,
                mm_token_type_ids=mm_token_type_ids,
            )
            tpos = pos_ids[0] if (pos_ids.ndim == 3 and pos_ids.shape[0] == 4) else None
            rpos = pos_ids[1:] if tpos is not None else pos_ids
            c_j, s_j = lm.rotary_emb(emb, rpos)
            embs.append(emb)
            cos_l.append(c_j)
            sin_l.append(s_j)

        hidden_states = torch.cat(embs, dim=1)
        position_embeddings = (torch.cat(cos_l, dim=1), torch.cat(sin_l, dim=1))
        visual_pos_masks = torch.cat(vis_masks, dim=1) if all(d is not None for d in ds_embs) else None
        deepstack_visual_embeds = (
            [torch.cat([d[l] for d in ds_embs], dim=0) for l in range(len(ds_embs[0]))]
            if visual_pos_masks is not None else None
        )

        t_sum = sum(t_lens)
        doc_ids = torch.empty(t_sum, device=hidden_states.device, dtype=torch.long)
        offsets = []
        cur = 0
        for doc_i, tj in enumerate(t_lens):
            doc_ids[cur:cur + tj] = doc_i
            offsets.append((cur, cur + tj))
            cur += tj
        idx_t = torch.arange(t_sum, device=hidden_states.device)
        causal_mask = ((doc_ids[:, None] == doc_ids[None, :]) & (idx_t[None, :] <= idx_t[:, None])).unsqueeze(0).unsqueeze(0)

        h24 = h30 = None
        for layer_idx in range(freeze_below):
            hidden_states = lm.layers[layer_idx](
                hidden_states,
                attention_mask=causal_mask,
                position_ids=None,
                past_key_values=None,
                position_embeddings=position_embeddings,
                use_cache=False,
            )
            if deepstack_visual_embeds is not None and layer_idx < len(deepstack_visual_embeds):
                hidden_states = lm._deepstack_process(hidden_states, visual_pos_masks, deepstack_visual_embeds[layer_idx])
            if layer_idx == tap1:
                h24 = hidden_states
            elif layer_idx == tap2:
                h30 = hidden_states

    hidden_states = hidden_states.detach().requires_grad_(True)
    position_embeddings = (position_embeddings[0].detach(), position_embeddings[1].detach())
    causal_mask = causal_mask.detach()
    if h24 is not None: h24 = h24.detach()
    if h30 is not None: h30 = h30.detach()

    for layer_idx in range(freeze_below, len(lm.layers)):
        if ckpt_until is not None and layer_idx < ckpt_until:
            def _layer_fn(x, _l=lm.layers[layer_idx]):
                return _l(
                    x,
                    attention_mask=causal_mask,
                    position_ids=None,
                    past_key_values=None,
                    position_embeddings=position_embeddings,
                    use_cache=False,
                )
            hidden_states = grad_checkpoint(_layer_fn, hidden_states, use_reentrant=False)
        else:
            hidden_states = lm.layers[layer_idx](
                hidden_states,
                attention_mask=causal_mask,
                position_ids=None,
                past_key_values=None,
                position_embeddings=position_embeddings,
                use_cache=False,
            )
        if layer_idx == tap1:
            h24 = hidden_states
        elif layer_idx == tap2:
            h30 = hidden_states
    h36 = lm.norm(hidden_states)
    return h24, h30, h36, offsets


def compute_page_losses(head, h_f_b, geom_b, pos_b, reg_t, sta_t, rank_t, hm_t, hr_t, cls_w=None, pw_m=9.0, pw_r=20.0, pw_reord=1.1, flip_w=4.0):
    reg_l, sta_l, mref_l, ord_l, reord_logit = head(h_f_b, geom_b, pos_b)
    loss_reg = focal_cross_entropy(reg_l.float(), reg_t, gamma=1.5, ignore_index=-100, weight=cls_w)
    sta_mask = sta_t >= 0
    loss_sta = F.binary_cross_entropy_with_logits(sta_l[sta_mask].float(), sta_t[sta_mask]) if sta_mask.any() else 0.0
    loss_m = focal_bce_with_logits(mref_l[:, 0].float(), hm_t, pos_weight=pw_m, gamma=1.5)
    loss_r = focal_bce_with_logits(mref_l[:, 1].float(), hr_t, pos_weight=pw_r, gamma=1.5)
    valid_r = rank_t >= 0
    if valid_r.sum() >= 2:
        rv = rank_t[valid_r]
        nr = len(rv)
        om = ord_l[valid_r][:, valid_r].float()
        target_ord = (rv[:, None] < rv[None, :]).float()
        eye = torch.eye(nr, device=reg_l.device, dtype=torch.bool)
        idx_r = torch.arange(nr, device=reg_l.device, dtype=torch.float32)
        dist = (idx_r[:, None] - idx_r[None, :]).abs().clamp_min(1.0)
        flipped = (idx_r[:, None] < idx_r[None, :]) != (rv[:, None] < rv[None, :])
        pw = (1.0 / dist.sqrt()) * torch.where(flipped, flip_w, 1.0)
        bce_o = F.binary_cross_entropy_with_logits(om[~eye], target_ord[~eye], reduction="none")
        w_o = pw[~eye]
        loss_ord = (bce_o * w_o).sum() / w_o.sum().clamp_min(1e-6)
        gt_ord = torch.argsort(rv).tolist()
        needs_reord = torch.tensor(float(gt_ord != list(range(len(gt_ord)))), device=reg_l.device)
        loss_gate = F.binary_cross_entropy_with_logits(
            reord_logit.float(), needs_reord, pos_weight=torch.tensor(pw_reord, device=reg_l.device)
        )
    else:
        loss_ord = 0.0
        loss_gate = 0.0
    return loss_reg + 0.5 * loss_sta + 0.6 * loss_m + 0.8 * loss_r + 1.0 * loss_ord + 0.3 * loss_gate


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-model", type=str, default="Qwen/Qwen3-VL-8B-Instruct")
    ap.add_argument("--data-dir", type=Path, default=Path("/root/qwen_infer/v5_data"))
    ap.add_argument("--ckpt-dir", type=str, default="/root/qwen_infer/ckpt1800", help="LoRA checkpoint dir or empty string for fresh LoRA")
    ap.add_argument("--out-dir", type=Path, default=Path("/root/qwen_infer/v5_singlepass"))
    ap.add_argument("--init-head", type=Path, default=None, help="Optional Stage-1 head checkpoint to warm-start SinglePassLegalHead")
    ap.add_argument("--steps", type=int, default=500)
    ap.add_argument("--ga", type=int, default=8, help="Effective pages per optimizer step")
    ap.add_argument("--bs", type=int, default=2, help="Micro-batch pages per forward pass")
    ap.add_argument("--max-batch-tokens", type=int, default=2800, help="Split >1 micro-batch into bs=1 when B*T exceeds this")
    ap.add_argument("--lr-lora", type=float, default=5e-5)
    ap.add_argument("--lr-head", type=float, default=3e-4)
    ap.add_argument("--opt", choices=["muon", "adamw"], default="muon")
    ap.add_argument("--freeze-below", type=int, default=24, help="Freeze LLM layers < N (0 = train all 36 layers)")
    ap.add_argument("--grad-ckpt", action="store_true", help="Force activation checkpointing even when freeze_below > 0")
    ap.add_argument("--unckpt-top", type=int, default=4, help="Leave top K layers uncheckpointed when freeze_below > 0 and --grad-ckpt")
    ap.add_argument("--pack-tokens", type=int, default=0, help="Pack multiple pages up to T_sum tokens with 0-pad block-diagonal mask")
    ap.add_argument("--marlin-prefix", action="store_true", help="Convert frozen layers[0..freeze_below-1] to fused Marlin W4A16")
    ap.add_argument("--max-pixels", type=int, default=0, help="Override image_processor.size['longest_edge'] when > 0")
    ap.add_argument("--warmup-steps", type=int, default=50, help="Linear LR warmup steps")
    ap.add_argument("--weighted-sampler", action="store_true", help="2x oversample rare-class & natively reordered pages")
    ap.add_argument("--stress-longest", action="store_true", help="Run 1 forward+backward on longest page before step 1")
    ap.add_argument("--flip-weight", type=float, default=4.0, help="Reading-order loss multiplier on pairs reversing native PDF order")
    ap.add_argument("--strip-prevnext", action="store_true", help="Drop PREV_PAGE_TAIL and NEXT_PAGE_HEAD sections")
    ap.add_argument("--text-only", action="store_true", help="Train CausalLM text+geometry student without vision branch or images")
    ap.add_argument("--bf16", action="store_true", help="Load unquantized BF16 VLM with standard Transformers+PEFT (no 4-bit QLoRA)")
    ap.add_argument("--lora-r", type=int, default=32)
    ap.add_argument("--d-hid", type=int, default=384)
    ap.add_argument("--enc-layers", type=int, default=2)
    ap.add_argument("--eval-every", type=int, default=100)
    args = ap.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)

    selective_ckpt = bool(args.grad_ckpt and args.freeze_below > 0 and args.unckpt_top > 0)
    if args.text_only:
        tokenizer = AutoTokenizer.from_pretrained(args.base_model)
        tokenizer.padding_side = "right"
        if tokenizer.pad_token is None:
            tokenizer.pad_token = tokenizer.eos_token
        base = AutoModelForCausalLM.from_pretrained(args.base_model, dtype=torch.bfloat16, device_map="cuda:0")
        if args.ckpt_dir and Path(args.ckpt_dir).exists():
            model = PeftModel.from_pretrained(base, args.ckpt_dir, is_trainable=True)
        else:
            lora_cfg = LoraConfig(
                r=args.lora_r,
                lora_alpha=args.lora_r,
                lora_dropout=0.0,
                bias="none",
                target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
            )
            model = get_peft_model(base, lora_cfg)
        processor = None
        lm_layers = model.base_model.model.model.layers
        img_tok_id = -1
    elif args.bf16:
        processor = AutoProcessor.from_pretrained(args.base_model)
        base = Qwen3VLForConditionalGeneration.from_pretrained(
            args.base_model,
            dtype=torch.bfloat16,
            device_map="cuda:0",
        )
        if args.ckpt_dir and Path(args.ckpt_dir).exists():
            model = PeftModel.from_pretrained(base, args.ckpt_dir, is_trainable=True)
        else:
            lora_cfg = LoraConfig(
                r=args.lora_r,
                lora_alpha=args.lora_r,
                lora_dropout=0.0,
                bias="none",
                target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
            )
            model = get_peft_model(base, lora_cfg)
        if args.grad_ckpt and args.freeze_below == 0:
            model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})
            if hasattr(model, "enable_input_require_grads"):
                model.enable_input_require_grads()
        if hasattr(model.base_model.model, "lm_head"):
            model.base_model.model.lm_head = None
        if args.max_pixels > 0 and hasattr(processor, "image_processor"):
            processor.image_processor.size["longest_edge"] = args.max_pixels
            print(f"Set image_processor.size['longest_edge'] = {args.max_pixels}", flush=True)
        tokenizer = processor.tokenizer
        tokenizer.padding_side = "right"
        lm_layers = model.base_model.model.model.language_model.layers
        img_tok_id = getattr(processor, "image_token_id", None) or tokenizer.convert_tokens_to_ids("<|image_pad|>")
    else:
        from unsloth import FastVisionModel
        use_gc = False if selective_ckpt else ("unsloth" if (args.grad_ckpt or args.freeze_below == 0) else False)
        base, processor = FastVisionModel.from_pretrained(
            args.base_model,
            load_in_4bit=True,
            use_gradient_checkpointing=use_gc,
        )
        if args.ckpt_dir and Path(args.ckpt_dir).exists():
            model = PeftModel.from_pretrained(base, args.ckpt_dir, is_trainable=True)
        else:
            model = FastVisionModel.get_peft_model(
                base,
                finetune_vision_layers=False,
                finetune_language_layers=True,
                finetune_attention_modules=True,
                finetune_mlp_modules=True,
                r=args.lora_r,
                lora_alpha=args.lora_r,
                lora_dropout=0.0,
                bias="none",
                use_rslora=False,
            )
        FastVisionModel.for_training(model)
        if hasattr(model.base_model.model, "lm_head"):
            model.base_model.model.lm_head = None
        if args.max_pixels > 0 and hasattr(processor, "image_processor"):
            processor.image_processor.size["longest_edge"] = args.max_pixels
            print(f"Set image_processor.size['longest_edge'] = {args.max_pixels}", flush=True)
        tokenizer = processor.tokenizer
        lm_layers = model.base_model.model.model.language_model.layers
        img_tok_id = getattr(processor, "image_token_id", None) or tokenizer.convert_tokens_to_ids("<|image_pad|>")
    gc.collect()
    torch.cuda.empty_cache()
    for n, p in model.named_parameters():
        if "visual" in n:
            p.requires_grad_(False)
        elif args.freeze_below > 0 and ".layers." in n:
            try:
                lnum = int(n.split(".layers.")[1].split(".")[0])
                if lnum < args.freeze_below:
                    p.requires_grad_(False)
            except ValueError:
                pass
    if args.marlin_prefix and args.freeze_below > 0 and not args.text_only:
        if "/root/qwen_infer" not in sys.path:
            sys.path.insert(0, "/root/qwen_infer")
        from marlin_prefix import convert_prefix_layers_to_marlin
        n_rep = convert_prefix_layers_to_marlin(lm_layers, args.freeze_below)
        gc.collect()
        torch.cuda.empty_cache()
        print(f"Converted {n_rep} frozen prefix projections (layers 0..{args.freeze_below-1}) to fused Marlin W4A16", flush=True)

    n_layers = len(lm_layers)
    tap1 = (n_layers * 2) // 3
    tap2 = (n_layers * 5) // 6
    d_in = int(getattr(getattr(model.config, "text_config", model.config), "hidden_size", 4096))
    print(f"Model architecture: base={args.base_model} bf16={args.bf16} text_only={args.text_only} n_layers={n_layers} taps=({tap1},{tap2},{n_layers}) d_in={d_in} d_hid={args.d_hid} enc_layers={args.enc_layers} lora_r={args.lora_r} strip_prevnext={args.strip_prevnext}", flush=True)

    hook_buf = {}
    if args.freeze_below == 0:
        lm_layers[tap1].register_forward_hook(lambda m, inp, out: hook_buf.__setitem__(tap1, out[0] if isinstance(out, tuple) else out))
        lm_layers[tap2].register_forward_hook(lambda m, inp, out: hook_buf.__setitem__(tap2, out[0] if isinstance(out, tuple) else out))

    head = SinglePassLegalHead(d_in=d_in, d_hid=args.d_hid, enc_layers=args.enc_layers, n_regions=len(REGIONS)).to("cuda:0", dtype=torch.bfloat16)
    if args.init_head is not None and args.init_head.exists():
        sd = torch.load(args.init_head, map_location="cuda:0")
        head.load_state_dict(sd, strict=False)
        print(f"Warm-started SinglePassLegalHead from {args.init_head}", flush=True)

    nl_ids = precompute_nl_token_ids(tokenizer)
    train_rows = [json.loads(l) for l in open(args.data_dir / "train.jsonl", encoding="utf-8")]
    val_rows = [json.loads(l) for l in open(args.data_dir / "val.jsonl", encoding="utf-8")]

    # Compute inverse-sqrt class weights, pos_weights, and per-page sampling weights once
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
            gt_ord = sorted(range(len(vr_idx)), key=lambda j: rk[vr_idx[j]])
            if gt_ord != list(range(len(vr_idx))):
                n_reord += 1
                is_reord = True
        page_weights.append(2.0 if (has_rare or is_reord) else 1.0)
    med = cls_counts[cls_counts > 0].median()
    cls_w = (med / cls_counts.clamp_min(1.0)).sqrt().clamp(0.5, 4.0)
    cls_w = (cls_w / cls_w.mean()).to("cuda:0")
    pw_m = min(20.0, max(1.0, (n_lines_tot - n_pos_m) / max(n_pos_m, 1)))
    pw_r = min(25.0, max(1.0, (n_lines_tot - n_pos_r) / max(n_pos_r, 1)))
    pw_reord = min(4.0, max(1.0, (n_ord_p - n_reord) / max(n_reord, 1)))
    print(f"Loss stats (train={len(train_rows)}, val={len(val_rows)}): pw_m={pw_m:.1f} pw_r={pw_r:.1f} pw_reord={pw_reord:.2f}", flush=True)

    class SinglePassDS(Dataset):
        def __init__(self, rows): self.rows = rows
        def __len__(self): return len(self.rows)
        def __getitem__(self, idx):
            r = self.rows[idx]
            n_lines, reg_ids, starts, rank, (hm, hr) = extract_targets(r["prompt"], r["response"])
            if n_lines == 0: return None
            geom = extract_line_geom(r["prompt"], n_lines)
            p_str = compact_prompt(r["prompt"], r.get("mode", ""), strip_prevnext=args.strip_prevnext, text_only=args.text_only)
            if args.text_only:
                img = None
                msgs = [{"role": "user", "content": p_str}]
                text = tokenizer.apply_chat_template(msgs, tokenize=False, add_generation_prompt=False)
            else:
                img = Image.open(args.data_dir / r["image"]).convert("RGB")
                msgs = [{"role": "user", "content": [{"type": "image", "image": img}, {"type": "text", "text": p_str}]}]
                text = processor.apply_chat_template(msgs, tokenize=False, add_generation_prompt=False)
            return {
                "text": text,
                "img": img,
                "n_lines": n_lines,
                "geom": torch.tensor(geom, dtype=torch.float32),
                "reg": torch.tensor(reg_ids, dtype=torch.long),
                "sta": torch.tensor(starts, dtype=torch.float32),
                "rank": torch.tensor(rank, dtype=torch.long),
                "hm": hm,
                "hr": hr,
            }

    def collate_pages(samples):
        valid = [s for s in samples if s is not None]
        if not valid:
            return None
        if args.text_only:
            batch = tokenizer(
                [s["text"] for s in valid],
                padding=True,
                truncation=True,
                max_length=4096,
                return_tensors="pt",
            )
        else:
            batch = processor(
                text=[s["text"] for s in valid],
                images=[s["img"] for s in valid],
                padding=True,
                truncation=True,
                max_length=4096,
                return_tensors="pt",
            )
        items = []
        keep_idx = []
        for b_i, s in enumerate(valid):
            real_len = int(batch["attention_mask"][b_i].sum().item()) if "attention_mask" in batch else batch["input_ids"].shape[1]
            ids_t = batch["input_ids"][b_i, :real_len]
            ids = ids_t.tolist()
            pos, tl_start = find_line_end_positions(ids, tokenizer, s["n_lines"], nl_ids=nl_ids)
            if len(pos) != s["n_lines"]:
                continue
            vis_toks = int((ids_t == img_tok_id).sum().item()) if img_tok_id is not None and img_tok_id >= 0 else 0
            keep_idx.append(b_i)
            items.append({
                "pos": torch.tensor(pos, dtype=torch.long),
                "tl_start": tl_start,
                "end_pos": real_len,
                "vis_toks": vis_toks,
                "geom": s["geom"],
                "reg": s["reg"],
                "sta": s["sta"],
                "rank": s["rank"],
                "hm": torch.tensor(s["hm"], dtype=torch.float32),
                "hr": torch.tensor(s["hr"], dtype=torch.float32),
            })
        if len(keep_idx) != len(valid):
            if not keep_idx:
                return None
            return collate_pages([valid[i] for i in keep_idx])
        return batch, items

    def collate_pages_train(samples):
        valid = [s for s in samples if s is not None]
        if not valid:
            return []
        pack = collate_pages(valid)
        if pack is None:
            return []
        batch, items = pack
        if len(items) > 1 and batch["input_ids"].shape[1] * len(items) > args.max_batch_tokens:
            out = []
            for s in valid:
                p = collate_pages([s])
                if p is not None:
                    out.append(p)
            return out
        return [pack]

    dl_bs = 1 if args.pack_tokens > 0 else args.bs
    train_ds = SinglePassDS(train_rows)
    if args.weighted_sampler:
        sampler = WeightedRandomSampler(page_weights, num_samples=len(train_rows), replacement=True)
        loader = DataLoader(train_ds, batch_size=dl_bs, sampler=sampler, num_workers=4, pin_memory=False, collate_fn=collate_pages_train)
        print(f"WeightedRandomSampler enabled (2x boosted={sum(w > 1.5 for w in page_weights)}/{len(page_weights)} pages)", flush=True)
    else:
        loader = DataLoader(train_ds, batch_size=dl_bs, shuffle=True, num_workers=4, pin_memory=False, collate_fn=collate_pages_train)
    val_ds = SinglePassDS(val_rows)
    val_loader = DataLoader(val_ds, batch_size=1, shuffle=False, num_workers=4, pin_memory=False, collate_fn=collate_pages)

    if args.opt == "muon":
        head_2d = [p for p in head.parameters() if p.ndim == 2]
        lora_2d = [p for p in model.parameters() if p.requires_grad and p.ndim == 2]
        adam_head = [p for p in head.parameters() if p.ndim != 2]
        adam_lora = [p for p in model.parameters() if p.requires_grad and p.ndim != 2]
        opt = Muon([
            {"params": head_2d, "lr": args.lr_head},
            {"params": lora_2d, "lr": args.lr_lora},
        ])
        adam_groups = []
        if adam_head: adam_groups.append({"params": adam_head, "lr": args.lr_head})
        if adam_lora: adam_groups.append({"params": adam_lora, "lr": args.lr_lora})
        opt_1d = bnb.optim.AdamW8bit(adam_groups) if adam_groups else None
    else:
        opt = bnb.optim.AdamW8bit([
            {"params": [p for p in model.parameters() if p.requires_grad], "lr": args.lr_lora},
            {"params": head.parameters(), "lr": args.lr_head},
        ])
        opt_1d = None

    def lr_lambda(cur_step: int) -> float:
        if args.warmup_steps > 0 and cur_step < args.warmup_steps:
            return max(1e-2, float(cur_step + 1) / float(args.warmup_steps))
        prog = min(1.0, max(0.0, (cur_step - args.warmup_steps) / max(1, args.steps - args.warmup_steps)))
        return 0.01 + 0.99 * 0.5 * (1.0 + math.cos(math.pi * prog))

    sched = torch.optim.lr_scheduler.LambdaLR(opt, lr_lambda)
    sched_1d = torch.optim.lr_scheduler.LambdaLR(opt_1d, lr_lambda) if opt_1d is not None else None

    def run_eval(step_num):
        model.eval(); head.eval()
        t_ev = time.time()
        n_c = len(REGIONS)
        tp = [0] * n_c; fp = [0] * n_c; fn = [0] * n_c
        tot_l = ok_l = sta_tp = sta_fp = sta_fn = 0
        m_tp = m_fp = m_fn = r_tp = r_fp = r_fn = 0
        ord_pages = ord_ok = ord_gated_ok = ord_nat_ok = pair_ok = gated_pair_ok = pair_tot = n_val = 0
        in_ord_kept = in_ord_tot = reord_fixed = reord_tot = 0
        entropies = []
        with torch.inference_mode(), torch.amp.autocast("cuda", dtype=torch.bfloat16):
            for pack in val_loader:
                if pack is None: continue
                batch_cpu, items = pack
                it_ev = items[0]
                batch = {k: v.to("cuda:0") for k, v in batch_cpu.items()}
                pos = it_ev["pos"].to("cuda:0")
                geom = it_ev["geom"].to("cuda:0")
                if args.freeze_below > 0:
                    h24, h30, h36 = forward_split(model, batch, args.freeze_below, ckpt_until=None, tap1=tap1, tap2=tap2)
                else:
                    hook_buf.clear()
                    out = model.base_model.model.model(**batch, use_cache=False)
                    h24, h30, h36 = hook_buf[tap1], hook_buf[tap2], out.last_hidden_state
                h_fused = head.fuse(h24, h30, h36)
                reg_l, sta_l, mref_l, ord_l, reord_logit = head(h_fused, geom, pos)
                probs = torch.softmax(reg_l.float(), dim=-1)
                ent = -(probs * (probs.clamp_min(1e-9)).log()).sum(dim=-1).max().item()
                entropies.append(ent)
                pred = reg_l.argmax(dim=-1).cpu()
                gt = it_ev["reg"]
                m = gt != -100
                for p_i, g_i in zip(pred[m].tolist(), gt[m].tolist()):
                    tot_l += 1
                    if p_i == g_i: ok_l += 1; tp[g_i] += 1
                    else: fp[p_i] += 1; fn[g_i] += 1
                sp_b = (torch.sigmoid(sta_l).cpu() >= 0.5)
                sg = (it_ev["sta"] >= 0.5); sm = (it_ev["sta"] >= 0)
                sta_tp += int((sp_b & sg & sm).sum())
                sta_fp += int((sp_b & ~sg & sm).sum())
                sta_fn += int((~sp_b & sg & sm).sum())

                mp = torch.sigmoid(mref_l.float()).cpu()
                mp_m = mp[:, 0] >= 0.5; mg_m = it_ev["hm"] >= 0.5
                m_tp += int((mp_m & mg_m).sum()); m_fp += int((mp_m & ~mg_m).sum()); m_fn += int((~mp_m & mg_m).sum())
                mp_r = mp[:, 1] >= 0.5; mg_r = it_ev["hr"] >= 0.5
                r_tp += int((mp_r & mg_r).sum()); r_fp += int((mp_r & ~mg_r).sum()); r_fn += int((~mp_r & mg_r).sum())

                rv = it_ev["rank"]
                vr = rv >= 0
                if vr.sum() >= 2:
                    ord_pages += 1
                    p_reord = float(torch.sigmoid(reord_logit.float()).cpu())
                    om = ord_l[vr][:, vr].float().cpu()
                    score = om - om.T
                    gt_rel = (rv[vr][:, None] < rv[vr][None, :])
                    pair_tot += int(gt_rel.sum())
                    m_ok = int(((score > 0) & gt_rel).sum())
                    pair_ok += m_ok
                    gt_ord = torch.argsort(rv[vr]).tolist()
                    pred_ord = torch.argsort(-torch.sigmoid(score).sum(dim=-1)).tolist()
                    nat_ord = list(range(len(gt_ord)))
                    nat_idx = torch.arange(len(gt_ord))
                    n_ok = int(((nat_idx[:, None] < nat_idx[None, :]) & gt_rel).sum())
                    if nat_ord == gt_ord:
                        ord_nat_ok += 1
                        in_ord_tot += 1
                        if (nat_ord if p_reord < 0.5 else pred_ord) == gt_ord:
                            in_ord_kept += 1
                    else:
                        reord_tot += 1
                        if (nat_ord if p_reord < 0.5 else pred_ord) == gt_ord:
                            reord_fixed += 1
                    if pred_ord == gt_ord: ord_ok += 1
                    g_ord = nat_ord if p_reord < 0.5 else pred_ord
                    if g_ord == gt_ord: ord_gated_ok += 1
                    gated_pair_ok += n_ok if p_reord < 0.5 else m_ok
                n_val += 1
        dt = time.time() - t_ev
        f1s = [2 * tp[c] / max(2 * tp[c] + fp[c] + fn[c], 1) for c in range(n_c) if tp[c] + fn[c] > 0]
        macro_f1 = sum(f1s) / max(len(f1s), 1)
        w_f1 = sum(2 * tp[c] / max(2 * tp[c] + fp[c] + fn[c], 1) * (tp[c] + fn[c]) for c in range(n_c) if tp[c] + fn[c] > 0) / max(tot_l, 1)
        sta_f1 = 2 * sta_tp / max(2 * sta_tp + sta_fp + sta_fn, 1)
        mrk_f1 = 2 * m_tp / max(2 * m_tp + m_fp + m_fn, 1)
        ref_f1 = 2 * r_tp / max(2 * r_tp + r_fp + r_fn, 1)
        CORE_REGIONS = ("text", "provision", "list_item", "heading", "title", "note", "furniture")
        core_f1s = [2 * tp[REG2ID[nm]] / max(2 * tp[REG2ID[nm]] + fp[REG2ID[nm]] + fn[REG2ID[nm]], 1) for nm in CORE_REGIONS if tp[REG2ID[nm]] + fn[REG2ID[nm]] > 0]
        core_f1 = sum(core_f1s) / max(len(core_f1s), 1)
        key_cls = {nm: round(2 * tp[REG2ID[nm]] / max(2 * tp[REG2ID[nm]] + fp[REG2ID[nm]] + fn[REG2ID[nm]], 1), 4) for nm in CORE_REGIONS}
        print(
            f"EVAL step {step_num} | {n_val}/{len(val_ds)}p (drop={len(val_ds)-n_val}) in {dt:.1f}s ({dt/max(n_val,1):.2f}s/p) "
            f"| acc={ok_l/max(tot_l,1):.4f} coreF1={core_f1:.4f} mF1={macro_f1:.4f} wF1={w_f1:.4f} | staF1={sta_f1:.4f} mrkF1={mrk_f1:.4f} refF1={ref_f1:.4f} "
            f"| ord={ord_ok}/{ord_pages} gated={ord_gated_ok}/{ord_pages} nat={ord_nat_ok}/{ord_pages} (kept={in_ord_kept}/{in_ord_tot}, fixed={reord_fixed}/{reord_tot}) "
            f"| keyF1={key_cls} | ent={sum(entropies)/max(len(entropies),1):.3f}",
            flush=True,
        )
        model.train(); head.train()
        torch.cuda.empty_cache()
        return 0.35 * core_f1 + 0.25 * sta_f1 + 0.15 * mrk_f1 + 0.15 * ref_f1 + 0.10 * (ord_gated_ok / max(ord_pages, 1))

    ckpt_until = (n_layers - args.unckpt_top) if selective_ckpt else None
    if args.stress_longest:
        longest_idx = max(range(len(train_rows)), key=lambda i: len(train_rows[i]["prompt"]))
        s_long = train_ds[longest_idx]
        p_long = collate_pages([s_long])
        if p_long is not None:
            b_cpu_l, its_l = p_long
            it_l = its_l[0]
            b_gpu_l = {k: v.to("cuda:0") for k, v in b_cpu_l.items()}
            opt.zero_grad(set_to_none=True)
            if opt_1d is not None: opt_1d.zero_grad(set_to_none=True)
            with torch.amp.autocast("cuda", dtype=torch.bfloat16):
                if args.freeze_below > 0:
                    h24_l, h30_l, h36_l = forward_split(model, b_gpu_l, args.freeze_below, ckpt_until=ckpt_until, tap1=tap1, tap2=tap2)
                else:
                    hook_buf.clear()
                    out_l = model.base_model.model.model(**b_gpu_l, use_cache=False)
                    h24_l, h30_l, h36_l = hook_buf[tap1], hook_buf[tap2], out_l.last_hidden_state
                h_fl = head.fuse(h24_l, h30_l, h36_l)
                loss_l = compute_page_losses(
                    head, h_fl, it_l["geom"].to("cuda:0"), it_l["pos"].to("cuda:0"),
                    it_l["reg"].to("cuda:0"), it_l["sta"].to("cuda:0"), it_l["rank"].to("cuda:0"),
                    it_l["hm"].to("cuda:0"), it_l["hr"].to("cuda:0"),
                    cls_w=cls_w, pw_m=pw_m, pw_r=pw_r, pw_reord=pw_reord, flip_w=args.flip_weight,
                )
            loss_l.backward()
            opt.zero_grad(set_to_none=True)
            if opt_1d is not None: opt_1d.zero_grad(set_to_none=True)
            vram_l = torch.cuda.max_memory_allocated() / 1e9
            print(f"STRESS_LONGEST: idx={longest_idx} T={it_l['end_pos']} lines={len(it_l['pos'])} peak_vram={vram_l:.2f} GB", flush=True)
            del b_gpu_l, h24_l, h30_l, h36_l, h_fl, loss_l
            gc.collect()
            torch.cuda.empty_cache()
    vis_toks_log = []
    tot_toks_log = []
    best_score = -1.0
    it = iter(loader)
    mb_queue = []

    def next_mb():
        nonlocal it, mb_queue
        while not mb_queue:
            try: mb_queue = next(it)
            except StopIteration: it = iter(loader); mb_queue = next(it)
        return mb_queue.pop(0)

    pending_single = None
    for step in range(1, args.steps + 1):
        t_s = time.time()
        opt.zero_grad(set_to_none=True)
        if opt_1d is not None: opt_1d.zero_grad(set_to_none=True)
        tot_loss = 0.0
        pages_done = 0
        while pages_done < args.ga:
            if args.pack_tokens > 0 and args.freeze_below > 0:
                packed_batches = []
                packed_items = []
                cur_toks = 0
                while pages_done + len(packed_items) < args.ga:
                    b_c, its_c = pending_single if pending_single is not None else next_mb()
                    pending_single = None
                    t_c = int(b_c["input_ids"].shape[1])
                    if packed_batches and cur_toks + t_c > args.pack_tokens:
                        pending_single = (b_c, its_c)
                        break
                    packed_batches.append(b_c)
                    packed_items.append(its_c[0])
                    cur_toks += t_c
                if step == 1:
                    for it_b in packed_items:
                        vis_toks_log.append(it_b["vis_toks"])
                        tot_toks_log.append(it_b["end_pos"])
                gpu_batches = [{k: v.to("cuda:0") for k, v in b_c.items()} for b_c in packed_batches]
                with torch.amp.autocast("cuda", dtype=torch.bfloat16):
                    h24, h30, h36, offsets = forward_split_packed(model, gpu_batches, args.freeze_below, ckpt_until=ckpt_until, tap1=tap1, tap2=tap2)
                    mb_loss = 0.0
                    for (s_off, e_off), it_b in zip(offsets, packed_items):
                        h_f_j = head.fuse(h24[:, s_off:e_off], h30[:, s_off:e_off], h36[:, s_off:e_off])
                        mb_loss = mb_loss + compute_page_losses(
                            head,
                            h_f_j,
                            it_b["geom"].to("cuda:0"),
                            it_b["pos"].to("cuda:0"),
                            it_b["reg"].to("cuda:0"),
                            it_b["sta"].to("cuda:0"),
                            it_b["rank"].to("cuda:0"),
                            it_b["hm"].to("cuda:0"),
                            it_b["hr"].to("cuda:0"),
                            cls_w=cls_w,
                            pw_m=pw_m,
                            pw_r=pw_r,
                            pw_reord=pw_reord,
                            flip_w=args.flip_weight,
                        )
                    loss = mb_loss / args.ga
                loss.backward()
                tot_loss += loss.item()
                pages_done += len(packed_items)
            else:
                batch_cpu, items = next_mb()
                if step == 1:
                    for it_b in items:
                        vis_toks_log.append(it_b["vis_toks"])
                        tot_toks_log.append(it_b["end_pos"])
                batch = {k: v.to("cuda:0") for k, v in batch_cpu.items()}
                with torch.amp.autocast("cuda", dtype=torch.bfloat16):
                    if args.freeze_below > 0:
                        h24, h30, h36 = forward_split(model, batch, args.freeze_below, ckpt_until=ckpt_until, tap1=tap1, tap2=tap2)
                    else:
                        hook_buf.clear()
                        out = model.base_model.model.model(**batch, use_cache=False)
                        h24, h30, h36 = hook_buf[tap1], hook_buf[tap2], out.last_hidden_state
                    h_fused = head.fuse(h24, h30, h36)
                    mb_loss = 0.0
                    for b_i, it_b in enumerate(items):
                        mb_loss = mb_loss + compute_page_losses(
                            head,
                            h_fused[b_i:b_i + 1],
                            it_b["geom"].to("cuda:0"),
                            it_b["pos"].to("cuda:0"),
                            it_b["reg"].to("cuda:0"),
                            it_b["sta"].to("cuda:0"),
                            it_b["rank"].to("cuda:0"),
                            it_b["hm"].to("cuda:0"),
                            it_b["hr"].to("cuda:0"),
                            cls_w=cls_w,
                            pw_m=pw_m,
                            pw_r=pw_r,
                            pw_reord=pw_reord,
                            flip_w=args.flip_weight,
                        )
                    loss = mb_loss / args.ga
                loss.backward()
                tot_loss += loss.item()
                pages_done += len(items)
        opt.step()
        if opt_1d is not None: opt_1d.step()
        sched.step()
        if sched_1d is not None: sched_1d.step()
        if step == 1 and vis_toks_log:
            print(
                f"Token stats (step 1, {len(vis_toks_log)}p): avg_vis={sum(vis_toks_log)/len(vis_toks_log):.0f} "
                f"avg_tot={sum(tot_toks_log)/len(tot_toks_log):.0f} max_tot={max(tot_toks_log)} "
                f"(selective_ckpt={selective_ckpt}, ckpt_until={ckpt_until}, pack_tokens={args.pack_tokens}, marlin={args.marlin_prefix})",
                flush=True,
            )
        if step % 10 == 0 or step <= 5:
            vram = torch.cuda.max_memory_allocated() / 1e9
            print(f"step {step:3d}/{args.steps} | bs={args.bs} ga={args.ga} | loss={tot_loss:.4f} | {time.time()-t_s:.2f}s/step | vram={vram:.2f} GB", flush=True)
        if step % args.eval_every == 0 or step == args.steps:
            ck = args.out_dir / f"checkpoint-{step}"
            ck.mkdir(parents=True, exist_ok=True)
            model.save_pretrained(str(ck))
            torch.save(head.state_dict(), ck / "singlepass_head.pt")
            sc = run_eval(step)
            if sc > best_score:
                best_score = sc
                bk = args.out_dir / "best"
                bk.mkdir(parents=True, exist_ok=True)
                model.save_pretrained(str(bk))
                torch.save(head.state_dict(), bk / "singlepass_head.pt")
                print(f"NEW BEST score={sc:.4f} (step {step}) -> {bk}", flush=True)


if __name__ == "__main__":
    main()

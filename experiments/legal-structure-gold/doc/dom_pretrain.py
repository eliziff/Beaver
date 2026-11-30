"""Pretrain Construct (`headings` and `bodies`) on cached statutory XML/HTML DOM trees."""
from __future__ import annotations

import argparse
import json
import math
import os
import pathlib
import random
import sys
import time

import torch
import torch.nn as nn

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import docparse  # noqa: E402


def load_dom_shards(dom_dir: pathlib.Path, split: str, max_trees: int = 0) -> dict[str, list[dict]]:
    manifest = json.loads((dom_dir / "manifest.json").read_text(encoding="utf-8"))
    by_kind: dict[str, list[dict]] = {"heading": [], "body": []}
    for entry in manifest["shards"][split]:
        trees = torch.load(dom_dir / entry["file"], weights_only=False)
        for t in trees:
            by_kind[t["kind"]].append(t)
            if max_trees > 0 and len(by_kind["heading"]) + len(by_kind["body"]) >= max_trees:
                return by_kind
    return by_kind


def augment_tree(tree: dict, rng: random.Random, train: bool) -> tuple[torch.Tensor, ...]:
    """Return `(anchors, family, value, prefix, section, x0, size, looks, pages, roles)` with optional DOM randomization."""
    anchors = tree["anchors"].clone()
    family = tree["family"]
    value = tree["value"]
    prefix = tree["prefix"]
    section = tree["section"]
    x0 = tree["x0"].clone()
    size = tree["size"].clone()
    looks = tree["looks"].clone()
    pages = tree["pages"]
    roles = tree["roles"]
    if train:
        # 65% of headings/documents lack outline bookmarks; simulate partial/missing anchors.
        if rng.random() < 0.65:
            anchors.zero_()
        # Per-document style permutation + occasional merged look across adjacent levels.
        uniq = torch.unique(looks).tolist()
        perm = {old: rng.randrange(1, 500_000) for old in uniq}
        if len(uniq) >= 2 and rng.random() < 0.15:
            a, b = rng.sample(uniq, 2)
            perm[b] = perm[a]
        looks = torch.tensor([perm[int(v)] for v in looks.tolist()], dtype=torch.int64)
        # Jitter x0 and size per document so model never memorizes exact synthetic constants.
        x0 = (x0 + (rng.random() - 0.5) * 0.04).clamp(0.02, 0.85)
        if rng.random() < 0.25:
            # Centered / flat indentation scenario
            x0 = torch.full_like(x0, 0.15 + rng.random() * 0.25)
        size = (size * (0.9 + 0.2 * rng.random())).clamp(0.5, 2.5)
    return anchors, family, value, prefix, section, x0, size, looks, pages, roles


def make_batch(trees: list[dict], order_d: int, opener_d: int, rng: random.Random, train: bool, device: torch.device):
    k = len(trees)
    max_n = max(t["n"] for t in trees)
    templates = torch.zeros(k, max_n, dtype=torch.int64, device=device)
    anchors = torch.zeros(k, max_n, dtype=torch.int64, device=device)
    family = torch.zeros(k, max_n, dtype=torch.int64, device=device)
    value = torch.full((k, max_n), -1, dtype=torch.int64, device=device)
    prefix = torch.zeros(k, max_n, dtype=torch.int64, device=device)
    section = torch.zeros(k, max_n, dtype=torch.int64, device=device)
    x0 = torch.zeros(k, max_n, dtype=torch.float32, device=device)
    size = torch.ones(k, max_n, dtype=torch.float32, device=device)
    looks = torch.zeros(k, max_n, dtype=torch.int64, device=device)
    pages = torch.zeros(k, max_n, dtype=torch.int64, device=device)
    roles = torch.zeros(k, max_n, dtype=torch.int64, device=device)
    parent = torch.full((k, max_n), -100, dtype=torch.int64, device=device)
    sibling = torch.full((k, max_n), -100, dtype=torch.int64, device=device)
    sibling_from = torch.full((k, max_n), -100, dtype=torch.int64, device=device)
    gap = torch.full((k, max_n), -100, dtype=torch.int64, device=device)
    valid = torch.zeros(k, max_n, dtype=torch.bool, device=device)

    for r, t in enumerate(trees):
        n = t["n"]
        a, fam, val, pref, sec, tx0, tsiz, lk, pg, rl = augment_tree(t, rng, train)
        anchors[r, :n] = a.to(device)
        family[r, :n] = fam.to(device)
        value[r, :n] = val.to(device)
        prefix[r, :n] = pref.to(device)
        section[r, :n] = sec.to(device)
        x0[r, :n] = tx0.to(device)
        size[r, :n] = tsiz.to(device)
        looks[r, :n] = lk.to(device)
        pages[r, :n] = pg.to(device)
        roles[r, :n] = rl.to(device)
        parent[r, :n] = t["parent"].to(device)
        sibling[r, :n] = t["sibling"].to(device)
        sibling_from[r, :n] = t["sibling_from"].to(device)
        gap[r, :n] = t["gap"].to(device)
        valid[r, :n] = True

    states = torch.zeros(k, max_n, order_d, dtype=torch.float32, device=device)
    heading_states = torch.zeros(k, max_n, order_d, dtype=torch.float32, device=device)
    opener_states = torch.zeros(k, max_n, opener_d, dtype=torch.float32, device=device)
    return (states, heading_states, templates, anchors, family, value, prefix, section, x0, size, looks, pages, roles,
            valid, opener_states, parent, sibling, sibling_from, gap)


def iter_batches(trees: list[dict], batch_nodes: int, rng: random.Random, shuffle: bool):
    items = list(trees)
    if shuffle:
        rng.shuffle(items)
        items.sort(key=lambda t: t["n"] + rng.randint(-16, 16))
    else:
        items.sort(key=lambda t: t["n"])
    cur, total = [], 0
    for t in items:
        n = t["n"]
        if cur and (total + n > batch_nodes or len(cur) >= 32):
            yield cur
            cur, total = [], 0
        cur.append(t)
        total += n
    if cur:
        yield cur


@torch.no_grad()
def evaluate(headings_mod, bodies_mod, dev_by_kind: dict[str, list[dict]], order_d: int, opener_d: int, batch_nodes: int, device: torch.device, amp_dtype=None):
    headings_mod.eval()
    bodies_mod.eval()
    stats = {}
    for kind, mod in (("heading", headings_mod), ("body", bodies_mod)):
        p_ok = p_tot = s_ok = s_tot = 0
        loss_sum = 0.0
        batches = 0
        rng = random.Random(1234)
        for batch in iter_batches(dev_by_kind[kind], batch_nodes, rng, shuffle=False):
            (st, hd, tpl, anc, fam, val, pref, sec, tx0, tsiz, lk, pg, rl, valid, op, par, sib, sib_f, gap) = make_batch(
                batch, order_d, opener_d, rng, False, device
            )
            with torch.amp.autocast("cuda", dtype=amp_dtype, enabled=amp_dtype is not None and device.type == "cuda"):
                p_logits, s_logits, g_logits, d_logits = mod(
                    st, hd, tpl, anc, fam, val, pref, sec, tx0, tsiz, lk, pg, rl, valid=valid, opener_states=op
                )
                upper = torch.triu(torch.ones(valid.shape[1], valid.shape[1], dtype=torch.bool, device=device), diagonal=1)[None]
                losses = docparse.tree_loss(kind, p_logits, s_logits, g_logits, par, sib, sib_f, gap, upper, depth=d_logits)
            loss_sum += float(sum(losses.values()).item()) / len(batch)
            batches += 1
            p_pred = p_logits.masked_fill(upper, -1e9).argmax(-1)
            s_pred = s_logits.masked_fill(upper, -1e9).argmax(-1)
            p_m = par != -100
            s_m = sib != -100
            p_ok += int(((p_pred == par) & p_m).sum().item())
            p_tot += int(p_m.sum().item())
            s_ok += int(((s_pred == sib) & s_m).sum().item())
            s_tot += int(s_m.sum().item())
        stats[f"{kind}_p_acc"] = p_ok / max(p_tot, 1)
        stats[f"{kind}_s_acc"] = s_ok / max(s_tot, 1)
        stats[f"{kind}_loss"] = loss_sum / max(batches, 1)
    return stats


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dom-dir", default=r"benchmarks\local-data\dom-trees")
    ap.add_argument("--out", default=r".tmp\dom_construct.pt")
    ap.add_argument("--init", default=None, help="Optional checkpoint whose state_dict to warm-start")
    ap.add_argument("--width", type=int, default=192)
    ap.add_argument("--order-width", type=int, default=128)
    ap.add_argument("--tree-width", type=int, default=128)
    ap.add_argument("--tree-layers", type=int, default=3)
    ap.add_argument("--ffn-mult", type=int, default=4)
    ap.add_argument("--epochs", type=int, default=6)
    ap.add_argument("--batch-nodes", type=int, default=4096)
    ap.add_argument("--lr", type=float, default=1.2e-3)
    ap.add_argument("--bf16", action="store_true", help="Use bfloat16 autocast on CUDA")
    ap.add_argument("--max-trees", type=int, default=0)
    ap.add_argument("--seed", type=int, default=42)
    args = ap.parse_args()

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    amp_dtype = torch.bfloat16 if (args.bf16 and device.type == "cuda") else None
    dom_dir = pathlib.Path(args.dom_dir)
    train_by_kind = load_dom_shards(dom_dir, "train", max_trees=args.max_trees)
    dev_by_kind = load_dom_shards(dom_dir, "dev", max_trees=max(0, args.max_trees // 10) if args.max_trees else 0)
    print(
        f"device={device} train headings={len(train_by_kind['heading'])} bodies={len(train_by_kind['body'])} "
        f"dev headings={len(dev_by_kind['heading'])} bodies={len(dev_by_kind['body'])}",
        flush=True,
    )

    headings = docparse.Construct(args.order_width, tree_d=args.tree_width, layers=args.tree_layers, ffn_mult=args.ffn_mult, opener_d=args.width).to(device)
    bodies = docparse.Construct(args.order_width, tree_d=args.tree_width, layers=args.tree_layers, ffn_mult=args.ffn_mult, opener_d=args.width).to(device)
    if args.init:
        ckpt = torch.load(args.init, map_location="cpu", weights_only=False)["model"]
        headings.load_state_dict({k[len("headings."):]: v for k, v in ckpt.items() if k.startswith("headings.")}, strict=False)
        bodies.load_state_dict({k[len("bodies."):]: v for k, v in ckpt.items() if k.startswith("bodies.")}, strict=False)

    opt = torch.optim.AdamW(list(headings.parameters()) + list(bodies.parameters()), lr=args.lr, weight_decay=0.01)
    rng = random.Random(args.seed)
    best_score = -1.0
    out_path = pathlib.Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    for ep in range(1, args.epochs + 1):
        t0 = time.time()
        headings.train()
        bodies.train()
        schedule = [("heading", b) for b in iter_batches(train_by_kind["heading"], args.batch_nodes, rng, True)]
        schedule += [("body", b) for b in iter_batches(train_by_kind["body"], args.batch_nodes, rng, True)]
        rng.shuffle(schedule)
        tr_loss = 0.0
        for kind, batch in schedule:
            mod = headings if kind == "heading" else bodies
            (st, hd, tpl, anc, fam, val, pref, sec, tx0, tsiz, lk, pg, rl, valid, op, par, sib, sib_f, gap) = make_batch(
                batch, args.order_width, args.width, rng, True, device
            )
            opt.zero_grad(set_to_none=True)
            with torch.amp.autocast("cuda", dtype=amp_dtype, enabled=amp_dtype is not None):
                p_logits, s_logits, g_logits, d_logits = mod(
                    st, hd, tpl, anc, fam, val, pref, sec, tx0, tsiz, lk, pg, rl, valid=valid, opener_states=op
                )
                upper = torch.triu(torch.ones(valid.shape[1], valid.shape[1], dtype=torch.bool, device=device), diagonal=1)[None]
                losses = docparse.tree_loss(kind, p_logits, s_logits, g_logits, par, sib, sib_f, gap, upper, depth=d_logits)
                loss = sum(losses.values()) / len(batch)
            loss.backward()
            nn.utils.clip_grad_norm_(mod.parameters(), 1.0)
            opt.step()
            tr_loss += float(loss.item())

        dev_stats = evaluate(headings, bodies, dev_by_kind, args.order_width, args.width, args.batch_nodes, device, amp_dtype=amp_dtype)
        score = 0.5 * (dev_stats["heading_p_acc"] + dev_stats["body_p_acc"])
        print(
            f"ep {ep}/{args.epochs} ({time.time()-t0:.1f}s) tr_loss={tr_loss/max(len(schedule),1):.4f} "
            + " ".join(f"{k}={v:.4f}" for k, v in sorted(dev_stats.items())),
            flush=True,
        )
        if score >= best_score:
            best_score = score
            state = {f"headings.{k}": v.detach().cpu() for k, v in headings.state_dict().items()}
            state.update({f"bodies.{k}": v.detach().cpu() for k, v in bodies.state_dict().items()})
            torch.save(
                {
                    "model": state,
                    "width": args.width,
                    "order_d": args.order_width,
                    "tree_d": args.tree_width,
                    "tree_layers": args.tree_layers,
                    "ffn_mult": args.ffn_mult,
                },
                out_path,
            )


if __name__ == "__main__":
    main()

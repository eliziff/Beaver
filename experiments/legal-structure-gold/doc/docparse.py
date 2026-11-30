"""Detect-Order-Construct (Wang, Hu, Zhong, Sun, Huo: "Detect-Order-Construct: A Tree Construction based Approach for
Hierarchical Document Structure Analysis", Pattern Recognition 2024, arXiv 2401.11874), trained on our gold.

As the paper builds it:
- Detect, page by page: each text line's embedding fuses its text (a frozen pretrained sentence encoder), its 2D position
  (x1/W, y1/H, x2/W, y2/H, w/W, h/H through a two-layer MLP) and its look; a transformer encoder over the page's lines
  (no positional encoding); each line scores every line of its page as its successor in its text region, f_ij =
  q(F_i).k(F_j) + MLP(r_ij), r_ij the 18 spatial compatibility measures of the two boxes and their union, trained as a
  softmax over the page's lines (a region's last line its own successor); a second head the same for predecessors;
  lines grouped into regions by union-find over the links both heads agree on; each line's logical role, a region's
  role its lines' plurality.
- Order, over the document: each region its lines' attention-pooled features and its role's embedding; a 3-layer
  transformer over all the document's regions; each region scores every region as its successor in reading order, the
  same head form; a bilinear classifier types a pair's link.
- Construct: the section headings in reading order through a transformer with rotary position embedding; each heading
  scores every earlier heading as its parent and as its left sibling (a heading without one pointing to itself), the
  tree built by the paper's Algorithm 1 (each heading the right-most child of the node on the tree's right-most path
  whose parent score times its child's sibling score is greatest).

Where this differs from the paper, and why:
- Text: Model2Vec's static distillation of a multilingual sentence encoder (the packs' text model, `structure-gold training --text`) in place of BERT-base, so a
  laptop's CPU can read a document (BERT-base can be passed for the GPU tiers: any model2vec name or path).
- No image features: the paper's RoIAlign visual embedding is left out; the parser's own line features (type size and
  weight, indent, markers, reference marks, OCR confidence) stand in for what the image tells, as one more embedding.
- Sizes: our gold is about 4,000 documents, the paper trains on 1,000 to 80,000 pages with 768-wide layers; ours are
  256 wide (`--width`), heads as the paper's.
- Link agreement: the paper "combines" the successor and predecessor heads without saying how; a link is kept where
  both heads choose it, or where the successor head is sure of it (probability over a half).
- Our legal structure, the same kinds of heads over the same states, none changing the paper's:
  - the body's own tree, Construct over the body's regions (paragraphs, provisions, list items, quotations): their
    parents and left siblings, so provision nesting and the paragraph numbering's sequence (each numbered unit's left
    sibling its predecessor in the sequence);
  - two more region links, each a softmax over the document's regions (or none): a region a unit goes on in (a
    paragraph past a page or a quotation), and a note's region the region holding its reference mark;
  - two line flags: a unit opening on its printed marker, a line opening a constituent document.
- The Order stage's attention is local (block-local, as Longformer's and BigBird's): the regions in the parser's order
  cut into blocks of `BLOCK`, each block attending to itself and the blocks either side, so a document's cost grows
  with its regions, not their square (a statute of 13,745 regions read in 455 s with full attention).
- Reading order: the Order stage's successor head learns the gold's order of the regions (each line's rank in the
  gold, carried onto the parser's lines), which may differ from the parser's (two columns, a form's labels and
  values); its transformer reads the regions with rotary positions over the parser's order.
- The region heads' pair term: the paper's f_ij = q.k + MLP(r_ij) at the region level too, r_ij the two regions'
  spatial measures and what places them: their pages' distance, their distance in the parser's order, whether their
  roles agree, and whether a note's number is a mark the other region sets. Each region's softmax runs over the
  regions within a page of it (itself among them), not the document's: the region a unit goes on in and a note's
  mark lie there (1,281 of 1,292 continuations and 1,196 of 1,203 notes on development), and a document of thousands
  of regions holds no region-by-region matrix.
- The trees: each node's gap under its parent (1 to 4 levels: the print may skip one) a head of its own; their layers'
  dropout 0.2; each parent and sibling score biased by whether the two nodes share a template and by the difference of
  the levels the document's outline names them at.
- The document's stylesheet (Gemini's template inference: the parser's templates, each one's measured relations to the
  others, `stylesheet`): each template a node of its row and its lines' pooled states, read across the document by a
  transformer, each line's state given its template's (Detect reads a page, the templates the document); and each
  line's outline anchor (the level the contents list or the bookmarks name it at) an input of its own.

Inputs: the packs `structure-gold training` writes from the gold store (the parser's arrays and the gold's targets, laid
end to end a step at a time, the statistics and the epochs' plan in their manifest): Python reads them as written.

python docparse.py fit PACKS OUT_DIR [--width D] [--init CHECKPOINT [--reset]] [--schedule wsd|linear]
    [--ema DECAY] [--no-compile] [--log-steps] [--profile STEPS] [--sync-debug]
    fits on the packs `structure-gold training STORE DUMP PACKS` wrote (their manifest names the stages fitted, the
    heads, the statistics and the epochs' plan), reports each head on development's; where fewer stages than all are
    fitted, --init's others are held fixed, their outputs read once and kept.
python docparse.py export CHECKPOINT TEXT OUT_DIR [--vocab-size N] [--packs PACKS]:
    exports the single-file pure-Rust runtime bundle (`OUT_DIR/doc.safetensors`)."""
import argparse, copy, gc, json, math, os, sys, threading, time
# The allocator grows its segments in place (no fragmenting into blocks no step can use).
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
# Compiled kernels and graphs kept between fits (Inductor's graph and autograd caches): a fit compiles only what changed.
os.environ.setdefault("TORCHINDUCTOR_CACHE_DIR", os.path.join(os.path.expanduser("~"), ".cache", "docparse-inductor"))
os.environ.setdefault("TORCHINDUCTOR_FX_GRAPH_CACHE", "1")
os.environ.setdefault("TORCHINDUCTOR_AUTOGRAD_CACHE", "1")
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
import torch.utils.checkpoint

CLASSES = 34
ANCHORS = 10  # an outline anchor's level, 0 for none
T0 = 27  # what t0 decided of a line (`lines::T0`): its role, one of 14, twelve flags and its heading's level
LINE_BLOCK = 32  # Detect's document-stream local attention block
BLOCK = 64  # the Order stage's attention block
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
# What runs in float32 (the losses, the pair measures, the trees' biases) on the tensor cores too (TF32).
torch.backends.cuda.matmul.allow_tf32 = torch.backends.cudnn.allow_tf32 = True
torch.set_float32_matmul_precision("high")
REGIONS = ["none", "text", "list_item", "heading", "quote", "note", "table", "contents", "caption", "headnote", "marginal_note",
           "furniture", "page_label", "line_label", "title", "note_quote", "provision"]
HEADING = 3
GAPS = 4
PAIR = 25  # a region pair's measures: 18 spatial, 3 for the pages' distance, the order's distance and side, roles, a note's mark
UNMARKED_BODY = 101
UNMARKED = (1, 2, 4)  # text, a list item, a quotation
TEXT_PULL = 0.25  # a free line's lean to text (`role_loss`)
OFFSETS = tuple(int(v) for v in np.cumsum([0, 2 * ANCHORS - 1, 12, 48, 9, 16]))  # each pair table's first row (`Construct.table`)
STAGES = ("detect", "templates", "order", "headings", "bodies")
DOC_KINDS = ("none", "judgment", "order", "affidavit", "pleading", "submission", "notice", "contract", "correspondence", "transcript", "legislation", "form", "report", "article", "other")
TABLE_COLS = 16
LINES = {"role", "marked", "start", "successor", "predecessor", "table_col", "speaker"}  # the line heads
PAIRS = {"goes_on": "goes_on", "note_of": "note_of", "order": "successor"}  # each region head's pair head in Order
HEADS = {**{h: {"detect", "templates"} for h in LINES}, **{h: {"detect", "templates", "order"} for h in PAIRS},
         "doc_kind": {"detect", "templates", "order"},
         "heading": {"detect", "templates", "order", "headings"}, "body": {"detect", "templates", "order", "bodies"}}  # the stages each head reads

# ----------------------------------------------------------------------------------------------- the gold, read
# ----------------------------------------------------------------------------------------------- the model
def spatial(boxes_i, boxes_j):
    """The paper's spatial compatibility measures of each pair (i, j): Δ(b_i, b_j), Δ(b_i, b_ij), Δ(b_j, b_ij), b_ij the
    union box; Δ(a, b) the centres' offsets each way scaled by the boxes' sizes and the log ratios of width and height."""
    return measures(*torch.broadcast_tensors(boxes_i[..., :, None, :], boxes_j[..., None, :, :]))


def measures(a, b):
    """The spatial measures of the boxes `a` against the boxes `b`, aligned."""
    def delta(a, b):
        wa, ha = (a[..., 2] - a[..., 0]).clamp(min=1e-3), (a[..., 3] - a[..., 1]).clamp(min=1e-3)
        wb, hb = (b[..., 2] - b[..., 0]).clamp(min=1e-3), (b[..., 3] - b[..., 1]).clamp(min=1e-3)
        xa, ya = (a[..., 0] + a[..., 2]) / 2, (a[..., 1] + a[..., 3]) / 2
        xb, yb = (b[..., 0] + b[..., 2]) / 2, (b[..., 1] + b[..., 3]) / 2
        return torch.stack([(xa - xb) / wa, (ya - yb) / ha, torch.log(wa / wb), torch.log(ha / hb), (xb - xa) / wb, (yb - ya) / hb], dim=-1)
    union = torch.stack([torch.minimum(a[..., 0], b[..., 0]), torch.minimum(a[..., 1], b[..., 1]), torch.maximum(a[..., 2], b[..., 2]), torch.maximum(a[..., 3], b[..., 3])], dim=-1)
    return torch.cat([delta(a, b), delta(a, union), delta(b, union)], dim=-1).clamp(-20, 20)


class RelationHead(nn.Module):
    """The paper's relation head: f_ij = q(F_i).k(F_j) (+ MLP(r_ij) where boxes are given)."""

    def __init__(self, d, spatial_term=True, link_dim=None):
        super().__init__()
        self.link_dim = link_dim or d
        self.q, self.k = nn.Linear(d, self.link_dim), nn.Linear(d, self.link_dim)
        # The spatial MLP 64 wide (the paper leaves its width open): 18 measures in, one score out; a line pair beyond the
        # window (`LINE_WINDOW`) takes `far` in its place.
        self.r = nn.Sequential(nn.Linear(18, 64), nn.ReLU(), nn.Linear(64, 1)) if spatial_term else None
        self.far = nn.Parameter(torch.zeros(())) if spatial_term else None

    def forward(self, x):
        """Every node against every node, on their features (a tree's, or each of a batch of trees')."""
        return self.q(x) @ self.k(x).transpose(-1, -2) / self.link_dim ** 0.5


def pair_dot(q, k, i, j):
    """Each listed pair's q[i] · k[j]. Compiled (`compiled`), the rows' gather, product and sum are one kernel and the
    backward one scattered sum: the pairs' rows are never held, and the step's graph does not break on it (as the
    chunked autograd function did)."""
    return (q[i].float() * k[j].float()).sum(-1)


class PairHead(nn.Module):
    """The paper's relation head over regions with a pair term: f_ij = q(F_i).k(F_j) + MLP(r_ij), r_ij (`PAIR`) given
    for the pairs listed (`pairs`, the regions within a page of each other); elsewhere the pair scores on its features
    alone. The pair term is read for a pair within `ORDER_WINDOW` regions of each other in reading order, or whose note's
    number is a mark the other sets; a pair beyond takes `far` in its place, so its cost grows with the regions, not with
    how densely they stand."""

    def __init__(self, d, link_dim=None):
        super().__init__()
        self.link_dim = link_dim or d
        self.q, self.k = nn.Linear(d, self.link_dim), nn.Linear(d, self.link_dim)
        self.r = nn.Sequential(nn.Linear(PAIR, 64), nn.ReLU(), nn.Linear(64, 1))
        self.far = nn.Parameter(torch.zeros(()))

    def forward(self, x, pairs):
        """Each listed pair's score (P,), its two regions' query and key read off at the pair (no region-by-region
        matrix), as the engine reads them."""
        i, j, _ = pairs
        q, k, r = self.parts(x, pairs)
        return pair_dot(q, k, i, j) + r.float()

    def parts(self, x, pairs):
        """The same scores' parts as the engine computes them, a pair at a time with no matrix: the regions' scaled
        queries and keys, and each pair's term (`far` beyond the window, the engine passing only the pairs within)."""
        i, j, r = pairs
        near = ((j.long() - i.long()).abs() <= ORDER_WINDOW[0]) | (r[:, -1] > 0.5)
        if self.training and torch.is_grad_enabled() and r.shape[0] > 100_000:
            term = torch.utils.checkpoint.checkpoint(lambda t: self.r(t).squeeze(-1), r, use_reentrant=False)
        else:
            term = self.r(r).squeeze(-1)
        return self.q(x) / self.link_dim ** 0.5, self.k(x), torch.where(near, term, self.far.to(term.dtype))


def row_loss(logits, i, target, w):
    """Cross-entropy of each region's softmax over its pairs (`i` each pair's region, `target` each region's gold pair,
    negative where none is given or the gold lies outside the region's pairs), each region weighed by `w`."""
    logits, m, i = logits.float(), target.shape[0], i.long()  # the pairs' rows held in 32 bits, scattered in 64
    top = torch.full((m,), -1e9, device=logits.device).scatter_reduce(0, i, logits, reduce="amax")
    total = torch.zeros(m, device=logits.device).scatter_add(0, i, torch.exp(logits - top[i]))
    norm = torch.log(total.clamp(min=1e-30)) + top
    return ((norm - logits[target.clamp(min=0)]) * w).sum()


def row_choice(logits, i, j, m):
    """Each region's likeliest pair's other region, the first in the pairs' order on a tie (itself where it has no pairs)."""
    logits, far, i = logits.float(), torch.iinfo(torch.int64).max, i.long()
    top = torch.full((m,), -float("inf"), device=logits.device).scatter_reduce(0, i, logits, reduce="amax")
    chosen = torch.full((m,), far, device=logits.device).scatter_reduce(0, i, torch.where(logits == top[i], j.long(), far), reduce="amin")
    return torch.where(chosen == far, torch.arange(m, device=logits.device), chosen)


def pair_measures(p, roles=None):
    """A pack's region pairs' measures (`region_pairs`), made in the step (fused there) rather than held in the pack."""
    return region_pairs(p.region_boxes, p.region_pages, p.region_role if roles is None else roles, p.pair_i, p.pair_j, p.pair_match)


def region_pairs(boxes, pages, roles, i, j, match):
    """The pair measures r_ij of the regions `i` against the regions `j` (`PAIR` each): their boxes' spatial measures,
    the pages' distance (-1, 0, 1), the distance in the parser's order (log) and its side, whether the roles agree,
    and whether a note's number is a mark the other sets."""
    gap = (pages[j] - pages[i]).clamp(-1, 1)
    order = (j - i).float()
    return torch.cat([measures(boxes[i], boxes[j]), F.one_hot(gap + 1, 3).float(), torch.log1p(order.abs())[:, None] / 5,
                      order.sign()[:, None], (roles[i] == roles[j]).float()[:, None], match.float()[:, None]], dim=-1)


def take(x, at):
    """x's rows at `at` (any shape of indexes), as x[at]: through index_select, whose backward is one scattered sum
    (index_add) where fancy indexing's is an accumulating index_put, which sorts the indexes first (a seventh of a step's
    device time on the page batches', trees' and stylesheet's gathers)."""
    return x.index_select(0, at.reshape(-1)).view(*at.shape, *x.shape[1:])

class Tensors:
    """An object whose tensors (and its parts') `moved` carries together."""


DTYPES = {"F32": torch.float32, "BF16": torch.bfloat16, "I64": torch.int64, "I32": torch.int32, "I8": torch.int8, "U8": torch.uint8, "BOOL": torch.bool}


def mapped(path):
    """A pack's file as the Rust packs write it (`structure-gold training`; safetensors, each array at a multiple of its
    width) mapped, each array a view of the mapping at its place: a dotted name a part (`lines.batches.0.rows`), a part
    numbered from 0 a list."""
    with open(path, "rb") as f:
        size = int.from_bytes(f.read(8), "little")
        header = json.loads(f.read(size))
    buffer = torch.from_file(path, shared=False, size=os.path.getsize(path), dtype=torch.uint8)
    root = {}
    for name, entry in header.items():
        if name == "__metadata__":
            continue
        a, z = entry["data_offsets"]
        *parts, last = name.split(".")
        node = root
        for part in parts:
            node = node.setdefault(part, {})
        node[last] = buffer[8 + size + a:8 + size + z].view(DTYPES[entry["dtype"]]).view(entry["shape"])

    def nested(node):
        if not isinstance(node, dict):
            return node
        if all(key.isdigit() for key in node):
            return [nested(node.get(str(i))) for i in range(max(map(int, node)) + 1)]
        value = object.__new__(Tensors)
        value.__dict__.update({key: nested(v) for key, v in node.items()})
        return value
    return nested(root)


def load_packs(folder, entries):
    """The manifest's packs (`entries`) mapped from `folder`, each with what the manifest says of it. A tree's pair codes
    are made in its step (`tree_codes`, the Construct graph's own): an n-node tree's n² codes are cheaper made than
    stored and read."""
    packs = []
    for entry in entries:
        p = mapped(os.path.join(folder, entry["file"]))
        p.k, p.shas, p.has, p.size, p.kind, p.doc_lines = entry["k"], entry["shas"], set(entry["has"]), entry["size"], entry["kind"], entry["doc_lines"]
        p.resident, p.states, p.regions, p.openers, p.page_block_mask, p.order_block_mask, p.template_block_mask = False, None, None, None, None, None, None
        for name in ("heading", "body"):
            setattr(p, name, getattr(p, name, None))
        # Each line's document, its 0-based position within its document, and each token's line.
        p.line_doc = torch.repeat_interleave(torch.arange(p.docs.shape[0] - 1), (p.docs[1:] - p.docs[:-1]).long()).int()
        p.line_pos = torch.arange(p.line_doc.shape[0], dtype=torch.int32) - p.docs[p.line_doc.long()]
        p.token_lines = torch.repeat_interleave(torch.arange(p.token_counts.shape[0]), p.token_counts.long()).int()
        for name in ("heading", "body"):
            for t in getattr(p, name) or ():
                t.codes = None
        packs.append(p)
    return packs


class Muon(torch.optim.Optimizer):
    """Muon (Jordan et al. 2024): each matrix's momentum (Nesterov) orthogonalized by five quintic Newton-Schulz steps and
    applied at AdamW's scale (0.2 √max(rows, cols), Liu et al. 2025's matching), weight decay decoupled. The matrices of
    one shape are stacked and orthogonalized together (batched products): a step's few dozen launches, not hundreds."""

    def __init__(self, params, lr, weight_decay=1e-2, momentum=0.95):
        super().__init__(list(params), {"lr": lr, "weight_decay": weight_decay, "momentum": momentum})
        shapes = {}
        for p in self.param_groups[0]["params"]:
            shapes.setdefault(tuple(p.shape), []).append(p)
        self.groups = list(shapes.values())
        # Each matrix's momentum its own (a frozen stage's matrices, no gradient, left as they are).
        self.momenta = {id(p): torch.zeros(p.shape, device=p.device, dtype=torch.float32) for p in self.param_groups[0]["params"]}

    @staticmethod
    def orthogonal(g, steps=5):
        a, b, c = 3.4445, -4.7750, 2.0315
        x = g.bfloat16()
        tall = x.shape[-2] > x.shape[-1]
        if tall:
            x = x.mT
        x = x / (x.norm(dim=(-2, -1), keepdim=True) + 1e-7)
        for _ in range(steps):
            m = x @ x.mT
            x = a * x + (b * m + c * m @ m) @ x
        return x.mT if tall else x

    @torch.no_grad()
    def step(self):
        group = self.param_groups[0]
        lr, decay, beta = group["lr"], group["weight_decay"], group["momentum"]
        for group_params in self.groups:
            ps = [p for p in group_params if p.grad is not None]
            if not ps:
                continue
            grads = torch.stack([p.grad for p in ps]).float()
            bufs = [self.momenta[id(p)] for p in ps]
            torch._foreach_lerp_(bufs, list(grads.unbind(0)), 1 - beta)
            update = self.orthogonal(grads.lerp_(torch.stack(bufs), beta))
            scale = 0.2 * max(ps[0].shape[-2], ps[0].shape[-1]) ** 0.5
            torch._foreach_mul_(ps, 1 - lr * decay)
            torch._foreach_add_(ps, list(update.to(ps[0].dtype).unbind(0)), alpha=-lr * scale)


def held_by(value, stream):
    """`value`'s tensors (and its parts') marked as used on `stream`, so the allocator keeps them until that stream is
    done with them (a pack copied on a side stream, read on the step's)."""
    if torch.is_tensor(value):
        value.record_stream(stream)
    elif isinstance(value, (list, tuple)):
        for v in value:
            held_by(v, stream)
    elif isinstance(value, dict):
        for v in value.values():
            held_by(v, stream)
    elif isinstance(value, Tensors):
        for v in vars(value).values():
            held_by(v, stream)


def tensors_of(value):
    """`value`'s tensors, in a fixed order (a pack's fields, its batches' and trees')."""
    if torch.is_tensor(value):
        return [value]
    if isinstance(value, (list, tuple)):
        return [t for v in value for t in tensors_of(v)]
    if isinstance(value, dict):
        return [t for v in value.values() for t in tensors_of(v)]
    if isinstance(value, Tensors):
        return [t for v in vars(value).values() for t in tensors_of(v)]
    return []


def rebuilt(value, parts):
    """`value` with its tensors (`tensors_of`'s order) replaced by `parts`, taken from the front."""
    if torch.is_tensor(value):
        return parts.pop(0)
    if isinstance(value, (list, tuple)):
        return type(value)(rebuilt(v, parts) for v in value)
    if isinstance(value, dict):
        return {k: rebuilt(v, parts) for k, v in value.items()}
    if isinstance(value, Tensors):
        new = object.__new__(type(value))
        new.__dict__.update({k: rebuilt(v, parts) for k, v in vars(value).items()})
        return new
    return value


class Prefetch:
    """Packs not held on the device copied there on a side stream ahead of their step, while the step before runs; a
    pack held there given as it is. A pack on the host is its cache file mapped (`build`), not a copy in memory: its
    bytes go through one of two pinned staging buffers (`room` bytes each, the largest pack's), packed end to end, then
    to the device in one copy and cut there into its tensors. The pinned memory is the two buffers, not every pack
    (Windows pins only so much of a 16 GB host, and what it pins the rest of the machine pages around)."""

    def __init__(self, room=0):
        self.stream = torch.cuda.Stream() if DEVICE == "cuda" else None
        self.room = room
        self.buffers = [None, None]
        self.device_buffers = [None, None]
        self.events = [None, None]
        self.turn = 0

    def start(self, p):
        """`p` on its way to the device: its staging and copy run on a thread of their own (the copy into pinned memory
        lets go of the interpreter's lock), so the step's launches go on meanwhile; `take` waits for it."""
        if p.resident or self.stream is None:
            return p, None
        if not hasattr(self, "pool"):
            from concurrent.futures import ThreadPoolExecutor
            self.pool = ThreadPoolExecutor(max_workers=1)
        return self.pool.submit(self.staged, p), "thread"

    def staged(self, p):
        parts = tensors_of(p)
        sizes = [t.numel() * t.element_size() for t in parts]
        total = sum(-(-s // 16) * 16 for s in sizes)
        slot, self.turn = self.turn, 1 - self.turn
        if self.events[slot] is not None:
            self.events[slot].synchronize()  # the copy out of this buffer two packs ago done
        if self.buffers[slot] is None or self.buffers[slot].numel() < total:
            self.buffers[slot] = torch.empty(max(total, self.room), dtype=torch.uint8).pin_memory()
        staging, at, places = self.buffers[slot], 0, []
        for t, s in zip(parts, sizes):
            if s:
                staging[at:at + s].copy_(t.contiguous().view(-1).view(torch.uint8))
            places.append(at)
            at += -(-s // 16) * 16
        # Into one of two device buffers made once, the largest pack's size: a fresh device block of each copied pack's
        # own size every step fragmented the allocator until a step found no room (an epoch in). The copy waits for the
        # steps queued before it, the one that read this buffer two packs ago among them.
        if self.device_buffers[slot] is None or self.device_buffers[slot].numel() < total:
            self.device_buffers[slot] = torch.empty(max(total, self.room), dtype=torch.uint8, device=DEVICE)
        with torch.cuda.stream(self.stream):
            self.stream.wait_stream(torch.cuda.default_stream())
            device = self.device_buffers[slot][:total]
            device.copy_(staging[:total], non_blocking=True)
            done = torch.cuda.Event()
            done.record(self.stream)
            self.events[slot] = done
            q = rebuilt(p, [device[o:o + s].view(t.dtype).view(t.shape) for t, o, s in zip(parts, places, sizes)])
        return q, done

    def take(self, started):
        q, done = started
        if done == "thread":
            q, done = q.result()
        if done is not None:
            torch.cuda.current_stream().wait_event(done)
            held_by(q, torch.cuda.current_stream())
        return q


def moved(value, device, pin=False):
    """`value` with its tensors on `device`, or with `pin` in pinned host memory (from where a copy to the device does
    not wait)."""
    if torch.is_tensor(value):
        if not pin:
            return value.to(device, non_blocking=True)
        # Pinned where the host can still pin (Windows pins only so much); else pageable, copied without overlap.
        try:
            return value.cpu().pin_memory()
        except RuntimeError:
            return value.cpu()
    if isinstance(value, (list, tuple)):
        return type(value)(moved(v, device, pin) for v in value)
    if isinstance(value, dict):
        return {k: moved(v, device, pin) for k, v in value.items()}
    if isinstance(value, Tensors):
        new = object.__new__(type(value))
        new.__dict__.update({k: moved(v, device, pin) for k, v in vars(value).items()})
        return new
    return value

def encoder(d, heads, layers, rotary=False, ffn_mult=4):
    return nn.Sequential(*[Layer(d, heads, rotary, ffn_mult=ffn_mult) for _ in range(layers)])


ROPE = {}


def rotary(n, size, device, places=None):
    """RoPE's cos and sin (n, size / 2) at the places 0 to n - 1, or at `places` (each below n): read off a table kept
    for the device and size, grown to the longest sequence yet; the exported graph computes them from its input."""
    def angles(at):
        freq = 10000 ** (-torch.arange(0, size, 2, device=device, dtype=torch.float32) / size)
        angle = at.float()[:, None] * freq[None]
        return angle.cos(), angle.sin()
    if torch.onnx.is_in_onnx_export():
        return angles(torch.arange(n, device=device) if places is None else places)
    table = ROPE.get((str(device), size))
    if table is None or table[0].shape[0] < n:
        table = ROPE[(str(device), size)] = angles(torch.arange(max(n, 4096, 2 * table[0].shape[0] if table else 0), device=device))
    return (table[0][:n], table[1][:n]) if places is None else (table[0][places], table[1][places])


SPARSE = {}  # the 2:4 sparse linear (`docparse_sparse`), where the fit turns it on (`--sparse24`) and it checks


def lin(module, x):
    """A layer's linear map: 2:4 sparse on the sparse tensor cores where on (the fit's; the export reads the weights as
    pruned, `sparse_names`) and its shape suits the library (`docparse_sparse.suits`), else dense."""
    return SPARSE["linear"](module, x) if SPARSE and SPARSE["suits"](module.weight) else module(x)


def sparse_names(model):
    """The weights `lin` reads 2:4 sparse: the transformer layers' attention and feed-forward matrices of suiting shape."""
    names = set()
    for prefix, module in model.named_modules():
        if isinstance(module, Layer):
            for part in (module.qkv, module.out, module.feed[0], module.feed[2]):
                if SPARSE["suits"](part.weight):
                    names |= {f"{prefix}.{n}" for n, w in module.named_parameters() if w is part.weight}
    return names


def feed(layer, x):
    """A layer's feed-forward (its two linear maps, ReLU² between) through `lin`."""
    return lin(layer.feed[2], layer.feed[1](lin(layer.feed[0], x)))


class ReLU2(nn.Module):
    """ReLU squared (So et al. 2021, Primer; the NanoGPT speedrun's feed-forward activation)."""

    def forward(self, x):
        return F.relu(x).square()


class Layer(nn.Module):
    """A pre-norm transformer encoder layer over one sequence (n, d), its attention PyTorch's memory-efficient kernel
    (the same attention, never holding the n-by-n matrix); with `rotary`, queries and keys rotated by their
    reading-order place (RoPE)."""

    def __init__(self, d, heads, rotary=False, dropout=0.1, ffn_mult=4):
        super().__init__()
        size = d // heads
        if (size & (size - 1)) != 0 or size < 16:
            if d % 32 == 0 and d >= 256:
                heads = d // 32
            elif d % 16 == 0 and d >= 16:
                heads = d // 16
        self.heads, self.size, self.rotary, self.dropout = heads, d // heads, rotary, dropout
        self.drop = nn.Dropout(dropout)
        self.norm1, self.norm2 = nn.LayerNorm(d), nn.LayerNorm(d)
        self.qkv, self.out = nn.Linear(d, 3 * d), nn.Linear(d, d)
        # QK-Norm (each head's queries and keys normalized before their product), ReLU² in the feed-forward, and the
        # residual branches' output projections starting at zero, as the NanoGPT speedrun trains (modded-nanogpt).
        self.q_norm, self.k_norm = nn.LayerNorm(self.size), nn.LayerNorm(self.size)
        self.feed = nn.Sequential(nn.Linear(d, ffn_mult * d), ReLU2(), nn.Linear(ffn_mult * d, d))
        nn.init.zeros_(self.out.weight)
        nn.init.zeros_(self.feed[2].weight)

    def rotate(self, t, rope):
        """t (..., L, s), rotated by each place along L (`rope` its cos and sin, `rotary`)."""
        cos, sin = rope
        even, odd = t[..., 0::2], t[..., 1::2]
        return torch.stack([even * cos - odd * sin, even * sin + odd * cos], dim=-1).flatten(-2)

    def forward(self, x, valid=None, rope=None, block_mask=None, attn_bias=None):
        """x (L, d) one sequence, or (B, L, d) a batch with `valid` (B, L) its real places; `rope` its places' angles
        (its module's, read once for all its layers); or with `block_mask` one sequence whose places see only those the
        mask lets them (FlexAttention: a pack's pages each its own sequence, in one call; no attention dropout there)."""
        single = x.dim() == 2
        if single:
            x = x[None]
        b, n, _ = x.shape
        q, k, v = lin(self.qkv, self.norm1(x)).reshape(b, n, 3, self.heads, self.size).permute(2, 0, 3, 1, 4)
        q, k = self.q_norm(q), self.k_norm(k)
        if self.rotary:
            rope = rope or rotary(n, self.size, x.device)
            q, k = self.rotate(q, rope), self.rotate(k, rope)
        if block_mask is not None:
            y = FLEX["attention"](q, k, v, block_mask=block_mask)
        else:
            if attn_bias is not None:
                mask = attn_bias.to(q.dtype)
                if valid is not None:
                    mask = mask.masked_fill(~valid[:, None, None, :], -1e4)
            else:
                mask = None if valid is None else valid[:, None, None, :]
            y = F.scaled_dot_product_attention(q, k, v, attn_mask=mask, dropout_p=self.dropout if self.training else 0.0)
        x = x + self.drop(lin(self.out, y.transpose(1, 2).reshape(b, n, -1)))
        x = x + self.drop(feed(self, self.norm2(x)))
        return x[0] if single else x


def spatial_window_features(valid, boxes, pages, blk, self_mask, doc_ids=None):
    """Compute the 2D relative spatial bias features and window attention mask once per stream/document pass."""
    mask = valid.reshape(-1, blk)  # (B, blk)
    edge_mask = torch.zeros_like(mask[:1])
    around = lambda t, edge: torch.cat([torch.cat([edge, t[:-1]]), t, torch.cat([t[1:], edge])], dim=-1)
    k_valid = around(mask, edge_mask)  # (B, 3*blk)

    q_box = boxes.reshape(-1, blk, 4)
    edge_box = torch.zeros_like(q_box[:1])
    k_box = torch.cat([torch.cat([edge_box, q_box[:-1]]), q_box, torch.cat([q_box[1:], edge_box])], dim=1)

    q_page = pages.reshape(-1, blk)
    k_page = around(q_page, torch.full_like(q_page[:1], -1))

    seen_2d = k_valid[:, None, :]
    if doc_ids is not None:
        q_doc = doc_ids.reshape(-1, blk)
        k_doc = around(q_doc, torch.full_like(q_doc[:1], -1))
        seen_2d = seen_2d & (q_doc[:, :, None] == k_doc[:, None, :])
    seen_2d = seen_2d | self_mask  # keep center self unmasked so padded queries stay finite

    ax0, ay0, ax1, ay1 = (q_box[:, :, None, c] for c in range(4))
    bx0, by0, bx1, by1 = (k_box[:, None, :, c] for c in range(4))
    ay, by = 0.5 * (ay0 + ay1), 0.5 * (by0 + by1)
    same_page = ((q_page[:, :, None] == k_page[:, None, :]) & (q_page[:, :, None] >= 0)).float()
    ah = (ay1 - ay0).clamp(min=1e-3)
    bh = (by1 - by0).clamp(min=1e-3)
    same_y = same_page * ((by - ay).abs() < 0.5 * torch.maximum(ah, bh)).float()
    same_x0 = same_page * ((bx0 - ax0).abs() < 0.015).float()
    x_ov = same_page * (torch.minimum(ax1, bx1) - torch.maximum(ax0, bx0)).clamp(min=0.0) / torch.maximum(ax1 - ax0, bx1 - bx0).clamp(min=1e-3)
    feats = torch.stack([
        (bx0 - ax0).clamp(-1.0, 1.0),
        (bx1 - ax1).clamp(-1.0, 1.0),
        ((by - ay) / torch.maximum(ah, bh)).clamp(-8.0, 8.0) / 8.0,
        same_y,
        same_x0,
        x_ov,
        same_page,
    ], dim=-1)
    return feats, seen_2d


class SpatialBlockLayer(Layer):
    """Document-stream block-local RoPE transformer with shared linear 2D relative layout bias over `(block x 3*block)` windows."""

    def __init__(self, d, heads, rotary=True, dropout=0.1, block=LINE_BLOCK, ffn_mult=4):
        super().__init__(d, heads, rotary, dropout, ffn_mult=ffn_mult)
        self.block = block
        self.spatial_bias = nn.Linear(7, self.heads)
        nn.init.zeros_(self.spatial_bias.weight)
        nn.init.zeros_(self.spatial_bias.bias)
        eye = torch.eye(block, dtype=torch.bool)
        zeros = torch.zeros(block, block, dtype=torch.bool)
        self.register_buffer("self_mask", torch.cat([zeros, eye, zeros], dim=1)[None, :, :], persistent=False)

    def forward(self, x, valid, boxes, pages, doc_ids=None, rope=None, feats=None, seen_2d=None):
        n, blk = x.shape[0], self.block
        q, k, v = lin(self.qkv, self.norm1(x)).reshape(n, 3, self.heads, self.size).permute(1, 2, 0, 3)
        q, k = self.q_norm(q), self.k_norm(k)
        if self.rotary:
            rope = rope or rotary(n, self.size, x.device)
            q, k = self.rotate(q, rope), self.rotate(k, rope)
        blocks = lambda t: t.reshape(self.heads, -1, blk, self.size).transpose(0, 1)  # (B, H, blk, S)
        qb, kb, vb = blocks(q), blocks(k), blocks(v)
        edge_kv = torch.zeros_like(kb[:1])
        around = lambda t, edge: torch.cat([torch.cat([edge, t[:-1]]), t, torch.cat([t[1:], edge])], dim=-2)
        keys, values = around(kb, edge_kv), around(vb, edge_kv)
        if feats is None or seen_2d is None:
            feats, seen_2d = spatial_window_features(valid, boxes, pages, blk, self.self_mask, doc_ids=doc_ids)
        bias = self.spatial_bias(feats).permute(0, 3, 1, 2).masked_fill(~seen_2d[:, None, :, :], -1e4)
        y = F.scaled_dot_product_attention(qb, keys, values, attn_mask=bias.to(qb.dtype), dropout_p=self.dropout if self.training else 0.0)
        y = y.transpose(0, 1).reshape(self.heads, n, self.size).permute(1, 0, 2).reshape(n, -1)
        x = x + self.drop(lin(self.out, y))
        return x + self.drop(feed(self, self.norm2(x)))


class TokenSeqEncoder(nn.Module):
    """Lightweight sequence encoder over each line's Unigram token embeddings: bottleneck projection,
    line-boundary-masked depthwise k=3 and k=5 convolutions, 4-head attention pooling, and prefix/suffix
    means, added residually to Detect's text branch."""

    def __init__(self, text_dim, d, hidden=64):
        super().__init__()
        self.hidden = hidden
        self.d = d
        self.heads = 4
        self.proj = nn.Linear(text_dim, hidden)
        self.conv3_w = nn.Parameter(torch.zeros(3, hidden))
        self.conv3_b = nn.Parameter(torch.zeros(hidden))
        self.conv5_w = nn.Parameter(torch.zeros(5, hidden))
        self.conv5_b = nn.Parameter(torch.zeros(hidden))
        with torch.no_grad():
            self.conv3_w[1].fill_(1.0)
            self.conv5_w[2].fill_(1.0)
        self.pw = nn.Linear(2 * hidden, hidden)
        self.attn = nn.Linear(hidden, self.heads)
        self.out = nn.Sequential(nn.LayerNorm(3 * hidden), nn.Linear(3 * hidden, d))
        nn.init.zeros_(self.out[1].weight)
        nn.init.zeros_(self.out[1].bias)

    def _run(self, tokens, token_lines, token_counts, table, drop_mask):
        n, t_len, h_dim = token_counts.shape[0], tokens.shape[0], self.hidden
        dtype = self.proj.weight.dtype
        if t_len == 0:
            return torch.zeros(n, self.d, device=table.device, dtype=dtype)
        vecs = table[tokens.long()]
        if drop_mask is not None:
            vecs = vecs * (~drop_mask).to(vecs.dtype)[:, None]
        x0 = F.silu(self.proj(vecs.to(dtype)))
        tl = token_lines.long()
        idx = torch.arange(t_len, device=x0.device)

        def dw_conv(offsets, weight, bias):
            acc = bias.to(x0.dtype)[None, :].expand(t_len, -1).clone()
            for k_idx, off in enumerate(offsets):
                if off == 0:
                    acc = acc + x0 * weight[k_idx].to(x0.dtype)
                else:
                    src = (idx + off).clamp(0, t_len - 1)
                    same = ((idx + off) >= 0) & ((idx + off) < t_len) & (tl[src] == tl)
                    acc = acc + torch.where(same[:, None], x0[src], 0.0) * weight[k_idx].to(x0.dtype)
            return acc

        c3 = dw_conv((-1, 0, 1), self.conv3_w, self.conv3_b)
        c5 = dw_conv((-2, -1, 0, 1, 2), self.conv5_w, self.conv5_b)
        h = x0 + F.silu(self.pw(torch.cat([c3, c5], dim=-1)))

        logits = self.attn(h).float()
        tl_h = tl[:, None].expand(-1, self.heads)
        top = torch.full((n, self.heads), -1e9, device=h.device, dtype=torch.float32).scatter_reduce(
            0, tl_h, logits, reduce="amax", include_self=True
        )
        w = torch.exp(logits - top[tl])
        w_sum = torch.zeros(n, self.heads, device=h.device, dtype=torch.float32).scatter_add(0, tl_h, w).clamp(min=1e-9)
        w_norm = w / w_sum[tl]
        head_dim = h_dim // self.heads
        weighted = (h.float().view(t_len, self.heads, head_dim) * w_norm[:, :, None]).reshape(t_len, h_dim)
        tl_full = tl[:, None].expand(-1, h_dim)
        attn_pool = torch.zeros(n, h_dim, device=h.device, dtype=torch.float32).scatter_add(0, tl_full, weighted)

        cnt = token_counts.long()
        ends = cnt.cumsum(0)
        starts = ends - cnt
        pos = idx - starts[tl]
        line_cnt = cnt[tl]
        p_mask = (pos < 3).float()
        s_mask = (pos >= (line_cnt - 2)).float()
        hf = h.float()
        p_sum = torch.zeros(n, h_dim, device=h.device, dtype=torch.float32).scatter_add(0, tl_full, hf * p_mask[:, None])
        p_cnt = torch.zeros(n, device=h.device, dtype=torch.float32).scatter_add(0, tl, p_mask).clamp(min=1.0)
        s_sum = torch.zeros(n, h_dim, device=h.device, dtype=torch.float32).scatter_add(0, tl_full, hf * s_mask[:, None])
        s_cnt = torch.zeros(n, device=h.device, dtype=torch.float32).scatter_add(0, tl, s_mask).clamp(min=1.0)

        feats = torch.cat([attn_pool, p_sum / p_cnt[:, None], s_sum / s_cnt[:, None]], dim=-1)
        out = self.out(feats.to(dtype))
        return out * (cnt > 0)[:, None].to(dtype)

    def forward(self, tokens, token_lines, token_counts, table, drop_mask=None):
        if self.training and torch.is_grad_enabled() and tokens.shape[0] > 120_000:
            return torch.utils.checkpoint.checkpoint(
                lambda tk, tl, tc, tb, dm: self._run(tk, tl, tc, tb, dm),
                tokens, token_lines, token_counts, table, drop_mask,
                use_reentrant=False,
            )
        return self._run(tokens, token_lines, token_counts, table, drop_mask)


class Detect(nn.Module):
    def __init__(self, width, text_dim, d, ffn_mult=4, line_block=LINE_BLOCK, pre_layers=1, post_layers=1,
                 text_raw_dim=None, tok_seq_dim=0, has_role_crf=False):
        super().__init__()
        self.text = nn.Sequential(nn.Linear(text_dim, d), nn.ReLU(), nn.LayerNorm(d))
        self.tok_seq = TokenSeqEncoder(text_raw_dim, d, hidden=tok_seq_dim) if tok_seq_dim > 0 and text_raw_dim else None
        self.position = nn.Sequential(nn.Linear(6, d), nn.ReLU(), nn.Linear(d, d), nn.ReLU(), nn.LayerNorm(d))
        self.look = nn.Sequential(nn.Linear(width, d), nn.ReLU(), nn.LayerNorm(d))
        self.anchor = nn.Embedding(ANCHORS, d)
        self.decided = nn.Sequential(nn.Linear(T0, d), nn.ReLU(), nn.LayerNorm(d))
        self.fuse = nn.Linear(5 * d, d)
        self.pre = SpatialBlockLayer(d, 8, rotary=True, block=line_block, ffn_mult=ffn_mult) if pre_layers == 1 else nn.ModuleList([SpatialBlockLayer(d, 8, rotary=True, block=line_block, ffn_mult=ffn_mult) for _ in range(pre_layers)])
        self.post = SpatialBlockLayer(d, 8, rotary=True, block=line_block, ffn_mult=ffn_mult) if post_layers == 1 else nn.ModuleList([SpatialBlockLayer(d, 8, rotary=True, block=line_block, ffn_mult=ffn_mult) for _ in range(post_layers)])
        self.trans_geom = nn.Sequential(nn.Linear(12, d), nn.SiLU(), nn.Linear(d, d))
        self.trans_fuse = nn.Sequential(nn.LayerNorm(3 * d), nn.Linear(3 * d, d), nn.SiLU(), nn.Linear(d, d))
        nn.init.zeros_(self.trans_fuse[-1].weight)
        nn.init.zeros_(self.trans_fuse[-1].bias)
        link_dim = min(d, 64)
        self.successor, self.predecessor = RelationHead(d, link_dim=link_dim), RelationHead(d, link_dim=link_dim)
        self.role = nn.Linear(d, CLASSES)
        if has_role_crf:
            self.role_crf = nn.Parameter(torch.zeros(CLASSES, CLASSES))
            self.role_crf_start = nn.Parameter(torch.zeros(CLASSES))
        else:
            self.register_parameter("role_crf", None)
            self.register_parameter("role_crf_start", None)
        self.flags = nn.Linear(d, 2)
        self.table_col = nn.Linear(d, TABLE_COLS)
        self.speaker = nn.Linear(d, 1)

    def embed(self, features, text, boxes, anchors, t0, tok_seq=None):
        size = (boxes[..., 2:] - boxes[..., :2]).clamp(min=0)
        txt = self.text(text)
        if tok_seq is not None:
            txt = txt + tok_seq.to(txt.dtype)
        return self.fuse(torch.cat([txt, self.position(torch.cat([boxes, size], dim=-1)), self.look(features), self.anchor(anchors),
                                    self.decided(t0)], dim=-1))

    def refine(self, x, boxes, pages, valid=None, doc_ids=None):
        """Inject consecutive same-page line transition features (normalized indent step, right-margin step,
        vertical gap, height ratio, horizontal overlap, and previous/next hidden-state deltas) directly into
        each line's representation before role/opening/link classification."""
        n = x.shape[0]
        if n == 0:
            return x
        idx = torch.arange(n, device=x.device)
        p_idx, n_idx = (idx - 1).clamp(min=0), (idx + 1).clamp(max=n - 1)
        has_p = (idx > 0) & (pages == pages[p_idx]) & (pages >= 0)
        has_n = (idx + 1 < n) & (pages == pages[n_idx]) & (pages >= 0)
        if doc_ids is not None:
            has_p = has_p & (doc_ids == doc_ids[p_idx])
            has_n = has_n & (doc_ids == doc_ids[n_idx])
        if valid is not None:
            has_p = has_p & valid & valid[p_idx]
            has_n = has_n & valid & valid[n_idx]

        def step(other, mask, forward):
            ax0, ay0, ax1, ay1 = boxes[:, 0], boxes[:, 1], boxes[:, 2], boxes[:, 3]
            bx0, by0, bx1, by1 = boxes[other, 0], boxes[other, 1], boxes[other, 2], boxes[other, 3]
            wa, ha = (ax1 - ax0).clamp(min=1e-3), (ay1 - ay0).clamp(min=1e-3)
            wb, hb = (bx1 - bx0).clamp(min=1e-3), (by1 - by0).clamp(min=1e-3)
            href = torch.maximum(ha, hb)
            dx0 = ((ax0 - bx0) / href).clamp(-10.0, 10.0) / 10.0
            dx1 = ((ax1 - bx1) / href).clamp(-10.0, 10.0) / 10.0
            vgap = (((by0 - ay1) if forward else (ay0 - by1)) / href).clamp(-4.0, 8.0) / 4.0
            dh = torch.log(ha / hb).clamp(-2.0, 2.0)
            xov = (torch.minimum(ax1, bx1) - torch.maximum(ax0, bx0)).clamp(min=0.0) / torch.maximum(wa, wb)
            m = mask.float()
            return torch.stack([dx0 * m, dx1 * m, vgap * m, dh * m, xov * m, m], dim=-1)

        geom = torch.cat([step(p_idx, has_p, False), step(n_idx, has_n, True)], dim=-1)
        dp = (x - x[p_idx]) * has_p[:, None].to(x.dtype)
        dn = (x[n_idx] - x) * has_n[:, None].to(x.dtype)
        g = self.trans_geom(geom.to(x.dtype)).to(x.dtype)
        return x + self.trans_fuse(torch.cat([dp, dn, g], dim=-1))

    def run_stream(self, u, boxes, pages, line_doc, line_pos, templates_fn):
        """Run Detect's pre-layers, stylesheet, and post-layers once over flat pack lines, sharing RoPE and spatial features."""
        pre_list = self.pre if isinstance(self.pre, nn.ModuleList) else [self.pre]
        post_list = self.post if isinstance(self.post, nn.ModuleList) else [self.post]
        first = pre_list[0]
        n, blk = u.shape[0], first.block
        if n == 0:
            return u
        pad = (-n) % blk
        if pad:
            u_p = F.pad(u, (0, 0, 0, pad))
            b_p = F.pad(boxes, (0, 0, 0, pad))
            pg_p = F.pad(pages, (0, pad), value=-1)
            ld_p = F.pad(line_doc, (0, pad), value=-1)
            lp_p = F.pad(line_pos, (0, pad), value=0)
        else:
            u_p, b_p, pg_p, ld_p, lp_p = u, boxes, pages, line_doc, line_pos
        valid = torch.arange(n + pad, device=u.device) < n
        rope = rotary(n + pad, first.size, u.device, lp_p.long())
        feats, seen_2d = spatial_window_features(valid, b_p, pg_p, blk, first.self_mask, doc_ids=ld_p)
        x = u_p
        ckpt = self.training and torch.is_grad_enabled() and n > 4_000
        for layer in pre_list:
            if ckpt:
                x = torch.utils.checkpoint.checkpoint(
                    lambda inp, l=layer: l(inp, valid, b_p, pg_p, doc_ids=ld_p, rope=rope, feats=feats, seen_2d=seen_2d),
                    x, use_reentrant=False,
                )
            else:
                x = layer(x, valid, b_p, pg_p, doc_ids=ld_p, rope=rope, feats=feats, seen_2d=seen_2d)
        s = templates_fn(x[:n] if pad else x)
        post = F.pad(s, (0, 0, 0, pad)) if pad else s
        for layer in post_list:
            if ckpt:
                post = torch.utils.checkpoint.checkpoint(
                    lambda inp, l=layer: l(inp, valid, b_p, pg_p, doc_ids=ld_p, rope=rope, feats=feats, seen_2d=seen_2d),
                    post, use_reentrant=False,
                )
            else:
                post = layer(post, valid, b_p, pg_p, doc_ids=ld_p, rope=rope, feats=feats, seen_2d=seen_2d)
        return post[:n] if pad else post


class BlockLayer(Layer):
    """A transformer layer whose attention is block-local: the sequence (its length a multiple of `self.block`, `valid` its
    real places) cut into blocks, each block's queries attending to the keys of itself and the blocks either side
    (`seen`, where given: those of them a pack's block may see, its own document's); queries and keys rotated by their
    places (`rope`)."""

    def __init__(self, d, heads, rotary=False, dropout=0.1, block=BLOCK, ffn_mult=4):
        super().__init__(d, heads, rotary, dropout, ffn_mult=ffn_mult)
        self.block = block

    def forward(self, x, valid, seen=None, rope=None, block_mask=None):
        """With `block_mask` (`order_mask` or `detect_mask`: the same document, the blocks either side), one FlexAttention
        call over the whole sequence instead of the blocks and their neighbours gathered and masked."""
        n = x.shape[0]
        if block_mask is not None:
            q, k, v = lin(self.qkv, self.norm1(x)).reshape(n, 3, self.heads, self.size).permute(1, 2, 0, 3)
            q, k = self.q_norm(q), self.k_norm(k)
            if self.rotary:
                rope = rope or rotary(n, self.size, x.device)
                q, k = self.rotate(q, rope), self.rotate(k, rope)
            y = FLEX["attention"](q[None], k[None], v[None], block_mask=block_mask)[0]
            x = x + self.drop(lin(self.out, y.permute(1, 0, 2).reshape(n, -1)))
            return x + self.drop(feed(self, self.norm2(x)))
        q, k, v = lin(self.qkv, self.norm1(x)).reshape(n, 3, self.heads, self.size).permute(1, 2, 0, 3)  # (h, n, s) each
        q, k = self.q_norm(q), self.k_norm(k)
        if self.rotary:
            rope = rope or rotary(n, self.size, x.device)
            q, k = self.rotate(q, rope), self.rotate(k, rope)
        blocks = lambda t: t.reshape(self.heads, -1, self.block, self.size).transpose(0, 1)  # (b, h, self.block, s)
        qb, kb, vb = blocks(q), blocks(k), blocks(v)
        mask = valid.reshape(-1, self.block)
        edge_kv = torch.zeros_like(kb[:1])
        edge_mask = torch.zeros_like(mask[:1])
        around = lambda t, edge: torch.cat([torch.cat([edge, t[:-1]]), t, torch.cat([t[1:], edge])], dim=-2 if t.dim() == 4 else -1)
        keys, values = around(kb, edge_kv), around(vb, edge_kv)
        seen = around(mask, edge_mask) if seen is None else seen  # (b, 3 * self.block)
        y = F.scaled_dot_product_attention(qb, keys, values, attn_mask=seen[:, None, None, :], dropout_p=self.dropout if self.training else 0.0)
        y = y.transpose(0, 1).reshape(self.heads, n, self.size).permute(1, 0, 2).reshape(n, -1)
        x = x + self.drop(lin(self.out, y))
        return x + self.drop(feed(self, self.norm2(x)))


class Templates(nn.Module):
    """The document's stylesheet read across the document: each template a node of its measured row and its lines'
    pooled states, a transformer over the templates, each line's state given its template's."""

    def __init__(self, d, row_width, layers=2, ffn_mult=4):
        super().__init__()
        self.row_width = max(row_width, 1)
        self.row = nn.Sequential(nn.Linear(self.row_width, d), nn.ReLU(), nn.LayerNorm(d))
        self.pool = nn.Linear(d, d)
        self.encoder = encoder(d, 8, layers, ffn_mult=ffn_mult)
        self.back = nn.Sequential(nn.Linear(d, d), nn.LayerNorm(d))

    def forward(self, states, templates, rows, layout=None, line_valid=None):
        """One document's lines; or a pack's, with `layout` (each document's templates a row of their places, padded,
        its real places and their places in the flat rows) read document by document."""
        if rows.shape[1] < self.row_width:
            rows = F.pad(rows, (0, self.row_width - rows.shape[1]))
        x = states.float()
        # The templates' buffers shaped from the rows (an exported graph reads the count of templates off its input).
        blank = (rows[:, :1].float() * 0).expand(-1, x.shape[1])
        if line_valid is None:
            total = blank.scatter_add(0, templates[:, None].expand(-1, x.shape[1]), x)
            count = (blank[:, 0] * 0).scatter_add(0, templates, torch.ones_like(x[:, 0]))
        else:
            w = line_valid.float()
            total = blank.scatter_add(0, templates[:, None].expand(-1, x.shape[1]), x * w[:, None])
            count = (blank[:, 0] * 0).scatter_add(0, templates, w)
        node = self.pool(total / count[:, None].clamp(min=1)) + self.row(rows.float())
        if layout is None:
            node = self.encoder(node)
        else:
            at, valid, flat = layout
            node = take(node, at)
            for layer in self.encoder:
                node = layer(node, valid)
            node = node.reshape(-1, node.shape[-1])[flat]
        return states + self.back(node)[templates].to(states.dtype)


def region_bounds(states, line_region, m):
    """First and last line state (`opener`, `closer`) per region (`m` regions) from `states` aligned with `line_region`."""
    k = states.shape[0]
    if k == 0:
        z = torch.zeros((m, states.shape[1]), device=states.device, dtype=states.dtype)
        return z, z
    region = line_region.long()
    idx = torch.arange(k, device=states.device, dtype=torch.long)
    first_at = torch.full((m,), k, device=states.device, dtype=torch.long).scatter_reduce(0, region, idx, reduce="amin", include_self=True)
    last_at = torch.full((m,), -1, device=states.device, dtype=torch.long).scatter_reduce(0, region, idx, reduce="amax", include_self=True)
    opener = torch.where((first_at < k)[:, None], states[first_at.clamp(max=k - 1)], 0.0)
    closer = torch.where((last_at >= 0)[:, None], states[last_at.clamp(min=0)], 0.0)
    return opener, closer


class Pages(nn.Module):
    """Document-wide page-band transformer: pools line states per page into top/body/bottom vertical
    bands, runs RoPE self-attention across all pages of each document, and broadcasts band-specific
    context deltas back to each line."""

    def __init__(self, d, layers=2, ffn_mult=4):
        super().__init__()
        self.d = d
        self.in_proj = nn.Sequential(nn.Linear(3 * d, d), nn.ReLU(), nn.LayerNorm(d))
        self.encoder = nn.ModuleList([Layer(d, 8, rotary=True, ffn_mult=ffn_mult) for _ in range(layers)])
        self.back = nn.Sequential(nn.LayerNorm(d), nn.Linear(d, 3 * d))
        nn.init.zeros_(self.back[1].weight)
        nn.init.zeros_(self.back[1].bias)

    def forward(self, states, boxes, pages, line_doc):
        n, d = states.shape
        if n == 0:
            return torch.zeros_like(states)
        max_pg = int(pages.max().item()) + 1
        key = line_doc.long() * max_pg + pages.long()
        uniq_keys, page_uid = torch.unique(key, sorted=True, return_inverse=True)
        num_pages = uniq_keys.shape[0]
        ym = 0.5 * (boxes[:, 1] + boxes[:, 3])
        band = torch.where(ym < 0.15, 0, torch.where(ym > 0.85, 2, 1))
        slot = page_uid * 3 + band
        summed = torch.zeros(3 * num_pages, d, device=states.device, dtype=torch.float32).scatter_add(
            0, slot[:, None].expand(-1, d), states.float()
        )
        counts = torch.zeros(3 * num_pages, device=states.device, dtype=torch.float32).scatter_add(
            0, slot, torch.ones(n, device=states.device, dtype=torch.float32)
        ).clamp(min=1.0)
        band_states = (summed / counts[:, None]).view(num_pages, 3 * d)
        p_nodes = self.in_proj(band_states.to(self.in_proj[0].weight.dtype))
        p_doc = uniq_keys // max_pg
        _, doc_counts = torch.unique_consecutive(p_doc, return_counts=True)
        d_cnt = doc_counts.shape[0]
        p_max = int(doc_counts.max().item())
        if d_cnt == 1:
            batched = p_nodes[None]
            rope = rotary(p_max, self.encoder[0].size, states.device)
            for layer in self.encoder:
                batched = layer(batched, rope=rope)
            p_out = batched[0]
        else:
            doc_offsets = torch.cat([doc_counts.new_zeros(1), doc_counts.cumsum(0)[:-1]])
            p_doc_idx = torch.repeat_interleave(torch.arange(d_cnt, device=states.device), doc_counts)
            p_pos = torch.arange(num_pages, device=states.device) - doc_offsets[p_doc_idx]
            flat_idx = p_doc_idx * p_max + p_pos
            batched = p_nodes.new_zeros(d_cnt * p_max, d)
            batched[flat_idx] = p_nodes
            batched = batched.view(d_cnt, p_max, d)
            valid = p_nodes.new_zeros(d_cnt * p_max, dtype=torch.bool)
            valid[flat_idx] = True
            valid = valid.view(d_cnt, p_max)
            rope = rotary(p_max, self.encoder[0].size, states.device)
            for layer in self.encoder:
                batched = layer(batched, valid, rope=rope)
            p_out = batched.view(d_cnt * p_max, d)[flat_idx]
        back = self.back(p_out).view(num_pages, 3, d)
        return back[page_uid, band].to(states.dtype)


class GlobalBlocks(nn.Module):
    """Hierarchical document-wide block transformer: pools each 64-region Order block into a summary
    token (mean + max), runs full bidirectional RoPE attention across all blocks of each document,
    and broadcasts contextualized block deltas back to each block's regions."""

    def __init__(self, d, layers=2, ffn_mult=4):
        super().__init__()
        self.d = d
        self.in_proj = nn.Sequential(nn.LayerNorm(2 * d), nn.Linear(2 * d, d), nn.SiLU(), nn.Linear(d, d))
        self.encoder = nn.ModuleList([Layer(d, 8, rotary=True, ffn_mult=ffn_mult) for _ in range(layers)])
        self.back = nn.Sequential(nn.LayerNorm(d), nn.Linear(d, d))
        nn.init.zeros_(self.back[1].weight)
        nn.init.zeros_(self.back[1].bias)

    def forward(self, x, m_mask, d_ids=None):
        n_pad, d = x.shape
        if n_pad == 0:
            return x
        nb = n_pad // BLOCK
        b_mask = m_mask.view(nb, BLOCK)
        xf = x.float().view(nb, BLOCK, d)
        cnt = b_mask.float().sum(dim=1)
        has = cnt > 0
        b_mean = (xf * b_mask[:, :, None].float()).sum(dim=1) / cnt.clamp(min=1.0)[:, None]
        b_max = torch.where(b_mask[:, :, None], xf, torch.full_like(xf, -1e9)).amax(dim=1)
        b_max = torch.where(has[:, None], b_max, torch.zeros_like(b_max))
        b_nodes = self.in_proj(torch.cat([b_mean, b_max], dim=-1).to(x.dtype))
        if d_ids is None:
            act_has = has
            b_doc = torch.zeros(nb, dtype=torch.long, device=x.device)
        else:
            b_doc = torch.where(b_mask, d_ids.long().view(nb, BLOCK), -1).amax(dim=1)
            act_has = has & (b_doc >= 0)
        act_idx = torch.nonzero(act_has, as_tuple=False).squeeze(-1)
        if act_idx.numel() == 0:
            return x
        act_nodes = b_nodes[act_idx]
        act_doc = b_doc[act_idx]
        _, doc_counts = torch.unique_consecutive(act_doc, return_counts=True)
        d_cnt = doc_counts.shape[0]
        b_max_len = int(doc_counts.max().item())
        if d_cnt == 1:
            batched = act_nodes[None]
            rope = rotary(b_max_len, self.encoder[0].size, x.device)
            for layer in self.encoder:
                batched = layer(batched, rope=rope)
            act_out = batched[0]
        else:
            doc_offsets = torch.cat([doc_counts.new_zeros(1), doc_counts.cumsum(0)[:-1]])
            doc_idx = torch.repeat_interleave(torch.arange(d_cnt, device=x.device), doc_counts)
            b_pos = torch.arange(act_idx.shape[0], device=x.device) - doc_offsets[doc_idx]
            flat_idx = doc_idx * b_max_len + b_pos
            batched = act_nodes.new_zeros(d_cnt * b_max_len, d)
            batched[flat_idx] = act_nodes
            batched = batched.view(d_cnt, b_max_len, d)
            valid = act_nodes.new_zeros(d_cnt * b_max_len, dtype=torch.bool)
            valid[flat_idx] = True
            valid = valid.view(d_cnt, b_max_len)
            rope = rotary(b_max_len, self.encoder[0].size, x.device)
            for layer in self.encoder:
                batched = layer(batched, valid, rope=rope)
            act_out = batched.view(d_cnt * b_max_len, d)[flat_idx]
        b_out = b_nodes.new_zeros(nb, d)
        b_out[act_idx] = act_out
        delta = self.back(b_out)
        return (xf + torch.where(b_mask[:, :, None], delta[:, None, :].float(), 0.0)).view(n_pad, d).to(x.dtype)


class Order(nn.Module):
    def __init__(self, d, order_d=None, regions=17, layers=3, ffn_mult=4, link_dim=None, has_doc_ctx=False, global_layers=0, has_geom=False):
        super().__init__()
        od = order_d or d
        self.d = d
        self.order_d = od
        self.pool = nn.Sequential(nn.Linear(d, d), nn.Tanh(), nn.Linear(d, 1))
        self.role = nn.Sequential(nn.Embedding(regions, od), nn.ReLU(), nn.LayerNorm(od))
        self.fuse = nn.Linear(3 * d + od, od)
        if has_geom:
            self.geom = nn.Linear(8, od)
            nn.init.zeros_(self.geom.weight)
            nn.init.zeros_(self.geom.bias)
        else:
            self.geom = None
        self.encoder = nn.ModuleList([BlockLayer(od, 8, rotary=True, block=BLOCK, ffn_mult=ffn_mult) for _ in range(layers)])
        if has_doc_ctx:
            self.doc_ctx = nn.Sequential(nn.LayerNorm(2 * od), nn.Linear(2 * od, od), nn.SiLU(), nn.Linear(od, od))
            nn.init.zeros_(self.doc_ctx[3].weight)
            nn.init.zeros_(self.doc_ctx[3].bias)
        else:
            self.doc_ctx = None
        self.global_blocks = GlobalBlocks(od, layers=global_layers, ffn_mult=ffn_mult) if global_layers > 0 else None
        self.goes_on, self.note_of, self.successor = PairHead(od, link_dim=link_dim), PairHead(od, link_dim=link_dim), PairHead(od, link_dim=link_dim)
        self.role_head = nn.Linear(od, regions)
        self.start_head = nn.Linear(od, 1)
        self.doc_kind_head = nn.Linear(od, len(DOC_KINDS))
        nn.init.zeros_(self.role_head.weight)
        nn.init.zeros_(self.role_head.bias)

    def forward(self, line_states, region_lines, line_region, region_roles, valid=None, seen=None, places=None, block_mask=None, opener=None, closer=None, doc_ids=None, region_boxes=None, region_pages=None):
        """line_states (n, d), the lines in regions and each one's region (of m), the regions' roles -> region states
        (m, od): each region's opener, closer, attention-pooled state, and role. A pack's regions come padded (`valid`),
        with the blocks each block sees (`seen`) and each region's place in its document (`places`)."""
        # `region_lines` None: every line given is in a region (the exported graph's input).
        states, region = (line_states if region_lines is None else line_states[region_lines]).float(), line_region.long()
        alpha = self.pool(states).squeeze(-1).float()
        # The regions' buffers made from a tensor of their shape (an exported graph reads the count of regions
        # from its input, not the one it was traced with).
        roles = self.role(region_roles)
        if self.training and not torch.onnx.is_in_onnx_export():
            # Mask 50% of input region-role embeddings during training so Order's RoPE transformer must infer
            # and verify region roles from opener, closer, pooled line states, and document context.
            keep = (torch.rand(roles.shape[0], 1, device=roles.device) >= 0.50).to(roles.dtype)
            roles = roles * keep
        m, d_line = roles.shape[0], states.shape[1]
        blank_s = roles[:, 0].float() * 0
        top = (blank_s - 1e4).scatter_reduce(0, region, alpha, reduce="amax")
        w = torch.exp(alpha - top[region])
        total = blank_s.scatter_add(0, region, w)
        pooled = (blank_s[:, None] * torch.zeros(1, d_line, device=roles.device, dtype=torch.float32)).scatter_add(
            0, region[:, None].expand(-1, d_line), w[:, None] * states
        ) / total[:, None].clamp(min=1e-9)
        if opener is None or closer is None:
            opener, closer = region_bounds(states, region, m)
        x = self.fuse(torch.cat([opener.to(roles.dtype), closer.to(roles.dtype), pooled.to(roles.dtype), roles], dim=-1))
        if self.geom is not None and region_boxes is not None and region_pages is not None and m > 0:
            bx = region_boxes.float()
            pg = region_pages.long()
            g_mask = torch.ones(m, dtype=torch.bool, device=x.device) if valid is None else valid[:m]
            idx = torch.arange(m, device=x.device)
            pi, ni = (idx - 1).clamp(min=0), (idx + 1).clamp(max=max(m - 1, 0))
            same_p = (idx > 0) & g_mask & g_mask[pi] & (pg >= 0) & (pg == pg[pi])
            same_n = (idx + 1 < m) & g_mask & g_mask[ni] & (pg >= 0) & (pg == pg[ni])
            if doc_ids is not None:
                d_unp = doc_ids[:m]
                same_p = same_p & (d_unp == d_unp[pi])
                same_n = same_n & (d_unp == d_unp[ni])
            gf = torch.stack([
                bx[:, 0], bx[:, 1], bx[:, 2], bx[:, 3],
                (bx[:, 3] - bx[:, 1]).clamp(min=0.0),
                (bx[:, 2] - bx[:, 0]).clamp(min=0.0),
                same_p.float(),
                same_n.float(),
            ], dim=-1)
            x = x + self.geom(gf.to(x.dtype)) * g_mask[:, None].to(x.dtype)
        # The regions padded to whole blocks (the engine pads them itself, `valid` its real ones).
        if valid is None:
            pad = (-m) % BLOCK
            x = F.pad(x, (0, 0, 0, pad))
            valid = torch.arange(m + pad, device=x.device) < m
        rope = rotary(x.shape[0], self.encoder[0].size, x.device, places)
        ckpt = self.training and torch.is_grad_enabled() and x.shape[0] > 4_000 and not torch.onnx.is_in_onnx_export()
        mid = len(self.encoder) // 2
        for li, layer in enumerate(self.encoder):
            if ckpt:
                x = torch.utils.checkpoint.checkpoint(
                    lambda inp, l=layer: l(inp, valid, seen, rope, block_mask),
                    x, use_reentrant=False,
                )
            else:
                x = layer(x, valid, seen, rope, block_mask)
            if li + 1 == mid:
                if doc_ids is None:
                    d_ids = torch.zeros(x.shape[0], dtype=torch.long, device=x.device)
                    num_docs = 1
                    m_mask = valid
                else:
                    d_ids = doc_ids.long()
                    m_mask = valid & (d_ids >= 0)
                    num_docs = int(d_ids.max().item()) + 1 if x.shape[0] > 0 else 1
                if self.doc_ctx is not None:
                    d_idx = d_ids.clamp(min=0)
                    dim = x.shape[1]
                    xf = x.float()
                    cnt_raw = torch.zeros(num_docs, device=x.device, dtype=torch.float32).scatter_add(0, d_idx, m_mask.float())
                    cnt = cnt_raw.clamp(min=1.0)
                    d_mean = torch.zeros(num_docs, dim, device=x.device, dtype=torch.float32).scatter_add(
                        0, d_idx[:, None].expand(-1, dim), xf * m_mask[:, None].float()
                    ) / cnt[:, None]
                    xf_m = torch.where(m_mask[:, None], xf, torch.full_like(xf, -1e9))
                    d_max = torch.full((num_docs, dim), -1e9, device=x.device, dtype=torch.float32).scatter_reduce(
                        0, d_idx[:, None].expand(-1, dim), xf_m, reduce="amax", include_self=True
                    )
                    has_doc = cnt_raw > 0
                    d_max = torch.where(has_doc[:, None], d_max, torch.zeros_like(d_max))
                    summary = self.doc_ctx(torch.cat([d_mean, d_max], dim=-1).to(x.dtype))
                    x = x + torch.where(m_mask[:, None], summary[d_idx], torch.zeros_like(x))
                if self.global_blocks is not None:
                    x = self.global_blocks(x, m_mask, d_ids=doc_ids)
        return x[:m] if x.shape[0] != m else x


def tree_codes(templates, anchors, family, value, prefix, section, x0, size, looks, pages, roles):
    """Each node `i` against each node `j`, of one tree (n,) or of each of a batch of trees (k, n): their rows (..., n,
    n, 6) of Construct's pair tables (`Construct.table`, from `OFFSETS`), their outline anchors' step, factored grammar
    and geometry states, marker prefixes, distance in reading order and shared template (no 3D feature tensor held on
    large statutes)."""
    with torch.no_grad():
        col, row = (lambda t: t[..., :, None]), (lambda t: t[..., None, :])
        n = family.shape[-1]
        fi, fj = col(family), row(family)
        vi, vj = col(value), row(value)
        same_fam = (fi > 0) & (fi == fj)
        valid_v = (vi >= 0) & (vj >= 0)
        dv = vi - vj
        idx = torch.arange(n, device=family.device)
        earlier_same = same_fam & (idx[:, None] > idx)
        latest_j = torch.where(earlier_same, idx, -1).amax(dim=-1, keepdim=True)
        no_intervening = earlier_same & (idx == latest_j)
        del earlier_same, latest_j
        same_sec = col(section) == row(section)
        # Grammar state code in 0..12:
        # 0: both unnumbered; 1: numbered under unnumbered; 2: unnumbered under numbered;
        # 3: diff family, vi == 1, same section; 4: diff family, vi == 1, diff section; 5: diff family, vi != 1;
        # 6: same family, dv <= 0; 7: same family, dv > 1, intervened; 8: same family, dv > 1, no intervening;
        # 9: same family, dv == 1, intervened; 10: same family, dv == 1, no intervening, diff section;
        # 11: same family, dv == 1, no intervening, same section.
        g = torch.zeros_like(fi)
        g = torch.where((fi > 0) & (fj == 0), 1, g)
        g = torch.where((fi == 0) & (fj > 0), 2, g)
        diff_fam = (fi > 0) & (fj > 0) & (fi != fj)
        g = torch.where(diff_fam & (vi != 1), 5, g)
        g = torch.where(diff_fam & (vi == 1) & ~same_sec, 4, g)
        g = torch.where(diff_fam & (vi == 1) & same_sec, 3, g)
        del diff_fam
        g = torch.where(same_fam & valid_v & (dv <= 0), 6, g)
        g = torch.where(same_fam & valid_v & (dv > 1) & ~no_intervening, 7, g)
        g = torch.where(same_fam & valid_v & (dv > 1) & no_intervening, 8, g)
        g = torch.where(same_fam & valid_v & (dv == 1) & ~no_intervening, 9, g)
        g = torch.where(same_fam & valid_v & (dv == 1) & no_intervening & ~same_sec, 10, g)
        g = torch.where(same_fam & valid_v & (dv == 1) & no_intervening & same_sec, 11, g)
        del same_fam, valid_v, dv, no_intervening
        # Geometry/style state code in 0..48:
        # indent_rel (0: aligned |dx|<0.015, 1: indented dx>=0.015, 2: outdented dx<=-0.015) * 16
        # + same_look * 8 + same_role * 4 + same_page * 2 + same_sec
        dx = col(x0) - row(x0)
        geom = torch.where(dx >= 0.015, 16, torch.where(dx <= -0.015, 32, 0))
        del dx
        geom = geom + (col(looks) == row(looks)).long() * 8
        geom = geom + (col(roles) == row(roles)).long() * 4
        geom = geom + (col(pages) == row(pages)).long() * 2 + same_sec.long()
        del same_sec
        pref = (col(prefix) - row(prefix)).clamp(-4, 4) + 4
        order_diff = (idx[:, None] - idx).clamp(min=0)
        dist = torch.clamp(torch.log2(order_diff.float() + 1.0).long(), 0, 15)
        del order_diff
        steps = row(anchors) - col(anchors) + ANCHORS - 1
        same = (col(templates) == row(templates)).long()
        return torch.stack([steps, g, geom, pref, dist.expand_as(g), same], dim=-1) + torch.tensor(OFFSETS, device=family.device)


def pair_bias(codes, table, x0, size, scale):
    """Every two nodes' biases on the parent and sibling scores: their codes' rows of the pair tables summed, and the
    left-edge and size differences scaled. Compiled (`compiled`), the codes' rows are gathered and summed in one kernel:
    eager, the gathered (n, n, codes, 2) floats were held at once (a 5,000-node tree's, gigabytes)."""
    bias = F.embedding(codes.int(), table).sum(-2)
    dx = (x0[..., :, None] - x0[..., None, :]).clamp(-1.0, 1.0)
    ds = (size[..., :, None] - size[..., None, :]).clamp(-2.0, 2.0)
    return bias[..., 0] + dx * scale[0, 0] + ds * scale[1, 0], bias[..., 1] + dx * scale[0, 1] + ds * scale[1, 1]


class Construct(nn.Module):
    def __init__(self, d, tree_d=None, layers=3, ffn_mult=4, link_dim=None, opener_d=None):
        super().__init__()
        td = tree_d or d
        self.in_proj = nn.Linear(d, td) if td != d else nn.Identity()
        self.node_role = nn.Embedding(17, td)
        self.node_fam = nn.Embedding(64, td)
        self.node_geom = nn.Linear(4, td)
        self.enclosing = nn.Linear(d, td, bias=False)
        self.opener_proj = nn.Linear(opener_d or d, td, bias=False)
        nn.init.zeros_(self.enclosing.weight)
        nn.init.zeros_(self.opener_proj.weight)
        self.extra_drop = nn.Dropout(0.2)
        self.layers = nn.ModuleList([Layer(td, 8, rotary=True, dropout=0.1, ffn_mult=ffn_mult) for _ in range(layers)])
        self.attn_bias = nn.Embedding(106, self.layers[0].heads)
        nn.init.zeros_(self.attn_bias.weight)
        self.parent, self.sibling = RelationHead(td, spatial_term=False, link_dim=link_dim or td), RelationHead(td, spatial_term=False, link_dim=link_dim or td)
        self.gap = nn.Linear(td, GAPS)
        self.depth_head = nn.Linear(td, 8)
        # Biases on every two nodes: shared template, outline anchor difference, and factored grammar/geometry tables.
        self.same = nn.Parameter(torch.zeros(2))
        self.levels = nn.Embedding(2 * ANCHORS - 1, 2)
        self.grammar_rel = nn.Embedding(12, 2)
        self.geom_rel = nn.Embedding(48, 2)
        self.pref_rel = nn.Embedding(9, 2)
        self.dist_rel = nn.Embedding(16, 2)
        self.cont_scale = nn.Parameter(torch.zeros(2, 2))
        for emb in (self.levels, self.grammar_rel, self.geom_rel, self.pref_rel, self.dist_rel):
            nn.init.zeros_(emb.weight)

    def table(self):
        """The pair tables end to end (the rows `tree_codes` names): outline steps, grammar, geometry, prefixes, distance,
        and a shared template's (none, then `same`)."""
        return torch.cat([self.levels.weight, self.grammar_rel.weight, self.geom_rel.weight, self.pref_rel.weight, self.dist_rel.weight,
                          torch.zeros_like(self.same)[None], self.same[None]])

    def nodes(self, states, heading_states, family, value, prefix, x0, size, roles, valid=None, opener_states=None, codes=None):
        """Each node's state through the tree's layers: its region's, its opener line's, its role's, marker's and
        geometry's, and its enclosing heading's; one tree (n, ...) or a batch of trees (k, n, ...), `valid` their real nodes."""
        node_feat = torch.stack([
            x0.float(),
            size.float(),
            ((family > 0) & (value == 1)).float(),
            prefix.clamp(0, 4).float() / 4.0,
        ], dim=-1)
        extra = self.node_role(roles.clamp(0, 16)) + self.node_fam(family.clamp(0, 63)) + self.node_geom(node_feat) + self.enclosing(heading_states.float())
        if opener_states is not None:
            extra = extra + self.opener_proj(opener_states.float())
        base = self.in_proj(states.float()).to(states.dtype) if not isinstance(self.in_proj, nn.Identity) else states
        states = base + self.extra_drop(extra.to(states.dtype))
        rope = rotary(states.shape[-2], self.layers[0].size, states.device)
        bias = None
        if codes is not None:
            b = self.attn_bias(codes.int()).sum(-2)  # (..., n, n, h)
            bias = b.permute(2, 0, 1)[None] if b.dim() == 3 else b.permute(0, 3, 1, 2)
        for layer in self.layers:
            states = layer(states, valid, rope, attn_bias=bias)
        return states

    def forward(self, states, heading_states, templates, anchors, family, value, prefix, section, x0, size, looks, pages, roles,
                valid=None, codes=None, opener_states=None):
        """Every node's parent and left sibling scores among the nodes and its gap: one tree (n, ...), or a batch of
        trees (k, n, ...), `valid` their real nodes and `codes` their pair codes where kept (`tree_codes`)."""
        if codes is None:
            codes = tree_codes(templates, anchors, family, value, prefix, section, x0, size, looks, pages, roles)
        states = self.nodes(states, heading_states, family, value, prefix, x0, size, roles, valid, opener_states=opener_states, codes=codes)
        p, s = self.parent(states), self.sibling(states)
        p_bias, s_bias = pair_bias(codes, self.table(), x0, size, self.cont_scale)
        return p + p_bias.to(p.dtype), s + s_bias.to(s.dtype), self.gap(states), self.depth_head(states)


BYTE = 8 / 127  # a feature byte's step: the parser's features are bytes on their scales (`doc::scale`), each within ±8
AROUND, MARKER = range(0, 20), range(72, 92)  # the features read again off the lines around a line: its place and type, its marker's
CONTEXT = 4 * (len(AROUND) + len(MARKER)) + 2 + 4  # the two lines before and after, whether the next and previous are on its page, the document's shape


class Context(nn.Module):
    """What Detect reads of each line from the parser's bytes: its own features, those of the two lines before and after it
    in reading order within its document (`AROUND` and `MARKER` of each; -8 past the document's edges), whether the lines
    before and after are on its page, and its document's shape. Made here from each line's own, not copied onto every
    line by the parser: the fit's step and the engine (`context.onnx`, a document at a time) read it the same."""

    def forward(self, own, docs, pages, shape):
        x = own.float() * BYTE
        n = x.shape[0]
        at = torch.arange(n, device=x.device)
        cols = torch.tensor(list(AROUND) + list(MARKER), device=x.device)
        parts = [x]
        for offset in (-1, 1, -2, 2):
            other = (at + offset).clamp(0, n - 1)
            inside = (at + offset >= 0) & (at + offset < n) & (docs[other] == docs)
            parts.append(torch.where(inside[:, None], x[other][:, cols], torch.full_like(x[:, cols], -8.0)))
        for offset in (-1, 1):
            other = (at + offset).clamp(0, n - 1)
            parts.append(((at + offset >= 0) & (at + offset < n) & (docs[other] == docs) & (pages[other] == pages)).float()[:, None])
        parts.append(shape.float()[docs] * BYTE)
        return torch.cat(parts, dim=-1)


class Text(nn.Module):
    """Each line's text vector (`3 * dim` = `[mean, first_token, last_token]`), L2-normalized independently per slice
    where `normalize` is set; a line of no tokens nought."""

    def __init__(self, folder):
        super().__init__()
        settings = json.load(open(os.path.join(folder, "docparse.json"), encoding="utf-8"))
        table = np.fromfile(os.path.join(folder, "embeddings.f32"), dtype="<f4").reshape(settings["vocabulary"], -1)
        self.register_buffer("table", torch.from_numpy(table.copy()), persistent=False)
        self.normalize = bool(settings["normalize"])
        self.dim = table.shape[1]
        self.parts = 3

    def _norm(self, x):
        return x / (x.norm(dim=-1, keepdim=True) + 1e-32) if self.normalize else x

    def forward(self, tokens, lines, counts, drop_mask=None):
        n = counts.shape[0]
        if tokens.shape[0] == 0:
            return torch.zeros(n, 3 * self.dim, device=self.table.device, dtype=self.table.dtype)
        vecs = self.table[tokens.long()]
        if drop_mask is not None:
            w = (~drop_mask).to(vecs.dtype)[:, None]
            vecs = vecs * w
            kept_counts = torch.zeros(n, device=vecs.device, dtype=vecs.dtype).scatter_add(0, lines.long(), w[:, 0])
        else:
            kept_counts = counts.float()
        summed = torch.zeros(n, self.dim, device=vecs.device, dtype=vecs.dtype)
        summed = summed.scatter_add(0, lines.long()[:, None].expand(-1, self.dim), vecs)
        mean = self._norm(summed / kept_counts.clamp(min=1)[:, None])
        ends = counts.long().cumsum(0)
        starts = ends - counts.long()
        has_tok = counts > 0
        t_max = tokens.shape[0] - 1
        first = self.table[tokens[starts.clamp(max=t_max)].long()] * has_tok[:, None].to(self.table.dtype)
        last = self.table[tokens[(ends - 1).clamp(min=0, max=t_max)].long()] * has_tok[:, None].to(self.table.dtype)
        if drop_mask is not None:
            drop_f = drop_mask[starts.clamp(max=t_max)]
            drop_l = drop_mask[(ends - 1).clamp(min=0, max=t_max)]
            first = torch.where(drop_f[:, None], mean, first)
            last = torch.where(drop_l[:, None], mean, last)
        return torch.cat([mean, self._norm(first), self._norm(last)], dim=-1)


class DocParser(nn.Module):
    def __init__(self, own, text, d, row_width=0, order_layers=3, text_parts=3,
                 ffn_mult=4, line_block=LINE_BLOCK, template_layers=2, order_link_dim=None,
                 tree_d=None, tree_layers=3, tree_link_dim=None,
                 detect_pre_layers=1, detect_post_layers=1,
                 tok_seq_dim=0, page_layers=0, order_doc_ctx=False,
                 order_global_layers=0, order_geom=False, order_d=None, has_role_crf=False):
        super().__init__()
        od = order_d or d
        self.context, self.text = Context(), Text(text)
        self.text_parts = text_parts
        self.tok_seq_dim = tok_seq_dim
        self.page_layers = page_layers
        self.order_doc_ctx = order_doc_ctx
        self.order_global_layers = order_global_layers
        self.order_geom = order_geom
        self.order_d = od
        self.has_role_crf = has_role_crf
        self.detect = Detect(own + CONTEXT, text_parts * self.text.dim, d, ffn_mult=ffn_mult, line_block=line_block,
                             pre_layers=detect_pre_layers, post_layers=detect_post_layers,
                             text_raw_dim=self.text.dim, tok_seq_dim=tok_seq_dim, has_role_crf=has_role_crf)
        self.templates = Templates(d, row_width, layers=template_layers, ffn_mult=ffn_mult)
        self.pages = Pages(d, layers=page_layers, ffn_mult=ffn_mult) if page_layers > 0 else None
        self.order = Order(d, order_d=od, layers=order_layers, ffn_mult=ffn_mult, link_dim=order_link_dim,
                           has_doc_ctx=order_doc_ctx, global_layers=order_global_layers, has_geom=order_geom)
        self.headings = Construct(od, tree_d=tree_d, layers=tree_layers, ffn_mult=ffn_mult, link_dim=tree_link_dim, opener_d=d)
        self.bodies = Construct(od, tree_d=tree_d, layers=tree_layers, ffn_mult=ffn_mult, link_dim=tree_link_dim, opener_d=d)


def model_of(saved, text):
    """A fitted checkpoint's model, on the host, over the text model folder its training data was tokenized with (`text`)."""
    state = saved["model"]
    text_dim_file = Text(text).dim
    in_text = state["detect.text.0.weight"].shape[1]
    text_parts = saved.get("text_parts", max(1, in_text // max(1, text_dim_file)))
    tok_seq_dim = saved.get("tok_seq_dim", state["detect.tok_seq.proj.weight"].shape[0] if "detect.tok_seq.proj.weight" in state else 0)
    page_layers = saved.get("page_layers", len({k.split(".")[2] for k in state if k.startswith("pages.encoder.")}))
    order_doc_ctx = saved.get("order_doc_ctx", "order.doc_ctx.1.weight" in state)
    order_global_layers = saved.get("order_global_layers", len({k.split(".")[3] for k in state if k.startswith("order.global_blocks.encoder.")}))
    order_geom = saved.get("order_geom", "order.geom.weight" in state)
    order_d = saved.get("order_d", state["order.fuse.weight"].shape[0] if "order.fuse.weight" in state else None)
    has_role_crf = saved.get("has_role_crf", "detect.role_crf" in state)
    model = DocParser(state["detect.look.0.weight"].shape[1] - CONTEXT, text, saved["width"], saved.get("row_width", 0),
                      order_layers=saved.get("order_layers", 3), text_parts=text_parts,
                      ffn_mult=saved.get("ffn_mult", 4), line_block=saved.get("line_block", LINE_BLOCK),
                      template_layers=saved.get("template_layers", 2), order_link_dim=saved.get("order_link_dim"),
                      tree_d=saved.get("tree_d"), tree_layers=saved.get("tree_layers", 3),
                      tree_link_dim=saved.get("tree_link_dim"),
                      detect_pre_layers=saved.get("detect_pre_layers", 1),
                      detect_post_layers=saved.get("detect_post_layers", 1),
                      tok_seq_dim=tok_seq_dim, page_layers=page_layers, order_doc_ctx=order_doc_ctx,
                      order_global_layers=order_global_layers, order_geom=order_geom, order_d=order_d,
                      has_role_crf=has_role_crf)
    missing, unexpected = model.load_state_dict(state, strict=False)
    if unexpected or any(not (key.endswith((".far", ".depth_head.weight", ".depth_head.bias", ".role_crf", ".role_crf_start")) or key.startswith(("order.role_head.", "order.start_head.", "order.doc_kind_head.", "detect.table_col.", "detect.speaker.", "detect.trans_geom.", "detect.trans_fuse.", "headings.attn_bias.", "bodies.attn_bias."))) for key in missing):
        raise SystemExit(f"the checkpoint does not fit the model: missing {missing}, unexpected {unexpected}")
    return model


# ----------------------------------------------------------------------------------------------- training
def autocast():
    return torch.autocast(DEVICE, dtype=torch.bfloat16)


FLEX = {}  # FlexAttention compiled ("attention", "mask"), where the fit turns it on (`--flex`, with Triton)


def page_mask(p):
    """The pack's FlexAttention block mask (each line seeing its own page's lines), made once and kept on the pack;
    none where FlexAttention is off."""
    if "attention" not in FLEX:
        return None
    if getattr(p, "page_block_mask", None) is None:
        page = p.line_page
        n = page.shape[0]
        # Built block by block (`_compile`): never the line-by-line matrix, which a pack's 48,000 lines would not fit.
        p.page_block_mask = FLEX["mask"](lambda b, h, q, kv: page[q] == page[kv], None, None, n, n, device=page.device, _compile=True)
    return p.page_block_mask


# The lines near enough a line for the line heads' spatial term: within this many places of it on its page, in reading
# order (on the packs' gold, 2026-11-14, 99.74% of successor and predecessor links). Every line of the page stays a
# candidate, scored by its query and key alone beyond the window (with the head's `far` bias): no link is out of reach,
# and the spatial network's cost is fixed a line, not its page's length.
LINE_WINDOW = [8]
ORDER_WINDOW = [16]  # the regions either side, in reading order, an Order pair reads its pair term within (`PairHead`)


def flat_pairs(p):
    """Every two lines of each page of a pack, flat (each line's candidates its page's lines, in order), and each line's
    gold link as a place among them, made on the pack's device once and kept on it: what the flat line links
    (`--link-pairs flat`) read."""
    if getattr(p, "flat", None) is None:
        page = p.line_page.long()
        n = page.shape[0]
        first = torch.ones(n, dtype=torch.bool, device=page.device)
        first[1:] = page[1:] != page[:-1]
        run = torch.cumsum(first.long(), 0) - 1
        start = torch.cummax(torch.where(first, torch.arange(n, device=page.device), 0), 0).values
        length = torch.bincount(run)[run]
        base = torch.cumsum(length, 0) - length
        i = torch.repeat_interleave(torch.arange(n, device=page.device), length)
        j = start[i] + torch.arange(i.shape[0], device=page.device) - base[i]
        pair = lambda gold: torch.where(gold >= 0, base + gold - start, -100)
        p.flat = (i.int(), j.int(), pair(p.successor), pair(p.predecessor))
    return p.flat


UPPER = {}  # each tree size's later-node mask on its device (`upper`)


def upper(n, device):
    """The nodes after each node of an n-node tree: the parent and sibling scores leave them out."""
    key = (n, str(device))
    if key not in UPPER:
        UPPER[key] = torch.ones(n, n, dtype=torch.bool, device=device).triu(1)
    return UPPER[key]


def order_mask(p):
    """Order's block mask over a pack's regions: a region sees the regions of its own document in its block and the
    blocks either side (`BlockLayer`'s window), real ones only; none where FlexAttention is off."""
    if "attention" not in FLEX:
        return None
    if getattr(p, "order_block_mask", None) is None:
        doc, valid, n = p.region_doc, p.region_valid, p.region_valid.shape[0]
        p.order_block_mask = FLEX["mask"](lambda b, h, q, kv: (doc[q] == doc[kv]) & ((q // BLOCK - kv // BLOCK).abs() <= 1) & valid[kv],
                                          None, None, n, n, device=valid.device, _compile=True)
    return p.order_block_mask


def line_states(model, p):
    """The pack's lines' states: Detect's pre-layer across the document stream (2D spatial block-local RoPE attention),
    the stylesheet across each document's templates, then Detect's post-layer across the document stream and
    consecutive-line transition refinement (kept where those stages are fixed)."""
    if p.states is not None:
        return p.states
    features = model.context(p.own, p.line_doc, p.line_page, p.shape).to(torch.bfloat16)
    if model.training and model.detect.training:
        doc_aug = torch.rand(p.docs.shape[0] - 1, device=p.own.device) < 0.35
        line_aug = doc_aug[p.line_doc.long()]
        boxes = torch.where(line_aug[:, None], (p.b + torch.randn_like(p.b) * 0.005).clamp(0.0, 1.0), p.b)
        boxes = torch.stack([boxes[:, 0], boxes[:, 1], torch.maximum(boxes[:, 0], boxes[:, 2]), torch.maximum(boxes[:, 1], boxes[:, 3])], dim=-1)
        features = features + torch.randn_like(features) * (0.08 * line_aug[:, None].to(features.dtype))
        drop_mask = ((torch.rand(p.tokens.shape[0], device=p.tokens.device) < 0.12) & line_aug[p.token_lines.long()]) if p.tokens.shape[0] > 0 else None
        drop_z = ((torch.rand(p.z.shape[0], device=p.z.device) < 0.20) & line_aug)[:, None]
        z = torch.where(drop_z, torch.zeros_like(p.z), p.z)
    else:
        boxes, z, drop_mask = p.b, p.z, None
    texts = model.text(p.tokens, p.token_lines, p.token_counts, drop_mask=drop_mask).to(torch.bfloat16)
    tok_seq = (model.detect.tok_seq(p.tokens, p.token_lines, p.token_counts, model.text.table, drop_mask=drop_mask)
               if model.detect.tok_seq is not None else None)
    u = model.detect.embed(features, texts, boxes, p.anchors, z, tok_seq=tok_seq)
    def mid_fn(x):
        out = model.templates(x, p.templates, p.template_rows, p.template_layout)
        if model.pages is not None:
            out = out + model.pages(x, boxes, p.line_page, p.line_doc)
        return out
    post = model.detect.run_stream(u, boxes, p.line_page, p.line_doc, p.line_pos, mid_fn)
    return model.detect.refine(post, boxes, p.line_page, doc_ids=p.line_doc)


def region_roles_of(model, p, states):
    """The region roles passed into Order and its pair measures: during training, when Detect's line states are
    available, Detect's own predicted region roles (summed marginal probabilities over each region's lines) on half
    the regions so Order and Construct train on realistic Detect predictions rather than 100% oracle roles."""
    roles = p.region_role
    if model.training and states is not None and p.region_lines is not None:
        with torch.no_grad():
            line_logits = model.detect.role(states[p.region_lines]).float()
            line_probs = F.softmax(line_logits, dim=-1).view(-1, CLASSES // 2, 2).sum(dim=-1)
            m = roles.shape[0]
            reg_probs = torch.zeros(m, CLASSES // 2, device=states.device, dtype=torch.float32)
            reg_probs.scatter_add_(0, p.line_region.long()[:, None].expand(-1, CLASSES // 2), line_probs)
            pred_roles = reg_probs[:, 1:].argmax(dim=-1) + 1
            pred_roles = torch.where(p.region_valid & (roles > 0), pred_roles, roles)
            use_pred = torch.rand(m, device=states.device) < 0.5
            roles = torch.where(use_pred, pred_roles, roles)
    return roles


def region_states(model, p, states, roles=None, opener=None, closer=None):
    """The pack's regions' states, Order's (kept where Order is fixed too)."""
    if p.regions is not None:
        return p.regions
    if roles is None:
        roles = region_roles_of(model, p, states)
    return model.order(states, p.region_lines, p.line_region, roles, p.region_valid, p.seen, p.order_places, order_mask(p),
                       opener=opener, closer=closer, doc_ids=getattr(p, "region_doc", None),
                       region_boxes=getattr(p, "region_boxes", None), region_pages=getattr(p, "region_pages", None))


def keep_states(model, p, regions):
    """The fixed stages' outputs kept in the pack in place of their inputs, read once in evaluation mode: the lines'
    states (Detect's and the stylesheet's), or with `regions` the regions' (Order's) and each region's opener state."""
    model.eval()
    with torch.no_grad(), autocast():
        states = line_states(model, p)
        if regions:
            opener, closer = (region_bounds(states[p.region_lines].float(), p.line_region, p.region_valid.shape[0])
                              if p.region_lines is not None and p.region_valid.shape[0] else (None, None))
            p.openers = None if opener is None else opener.to(torch.bfloat16)
            p.regions = region_states(model, p, states, opener=opener, closer=closer).to(torch.bfloat16)
            p.region_lines = p.line_region = p.region_role = p.seen = p.order_places = None
        else:
            p.states = states.to(torch.bfloat16)
        p.own = p.tokens = p.token_lines = p.token_counts = p.shape = p.z = p.b = p.lines = p.templates = p.template_rows = p.template_layout = p.line_pos = None


KERNELS = {}  # the Triton kernels in use (`docparse_kernels`), each checked against its reference first (`check_kernels`)


def spatial_term(head, boxes, i, j):
    """A relation head's spatial term over the pairs (i, j): its small network over the pairs' measures, in one kernel
    where checked (`docparse_kernels.spatial`, nothing a pair kept), else recomputed in the backward pass rather than kept
    (each pair's 64 hidden values, millions of pairs a pack, never held)."""
    if "spatial" in KERNELS:
        return KERNELS["spatial"](head, boxes, i, j)
    return torch.utils.checkpoint.checkpoint(lambda a, b: head.r(measures(a, b)).squeeze(-1), boxes[i], boxes[j], use_reentrant=False)


def check_kernels(model, p):
    """The Triton kernels tried on a pack's own pairs against their references (scores, losses and every gradient within
    a tolerance, and their time): each that agrees and is faster is used, each other left out and said so."""
    try:
        import docparse_kernels as kernels
    except Exception as error:  # no Triton, or the kernels do not build
        print(f"kernels off: {error}", flush=True)
        return
    head, (i, j, successor_pair, _) = model.detect.successor, flat_pairs(p)
    # Whole rows only: the first rows' pairs up to some 200,000, a row cut part-way taken out (its gold could lie past the
    # cut, and the check then compared a row the reference and the kernel each see half of).
    cut = min(int(i.shape[0]), 200000)
    last = int(i[cut - 1])
    cut = int(torch.searchsorted(i[:cut].contiguous(), torch.tensor([last], device=i.device, dtype=i.dtype)).item()) if cut < i.shape[0] else cut
    take = slice(0, max(cut, 1))
    i, j = i[take], j[take]
    near = lambda a, b: float((a - b).abs().max()) <= 1e-3 * max(1.0, float(b.abs().max()))

    def faster(kernel, reference, reps=3):
        """Whether `kernel` (a forward and backward) runs faster than `reference` on the device, each timed after a run."""
        times = []
        for f in (kernel, reference):
            f()
            torch.cuda.synchronize()
            started = time.perf_counter()
            for _ in range(reps):
                f()
            torch.cuda.synchronize()
            times.append(time.perf_counter() - started)
        print(f"  kernel {times[0] / reps * 1000:.1f} ms, reference {times[1] / reps * 1000:.1f} ms", flush=True)
        return times[0] < times[1]
    # The spatial term and its network's gradients.
    try:
        ref = head.r(measures(p.b[i], p.b[j])).squeeze(-1)
        grads_ref = torch.autograd.grad(ref.sum(), list(head.r.parameters()))
        got = kernels.spatial(head, p.b, i, j)
        grads_got = torch.autograd.grad(got.sum(), list(head.r.parameters()))
        parameters = list(head.r.parameters())
        if not (near(got, ref.float()) and all(near(a, b) for a, b in zip(grads_got, grads_ref))):
            print("kernel off: the spatial term disagrees with its reference", flush=True)
        elif faster(lambda: torch.autograd.grad(kernels.spatial(head, p.b, i, j).sum(), parameters),
                    lambda: torch.autograd.grad(spatial_term(head, p.b, i, j).sum(), parameters)):
            KERNELS["spatial"] = kernels.spatial
        else:
            print("kernel off: the spatial term is slower than its reference", flush=True)
    except Exception as error:  # the kernel does not compile or run here: its reference stays
        print(f"kernel off: the spatial term fails: {str(error).splitlines()[0][:200]}", flush=True)
    # The rows' cross-entropy and its gradient, on scores of the pack's own pairs.
    try:
        rows = int(i.max()) + 1
        target = torch.where((successor_pair[:rows] >= 0) & (successor_pair[:rows] < take.stop), successor_pair[:rows], -1)
        w = torch.rand(rows, device=i.device) * (target >= 0)  # as the fit weighs them: a row with no gold none (`share`)
        x = torch.randn(i.shape[0], device=i.device, requires_grad=True)
        ref = row_loss(x, i, target, w)
        (g_ref,) = torch.autograd.grad(ref, x)
        got = kernels.row_loss(x, i, target, w)
        (g_got,) = torch.autograd.grad(got, x)
        if not (near(got, ref) and near(g_got, g_ref)):
            print("kernel off: the rows' cross-entropy disagrees with its reference", flush=True)
        elif faster(lambda: torch.autograd.grad(kernels.row_loss(x, i, target, w), x), lambda: torch.autograd.grad(row_loss(x, i, target, w), x)):
            KERNELS["row_loss"] = kernels.row_loss
        else:
            print("kernel off: the rows' cross-entropy is slower than its reference", flush=True)
    except Exception as error:
        print(f"kernel off: the rows' cross-entropy fails: {str(error).splitlines()[0][:200]}", flush=True)
    print(f"kernels on: {sorted(KERNELS)}", flush=True)

def page_term(r, boxes):
    """A page batch's spatial term over every two of its places: the 18 measures of each two boxes and the head's small
    network over them (`r`). Compiled (`compiled`), measures, hidden units and score fuse into a few kernels."""
    return r(spatial(boxes, boxes)).squeeze(-1)


LINK_PAIRS = ["pages"]  # the line links read page block by page block (`page_links`), or "flat" (`pair_dot` over every pair, `--link-pairs`)


def page_links(heads, states, boxes, paged):
    """The line-link heads (`heads`, by name) read page by page in batched passes: each batch's pages a padded block of
    their lines, its q·k scores one batched product on the tensor cores and its spatial term over every two places of
    the block (`spatial`, recomputed in the backward, not kept), directional invalid links (`j < i` for successor,
    `j > i` for predecessor) and padding masked to -1e4. Each batch and its heads' logits (its real lines against its
    row's places)."""
    out = []
    for batch in paged.batches:
        r = batch.rows.clamp(min=0)
        x, b, width = take(states, r), take(boxes, r).float(), r.shape[1]
        logits = {}
        places = torch.arange(width, device=x.device)
        diff = places[None, :] - places[:, None]
        for name, head in heads.items():
            f = head.q(x) @ head.k(x).transpose(-1, -2) / head.link_dim ** 0.5
            term = torch.utils.checkpoint.checkpoint(page_term, head.r, b, use_reentrant=False)
            if name == "successor":
                near = (diff >= 0) & (diff <= LINE_WINDOW[0])
                forbidden = (~batch.valid[:, None, :]) | (diff < 0)[None]
            else:
                near = (diff <= 0) & (diff >= -LINE_WINDOW[0])
                forbidden = (~batch.valid[:, None, :]) | (diff > 0)[None]
            f = f.float() + torch.where(near, term.float(), head.far.float())
            logits[name] = f.masked_fill(forbidden, -1e4).reshape(-1, width)[batch.valid_at]
        out.append((batch, logits))
    return out

def crop_tree(t, max_nodes):
    """Slice a contiguous `max_nodes`-node window from an oversized tree `t` during training and remap
    local `parent`, `sibling`, and `sibling_from` targets so consolidated statutes never need to be skipped."""
    n = t.valid.shape[1]
    if max_nodes <= 0 or n <= max_nodes:
        return t
    k = t.valid.shape[0]
    if k == 1:
        real_len = int(t.valid[0].sum().item())
        lo = int(torch.randint(0, max(1, real_len - max_nodes + 1), ()).item()) if real_len > max_nodes else 0
    else:
        lo = int(torch.randint(0, n - max_nodes + 1, ()).item())
    hi = lo + max_nodes
    q = copy.copy(t)
    q.nodes = t.nodes[:, lo:hi]
    q.valid = t.valid[:, lo:hi]
    q.enclosing = t.enclosing[:, lo:hi]
    q.inputs = tuple(inp[:, lo:hi] for inp in t.inputs)
    q.gap = t.gap[:, lo:hi]
    q.partial = t.partial
    q.codes = None

    def remap(idx):
        inside = (idx >= lo) & (idx < hi)
        return torch.where(inside, idx - lo, torch.full_like(idx, -100))

    q.parent = remap(t.parent[:, lo:hi])
    q.sibling = remap(t.sibling[:, lo:hi])
    sf = t.sibling_from[:, lo:hi]
    q.sibling_from = torch.where(q.sibling >= 0, (sf - lo).clamp(min=0, max=max_nodes - 1), torch.full_like(sf, -100))
    return q


def run(model, p, heads):
    """The pack's outputs for `heads` (those its gold has, `heads`): the line heads' (role, flag, table-column and speaker
    logits, each page batch's link logits), the region heads' pair scores, starts and document kinds, and the trees'
    (parent, sibling, gap), each stage read once."""
    heads = heads & p.has
    out = {"heads": heads}
    states = None if p.regions is not None else line_states(model, p)
    if heads & LINES:
        # The role and flag heads in one product (their weights stacked; the checkpoint and the export keep them apart).
        both = F.linear(states, torch.cat([model.detect.role.weight, model.detect.flags.weight]), torch.cat([model.detect.role.bias, model.detect.flags.bias])).float()
        out["role"], out["flags"] = both[:, :CLASSES], both[:, CLASSES:]
        if "table_col" in heads:
            out["table_col"] = model.detect.table_col(states).float()
        if "speaker" in heads:
            out["speaker"] = model.detect.speaker(states).squeeze(-1).float()
        links = {name: getattr(model.detect, name) for name in ("successor", "predecessor") if name in heads}
        if links and LINK_PAIRS[0] == "flat" and "attention" in FLEX:
            # Compiled, the pairs flat: each pair's product and spatial term read straight off the lines (Inductor
            # gathers inside its kernels), one call for every page, no loop over the pages' batches.
            x = states
            for name, head in links.items():
                q, k = head.q(x), head.k(x)
                lp_i, lp_j = flat_pairs(p)[:2]
                near = (lp_i.long() - lp_j.long()).abs() <= LINE_WINDOW[0]
                out[f"flat_{name}"] = pair_dot(q, k, lp_i, lp_j) / head.link_dim ** 0.5 + torch.where(near, spatial_term(head, p.b, lp_i, lp_j), head.far)
        elif links:
            out["links"] = page_links(links, states, p.b, p.lines)
    if heads - LINES:
        roles = None if p.regions is not None else region_roles_of(model, p, states)
        if states is not None and p.region_lines is not None and p.region_valid.shape[0]:
            opener, closer = region_bounds(states[p.region_lines].float(), p.line_region, p.region_valid.shape[0])
            regions = region_states(model, p, states, roles, opener=opener, closer=closer)
        else:
            regions = region_states(model, p, states, roles)
            opener = getattr(p, "openers", None)
        if model.training and REGION_NOISE[0] > 0.0:
            regions = F.dropout(regions, p=REGION_NOISE[0], training=True)
            if opener is not None:
                opener = F.dropout(opener, p=REGION_NOISE[0], training=True)
        out["region_role"] = model.order.role_head(regions).float()
        out["region_start"] = model.order.start_head(regions).squeeze(-1).float()
        if "doc_kind" in heads:
            out["region_doc_kind"] = model.order.doc_kind_head(regions).float()
        measured = pair_measures(p, roles) if PAIRS.keys() & heads else None
        for name in PAIRS.keys() & heads:
            out[name] = getattr(model.order, PAIRS[name])(regions, (p.pair_i, p.pair_j, measured))
        for name, construct in (("heading", model.headings), ("body", model.bodies)):
            if name in heads:
                out_trees = []
                for t in getattr(p, name):
                    used = crop_tree(t, MAX_BODY_NODES[0]) if (model.training and name == "body" and MAX_BODY_NODES[0] > 0 and t.valid.shape[1] > MAX_BODY_NODES[0]) else t
                    scores = construct(take(regions, used.nodes), torch.where((used.enclosing >= 0)[..., None], take(regions, used.enclosing.clamp(min=0)), 0),
                                       *used.inputs, valid=used.valid, codes=used.codes,
                                       opener_states=None if opener is None else take(opener, used.nodes))
                    out_trees.append((used, scores))
                out[name] = out_trees
    return out


def link_loss(f, gold, w):
    return (F.cross_entropy(f, gold, ignore_index=-100, reduction="none") * w).sum()


# A line starting a constituent document weighed this many times a line that does not (`--start-weight`). Starts are
# rare (277 in 120 hand-gold development documents) and read unweighed the head fired on 72 (2026-11-13, 32 right);
# with gold starts the document layer went from 0.15 to 0.95.
START_WEIGHT = [3.0]
REGION_NOISE = [0.0]
DROP_TABLE_COL = [False]
MASK_OFFICIAL_NEGATIVES = [False]
STITCH_PROB = [0.0]
MAX_BODY_NODES = [0]


def two_way(flag, gold, w, positive=1.0):
    weight = None if positive == 1.0 else torch.tensor([1.0, positive], device=flag.device, dtype=flag.dtype)
    return (F.cross_entropy(torch.stack([torch.zeros_like(flag), flag], dim=1), gold, weight=weight, ignore_index=-100, reduction="none") * w).sum()


def official_missing_mask(p):
    """Per-line boolean mask (N, CLASSES) suppressing negative penalties on unannotated official-statute classes
    (quote, list_item, table; plus page_label when missing on that document) when `--mask-official-negatives` is set."""
    n = p.role.shape[0]
    if not MASK_OFFICIAL_NEGATIVES[0] or n == 0 or getattr(p, "line_doc", None) is None:
        return None
    with torch.no_grad():
        docs = p.line_doc.long()
        d_cnt = int(docs.max().item()) + 1
        reg = torch.where(p.role >= 0, p.role // 2, -1)
        has_prov = torch.zeros(d_cnt, dtype=torch.int32, device=p.role.device).scatter_add(0, docs, (reg == 16).int()) > 0
        if not has_prov.any():
            return None
        has_tql = torch.zeros(d_cnt, dtype=torch.int32, device=p.role.device).scatter_add(
            0, docs, ((reg == 2) | (reg == 4) | (reg == 6)).int()
        ) > 0
        has_pg = torch.zeros(d_cnt, dtype=torch.int32, device=p.role.device).scatter_add(0, docs, (reg == 12).int()) > 0
        off_doc = has_prov & (~has_tql)
        if not off_doc.any():
            return None
        suppress_tql = (off_doc[docs] & (p.role >= 0)).to(torch.uint8)
        suppress_pg = ((off_doc & (~has_pg))[docs] & (reg == 11)).to(torch.uint8)
        mask = torch.zeros(n, CLASSES, dtype=torch.uint8, device=p.role.device)
        for cls_r in (2, 4, 6):
            mask[:, 2 * cls_r] |= suppress_tql
            mask[:, 2 * cls_r + 1] |= suppress_tql
        mask[:, 12 * 2] |= suppress_pg
        mask[:, 12 * 2 + 1] |= suppress_pg
        g = p.role.clamp(min=0)
        mask.scatter_(1, g[:, None], 0)
        return mask.bool()


def role_loss(role, gold, free, w, neg_mask=None):
    """Each line's role against its gold; a line `free` against any of `UNMARKED`, opening or not as the gold says, leaning to text:
    with nothing holding it to text a plain paragraph drifts to a list item. Also supervises the factored region-type marginal
    and opening probability that `reader.rs` (`marginal`, `vote`) decodes directly."""
    masked_role = role.masked_fill(neg_mask, -1e4) if neg_mask is not None else role
    log = F.log_softmax(masked_role, dim=1)
    g = gold.clamp(min=0)
    allowed = log.gather(1, torch.stack([region * 2 + g % 2 for region in UNMARKED], dim=1))
    held = torch.where(free, torch.logsumexp(allowed, dim=1) + TEXT_PULL * allowed[:, 0], log.gather(1, g[:, None])[:, 0])
    paired = log.view(-1, CLASSES // 2, 2)
    region_log = torch.logsumexp(paired, dim=2)
    open_log = torch.logsumexp(paired[:, 1:, :], dim=1)
    region_held = torch.where(free, torch.logsumexp(region_log[:, list(UNMARKED)], dim=1) + TEXT_PULL * region_log[:, UNMARKED[0]],
                              region_log.gather(1, (g // 2)[:, None])[:, 0])
    open_held = open_log.gather(1, (g % 2)[:, None])[:, 0]
    reg = g // 2
    focus = torch.ones_like(w)
    focus = torch.where((~free) & ((reg == 2) | (reg == 4) | (reg == 10)), 1.2, focus)
    focus = torch.where((~free) & ((reg == 5) | (reg == 7) | (reg == 15)), 1.35, focus)
    focus = torch.where((~free) & ((reg == HEADING) | (reg == 12) | (reg == 16)), 1.7, focus)
    return -((held + 0.25 * (region_held + open_held)) * w * focus).sum()


def crf_role_loss(emissions, gold, free, w, pages, docs, trans, start_scores, neg_mask=None):
    """Per-page linear-chain CRF NLL over `(region, opens)` emissions (`34 x 34` transitions),
    marginalizing `UNMARKED` when `free` and all states when `gold == -100`."""
    n = emissions.shape[0]
    if n == 0:
        return emissions.sum() * 0.0
    emit_all = emissions.float().masked_fill(neg_mask, -1e4) if neg_mask is not None else emissions.float()
    max_pg = int(pages.max().item()) + 1
    page_keys = docs.long() * max_pg + pages.long()
    _, pg_counts = torch.unique_consecutive(page_keys, return_counts=True)
    pg_offsets = torch.cat([pg_counts.new_zeros(1), pg_counts.cumsum(0)[:-1]])
    pg_idx = torch.repeat_interleave(torch.arange(pg_counts.shape[0], device=emissions.device), pg_counts)
    pos_in_pg = torch.arange(n, device=emissions.device) - pg_offsets[pg_idx]
    chunk_keys = page_keys * 1024 + (pos_in_pg // 64)
    _, counts = torch.unique_consecutive(chunk_keys, return_counts=True)
    num_pages = counts.shape[0]
    max_len = int(counts.max().item())
    offsets = torch.cat([counts.new_zeros(1), counts.cumsum(0)[:-1]])
    page_idx = torch.repeat_interleave(torch.arange(num_pages, device=emissions.device), counts)
    pos = torch.arange(n, device=emissions.device) - offsets[page_idx]
    flat = page_idx * max_len + pos

    emit = emit_all.new_zeros(num_pages * max_len, CLASSES)
    emit[flat] = emit_all
    emit = emit.view(num_pages, max_len, CLASSES)

    valid = torch.zeros(num_pages * max_len, dtype=torch.bool, device=emissions.device)
    valid[flat] = True
    valid = valid.view(num_pages, max_len)

    pg_gold = torch.full((num_pages * max_len,), -100, dtype=torch.long, device=emissions.device)
    pg_gold[flat] = gold.long()
    pg_gold = pg_gold.view(num_pages, max_len)

    pg_free = torch.zeros(num_pages * max_len, dtype=torch.bool, device=emissions.device)
    pg_free[flat] = free
    pg_free = pg_free.view(num_pages, max_len)

    pg_w = emit_all.new_zeros(num_pages * max_len)
    pg_w[flat] = w.float()
    pg_w = pg_w.view(num_pages, max_len)

    with torch.no_grad():
        is_ign = (~valid) | (pg_gold < 0)
        cls_idx = torch.arange(CLASSES, device=emissions.device)
        g_pos = pg_gold.clamp(min=0)
        exact = (cls_idx[None, None, :] == g_pos[:, :, None]) & (~pg_free[:, :, None]) & (~is_ign[:, :, None])
        parity = g_pos % 2
        unmarked_mask = torch.zeros(CLASSES, dtype=torch.bool, device=emissions.device)
        for r in UNMARKED:
            unmarked_mask[2 * r] = True
            unmarked_mask[2 * r + 1] = True
        free_mask = unmarked_mask[None, None, :] & ((cls_idx % 2)[None, None, :] == parity[:, :, None]) & pg_free[:, :, None] & (~is_ign[:, :, None])
        allowed = exact | free_mask | is_ign[:, :, None]
        if neg_mask is not None:
            pg_neg = torch.zeros(num_pages * max_len, CLASSES, dtype=torch.bool, device=emissions.device)
            pg_neg[flat] = neg_mask
            allowed = allowed & (~pg_neg.view(num_pages, max_len, CLASSES) | (~is_ign[:, :, None]))

    tf = trans.float()
    sb = start_scores.float()
    gold_emit = emit.masked_fill(~allowed, -1e9)
    alpha = sb[None, :] + emit[:, 0, :]
    alpha_g = sb[None, :] + gold_emit[:, 0, :]
    for t in range(1, max_len):
        vt = valid[:, t:t + 1]
        step = torch.logsumexp(alpha[:, :, None] + tf[None, :, :], dim=1) + emit[:, t, :]
        step_g = torch.logsumexp(alpha_g[:, :, None] + tf[None, :, :], dim=1) + gold_emit[:, t, :]
        alpha = torch.where(vt, step, alpha)
        alpha_g = torch.where(vt, step_g, alpha_g)

    log_z = torch.logsumexp(alpha, dim=1)
    log_g = torch.logsumexp(alpha_g, dim=1)
    labeled = ~is_ign
    cnt = labeled.float().sum(dim=1)
    page_w = (pg_w * labeled.float()).sum(dim=1) / cnt.clamp(min=1.0)
    return ((log_z - log_g).clamp(min=0.0) * torch.where(cnt > 0, page_w, 0.0)).sum()


def stitch_pack(p, prob):
    """Training-only augmentation: randomly merge adjacent documents inside a pack into a synthetic
    multi-document bundle with contiguous physical pages and `start = 1` at document seams."""
    if prob <= 0.0 or p.k < 2 or float(torch.rand((), device=p.own.device)) >= prob:
        return p
    d_cnt = p.k
    pairs = min(2, max(1, d_cnt // 3))
    merged_flags = [False] * (d_cnt - 1)
    picks = torch.randperm(d_cnt - 1, device="cpu").tolist()
    chosen = []
    for idx in picks:
        if len(chosen) >= pairs:
            break
        left_ok = idx == 0 or not merged_flags[idx - 1]
        right_ok = idx + 1 >= len(merged_flags) or not merged_flags[idx + 1]
        if left_ok and right_ok and not merged_flags[idx]:
            merged_flags[idx] = True
            chosen.append(idx)
    if not chosen:
        return p
    q = copy.copy(p)
    q.page_block_mask = None
    q.order_block_mask = None
    q.states = None
    q.regions = None
    q.line_doc = p.line_doc.clone()
    q.line_pos = p.line_pos.clone()
    q.orig_line_page = p.line_page
    q.line_page = p.line_page.clone()
    q.start = p.start.clone()
    has_reg_doc = getattr(p, "region_doc", None) is not None and getattr(p, "region_pages", None) is not None
    if has_reg_doc:
        q.region_doc = p.region_doc.clone()
        q.region_pages = p.region_pages.clone()
    if getattr(p, "order_places", None) is not None:
        q.order_places = p.order_places.clone()
    q.region_start = p.region_start.clone() if getattr(p, "region_start", None) is not None else None
    w = copy.copy(p.w)
    w.start = p.w.start.clone()
    w.region_start = p.w.region_start.clone() if getattr(p.w, "region_start", None) is not None else None
    q.w = w

    merged_pairs = []
    for d in sorted(chosen):
        a, b = d, d + 1
        m_a = q.line_doc == a
        m_b = q.line_doc == b
        if not (m_a.any() and m_b.any()):
            continue
        merged_pairs.append((a, b))
        len_a = int(m_a.sum().item())
        max_pg_a = int(q.line_page[m_a].max().item()) + 1
        q.line_pos[m_b] = q.line_pos[m_b] + len_a
        q.line_page[m_b] = q.line_page[m_b] + max_pg_a
        q.line_doc[m_b] = a
        first_b = int(torch.nonzero(m_b, as_tuple=False)[0].item())
        q.start[first_b] = 1
        if float(w.start[first_b]) == 0.0:
            pos_w = float(w.start[m_b].mean().clamp(min=1e-4))
            w.start[first_b] = pos_w
        if has_reg_doc:
            rm_a = q.region_doc == a
            rm_b = q.region_doc == b
            if rm_a.any() and rm_b.any():
                if getattr(q, "order_places", None) is not None:
                    base_place = int(q.order_places[rm_a].max().item()) + 1
                    q.order_places[rm_b] = q.order_places[rm_b] + base_place
                q.region_pages[rm_b] = torch.where(q.region_pages[rm_b] >= 0, q.region_pages[rm_b] + max_pg_a, q.region_pages[rm_b])
                q.region_doc[rm_b] = a
                if q.region_start is not None:
                    rb_valid = rm_b & q.region_valid
                    if rb_valid.any():
                        first_rb = int(torch.nonzero(rb_valid, as_tuple=False)[0].item())
                        q.region_start[first_rb] = 1
                        if w.region_start is not None and float(w.region_start[first_rb]) == 0.0:
                            w.region_start[first_rb] = float(w.region_start[rb_valid].mean().clamp(min=1e-4))

    if has_reg_doc and getattr(p, "seen", None) is not None and getattr(p, "region_valid", None) is not None and p.region_valid.shape[0] > 0:
        count = p.seen.shape[0]
        rv = q.region_valid.view(count, BLOCK)
        owner = q.region_doc.view(count, BLOCK)[:, 0]
        same_prev = torch.zeros(count, dtype=torch.bool, device=rv.device)
        same_prev[1:] = owner[1:] == owner[:-1]
        same_next = torch.zeros(count, dtype=torch.bool, device=rv.device)
        same_next[:-1] = owner[:-1] == owner[1:]
        prev_rv = torch.cat([rv.new_zeros(1, BLOCK), rv[:-1]], dim=0) & same_prev[:, None]
        next_rv = torch.cat([rv[1:], rv.new_zeros(1, BLOCK)], dim=0) & same_next[:, None]
        q.seen = torch.cat([prev_rv, rv, next_rv], dim=1)

    if merged_pairs and getattr(p, "template_layout", None) is not None:
        at_old, valid_old, flat_old = p.template_layout
        row_lists = [at_old[r][valid_old[r]] for r in range(min(p.k, at_old.shape[0]))]
        merged_b = set()
        for a, b in merged_pairs:
            if b < len(row_lists):
                row_lists[a] = torch.cat([row_lists[a], row_lists[b]], dim=0)
                merged_b.add(b)
        kept_rows = [row_lists[r] for r in range(len(row_lists)) if r not in merged_b and row_lists[r].numel() > 0]
        if kept_rows:
            max_w = max(int(r.numel()) for r in kept_rows)
            new_at = at_old.new_zeros(len(kept_rows), max_w)
            new_valid = valid_old.new_zeros(len(kept_rows), max_w)
            for r_idx, vals in enumerate(kept_rows):
                new_at[r_idx, :vals.numel()] = vals
                new_valid[r_idx, :vals.numel()] = True
            new_flat = torch.nonzero(new_valid.reshape(-1), as_tuple=False).squeeze(-1).to(flat_old.dtype)
            q.template_layout = (new_at, new_valid, new_flat)
    return q


def region_role_loss(logits, p):
    """Order's document-level region role head supervised across all packs: exact gold role where known, and marginal
    UNMARKED (`text`, `list_item`, `quote` with `TEXT_PULL`) on partial packs' unmarked body regions."""
    if getattr(p, "region_role", None) is None:
        return torch.tensor(0.0, device=logits.device)
    valid = p.region_valid & (p.region_role > 0)
    log = F.log_softmax(logits.float(), dim=-1)
    g = p.region_role.clamp(min=0).long()
    has_partial = any(t.partial.any() for t in getattr(p, "body", None) or ())
    if has_partial and getattr(p, "free", None) is not None and getattr(p, "region_lines", None) is not None:
        reg_free = torch.zeros(g.shape[0], dtype=torch.int32, device=logits.device)
        reg_free.scatter_reduce_(0, p.line_region.long(), p.free[p.region_lines].int(), reduce="amax", include_self=False)
        unmarked_log = torch.logsumexp(log[:, list(UNMARKED)], dim=-1) + TEXT_PULL * log[:, UNMARKED[0]]
        held = torch.where(reg_free > 0, unmarked_log, log.gather(1, g[:, None])[:, 0])
        not_free = reg_free == 0
    else:
        held = log.gather(1, g[:, None])[:, 0]
        not_free = torch.ones(g.shape[0], dtype=torch.bool, device=logits.device)
    reg_focus = torch.ones_like(held)
    reg_focus = torch.where(not_free & ((g == 2) | (g == 4) | (g == 10)), 1.2, reg_focus)
    reg_focus = torch.where(not_free & ((g == 5) | (g == 7) | (g == 15)), 1.35, reg_focus)
    reg_focus = torch.where(not_free & ((g == HEADING) | (g == 12) | (g == 16)), 1.7, reg_focus)
    return -(held * p.w.goes_on * valid.float() * reg_focus).sum()


def tree_loss(name, p, s, g, parent, sibling, sibling_from, gap, upper, depth=None, partial=None):
    """A batch of trees' losses, each the sum over its trees of their means over the nodes their gold answers (-100
    none): each node's parent, its gap, its left sibling (one of `sibling_from..=sibling`), and optional auxiliary depth."""
    mean = lambda loss, known: (loss / known.sum(-1, keepdim=True).clamp(min=1)).sum()
    ce = lambda f, gold, **kw: F.cross_entropy(f.flatten(0, 1), gold.flatten(), ignore_index=-100, reduction="none", **kw).view_as(gold)
    known = sibling != -100
    log = F.log_softmax(s.float().masked_fill(upper, -1e4), dim=-1)
    cols = torch.arange(log.shape[-1], device=log.device)
    among = ((cols >= sibling_from[..., None]) & (cols <= sibling[..., None])) | ~known[..., None]
    left = torch.where(known, -torch.logsumexp(log.masked_fill(~among, float("-inf")), dim=-1), 0.0)
    out = {f"{name}_parent": mean(ce(p.float().masked_fill(upper, -1e4), parent), parent != -100),
           f"{name}_gap": mean(ce(g.float(), gap, label_smoothing=0.01), gap != -100), f"{name}_sibling": mean(left, known)}
    if depth is not None:
        idx = torch.arange(parent.shape[-1], device=parent.device)
        p_known = parent != -100
        par = parent.clamp(min=0)
        is_child = p_known & (parent < idx)
        gold_d = torch.zeros_like(parent)
        for _ in range(7):
            gold_d = torch.where(is_child, (gold_d.gather(-1, par) + 1).clamp(max=7), 0)
        valid_d = p_known if partial is None else (p_known & (~partial[:, None]))
        out[f"{name}_depth"] = 0.4 * mean(ce(depth.float(), torch.where(valid_d, gold_d, -100)), valid_d)
    return out


def distill_loss(student_out, teacher_out, p, temp=2.0):
    """KL distillation from a frozen wider teacher (`--distill`) across role, flags, links, region pairs, and trees."""
    t2 = temp * temp
    kl = lambda s, t, mask=None: F.kl_div(F.log_softmax(s.float() / temp, dim=-1), F.softmax(t.detach().float() / temp, dim=-1), reduction="none").sum(-1)
    total = torch.tensor(0.0, device=DEVICE)
    if "role" in student_out and "role" in teacher_out:
        total = total + (kl(student_out["role"], teacher_out["role"]) * p.w.role).sum() * t2
        s_f, t_f = student_out["flags"].float(), teacher_out["flags"].detach().float()
        for col, name in enumerate(("marked", "start")):
            if name in student_out["heads"]:
                total = total + (F.binary_cross_entropy_with_logits(s_f[:, col], torch.sigmoid(t_f[:, col]), reduction="none") * getattr(p.w, name)).sum()
    if "links" in student_out and "links" in teacher_out:
        for (batch, s_l), (_, t_l) in zip(student_out["links"], teacher_out["links"]):
            for name in s_l:
                total = total + (kl(s_l[name], t_l[name]) * getattr(batch, f"w_{name}")).sum() * t2
    if "region_role" in student_out and "region_role" in teacher_out:
        total = total + (kl(student_out["region_role"], teacher_out["region_role"]) * p.w.goes_on * p.region_valid.float()).sum() * t2
    if "region_start" in student_out and "region_start" in teacher_out and getattr(p, "region_start", None) is not None:
        total = total + 0.5 * (F.binary_cross_entropy_with_logits(student_out["region_start"].float(), torch.sigmoid(teacher_out["region_start"].detach().float()), reduction="none") * p.w.region_start * (p.region_start >= 0).float()).sum()
    if "region_doc_kind" in student_out and "region_doc_kind" in teacher_out and getattr(p, "region_doc_kind", None) is not None:
        total = total + 0.5 * (kl(student_out["region_doc_kind"], teacher_out["region_doc_kind"]) * p.w.region_doc_kind * (p.region_doc_kind >= 0).float()).sum() * t2
    if "table_col" in student_out and "table_col" in teacher_out:
        total = total + 0.5 * (kl(student_out["table_col"], teacher_out["table_col"]) * p.w.table_col * (p.table_col >= 0).float()).sum() * t2
    if "speaker" in student_out and "speaker" in teacher_out:
        total = total + 0.5 * (F.binary_cross_entropy_with_logits(student_out["speaker"].float(), torch.sigmoid(teacher_out["speaker"].detach().float()), reduction="none") * p.w.speaker * (p.speaker >= 0).float()).sum()
    for name in ("heading", "body"):
        if name in student_out and name in teacher_out:
            for (t, s_tup), (_, t_tup) in zip(student_out[name], teacher_out[name]):
                if s_tup is None or t_tup is None:
                    continue
                if s_tup[0].shape[:2] != t_tup[0].shape[:2]:
                    continue
                sp, ss, sg = s_tup[:3]
                tp, ts, tg = t_tup[:3]
                later = upper(t.valid.shape[1], t.valid.device)
                known_p = (t.parent != -100).float()
                known_s = (t.sibling != -100).float()
                known_g = (t.gap != -100).float()
                mean = lambda loss, k: (loss * k / k.sum(-1, keepdim=True).clamp(min=1)).sum() * t2
                total = total + mean(kl(sp.float().masked_fill(later, -1e4), tp.float().masked_fill(later, -1e4)), known_p)
                total = total + mean(kl(ss.float().masked_fill(later, -1e4), ts.float().masked_fill(later, -1e4)), known_s)
                total = total + mean(kl(sg, tg), known_g)
    return 0.5 * total


def losses(out, p, model=None):
    """Each head's loss over the pack: the sum over its documents of each one's mean."""
    heads, parts = out["heads"], {}
    if "role" in heads:
        neg_mask = official_missing_mask(p)
        unary = role_loss(out["role"], p.role, p.free, p.w.role, neg_mask=neg_mask)
        if model is not None and getattr(model.detect, "role_crf", None) is not None:
            crf = crf_role_loss(out["role"], p.role, p.free, p.w.role, p.line_page, p.line_doc,
                                model.detect.role_crf, model.detect.role_crf_start, neg_mask=neg_mask)
            parts["role"] = 0.5 * unary + 0.5 * crf
        else:
            parts["role"] = unary
    for column, name in enumerate(("marked", "start")):
        if name in heads:
            w_flag = START_WEIGHT[0] if name == "start" else 1.2
            parts[name] = two_way(out["flags"][:, column], getattr(p, name), getattr(p.w, name), w_flag)
    if "table_col" in out and not DROP_TABLE_COL[0]:
        parts["table_col"] = 1.5 * (F.cross_entropy(out["table_col"], p.table_col, ignore_index=-100, reduction="none") * p.w.table_col).sum()
    if "speaker" in out:
        parts["speaker"] = 1.5 * two_way(out["speaker"], p.speaker, p.w.speaker, 6.0)
    for name in ("successor", "predecessor"):
        if name in heads:
            if f"flat_{name}" in out:
                lp_i, _, successor_pair, predecessor_pair = flat_pairs(p)
                parts[name] = 1.25 * row_loss(out[f"flat_{name}"], lp_i, successor_pair if name == "successor" else predecessor_pair, getattr(p.w, name))
            else:
                parts[name] = 1.25 * sum(link_loss(f[name], getattr(batch, name), getattr(batch, f"w_{name}")) for batch, f in out["links"])
    for name in PAIRS.keys() & heads:
        w_pair = 2.2 if name == "goes_on" else 1.0
        parts[name] = w_pair * row_loss(out[name], p.pair_i, getattr(p, f"{name}_pair"), getattr(p.w, name))
    if "region_role" in out:
        parts["region_role"] = 0.85 * region_role_loss(out["region_role"], p)
    if "region_start" in out and getattr(p, "region_start", None) is not None:
        parts["region_start"] = 1.5 * two_way(out["region_start"], p.region_start, p.w.region_start, 4.0)
    if "region_doc_kind" in out and getattr(p, "region_doc_kind", None) is not None:
        parts["region_doc_kind"] = 1.5 * (F.cross_entropy(out["region_doc_kind"], p.region_doc_kind, ignore_index=-100, reduction="none") * p.w.region_doc_kind).sum()
    for name in ("heading", "body"):
        if name in heads:
            w_tree = 1.65 if name == "heading" else 1.2
            for t, scores in out[name]:
                if scores is None:
                    continue
                depth = scores[3] if len(scores) > 3 else None
                for key, value in tree_loss(name, *scores[:3], t.parent, t.sibling, t.sibling_from, t.gap, upper(t.valid.shape[1], t.valid.device), depth=depth, partial=t.partial).items():
                    parts[key] = parts[key] + w_tree * value if key in parts else w_tree * value
    return parts


class Tally:
    """Heads' counts (right, total), summed on the device and read once (`read`)."""

    def __init__(self):
        self.counts = {}

    def add(self, name, right, total):
        c = self.counts.setdefault(name, [0, 0])
        c[0], c[1] = c[0] + right, c[1] + total

    def count(self, name, guess, gold, own=None):
        """A head's guesses against its gold (-100 none); with `own` (each place's own index), also on the places whose
        gold points past themselves (`<name>_links`)."""
        keep = gold != -100
        self.add(name, ((guess == gold) & keep).sum(), keep.sum())
        if own is not None:
            real = keep & (gold != own)
            self.add(f"{name}_links", ((guess == gold) & real).sum(), real.sum())

    def read(self):
        if not self.counts:
            return {}
        values = torch.stack([torch.as_tensor(v, device=DEVICE).double() for c in self.counts.values() for v in c]).cpu().tolist()
        return {name: (values[2 * i], values[2 * i + 1]) for i, name in enumerate(self.counts)}


def count_tree(tally, name, p, s, g, t):
    """A batch of trees' heads' accuracies, and apart those of the golds that give their bodies partly (`partial_`, out
    of the mean); a left sibling read right where it is one of the nodes its gold allows."""
    cols = torch.arange(t.valid.shape[1], device=p.device)
    later = upper(t.valid.shape[1], t.valid.device)
    parent, sibling = p.masked_fill(later, -1e4).argmax(-1), s.masked_fill(later, -1e4).argmax(-1)
    for prefix, held in (("", None), ("partial_", t.partial[:, None])):
        only = (lambda gold: gold) if held is None else (lambda gold: torch.where(held, gold, -100))
        tally.count(f"{prefix}{name}_parent", parent, only(t.parent), own=cols)
        tally.count(f"{prefix}{name}_gap", g.argmax(-1), only(t.gap))
        hi, lo = only(t.sibling), t.sibling_from
        keep = hi != -100
        right, real = keep & (sibling >= lo) & (sibling <= hi), keep & (lo != cols)
        tally.add(f"{prefix}{name}_sibling", right.sum(), keep.sum())
        tally.add(f"{prefix}{name}_sibling_links", (right & real).sum(), real.sum())


def evaluate(model, packs, heads):
    """Each of `heads` read on development's packs, the gold's regions and roles given to the later stages, its
    accuracy counted on the device and read once; and the heading openings' F1."""
    model.eval()
    tally = Tally()
    # no_grad, not inference_mode: what evaluation makes first and caches (rotary angles, the sparse layers' pruned weights)
    # is read by the training steps after it, and an inference tensor may never be saved for a backward.
    with torch.no_grad(), autocast():
        for p in packs:
            p = p if p.resident else moved(p, DEVICE)
            out = run(model, p, heads - {"predecessor"})
            if "role" in out:
                guess = out["role"].argmax(1)
                tally.count("role", guess, p.role_named)
                tally.count("marked", (out["flags"][:, 0] > 0).long(), p.marked)
                opening, guessed = p.role == HEADING * 2 + 1, guess == HEADING * 2 + 1
                tally.add("openings", (guessed & opening).sum(), opening.sum())
                tally.add("openings_guessed", (guessed & (p.role != -100)).sum(), 0)
            if "table_col" in out and getattr(p, "table_col", None) is not None:
                tally.count("table_col", out["table_col"].argmax(1), p.table_col)
            if "speaker" in out and getattr(p, "speaker", None) is not None:
                keep = p.speaker != -100
                pred = (out["speaker"] > 0) & keep
                gold = (p.speaker == 1) & keep
                tally.add("spk_tp", (pred & gold).sum(), gold.sum())
                tally.add("spk_pred", pred.sum(), 0)
            if "flat_successor" in out:
                n = p.successor.shape[0]
                tally.count("successor", row_choice(out["flat_successor"], *flat_pairs(p)[:2], n), p.successor, own=torch.arange(n, device=p.successor.device))
            for batch, f in out.get("links", ()):
                tally.count("successor", f["successor"].argmax(1), batch.successor, own=batch.own)
            m = p.region_valid.shape[0]
            for name in PAIRS.keys() & out.keys():
                tally.count(name, row_choice(out[name], p.pair_i, p.pair_j, m), getattr(p, name), own=torch.arange(m, device=p.region_valid.device))
            if "region_start" in out and getattr(p, "region_start", None) is not None:
                keep = p.region_start != -100
                pred = (out["region_start"] > 0) & keep
                gold = (p.region_start == 1) & keep
                tally.add("rstart_tp", (pred & gold).sum(), gold.sum())
                tally.add("rstart_pred", pred.sum(), 0)
            if "region_doc_kind" in out and getattr(p, "region_doc_kind", None) is not None:
                tally.count("doc_kind", out["region_doc_kind"].argmax(1), p.region_doc_kind)
            for name in ("heading", "body"):
                if name in out:
                    for t, scores in out[name]:
                        count_tree(tally, name, *scores[:3], t)
    counts = tally.read()
    report = {name: (right / max(total, 1), int(total)) for name, (right, total) in counts.items()
              if not name.startswith(("openings", "spk_", "rstart_"))}
    if "openings" in counts:
        (tp, gold), guessed = counts["openings"], counts["openings_guessed"][0]
        report["heading_openings_f1"] = (2 * tp / max(gold + guessed, 1), int(gold))
    if "spk_tp" in counts:
        (tp, gold), guessed = counts["spk_tp"], counts["spk_pred"][0]
        report["speaker_f1"] = (2 * tp / max(gold + guessed, 1), int(gold))
    if "rstart_tp" in counts:
        (tp, gold), guessed = counts["rstart_tp"], counts["rstart_pred"][0]
        report["region_start_f1"] = (2 * tp / max(gold + guessed, 1), int(gold))
    return report


def train_mode(model, trained):
    """The model in training mode, the stages not `trained` in evaluation mode (no dropout where nothing is fitted)."""
    model.train()
    for stage in set(STAGES) - trained:
        getattr(model, stage).eval()
    if model.pages is not None and "templates" not in trained:
        model.pages.eval()


def local_memory(release=False):
    """The device's per-thread stack (CUDA's local memory, which the driver reserves for every thread the card can hold
    and keeps at the largest a kernel has asked for): its size a thread, in bytes; with `release`, set back to CUDA's
    default first, the memory a spilling kernel grew it to handed back."""
    import ctypes
    import glob
    if "runtime" not in CUDART:
        found = glob.glob(os.path.join(os.path.dirname(torch.__file__), "lib", "cudart64_*.dll")) or ["libcudart.so"]
        CUDART["runtime"] = ctypes.CDLL(found[0])
    cudart = CUDART["runtime"]
    if release:
        torch.cuda.synchronize()
        cudart.cudaDeviceSetLimit(0, ctypes.c_size_t(1024))
    size = ctypes.c_size_t(0)
    cudart.cudaDeviceGetLimit(ctypes.byref(size), 0)
    return size.value


CUDART = {}  # the CUDA runtime's library, opened by `local_memory`


def preflight(model, p, heads, capacity, limit=0.85, teacher=None):
    """A full step (forward and backward, no update) on a pack, its peak device memory and time; the fit stops if it
    comes within `limit` of the device's memory. The memory the step takes beyond what it found held."""
    torch.cuda.reset_peak_memory_stats()
    held, started = torch.cuda.memory_allocated(), time.time()
    with autocast():
        out = run(model, p, heads)
        parts = losses(out, p, model)
        if teacher is not None:
            with torch.no_grad():
                t_out = run(teacher, p, heads)
            parts["distill"] = distill_loss(out, t_out, p)
    (sum(parts.values()) / p.k).backward()
    model.zero_grad(set_to_none=True)
    torch.cuda.synchronize()
    peak = torch.cuda.max_memory_allocated()
    stack = local_memory()
    free = torch.cuda.mem_get_info()[0]
    local_memory(release=True)
    print(f"  preflight {p.k} documents ({', '.join(f'{v} {k}' for k, v in p.size.items())}): peak {peak / capacity:.0%} of the device, {time.time() - started:.2f}s; "
          f"stack {stack} bytes a thread, {free / 2**30:.2f} GiB free, {torch.cuda.mem_get_info()[0] / 2**30:.2f} after its release", flush=True)
    if peak > limit * capacity:
        raise torch.OutOfMemoryError(f"preflight: a step takes {peak / capacity:.0%} of the device's memory, over {limit:.0%}")
    return peak - held

BEGAN = time.time()  # the process's start, for the start-up's own time (`main`)
BUDGET = [0]  # the device memory this fit may use, in bytes (set in `main`, read by `build`)


def build(model, packs, heads, trained, extra=None, teacher=None, max_resident_gb=-1.0, max_body_nodes=0):
    """The packs placed: the heaviest first (by lines, regions, body nodes and line pairs), each one's step tried
    (`preflight`) unless `extra` (the heaviest step's own memory) is given; the fixed stages' outputs kept in each
    (`keep_states`); each held on the device while it holds it beside the heaviest step, else its file mapped (copied in
    through `Prefetch`'s staging each step). The packs, and the heaviest step's memory."""
    heavy = []
    for key in ("lines", "regions", "body nodes", "line pairs") if extra is None else ():
        cands = [i for i in range(len(packs)) if key != "body nodes" or max_body_nodes <= 0 or all(t.valid.numel() <= max_body_nodes for t in (getattr(packs[i], "body", None) or ()))]
        heavy += [i for i in sorted(cands, key=lambda i: packs[i].size[key], reverse=True)[:2] if i not in heavy]
    capacity = BUDGET[0] if DEVICE == "cuda" else 0
    fixed = None if trained & {"detect", "templates"} else "lines" if "order" in trained else "regions"
    placed, extra, largest = [None] * len(packs), extra or 0, 0
    for i in heavy + [i for i in range(len(packs)) if i not in heavy]:
        if max_resident_gb >= 0.0 and capacity and i not in heavy and torch.cuda.memory_allocated() >= max_resident_gb * (2**30) and not fixed:
            placed[i] = packs[i]
            continue
        before = torch.cuda.memory_allocated() if capacity else 0
        p = moved(packs[i], DEVICE)
        p.resident = True
        if fixed:
            keep_states(model, p, fixed == "regions")
            train_mode(model, trained)
        if capacity:
            largest = max(largest, torch.cuda.memory_allocated() - before)
        if i in heavy and capacity:
            # Always tried: the heaviest packs' steps first compile each graph with its sizes dynamic, so the epoch after
            # them meets no recompiles.
            try:
                extra = max(extra, preflight(model, p, heads, capacity, teacher=teacher))
            except torch.OutOfMemoryError:
                print(f"  preflight {p.k} documents: OOM, skipping preflight", flush=True)
                extra = max(extra, int(0.45 * capacity))
                p = moved(p, "cpu") if fixed else packs[i]
                p.resident = False
            torch.cuda.empty_cache()
        # To 85% of the budget (and `--max-resident-gb` where set): a step past its preflight's measure leaves the allocator room.
        over_res = max_resident_gb >= 0.0 and torch.cuda.memory_allocated() > max_resident_gb * (2**30)
        if capacity and p.resident and (over_res or torch.cuda.memory_allocated() + extra + 2 * largest > 0.85 * capacity):
            p = moved(p, "cpu") if fixed else packs[i]
            p.resident = False
        placed[i] = p
    return placed, extra


COMPILE_UNIT = ["layers"]  # what torch.compile takes as one graph: each transformer "layers", or the model's "stages" (`--compile-unit`; run 14: 3 s an epoch faster once compiled, 400 s more to compile, memory at its cap)


EAGER = {}  # each function `compiled` swapped for its compiled form, as written: the export traces these, not dynamo's


def compiled(model, flex=True, cudagraphs=False):
    """torch.compile, with dynamic shapes, over the transformer layers, the pair measures, the trees' codes and the
    losses; with `flex`, Detect's attention over a pack's pages in one FlexAttention call; with `cudagraphs`, the
    layers' kernels replayed as CUDA graphs (reduce-overhead: each pack's shapes recorded once, replayed each epoch).
    Left off (and said so) where the platform has no compiler for it (no Triton for the GPU), and any graph that fails
    to compile run as it is (dynamo's own fallback, logged)."""
    try:
        import torch._dynamo
        from torch.utils._triton import has_triton
        if DEVICE == "cuda" and not has_triton():
            print("torch.compile off: no Triton for the GPU", flush=True)
            return
        torch._dynamo.config.suppress_errors = True
        for name in ("cache_size_limit", "recompile_limit"):
            if hasattr(torch._dynamo.config, name):
                setattr(torch._dynamo.config, name, 64)
        if COMPILE_UNIT[0] == "stages":
            # Each stage one graph (Detect, the stylesheet, Order, the two trees): a handful of guard checks and graph
            # boundaries a step, not one a layer, and the norms and residuals fused across the layers' joins.
            for stage in (model.detect, model.templates, model.order, model.headings, model.bodies):
                stage.compile(dynamic=True)
            if model.pages is not None:
                model.pages.compile(dynamic=True)
        else:
            for module in model.modules():
                if isinstance(module, Layer):
                    module.compile(dynamic=True, mode="reduce-overhead" if cudagraphs else None)
        for name in ("spatial_window_features", "measures", "page_term", "pair_dot", "tree_codes", "pair_bias", "role_loss", "two_way", "link_loss", "row_loss", "tree_loss", "region_pairs"):
            EAGER.setdefault(name, globals()[name])
            globals()[name] = torch.compile(EAGER[name], dynamic=True)
        if flex and DEVICE == "cuda":
            from torch.nn.attention.flex_attention import create_block_mask, flex_attention
            FLEX["attention"], FLEX["mask"] = torch.compile(flex_attention, dynamic=True), create_block_mask
        print(f"torch.compile on{', FlexAttention' if FLEX else ''}{', CUDA graphs' if cudagraphs else ''}", flush=True)
    except Exception as error:  # the fit goes on, eager
        print(f"torch.compile off: {error}", flush=True)

def main():
    parser = argparse.ArgumentParser(prog="docparse.py fit")
    parser.add_argument("command", choices=["fit"])
    # The packs and their manifest (`structure-gold training`): the stages fitted, the heads, the statistics, the epochs.
    parser.add_argument("packs")
    parser.add_argument("out")
    parser.add_argument("--width", type=int, default=None)  # --init's own where not given, else 256
    parser.add_argument("--text", default=None)
    parser.add_argument("--ffn-mult", type=int, default=None)
    parser.add_argument("--line-block", type=int, default=None)
    parser.add_argument("--detect-pre-layers", type=int, default=None)
    parser.add_argument("--detect-post-layers", type=int, default=None)
    parser.add_argument("--template-layers", type=int, default=None)
    parser.add_argument("--tok-seq-dim", type=int, default=None)
    parser.add_argument("--page-layers", type=int, default=None)
    parser.add_argument("--order-doc-ctx", action=argparse.BooleanOptionalAction, default=None)
    parser.add_argument("--order-global-layers", type=int, default=None)
    parser.add_argument("--order-geom", action=argparse.BooleanOptionalAction, default=None)
    parser.add_argument("--order-layers", type=int, default=None)  # Order transformer depth (default: 2 for <=128, else 3)
    parser.add_argument("--order-width", type=int, default=None)
    parser.add_argument("--order-link-dim", type=int, default=None)
    parser.add_argument("--role-crf", action=argparse.BooleanOptionalAction, default=None)
    parser.add_argument("--tree-width", type=int, default=None)
    parser.add_argument("--tree-layers", type=int, default=None)
    parser.add_argument("--tree-link-dim", type=int, default=None)
    parser.add_argument("--epochs", type=int, default=None)
    # A fitted checkpoint to start from (its weights where their shapes match, its feature statistics), at a tenth of the
    # learning rate and a short warm-up: a gold or label change refits in a few epochs, not ten from nothing.
    parser.add_argument("--init")
    parser.add_argument("--distill", default=None)  # a wider teacher checkpoint (e.g. w256w) to distil into a fast t1 student
    parser.add_argument("--reset", action="store_true")
    parser.add_argument("--lr", type=float, default=None)  # one document a step's; a pack's times the root of its documents
    # Muon (Jordan et al. 2024; torch.optim.Muon) for the transformer layers' matrices, AdamW for the rest; or AdamW alone.
    parser.add_argument("--optimizer", choices=["muon", "adamw"], default="muon")
    # Detect's attention over every page of a pack in one call (FlexAttention, a block mask by page) where it compiles.
    parser.add_argument("--flex", action=argparse.BooleanOptionalAction, default=True)
    # CUDA graphs over the compiled layers (torch.compile's reduce-overhead): a pack's shapes recur every epoch.
    # Off by default, as measured on 2026-11-13: whole-step compile over static buckets compiles every shape combination
    # (an epoch past 35 min), CUDA graphs save at most the launches of a step the device is 94% busy for, and autotuning
    # costs minutes a shape. The default is per-layer compile with dynamic shapes (an epoch 18-21 s).
    parser.add_argument("--cudagraphs", action=argparse.BooleanOptionalAction, default=False)
    # The whole step (forward and losses) one compiled graph, not the layers alone: fewer, larger kernels, where the packs'
    # Python values (documents, heads) give few variants.
    parser.add_argument("--compile-step", action=argparse.BooleanOptionalAction, default=False)
    # The Triton kernels (`docparse_kernels`: the pairs' spatial term, the rows' cross-entropy), each checked first.
    # The Triton kernels off by default: at their last check one lost (the spatial term, 6x slower) and one tied (the rows'
    # cross-entropy), and trying them costs every fit's start-up their compiles and timings.
    parser.add_argument("--kernels", action=argparse.BooleanOptionalAction, default=False)
    # 2:4 sparse layers off by default: a ten-epoch fit with them read development 0.850 in 200 s, without them 0.884 in
    # 174 s (2026-11-13): the products' speed-up never reached a step bound by its host, and half of each matrix held at
    # nought cost the model.
    parser.add_argument("--sparse24", action=argparse.BooleanOptionalAction, default=False)
    parser.add_argument("--link-pairs", choices=("pages", "flat"), default="pages")
    parser.add_argument("--compile-unit", choices=("stages", "layers"), default="layers")
    # Detect and the stylesheet frozen mid-fit once their heads stop gaining, their line states kept (FreezeOut).
    parser.add_argument("--freeze", action=argparse.BooleanOptionalAction, default=True)
    # Inductor's autotuned kernels for the buckets' shapes (kept in its cache between fits).
    parser.add_argument("--autotune", action=argparse.BooleanOptionalAction, default=False)
    parser.add_argument("--schedule", choices=["wsd", "linear"], default="wsd")
    parser.add_argument("--warmup", type=float, default=None)  # epochs; a fifth from --init, else one
    parser.add_argument("--decay", type=float, default=0.3)  # the share of the steps the rate falls over, to nothing (wsd)
    parser.add_argument("--ema", type=float, default=0.998)  # the weights' moving average, evaluated and kept (0 none)
    # From the second epoch, the share of the packs under the median loss trained each epoch (1: all of them).
    # Every pack every epoch by default: training only the packs still above their median loss (0.5) starved the line
    # heads, whose packs read well early (2026-11-13, ten epochs graded: list items 0.599 against 0.646 with every pack,
    # body units 0.730 against 0.746), for 16% less time.
    parser.add_argument("--select", type=float, default=1.0)
    # The share of the device's memory this fit may take, so screening fits can share the one device side by side.
    parser.add_argument("--memory-share", type=float, default=1.0)
    parser.add_argument("--max-resident-gb", type=float, default=-1.0)
    parser.add_argument("--max-body-nodes", type=int, default=0)
    parser.add_argument("--compile", action=argparse.BooleanOptionalAction, default=True)
    parser.add_argument("--log-steps", action="store_true")  # each step's documents, sizes and time, the device waited for
    parser.add_argument("--profile", type=int, default=0)  # torch.profiler over this many steps after the first five, OUT/profile.json
    parser.add_argument("--sync-debug", action="store_true")  # each wait on the device warned of, over the first three steps
    parser.add_argument("--start-weight", type=float, default=3.0)
    parser.add_argument("--region-noise", type=float, default=0.0)
    parser.add_argument("--drop-table-col", action="store_true")
    parser.add_argument("--mask-official-negatives", action="store_true")
    parser.add_argument("--stitch-prob", type=float, default=0.0)
    args = parser.parse_args()
    START_WEIGHT[0] = args.start_weight
    REGION_NOISE[0] = args.region_noise
    DROP_TABLE_COL[0] = args.drop_table_col
    MASK_OFFICIAL_NEGATIVES[0] = args.mask_official_negatives
    STITCH_PROB[0] = args.stitch_prob
    MAX_BODY_NODES[0] = args.max_body_nodes
    manifest = json.load(open(os.path.join(args.packs, "manifest.json"), encoding="utf-8"))
    plan, buckets = manifest["plan"], manifest["buckets"]
    if args.epochs is not None:
        plan = [plan[i % len(plan)] for i in range(args.epochs)]
    epochs = len(plan)
    LINK_PAIRS[0] = args.link_pairs
    COMPILE_UNIT[0] = args.compile_unit
    trained, heads = set(manifest["train"]), set(manifest["heads"])
    if trained - set(STAGES) or (trained != set(STAGES) and not args.init):
        raise SystemExit(f"the packs' stages are of {STAGES}, fewer than all only from --init")
    # One memory budget for the whole fit, set before anything is placed: what the device has free now (the desktop's own
    # use of it under Windows left out) less a gibibyte the driver keeps for itself (the kernels' modules as they load,
    # cuBLAS's and cuSPARSELt's workspaces), within `--memory-share`. The allocator is held to it, so a step past it fails
    # as the allocator's own error (caught and skipped in the loop) and not the driver's; and the packs' placement and
    # the preflights (`build`) measure against the same figure (`BUDGET`).
    if DEVICE == "cuda":
        total = torch.cuda.get_device_properties(0).total_memory
        BUDGET[0] = int(min(total * args.memory_share, torch.cuda.mem_get_info()[0] - 2**30))
        torch.cuda.set_per_process_memory_fraction(BUDGET[0] / total)
        print(f"device budget {BUDGET[0] / 2**30:.2f} GiB of {total / 2**30:.2f}", flush=True)
    # The fit's own process at high priority: the thread launching the device's work is not descheduled behind others.
    if sys.platform == "win32":
        import ctypes
        ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x80)
    start = torch.load(args.init, map_location="cpu", weights_only=False) if args.init else None
    os.makedirs(args.out, exist_ok=True)
    train, dev = (load_packs(args.packs, manifest[key]) for key in ("train_packs", "dev_packs"))
    print("train kinds: " + ", ".join(f"{k} {sum(p.k for p in train if p.kind == k)}" for k in ("gold", "silver", "giant", "window")), flush=True)
    row_width = manifest["row_width"]
    # A fit from a checkpoint is of the checkpoint's width (its tensors would not fit another's).
    args.width = args.width or (start["width"] if start else 256)
    text_dir = args.text or manifest["text"]
    ffn_mult = args.ffn_mult if args.ffn_mult is not None else (start.get("ffn_mult", 4) if start else 4)
    line_block = args.line_block if args.line_block is not None else (start.get("line_block", LINE_BLOCK) if start else LINE_BLOCK)
    detect_pre_layers = args.detect_pre_layers if args.detect_pre_layers is not None else (start.get("detect_pre_layers", 1) if start else 1)
    detect_post_layers = args.detect_post_layers if args.detect_post_layers is not None else (start.get("detect_post_layers", 1) if start else 1)
    template_layers = args.template_layers if args.template_layers is not None else (start.get("template_layers", 2) if start else 2)
    if args.order_layers is None:
        args.order_layers = start.get("order_layers", 2 if args.width <= 128 else 3) if start else (2 if args.width <= 128 else 3)
    order_link_dim = args.order_link_dim if args.order_link_dim is not None else (start.get("order_link_dim") if start else None)
    tree_d = args.tree_width if args.tree_width is not None else (start.get("tree_d") if start else None)
    tree_layers = args.tree_layers if args.tree_layers is not None else (start.get("tree_layers", 3) if start else 3)
    tree_link_dim = args.tree_link_dim if args.tree_link_dim is not None else (start.get("tree_link_dim") if start else None)
    tok_seq_dim = args.tok_seq_dim if args.tok_seq_dim is not None else (start.get("tok_seq_dim", 0) if start else 64)
    page_layers = args.page_layers if args.page_layers is not None else (start.get("page_layers", 0) if start else 2)
    order_doc_ctx = args.order_doc_ctx if args.order_doc_ctx is not None else (start.get("order_doc_ctx", False) if start else True)
    order_global_layers = args.order_global_layers if args.order_global_layers is not None else (start.get("order_global_layers", 0) if start else 2)
    order_geom = args.order_geom if args.order_geom is not None else (start.get("order_geom", False) if start else True)
    order_d = args.order_width if args.order_width is not None else (start.get("order_d", args.width) if start else None)
    has_role_crf = args.role_crf if args.role_crf is not None else (start.get("has_role_crf", False) if start else True)
    model = DocParser(manifest["width"], text_dir, args.width, row_width, order_layers=args.order_layers,
                      ffn_mult=ffn_mult, line_block=line_block, template_layers=template_layers,
                      order_link_dim=order_link_dim, tree_d=tree_d, tree_layers=tree_layers,
                      tree_link_dim=tree_link_dim, detect_pre_layers=detect_pre_layers,
                      detect_post_layers=detect_post_layers,
                      tok_seq_dim=tok_seq_dim, page_layers=page_layers, order_doc_ctx=order_doc_ctx,
                      order_global_layers=order_global_layers, order_geom=order_geom,
                      order_d=order_d, has_role_crf=has_role_crf).to(DEVICE)
    if start:
        own = model.state_dict()
        kept = {k: v for k, v in start["model"].items() if k in own and own[k].shape == v.shape and not (args.reset and k.split(".")[0] in trained)}
        model.load_state_dict(kept, strict=False)
        fresh = [k for k in own if k not in kept]
        print(f"started from {args.init}: {len(kept)} tensors kept, {len(fresh)} new: {sorted({'.'.join(k.split('.')[:2]) for k in fresh})[:12]}", flush=True)
    for stage in set(STAGES) - trained:
        getattr(model, stage).requires_grad_(False)
    if model.pages is not None and "templates" not in trained:
        model.pages.requires_grad_(False)
    teacher = None
    if args.distill:
        teacher_saved = torch.load(args.distill, map_location="cpu", weights_only=False)
        teacher = model_of(teacher_saved, manifest["text"]).to(DEVICE).eval().requires_grad_(False)
        print(f"distilling from teacher {args.distill} (width {teacher_saved['width']})", flush=True)
    ema = copy.deepcopy(model).requires_grad_(False) if args.ema else None
    if args.compile:
        # The layers' own CUDA graphs only where the whole step is not one (`--compile-step`, below).
        compiled(model, args.flex, args.cudagraphs and not args.compile_step)
        if teacher is not None:
            for module in teacher.modules():
                if isinstance(module, Layer):
                    module.compile(dynamic=True)
    train_mode(model, trained)
    train, extra = build(model, train, heads, trained, teacher=teacher,
                         max_resident_gb=args.max_resident_gb, max_body_nodes=args.max_body_nodes)
    dev, _ = build(model, dev, heads, trained, extra, max_resident_gb=args.max_resident_gb)
    # The packs never go away: the collector leaves them out of its passes over the steps' objects.
    gc.collect()
    gc.freeze()
    documents = sum(p.k for p in train)
    per_step = documents / max(len(train), 1)
    print(f"{documents} train documents in {len(train)} packs ({per_step:.1f} a step), {sum(p.k for p in dev)} development in {len(dev)}; "
          f"{sum(p.resident for p in train + dev)} of {len(train) + len(dev)} packs held on the device"
          + (f", {torch.cuda.memory_allocated() / 2**30:.2f} GiB" if DEVICE == "cuda" else ""), flush=True)
    # Development's heaviest pack read once before training, so a fault in the evaluation shows before an epoch is spent.
    started = time.time()
    heaviest = max(dev, key=lambda p: p.size["lines"])
    if DEVICE == "cuda":
        torch.cuda.empty_cache()
        print(f"  development's heaviest pack: {heaviest.k} documents, {heaviest.size["lines"]} lines; "
              f"{torch.cuda.mem_get_info()[0] / 2**30:.2f} GiB free on the device, {torch.cuda.memory_allocated() / 2**30:.2f} "
              f"allocated, {torch.cuda.memory_reserved() / 2**30:.2f} reserved", flush=True)
        torch.cuda.reset_peak_memory_stats()
        try:
            evaluate(model, [heaviest], heads)
        except Exception:
            print(f"  failed with stack {local_memory()} bytes a thread, {torch.cuda.mem_get_info()[0] / 2**30:.2f} GiB free, peak {torch.cuda.max_memory_allocated() / 2**30:.2f} "
                  f"allocated, {torch.cuda.max_memory_reserved() / 2**30:.2f} reserved", flush=True)
            print(torch.cuda.memory_summary(abbreviated=True), flush=True)
            raise
    print(f"  preflight development: {len(evaluate(model, [heaviest], heads))} heads read, {time.time() - started:.0f}s, "
          f"peak {torch.cuda.max_memory_allocated() / torch.cuda.get_device_properties(0).total_memory:.0%} of the device" if DEVICE == "cuda" else "", flush=True)
    train_mode(model, trained)
    # The Triton kernels, where they agree with their references on a pack of this fit's own (`check_kernels`).
    # 2:4 sparsity on the layers' matrices (`docparse_sparse`), where its extension builds and agrees with the dense product.
    if args.sparse24 and DEVICE == "cuda":
        try:
            import docparse_sparse
            difference = docparse_sparse.check()
            if difference < 0.02:
                SPARSE.update(linear=docparse_sparse.linear, suits=docparse_sparse.suits, prune=docparse_sparse.prune, refresh=docparse_sparse.refresh)
                SPARSE["names"] = sparse_names(model)
                SPARSE["weights"] = [w for n, w in model.named_parameters() if n in SPARSE["names"]]
                docparse_sparse.refresh(SPARSE["weights"])
            print(f"2:4 sparse layers {'on' if SPARSE else 'off'}: {len(SPARSE.get('names', ()))} matrices, difference {difference:.4f}", flush=True)
        except Exception as error:  # the extension not built here: dense
            print(f"2:4 sparse layers off: {error}", flush=True)
    if args.kernels and "attention" in FLEX:
        check_kernels(model, next(p for p in train if p.resident))
        if "row_loss" in KERNELS:
            globals()["row_loss"] = KERNELS["row_loss"]
    # AdamW, the rate scaled by the root of the documents a step (Malladi et al. 2022); a linear warm-up, then held and
    # a linear fall to nothing over the last steps (warm-up-stable-decay; `linear`, the paper's, falls from the warm-up).
    parameters = [p for p in model.parameters() if p.requires_grad]
    lr = (args.lr or (2e-5 if start and not args.reset else 2e-4)) * per_step ** 0.5
    # Muon's matrices: the transformer layers' (attention and feed-forward); the embeddings, norms, biases and heads AdamW's,
    # as Muon's authors use it. Its step scaled to AdamW's (`match_rms_adamw`), so one rate serves both.
    matrices = []
    if args.optimizer == "muon":
        for module in model.modules():
            if isinstance(module, Layer):
                matrices += [w for w in (module.qkv.weight, module.out.weight, module.feed[0].weight, module.feed[2].weight) if w.requires_grad]
    held = {id(w) for w in matrices}
    optimizers = [torch.optim.AdamW([p for p in parameters if id(p) not in held], lr=lr, weight_decay=1e-2, fused=DEVICE == "cuda")]
    if matrices:
        optimizers.append(Muon(matrices, lr=lr))
        print(f"Muon over {len(matrices)} matrices in {len(optimizers[-1].groups)} shapes, AdamW over the rest", flush=True)
    # From the second epoch, the packs the model already reads well (loss under the median of their last) trained only in
    # part (`--select` of them, others each epoch), the rest whole (Jiang et al. 2019, selective backprop; Mindermann et
    # al. 2022): the steps counted so for the rate's schedule.
    steps = sum(len(e) if k == 0 or args.select >= 1 else round(len(e) * (0.5 + 0.5 * args.select)) for k, e in enumerate(plan))
    print(f"steps an epoch: {', '.join(str(len(e)) for e in plan)} of {len(train)} packs", flush=True)
    warm = max(1, round((args.warmup if args.warmup is not None else 0.2 if start and not args.reset else 1.0) * steps / max(epochs, 1)))
    fall = steps - round(args.decay * steps) if args.schedule == "wsd" else warm
    rate = lambda s: min((s + 1) / warm, 1.0, max(0.0, (steps - s) / max(steps - fall, 1)))
    schedules = [torch.optim.lr_scheduler.LambdaLR(o, rate) for o in optimizers]
    print(f"learning rate {lr:.2e} ({args.schedule}): {warm} steps' warm-up, falling from step {fall} of {steps}", flush=True)
    averaged = [(e, q) for e, q in zip(ema.parameters(), model.parameters()) if q.requires_grad] if ema is not None else []
    kept_model = ema if ema is not None else model
    profiler = None
    if args.profile:
        # The operators' totals only, device and host, over a few steps: no trace file, no stacks or shapes (a 16 GB host
        # writing 25 steps' trace with stacks ran out of memory and stopped answering).
        def traced(prof):
            for side in ("device", "cpu"):
                print(prof.key_averages().table(sort_by=f"self_{side if DEVICE == 'cuda' or side == 'cpu' else 'cpu'}_time_total", row_limit=25), flush=True)
        activities = [torch.profiler.ProfilerActivity.CPU] + ([torch.profiler.ProfilerActivity.CUDA] if DEVICE == "cuda" else [])
        profiler = torch.profiler.profile(activities=activities, schedule=torch.profiler.schedule(wait=40, warmup=3, active=args.profile, repeat=1),
                                          on_trace_ready=traced)
        profiler.start()
    rng = np.random.default_rng(7)
    os.makedirs(args.out, exist_ok=True)
    last = max(1, math.ceil(args.decay * epochs))
    step, started, best, since = 0, time.time(), -1.0, 0
    print(f"start-up {started - BEGAN:.0f}s (reading, packs, preflights, compiles and checks before the first step)", flush=True)
    fetch = Prefetch(max((sum(-(-t.numel() * t.element_size() // 16) * 16 for t in tensors_of(p)) for p in train if not p.resident), default=0))
    saving = []  # the checkpoints being written in the background
    skipped = []  # the packs whose steps found no room on the device (`step skipped`)

    previous_line = None  # the line heads' loss the epoch before (`--freeze`)
    # Each pack's loss at its last step, read once an epoch; a pack not yet stepped counts as hard.
    last_loss = torch.full((len(train),), float("inf"), device=DEVICE)
    def step_fn(m, q, h):
        out = run(m, q, h)
        parts = losses(out, q, m)
        if teacher is not None:
            with torch.no_grad():
                t_out = run(teacher, q, h)
            parts["distill"] = distill_loss(out, t_out, q)
        return parts
    stepped = step_fn
    if args.compile_step and args.compile and DEVICE == "cuda":
        # With CUDA graphs, the whole step's forward and backward each one graph a pack's shapes, replayed every epoch:
        # a step's thousands of launches one (the layers' own graphs give way to it, `compiled`).
        # With the packs in buckets their shapes are fixed: static kernels, autotuned (max-autotune: Triton's matrix
        # products tried against cuBLAS for each bucket's shapes, CUDA graphs with them), the results kept in the cache.
        mode = "max-autotune" if args.autotune and args.cudagraphs else "max-autotune-no-cudagraphs" if args.autotune else "reduce-overhead" if args.cudagraphs else None
        stepped = torch.compile(stepped, dynamic=not buckets, mode=mode)
        print(f"the step compiled whole ({mode or 'default'}, {'static bucket shapes' if buckets else 'dynamic shapes'})", flush=True)
    for epoch in range(epochs):
        totals = {}
        picked = plan[epoch]
        if epoch and args.select < 1:
            seen = last_loss.cpu().numpy()
            middle = np.median(seen[picked])
            picked = [i for i in picked if seen[i] >= middle or rng.random() < args.select]
        order = rng.permutation(picked)
        pending = fetch.start(train[order[0]]) if len(order) else None
        for place, at in enumerate(order):
            p = train[at]
            if not heads & p.has:
                continue
            if args.sync_debug and DEVICE == "cuda" and step <= 3:
                torch.cuda.set_sync_debug_mode("warn" if step < 3 else 0)
            if args.log_steps:
                if DEVICE == "cuda":
                    torch.cuda.synchronize()
                began = time.perf_counter()
            q = fetch.take(pending)
            pending = None
            if STITCH_PROB[0] > 0.0 and "detect" in trained:
                q = stitch_pack(q, STITCH_PROB[0])
            # The pack's block masks made before the step, outside its graph (kept on the pack): made inside, a CUDA
            # graph's capture would hold them as allocations that are not its outputs.
            if "attention" in FLEX:
                page_mask(q)
                if q.region_valid.shape[0] and heads & q.has - LINES:
                    order_mask(q)
            if args.cudagraphs:
                torch.compiler.cudagraph_mark_step_begin()
            try:
                with autocast():
                    parts = stepped(model, q, heads)
                # The next pack copied in while this one's backward runs.
                pending = fetch.start(train[order[place + 1]]) if place + 1 < len(order) else None
                for o in optimizers:
                    o.zero_grad()
                loss = sum(parts.values()) / q.k
                last_loss[at] = loss.detach().float()
                loss.backward()
                torch.nn.utils.clip_grad_norm_(parameters, 1.0)
                for o, s in zip(optimizers, schedules):
                    if matrices and o is optimizers[-1]:
                        # Muon's momentum warmed up from 0.85 to 0.95 over the first 300 steps (the speedrun's schedule).
                        for group in o.param_groups:
                            group["momentum"] = 0.85 + 0.10 * min(1.0, step / 300)
                    o.step()
                    s.step()
                if SPARSE:
                    SPARSE["refresh"](SPARSE["weights"])
            except (torch.OutOfMemoryError, RuntimeError) as error:
                # A step the device has no room for is given up, not the fit: its graph and gradients let go, the
                # allocator's cache handed back, the pack and the memory said and counted (the epoch's line reports
                # them), and the next pack fetched as it would have been.
                if not isinstance(error, torch.OutOfMemoryError) and "out of memory" not in str(error):
                    raise
                parts = loss = None
                for o in optimizers:
                    o.zero_grad(set_to_none=True)
                torch.cuda.synchronize()
                torch.cuda.empty_cache()
                skipped.append(p.shas)
                print(f"  step skipped, out of memory: {p.k} documents, " + ", ".join(f"{v} {k}" for k, v in p.size.items())
                      + f"; {torch.cuda.memory_allocated() / 2**30:.2f} GiB allocated, {torch.cuda.mem_get_info()[0] / 2**30:.2f} GiB free", flush=True)
                if pending is None and place + 1 < len(order):
                    pending = fetch.start(train[order[place + 1]])
                continue
            # The average moved every fourth step by the four steps' decay (a pass over the weights a step saved).
            if averaged and step % 4 == 3:
                ema_step = step + 1000 if start and not args.reset else step
                torch._foreach_lerp_([e for e, _ in averaged], [q for _, q in averaged], 1 - min(args.ema, (1 + ema_step) / (10 + ema_step)) ** 4)
            for name, v in parts.items():
                totals[name] = totals.get(name, 0.0) + v.detach()
            step += 1
            if args.log_steps:
                if DEVICE == "cuda":
                    torch.cuda.synchronize()
                print(f"  step {step} {1000 * (time.perf_counter() - began):.1f} ms: {p.k} documents, " + ", ".join(f"{v} {k}" for k, v in p.size.items())
                      + ("" if p.resident else ", copied") + f" [{' '.join(s[:12] for s in p.shas)}]", flush=True)
            # The device's memory every 100 steps, logged or not (no sync: the allocator's own counts and the driver's free).
            if step % 100 == 0 and DEVICE == "cuda":
                print(f"  memory at step {step}: {torch.cuda.memory_allocated() / 2**30:.2f} GiB allocated, {torch.cuda.memory_reserved() / 2**30:.2f} "
                      f"reserved, peak {torch.cuda.max_memory_allocated() / 2**30:.2f}, {torch.cuda.mem_get_info()[0] / 2**30:.2f} free", flush=True)
                torch.cuda.reset_peak_memory_stats()
            if profiler:
                profiler.step()
                if step == 43 + args.profile:  # its wait (40 steps, past the shapes' first compiles) and warm-up (3) done
                    profiler.stop()
                    profiler = None
        names = sorted(totals)
        values = torch.stack([totals[n] for n in names]).cpu().tolist() if names else []
        if skipped:
            print(f"  {len(skipped)} steps skipped for memory this run so far", flush=True)
        print(f"epoch {epoch + 1} ({time.time() - started:.0f}s): " + " ".join(f"{n} {v / documents:.3f}" for n, v in zip(names, values)), flush=True)
        # Detect and the stylesheet frozen once their heads stop gaining (their loss down under 1% in an epoch; FreezeOut,
        # Brock et al. 2017; AutoFreeze, Liu et al. 2021): each pack's line states read once and kept, the later epochs
        # Order's and the trees' alone, no line touched again.
        line_loss = sum(v for n, v in zip(names, values) if n in LINES)
        if args.freeze and {"detect", "templates"} <= trained and epoch + 1 < epochs and previous_line is not None \
                and previous_line - line_loss < 0.01 * previous_line:
            if all(p.resident for p in train + dev):
                for stage in ("detect", "templates"):
                    getattr(model, stage).requires_grad_(False)
                if model.pages is not None:
                    model.pages.requires_grad_(False)
                trained -= {"detect", "templates"}
                heads -= LINES
                for p in train + dev:
                    keep_states(model, p, False)
                train_mode(model, trained)
                print(f"  Detect and the stylesheet frozen after epoch {epoch + 1}: their line states kept, {sum(bool(heads & p.has) for p in train)} packs train on", flush=True)
            else:
                print("  not frozen: some packs are not held on the device", flush=True)
        previous_line = line_loss
        # Development every fifth epoch and each epoch of the rate's fall, where the best stands (every epoch from
        # --init); the checkpoint kept is the best by its heads' mean accuracy.
        if not start and (epoch + 1) % 5 and epoch + 1 <= epochs - last:
            continue
        # A fixed half of development (every other pack) chooses the checkpoint, the same half each time; the last epoch
        # reads all of it too, for the report.
        evaluating = time.time()
        report = evaluate(kept_model, dev[::2], heads)
        print(f"  evaluated in {time.time() - evaluating:.1f}s", flush=True)
        if epoch + 1 == epochs:
            whole = evaluate(kept_model, dev, heads)
            print("  development whole: " + " ".join(f"{n} {a:.4f} ({c})" for n, (a, c) in sorted(whole.items())), flush=True)
        train_mode(model, trained)
        # Heads with no development examples (a count of nought), and the partial golds' trees, are left out of the mean.
        score = float(np.mean([a for n, (a, c) in report.items() if c and not n.startswith("partial_")]))
        print(f"  development {score:.4f}: " + " ".join(f"{n} {a:.4f} ({c})" for n, (a, c) in sorted(report.items())), flush=True)
        if score > best:
            best, since = score, 0
            # The checkpoint copied to the host and written in the background: the next epoch does not wait on the disk.
            # The sparse layers' weights kept as the fit read them, pruned 2:4: the export is the model fitted.
            state = {k: (SPARSE["prune"](v.detach()) if k in SPARSE.get("names", ()) else v.detach()).to("cpu", copy=True)
                     for k, v in kept_model.state_dict().items()}
            saving = [t for t in saving if t.is_alive()]
            saving.append(threading.Thread(target=torch.save, args=({"model": state, "width": args.width,
                                           "detect_pre_layers": detect_pre_layers, "detect_post_layers": detect_post_layers,
                                           "order_layers": args.order_layers, "ffn_mult": ffn_mult, "line_block": line_block,
                                           "template_layers": template_layers, "order_link_dim": order_link_dim,
                                           "tree_d": tree_d, "tree_layers": tree_layers, "tree_link_dim": tree_link_dim,
                                           "tok_seq_dim": tok_seq_dim, "page_layers": page_layers, "order_doc_ctx": order_doc_ctx,
                                           "order_global_layers": order_global_layers, "order_geom": order_geom,
                                           "order_d": model.order_d, "has_role_crf": model.has_role_crf,
                                           "text_parts": model.text_parts, "row_width": row_width, "epoch": epoch + 1}, os.path.join(args.out, "docparser.pt"))))
            for t in saving[:-1]:
                t.join()
            saving[-1].start()
        else:
            since += 1
            if since >= 6 and (args.schedule != "wsd" or step >= fall):
                print(f"  no gain in {since} epochs; best {best:.4f}", flush=True)
                break
    for t in saving:
        t.join()
    # The best checkpoint exported as the single-file bundle the engine reads (`OUT/doc.safetensors`).
    if best >= 0:
        export([os.path.join(args.out, "docparser.pt"), text_dir, os.path.join(args.out, "export"), "--packs", args.packs])
    open(os.path.join(args.out, "fit.done"), "w").write("done\n")


def roles(argv):
    """python docparse.py roles CHECKPOINT PACKS STORE OUT_JSON: Detect's line roles on development's documents against
    the gold's, every document's counts of (gold region, read region) and of openings read right, and the free lines'
    (the gold says only one of `UNMARKED`) read regions; with its source.json's genre, yardstick and label source."""
    checkpoint, packs, store, out = argv
    saved = torch.load(checkpoint, map_location="cpu", weights_only=False)
    manifest = json.load(open(os.path.join(packs, "manifest.json"), encoding="utf-8"))
    model = model_of(saved, manifest["text"]).to(DEVICE).eval()
    rows = []
    with torch.no_grad(), autocast():
        for p in load_packs(packs, manifest["dev_packs"]):
            p = moved(p, DEVICE)
            guesses = model.detect.role(line_states(model, p)).float().argmax(1).cpu().numpy()
            golds, frees = p.role.cpu().numpy(), p.free.cpu().numpy()
            at = 0
            for sha, n in zip(p.shas, p.doc_lines):
                guess, gold, free = guesses[at:at + n], golds[at:at + n], frees[at:at + n]
                at += n
                named = (gold != -100) & ~free
                pairs, read_free = {}, {}
                for g, r in zip(gold[named] // 2, guess[named] // 2):
                    key = f"{REGIONS[g]}>{REGIONS[r]}"
                    pairs[key] = pairs.get(key, 0) + 1
                for r in guess[free] // 2:
                    read_free[REGIONS[r]] = read_free.get(REGIONS[r], 0) + 1
                try:
                    source = json.load(open(os.path.join(store, sha, "source.json"), encoding="utf-8"))
                except (OSError, ValueError):
                    source = {}
                rows.append({"sha": sha, "lines": int(named.sum()), "pairs": pairs, "free": read_free,
                             "openings_right": int(((gold[named] % 2) == (guess[named] % 2)).sum()),
                             **{k: source.get(k) for k in ("genre_group", "yardstick", "label_source", "language_layout")}})
    json.dump(rows, open(out, "w", encoding="utf-8"))
    print(f"roles of {len(rows)} development documents -> {out}", flush=True)


def write_safetensors(path, tensors, metadata=None):
    """Write a dictionary of numpy arrays and optional string metadata to a standard safetensors file."""
    header, body, offset = {}, [], 0
    dtype_map = {np.dtype("float32"): "F32", np.dtype("int8"): "I8", np.dtype("uint8"): "U8",
                 np.dtype("int32"): "I32", np.dtype("int64"): "I64", np.dtype("bool"): "BOOL"}
    for name in sorted(tensors):
        arr = np.ascontiguousarray(tensors[name])
        dt = dtype_map.get(arr.dtype)
        if dt is None:
            raise ValueError(f"unsupported safetensors dtype for {name}: {arr.dtype}")
        raw = arr.tobytes()
        header[name] = {"dtype": dt, "shape": list(arr.shape), "data_offsets": [offset, offset + len(raw)]}
        body.append(raw)
        offset += len(raw)
    if metadata:
        header["__metadata__"] = {k: str(v) for k, v in metadata.items()}
    head_bytes = json.dumps(header, separators=(",", ":")).encode("utf-8")
    pad = (-8 - len(head_bytes)) % 8
    if pad:
        head_bytes += b" " * pad
    partial = path + ".partial"
    with open(partial, "wb") as f:
        f.write(len(head_bytes).to_bytes(8, "little"))
        f.write(head_bytes)
        for chunk in body:
            f.write(chunk)
    os.replace(partial, path)


def select_export_vocab(raw_vocab, target_size, packs_dir=None):
    """Select essential single-char fallbacks plus highest-frequency train_packs tokens (zero dev leakage)."""
    v_raw = len(raw_vocab)
    if target_size <= 0 or target_size >= v_raw:
        return [i for i, (piece, _) in enumerate(raw_vocab) if len(piece.encode("utf-8")) <= 255]
    must = {0, 1}
    extra_chars = set("§¶†‡•–—‘’“”′″€£¥©®™°½¼¾")
    for idx, (piece, _) in enumerate(raw_vocab):
        if len(piece.encode("utf-8")) > 255:
            continue
        base = piece[1:] if piece.startswith("\u2581") else piece
        if piece == "\u2581" or (len(base) == 1 and (ord(base) < 256 or base in extra_chars)):
            must.add(idx)
    if packs_dir:
        manifest = json.load(open(os.path.join(packs_dir, "manifest.json"), encoding="utf-8"))
        counts = np.zeros(v_raw, dtype=np.int64)
        for entry in manifest["train_packs"]:
            fn = entry["file"] if isinstance(entry, dict) else entry
            p = mapped(os.path.join(packs_dir, fn))
            if hasattr(p, "tokens") and p.tokens.numel() > 0:
                counts += np.bincount(p.tokens.numpy().ravel(), minlength=v_raw)
        candidates = [i for i in range(v_raw) if i not in must and len(raw_vocab[i][0].encode("utf-8")) <= 255]
        candidates.sort(key=lambda i: (-int(counts[i]), i))
    else:
        candidates = [i for i in range(v_raw) if i not in must and len(raw_vocab[i][0].encode("utf-8")) <= 255]
    need = max(0, target_size - len(must))
    return sorted(must.union(candidates[:need]))


def export(argv):
    """python docparse.py export CHECKPOINT TEXT OUT_DIR [--vocab-size 16384] [--packs PACKS]:
    export single-file INT8-weight + INT4-embedding bundle `OUT_DIR/doc.safetensors` for the pure-Rust engine."""
    opts = list(argv)
    vocab_size, packs_dir = 16384, None
    def pop_opt(flag):
        if flag in opts:
            at = opts.index(flag)
            val = opts[at + 1]
            del opts[at:at + 2]
            return val
        return None
    if (v := pop_opt("--order-window")) is not None:
        ORDER_WINDOW[0] = int(v)
    if (v := pop_opt("--line-window")) is not None:
        LINE_WINDOW[0] = int(v)
    if (v := pop_opt("--vocab-size")) is not None:
        vocab_size = int(v)
    packs_dir = pop_opt("--packs")
    checkpoint, text_model, out = opts
    globals().update(EAGER)
    FLEX.clear()
    saved = torch.load(checkpoint, map_location="cpu", weights_only=False)
    model = model_of(saved, text_model).eval()
    width, d = model.detect.look[0].in_features, saved["width"]
    os.makedirs(out, exist_ok=True)

    tok = json.load(open(os.path.join(text_model, "tokenizer.json"), encoding="utf-8"))
    raw_vocab = tok["model"]["vocab"]
    keep_ids = select_export_vocab(raw_vocab, vocab_size, packs_dir=packs_dir)
    kept_pieces = [raw_vocab[i][0] for i in keep_ids]
    piece_bytes = [p.encode("utf-8") for p in kept_pieces]
    tensors = {
        "vocab.bytes": np.frombuffer(b"".join(piece_bytes), dtype=np.uint8).copy(),
        "vocab.lens": np.array([len(b) for b in piece_bytes], dtype=np.uint8),
        "vocab.scores": np.array([float(raw_vocab[i][1]) for i in keep_ids], dtype="<f4"),
    }

    emb = model.text.table[keep_ids].detach().cpu().numpy().astype(np.float32)
    if emb.shape[1] % 2 != 0:
        raise ValueError(f"text_dim must be even for 4-bit packing, got {emb.shape[1]}")
    mn = emb.min(axis=1).astype("<f4")
    mx = emb.max(axis=1).astype("<f4")
    span = mx - mn
    scale = np.where(span > 0.0, span / 15.0, 0.0).astype("<f4")
    safe_s = np.where(scale > 0.0, scale, 1.0)[:, None]
    q4 = np.clip(np.rint((emb - mn[:, None]) / safe_s), 0.0, 15.0).astype(np.uint8)
    packed_q4 = ((q4[:, 0::2] & 0x0F) | ((q4[:, 1::2] & 0x0F) << 4)).astype(np.uint8)
    tensors["text.q"] = packed_q4
    tensors["text.min"] = mn
    tensors["text.scale"] = scale

    accounted = set()
    for name, mod in model.named_modules():
        if name == "text" or name.startswith("text.") or name.endswith(".depth_head"):
            continue
        if isinstance(mod, nn.Linear):
            w = mod.weight.detach().cpu().numpy().astype(np.float32)
            max_abs = np.max(np.abs(w), axis=1)
            ws = np.where(max_abs > 0.0, max_abs / 127.0, 0.0).astype("<f4")
            safe_ws = np.where(ws > 0.0, ws, 1.0)[:, None]
            wq = np.clip(np.rint(w / safe_ws), -127.0, 127.0).astype(np.int8)
            wq[ws == 0.0] = 0
            tensors[f"{name}.w_q"] = wq
            tensors[f"{name}.w_s"] = ws
            accounted.add(f"{name}.weight")
            if mod.bias is not None:
                tensors[f"{name}.b"] = mod.bias.detach().cpu().numpy().astype("<f4")
                accounted.add(f"{name}.bias")
        elif isinstance(mod, nn.LayerNorm):
            tensors[f"{name}.w"] = mod.weight.detach().cpu().numpy().astype("<f4")
            tensors[f"{name}.b"] = mod.bias.detach().cpu().numpy().astype("<f4")
            accounted.add(f"{name}.weight")
            accounted.add(f"{name}.bias")
        elif isinstance(mod, nn.Embedding):
            if name.endswith((".levels", ".grammar_rel", ".geom_rel", ".pref_rel", ".dist_rel")):
                continue
            tensors[f"{name}.w"] = mod.weight.detach().cpu().numpy().astype("<f4")
            accounted.add(f"{name}.weight")

    if model.detect.tok_seq is not None:
        for attr in ("conv3_w", "conv3_b", "conv5_w", "conv5_b"):
            tname = f"detect.tok_seq.{attr}"
            tensors[tname] = getattr(model.detect.tok_seq, attr).detach().cpu().numpy().astype("<f4")
            accounted.add(tname)
    if model.detect.role_crf is not None:
        for attr in ("role_crf", "role_crf_start"):
            tname = f"detect.{attr}"
            tensors[tname] = getattr(model.detect, attr).detach().cpu().numpy().astype("<f4")
            accounted.add(tname)

    tree_meta_suffixes = (".levels.weight", ".grammar_rel.weight", ".geom_rel.weight", ".pref_rel.weight",
                          ".dist_rel.weight", ".same", ".cont_scale", ".far", ".depth_head.weight", ".depth_head.bias")
    for pname, _ in model.named_parameters():
        if pname not in accounted and not pname.endswith(tree_meta_suffixes):
            raise RuntimeError(f"unexported parameter: {pname}")

    trees = {name: {"table": construct.table().tolist(), "scale": construct.cont_scale.tolist(), "offsets": list(OFFSETS)}
             for name, construct in (("headings", model.headings), ("bodies", model.bodies))}
    config = {
        "width": int(width - CONTEXT),
        "text_dim": int(model.text.dim),
        "text_parts": int(model.text_parts),
        "tok_seq_dim": int(model.tok_seq_dim),
        "page_layers": int(model.page_layers),
        "order_doc_ctx": bool(model.order_doc_ctx),
        "order_global_layers": int(model.order_global_layers),
        "order_geom": bool(model.order_geom),
        "order_d": int(model.order_d),
        "has_role_crf": bool(model.detect.role_crf is not None),
        "d": int(d),
        "row_width": int(model.templates.row_width),
        "classes": CLASSES,
        "regions": REGIONS,
        "table_cols": TABLE_COLS,
        "doc_kinds": list(DOC_KINDS),
        "line_window": LINE_WINDOW[0],
        "order_window": ORDER_WINDOW[0],
        "line_block": int(model.detect.pre[0].block if isinstance(model.detect.pre, nn.ModuleList) else model.detect.pre.block),
        "detect_pre_layers": len(model.detect.pre) if isinstance(model.detect.pre, nn.ModuleList) else 1,
        "detect_post_layers": len(model.detect.post) if isinstance(model.detect.post, nn.ModuleList) else 1,
        "order_block": BLOCK,
        "link_dim": int(model.detect.successor.link_dim),
        "order_layers": len(model.order.encoder),
        "order_link_dim": int(model.order.goes_on.link_dim),
        "template_layers": len(model.templates.encoder),
        "tree_d": int(model.headings.layers[0].norm1.normalized_shape[0]),
        "tree_layers": len(model.headings.layers),
        "tree_link_dim": int(model.headings.parent.link_dim),
        "ffn_mult": int((model.detect.pre[0] if isinstance(model.detect.pre, nn.ModuleList) else model.detect.pre).feed[0].out_features // d),
        "normalize": bool(model.text.normalize),
        "vocab_size": len(keep_ids),
        "unknown": 1,
        "order_far": {head: float(getattr(model.order, head).far.detach()) for head in ("goes_on", "note_of", "successor")},
        "line_far": [float(model.detect.successor.far.detach()), float(model.detect.predecessor.far.detach())],
        "trees": trees,
        "epoch": saved.get("epoch"),
    }
    out_path = os.path.join(out, "doc.safetensors")
    write_safetensors(out_path, tensors, metadata={"config": json.dumps(config, separators=(",", ":"))})
    print(f"exported epoch {saved.get('epoch')} -> {out_path} ({os.path.getsize(out_path) / 1e6:.2f} MB, vocab={len(keep_ids)})", flush=True)


if __name__ == "__main__":
    # Run as the module `docparse`, so what it pickles (the prepared tensors) names its classes there and any tool
    # importing the module reads them back.
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import docparse
    if sys.argv[1:2] == ["export"]:
        docparse.export(sys.argv[2:])
    elif sys.argv[1:2] == ["roles"]:
        docparse.roles(sys.argv[2:])
    else:
        docparse.main()

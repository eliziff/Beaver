"""DocSplit v3: End-to-end fine-tuned bilingual cross-page Transformer + global packet BiGRU refiner.

Replaces frozen E5-small / MobileNetV3 embeddings with:
  1. Stage 1 (`DocSplitPair`): End-to-end fine-tuned `intfloat/multilingual-e5-small` over adjacent page
     boundaries (`[PREV END]` prev bottom/footer [SEP] `[CURR START]` curr header/top) fused with
     direct `48x36` thumbnail L1/cosine diff, layout deltas, running-header overlap, and folio step cues.
  2. Stage 2 (`DocSplitSeqRefiner`): Lightweight global BiGRU sequence model combining Stage 1 pair
     logits/embeddings with packet-wide running-header cluster shifts and folio run continuity.

Strict zero-leakage split isolation: never mounts or evaluates `test` split SHAs or families.
"""
from __future__ import annotations

import argparse
import collections
import concurrent.futures
import gzip
import json
import os
import pathlib
import random
import re
import sqlite3
import time

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

PAIR_FEAT_DIM = 24
_PAGE_NO_RE = re.compile(r"^\s*(?:page\s*)?[-–(\[]?\s*(\d{1,4})\s*[-–)\]]?\s*$", re.I)
_PAGE_OF_RE = re.compile(r"\bpage\s*(\d{1,4})\s*(?:of|/|de)\s*(\d{1,4})", re.I)
_START_RES = [
    re.compile(r"\b(court|tribunal|board|commission|cour)\b", re.I),
    re.compile(r"\b(between|entre|applicant|respondent|plaintiff|defendant)\b", re.I),
    re.compile(r"\b(affidavit|notice of|order|endorsement|reasons|judgment|agreement|schedule|exhibit|tab|factum|memorandum)\b", re.I),
    re.compile(r"^\s*(to|from|date|re|subject|objet)\s*:", re.I | re.M),
]
_END_RES = [
    re.compile(r"in witness whereof|signed,? sealed|sworn before|affirmed before|commissioned?", re.I),
    re.compile(r"\b(yours (very )?truly|sincerely|respectfully submitted|all of which)\b", re.I),
]


def _parse_pno(lines: list[str]) -> float:
    for s in lines[:3] + lines[-3:]:
        t = s.strip()
        m = _PAGE_OF_RE.search(t)
        if m:
            return float(int(m.group(1)))
        m = _PAGE_NO_RE.match(t)
        if m and len(t) <= 16:
            v = int(m.group(1))
            if not (1900 <= v <= 2100):
                return float(v)
    return -1.0


def _norm_header(lines: list[str]) -> str:
    # Strip trailing page numbers so running headers match cleanly across pages
    joined = " ".join(lines[:2]).strip().lower()
    joined = re.sub(r"\bpage\s*\d+\b", "", joined)
    joined = re.sub(r"\d+", "#", joined)
    return re.sub(r"\s+", " ", joined).strip()[:120]


def _jaccard(a: str, b: str) -> float:
    ta, tb = set(a.split()), set(b.split())
    if not ta and not tb:
        return 1.0
    if not ta or not tb:
        return 0.0
    return len(ta & tb) / len(ta | tb)


def _prepare_pdf_worker(item: tuple[str, str, str]) -> bool:
    import pickle
    _, pdf_path, out_path = item
    try:
        pgs = extract_pdf_pages(pathlib.Path(pdf_path))
        if len(pgs) >= 2:
            tmp = out_path + ".tmp"
            with gzip.open(tmp, "wb", compresslevel=1) as f:
                f.write(pickle.dumps(pgs, protocol=pickle.HIGHEST_PROTOCOL))
            os.replace(tmp, out_path)
            return True
    except Exception:
        pass
    return False


def extract_pdf_pages(pdf_path: pathlib.Path) -> list[dict]:
    import pymupdf

    doc = pymupdf.open(pdf_path)
    out = []
    for pi in range(len(doc)):
        pg = doc[pi]
        rect = pg.rect
        sx = 36.0 / max(rect.width, 1.0)
        sy = 48.0 / max(rect.height, 1.0)
        pix = pg.get_pixmap(matrix=pymupdf.Matrix(sx, sy), colorspace=pymupdf.csGRAY, alpha=False)
        arr = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width)
        thumb = np.full((48, 36), 255, dtype=np.uint8)
        ch, cw = min(arr.shape[0], 48), min(arr.shape[1], 36)
        thumb[:ch, :cw] = arr[:ch, :cw]

        blocks = pg.get_text("dict", flags=pymupdf.TEXTFLAGS_TEXT & ~pymupdf.TEXT_PRESERVE_IMAGES).get("blocks", [])
        lines_info = []
        sizes = []
        bold_chars = total_chars = 0
        for b in blocks:
            for ln in b.get("lines", []):
                spans = ln.get("spans", [])
                txt = "".join(sp.get("text", "") for sp in spans).strip()
                if not txt:
                    continue
                x0, y0, x1, _ = ln["bbox"]
                lines_info.append((y0, x0 / max(rect.width, 1.0), txt))
                for sp in spans:
                    sz = float(sp.get("size", 10.0))
                    nc = len(sp.get("text", ""))
                    sizes.extend([sz] * max(1, min(nc, 10)))
                    total_chars += nc
                    if (sp.get("flags", 0) & 16) or "bold" in sp.get("font", "").lower():
                        bold_chars += nc
        lines_info.sort(key=lambda r: r[0])
        txts = [r[2] for r in lines_info]
        x0s = [r[1] for r in lines_info]
        hdr = "\n".join(txts[:2])[:220]
        ftr = "\n".join(txts[-2:])[:220]
        top = "\n".join(txts[:10])[:650]
        bot = "\n".join(txts[-10:])[:650]
        pno = _parse_pno(txts)
        med_sz = float(np.median(sizes)) if sizes else 10.0
        max_sz = float(max(sizes)) if sizes else 10.0
        letters = [c for c in top[:350] if c.isalpha()]
        upper_top = sum(c.isupper() for c in letters) / max(len(letters), 1)
        out.append({
            "hdr": hdr,
            "ftr": ftr,
            "top": top,
            "bot": bot,
            "hdr_norm": _norm_header(txts),
            "pno": pno,
            "n_lines": len(txts),
            "n_chars": total_chars,
            "med_sz": med_sz,
            "max_sz": max_sz,
            "bold_frac": bold_chars / max(total_chars, 1),
            "upper_top": upper_top,
            "med_x0": float(np.median(x0s)) if x0s else 0.1,
            "start_cues": [int(bool(rx.search(top))) for rx in _START_RES],
            "end_cues": [int(bool(rx.search(bot))) for rx in _END_RES],
            "thumb": thumb.tobytes(),
        })
    doc.close()
    return out


def pair_diff_features(prev_p: dict, curr_p: dict) -> np.ndarray:
    """Compute `24d` non-textual boundary features between consecutive page dicts `(p-1, p)`."""
    t0 = np.frombuffer(prev_p["thumb"], dtype=np.uint8).astype(np.float32) / 255.0
    t1 = np.frombuffer(curr_p["thumb"], dtype=np.uint8).astype(np.float32) / 255.0
    l1_all = float(np.abs(t1 - t0).mean())
    # Top band (top 25% rows = 12*36 = 432 px) captures letterheads & captions directly
    l1_top = float(np.abs(t1[:432] - t0[:432]).mean())
    n0, n1 = float(np.linalg.norm(1.0 - t0)) + 1e-4, float(np.linalg.norm(1.0 - t1)) + 1e-4
    cos_ink = float(np.dot(1.0 - t0, 1.0 - t1) / (n0 * n1))

    pno0, pno1 = prev_p["pno"], curr_p["pno"]
    both_pno = float(pno0 > 0 and pno1 > 0)
    pno_cont = float(both_pno and abs((pno1 - pno0) - 1.0) < 0.01)
    pno_reset = float(pno1 == 1.0 and pno0 != 0.0)
    pno_jump = float(both_pno and (pno1 - pno0) != 1.0)

    hdr_j = _jaccard(prev_p["hdr_norm"], curr_p["hdr_norm"])
    ftr_j = _jaccard(_norm_header(prev_p["ftr"].splitlines()), _norm_header(curr_p["ftr"].splitlines()))

    sz_delta = np.clip((curr_p["max_sz"] - prev_p["max_sz"]) / 10.0, -2.0, 2.0)
    med_delta = np.clip((curr_p["med_sz"] - prev_p["med_sz"]) / 6.0, -2.0, 2.0)
    x0_delta = np.clip(abs(curr_p["med_x0"] - prev_p["med_x0"]) * 4.0, 0.0, 2.0)
    len_ratio = np.clip(np.log1p(curr_p["n_chars"]) - np.log1p(prev_p["n_chars"]), -3.0, 3.0) / 3.0
    blank_prev = float(prev_p["n_chars"] < 80)
    blank_curr = float(curr_p["n_chars"] < 80)
    bold_curr = curr_p["bold_frac"]
    upper_curr = curr_p["upper_top"]

    bot_trim = prev_p["bot"].rstrip()
    ends_mid_sent = float(bool(bot_trim) and bot_trim[-1] not in ".!?:;\"')")
    top_trim = curr_p["top"].lstrip()
    starts_lower = float(bool(top_trim) and top_trim[0].islower())

    sc = curr_p["start_cues"]
    ec = prev_p["end_cues"]
    return np.array([
        l1_all, l1_top, cos_ink, both_pno, pno_cont, pno_reset, pno_jump,
        hdr_j, ftr_j, sz_delta, med_delta, x0_delta, len_ratio,
        blank_prev, blank_curr, bold_curr, upper_curr, ends_mid_sent, starts_lower,
        float(sc[0]), float(sc[1]), float(sc[2]), float(ec[0]), float(ec[1]),
    ], dtype=np.float32)


def pair_text_string(prev_p: dict, curr_p: dict) -> str:
    p_tail = (prev_p["bot"] or prev_p["hdr"] or " ").strip()[-450:]
    c_head = (curr_p["top"] or curr_p["ftr"] or " ").strip()[:550]
    p_ftr = prev_p["ftr"].strip()[:120]
    c_hdr = curr_p["hdr"].strip()[:120]
    return f"query: {p_tail}\n[FTR] {p_ftr} [SEP] [HDR] {c_hdr}\n{c_head}"


class DocSplitPair(nn.Module):
    """End-to-end fine-tuned bilingual cross-page boundary classifier."""

    def __init__(self, model_name: str = "intfloat/multilingual-e5-small", feat_dim: int = PAIR_FEAT_DIM, hid: int = 64):
        super().__init__()
        from transformers import AutoModel

        self.backbone = AutoModel.from_pretrained(model_name)
        enc_d = self.backbone.config.hidden_size
        self.feat_net = nn.Sequential(
            nn.Linear(feat_dim, 64),
            nn.LayerNorm(64),
            nn.GELU(),
        )
        self.proj = nn.Sequential(
            nn.Linear(enc_d + 64, 128),
            nn.LayerNorm(128),
            nn.GELU(),
            nn.Dropout(0.2),
            nn.Linear(128, hid),
            nn.GELU(),
        )
        self.head = nn.Linear(hid, 1)

    def encode_pair(self, input_ids: torch.Tensor, attention_mask: torch.Tensor, pair_feats: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        out = self.backbone(input_ids=input_ids, attention_mask=attention_mask).last_hidden_state
        mask = attention_mask.unsqueeze(-1).to(out.dtype)
        pooled = (out * mask).sum(dim=1) / mask.sum(dim=1).clamp(min=1e-4)
        h = self.proj(torch.cat([pooled, self.feat_net(pair_feats.to(pooled.dtype))], dim=-1))
        logit = self.head(h).squeeze(-1)
        return logit, h

    def forward(self, input_ids: torch.Tensor, attention_mask: torch.Tensor, pair_feats: torch.Tensor) -> torch.Tensor:
        logit, _ = self.encode_pair(input_ids, attention_mask, pair_feats)
        return logit


class DocSplitSeqRefiner(nn.Module):
    """Lightweight global packet BiGRU refining Stage 1 boundary logits + embeddings across all packet gaps."""

    def __init__(self, hid: int = 64, seq_feat_dim: int = 8):
        super().__init__()
        self.in_net = nn.Sequential(nn.Linear(1 + hid + seq_feat_dim, 96), nn.LayerNorm(96), nn.GELU())
        self.gru = nn.GRU(96, 64, num_layers=2, batch_first=True, bidirectional=True, dropout=0.15)
        self.head = nn.Linear(128 + 1, 1)

    def forward(self, base_logits: torch.Tensor, base_emb: torch.Tensor, seq_feats: torch.Tensor) -> torch.Tensor:
        x = self.in_net(torch.cat([base_logits.unsqueeze(-1), base_emb, seq_feats], dim=-1))
        h, _ = self.gru(x)
        delta = self.head(torch.cat([h, base_logits.unsqueeze(-1)], dim=-1)).squeeze(-1)
        return base_logits + delta


def packet_seq_features(pages: list[dict]) -> np.ndarray:
    """Global packet-level cues for each gap `i` (`0..P-2`): relative pos, same-as-prev/global header frequency."""
    p_cnt = len(pages)
    if p_cnt < 2:
        return np.zeros((0, 8), dtype=np.float32)
    hdr_counts = collections.Counter(pg["hdr_norm"] for pg in pages if pg["hdr_norm"])
    feats = np.zeros((p_cnt - 1, 8), dtype=np.float32)
    for i in range(p_cnt - 1):
        a, b = pages[i], pages[i + 1]
        ha, hb = a["hdr_norm"], b["hdr_norm"]
        feats[i, 0] = (i + 1) / p_cnt
        feats[i, 1] = min(hdr_counts.get(ha, 0) / max(p_cnt, 1), 1.0)
        feats[i, 2] = min(hdr_counts.get(hb, 0) / max(p_cnt, 1), 1.0)
        feats[i, 3] = float(ha != hb)
        feats[i, 4] = float(b["pno"] == 1.0 and a["pno"] > 1.0)
        feats[i, 5] = float(a["pno"] > 0 and b["pno"] > 0 and (b["pno"] - a["pno"]) == 1.0)
        feats[i, 6] = np.log1p(p_cnt) / 6.0
        feats[i, 7] = _jaccard(ha, hb)
    return feats


def _score(probs: np.ndarray, labels: np.ndarray, thresh: float) -> dict:
    tp = int(((probs >= thresh) & (labels == 1)).sum())
    fp = int(((probs >= thresh) & (labels == 0)).sum())
    fn = int(((probs < thresh) & (labels == 1)).sum())
    return dict(
        f1=2 * tp / max(2 * tp + fp + fn, 1),
        prec=tp / max(tp + fp, 1),
        rec=tp / max(tp + fn, 1),
        tp=tp, fp=fp, fn=fn, thresh=thresh,
    )


def selftest() -> None:
    d0 = {"hdr": "A", "ftr": "1", "top": "Between Smith and Jones", "bot": "Dated today.", "hdr_norm": "a", "pno": 2.0, "n_lines": 10, "n_chars": 400, "med_sz": 11.0, "max_sz": 12.0, "bold_frac": 0.1, "upper_top": 0.1, "med_x0": 0.1, "start_cues": [0, 1, 0, 0], "end_cues": [0, 0], "thumb": bytes([240] * 48 * 36)}
    d1 = {"hdr": "COURT FILE", "ftr": "Page 1 of 3", "top": "AFFIDAVIT OF JANE DOE", "bot": "Sworn before me", "hdr_norm": "court file", "pno": 1.0, "n_lines": 12, "n_chars": 500, "med_sz": 11.0, "max_sz": 14.0, "bold_frac": 0.3, "upper_top": 0.8, "med_x0": 0.12, "start_cues": [1, 0, 1, 0], "end_cues": [1, 0], "thumb": bytes([200] * 48 * 36)}
    pf = pair_diff_features(d0, d1)
    sf = packet_seq_features([d0, d1])
    assert pf.shape == (PAIR_FEAT_DIM,) and sf.shape == (1, 8)
    ref = DocSplitSeqRefiner().eval()
    with torch.no_grad():
        out = ref(torch.zeros(1, 4), torch.zeros(1, 4, 64), torch.zeros(1, 4, 8))
        assert out.shape == (1, 4)
    print(f"DocSplitV3 selftest OK: pair_feat={pf.shape} seq_out={tuple(out.shape)}")


def prepare(args: argparse.Namespace) -> None:
    out_dir = pathlib.Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    cache_dir = out_dir / "pages"
    cache_dir.mkdir(exist_ok=True)

    test_shas, dev_shas, test_fams, dev_fams = set(), set(), set(), set()
    store_v4 = pathlib.Path(args.gold_stores[0]) if args.gold_stores else None
    if store_v4 and store_v4.is_dir():
        for sha_dir in store_v4.iterdir():
            sp = sha_dir / "source.json"
            if sp.is_file():
                part = json.loads(sp.read_text(encoding="utf-8")).get("partition")
                if part == "test":
                    test_shas.add(sha_dir.name)
                elif part == "development":
                    dev_shas.add(sha_dir.name)

    pss_sources = {}
    if args.pss_dataset and pathlib.Path(args.pss_dataset).is_file():
        pss = json.loads(pathlib.Path(args.pss_dataset).read_text(encoding="utf-8"))
        for s in pss["sources"]:
            sha, fam, sp = s["sha256"], s.get("family_id", ""), s.get("split", "unassigned")
            if sp == "test":
                test_shas.add(sha)
                if fam:
                    test_fams.add(fam)
            elif sp == "development":
                dev_shas.add(sha)
                if fam:
                    dev_fams.add(fam)
            pss_sources[sha] = s

    home = pathlib.Path(args.old_home) if args.old_home else None
    pdf_map: dict[str, pathlib.Path] = {}
    if home and (home / "corpus" / "corpus.sqlite").is_file():
        con = sqlite3.connect(str(home / "corpus" / "corpus.sqlite"))
        for sha, rel in con.execute("SELECT sha256, path FROM files").fetchall():
            if sha and rel and sha not in pdf_map:
                cand = home / rel
                if cand.is_file():
                    pdf_map[sha.lower()] = cand
        con.close()
    for cdir in [pathlib.Path(p) for p in args.corpus_dirs if pathlib.Path(p).exists()]:
        if (cdir / "corpus.sqlite").is_file():
            continue
        for pdf in cdir.rglob("*.pdf"):
            stem = pdf.stem.lower()
            if len(stem) == 64:
                pdf_map.setdefault(stem, pdf)
    if home:
        for sha, s in pss_sources.items():
            if sha not in pdf_map and s.get("path"):
                cand = home / s["path"]
                if cand.is_file():
                    pdf_map[sha] = cand

    records: dict[str, dict] = {}

    def register(sha: str, split: str, n_pages: int, edge_starts: list[int], fam: str, tag: str, mask: list[int] | None):
        if sha in test_shas or (fam and fam in test_fams):
            return
        if split == "train" and (sha in dev_shas or (fam and fam in dev_fams)):
            return
        if sha not in pdf_map or n_pages < 2:
            return
        if sha in records and not records[sha]["source_tag"].startswith("store_") and tag.startswith("store_"):
            return
        records[sha] = dict(
            sha=sha, split=split, n_pages=n_pages,
            edge_starts=sorted({p for p in edge_starts if 2 <= p <= n_pages}),
            known_mask=mask, family=fam or sha, source_tag=tag,
        )

    for sha, s in pss_sources.items():
        sp, fam, labels = s["split"], s.get("family_id", sha), s.get("labels") or {}
        if sp == "test" or not labels or sha in test_shas or fam in test_fams:
            continue
        if sp == "unassigned":
            if sha in dev_shas or fam in dev_fams:
                continue
            sp = "train"
        register(sha, sp, int(s["page_count"]), [int(p) for p, v in labels.items() if v == 1], fam, f"pss_{s['split']}", sorted(int(p) for p in labels.keys()))

    for sp_file in args.split_golds:
        sp_path = pathlib.Path(sp_file)
        if not sp_path.is_file():
            continue
        obj = json.loads(sp_path.read_text(encoding="utf-8"))
        tag = f"{sp_path.parent.parent.name}_{sp_path.stem}"
        for item in obj.get("sources", []):
            sha = item["sha256"]
            fam = pss_sources.get(sha, {}).get("family_id", "")
            if sha in test_shas or sha in dev_shas or (fam and (fam in test_fams or fam in dev_fams)):
                continue
            pgs = item.get("pages") or []
            if len(pgs) < 2:
                continue
            edge_st = [ds for ds in item.get("document_starts", []) if isinstance(ds, int)]
            register(sha, "train", max(pgs), edge_st, fam or sha, tag, sorted(p for p in pgs if p >= 2))

    singles = collections.Counter()
    singles_n = 0
    if store_v4 and store_v4.is_dir():
        for sha_dir in sorted(store_v4.iterdir()):
            sp = sha_dir / "source.json"
            if not sp.is_file():
                continue
            src = json.loads(sp.read_text(encoding="utf-8"))
            part = src.get("partition")
            if part not in ("train", "development"):
                continue
            sha = sha_dir.name
            if sha in test_shas:
                continue
            if sha not in pdf_map and home and src.get("pdf"):
                cand = home / src["pdf"]
                if cand.is_file():
                    pdf_map[sha] = cand
            if sha not in pdf_map:
                continue
            gfile = next(sha_dir.glob("structure/*/gold.json.gz"), None)
            if not gfile:
                continue
            g = json.loads(gzip.decompress(gfile.read_bytes()).decode("utf-8"))
            lines = g.get("lines", [])
            if not lines:
                continue
            max_p = max(int(l["page"]) for l in lines)
            if max_p < 2:
                continue
            line_id_page = {l["id"]: int(l["page"]) for l in lines}
            line_id_pos = {l["id"]: idx for idx, l in enumerate(lines)}
            typed = g.get("typed", [])
            non_own = {s["line_id"] for t in typed if t["region"] not in ("furniture", "page_label", "line_label") for s in t.get("spans", [])}
            by_page = collections.defaultdict(list)
            for l in lines:
                by_page[int(l["page"])].append(l["id"])
            root_seen = pending = False
            edge_st = []
            for u in g.get("units", []):
                if u.get("starts_document"):
                    if not root_seen:
                        root_seen = True
                    else:
                        pending = True
                if not u.get("document_type") and not pending:
                    continue
                first_lid = next((s["line_id"] for k in u["lines"] if k < len(typed) for s in typed[k].get("spans", []) if s["line_id"] in line_id_page), None)
                if first_lid is None:
                    continue
                if not root_seen:
                    root_seen = True
                    pending = False
                    continue
                if pending:
                    pending = False
                    pg = line_id_page[first_lid]
                    pos = line_id_pos[first_lid]
                    has_prior = any(line_id_pos[lid] < pos and lid in non_own for lid in by_page[pg])
                    if not has_prior and pg >= 2:
                        edge_st.append(pg)
            if part == "development":
                records[f"storedev:{sha}"] = dict(sha=sha, split="store_dev", n_pages=max_p, edge_starts=sorted(set(edge_st)), known_mask=None, family=sha, source_tag="store_v4_dev")
            elif edge_st:
                register(sha, "train", max_p, edge_st, sha, "store_v4_train", None)
            elif singles_n < args.max_singles:
                gg = src.get("genre_group", "unknown")
                if singles[gg] < max(60, args.max_singles // 6):
                    before = len(records)
                    register(sha, "train", max_p, [], sha, "store_single", None)
                    if len(records) > before:
                        singles[gg] += 1
                        singles_n += 1

    assert not ({r["sha"] for r in records.values()} & test_shas), "LEAKAGE!"
    by_sp = collections.Counter(r["split"] for r in records.values())
    by_tag = collections.Counter(r["source_tag"] for r in records.values())
    print(f"Consolidated records: {dict(by_sp)} | tags={dict(by_tag)}", flush=True)

    unique_shas = sorted({r["sha"] for r in records.values() if not (cache_dir / f"{r['sha']}.pkl.gz").is_file() and r["sha"] in pdf_map})
    print(f"Extracting lightweight page data for {len(unique_shas)} uncached PDFs (6 processes)...", flush=True)
    tasks = [(sha, str(pdf_map[sha]), str(cache_dir / f"{sha}.pkl.gz")) for sha in unique_shas]
    t0 = time.time()
    done = 0
    if tasks:
        with concurrent.futures.ProcessPoolExecutor(max_workers=6) as pool:
            for _ in pool.map(_prepare_pdf_worker, tasks, chunksize=8):
                done += 1
                if done % 250 == 0:
                    print(f"  prepared {done}/{len(unique_shas)} PDFs ({time.time()-t0:.1f}s)", flush=True)

    manifest = [r for r in records.values() if (cache_dir / f"{r['sha']}.pkl.gz").is_file()]
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"Wrote {len(manifest)} cached packet records -> {out_dir / 'manifest.json'} ({time.time()-t0:.1f}s)", flush=True)


def train(args: argparse.Namespace) -> None:
    import pickle
    from transformers import AutoTokenizer

    out_dir = pathlib.Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    data_dir = pathlib.Path(args.data_dir)
    manifest = json.loads((data_dir / "manifest.json").read_text(encoding="utf-8"))
    cache_dir = data_dir / "pages"

    pages_by_sha: dict[str, list[dict]] = {}
    for r in manifest:
        sha = r["sha"]
        if sha not in pages_by_sha:
            with gzip.open(cache_dir / f"{sha}.pkl.gz", "rb") as f:
                pages_by_sha[sha] = pickle.loads(f.read())

    train_recs = [r for r in manifest if r["split"] == "train"]
    pss_dev = [r for r in manifest if r["split"] == "development"]
    store_dev = [r for r in manifest if r["split"] == "store_dev"]

    rng = random.Random(args.seed)
    fams = sorted({r["family"] for r in train_recs})
    rng.shuffle(fams)
    cal_fams = set(fams[:max(1, len(fams) // 10)])
    fit_recs = [r for r in train_recs if r["family"] not in cal_fams]
    cal_recs = [r for r in train_recs if r["family"] in cal_fams]
    print(f"fit={len(fit_recs)} cal={len(cal_recs)} pss_dev={len(pss_dev)} store_dev={len(store_dev)}", flush=True)

    # Pre-build positive pairs, hard real negative pairs, and realistic single-doc stitch pairs
    pos_pairs, neg_pairs, single_docs = [], [], []
    for r in fit_recs:
        pgs = pages_by_sha[r["sha"]]
        n_pg = len(pgs)
        if n_pg < 2:
            continue
        pos_set = set(r["edge_starts"])
        known = r["known_mask"] if r["known_mask"] is not None else range(2, n_pg + 1)
        if r["source_tag"] == "store_single":
            single_docs.append(pgs)
        for pno in known:
            if not (2 <= pno <= n_pg):
                continue
            prev_p, curr_p = pgs[pno - 2], pgs[pno - 1]
            pf = pair_diff_features(prev_p, curr_p)
            txt = pair_text_string(prev_p, curr_p)
            if pno in pos_set:
                pos_pairs.append((txt, pf, 1.0))
            else:
                # Score hardness: header changes or visual shifts inside real docs are golden hard negatives
                hard = pf[7] < 0.7 or pf[1] > 0.08 or pf[5] > 0.5
                neg_pairs.append((txt, pf, 0.0, hard))

    hard_negs = [x[:3] for x in neg_pairs if x[3]]
    easy_negs = [x[:3] for x in neg_pairs if not x[3]]
    print(f"Real fit pairs: pos={len(pos_pairs)} hard_neg={len(hard_negs)} easy_neg={len(easy_negs)} single_pool={len(single_docs)}", flush=True)

    def build_eval_pairs(recs: list[dict]):
        texts, feats, metas = [], [], []
        for ri, r in enumerate(recs):
            pgs = pages_by_sha[r["sha"]]
            n_pg = len(pgs)
            pos_set = set(r["edge_starts"])
            known = set(r["known_mask"]) if r["known_mask"] is not None else set(range(2, n_pg + 1))
            for i in range(n_pg - 1):
                pno = i + 2
                texts.append(pair_text_string(pgs[i], pgs[i + 1]))
                feats.append(pair_diff_features(pgs[i], pgs[i + 1]))
                metas.append((ri, i, 1 if pno in pos_set else 0, pno in known))
        return texts, np.stack(feats) if feats else np.zeros((0, PAIR_FEAT_DIM), np.float32), metas

    tok = AutoTokenizer.from_pretrained(args.backbone)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    model = DocSplitPair(model_name=args.backbone).to(device)
    bb_params = list(model.backbone.parameters())
    hd_params = list(model.feat_net.parameters()) + list(model.proj.parameters()) + list(model.head.parameters())
    opt = torch.optim.AdamW([{"params": bb_params, "lr": args.lr}, {"params": hd_params, "lr": args.lr * 8.0}], weight_decay=0.02)

    cal_data = build_eval_pairs(cal_recs)
    pss_data = build_eval_pairs(pss_dev)
    st_data = build_eval_pairs(store_dev)

    @torch.no_grad()
    def infer_pairs(texts: list[str], feats: np.ndarray, bs: int = 96):
        model.eval()
        logits_all, emb_all = [], []
        for i in range(0, len(texts), bs):
            enc = tok(texts[i:i + bs], padding=True, truncation=True, max_length=args.max_len, return_tensors="pt").to(device)
            ft = torch.from_numpy(feats[i:i + bs]).to(device)
            with torch.amp.autocast("cuda", dtype=torch.bfloat16, enabled=device.type == "cuda"):
                lg, em = model.encode_pair(enc["input_ids"], enc["attention_mask"], ft)
            logits_all.append(lg.float().cpu().numpy())
            emb_all.append(em.float().cpu().numpy())
        return (
            np.concatenate(logits_all) if logits_all else np.zeros((0,), np.float32),
            np.concatenate(emb_all) if emb_all else np.zeros((0, 64), np.float32),
        )

    def eval_data(data, thresh: float):
        texts, feats, metas = data
        logits, _ = infer_pairs(texts, feats)
        probs = 1.0 / (1.0 + np.exp(-logits))
        kp = np.array([pr for pr, (_, _, _, k) in zip(probs, metas) if k], dtype=np.float32)
        ky = np.array([y for (_, _, y, k) in metas if k], dtype=np.int64)
        return kp, ky, _score(kp, ky, thresh)

    # Synthetic multi-doc boundary builder (~4000 realistic packet seams per epoch)
    def sample_synth_pos(k: int):
        out = []
        if len(single_docs) < 2:
            return out
        for _ in range(k):
            da, db = rng.sample(single_docs, 2)
            # Either tail->head seam (90%) or random internal page -> first page (10%)
            pa = da[-1] if rng.random() < 0.8 else rng.choice(da)
            pb = db[0]
            out.append((pair_text_string(pa, pb), pair_diff_features(pa, pb), 1.0))
        return out

    best_cal = -1.0
    best_th = 0.5
    steps_per_ep = max(1, (len(pos_pairs) * 3 + 3500) // args.batch_size)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=args.epochs * steps_per_ep)

    for ep in range(1, args.epochs + 1):
        t0 = time.time()
        model.train()
        synth_pos = sample_synth_pos(min(len(single_docs) * 3, max(800, len(pos_pairs) * 2)))
        epoch_pos = pos_pairs * 2 + synth_pos
        n_neg = min(len(hard_negs) + len(easy_negs), int(len(epoch_pos) * 2.5))
        epoch_neg = rng.sample(hard_negs, min(len(hard_negs), n_neg // 2))
        if len(epoch_neg) < n_neg and easy_negs:
            epoch_neg += rng.sample(easy_negs, min(len(easy_negs), n_neg - len(epoch_neg)))
        samples = epoch_pos + epoch_neg
        rng.shuffle(samples)

        tr_loss = 0.0
        n_steps = 0
        for i in range(0, len(samples), args.batch_size):
            chunk = samples[i:i + args.batch_size]
            enc = tok([c[0] for c in chunk], padding=True, truncation=True, max_length=args.max_len, return_tensors="pt").to(device)
            ft = torch.from_numpy(np.stack([c[1] for c in chunk])).to(device)
            yt = torch.tensor([c[2] for c in chunk], dtype=torch.float32, device=device)
            opt.zero_grad(set_to_none=True)
            with torch.amp.autocast("cuda", dtype=torch.bfloat16, enabled=device.type == "cuda"):
                lg = model(enc["input_ids"], enc["attention_mask"], ft)
                loss = F.binary_cross_entropy_with_logits(lg.float(), yt, pos_weight=torch.tensor([1.5], device=device))
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            sched.step()
            tr_loss += float(loss.item())
            n_steps += 1

        cp, cy, _ = eval_data(cal_data, 0.5)
        b_th, b_f1 = 0.5, -1.0
        for th in np.linspace(0.25, 0.85, 25):
            st = _score(cp, cy, float(th))
            if st["f1"] > b_f1:
                b_f1, b_th = st["f1"], float(th)
        _, _, p_st = eval_data(pss_data, b_th)
        _, _, s_st = eval_data(st_data, b_th)
        print(
            f"[Stage1] ep {ep}/{args.epochs} ({time.time()-t0:.1f}s) loss={tr_loss/max(n_steps,1):.4f} "
            f"cal_f1={b_f1:.4f}@{b_th:.2f} | "
            f"pss_dev f1={p_st['f1']:.4f} (p={p_st['prec']:.3f} r={p_st['rec']:.3f}) | "
            f"store_dev f1={s_st['f1']:.4f} (p={s_st['prec']:.3f} r={s_st['rec']:.3f})",
            flush=True,
        )
        if b_f1 >= best_cal:
            best_cal, best_th = b_f1, b_th
            torch.save({"model": model.state_dict(), "thresh": best_th, "pss_dev": p_st, "store_dev": s_st}, out_dir / "docsplit_v3_pair.pt")

    # Stage 2: Global Packet Sequence Refiner over best Stage 1 pair outputs
    ck = torch.load(out_dir / "docsplit_v3_pair.pt", map_location="cpu", weights_only=False)
    model.load_state_dict(ck["model"])
    model.to(device).eval()

    def build_seq_packets(recs: list[dict]):
        texts, feats, metas = build_eval_pairs(recs)
        logits, embs = infer_pairs(texts, feats)
        grouped = collections.defaultdict(list)
        for idx, (ri, gi, y, k) in enumerate(metas):
            grouped[ri].append((gi, logits[idx], embs[idx], y, k))
        pkts = []
        for ri, r in enumerate(recs):
            items = sorted(grouped[ri], key=lambda x: x[0])
            if not items:
                continue
            pgs = pages_by_sha[r["sha"]]
            sfeats = packet_seq_features(pgs)
            pkts.append((
                np.array([x[1] for x in items], dtype=np.float32),
                np.stack([x[2] for x in items]).astype(np.float32),
                sfeats,
                np.array([x[3] for x in items], dtype=np.float32),
                np.array([1.0 if x[4] else 0.0 for x in items], dtype=np.float32),
            ))
        return pkts

    fit_pkts = build_seq_packets([r for r in fit_recs if r["edge_starts"] or r["source_tag"] != "store_single"])
    cal_pkts = build_seq_packets(cal_recs)
    pss_pkts = build_seq_packets(pss_dev)
    st_pkts = build_seq_packets(store_dev)

    refiner = DocSplitSeqRefiner().to(device)
    r_opt = torch.optim.AdamW(refiner.parameters(), lr=1e-3, weight_decay=0.05)

    def eval_seq(pkts, thresh: float):
        refiner.eval()
        ps, ys = [], []
        with torch.no_grad():
            for bl, be, sf, y, mk in pkts:
                out = refiner(torch.from_numpy(bl)[None].to(device), torch.from_numpy(be)[None].to(device), torch.from_numpy(sf)[None].to(device))[0]
                pr = torch.sigmoid(out).cpu().numpy()
                keep = mk > 0.5
                ps.append(pr[keep])
                ys.append(y[keep])
        ap = np.concatenate(ps) if ps else np.zeros((0,), np.float32)
        ay = np.concatenate(ys) if ys else np.zeros((0,), np.int64)
        return ap, ay, _score(ap, ay, thresh)

    best_seq_cal = -1.0
    for ep in range(1, 21):
        refiner.train()
        rng.shuffle(fit_pkts)
        for bl, be, sf, y, mk in fit_pkts:
            r_opt.zero_grad(set_to_none=True)
            out = refiner(torch.from_numpy(bl)[None].to(device), torch.from_numpy(be)[None].to(device), torch.from_numpy(sf)[None].to(device))[0]
            loss = (F.binary_cross_entropy_with_logits(out, torch.from_numpy(y).to(device), reduction="none", pos_weight=torch.tensor([1.5], device=device)) * torch.from_numpy(mk).to(device)).sum() / max(mk.sum(), 1.0)
            loss.backward()
            r_opt.step()
        cp, cy, _ = eval_seq(cal_pkts, 0.5)
        b_th, b_f1 = 0.5, -1.0
        for th in np.linspace(0.25, 0.85, 25):
            st = _score(cp, cy, float(th))
            if st["f1"] > b_f1:
                b_f1, b_th = st["f1"], float(th)
        if b_f1 >= best_seq_cal:
            best_seq_cal = b_f1
            _, _, p2 = eval_seq(pss_pkts, b_th)
            _, _, s2 = eval_seq(st_pkts, b_th)
            torch.save({"refiner": refiner.state_dict(), "thresh": b_th, "pss_dev": p2, "store_dev": s2}, out_dir / "docsplit_v3_seq.pt")
            print(f"[Stage2] ep {ep}/20 cal_f1={b_f1:.4f}@{b_th:.2f} | pss_dev f1={p2['f1']:.4f} (p={p2['prec']:.3f} r={p2['rec']:.3f}) | store_dev f1={s2['f1']:.4f} (p={s2['prec']:.3f} r={s2['rec']:.3f})", flush=True)

    # Export ONNX for CPU inference + ORT verification
    d_ids = torch.ones((1, 32), dtype=torch.long)
    d_msk = torch.ones((1, 32), dtype=torch.long)
    d_ft = torch.zeros((1, PAIR_FEAT_DIM), dtype=torch.float32)
    torch.onnx.export(
        model.to("cpu").eval(), (d_ids, d_msk, d_ft), str(out_dir / "docsplit_v3_pair.onnx"),
        input_names=["input_ids", "attention_mask", "pair_feats"], output_names=["logit"],
        dynamic_axes={"input_ids": {0: "b", 1: "t"}, "attention_mask": {0: "b", 1: "t"}, "pair_feats": {0: "b"}, "logit": {0: "b"}},
        opset_version=17, dynamo=False,
    )
    torch.onnx.export(
        refiner.to("cpu").eval(), (torch.zeros(1, 8), torch.zeros(1, 8, 64), torch.zeros(1, 8, 8)),
        str(out_dir / "docsplit_v3_seq.onnx"),
        input_names=["base_logits", "base_emb", "seq_feats"], output_names=["refined_logits"],
        dynamic_axes={"base_logits": {0: "b", 1: "p"}, "base_emb": {0: "b", 1: "p"}, "seq_feats": {0: "b", 1: "p"}, "refined_logits": {0: "b", 1: "p"}},
        opset_version=17, dynamo=False,
    )
    try:
        import onnxruntime as ort
        s1 = ort.InferenceSession(str(out_dir / "docsplit_v3_pair.onnx"), providers=["CPUExecutionProvider"])
        o1 = s1.run(None, {"input_ids": np.ones((2, 16), np.int64), "attention_mask": np.ones((2, 16), np.int64), "pair_feats": np.zeros((2, PAIR_FEAT_DIM), np.float32)})[0]
        s2_ort = ort.InferenceSession(str(out_dir / "docsplit_v3_seq.onnx"), providers=["CPUExecutionProvider"])
        o2 = s2_ort.run(None, {"base_logits": np.zeros((1, 5), np.float32), "base_emb": np.zeros((1, 5, 64), np.float32), "seq_feats": np.zeros((1, 5, 8), np.float32)})[0]
        print(f"ORT CPU check OK: pair={o1.shape} seq={o2.shape}", flush=True)
    except Exception as exc:
        print("ORT check warn:", exc, flush=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("selftest")

    cp = sub.add_parser("prepare")
    cp.add_argument("out_dir")
    cp.add_argument("--gold-stores", nargs="+", required=True)
    cp.add_argument("--pss-dataset", default="")
    cp.add_argument("--split-golds", nargs="*", default=[])
    cp.add_argument("--corpus-dirs", nargs="+", default=[])
    cp.add_argument("--old-home", default="")
    cp.add_argument("--max-singles", type=int, default=1500)

    tp = sub.add_parser("train")
    tp.add_argument("data_dir")
    tp.add_argument("out_dir")
    tp.add_argument("--backbone", default="intfloat/multilingual-e5-small")
    tp.add_argument("--max-len", type=int, default=384)
    tp.add_argument("--batch-size", type=int, default=24)
    tp.add_argument("--epochs", type=int, default=6)
    tp.add_argument("--lr", type=float, default=3e-5)
    tp.add_argument("--seed", type=int, default=42)

    args = ap.parse_args()
    if args.cmd == "selftest":
        selftest()
    elif args.cmd == "prepare":
        prepare(args)
    elif args.cmd == "train":
        train(args)


if __name__ == "__main__":
    main()

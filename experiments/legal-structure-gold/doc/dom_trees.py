"""Extract structural heading and body trees from cached statutory XML/HTML DOMs for Construct pretraining."""
from __future__ import annotations

import argparse
import html.parser
import json
import os
import pathlib
import random
import re
import sys
import xml.etree.ElementTree as ET
from typing import Iterable

import torch

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import docparse  # noqa: E402

# Mirror legal-pdf-structure-model/src/regions.rs
REG_TEXT = 1
REG_LIST_ITEM = 2
REG_HEADING = 3
REG_PROVISION = 16

# Mirror legal-pdf-structure-model/src/machine/lines.rs
COUNTS = ("1", "1.1", "1.1.1", "1.1.1.1", "a", "A", "i", "I", "bullet")
WRAPS = ("()", "[]", ")", ".", "")

ROMAN_VAL = {"I": 1, "V": 5, "X": 10, "L": 50, "C": 100, "D": 500, "M": 1000}


def roman_to_int(s: str) -> int | None:
    s = s.strip().upper()
    if not s or any(ch not in ROMAN_VAL for ch in s):
        return None
    total = 0
    prev = 0
    for ch in reversed(s):
        v = ROMAN_VAL[ch]
        total = total - v if v < prev else total + v
        prev = v
    return total if 1 <= total <= 200 else None


def family_id(count_str: str, wrap_str: str) -> int:
    return COUNTS.index(count_str) * 5 + WRAPS.index(wrap_str) + 1


def parse_marker(raw: str | None, prefer_roman: bool = False) -> tuple[int, int, int]:
    """Return (family, value, prefix_depth) matching legal_pdf_doc::reader::line_markers."""
    if not raw:
        return 0, -1, 0
    s = " ".join(raw.split()).strip()
    if not s:
        return 0, -1, 0

    # Strip leading division words ("PART 1", "PARTIE I", "Division II", etc.)
    worded_m = re.match(r"^(?:PART(?:IE)?|DIVISION|SUBDIVISION|SOUS-SECTION|CHAPTER|CHAPITRE|SECTION|ARTICLE|SCHEDULE|ANNEXE|APPENDIX)\s+(.+)$", s, re.I)
    if worded_m:
        s = worded_m.group(1).strip()

    # Check wrapper
    wrap = ""
    inner = s
    if len(s) >= 3 and s[0] == "(" and ")" in s:
        wrap = "()"
        inner = s[1:s.index(")")].strip()
    elif len(s) >= 3 and s[0] == "[" and "]" in s:
        wrap = "[]"
        inner = s[1:s.index("]")].strip()
    elif s.endswith(")") and "(" not in s:
        wrap = ")"
        inner = s[:-1].strip()
    elif s.endswith(".") and re.match(r"^[A-Za-z0-9.]+$", s[:-1]):
        wrap = "."
        inner = s[:-1].strip()
    else:
        inner = s.split()[0] if " " in s else s

    inner = inner.strip()
    if not inner:
        return 0, -1, 0

    # Strip trailing letter suffix like "5.1a" -> count on "5.1" if needed
    parts = [p for p in inner.split(".") if p]
    if parts and all(p.isdigit() for p in parts) and len(parts) <= 4:
        count_str = COUNTS[len(parts) - 1]
        val = int(parts[-1])
        return family_id(count_str, wrap), val, len(parts) - 1

    # Pure decimal with letter suffix like "5.1" or "12A"
    m_dec_alpha = re.match(r"^(\d+(?:\.\d+)*)[A-Za-z]$", inner)
    if m_dec_alpha:
        sub_parts = m_dec_alpha.group(1).split(".")
        if len(sub_parts) <= 4:
            return family_id(COUNTS[len(sub_parts) - 1], wrap), int(sub_parts[-1]), len(sub_parts) - 1

    if len(inner) == 1 and inner.isalpha():
        low = inner.lower()
        if prefer_roman and low in ("i", "v", "x", "l", "c"):
            val = roman_to_int(inner)
            if val is not None:
                return family_id("i" if inner.islower() else "I", wrap), val, 0
        count_str = "a" if inner.islower() else "A"
        return family_id(count_str, wrap), ord(low) - ord("a") + 1, 0

    if inner.isalpha() and len(inner) <= 6:
        val = roman_to_int(inner)
        if val is not None:
            count_str = "i" if inner.islower() else "I"
            return family_id(count_str, wrap), val, 0

    if inner in ("•", "-", "*", "–", "—"):
        return family_id("bullet", ""), 0, 0

    return 0, -1, 0


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def compute_parent_sibling(depths: list[int]) -> tuple[list[int], list[int]]:
    """Convert node depths (0-based) in pre-order into Construct's (parent, sibling) indices.
    Matches grade/src/packs.rs: root nodes have parent[i] = i; first child of parent p (or node 0)
    has sibling[i] = i; subsequent children at same parent/depth have sibling[i] = prev_sibling."""
    n = len(depths)
    parent = [0] * n
    sibling = [0] * n
    # Stack of (node_idx, depth)
    anc_stack: list[tuple[int, int]] = []
    # Map parent_sentinel (-1 for roots, or parent_idx) -> last direct child idx
    last_child: dict[int, int] = {}
    for i, d in enumerate(depths):
        while anc_stack and anc_stack[-1][1] >= d:
            anc_stack.pop()
        p_sentinel = anc_stack[-1][0] if anc_stack else -1
        parent[i] = i if p_sentinel == -1 else p_sentinel
        prev_sib = last_child.get(p_sentinel)
        sibling[i] = i if prev_sib is None else prev_sib
        last_child[p_sentinel] = i
        anc_stack.append((i, d))
    return parent, sibling


def pack_tree_dict(rows: list[dict], source: str, kind: str) -> dict | None:
    """Pack extracted node dicts into exact tensors matching Construct inputs + targets."""
    n = len(rows)
    if n < 2:
        return None
    depths = [r["depth"] for r in rows]
    parent, sibling = compute_parent_sibling(depths)
    # Build enclosing heading id for Construct's heading_states: -1 since DOM pretraining runs standalone without lines
    return {
        "source": source,
        "kind": kind,
        "n": n,
        "templates": torch.zeros(n, dtype=torch.int64),
        "anchors": torch.tensor([r["anchor"] for r in rows], dtype=torch.int64),
        "family": torch.tensor([r["family"] for r in rows], dtype=torch.int64),
        "value": torch.tensor([r["value"] for r in rows], dtype=torch.int64),
        "prefix": torch.tensor([r["prefix"] for r in rows], dtype=torch.int64),
        "section": torch.tensor([r["section"] for r in rows], dtype=torch.int64),
        "x0": torch.tensor([r["x0"] for r in rows], dtype=torch.float32),
        "size": torch.tensor([r["size"] for r in rows], dtype=torch.float32),
        "looks": torch.tensor([r["look"] for r in rows], dtype=torch.int64),
        "pages": torch.tensor([r["page"] for r in rows], dtype=torch.int64),
        "roles": torch.tensor([r["role"] for r in rows], dtype=torch.int64),
        "parent": torch.tensor(parent, dtype=torch.int64),
        "sibling": torch.tensor(sibling, dtype=torch.int64),
        "sibling_from": torch.tensor(sibling, dtype=torch.int64),
        "gap": torch.tensor([r["gap"] for r in rows], dtype=torch.int64),
        "depth": torch.tensor(depths, dtype=torch.int64),
    }


def chunk_rows(rows: list[dict], max_nodes: int) -> list[list[dict]]:
    """Split oversized node lists (> max_nodes) at depth-0 boundaries."""
    if len(rows) <= max_nodes:
        return [rows] if len(rows) >= 2 else []
    chunks: list[list[dict]] = []
    cur: list[dict] = []
    min_d = min(r["depth"] for r in rows)
    for r in rows:
        if len(cur) >= max_nodes and r["depth"] == min_d:
            if len(cur) >= 2:
                chunks.append(cur)
            cur = []
        cur.append(r)
    if len(cur) >= 2:
        chunks.append(cur)
    # Rebase pages and section monotonically inside each chunk
    out = []
    for ch in chunks:
        base_p = ch[0]["page"]
        out.append([{**r, "page": r["page"] - base_p} for r in ch])
    return out


def extract_justice_xml(xml_text: str) -> tuple[list[dict], list[dict]]:
    """Extract (heading_rows, body_rows) from a laws-lois.justice.gc.ca statute/regulation XML."""
    root = ET.fromstring(xml_text.lstrip("\ufeff"))
    body = root.find("Body")
    if body is None:
        return [], []

    heading_rows: list[dict] = []
    body_rows: list[dict] = []
    sec_idx = 0

    PROVISION_TAGS = {
        "Section": (0, REG_PROVISION, False, 10),
        "Subsection": (1, REG_PROVISION, False, 11),
        "Paragraph": (2, REG_PROVISION, False, 12),
        "Subparagraph": (3, REG_PROVISION, True, 13),
        "Clause": (4, REG_PROVISION, False, 14),
        "Subclause": (5, REG_PROVISION, True, 15),
        "Definition": (2, REG_LIST_ITEM, False, 16),
    }

    def walk(el: ET.Element, prov_depth: int, page_counter: list[int]):
        nonlocal sec_idx
        tag = _local(el.tag)
        if tag == "Heading":
            try:
                lv = max(1, min(6, int(el.get("level", "1"))))
            except ValueError:
                lv = 1
            lbl = el.findtext("Label")
            fam, val, pref = parse_marker(lbl, prefer_roman=True)
            sec_idx += 1
            pg = len(heading_rows) // 2 + len(body_rows) // 25
            heading_rows.append({
                "depth": lv - 1,
                "anchor": min(lv, 9),
                "family": fam,
                "value": val,
                "prefix": pref,
                "section": sec_idx,
                "x0": 0.12 + 0.03 * (lv - 1),
                "size": max(0.85, 1.45 - 0.10 * (lv - 1)),
                "look": 100 + lv,
                "page": pg,
                "role": REG_HEADING,
                "gap": 0,
            })
            for child in el:
                walk(child, prov_depth, page_counter)
            return

        if tag in PROVISION_TAGS:
            semantic_d, role, prefer_roman, look_id = PROVISION_TAGS[tag]
            lbl = el.findtext("Label")
            fam, val, pref = parse_marker(lbl, prefer_roman=prefer_roman)
            d = prov_depth
            pg = len(body_rows) // 26
            gap = 1 if (sec_idx > 0 and body_rows and body_rows[-1]["section"] != sec_idx) else 0
            body_rows.append({
                "depth": min(d, 7),
                "anchor": 0,
                "family": fam,
                "value": val,
                "prefix": pref,
                "section": sec_idx,
                "x0": 0.09 + 0.03 * min(d, 6),
                "size": 1.0,
                "look": look_id,
                "page": pg,
                "role": role,
                "gap": gap,
            })
            next_d = d + 1
            for child in el:
                walk(child, next_d, page_counter)
            return

        for child in el:
            walk(child, prov_depth, page_counter)

    walk(body, 0, [0])
    # Also include Schedule elements if present
    for sched in root.findall("Schedule"):
        walk(sched, 0, [0])

    # Normalize depths monotonically in pre-order (no depth skips from e.g. 0 to 3)
    for seq in (heading_rows, body_rows):
        stack: list[int] = []
        for r in seq:
            raw_d = r["depth"]
            while stack and stack[-1] >= raw_d:
                stack.pop()
            r["depth"] = min(len(stack), 7)
            stack.append(raw_d)

    return heading_rows, body_rows


def extract_bc_xml(xml_text: str) -> tuple[list[dict], list[dict]]:
    """Extract (heading_rows, body_rows) from free.bcpublications.ca act/regulation XML."""
    root = ET.fromstring(xml_text.lstrip("\ufeff"))
    heading_rows: list[dict] = []
    body_rows: list[dict] = []
    sec_idx = 0

    HEADING_TAGS = {"part": 1, "division": 2, "subdivision": 3, "heading": 4, "title": 1, "subtitle": 2}
    PROV_TAGS = {
        "section": (REG_PROVISION, False, 10),
        "subsection": (REG_PROVISION, False, 11),
        "paragraph": (REG_PROVISION, False, 12),
        "subparagraph": (REG_PROVISION, True, 13),
        "clause": (REG_PROVISION, False, 14),
        "subclause": (REG_PROVISION, True, 15),
        "definition": (REG_LIST_ITEM, False, 16),
    }

    def walk(el: ET.Element, h_depth: int, prov_depth: int):
        nonlocal sec_idx
        tag = _local(el.tag).lower()
        if tag in HEADING_TAGS:
            lv = HEADING_TAGS[tag]
            num_txt = None
            for child in el:
                if _local(child.tag).lower() in ("num", "label"):
                    num_txt = "".join(child.itertext())
                    break
            fam, val, pref = parse_marker(num_txt, prefer_roman=True)
            sec_idx += 1
            heading_rows.append({
                "depth": min(lv - 1, 7),
                "anchor": min(lv, 9),
                "family": fam,
                "value": val,
                "prefix": pref,
                "section": sec_idx,
                "x0": 0.12 + 0.03 * min(lv - 1, 5),
                "size": max(0.85, 1.45 - 0.10 * (lv - 1)),
                "look": 100 + lv,
                "page": len(heading_rows) // 2 + len(body_rows) // 25,
                "role": REG_HEADING,
                "gap": 0,
            })
            for child in el:
                walk(child, h_depth + 1, prov_depth)
            return

        if tag in PROV_TAGS:
            role, prefer_roman, look_id = PROV_TAGS[tag]
            num_txt = None
            for child in el:
                if _local(child.tag).lower() in ("num", "label"):
                    num_txt = "".join(child.itertext())
                    break
            fam, val, pref = parse_marker(num_txt, prefer_roman=prefer_roman)
            gap = 1 if (sec_idx > 0 and body_rows and body_rows[-1]["section"] != sec_idx) else 0
            body_rows.append({
                "depth": min(prov_depth, 7),
                "anchor": 0,
                "family": fam,
                "value": val,
                "prefix": pref,
                "section": sec_idx,
                "x0": 0.09 + 0.03 * min(prov_depth, 6),
                "size": 1.0,
                "look": look_id,
                "page": len(body_rows) // 26,
                "role": role,
                "gap": gap,
            })
            for child in el:
                walk(child, h_depth, prov_depth + 1)
            return

        for child in el:
            walk(child, h_depth, prov_depth)

    walk(root, 0, 0)
    for seq in (heading_rows, body_rows):
        stack: list[int] = []
        for r in seq:
            raw_d = r["depth"]
            while stack and stack[-1] >= raw_d:
                stack.pop()
            r["depth"] = min(len(stack), 7)
            stack.append(raw_d)
    return heading_rows, body_rows


class _OntarioParser(html.parser.HTMLParser):
    TARGET_CLASSES = {
        "partnum-e": ("heading", 0, False, 101),
        "part-e": ("heading", 0, False, 101),
        "subpart-e": ("heading", 1, False, 102),
        "heading1-e": ("heading", 2, False, 103),
        "heading2-e": ("heading", 3, False, 104),
        "headnote-e": ("heading", 3, False, 104),
        "section": ("body", 0, False, 10),
        "section-e": ("body", 0, False, 10),
        "subsection-e": ("body", 1, False, 11),
        "paragraph-e": ("body", 2, False, 12),
        "defparagraph-e": ("body", 2, False, 12),
        "subpara-e": ("body", 3, True, 13),
        "subparagraph-e": ("body", 3, True, 13),
        "clause-e": ("body", 4, False, 14),
        "defclause-e": ("body", 4, False, 14),
        "subclause-e": ("body", 5, True, 15),
        "defsubclause-e": ("body", 5, True, 15),
        "definition-e": ("body", 1, False, 16),
    }

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.items: list[tuple[str, str]] = []
        self._cur_cls: str | None = None
        self._buf: list[str] = []

    def handle_starttag(self, tag: str, attrs):
        if tag == "p":
            cls = dict(attrs).get("class", "")
            first = cls.split()[0] if cls else ""
            if first in self.TARGET_CLASSES:
                self._cur_cls = first
                self._buf = []

    def handle_data(self, data: str):
        if self._cur_cls is not None:
            self._buf.append(data)

    def handle_endtag(self, tag: str):
        if tag == "p" and self._cur_cls is not None:
            txt = " ".join("".join(self._buf).split()).strip()
            if txt:
                self.items.append((self._cur_cls, txt))
            self._cur_cls = None
            self._buf = []


def extract_ontario_html(html_text: str) -> tuple[list[dict], list[dict]]:
    p = _OntarioParser()
    p.feed(html_text)
    heading_rows: list[dict] = []
    body_rows: list[dict] = []
    sec_idx = 0
    for cls, txt in p.items:
        kind, d, prefer_roman, look_id = _OntarioParser.TARGET_CLASSES[cls]
        first_tok = txt.split()[0] if txt else ""
        fam, val, pref = parse_marker(first_tok, prefer_roman=prefer_roman)
        if fam == 0 and kind == "heading":
            fam, val, pref = parse_marker(txt[:24], prefer_roman=True)
        if kind == "heading":
            sec_idx += 1
            heading_rows.append({
                "depth": d,
                "anchor": min(d + 1, 9),
                "family": fam,
                "value": val,
                "prefix": pref,
                "section": sec_idx,
                "x0": 0.12 + 0.03 * min(d, 5),
                "size": max(0.85, 1.45 - 0.10 * d),
                "look": look_id,
                "page": len(heading_rows) // 2 + len(body_rows) // 25,
                "role": REG_HEADING,
                "gap": 0,
            })
        else:
            gap = 1 if (sec_idx > 0 and body_rows and body_rows[-1]["section"] != sec_idx) else 0
            role = REG_PROVISION if fam > 0 else REG_TEXT
            body_rows.append({
                "depth": min(d, 7),
                "anchor": 0,
                "family": fam,
                "value": val,
                "prefix": pref,
                "section": sec_idx,
                "x0": 0.09 + 0.03 * min(d, 6),
                "size": 1.0,
                "look": look_id,
                "page": len(body_rows) // 26,
                "role": role,
                "gap": gap,
            })
    for seq in (heading_rows, body_rows):
        stack: list[int] = []
        for r in seq:
            raw_d = r["depth"]
            while stack and stack[-1] >= raw_d:
                stack.pop()
            r["depth"] = min(len(stack), 7)
            stack.append(raw_d)
    return heading_rows, body_rows


def iter_cached_sources(cache_dir: pathlib.Path, limit: int = 0) -> Iterable[tuple[str, str, str]]:
    """Yield (source_id, source_type, text) for cached XML/HTML laws without duplicates."""
    manifest = cache_dir / "manifest.jsonl"
    files_dir = cache_dir / "files"
    seen_sha = set()
    emitted = 0
    with open(manifest, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            if r.get("status") != "stored":
                continue
            url = r.get("url", "")
            if "robots" in url:
                continue
            sha = r.get("sha256") or r.get("file", "")
            if sha in seen_sha:
                continue
            rel = r.get("file", "")
            if not rel:
                continue
            if "laws-lois.justice.gc.ca" in url and "/XML/" in url:
                src_type = "justice_xml"
            elif "bcpublications.ca" in url and url.endswith("/xml"):
                src_type = "bc_xml"
            elif "www.ontario.ca" in url and "/statute/" in url and rel.endswith(".bin"):
                src_type = "ontario_html"
            else:
                continue
            fp = files_dir / rel
            if not fp.is_file():
                continue
            seen_sha.add(sha)
            txt = fp.read_text(encoding="utf-8", errors="replace")
            if src_type == "ontario_html":
                if not txt.startswith("{"):
                    continue
                try:
                    txt = json.loads(txt).get("content", "")
                except json.JSONDecodeError:
                    continue
            yield url, src_type, txt
            emitted += 1
            if limit > 0 and emitted >= limit:
                return


def verify_tree_invariants(tree: dict):
    """Assert every extracted tree satisfies Construct + tree_loss contracts."""
    n = tree["n"]
    assert n >= 2
    p = tree["parent"]
    s = tree["sibling"]
    idx = torch.arange(n)
    assert ((p >= 0) & (p <= idx)).all(), f"invalid parent in {tree['source']}"
    assert ((s >= 0) & (s <= idx)).all(), f"invalid sibling in {tree['source']}"
    assert (tree["family"] >= 0).all() and (tree["family"] < 64).all()
    assert (tree["roles"] >= 0).all() and (tree["roles"] < 17).all()
    assert (tree["gap"] >= 0).all() and (tree["gap"] < docparse.GAPS).all()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache-dir", default=r"E:\OpenLegalData\a2aj-law-pdfs")
    ap.add_argument("--out", default=r"benchmarks\local-data\dom-trees")
    ap.add_argument("--limit", type=int, default=0, help="Max source documents (0 = all)")
    ap.add_argument("--max-nodes", type=int, default=1536)
    ap.add_argument("--shard-trees", type=int, default=2000)
    ap.add_argument("--dev-frac", type=float, default=0.05)
    ap.add_argument("--seed", type=int, default=42)
    args = ap.parse_args()

    cache_dir = pathlib.Path(args.cache_dir)
    out_dir = pathlib.Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    rng = random.Random(args.seed)
    stats = {"sources": 0, "errors": 0, "headings": 0, "bodies": 0, "heading_nodes": 0, "body_nodes": 0}
    train_buf, dev_buf = [], []
    shards = {"train": [], "dev": []}

    def flush(split: str, buf: list[dict]):
        if not buf:
            return
        idx = len(shards[split])
        fname = f"{split}-{idx:04d}.pt"
        torch.save(buf, out_dir / fname)
        shards[split].append({"file": fname, "trees": len(buf), "nodes": sum(t["n"] for t in buf)})
        buf.clear()

    for url, src_type, txt in iter_cached_sources(cache_dir, limit=args.limit):
        stats["sources"] += 1
        try:
            if src_type == "justice_xml":
                h_rows, b_rows = extract_justice_xml(txt)
            elif src_type == "bc_xml":
                h_rows, b_rows = extract_bc_xml(txt)
            else:
                h_rows, b_rows = extract_ontario_html(txt)
        except Exception:
            stats["errors"] += 1
            continue

        split = "dev" if rng.random() < args.dev_frac else "train"
        buf = dev_buf if split == "dev" else train_buf

        for kind, rows in (("heading", h_rows), ("body", b_rows)):
            for chunk in chunk_rows(rows, args.max_nodes):
                tree = pack_tree_dict(chunk, url, kind)
                if tree is None:
                    continue
                verify_tree_invariants(tree)
                buf.append(tree)
                stats[f"{kind}s" if kind == "heading" else "bodies"] += 1
                stats[f"{kind}_nodes"] += tree["n"]
                if len(buf) >= args.shard_trees:
                    flush(split, buf)

    flush("train", train_buf)
    flush("dev", dev_buf)
    meta = {"cache_dir": str(cache_dir), "stats": stats, "shards": shards}
    (out_dir / "manifest.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(json.dumps(meta, indent=2))


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Backfill missing `table`, `quote`, and `list_item` labels onto `official-structure` statute gold
from cached official source XMLs (`laws-lois.justice.gc.ca`, BC XML) and official HTMLs.

Only rewrites `gold["typed"][i]` entries whose current `region == "text"` so existing `provision`,
`heading`, `marginal_note`, `furniture`, `page_label`, `title`, `contents`, and `note` labels are
strictly preserved. Never touches navigation/chrome elements outside document content.
"""
from __future__ import annotations

import argparse
import collections
import html.parser
import json
import os
import pathlib
import re
import sys
import xml.etree.ElementTree as ET

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "legal_pdf_corpus"))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import gold_store  # noqa: E402
import postcorrect  # noqa: E402

ALNUM_RE = re.compile(r"[^\w]+", re.UNICODE)


def norm_alnum(text: str) -> str:
    return "".join(ch.lower() for ch in text if ch.isalnum())


def norm_words(text: str) -> list[str]:
    return [w.lower() for w in ALNUM_RE.split(text) if w]


class _BodyTagExtractor(html.parser.HTMLParser):
    """Extract content-only (not header/nav/footer) table rows, blockquotes, and list items from HTML."""

    SKIP_TAGS = {"script", "style", "head", "nav", "header", "footer"}

    def __init__(self, host_hint: str = ""):
        super().__init__(convert_charrefs=True)
        self.host_hint = host_hint
        self.skip_depth = 0
        self.table_stack: list[bool] = []  # True if wrapper/layout table to ignore as table
        self.cur_row: list[str] | None = None
        self.in_cell = False
        self.cell_buf: list[str] = []
        self.quote_depth = 0
        self.quote_buf: list[str] = []
        self.li_depth = 0
        self.li_buf: list[str] = []

        self.table_rows: list[list[str]] = []
        self.quotes: list[str] = []
        self.list_items: list[str] = []

    def handle_starttag(self, tag: str, attrs):
        tag = tag.lower()
        attr_d = dict(attrs)
        cls = (attr_d.get("class") or "").lower()
        el_id = (attr_d.get("id") or "").lower()
        if tag in self.SKIP_TAGS or "dropdown" in cls or "navbar" in cls or "breadcrumb" in cls or el_id in ("toc", "sidebar", "footer"):
            self.skip_depth += 1
            return
        if self.skip_depth > 0:
            return
        if tag == "table":
            # Skip outer Manitoba/Quebec layout wrapper tables
            is_layout = any(k in cls for k in ("acttable", "regtable", "dropdown-menu", "layout"))
            self.table_stack.append(is_layout)
        elif tag == "tr" and self.table_stack and not self.table_stack[-1]:
            self.cur_row = []
        elif tag in ("td", "th") and self.cur_row is not None:
            self.in_cell = True
            self.cell_buf = []
        elif tag == "blockquote" or ("quote" in cls and tag in ("p", "div")):
            self.quote_depth += 1
            if self.quote_depth == 1:
                self.quote_buf = []
        elif tag in ("li", "dd") and "list-group-item" not in cls:
            self.li_depth += 1
            if self.li_depth == 1:
                self.li_buf = []

    def handle_data(self, data: str):
        if self.skip_depth > 0:
            return
        if self.in_cell:
            self.cell_buf.append(data)
        if self.quote_depth > 0:
            self.quote_buf.append(data)
        if self.li_depth > 0:
            self.li_buf.append(data)

    def handle_endtag(self, tag: str):
        tag = tag.lower()
        if self.skip_depth > 0:
            if tag in self.SKIP_TAGS:
                self.skip_depth -= 1
            return
        if tag in ("td", "th") and self.in_cell:
            self.in_cell = False
            txt = " ".join("".join(self.cell_buf).split()).strip()
            if self.cur_row is not None and txt:
                self.cur_row.append(txt)
            self.cell_buf = []
        elif tag == "tr" and self.cur_row is not None:
            if self.cur_row:
                self.table_rows.append(self.cur_row)
            self.cur_row = None
        elif tag == "table" and self.table_stack:
            self.table_stack.pop()
        elif tag in ("blockquote", "p", "div") and self.quote_depth > 0:
            self.quote_depth -= 1
            if self.quote_depth == 0:
                txt = " ".join("".join(self.quote_buf).split()).strip()
                if txt:
                    self.quotes.append(txt)
                self.quote_buf = []
        elif tag in ("li", "dd") and self.li_depth > 0:
            self.li_depth -= 1
            if self.li_depth == 0:
                txt = " ".join("".join(self.li_buf).split()).strip()
                if txt:
                    self.list_items.append(txt)
                self.li_buf = []


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def extract_xml_targets(xml_text: str) -> tuple[list[list[str]], list[str], list[str]]:
    """Extract (table_rows, quote_texts, list_item_texts) from Justice Canada / BC XML."""
    root = ET.fromstring(xml_text.lstrip("\ufeff"))
    table_rows: list[list[str]] = []
    quotes: list[str] = []
    list_items: list[str] = []

    for el in root.iter():
        tag = _local(el.tag)
        if tag in ("row", "trow"):
            cells = [" ".join("".join(c.itertext()).split()).strip()
                     for c in el if _local(c.tag) in ("entry", "cell")]
            cells = [c for c in cells if c]
            if cells:
                table_rows.append(cells)
        elif tag in ("QuotedText", "ReadAsText", "AmendedText", "Blockquote"):
            txt = " ".join("".join(el.itertext()).split()).strip()
            if txt:
                quotes.append(txt)
        elif tag == "Item":
            txt = " ".join("".join(el.itertext()).split()).strip()
            if txt:
                list_items.append(txt)

    return table_rows, quotes, list_items


def extract_html_targets(html_text: str, host: str = "") -> tuple[list[list[str]], list[str], list[str]]:
    # For LegisQuebec HTML, isolate document body if marker exists
    if "document-content" in html_text:
        html_text = html_text[html_text.find("document-content"):]
    p = _BodyTagExtractor(host)
    p.feed(html_text)
    return p.table_rows, p.quotes, p.list_items


class IndexPool:
    """Fast high-precision matcher for candidate XML/HTML blocks against PDF lines."""

    def __init__(self, items: list[str], extra_exact: list[str] | None = None):
        self.long_norms: list[str] = []
        self.exact_norms: set[str] = set()
        for s in items:
            na = norm_alnum(s)
            if len(na) >= 4:
                self.exact_norms.add(na)
            if len(na) >= 12:
                self.long_norms.append(na)
        if extra_exact:
            for s in extra_exact:
                na = norm_alnum(s)
                if len(na) >= 4:
                    self.exact_norms.add(na)
        # Keep items separated by '|' so cross-item concatenations never match
        self.joined = "|".join(self.long_norms)

    def matches(self, text: str, allow_short: bool = False) -> bool:
        if not self.exact_norms:
            return False
        parts = [p.strip() for p in text.split("|")] if "|" in text else [text]
        for part in parts:
            na = norm_alnum(part)
            if not na:
                continue
            if na in self.exact_norms:
                return True
            min_sub = 10 if allow_short else 18
            if len(na) >= min_sub and na in self.joined:
                return True
        full_na = norm_alnum(text)
        if len(full_na) >= 18:
            for item_na in self.long_norms:
                if len(item_na) >= 18 and item_na in full_na:
                    return True
        return False


def match_table_cells(line_text: str, line_spans: list[dict], row_cells: list[str]) -> list[list[dict]] | None:
    """If a row's multiple XML/HTML cells align cleanly onto a single line's spans, return per-column spans."""
    if len(row_cells) < 2 or len(line_spans) != 1:
        return None
    sp = line_spans[0]
    if sp.get("start", 0) != 0:
        return None
    full = line_text
    pos = 0
    cols: list[list[dict]] = []
    for cell_txt in row_cells:
        c_words = norm_words(cell_txt)
        if not c_words:
            continue
        # Find first word at/after pos, and last word
        first_w = re.search(re.escape(c_words[0]), full[pos:], re.I)
        if not first_w:
            return None
        s_idx = pos + first_w.start()
        end_pos = pos + first_w.end()
        if len(c_words) > 1:
            last_w = re.search(re.escape(c_words[-1]), full[end_pos:], re.I)
            if not last_w:
                return None
            end_pos = end_pos + last_w.end()
        cols.append([{"line_id": sp["line_id"], "start": s_idx, "end": end_pos}])
        pos = end_pos
    return cols if len(cols) >= 2 else None


def backfill_doc(gold: dict, table_rows: list[list[str]], quotes: list[str], list_items: list[str]) -> tuple[int, int, int, list[tuple[str, str]]]:
    typed = gold.get("typed", [])
    if not typed:
        return 0, 0, 0, []

    row_strings = [" ".join(r) for r in table_rows]
    all_cells = [c for r in table_rows for c in r]
    table_pool = IndexPool(row_strings, extra_exact=all_cells)
    # Build individual cell lookup for short adjacent table lines
    short_cells = {norm_alnum(c) for c in all_cells if 3 <= len(norm_alnum(c)) <= 40}
    quote_pool = IndexPool(quotes)
    list_pool = IndexPool(list_items)

    # Pass 1: strong matches for table, quote, list_item on current "text" lines
    new_tags: list[str | None] = [None] * len(typed)
    matched_row: list[list[str] | None] = [None] * len(typed)
    norm_rows = [(r, norm_alnum(" ".join(r))) for r in table_rows if len(norm_alnum(" ".join(r))) >= 10]

    for i, t in enumerate(typed):
        if t.get("region") != "text":
            continue
        txt = t.get("text", "")
        na = norm_alnum(txt)
        if not na:
            continue
        if table_pool.matches(txt, allow_short=False):
            new_tags[i] = "table"
            for r, nr in norm_rows:
                if na in nr or nr in na:
                    matched_row[i] = r
                    break
        elif list_pool.matches(txt, allow_short=False):
            new_tags[i] = "list_item"
        elif quote_pool.matches(txt, allow_short=False):
            new_tags[i] = "quote"

    # Pass 2: propagate "table" to immediate same-page "text" neighbours matching a table cell
    for pass_dir in (1, -1):
        rng_i = range(len(typed)) if pass_dir == 1 else range(len(typed) - 1, -1, -1)
        for i in rng_i:
            if new_tags[i] is not None or typed[i].get("region") != "text":
                continue
            prev_i = i - pass_dir
            if 0 <= prev_i < len(typed) and typed[prev_i].get("page") == typed[i].get("page"):
                if new_tags[prev_i] == "table" or typed[prev_i].get("region") == "table":
                    raw = typed[i].get("text", "")
                    parts = [norm_alnum(p) for p in raw.split("|")]
                    if any(na and (na in short_cells or table_pool.matches(raw, allow_short=True)) for na in parts):
                        new_tags[i] = "table"

    # Apply edits cleanly
    cnt_tbl = cnt_q = cnt_li = 0
    samples: list[tuple[str, str]] = []
    for i, tag in enumerate(new_tags):
        if tag is None:
            continue
        t = typed[i]
        t["region"] = tag
        if tag == "table":
            cnt_tbl += 1
            if not t.get("cells"):
                cols = match_table_cells(t.get("text", ""), t.get("spans", []), matched_row[i] or [])
                t["cells"] = cols if cols is not None else [t.get("spans", [])]
        elif tag == "quote":
            cnt_q += 1
        elif tag == "list_item":
            cnt_li += 1
        if len(samples) < 5:
            samples.append((tag, " ".join(t.get("text", "").split())[:100]))
    return cnt_tbl, cnt_q, cnt_li, samples


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--store", type=pathlib.Path, default=None, help="Override gold_store.ROOT directory")
    ap.add_argument("--pairs", type=pathlib.Path, default=pathlib.Path(r"E:\OpenLegalData\official-gold\pairs.jsonl"))
    ap.add_argument("--files-dir", type=pathlib.Path, default=pathlib.Path(r"E:\OpenLegalData\a2aj-law-pdfs\files"))
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--show-samples", type=int, default=5)
    args = ap.parse_args()
    if args.store is not None:
        gold_store.ROOT = args.store

    pairs_by_sha = {}
    with open(args.pairs, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            r = json.loads(line)
            pairs_by_sha[r["sha256"]] = r

    stats = collections.Counter()
    samples_shown = 0
    for entry in os.scandir(gold_store.ROOT):
        if not entry.is_dir():
            continue
        sha = entry.name
        pair = pairs_by_sha.get(sha)
        if not pair:
            continue
        src = gold_store.source(sha)
        if not src or src.get("label_source") != "official-structure":
            continue
        runs = gold_store.structure_runs(pathlib.Path(entry.path))
        if not runs:
            continue
        gpath = runs[0] / "gold.json.gz"
        if not gpath.exists():
            continue

        stats["matched_docs"] += 1
        if stats["matched_docs"] % 1000 == 0:
            print(f"  ... matched={stats['matched_docs']} backfilled={stats['docs_backfilled']} tbl={stats['lines_table']} q={stats['lines_quote']} li={stats['lines_list_item']}", flush=True)
        if args.limit > 0 and stats["matched_docs"] > args.limit:
            break

        table_rows: list[list[str]] = []
        quotes: list[str] = []
        list_items: list[str] = []
        form = pair.get("form", "")
        for info in (pair.get("sources") or {}).values():
            fn = pathlib.Path(info["path"]).name
            fp = args.files_dir / fn
            if not fp.is_file():
                continue
            txt = fp.read_text(encoding="utf-8", errors="replace")
            try:
                if form == "justice-xml":
                    tr, qt, li = extract_xml_targets(txt)
                else:
                    tr, qt, li = extract_html_targets(txt, pair.get("url", ""))
            except Exception:
                stats["source_parse_errors"] += 1
                continue
            table_rows.extend(tr)
            quotes.extend(qt)
            list_items.extend(li)

        if not (table_rows or quotes or list_items):
            continue
        stats["docs_with_source_tags"] += 1
        gold = gold_store.read(gpath)
        dt, dq, dl, doc_samples = backfill_doc(gold, table_rows, quotes, list_items)
        if dt + dq + dl == 0:
            continue
        stats["docs_backfilled"] += 1
        stats["lines_table"] += dt
        stats["lines_quote"] += dq
        stats["lines_list_item"] += dl
        if dt:
            stats["docs_with_table"] += 1
        if dq:
            stats["docs_with_quote"] += 1
        if dl:
            stats["docs_with_list_item"] += 1
        while samples_shown < args.show_samples and doc_samples:
            tag, snippet = doc_samples.pop(0)
            print(f"SAMPLE [{sha[:10]} {pair.get('jurisdiction','')}] -> {tag}: {snippet}")
            samples_shown += 1

        if args.apply:
            postcorrect.write(gpath, gold)
            stats["files_written"] += 1

    print(f"\nBackfill complete ({'APPLIED' if args.apply else 'DRY-RUN'}):")
    for k, v in sorted(stats.items()):
        print(f"  {k:24s}: {v}")


if __name__ == "__main__":
    main()

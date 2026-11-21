//! The gold's labels on a parse's lines, which Detect-Order-Construct is fitted on (the parser's LEGALPDF_DOC_GOLD:
//! `{sha256, ids, labels}`, each id a parse line's `id@0`). Each line takes the gold unit its first aligned character
//! falls in (the scorer's alignment): the unit's region; whether the line opens it (its first line in the parse's
//! order, whatever character it starts on, so a misread first character opens what the gold opens), continues it (the
//! unit open in its stream) or resumes it (pointing at the row of its first line); the unit's marker; whether it opens
//! a document under the source's own; whether the gold text it covers holds a paired note reference; the gold's
//! heading level and body depth, each a step from the one before it in this order (a document's first stepping from
//! nothing); and the gold's reading rank of its first character.
//!
//! Row: region, start (0 continues, 1 opens, 2 resumes), document, reference, level step, marker, resumed row, depth
//! step, rank, and on a note's first row the row holding its paired reference (-1 elsewhere). A line the alignment places nowhere is no region's with its level unknown; a line on gold text no unit
//! types is region 0. A machine-aligned gold (label source a2aj-align) gives no levels or depths, and what it types no
//! region's it did not place: those are unknown (-1), and its body text, where a quotation or list item may stand in
//! it unmarked, is `UNMARKED_BODY`.
use crate::alignment::Alignment;
use crate::gold::Gold;
use crate::side::Side;
use std::collections::HashMap;

/// Levels and depths run 1 to `DEEPEST`.
const DEEPEST: usize = 9;
/// The streams units run on in (`legalpdf::stream_of`).
const STREAMS: usize = 6;
/// Body text a machine-aligned gold may hold a quotation or list item in unmarked: text, a quotation or a list item.
const UNMARKED_BODY: i64 = 101;
/// The labelling rule's version: a dump's kept labels are read back only where it is the one they were made by. A change
/// to what `rows` gives a line bumps it.
pub const VERSION: u32 = 4;

/// What the gold prints that a row's numbers cannot hold, placed on the parse's lines: each unit's printed markers in
/// the order they print, and each note's paired reference marks. Each one: the row of the unit's (the note's) first
/// line, the row of the line it stands on, and its first and past-last UTF-16 code unit there.
#[derive(Default, serde::Serialize, serde::Deserialize)]
pub struct Placed {
    pub markers: Vec<[i64; 4]>,
    pub references: Vec<[i64; 4]>,
    /// Each table row's cells: the row of the line a cell's text stands on, the cell's column, and its first and
    /// past-last UTF-16 code unit there.
    pub cells: Vec<[i64; 4]>,
    /// Each label that opens a speaker's turn: the row of its line, its first and past-last UTF-16 code unit, and 0.
    pub speakers: Vec<[i64; 4]>,
    /// The documents' types as the gold's document pass gave them: the source's own (row -1), and each document a unit
    /// opens under it (the row of that unit's first line; no type: empty).
    pub documents: Vec<(i64, String)>,
}

/// A level (or depth) as a step from the one before it in its document, the first stepping from 1: 10 plus the change.
fn step(previous: Option<usize>, level: usize) -> usize {
    DEEPEST + 1 + level.clamp(1, DEEPEST) - previous.unwrap_or(1)
}

/// The parse's line ids (`id@0`) in its reading order, each line's row, and the gold's markers and reference marks as
/// they stand on those lines (`Placed`).
pub fn rows(gold: &Gold, reference: &Side, candidate: &Side, alignment: &Alignment, machine_aligned: bool) -> (Vec<String>, Vec<[i64; 10]>, Placed) {
    let region_index = |name: &str| legalpdf::REGIONS.iter().position(|r| *r == name).unwrap_or(0);
    let regions = gold.regions();
    let units = &gold.units;
    // Each gold line's typed stretches, with the unit holding each; a transcript's line number is a unit of its own.
    let mut unit_of_typed = vec![None; gold.typed.len()];
    for (u, unit) in units.iter().enumerate() {
        for &t in &unit.lines {
            unit_of_typed[t] = Some(u);
        }
    }
    let mut region_of: Vec<usize> = regions.iter().map(|r| region_index(r)).collect();
    let mut stretches: Vec<Vec<(usize, usize, usize)>> = vec![Vec::new(); reference.lines.len()];
    for (t, (labels, kept)) in gold.line_labels().iter().enumerate() {
        for label in labels {
            if let Some(&n) = reference.index.get(&label.line_id) {
                stretches[n].push((label.start, label.end, region_of.len()));
                region_of.push(region_index("line_label"));
            }
        }
        let Some(u) = unit_of_typed[t] else { continue };
        for span in kept {
            if let Some(&n) = reference.index.get(&span.line_id) {
                stretches[n].push((span.start, span.end, u));
            }
        }
    }
    let unit_at = |line: usize, at: usize| stretches[line].iter().find(|&&(a, b, _)| a <= at && at < b).map(|&(_, _, u)| u);
    // The source's own document opens at its first unit in the gold's reading; every other unit starting a document
    // opens one under it.
    let root = stretches.iter().enumerate()
        .flat_map(|(n, found)| found.iter().filter(|&&(a, b, _)| a < b).map(move |&(a, _, u)| ((reference.positions[n], a), u)))
        .min().map(|(_, u)| u);
    // The units documents open on, each with the document's type, as the scorer reads the gold's: a start on a unit of no
    // text passes to the next with text.
    let mut texted = vec![false; units.len()];
    for &(a, b, u) in stretches.iter().flatten() {
        if a < b && u < units.len() {
            texted[u] = true;
        }
    }
    let documents = crate::side::document_starts(units, |u| texted[u]);
    let opens_document = |u: usize| Some(u) != root && documents.iter().any(|&(start, _)| start == u);
    let marked = |u: usize| units.get(u).is_some_and(|unit| unit.lines.iter().any(|&t| gold.typed[t].markers.iter().any(|m| !m.is_empty())));
    let level_of = |u: usize| units.get(u).filter(|_| regions[u] == "heading").and_then(|unit| unit.level.or(unit.depth));
    let depth_of = |u: usize| units.get(u).filter(|_| regions[u] != "heading").and_then(|unit| unit.depth);
    // The paired note references, by gold line, each with the note's unit.
    let mut references: HashMap<usize, Vec<(usize, usize, usize)>> = HashMap::new();
    for pair in &gold.notes {
        let (Some(note), Some(k)) = (pair.note, pair.reference) else { continue };
        for span in gold.typed[pair.line].references.get(k).map_or(&[][..], |r| &r.spans) {
            if let Some(&n) = reference.index.get(&span.line_id) {
                references.entry(n).or_default().push((span.start, span.end, note));
            }
        }
    }
    // Each note's unit, the first row (in the parse's order) covering one of its paired references.
    let mut referenced: HashMap<usize, usize> = HashMap::new();
    let ids: Vec<String> = candidate.reading_order.iter().map(|&c| format!("{}@0", candidate.lines[c].id)).collect();
    let mut first_here: HashMap<usize, usize> = HashMap::new();
    let mut open: [Option<usize>; STREAMS] = [None; STREAMS];
    let (mut heading, mut body): (Option<usize>, Option<usize>) = (None, None);
    let mut rows: Vec<[i64; 10]> = candidate.reading_order.iter().enumerate().map(|(k, &c)| {
        let mappings = &alignment.mappings[c];
        let Some(&(_, _, line, at, _)) = mappings.first() else {
            return if machine_aligned { [-1; 10] } else { [0, 0, 0, 0, -1, 0, -1, -1, -1, -1] };
        };
        // A line of no letters (a printed line number, a folio, a rule) a machine alignment places only by its figures'
        // like somewhere in a decision's text: its line was taught as that text's body (2026-11-13: the silver mix took
        // line numbers from 0.86 to 0.73). Such a line is unknown, as a line placed nowhere is. Not every short line: a
        // paragraph's last ("court.") is its own, and leaving those unknown cost body 0.04 and text 0.05.
        if machine_aligned && !candidate.lines[c].text.iter().any(|c| c.is_alphabetic()) {
            return [-1; 10];
        }
        let rank = (reference.positions[line] * 100_000 + at.min(99_999)) as i64;
        // A paired reference anywhere in the gold text the line covers, and the notes it is the reference of.
        let mut paired = false;
        for &(_, _, r, a, b) in mappings {
            for &(s, e, note) in references.get(&r).map_or(&[][..], Vec::as_slice) {
                if s < b && a < e {
                    paired = true;
                    referenced.entry(note).or_insert(k);
                }
            }
        }
        let Some(u) = unit_at(line, at) else {
            return if machine_aligned { [-1, -1, -1, -1, -1, -1, -1, -1, rank, -1] } else { [0, 0, 0, i64::from(paired), 0, 0, -1, 0, rank, -1] };
        };
        let region = region_of[u];
        if machine_aligned && region == 0 {
            return [-1, -1, -1, -1, -1, -1, -1, -1, rank, -1];
        }
        let stream = legalpdf::stream_of(region as u8);
        let mut row = [region as i64, 0, 0, i64::from(paired), 0, 0, -1, 0, rank, -1];
        match first_here.get(&u) {
            None => {
                row[1] = 1;
                row[5] = i64::from(marked(u));
                if opens_document(u) {
                    row[2] = 1;
                    (heading, body) = (None, None);
                }
                if let Some(level) = level_of(u) {
                    row[4] = step(heading, level) as i64;
                    heading = Some(level.clamp(1, DEEPEST));
                }
                if let Some(depth) = depth_of(u) {
                    row[7] = step(body, depth) as i64;
                    body = Some(depth.clamp(1, DEEPEST));
                }
                first_here.insert(u, k);
            }
            Some(&first) if open[stream] != Some(u) => {
                row[1] = 2;
                row[6] = first as i64;
            }
            Some(_) => {}
        }
        open[stream] = Some(u);
        if machine_aligned {
            (row[4], row[7]) = (-1, -1);
            if region == region_index("text") {
                row[0] = UNMARKED_BODY;
            }
        }
        row
    }).collect();
    // A note's first row names the row holding its paired reference.
    for (note, at) in referenced {
        if let Some(&first) = first_here.get(&note) {
            rows[first][9] = at as i64;
        }
    }
    // A gold span on the parse's lines: each parse line owning some of its characters (`Alignment::owners`), with the
    // stretch of that line they cover, in UTF-16 code units.
    let row_of: HashMap<usize, usize> = candidate.reading_order.iter().enumerate().map(|(k, &c)| (c, k)).collect();
    let units16 = |c: usize, at: usize| candidate.lines[c].text.iter().take(at).map(|ch| ch.len_utf16()).sum::<usize>() as i64;
    let place = |span: &crate::gold::SourceSpan| -> Vec<(i64, i64, i64)> {
        let Some(&n) = reference.index.get(&span.line_id) else { return Vec::new() };
        let owners = &alignment.owners[n];
        let mut found: Vec<(usize, usize, usize)> = Vec::new();
        for &(c, at) in owners[span.start.min(owners.len())..span.end.min(owners.len())].iter().flatten() {
            match found.last_mut() {
                Some(last) if last.0 == c => (last.1, last.2) = (last.1.min(at), last.2.max(at)),
                _ => found.push((c, at, at)),
            }
        }
        found.into_iter().filter_map(|(c, first, last)| Some((*row_of.get(&c)? as i64, units16(c, first), units16(c, last + 1)))).collect()
    };
    let mut placed = Placed::default();
    let mut opened: Vec<(usize, usize)> = first_here.iter().map(|(&u, &first)| (u, first)).collect();
    opened.sort_unstable();
    for (u, first) in opened {
        let Some(unit) = units.get(u) else { continue };
        // Every printed marker the unit opens with, on whichever of its lines; a note's label is its first line's first
        // (`Side::of_gold`).
        let printed: Vec<&crate::gold::SourceSpan> = if regions[u] == "note" {
            unit.lines.first().and_then(|&t| gold.typed[t].markers.first()).into_iter().flatten().collect()
        } else {
            unit.lines.iter().flat_map(|&t| gold.typed[t].markers.iter().flatten()).collect()
        };
        for span in printed {
            placed.markers.extend(place(span).into_iter().map(|(row, start, end)| [first as i64, row, start, end]));
        }
    }
    for pair in &gold.notes {
        let (Some(note), Some(k)) = (pair.note, pair.reference) else { continue };
        let Some(&first) = first_here.get(&note) else { continue };
        for span in gold.typed[pair.line].references.get(k).map_or(&[][..], |r| &r.spans) {
            placed.references.extend(place(span).into_iter().map(|(row, start, end)| [first as i64, row, start, end]));
        }
    }
    // A table row's cells by column, as the scorer reads the gold's (`Side::of_gold`): a typed line of the row with one
    // cell where the row's first line had several is a value wrapped onto the next line, in the row's last column.
    for unit in units.iter().filter(|unit| unit.lines.first().is_some_and(|&t| gold.typed[t].region == "table")) {
        let columns = unit.lines.first().and_then(|&t| gold.typed[t].cells.as_ref()).map_or(0, Vec::len);
        for &t in &unit.lines {
            let cells = gold.typed[t].cells.iter().flatten().collect::<Vec<_>>();
            let wrapped = columns >= 2 && cells.len() == 1;
            for (c, found) in cells.into_iter().enumerate() {
                let column = if wrapped { columns - 1 } else { c } as i64;
                let on_lines: Vec<(i64, i64, i64)> = found.iter().flat_map(&place).collect();
                // (A cell of no text is a cell still, of its row's width: it stands on its typed line with no span.)
                if on_lines.is_empty() {
                    placed.cells.extend(gold.typed[t].spans.iter().flat_map(&place).next().map(|(row, ..)| [row, column, 0, 0]));
                }
                placed.cells.extend(on_lines.into_iter().map(|(row, start, end)| [row, column, start, end]));
            }
        }
    }
    for span in gold.typed.iter().flat_map(|typed| &typed.speaker) {
        placed.speakers.extend(place(span).into_iter().map(|(row, start, end)| [row, start, end, 0]));
    }
    // The documents, as the scorer reads the gold's (`Side::of_gold`): the source's own takes the type given before any
    // start; each unit opening one under it gives its own.
    let own = units.iter().take(documents.first().map_or(units.len(), |&(u, _)| u).max(1)).find_map(|unit| unit.document_type.clone());
    placed.documents.extend(own.map(|kind| (-1, kind)));
    for (u, kind) in documents.iter().filter(|&&(u, _)| Some(u) != root) {
        placed.documents.extend(first_here.get(u).map(|&first| (first as i64, kind.clone().unwrap_or_default())));
    }
    (ids, rows, placed)
}

//! Beaver research, grounding, chat/assistant, and structural graph query operations.

use crate::engine;
use crate::rpc::{define_operations, Bytes, Handle};
use crate::source;

define_operations! { progress;
    off "sourceText" (bytes: Bytes, request: source::TextRequest) -> String { source::source_text(&bytes, request)? }
    now "documentTextBytes" (document: Handle) -> usize { document.structure().query_text().len() }
    now "readDocumentTextWindow" (document: Handle, offset: usize, start_char: usize, limit: usize)
        -> legal_structure::DocumentTextWindow<'_> {
        document.query.text_window(document.structure(), offset, start_char, limit)
    }
    now "readDocumentTextRange" (document: Handle, start: usize, end: usize, offset: Option<usize>, limit: usize,
        start_char: Option<usize>) -> legal_structure::DocumentTextWindow<'_> {
        document.query.text_range_window(document.structure(), start, end, offset, limit, start_char)
    }
    now "documentAnchors" (document: Handle, kind: Option<legal_structure::NodeKind>, end: Option<u32>)
        -> Vec<legal_structure::NodeReading<'_>> {
        engine::document_anchors(&document, kind, end)
    }
    now "collapseLabels" (labels: Vec<String>, kind: String) -> Option<Vec<String>> { legal_structure::collapse_labels(&labels, &kind) }
    now "bareLabels" (labels: Vec<String>, kind: String) -> Vec<String> {
        labels.iter().map(|label| legal_structure::bare_label(&kind, label)).collect()
    }
    off "citedParagraphs" (text: String) -> Vec<legal_structure_features::CitedParagraphs> {
        legal_structure_features::cited_paragraphs(&text)?
    }
    now "documentTableCells" (document: Handle) -> Vec<legal_structure::AuthoritativeTableCell> { document.query.table_cells(document.structure()) }
    now "canadianDecisionLink" (answer: String) -> bool { legal_structure_features::canadian_decision_link(&answer) }
    now "hasCitationInText" (text: String) -> bool { legal_structure_features::has_citation_in_text(&text)? }
    now "groundedProseErrors" (text: String, cited_evidence_ids: Vec<String>, visible_evidence: Vec<legal_structure_features::VisibleEvidenceText>)
        -> Vec<String> {
        legal_structure_features::grounded_prose_errors(&text, &cited_evidence_ids, &visible_evidence)
    }
    now "quoteRepairSuggestion" (claim: String, spans: Vec<String>) -> Option<String> {
        legal_structure_features::quote_repair_suggestion(&claim, &spans)
    }
    now "renderCitedBlocks" (blocks: Vec<legal_structure_features::CitedBlock>) -> String {
        legal_structure_features::render_cited_blocks(&blocks)
    }
    now "documentTextUnits" (document: Handle, sentences: bool) -> Vec<[usize; 2]> {
        legal_structure::text_units(engine::document_text(&document, None), sentences)
    }
    now "sequenceOpcodes" (left: Vec<String>, right: Vec<String>) -> Vec<(&str, usize, usize, usize, usize)> {
        legal_structure_features::sequence_opcodes(&left, &right)
    }
    now "characterPlan" (text: String, target: String) -> Vec<(usize, usize, String)> {
        legal_structure_features::character_plan(&text, &target)
    }
    now "highlightRuns" (text: String, plan: Vec<(usize, usize, String)>, base: Option<usize>) -> Vec<(usize, usize, bool)> {
        legal_structure_features::highlight_runs(&text, &plan, base.unwrap_or(0))
    }
    now "readDocumentRange" (document: Handle, kind: legal_structure::NodeKind, from: String, to: String, context_blocks: usize)
        -> Option<legal_structure::DocumentRangeLookup<'_>> {
        document.query.read_range(document.structure(), kind, &from, &to, context_blocks)
    }
    now "smallestContainingDocumentBlock" (document: Handle, start: usize, end: usize) -> Option<legal_structure::Passage<'_>> {
        document.query.smallest_containing_block(document.structure(), start, end)
    }
    now "documentLocator" (document: Handle, start: usize, end: usize, node_id: Option<String>) -> Option<legal_structure::Locator> {
        document.query.locator(document.structure(), start, end, node_id.as_deref())
    }
    now "lookupStructureBlock" (document: Handle, locator: engine::BlockLocator, context_blocks: u32) -> legal_structure::DocumentLookup<'_> {
        engine::lookup_structure_block(&document, locator, context_blocks)
    }
    now "resolveDocumentAddressSpans" (document: Handle, spec: String, follow: legal_structure::FollowDirection, depth: usize)
        -> legal_structure::DocumentAddressResolution {
        document.query.resolve_address_spans(document.structure(), &spec, follow, depth)
    }
    now "graphScope" (document: Handle, seed: legal_structure::GraphScopeSeed, follow: legal_structure::FollowDirection, depth: u32,
        include_descendants: bool, include_units: bool) -> Option<legal_structure::GraphScope<'_>> {
        engine::graph_scope(&document, &seed, follow, depth, include_descendants, include_units)
    }
    now "documentHasOrigin" (document: Handle, origin: legal_structure::Derivation) -> bool {
        document.query.has_origin(document.structure(), origin)
    }
}

//! Citation extraction, brief review, proposition quotations, discrepancies, and source link resolution.

use crate::engine::{self, CoreResult};
use crate::rpc::{define_operations, Defaulted, Handle};
use crate::store_ops::alias_groups;
use legal_citations as cite;
use serde::Serialize;
use std::sync::{Mutex, OnceLock};

static WORK_EXTENTS: OnceLock<()> = OnceLock::new();

fn ensure_work_extents() {
    WORK_EXTENTS.get_or_init(|| {
        cite::register_extents_blob(include_bytes!(concat!(env!("OUT_DIR"), "/work-extents.bin")));
    });
}

const READINGS_KEPT: usize = 8;
static READINGS: Mutex<(u32, Vec<(u32, legal_structure_features::BriefReading)>)> = Mutex::new((0, Vec::new()));

/// A brief read (`reading`, its number for `briefReview`) and the statutes it names whose pages A2AJ is to confirm.
#[derive(Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS))]
pub(crate) struct BriefStatutes {
    reading: u32,
    statutes: Vec<legal_structure_features::StatuteCandidate>,
}

fn read_brief(
    units: &[legal_structure_model::AuthorityTextUnit],
    split_tier: cite::SplitTier,
    join_bodies: bool,
    file_number: Option<&str>,
    store: &std::path::Path,
) -> CoreResult<BriefStatutes> {
    ensure_work_extents();
    let reading = legal_structure_features::brief_reading(
        units,
        split_tier,
        join_bodies,
        file_number,
        |keys| Ok(alias_groups(store, &keys)?.into_iter().map(|group| group.keys).collect()),
    )?;
    let statutes = reading.statutes.clone();
    let mut readings = READINGS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    readings.0 += 1;
    let number = readings.0;
    readings.1.push((number, reading));
    let excess = readings.1.len().saturating_sub(READINGS_KEPT);
    readings.1.drain(..excess);
    Ok(BriefStatutes { reading: number, statutes })
}

define_operations! { progress;
    now "reporterStartPages" (citations: Vec<String>) -> Vec<u32> { engine::reporter_start_pages(&citations) }
    /// The citations a text holds, as the citation engine extracts them.
    now "citationExtract" (text: String, options: Defaulted<cite::Options>, offset_unit: Option<cite::OffsetUnit>)
        -> cite::api::ExtractResponse {
        ensure_work_extents();
        cite::api::extract(&cite::api::ExtractRequest { text, options: options.0,
            offset_unit: offset_unit.unwrap_or_default() }).map_err(|error| error.to_string())?
    }
    now "registerExtents" (pack: String) -> () { cite::register_extents(&pack) }
    now "citationWarmStep" (step: usize) -> usize { ensure_work_extents(); cite::warm_step(step) }
    now "citationKeyForText" (text: String) -> cite::api::KeyForTextResponse {
        cite::api::key_for_text(&cite::api::ExtractRequest { text, ..Default::default() }).map_err(|error| error.to_string())?
    }
    now "citationOccurrencesInText" (text: String, offset: Option<usize>) -> Vec<legal_structure::CitationOccurrence> {
        legal_structure::citation_occurrences_in_text(&text, offset.unwrap_or(0))
    }
    now "authorityReferencesInText" (text: String, offset: Option<usize>) -> Vec<legal_structure::AuthorityReferenceOccurrence> {
        legal_structure::authority_references_in_text(&text, offset.unwrap_or(0))
    }
    now "matchesReporterHeader" (text: String, citations: Vec<cite::Citation>) -> bool {
        cite::cues::matches_reporter_header(&text, &citations)
    }
    now "caseNamesAgree" (written: Vec<String>, other: String) -> cite::format::CaseNamesAgreement {
        cite::format::case_names_agree(&cite::format::CaseNamesRequest { written, other })
    }
    now "captionStyleOfCause" (text: String, keys: Vec<String>) -> Option<String> {
        cite::authorities::caption_style_of_cause(&cite::authorities::CaptionRequest { text, keys })
    }
    now "pinpointsAt" (text: String, start: usize, end: usize, strict: Option<bool>) -> Vec<cite::authorities::PinpointValue> {
        cite::authorities::pinpoints_at(&cite::authorities::PinpointsRequest { text, start, end, strict: strict.unwrap_or(false) })
    }
    now "citationFormat" (kind: cite::PinpointKind, locators: Vec<cite::api::Locator>) -> String {
        cite::api::format(&cite::api::FormatRequest { pinpoint: Some(cite::api::PinpointRequest { kind, locators }), ..Default::default() })
            .map_err(|error| error.to_string())?.pinpoint.unwrap_or_default()
    }
    now "canliiAliasTarget" (target: String, french: Option<bool>, pdf: Option<bool>) -> Option<String> {
        let language = if french.unwrap_or(false) { cite::format::Language::Fr } else { cite::format::Language::En };
        let page = cite::url::canlii_alias_target_info(&target, language).map(|info| info.url);
        if pdf.unwrap_or(false) { page.and_then(|page| cite::url::canlii_pdf_url(&page)) } else { page }
    }
    now "pinpointLinks" (pinpoints: Vec<cite::Pinpoint>, url: String) -> Vec<cite::url::PinpointLink> {
        cite::url::pinpoint_links(&pinpoints, &url)
    }
    now "expandLabels" (labels: Vec<String>, kind: String, limit: usize) -> Vec<Option<Vec<String>>> {
        legal_structure::expand_labels(&labels, &kind, limit)
    }
    now "sourceAnchor" (url: String, kind: String, labels: Vec<String>, depth: Option<usize>) -> Vec<Option<String>> {
        labels.iter().map(|label| cite::url::source_anchor_within(&url, &kind, label, depth)).collect()
    }
    now "sourceUrl" (url: String, anchor: Option<String>) -> Option<String> {
        legal_structure_features::host_source_url(&url, anchor.as_deref())
    }
    now "reanchorReference" (link: String, text: String) -> String { cite::short_forms::reanchor_reference(&link, &text) }
    now "sourceLink" (document: Handle, request: legal_structure_features::SourceLinkRequest) -> Option<String> {
        legal_structure_features::source_link(&document.query, document.structure(), document.canlii.as_deref(), &request)
    }
    #[cfg(any(feature = "beaver", feature = "alr"))]
    now "referenceInfo" (text: String) -> cite::short_forms::ReferenceInfo { cite::short_forms::reference_info(&text) }
    #[cfg(any(feature = "beaver", feature = "alr"))]
    now "supraHint" (text: String, aggressive: bool, fallback: Option<bool>) -> String {
        if fallback.unwrap_or(false) { cite::short_forms::fallback_hint(&text) } else { cite::short_forms::supra_hint(&text, aggressive) }
    }
    #[cfg(any(feature = "beaver", feature = "alr"))]
    now "pureReferenceClauses" (text: String) -> Option<Vec<cite::source::SourcePart>> {
        cite::source::pure_reference_parts(&text)
    }
    #[cfg(any(feature = "beaver", feature = "alr"))]
    now "splitSources" (text: String, recall_first: bool, offset_unit: Option<cite::OffsetUnit>) -> cite::source::SourceSplit {
        cite::api::split_sources(&cite::api::SplitSourcesRequest { text, recall_first, offset_unit: offset_unit.unwrap_or_default(),
            ..Default::default() })
    }
    off "quoteCitationUnits" (texts: Vec<String>) -> Vec<cite::api::QuoteCitationUnit> { cite::api::quote_citation_units(texts) }
    now "footnotePropositions" (units: Vec<legal_structure_model::AuthorityTextUnit>, context: Option<legal_structure_features::QuoteContext>)
        -> legal_structure_features::FootnotePropositions {
        legal_structure_features::footnote_propositions(&units, context.unwrap_or(legal_structure_features::QuoteContext::Passage))
    }
    now "propositionQuotations" (units: Vec<legal_structure_model::AuthorityTextUnit>,
        citations: Vec<legal_structure_features::UnitCitations>, context: Option<legal_structure_features::QuoteContext>,
        text_only: Option<bool>) -> Vec<legal_structure_features::PropositionQuotation> {
        legal_structure_features::proposition_quotations(&units, &citations,
            context.unwrap_or(legal_structure_features::QuoteContext::Passage), text_only.unwrap_or(false))
    }
    now "briefReading" (units: Vec<legal_structure_model::AuthorityTextUnit>, split_tier: cite::SplitTier,
        join_bodies: bool, file_number: Option<String>, store: std::path::PathBuf) -> BriefStatutes {
        read_brief(&units, split_tier, join_bodies, file_number.as_deref(), &store)?
    }
    /// Reads a PDF brief's citations directly from its open document handle without serializing units across FFI.
    #[cfg(feature = "legalpdf")]
    now "briefReadingPdf" (document: Handle, split_tier: cite::SplitTier,
        file_number: Option<String>, store: std::path::PathBuf) -> BriefStatutes {
        let units: Vec<legal_structure_model::AuthorityTextUnit> = engine::pdf(&document)?
            .authority_text_units()
            .iter()
            .map(|unit| legal_structure_model::AuthorityTextUnit { source: None, ..unit.clone() })
            .collect();
        read_brief(&units, split_tier, true, file_number.as_deref(), &store)?
    }
    now "briefReview" (reading: u32, pages: Vec<Vec<String>>) -> legal_structure_features::BriefReview {
        let reading = {
            let mut readings = READINGS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let at = readings.1.iter().position(|(number, _)| *number == reading)
                .ok_or_else(|| "This brief's reading is no longer kept.".to_owned())?;
            readings.1.remove(at).1
        };
        legal_structure_features::brief_review(reading, &pages)?
    }
    now "statuteUrls" (candidate: legal_structure_features::StatuteCandidate, hits: Vec<legal_structure_features::StatuteHit>)
        -> Vec<String> { legal_structure_features::statute_urls(&candidate, &hits) }
    now "statuteNameKey" (name: String) -> String { legal_structure_features::statute_name_key(&name) }
    now "citationLookupKeys" (texts: Vec<String>) -> Vec<String> {
        texts.iter().map(|text| legal_structure_features::citation_lookup_key(text)).collect()
    }
    now "providerCitationsInText" (text: String) -> Vec<legal_structure_features::ProviderCitationMatch> {
        legal_structure_features::provider_citations_in_text(&text)
    }
    now "passageLink" (document: Handle, request: legal_structure_features::PassageLinkRequest) -> Option<legal_structure_features::PassageLink> {
        legal_structure_features::host_passage_link(&document.query, document.structure(), &request)
    }
    now "searchQuery" (query: String, columns: Option<Vec<String>>) -> legal_structure_features::search_query::SearchQuery {
        legal_structure_features::search_query::compile(&query, columns.as_deref())
    }
    now "markedQuoteSpans" (text: String) -> Vec<legal_structure_features::MarkedQuoteSpan> {
        legal_structure_features::marked_quote_spans(&text)
    }
    now "authoritiesDiscrepancyOccurrences" (units: Vec<legal_structure_features::BriefUnit>,
        occurrences: std::collections::HashMap<String, legal_structure_features::BriefOccurrence>) -> Vec<String> {
        legal_structure_features::discrepancy_occurrences(&units, &occurrences)
    }
    now "authoritiesDiscrepancies" (units: Vec<legal_structure_features::BriefUnit>,
        occurrences: std::collections::HashMap<String, legal_structure_features::BriefOccurrence>,
        sources: Vec<legal_structure_features::DiscrepancySource>) -> Vec<legal_structure_features::DiscrepancyFinding> {
        legal_structure_features::discrepancies(&units, &occurrences, &sources)
    }
    now "authoritiesDiscrepancyCorrection" (units: Vec<legal_structure_features::BriefUnit>,
        occurrences: std::collections::HashMap<String, legal_structure_features::BriefOccurrence>,
        finding: legal_structure_features::DiscrepancyFinding, action: String) -> Option<legal_structure_features::BriefCorrection> {
        legal_structure_features::discrepancy_correction(&units, &occurrences, &finding, &action)
    }
    off "quoteLocateDocument" (document: Handle, source: legal_structure_features::LinkedSource, quotes: Vec<legal_structure_features::QuoteToLocate>,
        compare: Option<bool>, keep: Option<bool>) -> Vec<engine::LocatedQuotation> {
        engine::quote_locate_document(&document, &source, &quotes, compare.unwrap_or(true), keep.unwrap_or(false))?
    }
}

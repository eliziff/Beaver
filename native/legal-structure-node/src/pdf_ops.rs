//! PDF parsing, OCR preparation, annotation serialization, and Book of Authorities / court PDF assembly.

use crate::engine;
use crate::rpc::{define_operations, Buffer, Bytes, Handle, Untyped};
use legal_assembly::authority::LoadedPart;
use serde::Deserialize;
use std::collections::BTreeSet;

/// One of a source's PDFs in an `authorityReading` request, carrying document handles from JS.
#[derive(Deserialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS), ts(rename = "Part"))]
#[serde(rename_all = "camelCase")]
pub struct AuthoritySourcePart {
    #[cfg_attr(feature = "binding-types", ts(optional))]
    pub document: Option<Handle>,
    #[cfg_attr(feature = "binding-types", ts(optional))]
    pub pages: Option<usize>,
    #[cfg_attr(feature = "binding-types", ts(optional))]
    pub bytes: Option<Bytes>,
    #[cfg_attr(feature = "binding-types", ts(optional))]
    pub native: Option<Handle>,
    #[serde(rename = "recognizedPages")]
    #[cfg_attr(feature = "binding-types", ts(optional))]
    pub recognized: Option<BTreeSet<usize>>,
    #[cfg_attr(feature = "binding-types", ts(optional))]
    pub saved: Option<Vec<legalpdf::AnnotationMark>>,
    #[serde(default)]
    #[cfg_attr(feature = "binding-types", ts(as = "Option<bool>", optional))]
    pub require_printed: bool,
    #[serde(default)]
    #[cfg_attr(feature = "binding-types", ts(as = "Option<bool>", optional))]
    pub pages_only: bool,
}

#[derive(serde::Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS))]
pub(crate) struct PdfBytes {
    bytes: Buffer,
}

fn read_authority_source(
    parts: &[Option<AuthoritySourcePart>],
    request: &legal_assembly::authority::SourceRequest,
) -> engine::CoreResult<legal_assembly::authority::AuthorityReading> {
    let mut loaded = Vec::with_capacity(parts.len());
    for part in parts {
        loaded.push(match part {
            None => None,
            Some(part) => Some(LoadedPart {
                document: part.document.as_deref().map(engine::pdf).transpose()?,
                native: part.native.as_deref().map(engine::pdf).transpose()?,
                pages: part.pages,
                bytes: part.bytes.as_deref(),
                recognized: part.recognized.as_ref(),
                saved: part.saved.as_deref(),
                require_printed: part.require_printed,
                pages_only: part.pages_only,
            }),
        });
    }
    legal_assembly::authority::authority_reading(&loaded, request, |part_index, targets, citations| {
        let handle = parts[part_index].as_ref().and_then(|part| part.document.as_ref()).expect("loaded PDF handle");
        engine::passage_geometry(handle, targets, citations)
    })
}

define_operations! { progress;
    /// The first two pages' native witnesses for source identification; no recognition or structure inference.
    off "pdfOpening" (bytes: Bytes) -> legalpdf::PdfOpening { legalpdf::pdf_opening(&bytes)? }
    /// `marks` appended to the PDF as an incremental update; with `disarm` (default true) active content removed.
    now "pdfWriteAnnotations" (bytes: Bytes, marks: Vec<legalpdf::AnnotationMark>, namespace: String, disarm: Option<bool>)
        -> PdfBytes {
        let written = legalpdf::write_annotations(&bytes, &marks, &namespace, disarm.unwrap_or(true)).map_err(|error| error.to_string())?;
        PdfBytes { bytes: Buffer(written) }
    }
    /// A source's own PDF set from its provider's text: a statute by its provisions, a judgment by its paragraphs.
    off "renderSourcePdf" (source: legal_assembly::statute::SourceText) -> legal_assembly::statute::SourcePdf {
        legal_assembly::statute::render_source_pdf(&source)?
    }
    /// A statute's cited provisions (`labels`) set from its provider's text; null where the text holds none of them.
    off "renderStatuteProvisions" (source: legal_assembly::statute::SourceText, labels: Vec<String>) -> Option<legal_assembly::statute::ProvisionsPdf> {
        legal_assembly::statute::render_provisions(&source, &labels)?
    }
    /// A book of authorities' volumes from its plan and its PDFs' bytes, in the order it names them.
    off "renderAuthoritiesBook" (book: legal_assembly::book::PreparedBook) -> Vec<legal_assembly::book::BuiltBook> {
        legal_assembly::book::render_book(book)?
    }
    /// A court record's PDFs: its parts joined, an affidavit with its exhibits, or a record's volumes.
    #[cfg(feature = "court-records")]
    off "renderCourtRecord" (record: legal_assembly::court::CourtRecord) -> Vec<legal_assembly::court::CourtPdf> {
        legal_assembly::court::render_court_record(&record)?
    }
    /// A filing PDF with its table of authorities, and the PDFs appended after it.
    off "renderFilingPdf" (filing: Bytes, entries: Vec<legal_assembly::book::FilingEntry>) -> legal_assembly::book::RenderedPdf {
        legal_assembly::book::render_filing(&filing, &entries)?
    }
    /// The brief and its book as one PDF, and each of the plan's links not made, and why.
    off "renderFinalPdf" (bytes: Bytes, plan: legal_assembly::book::FinalPlan) -> legal_assembly::book::FinalPdf {
        legal_assembly::book::render_final(&plan, &bytes)?
    }
    /// The pages a PDF's recognition would read (from 0), as its extraction finds them, its structure not read.
    off "pdfPagesNeedingOcr" (bytes: Bytes, request: Untyped<legalpdf::PdfRequest>) -> Vec<usize> {
        legalpdf::pages_needing_ocr(&bytes, &request.0)?
    }
    /// The cache key a PDF's reading would be kept under, without reading it (request.expectedSourceSha256 names it).
    now "pdfCacheKey" (bytes: Option<Bytes>, request: Untyped<legalpdf::PdfRequest>) -> String {
        legalpdf::pdf_cache_key(bytes.as_deref().filter(|bytes| !bytes.is_empty()), &request.0)?
    }
    now "pdfDocumentSummary" (document: Handle) -> &legalpdf::PdfSummary { engine::pdf(&document)?.summary() }
    now "pdfRecognizedText" (document: Handle, pages: Option<Vec<u32>>) -> Option<Vec<&legal_structure::layout::Page>> {
        engine::pdf_recognized_text(&document, pages)?
    }
    /// Each page's printed number: the structure's, anchored on the first pages of the reports `citations` cite.
    now "pdfPageMap" (document: Handle, citations: Vec<String>) -> Vec<legalpdf::PdfPageBinding> {
        engine::pdf_page_map(&document, &citations)?
    }
    /// The PDF pages (from 1) each printed page label names by the page map anchored on `citations`.
    now "pdfPrintedPages" (document: Handle, citations: Vec<String>, labels: Vec<String>) -> Vec<Vec<u32>> {
        engine::pdf_printed_pages(&document, &citations, &labels)?
    }
    /// Every page's text in page order, empty where a page has no exact text.
    now "pdfPageTexts" (document: Handle) -> Vec<String> { engine::pdf(&document)?.page_texts() }
    now "pdfAuthorityTextUnits" (document: Handle) -> &[legal_structure_model::AuthorityTextUnit] {
        engine::pdf(&document)?.authority_text_units()
    }
    /// An authority's source as its book reads it: each PDF's passages placed and marked, and its excerpt cut.
    off "authorityReading" (parts: Vec<Option<AuthoritySourcePart>>, request: legal_assembly::authority::SourceRequest)
        -> legal_assembly::authority::AuthorityReading {
        read_authority_source(&parts, &request)?
    }
    /// Each passage's pages, its lines' rectangles on each, and its quotations placed on them.
    off "pdfPassageGeometry" (document: Handle, targets: Vec<legalpdf::PassageTarget>, citations: Option<Vec<String>>)
        -> legalpdf::PassageGeometry {
        engine::passage_geometry(&document, targets, citations)?
    }
    /// The page (from 1) of each citation of a Word brief in a PDF saved from it, by occurrence id.
    now "briefOccurrencePages" (pages: Vec<String>, units: Vec<legalpdf::BriefUnit>,
        occurrences: std::collections::HashMap<String, legalpdf::BriefOccurrence>) -> std::collections::BTreeMap<String, u32> {
        legalpdf::brief_occurrence_pages(&pages, &units, &occurrences)
    }
    now "queryPdfDocument" (document: Handle, request: legalpdf::PdfLookupRequest) -> legalpdf::PdfStructureLookup {
        engine::pdf(&document)?.lookup(&document.query, &request)
    }
}

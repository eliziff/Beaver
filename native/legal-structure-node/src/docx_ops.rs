//! Word (.docx) reading, Table of Authorities rendering, tracked-change corrections, and editing ops.

use crate::rpc::{define_operations, Buffer, Bytes};
use serde::Serialize;

#[derive(Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS))]
pub(crate) struct WrittenDocx {
    bytes: Buffer,
}

#[derive(Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS))]
pub(crate) struct DocxWritten {
    bytes: Buffer,
    written: Vec<bool>,
    revisions: Vec<u32>,
}

fn docx_written(written: legal_pdf_language::DocxSpansWritten) -> DocxWritten {
    DocxWritten { bytes: Buffer(written.bytes), written: written.written, revisions: written.revisions }
}

/// Accepted corrections written as tracked changes by "Beaver", each word they change its own; refused whole where any
/// no longer matches the document.
fn docx_corrected(
    bytes: &[u8],
    units: &[legal_pdf_language::DocxUnit],
    corrections: &[legal_structure_features::BriefCorrection],
) -> Result<DocxWritten, String> {
    let refused = || "The accepted correction no longer matches the reviewed Word document.".to_owned();
    let writes = corrections.iter().map(|correction| units.iter().find(|unit| unit.id == correction.unit_id)
        .and_then(|unit| legal_structure_features::correction_words(&unit.text, correction)).ok_or_else(refused))
        .collect::<Result<Vec<_>, _>>()?.into_iter().flatten().map(|word| legal_pdf_language::DocxSpanWrite {
            unit_id: word.unit_id, start: word.start, end: word.end, expected: word.expected,
            edit: legal_pdf_language::DocxEdit::Replace { replacement: word.replacement },
        }).collect::<Vec<_>>();
    let written = legal_pdf_language::write_docx_spans(bytes, units, &writes, "Beaver").map_err(|error| error.to_string())?;
    if written.written.iter().any(|made| !made) { return Err(refused()); }
    Ok(docx_written(written))
}

#[cfg(feature = "beaver")]
#[derive(Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS))]
pub(crate) struct TrackedEdited {
    bytes: Buffer,
    #[serde(flatten)]
    edits: legal_pdf_language::TrackedEdits,
}

#[cfg(feature = "beaver")]
fn tracked(mut edits: legal_pdf_language::TrackedEdits) -> TrackedEdited {
    TrackedEdited { bytes: Buffer(std::mem::take(&mut edits.bytes)), edits }
}

#[cfg(feature = "beaver")]
#[derive(Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS))]
pub(crate) struct Compared {
    bytes: Buffer,
    #[serde(flatten)]
    compared: legal_pdf_language::ComparedVersions,
}

#[cfg(feature = "beaver")]
#[derive(Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS))]
pub(crate) struct TextOpsWritten {
    bytes: Buffer,
    #[serde(flatten)]
    applied: legal_pdf_language::TextOpsApplied,
}

#[cfg(feature = "beaver")]
#[derive(Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS))]
pub(crate) struct SupraCleanup {
    bytes: Buffer,
    #[serde(flatten)]
    cleanup: legal_pdf_language::DocxSupraCleanup,
}

define_operations! { progress;
    off "docxAuthorityTextUnits" (bytes: Bytes) -> Vec<legal_structure_model::AuthorityTextUnit> {
        legal_pdf_language::docx_to_toa_text_units(&bytes).map_err(|error| error.to_string())?
    }
    /// The brief with its table of authorities as `delivery` asks: TA marks at `marks`, and the table appended.
    off "docxTableOfAuthorities" (bytes: Bytes, units: Vec<legal_pdf_language::DocxUnit>, marks: Vec<legal_pdf_language::DocxAuthorityMark>,
        delivery: legal_pdf_language::DocxTableDelivery, linked: Vec<legal_pdf_language::DocxLinkedAuthority>) -> DocxWritten {
        DocxWritten {
            bytes: Buffer(legal_pdf_language::apply_table_of_authorities(&bytes, &units, &marks, delivery, &linked).map_err(|error| error.to_string())?),
            written: Vec::new(),
            revisions: Vec::new(),
        }
    }
    /// Renders a standalone Table of Authorities Word document (ruled table, linked list, or dotted-leader list).
    off "docxStandaloneTableOfAuthorities" (spec: legal_pdf_language::StandaloneTableOfAuthorities) -> WrittenDocx {
        WrittenDocx { bytes: Buffer(legal_pdf_language::render_standalone_table_of_authorities(&spec).map_err(|error| error.to_string())?) }
    }
    /// Accepted corrections written as tracked changes by "Beaver", with the revision ids that reject them again.
    off "docxApplyCorrections" (bytes: Bytes, units: Vec<legal_pdf_language::DocxUnit>, corrections: Vec<legal_structure_features::BriefCorrection>) -> DocxWritten {
        docx_corrected(&bytes, &units, &corrections)?
    }
    /// Accepts or rejects the tracked changes `ids` names, in every story; none where any is not one of the document's.
    off "docxResolveTrackedChanges" (bytes: Bytes, ids: Vec<String>, accept: bool) -> Option<WrittenDocx> {
        legal_pdf_language::resolve_tracked_changes(&bytes, &ids, accept).map_err(|error| error.to_string())?.map(|bytes| WrittenDocx { bytes: Buffer(bytes) })
    }
    #[cfg(feature = "beaver")]
    off "docxWriteSpans" (bytes: Bytes, units: Vec<legal_pdf_language::DocxUnit>, writes: Vec<legal_pdf_language::DocxSpanWrite>, author: String) -> DocxWritten {
        docx_written(legal_pdf_language::write_docx_spans(&bytes, &units, &writes, &author).map_err(|error| error.to_string())?)
    }
    #[cfg(feature = "beaver")]
    off "docxTrackedEdits" (bytes: Bytes, edits: Vec<legal_pdf_language::EditInput>, author: String, mode: legal_pdf_language::EditMode) -> TrackedEdited {
        tracked(legal_pdf_language::apply_tracked_edits(&bytes, &edits, &author, mode).map_err(|error| error.to_string())?)
    }
    #[cfg(feature = "beaver")]
    off "docxTextOps" (bytes: Bytes, ops: Vec<legal_pdf_language::TextOpRequest>, author: String, mode: legal_pdf_language::EditMode) -> TextOpsWritten {
        let mut applied = legal_pdf_language::apply_text_ops(&bytes, &ops, &author, mode).map_err(|error| error.to_string())?;
        TextOpsWritten { bytes: Buffer(std::mem::take(&mut applied.edits.bytes)), applied }
    }
    #[cfg(feature = "beaver")]
    off "docxCompareVersions" (before: Bytes, after: Bytes, author: String) -> Compared {
        let mut compared = legal_pdf_language::compare_docx_versions(&before, &after, &author).map_err(|error| error.to_string())?;
        Compared { bytes: Buffer(std::mem::take(&mut compared.bytes)), compared }
    }
    #[cfg(feature = "beaver")]
    off "docxInsertTrackedBlocks" (bytes: Bytes, insert: legal_pdf_language::BlockInsert, author: String) -> TrackedEdited {
        tracked(legal_pdf_language::insert_tracked_blocks(&bytes, &insert, &author).map_err(|error| error.to_string())?)
    }
    #[cfg(feature = "beaver")]
    off "docxBodyText" (bytes: Bytes) -> String { legal_pdf_language::docx_body_text(&bytes).map_err(|error| error.to_string())? }
    #[cfg(feature = "beaver")]
    off "docxTrackedChangeIds" (bytes: Bytes) -> Vec<(&'static str, String)> {
        legal_pdf_language::docx_tracked_change_ids(&bytes).map_err(|error| error.to_string())?
    }
    #[cfg(feature = "beaver")]
    off "fixDocxSupraCrossReferences" (bytes: Bytes) -> SupraCleanup {
        let mut cleanup = legal_pdf_language::fix_docx_supra_cross_references(&bytes).map_err(|error| error.to_string())?;
        SupraCleanup { bytes: Buffer(std::mem::take(&mut cleanup.bytes)), cleanup }
    }
    #[cfg(feature = "beaver")]
    now "docxStructureLint" (document: crate::rpc::Handle) -> legal_pdf_language::DocxLintReport { crate::engine::docx_structure_lint(&document)? }
}

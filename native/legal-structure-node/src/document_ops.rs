//! Core document opening, text/outline inspection, viewer slicing, and cover extraction operations.

use crate::engine;
use crate::rpc::{define_operations, Bytes, Handle};
use crate::source;

define_operations! { progress;
    now "nativeBuildFeatures" () -> String { engine::native_build_features().to_owned() }
    off "deriveDocumentStructure" (request: engine::StructureRequest) -> Handle {
        Handle::new(engine::derive_document_structure(request)?)
    }
    /// A stored source read as its document by its format's reader: the document the engine keeps for it, or, given its
    /// bytes, read afresh (sourceDocument.ts builds the request); without bytes, null where the engine keeps none.
    /// `progress(recognized, total)` follows a PDF's text recognition as pages finish.
    progress "openSource" (bytes: Option<Bytes>, request: source::SourceRequest) -> Option<Handle> {
        source::open_source(bytes.as_deref().unwrap_or_default(), request, progress)?.map(Handle)
    }
    now "documentText" (document: Handle, limit: Option<u32>) -> &str { engine::document_text(&document, limit) }
    now "documentRevision" (document: Handle) -> &str { document.revision() }
    /// Reads the document's structure, here off the caller's thread: a store's document is derived where first read.
    off "readDocument" (document: Handle) -> () { document.structure(); }
    now "legalSourceViewer" (document: Handle, primary_kind: legal_structure::NodeKind, limit: Option<usize>)
        -> legal_structure::DocumentViewer<'_> {
        document.query.viewer(document.structure(), primary_kind, limit.unwrap_or(u32::MAX as usize))
    }
    /// The outline of a provider's text of a judgment ("cases") or a statute ("laws").
    now "textOutline" (text: String, kind: legal_structure::ProviderTextSourceKind) -> Vec<legal_structure_features::OutlineEntry> {
        legal_structure_features::text_outline(&text, kind).map_err(|error| error.to_string())?
    }
    /// A filing's cover from its opening page's text: the parties its BETWEEN block names in their roles, and whose
    /// document it is, from `title` (its record title) where given, else its DOCUMENT line.
    now "filingCover" (opening: String, title: Option<String>) -> legal_structure::FilingCover {
        legal_structure::filing_cover(&opening, title.as_deref())
    }
    /// The document's outline, read from its nodes.
    now "documentOutline" (document: Handle) -> Vec<legal_structure_features::OutlineEntry> {
        legal_structure_features::document_outline(document.structure())
    }
}

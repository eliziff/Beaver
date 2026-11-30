//! Legal database and publisher lookups: A2AJ, Decisia, Justice Laws, foreign cases, CourtListener, Journals, and citator graph.

use crate::engine::{self, NativeDocument};
use crate::rpc::{define_operations, Handle};
#[cfg(all(feature = "stores", feature = "beaver"))]
use crate::rpc::Untyped;
use legal_structure_features::http::{self, Outcome};
use serde::Serialize;
#[cfg(feature = "stores")]
use std::path::PathBuf;
#[cfg(feature = "stores")]
use std::sync::Arc;

#[cfg(feature = "stores")]
use legal_structure_stores::a2aj_store as a2aj;
#[cfg(all(feature = "stores", feature = "courtlistener"))]
use legal_structure_stores::courtlistener as court_listener;
#[cfg(all(feature = "stores", feature = "journals"))]
use legal_structure_stores::journal_store as journal;

pub(crate) fn alias_groups(store: &std::path::Path, keys: &[String]) -> Result<Vec<engine::AliasGroup>, String> {
    #[cfg(feature = "stores")]
    return a2aj::alias_groups(store, keys);
    #[cfg(not(feature = "stores"))]
    { let _ = store; Ok(keys.iter().map(|key| engine::AliasGroup::own(key)).collect()) }
}

#[cfg(feature = "stores")]
fn language(language: Option<legal_structure_stores::a2aj::Language>) -> legal_structure_stores::a2aj::Language {
    language.unwrap_or(legal_structure_stores::a2aj::Language::En)
}

#[cfg(feature = "stores")]
#[derive(Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoreDocument {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "binding-types", ts(optional))]
    id: Option<i64>,
    #[serde(flatten)]
    metadata: legal_structure_stores::a2aj::Metadata,
    canlii_url: Option<String>,
    native: Handle,
    search_native: Handle,
}

#[cfg(feature = "stores")]
impl StoreDocument {
    fn of(id: Option<i64>, found: a2aj::Found<NativeDocument>) -> Self {
        let search = found.search.unwrap_or_else(|| Arc::clone(&found.native));
        Self {
            id,
            canlii_url: found.metadata.canlii_url.clone(),
            metadata: found.metadata,
            native: Handle(found.native),
            search_native: Handle(search),
        }
    }
}

#[cfg(all(feature = "stores", feature = "journals"))]
#[derive(Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct JournalDocument {
    #[serde(flatten)]
    article: journal::Article,
    native: Handle,
}

#[derive(Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ForeignCase {
    provider: &'static str,
    id: String,
    citation: String,
    title: Option<String>,
    url: String,
    pdf_url: Option<String>,
    attachments: Vec<legal_structure_features::foreign_case::Attachment>,
    native: Handle,
}

fn foreign_case(text: &str, only: Option<&str>, saved: Option<&str>) -> Result<Option<ForeignCase>, http::Error> {
    let Some(found) = legal_structure_features::foreign_case::foreign_case(text, only, saved)? else { return Ok(None) };
    let input = found.input;
    let native = crate::source::derived_once(&format!("foreign:{}:{}", found.provider, found.id),
        || engine::derive_document_structure(engine::StructureRequest::NativeMarkup { input }))?;
    Ok(Some(ForeignCase {
        provider: found.provider, id: found.id, citation: found.citation, title: found.title,
        url: found.url, pdf_url: found.pdf_url, attachments: found.attachments, native: Handle(native),
    }))
}

#[cfg(all(feature = "stores", feature = "courtlistener"))]
#[derive(Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS), ts(rename = "CourtListenerOpinionRead"))]
#[serde(rename_all = "camelCase")]
pub(crate) struct CourtListenerOpinion {
    id: Option<u64>,
    kind: Option<String>,
    author: Option<String>,
    url: Option<String>,
    pdf_url: Option<String>,
    native: Option<Handle>,
}

#[cfg(all(feature = "stores", feature = "courtlistener"))]
#[derive(Serialize)]
#[cfg_attr(feature = "binding-types", derive(ts_rs::TS), ts(rename = "CourtListenerCase"))]
#[serde(rename_all = "camelCase")]
pub(crate) struct CourtListenerCase {
    id: u64,
    case_name: Option<String>,
    date_filed: Option<String>,
    url: String,
    pdf_url: Option<String>,
    citations: Vec<String>,
    opinions: Vec<CourtListenerOpinion>,
}

#[cfg(all(feature = "stores", feature = "courtlistener"))]
fn court_listener_page(opinions: &[court_listener::Opinion]) -> Option<(legal_structure_features::CourtListenerPage, Vec<u64>)> {
    use legal_structure_features::{CourtListenerCluster, CourtListenerOpinion as PageOpinion, CourtListenerPage};
    let records = opinions.iter().filter_map(|opinion| Some((opinion, opinion.record.as_ref()?))).collect::<Vec<_>>();
    let fields = &records.first()?.1.cluster;
    let field = |name: &str| fields.iter().find(|(key, _)| key == name).map(|(_, value)| value.clone()).unwrap_or_default();
    let cluster = CourtListenerCluster {
        source: field("source"), case_name: field("case_name"), case_name_full: field("case_name_full"), case_name_short: field("case_name_short"),
        date_filed: field("date_filed"), judges: field("judges"), posture: field("posture"), nature_of_suit: field("nature_of_suit"),
        other_dates: field("other_dates"), precedential_status: field("precedential_status"), headmatter: field("headmatter"),
        correction: field("correction"), attorneys: field("attorneys"), headnotes: field("headnotes"), syllabus: field("syllabus"),
        summary: field("summary"), history: field("history"), disposition: field("disposition"),
        filepath_pdf_harvard: field("filepath_pdf_harvard"),
        opinions: records.iter().map(|(opinion, record)| {
            let rendition = |name: &str| record.renditions.iter().find(|(file, _)| file == name).map(|(_, text)| text.clone()).unwrap_or_default();
            PageOpinion {
                id: opinion.id.unwrap_or_default(), kind: opinion.kind.clone().unwrap_or_default(),
                author_str: record.author.clone().unwrap_or_default(), author: opinion.author_full.clone().unwrap_or_default(),
                extracted_by_ocr: opinion.extracted_by_ocr, ordering_key: opinion.ordering_key,
                local_path: opinion.pdf_url.clone().unwrap_or_default(),
                html_with_citations: rendition("html_with_citations.html"), xml_harvard: rendition("xml_harvard.xml"), xml_scan: rendition("xml_scan.xml"),
                html: rendition("html.html"), html_columbia: rendition("html_columbia.html"), html_lawbox: rendition("html_lawbox.html"),
                html_anon_2020: rendition("html_anon_2020.html"), plain_text: rendition("plain_text.txt"),
            }
        }).collect(),
    };
    let printed = legal_structure_features::courtlistener_printed_renditions(&cluster).into_iter().map(|(id, _)| id).collect();
    Some((CourtListenerPage::new(&cluster), printed))
}

#[cfg(all(feature = "stores", feature = "courtlistener"))]
fn court_listener_case(access: &court_listener::Access, id: u64, opinion: Option<u64>) -> Result<Option<CourtListenerCase>, http::Error> {
    let Some(mut case) = court_listener::case(access, id, opinion)? else { return Ok(None) };
    let asked_ids = case.opinions.iter().map(|opinion| opinion.id).collect::<Vec<_>>();
    let mut all = match opinion {
        Some(_) => court_listener::case(access, id, None)?.map_or_else(|| std::mem::take(&mut case.opinions), |whole| whole.opinions),
        None => std::mem::take(&mut case.opinions),
    };
    let modelled = court_listener_page(&all);
    let printed = modelled.as_ref().map(|(_, printed)| printed.clone()).unwrap_or_default();
    let shared = modelled.map(|(page, _)| std::sync::Arc::new(engine::CourtListenerCase { page, opinions: Default::default(), kept: Default::default() }));
    let asked = |id: Option<u64>| asked_ids.contains(&id);
    let mut documents = Vec::new();
    for opinion in &mut all {
        let document = opinion.record.take().map(|record| engine::derive_document_structure(
            engine::StructureRequest::Opinion { record, url: opinion.url.clone() }).map(|mut document| {
                if asked(opinion.id) { document.courtlistener = shared.clone(); }
                std::sync::Arc::new(document)
            })).transpose()?;
        documents.push((opinion.id, document));
    }
    if let Some(shared) = &shared {
        let mut ordered = documents.iter().filter_map(|(id, document)| Some((printed.iter().position(|printed| Some(*printed) == *id).unwrap_or(printed.len()), document.as_ref()?))).collect::<Vec<_>>();
        ordered.sort_by_key(|(order, _)| *order);
        let _ = shared.opinions.set(ordered.iter().map(|(_, document)| std::sync::Arc::downgrade(document)).collect());
        let _ = shared.kept.set(documents.iter().filter(|(id, _)| !asked(*id)).filter_map(|(_, document)| document.clone()).collect());
    }
    let opinions = all.into_iter().filter(|opinion| asked(opinion.id)).map(|opinion| {
        let native = documents.iter().find(|(id, _)| *id == opinion.id).and_then(|(_, document)| document.clone()).map(Handle);
        CourtListenerOpinion { id: opinion.id, kind: opinion.kind, author: opinion.author, native, url: opinion.url, pdf_url: opinion.pdf_url }
    }).collect::<Vec<_>>();
    Ok(Some(CourtListenerCase { id: case.id, case_name: case.case_name, date_filed: case.date_filed, url: case.url, pdf_url: case.pdf_url, citations: case.citations, opinions }))
}

define_operations! { progress;
    #[cfg(feature = "stores")]
    off "a2ajLookup" (store: PathBuf, request: a2aj::remote::Request) -> Outcome<a2aj::remote::Looked<StoreDocument>> {
        http::outcome(a2aj::remote::document_asking(&store, &request, NativeDocument::reading)
            .map(|looked| looked.map(|found| StoreDocument::of(None, found))))?
    }
    #[cfg(feature = "stores")]
    off "a2ajProvisionLookup" (store: PathBuf, request: a2aj::remote::Request, section: String, excerpt: legal_structure_stores::a2aj::Excerpt)
        -> Outcome<Option<Handle>> {
        http::outcome(a2aj::remote::provision_asking(&store, &request, &section, excerpt, NativeDocument::reading).map(|found| found.map(Handle)))?
    }
    #[cfg(feature = "stores")]
    off "a2ajNamedLookup" (store: PathBuf, named: a2aj::Named, language: Option<legal_structure_stores::a2aj::Language>, remote: bool)
        -> Outcome<Option<String>> {
        http::outcome(a2aj::remote::named_asking(&store, &named, self::language(language), remote))?
    }
    #[cfg(feature = "stores")]
    off "a2ajCoverage" (doc_type: String) -> Outcome<Vec<a2aj::remote::Coverage>> {
        http::outcome(a2aj::remote::coverage(legal_structure_stores::a2aj::doc_type(&doc_type)))?
    }
    now "a2ajAliasGroups" (store: std::path::PathBuf, keys: Vec<String>) -> Vec<engine::AliasGroup> { alias_groups(&store, &keys)? }
    #[cfg(feature = "stores")]
    off "a2ajSearch" (store: PathBuf, search: a2aj::Search, remote: bool) -> Outcome<Vec<legal_structure_stores::a2aj::Listing>> {
        http::outcome(a2aj::remote::search_asking(&store, search, remote))?
    }
    now "lookupsForget" () -> () { http::forget() }
    now "decisiaIndex" (address: String) -> Option<String> { legal_structure_features::decisia_index(&address) }
    now "decisiaMarkupPdf" (markup: String, index: String) -> Option<legal_structure_features::VerifiedPdf> {
        legal_structure_features::decisia_markup_pdf(&markup, &index)
    }
    off "decisiaPdf" (page: String) -> Option<legal_structure_features::VerifiedPdf> { legal_structure_features::decisia_pdf(&page) }
    off "justiceLaws" (text: String, remote: bool) -> Outcome<Option<legal_structure_features::foreign_case::JusticeLaws>> {
        http::outcome(legal_structure_features::foreign_case::justice_laws(&text, remote))?
    }
    now "foreignCaseClaimed" (text: String) -> Vec<&'static str> { legal_structure_features::foreign_case::claimed(&text) }
    off "foreignCase" (text: String, only: Option<String>, saved: Option<String>) -> Outcome<Option<ForeignCase>> {
        http::outcome(foreign_case(&text, only.as_deref(), saved.as_deref()))?
    }
    #[cfg(all(feature = "stores", feature = "courtlistener"))]
    off "courtlistenerCluster" (access: court_listener::Access, text: String) -> Outcome<Option<u64>> {
        http::outcome(court_listener::cluster_of(&access, &text))?
    }
    #[cfg(all(feature = "stores", feature = "courtlistener"))]
    off "courtlistenerCase" (access: court_listener::Access, cluster: u64, opinion: Option<u64>) -> Outcome<Option<CourtListenerCase>> {
        http::outcome(court_listener_case(&access, cluster, opinion))?
    }
    #[cfg(all(feature = "stores", feature = "courtlistener"))]
    off "courtlistenerSearch" (access: court_listener::Access, search: court_listener::Search) -> Outcome<Vec<court_listener::Hit>> {
        http::outcome(court_listener::search(&access, &search))?
    }
    #[cfg(feature = "stores")]
    now "sqliteValidate" (path: PathBuf) -> Option<String> {
        legal_structure_stores::sqlite::validate_readonly(&path)
    }
    #[cfg(feature = "stores")]
    now "sqliteForget" () -> () {
        legal_structure_stores::sqlite::forget();
    }
    #[cfg(feature = "stores")]
    now "a2ajCourts" (store: PathBuf) -> Option<Vec<a2aj::Court>> { a2aj::courts(&store)? }
    #[cfg(feature = "stores")]
    now "a2ajInstallOpen" (store: PathBuf, wal: bool) -> () { a2aj::install::install_open(&store, wal)? }
    #[cfg(feature = "stores")]
    now "a2ajInstallClose" (store: PathBuf, imported_at: Option<String>, wal_checkpoint: bool) -> () {
        a2aj::install::install_close(&store, imported_at.as_deref(), wal_checkpoint)?
    }
    #[cfg(feature = "stores")]
    now "a2ajRemoveCourt" (store: PathBuf, doc_type: String, dataset: String) -> () {
        a2aj::install::remove_court(&store, &doc_type, &dataset)?
    }
    #[cfg(feature = "stores")]
    now "a2ajImportCourtBegin" (store: PathBuf, doc_type: String, dataset: String) -> () {
        a2aj::install::import_court_begin(&store, &doc_type, &dataset)?
    }
    #[cfg(feature = "stores")]
    now "a2ajImportCourtBatch" (store: PathBuf, rows: Vec<a2aj::ImportRow>) -> i64 {
        a2aj::install::import_court_batch(&store, &rows)?
    }
    #[cfg(feature = "stores")]
    now "a2ajImportCourtEnd" (store: PathBuf, repo_path: String, sha256: String, size: i64, revision: String, installed_at: String) -> i64 {
        a2aj::install::import_court_end(&store, &repo_path, &sha256, size, &revision, &installed_at)?
    }
    #[cfg(all(feature = "stores", feature = "journals"))]
    now "journalIndexSource" (path: PathBuf) -> Option<journal::JournalIndexSource> {
        journal::index_source(&path)
    }
    #[cfg(all(feature = "stores", feature = "journals"))]
    now "journalPath" (stores: journal::JournalStores) -> String { journal::database_path(&stores)?.to_string_lossy().into_owned() }
    #[cfg(all(feature = "stores", feature = "journals"))]
    now "journalSearch" (stores: journal::JournalStores, search: journal::Search) -> Vec<journal::Hit> { journal::search(&stores, &search)? }
    #[cfg(all(feature = "stores", feature = "journals"))]
    off "journalDocument" (stores: journal::JournalStores, identifier: String) -> Option<JournalDocument> {
        journal::document(&stores, &identifier, |source| {
            let filename = source.package.map(|package| package.to_string_lossy().into_owned());
            engine::derive_document_structure(engine::StructureRequest::Journal {
                article_id: source.article_id, url: Some(source.url),
                text: filename.is_none().then_some(source.text), filename, page_rows: source.pages,
            })
        })?.map(|(article, native)| JournalDocument { article, native: Handle(native) })
    }
    #[cfg(all(feature = "stores", feature = "journals"))]
    now "journalNamed" (stores: journal::JournalStores, texts: Vec<String>) -> Option<i64> { journal::named(&stores, &texts)? }
    #[cfg(all(feature = "stores", feature = "journals"))]
    now "journalPageLink" (stores: journal::JournalStores, identity: String, page: String) -> Option<String> {
        journal::page_link(&stores, &identity, &page)?
    }
    #[cfg(all(feature = "stores", feature = "journals"))]
    now "journalForget" () -> () { journal::forget() }
    #[cfg(all(feature = "stores", feature = "beaver"))]
    now "a2ajCollectionJurisdiction" (collection: String) -> Option<String> {
        a2aj::remote::collection_jurisdiction(&collection).map(|(_, name)| name)
    }
    #[cfg(all(feature = "stores", feature = "beaver"))]
    off "a2ajRecord" (record: Untyped<serde_json::Value>, language: Option<legal_structure_stores::a2aj::Language>, doc_type: String) -> Option<StoreDocument> {
        a2aj::record(&record.0, self::language(language), &doc_type, NativeDocument::reading)?.map(|found| StoreDocument::of(None, found))
    }
    #[cfg(all(feature = "stores", feature = "beaver"))]
    off "a2ajFind" (store: PathBuf, lookup: a2aj::Lookup) -> Option<i64> { a2aj::find_id(&store, &lookup)? }
    #[cfg(all(feature = "stores", feature = "gold-store"))]
    off "a2ajStoreDocuments" (store: PathBuf, ids: Vec<i64>, doc_type: Option<String>, language: Option<legal_structure_stores::a2aj::Language>)
        -> Option<Vec<StoreDocument>> {
        a2aj::documents(&store, &ids, doc_type.as_deref().unwrap_or("cases"), self::language(language), NativeDocument::reading)?
            .map(|found| found.into_iter().map(|(id, found)| StoreDocument::of(Some(id), found)).collect())
    }
    #[cfg(all(feature = "stores", feature = "gold-store"))]
    now "a2ajReads" (store: PathBuf, ids: Vec<i64>, doc_type: Option<String>, language: Option<legal_structure_stores::a2aj::Language>)
        -> Option<Vec<a2aj::StoreRead>> {
        a2aj::reads(&store, &ids, doc_type.as_deref().unwrap_or("cases"), self::language(language))?
    }
    #[cfg(all(feature = "stores", feature = "citator-graph"))]
    now "citatorNoteUp" (store: PathBuf, request: legal_structure_stores::citator_graph::NoteUpRequest)
        -> Option<legal_structure_stores::citator_graph::NoteUp> {
        let mut request = request;
        request.keys = a2aj::alias_keys(&store, &request.citation)?;
        legal_structure_stores::citator_graph::note_up(&store, &request).map_err(|error| error.to_string())?
    }
    #[cfg(all(feature = "stores", feature = "citator-graph"))]
    now "citatorMetrics" (store: PathBuf, citations: Vec<String>) -> Option<Vec<Option<legal_structure_stores::citator_graph::AuthorityMetric>>> {
        legal_structure_stores::citator_graph::authority_metrics(&store, &citations).map_err(|error| error.to_string())?
    }
}

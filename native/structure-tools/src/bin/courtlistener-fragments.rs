#![recursion_limit = "512"]
#![cfg_attr(target_arch = "wasm32", allow(dead_code, unused_imports))]
//! Links to passages of CourtListener's pages, built from its bulk data only: the exam's seeds and their targets.
//!
//!   courtlistener-fragments plan --pack FILE --clusters FILE --people FILE --citations FILE --pins FILE --out FILE [--pages FILE]
//!     [--render DIR] [--texts FILE] [--part tune|judge|all] [--threads N]
//!
//! --pack holds each opinion in pack_kept.py's form, --clusters the cluster fields, --people bulk's people-db-people
//! table (its CSV, decompressed), whose judges' full names the page prints, --pages one JSON line each ({"url",
//! "cluster"}, served pages an exam holds: the served HTML itself is never read here), else every case in the pack.
//! --pins the seeds: judges' quotations of each case (pin_stream.py's rows, {"cluster", "form", "pin", "quote"}), each
//! distinct one a link. As the product links a quotation (engine.rs quote_locate_document, quote_link), each opinion is
//! read by opinion_structure, the quotation located in it by locate_document_quotes with the judge's pinpoint, and the
//! link planned by courtlistener_link over the page's text from the source's words where it was found, never from
//! the judge's. A cluster goes to `tune` or `judge` by a fixed hash of its id: one in four tunes.
//! Built with --no-default-features: no PDF stack is needed here.

// The citation engine's data (legal-citations-data): this program runs the citation engine, whose data the program supplies.
use legal_citations_data as _;
use legal_citations as _;
#[cfg(target_arch = "wasm32")]
fn main() {}

#[cfg(not(target_arch = "wasm32"))]
fn main() {
    tool::main();
}

#[cfg(not(target_arch = "wasm32"))]
mod tool {
    use legal_structure::{DocumentQuery, DocumentStructure};

    use legal_structure_markup::opinion::{opinion_structure, OpinionCitation, OpinionRecord};
    use legal_structure_features::{courtlistener_page_document, courtlistener_printed_renditions, locate_document_quotes, location_order, courtlistener_quote_link, CitedPinpoint, CourtListenerCluster,
        CourtListenerOpinion, CourtListenerPage, QuoteLocator, QuoteSource, QuoteToLocate};
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::fs::File;
    use std::io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
    use std::panic::{catch_unwind, AssertUnwindSafe};

    fn flag(args: &[String], name: &str) -> Option<String> {
        args.iter().position(|arg| arg == name).and_then(|at| args.get(at + 1)).cloned()
    }

    fn part_of(cluster: u64) -> &'static str {
        let draw = cluster.wrapping_mul(2654435761) % (1 << 32);
        if draw < (1 << 30) { "tune" } else { "judge" }
    }

    /// The renditions the page draws, as compactOpinion chooses among them.
    const MARKUP: [&str; 6] = ["html_with_citations.html", "xml_harvard.xml", "html_columbia.html", "html_lawbox.html", "html_anon_2020.html", "html.html"];

    struct Opinion {
        id: String,
        kind: String,
        markup: Option<String>,
        /// The record as the page model reads it.
        page: CourtListenerOpinion,
        /// The record as the product reads it (stores/courtlistener.rs): every rendition, with the case's fields.
        record: OpinionRecord,
    }

    /// A judge's quotation of the case: its words, the pinpoint the citing opinion gave it, and how many citing opinions
    /// wrote the same words.
    struct Seed {
        form: String,
        quote: String,
        pinpoints: Vec<CitedPinpoint>,
        /// The pins as the judges wrote them, each once.
        pins: Vec<String>,
        citing: usize,
    }

    /// The seeds of a case: each quotation later judges wrote of it, once however many of them wrote it (the same words,
    /// letters and digits alone), with the first pinpoint given it.
    fn seeds(pins: &[Pin]) -> Vec<Seed> {
        let letters = |text: &str| text.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect::<String>();
        let mut out = Vec::<Seed>::new();
        let mut seen = HashMap::<String, usize>::new();
        for pin in pins {
            let key = letters(&pin.quote);
            if key.is_empty() {
                continue;
            }
            let at = *seen.entry(key).or_insert_with(|| {
                out.push(Seed { form: pin.form.clone(), quote: pin.quote.trim().to_owned(), pinpoints: Vec::new(), pins: Vec::new(), citing: 0 });
                out.len() - 1
            });
            let seed = &mut out[at];
            seed.citing += 1;
            // Every pinpoint the citing judges gave the words, each once.
            if !pin.pin.is_empty() && matches!(pin.form.as_str(), "page" | "paragraph") && !seed.pins.contains(&pin.pin) {
                seed.pins.push(pin.pin.clone());
                seed.pinpoints.push(CitedPinpoint { kind: pin.form.clone(), first: Some(pin.pin.clone()), last: None });
            }
        }
        out
    }

    /// A judge's quotation as pin_stream.py harvests it: how it is pinned, the pin, its words.
    struct Pin {
        form: String,
        pin: String,
        quote: String,
    }

    pub fn main() {
        let args = std::env::args().skip(1).collect::<Vec<_>>();
        if args.first().map(String::as_str) != Some("plan") {
            eprintln!("courtlistener-fragments plan --pack FILE --clusters FILE --people FILE --pages FILE --pins FILE --out FILE [--part tune|judge|all]");
            return;
        }
        std::panic::set_hook(Box::new(|_| {}));
        let wanted_part = flag(&args, "--part").unwrap_or_else(|| "all".to_owned());
        // --dump CLUSTER FILE: that page's text as planned, to read beside the exam.
        let dump = args.iter().position(|arg| arg == "--dump").map(|at| (args[at + 1].parse::<u64>().unwrap(), args[at + 2].clone()));
        // Where each opinion stands in the pack: a case is read when it is reached, so the whole pack is never in memory.
        let pack = flag(&args, "--pack").expect("--pack FILE");
        let mut lines = HashMap::<u64, Vec<(u64, usize)>>::new();
        {
            let (mut reader, mut line, mut at) = (BufReader::new(File::open(&pack).unwrap()), String::new(), 0u64);
            while { line.clear(); reader.read_line(&mut line).unwrap_or(0) > 0 } {
                if line.ends_with("}\n") {
                    if let Some(cluster) = serde_json::from_str::<Value>(&line).ok()
                        .and_then(|row| serde_json::from_str::<Value>(row["files"]["fields.json"].as_str()?).ok())
                        .and_then(|fields| fields["cluster_id"].as_str()?.parse::<u64>().ok()) {
                        lines.entry(cluster).or_default().push((at, line.len()));
                    }
                }
                at += line.len() as u64;
            }
        }
        eprintln!("clusters in the pack {}", lines.len());
        let mut clusters = HashMap::<u64, Value>::new();
        for row in BufReader::new(File::open(flag(&args, "--clusters").expect("--clusters FILE")).unwrap()).lines().map_while(Result::ok)
            .filter_map(|line| serde_json::from_str::<Value>(&line).ok()) {
            if let Some(id) = row["id"].as_u64() { clusters.insert(id, row); }
        }
        // Each judge's Person.name_full (people_db/models.py): the names and the suffix's display, joined by spaces.
        let mut people = HashMap::<String, String>::new();
        let mut table = csv::Reader::from_path(flag(&args, "--people").expect("--people FILE")).unwrap();
        let header = table.headers().unwrap().clone();
        let column = |name: &str| header.iter().position(|field| field == name).unwrap_or_else(|| panic!("people table has no {name}"));
        let (id, first, middle, last, suffix) = (column("id"), column("name_first"), column("name_middle"), column("name_last"), column("name_suffix"));
        for row in table.records().map_while(Result::ok) {
            people.insert(row[id].to_owned(), legal_structure_stores::courtlistener::person_name_full(&row[first], &row[middle], &row[last], &row[suffix]));
        }
        // Each case's citations, CourtListener's table of them (citations-*.csv: id, volume, reporter, page, type,
        // cluster_id), as the product's store hands them to the parser.
        let mut citations = HashMap::<u64, Vec<OpinionCitation>>::new();
        let mut table = csv::Reader::from_path(flag(&args, "--citations").expect("--citations FILE")).unwrap();
        for row in table.records().map_while(Result::ok) {
            let Some(cluster) = row.get(5).and_then(|id| id.parse().ok()) else { continue };
            citations.entry(cluster).or_default().push(OpinionCitation { volume: row[1].to_owned(),
                reporter: row[2].split_whitespace().collect::<Vec<_>>().join(" "), page: row[3].to_owned(), kind: row[4].to_owned() });
        }
        let mut pins = HashMap::<u64, Vec<Pin>>::new();
        for row in BufReader::new(File::open(flag(&args, "--pins").expect("--pins FILE")).unwrap()).lines().map_while(Result::ok)
            .filter_map(|line| serde_json::from_str::<Value>(&line).ok()) {
            if let (Some(cluster), Some(quote)) = (row["cluster"].as_str().and_then(|id| id.parse().ok()), row["quote"].as_str()) {
                pins.entry(cluster).or_default().push(Pin { form: row["form"].as_str().unwrap_or("").to_owned(),
                    pin: row["pin"].as_str().unwrap_or("").to_owned(), quote: quote.to_owned() });
            }
        }
        // The pages: those --pages names (served pages an exam holds), else every case in the pack at its page's address.
        let mut pages = match flag(&args, "--pages") {
            Some(file) => BufReader::new(File::open(file).unwrap()).lines().map_while(Result::ok)
                .filter_map(|line| serde_json::from_str::<Value>(&line).ok()).filter_map(|row| Some((row["cluster"].as_u64()?, row["url"].as_str()?.to_owned()))).collect::<Vec<_>>(),
            None => lines.keys().map(|cluster| (*cluster, format!("https://www.courtlistener.com/opinion/{cluster}/"))).collect(),
        };
        pages.sort_unstable();
        // --render DIR: each page as CourtListener's code publishes it (courtlistener_page_document), for a browser to
        // load, with DIR/page-html-manifest.jsonl as courtlistener-pages.mjs reads a store's.
        let render = flag(&args, "--render");
        let manifest = render.as_ref().map(|dir| {
            std::fs::create_dir_all(dir).unwrap();
            std::sync::Mutex::new(BufWriter::new(File::create(std::path::Path::new(dir).join("page-html-manifest.jsonl")).unwrap()))
        });
        let pack_path = pack;
        let out = std::sync::Mutex::new(BufWriter::new(File::create(flag(&args, "--out").expect("--out FILE")).unwrap()));
        let texts = flag(&args, "--texts").map(|file| std::sync::Mutex::new(BufWriter::new(File::create(file).unwrap())));
        let tally = std::sync::Mutex::new(std::collections::BTreeMap::<String, u64>::new());
        // The pages planned on --threads workers (six by default), each taking the next page.
        let workers = flag(&args, "--threads").and_then(|count| count.parse().ok()).unwrap_or(6usize);
        let next = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| for _ in 0..workers { scope.spawn(|| {
        let mut pack = File::open(&pack_path).unwrap();
        while let Some((cluster, url)) = pages.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)).cloned() {
            let part = part_of(cluster);
            if wanted_part != "all" && wanted_part != part { continue; }
            let Some(places) = lines.get(&cluster) else {
                *tally.lock().unwrap().entry("page with no bulk record".to_owned()).or_default() += 1;
                continue;
            };
            // A page no quotation seeds is read only where it is rendered, dumped or its text kept.
            if render.is_none() && dump.is_none() && texts.is_none() && pins.get(&cluster).is_none_or(|cited| seeds(cited).is_empty()) { continue; }
            let fields = clusters.get(&cluster);
            // The case's text fields, as the product hands them to the parser with each opinion.
            let case_fields = fields.and_then(Value::as_object).into_iter().flatten()
                .filter_map(|(name, value)| Some((name.clone(), value.as_str().filter(|value| !value.is_empty())?.to_owned()))).collect::<Vec<_>>();
            let clock = std::time::Instant::now();
            let mut opinions = places.iter().filter_map(|(at, length)| {
                pack.seek(SeekFrom::Start(*at)).ok()?;
                let mut bytes = vec![0; *length];
                pack.read_exact(&mut bytes).ok()?;
                let row = serde_json::from_slice::<Value>(&bytes).ok()?;
                let files = &row["files"];
                let fields = serde_json::from_str::<Value>(files["fields.json"].as_str()?).ok()?;
                let file = |name: &str| files[name].as_str().unwrap_or("").to_owned();
                let field = |name: &str| fields[name].as_str().unwrap_or("").to_owned();
                let page = CourtListenerOpinion {
                    id: row["id"].as_str()?.parse().ok()?, kind: field("type"), author_str: field("author_str"),
                    author: people.get(&field("author_id")).cloned().unwrap_or_default(), extracted_by_ocr: field("extracted_by_ocr") == "t",
                    ordering_key: None, local_path: field("local_path"),
                    html_with_citations: file("html_with_citations.html"), xml_harvard: file("xml_harvard.xml"),
                    xml_scan: file("xml_scan.xml"), html: file("html.html"), html_columbia: file("html_columbia.html"),
                    html_lawbox: file("html_lawbox.html"), html_anon_2020: file("html_anon_2020.html"), plain_text: file("plain_text.txt"),
                };
                let present = |name: &str| (!field(name).is_empty()).then(|| field(name));
                let record = OpinionRecord {
                    id: row["id"].as_str()?.to_owned(), opinion_type: present("type"), author: present("author_str"),
                    page_count: present("page_count").and_then(|count| count.parse().ok()),
                    renditions: files.as_object()?.iter().filter(|(name, _)| *name != "fields.json")
                        .filter_map(|(name, text)| Some((name.clone(), text.as_str()?.to_owned()))).collect(),
                    citations: citations.get(&cluster).cloned().unwrap_or_default(), cluster: case_fields.clone(),
                };
                Some(Opinion {
                    id: row["id"].as_str()?.to_owned(), kind: fields["type"].as_str().unwrap_or("").to_owned(),
                    markup: MARKUP.iter().find_map(|name| files[*name].as_str().filter(|text| !text.is_empty()).map(str::to_owned)),
                    page, record,
                })
            }).collect::<Vec<_>>();
            let decode_ms = clock.elapsed().as_millis() as u64;
            // The order seeds are drawn in (the page prints its own, courtlistener_page.rs).
            opinions.sort_by(|left, right| left.kind.cmp(&right.kind).then(left.markup.is_none().cmp(&right.markup.is_none()))
                .then(left.id.len().cmp(&right.id.len())).then(left.id.cmp(&right.id)));
            let field = |name: &str| fields.and_then(|row| row[name].as_str()).unwrap_or("").to_owned();
            let record = CourtListenerCluster {
                source: field("source"), case_name: field("case_name"), case_name_full: field("case_name_full"),
                case_name_short: field("case_name_short"), date_filed: field("date_filed"), judges: field("judges"),
                posture: field("posture"), nature_of_suit: field("nature_of_suit"), other_dates: field("other_dates"),
                precedential_status: field("precedential_status"), headmatter: field("headmatter"), correction: field("correction"),
                attorneys: field("attorneys"), headnotes: field("headnotes"), syllabus: field("syllabus"), summary: field("summary"),
                history: field("history"), disposition: field("disposition"), filepath_pdf_harvard: field("filepath_pdf_harvard"),
                opinions: opinions.iter().map(|opinion| opinion.page.clone()).collect(),
            };
            let done = catch_unwind(AssertUnwindSafe(|| {
                let clock = std::time::Instant::now();
                let page = CourtListenerPage::new(&record);
                let page_ms = clock.elapsed().as_millis() as u64;
                if let (Some(dir), Some(manifest)) = (render.as_ref(), manifest.as_ref()) {
                    let file = std::path::Path::new(dir).join(format!("{cluster}.html"));
                    std::fs::write(&file, courtlistener_page_document(&record)).unwrap();
                    writeln!(manifest.lock().unwrap(), "{}", json!({ "url": url, "cluster": cluster, "file": file })).unwrap();
                }
                if let Some(dump) = dump.as_ref() {
                    if dump.0 == cluster { std::fs::write(&dump.1, page.text()).unwrap(); }
                }
                // --texts FILE: each page's text as planned, the words above its opinion article and the article's own
                // (courtlistener-page-text.py holds them beside Chrome's).
                if let Some(texts) = texts.as_ref() {
                    let start = page.article_start();
                    let row = json!({ "cluster": cluster, "url": url, "above": &page.text()[..start], "article": &page.text()[start..] });
                    writeln!(texts.lock().unwrap(), "{row}").unwrap();
                    if args.iter().any(|arg| arg == "--no-links") {
                        return Vec::new();
                    }
                }
                // Each opinion as the product reads it (stores/courtlistener.rs builds its record: every rendition, the
                // case's fields and citations; engine derive_document_structure reads it), each quotation located as the
                // product locates one (quote_locate_document) and linked as it links one (quote_link, with the case's page).
                let clock = std::time::Instant::now();
                let structures = opinions.iter().map(|opinion| opinion_structure(&opinion.record, Some(url.clone()))).collect::<Vec<DocumentStructure>>();
                let read_ms = clock.elapsed().as_millis() as u64;
                // Each opinion's place on the page (courtlistener_printed_renditions' order), an opinion the page does
                // not print after them all.
                let printed = courtlistener_printed_renditions(&record);
                let printed_order = opinions.iter().map(|opinion| printed.iter().position(|(id, _)| *id == opinion.page.id).unwrap_or(printed.len())).collect::<Vec<_>>();
                let queries = structures.iter().map(|_| DocumentQuery::new()).collect::<Vec<_>>();
                let mut rows = Vec::new();
                let cited = pins.get(&cluster).map_or(&[][..], Vec::as_slice);
                let seeds = seeds(cited);
                // Every quotation located in each opinion at once, as the product locates a document's quotations.
                let asked = seeds.iter().map(|seed| QuoteToLocate { quote: seed.quote.clone(), pinpoints: seed.pinpoints.clone(), id: None }).collect::<Vec<_>>();
                let clock = std::time::Instant::now();
                let mut located = structures.iter().zip(&queries).map(|(structure, query)|
                    locate_document_quotes(&mut QuoteLocator::default(), structure, query, QuoteSource::Text, &asked, false).into_iter().map(|quote| Some(quote.found)).collect::<Vec<_>>())
                    .collect::<Vec<_>>();
                let locate_ms = clock.elapsed().as_millis() as u64 / seeds.len().max(1) as u64;
                for (index, seed) in seeds.into_iter().enumerate() {
                    // Of the opinions, the one the product links from (location_order), each opinion at its place on
                    // the page.
                    let found = located.iter_mut().enumerate().filter_map(|(order, found)| Some((order, found.get_mut(index)?.take()?)))
                        .min_by(|(left, left_found), (right, right_found)| location_order((printed_order[*left], left_found), (printed_order[*right], right_found)));
                    let Some((_, found)) = found else { continue };
                    let clock = std::time::Instant::now();
                    // As quote_link links a CourtListener source.
                    let link = courtlistener_quote_link(&page, &url, &found, &seed.quote);
                    let link_ms = clock.elapsed().as_millis() as u64;
                    // The page words the plan meant (the CourtListener text the judge's words matched, where the page
                    // prints it, its page labels and note calls left out as the check reads the page); else the words it
                    // was planned from.
                    let planned = if found.correction.fragment.is_empty() { seed.quote.clone() } else { found.correction.fragment.clone() };
                    let spans = page.quoted_words(&found, &seed.quote);
                    let words = if spans.is_empty() { vec![planned] } else { spans.iter().map(|&(start, end)| page.unmarked(start, end)).collect() };
                    // Which of the places the page prints the first of them the plan meant.
                    let (ordinal, occurrences) = spans.first().map_or((0, 0), |&(start, end)| page.occurrence(start, end));
                    let link = link.map(|link| link.target);
                    rows.push(json!({
                        "label": format!("{cluster}_{index}"), "shape": "judge-quote", "form": seed.form, "citing": seed.citing,
                        "part": part, "cluster": cluster, "opinions": opinions.len(),
                        "rendition": opinions[0].markup.as_deref().map_or("plain", |markup| if markup.contains("<pre") { "pre" } else if markup.contains("<opinion") { "harvard" } else { "html" }),
                        "url": url, "judgeQuote": seed.quote, "pins": seed.pins, "located": found.location, "score": found.score,
                        "quotes": [seed.quote], "page": link,
                        // The page words the plan meant (the CourtListener text the judge's words matched) and their passage.
                        "printed": words, "ordinal": ordinal, "occurrences": occurrences,
                        // The case's text the words were found in: the locator's region around them, else its passage.
                        "within": if found.correction.region.is_empty() { &found.text } else { &found.correction.region }, "ms": { "decode": if rows.is_empty() { decode_ms } else { 0 }, "page": if rows.is_empty() { page_ms } else { 0 },
                            "read": if rows.is_empty() { read_ms } else { 0 }, "locate": locate_ms, "link": link_ms },
                    }));
                }
                rows
            }));
            match done {
                Ok(rows) => {
                    let mut tally = tally.lock().unwrap();
                    *tally.entry("pages".to_owned()).or_default() += 1;
                    *tally.entry("links".to_owned()).or_default() += rows.len() as u64;
                    let mut out = out.lock().unwrap();
                    for row in rows {
                        writeln!(out, "{row}").unwrap();
                    }
                }
                Err(_) => *tally.lock().unwrap().entry("panic".to_owned()).or_default() += 1,
            }
        }
        }); });
        out.lock().unwrap().flush().unwrap();
        eprintln!("{}", serde_json::to_string(&*tally.lock().unwrap()).unwrap());    }
}

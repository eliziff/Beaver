//! Finds re-derivation and duplication in Rust source: a fact the code writes into text (a string, a field, JSON) and
//! other code reads back out of it, the same statements in two places, a mapping written both ways, data the registry or
//! grammar already holds restated as literals. Usage: `rederive-lint [--all] [--data <json>]... <dir>...`; exits 1 when it
//! finds any. `--data` names the JSON data the code should read rather than restate (the registry's files, the corpus).
//!
//! - round trip: a literal written into a string (`format!("par{n}")`, `push_str`) and read out of one
//!   (`strip_prefix("par")`, `split`, a regex's literal run);
//! - string-typed fact: a literal stored as a value (`kind: "section"`, `=> "section"`, `"section".into()`) and compared
//!   against (`== "section"`, a match arm, `matches!`);
//! - join then split: a separator text is joined with and split at;
//! - encoded field: a struct's text field that code parses (`.split`, `.strip_prefix`, `.parse`, a regex over it);
//! - re-matched text: a matcher run over a citation's or core's own text (`span.text`, `core.text`), which the finder
//!   already read (only where the call names that field: a local holding the text is not followed);
//! - JSON round trip: a file that turns values into JSON and back (`to_value` and `from_value`);
//! - clone: the same run of statements (local names and literals aside) in more than one place;
//! - inverse map: `Enum::Variant => "name"` in one match and `"name" => Enum::Variant` in another;
//! - restated data: a list of four or more literals most of which the `--data` files hold;
//! - grammar id used in more than one place: a corpus entry's id written as a literal twice or more (compiled or loaded twice);
//! - near-duplicate functions: two functions, local names and literals aside, sharing most of the smaller's six-token runs.
mod shape;
use quote::ToTokens;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use syn::punctuated::Punctuated;
use syn::visit::{self, Visit};
use syn::{Expr, Lit, Member, Pat, Token, Type};

type Sites = BTreeMap<String, BTreeSet<String>>;

#[derive(Default)]
struct Findings {
    written: Sites,
    read: Sites,
    valued: Sites,
    compared: Sites,
    joined: Sites,
    split: Sites,
    text_fields: Sites,
    field_parses: Sites,
    rematched: BTreeSet<String>,
    to_json: Sites,
    from_json: Sites,
}

struct Scan<'a> {
    file: String,
    findings: &'a mut Findings,
    /// Per function, the locals bound to a citation's or a core's own text.
    own_locals: Vec<BTreeSet<String>>,
}

const OWN_TEXT: &[&str] = &["span . text", "full_span . text", "citation . text", "core . text", "style . text", ". corrected"];

const READS: &[&str] = &["strip_prefix", "strip_suffix", "starts_with", "ends_with", "split_once", "rsplit_once", "split",
    "rsplit", "splitn", "split_terminator", "find", "rfind", "contains", "replace", "replacen", "trim_start_matches",
    "trim_end_matches", "trim_matches", "matches"];
const SPLITS: &[&str] = &["split_once", "rsplit_once", "split", "rsplit", "splitn", "split_terminator"];
const PARSES: &[&str] = &["parse", "split", "split_once", "rsplit_once", "strip_prefix", "strip_suffix", "starts_with",
    "ends_with", "find", "trim_start_matches", "trim_end_matches"];
const MATCHERS: &[&str] = &["is_match", "captures", "captures_iter", "find", "find_iter", "replace", "replace_all", "find_at",
    "captures_at", "find_all", "captures_all", "split", "is_match_at"];
const WRITERS: &[&str] = &["format", "write", "writeln", "print", "println", "eprintln", "format_args", "panic"];

fn literal(expr: &Expr) -> Option<String> {
    match expr {
        Expr::Lit(found) => match &found.lit { Lit::Str(text) => Some(text.value()), _ => None },
        Expr::Reference(found) => literal(&found.expr),
        Expr::Paren(found) => literal(&found.expr),
        Expr::Group(found) => literal(&found.expr),
        _ => None,
    }
}

/// The fixed runs of a format string: the text between its placeholders.
fn runs(format: &str) -> Vec<String> {
    let mut runs = vec![String::new()];
    let mut depth = 0;
    let mut characters = format.chars().peekable();
    while let Some(character) = characters.next() {
        match character {
            '{' if characters.peek() == Some(&'{') => { characters.next(); runs.last_mut().unwrap().push('{'); }
            '}' if depth == 0 && characters.peek() == Some(&'}') => { characters.next(); runs.last_mut().unwrap().push('}'); }
            '{' => depth += 1,
            '}' => { depth -= 1; runs.push(String::new()); }
            _ if depth == 0 => runs.last_mut().unwrap().push(character),
            _ => {}
        }
    }
    runs
}

/// A literal that names something (two letters or digits, or a `=`/`:`/`#` key), not prose or punctuation.
fn distinctive(text: &str) -> bool {
    text.len() >= 2 && text.chars().all(|c| c.is_ascii_alphanumeric() || "_.:=#&?/()-".contains(c))
        && (text.chars().filter(char::is_ascii_alphanumeric).count() >= 2 || text.contains(['=', ':', '#']))
}

/// A literal that is a value's name (`section`, `us-ny`, `abstain_ambiguous`), not text.
fn name(text: &str) -> bool {
    text.len() >= 2 && text.chars().next().is_some_and(|c| c.is_ascii_lowercase())
        && text.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "_-".contains(c))
}

/// A regex's literal runs (`^par([0-9]+)` reads `par`).
fn regex_runs(pattern: &str) -> Vec<String> {
    let mut runs = vec![String::new()];
    let mut characters = pattern.chars().peekable();
    let mut class = false;
    while let Some(character) = characters.next() {
        match character {
            '\\' => { characters.next(); runs.push(String::new()); }
            '[' => { class = true; runs.push(String::new()); }
            ']' => class = false,
            _ if class => {}
            '^' | '$' | '*' | '+' | '?' | '|' | '(' | ')' | '{' | '}' | '.' => runs.push(String::new()),
            _ => runs.last_mut().unwrap().push(character),
        }
    }
    runs
}

/// The field an expression reads, through references, `as_str`, `as_deref`, `as_ref` and the like.
fn field(expr: &Expr) -> Option<String> {
    match expr {
        Expr::Field(found) => match &found.member { Member::Named(name) => Some(name.to_string()), _ => None },
        Expr::Reference(found) => field(&found.expr),
        Expr::Paren(found) => field(&found.expr),
        Expr::MethodCall(found) if ["as_str", "as_deref", "as_ref", "unwrap_or_default", "trim", "to_lowercase"]
            .contains(&found.method.to_string().as_str()) => field(&found.receiver),
        _ => None,
    }
}

fn text_type(ty: &Type) -> bool {
    let written = ty.to_token_stream().to_string().replace(' ', "");
    ["String", "&'staticstr", "&str", "Vec<String>", "Option<String>", "Cow<'static,str>", "Option<&'staticstr>",
        "Vec<&'staticstr>"].contains(&written.as_str())
}

impl Scan<'_> {
    fn at(&self, span: proc_macro2::Span) -> String {
        format!("{}:{}", self.file, span.start().line)
    }

    fn add(sites: &mut Sites, key: String, at: String) {
        sites.entry(key).or_default().insert(at);
    }

    fn valued(&mut self, expr: &Expr, at: String) {
        if let Some(text) = literal(expr).filter(|text| name(text)) { Self::add(&mut self.findings.valued, text, at); }
    }

    fn compared_pattern(&mut self, pat: &Pat, at: &str) {
        match pat {
            Pat::Lit(found) => if let Lit::Str(text) = &found.lit {
                if name(&text.value()) { Self::add(&mut self.findings.compared, text.value(), at.to_owned()); }
            },
            Pat::Or(found) => found.cases.iter().for_each(|case| self.compared_pattern(case, at)),
            Pat::Tuple(found) => found.elems.iter().for_each(|elem| self.compared_pattern(elem, at)),
            Pat::TupleStruct(found) => found.elems.iter().for_each(|elem| self.compared_pattern(elem, at)),
            Pat::Reference(found) => self.compared_pattern(&found.pat, at),
            Pat::Paren(found) => self.compared_pattern(&found.pat, at),
            _ => {}
        }
    }
}

impl<'ast> Visit<'ast> for Scan<'_> {
    fn visit_macro(&mut self, mac: &'ast syn::Macro) {
        let at = self.at(mac.path.segments.last().map_or_else(proc_macro2::Span::call_site, |segment| segment.ident.span()));
        let name = mac.path.segments.last().map(|segment| segment.ident.to_string()).unwrap_or_default();
        if let Ok(args) = mac.parse_body_with(Punctuated::<Expr, Token![,]>::parse_terminated) {
            if WRITERS.contains(&name.as_str()) || name == "concat" {
                if let Some(format) = args.iter().find_map(literal) {
                    for run in runs(&format).into_iter().filter(|run| distinctive(run)) { Self::add(&mut self.findings.written, run, at.clone()); }
                }
            }
            // A macro's arguments are code too: visit them as expressions.
            args.iter().for_each(|arg| self.visit_expr(arg));
        }
        if name == "matches" {
            // `matches!(value, "a" | "b")`: the literals after the first top-level comma are compared against.
            let mut after = false;
            for token in mac.tokens.clone() {
                match token {
                    proc_macro2::TokenTree::Punct(punct) if punct.as_char() == ',' => after = true,
                    proc_macro2::TokenTree::Literal(found) if after => {
                        if let Ok(Lit::Str(text)) = syn::parse_str::<Lit>(&found.to_string()) {
                            if self::name(&text.value()) { Self::add(&mut self.findings.compared, text.value(), at.clone()); }
                        }
                    }
                    _ => {}
                }
            }
        }
        visit::visit_macro(self, mac);
    }

    fn visit_expr_method_call(&mut self, call: &'ast syn::ExprMethodCall) {
        let method = call.method.to_string();
        let at = self.at(call.method.span());
        let first = call.args.first();
        if let Some(text) = first.and_then(literal) {
            if READS.contains(&method.as_str()) && distinctive(&text) { Self::add(&mut self.findings.read, text.clone(), at.clone()); }
            if SPLITS.contains(&method.as_str()) && !text.trim().is_empty() { Self::add(&mut self.findings.split, text.clone(), at.clone()); }
            if method == "join" && !text.trim().is_empty() { Self::add(&mut self.findings.joined, text.clone(), at.clone()); }
            if method == "push_str" {
                for run in runs(&text).into_iter().filter(|run| distinctive(run)) { Self::add(&mut self.findings.written, run, at.clone()); }
            }
        }
        if matches!(method.as_str(), "into" | "to_owned" | "to_string") { self.valued(&call.receiver, at.clone()); }
        // A text field parsed: the field is the receiver of a parse, or the argument a matcher runs over.
        if PARSES.contains(&method.as_str()) {
            if let Some(name) = field(&call.receiver) { Self::add(&mut self.findings.field_parses, name, at.clone()); }
        }
        if MATCHERS.contains(&method.as_str()) {
            let receiver = call.receiver.to_token_stream().to_string();
            let static_matcher = receiver.split(|c: char| !c.is_alphanumeric() && c != '_')
                .any(|word| word.len() > 1 && word.chars().all(|c| c.is_ascii_uppercase() || c == '_'));
            if static_matcher {
                if let Some(arg) = first {
                    if let Some(name) = field(arg) { Self::add(&mut self.findings.field_parses, name, at.clone()); }
                    // A citation's or a core's own text, which the finder has already read.
                    let written = arg.to_token_stream().to_string();
                    let words = written.split(|c: char| !c.is_alphanumeric() && c != '_').collect::<BTreeSet<_>>();
                    let own_text = OWN_TEXT.iter().any(|read| written.contains(read))
                        || self.own_locals.last().is_some_and(|locals| locals.iter().any(|local| words.contains(local.as_str())));
                    if own_text { self.findings.rematched.insert(at.clone()); }
                }
            }
        }
        visit::visit_expr_method_call(self, call);
    }

    fn visit_expr_call(&mut self, call: &'ast syn::ExprCall) {
        if let Expr::Path(path) = &*call.func {
            let segments = path.path.segments.iter().map(|segment| segment.ident.to_string()).collect::<Vec<_>>();
            let at = self.at(path.path.segments.last().unwrap().ident.span());
            let file = self.file.clone();
            let last = segments.last().map(String::as_str).unwrap_or_default();
            if segments.iter().any(|segment| segment == "serde_json") || segments.len() == 1 {
                match last {
                    "to_value" | "to_string" | "to_vec" | "to_string_pretty" if segments.len() > 1 || last == "to_value" =>
                        Self::add(&mut self.findings.to_json, file.clone(), at.clone()),
                    "from_value" | "from_str" | "from_slice" if segments.len() > 1 || last == "from_value" =>
                        Self::add(&mut self.findings.from_json, file.clone(), at.clone()),
                    _ => {}
                }
            }
            if matches!(last, "Some" | "Ok" | "from") {
                if let Some(arg) = call.args.first() { self.valued(arg, at.clone()); }
            }
            // A regex compiled from a literal reads its literal runs.
            if matches!(last, "new") && segments.iter().any(|segment| segment.starts_with("Regex")) {
                if let Some(pattern) = call.args.first().and_then(literal) {
                    for run in regex_runs(&pattern).into_iter().filter(|run| distinctive(run)) {
                        Self::add(&mut self.findings.read, run, at.clone());
                    }
                }
            }
        }
        visit::visit_expr_call(self, call);
    }

    fn visit_expr_binary(&mut self, binary: &'ast syn::ExprBinary) {
        if matches!(binary.op, syn::BinOp::Eq(_) | syn::BinOp::Ne(_)) {
            let at = self.at(binary.op.to_token_stream().into_iter().next().map_or_else(proc_macro2::Span::call_site, |token| token.span()));
            for side in [&*binary.left, &*binary.right] {
                if let Some(text) = literal(side).filter(|text| name(text)) { Self::add(&mut self.findings.compared, text, at.clone()); }
            }
        }
        visit::visit_expr_binary(self, binary);
    }

    fn visit_arm(&mut self, arm: &'ast syn::Arm) {
        let at = self.at(arm.fat_arrow_token.spans[0]);
        self.compared_pattern(&arm.pat, &at);
        self.valued(&arm.body, at);
        visit::visit_arm(self, arm);
    }

    fn visit_field_value(&mut self, value: &'ast syn::FieldValue) {
        let at = self.at(value.member.to_token_stream().into_iter().next().map_or_else(proc_macro2::Span::call_site, |token| token.span()));
        self.valued(&value.expr, at);
        visit::visit_field_value(self, value);
    }

    fn visit_block(&mut self, block: &'ast syn::Block) {
        if let Some(syn::Stmt::Expr(expr, None)) = block.stmts.last() {
            let at = self.at(block.brace_token.span.open());
            self.valued(expr, at);
        }
        visit::visit_block(self, block);
    }

    fn visit_item_fn(&mut self, item: &'ast syn::ItemFn) {
        self.own_locals.push(BTreeSet::new());
        visit::visit_item_fn(self, item);
        self.own_locals.pop();
    }

    fn visit_impl_item_fn(&mut self, item: &'ast syn::ImplItemFn) {
        self.own_locals.push(BTreeSet::new());
        visit::visit_impl_item_fn(self, item);
        self.own_locals.pop();
    }

    fn visit_local(&mut self, local: &'ast syn::Local) {
        // `let text = &citation.span.text;`: `text` holds the citation's own text from here on in the function.
        if let (Some(init), syn::Pat::Ident(name)) = (&local.init, &local.pat) {
            let written = init.expr.to_token_stream().to_string();
            if OWN_TEXT.iter().any(|read| written.contains(read)) {
                if let Some(locals) = self.own_locals.last_mut() { locals.insert(name.ident.to_string()); }
            }
        }
        visit::visit_local(self, local);
    }

    fn visit_item_struct(&mut self, item: &'ast syn::ItemStruct) {
        for field in &item.fields {
            if let (Some(name), true) = (&field.ident, text_type(&field.ty)) {
                let at = format!("{} ({})", item.ident, self.at(name.span()));
                Self::add(&mut self.findings.text_fields, name.to_string(), at);
            }
        }
        visit::visit_item_struct(self, item);
    }
}

fn walk(dir: &Path, files: &mut Vec<std::path::PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let skipped = path.file_name().and_then(|name| name.to_str())
            .is_some_and(|name| matches!(name, "target" | "node_modules" | ".git" | "vendor"));
        if path.is_dir() && !skipped { walk(&path, files); }
        else if path.extension().is_some_and(|extension| extension == "rs") { files.push(path); }
    }
}

fn section(title: &str, labels: [&str; 2], rows: Vec<(String, Vec<&BTreeSet<String>>)>, all: bool) -> usize {
    if rows.is_empty() { return 0; }
    println!("\n== {title} ({})", rows.len());
    for (key, sites) in rows.iter().take(if all { usize::MAX } else { 40 }) {
        println!("{key}");
        for (label, sites) in labels.iter().zip(sites.iter()) {
            let shown = sites.iter().take(if all { usize::MAX } else { 6 }).cloned().collect::<Vec<_>>().join("  ");
            let more = sites.len().saturating_sub(6);
            println!("{label}{shown}{}", if more > 0 && !all { format!("  (+{more})") } else { String::new() });
        }
    }
    if rows.len() > 40 && !all { println!("  … {} more (--all)", rows.len() - 40); }
    rows.len()
}

/// The keys both tables hold, each with its sites in both.
fn pairs<'a>(left: &'a Sites, right: &'a Sites) -> Vec<(String, Vec<&'a BTreeSet<String>>)> {
    left.keys().filter(|key| right.contains_key(*key)).map(|key| (key.clone(), vec![&left[key], &right[key]])).collect()
}

fn shape_sections(shapes: &shape::Shapes, words: &BTreeSet<String>, all: bool) -> usize {
    let mut total = 0;
    // Clones: runs found at two or more places, the longest first, a run inside a longer reported one left out.
    // A group's places that do not overlap one another: a run of like lines (asserts) matching itself one line on is not a clone.
    let apart = |runs: &Vec<shape::Run>| {
        let mut kept: Vec<shape::Run> = Vec::new();
        for run in runs { if !kept.iter().any(|other| other.file == run.file && other.start <= run.end && run.start <= other.end) { kept.push(run.clone()); } }
        kept
    };
    let separated = shapes.runs.values().map(apart).filter(|runs| runs.len() > 1).collect::<Vec<_>>();
    let mut groups = separated.iter().collect::<Vec<_>>();
    groups.sort_by_key(|runs| std::cmp::Reverse(runs[0].tokens * runs.len()));
    let mut covered: Vec<&shape::Run> = Vec::new();
    let mut clones = Vec::new();
    for runs in groups {
        let inside = |run: &shape::Run| covered.iter().any(|big| big.file == run.file && big.start <= run.start && run.end <= big.end);
        if runs.iter().all(inside) { continue; }
        covered.extend(runs.iter());
        let sites = runs.iter().map(|run| format!("{}:{}-{}", run.file, run.start, run.end)).collect::<BTreeSet<_>>();
        clones.push((format!("{} tokens, {} places", runs[0].tokens, sites.len()), sites));
    }
    total += section("clone: the same statements in more than one place", ["  at     ", ""],
        clones.iter().map(|(key, sites)| (key.clone(), vec![sites])).collect(), all);
    // Near-duplicate functions: most of the smaller one's shingles are the larger one's (an edited copy).
    let mut near = Vec::new();
    for (at, (site, name, mine)) in shapes.functions.iter().enumerate() {
        for (other_site, other_name, theirs) in &shapes.functions[at + 1..] {
            let (small, large) = if mine.len() <= theirs.len() { (mine, theirs) } else { (theirs, mine) };
            let shared = small.intersection(large).count();
            if shared * 10 >= small.len() * 6 {
                near.push((shared * 100 / small.len(), format!("{name} ~ {other_name}: {}% of the smaller", shared * 100 / small.len()),
                    [site.clone(), other_site.clone()].into_iter().collect::<BTreeSet<_>>()));
            }
        }
    }
    near.sort_by_key(|(share, ..)| std::cmp::Reverse(*share));
    total += section("near-duplicate functions: an edited copy", ["  at     ", ""],
        near.iter().map(|(_, key, sites)| (key.clone(), vec![sites])).collect(), all);
    let inverse = shapes.forward.keys().filter(|key| shapes.backward.contains_key(*key))
        .map(|key| (format!("{} <-> {:?}", key.0, key.1), vec![&shapes.forward[key], &shapes.backward[key]])).collect::<Vec<_>>();
    total += section("inverse map: a name mapped to a value and the value back", ["  to     ", "  back   "], inverse, all);
    let mut restated = Vec::new();
    for (site, texts) in &shapes.lists {
        let held = texts.iter().filter(|text| words.contains(&text.to_lowercase())).cloned().collect::<Vec<_>>();
        if held.len() >= 3 && held.len() * 2 >= texts.len() {
            restated.push((format!("{site}: {} of {} held ({})", held.len(), texts.len(), held.iter().take(8).cloned().collect::<Vec<_>>().join(", ")), BTreeSet::new()));
        }
    }
    total += section("restated data: a literal list the data files hold", ["", ""],
        restated.iter().map(|(key, sites)| (key.clone(), vec![sites])).collect(), all);
    let ids = shapes.ids.iter().filter(|(_, sites)| sites.len() > 1).map(|(id, sites)| (id.clone(), vec![sites])).collect::<Vec<_>>();
    total += section("grammar id used in more than one place", ["  at     ", ""], ids, all);
    total
}

fn main() {
    let arguments = std::env::args().skip(1).collect::<Vec<_>>();
    let all = arguments.iter().any(|argument| argument == "--all");
    let data = arguments.windows(2).filter(|pair| pair[0] == "--data").map(|pair| pair[1].clone()).collect::<Vec<_>>();
    let mut files = Vec::new();
    arguments.iter().enumerate().filter(|(at, argument)| !argument.starts_with("--") && !(*at > 0 && arguments[at - 1] == "--data"))
        .for_each(|(_, dir)| walk(Path::new(dir), &mut files));
    let (mut words, mut ids) = (BTreeSet::new(), BTreeSet::new());
    for path in &data {
        let text = std::fs::read_to_string(path).unwrap_or_else(|error| panic!("{path}: {error}"));
        let value: serde_json::Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).unwrap_or_else(|error| panic!("{path}: {error}"));
        shape::data_words(&value, &mut words);
        shape::corpus_ids(&value, &mut ids);
    }
    let mut shapes = shape::Shapes::default();
    let mut findings = Findings::default();
    for file in &files {
        let Ok(source) = std::fs::read_to_string(file) else { continue };
        match syn::parse_file(&source) {
            Ok(parsed) => {
                Scan { file: file.display().to_string(), findings: &mut findings, own_locals: Vec::new() }.visit_file(&parsed);
                shape::Shape { file: file.display().to_string(), shapes: &mut shapes, ids: &ids }.visit_file(&parsed);
            }
            Err(error) => eprintln!("skipped {}: {error}", file.display()),
        }
    }
    let f = &findings;
    let mut total = 0;
    total += section("round trip: written into text, read back out", ["  writes ", "  reads  "], pairs(&f.written, &f.read), all);
    let mut typed = pairs(&f.valued, &f.compared);
    typed.sort_by_key(|(_, sites)| std::cmp::Reverse(sites[0].len() * sites[1].len()));
    total += section("string-typed fact: stored as a value, compared against", ["  stored   ", "  compared "], typed, all);
    total += section("join then split at the same separator", ["  joins  ", "  splits "], pairs(&f.joined, &f.split), all);
    // A field name few structs declare names one fact; a common one (`text`, `label`) pools unrelated structs.
    let specific = |key: &String| f.text_fields.get(key).is_some_and(|structs| structs.len() <= 3);
    let encoded = f.field_parses.keys().filter(|key| specific(key))
        .map(|key| (format!("{key}: {}", f.text_fields[key].iter().cloned().collect::<Vec<_>>().join(", ")), vec![&f.field_parses[key]]))
        .collect::<Vec<_>>();
    total += section("encoded field: a text field code parses", ["  parsed ", ""], encoded, all);
    let rematched = if f.rematched.is_empty() { Vec::new() } else { vec![("a matcher run over a citation's or core's own text".to_owned(), vec![&f.rematched])] };
    total += section("re-matched text: a citation's own text read again", ["  read   ", ""], rematched, all);
    total += section("JSON round trip in one file (to, then from)", ["  to     ", "  from   "], pairs(&f.to_json, &f.from_json)
        .into_iter().map(|(file, sites)| (file, sites)).collect(), all);
    total += shape_sections(&shapes, &words, all);
    println!("\n{total} findings in {} files", files.len());
    std::process::exit(i32::from(total > 0));
}

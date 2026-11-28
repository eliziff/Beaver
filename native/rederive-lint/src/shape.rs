//! The structural checks: clones, inverse maps, data restated in code, and a grammar id used in more than one place.
use proc_macro2::{TokenStream, TokenTree};
use quote::ToTokens;
use std::collections::{BTreeMap, BTreeSet};
use syn::visit::{self, Visit};
use syn::{Expr, Lit, Pat};

/// A run of statements: where it is (file, first and last line) and how many tokens it has.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Run { pub file: String, pub start: usize, pub end: usize, pub tokens: usize }

#[derive(Default)]
pub struct Shapes {
    /// Normalized statement runs, by their text.
    pub runs: BTreeMap<String, Vec<Run>>,
    /// `Enum::Variant` mapped to a string (`Authority::Case => "case"`), and the string mapped back.
    pub forward: BTreeMap<(String, String), BTreeSet<String>>,
    pub backward: BTreeMap<(String, String), BTreeSet<String>>,
    /// Literal lists of four or more: site and the literals.
    pub lists: Vec<(String, Vec<String>)>,
    /// A data id (a grammar entry's) written as a literal: id and sites.
    pub ids: BTreeMap<String, BTreeSet<String>>,
    /// Each function's site, name and the hashes of its normalized six-token shingles.
    pub functions: Vec<(String, String, BTreeSet<u64>)>,
}

const SHINGLE: usize = 6;
const MIN_FUNCTION_TOKENS: usize = 80;

fn shingles(tokens: &[String]) -> BTreeSet<u64> {
    use std::hash::{Hash, Hasher};
    tokens.windows(SHINGLE).map(|window| { let mut hasher = std::collections::hash_map::DefaultHasher::new(); window.hash(&mut hasher); hasher.finish() }).collect()
}

pub struct Shape<'a> {
    pub file: String,
    pub shapes: &'a mut Shapes,
    pub ids: &'a BTreeSet<String>,
}

const MIN_TOKENS: usize = 40;
/// Calls that compile a grammar entry by id (a cached dialect still declares the grammar again).
const COMPILERS: &[&str] = &["linear", "backtracking", "compile", "start", "format_pattern"];
const KEYWORDS: &[&str] = &["let", "if", "else", "match", "for", "in", "while", "loop", "return", "fn", "mut", "ref", "as", "move",
    "true", "false", "Some", "None", "Ok", "Err", "self", "Self", "continue", "break", "where", "impl", "dyn", "struct", "enum"];

/// A token stream with its local names and literals blanked, so two runs that differ only in those read alike; calls,
/// methods, fields, paths and keywords are kept.
fn normalized(stream: TokenStream, out: &mut Vec<String>) {
    let tokens = stream.into_iter().collect::<Vec<_>>();
    for (at, token) in tokens.iter().enumerate() {
        let next = tokens.get(at + 1);
        let previous = at.checked_sub(1).and_then(|before| tokens.get(before));
        match token {
            TokenTree::Group(group) => {
                let (open, close) = match group.delimiter() {
                    proc_macro2::Delimiter::Parenthesis => ("(", ")"),
                    proc_macro2::Delimiter::Brace => ("{", "}"),
                    proc_macro2::Delimiter::Bracket => ("[", "]"),
                    proc_macro2::Delimiter::None => ("", ""),
                };
                out.push(open.into());
                normalized(group.stream(), out);
                out.push(close.into());
            }
            TokenTree::Ident(ident) => {
                let name = ident.to_string();
                let punct = |token: Option<&TokenTree>, chars: &[char]| matches!(token, Some(TokenTree::Punct(p)) if chars.contains(&p.as_char()));
                let called = matches!(next, Some(TokenTree::Group(g)) if g.delimiter() == proc_macro2::Delimiter::Parenthesis);
                let kept = KEYWORDS.contains(&name.as_str()) || called || punct(next, &['!', ':']) || punct(previous, &['.', ':'])
                    || name.chars().next().is_some_and(char::is_uppercase);
                out.push(if kept { name } else { "_".into() });
            }
            TokenTree::Literal(literal) => out.push(if literal.to_string().starts_with('"') { "\"\"".into() } else { "0".into() }),
            TokenTree::Punct(punct) => out.push(punct.as_char().to_string()),
        }
    }
}

fn lines(stream: &TokenStream) -> (usize, usize) {
    let mut tokens = stream.clone().into_iter();
    let first = tokens.next().map_or(0, |token| token.span().start().line);
    let last = stream.clone().into_iter().last().map_or(first, |token| token.span().end().line);
    (first, last)
}

/// The last two segments of a path (`Authority::Case`), or the whole of a one-segment one.
fn variant(path: &syn::Path) -> String {
    let segments = path.segments.iter().map(|segment| segment.ident.to_string()).collect::<Vec<_>>();
    segments[segments.len().saturating_sub(2)..].join("::")
}

fn string(expr: &Expr) -> Option<String> {
    match expr {
        Expr::Lit(found) => match &found.lit { Lit::Str(text) => Some(text.value()), _ => None },
        Expr::MethodCall(call) if matches!(call.method.to_string().as_str(), "into" | "to_owned" | "to_string") => string(&call.receiver),
        Expr::Paren(found) => string(&found.expr),
        _ => None,
    }
}

fn pattern_strings(pat: &Pat, out: &mut Vec<String>) {
    match pat {
        Pat::Lit(found) => if let Lit::Str(text) = &found.lit { out.push(text.value()) },
        Pat::Or(found) => found.cases.iter().for_each(|case| pattern_strings(case, out)),
        _ => {}
    }
}

impl Shape<'_> {
    fn at(&self, line: usize) -> String { format!("{}:{line}", self.file) }

    fn function(&mut self, name: &syn::Ident, block: &syn::Block) {
        let mut tokens = Vec::new();
        normalized(block.to_token_stream(), &mut tokens);
        if tokens.len() >= MIN_FUNCTION_TOKENS {
            let site = self.at(name.span().start().line);
            self.shapes.functions.push((site, name.to_string(), shingles(&tokens)));
        }
    }
}

impl<'ast> Visit<'ast> for Shape<'_> {
    fn visit_block(&mut self, block: &'ast syn::Block) {
        let statements = block.stmts.iter().map(|statement| statement.to_token_stream()).collect::<Vec<_>>();
        for start in 0..statements.len() {
            let mut tokens = Vec::new();
            for end in start..statements.len().min(start + 12) {
                normalized(statements[end].clone(), &mut tokens);
                if end > start && tokens.len() >= MIN_TOKENS {
                    let (first, _) = lines(&statements[start]);
                    let (_, last) = lines(&statements[end]);
                    self.shapes.runs.entry(tokens.join(" ")).or_default()
                        .push(Run { file: self.file.clone(), start: first, end: last, tokens: tokens.len() });
                }
            }
        }
        visit::visit_block(self, block);
    }

    fn visit_item_fn(&mut self, item: &'ast syn::ItemFn) {
        self.function(&item.sig.ident, &item.block);
        visit::visit_item_fn(self, item);
    }

    fn visit_impl_item_fn(&mut self, item: &'ast syn::ImplItemFn) {
        self.function(&item.sig.ident, &item.block);
        visit::visit_impl_item_fn(self, item);
    }

    fn visit_expr_match(&mut self, found: &'ast syn::ExprMatch) {
        for arm in &found.arms {
            let line = arm.fat_arrow_token.spans[0].start().line;
            let site = self.at(line);
            // `Enum::Variant => "name"`.
            let variant_pattern = match &arm.pat {
                Pat::Path(path) => Some(variant(&path.path)),
                Pat::TupleStruct(tuple) => Some(variant(&tuple.path)),
                Pat::Struct(fields) => Some(variant(&fields.path)),
                _ => None,
            };
            if let (Some(name), Some(text)) = (variant_pattern, string(&arm.body)) {
                self.shapes.forward.entry((name, text)).or_default().insert(site.clone());
            }
            // `"name" => Enum::Variant`.
            let mut texts = Vec::new();
            pattern_strings(&arm.pat, &mut texts);
            let body_variant = match &*arm.body {
                Expr::Path(path) => Some(variant(&path.path)),
                Expr::Call(call) => match &*call.func { Expr::Path(path) => Some(variant(&path.path)), _ => None },
                _ => None,
            };
            if let Some(name) = body_variant.filter(|name| name.contains("::")) {
                for text in &texts { self.shapes.backward.entry((name.clone(), text.clone())).or_default().insert(site.clone()); }
            }
            if texts.len() >= 4 { self.shapes.lists.push((site, texts)); }
        }
        visit::visit_expr_match(self, found);
    }

    fn visit_expr_array(&mut self, array: &'ast syn::ExprArray) {
        let texts = array.elems.iter().filter_map(string).collect::<Vec<_>>();
        if texts.len() >= 4 && texts.len() == array.elems.len() {
            let line = array.bracket_token.span.open().start().line;
            self.shapes.lists.push((self.at(line), texts));
        }
        visit::visit_expr_array(self, array);
    }

    fn visit_macro(&mut self, mac: &'ast syn::Macro) {
        // `matches!(value, "a" | "b" | â€¦)` and other macros' literal runs.
        let texts = mac.tokens.clone().into_iter().filter_map(|token| match token {
            TokenTree::Literal(found) => match syn::parse_str::<Lit>(&found.to_string()) { Ok(Lit::Str(text)) => Some(text.value()), _ => None },
            _ => None,
        }).collect::<Vec<_>>();
        let name = mac.path.segments.last().map(|segment| segment.ident.to_string()).unwrap_or_default();
        if name == "matches" && texts.len() >= 4 {
            let line = mac.path.segments.last().unwrap().ident.span().start().line;
            self.shapes.lists.push((self.at(line), texts.clone()));
        }
        let site = self.at(mac.path.segments.last().map_or(0, |segment| segment.ident.span().start().line));
        // A macro that declares grammars (`pattern!`, `grammars!`) compiles the ids it names.
        let declares = ["pattern", "grammars"].contains(&name.as_str());
        for text in texts.iter().filter(|text| declares && self.ids.contains(*text)) {
            self.shapes.ids.entry(text.clone()).or_default().insert(site.clone());
        }
        visit::visit_macro(self, mac);
    }

    fn visit_expr_call(&mut self, call: &'ast syn::ExprCall) {
        // A grammar id passed to a compile call: an id read for its canonical groups or as a key is no compile.
        if let Expr::Path(path) = &*call.func {
            let name = path.path.segments.last().map(|segment| segment.ident.to_string()).unwrap_or_default();
            if COMPILERS.iter().any(|compiler| name.contains(compiler)) {
                if let Some(id) = call.args.first().and_then(string).filter(|id| self.ids.contains(id)) {
                    let site = self.at(path.path.segments.last().unwrap().ident.span().start().line);
                    self.shapes.ids.entry(id).or_default().insert(site);
                }
            }
        }
        visit::visit_expr_call(self, call);
    }
}

/// Every string a JSON data file holds (values, and a grammar corpus's entry ids and the words its patterns name), folded.
pub fn data_words(value: &serde_json::Value, words: &mut BTreeSet<String>) {
    match value {
        serde_json::Value::String(text) => {
            words.insert(text.to_lowercase());
            // A pattern's alternatives (`ibid|supra|infra`) name words too.
            for word in text.split(|c: char| !(c.is_alphanumeric() || c == '\'' || c == ' ')) {
                let word = word.trim();
                if word.chars().count() >= 2 { words.insert(word.to_lowercase()); }
            }
        }
        serde_json::Value::Array(items) => items.iter().for_each(|item| data_words(item, words)),
        serde_json::Value::Object(fields) => fields.values().for_each(|field| data_words(field, words)),
        _ => {}
    }
}

/// A grammar corpus's entry ids (`tables.*.entries[].id`).
pub fn corpus_ids(value: &serde_json::Value, ids: &mut BTreeSet<String>) {
    for table in value.get("tables").and_then(|tables| tables.as_object()).into_iter().flat_map(|tables| tables.values()) {
        for entry in table.get("entries").and_then(|entries| entries.as_array()).into_iter().flatten() {
            if let Some(id) = entry.get("id").and_then(|id| id.as_str()) { ids.insert(id.to_owned()); }
        }
    }
}

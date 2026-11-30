#[path = "../../common-law-cite/crates/legal-grammar/src/table.rs"]
#[allow(dead_code)]
mod table;

use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use table::{blob, rows, words, StringsWriter};

const KEY_VERSION: &str = "4";
const NONE: u32 = u32::MAX;
const OVERFLOW: u32 = u32::MAX - 1;

fn split_u64(v: u64) -> [u32; 2] {
    [(v >> 32) as u32, v as u32]
}

fn build_work_extents() {
    println!("cargo:rerun-if-changed=data/work-extents.txt.gz");
    let compressed = std::fs::read("data/work-extents.txt.gz").expect("work-extents.txt.gz");
    let mut pack = String::new();
    flate2::read::GzDecoder::new(&compressed[..])
        .read_to_string(&mut pack)
        .expect("gunzip work-extents");

    let number = |value: Option<&str>| value.and_then(|value| value.parse::<u64>().ok());
    let mut sections: HashMap<String, [u64; 2]> = HashMap::new();
    let mut prefixes: HashMap<String, u32> = HashMap::new();
    let mut raw_rows: Vec<[u32; 4]> =
        Vec::with_capacity(pack.bytes().filter(|&b| b == b',' || b == b'\n').count() + 1);
    let mut overflow = Vec::new();
    let mut other: HashMap<String, (Option<u64>, Option<u64>)> = HashMap::new();

    for line in pack.split('\n') {
        let fields = line.split('\t').collect::<Vec<_>>();
        if let ["S", key, range, ..] = fields.as_slice() {
            if let Some((low, high)) = range
                .split_once(':')
                .and_then(|(low, high)| Some((number(Some(low))?, number(Some(high))?)))
            {
                sections.insert(format!("{KEY_VERSION}:{key}"), [low, high]);
            }
            continue;
        }
        let (prefix, list) = match fields.as_slice() {
            ["N", court, year, list, ..] => (format!("{KEY_VERSION}:neutral:{year}:{court}"), list),
            ["V", volume, list, ..] => (format!("{KEY_VERSION}:{volume}"), list),
            _ => continue,
        };
        let count = prefixes.len() as u32;
        let id = *prefixes.entry(prefix.clone()).or_insert(count);
        let mut at = 0u64;
        for entry in list.split(',') {
            let mut parts = entry.split(':');
            at += number(parts.next()).unwrap_or(0);
            let (last_page, paragraphs) = if fields[0] == "N" {
                (None, parts.next().and_then(|c| if c.is_empty() { Some(0) } else { number(Some(c)) }))
            } else {
                let (span, paragraphs) = (
                    parts.next().filter(|s| !s.is_empty()),
                    parts.next().filter(|c| !c.is_empty()),
                );
                (span.map(|s| at + number(Some(s)).unwrap_or(0)), number(paragraphs))
            };
            let Ok(num) = u32::try_from(at) else {
                other.insert(format!("{prefix}:{at}"), (last_page, paragraphs));
                continue;
            };
            let fits = |v: Option<u64>| v.map_or(Some(NONE), |v| u32::try_from(v).ok().filter(|&v| v < OVERFLOW));
            raw_rows.push(match (fits(last_page), fits(paragraphs)) {
                (Some(lp), Some(p)) => [id, num, lp, p],
                _ => {
                    overflow.push((last_page, paragraphs));
                    [id, num, OVERFLOW, overflow.len() as u32 - 1]
                }
            });
        }
    }

    let mut sorted_prefixes: Vec<(String, u32)> = prefixes.into_iter().collect();
    sorted_prefixes.sort_unstable();
    let mut ids = vec![0u32; sorted_prefixes.len()];
    let mut text = StringsWriter::default();
    let mut prefix_words = Vec::with_capacity(sorted_prefixes.len());
    for (id, (prefix, first)) in sorted_prefixes.iter().enumerate() {
        ids[*first as usize] = id as u32;
        prefix_words.push(text.id(prefix));
    }
    for row in &mut raw_rows {
        row[0] = ids[row[0] as usize];
    }
    raw_rows.sort_by_key(|row| (row[0], row[1]));
    let mut packed_rows = Vec::with_capacity(raw_rows.len() * 4);
    for index in 0..raw_rows.len() {
        let row = raw_rows[index];
        if raw_rows.get(index + 1).is_some_and(|next| (next[0], next[1]) == (row[0], row[1])) {
            continue;
        }
        if row[2] == OVERFLOW {
            other.insert(format!("{}:{}", sorted_prefixes[row[0] as usize].0, row[1]), overflow[row[3] as usize]);
        } else {
            packed_rows.extend_from_slice(&row);
        }
    }

    let mut sorted_sections: Vec<(String, [u64; 2])> = sections.into_iter().collect();
    sorted_sections.sort_by(|a, b| a.0.cmp(&b.0));
    let mut section_rows = Vec::with_capacity(sorted_sections.len() * 5);
    for (key, [low, high]) in sorted_sections {
        section_rows.push(text.id(&key));
        section_rows.extend_from_slice(&split_u64(low));
        section_rows.extend_from_slice(&split_u64(high));
    }

    let mut sorted_other: Vec<(String, (Option<u64>, Option<u64>))> = other.into_iter().collect();
    sorted_other.sort_by(|a, b| a.0.cmp(&b.0));
    let mut other_rows = Vec::with_capacity(sorted_other.len() * 7);
    for (key, (lp, p)) in sorted_other {
        other_rows.push(text.id(&key));
        let [lp_hi, lp_lo] = lp.map_or([0, 0], split_u64);
        let [p_hi, p_lo] = p.map_or([0, 0], split_u64);
        other_rows.extend_from_slice(&[u32::from(lp.is_some()), lp_hi, lp_lo, u32::from(p.is_some()), p_hi, p_lo]);
    }

    let [offsets, arena] = text.sections();
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR")).join("work-extents.bin");
    std::fs::write(
        out,
        blob(&[offsets, arena, words(prefix_words), rows(&packed_rows, 4), rows(&section_rows, 5), rows(&other_rows, 7)]),
    )
    .expect("write work-extents.bin");
}

fn main() {
    build_work_extents();
    // Node-API linkage applies to the native addon only, not the WebAssembly build.
    if std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() != Ok("wasm32") {
        napi_build::setup();
    }
}

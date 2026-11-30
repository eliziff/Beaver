//! Myers diff from diff-match-patch and edit-distance helpers in Unicode scalar or token coordinates.
use diff_match_patch_rs::{Compat, DiffMatchPatch, Ops};
use std::collections::HashMap;

const DP_CELL_LIMIT: usize = 4_000_000;

pub fn matching_blocks(a: &[char], b: &[char]) -> Result<Vec<(usize, usize, usize)>, String> {
    if a == b {
        return Ok(vec![(0, 0, a.len())]);
    }
    let mut diff = DiffMatchPatch::default();
    // Scoring must be deterministic and independent of OCR line segmentation.
    diff.set_timeout(None);
    diff.set_checklines(false);
    let changes = diff
        .diff_main::<Compat>(&a.iter().collect::<String>(), &b.iter().collect::<String>())
        .map_err(|e| format!("Text alignment: {e:?}"))?;
    let (mut left, mut right) = (0, 0);
    let mut blocks = Vec::new();
    for change in changes {
        match change.op() {
            Ops::Equal => {
                blocks.push((left, right, change.size()));
                left += change.size();
                right += change.size();
            }
            Ops::Delete => left += change.size(),
            Ops::Insert => right += change.size(),
        }
    }
    Ok(blocks)
}

fn trim_common<'a, 'b, T: PartialEq>(mut a: &'a [T], mut b: &'b [T]) -> (&'a [T], &'b [T]) {
    while !a.is_empty() && !b.is_empty() && a[0] == b[0] {
        a = &a[1..];
        b = &b[1..];
    }
    while !a.is_empty() && !b.is_empty() && a[a.len() - 1] == b[b.len() - 1] {
        a = &a[..a.len() - 1];
        b = &b[..b.len() - 1];
    }
    (a, b)
}

fn dp_edit_distance<T: PartialEq>(a: &[T], b: &[T]) -> usize {
    let (short, long) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    let mut prev: Vec<usize> = (0..=short.len()).collect();
    let mut curr = vec![0usize; short.len() + 1];
    for (i, lc) in long.iter().enumerate() {
        curr[0] = i + 1;
        for (j, sc) in short.iter().enumerate() {
            let sub = prev[j] + usize::from(sc != lc);
            let del = prev[j + 1] + 1;
            let ins = curr[j] + 1;
            curr[j + 1] = sub.min(del).min(ins);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[short.len()]
}

fn dmp_levenshtein(a: &str, b: &str) -> Result<usize, String> {
    let mut diff = DiffMatchPatch::default();
    diff.set_timeout(None);
    diff.set_checklines(false);
    let changes = diff
        .diff_main::<Compat>(a, b)
        .map_err(|e| format!("Edit distance: {e:?}"))?;
    Ok(diff.diff_levenshtein(&changes))
}

pub fn edit_distance<T: PartialEq>(a: &[T], b: &[T]) -> usize {
    let (a, b) = trim_common(a, b);
    if a.is_empty() || b.is_empty() {
        return a.len() + b.len();
    }
    if a.len().saturating_mul(b.len()) <= DP_CELL_LIMIT {
        return dp_edit_distance(a, b);
    }
    // Proportional chunk fallback when an unaligned sequence pair exceeds DP_CELL_LIMIT.
    let chunks = (((a.len() as f64) * (b.len() as f64)) / (DP_CELL_LIMIT as f64))
        .sqrt()
        .ceil() as usize;
    let chunks = chunks.max(2);
    let mut total = 0;
    for k in 0..chunks {
        let a_start = k * a.len() / chunks;
        let a_end = (k + 1) * a.len() / chunks;
        let b_start = k * b.len() / chunks;
        let b_end = (k + 1) * b.len() / chunks;
        total += edit_distance(&a[a_start..a_end], &b[b_start..b_end]);
    }
    total
}

pub fn char_edit_distance(a: &[char], b: &[char]) -> Result<usize, String> {
    let (ta, tb) = trim_common(a, b);
    if ta.is_empty() || tb.is_empty() {
        return Ok(ta.len() + tb.len());
    }
    if ta.len().saturating_mul(tb.len()) <= DP_CELL_LIMIT {
        return Ok(dp_edit_distance(ta, tb));
    }
    let sa: String = ta.iter().collect();
    let sb: String = tb.iter().collect();
    dmp_levenshtein(&sa, &sb)
}

fn encode_words<'a>(
    slice: &'a [String],
    ids: &mut HashMap<&'a str, char>,
    next: &mut u32,
) -> Option<String> {
    let mut out = String::with_capacity(slice.len());
    for word in slice {
        if let Some(&ch) = ids.get(word.as_str()) {
            out.push(ch);
        } else {
            if *next == 0xD800 {
                *next = 0xE000;
            }
            let ch = char::from_u32(*next)?;
            *next += 1;
            ids.insert(word.as_str(), ch);
            out.push(ch);
        }
    }
    Some(out)
}

pub fn word_edit_distance(a: &[String], b: &[String]) -> Result<usize, String> {
    let (ta, tb) = trim_common(a, b);
    if ta.is_empty() || tb.is_empty() {
        return Ok(ta.len() + tb.len());
    }
    if ta.len().saturating_mul(tb.len()) <= DP_CELL_LIMIT {
        return Ok(dp_edit_distance(ta, tb));
    }
    // Map distinct tokens into Unicode scalar IDs so Myers handles large unaligned components cleanly.
    let mut ids: HashMap<&str, char> = HashMap::new();
    let mut next: u32 = 0;
    if let (Some(sa), Some(sb)) = (
        encode_words(ta, &mut ids, &mut next),
        encode_words(tb, &mut ids, &mut next),
    ) {
        return dmp_levenshtein(&sa, &sb);
    }
    Ok(edit_distance(ta, tb))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chars(s: &str) -> Vec<char> {
        s.chars().collect()
    }

    fn words(s: &str) -> Vec<String> {
        s.split_whitespace().map(str::to_owned).collect()
    }

    #[test]
    fn identical_and_empty_edit_distance() {
        assert_eq!(edit_distance::<char>(&[], &[]), 0);
        assert_eq!(edit_distance(&chars("abc"), &chars("abc")), 0);
        assert_eq!(edit_distance(&chars(""), &chars("abc")), 3);
        assert_eq!(edit_distance(&chars("abc"), &chars("")), 3);
    }

    #[test]
    fn single_char_edits() {
        assert_eq!(char_edit_distance(&chars("cat"), &chars("cut")).unwrap(), 1);
        assert_eq!(char_edit_distance(&chars("cat"), &chars("cats")).unwrap(), 1);
        assert_eq!(char_edit_distance(&chars("cats"), &chars("cat")).unwrap(), 1);
        assert_eq!(char_edit_distance(&chars("kitten"), &chars("sitting")).unwrap(), 3);
    }

    #[test]
    fn unicode_scalar_coordinates() {
        assert_eq!(
            char_edit_distance(&chars("café — résumé"), &chars("cafe - resumé")).unwrap(),
            3
        );
    }

    #[test]
    fn multi_word_wer_cases() {
        assert_eq!(
            word_edit_distance(&words("the quick brown fox"), &words("the fast brown")).unwrap(),
            2
        );
        assert_eq!(
            word_edit_distance(&words("one two"), &words("two one")).unwrap(),
            2
        );
    }
}

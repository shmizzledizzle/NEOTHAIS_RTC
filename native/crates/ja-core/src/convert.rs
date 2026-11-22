//! Kana→kanji conversion and prediction over a compiled [`Dictionary`].
//!
//! Conversion is a Viterbi search over the word lattice of the reading: every dictionary
//! word that matches somewhere in the reading is a node, a node's cost is its word cost
//! plus the connection cost from the node before it, and the cheapest path from start to
//! end wins. The winning words are then grouped into segments (文節), with particles,
//! auxiliaries and suffixes attached to the word before them, so 私/は becomes one 私は.
//!
//! User history lowers the cost of words chosen before, so habits win over the dictionary.

use crate::dict::{Dictionary, Entry, ReadingRef, POS_FUNCTIONAL, POS_INFLECTED, POS_PREFIX};
use crate::engine::{Converter, Segment};
use crate::kana::to_katakana;
use crate::user::UserStore;

/// Longest dictionary reading considered, in characters.
const MAX_WORD_CHARS: usize = 24;
/// Word variants (POS forms) kept per reading in the lattice.
const MAX_ENTRIES_PER_READING: usize = 40;
/// Cost of a character no dictionary word covers.
const UNKNOWN_COST: i32 = 12_000;
/// POS id for unknown words: 名詞,一般 in Mozc's id.def.
const UNKNOWN_POS: u16 = 1851;
/// A phrase cannot start with a particle or auxiliary; Mozc's segmenter rules this out,
/// and without it は|し beats 橋 because particles cost almost nothing.
const FUNCTIONAL_HEAD_COST: i32 = 5000;
/// Predictions: inflected forms (走っ) rank below dictionary forms (走る).
const PREDICT_INFLECTED_COST: i32 = 3000;
/// Base cost of a learned multi-word segment, before the user bonus.
const LEARNED_COST: i32 = 3000;
/// Prediction ranking: added cost per character beyond what was typed.
const PREDICT_LENGTH_COST: i32 = 300;

#[derive(Debug, Clone)]
struct Node {
    start: usize,
    end: usize,
    lid: u16,
    rid: u16,
    cost: i32,
    surface: String,
    total: i32,
    prev: usize,
}

const BOS: usize = usize::MAX;

pub struct DictConverter {
    pub dict: Dictionary,
    pub user: UserStore,
}

impl DictConverter {
    pub fn new(dict: Dictionary, user: UserStore) -> Self {
        DictConverter { dict, user }
    }

    fn user_bonus(&self, reading: &str, surface: &str) -> i32 {
        match self.user.count(reading, surface) {
            0 => 0,
            c => 2000 + 500 * (c.min(10) as i32),
        }
    }

    /// The cheapest word path through `reading`.
    fn viterbi(&self, reading: &str) -> Vec<Node> {
        let chars: Vec<char> = reading.chars().collect();
        let n = chars.len();
        if n == 0 {
            return vec![];
        }
        let byte_at: Vec<usize> = {
            let mut v: Vec<usize> = reading.char_indices().map(|(i, _)| i).collect();
            v.push(reading.len());
            v
        };

        let mut nodes: Vec<Node> = vec![];
        let mut ending_at: Vec<Vec<usize>> = vec![vec![]; n + 1];

        for start in 0..n {
            let reachable = start == 0 || !ending_at[start].is_empty();
            if !reachable {
                continue;
            }
            let mut candidates: Vec<Node> = vec![];

            // Whole segments the user committed before, as words of their own: they
            // may span several dictionary words, so a bonus alone cannot reach them.
            for end in start + 1..=n {
                let sub = &reading[byte_at[start]..byte_at[end]];
                for surface in self.user.surfaces(sub) {
                    if self.dict.lookup(sub).is_some_and(|r| self.dict.entries(r).any(|e| self.dict.surface(r, e) == surface)) {
                        continue; // a real dictionary word: the bonus below handles it
                    }
                    let cost = LEARNED_COST - self.user_bonus(sub, &surface);
                    candidates.push(Node { start, end, lid: UNKNOWN_POS, rid: UNKNOWN_POS, cost, surface, total: 0, prev: BOS });
                }
            }

            // Dictionary words starting here.
            for end in start + 1..=n.min(start + MAX_WORD_CHARS) {
                let sub = &reading[byte_at[start]..byte_at[end]];
                if !self.dict.has_prefix(sub) {
                    break;
                }
                if let Some(r) = self.dict.lookup(sub) {
                    for e in self.dict.entries(r).take(MAX_ENTRIES_PER_READING) {
                        let surface = self.dict.surface(r, e);
                        let cost = e.cost as i32 - self.user_bonus(sub, &surface);
                        candidates.push(Node { start, end, lid: e.lid, rid: e.rid, cost, surface, total: 0, prev: BOS });
                    }
                }
            }

            // A fallback so every reading has a path: a run of Latin stays together,
            // anything else is one character.
            let run_end = if chars[start].is_ascii() {
                (start..n).find(|&i| !chars[i].is_ascii()).unwrap_or(n)
            } else {
                start + 1
            };
            let surface: String = chars[start..run_end].iter().collect();
            candidates.push(Node {
                start,
                end: run_end,
                lid: UNKNOWN_POS,
                rid: UNKNOWN_POS,
                cost: UNKNOWN_COST * (run_end - start).min(3) as i32,
                surface,
                total: 0,
                prev: BOS,
            });

            for mut node in candidates {
                if start == 0 && self.dict.pos_flags(node.lid) & POS_FUNCTIONAL != 0 {
                    node.cost += FUNCTIONAL_HEAD_COST;
                }
                let (best, prev) = if start == 0 {
                    (self.dict.connection(0, node.lid), BOS)
                } else {
                    ending_at[start]
                        .iter()
                        .map(|&p| (nodes[p].total + self.dict.connection(nodes[p].rid, node.lid), p))
                        .min_by_key(|x| x.0)
                        .unwrap()
                };
                node.total = best + node.cost;
                node.prev = prev;
                ending_at[node.end].push(nodes.len());
                nodes.push(node);
            }
        }

        let Some(&last) = ending_at[n].iter().min_by_key(|&&i| nodes[i].total + self.dict.connection(nodes[i].rid, 0))
        else {
            return vec![];
        };
        let mut path = vec![];
        let mut i = last;
        while i != BOS {
            path.push(nodes[i].clone());
            i = nodes[i].prev;
        }
        path.reverse();
        path
    }

    /// Group a word path into segments.
    fn segments(&self, path: &[Node], chars: &[char]) -> Vec<Segment> {
        let mut out: Vec<(usize, usize, String)> = vec![];
        let mut glue_next = false;
        for node in path {
            let functional = self.dict.pos_flags(node.lid) & POS_FUNCTIONAL != 0;
            match out.last_mut() {
                Some(last) if functional || glue_next => {
                    last.1 = node.end;
                    last.2.push_str(&node.surface);
                }
                _ => out.push((node.start, node.end, node.surface.clone())),
            }
            glue_next = self.dict.pos_flags(node.rid) & POS_PREFIX != 0;
        }
        out.into_iter()
            .map(|(s, e, surface)| {
                let reading: String = chars[s..e].iter().collect();
                // A whole segment the user picked before wins outright.
                let surface = self.user.surfaces(&reading).into_iter().next().unwrap_or(surface);
                Segment { reading, surface }
            })
            .collect()
    }

    /// Cost of a word as a phrase on its own: BOS → word → EOS. This is what keeps
    /// stems and inflection fragments (走っ, 走りこよ) from ranking as answers.
    fn standalone_cost(&self, e: Entry) -> i32 {
        e.cost as i32 + self.dict.connection(0, e.lid) + self.dict.connection(e.rid, 0)
    }

    fn entries_sorted(&self, r: ReadingRef) -> Vec<(i32, String)> {
        let reading = self.dict.reading_string(r.index as usize);
        self.dict
            .entries(r)
            .map(|e: Entry| {
                let s = self.dict.surface(r, e);
                (self.standalone_cost(e) - self.user_bonus(&reading, &s), s)
            })
            .collect()
    }
}

fn push_unique(v: &mut Vec<String>, s: String) {
    if !s.is_empty() && !v.contains(&s) {
        v.push(s);
    }
}

impl Converter for DictConverter {
    fn convert(&self, reading: &str) -> Vec<Segment> {
        let chars: Vec<char> = reading.chars().collect();
        let path = self.viterbi(reading);
        self.segments(&path, &chars)
    }

    fn candidates(&self, reading: &str) -> Vec<String> {
        let mut out: Vec<String> = self.user.surfaces(reading);
        let path = self.viterbi(reading);
        push_unique(&mut out, path.iter().map(|n| n.surface.as_str()).collect());

        // Then the whole reading as one word, cheapest first; then the first word swapped
        // for its other spellings with the rest of the best path kept (はしを → 端を).
        if let Some(r) = self.dict.lookup(reading) {
            let mut whole = self.entries_sorted(r);
            whole.sort_by_key(|x| x.0);
            for (_, s) in whole {
                push_unique(&mut out, s);
            }
        }
        if path.len() > 1 {
            let first_reading: String = reading.chars().take(path[0].end).collect();
            let rest: String = path[1..].iter().map(|n| n.surface.as_str()).collect();
            if let Some(r) = self.dict.lookup(&first_reading) {
                let mut swaps = self.entries_sorted(r);
                swaps.sort_by_key(|x| x.0);
                for (_, s) in swaps {
                    push_unique(&mut out, s + &rest);
                }
            }
        }
        push_unique(&mut out, reading.to_string());
        push_unique(&mut out, to_katakana(reading));
        out
    }

    fn predict(&self, prefix: &str, prev: Option<&str>, limit: usize) -> Vec<String> {
        if prefix.is_empty() {
            let mut v = prev.map(|p| self.user.following(p)).unwrap_or_default();
            v.truncate(limit);
            return v;
        }
        let typed = prefix.chars().count() as i32;

        // Learned words first, most used first.
        let mut learned: Vec<(&str, &str, u32)> = self.user.with_prefix(prefix).collect();
        learned.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.len().cmp(&b.0.len())));
        let mut out: Vec<String> = vec![];
        for (_, s, _) in learned {
            push_unique(&mut out, s.to_string());
        }

        // Then the cheapest dictionary completions. Keep a small sorted best-list and skip
        // whole readings whose cheapest entry cannot beat it.
        let want = limit + out.len();
        let mut best: Vec<(i32, String)> = vec![];
        for i in self.dict.prefix_range(prefix) {
            let r = self.dict.reading_at(i);
            let extra = self.dict.reading_chars(i) as i32 - typed;
            let penalty = PREDICT_LENGTH_COST * extra;
            if best.len() >= want && r.min_cost as i32 + penalty >= best[best.len() - 1].0 {
                continue;
            }
            for e in self.dict.entries(r).take(8) {
                let inflected = if self.dict.pos_flags(e.lid) & POS_INFLECTED != 0 { PREDICT_INFLECTED_COST } else { 0 };
                let score = self.standalone_cost(e) + penalty + inflected;
                let s = self.dict.surface(r, e);
                if best.iter().any(|(_, b)| *b == s) {
                    continue;
                }
                let pos = best.partition_point(|(c, _)| *c <= score);
                if pos < want {
                    best.insert(pos, (score, s));
                    best.truncate(want);
                }
            }
        }
        for (_, s) in best {
            push_unique(&mut out, s);
        }
        out.truncate(limit);
        out
    }

    fn learn(&mut self, committed: &[Segment], prev: Option<&str>) {
        self.user.learn(committed, prev);
    }
}

/// The dictionary converter or the kana-only fallback, as one type, for hosts that decide
/// at runtime (a dictionary may be missing or rejected).
pub enum AnyConverter {
    Kana(crate::engine::KanaOnly),
    Dict(Box<DictConverter>),
}

impl AnyConverter {
    pub fn user_store_mut(&mut self) -> Option<&mut UserStore> {
        match self {
            AnyConverter::Dict(d) => Some(&mut d.user),
            AnyConverter::Kana(_) => None,
        }
    }
}

impl Converter for AnyConverter {
    fn convert(&self, r: &str) -> Vec<Segment> {
        match self {
            AnyConverter::Kana(c) => c.convert(r),
            AnyConverter::Dict(c) => c.convert(r),
        }
    }
    fn candidates(&self, r: &str) -> Vec<String> {
        match self {
            AnyConverter::Kana(c) => c.candidates(r),
            AnyConverter::Dict(c) => c.candidates(r),
        }
    }
    fn predict(&self, p: &str, prev: Option<&str>, limit: usize) -> Vec<String> {
        match self {
            AnyConverter::Kana(c) => c.predict(p, prev, limit),
            AnyConverter::Dict(c) => c.predict(p, prev, limit),
        }
    }
    fn learn(&mut self, s: &[Segment], prev: Option<&str>) {
        match self {
            AnyConverter::Kana(c) => c.learn(s, prev),
            AnyConverter::Dict(c) => c.learn(s, prev),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dict::build_from_mozc;

    const ID_DEF: &str = "0 BOS/EOS,*,*,*,*,*,*\n1 名詞,一般,*,*,*,*,*\n2 助詞,係助詞,*,*,*,*,は\n";

    fn conv() -> DictConverter {
        let mut conn = String::from("3\n");
        for _ in 0..9 {
            conn.push_str("0\n");
        }
        let dict = "はし\t1\t1\t400\t橋\nはし\t1\t1\t500\t箸\nは\t2\t2\t100\tは\nは\t1\t1\t3000\t歯\nし\t1\t1\t3000\t市\nはしら\t1\t1\t600\t柱\n";
        let img = build_from_mozc(&[dict], &conn, ID_DEF).unwrap();
        DictConverter::new(Dictionary::from_bytes(img).unwrap(), UserStore::new())
    }

    #[test]
    fn converts_and_groups_particles() {
        let c = conv();
        let segs = c.convert("はしは");
        assert_eq!(segs, vec![Segment::new("はしは", "橋は")]);
    }

    #[test]
    fn unknown_characters_still_convert() {
        let c = conv();
        let segs = c.convert("abcはし");
        let text: String = segs.iter().map(|s| s.surface.as_str()).collect();
        assert_eq!(text, "abc橋");
    }

    #[test]
    fn candidates_and_learning() {
        let mut c = conv();
        let cands = c.candidates("はし");
        assert_eq!(cands[..2], ["橋", "箸"]);
        c.learn(&[Segment::new("はし", "箸")], None);
        assert_eq!(c.candidates("はし")[0], "箸");
        assert_eq!(c.convert("はし")[0].surface, "箸");
    }

    #[test]
    fn predictions() {
        let c = conv();
        let p = c.predict("はし", None, 5);
        assert!(p.contains(&"柱".to_string()), "{p:?}");
        assert_eq!(c.predict("ん", None, 5), Vec::<String>::new());
    }
}

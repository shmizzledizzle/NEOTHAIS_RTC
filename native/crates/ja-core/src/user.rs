//! What the user has committed before: preferred conversions and which word follows which.
//!
//! Kept on the user's machine only. The core does no I/O; a shell saves
//! [`UserStore::to_text`] and restores it with [`UserStore::from_text`]. The format is
//! one tab-separated record per line, so it can be read, edited or cleared by hand:
//!
//! ```text
//! w <reading> <surface> <count>     a segment committed as this surface
//! b <prev> <next> <count>           `next` was committed straight after `prev`
//! ```

use std::collections::HashMap;

use crate::engine::Segment;

/// Records are dropped beyond this, least used first, so the file cannot grow forever.
const MAX_WORDS: usize = 20_000;
const MAX_BIGRAMS: usize = 20_000;

#[derive(Debug, Clone, Default)]
pub struct UserStore {
    words: HashMap<String, HashMap<String, u32>>,
    bigrams: HashMap<String, HashMap<String, u32>>,
    dirty: bool,
}

fn clean(s: &str) -> bool {
    !s.is_empty() && !s.contains(['\t', '\n', '\r'])
}

impl UserStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// True once something was learned since the last [`UserStore::mark_saved`].
    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    pub fn mark_saved(&mut self) {
        self.dirty = false;
    }

    pub fn learn(&mut self, segs: &[Segment], prev: Option<&str>) {
        let mut prev = prev.map(str::to_string);
        for s in segs {
            if clean(&s.reading) && clean(&s.surface) {
                *self.words.entry(s.reading.clone()).or_default().entry(s.surface.clone()).or_default() += 1;
            }
            if let Some(p) = prev.as_deref().filter(|p| clean(p)) {
                if clean(&s.surface) {
                    *self.bigrams.entry(p.to_string()).or_default().entry(s.surface.clone()).or_default() += 1;
                }
            }
            prev = Some(s.surface.clone());
            self.dirty = true;
        }
        Self::prune(&mut self.words, MAX_WORDS);
        Self::prune(&mut self.bigrams, MAX_BIGRAMS);
    }

    fn prune(map: &mut HashMap<String, HashMap<String, u32>>, max: usize) {
        let total: usize = map.values().map(HashMap::len).sum();
        if total <= max {
            return;
        }
        // Halve every count and drop what reaches zero: old one-offs go first, habits stay.
        for inner in map.values_mut() {
            inner.retain(|_, c| {
                *c /= 2;
                *c > 0
            });
        }
        map.retain(|_, inner| !inner.is_empty());
    }

    /// How many times `reading` was committed as `surface`.
    pub fn count(&self, reading: &str, surface: &str) -> u32 {
        self.words.get(reading).and_then(|m| m.get(surface)).copied().unwrap_or(0)
    }

    /// Surfaces chosen for `reading`, most used first.
    pub fn surfaces(&self, reading: &str) -> Vec<String> {
        sorted(self.words.get(reading))
    }

    /// Words committed after `prev`, most used first.
    pub fn following(&self, prev: &str) -> Vec<String> {
        sorted(self.bigrams.get(prev))
    }

    /// (reading, surface, count) for every learned reading starting with `prefix`.
    pub fn with_prefix<'a>(&'a self, prefix: &'a str) -> impl Iterator<Item = (&'a str, &'a str, u32)> + 'a {
        self.words
            .iter()
            .filter(move |(r, _)| r.starts_with(prefix))
            .flat_map(|(r, m)| m.iter().map(move |(s, &c)| (r.as_str(), s.as_str(), c)))
    }

    pub fn to_text(&self) -> String {
        let mut lines = vec![];
        for (tag, map) in [("w", &self.words), ("b", &self.bigrams)] {
            for (k, inner) in map {
                for (v, c) in inner {
                    lines.push(format!("{tag}\t{k}\t{v}\t{c}"));
                }
            }
        }
        lines.sort();
        let mut s = lines.join("\n");
        s.push('\n');
        s
    }

    /// Unreadable lines are skipped rather than failing the whole file.
    pub fn from_text(text: &str) -> Self {
        let mut st = UserStore::new();
        for line in text.lines() {
            let f: Vec<&str> = line.split('\t').collect();
            let [tag, k, v, c] = f[..] else { continue };
            let Ok(c) = c.parse::<u32>() else { continue };
            let map = match tag {
                "w" => &mut st.words,
                "b" => &mut st.bigrams,
                _ => continue,
            };
            if clean(k) && clean(v) && c > 0 {
                map.entry(k.to_string()).or_default().insert(v.to_string(), c);
            }
        }
        st
    }
}

fn sorted(m: Option<&HashMap<String, u32>>) -> Vec<String> {
    let mut v: Vec<(&String, &u32)> = m.map(|m| m.iter().collect()).unwrap_or_default();
    v.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
    v.into_iter().map(|(s, _)| s.clone()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn learns_and_round_trips() {
        let mut u = UserStore::new();
        u.learn(&[Segment::new("はし", "橋"), Segment::new("を", "を")], Some("長い"));
        u.learn(&[Segment::new("はし", "橋")], None);
        assert_eq!(u.count("はし", "橋"), 2);
        assert_eq!(u.following("長い"), vec!["橋"]);
        assert_eq!(u.following("橋"), vec!["を"]);
        let back = UserStore::from_text(&u.to_text());
        assert_eq!(back.count("はし", "橋"), 2);
        assert_eq!(back.following("長い"), vec!["橋"]);
    }

    #[test]
    fn skips_bad_lines_and_tabs() {
        let u = UserStore::from_text("w\tはし\t橋\t3\njunk\nw\ta\tb\tx\n");
        assert_eq!(u.count("はし", "橋"), 3);
        let mut u = UserStore::new();
        u.learn(&[Segment::new("a\tb", "c")], None);
        assert_eq!(u.to_text().trim(), "");
    }
}

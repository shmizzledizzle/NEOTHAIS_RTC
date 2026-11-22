//! The kana composer: turns parent-key + arrow sequences into a kana reading.
//!
//! The newest kana is *pending* until the next parent key (or a commit) locks it in. While
//! it is pending, arrows re-aim it, so a wrong arrow is fixed by pressing the right one —
//! `h ↓ ↑` is ふ. The ゛゜小 key always acts on the last kana, pending or not.

use crate::keymap::{Dir, Keymap};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unit {
    Kana { text: String, parent: char, dir: Dir, pending: bool },
    /// A key with no cell (c, e, f, digits…), kept as half-width Latin.
    Latin(char),
}

impl Unit {
    pub fn text(&self) -> String {
        match self {
            Unit::Kana { text, .. } => text.clone(),
            Unit::Latin(c) => c.to_string(),
        }
    }
}

/// What the flick guide shows for the pending kana: the whole cell, and which slot is lit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Guide {
    pub parent: char,
    pub current: Dir,
    /// Indexed like [`Dir::ALL`]: tap, left, up, right, down.
    pub slots: [String; 5],
}

impl Guide {
    /// `は  ← ひ  ↑ ふ  → へ  ↓ ほ`, with the current choice bracketed.
    pub fn text(&self) -> String {
        Dir::ALL
            .iter()
            .zip(&self.slots)
            .map(|(&d, s)| {
                let label = if d == Dir::Tap { s.clone() } else { format!("{} {}", d.arrow(), s) };
                if d == self.current { format!("[{label}]") } else { label }
            })
            .collect::<Vec<_>>()
            .join("  ")
    }
}

#[derive(Debug, Clone, Default)]
pub struct Composer {
    units: Vec<Unit>,
}

impl Composer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.units.is_empty()
    }

    pub fn units(&self) -> &[Unit] {
        &self.units
    }

    pub fn clear(&mut self) {
        self.units.clear();
    }

    /// The whole reading, pending kana included.
    pub fn reading(&self) -> String {
        self.units.iter().map(Unit::text).collect()
    }

    /// The reading up to, but not including, a pending kana.
    pub fn locked_reading(&self) -> String {
        let n = if self.has_pending() { self.units.len() - 1 } else { self.units.len() };
        self.units[..n].iter().map(Unit::text).collect()
    }

    pub fn pending_text(&self) -> Option<String> {
        match self.units.last() {
            Some(Unit::Kana { text, pending: true, .. }) => Some(text.clone()),
            _ => None,
        }
    }

    pub fn has_pending(&self) -> bool {
        self.pending_text().is_some()
    }

    /// Number of kana units (Latin excluded).
    pub fn kana_count(&self) -> usize {
        self.units.iter().filter(|u| matches!(u, Unit::Kana { .. })).count()
    }

    /// Lock the pending kana in, so arrows no longer re-aim it.
    pub fn lock(&mut self) {
        if let Some(Unit::Kana { pending, .. }) = self.units.last_mut() {
            *pending = false;
        }
    }

    /// Press a parent key. Returns false if `key` is not one.
    pub fn press_parent(&mut self, km: &Keymap, key: char) -> bool {
        let Some(cell) = km.cell(key) else { return false };
        self.lock();
        self.units.push(Unit::Kana { text: cell.get(Dir::Tap).to_string(), parent: key, dir: Dir::Tap, pending: true });
        true
    }

    /// Flick the pending kana. Returns false if nothing is pending.
    pub fn flick(&mut self, km: &Keymap, to: Dir) -> bool {
        match self.units.last_mut() {
            Some(Unit::Kana { text, parent, dir, pending: true }) => {
                // Re-aiming starts from the plain kana: any ゛゜小 applied is dropped.
                *text = km.cell(*parent).expect("pending kana has a cell").get(to).to_string();
                *dir = to;
                true
            }
            _ => false,
        }
    }

    /// The ゛゜小 key. Returns false if the last unit has no cycle.
    pub fn modify(&mut self, km: &Keymap) -> bool {
        match self.units.last_mut() {
            Some(Unit::Kana { text, .. }) => match km.modified(text) {
                Some(next) => {
                    *text = next.to_string();
                    true
                }
                None => false,
            },
            _ => false,
        }
    }

    pub fn push_latin(&mut self, c: char) {
        self.lock();
        self.units.push(Unit::Latin(c));
    }

    /// Remove the last unit. Returns false if there was nothing to remove.
    pub fn backspace(&mut self) -> bool {
        self.units.pop().is_some()
    }

    pub fn guide(&self, km: &Keymap) -> Option<Guide> {
        match self.units.last() {
            Some(Unit::Kana { parent, dir, pending: true, .. }) => {
                let cell = km.cell(*parent)?;
                Some(Guide { parent: *parent, current: *dir, slots: Dir::ALL.map(|d| cell.get(d).to_string()) })
            }
            _ => None,
        }
    }
}

/// ひらがな → カタカナ. Anything outside the hiragana block is left alone.
pub fn to_katakana(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            '\u{3041}'..='\u{3096}' | '\u{309D}' | '\u{309E}' => char::from_u32(c as u32 + 0x60).unwrap_or(c),
            _ => c,
        })
        .collect()
}

/// カタカナ → ひらがな, the inverse of [`to_katakana`].
pub fn to_hiragana(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            '\u{30A1}'..='\u{30F6}' | '\u{30FD}' | '\u{30FE}' => char::from_u32(c as u32 - 0x60).unwrap_or(c),
            _ => c,
        })
        .collect()
}

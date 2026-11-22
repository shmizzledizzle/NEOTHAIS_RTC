//! The Flick-12 keymap: which physical key is which 12-key cell, and the ゛゜小 cycles.
//!
//! The data lives in `methods/flick12-ja-pc/keymap.json` so the layout can be changed
//! without touching code; [`Keymap::builtin`] compiles that file in.

use std::collections::HashMap;

use serde::Deserialize;

/// A flick direction, as chosen by an arrow key. `Tap` is "no arrow".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Dir {
    Tap,
    Left,
    Up,
    Right,
    Down,
}

impl Dir {
    pub const ALL: [Dir; 5] = [Dir::Tap, Dir::Left, Dir::Up, Dir::Right, Dir::Down];

    fn index(self) -> usize {
        match self {
            Dir::Tap => 0,
            Dir::Left => 1,
            Dir::Up => 2,
            Dir::Right => 3,
            Dir::Down => 4,
        }
    }

    pub fn arrow(self) -> &'static str {
        match self {
            Dir::Tap => "・",
            Dir::Left => "←",
            Dir::Up => "↑",
            Dir::Right => "→",
            Dir::Down => "↓",
        }
    }
}

/// One 12-key cell: the five things a flick from it can produce.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cell {
    slots: [String; 5],
}

impl Cell {
    pub fn get(&self, dir: Dir) -> &str {
        &self.slots[dir.index()]
    }
}

#[derive(Debug, Clone)]
pub struct Keymap {
    cells: HashMap<char, Cell>,
    modifier: char,
    next_in_cycle: HashMap<String, String>,
}

#[derive(Deserialize)]
struct RawKeymap {
    parents: HashMap<String, RawCell>,
    modifier_key: String,
    modifier_cycles: Vec<Vec<String>>,
}

#[derive(Deserialize)]
struct RawCell {
    tap: String,
    left: Option<String>,
    up: Option<String>,
    right: Option<String>,
    down: Option<String>,
}

const BUILTIN: &str = include_str!("../../../../methods/flick12-ja-pc/keymap.json");

fn single_char(s: &str, what: &str) -> Result<char, String> {
    let mut it = s.chars();
    match (it.next(), it.next()) {
        (Some(c), None) => Ok(c),
        _ => Err(format!("{what} must be exactly one character, got {s:?}")),
    }
}

impl Keymap {
    /// The layout shipped in `methods/flick12-ja-pc/keymap.json`.
    pub fn builtin() -> Keymap {
        Keymap::from_json(BUILTIN).expect("bundled keymap.json is valid")
    }

    pub fn from_json(json: &str) -> Result<Keymap, String> {
        let raw: RawKeymap = serde_json::from_str(json).map_err(|e| e.to_string())?;
        let modifier = single_char(&raw.modifier_key, "modifier_key")?;

        let mut cells = HashMap::new();
        for (key, rc) in raw.parents {
            let k = single_char(&key, "parent key")?;
            if k == modifier {
                return Err(format!("{k:?} is both a parent and the modifier key"));
            }
            if rc.tap.is_empty() {
                return Err(format!("parent {k:?} has an empty tap"));
            }
            // A missing direction falls back to the tap, so every arrow does something.
            let or_tap = |s: Option<String>| s.filter(|s| !s.is_empty()).unwrap_or_else(|| rc.tap.clone());
            let slots = [rc.tap.clone(), or_tap(rc.left), or_tap(rc.up), or_tap(rc.right), or_tap(rc.down)];
            cells.insert(k, Cell { slots });
        }

        let mut next_in_cycle = HashMap::new();
        for cycle in &raw.modifier_cycles {
            if cycle.len() < 2 {
                return Err(format!("modifier cycle {cycle:?} needs at least two entries"));
            }
            for (i, kana) in cycle.iter().enumerate() {
                let next = cycle[(i + 1) % cycle.len()].clone();
                if next_in_cycle.insert(kana.clone(), next).is_some() {
                    return Err(format!("{kana:?} appears in more than one modifier cycle"));
                }
            }
        }

        Ok(Keymap { cells, modifier, next_in_cycle })
    }

    pub fn cell(&self, key: char) -> Option<&Cell> {
        self.cells.get(&key)
    }

    pub fn is_parent(&self, key: char) -> bool {
        self.cells.contains_key(&key)
    }

    pub fn modifier_key(&self) -> char {
        self.modifier
    }

    /// What the ゛゜小 key turns `kana` into, if it has a cycle.
    pub fn modified(&self, kana: &str) -> Option<&str> {
        self.next_in_cycle.get(kana).map(String::as_str)
    }
}

//! The Flick-12 input engine: keys in, preedit / candidates / commits out.
//!
//! Three modes:
//!
//! - **Composing**: parent keys and arrows build a reading. With live conversion on, the
//!   preedit already shows the converter's best guess for the locked part, with the pending
//!   kana kept as plain kana so you can see what the arrows are acting on. Predictions for
//!   the reading are offered in the popup; Tab walks into them, 1–9 pick one directly.
//! - **Converting**: Space fixes the segmentation and opens candidates for one segment.
//!   No kana is pending here, so the arrows are free to navigate: ←/→ change segment,
//!   Shift+←/→ resize it, ↑/↓ (and Space) change the candidate.
//! - **Idle**: nothing composed. Keys the method has no use for are passed back to the
//!   application unhandled, so arrows still move the cursor.
//!
//! The engine never touches the platform. A shell feeds it [`Key`]s and reads back
//! [`Engine::preedit`], [`Engine::popup`] and [`Engine::take_commit`].

use crate::kana::{to_hiragana, to_katakana, Composer, Guide};
use crate::keymap::{Dir, Keymap};

/// A converted span: what was typed, and what it becomes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Segment {
    pub reading: String,
    pub surface: String,
}

impl Segment {
    pub fn new(reading: impl Into<String>, surface: impl Into<String>) -> Self {
        Segment { reading: reading.into(), surface: surface.into() }
    }
}

/// Kana→kanji conversion and prediction. [`KanaOnly`] is the no-dictionary fallback.
pub trait Converter {
    /// Best segmentation of `reading`. Segment readings must concatenate back to `reading`.
    fn convert(&self, reading: &str) -> Vec<Segment>;
    /// Alternatives for one segment's reading, best first.
    fn candidates(&self, reading: &str) -> Vec<String>;
    /// Completions of `prefix` (empty prefix: next-word suggestions after `prev`).
    fn predict(&self, prefix: &str, prev: Option<&str>, limit: usize) -> Vec<String>;
    /// Called with what the user committed, so later rankings can prefer it.
    fn learn(&mut self, _committed: &[Segment], _prev: Option<&str>) {}
}

/// Leaves the reading as hiragana. Used until a dictionary is loaded.
#[derive(Debug, Default)]
pub struct KanaOnly;

impl Converter for KanaOnly {
    fn convert(&self, reading: &str) -> Vec<Segment> {
        if reading.is_empty() {
            vec![]
        } else {
            vec![Segment::new(reading, reading)]
        }
    }
    fn candidates(&self, reading: &str) -> Vec<String> {
        vec![reading.to_string()]
    }
    fn predict(&self, _: &str, _: Option<&str>, _: usize) -> Vec<String> {
        vec![]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Key {
    /// A printable key, as the character it produces with the current Shift state.
    Char(char),
    Left,
    Up,
    Right,
    Down,
    Space,
    Enter,
    Tab,
    Backspace,
    Escape,
    /// Function key F1–F12.
    F(u8),
    /// Anything else (Home, PageUp, …).
    Other,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Mods {
    pub shift: bool,
    pub ctrl: bool,
    pub alt: bool,
}

impl Mods {
    pub const NONE: Mods = Mods { shift: false, ctrl: false, alt: false };
    pub const SHIFT: Mods = Mods { shift: true, ctrl: false, alt: false };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SegStyle {
    /// Unconverted kana or Latin.
    Plain,
    /// The kana the arrows are currently aiming.
    Pending,
    /// Live-converted text, not yet confirmed.
    Converted,
    /// The segment candidates are being chosen for.
    Focused,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreeditSegment {
    pub text: String,
    pub style: SegStyle,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Preedit {
    pub segments: Vec<PreeditSegment>,
    /// Caret position in characters from the start of the preedit.
    pub caret: usize,
}

impl Preedit {
    pub fn text(&self) -> String {
        self.segments.iter().map(|s| s.text.as_str()).collect()
    }
    pub fn is_empty(&self) -> bool {
        self.segments.is_empty()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PopupKind {
    /// Completions of what is being typed (or next-word suggestions after a commit).
    Predictions,
    /// Conversion candidates for the focused segment.
    Candidates,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Popup {
    pub kind: PopupKind,
    /// The current page of items, at most `page_size` long. Item n is picked with digit n+1.
    pub items: Vec<String>,
    /// Index into `items` of the highlighted entry, if any.
    pub selected: Option<usize>,
    pub page: usize,
    pub page_count: usize,
    /// The flick guide for the pending kana, shown above the list.
    pub guide: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Settings {
    /// Show the best conversion while typing, instead of waiting for Space.
    pub live_conversion: bool,
    /// Live conversion only starts once this many kana are typed.
    pub live_min_kana: usize,
    pub page_size: usize,
    pub max_predictions: usize,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { live_conversion: true, live_min_kana: 2, page_size: 9, max_predictions: 9 }
    }
}

#[derive(Debug, Clone)]
struct ConvSeg {
    reading: String,
    cands: Vec<String>,
    sel: usize,
}

impl ConvSeg {
    fn surface(&self) -> &str {
        &self.cands[self.sel]
    }
}

#[derive(Debug, Clone)]
enum Mode {
    Idle,
    Composing { form: Form },
    Converting { segs: Vec<ConvSeg>, focus: usize },
    /// Walking the prediction list with Tab. `from_idle` means these are next-word
    /// suggestions with no composition behind them.
    Selecting { items: Vec<String>, sel: usize, from_idle: bool },
}

/// What F6/F7 forced the composing preview into.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Form {
    Auto,
    Hiragana,
    Katakana,
}

pub struct Engine<C: Converter> {
    pub keymap: Keymap,
    pub settings: Settings,
    pub converter: C,
    composer: Composer,
    mode: Mode,
    commit: String,
    /// The last thing committed, for next-word suggestions and bigram learning.
    last_commit: Option<String>,
    /// Next-word suggestions shown after a commit, until the next key.
    idle_suggestions: Vec<String>,
}

impl Engine<KanaOnly> {
    pub fn kana_only() -> Self {
        Engine::new(Keymap::builtin(), KanaOnly)
    }
}

impl<C: Converter> Engine<C> {
    pub fn new(keymap: Keymap, converter: C) -> Self {
        Engine {
            keymap,
            settings: Settings::default(),
            converter,
            composer: Composer::new(),
            mode: Mode::Idle,
            commit: String::new(),
            last_commit: None,
            idle_suggestions: vec![],
        }
    }

    /// True while the engine owns the keyboard (something is composed or being chosen).
    pub fn is_active(&self) -> bool {
        !matches!(self.mode, Mode::Idle)
    }

    /// Text to insert into the application. Empty if none.
    pub fn take_commit(&mut self) -> String {
        std::mem::take(&mut self.commit)
    }

    /// Forget everything: focus left the field, or the method was switched off.
    pub fn reset(&mut self) {
        self.composer.clear();
        self.mode = Mode::Idle;
        self.idle_suggestions.clear();
        self.last_commit = None;
    }

    /// Commit whatever is showing, e.g. when focus is about to change.
    pub fn flush(&mut self) {
        match &self.mode {
            Mode::Idle => {}
            Mode::Selecting { from_idle: true, .. } => self.mode = Mode::Idle,
            _ => self.commit_shown(),
        }
        self.idle_suggestions.clear();
    }

    /// Whether [`Engine::key`] would consume this key, without changing anything.
    ///
    /// Hosts that must decide before delivering the key (TSF's `OnTestKeyDown`) ask this.
    /// While something is composed, every non-shortcut key belongs to the engine; a few
    /// of them commit and then *also* want the application to see them (an unmapped
    /// key such as `0` while converting), and [`Engine::key`] reports those as unhandled
    /// after committing.
    pub fn would_consume(&self, key: Key, mods: Mods) -> bool {
        if mods.ctrl || mods.alt {
            return false;
        }
        match &self.mode {
            Mode::Idle => match key {
                Key::Tab => !mods.shift && !self.idle_suggestions.is_empty(),
                Key::Char(c) => self.keymap.is_parent(c) || c.is_ascii_alphabetic(),
                _ => false,
            },
            Mode::Composing { .. } => !matches!(key, Key::Other | Key::F(1..=5 | 8..=12) | Key::Char('\0'..=' ')),
            Mode::Converting { .. } | Mode::Selecting { .. } => true,
        }
    }

    /// Handle one key press. Returns true if the engine consumed it; false means the shell
    /// must pass the key to the application (after inserting any [`Engine::take_commit`]).
    pub fn key(&mut self, key: Key, mods: Mods) -> bool {
        let suggestions = std::mem::take(&mut self.idle_suggestions);

        if mods.ctrl || mods.alt {
            // Shortcuts belong to the application. Commit first so they act on real text.
            self.flush();
            return false;
        }

        match self.mode.clone() {
            Mode::Idle => self.key_idle(key, mods, suggestions),
            Mode::Composing { .. } => self.key_composing(key, mods),
            Mode::Converting { .. } => self.key_converting(key, mods),
            Mode::Selecting { .. } => self.key_selecting(key, mods),
        }
    }

    // ---- idle ------------------------------------------------------------------------

    fn key_idle(&mut self, key: Key, mods: Mods, suggestions: Vec<String>) -> bool {
        match key {
            Key::Tab if !mods.shift && !suggestions.is_empty() => {
                self.mode = Mode::Selecting { items: suggestions, sel: 0, from_idle: true };
                true
            }
            Key::Char(c) if self.keymap.is_parent(c) => {
                self.composer.press_parent(&self.keymap, c);
                self.mode = Mode::Composing { form: Form::Auto };
                true
            }
            Key::Char(c) if c.is_ascii_alphabetic() => {
                self.composer.push_latin(c);
                self.mode = Mode::Composing { form: Form::Auto };
                true
            }
            _ => false,
        }
    }

    // ---- composing -------------------------------------------------------------------

    fn key_composing(&mut self, key: Key, mods: Mods) -> bool {
        let km = &self.keymap;
        match key {
            Key::Char(c) if km.is_parent(c) => {
                self.composer.press_parent(km, c);
                self.set_form(Form::Auto);
            }
            Key::Char(c) if c == km.modifier_key() => {
                self.composer.modify(km);
                self.set_form(Form::Auto);
            }
            Key::Char(c) if c.is_ascii_digit() && c != '0' => {
                let n = (c as u8 - b'1') as usize;
                let preds = self.predictions();
                match preds.get(n) {
                    Some(p) => {
                        let p = p.clone();
                        self.commit_prediction(&p, true);
                    }
                    None => {
                        self.composer.push_latin(c);
                        self.set_form(Form::Auto);
                    }
                }
            }
            Key::Char(c) if c.is_ascii_graphic() => {
                self.composer.push_latin(c);
                self.set_form(Form::Auto);
            }
            Key::Left | Key::Up | Key::Right | Key::Down => {
                let dir = match key {
                    Key::Left => Dir::Left,
                    Key::Up => Dir::Up,
                    Key::Right => Dir::Right,
                    _ => Dir::Down,
                };
                // With nothing pending the arrow is swallowed rather than moving the
                // caret out of an open composition.
                if self.composer.flick(&self.keymap, dir) {
                    self.set_form(Form::Auto);
                }
            }
            Key::Space => {
                if mods.shift {
                    self.composer.push_latin(' ');
                } else {
                    self.start_conversion();
                }
            }
            Key::Tab => {
                let items = self.predictions();
                if !items.is_empty() {
                    let sel = if mods.shift { items.len() - 1 } else { 0 };
                    self.mode = Mode::Selecting { items, sel, from_idle: false };
                }
            }
            Key::Enter => self.commit_shown(),
            Key::Backspace => {
                self.composer.backspace();
                self.set_form(Form::Auto);
                if self.composer.is_empty() {
                    self.mode = Mode::Idle;
                }
            }
            Key::Escape => {
                if self.form() != Form::Auto {
                    self.set_form(Form::Auto);
                } else {
                    self.composer.clear();
                    self.mode = Mode::Idle;
                }
            }
            Key::F(6) => self.set_form(Form::Hiragana),
            Key::F(7) => self.set_form(Form::Katakana),
            _ => {
                // Unknown keys: commit and let the application have them.
                self.commit_shown();
                return false;
            }
        }
        true
    }

    fn form(&self) -> Form {
        match self.mode {
            Mode::Composing { form } => form,
            _ => Form::Auto,
        }
    }

    fn set_form(&mut self, form: Form) {
        if let Mode::Composing { form: f } = &mut self.mode {
            *f = form;
        }
    }

    /// Whether live conversion applies to the composition right now.
    fn live(&self) -> bool {
        self.settings.live_conversion && self.composer.kana_count() >= self.settings.live_min_kana
    }

    /// The composing preview: converted locked part, then the pending kana as-is.
    fn composing_segments(&self) -> Vec<PreeditSegment> {
        let pending = self.composer.pending_text();
        let locked = self.composer.locked_reading();
        let mut out = vec![];
        match self.form() {
            Form::Hiragana => out.push(PreeditSegment { text: to_hiragana(&self.composer.reading()), style: SegStyle::Plain }),
            Form::Katakana => out.push(PreeditSegment { text: to_katakana(&self.composer.reading()), style: SegStyle::Plain }),
            Form::Auto => {
                if !locked.is_empty() {
                    if self.live() {
                        for s in self.converter.convert(&locked) {
                            let style = if s.surface == s.reading { SegStyle::Plain } else { SegStyle::Converted };
                            out.push(PreeditSegment { text: s.surface, style });
                        }
                    } else {
                        out.push(PreeditSegment { text: locked, style: SegStyle::Plain });
                    }
                }
                if let Some(p) = pending {
                    out.push(PreeditSegment { text: p, style: SegStyle::Pending });
                }
            }
        }
        out
    }

    /// What Enter would commit while composing.
    fn composing_commit(&self) -> Vec<Segment> {
        let reading = self.composer.reading();
        match self.form() {
            Form::Hiragana => vec![Segment::new(reading.clone(), to_hiragana(&reading))],
            Form::Katakana => vec![Segment::new(reading.clone(), to_katakana(&reading))],
            Form::Auto if self.live() => self.converter.convert(&reading),
            Form::Auto => vec![Segment::new(reading.clone(), reading)],
        }
    }

    fn predictions(&self) -> Vec<String> {
        let reading = self.composer.reading();
        if reading.is_empty() {
            return vec![];
        }
        let mut items = self.converter.predict(&reading, self.last_commit.as_deref(), self.settings.max_predictions);
        items.retain(|s| s != &reading);
        items.truncate(self.settings.max_predictions);
        items
    }

    // ---- converting ------------------------------------------------------------------

    fn conv_seg(&self, reading: String, best: Option<String>) -> ConvSeg {
        let mut cands: Vec<String> = vec![];
        let mut push = |s: String| {
            if !s.is_empty() && !cands.contains(&s) {
                cands.push(s);
            }
        };
        if let Some(b) = best {
            push(b);
        }
        for c in self.converter.candidates(&reading) {
            push(c);
        }
        push(to_hiragana(&reading));
        push(to_katakana(&reading));
        ConvSeg { reading, cands, sel: 0 }
    }

    fn convert_to_segs(&self, reading: &str) -> Vec<ConvSeg> {
        self.converter.convert(reading).into_iter().map(|s| self.conv_seg(s.reading, Some(s.surface))).collect()
    }

    fn start_conversion(&mut self) {
        self.composer.lock();
        let reading = self.composer.reading();
        let segs = match self.form() {
            Form::Hiragana | Form::Katakana => {
                let best = if self.form() == Form::Katakana { to_katakana(&reading) } else { to_hiragana(&reading) };
                vec![self.conv_seg(reading, Some(best))]
            }
            Form::Auto => self.convert_to_segs(&reading),
        };
        if segs.is_empty() {
            return;
        }
        // Space on an already-shown live conversion should offer alternatives straight
        // away, so the first press opens the list without changing anything.
        self.mode = Mode::Converting { segs, focus: 0 };
    }

    fn key_converting(&mut self, key: Key, mods: Mods) -> bool {
        let Mode::Converting { mut segs, mut focus } = self.mode.clone() else { unreachable!() };
        let page = self.settings.page_size;
        match key {
            Key::Space | Key::Down | Key::Tab if !(key == Key::Tab && mods.shift) => {
                let s = &mut segs[focus];
                s.sel = (s.sel + 1) % s.cands.len();
            }
            Key::Up | Key::Tab => {
                let s = &mut segs[focus];
                s.sel = (s.sel + s.cands.len() - 1) % s.cands.len();
            }
            Key::Left | Key::Right if mods.shift => {
                self.resize(&mut segs, focus, key == Key::Right);
            }
            Key::Left => focus = focus.saturating_sub(1),
            Key::Right => focus = (focus + 1).min(segs.len() - 1),
            Key::Char(c) if c.is_ascii_digit() && c != '0' => {
                let n = (c as u8 - b'1') as usize;
                let s = &mut segs[focus];
                let start = (s.sel / page) * page;
                if start + n < s.cands.len() {
                    s.sel = start + n;
                    // Picking by number confirms that segment and moves on, or commits.
                    if focus + 1 < segs.len() {
                        focus += 1;
                    } else {
                        self.mode = Mode::Converting { segs, focus };
                        self.commit_shown();
                        return true;
                    }
                }
            }
            Key::Enter => {
                self.mode = Mode::Converting { segs, focus };
                self.commit_shown();
                return true;
            }
            Key::Escape | Key::Backspace => {
                // Back to editing the kana.
                self.mode = Mode::Composing { form: Form::Auto };
                return true;
            }
            Key::Char(c) if self.keymap.is_parent(c) || c.is_ascii_graphic() => {
                // Typing on commits the conversion and starts the next word.
                self.mode = Mode::Converting { segs, focus };
                self.commit_shown();
                self.idle_suggestions.clear();
                return self.key_idle(key, mods, vec![]);
            }
            _ => {
                self.mode = Mode::Converting { segs, focus };
                self.commit_shown();
                return false;
            }
        }
        self.mode = Mode::Converting { segs, focus };
        true
    }

    /// Grow (or shrink) segment `i` by one character, re-converting everything after it.
    fn resize(&self, segs: &mut Vec<ConvSeg>, i: usize, grow: bool) {
        let cur: Vec<char> = segs[i].reading.chars().collect();
        let rest: String = segs[i + 1..].iter().map(|s| s.reading.as_str()).collect();
        let (head, tail) = if grow {
            let mut rc = rest.chars();
            let Some(first) = rc.next() else { return };
            let mut h: String = cur.iter().collect();
            h.push(first);
            (h, rc.collect::<String>())
        } else {
            if cur.len() <= 1 {
                return;
            }
            let h: String = cur[..cur.len() - 1].iter().collect();
            let t = format!("{}{}", cur[cur.len() - 1], rest);
            (h, t)
        };
        segs.truncate(i);
        let best = self.converter.candidates(&head).into_iter().next();
        segs.push(self.conv_seg(head, best));
        if !tail.is_empty() {
            segs.extend(self.convert_to_segs(&tail));
        }
    }

    // ---- selecting predictions -------------------------------------------------------

    fn key_selecting(&mut self, key: Key, mods: Mods) -> bool {
        let Mode::Selecting { items, mut sel, from_idle } = self.mode.clone() else { unreachable!() };
        let back = if from_idle { Mode::Idle } else { Mode::Composing { form: Form::Auto } };
        match key {
            Key::Tab | Key::Down if !mods.shift || key == Key::Down => sel = (sel + 1) % items.len(),
            Key::Tab | Key::Up => sel = (sel + items.len() - 1) % items.len(),
            Key::Enter | Key::Space => {
                let p = items[sel].clone();
                self.commit_prediction(&p, !from_idle);
                return true;
            }
            Key::Char(c) if c.is_ascii_digit() && c != '0' && ((c as u8 - b'1') as usize) < items.len() => {
                let p = items[(c as u8 - b'1') as usize].clone();
                self.commit_prediction(&p, !from_idle);
                return true;
            }
            Key::Escape => {
                self.mode = back;
                return true;
            }
            _ => {
                // Anything else: leave the list and handle the key as if it never opened.
                self.mode = back;
                return self.key(key, mods);
            }
        }
        self.mode = Mode::Selecting { items, sel, from_idle };
        true
    }

    // ---- committing ------------------------------------------------------------------

    fn commit_shown(&mut self) {
        let segs: Vec<Segment> = match &self.mode {
            Mode::Composing { .. } => {
                self.composer.lock();
                self.composing_commit()
            }
            Mode::Converting { segs, .. } => segs.iter().map(|s| Segment::new(s.reading.clone(), s.surface())).collect(),
            Mode::Selecting { items, sel, .. } => {
                let p = items[*sel].clone();
                let from_idle = matches!(self.mode, Mode::Selecting { from_idle: true, .. });
                self.commit_prediction(&p, !from_idle);
                return;
            }
            Mode::Idle => return,
        };
        self.finish(segs);
    }

    fn commit_prediction(&mut self, text: &str, replaces_composition: bool) {
        let reading = if replaces_composition { self.composer.reading() } else { String::new() };
        self.finish(vec![Segment::new(reading, text)]);
    }

    fn finish(&mut self, segs: Vec<Segment>) {
        let text: String = segs.iter().map(|s| s.surface.as_str()).collect();
        if !text.is_empty() {
            self.converter.learn(&segs, self.last_commit.as_deref());
            self.commit.push_str(&text);
            self.last_commit = segs.last().map(|s| s.surface.clone());
            self.idle_suggestions =
                self.converter.predict("", self.last_commit.as_deref(), self.settings.max_predictions);
        }
        self.composer.clear();
        self.mode = Mode::Idle;
    }

    // ---- output ----------------------------------------------------------------------

    pub fn preedit(&self) -> Preedit {
        let segments = match &self.mode {
            Mode::Idle | Mode::Selecting { from_idle: true, .. } => vec![],
            Mode::Composing { .. } => self.composing_segments(),
            Mode::Converting { segs, focus } => segs
                .iter()
                .enumerate()
                .map(|(i, s)| PreeditSegment {
                    text: s.surface().to_string(),
                    style: if i == *focus { SegStyle::Focused } else { SegStyle::Converted },
                })
                .collect(),
            Mode::Selecting { items, sel, .. } => {
                vec![PreeditSegment { text: items[*sel].clone(), style: SegStyle::Focused }]
            }
        };
        let caret = segments.iter().map(|s| s.text.chars().count()).sum();
        Preedit { segments, caret }
    }

    pub fn guide(&self) -> Option<Guide> {
        match self.mode {
            Mode::Composing { .. } => self.composer.guide(&self.keymap),
            _ => None,
        }
    }

    fn page_of(&self, items: &[String], sel: Option<usize>, kind: PopupKind, guide: Option<String>) -> Popup {
        let ps = self.settings.page_size.max(1);
        let page = sel.unwrap_or(0) / ps;
        let start = page * ps;
        Popup {
            kind,
            items: items[start.min(items.len())..(start + ps).min(items.len())].to_vec(),
            selected: sel.map(|s| s - start),
            page,
            page_count: items.len().div_ceil(ps).max(1),
            guide,
        }
    }

    /// What the suggestion popup should show, or None to hide it.
    pub fn popup(&self) -> Option<Popup> {
        match &self.mode {
            Mode::Idle => {
                if self.idle_suggestions.is_empty() {
                    None
                } else {
                    Some(self.page_of(&self.idle_suggestions, None, PopupKind::Predictions, None))
                }
            }
            Mode::Composing { .. } => {
                let guide = self.guide().map(|g| g.text());
                let preds = self.predictions();
                if preds.is_empty() && guide.is_none() {
                    None
                } else {
                    Some(self.page_of(&preds, None, PopupKind::Predictions, guide))
                }
            }
            Mode::Converting { segs, focus } => {
                let s = &segs[*focus];
                Some(self.page_of(&s.cands, Some(s.sel), PopupKind::Candidates, None))
            }
            Mode::Selecting { items, sel, .. } => Some(self.page_of(items, Some(*sel), PopupKind::Predictions, None)),
        }
    }
}

use ja_core::engine::{Converter, Engine, Key, Mods, PopupKind, SegStyle, Segment};
use ja_core::Keymap;

// ---- helpers --------------------------------------------------------------------------

/// Type a script: letters/punctuation are keys, `<^>v` are arrows, `_` is Space,
/// `\n` is Enter, `\t` is Tab, `~` is Backspace, `!` is Escape.
fn type_keys<C: Converter>(e: &mut Engine<C>, script: &str) -> Vec<bool> {
    script
        .chars()
        .map(|c| {
            let key = match c {
                '<' => Key::Left,
                '^' => Key::Up,
                '>' => Key::Right,
                'v' => Key::Down,
                '_' => Key::Space,
                '\n' => Key::Enter,
                '\t' => Key::Tab,
                '~' => Key::Backspace,
                '!' => Key::Escape,
                c => Key::Char(c),
            };
            e.key(key, Mods::NONE)
        })
        .collect()
}

fn kana(script: &str) -> String {
    let mut e = Engine::kana_only();
    e.settings.live_conversion = false;
    type_keys(&mut e, script);
    e.preedit().text()
}

/// Greedy longest-match over a tiny word table — enough to drive conversion mode.
struct Table {
    words: Vec<(&'static str, &'static [&'static str])>,
    learned: Vec<String>,
}

impl Table {
    fn new() -> Self {
        Table {
            words: vec![
                ("わたし", &["私", "渡し"]),
                ("がくせい", &["学生"]),
                ("です", &["です"]),
                ("は", &["は", "葉", "歯"]),
                ("はし", &["箸", "橋", "端"]),
                ("わたしは", &["私は"]),
            ],
            learned: vec![],
        }
    }
    fn lookup(&self, r: &str) -> Option<&'static [&'static str]> {
        self.words.iter().find(|(k, _)| *k == r).map(|(_, v)| *v)
    }
}

impl Converter for Table {
    fn convert(&self, reading: &str) -> Vec<Segment> {
        let chars: Vec<char> = reading.chars().collect();
        let mut out = vec![];
        let mut i = 0;
        while i < chars.len() {
            let mut matched = None;
            // Skip the 4-char "わたしは" entry so segmentation is word by word.
            for j in (i + 1..=chars.len().min(i + 4)).rev() {
                let r: String = chars[i..j].iter().collect();
                if r != "わたしは" {
                    if let Some(c) = self.lookup(&r) {
                        matched = Some((j, Segment::new(r, c[0])));
                        break;
                    }
                }
            }
            let (j, seg) = matched.unwrap_or_else(|| (i + 1, Segment::new(chars[i].to_string(), chars[i].to_string())));
            out.push(seg);
            i = j;
        }
        out
    }
    fn candidates(&self, reading: &str) -> Vec<String> {
        self.lookup(reading).map(|c| c.iter().map(|s| s.to_string()).collect()).unwrap_or_default()
    }
    fn predict(&self, prefix: &str, prev: Option<&str>, limit: usize) -> Vec<String> {
        if prefix.is_empty() {
            return if prev == Some("私") { vec!["は".into(), "の".into()] } else { vec![] };
        }
        self.words
            .iter()
            .filter(|(k, _)| k.starts_with(prefix))
            .map(|(_, v)| v[0].to_string())
            .take(limit)
            .collect()
    }
    fn learn(&mut self, committed: &[Segment], _prev: Option<&str>) {
        self.learned.extend(committed.iter().map(|s| s.surface.clone()));
    }
}

fn table_engine() -> Engine<Table> {
    Engine::new(Keymap::builtin(), Table::new())
}

// ---- kana input -----------------------------------------------------------------------

#[test]
fn parent_alone_is_a_column() {
    assert_eq!(kana("h"), "は");
    assert_eq!(kana("hh"), "はは");
    assert_eq!(kana("aksth"), "あかさたは");
}

#[test]
fn arrows_follow_12_key_flicks() {
    assert_eq!(kana("h<"), "ひ");
    assert_eq!(kana("h^"), "ふ");
    assert_eq!(kana("h>"), "へ");
    assert_eq!(kana("hv"), "ほ");
}

#[test]
fn arrows_re_aim_the_pending_kana() {
    assert_eq!(kana("hv^"), "ふ");
    assert_eq!(kana("hvhv"), "ほほ");
}

#[test]
fn arrows_only_reach_the_pending_kana() {
    // After `k` locks ほ in, the arrow re-aims か, not ほ.
    assert_eq!(kana("hvk<"), "ほき");
}

#[test]
fn modifier_cycles_like_the_12_key_dakuten_key() {
    assert_eq!(kana("t^'"), "っ");
    assert_eq!(kana("t^''"), "づ");
    assert_eq!(kana("t^'''"), "つ");
    assert_eq!(kana("h'"), "ば");
    assert_eq!(kana("h''"), "ぱ");
    assert_eq!(kana("y^'"), "ゅ");
    // Re-flicking drops the modifier.
    assert_eq!(kana("h'v"), "ほ");
}

#[test]
fn modifier_reaches_a_locked_kana_too() {
    // き is locked by nothing yet; after `y v` it is the previous unit, untouched.
    assert_eq!(kana("k<yv'"), "きょ");
}

#[test]
fn voiced_and_small_parents() {
    assert_eq!(kana("g>"), "げ");
    assert_eq!(kana("zd^bp<"), "ざづばぴ");
    assert_eq!(kana("x^"), "ぅ");
}

#[test]
fn wa_row_and_punctuation() {
    assert_eq!(kana("w^"), "ん");
    assert_eq!(kana("w<"), "を");
    assert_eq!(kana("w>"), "ー");
    assert_eq!(kana(","), "、");
    assert_eq!(kana(",<"), "。");
    assert_eq!(kana(".") , "。");
    assert_eq!(kana("-"), "ー");
}

#[test]
fn sentence() {
    // わたしはがくせいです
    assert_eq!(kana("wts<hgk^s>a<t>'s^"), "わたしはがくせいです");
}

#[test]
fn non_parent_letters_are_latin() {
    assert_eq!(kana("ce"), "ce");
    assert_eq!(kana("kc"), "かc");
}

#[test]
fn backspace_and_escape() {
    assert_eq!(kana("hk~"), "は");
    let mut e = Engine::kana_only();
    type_keys(&mut e, "hk!");
    assert!(!e.is_active());
    assert_eq!(e.preedit().text(), "");
}

// ---- passthrough ----------------------------------------------------------------------

#[test]
fn idle_keys_pass_through() {
    let mut e = Engine::kana_only();
    assert_eq!(type_keys(&mut e, "<^>v_\n\t~!"), vec![false; 9]);
    assert!(!e.key(Key::Char('3'), Mods::NONE));
    assert!(!e.key(Key::Char('\''), Mods::NONE));
}

#[test]
fn ctrl_commits_and_passes_through() {
    let mut e = Engine::kana_only();
    e.settings.live_conversion = false;
    type_keys(&mut e, "hv");
    assert!(!e.key(Key::Char('s'), Mods { ctrl: true, ..Mods::NONE }));
    assert_eq!(e.take_commit(), "ほ");
    assert!(!e.is_active());
}

#[test]
fn composing_swallows_arrows_when_nothing_is_pending() {
    let mut e = Engine::kana_only();
    type_keys(&mut e, "c");
    assert!(e.key(Key::Left, Mods::NONE));
    assert_eq!(e.preedit().text(), "c");
}

// ---- preedit --------------------------------------------------------------------------

#[test]
fn pending_kana_is_marked() {
    let mut e = Engine::kana_only();
    type_keys(&mut e, "hk");
    let p = e.preedit();
    assert_eq!(p.segments.last().unwrap().style, SegStyle::Pending);
    assert_eq!(p.segments.last().unwrap().text, "か");
    assert_eq!(p.caret, 2);
}

#[test]
fn guide_shows_the_pending_cell() {
    let mut e = Engine::kana_only();
    type_keys(&mut e, "h<");
    let g = e.popup().unwrap().guide.unwrap();
    assert_eq!(g, "は  [← ひ]  ↑ ふ  → へ  ↓ ほ");
}

#[test]
fn f7_katakana() {
    let mut e = Engine::kana_only();
    type_keys(&mut e, "kvn<");
    e.key(Key::F(7), Mods::NONE);
    assert_eq!(e.preedit().text(), "コニ");
    e.key(Key::Enter, Mods::NONE);
    assert_eq!(e.take_commit(), "コニ");
}

// ---- live conversion ------------------------------------------------------------------

#[test]
fn live_conversion_converts_the_locked_part() {
    let mut e = table_engine();
    type_keys(&mut e, "wts<h");
    // わたし is locked and converted; は is pending and stays kana.
    let p = e.preedit();
    assert_eq!(p.text(), "私は");
    assert_eq!(p.segments[0].style, SegStyle::Converted);
    assert_eq!(p.segments.last().unwrap().style, SegStyle::Pending);
}

#[test]
fn live_conversion_waits_for_min_kana() {
    let mut e = table_engine();
    e.settings.live_min_kana = 5;
    type_keys(&mut e, "wts<h");
    assert_eq!(e.preedit().text(), "わたしは");
}

#[test]
fn enter_commits_live_conversion_and_learns() {
    let mut e = table_engine();
    type_keys(&mut e, "wts<hgk^s>a<t>'s^\n");
    assert_eq!(e.take_commit(), "私は学生です");
    assert!(!e.is_active());
    assert_eq!(e.converter.learned, vec!["私", "は", "学生", "です"]);
}

#[test]
fn live_off_commits_kana() {
    let mut e = table_engine();
    e.settings.live_conversion = false;
    type_keys(&mut e, "wts<\n");
    assert_eq!(e.take_commit(), "わたし");
}

// ---- conversion mode ------------------------------------------------------------------

#[test]
fn space_opens_candidates_and_cycles() {
    let mut e = table_engine();
    type_keys(&mut e, "hs<_");
    let pop = e.popup().unwrap();
    assert_eq!(pop.kind, PopupKind::Candidates);
    assert_eq!(pop.items[..3], ["箸", "橋", "端"]);
    assert_eq!(pop.selected, Some(0));
    type_keys(&mut e, "_");
    assert_eq!(e.preedit().text(), "橋");
    type_keys(&mut e, "^");
    assert_eq!(e.preedit().text(), "箸");
}

#[test]
fn arrows_navigate_in_conversion_mode() {
    let mut e = table_engine();
    type_keys(&mut e, "wts<hgk^s>a<_");
    assert_eq!(e.preedit().segments.len(), 3); // 私 / は / 学生
    assert_eq!(e.preedit().segments[0].style, SegStyle::Focused);
    type_keys(&mut e, ">");
    assert_eq!(e.preedit().segments[1].style, SegStyle::Focused);
    type_keys(&mut e, "v");
    assert_eq!(e.preedit().text(), "私葉学生");
    type_keys(&mut e, "\n");
    assert_eq!(e.take_commit(), "私葉学生");
}

#[test]
fn shift_arrows_resize_segments() {
    let mut e = table_engine();
    type_keys(&mut e, "wts<h_");
    assert_eq!(e.preedit().segments.len(), 2);
    e.key(Key::Right, Mods::SHIFT);
    // わたしは as one segment.
    assert_eq!(e.preedit().segments.len(), 1);
    assert_eq!(e.preedit().text(), "私は");
    e.key(Key::Left, Mods::SHIFT);
    e.key(Key::Left, Mods::SHIFT);
    // わた / しは
    let segs: Vec<String> = e.preedit().segments.iter().map(|s| s.text.clone()).collect();
    assert_eq!(segs.len(), 3, "{segs:?}");
}

#[test]
fn digit_picks_candidate() {
    let mut e = table_engine();
    type_keys(&mut e, "hs<_3");
    assert_eq!(e.take_commit(), "端");
}

#[test]
fn escape_returns_to_kana() {
    let mut e = table_engine();
    type_keys(&mut e, "hs<_!");
    assert!(e.is_active());
    e.settings.live_conversion = false;
    assert_eq!(e.preedit().text(), "はし");
}

#[test]
fn typing_on_commits_conversion() {
    let mut e = table_engine();
    type_keys(&mut e, "hs<_k");
    assert_eq!(e.take_commit(), "箸");
    assert_eq!(e.preedit().text(), "か");
}

// ---- predictions ----------------------------------------------------------------------

#[test]
fn predictions_while_typing_and_tab_selection() {
    let mut e = table_engine();
    type_keys(&mut e, "h");
    let pop = e.popup().unwrap();
    assert_eq!(pop.kind, PopupKind::Predictions);
    assert!(pop.items.contains(&"箸".to_string()));
    type_keys(&mut e, "\t");
    assert_eq!(e.popup().unwrap().selected, Some(0));
    type_keys(&mut e, "\n");
    let committed = e.take_commit();
    assert!(!committed.is_empty());
    assert!(!e.is_active());
}

#[test]
fn digit_picks_prediction_while_composing() {
    let mut e = table_engine();
    type_keys(&mut e, "wt");
    // Predictions for わた: 私, 私は → "1" commits 私.
    type_keys(&mut e, "1");
    assert_eq!(e.take_commit(), "私");
}

#[test]
fn next_word_suggestions_after_commit() {
    let mut e = table_engine();
    type_keys(&mut e, "wts<\n");
    assert_eq!(e.take_commit(), "私");
    let pop = e.popup().unwrap();
    assert_eq!(pop.items, vec!["は", "の"]);
    type_keys(&mut e, "\t\n");
    assert_eq!(e.take_commit(), "は");
}

#[test]
fn next_word_suggestions_vanish_on_other_keys() {
    let mut e = table_engine();
    type_keys(&mut e, "wts<\n");
    e.take_commit();
    assert!(!e.key(Key::Left, Mods::NONE));
    assert!(e.popup().is_none());
    // Tab now belongs to the application again.
    assert!(!e.key(Key::Tab, Mods::NONE));
}

// ---- would_consume --------------------------------------------------------------------

/// `would_consume` must predict `key`'s answer, except for the documented
/// commit-then-pass keys, which `would_consume` claims (the host then forwards them).
#[test]
fn would_consume_agrees_with_key() {
    let keys = [
        Key::Char('h'), Key::Char('k'), Key::Char('\''), Key::Char('c'), Key::Char('1'), Key::Char('0'),
        Key::Char(','), Key::Left, Key::Up, Key::Right, Key::Down, Key::Space, Key::Enter, Key::Tab,
        Key::Backspace, Key::Escape, Key::F(6), Key::F(7), Key::F(2), Key::Other,
    ];
    let mods = [Mods::NONE, Mods::SHIFT];
    // Deterministic pseudo-random walks over the key set.
    let mut seed: u64 = 0x5eed;
    let mut next = |n: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed % n as u64) as usize
    };
    let mut disagreements = vec![];
    for _walk in 0..300 {
        let mut a = table_engine();
        let mut b = table_engine();
        let mut history = vec![];
        for _step in 0..25 {
            let (k, m) = (keys[next(keys.len())], mods[next(2)]);
            history.push((k, m));
            let predicted = a.would_consume(k, m);
            let actual = b.key(k, m);
            a.key(k, m);
            if predicted != actual && !(predicted && !actual && b.take_commit().len() > 0) {
                disagreements.push(history.clone());
            }
            b.take_commit();
            a.take_commit();
        }
    }
    assert!(disagreements.is_empty(), "first: {:?}", disagreements.first());
}

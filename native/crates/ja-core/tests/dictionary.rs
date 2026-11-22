//! Conversion and prediction against the real bundled Mozc OSS dictionary.

use std::sync::OnceLock;
use std::time::Instant;

use ja_core::engine::{Converter, Engine, Key, Mods};
use ja_core::{DictConverter, Dictionary, Keymap, UserStore};

const DICT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../methods/flick12-ja-pc/data/mozc-oss.ntjd");

fn bytes() -> &'static [u8] {
    static B: OnceLock<Vec<u8>> = OnceLock::new();
    B.get_or_init(|| std::fs::read(DICT).expect("bundled dictionary present"))
}

fn conv() -> DictConverter {
    DictConverter::new(Dictionary::from_bytes(bytes().to_vec()).unwrap(), UserStore::new())
}

fn text(c: &DictConverter, r: &str) -> String {
    c.convert(r).iter().map(|s| s.surface.as_str()).collect()
}

#[test]
fn golden_conversions() {
    let c = conv();
    for (reading, want) in [
        ("わたしはがくせいです", "私は学生です"),
        ("きょうはいいてんきですね", "今日はいい天気ですね"),
        ("にほんごをべんきょうしています", "日本語を勉強しています"),
        ("とうきょうにいきたい", "東京に行きたい"),
    ] {
        assert_eq!(text(&c, reading), want, "{reading}");
    }
}

#[test]
fn segments_are_bunsetsu() {
    let c = conv();
    let segs: Vec<String> = c.convert("わたしはがくせいです").into_iter().map(|s| s.surface).collect();
    assert_eq!(segs, ["私は", "学生です"]);
}

#[test]
fn candidates_include_homophones() {
    let c = conv();
    let cands = c.candidates("はし");
    for w in ["箸", "橋", "端"] {
        assert!(cands.iter().take(9).any(|s| s == w), "{w} missing from {cands:?}");
    }
}

#[test]
fn predictions_complete_the_prefix() {
    let c = conv();
    let p = c.predict("ありがと", None, 9);
    assert!(p.iter().any(|s| s.starts_with("ありがとう") || s.starts_with("有難う")), "{p:?}");
}

#[test]
fn learning_changes_the_first_choice() {
    let mut c = conv();
    let before = text(&c, "はし");
    let other = c.candidates("はし").into_iter().find(|s| *s != before).unwrap();
    c.learn(&[ja_core::Segment::new("はし", other.clone())], None);
    assert_eq!(text(&c, "はし"), other);
}

#[test]
fn typing_through_the_engine() {
    let mut e = Engine::new(Keymap::builtin(), conv());
    // わたしはがくせいです, then Enter.
    for k in "wts<hgk^s>a<t>'s^".chars() {
        let key = match k {
            '<' => Key::Left,
            '^' => Key::Up,
            '>' => Key::Right,
            'v' => Key::Down,
            c => Key::Char(c),
        };
        e.key(key, Mods::NONE);
    }
    e.key(Key::Enter, Mods::NONE);
    assert_eq!(e.take_commit(), "私は学生です");
}

#[test]
fn fast_enough_per_keystroke() {
    let c = conv();
    let reading = "きのうはともだちといっしょにえいがをみにいきました";
    let t = Instant::now();
    for _ in 0..10 {
        c.convert(reading);
        c.predict("き", None, 9);
    }
    let per = t.elapsed() / 10;
    println!("convert+predict: {per:?}");
    // Generous for debug builds; release is far below.
    assert!(per.as_millis() < 250, "{per:?}");
}

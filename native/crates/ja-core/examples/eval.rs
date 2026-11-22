//! cargo run --release --example eval -- <mozc evaluation.tsv>
//! Exact-match rate of whole-sentence conversion against Mozc's evaluation set.
use ja_core::engine::Converter;
use ja_core::{DictConverter, Dictionary, UserStore};

fn main() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../methods/flick12-ja-pc/data/mozc-oss.ntjd");
    let c = DictConverter::new(Dictionary::from_bytes(std::fs::read(path).unwrap()).unwrap(), UserStore::new());
    let tsv = std::fs::read_to_string(std::env::args().nth(1).expect("path to evaluation.tsv")).unwrap();
    let (mut n, mut ok) = (0, 0);
    let mut seen = std::collections::HashSet::new();
    for line in tsv.lines().filter(|l| !l.starts_with('#')) {
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() < 3 || !seen.insert((f[1], f[2])) {
            continue;
        }
        let got: String = c.convert(f[1]).into_iter().map(|s| s.surface).collect();
        n += 1;
        if got == f[2] {
            ok += 1;
        } else if std::env::var("SHOW").is_ok() {
            println!("{}\n  want {}\n  got  {got}", f[1], f[2]);
        }
    }
    println!("exact match: {ok}/{n} ({:.1}%)", 100.0 * ok as f64 / n as f64);
}

//! cargo run --release --example conv -- <reading>...   — print conversion, candidates, predictions
use ja_core::engine::Converter;
use ja_core::{DictConverter, Dictionary, UserStore};

fn main() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../methods/flick12-ja-pc/data/mozc-oss.ntjd");
    let c = DictConverter::new(Dictionary::from_bytes(std::fs::read(path).unwrap()).unwrap(), UserStore::new());
    if let Ok(v) = std::env::var("COSTS") { for w in v.split(',') { costs(&c, w); } }
    for r in std::env::args().skip(1) {
        let segs: Vec<String> = c.convert(&r).into_iter().map(|s| format!("{}={}", s.reading, s.surface)).collect();
        println!("{r}\n  convert:  {}", segs.join(" | "));
        println!("  cands:    {:?}", &c.candidates(&r)[..c.candidates(&r).len().min(12)]);
        println!("  predict:  {:?}", c.predict(&r, None, 9));
    }
}

#[allow(dead_code)]
fn costs(c: &DictConverter, r: &str) {
    if let Some(rr) = c.dict.lookup(r) {
        for e in c.dict.entries(rr).take(8) {
            println!("    {r} {} lid={} rid={} cost={} bos={} eos={}", c.dict.surface(rr, e), e.lid, e.rid, e.cost, c.dict.connection(0, e.lid), c.dict.connection(e.rid, 0));
        }
    }
}

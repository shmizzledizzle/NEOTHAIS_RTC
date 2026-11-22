//! build-dict <mozc dictionary_oss dir> <out.ntjd>
//!
//! Reads dictionary00–09.txt, connection_single_column.txt and id.def from a checkout of
//! google/mozc `src/data/dictionary_oss`, and writes the compiled dictionary.

use std::{env, fs, path::Path, process::ExitCode};

fn main() -> ExitCode {
    let args: Vec<String> = env::args().collect();
    let [_, src, out] = &args[..] else {
        eprintln!("usage: build-dict <mozc src/data/dictionary_oss dir> <out.ntjd>");
        return ExitCode::from(2);
    };
    match run(Path::new(src), Path::new(out)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("build-dict: {e}");
            ExitCode::FAILURE
        }
    }
}

fn read(p: &Path) -> Result<String, String> {
    fs::read_to_string(p).map_err(|e| format!("{}: {e}", p.display()))
}

fn run(src: &Path, out: &Path) -> Result<(), String> {
    let dicts: Vec<String> =
        (0..10).map(|i| read(&src.join(format!("dictionary{i:02}.txt")))).collect::<Result<_, _>>()?;
    let refs: Vec<&str> = dicts.iter().map(String::as_str).collect();
    let conn = read(&src.join("connection_single_column.txt"))?;
    let ids = read(&src.join("id.def"))?;
    let img = ja_core::dict::build_from_mozc(&refs, &conn, &ids)?;
    // Check it loads before replacing anything.
    let d = ja_core::Dictionary::from_bytes(img.clone())?;
    fs::write(out, &img).map_err(|e| format!("{}: {e}", out.display()))?;
    eprintln!("wrote {} ({:.1} MB, {} readings)", out.display(), img.len() as f64 / 1e6, d.reading_count());
    Ok(())
}

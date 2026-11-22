# Flick-12 conversion dictionary

`mozc-oss.ntjd` is the dictionary behind kana→kanji conversion and prediction. It holds
about 746k readings and 1.29M words, plus a word-to-word connection cost matrix. It is the
[Mozc](https://github.com/google/mozc) open-source dictionary compiled into Neothais' own
format; that format is described at the top of `native/crates/ja-core/src/dict.rs`.

- **Source:** `google/mozc` at commit `1527a4cd1217cec4611cd4bc8d46f8c66ea79e6a`, files
  `src/data/dictionary_oss/{dictionary00–09.txt, connection_single_column.txt, id.def}`.
- **Licence:** IPAdic (NAIST), the Okinawa dictionary and Mozc's BSD-3. The full notices
  are in [`LICENSE-mozc-dictionary.txt`](LICENSE-mozc-dictionary.txt) and must ship with
  the file.

## Rebuilding

```sh
SHA=1527a4cd1217cec4611cd4bc8d46f8c66ea79e6a
mkdir -p /tmp/mozc-dict && cd /tmp/mozc-dict
for f in id.def connection_single_column.txt dictionary0{0..9}.txt; do
  curl -sSfLO "https://raw.githubusercontent.com/google/mozc/$SHA/src/data/dictionary_oss/$f"
done
cd -  # back to the repo
cd native && cargo run --release -p build-dict -- /tmp/mozc-dict ../methods/flick12-ja-pc/data/mozc-oss.ntjd
```

Rebuild it after changing the format or the POS flags in `dict.rs`, since those are baked into the file.
`cargo run --release --example eval -- /tmp/mozc-dict/evaluation.tsv` measures conversion
against Mozc's evaluation set: 82.1% exact sentence match at the time of writing.

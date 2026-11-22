//! The compiled conversion dictionary (`.ntjd`): building it from Mozc OSS sources, and
//! reading it back.
//!
//! Layout, all little-endian. Every lookup is a binary search over fixed-size records,
//! so loading is a single read with no parsing:
//!
//! ```text
//! "NTJD" u32 version
//! u32 dim, n_ids, n_readings, n_entries, n_conn_values, blob_len
//! u8  pos_flags[n_ids], zero-padded to a multiple of 4
//! readings[n_readings]: u32 key_off, u32 first_entry, i16 min_cost        (10 bytes)
//! entries[n_entries]:   u32 surface, u16 lid, u16 rid, i16 cost           (10 bytes)
//! connection matrix, one row per left rid (see below)
//! u8  blob[blob_len]    NUL-terminated strings
//! ```
//!
//! **Readings** are stored in a one-byte-per-kana key encoding ([`encode_key`]) rather
//! than UTF-8, which cuts their size by two thirds. Keys are sorted bytewise, so every
//! reading with a given prefix is one contiguous range. A reading's entries run from its
//! `first_entry` to the next reading's, sorted by cost.
//!
//! **Surfaces** are UTF-8 offsets into the blob, or [`SAME_AS_READING`] /
//! [`KATAKANA_OF_READING`], which store nothing. About half the dictionary is one or the
//! other.
//!
//! **The connection matrix** is `cost(left.rid, right.lid)`, as Mozc indexes it. Each row
//! is mostly one value (88% in Mozc's data), so a row stores that value, a bitmap of the
//! columns that differ, a running popcount per 64-column word, and the differing values:
//!
//! ```text
//! i16 mode[dim]; u32 row_start[dim]; u64 bits[dim * W]; u16 rank[dim * W]; i16 values[n_conn_values]
//! ```
//! where `W = ceil(dim / 64)`. That is about 3 MB instead of 14.

use std::collections::HashMap;

use crate::kana::to_katakana;

const MAGIC: &[u8; 4] = b"NTJD";
const VERSION: u32 = 1;
const HEADER: usize = 32;
const SAME_AS_READING: u32 = 0xFFFF_FFFF;
const KATAKANA_OF_READING: u32 = 0xFFFF_FFFE;
const READING_REC: usize = 10;
const ENTRY_REC: usize = 10;

/// POS flag: a function word (particle, auxiliary, suffix) that belongs to the segment
/// before it rather than starting one.
pub const POS_FUNCTIONAL: u8 = 1;
/// POS flag: a prefix (お-, ご-, 再-) that belongs to the segment after it.
pub const POS_PREFIX: u8 = 2;

/// POS flag: an inflected form other than the dictionary form (走っ, 走ら). Fine inside a
/// sentence, a poor thing to offer as a prediction.
pub const POS_INFLECTED: u8 = 4;

fn pos_flags_for(pos: &str) -> u8 {
    // id.def: pos1,pos2,pos3,pos4,conjugation type,conjugation form,lexeme
    let form = pos.split(',').nth(5).unwrap_or("*");
    let inflected = if form != "*" && form != "基本形" { POS_INFLECTED } else { 0 };
    inflected | pos_kind(pos)
}

fn pos_kind(pos: &str) -> u8 {
    const FUNCTIONAL: [&str; 8] = [
        "助詞,", "助動詞,", "名詞,接尾,", "動詞,非自立,", "動詞,接尾,", "形容詞,非自立,", "形容詞,接尾,", "名詞,非自立,助動詞語幹",
    ];
    if FUNCTIONAL.iter().any(|p| pos.starts_with(p)) {
        POS_FUNCTIONAL
    } else if pos.starts_with("接頭詞,") {
        POS_PREFIX
    } else {
        0
    }
}

// ---- key encoding --------------------------------------------------------------------

const ESCAPE: u8 = 0xFF;

/// Reading → key bytes. Hiragana ぁ–ゖ is 0x01–0x56 and ー is 0x57, one byte each;
/// anything else is 0xFF followed by its UTF-8. No byte is ever 0, and the encoding is
/// prefix-free per character, so a key prefix is exactly a reading prefix.
pub fn encode_key(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len() / 2);
    for c in s.chars() {
        match c {
            '\u{3041}'..='\u{3096}' => out.push((c as u32 - 0x3040) as u8),
            'ー' => out.push(0x57),
            _ => {
                out.push(ESCAPE);
                let mut buf = [0; 4];
                out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
            }
        }
    }
    out
}

pub fn decode_key(k: &[u8]) -> String {
    let mut out = String::with_capacity(k.len() * 3);
    let mut i = 0;
    while i < k.len() {
        match k[i] {
            ESCAPE => {
                let len = match k.get(i + 1) {
                    Some(&b) if b >= 0xF0 => 4,
                    Some(&b) if b >= 0xE0 => 3,
                    Some(&b) if b >= 0xC0 => 2,
                    _ => 1,
                };
                let end = (i + 1 + len).min(k.len());
                out.push_str(std::str::from_utf8(&k[i + 1..end]).unwrap_or("\u{FFFD}"));
                i = end;
            }
            0x57 => {
                out.push('ー');
                i += 1;
            }
            b => {
                out.push(char::from_u32(0x3040 + b as u32).unwrap_or('\u{FFFD}'));
                i += 1;
            }
        }
    }
    out
}

/// Number of characters in an encoded key.
fn key_chars(k: &[u8]) -> usize {
    let mut n = 0;
    let mut i = 0;
    while i < k.len() {
        i += if k[i] == ESCAPE {
            1 + match k.get(i + 1) {
                Some(&b) if b >= 0xF0 => 4,
                Some(&b) if b >= 0xE0 => 3,
                Some(&b) if b >= 0xC0 => 2,
                _ => 1,
            }
        } else {
            1
        };
        n += 1;
    }
    n
}

// ---- building ------------------------------------------------------------------------

fn push_u16(v: &mut Vec<u8>, x: u16) {
    v.extend_from_slice(&x.to_le_bytes());
}
fn push_i16(v: &mut Vec<u8>, x: i16) {
    v.extend_from_slice(&x.to_le_bytes());
}
fn push_u32(v: &mut Vec<u8>, x: u32) {
    v.extend_from_slice(&x.to_le_bytes());
}

struct Blob {
    bytes: Vec<u8>,
    interned: HashMap<Vec<u8>, u32>,
}

impl Blob {
    fn add(&mut self, s: &[u8]) -> Result<u32, String> {
        if let Some(&o) = self.interned.get(s) {
            return Ok(o);
        }
        let o = u32::try_from(self.bytes.len()).ok().filter(|&o| o < KATAKANA_OF_READING).ok_or("string blob too large")?;
        self.bytes.extend_from_slice(s);
        self.bytes.push(0);
        self.interned.insert(s.to_vec(), o);
        Ok(o)
    }
}

fn compress_connection(conn: &[i16], dim: usize) -> (Vec<u8>, u32) {
    let w = dim.div_ceil(64);
    let (mut modes, mut starts, mut bits, mut ranks, mut values) = (vec![], vec![], vec![], vec![], vec![]);
    let mut n_values: u32 = 0;
    for row in conn.chunks(dim) {
        let mut counts: HashMap<i16, usize> = HashMap::new();
        for &c in row {
            *counts.entry(c).or_default() += 1;
        }
        let mode = counts.into_iter().max_by_key(|&(v, n)| (n, -(v as i32))).map(|x| x.0).unwrap_or(0);
        push_i16(&mut modes, mode);
        push_u32(&mut starts, n_values);
        let mut rank: u16 = 0;
        for word in 0..w {
            let mut b: u64 = 0;
            for bit in 0..64 {
                let col = word * 64 + bit;
                if col < dim && row[col] != mode {
                    b |= 1 << bit;
                    push_i16(&mut values, row[col]);
                    n_values += 1;
                }
            }
            bits.extend_from_slice(&b.to_le_bytes());
            push_u16(&mut ranks, rank);
            rank += b.count_ones() as u16;
        }
    }
    let mut out = modes;
    out.extend(starts);
    out.extend(bits);
    out.extend(ranks);
    out.extend(values);
    (out, n_values)
}

/// Compile Mozc's `dictionary0*.txt` contents, `connection_single_column.txt` and `id.def`
/// into a `.ntjd` image.
pub fn build_from_mozc(dictionaries: &[&str], connection: &str, id_def: &str) -> Result<Vec<u8>, String> {
    // POS flags.
    let mut flags: Vec<u8> = vec![];
    for line in id_def.lines().filter(|l| !l.trim().is_empty()) {
        let (id, pos) = line.split_once(' ').ok_or_else(|| format!("bad id.def line {line:?}"))?;
        let id: usize = id.parse().map_err(|_| format!("bad id in {line:?}"))?;
        if flags.len() <= id {
            flags.resize(id + 1, 0);
        }
        flags[id] = pos_flags_for(pos);
    }

    // Connection matrix.
    let mut lines = connection.lines();
    let dim: usize = lines.next().ok_or("empty connection file")?.trim().parse().map_err(|_| "bad matrix size")?;
    if dim == 0 || dim > u16::MAX as usize {
        return Err(format!("unsupported matrix size {dim}"));
    }
    let mut conn: Vec<i16> = Vec::with_capacity(dim * dim);
    for l in lines {
        let v: i32 = l.trim().parse().map_err(|_| format!("bad connection cost {l:?}"))?;
        conn.push(v.clamp(i16::MIN as i32, i16::MAX as i32) as i16);
    }
    if conn.len() != dim * dim {
        return Err(format!("connection matrix has {} costs, expected {}", conn.len(), dim * dim));
    }

    // Entries grouped by reading.
    let mut by_reading: HashMap<&str, Vec<(&str, u16, u16, i16)>> = HashMap::new();
    for text in dictionaries {
        for line in text.lines() {
            let f: Vec<&str> = line.split('\t').collect();
            if f.len() < 5 || f[0].is_empty() || f[4].is_empty() {
                continue;
            }
            let parse = |s: &str| s.parse::<i32>().map_err(|_| format!("bad number in {line:?}"));
            let (lid, rid, cost) = (parse(f[1])?, parse(f[2])?, parse(f[3])?);
            if !(0..dim as i32).contains(&lid) || !(0..dim as i32).contains(&rid) {
                return Err(format!("POS id out of range in {line:?}"));
            }
            by_reading.entry(f[0]).or_default().push((f[4], lid as u16, rid as u16, cost.clamp(-32768, 32767) as i16));
        }
    }
    let mut readings: Vec<(Vec<u8>, &str)> = by_reading.keys().map(|r| (encode_key(r), *r)).collect();
    readings.sort_unstable();

    let mut blob = Blob { bytes: vec![], interned: HashMap::new() };
    let mut rec_readings: Vec<u8> = Vec::with_capacity(readings.len() * READING_REC);
    let mut rec_entries: Vec<u8> = vec![];
    let mut n_entries: u32 = 0;
    for (key, r) in &readings {
        let mut es = by_reading.remove(r).unwrap();
        es.sort_by_key(|e| e.3);
        es.dedup_by(|a, b| a.0 == b.0 && a.1 == b.1 && a.2 == b.2);
        push_u32(&mut rec_readings, blob.add(key)?);
        push_u32(&mut rec_readings, n_entries);
        push_i16(&mut rec_readings, es[0].3);
        let kata = to_katakana(r);
        for &(surf, lid, rid, cost) in &es {
            let off = if surf == *r {
                SAME_AS_READING
            } else if surf == kata {
                KATAKANA_OF_READING
            } else {
                blob.add(surf.as_bytes())?
            };
            push_u32(&mut rec_entries, off);
            push_u16(&mut rec_entries, lid);
            push_u16(&mut rec_entries, rid);
            push_i16(&mut rec_entries, cost);
            n_entries += 1;
        }
    }
    let (conn_bytes, n_conn_values) = compress_connection(&conn, dim);

    let mut out = vec![];
    out.extend_from_slice(MAGIC);
    for v in [VERSION, dim as u32, flags.len() as u32, readings.len() as u32, n_entries, n_conn_values, blob.bytes.len() as u32]
    {
        push_u32(&mut out, v);
    }
    out.extend_from_slice(&flags);
    out.resize(out.len().next_multiple_of(4), 0);
    out.extend_from_slice(&rec_readings);
    out.extend_from_slice(&rec_entries);
    out.extend_from_slice(&conn_bytes);
    out.extend_from_slice(&blob.bytes);
    Ok(out)
}

// ---- reading -------------------------------------------------------------------------

/// One dictionary word.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Entry {
    pub lid: u16,
    pub rid: u16,
    pub cost: i16,
    surface: u32,
}

/// A reading and the range of its entries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReadingRef {
    pub index: u32,
    pub min_cost: i16,
    first_entry: u32,
    count: u32,
}

/// The dictionary image: a `Vec<u8>`, or anything else that derefs to bytes, such as a
/// memory-mapped file shared between processes.
pub type DictSource = Box<dyn AsRef<[u8]> + Send + Sync>;

pub struct Dictionary {
    source: DictSource,
    dim: usize,
    words_per_row: usize,
    n_ids: usize,
    n_readings: usize,
    n_entries: usize,
    flags_off: usize,
    readings_off: usize,
    entries_off: usize,
    modes_off: usize,
    starts_off: usize,
    bits_off: usize,
    ranks_off: usize,
    values_off: usize,
    blob_off: usize,
}

impl Dictionary {
    pub fn from_bytes(data: Vec<u8>) -> Result<Dictionary, String> {
        Dictionary::from_source(Box::new(data))
    }

    /// Load from any byte source; nothing is copied.
    pub fn from_source(source: DictSource) -> Result<Dictionary, String> {
        let data: &[u8] = (*source).as_ref();
        if data.len() < HEADER || &data[0..4] != MAGIC {
            return Err("not a Neothais dictionary (.ntjd)".into());
        }
        let u = |i: usize| u32::from_le_bytes(data[i..i + 4].try_into().unwrap()) as usize;
        if u(4) != VERSION as usize {
            return Err(format!("dictionary version {} is not supported (expected {VERSION})", u(4)));
        }
        let (dim, n_ids, n_readings, n_entries, n_values, blob_len) = (u(8), u(12), u(16), u(20), u(24), u(28));
        let w = dim.div_ceil(64);
        let flags_off = HEADER;
        let readings_off = flags_off + n_ids.next_multiple_of(4);
        let entries_off = readings_off + n_readings * READING_REC;
        let modes_off = entries_off + n_entries * ENTRY_REC;
        let starts_off = modes_off + dim * 2;
        let bits_off = starts_off + dim * 4;
        let ranks_off = bits_off + dim * w * 8;
        let values_off = ranks_off + dim * w * 2;
        let blob_off = values_off + n_values * 2;
        if blob_off + blob_len != data.len() || n_readings == 0 {
            return Err("dictionary file is truncated or corrupt".into());
        }
        Ok(Dictionary {
            source,
            dim,
            words_per_row: w,
            n_ids,
            n_readings,
            n_entries,
            flags_off,
            readings_off,
            entries_off,
            modes_off,
            starts_off,
            bits_off,
            ranks_off,
            values_off,
            blob_off,
        })
    }

    #[inline]
    fn data(&self) -> &[u8] {
        (*self.source).as_ref()
    }

    fn u16_at(&self, i: usize) -> u16 {
        u16::from_le_bytes([self.data()[i], self.data()[i + 1]])
    }
    fn i16_at(&self, i: usize) -> i16 {
        i16::from_le_bytes([self.data()[i], self.data()[i + 1]])
    }
    fn u32_at(&self, i: usize) -> u32 {
        u32::from_le_bytes(self.data()[i..i + 4].try_into().unwrap())
    }
    fn u64_at(&self, i: usize) -> u64 {
        u64::from_le_bytes(self.data()[i..i + 8].try_into().unwrap())
    }

    /// The NUL-terminated blob string at `off`.
    fn blob_bytes(&self, off: u32) -> &[u8] {
        let s = self.blob_off + off as usize;
        let tail = &self.data()[s.min(self.data().len())..];
        &tail[..tail.iter().position(|&b| b == 0).unwrap_or(tail.len())]
    }

    pub fn reading_count(&self) -> usize {
        self.n_readings
    }

    fn key(&self, i: usize) -> &[u8] {
        self.blob_bytes(self.u32_at(self.readings_off + i * READING_REC))
    }

    /// Reading `i`, decoded.
    pub fn reading_string(&self, i: usize) -> String {
        decode_key(self.key(i))
    }

    /// Length of reading `i` in characters.
    pub fn reading_chars(&self, i: usize) -> usize {
        key_chars(self.key(i))
    }

    pub fn reading_at(&self, i: usize) -> ReadingRef {
        let r = self.readings_off + i * READING_REC;
        let first = self.u32_at(r + 4);
        let next = if i + 1 < self.n_readings {
            self.u32_at(r + READING_REC + 4)
        } else {
            self.n_entries as u32
        };
        ReadingRef { index: i as u32, first_entry: first, count: next.saturating_sub(first), min_cost: self.i16_at(r + 8) }
    }

    /// First reading index whose key is >= `key`.
    fn lower_bound(&self, key: &[u8]) -> usize {
        let (mut lo, mut hi) = (0, self.n_readings);
        while lo < hi {
            let mid = (lo + hi) / 2;
            if self.key(mid) < key {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo
    }

    pub fn lookup(&self, reading: &str) -> Option<ReadingRef> {
        let k = encode_key(reading);
        let i = self.lower_bound(&k);
        (i < self.n_readings && self.key(i) == k.as_slice()).then(|| self.reading_at(i))
    }

    /// Whether any reading starts with `prefix` (used to stop extending a lookup early).
    pub fn has_prefix(&self, prefix: &str) -> bool {
        let k = encode_key(prefix);
        let i = self.lower_bound(&k);
        i < self.n_readings && self.key(i).starts_with(&k)
    }

    /// Every reading that starts with `prefix`, as a contiguous index range.
    pub fn prefix_range(&self, prefix: &str) -> std::ops::Range<usize> {
        let k = encode_key(prefix);
        let start = self.lower_bound(&k);
        let (mut lo, mut hi) = (start, self.n_readings);
        while lo < hi {
            let mid = (lo + hi) / 2;
            if self.key(mid).starts_with(&k) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        start..lo
    }

    pub fn entries(&self, r: ReadingRef) -> impl Iterator<Item = Entry> + '_ {
        (0..r.count as usize).map(move |k| {
            let e = self.entries_off + (r.first_entry as usize + k) * ENTRY_REC;
            Entry { surface: self.u32_at(e), lid: self.u16_at(e + 4), rid: self.u16_at(e + 6), cost: self.i16_at(e + 8) }
        })
    }

    pub fn surface(&self, r: ReadingRef, e: Entry) -> String {
        match e.surface {
            SAME_AS_READING => self.reading_string(r.index as usize),
            KATAKANA_OF_READING => to_katakana(&self.reading_string(r.index as usize)),
            off => String::from_utf8_lossy(self.blob_bytes(off)).into_owned(),
        }
    }

    /// Cost of `right` following `left`: `conn[left.rid][right.lid]`. Id 0 is BOS/EOS.
    pub fn connection(&self, left_rid: u16, right_lid: u16) -> i32 {
        let (row, col) = (left_rid as usize, right_lid as usize);
        if row >= self.dim || col >= self.dim {
            return 30000;
        }
        let wi = row * self.words_per_row + col / 64;
        let bits = self.u64_at(self.bits_off + wi * 8);
        let bit = 1u64 << (col % 64);
        if bits & bit == 0 {
            return self.i16_at(self.modes_off + row * 2) as i32;
        }
        let rank = self.u16_at(self.ranks_off + wi * 2) as usize + (bits & (bit - 1)).count_ones() as usize;
        let start = self.u32_at(self.starts_off + row * 4) as usize;
        self.i16_at(self.values_off + (start + rank) * 2) as i32
    }

    pub fn pos_flags(&self, id: u16) -> u8 {
        if (id as usize) < self.n_ids {
            self.data()[self.flags_off + id as usize]
        } else {
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID_DEF: &str = "0 BOS/EOS,*,*,*,*,*,*\n1 名詞,一般,*,*,*,*,*\n2 助詞,係助詞,*,*,*,*,は\n3 接頭詞,名詞接続,*,*,*,*,*\n";

    fn conn(dim: usize, f: impl Fn(usize, usize) -> i32) -> String {
        let mut s = format!("{dim}\n");
        for rid in 0..dim {
            for lid in 0..dim {
                s.push_str(&format!("{}\n", f(rid, lid)));
            }
        }
        s
    }

    #[test]
    fn key_encoding_round_trips() {
        for s in ["はし", "ゔぁー", "abc", "かな漢字🙂", ""] {
            assert_eq!(decode_key(&encode_key(s)), s);
            assert_eq!(key_chars(&encode_key(s)), s.chars().count());
        }
        assert_eq!(encode_key("はし").len(), 2);
        assert!(encode_key("はしら").starts_with(&encode_key("はし")));
    }

    #[test]
    fn round_trip() {
        let dict = "はし\t1\t1\t500\t箸\nはし\t1\t1\t400\t橋\nはし\t1\t1\t900\tはし\nかな\t1\t1\t100\tカナ\nは\t2\t2\t10\tは\n";
        let c = conn(4, |r, l| if r == 1 && l == 1 { 3000 } else { 0 });
        let d = Dictionary::from_bytes(build_from_mozc(&[dict], &c, ID_DEF).unwrap()).unwrap();
        assert_eq!(d.reading_count(), 3);
        let r = d.lookup("はし").unwrap();
        let surfaces: Vec<String> = d.entries(r).map(|e| d.surface(r, e)).collect();
        assert_eq!(surfaces, ["橋", "箸", "はし"]);
        assert_eq!(r.min_cost, 400);
        let k = d.lookup("かな").unwrap();
        assert_eq!(d.surface(k, d.entries(k).next().unwrap()), "カナ");
        assert!(d.lookup("はしら").is_none());
        assert!(d.has_prefix("はし"));
        assert_eq!(d.prefix_range("は").len(), 2);
        assert_eq!(d.prefix_range("ん").len(), 0);
        assert_eq!(d.connection(1, 1), 3000);
        assert_eq!(d.connection(1, 2), 0);
        assert_eq!(d.pos_flags(2), POS_FUNCTIONAL);
        assert_eq!(d.pos_flags(3), POS_PREFIX);
    }

    #[test]
    fn inflection_flag() {
        assert_eq!(pos_flags_for("動詞,自立,*,*,五段・ラ行,連用タ接続,走る"), POS_INFLECTED);
        assert_eq!(pos_flags_for("動詞,自立,*,*,五段・ラ行,基本形,走る"), 0);
        assert_eq!(pos_flags_for("助動詞,*,*,*,特殊・デス,基本形,です"), POS_FUNCTIONAL);
    }

    #[test]
    fn compressed_matrix_matches_every_cell() {
        // 70 columns spans two bitmap words; values vary enough to exercise the rank.
        let f = |r: usize, l: usize| if (r * 7 + l * 3) % 5 == 0 { (r * 100 + l) as i32 } else { 42 };
        let d = Dictionary::from_bytes(build_from_mozc(&["あ\t1\t1\t1\t亜\n"], &conn(70, f), ID_DEF).unwrap()).unwrap();
        for r in 0..70 {
            for l in 0..70 {
                assert_eq!(d.connection(r as u16, l as u16), f(r, l), "cell {r},{l}");
            }
        }
    }

    #[test]
    fn rejects_garbage() {
        assert!(Dictionary::from_bytes(b"nope".to_vec()).is_err());
        let mut img = build_from_mozc(&["あ\t1\t1\t1\t亜\n"], &conn(4, |_, _| 0), ID_DEF).unwrap();
        img.pop();
        assert!(Dictionary::from_bytes(img).is_err());
    }
}

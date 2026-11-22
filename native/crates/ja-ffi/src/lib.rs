//! C ABI over `ja-core`. The header is `include/neothais_ja.h`; keep the two in step.
//!
//! Ownership: the host creates one engine per input context and frees it. After every
//! call that can change state, the engine rebuilds a snapshot of the preedit and popup;
//! the `const char*` accessors borrow from that snapshot and stay valid until the next
//! state-changing call on the same engine. Strings returned as `char*` are owned by the
//! caller and freed with `nt_string_free`.
//!
//! No call panics across the boundary: a panic is caught and reported as "not handled".

use std::ffi::{c_char, CStr, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;

use ja_core::engine::{Converter, Key, Mods, PopupKind, SegStyle, Segment};
use ja_core::{DictConverter, Dictionary, Engine, KanaOnly, Keymap, UserStore};

// Key codes: keep in step with neothais_ja.h.
pub const NT_KEY_CHAR: u32 = 0;
pub const NT_KEY_LEFT: u32 = 1;
pub const NT_KEY_UP: u32 = 2;
pub const NT_KEY_RIGHT: u32 = 3;
pub const NT_KEY_DOWN: u32 = 4;
pub const NT_KEY_SPACE: u32 = 5;
pub const NT_KEY_ENTER: u32 = 6;
pub const NT_KEY_TAB: u32 = 7;
pub const NT_KEY_BACKSPACE: u32 = 8;
pub const NT_KEY_ESCAPE: u32 = 9;
pub const NT_KEY_F1: u32 = 100; // F1..F12 = 100..111
pub const NT_KEY_OTHER: u32 = 255;

pub const NT_MOD_SHIFT: u32 = 1;
pub const NT_MOD_CTRL: u32 = 2;
pub const NT_MOD_ALT: u32 = 4;

/// The two converters behind one type, so the engine is not generic across the ABI.
enum Conv {
    Kana(KanaOnly),
    Dict(Box<DictConverter>),
}

impl Converter for Conv {
    fn convert(&self, r: &str) -> Vec<Segment> {
        match self {
            Conv::Kana(c) => c.convert(r),
            Conv::Dict(c) => c.convert(r),
        }
    }
    fn candidates(&self, r: &str) -> Vec<String> {
        match self {
            Conv::Kana(c) => c.candidates(r),
            Conv::Dict(c) => c.candidates(r),
        }
    }
    fn predict(&self, p: &str, prev: Option<&str>, limit: usize) -> Vec<String> {
        match self {
            Conv::Kana(c) => c.predict(p, prev, limit),
            Conv::Dict(c) => c.predict(p, prev, limit),
        }
    }
    fn learn(&mut self, s: &[Segment], prev: Option<&str>) {
        match self {
            Conv::Kana(c) => c.learn(s, prev),
            Conv::Dict(c) => c.learn(s, prev),
        }
    }
}

#[derive(Default)]
struct Snapshot {
    preedit: Vec<(CString, i32)>,
    caret: usize,
    popup_visible: bool,
    popup_kind: i32,
    popup_items: Vec<CString>,
    popup_selected: i32,
    popup_page: usize,
    popup_pages: usize,
    guide: Option<CString>,
}

pub struct NtEngine {
    engine: Engine<Conv>,
    snap: Snapshot,
}

fn cstring(s: &str) -> CString {
    CString::new(s.replace('\0', "")).unwrap_or_default()
}

impl NtEngine {
    fn refresh(&mut self) {
        let e = &self.engine;
        let p = e.preedit();
        let mut snap = Snapshot {
            preedit: p
                .segments
                .iter()
                .map(|s| {
                    let style = match s.style {
                        SegStyle::Plain => 0,
                        SegStyle::Pending => 1,
                        SegStyle::Converted => 2,
                        SegStyle::Focused => 3,
                    };
                    (cstring(&s.text), style)
                })
                .collect(),
            caret: p.caret,
            popup_selected: -1,
            ..Default::default()
        };
        if let Some(pop) = e.popup() {
            snap.popup_visible = true;
            snap.popup_kind = match pop.kind {
                PopupKind::Predictions => 0,
                PopupKind::Candidates => 1,
            };
            snap.popup_items = pop.items.iter().map(|s| cstring(s)).collect();
            snap.popup_selected = pop.selected.map_or(-1, |s| s as i32);
            snap.popup_page = pop.page;
            snap.popup_pages = pop.page_count;
            snap.guide = pop.guide.as_deref().map(cstring);
        }
        self.snap = snap;
    }
}

fn guard<T>(default: T, f: impl FnOnce() -> T) -> T {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or(default)
}

unsafe fn engine<'a>(e: *mut NtEngine) -> Option<&'a mut NtEngine> {
    e.as_mut()
}

unsafe fn str_arg<'a>(s: *const c_char) -> Option<&'a str> {
    if s.is_null() {
        None
    } else {
        CStr::from_ptr(s).to_str().ok()
    }
}

/// Create an engine. `dict`/`dict_len` is a `.ntjd` image (copied; may be NULL for a
/// kana-only engine). `user_text` is a saved user store (NUL-terminated UTF-8, may be
/// NULL). `error` (may be NULL) receives a message to free with `nt_string_free` when the
/// dictionary is rejected; the engine then falls back to kana-only rather than failing.
///
/// # Safety
/// `dict` must point to `dict_len` readable bytes or be NULL; `user_text` must be NULL or
/// a NUL-terminated string; `error` must be NULL or writable.
#[no_mangle]
pub unsafe extern "C" fn nt_engine_new(
    dict: *const u8,
    dict_len: usize,
    user_text: *const c_char,
    error: *mut *mut c_char,
) -> *mut NtEngine {
    guard(ptr::null_mut(), || {
        if !error.is_null() {
            *error = ptr::null_mut();
        }
        let user = str_arg(user_text).map(UserStore::from_text).unwrap_or_default();
        let conv = if dict.is_null() || dict_len == 0 {
            Conv::Kana(KanaOnly)
        } else {
            let bytes = std::slice::from_raw_parts(dict, dict_len).to_vec();
            match Dictionary::from_bytes(bytes) {
                Ok(d) => Conv::Dict(Box::new(DictConverter::new(d, user))),
                Err(msg) => {
                    if !error.is_null() {
                        *error = cstring(&msg).into_raw();
                    }
                    Conv::Kana(KanaOnly)
                }
            }
        };
        let mut h = NtEngine { engine: Engine::new(Keymap::builtin(), conv), snap: Snapshot::default() };
        h.refresh();
        Box::into_raw(Box::new(h))
    })
}

/// # Safety
/// `e` must come from `nt_engine_new` and not be used afterwards.
#[no_mangle]
pub unsafe extern "C" fn nt_engine_free(e: *mut NtEngine) {
    if !e.is_null() {
        drop(Box::from_raw(e));
    }
}

/// # Safety
/// `s` must come from this library (or be NULL).
#[no_mangle]
pub unsafe extern "C" fn nt_string_free(s: *mut c_char) {
    if !s.is_null() {
        drop(CString::from_raw(s));
    }
}

/// Feed one key press. `ch` is the Unicode character for `NT_KEY_CHAR`. Returns true if
/// the engine consumed it; false means: insert `nt_engine_take_commit`, then pass the key
/// to the application.
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_engine_key(e: *mut NtEngine, key: u32, ch: u32, mods: u32) -> bool {
    let Some(h) = engine(e) else { return false };
    guard(false, || {
        let k = match key {
            NT_KEY_CHAR => match char::from_u32(ch) {
                Some(c) => Key::Char(c),
                None => Key::Other,
            },
            NT_KEY_LEFT => Key::Left,
            NT_KEY_UP => Key::Up,
            NT_KEY_RIGHT => Key::Right,
            NT_KEY_DOWN => Key::Down,
            NT_KEY_SPACE => Key::Space,
            NT_KEY_ENTER => Key::Enter,
            NT_KEY_TAB => Key::Tab,
            NT_KEY_BACKSPACE => Key::Backspace,
            NT_KEY_ESCAPE => Key::Escape,
            k if (NT_KEY_F1..NT_KEY_F1 + 12).contains(&k) => Key::F((k - NT_KEY_F1 + 1) as u8),
            _ => Key::Other,
        };
        let m = Mods { shift: mods & NT_MOD_SHIFT != 0, ctrl: mods & NT_MOD_CTRL != 0, alt: mods & NT_MOD_ALT != 0 };
        let handled = h.engine.key(k, m);
        h.refresh();
        handled
    })
}

/// Text to insert into the application, or NULL if none. Free with `nt_string_free`.
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_engine_take_commit(e: *mut NtEngine) -> *mut c_char {
    let Some(h) = engine(e) else { return ptr::null_mut() };
    guard(ptr::null_mut(), || {
        let s = h.engine.take_commit();
        if s.is_empty() {
            ptr::null_mut()
        } else {
            cstring(&s).into_raw()
        }
    })
}

/// True while the engine owns the keyboard (something composed or being chosen).
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_engine_active(e: *mut NtEngine) -> bool {
    engine(e).is_some_and(|h| h.engine.is_active())
}

/// Commit whatever is showing (focus is leaving). Follow with `nt_engine_take_commit`.
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_engine_flush(e: *mut NtEngine) {
    if let Some(h) = engine(e) {
        guard((), || {
            h.engine.flush();
            h.refresh();
        });
    }
}

/// Drop everything without committing (the method was switched off, the field changed).
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_engine_reset(e: *mut NtEngine) {
    if let Some(h) = engine(e) {
        guard((), || {
            h.engine.reset();
            h.refresh();
        });
    }
}

/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_engine_set_live_conversion(e: *mut NtEngine, on: bool) {
    if let Some(h) = engine(e) {
        h.engine.settings.live_conversion = on;
        guard((), || h.refresh());
    }
}

/// The user store to save, or NULL if nothing changed since the last call. Free with
/// `nt_string_free`. Calling it marks the store saved.
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_engine_user_text(e: *mut NtEngine) -> *mut c_char {
    let Some(h) = engine(e) else { return ptr::null_mut() };
    guard(ptr::null_mut(), || match &mut h.engine.converter {
        Conv::Dict(d) if d.user.is_dirty() => {
            d.user.mark_saved();
            cstring(&d.user.to_text()).into_raw()
        }
        _ => ptr::null_mut(),
    })
}

/// True if a dictionary is loaded (false: kana only).
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_engine_has_dictionary(e: *mut NtEngine) -> bool {
    engine(e).is_some_and(|h| matches!(h.engine.converter, Conv::Dict(_)))
}

// ---- snapshot accessors ---------------------------------------------------------------

/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_preedit_count(e: *mut NtEngine) -> usize {
    engine(e).map_or(0, |h| h.snap.preedit.len())
}

/// Segment `i` of the preedit (borrowed; NULL if out of range).
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_preedit_text(e: *mut NtEngine, i: usize) -> *const c_char {
    engine(e).and_then(|h| h.snap.preedit.get(i)).map_or(ptr::null(), |s| s.0.as_ptr())
}

/// Style of segment `i`: 0 plain, 1 pending kana, 2 converted, 3 focused.
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_preedit_style(e: *mut NtEngine, i: usize) -> i32 {
    engine(e).and_then(|h| h.snap.preedit.get(i)).map_or(0, |s| s.1)
}

/// Caret position in characters (Unicode scalar values) from the start of the preedit.
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_preedit_caret(e: *mut NtEngine) -> usize {
    engine(e).map_or(0, |h| h.snap.caret)
}

/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_popup_visible(e: *mut NtEngine) -> bool {
    engine(e).is_some_and(|h| h.snap.popup_visible)
}

/// 0 predictions, 1 conversion candidates.
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_popup_kind(e: *mut NtEngine) -> i32 {
    engine(e).map_or(0, |h| h.snap.popup_kind)
}

/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_popup_count(e: *mut NtEngine) -> usize {
    engine(e).map_or(0, |h| h.snap.popup_items.len())
}

/// Item `i` of the current page (borrowed; NULL if out of range). Digit i+1 picks it.
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_popup_item(e: *mut NtEngine, i: usize) -> *const c_char {
    engine(e).and_then(|h| h.snap.popup_items.get(i)).map_or(ptr::null(), |s| s.as_ptr())
}

/// Highlighted item on the current page, or -1.
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_popup_selected(e: *mut NtEngine) -> i32 {
    engine(e).map_or(-1, |h| h.snap.popup_selected)
}

/// # Safety
/// `e` must be a live engine. `page`/`pages` must be writable or NULL.
#[no_mangle]
pub unsafe extern "C" fn nt_popup_page(e: *mut NtEngine, page: *mut usize, pages: *mut usize) {
    if let Some(h) = engine(e) {
        if !page.is_null() {
            *page = h.snap.popup_page;
        }
        if !pages.is_null() {
            *pages = h.snap.popup_pages;
        }
    }
}

/// The flick guide for the pending kana (borrowed), or NULL.
///
/// # Safety
/// `e` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn nt_popup_guide(e: *mut NtEngine) -> *const c_char {
    engine(e).and_then(|h| h.snap.guide.as_ref()).map_or(ptr::null(), |s| s.as_ptr())
}

/// Where to put the popup: below the caret rect if `h` fits, else above; clamped into the
/// work area. Writes the origin to `out_x`/`out_y`; returns 0 below, 1 above.
///
/// # Safety
/// `out_x` and `out_y` must be writable.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn nt_place_popup(
    caret_x: i32,
    caret_y: i32,
    caret_w: i32,
    caret_h: i32,
    w: i32,
    h: i32,
    area_x: i32,
    area_y: i32,
    area_w: i32,
    area_h: i32,
    gap: i32,
    out_x: *mut i32,
    out_y: *mut i32,
) -> i32 {
    use ja_core::popup::{place_popup, Rect, Side};
    let p = place_popup(
        Rect::new(caret_x, caret_y, caret_w, caret_h),
        w,
        h,
        Rect::new(area_x, area_y, area_w, area_h),
        gap,
    );
    if !out_x.is_null() {
        *out_x = p.x;
    }
    if !out_y.is_null() {
        *out_y = p.y;
    }
    (p.side == Side::Above) as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    unsafe fn s(p: *const c_char) -> String {
        CStr::from_ptr(p).to_str().unwrap().to_string()
    }

    unsafe fn take(e: *mut NtEngine) -> Option<String> {
        let p = nt_engine_take_commit(e);
        if p.is_null() {
            return None;
        }
        let out = s(p);
        nt_string_free(p);
        Some(out)
    }

    #[test]
    fn kana_only_round_trip() {
        unsafe {
            let e = nt_engine_new(ptr::null(), 0, ptr::null(), ptr::null_mut());
            assert!(!nt_engine_has_dictionary(e));
            assert!(nt_engine_key(e, NT_KEY_CHAR, 'h' as u32, 0));
            assert!(nt_engine_key(e, NT_KEY_DOWN, 0, 0));
            assert_eq!(nt_preedit_count(e), 1);
            assert_eq!(s(nt_preedit_text(e, 0)), "ほ");
            assert_eq!(nt_preedit_style(e, 0), 1);
            assert!(nt_popup_visible(e));
            assert!(s(nt_popup_guide(e)).contains("[↓ ほ]"));
            assert!(nt_engine_key(e, NT_KEY_ENTER, 0, 0));
            assert_eq!(take(e).as_deref(), Some("ほ"));
            assert_eq!(take(e), None);
            // Idle arrows pass through.
            assert!(!nt_engine_key(e, NT_KEY_LEFT, 0, 0));
            nt_engine_free(e);
        }
    }

    #[test]
    fn bad_dictionary_falls_back_with_error() {
        unsafe {
            let mut err: *mut c_char = ptr::null_mut();
            let junk = b"junk";
            let e = nt_engine_new(junk.as_ptr(), junk.len(), ptr::null(), &mut err);
            assert!(!e.is_null());
            assert!(!err.is_null());
            assert!(s(err).contains("not a Neothais dictionary"));
            nt_string_free(err);
            assert!(!nt_engine_has_dictionary(e));
            nt_engine_free(e);
        }
    }

    #[test]
    fn real_dictionary_and_user_store() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../methods/flick12-ja-pc/data/mozc-oss.ntjd");
        let bytes = std::fs::read(path).unwrap();
        unsafe {
            let e = nt_engine_new(bytes.as_ptr(), bytes.len(), ptr::null(), ptr::null_mut());
            assert!(nt_engine_has_dictionary(e));
            for c in "hs<".chars() {
                let (k, ch) = match c {
                    '<' => (NT_KEY_LEFT, 0),
                    c => (NT_KEY_CHAR, c as u32),
                };
                nt_engine_key(e, k, ch, 0);
            }
            nt_engine_key(e, NT_KEY_SPACE, 0, 0);
            assert_eq!(nt_popup_kind(e), 1);
            assert!(nt_popup_count(e) >= 3);
            nt_engine_key(e, NT_KEY_ENTER, 0, 0);
            assert_eq!(take(e).as_deref(), Some("橋"));
            let u = nt_engine_user_text(e);
            assert!(s(u).contains("w\tはし\t橋\t1"));
            nt_string_free(u);
            assert!(nt_engine_user_text(e).is_null());
            nt_engine_free(e);
        }
    }

    #[test]
    fn null_engine_is_harmless() {
        unsafe {
            assert!(!nt_engine_key(ptr::null_mut(), NT_KEY_CHAR, 'a' as u32, 0));
            assert!(nt_engine_take_commit(ptr::null_mut()).is_null());
            assert_eq!(nt_preedit_count(ptr::null_mut()), 0);
            nt_engine_free(ptr::null_mut());
        }
    }
}

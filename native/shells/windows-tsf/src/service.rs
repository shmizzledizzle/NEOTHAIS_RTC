//! The TSF text service.
//!
//! Key flow: TSF asks `OnTestKeyDown` whether the key is ours, then delivers it to
//! `OnKeyDown`. Some hosts skip the test, so `OnKeyDown` asks again. Whether a key is ours
//! comes from `Engine::would_consume`, which has no side effects. A key that is not ours
//! while something is composed (a Ctrl shortcut, F2, Home) first commits what is showing,
//! so the shortcut acts on real text. That commit has to happen in the test, because a
//! declined key never reaches `OnKeyDown`.
//!
//! Text changes go through synchronous read/write edit sessions. The composition is one
//! TSF range. It is rewritten in full on every key, and each preedit segment gets a
//! display attribute (dotted for plain kana, bold for the kana being aimed, solid for
//! converted text, highlighted for the segment candidates are being chosen for).

use std::cell::{Cell, RefCell};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::Ordering;

use ja_core::engine::{Popup, PopupKind, SegStyle};
use ja_core::{AnyConverter, DictConverter, Dictionary, Engine, KanaOnly, Key, Keymap, UserStore};
use windows::Win32::Foundation::{E_INVALIDARG, LPARAM, RECT, WPARAM};
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
use windows::Win32::System::Variant::{VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_I4};
use windows::Win32::UI::TextServices::*;
use windows_core::{implement, IUnknownImpl, Interface, Ref, BOOL, BSTR, GUID};

use crate::candidate::{CandidateWindow, Content};
use crate::dll::REFS;
use crate::{wide, ATTR_GUIDS};

/// State the edit sessions need, shared with the service.
struct Shared {
    composition: RefCell<Option<ITfComposition>>,
    caret: Cell<Option<RECT>>,
    atoms: Cell<[u32; 4]>,
}

#[implement(ITfTextInputProcessorEx, ITfTextInputProcessor, ITfKeyEventSink, ITfCompositionSink, ITfDisplayAttributeProvider)]
pub struct TextService {
    thread_mgr: RefCell<Option<ITfThreadMgr>>,
    client_id: Cell<u32>,
    engine: RefCell<Option<Engine<AnyConverter>>>,
    shared: Rc<Shared>,
    popup: RefCell<Option<CandidateWindow>>,
    commits_since_save: Cell<u32>,
}

impl TextService {
    pub fn new() -> TextService {
        REFS.fetch_add(1, Ordering::SeqCst);
        TextService {
            thread_mgr: RefCell::new(None),
            client_id: Cell::new(0),
            engine: RefCell::new(None),
            shared: Rc::new(Shared { composition: RefCell::new(None), caret: Cell::new(None), atoms: Cell::new([0; 4]) }),
            popup: RefCell::new(None),
            commits_since_save: Cell::new(0),
        }
    }
}

impl Drop for TextService {
    fn drop(&mut self) {
        REFS.fetch_sub(1, Ordering::SeqCst);
    }
}

fn user_path() -> Option<PathBuf> {
    std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join("Neothais").join("user.txt"))
}

fn load_engine() -> Engine<AnyConverter> {
    let user = user_path().and_then(|p| std::fs::read_to_string(p).ok()).map(|t| UserStore::from_text(&t)).unwrap_or_default();
    let dict_path = std::env::var_os("NEOTHAIS_DICT")
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::dll::dll_path().with_file_name("mozc-oss.ntjd"));
    let conv = crate::mmap::Mapped::open(&dict_path)
        .ok()
        .and_then(|m| Dictionary::from_source(Box::new(m)).ok())
        .map(|d| AnyConverter::Dict(Box::new(DictConverter::new(d, user))))
        .unwrap_or(AnyConverter::Kana(KanaOnly));
    Engine::new(Keymap::builtin(), conv)
}

// ---- edit sessions ----------------------------------------------------------------------

type SessionFn = Box<dyn FnOnce(u32) -> windows_core::Result<()>>;

#[implement(ITfEditSession)]
struct Session {
    f: RefCell<Option<SessionFn>>,
}

impl ITfEditSession_Impl for Session_Impl {
    fn DoEditSession(&self, ec: u32) -> windows_core::Result<()> {
        match self.f.borrow_mut().take() {
            Some(f) => f(ec),
            None => Ok(()),
        }
    }
}

/// Run `f` in a read/write edit session: synchronously when TSF allows it (inside key
/// callbacks), otherwise queued (Deactivate, where synchronous sessions are refused).
fn run_session(ctx: &ITfContext, tid: u32, f: impl FnOnce(u32) -> windows_core::Result<()> + 'static) -> windows_core::Result<()> {
    let session: ITfEditSession = Session { f: RefCell::new(Some(Box::new(f))) }.into();
    let sync = TF_CONTEXT_EDIT_CONTEXT_FLAGS(TF_ES_SYNC.0 | TF_ES_READWRITE.0);
    let hr = unsafe { ctx.RequestEditSession(tid, &session, sync)? };
    if hr == TF_E_SYNCHRONOUS {
        // Refused before running, so the closure is still unused.
        let queued = TF_CONTEXT_EDIT_CONTEXT_FLAGS(TF_ES_ASYNCDONTCARE.0 | TF_ES_READWRITE.0);
        return unsafe { ctx.RequestEditSession(tid, &session, queued)?.ok() };
    }
    hr.ok()
}

/// A panic must never unwind into the host application (it would abort it). Key
/// callbacks run inside this and decline the key if anything goes wrong.
fn guarded<T>(fallback: T, f: impl FnOnce() -> T) -> T {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).unwrap_or(fallback)
}

/// Move the selection to the end of `range`.
unsafe fn caret_to_end(ec: u32, ctx: &ITfContext, range: &ITfRange) -> windows_core::Result<()> {
    let r = range.Clone()?;
    r.Collapse(ec, TF_ANCHOR_END)?;
    let sel = TF_SELECTION {
        range: std::mem::ManuallyDrop::new(Some(r)),
        style: TF_SELECTIONSTYLE { ase: TF_AE_NONE, fInterimChar: BOOL(0) },
    };
    let res = ctx.SetSelection(ec, std::slice::from_ref(&sel));
    drop(std::mem::ManuallyDrop::into_inner(sel.range));
    res
}

unsafe fn rect_of(ec: u32, ctx: &ITfContext, range: &ITfRange) -> Option<RECT> {
    let view = ctx.GetActiveView().ok()?;
    let mut rc = RECT::default();
    let mut clipped = BOOL(0);
    view.GetTextExt(ec, range, &mut rc, &mut clipped).ok()?;
    Some(rc)
}

unsafe fn selection_rect(ec: u32, ctx: &ITfContext) -> Option<RECT> {
    let mut sel = [TF_SELECTION::default()];
    let mut fetched = 0u32;
    ctx.GetSelection(ec, TF_DEFAULT_SELECTION, &mut sel, &mut fetched).ok()?;
    if fetched == 0 {
        return None;
    }
    let range = std::mem::ManuallyDrop::into_inner(std::mem::take(&mut sel[0].range))?;
    rect_of(ec, ctx, &range)
}

fn i4(v: i32) -> VARIANT {
    VARIANT {
        Anonymous: VARIANT_0 {
            Anonymous: std::mem::ManuallyDrop::new(VARIANT_0_0 {
                vt: VT_I4,
                wReserved1: 0,
                wReserved2: 0,
                wReserved3: 0,
                Anonymous: VARIANT_0_0_0 { lVal: v },
            }),
        },
    }
}

fn style_index(s: SegStyle) -> usize {
    match s {
        SegStyle::Plain => 0,
        SegStyle::Pending => 1,
        SegStyle::Converted => 2,
        SegStyle::Focused => 3,
    }
}

/// What one key changed, applied inside an edit session.
struct Update {
    commit: String,
    preedit: Vec<(Vec<u16>, SegStyle)>,
    want_caret: bool,
}

unsafe fn apply(ec: u32, ctx: &ITfContext, sh: &Shared, sink: &ITfCompositionSink, up: &Update) -> windows_core::Result<()> {
    let mut comp = sh.composition.borrow_mut();
    let attr_prop = ctx.GetProperty(&GUID_PROP_ATTRIBUTE).ok();

    if !up.commit.is_empty() {
        let text = wide(&up.commit);
        match comp.take() {
            Some(c) => {
                let r = c.GetRange()?;
                r.SetText(ec, 0, &text)?;
                if let Some(p) = &attr_prop {
                    let _ = p.Clear(ec, &r);
                }
                caret_to_end(ec, ctx, &r)?;
                c.EndComposition(ec)?;
            }
            None => {
                let ins: ITfInsertAtSelection = ctx.cast()?;
                let r = ins.InsertTextAtSelection(ec, INSERT_TEXT_AT_SELECTION_FLAGS(0), &text)?;
                caret_to_end(ec, ctx, &r)?;
            }
        }
    }

    if up.preedit.is_empty() {
        if let Some(c) = comp.take() {
            let r = c.GetRange()?;
            r.SetText(ec, 0, &[])?;
            c.EndComposition(ec)?;
        }
        sh.caret.set(if up.want_caret { selection_rect(ec, ctx) } else { None });
        return Ok(());
    }

    if comp.is_none() {
        let ins: ITfInsertAtSelection = ctx.cast()?;
        let at = ins.InsertTextAtSelection(ec, TF_IAS_QUERYONLY, &[])?;
        let cc: ITfContextComposition = ctx.cast()?;
        *comp = Some(cc.StartComposition(ec, &at, sink)?);
    }
    let c = comp.as_ref().unwrap();
    let range = c.GetRange()?;
    let all: Vec<u16> = up.preedit.iter().flat_map(|(t, _)| t.iter().copied()).collect();
    range.SetText(ec, TF_ST_CORRECTION, &all)?;

    if let Some(prop) = &attr_prop {
        let atoms = sh.atoms.get();
        let mut start = 0i32;
        for (text, style) in &up.preedit {
            let len = text.len() as i32;
            let seg = range.Clone()?;
            seg.Collapse(ec, TF_ANCHOR_START)?;
            let mut moved = 0;
            seg.ShiftEnd(ec, start + len, &mut moved, std::ptr::null())?;
            seg.ShiftStart(ec, start, &mut moved, std::ptr::null())?;
            let atom = atoms[style_index(*style)];
            if atom != 0 {
                let _ = prop.SetValue(ec, &seg, &i4(atom as i32));
            }
            start += len;
        }
    }

    caret_to_end(ec, ctx, &range)?;
    sh.caret.set(rect_of(ec, ctx, &range));
    Ok(())
}

// ---- the service -------------------------------------------------------------------------

impl TextService_Impl {
    fn focused_context(&self) -> Option<ITfContext> {
        let tm = self.thread_mgr.borrow().clone()?;
        unsafe { tm.GetFocus().ok()?.GetTop().ok() }
    }

    fn sink(&self) -> ITfCompositionSink {
        self.to_interface()
    }

    /// Push the engine's state into the document and the popup.
    fn sync(&self, ctx: &ITfContext, extra_commit: Option<char>) {
        let (up, popup) = {
            let mut eng = self.engine.borrow_mut();
            let Some(e) = eng.as_mut() else { return };
            let mut commit = e.take_commit();
            if let Some(c) = extra_commit {
                commit.push(c);
            }
            let preedit = e.preedit().segments.into_iter().map(|s| (wide(&s.text), s.style)).collect();
            let popup = e.popup();
            (Update { commit, preedit, want_caret: popup.is_some() }, popup)
        };
        let committed = !up.commit.is_empty();
        let sh = self.shared.clone();
        let sink = self.sink();
        let c2 = ctx.clone();
        let _ = run_session(ctx, self.client_id.get(), move |ec| unsafe { apply(ec, &c2, &sh, &sink, &up) });
        self.show_popup(popup);
        if committed {
            let n = self.commits_since_save.get() + 1;
            self.commits_since_save.set(n);
            if n >= 20 {
                self.save_user();
            }
        }
    }

    fn show_popup(&self, popup: Option<Popup>) {
        let mut pw = self.popup.borrow_mut();
        let (Some(p), Some(caret)) = (popup, self.shared.caret.get()) else {
            if let Some(w) = pw.as_ref() {
                w.hide();
            }
            return;
        };
        if pw.is_none() {
            *pw = CandidateWindow::new();
        }
        let Some(w) = pw.as_ref() else { return };
        let page = (p.page_count > 1).then(|| format!("{}/{}", p.page + 1, p.page_count));
        if p.items.is_empty() && p.guide.is_none() {
            w.hide();
            return;
        }
        w.show(
            Content { guide: p.guide, items: p.items, selected: p.selected, vertical: p.kind == PopupKind::Candidates, page },
            caret,
        );
    }

    /// Commit whatever is showing, e.g. before a shortcut or on deactivation.
    fn flush_into(&self, ctx: &ITfContext) {
        let active = self.engine.borrow().as_ref().is_some_and(|e| e.is_active());
        if active {
            if let Some(e) = self.engine.borrow_mut().as_mut() {
                e.flush();
            }
            self.sync(ctx, None);
        }
    }

    fn save_user(&self) {
        self.commits_since_save.set(0);
        let mut eng = self.engine.borrow_mut();
        let Some(u) = eng.as_mut().and_then(|e| e.converter.user_store_mut()) else { return };
        if !u.is_dirty() {
            return;
        }
        let Some(path) = user_path() else { return };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = path.with_extension("tmp");
        if std::fs::write(&tmp, u.to_text()).is_ok() && std::fs::rename(&tmp, &path).is_ok() {
            u.mark_saved();
        }
    }
}

impl ITfTextInputProcessor_Impl for TextService_Impl {
    fn Activate(&self, ptim: Ref<ITfThreadMgr>, tid: u32) -> windows_core::Result<()> {
        self.ActivateEx(ptim, tid, 0)
    }

    fn Deactivate(&self) -> windows_core::Result<()> {
        if let Some(ctx) = self.focused_context() {
            self.flush_into(&ctx);
        }
        self.save_user();
        if let Some(tm) = self.thread_mgr.borrow_mut().take() {
            if let Ok(km) = tm.cast::<ITfKeystrokeMgr>() {
                let _ = unsafe { km.UnadviseKeyEventSink(self.client_id.get()) };
            }
        }
        *self.popup.borrow_mut() = None;
        *self.shared.composition.borrow_mut() = None;
        Ok(())
    }
}

impl ITfTextInputProcessorEx_Impl for TextService_Impl {
    fn ActivateEx(&self, ptim: Ref<ITfThreadMgr>, tid: u32, _flags: u32) -> windows_core::Result<()> {
        let tm = ptim.ok()?.clone();
        self.client_id.set(tid);
        unsafe {
            let km: ITfKeystrokeMgr = tm.cast()?;
            let sink: ITfKeyEventSink = self.to_interface();
            km.AdviseKeyEventSink(tid, &sink, true)?;
            if let Ok(cats) = CoCreateInstance::<_, ITfCategoryMgr>(&CLSID_TF_CategoryMgr, None, CLSCTX_INPROC_SERVER) {
                let mut atoms = [0u32; 4];
                for (a, g) in atoms.iter_mut().zip(&ATTR_GUIDS) {
                    *a = cats.RegisterGUID(g).unwrap_or(0);
                }
                self.shared.atoms.set(atoms);
            }
        }
        *self.thread_mgr.borrow_mut() = Some(tm);
        if self.engine.borrow().is_none() {
            *self.engine.borrow_mut() = Some(load_engine());
        }
        Ok(())
    }
}

impl ITfKeyEventSink_Impl for TextService_Impl {
    fn OnSetFocus(&self, _foreground: BOOL) -> windows_core::Result<()> {
        Ok(())
    }

    fn OnTestKeyDown(&self, pic: Ref<ITfContext>, wparam: WPARAM, lparam: LPARAM) -> windows_core::Result<BOOL> {
        let ctx = pic.ok()?.clone();
        Ok(BOOL(guarded(false, || {
            let Some((key, mods)) = crate::keys::translate(wparam, lparam) else { return false };
            let ours = self.engine.borrow().as_ref().is_some_and(|e| e.would_consume(key, mods));
            if !ours {
                self.flush_into(&ctx);
            }
            ours
        }) as i32))
    }

    fn OnKeyDown(&self, pic: Ref<ITfContext>, wparam: WPARAM, lparam: LPARAM) -> windows_core::Result<BOOL> {
        let ctx = pic.ok()?.clone();
        Ok(BOOL(guarded(false, || {
            let Some((key, mods)) = crate::keys::translate(wparam, lparam) else { return false };
            let ours = self.engine.borrow().as_ref().is_some_and(|e| e.would_consume(key, mods));
            if !ours {
                self.flush_into(&ctx);
                return false;
            }
            let handled = self.engine.borrow_mut().as_mut().is_some_and(|e| e.key(key, mods));
            // A key we claimed but the engine passed on (it committed first): type it
            // ourselves, since the application will not see it now.
            let extra = match (handled, key) {
                (false, Key::Char(c)) => Some(c),
                _ => None,
            };
            self.sync(&ctx, extra);
            true
        }) as i32))
    }

    fn OnTestKeyUp(&self, _pic: Ref<ITfContext>, _w: WPARAM, _l: LPARAM) -> windows_core::Result<BOOL> {
        Ok(BOOL(0))
    }

    fn OnKeyUp(&self, _pic: Ref<ITfContext>, _w: WPARAM, _l: LPARAM) -> windows_core::Result<BOOL> {
        Ok(BOOL(0))
    }

    fn OnPreservedKey(&self, _pic: Ref<ITfContext>, _guid: *const GUID) -> windows_core::Result<BOOL> {
        Ok(BOOL(0))
    }
}

impl ITfCompositionSink_Impl for TextService_Impl {
    /// The application ended the composition (a click elsewhere, a field change). The
    /// text it holds stays as it is; the engine forgets it.
    fn OnCompositionTerminated(&self, _ec: u32, _comp: Ref<ITfComposition>) -> windows_core::Result<()> {
        // This can arrive in the middle of our own edit session; never panic on a busy cell.
        if let Ok(mut c) = self.shared.composition.try_borrow_mut() {
            *c = None;
        }
        if let Ok(mut eng) = self.engine.try_borrow_mut() {
            if let Some(e) = eng.as_mut() {
                e.reset();
            }
        }
        if let Ok(p) = self.popup.try_borrow() {
            if let Some(w) = p.as_ref() {
                w.hide();
            }
        }
        Ok(())
    }
}

// ---- display attributes --------------------------------------------------------------------

fn attribute(i: usize) -> TF_DISPLAYATTRIBUTE {
    let none = TF_DA_COLOR { r#type: TF_CT_NONE, Anonymous: TF_DA_COLOR_0 { nIndex: 0 } };
    let sys = |idx: i32| TF_DA_COLOR { r#type: TF_CT_SYSCOLOR, Anonymous: TF_DA_COLOR_0 { nIndex: idx } };
    let (ls, bold, attr) = match i {
        0 => (TF_LS_DOT, false, TF_ATTR_INPUT),
        1 => (TF_LS_SOLID, true, TF_ATTR_INPUT),
        2 => (TF_LS_SOLID, false, TF_ATTR_CONVERTED),
        _ => (TF_LS_SOLID, true, TF_ATTR_TARGET_CONVERTED),
    };
    let (text, bk) = if i == 3 { (sys(14 /* COLOR_HIGHLIGHTTEXT */), sys(13 /* COLOR_HIGHLIGHT */)) } else { (none, none) };
    TF_DISPLAYATTRIBUTE { crText: text, crBk: bk, lsStyle: ls, fBoldLine: BOOL(bold as i32), crLine: none, bAttr: attr }
}

const ATTR_NAMES: [&str; 4] = ["Neothais input", "Neothais pending kana", "Neothais converted", "Neothais focused segment"];

#[implement(ITfDisplayAttributeInfo)]
struct AttrInfo {
    index: usize,
}

impl ITfDisplayAttributeInfo_Impl for AttrInfo_Impl {
    fn GetGUID(&self) -> windows_core::Result<GUID> {
        Ok(ATTR_GUIDS[self.index])
    }
    fn GetDescription(&self) -> windows_core::Result<BSTR> {
        Ok(BSTR::from(ATTR_NAMES[self.index]))
    }
    fn GetAttributeInfo(&self, pda: *mut TF_DISPLAYATTRIBUTE) -> windows_core::Result<()> {
        if pda.is_null() {
            return Err(E_INVALIDARG.into());
        }
        unsafe { *pda = attribute(self.index) };
        Ok(())
    }
    fn SetAttributeInfo(&self, _pda: *const TF_DISPLAYATTRIBUTE) -> windows_core::Result<()> {
        Ok(())
    }
    fn Reset(&self) -> windows_core::Result<()> {
        Ok(())
    }
}

#[implement(IEnumTfDisplayAttributeInfo)]
struct AttrEnum {
    next: Cell<usize>,
}

impl IEnumTfDisplayAttributeInfo_Impl for AttrEnum_Impl {
    fn Clone(&self) -> windows_core::Result<IEnumTfDisplayAttributeInfo> {
        Ok(AttrEnum { next: Cell::new(self.next.get()) }.into())
    }
    fn Next(&self, count: u32, out: *mut Option<ITfDisplayAttributeInfo>, fetched: *mut u32) -> windows_core::Result<()> {
        let mut n = 0u32;
        while n < count && self.next.get() < ATTR_GUIDS.len() {
            let info: ITfDisplayAttributeInfo = AttrInfo { index: self.next.get() }.into();
            unsafe { out.add(n as usize).write(Some(info)) };
            self.next.set(self.next.get() + 1);
            n += 1;
        }
        if !fetched.is_null() {
            unsafe { *fetched = n };
        }
        if n == count {
            Ok(())
        } else {
            Err(windows::Win32::Foundation::S_FALSE.into())
        }
    }
    fn Reset(&self) -> windows_core::Result<()> {
        self.next.set(0);
        Ok(())
    }
    fn Skip(&self, count: u32) -> windows_core::Result<()> {
        self.next.set((self.next.get() + count as usize).min(ATTR_GUIDS.len()));
        Ok(())
    }
}

impl ITfDisplayAttributeProvider_Impl for TextService_Impl {
    fn EnumDisplayAttributeInfo(&self) -> windows_core::Result<IEnumTfDisplayAttributeInfo> {
        Ok(AttrEnum { next: Cell::new(0) }.into())
    }
    fn GetDisplayAttributeInfo(&self, guid: *const GUID) -> windows_core::Result<ITfDisplayAttributeInfo> {
        let g = unsafe { guid.as_ref() }.ok_or(windows_core::Error::from(E_INVALIDARG))?;
        let i = ATTR_GUIDS.iter().position(|a| a == g).ok_or(windows_core::Error::from(E_INVALIDARG))?;
        Ok(AttrInfo { index: i }.into())
    }
}

//! The suggestion / candidate popup: a borderless, never-activated topmost window drawn
//! with GDI. It sits below the composition, or above it when the bottom of the work area
//! is too close (`ja_core::popup::place_popup`).
//!
//! Predictions are laid out in a row, like the phone's suggestion strip; conversion
//! candidates in a numbered column. The flick guide for the pending kana goes on top.

use std::cell::RefCell;
use std::sync::Once;

use ja_core::popup::{place_popup, Rect};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, SIZE, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, CreateFontW, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint, FillRect, GetDC, GetDeviceCaps,
    GetMonitorInfoW, GetSysColor, GetSysColorBrush, GetTextExtentPoint32W, InvalidateRect, MonitorFromRect, ReleaseDC,
    SelectObject, SetBkMode, SetTextColor, COLOR_GRAYTEXT, COLOR_HIGHLIGHT, COLOR_HIGHLIGHTTEXT, COLOR_WINDOW,
    COLOR_WINDOWFRAME, COLOR_WINDOWTEXT, DEFAULT_CHARSET, DT_LEFT, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, FW_NORMAL, HFONT,
    HGDIOBJ, LOGPIXELSY, MONITORINFO, MONITOR_DEFAULTTONEAREST, PAINTSTRUCT, TRANSPARENT, FrameRect, CLEARTYPE_QUALITY,
    OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, DEFAULT_PITCH, FF_DONTCARE, HBRUSH,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassExW, SetWindowPos, ShowWindow, CS_DROPSHADOW, HWND_TOPMOST,
    MA_NOACTIVATE, SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_HIDE, WM_MOUSEACTIVATE, WM_PAINT, WNDCLASSEXW, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
};
use windows_core::{PCWSTR, w};

use crate::wide;

const CLASS: PCWSTR = w!("NeothaisFlick12Candidates");
const PAD: i32 = 6;
const GAP: i32 = 4;
const ITEM_GAP: i32 = 14;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Content {
    pub guide: Option<String>,
    pub items: Vec<String>,
    pub selected: Option<usize>,
    /// Conversion candidates: a column. Predictions: a row.
    pub vertical: bool,
    pub page: Option<String>,
}

/// Where each row/cell is drawn, in client coordinates.
struct Layout {
    w: i32,
    h: i32,
    guide: Option<RECT>,
    items: Vec<RECT>,
    page: Option<RECT>,
}

thread_local! {
    static CONTENT: RefCell<Content> = RefCell::new(Content::default());
}

pub struct CandidateWindow {
    hwnd: HWND,
}

fn font_for(hdc: windows::Win32::Graphics::Gdi::HDC) -> HFONT {
    let dpi = unsafe { GetDeviceCaps(Some(hdc), LOGPIXELSY) }.max(96);
    let height = -(15 * dpi / 72); // 15pt
    unsafe {
        CreateFontW(
            height, 0, 0, 0, FW_NORMAL.0 as i32, 0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
            CLEARTYPE_QUALITY, (DEFAULT_PITCH.0 | FF_DONTCARE.0) as u32, w!("Yu Gothic UI"),
        )
    }
}

fn text_size(hdc: windows::Win32::Graphics::Gdi::HDC, s: &str) -> SIZE {
    let mut sz = SIZE::default();
    let _ = unsafe { GetTextExtentPoint32W(hdc, &wide(s), &mut sz) };
    sz
}

fn label(i: usize, s: &str) -> String {
    format!("{} {}", i + 1, s)
}

fn layout(hdc: windows::Win32::Graphics::Gdi::HDC, c: &Content) -> Layout {
    let line = text_size(hdc, "あ").cy + 4;
    let mut y = PAD;
    let mut w = 0;
    let guide = c.guide.as_ref().map(|g| {
        let sz = text_size(hdc, g);
        w = w.max(sz.cx);
        let r = RECT { left: PAD, top: y, right: PAD + sz.cx, bottom: y + line };
        y += line;
        r
    });
    let mut items = vec![];
    if c.vertical {
        for (i, s) in c.items.iter().enumerate() {
            let sz = text_size(hdc, &label(i, s));
            w = w.max(sz.cx);
            items.push(RECT { left: PAD, top: y, right: PAD + sz.cx, bottom: y + line });
            y += line;
        }
    } else if !c.items.is_empty() {
        let mut x = PAD;
        for (i, s) in c.items.iter().enumerate() {
            let sz = text_size(hdc, &label(i, s));
            items.push(RECT { left: x, top: y, right: x + sz.cx, bottom: y + line });
            x += sz.cx + ITEM_GAP;
        }
        w = w.max(x - ITEM_GAP - PAD);
        y += line;
    }
    let page = c.page.as_ref().map(|p| {
        let sz = text_size(hdc, p);
        let r = RECT { left: PAD, top: y, right: PAD + sz.cx, bottom: y + line };
        w = w.max(sz.cx);
        y += line;
        r
    });
    // Widen vertical item highlights to the full popup width.
    let full = w + PAD;
    if c.vertical {
        for r in &mut items {
            r.right = full;
        }
    }
    Layout { w: w + 2 * PAD, h: y + PAD, guide, items, page }
}

extern "system" fn wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_PAINT => {
            unsafe {
                let mut ps = PAINTSTRUCT::default();
                let hdc = BeginPaint(hwnd, &mut ps);
                CONTENT.with(|cell| {
                    let c = &*cell.borrow();
                    let font = font_for(hdc);
                    let old = SelectObject(hdc, HGDIOBJ(font.0));
                    let lay = layout(hdc, c);
                    let all = RECT { left: 0, top: 0, right: lay.w, bottom: lay.h };
                    FillRect(hdc, &all, GetSysColorBrush(COLOR_WINDOW));
                    FrameRect(hdc, &all, GetSysColorBrush(COLOR_WINDOWFRAME));
                    SetBkMode(hdc, TRANSPARENT);
                    let flags = DT_LEFT | DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX;
                    if let (Some(g), Some(mut r)) = (&c.guide, lay.guide) {
                        SetTextColor(hdc, COLORREF(GetSysColor(COLOR_GRAYTEXT)));
                        DrawTextW(hdc, &mut wide(g), &mut r, flags);
                    }
                    for (i, (s, r)) in c.items.iter().zip(&lay.items).enumerate() {
                        let mut r = *r;
                        if c.selected == Some(i) {
                            let mut hl = r;
                            hl.left -= 3;
                            hl.right += 3;
                            let brush: HBRUSH = CreateSolidBrush(COLORREF(GetSysColor(COLOR_HIGHLIGHT)));
                            FillRect(hdc, &hl, brush);
                            let _ = DeleteObject(HGDIOBJ(brush.0));
                            SetTextColor(hdc, COLORREF(GetSysColor(COLOR_HIGHLIGHTTEXT)));
                        } else {
                            SetTextColor(hdc, COLORREF(GetSysColor(COLOR_WINDOWTEXT)));
                        }
                        DrawTextW(hdc, &mut wide(&label(i, s)), &mut r, flags);
                    }
                    if let (Some(p), Some(mut r)) = (&c.page, lay.page) {
                        SetTextColor(hdc, COLORREF(GetSysColor(COLOR_GRAYTEXT)));
                        DrawTextW(hdc, &mut wide(p), &mut r, flags);
                    }
                    SelectObject(hdc, old);
                    let _ = DeleteObject(HGDIOBJ(font.0));
                });
                let _ = EndPaint(hwnd, &ps);
            }
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

impl CandidateWindow {
    pub fn new() -> Option<CandidateWindow> {
        static REGISTER: Once = Once::new();
        let hinst = crate::dll::instance();
        REGISTER.call_once(|| unsafe {
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: CS_DROPSHADOW,
                lpfnWndProc: Some(wndproc),
                hInstance: hinst,
                lpszClassName: CLASS,
                ..Default::default()
            };
            RegisterClassExW(&wc);
        });
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                CLASS,
                PCWSTR::null(),
                WS_POPUP,
                0,
                0,
                1,
                1,
                None,
                None,
                Some(hinst),
                None,
            )
        }
        .ok()?;
        Some(CandidateWindow { hwnd })
    }

    /// Show `content` against `caret` (screen coordinates).
    pub fn show(&self, content: Content, caret: RECT) {
        let hdc = unsafe { GetDC(Some(self.hwnd)) };
        let (w, h) = unsafe {
            let font = font_for(hdc);
            let old = SelectObject(hdc, HGDIOBJ(font.0));
            let lay = layout(hdc, &content);
            SelectObject(hdc, old);
            let _ = DeleteObject(HGDIOBJ(font.0));
            ReleaseDC(Some(self.hwnd), hdc);
            (lay.w, lay.h)
        };

        let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        let work = unsafe {
            let mon = MonitorFromRect(&caret, MONITOR_DEFAULTTONEAREST);
            if GetMonitorInfoW(mon, &mut mi).as_bool() {
                mi.rcWork
            } else {
                RECT { left: 0, top: 0, right: 1920, bottom: 1080 }
            }
        };
        let p = place_popup(
            Rect::new(caret.left, caret.top, (caret.right - caret.left).max(1), (caret.bottom - caret.top).max(1)),
            w,
            h,
            Rect::new(work.left, work.top, work.right - work.left, work.bottom - work.top),
            GAP,
        );

        CONTENT.with(|cell| *cell.borrow_mut() = content);
        unsafe {
            let _ = SetWindowPos(self.hwnd, Some(HWND_TOPMOST), p.x, p.y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
            let _ = InvalidateRect(Some(self.hwnd), None, true);
        }
    }

    pub fn hide(&self) {
        unsafe {
            let _ = ShowWindow(self.hwnd, SW_HIDE);
        }
    }
}

impl Drop for CandidateWindow {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyWindow(self.hwnd);
        }
    }
}

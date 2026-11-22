# Neothais Flick-12 for Windows (TSF)

A Text Services Framework text input processor (TIP), written in Rust with `windows-rs`
and built as a COM DLL around `ja-core`. It registers as a **Japanese keyboard** named
"Neothais Flick-12".

## Build and install (on Windows)

You need Rust with the MSVC toolchain (`rustup default stable-x86_64-pc-windows-msvc`).
In an **elevated** PowerShell at the repo root:

```powershell
powershell -ExecutionPolicy Bypass -File native\shells\windows-tsf\install.ps1
```

The script:
- builds `neothais_tsf.dll`;
- copies it, the dictionary and its licence to `C:\Program Files\Neothais`;
- registers the DLL with `regsvr32`.

Switch to it with Win+Space. Run the script again with `-Uninstall` to remove it.

## How it works

| piece | file |
| :--- | :--- |
| COM entry points, class factory | `src/dll.rs` |
| registry + TSF profile/categories (`regsvr32`) | `src/register.rs` |
| key sink, composition, display attributes | `src/service.rs` |
| suggestion/candidate popup (GDI) | `src/candidate.rs` |
| virtual key → engine key | `src/keys.rs` |
| memory-mapped dictionary | `src/mmap.rs` |

- **Keys:**
  - `OnTestKeyDown` answers with `Engine::would_consume`, which has no side effects. The `ja-core` test `would_consume_agrees_with_key` checks that it always matches what `key()` does.
  - If a key isn't ours while something is composed (a Ctrl shortcut, Home, F2), the composition is committed first, so the shortcut acts on real text.
- **Composition:** one TSF range, rewritten on every key in a synchronous edit session. Each segment gets a display attribute:
  - dotted underline: plain kana;
  - bold underline: the kana the arrows are aiming;
  - solid underline: converted text;
  - highlight: the segment whose candidates are being chosen.
- **Popup:**
  - Positioned from `ITfContextView::GetTextExt` and the monitor work area, via `ja_core::popup::place_popup`: below the text, or above it near the bottom of the screen.
  - Predictions are a row; candidates are a numbered column.
- **Dictionary:** memory-mapped from next to the DLL, so every process shares one copy instead of each reading 37 MB. `NEOTHAIS_DICT` overrides the path.
- **Learning:** saved to `%APPDATA%\Neothais\user.txt` every 20 commits and on deactivate.
- **Safety:** key callbacks catch panics, so a bug declines the key instead of aborting the host application.

## Status and known gaps

Type-checked from Linux (`cargo check -p neothais-tsf --target x86_64-pc-windows-msvc`).
**It has not been built or run on Windows yet.**

Known gaps:
- **64-bit only.** 32-bit applications also need a 32-bit build (`--target i686-pc-windows-msvc`), registered with `SysWOW64\regsvr32`.
- **Clicking a candidate** in the popup does nothing yet. Use 1–9 or the arrows.
- **No `ITfUIElement` support.** Full-screen games that draw their own IME UI won't show the popup.
- **No half-width/full-width toggle** inside the method. Switch layouts with Win+Space.
- **Learning across processes is last-writer-wins.** Each process keeps its own copy, so two apps learning at once can lose each other's updates.

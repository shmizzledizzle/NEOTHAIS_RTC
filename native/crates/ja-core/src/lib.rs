//! Neothais Flick-12 — Japanese input for physical keyboards, modelled on the mobile
//! 12-key flick board: press a parent key (`h` = は行), then an arrow for the flick
//! direction (`↓` → ほ).
//!
//! Pure logic with no I/O, so every behaviour is reproducible in a unit test. Platform
//! shells (Fcitx5, TSF) live under `native/shells/`.

pub mod convert;
pub mod dict;
pub mod engine;
pub mod kana;
pub mod keymap;
pub mod popup;
pub mod user;

pub use engine::{Converter, Engine, Key, KanaOnly, Mods, Popup, PopupKind, Preedit, SegStyle, Segment, Settings};
pub use keymap::{Dir, Keymap};
pub use convert::{AnyConverter, DictConverter};
pub use dict::Dictionary;
pub use user::UserStore;

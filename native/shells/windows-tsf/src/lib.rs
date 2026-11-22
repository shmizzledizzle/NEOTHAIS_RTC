//! Neothais Flick-12 for Windows: a TSF text input processor (TIP) in a COM DLL.
//!
//! - `dll`: the COM entry points (`DllGetClassObject`, `DllRegisterServer`, …).
//! - `register`: COM and TSF profile/category registration, done by `regsvr32`.
//! - `service`: the text service itself: key sink, composition, display attributes.
//! - `candidate`: the suggestion/candidate popup window.
//! - `keys`: virtual-key → engine key translation.
//! - `mmap`: the dictionary, memory-mapped so every process shares one copy.
//!
//! All input logic lives in `ja-core`; this crate only moves keys in and text out.
#![cfg(windows)]
#![allow(non_snake_case)]

mod candidate;
mod dll;
mod keys;
mod mmap;
mod register;
mod service;

use windows_core::GUID;

/// The COM class of the text service.
pub const CLSID_NEOTHAIS: GUID = GUID::from_u128(0xb34e08d7_3d58_40ed_a288_0092ccb6a32f);
/// The language profile (Japanese) it registers.
pub const PROFILE_GUID: GUID = GUID::from_u128(0x0df62237_2948_44d6_b26f_b57b9e492212);
pub const LANGID_JAPANESE: u16 = 0x0411;
pub const DISPLAY_NAME: &str = "Neothais Flick-12";

/// Display attributes, indexed like `ja_core::SegStyle`: plain, pending, converted, focused.
pub const ATTR_GUIDS: [GUID; 4] = [
    GUID::from_u128(0xb38ebf22_7b43_4e06_a72c_a40065ede38d),
    GUID::from_u128(0xe2680dc6_7fb0_417f_9974_3d21e702334c),
    GUID::from_u128(0x13879758_f1e0_4786_8ff9_87cbfc53c07e),
    GUID::from_u128(0x2abfbe20_97f3_4f73_b9d1_cb363f38a7ee),
];

pub(crate) fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

pub(crate) fn wide_z(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

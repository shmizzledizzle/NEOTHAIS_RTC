//! `regsvr32` registration: the COM class in the registry, then the TSF language profile
//! and categories. Needs an elevated prompt, since both live under HKLM.

use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegSetValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_WRITE, REG_OPTION_NON_VOLATILE,
    REG_SZ,
};
use windows::Win32::UI::Input::KeyboardAndMouse::HKL;
use windows::Win32::UI::TextServices::{
    CLSID_TF_CategoryMgr, CLSID_TF_InputProcessorProfiles, ITfCategoryMgr, ITfInputProcessorProfileMgr,
    GUID_TFCAT_DISPLAYATTRIBUTEPROVIDER, GUID_TFCAT_TIPCAP_IMMERSIVESUPPORT, GUID_TFCAT_TIPCAP_SYSTRAYSUPPORT,
    GUID_TFCAT_TIP_KEYBOARD,
};
use windows_core::{GUID, PCWSTR};

use crate::{wide, wide_z, CLSID_NEOTHAIS, DISPLAY_NAME, LANGID_JAPANESE, PROFILE_GUID};

const CATEGORIES: [GUID; 4] = [
    GUID_TFCAT_TIP_KEYBOARD,
    GUID_TFCAT_DISPLAYATTRIBUTEPROVIDER,
    GUID_TFCAT_TIPCAP_IMMERSIVESUPPORT,
    GUID_TFCAT_TIPCAP_SYSTRAYSUPPORT,
];

fn clsid_key() -> String {
    format!("Software\\Classes\\CLSID\\{{{CLSID_NEOTHAIS:?}}}")
}

fn set_string(key: HKEY, name: Option<&str>, value: &str) -> windows_core::Result<()> {
    let name_w = name.map(wide_z);
    let data: Vec<u8> = wide_z(value).iter().flat_map(|c| c.to_le_bytes()).collect();
    let name_p = name_w.as_ref().map_or(PCWSTR::null(), |n| PCWSTR(n.as_ptr()));
    unsafe { RegSetValueExW(key, name_p, None, REG_SZ, Some(&data)).ok() }
}

fn create_key(path: &str) -> windows_core::Result<HKEY> {
    let p = wide_z(path);
    let mut key = HKEY::default();
    unsafe {
        RegCreateKeyExW(HKEY_LOCAL_MACHINE, PCWSTR(p.as_ptr()), None, None, REG_OPTION_NON_VOLATILE, KEY_WRITE, None, &mut key, None)
            .ok()?;
    }
    Ok(key)
}

fn com_init() {
    // regsvr32 may or may not have initialised COM; either answer is fine.
    let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
}

pub fn register() -> windows_core::Result<()> {
    let dll = crate::dll::dll_path();
    let dll = dll.to_string_lossy();

    let key = create_key(&clsid_key())?;
    set_string(key, None, DISPLAY_NAME)?;
    unsafe { RegCloseKey(key).ok()? };
    let key = create_key(&format!("{}\\InprocServer32", clsid_key()))?;
    set_string(key, None, &dll)?;
    set_string(key, Some("ThreadingModel"), "Apartment")?;
    unsafe { RegCloseKey(key).ok()? };

    com_init();
    unsafe {
        let profiles: ITfInputProcessorProfileMgr = CoCreateInstance(&CLSID_TF_InputProcessorProfiles, None, CLSCTX_INPROC_SERVER)?;
        profiles.RegisterProfile(
            &CLSID_NEOTHAIS,
            LANGID_JAPANESE,
            &PROFILE_GUID,
            &wide(DISPLAY_NAME),
            &wide(&dll),
            0,
            HKL::default(),
            0,
            true,
            0,
        )?;
        let cats: ITfCategoryMgr = CoCreateInstance(&CLSID_TF_CategoryMgr, None, CLSCTX_INPROC_SERVER)?;
        for c in &CATEGORIES {
            cats.RegisterCategory(&CLSID_NEOTHAIS, c, &CLSID_NEOTHAIS)?;
        }
    }
    Ok(())
}

/// Best effort: removes whatever is there and reports the first failure.
pub fn unregister() -> windows_core::Result<()> {
    com_init();
    let mut first_err: Option<windows_core::Error> = None;
    let mut note = |r: windows_core::Result<()>| {
        if let Err(e) = r {
            first_err.get_or_insert(e);
        }
    };
    unsafe {
        match CoCreateInstance::<_, ITfCategoryMgr>(&CLSID_TF_CategoryMgr, None, CLSCTX_INPROC_SERVER) {
            Ok(cats) => {
                for c in &CATEGORIES {
                    let _ = cats.UnregisterCategory(&CLSID_NEOTHAIS, c, &CLSID_NEOTHAIS);
                }
            }
            Err(e) => note(Err(e)),
        }
        match CoCreateInstance::<_, ITfInputProcessorProfileMgr>(&CLSID_TF_InputProcessorProfiles, None, CLSCTX_INPROC_SERVER) {
            Ok(p) => note(p.UnregisterProfile(&CLSID_NEOTHAIS, LANGID_JAPANESE, &PROFILE_GUID, 0)),
            Err(e) => note(Err(e)),
        }
        let k = wide_z(&clsid_key());
        let _ = RegDeleteTreeW(HKEY_LOCAL_MACHINE, PCWSTR(k.as_ptr()));
    }
    first_err.map_or(Ok(()), Err)
}

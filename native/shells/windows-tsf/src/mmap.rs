//! A read-only memory-mapped file. The TIP DLL is loaded into every process that takes
//! keyboard input, so mapping the dictionary lets them all share one copy of its pages
//! instead of each reading 37 MB into private memory.

use std::path::Path;

use windows::Win32::Foundation::{CloseHandle, GENERIC_READ, HANDLE};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, GetFileSizeEx, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ, OPEN_EXISTING,
};
use windows::Win32::System::Memory::{
    CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, FILE_MAP_READ, MEMORY_MAPPED_VIEW_ADDRESS, PAGE_READONLY,
};
use windows_core::PCWSTR;

use crate::wide_z;

pub struct Mapped {
    ptr: *const u8,
    len: usize,
}

// The view is read-only and lives until Drop; sharing it between threads is safe.
unsafe impl Send for Mapped {}
unsafe impl Sync for Mapped {}

impl Mapped {
    pub fn open(path: &Path) -> windows_core::Result<Mapped> {
        let p = wide_z(&path.to_string_lossy());
        unsafe {
            let file = CreateFileW(
                PCWSTR(p.as_ptr()),
                GENERIC_READ.0,
                FILE_SHARE_READ,
                None,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )?;
            let result = (|| {
                let mut size = 0i64;
                GetFileSizeEx(file, &mut size)?;
                let mapping: HANDLE = CreateFileMappingW(file, None, PAGE_READONLY, 0, 0, PCWSTR::null())?;
                let view = MapViewOfFile(mapping, FILE_MAP_READ, 0, 0, 0);
                // The view keeps the mapping alive on its own.
                let _ = CloseHandle(mapping);
                if view.Value.is_null() {
                    return Err(windows_core::Error::from_thread());
                }
                Ok(Mapped { ptr: view.Value as *const u8, len: size as usize })
            })();
            let _ = CloseHandle(file);
            result
        }
    }
}

impl AsRef<[u8]> for Mapped {
    fn as_ref(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
    }
}

impl Drop for Mapped {
    fn drop(&mut self) {
        unsafe {
            let _ = UnmapViewOfFile(MEMORY_MAPPED_VIEW_ADDRESS { Value: self.ptr as *mut _ });
        }
    }
}

//! Virtual-key codes → engine keys.

use ja_core::{Key, Mods};
use windows::Win32::Foundation::{LPARAM, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyState, GetKeyboardState, ToUnicode, VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DOWN, VK_ESCAPE, VK_F1, VK_F12, VK_LEFT,
    VK_LWIN, VK_MENU, VK_RETURN, VK_RIGHT, VK_RWIN, VK_SHIFT, VK_SPACE, VK_TAB, VK_UP, VK_CAPITAL, VK_LSHIFT, VK_RSHIFT,
    VK_LCONTROL, VK_RCONTROL, VK_LMENU, VK_RMENU,
};

fn down(vk: VIRTUAL_KEY) -> bool {
    unsafe { GetKeyState(vk.0 as i32) as u16 & 0x8000 != 0 }
}

/// None for keys the engine never sees (bare modifiers).
pub fn translate(wparam: WPARAM, lparam: LPARAM) -> Option<(Key, Mods)> {
    let vk = VIRTUAL_KEY(wparam.0 as u16);
    if [VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN, VK_CAPITAL, VK_LSHIFT, VK_RSHIFT, VK_LCONTROL, VK_RCONTROL, VK_LMENU, VK_RMENU]
        .contains(&vk)
    {
        return None;
    }
    let mods = Mods {
        shift: down(VK_SHIFT),
        ctrl: down(VK_CONTROL),
        alt: down(VK_MENU) || down(VK_LWIN) || down(VK_RWIN),
    };
    let key = match vk {
        VK_LEFT => Key::Left,
        VK_UP => Key::Up,
        VK_RIGHT => Key::Right,
        VK_DOWN => Key::Down,
        VK_SPACE => Key::Space,
        VK_RETURN => Key::Enter,
        VK_TAB => Key::Tab,
        VK_BACK => Key::Backspace,
        VK_ESCAPE => Key::Escape,
        v if (VK_F1.0..=VK_F12.0).contains(&v.0) => Key::F((v.0 - VK_F1.0 + 1) as u8),
        v => match char_for(v, lparam) {
            Some(c) => Key::Char(c),
            None => Key::Other,
        },
    };
    Some((key, mods))
}

/// The character this key produces with the current layout and Shift/Caps state.
fn char_for(vk: VIRTUAL_KEY, lparam: LPARAM) -> Option<char> {
    let mut state = [0u8; 256];
    unsafe { GetKeyboardState(&mut state).ok()? };
    // Ctrl changes what ToUnicode returns; shortcuts are decided by `Mods`, not the char.
    state[VK_CONTROL.0 as usize] = 0;
    state[VK_LCONTROL.0 as usize] = 0;
    state[VK_RCONTROL.0 as usize] = 0;
    let scan = ((lparam.0 >> 16) & 0xFF) as u32;
    let mut buf = [0u16; 8];
    // Flag 4: do not change the keyboard state, so dead keys keep working for the app.
    let n = unsafe { ToUnicode(vk.0 as u32, scan, Some(&state), &mut buf, 4) };
    if n != 1 {
        return None;
    }
    char::from_u32(buf[0] as u32).filter(|c| !c.is_control())
}

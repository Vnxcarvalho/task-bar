//! Atalhos Win+1...Win+0 (abre/ativa o N-esimo app da barra) e Win+T (alterna entre os
//! apps abertos), como na barra do Windows.
//!
//! O Windows nao deixa registrar Win+numero com `RegisterHotKey` (o Explorer ja usa), entao
//! usamos um hook de teclado de baixo nivel. Quando o atalho e nosso, a tecla e engolida e
//! um toque "neutro" e injetado: sem isso, soltar a tecla Windows abriria o menu Iniciar.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Mutex, OnceLock};

use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    keybd_event, GetAsyncKeyState, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VK_CONTROL, VK_LWIN,
    VK_MENU, VK_RWIN, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, SetWindowsHookExW, HC_ACTION, KBDLLHOOKSTRUCT, MSG,
    WH_KEYBOARD_LL, WM_KEYDOWN, WM_SYSKEYDOWN,
};

/// O que o atalho pediu.
pub enum Hotkey {
    /// Win+1 = 0, ..., Win+0 = 9.
    Nth(usize),
    /// Win+T.
    Cycle,
}

static ENABLED: AtomicBool = AtomicBool::new(true);
static SENDER: OnceLock<Mutex<Sender<Hotkey>>> = OnceLock::new();

/// Tecla virtual sem uso, injetada para "consumir" a tecla Windows.
const VK_NEUTRAL: u8 = 0xE8;

pub fn set_enabled(on: bool) {
    ENABLED.store(on, Ordering::SeqCst);
}

fn down(vk: u16) -> bool {
    unsafe { GetAsyncKeyState(vk as i32) as u16 & 0x8000 != 0 }
}

unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32
        && ENABLED.load(Ordering::SeqCst)
        && (wparam.0 as u32 == WM_KEYDOWN || wparam.0 as u32 == WM_SYSKEYDOWN)
    {
        let k = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        let win = down(VK_LWIN.0) || down(VK_RWIN.0);
        let other_mods = down(VK_SHIFT.0) || down(VK_CONTROL.0) || down(VK_MENU.0);
        if win && !other_mods {
            let vk = k.vkCode as u8;
            let action = match vk {
                b'1'..=b'9' => Some(Hotkey::Nth((vk - b'1') as usize)),
                b'0' => Some(Hotkey::Nth(9)),
                b'T' => Some(Hotkey::Cycle),
                _ => None,
            };
            if let Some(a) = action {
                if let Some(tx) = SENDER.get() {
                    let _ = tx.lock().unwrap().send(a);
                }
                keybd_event(VK_NEUTRAL, 0, KEYBD_EVENT_FLAGS(0), 0);
                keybd_event(VK_NEUTRAL, 0, KEYEVENTF_KEYUP, 0);
                return LRESULT(1); // engole a tecla
            }
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

/// Instala o hook (numa thread propria, com laco de mensagens) e chama `handler` para cada
/// atalho, fora do hook (que precisa responder rapido).
pub fn start(handler: impl Fn(Hotkey) + Send + 'static) {
    let (tx, rx) = mpsc::channel();
    if SENDER.set(Mutex::new(tx)).is_err() {
        return; // ja iniciado
    }
    std::thread::spawn(move || {
        for h in rx {
            handler(h);
        }
    });
    std::thread::spawn(|| unsafe {
        let module = GetModuleHandleW(None).ok();
        let Ok(_hook) = SetWindowsHookExW(
            WH_KEYBOARD_LL,
            Some(hook_proc),
            module.map(|m| m.into()),
            0,
        ) else {
            return;
        };
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {}
    });
}

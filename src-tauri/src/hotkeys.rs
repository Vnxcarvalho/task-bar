//! Atalhos de teclado da barra.
//!
//! - Win+1...Win+0 (abre/ativa o N-esimo app da barra) e Win+T (alterna entre os apps
//!   abertos), como na barra do Windows. O Windows nao deixa registrar Win+numero com
//!   `RegisterHotKey` (o Explorer ja usa), entao usamos um hook de teclado de baixo nivel.
//!   Quando o atalho e nosso, a tecla e engolida e um toque "neutro" e injetado: sem isso,
//!   soltar a tecla Windows abriria o menu Iniciar.
//! - Win+Alt+V/M/N/C/Q (abre os cards): `RegisterHotKey`, que funciona com qualquer janela
//!   em foco. O hook para de receber teclas enquanto uma janela do proprio taskdock esta em
//!   foco (o card aberto, as Configuracoes), e ai apertar o atalho de novo para fechar o
//!   card nao funcionaria. Se outro programa ja tiver registrado uma das combinacoes, ela
//!   fica com o hook.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Mutex, OnceLock};

use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    keybd_event, GetAsyncKeyState, RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS,
    KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, MOD_ALT, MOD_NOREPEAT, MOD_WIN, VK_CONTROL, VK_LWIN,
    VK_MENU, VK_RWIN, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, PostThreadMessageW, SetWindowsHookExW, HC_ACTION,
    KBDLLHOOKSTRUCT, MSG, WH_KEYBOARD_LL, WM_APP, WM_HOTKEY, WM_KEYDOWN, WM_SYSKEYDOWN,
};

/// O que o atalho pediu.
pub enum Hotkey {
    /// Win+1 = 0, ..., Win+0 = 9.
    Nth(usize),
    /// Win+T.
    Cycle,
    /// Win+Alt+letra: abre o card de um widget ("volume", "media", "notif", "clock", "quick").
    Card(&'static str),
}

static ENABLED: AtomicBool = AtomicBool::new(true);
static CARDS: AtomicBool = AtomicBool::new(true);
static SENDER: OnceLock<Mutex<Sender<Hotkey>>> = OnceLock::new();
/// Thread dos atalhos (recebe WM_HOTKEY e o pedido para registrar de novo).
static THREAD: AtomicU32 = AtomicU32::new(0);
/// Combinacoes Win+Alt registradas no Windows (bit = posicao em CARD_KEYS); as outras
/// ficam com o hook.
static REGISTERED: AtomicU32 = AtomicU32::new(0);

/// Tecla virtual sem uso, injetada para "consumir" a tecla Windows.
const VK_NEUTRAL: u8 = 0xE8;
/// Pedido (para a thread dos atalhos) de registrar ou soltar os Win+Alt.
const WM_SYNC_CARDS: u32 = WM_APP + 1;

/// Win+Alt+letra -> card.
const CARD_KEYS: [(u8, &str); 5] = [
    (b'V', "volume"),
    (b'M', "media"),
    (b'N', "notif"),
    (b'C', "clock"),
    (b'Q', "quick"),
];

pub fn set_enabled(on: bool) {
    ENABLED.store(on, Ordering::SeqCst);
}

/// Win+Alt+V/M/N/C/Q (abrir os cards). Desligado, as combinacoes voltam a ser dos outros
/// programas.
pub fn set_cards(on: bool) {
    CARDS.store(on, Ordering::SeqCst);
    let t = THREAD.load(Ordering::SeqCst);
    if t != 0 {
        unsafe {
            let _ = PostThreadMessageW(t, WM_SYNC_CARDS, WPARAM(0), LPARAM(0));
        }
    }
}

fn send(h: Hotkey) {
    if let Some(tx) = SENDER.get() {
        let _ = tx.lock().unwrap().send(h);
    }
}

/// Registra (ou solta) os Win+Alt na thread atual, que e a que recebe o WM_HOTKEY.
fn sync_cards() {
    let on = CARDS.load(Ordering::SeqCst);
    let mut mask = REGISTERED.load(Ordering::SeqCst);
    for (i, (vk, _)) in CARD_KEYS.iter().enumerate() {
        let bit = 1 << i;
        unsafe {
            if on && mask & bit == 0 {
                let mods: HOT_KEY_MODIFIERS = MOD_WIN | MOD_ALT | MOD_NOREPEAT;
                if RegisterHotKey(None, i as i32 + 1, mods, *vk as u32).is_ok() {
                    mask |= bit;
                }
            } else if !on && mask & bit != 0 {
                let _ = UnregisterHotKey(None, i as i32 + 1);
                mask &= !bit;
            }
        }
    }
    REGISTERED.store(mask, Ordering::SeqCst);
}

fn down(vk: u16) -> bool {
    unsafe { GetAsyncKeyState(vk as i32) as u16 & 0x8000 != 0 }
}

unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 && (wparam.0 as u32 == WM_KEYDOWN || wparam.0 as u32 == WM_SYSKEYDOWN) {
        let k = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        let win = down(VK_LWIN.0) || down(VK_RWIN.0);
        if win && !down(VK_SHIFT.0) && !down(VK_CONTROL.0) {
            let vk = k.vkCode as u8;
            let action = if down(VK_MENU.0) {
                // So as combinacoes que o Windows nao deixou registrar.
                let registered = REGISTERED.load(Ordering::SeqCst);
                CARD_KEYS
                    .iter()
                    .enumerate()
                    .find(|(i, (key, _))| *key == vk && registered & (1 << i) == 0)
                    .filter(|_| CARDS.load(Ordering::SeqCst))
                    .map(|(_, (_, kind))| Hotkey::Card(kind))
            } else if ENABLED.load(Ordering::SeqCst) {
                match vk {
                    b'1'..=b'9' => Some(Hotkey::Nth((vk - b'1') as usize)),
                    b'0' => Some(Hotkey::Nth(9)),
                    b'T' => Some(Hotkey::Cycle),
                    _ => None,
                }
            } else {
                None
            };
            if let Some(a) = action {
                send(a);
                keybd_event(VK_NEUTRAL, 0, KEYBD_EVENT_FLAGS(0), 0);
                keybd_event(VK_NEUTRAL, 0, KEYEVENTF_KEYUP, 0);
                return LRESULT(1); // engole a tecla
            }
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

/// Instala o hook e os atalhos registrados (numa thread propria, com laco de mensagens) e
/// chama `handler` para cada atalho, fora do hook (que precisa responder rapido).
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
        THREAD.store(GetCurrentThreadId(), Ordering::SeqCst);
        sync_cards();
        let module = GetModuleHandleW(None).ok();
        let _hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), module.map(|m| m.into()), 0);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            match msg.message {
                WM_HOTKEY => {
                    let i = msg.wParam.0.wrapping_sub(1);
                    if let Some((_, kind)) = CARD_KEYS.get(i) {
                        if CARDS.load(Ordering::SeqCst) {
                            send(Hotkey::Card(kind));
                        }
                    }
                }
                WM_SYNC_CARDS => sync_cards(),
                _ => {}
            }
        }
    });
}

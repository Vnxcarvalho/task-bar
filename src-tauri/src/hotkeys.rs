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
    /// Win+Alt+letra: abre o card de um widget ("volume", "media", "notif", "clock", "quick", "clipboard", "launcher").
    Card(&'static str),
    /// Win+Alt+T: alterna "Sempre no topo" na janela ativa.
    Topmost,
    /// Win+Alt+L: move a janela ativa para o proximo monitor.
    MoveMonitor,
    /// Win+Alt+D: alterna "Nao perturbe".
    ToggleDnd,
    /// Win+Alt+K: finaliza a tarefa da janela ativa (igual Gerenciador de Tarefas).
    KillActive,
    /// Win+Alt+G: muta/desmuta o microfone globalmente.
    ToggleMic,
    /// Win+Alt+H: mostra/oculta a barra.
    ToggleDock,
    /// Win+Alt+S: abre as configuracoes do taskdock.
    OpenSettings,
    /// Win+Alt+Left/Right/P: controles de midia ("prev", "next", "toggle").
    Media(&'static str),
    /// Ctrl+Shift+V: cola texto puro (sem formatacao).
    PastePlain,
}

static ENABLED: AtomicBool = AtomicBool::new(true);
static CARDS: AtomicBool = AtomicBool::new(true);
static CLIPBOARD: AtomicBool = AtomicBool::new(true);
static EXTRA: AtomicBool = AtomicBool::new(true);
static SENDER: OnceLock<Mutex<Sender<Hotkey>>> = OnceLock::new();
/// Thread dos atalhos (recebe WM_HOTKEY e o pedido para registrar de novo).
static THREAD: AtomicU32 = AtomicU32::new(0);
/// Combinacoes Win+Alt registradas no Windows (bits 0..4 = CARD_KEYS, bit 5 = Launcher);
/// as outras ficam com o hook.
static REGISTERED: AtomicU32 = AtomicU32::new(0);

/// Tecla virtual sem uso, injetada para "consumir" a tecla Windows.
const VK_NEUTRAL: u8 = 0xE8;
/// Pedido (para a thread dos atalhos) de registrar ou soltar os Win+Alt.
const WM_SYNC_CARDS: u32 = WM_APP + 1;
const LAUNCHER_BIT: u32 = 1 << 5;
const LAUNCHER_ID: i32 = 100;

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

/// Win+V abre o historico da area de transferencia proprio do taskdock.
pub fn set_clipboard(on: bool) {
    CLIPBOARD.store(on, Ordering::SeqCst);
}

/// Atalhos extras de produtividade (Launcher, Sempre no topo, Mover monitor, Colar puro, etc.).
pub fn set_extra(on: bool) {
    EXTRA.store(on, Ordering::SeqCst);
    let t = THREAD.load(Ordering::SeqCst);
    if t != 0 {
        unsafe {
            let _ = PostThreadMessageW(t, WM_SYNC_CARDS, WPARAM(0), LPARAM(0));
        }
    }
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
    let extra = EXTRA.load(Ordering::SeqCst);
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
    // Win+Alt+Space (Launcher): registra com RegisterHotKey para fechar ao apertar de novo com o card em foco.
    unsafe {
        if extra && mask & LAUNCHER_BIT == 0 {
            let mods: HOT_KEY_MODIFIERS = MOD_WIN | MOD_ALT | MOD_NOREPEAT;
            if RegisterHotKey(None, LAUNCHER_ID, mods, 0x20).is_ok() {
                mask |= LAUNCHER_BIT;
            }
        } else if !extra && mask & LAUNCHER_BIT != 0 {
            let _ = UnregisterHotKey(None, LAUNCHER_ID);
            mask &= !LAUNCHER_BIT;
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
        // Ignora teclas injetadas pelo proprio app (ex.: Ctrl+V sintetico).
        if (k.flags.0 & 0x10) != 0 {
            return CallNextHookEx(None, code, wparam, lparam);
        }
        let vk = k.vkCode as u8;
        let win = down(VK_LWIN.0) || down(VK_RWIN.0);
        let alt = down(VK_MENU.0);
        let shift = down(VK_SHIFT.0);
        let ctrl = down(VK_CONTROL.0);

        // Ctrl+Shift+V: colar texto puro (sem formatacao).
        if !win && !alt && ctrl && shift && vk == b'V' && EXTRA.load(Ordering::SeqCst) {
            send(Hotkey::PastePlain);
            return LRESULT(1);
        }

        if win && !shift && !ctrl {
            let action = if alt {
                // So as combinacoes que o Windows nao deixou registrar.
                let registered = REGISTERED.load(Ordering::SeqCst);
                let card = CARD_KEYS
                    .iter()
                    .enumerate()
                    .find(|(i, (key, _))| *key == vk && registered & (1 << i) == 0)
                    .filter(|_| CARDS.load(Ordering::SeqCst))
                    .map(|(_, (_, kind))| Hotkey::Card(kind));
                card.or_else(|| {
                    if !EXTRA.load(Ordering::SeqCst) {
                        return None;
                    }
                    match vk {
                        0x20 if registered & LAUNCHER_BIT == 0 => Some(Hotkey::Card("launcher")),
                        b'T' => Some(Hotkey::Topmost),
                        b'L' => Some(Hotkey::MoveMonitor),
                        b'D' => Some(Hotkey::ToggleDnd),
                        b'K' => Some(Hotkey::KillActive),
                        b'G' => Some(Hotkey::ToggleMic),
                        b'H' => Some(Hotkey::ToggleDock),
                        b'S' => Some(Hotkey::OpenSettings),
                        0x25 => Some(Hotkey::Media("prev")),
                        0x27 => Some(Hotkey::Media("next")),
                        b'P' => Some(Hotkey::Media("toggle")),
                        _ => None,
                    }
                })
            } else if vk == b'V' && CLIPBOARD.load(Ordering::SeqCst) {
                Some(Hotkey::Card("clipboard"))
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
                    if msg.wParam.0 as i32 == LAUNCHER_ID {
                        if EXTRA.load(Ordering::SeqCst) {
                            send(Hotkey::Card("launcher"));
                        }
                    } else {
                        let i = msg.wParam.0.wrapping_sub(1);
                        if let Some((_, kind)) = CARD_KEYS.get(i) {
                            if CARDS.load(Ordering::SeqCst) {
                                send(Hotkey::Card(kind));
                            }
                        }
                    }
                }
                WM_SYNC_CARDS => sync_cards(),
                _ => {}
            }
        }
    });
}

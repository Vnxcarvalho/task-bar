//! Substitui a barra de tarefas nativa pelo dock.
//!
//! Como funciona:
//! 1. coloca a barra nativa em "ocultar automaticamente" (`ABM_SETSTATE`) - sem isso ela
//!    continua reservando espaco na tela mesmo escondida;
//! 2. esconde a janela dela (`Shell_TrayWnd`);
//! 3. registra uma faixa propria (AppBar) na base da tela, para que janelas maximizadas
//!    parem acima do dock.
//!
//! Tudo e reversivel. Antes de mexer, o estado original vai para `taskbar-state.json`;
//! ele so e apagado depois de restaurar. Se o app morrer sem restaurar, um processo
//! "vigia" (`--watchdog`) devolve a barra, e `taskdock.exe --restore-taskbar` faz o mesmo na mao.

use std::ffi::c_void;
use std::mem::size_of;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use windows::core::w;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::System::Threading::{
    OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE,
};
use windows::Win32::UI::Shell::{
    DefSubclassProc, SHAppBarMessage, SetWindowSubclass, ABE_BOTTOM, ABE_TOP, ABM_GETSTATE, ABM_NEW,
    ABM_QUERYPOS, ABM_REMOVE, ABM_SETPOS, ABM_SETSTATE, ABN_POSCHANGED, ABS_AUTOHIDE, APPBARDATA,
};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowExW, GetShellWindow, GetWindowRect, GetWindowThreadProcessId, IsWindowVisible,
    RegisterWindowMessageW, ShowWindow, SW_HIDE, SW_SHOW, WM_ENDSESSION,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Este processo escondeu a barra e ainda nao restaurou?
static ENGAGED: AtomicBool = AtomicBool::new(false);
static WATCHDOG_STARTED: AtomicBool = AtomicBool::new(false);
/// Faixas registradas: (hwnd da barra, ultima reserva, retangulo final aceito pelo Windows).
type ReserveKey = (i32, i32, i32, i32, i32, bool);
static BARS: Mutex<Vec<(isize, Option<ReserveKey>, Option<RECT>)>> = Mutex::new(Vec::new());
/// Callback message para AppBar (ABN_POSCHANGED).
static APPBAR_MSG: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
/// O Windows mudou a area de trabalho / outra AppBar (barra nativa movida/redimensionada).
static APPBAR_DIRTY: AtomicBool = AtomicBool::new(false);
/// Esconder a barra nativa de vez (true) ou so deixa-la em "ocultar automaticamente"
/// (false: ela aparece ao encostar o mouse na borda).
static HIDE_NATIVE: AtomicBool = AtomicBool::new(true);

#[derive(Serialize, Deserialize)]
struct Saved {
    /// A barra ja estava em "ocultar automaticamente" antes de nos?
    autohide: bool,
    /// Quem escondeu (para um vigia antigo nao desfazer o trabalho de uma instancia nova).
    owner_pid: u32,
}

fn state_path(dir: &Path) -> PathBuf {
    dir.join("taskbar-state.json")
}

fn load_saved(dir: &Path) -> Option<Saved> {
    std::fs::read_to_string(state_path(dir))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

// ---------------------------------------------------------------------------
// Barra nativa
// ---------------------------------------------------------------------------

/// A barra de tarefas REAL do monitor principal.
///
/// Nao basta `FindWindow("Shell_TrayWnd")`: outros programas (ex.: substitutos de barra)
/// criam janelas "falsas" com esse mesmo nome. A verdadeira pertence ao processo do shell,
/// o dono da janela da area de trabalho (`Progman`).
fn taskbar_hwnd() -> Option<HWND> {
    unsafe {
        let mut shell_pid = 0u32;
        let shell = GetShellWindow();
        if !shell.is_invalid() {
            GetWindowThreadProcessId(shell, Some(&mut shell_pid));
        }

        let mut first: Option<HWND> = None;
        let mut prev: Option<HWND> = None;
        while let Ok(h) = FindWindowExW(None, prev, w!("Shell_TrayWnd"), None) {
            let mut pid = 0u32;
            GetWindowThreadProcessId(h, Some(&mut pid));
            if shell_pid != 0 && pid == shell_pid {
                return Some(h);
            }
            first.get_or_insert(h);
            prev = Some(h);
        }
        // Sem shell identificavel: melhor tentar a primeira do que nada.
        if shell_pid == 0 {
            first
        } else {
            None
        }
    }
}

/// Barras dos monitores secundarios (`Shell_SecondaryTrayWnd`) do shell de verdade.
fn secondary_taskbars() -> Vec<HWND> {
    let mut out = Vec::new();
    unsafe {
        let mut shell_pid = 0u32;
        let shell = GetShellWindow();
        if !shell.is_invalid() {
            GetWindowThreadProcessId(shell, Some(&mut shell_pid));
        }
        let mut prev: Option<HWND> = None;
        while let Ok(h) = FindWindowExW(None, prev, w!("Shell_SecondaryTrayWnd"), None) {
            let mut pid = 0u32;
            GetWindowThreadProcessId(h, Some(&mut pid));
            if shell_pid == 0 || pid == shell_pid {
                out.push(h);
            }
            prev = Some(h);
        }
    }
    out
}

fn appbar_data() -> APPBARDATA {
    APPBARDATA {
        cbSize: size_of::<APPBARDATA>() as u32,
        ..Default::default()
    }
}

fn appbar_state() -> u32 {
    let mut abd = appbar_data();
    unsafe { SHAppBarMessage(ABM_GETSTATE, &mut abd) as u32 }
}

fn set_appbar_state(state: u32) {
    let mut abd = appbar_data();
    if let Some(h) = taskbar_hwnd() {
        abd.hWnd = h;
    }
    abd.lParam = LPARAM(state as isize);
    unsafe {
        SHAppBarMessage(ABM_SETSTATE, &mut abd);
    }
}

/// Mostra/esconde a barra do Windows em todos os monitores.
fn set_taskbar_visible(visible: bool) {
    let all = taskbar_hwnd().into_iter().chain(secondary_taskbars());
    for h in all {
        unsafe {
            let _ = ShowWindow(h, if visible { SW_SHOW } else { SW_HIDE });
        }
    }
}

/// Esconde a barra nativa. Se sobrou um estado de uma sessao anterior que nao
/// restaurou, restaura primeiro (para nao "perder" o estado original do usuario).
pub fn engage(dir: &Path) {
    if load_saved(dir).is_some() {
        release(dir, None);
    }
    let state = appbar_state();
    let saved = Saved {
        autohide: state & ABS_AUTOHIDE != 0,
        owner_pid: std::process::id(),
    };
    if std::fs::create_dir_all(dir).is_ok() {
        if let Ok(json) = serde_json::to_string(&saved) {
            let _ = std::fs::write(state_path(dir), json);
        }
    }
    ENGAGED.store(true, Ordering::SeqCst);
    set_appbar_state(state | ABS_AUTOHIDE);
    if HIDE_NATIVE.load(Ordering::SeqCst) {
        set_taskbar_visible(false);
    }
}

/// "hidden" (true) ou "autohide" (false). Aplica na hora se a barra ja foi substituida.
pub fn set_hide_native(hide: bool) {
    HIDE_NATIVE.store(hide, Ordering::SeqCst);
    if ENGAGED.load(Ordering::SeqCst) {
        set_taskbar_visible(!hide);
    }
}

/// Devolve a barra nativa. Pode ser chamada varias vezes sem problema.
///
/// `only_owner`: o vigia passa o PID que ele observava; se o estado salvo pertence a
/// outra instancia (mais nova), nao mexe.
pub fn release(dir: &Path, only_owner: Option<u32>) {
    let saved = load_saved(dir);
    if let (Some(owner), Some(s)) = (only_owner, saved.as_ref()) {
        if s.owner_pid != owner {
            return;
        }
    }
    set_taskbar_visible(true);
    if let Some(s) = saved {
        let state = appbar_state();
        set_appbar_state(if s.autohide {
            state | ABS_AUTOHIDE
        } else {
            state & !ABS_AUTOHIDE
        });
        let _ = std::fs::remove_file(state_path(dir));
    }
    ENGAGED.store(false, Ordering::SeqCst);
}

/// Restaura so se ESTE processo tiver escondido a barra (usado no panic e na saida).
pub fn release_if_engaged(dir: &Path) {
    if ENGAGED.load(Ordering::SeqCst) {
        release(dir, None);
    }
}

/// Chamada periodicamente: se o Explorer reapareceu com a barra (hover na borda,
/// app piscando, Explorer reiniciado), esconde de novo.
pub fn enforce() {
    if HIDE_NATIVE.load(Ordering::SeqCst) {
        for h in taskbar_hwnd().into_iter().chain(secondary_taskbars()) {
            unsafe {
                if IsWindowVisible(h).as_bool() {
                    let _ = ShowWindow(h, SW_HIDE);
                }
            }
        }
    }
    let state = appbar_state();
    if state & ABS_AUTOHIDE == 0 {
        set_appbar_state(state | ABS_AUTOHIDE);
    }
}

// ---------------------------------------------------------------------------
// Coexistencia com a barra nativa do Windows (1 ou varios monitores)
// ---------------------------------------------------------------------------

/// Retangulos fisicos de todas as barras de tarefas do Windows atualmente visiveis
/// (principal e secundarias), quando a barra nativa NAO esta em auto-ocultar.
pub fn native_taskbar_rects() -> Vec<RECT> {
    if appbar_state() & ABS_AUTOHIDE != 0 {
        return Vec::new();
    }
    let mut out = Vec::new();
    for h in taskbar_hwnd().into_iter().chain(secondary_taskbars()) {
        unsafe {
            if !IsWindowVisible(h).as_bool() {
                continue;
            }
            let mut r = RECT::default();
            if GetWindowRect(h, &mut r).is_ok() && r.right > r.left && r.bottom > r.top {
                out.push(r);
            }
        }
    }
    out
}

/// Area disponivel do monitor `mon`. Quando `exclude_native` e true (usando o taskdock junto
/// com a barra do Windows), desconta a barra nativa daquele monitor (principal ou secundario)
/// sem depender do `rcWork` (que ja inclui a nossa propria AppBar e causaria deslocamento).
pub fn available_monitor_rect(mon: RECT, exclude_native: bool) -> RECT {
    let mut area = mon;
    if !exclude_native {
        return area;
    }
    let mw = (mon.right - mon.left).max(1);
    let mh = (mon.bottom - mon.top).max(1);
    for tb in native_taskbar_rects() {
        let cx = (tb.left + tb.right) / 2;
        let cy = (tb.top + tb.bottom) / 2;
        if cx < mon.left || cx >= mon.right || cy < mon.top || cy >= mon.bottom {
            continue;
        }
        let tw = tb.right - tb.left;
        let th = tb.bottom - tb.top;
        if tw >= th {
            // Barra horizontal (embaixo ou em cima)
            if cy >= mon.top + mh / 2 {
                area.bottom = area.bottom.min(tb.top);
            } else {
                area.top = area.top.max(tb.bottom);
            }
        } else {
            // Barra vertical (esquerda ou direita)
            if cx < mon.left + mw / 2 {
                area.left = area.left.max(tb.right);
            } else {
                area.right = area.right.min(tb.left);
            }
        }
    }
    if area.right <= area.left || area.bottom <= area.top {
        mon
    } else {
        area
    }
}

// ---------------------------------------------------------------------------
// Faixa reservada (AppBar) para o dock
// ---------------------------------------------------------------------------

fn appbar_callback_msg() -> u32 {
    let cur = APPBAR_MSG.load(Ordering::Relaxed);
    if cur != 0 {
        return cur;
    }
    let msg = unsafe { RegisterWindowMessageW(w!("taskdock_appbar")) };
    APPBAR_MSG.store(msg, Ordering::Relaxed);
    msg
}

/// Consome o aviso de que o Windows mudou alguma AppBar / barra nativa (ABN_POSCHANGED).
pub fn take_appbar_dirty() -> bool {
    APPBAR_DIRTY.swap(false, Ordering::SeqCst)
}

/// Forca recalculo de todas as faixas reservadas na proxima chamada a `reserve`.
pub fn invalidate_reserves() {
    let mut bars = BARS.lock().unwrap();
    for (_, last, _) in bars.iter_mut() {
        *last = None;
    }
}

/// Reserva `strip` pixels na base (ou no topo, `top`) da area `area` do monitor.
/// Devolve o retangulo final onde a barra deve ficar (evitando sobrepor a barra nativa ou
/// outras AppBars, inclusive em monitores secundarios).
pub fn reserve(hwnd: isize, area: RECT, strip: i32, top: bool) -> RECT {
    let fallback = if top {
        RECT {
            left: area.left,
            top: area.top,
            right: area.right,
            bottom: area.top + strip,
        }
    } else {
        RECT {
            left: area.left,
            top: area.bottom - strip,
            right: area.right,
            bottom: area.bottom,
        }
    };
    let key = (area.left, area.top, area.right, area.bottom, strip, top);
    let is_new = {
        let mut bars = BARS.lock().unwrap();
        match bars.iter_mut().find(|(h, _, _)| *h == hwnd) {
            Some((_, last, Some(rc))) if *last == Some(key) => return *rc, // nada mudou
            Some((_, last, _)) => {
                *last = Some(key);
                false
            }
            None => {
                bars.push((hwnd, Some(key), None));
                true
            }
        }
    };

    let mut abd = appbar_data();
    abd.hWnd = HWND(hwnd as *mut c_void);
    abd.uCallbackMessage = appbar_callback_msg();
    abd.uEdge = if top { ABE_TOP } else { ABE_BOTTOM };
    let final_rc = unsafe {
        if is_new {
            SHAppBarMessage(ABM_NEW, &mut abd);
        }
        abd.rc = fallback;
        SHAppBarMessage(ABM_QUERYPOS, &mut abd);
        // Garante que nao sobreponha a barra nativa (ex.: Shell_SecondaryTrayWnd no Win11
        // nem sempre e descontada pelo ABM_QUERYPOS em monitores secundarios).
        abd.rc.left = abd.rc.left.max(area.left);
        abd.rc.right = abd.rc.right.min(area.right);
        if top {
            abd.rc.top = abd.rc.top.max(area.top);
            abd.rc.bottom = abd.rc.top + strip;
        } else {
            abd.rc.bottom = abd.rc.bottom.min(area.bottom);
            abd.rc.top = abd.rc.bottom - strip;
        }
        SHAppBarMessage(ABM_SETPOS, &mut abd);
        if abd.rc.right > abd.rc.left && abd.rc.bottom > abd.rc.top {
            abd.rc
        } else {
            fallback
        }
    };

    if let Some((_, _, saved)) = BARS.lock().unwrap().iter_mut().find(|(h, _, _)| *h == hwnd) {
        *saved = Some(final_rc);
    }
    final_rc
}

pub fn unreserve(hwnd: isize) {
    let registered = {
        let mut bars = BARS.lock().unwrap();
        let before = bars.len();
        bars.retain(|(h, _, _)| *h != hwnd);
        bars.len() != before
    };
    if registered {
        let mut abd = appbar_data();
        abd.hWnd = HWND(hwnd as *mut c_void);
        unsafe {
            SHAppBarMessage(ABM_REMOVE, &mut abd);
        }
    }
}

// ---------------------------------------------------------------------------
// Rede de seguranca
// ---------------------------------------------------------------------------

/// Sobe um processo vigia: quando este app morrer (por qualquer motivo, inclusive
/// "Finalizar tarefa"), ele devolve a barra. So sobe um por execucao.
pub fn spawn_watchdog() {
    if WATCHDOG_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    // `cmd /C start /B` deixa o vigia orfao (o pai, cmd, termina na hora). Assim ele nao
    // entra na "arvore de processos" do taskdock e sobrevive ao "Finalizar tarefa".
    let _ = Command::new("cmd")
        .creation_flags(CREATE_NO_WINDOW)
        .raw_arg(format!(
            "/C start \"\" /B \"{}\" --watchdog {}",
            exe.display(),
            std::process::id()
        ))
        .spawn();
}

/// Corpo do processo vigia (`taskdock.exe --watchdog <pid>`).
pub fn run_watchdog(parent_pid: u32, dir: &Path) {
    unsafe {
        if let Ok(h) = OpenProcess(PROCESS_SYNCHRONIZE, false, parent_pid) {
            WaitForSingleObject(h, INFINITE);
        }
    }
    release(dir, Some(parent_pid));
}

unsafe extern "system" fn session_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    _data: usize,
) -> LRESULT {
    // Logoff / desligar / reiniciar: devolve a barra antes de o Windows nos encerrar.
    if msg == WM_ENDSESSION && wparam.0 != 0 {
        release_if_engaged(&crate::config::config_dir());
    }
    let cb = APPBAR_MSG.load(Ordering::Relaxed);
    if cb != 0 && msg == cb && wparam.0 as u32 == ABN_POSCHANGED {
        APPBAR_DIRTY.store(true, Ordering::SeqCst);
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

/// Observa o fim da sessao do Windows e mudancas de AppBar na janela do dock (thread principal).
pub fn watch_session_end(hwnd: isize) {
    let _ = appbar_callback_msg();
    unsafe {
        let _ = SetWindowSubclass(HWND(hwnd as *mut c_void), Some(session_proc), 1, 0);
    }
}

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
    DefSubclassProc, SHAppBarMessage, SetWindowSubclass, ABE_BOTTOM, ABM_GETSTATE, ABM_NEW,
    ABM_QUERYPOS, ABM_REMOVE, ABM_SETPOS, ABM_SETSTATE, ABS_AUTOHIDE, APPBARDATA,
};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowExW, GetShellWindow, GetWindowThreadProcessId, IsWindowVisible,
    RegisterWindowMessageW, ShowWindow, SW_HIDE, SW_SHOW, WM_ENDSESSION,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Este processo escondeu a barra e ainda nao restaurou?
static ENGAGED: AtomicBool = AtomicBool::new(false);
static WATCHDOG_STARTED: AtomicBool = AtomicBool::new(false);
static BAR_REGISTERED: AtomicBool = AtomicBool::new(false);
static LAST_RESERVE: Mutex<Option<(i32, i32, i32, i32)>> = Mutex::new(None);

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

fn set_taskbar_visible(visible: bool) {
    if let Some(h) = taskbar_hwnd() {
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
    set_taskbar_visible(false);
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
    if let Some(h) = taskbar_hwnd() {
        unsafe {
            if IsWindowVisible(h).as_bool() {
                let _ = ShowWindow(h, SW_HIDE);
            }
        }
    }
    let state = appbar_state();
    if state & ABS_AUTOHIDE == 0 {
        set_appbar_state(state | ABS_AUTOHIDE);
    }
}

// ---------------------------------------------------------------------------
// Faixa reservada (AppBar) para o dock
// ---------------------------------------------------------------------------

/// Reserva `strip` pixels na base do monitor (`area` = retangulo fisico do monitor).
pub fn reserve(hwnd: isize, area: RECT, strip: i32) {
    let key = (area.left, area.top, area.right, area.bottom);
    {
        let mut last = LAST_RESERVE.lock().unwrap();
        if *last == Some(key) && BAR_REGISTERED.load(Ordering::SeqCst) {
            return; // nada mudou
        }
        *last = Some(key);
    }

    let mut abd = appbar_data();
    abd.hWnd = HWND(hwnd as *mut c_void);
    abd.uCallbackMessage = unsafe { RegisterWindowMessageW(w!("taskdock_appbar")) };
    abd.uEdge = ABE_BOTTOM;
    unsafe {
        if !BAR_REGISTERED.swap(true, Ordering::SeqCst) {
            SHAppBarMessage(ABM_NEW, &mut abd);
        }
        abd.rc = RECT {
            left: area.left,
            top: area.bottom - strip,
            right: area.right,
            bottom: area.bottom,
        };
        SHAppBarMessage(ABM_QUERYPOS, &mut abd);
        abd.rc.top = abd.rc.bottom - strip;
        SHAppBarMessage(ABM_SETPOS, &mut abd);
    }
}

pub fn unreserve(hwnd: isize) {
    if BAR_REGISTERED.swap(false, Ordering::SeqCst) {
        let mut abd = appbar_data();
        abd.hWnd = HWND(hwnd as *mut c_void);
        unsafe {
            SHAppBarMessage(ABM_REMOVE, &mut abd);
        }
    }
    *LAST_RESERVE.lock().unwrap() = None;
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
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

/// Observa o fim da sessao do Windows na janela do dock (chamar na thread principal).
pub fn watch_session_end(hwnd: isize) {
    unsafe {
        let _ = SetWindowSubclass(HWND(hwnd as *mut c_void), Some(session_proc), 1, 0);
    }
}

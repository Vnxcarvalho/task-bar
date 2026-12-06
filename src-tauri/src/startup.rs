//! "Abrir com o Windows": um valor em HKCU\Software\Microsoft\Windows\CurrentVersion\Run.

use std::os::windows::process::CommandExt;
use std::process::Command;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const VALUE: &str = "taskdock";

fn reg(args: &[&str]) -> bool {
    Command::new("reg.exe")
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .is_ok_and(|o| o.status.success())
}

/// O taskdock esta configurado para abrir com o Windows?
pub fn enabled() -> bool {
    reg(&["query", RUN_KEY, "/v", VALUE])
}

/// Liga/desliga a abertura com o Windows (aponta para o executavel atual).
pub fn set(on: bool) -> bool {
    if on {
        let Ok(exe) = std::env::current_exe() else {
            return false;
        };
        let data = format!("\"{}\"", exe.display());
        reg(&["add", RUN_KEY, "/v", VALUE, "/t", "REG_SZ", "/d", &data, "/f"])
    } else {
        reg(&["delete", RUN_KEY, "/v", VALUE, "/f"])
    }
}

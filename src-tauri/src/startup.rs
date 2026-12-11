//! "Abrir com o Windows": um valor em HKCU\Software\Microsoft\Windows\CurrentVersion\Run.
//! Usa diretamente a API nativa do registro (`advapi32`) sem abrir `reg.exe`.

use std::ffi::c_void;

const HKEY_CURRENT_USER: isize = 0x8000_0001u32 as i32 as isize;
const KEY_QUERY_VALUE: u32 = 0x0001;
const KEY_SET_VALUE: u32 = 0x0002;
const REG_SZ: u32 = 1;
const RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const VALUE_NAME: &str = "Dockia";
/// Nome do valor ate a 0.3.12, quando o app se chamava taskdock.
const OLD_VALUE_NAME: &str = "taskdock";

#[link(name = "advapi32")]
extern "system" {
    fn RegOpenKeyExW(hkey: isize, subkey: *const u16, options: u32, sam: u32, out: *mut isize) -> i32;
    fn RegQueryValueExW(
        hkey: isize,
        name: *const u16,
        reserved: *mut u32,
        out_type: *mut u32,
        data: *mut u8,
        data_len: *mut u32,
    ) -> i32;
    fn RegSetValueExW(
        hkey: isize,
        name: *const u16,
        reserved: u32,
        val_type: u32,
        data: *const u8,
        data_len: u32,
    ) -> i32;
    fn RegDeleteValueW(hkey: isize, name: *const u16) -> i32;
    fn RegCloseKey(hkey: isize) -> i32;
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// O Dockia esta configurado para abrir com o Windows?
pub fn enabled() -> bool {
    has_value(VALUE_NAME)
}

fn has_value(name: &str) -> bool {
    let sub = wide(RUN_SUBKEY);
    let val = wide(name);
    let mut hkey: isize = 0;
    unsafe {
        if RegOpenKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, KEY_QUERY_VALUE, &mut hkey) != 0 {
            return false;
        }
        let mut len: u32 = 0;
        let ok = RegQueryValueExW(
            hkey,
            val.as_ptr(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut len,
        ) == 0;
        let _ = RegCloseKey(hkey);
        ok
    }
}

/// Liga/desliga a abertura com o Windows (aponta para o executavel atual).
pub fn set(on: bool) -> bool {
    let sub = wide(RUN_SUBKEY);
    let val = wide(VALUE_NAME);
    let mut hkey: isize = 0;
    unsafe {
        if RegOpenKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, KEY_SET_VALUE, &mut hkey) != 0 {
            return false;
        }
        let ok = if on {
            let Some(exe) = std::env::current_exe().ok() else {
                let _ = RegCloseKey(hkey);
                return false;
            };
            let data = wide(&format!("\"{}\"", exe.display()));
            RegSetValueExW(
                hkey,
                val.as_ptr(),
                0,
                REG_SZ,
                data.as_ptr() as *const u8,
                (data.len() * 2) as u32,
            ) == 0
        } else {
            let st = RegDeleteValueW(hkey, val.as_ptr());
            st == 0 || st == 2 // ERROR_FILE_NOT_FOUND = ja estava desligado
        };
        let _ = RegCloseKey(hkey);
        ok
    }
}

/// O app se chamava taskdock: se o valor antigo ainda existe (versao portatil, que nao passa
/// pelo instalador), troca pelo novo apontando para este .exe. Fora do modo de
/// desenvolvimento, para o `npm run dev` nao sequestrar o "abrir com o Windows" do instalado.
pub fn migrate() {
    if cfg!(debug_assertions) || !has_value(OLD_VALUE_NAME) {
        return;
    }
    if set(true) {
        let sub = wide(RUN_SUBKEY);
        let val = wide(OLD_VALUE_NAME);
        let mut hkey: isize = 0;
        unsafe {
            if RegOpenKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, KEY_SET_VALUE, &mut hkey) == 0 {
                let _ = RegDeleteValueW(hkey, val.as_ptr());
                let _ = RegCloseKey(hkey);
            }
        }
    }
}

#[allow(dead_code)]
fn _keep(_: *const c_void) {}

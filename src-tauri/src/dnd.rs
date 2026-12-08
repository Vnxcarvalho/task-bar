//! "Nao perturbe" do Windows (o mesmo da central de notificacoes).
//!
//! O Windows nao tem API publica para isso: o estado fica num "WNF state"
//! (WNF_SHEL_QUIETHOURS_ACTIVE_PROFILE_CHANGED), que a propria central le e grava.
//! 0 = desligado; 1 = so prioridade (o "Nao perturbe" do Windows 11); 2 = so alarmes.

use std::ffi::c_void;

const WNF_QUIET_HOURS: u64 = 0x0D83_063E_A3BF_1C75;

#[link(name = "ntdll")]
extern "system" {
    fn NtQueryWnfStateData(
        name: *const u64,
        type_id: *const c_void,
        scope: *const c_void,
        stamp: *mut u32,
        buffer: *mut c_void,
        size: *mut u32,
    ) -> i32;
    fn NtUpdateWnfStateData(
        name: *const u64,
        buffer: *const c_void,
        length: u32,
        type_id: *const c_void,
        scope: *const c_void,
        stamp: u32,
        check_stamp: u32,
    ) -> i32;
}

/// Ligado? `None` se nao deu para ler.
pub fn get() -> Option<bool> {
    let mut value: u32 = 0;
    let mut size: u32 = 4;
    let mut stamp: u32 = 0;
    let status = unsafe {
        NtQueryWnfStateData(
            &WNF_QUIET_HOURS,
            std::ptr::null(),
            std::ptr::null(),
            &mut stamp,
            &mut value as *mut u32 as *mut c_void,
            &mut size,
        )
    };
    (status == 0 && size >= 4).then_some(value != 0)
}

/// Liga ou desliga. Devolve o estado lido depois (o que o Windows aceitou).
pub fn set(on: bool) -> Option<bool> {
    let value: u32 = if on { 1 } else { 0 };
    unsafe {
        NtUpdateWnfStateData(
            &WNF_QUIET_HOURS,
            &value as *const u32 as *const c_void,
            4,
            std::ptr::null(),
            std::ptr::null(),
            0,
            0,
        );
    }
    get()
}

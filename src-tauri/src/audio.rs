//! Saida de audio (fone, caixa, HDMI...) e mixer por app, para o card de ajustes do volume.
//! Roda numa thread MTA (ver `extras::in_mta`).

use serde::Serialize;
use windows::core::{Interface, GUID, HSTRING, PCWSTR};
use windows::Win32::Foundation::PROPERTYKEY;
use windows::Win32::Media::Audio::{
    eCommunications, eConsole, eMultimedia, eRender, AudioSessionStateExpired, IAudioSessionControl2,
    IAudioSessionManager2, IMMDevice, IMMDeviceEnumerator, ISimpleAudioVolume, MMDeviceEnumerator,
    DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_ALL, STGM_READ};

#[derive(Serialize, Clone, Debug)]
pub struct Output {
    pub id: String,
    pub name: String,
    pub default: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct AppVolume {
    pub pid: u32,
    pub name: String,
    pub exe: Option<String>,
    pub volume: u8,
    pub muted: bool,
}

/// PKEY_Device_FriendlyName ("Fones de ouvido (Realtek)").
const FRIENDLY_NAME: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0),
    pid: 14,
};

fn enumerator() -> Option<IMMDeviceEnumerator> {
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok() }
}

fn device_id(d: &IMMDevice) -> Option<String> {
    unsafe {
        let p = d.GetId().ok()?;
        let s = p.to_string().ok();
        CoTaskMemFree(Some(p.0 as *const _));
        s
    }
}

fn device_name(d: &IMMDevice) -> Option<String> {
    unsafe {
        let store = d.OpenPropertyStore(STGM_READ).ok()?;
        let v = store.GetValue(&FRIENDLY_NAME).ok()?;
        let s = v.to_string();
        (!s.is_empty()).then_some(s)
    }
}

/// Saidas de som ativas, a padrao marcada.
pub fn outputs() -> Vec<Output> {
    let Some(en) = enumerator() else { return Vec::new() };
    unsafe {
        let def = en.GetDefaultAudioEndpoint(eRender, eConsole).ok().and_then(|d| device_id(&d));
        let Ok(list) = en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) else { return Vec::new() };
        let mut out = Vec::new();
        for i in 0..list.GetCount().unwrap_or(0) {
            let Ok(d) = list.Item(i) else { continue };
            let Some(id) = device_id(&d) else { continue };
            let name = device_name(&d).unwrap_or_else(|| id.clone());
            out.push(Output { default: def.as_deref() == Some(id.as_str()), id, name });
        }
        out
    }
}

/// IPolicyConfig (nao documentada, mas e a que o proprio Windows e os apps de troca de saida
/// usam desde o Vista). So o metodo SetDefaultEndpoint, pela posicao na tabela (vtable).
const CLSID_POLICY_CONFIG: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);
const IID_POLICY_CONFIG: GUID = GUID::from_u128(0xf8679f50_850a_41cf_9c72_430f290290c8);

/// Torna `id` a saida padrao (para todos os papeis: midia, jogos, chamadas).
pub fn set_output(id: &str) -> bool {
    use windows::core::IUnknown;
    unsafe {
        let Ok(unk) = CoCreateInstance::<_, IUnknown>(&CLSID_POLICY_CONFIG, None, CLSCTX_ALL) else {
            return false;
        };
        let mut raw = std::ptr::null_mut();
        if unk.query(&IID_POLICY_CONFIG, &mut raw).is_err() || raw.is_null() {
            return false;
        }
        // IUnknown (3) + GetMixFormat, GetDeviceFormat, ResetDeviceFormat, SetDeviceFormat,
        // GetProcessingPeriod, SetProcessingPeriod, GetShareMode, SetShareMode,
        // GetPropertyValue, SetPropertyValue (10) -> SetDefaultEndpoint e o 14o (indice 13).
        type SetDefault = unsafe extern "system" fn(*mut core::ffi::c_void, PCWSTR, i32) -> windows::core::HRESULT;
        type Release = unsafe extern "system" fn(*mut core::ffi::c_void) -> u32;
        let vtbl = *(raw as *const *const usize);
        let set: SetDefault = std::mem::transmute(*vtbl.add(13));
        let release: Release = std::mem::transmute(*vtbl.add(2));
        let wid = HSTRING::from(id);
        let mut ok = true;
        for role in [eConsole, eMultimedia, eCommunications] {
            ok &= set(raw, PCWSTR(wid.as_ptr()), role.0).is_ok();
        }
        release(raw);
        ok
    }
}

/// Sessoes de audio (as do Mixer de Volume) da saida padrao: (pid, volume).
fn sessions() -> Vec<(u32, ISimpleAudioVolume)> {
    let mut out = Vec::new();
    let Some(en) = enumerator() else { return out };
    unsafe {
        let Ok(dev) = en.GetDefaultAudioEndpoint(eRender, eConsole) else { return out };
        let Ok(mgr) = dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { return out };
        let Ok(list) = mgr.GetSessionEnumerator() else { return out };
        for i in 0..list.GetCount().unwrap_or(0) {
            let Ok(ctl) = list.GetSession(i) else { continue };
            if ctl.GetState().is_ok_and(|s| s == AudioSessionStateExpired) {
                continue;
            }
            let Ok(ctl2) = ctl.cast::<IAudioSessionControl2>() else { continue };
            // Sons do sistema (pid 0) ficam de fora, como no card do Windows.
            let pid = ctl2.GetProcessId().unwrap_or(0);
            if pid == 0 || ctl2.IsSystemSoundsSession().0 == 0 {
                continue;
            }
            if let Ok(v) = ctl.cast::<ISimpleAudioVolume>() {
                out.push((pid, v));
            }
        }
    }
    out
}

/// Apps com som na saida padrao (um por exe: as varias sessoes do navegador viram uma).
pub fn apps() -> Vec<AppVolume> {
    let mut out: Vec<AppVolume> = Vec::new();
    for (pid, v) in sessions() {
        let exe = crate::sys::process_exe(pid);
        let key = exe.as_deref().map(str::to_lowercase);
        if key.is_some() && out.iter().any(|a| a.exe.as_deref().map(str::to_lowercase) == key) {
            continue;
        }
        let (volume, muted) = unsafe {
            (
                (v.GetMasterVolume().unwrap_or(1.0) * 100.0).round() as u8,
                v.GetMute().map(|m| m.as_bool()).unwrap_or(false),
            )
        };
        let name = exe
            .as_deref()
            .and_then(crate::sys::file_description)
            .or_else(|| {
                exe.as_deref()
                    .and_then(|e| std::path::Path::new(e).file_stem().map(|s| s.to_string_lossy().into_owned()))
            })
            .unwrap_or_else(|| format!("PID {pid}"));
        out.push(AppVolume { pid, name, exe, volume, muted });
    }
    out.sort_by_key(|a| a.name.to_lowercase());
    out
}

/// Volume de um app (todas as sessoes do mesmo exe). `muted` None = nao muda o mudo.
pub fn set_app(pid: u32, volume: Option<u8>, muted: Option<bool>) {
    let exe = crate::sys::process_exe(pid).map(|e| e.to_lowercase());
    for (p, v) in sessions() {
        let same = p == pid || (exe.is_some() && crate::sys::process_exe(p).map(|e| e.to_lowercase()) == exe);
        if !same {
            continue;
        }
        unsafe {
            if let Some(vol) = volume {
                let _ = v.SetMasterVolume(vol.min(100) as f32 / 100.0, std::ptr::null());
            }
            if let Some(m) = muted {
                let _ = v.SetMute(m, std::ptr::null());
            }
        }
    }
}

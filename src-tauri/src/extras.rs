//! Widgets extras da barra: audio (mute/volume), midia em reproducao, brilho do monitor,
//! Wi-Fi/Bluetooth, localizacao (para o clima), memoria por app e atalhos do shell.
//!
//! Core Audio e WinRT exigem COM em modo MTA: tudo aqui roda em threads proprias
//! (`in_mta`) ou na thread de sondagem, que inicializa o MTA uma vez.

use std::collections::HashMap;
use std::mem::size_of;
use std::os::windows::process::CommandExt;
use std::process::Command;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::mpsc;
use std::time::Duration;

use serde::Serialize;
use windows::core::{HSTRING, PCWSTR};
use windows::Devices::Geolocation::Geolocator;
use windows::Devices::Radios::{Radio, RadioAccessStatus, RadioKind, RadioState};
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSessionManager as MediaManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus as PlaybackStatus,
};
use windows::Win32::Devices::Display::{
    DestroyPhysicalMonitors, GetMonitorBrightness, GetNumberOfPhysicalMonitorsFromHMONITOR,
    GetPhysicalMonitorsFromHMONITOR, SetMonitorBrightness, PHYSICAL_MONITOR,
};
use windows::Win32::Foundation::{CloseHandle, HANDLE, POINT};
use windows::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTOPRIMARY};
use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
use windows::Win32::Media::Audio::{eCapture, eConsole, eRender, IMMDeviceEnumerator, MMDeviceEnumerator};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
use windows::Win32::Foundation::FILETIME;
use windows::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    keybd_event, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VK_LSHIFT, VK_LWIN, VK_OEM_PERIOD, VK_TAB,
};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{SHOW_WINDOW_CMD, SW_SHOWNORMAL};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Inicializa COM em modo MTA na thread atual (ignora se ja estiver inicializado).
pub fn init_mta() {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
}

/// Roda `f` numa thread nova, em MTA, e devolve o resultado.
pub fn in_mta<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    std::thread::spawn(move || {
        init_mta();
        f()
    })
    .join()
    .ok()
}

// ---------------------------------------------------------------------------
// Audio (microfone e saida padrao)
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, PartialEq, Default, Debug)]
pub struct Audio {
    pub mic_muted: Option<bool>,
    pub out_muted: Option<bool>,
    /// Volume da saida, 0-100.
    pub volume: Option<u8>,
    /// Nivel (volume de captura) do microfone, 0-100.
    pub mic_volume: Option<u8>,
}

fn endpoint(capture: bool) -> windows::core::Result<IAudioEndpointVolume> {
    unsafe {
        let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let flow = if capture { eCapture } else { eRender };
        let dev = en.GetDefaultAudioEndpoint(flow, eConsole)?;
        dev.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None)
    }
}

pub fn audio() -> Audio {
    let mic = endpoint(true).ok();
    let out = endpoint(false).ok();
    unsafe {
        Audio {
            mic_muted: mic.as_ref().and_then(|m| m.GetMute().ok()).map(|b| b.as_bool()),
            mic_volume: mic
                .and_then(|m| m.GetMasterVolumeLevelScalar().ok())
                .map(|v| (v * 100.0).round() as u8),
            out_muted: out.as_ref().and_then(|o| o.GetMute().ok()).map(|b| b.as_bool()),
            volume: out
                .and_then(|o| o.GetMasterVolumeLevelScalar().ok())
                .map(|v| (v * 100.0).round() as u8),
        }
    }
}

/// Alterna o mute do microfone (`capture`) ou da saida. Devolve o novo estado.
pub fn toggle_mute(capture: bool) -> Option<bool> {
    let ep = endpoint(capture).ok()?;
    unsafe {
        let now = !ep.GetMute().ok()?.as_bool();
        ep.SetMute(now, std::ptr::null()).ok()?;
        Some(now)
    }
}

/// Volume da saida (0-100). Tirar do mudo ao mexer no volume, como o Windows faz.
pub fn set_volume(v: u8) {
    if let Ok(ep) = endpoint(false) {
        unsafe {
            let _ = ep.SetMasterVolumeLevelScalar(v.min(100) as f32 / 100.0, std::ptr::null());
            let _ = ep.SetMute(false, std::ptr::null());
        }
    }
}

/// Nivel do microfone (0-100). Mexer no nivel tira do mudo, como na saida.
pub fn set_mic_volume(v: u8) {
    if let Ok(ep) = endpoint(true) {
        unsafe {
            let _ = ep.SetMasterVolumeLevelScalar(v.min(100) as f32 / 100.0, std::ptr::null());
            let _ = ep.SetMute(false, std::ptr::null());
        }
    }
}

// ---------------------------------------------------------------------------
// Midia em reproducao (os controles de midia do Windows: Spotify, navegadores...)
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, PartialEq, Default, Debug)]
pub struct Media {
    pub title: String,
    pub artist: String,
    pub playing: bool,
    /// Capa do que esta tocando (album no Spotify, thumbnail do video no navegador),
    /// como `data:image/...;base64,...`.
    pub art: Option<String>,
    /// Posicao e duracao em ms, e quando a posicao foi medida (ms desde 1970): o card
    /// avanca a barra sozinho enquanto toca. None se o app nao informa.
    pub position: Option<i64>,
    pub duration: Option<i64>,
    pub updated: Option<i64>,
    /// O app aceita pular para um ponto (clicar na barra).
    pub seekable: bool,
}

/// Capa da faixa atual: (titulo+artista, capa, tentativas). Ler a capa a cada segundo
/// seria desperdicio; o Spotify/navegador as vezes so entrega a capa um pouco depois do
/// titulo, entao sem capa tenta de novo algumas vezes.
static ART_CACHE: std::sync::Mutex<Option<(String, Option<String>, u8)>> = std::sync::Mutex::new(None);
const ART_TRIES: u8 = 8;

fn thumbnail(props: &windows::Media::Control::GlobalSystemMediaTransportControlsSessionMediaProperties) -> Option<String> {
    use base64::Engine;
    use windows::Storage::Streams::DataReader;
    let stream = props.Thumbnail().ok()?.OpenReadAsync().ok()?.get().ok()?;
    let size = stream.Size().ok()? as u32;
    if size == 0 || size > 4 * 1024 * 1024 {
        return None;
    }
    let mime = stream.ContentType().map(|m| m.to_string_lossy()).unwrap_or_default();
    let mime = if mime.starts_with("image/") { mime } else { "image/png".to_string() };
    let reader = DataReader::CreateDataReader(&stream).ok()?;
    reader.LoadAsync(size).ok()?.get().ok()?;
    let mut buf = vec![0u8; size as usize];
    reader.ReadBytes(&mut buf).ok()?;
    Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(buf)))
}

fn cached_art(key: &str, props: &windows::Media::Control::GlobalSystemMediaTransportControlsSessionMediaProperties) -> Option<String> {
    let mut cache = ART_CACHE.lock().unwrap();
    match cache.as_mut() {
        Some((k, art, _)) if k == key && art.is_some() => return art.clone(),
        Some((k, _, tries)) if k == key && *tries >= ART_TRIES => return None,
        _ => {}
    }
    let art = thumbnail(props);
    let tries = match cache.as_ref() {
        Some((k, _, t)) if k == key => t + 1,
        _ => 1,
    };
    *cache = Some((key.to_string(), art.clone(), tries));
    art
}

pub fn media_manager() -> Option<MediaManager> {
    MediaManager::RequestAsync().ok()?.get().ok()
}

pub fn media(mgr: &MediaManager) -> Option<Media> {
    let s = mgr.GetCurrentSession().ok()?;
    let props = s.TryGetMediaPropertiesAsync().ok()?.get().ok()?;
    let title = props.Title().ok()?.to_string_lossy();
    if title.trim().is_empty() {
        return None;
    }
    let artist = props.Artist().map(|a| a.to_string_lossy()).unwrap_or_default();
    let playing = s
        .GetPlaybackInfo()
        .ok()
        .and_then(|i| i.PlaybackStatus().ok())
        == Some(PlaybackStatus::Playing);
    let art = cached_art(&format!("{title}{artist}"), &props);
    let (mut position, mut duration, mut updated) = (None, None, None);
    if let Ok(t) = s.GetTimelineProperties() {
        let ms = |d: windows::Foundation::TimeSpan| d.Duration / 10_000;
        let start = t.StartTime().map(ms).unwrap_or(0);
        let end = t.EndTime().map(ms).unwrap_or(0);
        if end - start > 1000 {
            duration = Some(end - start);
            position = t.Position().map(|p| ms(p) - start).ok();
            // 100 ns desde 1601 -> ms desde 1970.
            updated = t
                .LastUpdatedTime()
                .ok()
                .map(|d| (d.UniversalTime - 116_444_736_000_000_000) / 10_000)
                .filter(|v| *v > 0);
        }
    }
    let seekable = s
        .GetPlaybackInfo()
        .ok()
        .and_then(|i| i.Controls().ok())
        .and_then(|c| c.IsPlaybackPositionEnabled().ok())
        .unwrap_or(false);
    Some(Media {
        title,
        artist,
        playing,
        art,
        position,
        duration,
        updated,
        seekable,
    })
}

/// Quem esta tocando: (AppUserModelID do app, ex.: "Spotify.exe", "Chrome", "MSEdge";
/// titulo da faixa/video).
pub fn media_source() -> Option<(String, String)> {
    let s = media_manager()?.GetCurrentSession().ok()?;
    let id = s.SourceAppUserModelId().ok()?.to_string_lossy();
    let title = s
        .TryGetMediaPropertiesAsync()
        .ok()
        .and_then(|op| op.get().ok())
        .and_then(|p| p.Title().ok())
        .map(|t| t.to_string_lossy())
        .unwrap_or_default();
    (!id.is_empty()).then_some((id, title))
}

/// O processo `pid` e do app `src` (o SourceAppUserModelId da midia, em minusculas)?
/// "spotify.exe" (nome do exe), "chrome"/"msedge" (nome sem .exe; o audio do navegador
/// sai por um processo dele) ou o id de um app da Store (ex.: o Spotify da Store).
fn pid_is_app(pid: u32, src: &str) -> bool {
    let Some(exe) = crate::sys::process_exe(pid) else { return false };
    let path = std::path::Path::new(&exe);
    let name = path.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    let stem = path.file_stem().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    name == src
        || stem == src
        || (!stem.is_empty() && src.starts_with(&format!("{stem}.")))
        || crate::sys::process_aumid(pid).is_some_and(|a| a.to_lowercase() == src)
}

/// Volumes das sessoes de audio (as do Mixer de Volume) do app que esta tocando.
fn media_volumes() -> Vec<windows::Win32::Media::Audio::ISimpleAudioVolume> {
    use windows::core::Interface;
    use windows::Win32::Media::Audio::{IAudioSessionControl2, IAudioSessionManager2, ISimpleAudioVolume};
    let Some((source, _)) = media_source() else { return Vec::new() };
    let src = source.to_lowercase();
    let mut out = Vec::new();
    unsafe {
        let Ok(en) = CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL) else {
            return out;
        };
        let Ok(dev) = en.GetDefaultAudioEndpoint(eRender, eConsole) else { return out };
        let Ok(mgr) = dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { return out };
        let Ok(list) = mgr.GetSessionEnumerator() else { return out };
        for i in 0..list.GetCount().unwrap_or(0) {
            let Ok(ctl) = list.GetSession(i) else { continue };
            let Ok(ctl2) = ctl.cast::<IAudioSessionControl2>() else { continue };
            let pid = ctl2.GetProcessId().unwrap_or(0);
            if pid == 0 || !pid_is_app(pid, &src) {
                continue;
            }
            if let Ok(v) = ctl.cast::<ISimpleAudioVolume>() {
                out.push(v);
            }
        }
    }
    out
}

/// Volume (0-100) do app que esta tocando, no Mixer de Volume; None se nao achar a sessao.
pub fn media_app_volume() -> Option<u8> {
    let v = media_volumes().into_iter().next()?;
    unsafe {
        if v.GetMute().ok()?.as_bool() {
            return Some(0);
        }
        Some((v.GetMasterVolume().ok()? * 100.0).round() as u8)
    }
}

/// Ajusta o volume do app que esta tocando (todas as sessoes dele, ex.: abas do navegador).
pub fn set_media_app_volume(value: u8) -> bool {
    let list = media_volumes();
    for v in &list {
        unsafe {
            let _ = v.SetMasterVolume(value.min(100) as f32 / 100.0, std::ptr::null());
            let _ = v.SetMute(false, std::ptr::null());
        }
    }
    !list.is_empty()
}

/// Pula para `ms` na faixa atual.
pub fn media_seek(ms: i64) {
    if let Some(s) = media_manager().and_then(|m| m.GetCurrentSession().ok()) {
        if let Ok(op) = s.TryChangePlaybackPositionAsync(ms.max(0) * 10_000) {
            let _ = op.get();
        }
    }
}

pub fn media_action(action: &str) {
    let Some(s) = media_manager().and_then(|m| m.GetCurrentSession().ok()) else {
        return;
    };
    let op = match action {
        "toggle" => s.TryTogglePlayPauseAsync(),
        "next" => s.TrySkipNextAsync(),
        "prev" => s.TrySkipPreviousAsync(),
        _ => return,
    };
    if let Ok(op) = op {
        let _ = op.get();
    }
}

// ---------------------------------------------------------------------------
// Brilho: DDC/CI (monitores externos) com WMI como plano B (telas de notebook)
// ---------------------------------------------------------------------------

/// 0 = ainda nao sei, 1 = DDC/CI, 2 = WMI, 3 = nenhum funciona.
static BRIGHTNESS_METHOD: AtomicU8 = AtomicU8::new(0);

fn with_physical_monitors<T>(mut f: impl FnMut(&[PHYSICAL_MONITOR]) -> Option<T>) -> Option<T> {
    unsafe {
        let hmon = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
        let mut n = 0u32;
        GetNumberOfPhysicalMonitorsFromHMONITOR(hmon, &mut n).ok()?;
        if n == 0 {
            return None;
        }
        let mut mons = vec![PHYSICAL_MONITOR::default(); n as usize];
        GetPhysicalMonitorsFromHMONITOR(hmon, &mut mons).ok()?;
        let r = f(&mons);
        let _ = DestroyPhysicalMonitors(&mons);
        r
    }
}

fn ddc_get() -> Option<u8> {
    with_physical_monitors(|mons| {
        mons.iter().find_map(|m| unsafe {
            let (mut min, mut cur, mut max) = (0u32, 0u32, 0u32);
            let h: HANDLE = m.hPhysicalMonitor;
            if GetMonitorBrightness(h, &mut min, &mut cur, &mut max) == 0 || max <= min {
                return None;
            }
            Some(((cur.saturating_sub(min)) * 100 / (max - min)) as u8)
        })
    })
}

fn ddc_set(p: u8) -> bool {
    with_physical_monitors(|mons| {
        let mut any = false;
        for m in mons {
            unsafe {
                let (mut min, mut cur, mut max) = (0u32, 0u32, 0u32);
                if GetMonitorBrightness(m.hPhysicalMonitor, &mut min, &mut cur, &mut max) == 0
                    || max <= min
                {
                    continue;
                }
                let v = min + (max - min) * p as u32 / 100;
                if SetMonitorBrightness(m.hPhysicalMonitor, v) != 0 {
                    any = true;
                }
            }
        }
        any.then_some(())
    })
    .is_some()
}

fn powershell(script: &str) -> Option<String> {
    let out = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn wmi_get() -> Option<u8> {
    powershell(
        "(Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1).CurrentBrightness",
    )?
    .parse()
    .ok()
}

fn wmi_set(p: u8) -> bool {
    powershell(&format!(
        "Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{{Timeout=1;Brightness={p}}} | Out-Null"
    ))
    .is_some()
}

/// Brilho atual (0-100), ou `None` se o monitor nao permite controlar.
pub fn brightness() -> Option<u8> {
    match BRIGHTNESS_METHOD.load(Ordering::SeqCst) {
        1 => ddc_get(),
        2 => wmi_get(),
        3 => None,
        _ => {
            let (m, v) = if let Some(v) = ddc_get() {
                (1, Some(v))
            } else if let Some(v) = wmi_get() {
                (2, Some(v))
            } else {
                (3, None)
            };
            BRIGHTNESS_METHOD.store(m, Ordering::SeqCst);
            v
        }
    }
}

pub fn set_brightness(p: u8) -> bool {
    let p = p.min(100);
    match BRIGHTNESS_METHOD.load(Ordering::SeqCst) {
        1 => ddc_set(p),
        2 => wmi_set(p),
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// Radios (Wi-Fi e Bluetooth)
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, PartialEq, Default, Debug)]
pub struct Radios {
    pub wifi: Option<bool>,
    pub bluetooth: Option<bool>,
}

pub fn request_radio_access() -> bool {
    Radio::RequestAccessAsync()
        .ok()
        .and_then(|op| op.get().ok())
        .is_some_and(|s| s == RadioAccessStatus::Allowed)
}

fn kind_of(name: &str) -> Option<RadioKind> {
    match name {
        "wifi" => Some(RadioKind::WiFi),
        "bluetooth" => Some(RadioKind::Bluetooth),
        _ => None,
    }
}

pub fn radios() -> Radios {
    let mut r = Radios::default();
    let Some(list) = Radio::GetRadiosAsync().ok().and_then(|op| op.get().ok()) else {
        return r;
    };
    for radio in list {
        let (Ok(kind), Ok(state)) = (radio.Kind(), radio.State()) else {
            continue;
        };
        let on = state == RadioState::On;
        if kind == RadioKind::WiFi {
            r.wifi = Some(r.wifi.unwrap_or(false) || on);
        } else if kind == RadioKind::Bluetooth {
            r.bluetooth = Some(r.bluetooth.unwrap_or(false) || on);
        }
    }
    r
}

/// Liga/desliga o radio. Devolve o novo estado.
pub fn toggle_radio(name: &str) -> Option<bool> {
    let kind = kind_of(name)?;
    request_radio_access();
    let list = Radio::GetRadiosAsync().ok()?.get().ok()?;
    let radios: Vec<Radio> = list.into_iter().filter(|r| r.Kind().ok() == Some(kind)).collect();
    let any_on = radios.iter().any(|r| r.State().ok() == Some(RadioState::On));
    let target = if any_on { RadioState::Off } else { RadioState::On };
    for r in &radios {
        if let Ok(op) = r.SetStateAsync(target) {
            let _ = op.get();
        }
    }
    (!radios.is_empty()).then_some(!any_on)
}

// ---------------------------------------------------------------------------
// Localizacao (para o clima)
// ---------------------------------------------------------------------------

/// Posicao pelo servico de localizacao do Windows (precisa estar ligado e liberado
/// para apps da area de trabalho). Desiste depois de 15 s.
pub fn location() -> Option<(f64, f64)> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        init_mta();
        let pos = (|| {
            let g = Geolocator::new().ok()?;
            let p = g.GetGeopositionAsync().ok()?.get().ok()?;
            let b = p.Coordinate().ok()?.Point().ok()?.Position().ok()?;
            Some((b.Latitude, b.Longitude))
        })();
        let _ = tx.send(pos);
    });
    rx.recv_timeout(Duration::from_secs(15)).ok().flatten()
}

// ---------------------------------------------------------------------------
// Memoria por programa
// ---------------------------------------------------------------------------

/// Memoria privada somada por executavel: (caminho, bytes), maiores primeiro.
/// Uso por programa (somando todos os processos do mesmo exe, ex.: o Chrome tem varios):
/// (exe, memoria privada em bytes, tempo de CPU acumulado em unidades de 100 ns).
pub fn usage_by_exe() -> Vec<(String, u64, u64)> {
    let own = std::process::id();
    let mut map: HashMap<String, (String, u64, u64)> = HashMap::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return Vec::new();
        };
        let mut e = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut ok = Process32FirstW(snap, &mut e).is_ok();
        while ok {
            let pid = e.th32ProcessID;
            if pid != 0 && pid != own {
                if let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                    let mut c = PROCESS_MEMORY_COUNTERS_EX {
                        cb: size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
                        ..Default::default()
                    };
                    let got = GetProcessMemoryInfo(
                        h,
                        &mut c as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS,
                        c.cb,
                    )
                    .is_ok();
                    let (mut created, mut exited, mut kernel, mut user) =
                        (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
                    let cpu = if GetProcessTimes(h, &mut created, &mut exited, &mut kernel, &mut user).is_ok() {
                        let ft = |f: FILETIME| ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64;
                        ft(kernel) + ft(user)
                    } else {
                        0
                    };
                    // Reaproveita o mesmo handle aberto para ler o caminho do exe (corta
                    // metade das chamadas OpenProcess/CloseHandle a cada 3 s).
                    let exe = if got {
                        let mut buf = [0u16; 1024];
                        let mut len = buf.len() as u32;
                        QueryFullProcessImageNameW(
                            h,
                            PROCESS_NAME_WIN32,
                            windows::core::PWSTR(buf.as_mut_ptr()),
                            &mut len,
                        )
                        .ok()
                        .map(|_| String::from_utf16_lossy(&buf[..len as usize]))
                    } else {
                        None
                    };
                    let _ = CloseHandle(h);
                    if let Some(exe) = exe {
                        let entry = map.entry(exe.to_lowercase()).or_insert((exe, 0, 0));
                        entry.1 += c.PrivateUsage as u64;
                        entry.2 += cpu;
                    }
                }
            }
            ok = Process32NextW(snap, &mut e).is_ok();
        }
        let _ = CloseHandle(snap);
    }
    let mut v: Vec<(String, u64, u64)> = map.into_values().collect();
    v.sort_by(|a, b| b.1.cmp(&a.1));
    v
}

// ---------------------------------------------------------------------------
// Atalhos do shell
// ---------------------------------------------------------------------------

fn open(file: &str, params: Option<&str>) {
    shell_exec("open", file, params, SW_SHOWNORMAL);
}

/// ShellExecute com verbo ("open", "runas"...). `true` se o Windows aceitou.
fn shell_exec(verb: &str, file: &str, params: Option<&str>, show: SHOW_WINDOW_CMD) -> bool {
    let file = HSTRING::from(file);
    let params = params.map(HSTRING::from);
    unsafe {
        let r = ShellExecuteW(
            None,
            &HSTRING::from(verb),
            &file,
            params.as_ref().map_or(PCWSTR::null(), |p| PCWSTR(p.as_ptr())),
            PCWSTR::null(),
            show,
        );
        r.0 as isize > 32
    }
}

/// Terminal do Windows; sem ele (Windows 10 sem o app), o PowerShell.
fn terminal(admin: bool) {
    let verb = if admin { "runas" } else { "open" };
    if !shell_exec(verb, "wt.exe", None, SW_SHOWNORMAL) {
        shell_exec(verb, "powershell.exe", None, SW_SHOWNORMAL);
    }
}

/// Programa de linha de comando sem abrir janela de console (shutdown, rundll32).
fn run_hidden(file: &str, args: &[&str]) {
    let _ = Command::new(file).args(args).creation_flags(CREATE_NO_WINDOW).spawn();
}

/// Win + tecla (ex.: Win+D, Win+N, Win+A).
fn win_combo(key: u8) {
    unsafe {
        keybd_event(VK_LWIN.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(key, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(key, 0, KEYEVENTF_KEYUP, 0);
        keybd_event(VK_LWIN.0 as u8, 0, KEYEVENTF_KEYUP, 0);
    }
}

/// Win + Shift + tecla (ex.: Win+Shift+S para captura de tela).
fn win_shift_combo(key: u8) {
    unsafe {
        keybd_event(VK_LWIN.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(VK_LSHIFT.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(key, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(key, 0, KEYEVENTF_KEYUP, 0);
        keybd_event(VK_LSHIFT.0 as u8, 0, KEYEVENTF_KEYUP, 0);
        keybd_event(VK_LWIN.0 as u8, 0, KEYEVENTF_KEYUP, 0);
    }
}

fn press(key: u8) {
    unsafe {
        keybd_event(key, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(key, 0, KEYEVENTF_KEYUP, 0);
    }
}

/// Janela do painel de icones ocultos do Windows, se estiver aberto.
fn tray_flyout() -> Option<windows::Win32::Foundation::HWND> {
    use windows::core::w;
    use windows::Win32::UI::WindowsAndMessaging::{FindWindowW, IsWindowVisible};
    unsafe {
        FindWindowW(w!("TopLevelWindowForOverflowXamlIsland"), None)
            .ok()
            .filter(|h| IsWindowVisible(*h).as_bool())
    }
}

pub fn tray_flyout_open() -> bool {
    tray_flyout().is_some()
}

/// Posiciona o painel de icones ocultos do Windows exatamente acima (ou abaixo, se `top`)
/// da barra `dock`, centralizado em `center` e preso dentro do monitor da barra clicada.
fn position_tray_flyout(h: windows::Win32::Foundation::HWND, center: i32, dock: isize, top: bool) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOSIZE,
    };
    const GAP: i32 = 8;
    unsafe {
        let mut r = Default::default();
        if GetWindowRect(h, &mut r).is_err() {
            return false;
        }
        let (w, ht) = (r.right - r.left, r.bottom - r.top);
        if w < 20 || ht < 20 {
            return false;
        }
        let anchor = if dock != 0 { HWND(dock as *mut _) } else { h };
        let mut mi = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(MonitorFromWindow(anchor, MONITOR_DEFAULTTONEAREST), &mut mi).as_bool() {
            return false;
        }
        let mon = mi.rcMonitor;
        let mut dock_rc = mi.rcWork;
        let has_dock = dock != 0 && GetWindowRect(HWND(dock as *mut _), &mut dock_rc).is_ok();
        let x_raw = if dock != 0 { center - w / 2 } else { r.left };
        let x = x_raw
            .min(mon.right - w - GAP)
            .max(mon.left + GAP);
        let y_raw = if has_dock {
            if top {
                dock_rc.bottom + GAP
            } else {
                dock_rc.top - GAP - ht
            }
        } else if top {
            mi.rcWork.top + GAP
        } else {
            mi.rcWork.bottom - GAP - ht
        };
        let y = y_raw
            .min(mon.bottom - ht - GAP)
            .max(mon.top + GAP);
        if (r.left - x).abs() > 2 || (r.top - y).abs() > 2 {
            let _ = SetWindowPos(
                h,
                Some(HWND_TOPMOST),
                x,
                y,
                0,
                0,
                SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
        true
    }
}

/// Icones ocultos (area de notificacao) do proprio Windows. Win+B foca a setinha "Mostrar
/// icones ocultos" da barra nativa, mesmo escondida, e Enter abre o painel. O Windows o abre
/// no monitor principal; aqui ele vai para logo acima/abaixo do dock clicado, centralizado no
/// botao (`center`, px fisicos) no monitor certo, segurando a posicao durante a animacao de
/// abertura para o Explorer nao puxar de volta para o monitor 1!
pub fn toggle_tray_flyout(center: i32, dock: isize, top: bool) -> bool {
    use std::time::{Duration, Instant};
    use windows::core::w;
    use windows::Win32::UI::WindowsAndMessaging::{FindWindowW, GetForegroundWindow};
    if tray_flyout().is_some() {
        press(0x1B); // Esc
        return false;
    }
    win_combo(b'B');
    // Enter assim que a barra nativa recebe o foco (em vez de uma espera fixa).
    let tray = unsafe { FindWindowW(w!("Shell_TrayWnd"), None).ok() };
    let t0 = Instant::now();
    while t0.elapsed() < Duration::from_millis(300) {
        if tray.is_some() && unsafe { GetForegroundWindow() } == tray.unwrap() {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    std::thread::sleep(Duration::from_millis(15));
    press(0x0D); // Enter
    // Assim que aparecer com tamanho real, posiciona no monitor clicado e garante por ~360 ms
    // que o Explorer (WinUI XAML Island) nao puxe a janela de volta para o monitor principal.
    let t0 = Instant::now();
    while t0.elapsed() < Duration::from_millis(1500) {
        let Some(h) = tray_flyout() else {
            std::thread::sleep(Duration::from_millis(5));
            continue;
        };
        if !position_tray_flyout(h, center, dock, top) {
            std::thread::sleep(Duration::from_millis(10));
            continue;
        }
        let hold = Instant::now();
        while hold.elapsed() < Duration::from_millis(360) {
            std::thread::sleep(Duration::from_millis(25));
            let Some(cur) = tray_flyout() else { break };
            position_tray_flyout(cur, center, dock, top);
        }
        return true;
    }
    false
}

pub fn shell_action(action: &str) {
    match action {
        "desktop" => win_combo(b'D'),
        "notifications" => win_combo(b'N'),
        "quick_settings" => win_combo(b'A'),
        "wifi_menu" => open("ms-availablenetworks:", None),
        "bluetooth_menu" => open("ms-settings:bluetooth", None),
        "bt_add" => open("ms-settings-connectabledevices:devicediscovery", None),
        "wifi_settings" => open("ms-settings:network-wifi", None),
        "location_settings" => open("ms-settings:privacy-location", None),
        "hotspot" => open("ms-settings:network-mobilehotspot", None),
        "eject" => open("rundll32.exe", Some("shell32.dll,Control_RunDLL hotplug.dll")),
        "sound" => open("ms-settings:sound", None),
        "display" => open("ms-settings:display", None),
        "volume_mixer" => open("ms-settings:apps-volume", None),
        "night_light" => open("ms-settings:nightlight", None),
        "battery_settings" => open("ms-settings:batterysaver", None),
        "date_time" => open("ms-settings:dateandtime", None),
        "mic_settings" => open("ms-settings:sound-devices", None),
        "notif_settings" => open("ms-settings:notifications", None),
        "notif_privacy" => open("ms-settings:privacy-notifications", None),
        "taskmgr" => open("taskmgr.exe", None),
        // Menu do clique direito (os mesmos atalhos do Win+X)
        "installed_apps" => open("ms-settings:appsfeatures", None),
        "power_options" => open("ms-settings:powersleep", None),
        "event_viewer" => open("eventvwr.msc", None),
        "system" => open("ms-settings:about", None),
        "device_manager" => open("devmgmt.msc", None),
        "network" => open("ms-settings:network", None),
        "disk_management" => open("diskmgmt.msc", None),
        "computer_management" => open("compmgmt.msc", None),
        "terminal" => terminal(false),
        "terminal_admin" => terminal(true),
        "win_settings" => open("ms-settings:", None),
        "colors_settings" => open("ms-settings:colors", None),
        "explorer" => open("explorer.exe", None),
        "search" => win_combo(b'S'),
        "run" => win_combo(b'R'),
        "sign_out" => run_hidden("shutdown.exe", &["/l"]),
        "lock" => run_hidden("rundll32.exe", &["user32.dll,LockWorkStation"]),
        "sleep" => run_hidden("rundll32.exe", &["powrprof.dll,SetSuspendState", "0,1,0"]),
        "hibernate" => run_hidden("shutdown.exe", &["/h"]),
        "shutdown" => run_hidden("shutdown.exe", &["/s", "/t", "0"]),
        "restart" => run_hidden("shutdown.exe", &["/r", "/t", "0"]),
        "screenshot" => win_shift_combo(b'S'),
        "clipboard" => win_combo(b'V'),
        "emoji" => win_combo(VK_OEM_PERIOD.0 as u8),
        "task_view" => win_combo(VK_TAB.0 as u8),
        "calculator" => open("calc.exe", None),
        "snipping" => open("ms-screenclip:", None),
        _ => {}
    }
}

/// Abre uma URL HTTP/HTTPS no navegador padrao.
pub fn open_url(url: &str) {
    let trimmed = url.trim();
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        open(trimmed, None);
    }
}

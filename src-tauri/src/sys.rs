//! Pecas de baixo nivel (Win32): janelas abertas, icones, ativacao e estatisticas.

use std::cell::Cell;
use std::ffi::c_void;
use std::mem::size_of;

use base64::Engine;
use windows::core::{BOOL, GUID, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HWND, LPARAM, PROPERTYKEY, SIZE, WPARAM};
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow};
use windows::Win32::Graphics::Dwm::{DwmGetColorizationColor, DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTONULL,
    CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetObjectW, BITMAP, BITMAPINFO,
    BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HGDIOBJ,
};
use windows::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
};
use windows::Win32::System::Com::{CoInitializeEx, IBindCtx, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows::Win32::System::Threading::{
    GetSystemTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    keybd_event, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VK_LWIN, VK_MENU,
};
use windows::Win32::UI::Shell::{
    IShellItem, IShellItemImageFactory, SHCreateItemFromParsingName, SIGDN_NORMALDISPLAY,
    SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DestroyIcon, EnumChildWindows, EnumWindows, GetClassNameW, GetCursorPos, GetForegroundWindow,
    GetIconInfo, GetShellWindow, GetWindow, GetWindowLongW, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, IsZoomed, PostMessageW,
    SetForegroundWindow, SetWindowPos, ShowWindow, GWL_EXSTYLE, GW_OWNER, HICON, HWND_NOTOPMOST,
    HWND_TOPMOST, ICONINFO, PrivateExtractIconsW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SW_MAXIMIZE, SW_MINIMIZE, SW_RESTORE, WM_CLOSE, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
    WS_EX_TOPMOST,
};

// ---------------------------------------------------------------------------
// Janelas
// ---------------------------------------------------------------------------

/// Uma janela de topo que apareceria na barra de tarefas.
#[derive(Clone, Debug)]
pub struct OpenWindow {
    pub hwnd: isize,
    pub title: String,
    pub exe: Option<String>,
    /// AppUserModelID da janela (o mesmo que a barra do Windows usa para agrupar e achar
    /// o icone). Apps da Store (exe = ApplicationFrameHost.exe) e apps com varios icones no
    /// mesmo exe (ex.: Brave Nightly usa o brave.exe com o icone roxo) precisam dele.
    pub aumid: Option<String>,
}

fn hwnd_from(h: isize) -> HWND {
    HWND(h as *mut c_void)
}

unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<isize>);
    list.push(hwnd.0 as isize);
    BOOL(1)
}

/// Cache de AppUserModelID por (hwnd, pid): evita ~30 chamadas COM por ciclo de 300 ms.
static WINDOW_AUMIDS: std::sync::Mutex<Option<std::collections::HashMap<(isize, u32), Option<String>>>> =
    std::sync::Mutex::new(None);

/// Janelas abertas, da mais ao topo (Z-order) para a mais ao fundo.
pub fn list_windows() -> Vec<OpenWindow> {
    let mut handles: Vec<isize> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(collect), LPARAM(&mut handles as *mut Vec<isize> as isize));
    }
    let own_pid = std::process::id();
    let out: Vec<OpenWindow> = handles
        .into_iter()
        .filter_map(|h| inspect(hwnd_from(h), own_pid))
        .collect();
    // Remove do cache janelas que ja fecharam.
    let alive: std::collections::HashSet<isize> = out.iter().map(|w| w.hwnd).collect();
    if let Some(cache) = WINDOW_AUMIDS.lock().unwrap().as_mut() {
        if cache.len() > alive.len() + 32 {
            cache.retain(|(h, _), _| alive.contains(h));
        }
    }
    out
}

fn inspect(hwnd: HWND, own_pid: u32) -> Option<OpenWindow> {
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() {
            return None;
        }

        // Mesmas regras (simplificadas) da barra de tarefas do Windows.
        let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        let app_window = ex & WS_EX_APPWINDOW.0 != 0;
        let has_owner = GetWindow(hwnd, GW_OWNER)
            .map(|o| !o.is_invalid())
            .unwrap_or(false);
        if has_owner && !app_window {
            return None;
        }
        if ex & WS_EX_TOOLWINDOW.0 != 0 && !app_window {
            return None;
        }

        // Janelas "escondidas" (apps UWP suspensos, outros desktops virtuais).
        let mut cloaked = 0u32;
        let _ = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut c_void,
            size_of::<u32>() as u32,
        );
        if cloaked != 0 {
            return None;
        }

        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return None;
        }
        let mut tbuf = vec![0u16; len as usize + 1];
        let n = GetWindowTextW(hwnd, &mut tbuf);
        if n <= 0 {
            return None;
        }
        let title = String::from_utf16_lossy(&tbuf[..n as usize]);

        let mut cbuf = [0u16; 128];
        let cn = GetClassNameW(hwnd, &mut cbuf);
        let class = String::from_utf16_lossy(&cbuf[..cn.max(0) as usize]);
        if matches!(
            class.as_str(),
            "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd"
                | "Windows.UI.Core.CoreWindow"
        ) {
            return None;
        }

        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == own_pid {
            return None;
        }

        let exe = process_exe(pid);
        // Sem id na janela: o do processo, se for um app da Store (WhatsApp, Teams...). O
        // exe deles costuma nao ter icone proprio e o Windows devolvia o icone generico.
        let aumid = cached_window_aumid(hwnd, pid).or_else(|| process_aumid(pid));
        Some(OpenWindow {
            hwnd: hwnd.0 as isize,
            title,
            exe,
            aumid,
        })
    }
}

fn cached_window_aumid(hwnd: HWND, pid: u32) -> Option<String> {
    let key = (hwnd.0 as isize, pid);
    {
        let mut cache = WINDOW_AUMIDS.lock().unwrap();
        let cache = cache.get_or_insert_with(std::collections::HashMap::new);
        if let Some(v) = cache.get(&key) {
            return v.clone();
        }
    }
    let v = window_aumid(hwnd);
    let mut cache = WINDOW_AUMIDS.lock().unwrap();
    let cache = cache.get_or_insert_with(std::collections::HashMap::new);
    if cache.len() > 512 {
        cache.clear();
    }
    cache.insert(key, v.clone());
    v
}

/// AppUserModelID gravado na janela (o mesmo que a barra do Windows usa para agrupar).
fn window_aumid(hwnd: HWND) -> Option<String> {
    // PKEY_AppUserModel_ID
    const KEY: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3),
        pid: 5,
    };
    ensure_com();
    unsafe {
        let store: IPropertyStore = SHGetPropertyStoreForWindow(hwnd).ok()?;
        let value = store.GetValue(&KEY).ok()?;
        let s = PropVariantToStringAlloc(&value).ok()?;
        let id = s.to_string().ok();
        CoTaskMemFree(Some(s.0 as *const c_void));
        id.filter(|id| !id.is_empty())
    }
}

/// O shell conhece esse AppUserModelID (tem um atalho/app registrado com ele)?
pub fn aumid_known(aumid: &str) -> bool {
    ensure_com();
    let path = wide(&aumid_icon_path(aumid));
    unsafe {
        SHCreateItemFromParsingName::<_, _, IShellItemImageFactory>(PCWSTR(path.as_ptr()), None::<&IBindCtx>)
            .is_ok()
    }
}

/// Caminho que o shell entende para o icone de um app pelo AppUserModelID.
pub fn aumid_icon_path(aumid: &str) -> String {
    format!("shell:AppsFolder\\{aumid}")
}

/// O AppUserModelID e de um site instalado como app pelo navegador (PWA/atalho do Chrome,
/// Edge, Brave...)? Os navegadores Chromium usam `<Navegador>._crx_<id do app>[.<perfil>]`.
pub fn is_web_app(aumid: &str) -> bool {
    aumid.to_ascii_lowercase().contains("._crx_")
}

/// Cantos da janela pelo DWM (Windows 11): arredondados com o vidro fosco, que pinta o
/// retangulo inteiro da janela (sem isso sobravam cantos quadrados em volta do painel), ou
/// retos. Sem a borda que o Windows desenha em volta (o painel tem a dele).
pub fn set_round_corners(hwnd: isize, round: bool) {
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND, DWMWCP_ROUND,
    };
    let pref = if round { DWMWCP_ROUND } else { DWMWCP_DONOTROUND };
    let no_border: u32 = 0xFFFF_FFFE; // DWMWA_COLOR_NONE
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd_from(hwnd),
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &pref as *const _ as *const c_void,
            size_of_val(&pref) as u32,
        );
        let _ = DwmSetWindowAttribute(
            hwnd_from(hwnd),
            DWMWA_BORDER_COLOR,
            &no_border as *const _ as *const c_void,
            size_of::<u32>() as u32,
        );
    }
}

/// Barra de titulo escura no Windows 10/11 (para a janela de configuracoes).
pub fn set_dark_titlebar(hwnd: isize) {
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};
    let dark: i32 = 1;
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd_from(hwnd),
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            &dark as *const _ as *const c_void,
            size_of::<i32>() as u32,
        );
    }
}

/// Verifica se "Efeitos de transparência" do Windows está ligado no registro.
/// Quando esta desligado (`0`), o DWM transforma qualquer efeito Acrylic em bloco solido opaco.
pub fn windows_transparency_enabled() -> bool {
    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: isize,
            subkey: *const u16,
            value: *const u16,
            flags: u32,
            out_type: *mut u32,
            data: *mut c_void,
            data_len: *mut u32,
        ) -> i32;
    }
    const HKEY_CURRENT_USER: isize = 0x8000_0001u32 as i32 as isize;
    const RRF_RT_REG_DWORD: u32 = 0x0000_0010;
    let subkey = wide(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
    let value = wide("EnableTransparency");
    let mut data: u32 = 1;
    let mut len: u32 = size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            &mut data as *mut u32 as *mut c_void,
            &mut len,
        )
    };
    if status == 0 {
        data != 0
    } else {
        true
    }
}

/// Le um valor REG_SZ de HKCU via `RegGetValueW` (sem dependencias externas).
fn reg_hkcu_string(subkey: &str, value: &str) -> Option<String> {
    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: isize,
            subkey: *const u16,
            value: *const u16,
            flags: u32,
            out_type: *mut u32,
            data: *mut c_void,
            data_len: *mut u32,
        ) -> i32;
    }
    const HKEY_CURRENT_USER: isize = 0x8000_0001u32 as i32 as isize;
    const RRF_RT_REG_SZ: u32 = 0x0000_0002;
    let sk = wide(subkey);
    let val = wide(value);
    let mut buf = [0u16; 520];
    let mut len: u32 = (buf.len() * 2) as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            sk.as_ptr(),
            val.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buf.as_mut_ptr() as *mut c_void,
            &mut len,
        )
    };
    if status != 0 || len < 2 {
        return None;
    }
    let chars = ((len as usize) / 2).min(buf.len());
    let end = buf[..chars].iter().position(|&c| c == 0).unwrap_or(chars);
    let s = String::from_utf16_lossy(&buf[..end]).trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// Caminho e timestamp de modificacao do papel de parede ativo do Windows.
/// Usado SOMENTE quando o usuario escolhe "Vidro fosco" com "Efeitos de transparencia" do
/// Windows desligados (0 chamadas em qualquer outro modo).
pub fn wallpaper_file() -> Option<(std::path::PathBuf, u64)> {
    let candidates = [
        std::env::var_os("APPDATA")
            .map(|a| std::path::PathBuf::from(a).join(r"Microsoft\Windows\Themes\TranscodedWallpaper")),
        reg_hkcu_string(r"Control Panel\Desktop", "WallPaper").map(std::path::PathBuf::from),
    ];
    for path in candidates.into_iter().flatten() {
        if let Ok(meta) = std::fs::metadata(&path) {
            if meta.is_file() && meta.len() > 0 {
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                return Some((path, mtime));
            }
        }
    }
    None
}

/// Timestamp rapido do papel de parede ativo (apenas `metadata`, ~0,01 ms).
pub fn wallpaper_mtime() -> u64 {
    wallpaper_file().map_or(0, |(_, m)| m)
}

/// Estilo de ajuste do papel de parede no Windows (`WallpaperStyle`, `TileWallpaper`).
/// 10 = Fill (cover), 6 = Fit (contain), 2 = Stretch, 0 = Center, 22 = Span.
pub fn wallpaper_style() -> (u32, bool) {
    let style = reg_hkcu_string(r"Control Panel\Desktop", "WallpaperStyle")
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(10);
    let tile = reg_hkcu_string(r"Control Panel\Desktop", "TileWallpaper")
        .is_some_and(|s| s == "1");
    (style, tile)
}

/// Le o papel de parede atual do Windows como Data URL (para gerar o vidro fosco real
/// pré-borrado na GPU quando a transparencia nativa do Windows esta desligada).
pub fn wallpaper_data_url() -> Option<(String, u32, bool, u64)> {
    let (path, mtime) = wallpaper_file()?;
    let bytes = std::fs::read(&path).ok()?;
    if bytes.is_empty() || bytes.len() > 20 * 1024 * 1024 {
        return None;
    }
    let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(b"BM") {
        "image/bmp"
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "image/jpeg"
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let (style, tile) = wallpaper_style();
    Some((format!("data:{mime};base64,{b64}"), style, tile, mtime))
}

/// Vidro fosco real (Acrylic) que continua borrando mesmo com a janela sem foco
/// (`focusable: false`, como a barra do dock). So liga o Acrylic do DWM quando os
/// "Efeitos de transparencia" do Windows estao ativos; se estiverem desligados, mantem
/// a janela transparente para o CSS desenhar vidro translucido limpo (sem bloco opaco).
/// Devolve `true` se o blur real do Windows ficou ativo.
pub fn set_frosted(hwnd: isize, on: bool) -> bool {
    use windows::core::s;
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_SYSTEMBACKDROP_TYPE, DWMWA_USE_IMMERSIVE_DARK_MODE,
    };
    use windows::Win32::System::LibraryLoader::{GetModuleHandleA, GetProcAddress};

    #[repr(C)]
    struct AccentPolicy {
        accent_state: u32,
        accent_flags: u32,
        gradient_color: u32,
        animation_id: u32,
    }
    #[repr(C)]
    struct WindowCompositionAttribData {
        attrib: u32,
        pv_data: *mut c_void,
        cb_data: usize,
    }
    type SwcaFn = unsafe extern "system" fn(HWND, *mut WindowCompositionAttribData) -> BOOL;

    let want_blur = on && windows_transparency_enabled();
    let h = hwnd_from(hwnd);
    unsafe {
        // Deixa DWMWA_SYSTEMBACKDROP_TYPE em DWMSBT_AUTO (0) para o Windows 11 nao sobrepor
        // com cinza solido em janelas sem foco e permitir o Acrylic real do SWCA.
        let auto_backdrop: u32 = 0;
        let _ = DwmSetWindowAttribute(
            h,
            DWMWA_SYSTEMBACKDROP_TYPE,
            &auto_backdrop as *const u32 as *const c_void,
            size_of::<u32>() as u32,
        );
        if want_blur {
            let dark: i32 = 1;
            let _ = DwmSetWindowAttribute(
                h,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                &dark as *const i32 as *const c_void,
                size_of::<i32>() as u32,
            );
        }
        let Ok(u32_mod) = GetModuleHandleA(s!("user32.dll")) else {
            return false;
        };
        let Some(proc) = GetProcAddress(u32_mod, s!("SetWindowCompositionAttribute")) else {
            return false;
        };
        let swca: SwcaFn = std::mem::transmute(proc);
        let mut policy = if want_blur {
            AccentPolicy {
                accent_state: 4, // ACCENT_ENABLE_ACRYLICBLURBEHIND
                accent_flags: 0,
                gradient_color: 0x0110_1014, // ABGR (alpha=1: blur real, cor vem do CSS)
                animation_id: 0,
            }
        } else {
            AccentPolicy {
                accent_state: 0, // ACCENT_DISABLED (transparencia pura do WebView2)
                accent_flags: 0,
                gradient_color: 0,
                animation_id: 0,
            }
        };
        let mut data = WindowCompositionAttribData {
            attrib: 19, // WCA_ACCENT_POLICY
            pv_data: &mut policy as *mut AccentPolicy as *mut c_void,
            cb_data: size_of::<AccentPolicy>(),
        };
        let _ = swca(h, &mut data);
    }
    want_blur
}

/// O exe e o do shell (explorer.exe), que tambem hospeda Executar, Painel de Controle etc.
pub fn is_explorer(exe: &str) -> bool {
    std::path::Path::new(exe)
        .file_name()
        .is_some_and(|n| n.eq_ignore_ascii_case("explorer.exe"))
}

/// Nome que o shell mostra para um item (ex.: "Google Chat" para o app instalado).
pub fn shell_display_name(path: &str) -> Option<String> {
    ensure_com();
    let wpath = wide(path);
    unsafe {
        let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(wpath.as_ptr()), None::<&IBindCtx>).ok()?;
        let s = item.GetDisplayName(SIGDN_NORMALDISPLAY).ok()?;
        let name = s.to_string().ok();
        CoTaskMemFree(Some(s.0 as *const c_void));
        name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty())
    }
}

pub fn process_exe(pid: u32) -> Option<String> {
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let r = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len);
        let _ = CloseHandle(h);
        r.ok()?;
        Some(String::from_utf16_lossy(&buf[..len as usize]))
    }
}

/// pid -> AppUserModelID do processo (a lista de janelas roda a cada 300 ms; abrir cada
/// processo toda vez seria desperdicio). Limpo quando cresce demais (pids reaproveitados).
static PROCESS_AUMIDS: std::sync::Mutex<Option<std::collections::HashMap<u32, Option<String>>>> =
    std::sync::Mutex::new(None);

/// AppUserModelID de um processo empacotado (app da Store/MSIX); None para os comuns.
pub fn process_aumid(pid: u32) -> Option<String> {
    let mut cache = PROCESS_AUMIDS.lock().unwrap();
    let cache = cache.get_or_insert_with(std::collections::HashMap::new);
    if let Some(v) = cache.get(&pid) {
        return v.clone();
    }
    if cache.len() > 512 {
        cache.clear();
    }
    let v = read_process_aumid(pid);
    cache.insert(pid, v.clone());
    v
}

fn read_process_aumid(pid: u32) -> Option<String> {
    use windows::Win32::Storage::Packaging::Appx::GetApplicationUserModelId;
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 256];
        let mut len = buf.len() as u32;
        let r = GetApplicationUserModelId(h, &mut len, Some(PWSTR(buf.as_mut_ptr())));
        let _ = CloseHandle(h);
        if r.0 != 0 || len == 0 {
            return None;
        }
        let s = String::from_utf16_lossy(&buf[..len as usize - 1]);
        (!s.is_empty()).then_some(s)
    }
}

/// Cor de destaque do Windows (a de "colorizacao" do DWM), como #rrggbb.
pub fn windows_accent() -> Option<String> {
    let mut argb = 0u32;
    let mut opaque = windows::core::BOOL(0);
    unsafe { DwmGetColorizationColor(&mut argb, &mut opaque).ok()? };
    Some(format!("#{:06x}", argb & 0x00ff_ffff))
}

/// Monitor de uma janela de app (0 se minimizada: nao conta como "na tela").
pub fn app_window_monitor(h: isize) -> isize {
    unsafe {
        let hwnd = hwnd_from(h);
        if IsIconic(hwnd).as_bool() {
            return 0;
        }
        MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL).0 as isize
    }
}

/// Area de trabalho (sem a barra) do monitor de uma janela: (esquerda, topo, direita, base).
#[allow(dead_code)]
pub fn work_area(h: isize) -> Option<(i32, i32, i32, i32)> {
    unsafe {
        let mut mi = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
        let mon = MonitorFromWindow(hwnd_from(h), MONITOR_DEFAULTTONEAREST);
        GetMonitorInfoW(mon, &mut mi).as_bool().then(|| {
            let r = mi.rcWork;
            (r.left, r.top, r.right, r.bottom)
        })
    }
}

/// Monitor de uma barra (o mais proximo, sempre existe).
pub fn dock_monitor(h: isize) -> isize {
    unsafe { MonitorFromWindow(hwnd_from(h), MONITOR_DEFAULTTONEAREST).0 as isize }
}

pub fn foreground_hwnd() -> isize {
    unsafe { GetForegroundWindow().0 as isize }
}

/// O PID dono de uma janela (0 se nao existir).
pub fn window_pid(h: isize) -> u32 {
    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(hwnd_from(h), Some(&mut pid));
    }
    pid
}

/// Traz a janela para frente (restaurando se estiver minimizada).
pub fn activate(h: isize) {
    unsafe {
        let hwnd = hwnd_from(h);
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        if !SetForegroundWindow(hwnd).as_bool() {
            // O Windows as vezes recusa; um toque em ALT libera a troca de foco.
            keybd_event(VK_MENU.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
            keybd_event(VK_MENU.0 as u8, 0, KEYEVENTF_KEYUP, 0);
            let _ = SetForegroundWindow(hwnd);
        }
    }
}

pub fn minimize(h: isize) {
    unsafe {
        let _ = ShowWindow(hwnd_from(h), SW_MINIMIZE);
    }
}

pub fn maximize(h: isize) {
    unsafe {
        let hwnd = hwnd_from(h);
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let _ = ShowWindow(hwnd, SW_MAXIMIZE);
        let _ = SetForegroundWindow(hwnd);
    }
}

pub fn restore(h: isize) {
    unsafe {
        let _ = ShowWindow(hwnd_from(h), SW_RESTORE);
        activate(h);
    }
}

pub fn is_minimized(h: isize) -> bool {
    unsafe { IsIconic(hwnd_from(h)).as_bool() }
}

pub fn is_maximized(h: isize) -> bool {
    unsafe { IsZoomed(hwnd_from(h)).as_bool() }
}

pub fn is_topmost(h: isize) -> bool {
    unsafe { (GetWindowLongW(hwnd_from(h), GWL_EXSTYLE) as u32 & WS_EX_TOPMOST.0) != 0 }
}

pub fn set_topmost(h: isize, on: bool) -> bool {
    unsafe {
        let insert = if on { HWND_TOPMOST } else { HWND_NOTOPMOST };
        let _ = SetWindowPos(
            hwnd_from(h),
            Some(insert),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
        is_topmost(h)
    }
}

/// Simula um toque na tecla Windows (abre/fecha o menu Iniciar).
pub fn tap_windows_key() {
    unsafe {
        keybd_event(VK_LWIN.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(VK_LWIN.0 as u8, 0, KEYEVENTF_KEYUP, 0);
    }
}

/// O menu Iniciar (ou a Pesquisa) esta em foco agora?
///
/// No Windows 11 os dois vivem numa janela `Windows.UI.Core.CoreWindow` do
/// `SearchHost.exe` / `StartMenuExperienceHost.exe`.
pub fn start_menu_open() -> bool {
    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_invalid() {
            return false;
        }
        let mut cbuf = [0u16; 64];
        let n = GetClassNameW(fg, &mut cbuf);
        if String::from_utf16_lossy(&cbuf[..n.max(0) as usize]) != "Windows.UI.Core.CoreWindow" {
            return false;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(fg, Some(&mut pid));
        process_exe(pid).is_some_and(|p| {
            let p = p.to_lowercase();
            p.ends_with("\\searchhost.exe") || p.ends_with("\\startmenuexperiencehost.exe")
        })
    }
}

/// Monitores (HMONITOR) onde a janela em foco esta ocupando a tela inteira (jogo, video, F11).
/// Devolve `None` se o foco estiver na propria barra/menu/card (mantem o estado anterior).
/// Se o foco voltar para a janela de Configuracoes do taskdock, devolve `Some(vazio)` para
/// a barra nunca ficar presa escondida. Tambem ignora overlays de captura de tela (PrintScreen /
/// Ferramenta de Captura) e janelas cloaked do Windows 11.
pub fn fullscreen_monitors() -> Option<std::collections::HashSet<isize>> {
    use windows::Win32::UI::WindowsAndMessaging::{GWL_STYLE, WS_CAPTION};
    let mut out = std::collections::HashSet::new();
    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_invalid() {
            return Some(out);
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(fg, Some(&mut pid));
        if pid == std::process::id() {
            // Janela de Configuracoes tem barra de titulo (WS_CAPTION): nao e tela cheia,
            // entao devolve vazio para garantir que a barra reapareca!
            let style = GetWindowLongW(fg, GWL_STYLE) as u32;
            if (style & WS_CAPTION.0) != 0 {
                return Some(out);
            }
            return None; // foco na propria barra/menu/card: mantem como esta
        }
        let mut cbuf = [0u16; 64];
        let n = GetClassNameW(fg, &mut cbuf);
        let class = String::from_utf16_lossy(&cbuf[..n.max(0) as usize]);
        if matches!(
            class.as_str(),
            "Progman"
                | "WorkerW"
                | "Shell_TrayWnd"
                | "Shell_SecondaryTrayWnd"
                | "Shell_LightDismissOverlay"
        ) {
            return Some(out);
        }
        if !IsWindowVisible(fg).as_bool() || IsIconic(fg).as_bool() {
            return Some(out);
        }
        // Janelas UWP/sistema escondidas via DWM (cloaked) continuam com IsWindowVisible=true
        // e tamanho de tela cheia logo apos fechar (ex.: ScreenClippingHost apos print).
        let mut cloaked: u32 = 0;
        let _ = DwmGetWindowAttribute(
            fg,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut c_void,
            size_of::<u32>() as u32,
        );
        if cloaked != 0 {
            return Some(out);
        }
        // Ferramentas de print/captura e overlays do shell nao devem ativar o Modo Jogo.
        if let Some(exe) = process_exe(pid) {
            let low = exe.to_lowercase();
            let base = low.rsplit('\\').next().unwrap_or(&low);
            if matches!(
                base,
                "screenclippinghost.exe"
                    | "snippingtool.exe"
                    | "lightshot.exe"
                    | "sharex.exe"
                    | "flameshot.exe"
                    | "greenshot.exe"
                    | "shellexperiencehost.exe"
                    | "shellhost.exe"
                    | "startmenuexperiencehost.exe"
                    | "searchhost.exe"
            ) {
                return Some(out);
            }
        }
        let hmon = MonitorFromWindow(fg, MONITOR_DEFAULTTONULL);
        if hmon.is_invalid() {
            return Some(out);
        }
        let mut mi = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(hmon, &mut mi).as_bool() {
            return Some(out);
        }
        let mut r = Default::default();
        if GetWindowRect(fg, &mut r).is_err() {
            return Some(out);
        }
        let m = mi.rcMonitor;
        if r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom {
            out.insert(hmon.0 as isize);
        }
        Some(out)
    }
}

/// Posicao do cursor (px fisicos da tela).
pub fn cursor_pos() -> (i32, i32) {
    let mut p = windows::Win32::Foundation::POINT::default();
    unsafe {
        let _ = GetCursorPos(&mut p);
    }
    (p.x, p.y)
}

/// Pede educadamente para a janela fechar (como o botao X).
pub fn close(h: isize) {
    unsafe {
        let _ = PostMessageW(Some(hwnd_from(h)), WM_CLOSE, WPARAM(0), LPARAM(0));
    }
}

/// PID real de uma janela: em apps UWP/Store (WhatsApp, Calculadora...) a janela de topo
/// pertence ao `ApplicationFrameHost.exe` e o processo real do app e dono da janela filha.
fn real_window_pid(h: isize) -> u32 {
    let pid = window_pid(h);
    let is_host = process_exe(pid)
        .is_some_and(|e| e.to_lowercase().ends_with("applicationframehost.exe"));
    if !is_host {
        return pid;
    }
    struct Probe {
        host_pid: u32,
        found: u32,
    }
    unsafe extern "system" fn cb(child: HWND, lparam: LPARAM) -> BOOL {
        let probe = &mut *(lparam.0 as *mut Probe);
        let mut p = 0u32;
        GetWindowThreadProcessId(child, Some(&mut p));
        if p != 0 && p != probe.host_pid {
            probe.found = p;
            return BOOL(0);
        }
        BOOL(1)
    }
    let mut probe = Probe { host_pid: pid, found: 0 };
    unsafe {
        let _ = EnumChildWindows(Some(hwnd_from(h)), Some(cb), LPARAM(&mut probe as *mut Probe as isize));
    }
    if probe.found != 0 { probe.found } else { pid }
}

fn shell_pid() -> u32 {
    unsafe {
        let sh = GetShellWindow();
        if sh.is_invalid() {
            return 0;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(sh, Some(&mut pid));
        pid
    }
}

/// Encontra todos os PIDs de um app (janelas abertas, processos em segundo plano / bandeja
/// do mesmo executavel ou AUMID, e toda a arvore de processos filhos), igual ao Gerenciador
/// de Tarefas. Nunca inclui o proprio taskdock, processos do sistema nem o shell explorer.
pub fn find_app_pids(hwnds: &[isize], exe: Option<&str>) -> Vec<u32> {
    use std::collections::{HashMap, HashSet};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };

    let own = std::process::id();
    let sh_pid = shell_pid();

    let mut children_map: HashMap<u32, Vec<u32>> = HashMap::new();
    let mut all_pids: Vec<u32> = Vec::new();
    unsafe {
        if let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            let mut e = PROCESSENTRY32W {
                dwSize: size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut ok = Process32FirstW(snap, &mut e).is_ok();
            while ok {
                let p = e.th32ProcessID;
                if p > 4 && p != own {
                    all_pids.push(p);
                    children_map.entry(e.th32ParentProcessID).or_default().push(p);
                }
                ok = Process32NextW(snap, &mut e).is_ok();
            }
            let _ = CloseHandle(snap);
        }
    }

    let mut seeds: HashSet<u32> = HashSet::new();
    for &h in hwnds {
        let p = real_window_pid(h);
        if p > 4 && p != own && p != sh_pid {
            seeds.insert(p);
        }
    }

    // Coleta caminhos/AUMIDs alvo (tambem encontra processos do app em segundo plano / tray).
    let mut target_exes: HashSet<String> = HashSet::new();
    let mut target_aumids: HashSet<String> = HashSet::new();

    for &p in &seeds {
        if let Some(e) = process_exe(p) {
            let low = e.to_lowercase();
            if !low.ends_with("applicationframehost.exe") && !is_explorer(&low) {
                target_exes.insert(low);
            }
        }
        if let Some(a) = process_aumid(p) {
            target_aumids.insert(a.to_lowercase());
        }
    }

    if let Some(exe) = exe {
        let low = exe.to_lowercase();
        if let Some(aumid) = low.strip_prefix("shell:appsfolder\\") {
            target_aumids.insert(aumid.to_string());
        } else if !low.ends_with("applicationframehost.exe") && !is_explorer(&low) {
            target_exes.insert(low.clone());
            let resolved = launch_target(exe).to_lowercase();
            if let Some(aumid) = resolved.strip_prefix("shell:appsfolder\\") {
                target_aumids.insert(aumid.to_string());
            } else if !resolved.ends_with("applicationframehost.exe") && !is_explorer(&resolved) {
                target_exes.insert(resolved);
            }
        }
    }

    if !target_exes.is_empty() || !target_aumids.is_empty() {
        for &p in &all_pids {
            if p == sh_pid || seeds.contains(&p) {
                continue;
            }
            let exe_match = !target_exes.is_empty()
                && process_exe(p).is_some_and(|e| target_exes.contains(&e.to_lowercase()));
            let aumid_match = !exe_match
                && !target_aumids.is_empty()
                && process_aumid(p).is_some_and(|a| target_aumids.contains(&a.to_lowercase()));
            if exe_match || aumid_match {
                seeds.insert(p);
            }
        }
    }

    // Expande a arvore de processos filhos (como "Finalizar arvore de processos").
    let mut result: HashSet<u32> = HashSet::new();
    let mut stack: Vec<u32> = seeds.into_iter().collect();
    while let Some(p) = stack.pop() {
        if p <= 4 || p == own || p == sh_pid || !result.insert(p) {
            continue;
        }
        if let Some(kids) = children_map.get(&p) {
            for &k in kids {
                if !result.contains(&k) {
                    stack.push(k);
                }
            }
        }
    }
    result.into_iter().collect()
}

/// Verifica rapidamente se um app fixado (mesmo sem janela visivel) ainda esta rodando em
/// segundo plano (ex.: minimizado para a bandeja).
pub fn has_background_processes(exe: Option<&str>) -> bool {
    !find_app_pids(&[], exe).is_empty()
}

/// Soma a memoria privada apenas dos processos de UM app sob demanda (usado no clique direito
/// quando os widgets de processos estao ocultos — 0% CPU ocioso).
pub fn app_memory_bytes(hwnds: &[isize], exe: Option<&str>) -> Option<u64> {
    use windows::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
    };
    let pids = find_app_pids(hwnds, exe);
    if pids.is_empty() {
        return None;
    }
    let mut total: u64 = 0;
    unsafe {
        for pid in pids {
            if let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                let mut c = PROCESS_MEMORY_COUNTERS_EX {
                    cb: size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
                    ..Default::default()
                };
                if GetProcessMemoryInfo(
                    h,
                    &mut c as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS,
                    c.cb,
                )
                .is_ok()
                {
                    total = total.saturating_add(c.PrivateUsage as u64);
                }
                let _ = CloseHandle(h);
            }
        }
    }
    (total > 0).then_some(total)
}

/// Finaliza a tarefa igual ao Gerenciador de Tarefas (processo, processos em segundo plano e
/// processos filhos). Para o Explorador de Arquivos, fecha as janelas sem derrubar o shell.
pub fn kill_app(hwnds: &[isize], exe: Option<&str>) -> usize {
    use windows::Win32::System::Threading::{TerminateProcess, PROCESS_TERMINATE};
    if exe.is_some_and(is_explorer) {
        for &h in hwnds {
            close(h);
        }
        return hwnds.len();
    }
    let pids = find_app_pids(hwnds, exe);
    let mut killed = 0;
    unsafe {
        for pid in pids {
            if let Ok(h) = OpenProcess(PROCESS_TERMINATE, false, pid) {
                if TerminateProcess(h, 1).is_ok() {
                    killed += 1;
                }
                let _ = CloseHandle(h);
            }
        }
    }
    // Fecha molduras UWP (ApplicationFrameHost) que possam ter ficado abertas.
    for &h in hwnds {
        close(h);
    }
    killed
}

/// Abre o Explorador de Arquivos selecionando o executavel do app.
pub fn open_file_location(exe: &str) {
    let target = launch_target(exe);
    let path = if target.to_lowercase().starts_with("shell:") { exe } else { &target };
    if path.to_lowercase().starts_with("shell:") || !std::path::Path::new(path).exists() {
        return;
    }
    let _ = std::process::Command::new("explorer.exe")
        .arg(format!("/select,{path}"))
        .spawn();
}

/// Abre o executavel como Administrador (elevacao UAC).
pub fn run_as_admin(exe: &str) {
    use windows::core::HSTRING;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let target = launch_target(exe);
    let path = if target.to_lowercase().starts_with("shell:") { exe } else { &target };
    if path.to_lowercase().starts_with("shell:") {
        return;
    }
    let verb = HSTRING::from("runas");
    let file = HSTRING::from(path);
    let dir = std::path::Path::new(path)
        .parent()
        .map(|p| HSTRING::from(p.to_string_lossy().as_ref()));
    unsafe {
        let _ = ShellExecuteW(
            None,
            &verb,
            &file,
            PCWSTR::null(),
            dir.as_ref().map_or(PCWSTR::null(), |d| PCWSTR(d.as_ptr())),
            SW_SHOWNORMAL,
        );
    }
}

// ---------------------------------------------------------------------------
// Nome amigavel do app (FileDescription do executavel)
// ---------------------------------------------------------------------------

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn file_description(path: &str) -> Option<String> {
    unsafe {
        let wpath = wide(path);
        let size = GetFileVersionInfoSizeW(PCWSTR(wpath.as_ptr()), None);
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        GetFileVersionInfoW(PCWSTR(wpath.as_ptr()), None, size, data.as_mut_ptr() as *mut c_void)
            .ok()?;

        let mut ptr: *mut c_void = std::ptr::null_mut();
        let mut len = 0u32;
        let q = wide("\\VarFileInfo\\Translation");
        if !VerQueryValueW(data.as_ptr() as *const c_void, PCWSTR(q.as_ptr()), &mut ptr, &mut len)
            .as_bool()
            || len < 4
        {
            return None;
        }
        let lang = *(ptr as *const u16);
        let codepage = *(ptr as *const u16).add(1);

        let sub = wide(&format!(
            "\\StringFileInfo\\{lang:04x}{codepage:04x}\\FileDescription"
        ));
        let mut vptr: *mut c_void = std::ptr::null_mut();
        let mut vlen = 0u32;
        if !VerQueryValueW(
            data.as_ptr() as *const c_void,
            PCWSTR(sub.as_ptr()),
            &mut vptr,
            &mut vlen,
        )
        .as_bool()
            || vlen == 0
        {
            return None;
        }
        let slice = std::slice::from_raw_parts(vptr as *const u16, vlen as usize);
        // Para no primeiro NUL: alguns exe (Spotify) informam um tamanho maior que o texto
        // e vinha lixo depois do nome.
        let end = slice.iter().position(|c| *c == 0).unwrap_or(slice.len());
        let text = String::from_utf16_lossy(&slice[..end]).trim().to_string();
        (!text.is_empty()).then_some(text)
    }
}

// ---------------------------------------------------------------------------
// Icones
// ---------------------------------------------------------------------------

thread_local! {
    static COM_READY: Cell<bool> = const { Cell::new(false) };
}

fn ensure_com() {
    COM_READY.with(|ready| {
        if !ready.get() {
            unsafe {
                // Se a thread ja estiver em outro modo COM, seguimos mesmo assim.
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            }
            ready.set(true);
        }
    });
}

/// Icone do executavel como `data:image/png;base64,...`.
///
/// Primeiro le o icone direto dos recursos do .exe (resultado sempre igual);
/// se nao der, pede ao shell do Windows (que as vezes devolve um icone generico
/// enquanto o cache dele ainda esta frio, por isso e so o plano B).
pub fn icon_data_url(path: &str) -> Option<String> {
    ensure_com();
    let img = icon_from_resources(path).or_else(|| match icon_from_shell(path) {
        Ok(img) => Some(img),
        Err(e) => {
            #[cfg(debug_assertions)]
            eprintln!("[icon] {path}: {e}");
            let _ = e;
            None
        }
    })?;
    encode_png(&img).ok()
}

/// Imagem RGBA (nao premultiplicada), linhas de cima para baixo.
struct RgbaImage {
    w: u32,
    h: u32,
    px: Vec<u8>,
}

fn encode_png(img: &RgbaImage) -> Result<String, String> {
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, img.w, img.h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut writer = enc.write_header().map_err(|e| format!("png: {e}"))?;
        writer
            .write_image_data(&img.px)
            .map_err(|e| format!("png: {e}"))?;
    }
    Ok(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(out)
    ))
}

/// Le um HBITMAP como BGRA de 32 bits, de cima para baixo.
unsafe fn bitmap_bgra(hbmp: HBITMAP, w: i32, h: i32) -> Option<Vec<u8>> {
    let mut info = BITMAPINFO::default();
    info.bmiHeader = BITMAPINFOHEADER {
        biSize: size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: w,
        biHeight: -h, // negativo = linhas de cima para baixo
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB.0,
        ..Default::default()
    };
    let mut px = vec![0u8; (w * h * 4) as usize];
    let hdc = CreateCompatibleDC(None);
    let lines = GetDIBits(
        hdc,
        hbmp,
        0,
        h as u32,
        Some(px.as_mut_ptr() as *mut c_void),
        &mut info,
        DIB_RGB_COLORS,
    );
    let _ = DeleteDC(hdc);
    (lines != 0).then_some(px)
}

fn bitmap_size(hbmp: HBITMAP) -> Option<(i32, i32)> {
    let mut bm = BITMAP::default();
    let got = unsafe {
        GetObjectW(
            HGDIOBJ(hbmp.0),
            size_of::<BITMAP>() as i32,
            Some(&mut bm as *mut BITMAP as *mut c_void),
        )
    };
    (got != 0 && bm.bmWidth > 0 && bm.bmHeight > 0).then_some((bm.bmWidth, bm.bmHeight))
}

fn swap_bgra_to_rgba(px: &mut [u8]) {
    for p in px.chunks_exact_mut(4) {
        p.swap(0, 2);
    }
}

/// Icone direto dos recursos do executavel (maior tamanho disponivel, ate 128px).
fn icon_from_resources(path: &str) -> Option<RgbaImage> {
    const SIZE_PX: i32 = 128;
    let mut name = [0u16; 260];
    let w: Vec<u16> = path.encode_utf16().collect();
    if w.len() >= name.len() {
        return None;
    }
    name[..w.len()].copy_from_slice(&w);

    unsafe {
        let mut icons = [HICON::default(); 1];
        let n = PrivateExtractIconsW(&name, 0, SIZE_PX, SIZE_PX, Some(&mut icons), None, 0);
        if n == 0 || n == u32::MAX || icons[0].is_invalid() {
            return None;
        }
        let img = hicon_to_image(icons[0]);
        let _ = DestroyIcon(icons[0]);
        img
    }
}

unsafe fn hicon_to_image(hicon: HICON) -> Option<RgbaImage> {
    let mut ii = ICONINFO::default();
    GetIconInfo(hicon, &mut ii).ok()?;
    let img = icon_info_to_image(&ii);
    if !ii.hbmColor.is_invalid() {
        let _ = DeleteObject(HGDIOBJ(ii.hbmColor.0));
    }
    if !ii.hbmMask.is_invalid() {
        let _ = DeleteObject(HGDIOBJ(ii.hbmMask.0));
    }
    img
}

unsafe fn icon_info_to_image(ii: &ICONINFO) -> Option<RgbaImage> {
    if ii.hbmColor.is_invalid() {
        return None; // icone monocromatico: deixa para o plano B
    }
    let (w, h) = bitmap_size(ii.hbmColor)?;
    let mut px = bitmap_bgra(ii.hbmColor, w, h)?;
    if px.chunks_exact(4).all(|p| p[3] == 0) {
        // Icone antigo, sem canal alfa: a transparencia vem da mascara (branco = vazado).
        let mask = bitmap_bgra(ii.hbmMask, w, h)?;
        for (p, m) in px.chunks_exact_mut(4).zip(mask.chunks_exact(4)) {
            p[3] = if m[0] == 0 { 255 } else { 0 };
        }
    }
    swap_bgra_to_rgba(&mut px);
    Some(RgbaImage {
        w: w as u32,
        h: h as u32,
        px,
    })
}

/// Pixels do icone generico (folha em branco) que o shell entrega enquanto ainda nao tem
/// o icone de verdade no cache: pego de um arquivo de tipo que nao existe.
fn generic_shell_icon() -> Option<&'static Vec<u8>> {
    static GENERIC: std::sync::OnceLock<Option<Vec<u8>>> = std::sync::OnceLock::new();
    GENERIC
        .get_or_init(|| {
            let f = std::env::temp_dir().join("taskdock-icone-generico.taskdocksemtipo");
            std::fs::write(&f, b"").ok()?;
            let img = raw_shell_image(&f.to_string_lossy()).ok();
            let _ = std::fs::remove_file(&f);
            img.map(|i| i.px)
        })
        .as_ref()
}

/// Plano B: icone/miniatura que o shell do Windows entregar. O generico (folha em branco)
/// conta como falha, para nao ficar guardado: o frontend tenta de novo depois.
fn icon_from_shell(path: &str) -> Result<RgbaImage, String> {
    let img = raw_shell_image(path)?;
    if generic_shell_icon().is_some_and(|g| *g == img.px) {
        return Err("o shell ainda so tem o icone generico".into());
    }
    Ok(img)
}

fn raw_shell_image(path: &str) -> Result<RgbaImage, String> {
    unsafe {
        let wpath = wide(path);
        let factory: IShellItemImageFactory =
            SHCreateItemFromParsingName(PCWSTR(wpath.as_ptr()), None::<&IBindCtx>)
                .map_err(|e| format!("SHCreateItemFromParsingName: {e}"))?;
        // E_PENDING (0x8000000A): o shell ainda esta gerando o icone em segundo
        // plano. Tentar de novo logo depois costuma funcionar.
        let mut tries = 0;
        let hbmp = loop {
            match factory.GetImage(SIZE { cx: 64, cy: 64 }, SIIGBF_BIGGERSIZEOK | SIIGBF_ICONONLY) {
                Ok(b) => break b,
                Err(e) if e.code().0 as u32 == 0x8000_000A && tries < 20 => {
                    tries += 1;
                    std::thread::sleep(std::time::Duration::from_millis(60));
                }
                Err(e) => return Err(format!("GetImage: {e}")),
            }
        };

        let size = bitmap_size(hbmp);
        let px = size.and_then(|(w, h)| bitmap_bgra(hbmp, w, h));
        let _ = DeleteObject(HGDIOBJ(hbmp.0));
        let ((w, h), mut px) = size
            .zip(px)
            .ok_or_else(|| "nao consegui ler o bitmap do shell".to_string())?;

        // O bitmap do shell vem "premultiplicado": desfaz para o PNG.
        for p in px.chunks_exact_mut(4) {
            let a = p[3] as u32;
            if a != 0 && a != 255 {
                for c in &mut p[..3] {
                    *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
                }
            }
        }
        swap_bgra_to_rgba(&mut px);
        Ok(RgbaImage {
            w: w as u32,
            h: h as u32,
            px,
        })
    }
}

#[cfg(test)]
mod tests {
    /// Diagnostico manual: `cargo test icon_probe -- --nocapture --ignored`
    #[test]
    #[ignore]
    fn icon_probe() {
        for p in [
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Windows\explorer.exe",
        ] {
            println!("{p} => {:?}", super::icon_data_url(p).map(|s| s.len()));
        }
    }

    /// Diagnostico: `cargo test windows_probe -- --nocapture --ignored`
    #[test]
    #[ignore]
    fn windows_probe() {
        for w in super::list_windows() {
            let known = w.aumid.as_deref().map(super::aumid_known);
            let res = w.exe.as_deref().map(|e| super::icon_from_resources(e).is_some());
            let shell = w.aumid.as_deref().map(|a| {
                super::icon_from_shell(&super::aumid_icon_path(a)).map(|i| (i.w, i.h))
            });
            println!(
                "{:?}\n  exe={:?}\n  aumid={:?} known={:?}\n  exe_res={:?} aumid_shell={:?}",
                w.title, w.exe, w.aumid, known, res, shell
            );
        }
        println!("generico: {:?}", super::generic_shell_icon().map(|g| g.len()));
    }
}

// ---------------------------------------------------------------------------
// Estatisticas do sistema
// ---------------------------------------------------------------------------

fn filetime(f: FILETIME) -> u64 {
    ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64
}

/// Mede o uso de CPU entre duas chamadas consecutivas.
#[derive(Default)]
pub struct CpuSampler {
    last: Option<(u64, u64, u64)>, // ocioso, kernel (inclui ocioso), usuario
}

impl CpuSampler {
    /// Uso de CPU em % (0-100). Na primeira chamada devolve 0.
    pub fn sample(&mut self) -> f32 {
        let (mut idle, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default());
        let ok = unsafe { GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)) };
        if ok.is_err() {
            return 0.0;
        }
        let now = (filetime(idle), filetime(kernel), filetime(user));
        let pct = match self.last {
            Some((i0, k0, u0)) => {
                let total = (now.1 - k0) + (now.2 - u0);
                let busy = total.saturating_sub(now.0 - i0);
                if total == 0 {
                    0.0
                } else {
                    busy as f32 * 100.0 / total as f32
                }
            }
            None => 0.0,
        };
        self.last = Some(now);
        pct.clamp(0.0, 100.0)
    }
}

/// Memoria em uso, em %.
pub fn memory_load() -> u32 {
    let mut m = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    unsafe {
        if GlobalMemoryStatusEx(&mut m).is_ok() {
            m.dwMemoryLoad
        } else {
            0
        }
    }
}

/// Memoria fisica total, em bytes.
pub fn total_memory() -> u64 {
    let mut m = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    unsafe {
        if GlobalMemoryStatusEx(&mut m).is_ok() {
            m.ullTotalPhys
        } else {
            0
        }
    }
}

/// Memoria fisica disponivel, em bytes.
pub fn avail_memory() -> u64 {
    let mut m = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    unsafe {
        if GlobalMemoryStatusEx(&mut m).is_ok() {
            m.ullAvailPhys
        } else {
            0
        }
    }
}

/// Tempo ligado do Windows, em segundos.
pub fn uptime_secs() -> u64 {
    unsafe { windows::Win32::System::SystemInformation::GetTickCount64() / 1000 }
}

/// (percentual, carregando?) ou `None` em PCs sem bateria.
pub fn battery() -> Option<(u8, bool)> {
    let mut s = SYSTEM_POWER_STATUS::default();
    unsafe {
        GetSystemPowerStatus(&mut s).ok()?;
    }
    if s.BatteryFlag & 128 != 0 || s.BatteryLifePercent > 100 {
        return None;
    }
    Some((s.BatteryLifePercent, s.ACLineStatus == 1))
}

// ---------------------------------------------------------------------------
// Disco (armazenamento) e Rede (velocidade ao vivo) — ultraleves
// ---------------------------------------------------------------------------

#[derive(serde::Serialize, Clone, PartialEq)]
pub struct DiskInfo {
    pub drive: String,
    pub label: String,
    pub total: u64,
    pub free: u64,
    pub used_pct: u8,
    pub removable: bool,
}

/// Lista discos locais e removiveis (pula rede/CD-ROM para nunca travar).
pub fn disks() -> Vec<DiskInfo> {
    use windows::Win32::Storage::FileSystem::{
        GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW,
    };
    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_FIXED: u32 = 3;
    let mask = unsafe { GetLogicalDrives() };
    let mut out = Vec::new();
    for i in 0..26u8 {
        if mask & (1 << i) == 0 {
            continue;
        }
        let letter = (b'A' + i) as char;
        let root = format!("{letter}:\\");
        let wroot = wide(&root);
        let kind = unsafe { GetDriveTypeW(PCWSTR(wroot.as_ptr())) };
        if kind != DRIVE_FIXED && kind != DRIVE_REMOVABLE {
            continue;
        }
        let (mut total, mut free) = (0u64, 0u64);
        let ok = unsafe {
            GetDiskFreeSpaceExW(
                PCWSTR(wroot.as_ptr()),
                None,
                Some(&mut total),
                Some(&mut free),
            )
            .is_ok()
        };
        if !ok || total == 0 {
            continue;
        }
        let mut vname = [0u16; 128];
        let label = unsafe {
            if GetVolumeInformationW(
                PCWSTR(wroot.as_ptr()),
                Some(&mut vname),
                None,
                None,
                None,
                None,
            )
            .is_ok()
            {
                let end = vname.iter().position(|&c| c == 0).unwrap_or(vname.len());
                String::from_utf16_lossy(&vname[..end]).trim().to_string()
            } else {
                String::new()
            }
        };
        let used = total.saturating_sub(free);
        let used_pct = ((used as f64 / total as f64) * 100.0).round().clamp(0.0, 100.0) as u8;
        out.push(DiskInfo {
            drive: format!("{letter}:"),
            label,
            total,
            free,
            used_pct,
            removable: kind == DRIVE_REMOVABLE,
        });
    }
    out
}

#[derive(serde::Serialize, Clone, PartialEq, Default)]
pub struct NetStats {
    pub rx_bps: u64,
    pub tx_bps: u64,
    pub rx_total: u64,
    pub tx_total: u64,
    pub interface: String,
    /// "internet" | "local" | "offline"
    pub status: String,
    /// "ethernet" | "wifi" | "offline"
    pub kind: String,
    /// Nome da rede Wi-Fi conectada (ou perfil de rede).
    pub ssid: String,
    /// Barras de sinal Wi-Fi (0-4), se conectado via Wi-Fi.
    pub bars: Option<u8>,
}

/// Estado real de internet e tipo de conexao (Ethernet / Wi-Fi / Sem internet), igual ao Windows.
fn connectivity_info() -> (String, String, String, Option<u8>) {
    use windows::Networking::Connectivity::{NetworkConnectivityLevel, NetworkInformation};
    let Ok(profile) = NetworkInformation::GetInternetConnectionProfile() else {
        return ("offline".into(), "offline".into(), String::new(), None);
    };
    let level = profile
        .GetNetworkConnectivityLevel()
        .unwrap_or(NetworkConnectivityLevel::None);
    let status = match level {
        NetworkConnectivityLevel::InternetAccess => "internet",
        NetworkConnectivityLevel::LocalAccess | NetworkConnectivityLevel::ConstrainedInternetAccess => "local",
        _ => "offline",
    };
    let is_wlan = profile.IsWlanConnectionProfile().unwrap_or(false);
    let (mut kind, ssid, bars) = if is_wlan {
        let ssid = profile
            .WlanConnectionProfileDetails()
            .and_then(|d| d.GetConnectedSsid())
            .map(|s| s.to_string())
            .unwrap_or_default();
        let bars = profile
            .GetSignalBars()
            .ok()
            .and_then(|r| r.Value().ok())
            .map(|b| b.min(4));
        ("wifi", ssid, bars)
    } else {
        let iana = profile
            .NetworkAdapter()
            .and_then(|a| a.IanaInterfaceType())
            .unwrap_or(6);
        let k = if iana == 71 { "wifi" } else { "ethernet" };
        let name = profile
            .ProfileName()
            .map(|s| s.to_string())
            .unwrap_or_default();
        (k, name, None)
    };
    if status == "offline" {
        kind = "offline";
    }
    (status.into(), kind.into(), ssid, bars)
}

#[derive(Default)]
pub struct NetSampler {
    last: Option<(std::time::Instant, u64, u64)>,
    session_rx: u64,
    session_tx: u64,
}

impl NetSampler {
    pub fn sample(&mut self) -> NetStats {
        use windows::Win32::NetworkManagement::IpHelper::{
            FreeMibTable, GetIfTable2, IF_TYPE_SOFTWARE_LOOPBACK, MIB_IF_TABLE2,
        };
        use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;

        let (mut status, mut kind, ssid, bars) = connectivity_info();

        let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        let err = unsafe { GetIfTable2(&mut table) };
        if err.0 != 0 || table.is_null() {
            return NetStats {
                status,
                kind,
                ssid,
                bars,
                ..Default::default()
            };
        }
        let (mut rx, mut tx) = (0u64, 0u64);
        let mut best_name = String::new();
        let mut best_bytes = 0u64;
        let mut any_up = false;
        unsafe {
            let count = (*table).NumEntries as usize;
            let rows = std::slice::from_raw_parts((*table).Table.as_ptr(), count);
            for r in rows {
                if r.OperStatus != IfOperStatusUp || r.Type == IF_TYPE_SOFTWARE_LOOPBACK {
                    continue;
                }
                // Filtra interfaces de hardware (ou conectores fisicos) para nao contar
                // interfaces virtuais/filtros duplicando o trafego.
                let flags = r.InterfaceAndOperStatusFlags._bitfield;
                let hw = (flags & 1) != 0; // HardwareInterface
                let filter = (flags & 2) != 0; // FilterInterface
                if !hw || filter {
                    continue;
                }
                any_up = true;
                let in_b = r.InOctets;
                let out_b = r.OutOctets;
                rx = rx.saturating_add(in_b);
                tx = tx.saturating_add(out_b);
                if in_b + out_b >= best_bytes {
                    best_bytes = in_b + out_b;
                    let end = r.Alias.iter().position(|&c| c == 0).unwrap_or(r.Alias.len());
                    best_name = String::from_utf16_lossy(&r.Alias[..end]).trim().to_string();
                }
            }
            FreeMibTable(table as *const c_void);
        }
        if !any_up && status == "offline" {
            kind = "offline".into();
        }
        if !any_up && status != "internet" {
            status = "offline".into();
            kind = "offline".into();
        }

        let now = std::time::Instant::now();
        let (rx_bps, tx_bps) = match self.last {
            Some((t0, r0, s0)) => {
                let dt = now.duration_since(t0).as_secs_f64();
                let dr = rx.saturating_sub(r0);
                let ds = tx.saturating_sub(s0);
                self.session_rx = self.session_rx.saturating_add(dr);
                self.session_tx = self.session_tx.saturating_add(ds);
                if dt > 0.05 {
                    ((dr as f64 / dt) as u64, (ds as f64 / dt) as u64)
                } else {
                    (0, 0)
                }
            }
            None => (0, 0),
        };
        self.last = Some((now, rx, tx));
        NetStats {
            rx_bps,
            tx_bps,
            rx_total: self.session_rx,
            tx_total: self.session_tx,
            interface: best_name,
            status,
            kind,
            ssid,
            bars,
        }
    }
}

// ---------------------------------------------------------------------------
// Dialogos nativos do Windows para exportar/importar CFG (.taskdock.json)
// ---------------------------------------------------------------------------

pub fn save_cfg_dialog(default_name: &str, content: &str) -> Result<Option<String>, String> {
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use windows::Win32::UI::Shell::{
        FileSaveDialog, IFileSaveDialog, FOS_FORCEFILESYSTEM, FOS_OVERWRITEPROMPT,
        SIGDN_FILESYSPATH,
    };
    ensure_com();
    let chosen: Option<String> = unsafe {
        let dlg: IFileSaveDialog = CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("dialog: {e}"))?;
        let _ = dlg.SetOptions(FOS_FORCEFILESYSTEM | FOS_OVERWRITEPROMPT);
        let title = wide(crate::i18n::t("Exportar configuração do taskdock", "Export taskdock configuration"));
        let _ = dlg.SetTitle(PCWSTR(title.as_ptr()));
        let fname = wide(default_name);
        let _ = dlg.SetFileName(PCWSTR(fname.as_ptr()));
        let ext = wide("taskdock.json");
        let _ = dlg.SetDefaultExtension(PCWSTR(ext.as_ptr()));
        let f1_name = wide("TaskDock CFG (*.taskdock.json)");
        let f1_spec = wide("*.taskdock.json");
        let f2_name = wide("JSON (*.json)");
        let f2_spec = wide("*.json");
        let specs = [
            COMDLG_FILTERSPEC { pszName: PCWSTR(f1_name.as_ptr()), pszSpec: PCWSTR(f1_spec.as_ptr()) },
            COMDLG_FILTERSPEC { pszName: PCWSTR(f2_name.as_ptr()), pszSpec: PCWSTR(f2_spec.as_ptr()) },
        ];
        let _ = dlg.SetFileTypes(&specs);
        if dlg.Show(None).is_err() {
            return Ok(None); // usuario cancelou
        }
        let item = dlg.GetResult().map_err(|e| format!("result: {e}"))?;
        let pw = item.GetDisplayName(SIGDN_FILESYSPATH).map_err(|e| format!("path: {e}"))?;
        let path = pw.to_string().map_err(|e| format!("utf16: {e}"))?;
        CoTaskMemFree(Some(pw.0 as *const c_void));
        Some(path)
    };
    if let Some(path) = chosen {
        std::fs::write(&path, content.as_bytes()).map_err(|e| e.to_string())?;
        return Ok(Some(path));
    }
    Ok(None)
}

pub fn open_cfg_dialog() -> Result<Option<String>, String> {
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM,
        SIGDN_FILESYSPATH,
    };
    ensure_com();
    let chosen: Option<String> = unsafe {
        let dlg: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("dialog: {e}"))?;
        let _ = dlg.SetOptions(FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST);
        let title = wide(crate::i18n::t("Importar configuração do taskdock", "Import taskdock configuration"));
        let _ = dlg.SetTitle(PCWSTR(title.as_ptr()));
        let f1_name = wide("TaskDock CFG (*.taskdock.json;*.json)");
        let f1_spec = wide("*.taskdock.json;*.json");
        let specs = [COMDLG_FILTERSPEC {
            pszName: PCWSTR(f1_name.as_ptr()),
            pszSpec: PCWSTR(f1_spec.as_ptr()),
        }];
        let _ = dlg.SetFileTypes(&specs);
        if dlg.Show(None).is_err() {
            return Ok(None);
        }
        let item = dlg.GetResult().map_err(|e| format!("result: {e}"))?;
        let pw = item.GetDisplayName(SIGDN_FILESYSPATH).map_err(|e| format!("path: {e}"))?;
        let path = pw.to_string().map_err(|e| format!("utf16: {e}"))?;
        CoTaskMemFree(Some(pw.0 as *const c_void));
        Some(path)
    };
    if let Some(path) = chosen {
        let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
        if meta.len() > 16 * 1024 * 1024 {
            return Err("Arquivo muito grande (máx. 16 MB)".into());
        }
        let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        return Ok(Some(text));
    }
    Ok(None)
}


// ---------------------------------------------------------------------------
// Qualidade de vida: mover janela entre monitores, Cafeina (Awake),
// conta-gotas de cor, resolver atalhos .lnk e Caps/Num Lock.
// ---------------------------------------------------------------------------

/// Nome da classe Win32 de uma janela (para proteger desktop/shell em atalhos).
pub fn window_class_name(h: isize) -> String {
    let mut buf = [0u16; 128];
    let n = unsafe { GetClassNameW(hwnd_from(h), &mut buf) };
    String::from_utf16_lossy(&buf[..n.max(0) as usize])
}

/// Move a janela `h` para o proximo monitor conectado (preservando estado maximizado ou proporcao).
pub fn move_window_to_next_monitor(h: isize) -> bool {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, HDC, HMONITOR};
    use windows::Win32::UI::WindowsAndMessaging::SWP_NOZORDER;

    let hwnd = hwnd_from(h);
    unsafe {
        if hwnd.is_invalid() || !IsWindowVisible(hwnd).as_bool() {
            return false;
        }
        unsafe extern "system" fn cb(
            hmon: HMONITOR,
            _: HDC,
            _: *mut RECT,
            lparam: LPARAM,
        ) -> BOOL {
            let list = &mut *(lparam.0 as *mut Vec<(isize, RECT, RECT)>);
            let mut mi = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(hmon, &mut mi).as_bool() {
                list.push((hmon.0 as isize, mi.rcMonitor, mi.rcWork));
            }
            BOOL(1)
        }
        let mut mons: Vec<(isize, RECT, RECT)> = Vec::new();
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(cb),
            LPARAM(&mut mons as *mut Vec<(isize, RECT, RECT)> as isize),
        );
        if mons.len() < 2 {
            return false;
        }
        mons.sort_by_key(|(_, m, _)| (m.left, m.top));
        let cur_mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST).0 as isize;
        let idx = mons.iter().position(|(m, _, _)| *m == cur_mon).unwrap_or(0);
        let (_, _, cur_work) = mons[idx];
        let (_, _, next_work) = mons[(idx + 1) % mons.len()];

        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let was_zoomed = IsZoomed(hwnd).as_bool();
        if was_zoomed {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let mut r = RECT::default();
        if GetWindowRect(hwnd, &mut r).is_err() {
            return false;
        }
        let nw_max = (next_work.right - next_work.left).max(200);
        let nh_max = (next_work.bottom - next_work.top).max(160);
        let w = (r.right - r.left).clamp(200, nw_max);
        let h_px = (r.bottom - r.top).clamp(160, nh_max);
        let dx = (r.left - cur_work.left).max(0);
        let dy = (r.top - cur_work.top).max(0);
        let nx = (next_work.left + dx)
            .min(next_work.right - w)
            .max(next_work.left);
        let ny = (next_work.top + dy)
            .min(next_work.bottom - h_px)
            .max(next_work.top);
        let _ = SetWindowPos(hwnd, None, nx, ny, w, h_px, SWP_NOZORDER);
        if was_zoomed {
            let _ = ShowWindow(hwnd, SW_MAXIMIZE);
        }
        let _ = SetForegroundWindow(hwnd);
        true
    }
}

/// Estado do modo "Manter acordado" (Cafeina / Awake): evita descanso de tela e suspensao
/// com 0% de CPU usando uma thread dedicada dormindo em `rx.recv()`.
static AWAKE_ON: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static AWAKE_TX: std::sync::OnceLock<std::sync::Mutex<std::sync::mpsc::Sender<bool>>> =
    std::sync::OnceLock::new();

pub fn is_awake() -> bool {
    AWAKE_ON.load(std::sync::atomic::Ordering::SeqCst)
}

pub fn set_awake(on: bool) -> bool {
    use windows::Win32::System::Power::{
        SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
    };
    let tx = AWAKE_TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<bool>();
        std::thread::spawn(move || {
            for want in rx {
                unsafe {
                    if want {
                        let _ = SetThreadExecutionState(
                            ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED,
                        );
                    } else {
                        let _ = SetThreadExecutionState(ES_CONTINUOUS);
                    }
                }
            }
        });
        std::sync::Mutex::new(tx)
    });
    AWAKE_ON.store(on, std::sync::atomic::Ordering::SeqCst);
    let _ = tx.lock().unwrap().send(on);
    on
}

/// Conta-gotas leve: aguarda o proximo clique esquerdo em qualquer ponto da tela e devolve `#RRGGBB`.
/// Esc ou botao direito cancelam.
pub fn pick_screen_color() -> Option<String> {
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{GetDC, GetPixel, ReleaseDC};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_ESCAPE, VK_LBUTTON, VK_RBUTTON,
    };

    let down = |vk: u16| unsafe { (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0 };
    // Espera soltar o clique inicial no botao do card.
    let t0 = Instant::now();
    while down(VK_LBUTTON.0) && t0.elapsed() < Duration::from_millis(700) {
        std::thread::sleep(Duration::from_millis(15));
    }
    std::thread::sleep(Duration::from_millis(80));

    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(30) {
        if down(VK_ESCAPE.0) || down(VK_RBUTTON.0) {
            return None;
        }
        if down(VK_LBUTTON.0) {
            let mut pt = POINT::default();
            unsafe {
                let _ = GetCursorPos(&mut pt);
                let hdc = GetDC(None);
                if hdc.is_invalid() {
                    return None;
                }
                let col = GetPixel(hdc, pt.x, pt.y);
                let _ = ReleaseDC(None, hdc);
                if col.0 == 0xFFFF_FFFF {
                    return None;
                }
                let r = (col.0 & 0xFF) as u8;
                let g = ((col.0 >> 8) & 0xFF) as u8;
                let b = ((col.0 >> 16) & 0xFF) as u8;
                return Some(format!("#{r:02X}{g:02X}{b:02X}"));
            }
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    None
}

/// Resolve um arquivo arrastado para a barra (`.exe` ou atalho `.lnk`) para o caminho real do `.exe`.
pub fn resolve_shortcut(path: &str) -> Option<String> {
    use std::path::Path;
    use windows::core::Interface;
    use windows::Win32::System::Com::{
        CoCreateInstance, IPersistFile, CLSCTX_INPROC_SERVER, STGM_READ,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

    let p = Path::new(path);
    let ext = p.extension().and_then(|e| e.to_str())?.to_ascii_lowercase();
    if ext == "exe" && p.is_file() {
        return Some(path.to_string());
    }
    if ext != "lnk" {
        return None;
    }
    ensure_com();
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
        let pf: IPersistFile = link.cast().ok()?;
        let w = wide(path);
        pf.Load(PCWSTR(w.as_ptr()), STGM_READ).ok()?;
        let mut buf = [0u16; 1024];
        link.GetPath(&mut buf, std::ptr::null_mut(), 0).ok()?;
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let target = String::from_utf16_lossy(&buf[..end]).trim().to_string();
        if target.to_ascii_lowercase().ends_with(".exe") && Path::new(&target).is_file() {
            Some(target)
        } else {
            None
        }
    }
}

/// Estado instantaneo das teclas Caps Lock e Num Lock (sem polling nem alocacao).
pub fn lock_keys() -> (bool, bool) {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, VK_CAPITAL, VK_NUMLOCK};
    unsafe {
        let caps = (GetKeyState(VK_CAPITAL.0 as i32) & 1) != 0;
        let num = (GetKeyState(VK_NUMLOCK.0 as i32) & 1) != 0;
        (caps, num)
    }
}

/// O que abrir para um app fixado. Alguns nao abrem pelo exe da janela deles:
/// - Steam: a janela e do steamwebhelper.exe (um auxiliar que sozinho nao abre nada);
///   abre o steam.exe, que tambem traz de volta a Steam escondida na bandeja.
/// - Apps da Store (C:\Program Files\WindowsApps\...): o Windows nao deixa abrir o exe
///   direto e o caminho muda a cada atualizacao; abre pelo id do app (shell:AppsFolder).
pub fn launch_target(exe: &str) -> String {
    store_app_target(exe)
        .or_else(|| helper_main_exe(exe))
        .unwrap_or_else(|| exe.to_string())
}

/// Exe auxiliar (nome com "helper"): o exe principal numa pasta acima com o nome dela
/// (Steam\bin\cef\...\steamwebhelper.exe -> Steam\steam.exe).
fn helper_main_exe(exe: &str) -> Option<String> {
    let path = std::path::Path::new(exe);
    let stem = path.file_stem()?.to_string_lossy().to_lowercase();
    if !stem.contains("helper") {
        return None;
    }
    for dir in path.ancestors().skip(1).take(6) {
        let name = dir.file_name()?.to_string_lossy().into_owned();
        let cand = dir.join(format!("{name}.exe"));
        if cand.is_file() {
            return Some(cand.to_string_lossy().into_owned());
        }
    }
    None
}

fn store_app_target(exe: &str) -> Option<String> {
    const DIR: &str = "\\windowsapps\\";
    let i = exe.to_lowercase().find(DIR)?;
    let rest = &exe[i + DIR.len()..];
    let (full, rel) = rest.split_once('\\')?;
    // Nome completo do pacote: Nome_Versao_Arquitetura_Recurso_IdDoEditor.
    let parts: Vec<&str> = full.split('_').collect();
    if parts.len() < 5 {
        return None;
    }
    let family = format!("{}_{}", parts[0], parts[parts.len() - 1]);
    let dir = std::path::Path::new(&exe[..i + DIR.len()]).join(full);
    // O app atualizou desde que foi fixado: a pasta atual do pacote.
    let dir = if dir.join("AppxManifest.xml").is_file() { dir } else { package_dir(&family)? };
    let manifest = std::fs::read_to_string(dir.join("AppxManifest.xml")).ok()?;
    let id = manifest_app_id(&manifest, rel)?;
    Some(format!("shell:AppsFolder\\{family}!{id}"))
}

fn xml_attr(tag: &str, name: &str) -> Option<String> {
    let k = format!(" {name}=\"");
    let s = tag.find(&k)? + k.len();
    tag[s..].split('"').next().map(str::to_string)
}

/// Id do <Application> do manifesto que roda `rel` (ou o primeiro).
fn manifest_app_id(xml: &str, rel: &str) -> Option<String> {
    let mut first = None;
    for chunk in xml.split("<Application ").skip(1) {
        let tag = format!(" {}", chunk.split('>').next().unwrap_or(""));
        let Some(id) = xml_attr(&tag, "Id") else { continue };
        if xml_attr(&tag, "Executable").is_some_and(|e| e.replace('/', "\\").eq_ignore_ascii_case(rel)) {
            return Some(id);
        }
        first.get_or_insert(id);
    }
    first
}

/// Pasta instalada de um pacote da Store pela familia (nao muda entre versoes).
fn package_dir(family: &str) -> Option<std::path::PathBuf> {
    use windows::core::{HSTRING, PCWSTR, PWSTR};
    use windows::Win32::Storage::Packaging::Appx::{GetPackagePathByFullName, GetPackagesByPackageFamily};
    unsafe {
        let fam = HSTRING::from(family);
        let (mut count, mut len) = (0u32, 0u32);
        let _ = GetPackagesByPackageFamily(&fam, &mut count, None, &mut len, None);
        if count == 0 || len == 0 {
            return None;
        }
        let mut names = vec![PWSTR::null(); count as usize];
        let mut buf = vec![0u16; len as usize];
        if GetPackagesByPackageFamily(&fam, &mut count, Some(names.as_mut_ptr()), &mut len, Some(PWSTR(buf.as_mut_ptr())))
            .is_err()
        {
            return None;
        }
        let full = PCWSTR(names.first()?.0);
        let mut plen = 0u32;
        let _ = GetPackagePathByFullName(full, &mut plen, None);
        if plen == 0 {
            return None;
        }
        let mut p = vec![0u16; plen as usize];
        if GetPackagePathByFullName(full, &mut plen, Some(PWSTR(p.as_mut_ptr()))).is_err() {
            return None;
        }
        let end = p.iter().position(|c| *c == 0).unwrap_or(p.len());
        Some(std::path::PathBuf::from(String::from_utf16_lossy(&p[..end])))
    }
}

/// Verifica se o HWND ainda existe e tem janela visivel ou minimizada (para trazer para frente).
pub fn is_window_visible_or_minimized(hwnd: isize) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::IsWindow;
    let h = hwnd_from(hwnd);
    unsafe { IsWindow(Some(h)).as_bool() && (IsWindowVisible(h).as_bool() || IsIconic(h).as_bool()) }
}

/// App em execucao com janela na bandeja / segundo plano (listado sob demanda no card da Bandeja).
#[derive(serde::Serialize, Clone)]
pub struct TrayApp {
    pub name: String,
    pub exe: String,
    pub hwnd: Option<isize>,
    /// `true` se esta minimizado para a bandeja / segundo plano (sem janela aberta na tela).
    pub in_tray: bool,
    pub mem_bytes: u64,
    pub procs: usize,
}

fn is_system_background_exe(low_path: &str) -> bool {
    let fname = std::path::Path::new(low_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(low_path);
    // Mantem utilitarios reais de bandeja (Seguranca do Windows, OneDrive).
    if matches!(fname, "securityhealthsystray.exe" | "onedrive.exe") {
        return false;
    }
    if low_path.contains("\\windows\\systemapps\\")
        || low_path.contains("\\windows\\immersivecontrolpanel\\")
        || low_path.contains("\\windows\\system32\\")
        || low_path.contains("\\windows\\syswow64\\")
    {
        return true;
    }
    matches!(
        fname,
        "explorer.exe"
            | "applicationframehost.exe"
            | "msedgewebview2.exe"
            | "webviewhost.exe"
            | "runtimebroker.exe"
            | "shellexperiencehost.exe"
            | "startmenuexperiencehost.exe"
            | "searchhost.exe"
            | "searchapp.exe"
            | "textinputhost.exe"
            | "lockapp.exe"
            | "conhost.exe"
            | "ctfmon.exe"
            | "dwm.exe"
            | "sihost.exe"
            | "taskhostw.exe"
            | "dllhost.exe"
            | "backgroundtaskhost.exe"
            | "widgets.exe"
            | "widgetservice.exe"
            | "phoneexperiencehost.exe"
            | "crossdeviceresume.exe"
            | "gamebar.exe"
            | "gamebarftserver.exe"
            | "taskdock.exe"
            | "nvidia overlay.exe"
            | "nvcontainer.exe"
            | "crashpad_handler.exe"
            | "crashhandler.exe"
            | "crashhandler64.exe"
            | "steamerrorreporter.exe"
            | "steamerrorreporter64.exe"
            | "language_server_windows_x64.exe"
    )
}

/// Lista sob demanda os apps rodando em segundo plano / bandeja (e os abertos), com icone,
/// nome amigavel e RAM — usando apenas APIs padrao do Windows (0% CPU quando o card esta fechado).
pub fn list_tray_apps() -> Vec<TrayApp> {
    use std::collections::{HashMap, HashSet};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
    };

    // 1) Janelas visiveis reais (mesmo criterio da barra) para distinguir "Aberto" vs "2o plano".
    let open_wins = list_windows();
    let mut visible_by_key: HashMap<String, isize> = HashMap::new();
    for w in &open_wins {
        if let Some(ref e) = w.exe {
            let resolved = launch_target(e);
            let k = if resolved.to_lowercase().starts_with("shell:") {
                e.to_lowercase()
            } else {
                resolved.to_lowercase()
            };
            visible_by_key.entry(k).or_insert(w.hwnd);
        }
    }

    // 2) Todas as janelas top-level (inclusive ocultas da bandeja!) para achar apps GUI ativos.
    let mut all_hwnds: Vec<isize> = Vec::new();
    unsafe {
        let _ = EnumWindows(
            Some(collect),
            LPARAM(&mut all_hwnds as *mut Vec<isize> as isize),
        );
    }
    let own = std::process::id();
    let mut pid_hwnd: HashMap<u32, isize> = HashMap::new();
    let mut gui_pids: HashSet<u32> = HashSet::new();
    for &h in &all_hwnds {
        let p = window_pid(h);
        if p > 4 && p != own {
            gui_pids.insert(p);
            pid_hwnd.entry(p).or_insert(h);
        }
    }

    // 3) Agrupa por executavel resolvido (ex.: steamwebhelper -> steam.exe).
    struct Entry {
        exe: String,
        hwnd: Option<isize>,
        in_tray: bool,
        mem: u64,
        procs: usize,
    }
    let mut by_key: HashMap<String, Entry> = HashMap::new();
    let mut exe_for_pid: HashMap<u32, String> = HashMap::new();

    for &p in &gui_pids {
        let Some(raw) = process_exe(p) else { continue };
        let resolved = launch_target(&raw);
        let exe = if resolved.to_lowercase().starts_with("shell:") { raw } else { resolved };
        let low = exe.to_lowercase();
        if is_system_background_exe(&low) {
            continue;
        }
        exe_for_pid.insert(p, low.clone());
        let vis_hwnd = visible_by_key.get(&low).copied();
        let entry = by_key.entry(low).or_insert(Entry {
            exe,
            hwnd: vis_hwnd.or_else(|| pid_hwnd.get(&p).copied()),
            in_tray: vis_hwnd.is_none(),
            mem: 0,
            procs: 0,
        });
        if vis_hwnd.is_some() {
            entry.in_tray = false;
            entry.hwnd = vis_hwnd;
        }
    }

    // 4) Soma RAM e contagem de processos de cada app encontrado (1 unico snapshot).
    unsafe {
        if let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            let mut pe = PROCESSENTRY32W {
                dwSize: size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut ok = Process32FirstW(snap, &mut pe).is_ok();
            while ok {
                let pid = pe.th32ProcessID;
                if pid > 4 && pid != own {
                    let key_opt = exe_for_pid.get(&pid).cloned().or_else(|| {
                        let raw = process_exe(pid)?;
                        let resolved = launch_target(&raw);
                        let exe = if resolved.to_lowercase().starts_with("shell:") { raw } else { resolved };
                        let low = exe.to_lowercase();
                        by_key.contains_key(&low).then_some(low)
                    });
                    if let Some(k) = key_opt {
                        if let Some(ent) = by_key.get_mut(&k) {
                            ent.procs += 1;
                            if let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                                let mut c = PROCESS_MEMORY_COUNTERS_EX {
                                    cb: size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
                                    ..Default::default()
                                };
                                if GetProcessMemoryInfo(
                                    h,
                                    &mut c as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS,
                                    c.cb,
                                )
                                .is_ok()
                                {
                                    ent.mem = ent.mem.saturating_add(c.PrivateUsage as u64);
                                }
                                let _ = CloseHandle(h);
                            }
                        }
                    }
                }
                ok = Process32NextW(snap, &mut pe).is_ok();
            }
            let _ = CloseHandle(snap);
        }
    }

    let mut out: Vec<TrayApp> = by_key
        .into_values()
        .map(|e| {
            let name = file_description(&e.exe).unwrap_or_else(|| {
                std::path::Path::new(&e.exe)
                    .file_stem()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| e.exe.clone())
            });
            TrayApp {
                name,
                exe: e.exe,
                hwnd: e.hwnd,
                in_tray: e.in_tray,
                mem_bytes: e.mem,
                procs: e.procs.max(1),
            }
        })
        .collect();

    // Apps ocultos na bandeja / 2o plano primeiro, depois apps abertos, em ordem alfabetica.
    out.sort_by(|a, b| {
        b.in_tray
            .cmp(&a.in_tray)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    out
}

#[cfg(test)]
mod launch_target_tests {
    use super::*;

    #[test]
    fn manifest_picks_matching_app() {
        let xml = r#"<Applications><Application Id="Other" Executable="a\b.exe"/><Application Id="Spotify" Executable="Spotify.exe" EntryPoint="x"></Application></Applications>"#;
        assert_eq!(manifest_app_id(xml, "Spotify.exe").as_deref(), Some("Spotify"));
        assert_eq!(manifest_app_id(xml, "nada.exe").as_deref(), Some("Other"));
    }

    #[test]
    fn plain_exe_unchanged() {
        assert_eq!(launch_target(r"C:\Program Files\App\app.exe"), r"C:\Program Files\App\app.exe");
    }

    /// Com um app da Store instalado de verdade (o Calculadora vem com o Windows).
    #[test]
    fn store_exe_to_aumid() {
        let Some(dir) = package_dir("Microsoft.WindowsCalculator_8wekyb3d8bbwe") else { return };
        let exe = dir.join("CalculatorApp.exe").to_string_lossy().into_owned();
        let t = launch_target(&exe);
        assert!(t.starts_with("shell:AppsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!"), "{t}");
        // Versao antiga que nao existe mais: acha a atual pela familia.
        let old = r"C:\Program Files\WindowsApps\Microsoft.WindowsCalculator_1.0.0.0_x64__8wekyb3d8bbwe\CalculatorApp.exe";
        assert_eq!(launch_target(old), t);
    }

    #[test]
    fn helper_goes_to_main_exe() {
        let base = std::env::temp_dir().join("taskdock-helper-test");
        let cef = base.join("Steam").join("bin").join("cef").join("cef.win7x64");
        std::fs::create_dir_all(&cef).unwrap();
        std::fs::write(base.join("Steam").join("steam.exe"), b"").unwrap();
        let helper = cef.join("steamwebhelper.exe").to_string_lossy().into_owned();
        assert_eq!(launch_target(&helper).to_lowercase(), base.join("Steam").join("steam.exe").to_string_lossy().to_lowercase());
        let _ = std::fs::remove_dir_all(&base);
    }
}

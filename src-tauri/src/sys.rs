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
    DestroyIcon, EnumWindows, GetCursorPos, GetWindowRect, GetClassNameW, GetForegroundWindow, GetIconInfo, GetWindow,
    GetWindowLongW, HICON, ICONINFO, PrivateExtractIconsW,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    PostMessageW, SetForegroundWindow, ShowWindow, GWL_EXSTYLE, GW_OWNER, SW_MINIMIZE, SW_RESTORE,
    WM_CLOSE, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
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

/// Janelas abertas, da mais ao topo (Z-order) para a mais ao fundo.
pub fn list_windows() -> Vec<OpenWindow> {
    let mut handles: Vec<isize> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(collect), LPARAM(&mut handles as *mut Vec<isize> as isize));
    }
    let own_pid = std::process::id();
    handles
        .into_iter()
        .filter_map(|h| inspect(hwnd_from(h), own_pid))
        .collect()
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
        let aumid = window_aumid(hwnd).or_else(|| process_aumid(pid));
        Some(OpenWindow {
            hwnd: hwnd.0 as isize,
            title,
            exe,
            aumid,
        })
    }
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

/// A janela em foco ocupa o monitor principal inteiro (jogo, video, F11...)?
///
/// Compara o retangulo da janela com o do monitor (nao com a area de trabalho): janelas
/// maximizadas ficam dentro da area de trabalho e nao contam. O fundo da area de trabalho
/// (que tambem cobre a tela toda) e a propria barra sao ignorados.
pub fn fullscreen_on_primary() -> Option<bool> {
    const MONITORINFOF_PRIMARY: u32 = 1;
    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_invalid() {
            return Some(false);
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(fg, Some(&mut pid));
        if pid == std::process::id() {
            return None; // foco na propria barra: mantem como esta
        }
        let mut cbuf = [0u16; 64];
        let n = GetClassNameW(fg, &mut cbuf);
        let class = String::from_utf16_lossy(&cbuf[..n.max(0) as usize]);
        if matches!(class.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd") {
            return Some(false);
        }
        if !IsWindowVisible(fg).as_bool() || IsIconic(fg).as_bool() {
            return Some(false);
        }
        let hmon = MonitorFromWindow(fg, MONITOR_DEFAULTTONULL);
        if hmon.is_invalid() {
            return Some(false);
        }
        let mut mi = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(hmon, &mut mi).as_bool() || mi.dwFlags & MONITORINFOF_PRIMARY == 0 {
            return Some(false);
        }
        let mut r = Default::default();
        if GetWindowRect(fg, &mut r).is_err() {
            return Some(false);
        }
        let m = mi.rcMonitor;
        Some(r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom)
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

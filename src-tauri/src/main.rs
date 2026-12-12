#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod config;
mod i18n;
mod devices;
mod net;
mod audio;
mod account;
mod checklist;
mod clipboard;
mod dnd;
mod notif;
mod extras;
mod hotkeys;
mod preview;
mod startup;
mod sys;
mod taskbar;
mod update;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::menu::{CheckMenuItem, Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, RunEvent, State, WebviewWindow,
    WindowEvent,
};
use windows::Win32::Foundation::RECT;

/// Widgets atualmente visiveis na barra (evita qualquer trabalho em segundo plano para
/// recursos que o usuario nao esta usando).
const WIDGET_NET: u32 = 1 << 0;
const WIDGET_DISK: u32 = 1 << 1;
const WIDGET_NOTIF: u32 = 1 << 2;
const WIDGET_PROCS: u32 = 1 << 4;
const WIDGET_MEDIA: u32 = 1 << 5;
const WIDGET_AUDIO: u32 = 1 << 6;
const WIDGET_BRIGHT: u32 = 1 << 7;
const WIDGET_RADIOS: u32 = 1 << 8;
const WIDGET_DEVICES: u32 = 1 << 9;
const WIDGET_CPU_MEM: u32 = 1 << 10;
const WIDGET_BAT: u32 = 1 << 11;
const WIDGET_CLIP: u32 = 1 << 12;
static ACTIVE_WIDGETS: AtomicU32 = AtomicU32::new(
    WIDGET_NOTIF | WIDGET_MEDIA | WIDGET_AUDIO | WIDGET_CPU_MEM | WIDGET_CLIP,
);

/// Medidas visuais (largura, altura em px logicos CSS) do `#bar` de cada barra.
/// Largura 0 = largura toda do monitor (`full_width`). Altura e so a da barra (sem `edge_distance`).
static BAR_DIMS: LazyLock<Mutex<HashMap<String, (f64, f64)>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
/// Quais janelas pediram vidro fosco (para re-sincronizar ao vivo se o usuario ligar/desligar
/// "Efeitos de transparencia" no Windows).
static DOCK_FROSTED: AtomicBool = AtomicBool::new(false);
static DOCK_BLUR_LIVE: AtomicBool = AtomicBool::new(false);
static RADIO_FROSTED: AtomicBool = AtomicBool::new(false);
static MENU_FROSTED: AtomicBool = AtomicBool::new(false);

/// Chaves dos apps na ordem em que aparecem na barra (o frontend manda; usado no Win+N).
static TILE_ORDER: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// O dock esta substituindo a barra de tarefas do Windows?
static REPLACE: AtomicBool = AtomicBool::new(false);

/// Ultima vez que vimos o menu Iniciar aberto (o laco de 300 ms atualiza).
static START_SEEN: Mutex<Option<Instant>> = Mutex::new(None);
/// O menu estava aberto quando o botao Iniciar foi pressionado?
static START_WAS_OPEN: AtomicBool = AtomicBool::new(false);
/// Janela de tolerancia: o clique no dock ja pode ter fechado o menu antes de lermos o foco.
const START_RECENT: Duration = Duration::from_millis(900);

// ---------------------------------------------------------------------------
// Modelo de dados enviado ao frontend
// ---------------------------------------------------------------------------

/// Um item do dock: um app fixado e/ou em execucao.
#[derive(Clone, Serialize, PartialEq, Default)]
struct Tile {
    /// Identificador estavel (caminho do exe em minusculas, ou `win:<hwnd>`).
    key: String,
    name: String,
    /// Texto do tooltip.
    tip: String,
    /// Executavel de onde sai o icone.
    icon_path: Option<String>,
    /// Executavel que pode ser fixado/aberto (None para apps UWP).
    exe: Option<String>,
    pinned: bool,
    running: bool,
    active: bool,
    count: usize,
    /// Monitores (HMONITOR) onde ha janelas abertas deste app (para "so apps deste monitor").
    monitors: Vec<isize>,
}

#[derive(Serialize, Clone)]
struct Battery {
    percent: u8,
    charging: bool,
}

/// Um programa no widget "mais memoria".
#[derive(Serialize, Clone)]
struct ProcMem {
    name: String,
    exe: String,
    bytes: u64,
}

/// Um programa no card de CPU (os que mais usam processador).
#[derive(Serialize, Clone)]
struct ProcCpu {
    name: String,
    exe: String,
    /// 0-100 (% da maquina toda).
    cpu: f32,
}

#[derive(Serialize, Clone)]
struct AppUsage {
    /// Memoria privada somada de todos os processos do app.
    bytes: u64,
    /// CPU do app, 0-100 (% da maquina toda, como no Gerenciador de Tarefas).
    cpu: f32,
}

#[derive(Serialize, Clone)]
struct Stats {
    cpu: f32,
    mem: u32,
    battery: Option<Battery>,
    /// Os 3 programas que mais usam memoria (so vem a cada ~3 s).
    procs: Option<Vec<ProcMem>>,
    /// Os 3 programas que mais usam CPU (junto com `procs`).
    cpu_procs: Option<Vec<ProcCpu>>,
    /// Quantas notificacoes ha na central (bolinha no sino; junto com `procs`).
    notif_count: Option<usize>,
    /// "Nao perturbe" do Windows ligado (junto com `procs`).
    dnd: Option<bool>,
    /// Uso dos apps em foco em cada monitor: chave do app -> memoria e CPU.
    focus_usage: HashMap<String, AppUsage>,
    total_mem: u64,
    avail_mem: u64,
    uptime: u64,
    cpu_cores: usize,
    /// Trafego de rede ao vivo (so vem quando o widget/card de rede esta ativo).
    net: Option<sys::NetStats>,
    /// Espaco em disco (a cada ~30 s, ou quando o card de disco abre).
    disks: Option<Vec<sys::DiskInfo>>,
}

/// Estado dos widgets de sistema (audio, midia, brilho, radios).
#[derive(Serialize, Clone, PartialEq, Default)]
struct Extras {
    audio: extras::Audio,
    media: Option<extras::Media>,
    brightness: Option<u8>,
    radios: extras::Radios,
    /// Bateria dos aparelhos conectados (mouse/teclado Logitech, Bluetooth).
    devices: Vec<devices::DeviceBattery>,
}

static EXTRAS: Mutex<Option<Extras>> = Mutex::new(None);

#[derive(Default)]
struct Inner {
    tiles: Vec<Tile>,
    /// tile key -> janelas (mais ao topo primeiro)
    windows: HashMap<String, Vec<isize>>,
    /// hwnd -> titulo da janela (para a previa)
    titles: HashMap<isize, String>,
    /// Ordem estavel dos apps em execucao que nao estao fixados.
    order: Vec<String>,
    /// exe (minusculo) -> nome amigavel
    names: HashMap<String, String>,
    /// AppUserModelID -> o shell tem icone para ele? (consultado uma vez por id)
    aumid_known: HashMap<String, bool>,
    /// exe (minusculo) -> icone aprendido pelo AppUserModelID das janelas dele, para o
    /// fixado fechado continuar com o mesmo icone (ex.: o roxo do Brave Nightly).
    exe_icons: HashMap<String, String>,
    /// exe (minusculo) -> data URL do icone
    icons: HashMap<String, Option<String>>, // so sucessos
    /// Ultima janela de app que teve foco (o dock nao ativa a si mesmo).
    last_active: Option<isize>,
    /// Barra (label da janela) -> app na frente no monitor dela.
    monitor_focus: HashMap<String, Option<String>>,
    /// Ultima medicao de uso por exe (para exibir RAM/CPU no menu do clique direito de apps).
    exe_usage: HashMap<String, AppUsage>,
    config_dir: PathBuf,
    config: config::Config,
}

struct Shared(Mutex<Inner>);

// ---------------------------------------------------------------------------
// Atualizacao da lista de apps
// ---------------------------------------------------------------------------

fn is_frame_host(exe: &str) -> bool {
    exe.to_lowercase().ends_with("applicationframehost.exe")
}

/// Item do shell (`shell:AppsFolder\...`), e nao o caminho de um exe.
fn is_shell_path(exe: &str) -> bool {
    exe.get(..6).is_some_and(|p| p.eq_ignore_ascii_case("shell:"))
}

/// Icone de uma janela: pelo AppUserModelID, como a barra do Windows (um mesmo exe pode
/// ter varios icones, ex.: Brave Nightly), ou o do exe se o shell nao conhecer o id.
fn window_icon(st: &mut Inner, w: &sys::OpenWindow) -> Option<String> {
    if let Some(id) = &w.aumid {
        if aumid_known(st, id) {
            let path = sys::aumid_icon_path(id);
            // Um site instalado como app (Google Chat no Chrome...) roda no exe do
            // navegador, e a janela Executar/Painel de Controle no explorer.exe: o icone
            // deles nao pode virar o do navegador/Explorer fixado.
            if !is_own_app(w, id) {
                if let Some(e) = w.exe.as_deref().filter(|e| !is_frame_host(e)) {
                    st.exe_icons.insert(e.to_lowercase(), path.clone());
                }
            }
            return Some(path);
        }
    }
    w.exe.clone()
}

fn aumid_known(st: &mut Inner, id: &str) -> bool {
    *st
        .aumid_known
        .entry(id.to_string())
        .or_insert_with(|| sys::aumid_known(id))
}

/// Janela que e um app proprio, embora rode no exe de outro: site instalado como app pelo
/// navegador (Chrome, Edge, Brave...) ou janela do shell no explorer.exe (Executar, Painel
/// de Controle...), que a barra do Windows mostra separada do Explorador de Arquivos.
fn is_own_app(w: &sys::OpenWindow, id: &str) -> bool {
    sys::is_web_app(id)
        || (w.exe.as_deref().is_some_and(sys::is_explorer)
            && !id.eq_ignore_ascii_case("Microsoft.Windows.Explorer"))
}

/// App proprio (ver `is_own_app`): o caminho `shell:AppsFolder\<id>` do atalho dele, que
/// da o nome, o icone e abre o app.
fn web_app_path(st: &mut Inner, w: &sys::OpenWindow) -> Option<String> {
    let id = w.aumid.as_deref().filter(|id| is_own_app(w, id))?;
    aumid_known(st, id).then(|| sys::aumid_icon_path(id))
}

fn tile_key(st: &mut Inner, w: &sys::OpenWindow) -> String {
    // Apps instalados pelo navegador ficam separados do navegador (como na barra do Windows).
    if let Some(p) = web_app_path(st, w) {
        return p.to_lowercase();
    }
    match &w.exe {
        Some(e) if !is_frame_host(e) => e.to_lowercase(),
        // Apps UWP (e janelas sem exe legivel): um item por janela.
        _ => format!("win:{}", w.hwnd),
    }
}

fn friendly_name(st: &mut Inner, exe: &str) -> String {
    let k = exe.to_lowercase();
    if let Some(n) = st.names.get(&k) {
        return n.clone();
    }
    let name = if is_shell_path(exe) {
        sys::shell_display_name(exe)
    } else {
        sys::file_description(exe)
    };
    let name = name.unwrap_or_else(|| {
        Path::new(exe)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| exe.to_string())
    });
    st.names.insert(k, name.clone());
    name
}

#[allow(clippy::too_many_arguments)]
fn make_tile(
    key: String,
    name: String,
    exe: Option<String>,
    icon_path: Option<String>,
    pinned: bool,
    group: Option<&Vec<&sys::OpenWindow>>,
    active: Option<isize>,
    win_mons: &HashMap<isize, isize>,
) -> Tile {
    let count = group.map_or(0, |g| g.len());
    let is_active = match (group, active) {
        (Some(g), Some(a)) => g.iter().any(|w| w.hwnd == a),
        _ => false,
    };
    let mut monitors: Vec<isize> = group
        .map(|g| {
            let mut ms: Vec<isize> = g
                .iter()
                .filter_map(|w| win_mons.get(&w.hwnd).copied().filter(|&m| m != 0))
                .collect();
            ms.sort_unstable();
            ms.dedup();
            ms
        })
        .unwrap_or_default();
    // Se todas as janelas estao minimizadas, ainda associamos pelo monitor mais proximo.
    if monitors.is_empty() {
        if let Some(g) = group {
            for w in g {
                let m = sys::dock_monitor(w.hwnd);
                if m != 0 && !monitors.contains(&m) {
                    monitors.push(m);
                }
            }
            monitors.sort_unstable();
        }
    }
    let tip = match group {
        Some(g) if g.len() == 1 && g[0].title != name => format!("{name} — {}", g[0].title),
        Some(g) if g.len() > 1 => format!("{name} · {} {}", g.len(), i18n::t("janelas", "windows")),
        _ => name.clone(),
    };
    Tile {
        key,
        name,
        tip,
        icon_path,
        exe,
        pinned,
        running: count > 0,
        active: is_active,
        count,
        monitors,
    }
}

/// Itens para um app: um so (agrupado) ou um por janela. Com "agrupar" desligado, a
/// primeira janela (por hwnd, para a ordem nao pular) fica com a chave do app, para o
/// fixado continuar sendo o mesmo; as outras viram `win:<hwnd>`.
#[allow(clippy::type_complexity)]
fn split_group<'a>(
    key: &str,
    g: Option<&Vec<&'a sys::OpenWindow>>,
    group_on: bool,
) -> Vec<(String, Option<Vec<&'a sys::OpenWindow>>)> {
    match g {
        None => vec![(key.to_string(), None)],
        Some(g) if group_on || g.len() <= 1 => vec![(key.to_string(), Some(g.clone()))],
        Some(g) => {
            let mut ws = g.clone();
            ws.sort_by_key(|w| w.hwnd);
            ws.iter()
                .enumerate()
                .map(|(i, w)| {
                    let k = if i == 0 { key.to_string() } else { format!("win:{}", w.hwnd) };
                    (k, Some(vec![*w]))
                })
                .collect()
        }
    }
}

/// Recalcula os itens do dock e avisa o frontend se algo mudou.
fn refresh(app: &AppHandle) {
    let shared = app.state::<Shared>();
    let wins = sys::list_windows(); // fora do lock: faz varias chamadas ao Windows
    let fg = sys::foreground_hwnd();
    // Monitor de cada janela (minimizadas = 0) e de cada barra.
    let win_mons: Vec<(isize, isize)> = wins.iter().map(|w| (w.hwnd, sys::app_window_monitor(w.hwnd))).collect();
    let win_mon_map: HashMap<isize, isize> = win_mons.iter().copied().collect();
    let dock_mons: Vec<(String, isize)> = docks(app)
        .iter()
        .filter_map(|d| d.hwnd().ok().map(|h| (d.label().to_string(), sys::dock_monitor(h.0 as isize))))
        .collect();
    let mut focus_changes: Vec<(String, Option<String>)> = Vec::new();

    let changed = {
        let mut st = shared.0.lock().unwrap();

        let mut groups: HashMap<String, Vec<&sys::OpenWindow>> = HashMap::new();
        let mut seen: Vec<String> = Vec::new();
        for w in &wins {
            let k = tile_key(&mut st, w);
            if !groups.contains_key(&k) {
                seen.push(k.clone());
            }
            groups.entry(k).or_default().push(w);
        }

        // Quem esta ativo? Se o foco esta no proprio dock, mantem o anterior.
        let all: HashSet<isize> = wins.iter().map(|w| w.hwnd).collect();
        if all.contains(&fg) {
            st.last_active = Some(fg);
        } else if sys::window_pid(fg) != std::process::id() {
            st.last_active = None;
        }
        let active = st.last_active;

        // Ordem estavel: o EnumWindows muda a ordem a cada troca de foco.
        let pinned_keys: HashSet<String> =
            st.config.pinned.iter().map(|p| p.to_lowercase()).collect();
        st.order
            .retain(|k| groups.contains_key(k) && !pinned_keys.contains(k));
        for k in &seen {
            if !pinned_keys.contains(k) && !st.order.contains(k) {
                st.order.push(k.clone());
            }
        }

        let mut tiles: Vec<Tile> = Vec::new();
        let mut windows: HashMap<String, Vec<isize>> = HashMap::new();

        let group_on = st.config.group_windows;
        let pinned = st.config.pinned.clone();
        for exe in &pinned {
            let key = exe.to_lowercase();
            let name = friendly_name(&mut st, exe);
            for (k, ws) in split_group(&key, groups.get(&key), group_on) {
                if let Some(ws) = &ws {
                    windows.insert(k.clone(), ws.iter().map(|w| w.hwnd).collect());
                }
                let icon = match ws.as_ref().and_then(|ws| ws.first()) {
                    Some(w) => window_icon(&mut st, w),
                    None => st.exe_icons.get(&key).cloned().or_else(|| Some(exe.clone())),
                };
                tiles.push(make_tile(
                    k,
                    name.clone(),
                    Some(exe.clone()),
                    icon,
                    true,
                    ws.as_ref(),
                    active,
                    &win_mon_map,
                ));
            }
        }

        let order = st.order.clone();
        for key in &order {
            let group = &groups[key];
            let first = group[0];
            let icon = window_icon(&mut st, first);
            let web_app = web_app_path(&mut st, first);
            let (name, exe) = match (&first.exe, web_app) {
                // Site instalado como app: nome e "exe" (para fixar e abrir) do atalho dele.
                (_, Some(p)) => (friendly_name(&mut st, &p), Some(p)),
                (Some(e), None) if !is_frame_host(e) => (friendly_name(&mut st, e), Some(e.clone())),
                // App da Store: o exe e o ApplicationFrameHost (icone vem pelo id acima).
                _ => (first.title.clone(), None),
            };
            for (k, ws) in split_group(key, Some(group), group_on) {
                if let Some(ws) = &ws {
                    windows.insert(k.clone(), ws.iter().map(|w| w.hwnd).collect());
                }
                tiles.push(make_tile(
                    k,
                    name.clone(),
                    exe.clone(),
                    icon.clone(),
                    false,
                    ws.as_ref(),
                    active,
                    &win_mon_map,
                ));
            }
        }

        // App "na frente" de cada monitor: a janela em foco, se estiver nele; senao a mais
        // ao topo (Z-order) nao minimizada. Cada barra mostra o do seu monitor.
        let fg_mon = win_mons.iter().find(|(h, _)| *h == fg).map(|(_, m)| *m);
        for (label, mon) in &dock_mons {
            let hwnd = if fg_mon == Some(*mon) && *mon != 0 {
                Some(fg)
            } else {
                win_mons.iter().find(|(_, m)| *m == *mon && *m != 0).map(|(h, _)| *h)
            };
            let key = hwnd.and_then(|h| windows.iter().find(|(_, hs)| hs.contains(&h)).map(|(k, _)| k.clone()));
            if st.monitor_focus.get(label) != Some(&key) {
                st.monitor_focus.insert(label.clone(), key.clone());
                focus_changes.push((label.clone(), key));
            }
        }

        st.windows = windows;
        st.titles = wins.iter().map(|w| (w.hwnd, w.title.clone())).collect();

        if st.tiles != tiles {
            st.tiles = tiles.clone();
            Some(tiles)
        } else {
            None
        }
    };

    if let Some(tiles) = changed {
        let _ = app.emit("tiles", tiles);
    }
    for (label, key) in focus_changes {
        let _ = app.emit_to(label.as_str(), "monitor-focus", key);
    }
}

// ---------------------------------------------------------------------------
// Posicao da janela
// ---------------------------------------------------------------------------

/// Onde a barra deve ficar: posicao e tamanho finais da janela (px fisicos), area disponivel
/// do monitor, faixa AppBar a reservar (se aplicavel) e se deve arredondar cantos via DWM.
struct Layout {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    bar_w: i32,
    bar_h: i32,
    edge: i32,
    full_width: bool,
    bar_align: String,
    top: bool,
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    mon_h: u32,
    scale: f64,
    area: RECT,
    strip: Option<(RECT, i32, bool)>,
    round_corners: bool,
}

fn dock_rect_inside(
    strip_rc: RECT,
    bar_w: i32,
    bar_h: i32,
    edge: i32,
    full_width: bool,
    bar_align: &str,
    top: bool,
) -> (i32, i32, u32, u32) {
    let strip_w = (strip_rc.right - strip_rc.left).max(1);
    let strip_h = (strip_rc.bottom - strip_rc.top).max(1);
    let min_h = 20.min(strip_h);
    let h = bar_h.clamp(min_h, strip_h);
    let y = if top {
        (strip_rc.top + edge).min(strip_rc.bottom - h)
    } else {
        (strip_rc.bottom - edge - h).max(strip_rc.top)
    };
    if full_width || bar_w <= 0 {
        return (strip_rc.left, y, strip_w as u32, h as u32);
    }
    let min_w = 80.min(strip_w);
    let w = bar_w.clamp(min_w, strip_w);
    let margin = edge.max(6).min((strip_w - w).max(0));
    let raw_x = match bar_align {
        "left" => strip_rc.left + margin,
        "right" => strip_rc.right - w - margin,
        _ => strip_rc.left + (strip_w - w) / 2,
    };
    let x = raw_x.clamp(strip_rc.left, (strip_rc.right - w).max(strip_rc.left));
    (x, y, w as u32, h as u32)
}

/// O monitor escolhido nas configuracoes (0 = principal; 1, 2... da esquerda para a direita).
fn pick_monitor(window: &WebviewWindow, display: u32) -> tauri::Result<Option<tauri::Monitor>> {
    if display > 0 {
        let mut mons = window.available_monitors()?;
        mons.sort_by_key(|m| (m.position().x, m.position().y));
        if let Some(m) = mons.into_iter().nth(display as usize - 1) {
            return Ok(Some(m));
        }
    }
    window.primary_monitor()
}

/// Monitores da esquerda para a direita.
fn sorted_monitors(window: &WebviewWindow) -> Vec<tauri::Monitor> {
    let mut mons = window.available_monitors().unwrap_or_default();
    mons.sort_by_key(|m| (m.position().x, m.position().y));
    mons
}

/// Monitor de cada barra. Em "todos os monitores", a janela "dock" fica no principal e as
/// "dock-1", "dock-2"... nos outros, da esquerda para a direita.
fn window_monitor(window: &WebviewWindow, cfg: &config::Config) -> tauri::Result<Option<tauri::Monitor>> {
    if !cfg.all_displays {
        return pick_monitor(window, cfg.display);
    }
    let primary = window.primary_monitor()?;
    let Some(k) = window.label().strip_prefix("dock-").and_then(|k| k.parse::<usize>().ok()) else {
        return Ok(primary);
    };
    let primary_pos = primary.as_ref().map(|m| *m.position());
    Ok(sorted_monitors(window)
        .into_iter()
        .filter(|m| Some(*m.position()) != primary_pos)
        .nth(k - 1))
}

/// Todas as janelas de barra ("dock" e, com varios monitores, "dock-1", "dock-2"...).
fn docks(app: &AppHandle) -> Vec<WebviewWindow> {
    app.webview_windows()
        .into_iter()
        .filter(|(label, _)| label == "dock" || label.starts_with("dock-"))
        .map(|(_, w)| w)
        .collect()
}

/// Uma criacao de barras extras ja esta em andamento?
static SYNCING_DOCKS: AtomicBool = AtomicBool::new(false);

/// Cria/fecha as barras extras conforme "todos os monitores" e quantos monitores ha.
/// Chamado ao mudar a opcao e de tempos em tempos (monitor conectado/desconectado).
fn sync_dock_windows(app: &AppHandle) {
    if SYNCING_DOCKS.load(Ordering::SeqCst) {
        return;
    }
    let all = app.state::<Shared>().0.lock().unwrap().config.all_displays;
    let Some(main) = app.get_webview_window("dock") else {
        return;
    };
    let want = if all { sorted_monitors(&main).len().saturating_sub(1) } else { 0 };

    for w in docks(app) {
        let k = w.label().strip_prefix("dock-").and_then(|k| k.parse::<usize>().ok());
        if k.is_some_and(|k| k > want) {
            if let Ok(hwnd) = w.hwnd() {
                taskbar::unreserve(hwnd.0 as isize);
            }
            let _ = w.destroy();
        }
    }
    let missing: Vec<String> = (1..=want)
        .map(|k| format!("dock-{k}"))
        .filter(|l| app.get_webview_window(l).is_none())
        .collect();
    if missing.is_empty() {
        return;
    }
    // Criar janela na thread principal (comandos sincronos) trava no Windows: cria em outra.
    SYNCING_DOCKS.store(true, Ordering::SeqCst);
    let app = app.clone();
    std::thread::spawn(move || {
        for label in missing {
            if let Ok(w) = tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App("index.html".into()))
                .title("Dockia")
                .inner_size(1280.0, 57.0)
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .resizable(false)
                .maximizable(false)
                .minimizable(false)
                .closable(false)
                .focusable(false)
                .visible(false)
                .build()
            {
                attach_dock_drop(&app, &w);
                let w_clone = w.clone();
                let _ = app.run_on_main_thread(move || {
                    if let Ok(hwnd) = w_clone.hwnd() {
                        taskbar::watch_session_end(hwnd.0 as isize);
                    }
                });
            }
        }
        SYNCING_DOCKS.store(false, Ordering::SeqCst);
    });
}

/// Calcula o `Layout`: largura toda do monitor, colada na base (ou no topo).
///
/// Usa o retangulo fisico do monitor descontando explicitamente a barra nativa do Windows
/// (quando `replace_taskbar` esta desligado), sem depender de `mon.work_area()` (que ja
/// inclui a nossa propria AppBar e causaria deslocamento). Reserva faixa (AppBar) sempre
/// que `replace_taskbar || reserve_space` e `!auto_hide`, evitando que apps maximizados
/// (como WhatsApp) fiquem cobertos pelo taskdock em 1 ou 2+ monitores.
fn layout(window: &WebviewWindow) -> tauri::Result<Option<Layout>> {
    let Some(shared) = window.app_handle().try_state::<Shared>() else {
        return Ok(None);
    };
    let cfg = shared.0.lock().unwrap().config.clone();
    let Some(mon) = window_monitor(window, &cfg)? else {
        return Ok(None);
    };
    let scale = mon.scale_factor();
    let replace = REPLACE.load(Ordering::SeqCst);
    let top = cfg.position == "top";
    let mon_rect = RECT {
        left: mon.position().x,
        top: mon.position().y,
        right: mon.position().x + mon.size().width as i32,
        bottom: mon.position().y + mon.size().height as i32,
    };
    let area = taskbar::available_monitor_rect(mon_rect, !replace);
    let (bw_css, bh_css) = {
        let dims = BAR_DIMS.lock().unwrap();
        dims.get(window.label()).copied().unwrap_or((0.0, 57.0))
    };
    let bar_h = (bh_css * scale).round() as i32;
    let bar_w = if cfg.full_width || bw_css <= 0.0 {
        0
    } else {
        (bw_css * scale).ceil() as i32
    };
    let edge = (cfg.edge_distance as f64 * scale).round() as i32;
    // Quando a barra esta flutuando (`edge_distance > 0` ou modo compacto), reserva tambem
    // um respiro acima da pilula (simetrico ao `edge`, entre 6 e 14 px) para nao ficar colada
    // no rodape dos apps maximizados.
    let top_gap = if edge > 0 {
        edge.clamp((6.0 * scale).round() as i32, (14.0 * scale).round() as i32)
    } else if !cfg.full_width {
        (6.0 * scale).round() as i32
    } else {
        0
    };
    let strip_h = bar_h + edge + top_gap;
    let strip_rc = if top {
        RECT { left: area.left, top: area.top, right: area.right, bottom: area.top + strip_h }
    } else {
        RECT { left: area.left, top: area.bottom - strip_h, right: area.right, bottom: area.bottom }
    };
    let (x, y, w, h) = dock_rect_inside(strip_rc, bar_w, bar_h, edge, cfg.full_width, &cfg.bar_align, top);
    let want_strip = (replace || cfg.reserve_space) && !cfg.auto_hide;
    let round_corners = DOCK_BLUR_LIVE.load(Ordering::SeqCst) && !cfg.full_width;
    Ok(Some(Layout {
        x,
        y,
        w,
        h,
        bar_w,
        bar_h,
        edge,
        full_width: cfg.full_width,
        bar_align: cfg.bar_align,
        top,
        mon_x: mon.position().x,
        mon_y: mon.position().y,
        mon_w: mon.size().width,
        mon_h: mon.size().height,
        scale,
        area,
        strip: want_strip.then_some((area, strip_h, top)),
        round_corners,
    }))
}

/// Ultima geometria fisica aplicada por barra (evita chamar layout/ABM_GETSTATE a cada 300 ms).
static LAST_PLACED: LazyLock<Mutex<HashMap<String, (i32, i32, u32, u32)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Serialize, Clone)]
struct DockScreenRect {
    rx: f64,
    ry: f64,
    mw: f64,
    mh: f64,
}

#[derive(Serialize, Clone)]
struct WallpaperBackdrop {
    url: String,
    style: u32,
    tile: bool,
    mtime: u64,
}

/// Dimensiona a janela e a posiciona na borda da tela.
fn place(window: &WebviewWindow) -> tauri::Result<()> {
    let Some(l) = layout(window)? else {
        return Ok(());
    };
    // 1) reserva a faixa inteira primeiro (AppBar), para apps maximizados nao entrarem atras;
    // 2) posiciona a janela do dock dentro da faixa (tamanho exato da pilula no modo flutuante).
    let (mut x, mut y, mut w, mut h) = (l.x, l.y, l.w, l.h);
    if let Ok(hwnd) = window.hwnd() {
        match l.strip {
            Some((area, strip, top)) => {
                let rc = taskbar::reserve(hwnd.0 as isize, area, strip, top);
                (x, y, w, h) = dock_rect_inside(rc, l.bar_w, l.bar_h, l.edge, l.full_width, &l.bar_align, l.top);
            }
            None => taskbar::unreserve(hwnd.0 as isize),
        }
        sys::set_round_corners(hwnd.0 as isize, l.round_corners);
    }
    LAST_PLACED
        .lock()
        .unwrap()
        .insert(window.label().to_string(), (x, y, w, h));
    window.set_size(PhysicalSize::new(w, h))?;
    window.set_position(PhysicalPosition::new(x, y))?;
    if DOCK_FROSTED.load(Ordering::Relaxed) && !DOCK_BLUR_LIVE.load(Ordering::Relaxed) {
        let sc = l.scale.max(0.5);
        let _ = window.emit(
            "dock-rect",
            DockScreenRect {
                rx: (x - l.mon_x) as f64 / sc,
                ry: (y - l.mon_y) as f64 / sc,
                mw: l.mon_w as f64 / sc,
                mh: l.mon_h as f64 / sc,
            },
        );
    }
    Ok(())
}

/// Reposiciona todas as barras.
fn place_dock(app: &AppHandle) {
    for w in docks(app) {
        let _ = place(&w);
    }
}

/// Rede de seguranca: se algo (o Windows, barra nativa movida/mostrada, troca de resolucao)
/// tirou a barra do lugar, coloca de volta. Chamado no laco de 300 ms — quase custo zero
/// quando nada mudou (so reconsulta monitores/AppBar se `dirty`, a cada ~4,5 s ou se saiu do lugar).
fn keep_in_place(app: &AppHandle, full_check: bool) {
    let dirty = taskbar::take_appbar_dirty();
    if dirty {
        taskbar::invalidate_reserves();
    }
    for w in docks(app) {
        if !w.is_visible().unwrap_or(false) {
            continue;
        }
        if dirty {
            let _ = place(&w);
            continue;
        }
        let expected = LAST_PLACED.lock().unwrap().get(w.label()).copied();
        if let (Some((ex, ey, ew, eh)), Ok(pos), Ok(size)) = (expected, w.outer_position(), w.outer_size()) {
            if pos.x != ex || pos.y != ey || size.width != ew || size.height != eh {
                let _ = place(&w);
                continue;
            }
            if !full_check {
                continue;
            }
        }
        if let (Ok(Some(l)), Ok(pos), Ok(size)) = (layout(&w), w.outer_position(), w.outer_size()) {
            // Se ha AppBar reservada, o `LAST_PLACED` ja reflete o retangulo aceito pelo Windows;
            // so realinha se a largura/altura ou a borda do monitor realmente mudaram.
            if size.width != l.w || size.height != l.h || (l.strip.is_none() && (pos.x != l.x || pos.y != l.y)) {
                let _ = place(&w);
            }
        }
    }
}

/// Liga/desliga a substituicao da barra de tarefas conforme a configuracao.
fn apply_taskbar_mode(app: &AppHandle) {
    let on = app
        .state::<Shared>()
        .0
        .lock()
        .unwrap()
        .config
        .replace_taskbar;
    let dir = config::config_dir();

    if on {
        taskbar::engage(&dir);
        taskbar::spawn_watchdog();
        REPLACE.store(true, Ordering::SeqCst);
    } else {
        REPLACE.store(false, Ordering::SeqCst);
        for w in docks(app) {
            if let Ok(hwnd) = w.hwnd() {
                taskbar::unreserve(hwnd.0 as isize);
            }
        }
        taskbar::release(&dir, None);
        // Pequena espera para o Explorer mostrar a barra nativa antes de calcularmos a area
        // disponivel (garante que o taskdock empilhe certinho acima dela).
        std::thread::sleep(Duration::from_millis(80));
    }

    taskbar::invalidate_reserves();
    // Reposiciona (e, se for o caso, reserva a faixa).
    place_dock(app);

    // Mantem o check da bandeja em sincronia quando a troca vem do menu do dock.
    if let Some(t) = app.try_state::<TrayCheck>() {
        let _ = t.0.set_checked(on);
    }
}

// ---------------------------------------------------------------------------
// Esconder/mostrar com animacao (tela cheia por monitor e "ocultar automaticamente")
// ---------------------------------------------------------------------------

/// Motivos para cada barra estar escondida (bits). Ela so aparece com nenhum motivo.
const HIDE_FULLSCREEN: u8 = 1;
const HIDE_AUTO: u8 = 2;
/// Estado por janela de barra (label -> bits), para que tela cheia no monitor 2 esconda
/// apenas a barra do monitor 2 sem sumir com a barra do monitor 1!
static DOCK_HIDE_MASK: LazyLock<Mutex<HashMap<String, u8>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
/// Muda a cada esconder/mostrar por barra: o "esconder depois da animacao" so vale se nada mudou.
static DOCK_HIDE_GEN: LazyLock<Mutex<HashMap<String, u64>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
/// Duracao da animacao de sair (igual a transicao do CSS, com uma folga).
const SLIDE_MS: u64 = 300;
/// Ultima vez que o mouse esteve na barra (ou num menu dela), para o "ocultar automaticamente".
static LAST_INSIDE: Mutex<Option<Instant>> = Mutex::new(None);

fn any_hidden_for(reason: u8) -> bool {
    DOCK_HIDE_MASK.lock().unwrap().values().any(|&m| m & reason != 0)
}

fn dock_is_hidden(label: &str) -> bool {
    DOCK_HIDE_MASK.lock().unwrap().get(label).copied().unwrap_or(0) != 0
}

fn bump_hide_gen(label: &str) -> u64 {
    let mut map = DOCK_HIDE_GEN.lock().unwrap();
    let e = map.entry(label.to_string()).or_insert(0);
    *e += 1;
    *e
}

fn current_hide_gen(label: &str) -> u64 {
    DOCK_HIDE_GEN.lock().unwrap().get(label).copied().unwrap_or(0)
}

/// Liga/desliga um motivo de esconder para uma barra especifica.
fn set_dock_hidden(app: &AppHandle, w: &WebviewWindow, reason: u8, on: bool) {
    let label = w.label().to_string();
    let (old, new) = {
        let mut map = DOCK_HIDE_MASK.lock().unwrap();
        let entry = map.entry(label.clone()).or_insert(0);
        let old = *entry;
        if on {
            *entry |= reason;
        } else {
            *entry &= !reason;
        }
        (old, *entry)
    };
    if old == 0 && new != 0 {
        let gen = bump_hide_gen(&label);
        hide_preview_now(app);
        let _ = app.emit_to(label.as_str(), "bar-hidden", true);
        let w_clone = w.clone();
        let lbl = label.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(SLIDE_MS));
            if dock_is_hidden(&lbl) && current_hide_gen(&lbl) == gen {
                let _ = w_clone.hide();
            }
        });
    } else if old != 0 && new == 0 {
        bump_hide_gen(&label);
        let _ = place(w);
        let _ = w.show();
        if let Ok(hwnd) = w.hwnd() {
            sys::set_topmost(hwnd.0 as isize, true);
        }
        let _ = app.emit_to(label.as_str(), "bar-hidden", false);
    }
}

/// Liga/desliga um motivo de esconder em todas as barras.
fn set_hidden(app: &AppHandle, reason: u8, on: bool) {
    for w in docks(app) {
        set_dock_hidden(app, &w, reason, on);
    }
}

/// Esconde cada barra apenas se o monitor DELA estiver com um app em tela cheia.
fn auto_hide_fullscreen(app: &AppHandle, enabled: bool) {
    if !enabled {
        set_hidden(app, HIDE_FULLSCREEN, false);
        return;
    }
    let Some(fs_mons) = sys::fullscreen_monitors() else {
        return; // foco no proprio taskdock: mantem estado atual
    };
    for w in docks(app) {
        let on = w
            .hwnd()
            .ok()
            .map(|h| sys::dock_monitor(h.0 as isize))
            .is_some_and(|m| fs_mons.contains(&m));
        set_dock_hidden(app, &w, HIDE_FULLSCREEN, on);
    }
}

/// "Ocultar automaticamente": some quando o mouse sai da barra; volta ao encostar o mouse
/// na borda da tela. Chamado no laco (rapido, para a borda responder bem).
fn auto_hide_tick(app: &AppHandle, enabled: bool, delay_ms: u32) {
    if !enabled {
        if any_hidden_for(HIDE_AUTO) {
            set_hidden(app, HIDE_AUTO, false);
        }
        return;
    }
    let top = app.state::<Shared>().0.lock().unwrap().config.position == "top";
    let (cx, cy) = sys::cursor_pos();
    // Em qualquer uma das barras (uma por monitor em "todos os monitores").
    let (mut inside, mut at_edge) = (false, false);
    for w in docks(app) {
        let Ok(Some(l)) = layout(&w) else {
            continue;
        };
        let in_x = cx >= l.x && cx < l.x + l.w as i32;
        inside |= in_x && cy >= l.y && cy < l.y + l.h as i32;
        let in_mon_x = cx >= l.area.left && cx < l.area.right;
        at_edge |= in_mon_x && if top { cy <= l.area.top + 2 } else { cy >= l.area.bottom - 3 };
    }
    let popup_open = ["menu", "preview", "radio"]
        .iter()
        .any(|lbl| app.get_webview_window(lbl).is_some_and(|m| m.is_visible().unwrap_or(false)));

    let delay = Duration::from_millis(delay_ms.clamp(200, 3000) as u64);
    let mut last = LAST_INSIDE.lock().unwrap();
    if any_hidden_for(HIDE_AUTO) {
        if at_edge {
            *last = Some(Instant::now());
            drop(last);
            set_hidden(app, HIDE_AUTO, false);
        }
    } else if inside || popup_open {
        *last = Some(Instant::now());
    } else if last.is_none_or(|t| t.elapsed() > delay) {
        drop(last);
        set_hidden(app, HIDE_AUTO, true);
    }
}

fn toggle_dock(app: &AppHandle) {
    // Mostrar/ocultar manual vence o automatico.
    {
        let mut map = DOCK_HIDE_MASK.lock().unwrap();
        if map.values().any(|&m| m != 0) {
            for k in map.keys() {
                bump_hide_gen(k);
            }
            map.clear();
            let _ = app.emit("bar-hidden", false);
        }
    }
    let ws = docks(app);
    let any_visible = ws.iter().any(|w| w.is_visible().unwrap_or(false));
    for w in ws {
        let _ = if any_visible { w.hide() } else { w.show() };
    }
}

// ---------------------------------------------------------------------------
// Comandos chamados pelo frontend
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_tiles(state: State<Shared>) -> Vec<Tile> {
    state.0.lock().unwrap().tiles.clone()
}

#[tauri::command]
async fn get_icon(state: State<'_, Shared>, path: String) -> Result<Option<String>, String> {
    let key = path.to_lowercase();
    let cached = state.0.lock().unwrap().icons.get(&key).cloned();
    if let Some(v) = cached {
        return Ok(v);
    }
    // A extracao pode esperar o shell (ate ~1s): fora das threads do runtime async.
    let url = tauri::async_runtime::spawn_blocking(move || sys::icon_data_url(&path))
        .await
        .map_err(|e| e.to_string())?;
    // So guarda sucessos; falhas podem ser tentadas de novo depois.
    if url.is_some() {
        state.0.lock().unwrap().icons.insert(key, url.clone());
    }
    Ok(url)
}

fn launch(exe: &str) {
    // Steam (janela do auxiliar) e apps da Store nao abrem pelo exe da janela.
    let target = sys::launch_target(exe);
    let exe = target.as_str();
    if is_shell_path(exe) {
        // App pelo atalho do shell (ex.: site instalado pelo navegador).
        let _ = std::process::Command::new("explorer.exe").arg(exe).spawn();
        return;
    }
    let mut cmd = std::process::Command::new(exe);
    if let Some(dir) = Path::new(exe).parent() {
        cmd.current_dir(dir);
    }
    let _ = cmd.spawn();
}

fn start_menu_recently_open() -> bool {
    sys::start_menu_open()
        || START_SEEN
            .lock()
            .unwrap()
            .is_some_and(|t| t.elapsed() < START_RECENT)
}

/// Botao Iniciar, ao PRESSIONAR o mouse: anota se o menu ja estava aberto.
/// Precisa ser aqui: ao soltar, o proprio clique (que tira o foco do menu) ja o fechou,
/// e sem isso o botao reabriria o menu que o usuario queria fechar.
#[tauri::command]
fn start_pressed() {
    START_WAS_OPEN.store(start_menu_recently_open(), Ordering::SeqCst);
}

/// Botao Iniciar, ao CLICAR: abre o menu, ou fecha se ele estava aberto.
#[tauri::command]
fn start_click() {
    if START_WAS_OPEN.swap(false, Ordering::SeqCst) {
        // Estava aberto: o clique normalmente ja o fechou. Se ainda sobrou aberto, alterna.
        if sys::start_menu_open() {
            sys::tap_windows_key();
        }
        return;
    }
    sys::tap_windows_key();
}

/// Clique esquerdo: abre, traz para frente, alterna entre janelas ou minimiza.
#[tauri::command]
fn tile_click(app: AppHandle, key: String) {
    hide_preview_now(&app);
    click_tile(&app, &key);
}

/// O mesmo que clicar no item (usado tambem pelo Win+1...0).
fn click_tile(app: &AppHandle, key: &str) {
    let state = app.state::<Shared>();
    let key = key.to_string();
    let (mut hwnds, exe) = {
        let st = state.0.lock().unwrap();
        let hwnds = st.windows.get(&key).cloned().unwrap_or_default();
        let exe = st
            .tiles
            .iter()
            .find(|t| t.key == key)
            .and_then(|t| t.exe.clone());
        (hwnds, exe)
    };

    if hwnds.is_empty() {
        if let Some(exe) = exe {
            launch(&exe);
        }
        return;
    }

    let fg = sys::foreground_hwnd();
    // Ordem fixa para que o clique repetido percorra todas as janelas.
    hwnds.sort_unstable();
    match hwnds.iter().position(|h| *h == fg) {
        Some(_) if hwnds.len() == 1 => sys::minimize(fg),
        Some(pos) => sys::activate(hwnds[(pos + 1) % hwnds.len()]),
        None => {
            // Sem foco neste app: traz a janela usada mais recentemente.
            let top = state
                .0
                .lock()
                .unwrap()
                .windows
                .get(&key)
                .and_then(|v| v.first().copied())
                .unwrap_or(hwnds[0]);
            sys::activate(top);
        }
    }
}

#[derive(Serialize, Clone)]
struct TileMenuPayload {
    mode: &'static str,
    key: String,
    name: String,
    icon_path: Option<String>,
    exe: Option<String>,
    can_run_admin: bool,
    can_open_location: bool,
    pinned: bool,
    running: bool,
    bg_running: bool,
    count: usize,
    minimized: bool,
    maximized: bool,
    topmost: bool,
    mem_bytes: Option<u64>,
    cpu_pct: Option<f32>,
    show_system: bool,
}

/// Posiciona e abre a janela "menu" (ui/menu.html) ancorada no cursor no mesmo monitor da barra.
fn open_menu_window<T: Serialize + Clone>(
    app: &AppHandle,
    window: &WebviewWindow,
    payload: T,
) -> Result<(), String> {
    let Some(menu) = app.get_webview_window("menu") else {
        return Ok(());
    };
    let e = |e: tauri::Error| e.to_string();
    hide_preview_now(app);
    let (cx, cy) = sys::cursor_pos();
    let size = menu.outer_size().map_err(e)?;
    let (w, h) = (size.width as i32, size.height as i32);
    let mut x = cx;
    let mon = window.current_monitor().ok().flatten();
    let top = app.state::<Shared>().0.lock().unwrap().config.position == "top";
    // Ancora na borda da propria barra (sempre acima/abaixo dela, sem cobrir o icone).
    let dock_pos = window.outer_position().ok();
    let dock_size = window.outer_size().ok();
    let anchor_y = match (dock_pos, dock_size) {
        (Some(p), Some(s)) => {
            if top { p.y + s.height as i32 + 6 } else { p.y - 6 }
        }
        _ => if top { cy + 6 } else { cy - 6 },
    };
    let mut y = if top { anchor_y } else { anchor_y - h };
    if let Some(mon) = mon {
        let left = mon.position().x;
        let mtop = mon.position().y;
        let right = left + mon.size().width as i32;
        let bottom = mtop + mon.size().height as i32;
        x = x.min(right - w - 6).max(left + 6);
        y = y.min(bottom - h - 6).max(mtop + 6);
        // Guarda o monitor/ancora para o `menu_fit` ajustar sem sair da tela.
        *MENU_ANCHOR.lock().unwrap() = MenuAnchor {
            anchor_x: cx,
            anchor_y,
            mon_left: left,
            mon_top: mtop,
            mon_right: right,
            mon_bottom: bottom,
            top,
        };
    }
    menu.set_position(PhysicalPosition::new(x, y)).map_err(e)?;
    webview_memory(&menu, false);
    let _ = menu.emit("menu-open", payload);
    menu.show().map_err(e)?;
    let _ = menu.set_focus();
    if let Ok(hwnd) = menu.hwnd() {
        sys::activate(hwnd.0 as isize);
    }
    Ok(())
}

struct MenuAnchor {
    anchor_x: i32,
    anchor_y: i32,
    mon_left: i32,
    mon_top: i32,
    mon_right: i32,
    mon_bottom: i32,
    top: bool,
}
static MENU_ANCHOR: Mutex<MenuAnchor> = Mutex::new(MenuAnchor {
    anchor_x: 0,
    anchor_y: 0,
    mon_left: 0,
    mon_top: 0,
    mon_right: 1920,
    mon_bottom: 1080,
    top: false,
});

/// Monta detalhes completos de um tile (usado pelo menu do clique direito e pelo card "App em foco").
fn build_tile_info(st: &Inner, key: &str) -> Option<TileMenuPayload> {
    let tile = st.tiles.iter().find(|t| t.key == key)?.clone();
    let hwnds = st.windows.get(key).cloned().unwrap_or_default();
    let first = hwnds.first().copied();
    let minimized = first.is_some_and(sys::is_minimized);
    let maximized = first.is_some_and(sys::is_maximized);
    let topmost = first.is_some_and(sys::is_topmost);
    let exe_str = tile.exe.as_deref();
    let real_file = exe_str.is_some_and(|e| {
        let t = sys::launch_target(e);
        !is_shell_path(&t) && std::path::Path::new(&t).exists()
    });
    let usage = exe_str
        .and_then(|e| st.exe_usage.get(&e.to_lowercase()))
        .cloned();
    // Se nao tem janela aberta, verifica se ha processo em segundo plano (ex.: Discord/Spotify/WhatsApp na bandeja).
    let bg_running = !tile.running && exe_str.is_some() && sys::has_background_processes(exe_str);
    // Se a varredura periodica de processos esta pausada (widgets de processos ocultos),
    // le a RAM apenas deste app sob demanda (<0,5 ms so ao clicar com o botao direito).
    let mem_bytes = usage
        .as_ref()
        .map(|u| u.bytes)
        .or_else(|| (tile.running || bg_running).then(|| sys::app_memory_bytes(&hwnds, exe_str)).flatten());
    Some(TileMenuPayload {
        mode: "app",
        key: tile.key,
        name: tile.name,
        icon_path: tile.icon_path,
        exe: tile.exe,
        can_run_admin: real_file,
        can_open_location: real_file,
        pinned: tile.pinned,
        running: tile.running,
        bg_running,
        count: tile.count,
        minimized,
        maximized,
        topmost,
        mem_bytes,
        cpu_pct: usage.as_ref().map(|u| u.cpu),
        show_system: st.config.app_menu_system,
    })
}

/// Clique direito num app: abre o card estilizado (ui/menu.html) com fechar normal, finalizar
/// tarefa (inclusive em segundo plano), acoes uteis do app e atalhos rapidos do sistema.
#[tauri::command]
fn tile_menu(
    app: AppHandle,
    window: WebviewWindow,
    state: State<Shared>,
    key: String,
) -> Result<(), String> {
    let payload = {
        let st = state.0.lock().unwrap();
        build_tile_info(&st, &key)
    };
    let Some(payload) = payload else { return Ok(()) };
    open_menu_window(&app, &window, payload)
}

/// Informacoes detalhadas de um app (usado pelo card do widget "App em foco").
#[tauri::command]
fn get_tile_info(state: State<Shared>, key: String) -> Option<TileMenuPayload> {
    let st = state.0.lock().unwrap();
    build_tile_info(&st, &key)
}

/// Executa uma acao do menu de contexto de um app (ou do card "App em foco").
#[tauri::command]
fn tile_action(app: AppHandle, key: String, action: String) -> Result<(), String> {
    let shared = app.state::<Shared>();
    let (hwnds, exe) = {
        let st = shared.0.lock().unwrap();
        let hwnds = st.windows.get(&key).cloned().unwrap_or_default();
        let exe = st
            .tiles
            .iter()
            .find(|t| t.key == key)
            .and_then(|t| t.exe.clone());
        (hwnds, exe)
    };
    match action.as_str() {
        "launch" | "new_window" => {
            if let Some(exe) = exe {
                launch(&exe);
            }
        }
        "run_admin" => {
            if let Some(exe) = exe {
                sys::run_as_admin(&exe);
            }
        }
        "open_location" => {
            if let Some(exe) = exe {
                sys::open_file_location(&exe);
            }
        }
        "minimize" => {
            for h in hwnds {
                sys::minimize(h);
            }
        }
        "maximize" => {
            if let Some(&h) = hwnds.first() {
                sys::maximize(h);
            }
        }
        "restore" => {
            if let Some(&h) = hwnds.first() {
                sys::restore(h);
            }
        }
        "bring_all" => {
            for h in hwnds.into_iter().rev() {
                sys::activate(h);
            }
        }
        "toggle_topmost" => {
            if let Some(&first) = hwnds.first() {
                let want = !sys::is_topmost(first);
                for h in hwnds {
                    sys::set_topmost(h, want);
                }
            }
        }
        "close" => {
            for h in hwnds {
                sys::close(h);
            }
        }
        "kill" => {
            let hw = hwnds.clone();
            let ex = exe.clone();
            let app_clone = app.clone();
            std::thread::spawn(move || {
                sys::kill_app(&hw, ex.as_deref());
                std::thread::sleep(Duration::from_millis(120));
                refresh(&app_clone);
            });
        }
        "pin" => {
            {
                let mut st = shared.0.lock().unwrap();
                if let Some(exe) = exe {
                    if !st.config.pinned.iter().any(|p| p.to_lowercase() == key) {
                        st.config.pinned.push(exe);
                        config::save(&st.config_dir, &st.config);
                    }
                }
            }
            refresh(&app);
        }
        "unpin" => {
            {
                let mut st = shared.0.lock().unwrap();
                st.config.pinned.retain(|p| p.to_lowercase() != key);
                config::save(&st.config_dir, &st.config);
            }
            refresh(&app);
        }
        _ => {}
    }
    Ok(())
}

/// Botao do meio num app: executa a acao configurada (nova janela, fechar, finalizar tarefa).
#[tauri::command]
fn tile_middle_click(app: AppHandle, key: String) -> Result<(), String> {
    let action = app
        .state::<Shared>()
        .0
        .lock()
        .unwrap()
        .config
        .middle_click_action
        .clone();
    if action == "none" {
        return Ok(());
    }
    hide_preview_now(&app);
    tile_action(app, key, action)
}

/// Finaliza todos os processos de um executavel (botao rapido nos cards de CPU/RAM).
#[tauri::command]
fn kill_exe(app: AppHandle, exe: String) {
    let app_clone = app.clone();
    std::thread::spawn(move || {
        sys::kill_app(&[], Some(&exe));
        std::thread::sleep(Duration::from_millis(150));
        refresh(&app_clone);
    });
}

/// Abre uma unidade de disco no Explorador de Arquivos (card de Disco).
#[tauri::command]
fn open_drive(drive: String) {
    let clean = drive.trim_end_matches('\\');
    let path = format!("{clean}\\");
    let _ = std::process::Command::new("explorer.exe").arg(path).spawn();
}

/// Rola entre apps abertos (para a roda do mouse na barra). `dir`: +1 ou -1.
#[tauri::command]
fn cycle_apps(app: AppHandle, dir: i32) {
    let order = {
        let o = TILE_ORDER.lock().unwrap().clone();
        if o.is_empty() {
            app.state::<Shared>()
                .0
                .lock()
                .unwrap()
                .tiles
                .iter()
                .map(|t| t.key.clone())
                .collect()
        } else {
            o
        }
    };
    let (running, active): (Vec<String>, Option<String>) = {
        let shared = app.state::<Shared>();
        let st = shared.0.lock().unwrap();
        let running = order
            .iter()
            .filter(|k| st.tiles.iter().any(|t| &t.key == *k && t.running))
            .cloned()
            .collect();
        (running, st.tiles.iter().find(|t| t.active).map(|t| t.key.clone()))
    };
    if running.is_empty() {
        return;
    }
    let len = running.len() as isize;
    let cur = active
        .and_then(|a| running.iter().position(|k| *k == a))
        .map(|i| i as isize)
        .unwrap_or(0);
    let step = if dir < 0 { -1 } else { 1 };
    let next = ((cur + step).rem_euclid(len)) as usize;
    let top = app
        .state::<Shared>()
        .0
        .lock()
        .unwrap()
        .windows
        .get(&running[next])
        .and_then(|v| v.first().copied());
    if let Some(h) = top {
        sys::activate(h);
    }
}

/// Clique direito no fundo do dock: opcoes gerais. Fica aqui (e nao so na bandeja)
/// porque, com a barra do Windows escondida, a bandeja some junto.
#[tauri::command]
fn dock_menu(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    open_menu_window(&app, &window, serde_json::json!({ "mode": "dock" }))
}

/// O menu mede o proprio conteudo e pede o tamanho (ao trocar entre app/barra e ao abrir
/// o submenu "Desligar ou sair"). Mantem dentro dos limites do monitor da barra clicada.
#[tauri::command]
fn menu_fit(app: AppHandle, width: f64, height: f64) -> Result<(), String> {
    let Some(menu) = app.get_webview_window("menu") else {
        return Ok(());
    };
    let e = |e: tauri::Error| e.to_string();
    menu.set_size(tauri::LogicalSize::new(width, height)).map_err(e)?;
    let new = menu.outer_size().map_err(e)?;
    let (w, h) = (new.width as i32, new.height as i32);
    if menu.is_visible().unwrap_or(false) {
        let a = MENU_ANCHOR.lock().unwrap();
        let x = a.anchor_x.min(a.mon_right - w - 6).max(a.mon_left + 6);
        let raw_y = if a.top { a.anchor_y } else { a.anchor_y - h };
        let y = raw_y.min(a.mon_bottom - h - 6).max(a.mon_top + 6);
        menu.set_position(PhysicalPosition::new(x, y)).map_err(e)?;
    }
    Ok(())
}

/// O menu perdeu o foco ou um item foi escolhido.
#[tauri::command]
fn hide_menu(app: AppHandle) {
    if let Some(m) = app.get_webview_window("menu") {
        let _ = m.hide();
        webview_memory(&m, true);
    }
}

/// Janela escondida (menu, cards, previa): pede ao WebView2 para usar pouca memoria (ele
/// devolve ao Windows o que der); ao mostrar de novo, volta ao normal. A pagina continua
/// carregada, entao abrir continua instantaneo.
fn webview_memory(w: &WebviewWindow, low: bool) {
    let _ = w.with_webview(move |wv| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows_core_62::Interface;
        let Ok(core) = wv.controller().CoreWebView2() else { return };
        let Ok(core) = core.cast::<ICoreWebView2_19>() else { return };
        let level = if low {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        };
        let _ = core.SetMemoryUsageTargetLevel(level);
    });
}

/// Guarda a posicao/tamanho da janela de configuracoes no config.json.
fn save_settings_bounds(app: &AppHandle, w: &WebviewWindow) {
    if w.is_minimized().unwrap_or(false) || w.is_maximized().unwrap_or(false) {
        return;
    }
    // Tamanho interno: e o que `set_size` restaura. (Com o externo a janela crescia a borda
    // a cada vez que abria, ate passar da tela.)
    let (Ok(pos), Ok(size)) = (w.outer_position(), w.inner_size()) else {
        return;
    };
    if size.width < 400 || size.height < 300 {
        return;
    }
    let bounds = [pos.x, pos.y, size.width as i32, size.height as i32];
    let shared = app.state::<Shared>();
    let mut st = shared.0.lock().unwrap();
    if st.config.settings_bounds != Some(bounds) {
        st.config.settings_bounds = Some(bounds);
        config::save(&st.config_dir, &st.config);
    }
}

/// Coloca a janela de configuracoes no monitor onde esta o cursor (onde o usuario clicou),
/// com um tamanho proporcional a area util dele, centralizada e sempre inteira na tela.
fn fit_settings_to_monitor(w: &WebviewWindow) {
    let monitors = w.available_monitors().unwrap_or_default();
    if monitors.is_empty() {
        return;
    }
    let inside = |a: &tauri::PhysicalRect<i32, u32>, x: i32, y: i32| {
        x >= a.position.x && x < a.position.x + a.size.width as i32 && y >= a.position.y && y < a.position.y + a.size.height as i32
    };
    let (cx, cy) = sys::cursor_pos();
    let mon = monitors
        .iter()
        .find(|m| inside(m.work_area(), cx, cy))
        .or_else(|| monitors.iter().find(|m| {
            let (p, s) = (m.position(), m.size());
            cx >= p.x && cx < p.x + s.width as i32 && cy >= p.y && cy < p.y + s.height as i32
        }))
        .unwrap_or(&monitors[0]);
    let a = *mon.work_area();
    let scale = mon.scale_factor();
    let (ax, ay) = (a.position.x, a.position.y);
    let (aw, ah) = (a.size.width as i32, a.size.height as i32);
    // Folga para a borda e a barra de titulo (os tamanhos aqui sao internos).
    let (frame_w, frame_h) = match (w.outer_size(), w.inner_size()) {
        (Ok(o), Ok(i)) => (o.width.saturating_sub(i.width) as i32, o.height.saturating_sub(i.height) as i32),
        _ => (16, 40),
    };
    // Sempre do mesmo tamanho relativo a tela: ~70% da largura e ~77% da altura da area util
    // (1350x775 num monitor 1920x1080), centralizada. Assim cabe em qualquer monitor/escala.
    let min_w = (560.0 * scale) as i32;
    let min_h = (400.0 * scale) as i32;
    let iw = (((aw as f64) * 0.70) as i32).max(min_w).min(aw - frame_w);
    let ih = (((ah as f64) * 0.77) as i32 - frame_h).max(min_h).min(ah - frame_h);
    let x = (ax + (aw - iw - frame_w) / 2).max(ax);
    let y = (ay + (ah - ih - frame_h) / 2).max(ay);
    // Primeiro leva a janela ao monitor e so depois ajusta o tamanho: ao trocar para um
    // monitor com outra escala (ex.: 100% -> 125%) o Windows redimensiona a janela, e o
    // tamanho dado antes saia ampliado.
    let _ = w.set_position(PhysicalPosition::new(x, y));
    let _ = w.set_size(PhysicalSize::new(iw as u32, ih as u32));
    let _ = w.set_position(PhysicalPosition::new(x, y));
}

/// Abre a janela de configuracoes, na aba `section` ("geral", "widgets", "perfis"...).
/// Sempre abre centralizada no monitor do cursor, num tamanho proporcional a tela; pode maximizar.
fn show_settings(app: &AppHandle, section: Option<String>) {
    let Some(w) = app.get_webview_window("settings") else {
        *SETTINGS_SECTION.lock().unwrap() = Some(section.unwrap_or_else(|| "geral".into()));
        let app = app.clone();
        std::thread::spawn(move || {
            if app.get_webview_window("settings").is_some() {
                return;
            }
            let built = tauri::WebviewWindowBuilder::new(&app, "settings", tauri::WebviewUrl::App("settings.html".into()))
                .title(i18n::t("Configurações do Dockia", "Dockia Settings"))
                .inner_size(860.0, 720.0)
                .min_inner_size(640.0, 460.0)
                .resizable(true)
                .maximizable(true)
                .center()
                .background_color(tauri::window::Color(24, 24, 27, 255))
                .visible(false)
                .focused(true)
                .build();
            if let Ok(w) = built {
                fit_settings_to_monitor(&w);
                if let Ok(hwnd) = w.hwnd() {
                    sys::set_dark_titlebar(hwnd.0 as isize);
                }
                let _ = w.show();
                let _ = w.set_focus();
                if let Ok(hwnd) = w.hwnd() {
                    sys::activate(hwnd.0 as isize);
                }
                // Salva posicao/tamanho quando o usuario fecha a janela.
                let app_ev = app.clone();
                let w_ev = w.clone();
                w.on_window_event(move |ev| {
                    if matches!(ev, WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed) {
                        save_settings_bounds(&app_ev, &w_ev);
                        let _ = app_ev.emit("widget-edit", false);
                    }
                });
            }
        });
        return;
    };
    {
        if !w.is_visible().unwrap_or(true) {
            fit_settings_to_monitor(&w);
        }
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        if let Ok(hwnd) = w.hwnd() {
            sys::activate(hwnd.0 as isize);
        }
        let _ = w.emit("settings-section", section.unwrap_or_else(|| "geral".into()));
    }
}

/// Liga/desliga o modo de edicao dos widgets em todas as barras ("-" para tirar da barra).
/// Ao ligar, abre tambem as configuracoes na aba Widgets, para adicionar outros.
#[tauri::command]
fn widget_edit(app: AppHandle, on: bool) {
    let _ = app.emit("widget-edit", on);
    if on {
        show_settings(&app, Some("widgets".into()));
    }
}

#[tauri::command]
fn open_settings(app: AppHandle, section: Option<String>) {
    hide_menu(app.clone());
    show_settings(&app, section);
}

/// Antes de fechar (sair, ou o instalador de uma atualizacao): tira as faixas reservadas e
/// devolve a barra de tarefas do Windows.
fn exit_cleanup(app: &AppHandle) {
    for w in docks(app) {
        if let Ok(hwnd) = w.hwnd() {
            taskbar::unreserve(hwnd.0 as isize);
        }
    }
    taskbar::release_if_engaged(&config::config_dir());
}

/// Versao instalada e atualizacao encontrada (se houver).
#[tauri::command]
fn get_update() -> serde_json::Value {
    serde_json::json!({
        "current": env!("CARGO_PKG_VERSION"),
        "update": update::pending(),
    })
}

/// "Procurar atualizacoes" nas configuracoes.
#[tauri::command]
async fn check_update(app: AppHandle) -> Result<Option<update::Info>, String> {
    update::check(&app).await
}

/// Baixa e instala; o app fecha e a versao nova abre sozinha.
#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> {
    update::install(&app).await
}

#[tauri::command]
fn app_quit(app: AppHandle) {
    app.exit(0);
}

/// Todas as configuracoes (o "abrir com o Windows" vem do registro, que e o que vale).
#[tauri::command]
fn get_settings(state: State<Shared>) -> serde_json::Value {
    let mut cfg = state.0.lock().unwrap().config.clone();
    cfg.launch_at_startup = startup::enabled();
    serde_json::to_value(cfg).unwrap_or_default()
}

/// Muda uma configuracao e aplica na hora. `key` e o nome do campo no config.json;
/// "location" recebe `{ latitude, longitude }` juntos.
#[tauri::command]
fn set_setting(app: AppHandle, key: String, value: serde_json::Value) -> Result<serde_json::Value, String> {
    if key == "pinned" {
        return Err("use o menu dos apps para fixar".into());
    }
    let shared = app.state::<Shared>();
    let (old, new) = {
        let mut st = shared.0.lock().unwrap();
        let old = st.config.clone();
        let mut v = serde_json::to_value(&st.config).map_err(|e| e.to_string())?;
        if key == "display_choice" {
            // "all" = todos os monitores; numero = um monitor so (0 = principal).
            if value.as_str() == Some("all") {
                v["all_displays"] = true.into();
            } else {
                let n = value.as_u64().ok_or("esperava \"all\" ou o numero do monitor")?;
                v["display"] = n.into();
                v["all_displays"] = false.into();
            }
        } else if key == "location" {
            let lat = value.get("latitude").cloned().unwrap_or_default();
            let lon = value.get("longitude").cloned().unwrap_or_default();
            if lat.is_null() != lon.is_null() {
                return Err("informe latitude e longitude".into());
            }
            v["latitude"] = lat;
            v["longitude"] = lon;
        } else {
            let slot = v
                .get_mut(&key)
                .ok_or_else(|| format!("configuracao desconhecida: {key}"))?;
            *slot = value;
        }
        let mut c: config::Config =
            serde_json::from_value(v).map_err(|e| format!("valor invalido para {key}: {e}"))?;
        c.sanitize();
        st.config = c.clone();
        config::save(&st.config_dir, &st.config);
        (old, c)
    };

    if old.launch_at_startup != new.launch_at_startup && !startup::set(new.launch_at_startup) {
        return Err("nao consegui mudar o \"abrir com o Windows\"".into());
    }
    if old.taskbar_mode != new.taskbar_mode {
        taskbar::set_hide_native(new.taskbar_mode == "hidden");
    }
    if old.card_hotkeys != new.card_hotkeys {
        hotkeys::set_cards(new.card_hotkeys);
    }
    if old.win_hotkeys != new.win_hotkeys {
        hotkeys::set_enabled(new.win_hotkeys);
    }
    if old.clipboard_hotkey != new.clipboard_hotkey {
        hotkeys::set_clipboard(new.clipboard_hotkey);
        clipboard::set_enabled(
            new.clipboard_hotkey || (ACTIVE_WIDGETS.load(Ordering::Relaxed) & WIDGET_CLIP) != 0,
        );
    }
    if old.extra_hotkeys != new.extra_hotkeys {
        hotkeys::set_extra(new.extra_hotkeys);
    }
    checklist::set_options(new.checklist_notify, new.checklist_reminders, new.checklist_interval);
    if old.language != new.language {
        apply_language(&app, &new.language);
        let _ = app.emit("language-changed", new.language.clone());
    }
    let display_changed = old.display != new.display || old.all_displays != new.all_displays;
    if display_changed {
        sync_dock_windows(&app);
    }
    if old.replace_taskbar != new.replace_taskbar {
        apply_taskbar_mode(&app);
    } else if old.position != new.position
        || display_changed
        || old.auto_hide != new.auto_hide
        || old.reserve_space != new.reserve_space
        || old.full_width != new.full_width
        || old.bar_align != new.bar_align
        || old.edge_distance != new.edge_distance
    {
        taskbar::invalidate_reserves();
        place_dock(&app);
    }
    if old.auto_hide && !new.auto_hide {
        set_hidden(&app, HIDE_AUTO, false);
    }
    if old.group_windows != new.group_windows {
        refresh(&app);
    }
    if key == "location" {
        let _ = app.emit("weather-config", ());
    }
    let out = serde_json::to_value(&new).unwrap_or_default();
    let _ = app.emit("settings-changed", out.clone());
    Ok(out)
}

/// Exporta um arquivo CFG (.taskdock.json) com dialogo nativo do Windows.
#[tauri::command]
async fn export_cfg_file(content: String, suggested_name: Option<String>) -> Result<Option<String>, String> {
    let name = suggested_name.unwrap_or_else(|| "dockia-perfil.taskdock.json".into());
    tauri::async_runtime::spawn_blocking(move || sys::save_cfg_dialog(&name, &content))
        .await
        .map_err(|e| e.to_string())?
}

/// Abre um arquivo CFG (.taskdock.json) com dialogo nativo do Windows.
#[tauri::command]
async fn import_cfg_file() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(sys::open_cfg_dialog)
        .await
        .map_err(|e| e.to_string())?
}

/// Aplica configuracoes de backend importadas de uma CFG compartilhavel.
/// Preserva `launch_at_startup` e `settings_bounds` do PC local; `pinned` e opcional.
#[tauri::command]
fn import_config(
    app: AppHandle,
    partial: serde_json::Value,
    include_pinned: bool,
) -> Result<serde_json::Value, String> {
    let Some(incoming) = partial.as_object() else {
        return Err("formato de configuração inválido".into());
    };
    let shared = app.state::<Shared>();
    let (old, new) = {
        let mut st = shared.0.lock().unwrap();
        let old = st.config.clone();
        let mut v = serde_json::to_value(&st.config).map_err(|e| e.to_string())?;
        if let Some(map) = v.as_object_mut() {
            for (k, val) in incoming {
                if matches!(k.as_str(), "launch_at_startup" | "settings_bounds") {
                    continue;
                }
                if k == "pinned" && !include_pinned {
                    continue;
                }
                if map.contains_key(k) {
                    map.insert(k.clone(), val.clone());
                }
            }
        }
        let mut c: config::Config =
            serde_json::from_value(v).map_err(|e| format!("configuração inválida: {e}"))?;
        c.sanitize();
        st.config = c.clone();
        config::save(&st.config_dir, &st.config);
        (old, c)
    };

    if old.taskbar_mode != new.taskbar_mode {
        taskbar::set_hide_native(new.taskbar_mode == "hidden");
    }
    if old.card_hotkeys != new.card_hotkeys {
        hotkeys::set_cards(new.card_hotkeys);
    }
    if old.win_hotkeys != new.win_hotkeys {
        hotkeys::set_enabled(new.win_hotkeys);
    }
    if old.clipboard_hotkey != new.clipboard_hotkey {
        hotkeys::set_clipboard(new.clipboard_hotkey);
        clipboard::set_enabled(
            new.clipboard_hotkey || (ACTIVE_WIDGETS.load(Ordering::Relaxed) & WIDGET_CLIP) != 0,
        );
    }
    if old.extra_hotkeys != new.extra_hotkeys {
        hotkeys::set_extra(new.extra_hotkeys);
    }
    checklist::set_options(new.checklist_notify, new.checklist_reminders, new.checklist_interval);
    if old.language != new.language {
        apply_language(&app, &new.language);
        let _ = app.emit("language-changed", new.language.clone());
    }
    let display_changed = old.display != new.display || old.all_displays != new.all_displays;
    if display_changed {
        sync_dock_windows(&app);
    }
    if old.replace_taskbar != new.replace_taskbar {
        apply_taskbar_mode(&app);
    } else if old.position != new.position
        || display_changed
        || old.auto_hide != new.auto_hide
        || old.reserve_space != new.reserve_space
        || old.full_width != new.full_width
        || old.bar_align != new.bar_align
        || old.edge_distance != new.edge_distance
    {
        taskbar::invalidate_reserves();
        place_dock(&app);
    }
    if old.auto_hide && !new.auto_hide {
        set_hidden(&app, HIDE_AUTO, false);
    }
    if old.group_windows != new.group_windows || old.pinned != new.pinned {
        refresh(&app);
    }
    if old.latitude != new.latitude || old.longitude != new.longitude {
        let _ = app.emit("weather-config", ());
    }
    let out = serde_json::to_value(&new).unwrap_or_default();
    let _ = app.emit("settings-changed", out.clone());
    Ok(out)
}

/// Devolve o HMONITOR desta barra (para filtrar apps por monitor em 2+ monitores).
#[tauri::command]
fn get_dock_monitor(window: WebviewWindow) -> isize {
    window.hwnd().map(|h| sys::dock_monitor(h.0 as isize)).unwrap_or(0)
}

/// Avisa o backend quais widgets estao ativos na barra (pula sondagem do que estiver oculto).
#[tauri::command]
fn set_active_widgets(app: AppHandle, mask: u32) {
    ACTIVE_WIDGETS.store(mask, Ordering::Relaxed);
    devices::set_enabled((mask & (WIDGET_DEVICES | WIDGET_BAT)) != 0);
    let clip_hk = app
        .try_state::<Shared>()
        .map(|s| s.0.lock().unwrap().config.clipboard_hotkey)
        .unwrap_or(true);
    clipboard::set_enabled(clip_hk || (mask & WIDGET_CLIP) != 0);
}

/// Lista de discos sob demanda (quando o card de Disco abre).
#[tauri::command]
async fn get_disks() -> Result<Vec<sys::DiskInfo>, String> {
    tauri::async_runtime::spawn_blocking(sys::disks)
        .await
        .map_err(|e| e.to_string())
}

/// A barra mudou de largura ou altura (`width` = 0 em largura total; `height` = altura do `#bar` sem borda).
#[tauri::command]
fn set_bar_bounds(window: WebviewWindow, width: f64, height: f64) {
    let h = height.clamp(20.0, 300.0);
    let w = if width <= 0.0 { 0.0 } else { width.clamp(80.0, 8000.0) };
    let changed = {
        let mut dims = BAR_DIMS.lock().unwrap();
        let entry = dims.entry(window.label().to_string()).or_insert((0.0, 57.0));
        let ch = (entry.0 - w).abs() > 1.0 || (entry.1 - h).abs() > 0.5;
        if ch {
            *entry = (w, h);
        }
        ch
    };
    if changed {
        let _ = place(&window);
    }
}

/// Os "Efeitos de transparencia" do Windows estao ligados no sistema?
#[tauri::command]
fn get_windows_transparency() -> bool {
    sys::windows_transparency_enabled()
}

/// Posicao atual da barra relativa ao monitor (em px CSS) para alinhar o desfoque do papel de
/// parede no modo "Vidro fosco" quando a transparencia do Windows esta desligada.
#[tauri::command]
fn get_dock_screen_rect(window: WebviewWindow) -> Option<DockScreenRect> {
    let l = layout(&window).ok().flatten()?;
    let sc = l.scale.max(0.5);
    let (x, y) = window
        .outer_position()
        .map(|p| (p.x, p.y))
        .unwrap_or((l.x, l.y));
    Some(DockScreenRect {
        rx: (x - l.mon_x) as f64 / sc,
        ry: (y - l.mon_y) as f64 / sc,
        mw: l.mon_w as f64 / sc,
        mh: l.mon_h as f64 / sc,
    })
}

/// Papel de parede ativo do Windows (chamado 1 vez so no modo "Vidro fosco" sem blur DWM).
#[tauri::command]
async fn get_wallpaper_backdrop() -> Result<Option<WallpaperBackdrop>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        sys::wallpaper_data_url().map(|(url, style, tile, mtime)| WallpaperBackdrop {
            url,
            style,
            tile,
            mtime,
        })
    })
    .await
    .map_err(|e| e.to_string())
}

/// Ordem dos apps como aparecem na barra (para o Win+1...0).
#[tauri::command]
fn set_tile_order(keys: Vec<String>) {
    *TILE_ORDER.lock().unwrap() = keys;
}

#[derive(Serialize)]
struct MonitorInfo {
    /// 1, 2... da esquerda para a direita (o mesmo numero do config "display").
    index: u32,
    name: String,
    primary: bool,
    width: u32,
    height: u32,
}

#[tauri::command]
fn get_monitors(app: AppHandle) -> Vec<MonitorInfo> {
    let Some(w) = app.get_webview_window("dock") else {
        return Vec::new();
    };
    let primary = w.primary_monitor().ok().flatten().map(|m| *m.position());
    let mut mons = w.available_monitors().unwrap_or_default();
    mons.sort_by_key(|m| (m.position().x, m.position().y));
    mons.iter()
        .enumerate()
        .map(|(i, m)| MonitorInfo {
            index: i as u32 + 1,
            name: m.name().cloned().unwrap_or_default(),
            primary: Some(*m.position()) == primary,
            width: m.size().width,
            height: m.size().height,
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Previa das janelas
// ---------------------------------------------------------------------------

/// Muda a cada abrir/fechar: um "esconder daqui a pouco" so vale se nada mudou.
static PREVIEW_GEN: AtomicU64 = AtomicU64::new(0);
/// O mouse esta em cima da previa?
static PREVIEW_HOVER: AtomicBool = AtomicBool::new(false);

#[derive(Serialize, Clone)]
struct PreviewData {
    key: String,
    cells: Vec<preview::Cell>,
}

/// Mostra as miniaturas das janelas do app `key`. `x` = centro do item, em px CSS da
/// janela da barra.
#[tauri::command]
fn show_preview(app: AppHandle, window: WebviewWindow, key: String, x: f64) -> Result<(), String> {
    let (enabled, top, sources) = {
        let st = app.state::<Shared>();
        let st = st.0.lock().unwrap();
        let sources: Vec<(isize, String, bool)> = st
            .windows
            .get(&key)
            .map(|v| {
                v.iter()
                    .map(|h| (*h, st.titles.get(h).cloned().unwrap_or_default(), sys::is_topmost(*h)))
                    .collect()
            })
            .unwrap_or_default();
        (st.config.window_previews, st.config.position == "top", sources)
    };
    if !enabled || sources.is_empty() || dock_is_hidden(window.label()) {
        hide_preview_now(&app);
        return Ok(());
    }
    let dock = window;
    let Some(pw) = app.get_webview_window("preview") else {
        return Ok(());
    };
    let e = |e: tauri::Error| e.to_string();
    PREVIEW_GEN.fetch_add(1, Ordering::SeqCst);

    let scale = dock.scale_factor().map_err(e)?;
    let cells = preview::cells(&sources);
    let (lw, lh) = preview::popup_size(cells.len());
    let (w, h) = ((lw * scale).round() as i32, (lh * scale).round() as i32);
    let pos = dock.outer_position().map_err(e)?;
    let dock_h = dock.outer_size().map_err(e)?.height as i32;
    let mut px = pos.x + (x * scale).round() as i32 - w / 2;
    if let Ok(Some(mon)) = dock.current_monitor() {
        let left = mon.position().x + 6;
        let right = mon.position().x + mon.size().width as i32 - 6;
        px = px.min(right - w).max(left);
    }
    let gap = (6.0 * scale).round() as i32;
    let py = if top { pos.y + dock_h + gap } else { pos.y - h - gap };

    pw.set_size(PhysicalSize::new(w as u32, h as u32)).map_err(e)?;
    pw.set_position(PhysicalPosition::new(px, py)).map_err(e)?;
    let _ = pw.emit(
        "preview-data",
        PreviewData {
            key,
            cells: cells.clone(),
        },
    );
    webview_memory(&pw, false);
    pw.show().map_err(e)?;
    if let Ok(hwnd) = pw.hwnd() {
        preview::show(hwnd.0 as isize, &cells, scale);
    }
    Ok(())
}

fn hide_preview_now(app: &AppHandle) {
    PREVIEW_GEN.fetch_add(1, Ordering::SeqCst);
    PREVIEW_HOVER.store(false, Ordering::SeqCst);
    preview::clear();
    if let Some(pw) = app.get_webview_window("preview") {
        if pw.is_visible().unwrap_or(false) {
            let _ = pw.hide();
            webview_memory(&pw, true);
        }
    }
}

/// Esconde a previa daqui a pouco (da tempo de o mouse ir do item para a previa).
#[tauri::command]
fn hide_preview(app: AppHandle, now: Option<bool>) {
    if now.unwrap_or(false) {
        hide_preview_now(&app);
        return;
    }
    let gen = PREVIEW_GEN.load(Ordering::SeqCst);
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(280));
        if PREVIEW_GEN.load(Ordering::SeqCst) == gen && !PREVIEW_HOVER.load(Ordering::SeqCst) {
            hide_preview_now(&app);
        }
    });
}

/// O mouse entrou/saiu da previa.
#[tauri::command]
fn preview_hover(app: AppHandle, inside: bool) {
    PREVIEW_HOVER.store(inside, Ordering::SeqCst);
    if !inside {
        hide_preview(app, None);
    }
}

/// Clique numa miniatura: traz a janela.
#[tauri::command]
fn preview_activate(app: AppHandle, hwnd: isize) {
    hide_preview_now(&app);
    sys::activate(hwnd);
}

/// Botao X de uma miniatura: fecha a janela.
#[tauri::command]
fn preview_close(app: AppHandle, hwnd: isize) {
    hide_preview_now(&app);
    sys::close(hwnd);
}

/// Botao de pino na miniatura: fixa/desfixa a janela sempre no topo.
#[tauri::command]
fn preview_toggle_topmost(hwnd: isize) -> bool {
    let want = !sys::is_topmost(hwnd);
    sys::set_topmost(hwnd, want)
}

// ---------------------------------------------------------------------------
// Widgets de sistema
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_extras() -> Option<Extras> {
    EXTRAS.lock().unwrap().clone()
}

/// Roda `f` em MTA fora das threads do runtime e devolve o resultado.
async fn mta<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || extras::in_mta(f))
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "falhou".to_string())
}

/// Mute do microfone (`mic`) ou da saida de audio (`out`). Devolve o novo estado.
#[tauri::command]
async fn audio_toggle(target: String) -> Result<Option<bool>, String> {
    mta(move || extras::toggle_mute(target == "mic")).await
}

#[tauri::command]
async fn set_volume(value: u8) -> Result<(), String> {
    mta(move || extras::set_volume(value)).await
}

#[tauri::command]
async fn media_seek(ms: i64) -> Result<(), String> {
    mta(move || extras::media_seek(ms)).await
}

/// Volume (no Mixer de Volume) do app que esta tocando a midia.
#[tauri::command]
async fn media_volume() -> Result<Option<u8>, String> {
    mta(extras::media_app_volume).await
}

#[tauri::command]
async fn set_media_volume(value: u8) -> Result<bool, String> {
    mta(move || extras::set_media_app_volume(value)).await
}

/// Card de ajustes do volume: saidas de som e apps com som.
#[derive(Serialize)]
struct Mixer {
    outputs: Vec<audio::Output>,
    apps: Vec<audio::AppVolume>,
}

#[tauri::command]
async fn mixer() -> Result<Mixer, String> {
    mta(|| Mixer { outputs: audio::outputs(), apps: audio::apps() }).await
}

#[tauri::command]
async fn set_output(id: String) -> Result<bool, String> {
    mta(move || audio::set_output(&id)).await
}

#[tauri::command]
async fn set_app_volume(pid: u32, volume: Option<u8>, muted: Option<bool>) -> Result<(), String> {
    mta(move || audio::set_app(pid, volume, muted)).await
}

/// Troca o card aberto por outro (ex.: volume -> ajustes), no mesmo lugar e na largura dele.
#[tauri::command]
fn radio_panel_switch(app: AppHandle, kind: String) {
    let Some(panel) = app.get_webview_window("radio") else { return };
    {
        let mut r = RADIO.lock().unwrap();
        r.kind = kind.clone();
        r.opened_at = Some(std::time::Instant::now());
    }
    if let (Ok(size), Ok(k)) = (panel.outer_size(), panel.scale_factor()) {
        let _ = panel.set_size(tauri::LogicalSize::new(panel_width(&kind), size.height as f64 / k));
    }
    place_radio(&panel);
}

#[tauri::command]
async fn set_mic_volume(value: u8) -> Result<(), String> {
    mta(move || extras::set_mic_volume(value)).await
}

/// `toggle`, `next` ou `prev` na midia que esta tocando.
#[tauri::command]
async fn media_control(action: String) -> Result<(), String> {
    mta(move || extras::media_action(&action)).await
}

/// Clique no widget de midia: traz para frente o app que esta tocando (Spotify, a janela
/// do navegador com o YouTube...). Se ele nao tiver janela aberta, abre pelo atalho.
#[tauri::command]
async fn media_open(app: AppHandle) -> Result<(), String> {
    let Some((source, title)) = mta(extras::media_source).await? else {
        return Ok(());
    };
    hide_preview_now(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let wins = sys::list_windows();
        if let Some(h) = media_window(&wins, &source, &title) {
            sys::activate(h);
        } else if sys::aumid_known(&source) {
            launch(&sys::aumid_icon_path(&source));
        }
    })
    .await
    .map_err(|e| e.to_string())
}

/// A janela de quem esta tocando. `source` e o AppUserModelID que o Windows informa para a
/// midia: o da janela (navegadores, apps da Store) ou o nome do exe ("Spotify.exe").
/// Entre varias janelas do app, prefere a que tem o titulo da midia (a aba do YouTube
/// aberta); senao a mais ao topo. `wins` vem do topo para o fundo.
fn media_window(wins: &[sys::OpenWindow], source: &str, title: &str) -> Option<isize> {
    let src = source.to_lowercase();
    let title = title.trim().to_lowercase();
    let has_title = |w: &sys::OpenWindow| title.chars().count() >= 3 && w.title.to_lowercase().contains(&title);
    let same_app = |w: &sys::OpenWindow| {
        w.aumid.as_deref().is_some_and(|a| a.to_lowercase() == src)
            || w.exe.as_deref().is_some_and(|e| {
                let name = Path::new(e).file_name().map(|n| n.to_string_lossy().to_lowercase());
                name.as_deref() == Some(src.as_str())
            })
    };
    let app: Vec<&sys::OpenWindow> = wins.iter().filter(|w| same_app(w)).collect();
    app.iter()
        .find(|w| has_title(w))
        .or(app.first())
        .map(|w| w.hwnd)
        // Outro app/janela com o titulo da midia (ex.: o YouTube Music instalado pelo Chrome).
        .or_else(|| wins.iter().find(|w| has_title(w)).map(|w| w.hwnd))
        // Janelas do mesmo navegador com outro id (perfis, apps instalados: "Chrome._crx_...").
        .or_else(|| {
            let prefix = format!("{src}.");
            wins.iter()
                .find(|w| w.aumid.as_deref().is_some_and(|a| a.to_lowercase().starts_with(&prefix)))
                .map(|w| w.hwnd)
        })
}

#[tauri::command]
async fn set_brightness(value: u8) -> Result<bool, String> {
    mta(move || extras::set_brightness(value)).await
}

/// Liga/desliga `wifi` ou `bluetooth`. Devolve o novo estado.
#[tauri::command]
async fn radio_toggle(kind: String) -> Result<Option<bool>, String> {
    mta(move || extras::toggle_radio(&kind)).await
}

/// Estado atual do Wi-Fi e do Bluetooth, lido na hora (o card nao espera o laco dos
/// widgets). `None` = o PC nao tem esse radio (ou o adaptador USB esta desconectado).
#[tauri::command]
async fn radio_states() -> Result<extras::Radios, String> {
    mta(extras::radios).await
}

#[tauri::command]
fn shell_action(action: String) {
    extras::shell_action(&action);
}

/// Coordenadas para o clima: as do config.json ou, sem elas, as do Windows.
#[tauri::command]
async fn get_location(state: State<'_, Shared>) -> Result<Option<(f64, f64)>, String> {
    let cfg = {
        let st = state.0.lock().unwrap();
        st.config.latitude.zip(st.config.longitude)
    };
    if cfg.is_some() {
        return Ok(cfg);
    }
    tauri::async_runtime::spawn_blocking(extras::location)
        .await
        .map_err(|e| e.to_string())
}

/// Sonda audio, midia, brilho e radios somente quando o respectivo widget esta visivel ou o card
/// dele esta aberto — se o usuario nao usa um recurso, ele consome 0% de CPU extra.
fn extras_loop(app: AppHandle) {
    extras::init_mta();
    let mut radio_access_asked = false;
    let mut media_mgr = None;
    let mut media_last_try: Option<Instant> = None;
    let mut audio = extras::Audio::default();
    let mut media = None;
    let mut brightness = None;
    let mut radios = extras::Radios::default();
    let mut devs = Vec::new();
    let mut tick: u32 = 0;
    loop {
        let mask = ACTIVE_WIDGETS.load(Ordering::Relaxed);
        let radio_open = app
            .get_webview_window("radio")
            .is_some_and(|w| w.is_visible().unwrap_or(false));
        let radio_kind = if radio_open {
            RADIO.lock().unwrap().kind.clone()
        } else {
            String::new()
        };

        let want_audio = (mask & WIDGET_AUDIO != 0)
            || (radio_open && matches!(radio_kind.as_str(), "volume" | "mic" | "mixer" | "quick"));
        let want_media = (mask & WIDGET_MEDIA != 0) || (radio_open && radio_kind == "media");
        let want_bright = (mask & WIDGET_BRIGHT != 0)
            || (radio_open && matches!(radio_kind.as_str(), "bright" | "quick"));
        let want_radios = (mask & WIDGET_RADIOS != 0)
            || (radio_open && matches!(radio_kind.as_str(), "wifi" | "bluetooth" | "quick"));
        let want_devs = (mask & (WIDGET_DEVICES | WIDGET_BAT) != 0)
            || (radio_open && matches!(radio_kind.as_str(), "battery" | "bluetooth" | "devices"));

        if !want_audio && !want_media && !want_bright && !want_radios && !want_devs {
            devices::set_enabled(false);
            tick = tick.wrapping_add(1);
            std::thread::sleep(Duration::from_millis(1500));
            continue;
        }

        if want_audio {
            audio = extras::audio();
        }
        if want_media {
            if media_mgr.is_none()
                && media_last_try.is_none_or(|t| t.elapsed() >= Duration::from_secs(10))
            {
                media_last_try = Some(Instant::now());
                media_mgr = extras::media_manager();
            }
            media = media_mgr.as_ref().and_then(extras::media);
        }
        // DDC/CI e lento: le o brilho so quando o widget/card esta em uso e de vez em quando.
        if want_bright && (brightness.is_none() || tick % 10 == 9 || radio_open) {
            brightness = extras::brightness();
        }
        // Radios (WinRT) raramente mudam por fora: sondar a cada 3 s economiza CPU.
        if want_radios && (tick % 3 == 0 || radio_open) {
            if !radio_access_asked {
                radio_access_asked = true;
                extras::request_radio_access();
            }
            radios = extras::radios();
        }
        if want_devs {
            devices::set_enabled(true);
            devs = devices::devices();
        } else {
            devices::set_enabled(false);
        }
        let now = Extras {
            audio: audio.clone(),
            media: media.clone(),
            brightness,
            radios: radios.clone(),
            devices: devs.clone(),
        };
        let changed = {
            let mut last = EXTRAS.lock().unwrap();
            if last.as_ref() != Some(&now) {
                *last = Some(now.clone());
                true
            } else {
                false
            }
        };
        if changed {
            let _ = app.emit("extras", now);
        }
        tick = tick.wrapping_add(1);
        std::thread::sleep(Duration::from_millis(1000));
    }
}

/// Tempo de CPU por exe na leitura anterior (para calcular a porcentagem).
static CPU_PREV: Mutex<Option<(std::time::Instant, HashMap<String, u64>)>> = Mutex::new(None);

/// Os 3 programas que mais usam memoria e o uso (memoria e CPU) dos apps em foco em cada
/// monitor.
fn memory_widgets(app: &AppHandle) -> (Vec<ProcMem>, Vec<ProcCpu>, HashMap<String, AppUsage>) {
    let list = extras::usage_by_exe();
    let now = std::time::Instant::now();
    let times: HashMap<String, u64> = list.iter().map(|(e, _, t)| (e.to_lowercase(), *t)).collect();
    let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f64;
    let prev = CPU_PREV.lock().unwrap().replace((now, times.clone()));

    let shared = app.state::<Shared>();
    let mut st = shared.0.lock().unwrap();
    let mut usage = HashMap::new();
    let keys: Vec<String> = st.monitor_focus.values().flatten().cloned().collect();
    for key in &keys {
        // Pelo exe do item (com "agrupar janelas" desligado a chave pode ser "win:<hwnd>").
        let Some(exe) = st.tiles.iter().find(|t| t.key == *key).and_then(|t| t.exe.as_ref()).map(|e| e.to_lowercase()) else {
            continue;
        };
        let Some((_, bytes, _)) = list.iter().find(|(e, _, _)| e.to_lowercase() == exe) else {
            continue;
        };
        // CPU = tempo usado desde a leitura anterior / (tempo passado x nucleos).
        let cpu = prev
            .as_ref()
            .and_then(|(t0, old)| {
                let used = times.get(&exe)?.checked_sub(*old.get(&exe)?)? as f64; // 100 ns
                let elapsed = now.duration_since(*t0).as_secs_f64() * 1e7;
                (elapsed > 0.0).then(|| (used / (elapsed * cpus) * 100.0).clamp(0.0, 100.0) as f32)
            })
            .unwrap_or(0.0);
        usage.insert(key.clone(), AppUsage { bytes: *bytes, cpu });
    }
    // CPU de cada programa desde a leitura anterior; guarda em st.exe_usage para o menu dos apps.
    let mut all_usage: HashMap<String, AppUsage> = HashMap::with_capacity(list.len());
    let mut by_cpu: Vec<(String, f32)> = Vec::new();
    let elapsed = prev
        .as_ref()
        .map(|(t0, _)| now.duration_since(*t0).as_secs_f64() * 1e7 * cpus)
        .unwrap_or(0.0);
    for (e, bytes, t) in &list {
        let low = e.to_lowercase();
        let cpu = prev
            .as_ref()
            .and_then(|(_, old)| {
                let used = t.checked_sub(*old.get(&low)?)? as f64;
                (elapsed > 0.0).then(|| (used / elapsed * 100.0).clamp(0.0, 100.0) as f32)
            })
            .unwrap_or(0.0);
        all_usage.insert(low, AppUsage { bytes: *bytes, cpu });
        if prev.is_some() && elapsed > 0.0 {
            by_cpu.push((e.clone(), cpu));
        }
    }
    st.exe_usage = all_usage;
    by_cpu.sort_by(|a, b| b.1.total_cmp(&a.1));
    let top_cpu = by_cpu
        .into_iter()
        .take(3)
        .map(|(exe, cpu)| ProcCpu { name: friendly_name(&mut st, &exe), exe, cpu })
        .collect();
    let top = list
        .into_iter()
        .take(3)
        .map(|(exe, bytes, _)| ProcMem {
            name: friendly_name(&mut st, &exe),
            exe,
            bytes,
        })
        .collect();
    (top, top_cpu, usage)
}

/// Abre/fecha o painel de icones ocultos do Windows e avisa as barras ("tray-flyout") se
/// esta aberto, tambem quando ele fecha sozinho (clique fora, Esc, clique num icone), para
/// a setinha virar.
/// `x` e o centro do botao, em pixels CSS da barra: o painel abre centralizado em cima dele.
fn spawn_native_tray_toggle(app: AppHandle, center: i32, dock: isize, top: bool) {
    static WATCHING: AtomicBool = AtomicBool::new(false);
    std::thread::spawn(move || {
        let open = extras::toggle_tray_flyout(center, dock, top);
        let _ = app.emit("tray-flyout", open);
        if !open || WATCHING.swap(true, Ordering::SeqCst) {
            return;
        }
        while extras::tray_flyout_open() {
            std::thread::sleep(Duration::from_millis(50));
        }
        WATCHING.store(false, Ordering::SeqCst);
        let _ = app.emit("tray-flyout", false);
    });
}

#[tauri::command]
fn toggle_tray(app: AppHandle, window: WebviewWindow, x: f64) {
    let scale = window.scale_factor().unwrap_or(1.0);
    let left = window.outer_position().map(|p| p.x).unwrap_or(0);
    let center = left + (x * scale).round() as i32;
    let dock = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    let top = app
        .try_state::<Shared>()
        .map(|s| s.0.lock().unwrap().config.position == "top")
        .unwrap_or(false);
    spawn_native_tray_toggle(app, center, dock, top);
}

/// Abre a bandeja nativa do Windows ancorada exatamente na mesma posicao/monitor do card atual.
#[tauri::command]
fn open_native_tray(app: AppHandle) {
    let (center, dock, top) = {
        let mut r = RADIO.lock().unwrap();
        r.opened_at = None;
        (r.center, r.dock_hwnd, r.top)
    };
    let _ = hide_radio_panel(app.clone());
    spawn_native_tray_toggle(app, center, dock, top);
}

/// Lista sob demanda os apps em segundo plano / bandeja para o card proprio da Bandeja.
#[tauri::command]
async fn get_tray_apps() -> Result<Vec<sys::TrayApp>, String> {
    tauri::async_runtime::spawn_blocking(sys::list_tray_apps)
        .await
        .map_err(|e| e.to_string())
}

/// Executa acoes sobre um app da Bandeja (abrir/trazer, pasta, admin, finalizar tarefa).
#[tauri::command]
fn tray_app_action(app: AppHandle, exe: String, hwnd: Option<isize>, action: String) {
    match action.as_str() {
        "open" => {
            if let Some(h) = hwnd.filter(|&h| h != 0 && sys::is_window_visible_or_minimized(h)) {
                sys::activate(h);
            } else {
                launch(&exe);
            }
        }
        "location" => sys::open_file_location(&exe),
        "admin" => sys::run_as_admin(&exe),
        "kill" => {
            let app_clone = app.clone();
            let hwnds: Vec<isize> = hwnd.into_iter().filter(|&h| h != 0).collect();
            std::thread::spawn(move || {
                let n = sys::kill_app(&hwnds, Some(&exe));
                if n > 0 {
                    std::thread::sleep(Duration::from_millis(140));
                    refresh(&app_clone);
                    emit_toast(
                        &app_clone,
                        i18n::t("Tarefa finalizada", "Task ended"),
                        None,
                    );
                }
            });
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Painel proprio de Wi-Fi / Bluetooth (janela "radio", ui/radio.html)
// ---------------------------------------------------------------------------

/// Onde o painel esta ancorado: centro (x), borda da barra (y), limites do monitor da barra
/// clicada e se a barra esta em cima; e qual painel esta aberto.
struct RadioPanel {
    kind: String,
    center: i32,
    edge: i32,
    dock_hwnd: isize,
    mon_left: i32,
    mon_top: i32,
    mon_right: i32,
    mon_bottom: i32,
    top: bool,
    closed_at: Option<(std::time::Instant, String)>,
    /// Quando abriu: um "perdeu o foco" logo depois de abrir (ao trocar de um card para
    /// outro) e do card anterior, e nao pode fechar o novo.
    opened_at: Option<std::time::Instant>,
}
static RADIO: Mutex<RadioPanel> = Mutex::new(RadioPanel {
    kind: String::new(),
    center: 0,
    edge: 0,
    dock_hwnd: 0,
    mon_left: 0,
    mon_top: 0,
    mon_right: 1920,
    mon_bottom: 1080,
    top: false,
    closed_at: None,
    opened_at: None,
});

/// Largura (px CSS) de cada painel: estreito para os sliders verticais de volume/microfone.
fn panel_width(kind: &str) -> f64 {
    match kind {
        "volume" | "mic" => 60.0,
        "media" => 264.0,
        "power" => 240.0,
        "bright" => 280.0,
        "tools" | "tray" => 340.0,
        "wifi" | "net" => 348.0,
        "clipboard" => 352.0,
        "launcher" => 390.0,
        _ => 308.0,
    }
}
const RADIO_GAP: i32 = 8;

/// Janela que tinha o foco antes de abrir o card do Win+V (para colar direto nela!).
static PREV_FG_HWND: AtomicIsize = AtomicIsize::new(0);

fn remember_prev_fg() {
    let fg = sys::foreground_hwnd();
    if fg != 0 && sys::window_pid(fg) != std::process::id() {
        PREV_FG_HWND.store(fg, Ordering::SeqCst);
    }
}

/// Poe o painel centralizado no botao, colado na barra (e sempre dentro do monitor clicado,
/// corrigindo o bug em 2+ monitores quando o painel vinha de outro monitor).
fn place_radio(panel: &WebviewWindow) {
    let (center, edge, mon_left, mon_top, mon_right, mon_bottom, top) = {
        let r = RADIO.lock().unwrap();
        (r.center, r.edge, r.mon_left, r.mon_top, r.mon_right, r.mon_bottom, r.top)
    };
    let Ok(size) = panel.outer_size() else { return };
    let (w, h) = (size.width as i32, size.height as i32);
    let x = (center - w / 2)
        .min(mon_right - w - RADIO_GAP)
        .max(mon_left + RADIO_GAP);
    let raw_y = if top { edge + RADIO_GAP } else { edge - RADIO_GAP - h };
    let y = raw_y
        .min(mon_bottom - h - RADIO_GAP)
        .max(mon_top + RADIO_GAP);
    let _ = panel.set_position(PhysicalPosition::new(x, y));
}

/// Abre (ou fecha, se ja estiver aberto) o painel `kind` ("wifi" ou "bluetooth") em cima do
/// botao, cujo centro e `x` (pixels CSS da barra).
#[tauri::command]
fn radio_panel(app: AppHandle, window: WebviewWindow, kind: String, x: f64) -> Result<(), String> {
    if kind == "clipboard" {
        remember_prev_fg();
    }
    let Some(panel) = app.get_webview_window("radio") else { return Ok(()) };
    {
        let mut r = RADIO.lock().unwrap();
        // Acabou de fechar por perder o foco com este mesmo clique: fica fechado.
        if let Some((t, k)) = r.closed_at.take() {
            if k == kind && t.elapsed() < Duration::from_millis(400) {
                return Ok(());
            }
        }
        if panel.is_visible().unwrap_or(false) && r.kind == kind {
            drop(r);
            // O painel some primeiro (sem deixar o ultimo quadro para a proxima abertura)
            // e depois chama hide_radio_panel.
            let _ = panel.emit("radio-close", ());
            return Ok(());
        }
        let scale = window.scale_factor().unwrap_or(1.0);
        let dock_pos = window.outer_position().unwrap_or(PhysicalPosition::new(0, 0));
        let dock_size = window.outer_size().unwrap_or(PhysicalSize::new(0, 0));
        r.center = dock_pos.x + (x * scale).round() as i32;
        r.dock_hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        r.top = app.state::<Shared>().0.lock().unwrap().config.position == "top";
        // Ancora direto na borda fisica da barra clicada (funciona com ou sem AppBar,
        // com auto-ocultar, com distancia da borda e em qualquer monitor).
        r.edge = if r.top {
            dock_pos.y + dock_size.height as i32
        } else {
            dock_pos.y
        };
        if let Ok(Some(mon)) = window.current_monitor() {
            r.mon_left = mon.position().x;
            r.mon_top = mon.position().y;
            r.mon_right = mon.position().x + mon.size().width as i32;
            r.mon_bottom = mon.position().y + mon.size().height as i32;
        }
        r.kind = kind.clone();
        r.opened_at = Some(std::time::Instant::now());
    }
    hide_preview_now(&app);
    if let (Ok(size), Ok(k)) = (panel.outer_size(), panel.scale_factor()) {
        let _ = panel.set_size(tauri::LogicalSize::new(panel_width(&kind), size.height as f64 / k));
    }
    let _ = panel.emit("radio-open", &kind);
    // A setinha ">" do botao gira enquanto o painel esta aberto.
    let _ = app.emit("radio-panel", Some(&kind));
    place_radio(&panel);
    let e = |e: tauri::Error| e.to_string();
    webview_memory(&panel, false);
    panel.show().map_err(e)?;
    let _ = panel.set_focus();
    if let Ok(hwnd) = panel.hwnd() {
        sys::activate(hwnd.0 as isize);
    }
    Ok(())
}

/// O painel mudou de altura (conteudo novo): ajusta e reposiciona.
#[tauri::command]
fn radio_panel_height(app: AppHandle, height: f64) {
    if let Some(panel) = app.get_webview_window("radio") {
        let (kind, max_h) = {
            let r = RADIO.lock().unwrap();
            let k = panel.scale_factor().unwrap_or(1.0);
            let avail = ((r.mon_bottom - r.mon_top).max(300) as f64 / k - 80.0).max(200.0);
            (r.kind.clone(), avail)
        };
        let width = panel_width(&kind);
        let h = height.ceil().clamp(60.0, max_h);
        let _ = panel.set_size(tauri::LogicalSize::new(width, h));
        place_radio(&panel);
    }
}

/// O painel perdeu o foco (clique fora) ou foi fechado.
#[tauri::command]
/// Devolve se fechou: logo depois de abrir (troca de card) o "perdeu o foco" e ignorado, e
/// o painel volta a aparecer.
fn hide_radio_panel(app: AppHandle) -> bool {
    if let Some(panel) = app.get_webview_window("radio") {
        if panel.is_visible().unwrap_or(false) {
            let mut r = RADIO.lock().unwrap();
            if r.opened_at.is_some_and(|t| t.elapsed() < Duration::from_millis(350)) {
                return false;
            }
            let _ = panel.hide();
            webview_memory(&panel, true);
            r.closed_at = Some((std::time::Instant::now(), r.kind.clone()));
            let _ = app.emit("radio-panel", None::<String>);
        }
    }
    true
}

#[tauri::command]
async fn notif_list() -> Result<notif::NotifState, String> {
    mta(notif::list).await
}

#[tauri::command]
async fn notif_dismiss(id: u32) -> Result<(), String> {
    mta(move || notif::dismiss(id)).await
}

#[tauri::command]
async fn notif_clear() -> Result<(), String> {
    mta(notif::clear).await
}

// ---------------------------------------------------------------------------
// Area de transferencia propria (Win+V do taskdock)
// ---------------------------------------------------------------------------

#[tauri::command]
fn clipboard_list() -> Vec<clipboard::ClipItem> {
    clipboard::list()
}

#[tauri::command]
fn clipboard_pin(id: u64) -> Vec<clipboard::ClipItem> {
    clipboard::toggle_pin(id)
}

#[tauri::command]
fn clipboard_delete(id: u64) -> Vec<clipboard::ClipItem> {
    clipboard::delete(id)
}

#[tauri::command]
fn clipboard_clear() -> Vec<clipboard::ClipItem> {
    clipboard::clear_unpinned()
}

#[tauri::command]
fn clipboard_add_text(text: String) -> Vec<clipboard::ClipItem> {
    clipboard::add_pinned_text(text)
}

#[tauri::command]
fn copy_text(app: AppHandle, text: String, toast: Option<String>) -> bool {
    let ok = clipboard::copy_text_direct(&text);
    if ok {
        if let Some(msg) = toast {
            emit_toast(&app, msg, None);
        }
    }
    ok
}

/// Aviso discreto flutuante na barra (para atalhos globais, conta-gotas, arrastar para fixar).
fn emit_toast(app: &AppHandle, text: impl Into<String>, color: Option<String>) {
    let payload = serde_json::json!({ "text": text.into(), "color": color });
    for w in docks(app) {
        let _ = app.emit_to(w.label(), "toast", payload.clone());
    }
}

/// Permite arrastar arquivos `.exe` ou atalhos `.lnk` direto na barra para fixar o app.
fn attach_dock_drop(app: &AppHandle, w: &WebviewWindow) {
    let app_ev = app.clone();
    w.on_window_event(move |ev| {
        if let WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = ev {
            let mut added_names: Vec<String> = Vec::new();
            {
                let shared = app_ev.state::<Shared>();
                let mut st = shared.0.lock().unwrap();
                let mut changed = false;
                for p in paths {
                    let s = p.to_string_lossy().to_string();
                    if let Some(exe) = sys::resolve_shortcut(&s) {
                        let low = exe.to_lowercase();
                        if !st.config.pinned.iter().any(|x| x.to_lowercase() == low) {
                            let name = friendly_name(&mut st, &exe);
                            st.config.pinned.push(exe);
                            added_names.push(name);
                            changed = true;
                        }
                    }
                }
                if changed {
                    config::save(&st.config_dir, &st.config);
                }
            }
            if !added_names.is_empty() {
                refresh(&app_ev);
                let label = if added_names.len() == 1 {
                    format!("{}: {}", i18n::t("Fixado no dock", "Pinned to dock"), added_names[0])
                } else {
                    format!(
                        "{}: {}",
                        i18n::t("Fixados no dock", "Pinned to dock"),
                        added_names.len()
                    )
                };
                emit_toast(&app_ev, label, None);
            }
        }
    });
}

#[tauri::command]
fn awake_get() -> bool {
    sys::is_awake()
}

#[tauri::command]
fn awake_toggle(app: AppHandle) -> bool {
    let next = !sys::is_awake();
    let res = sys::set_awake(next);
    let _ = app.emit("awake-changed", res);
    emit_toast(
        &app,
        if res {
            i18n::t("Manter acordado: Ligado", "Keep awake: On")
        } else {
            i18n::t("Manter acordado: Desligado", "Keep awake: Off")
        },
        None,
    );
    res
}

/// Conta-gotas de cor: aguarda o clique do usuario em qualquer ponto da tela e copia `#RRGGBB`.
#[tauri::command]
async fn pick_color(app: AppHandle) -> Result<Option<String>, String> {
    emit_toast(
        &app,
        i18n::t("Clique em qualquer pixel para copiar a cor (Esc cancela)", "Click any pixel to copy color (Esc cancels)"),
        None,
    );
    let hex = tauri::async_runtime::spawn_blocking(sys::pick_screen_color)
        .await
        .map_err(|e| e.to_string())?;
    if let Some(ref c) = hex {
        clipboard::copy_text_direct(c);
        emit_toast(
            &app,
            format!("{} {c}", i18n::t("Cor copiada:", "Color copied:")),
            Some(c.clone()),
        );
    }
    Ok(hex)
}

#[tauri::command]
fn open_url(url: String) {
    extras::open_url(&url);
}

/// Lista janelas abertas e apps fixados para a paleta de comandos / busca rapida (`Win+Alt+Space`).
#[tauri::command]
fn launcher_items(state: State<Shared>) -> serde_json::Value {
    let st = state.0.lock().unwrap();
    let mut open_wins: Vec<serde_json::Value> = Vec::new();
    for tile in &st.tiles {
        if let Some(hwnds) = st.windows.get(&tile.key) {
            for &h in hwnds {
                let title = st.titles.get(&h).cloned().unwrap_or_else(|| tile.name.clone());
                open_wins.push(serde_json::json!({
                    "hwnd": h,
                    "key": tile.key,
                    "name": tile.name,
                    "title": title,
                    "icon_path": tile.icon_path,
                }));
            }
        }
    }
    let apps: Vec<serde_json::Value> = st
        .tiles
        .iter()
        .filter(|t| t.exe.is_some())
        .map(|t| {
            serde_json::json!({
                "key": t.key,
                "name": t.name,
                "exe": t.exe,
                "icon_path": t.icon_path,
                "pinned": t.pinned,
                "running": t.running,
            })
        })
        .collect();
    serde_json::json!({ "windows": open_wins, "apps": apps })
}

#[tauri::command]
fn clipboard_paste(app: AppHandle, id: u64, auto_paste: bool) {
    let copied = clipboard::copy_to_clipboard(id);
    if !copied {
        return;
    }
    if !auto_paste {
        return;
    }
    // Esconde o card e devolve o foco para o app onde o usuario estava digitando antes do Ctrl+V.
    if let Some(panel) = app.get_webview_window("radio") {
        let _ = panel.hide();
        webview_memory(&panel, true);
        let _ = app.emit("radio-panel", None::<String>);
    }
    let prev = PREV_FG_HWND.load(Ordering::SeqCst);
    std::thread::spawn(move || {
        if prev != 0 {
            sys::activate(prev);
        }
        std::thread::sleep(Duration::from_millis(85));
        clipboard::send_ctrl_v();
    });
}

/// Clique numa notificacao: abre o app dela (pelo AppUserModelID).
#[tauri::command]
fn notif_open(aumid: String, app: Option<String>, title: Option<String>) {
    // Avisos do proprio taskdock (Checklist PR): abre o item no navegador.
    if aumid.eq_ignore_ascii_case(checklist::AUMID) && checklist::open_from_bell(title.as_deref().unwrap_or("")) {
        return;
    }
    if let Some(h) = notif_window(&aumid, app.as_deref().unwrap_or(""), title.as_deref().unwrap_or("")) {
        sys::activate(h);
        return;
    }
    if !aumid.is_empty() && sys::aumid_known(&aumid) {
        launch(&sys::aumid_icon_path(&aumid));
    }
}

/// A janela aberta do app que mandou a notificacao: o mesmo AppUserModelID ou, para apps
/// comuns (cujo id e livre, ex.: "com.squirrel.Discord.Discord", "Chrome"), o nome do exe
/// dentro do id ou igual ao nome do app. Entre varias, a que tem o titulo da notificacao
/// no titulo da janela (a conversa certa), senao a mais ao topo.
fn notif_window(aumid: &str, app: &str, title: &str) -> Option<isize> {
    let id = aumid.to_lowercase();
    let app = app.to_lowercase();
    let title = title.trim().to_lowercase();
    if id.is_empty() && app.is_empty() {
        return None;
    }
    let windows = sys::list_windows();
    let matches = |w: &sys::OpenWindow| {
        if !id.is_empty() && w.aumid.as_deref().map(str::to_lowercase).as_deref() == Some(id.as_str()) {
            return true;
        }
        let Some(exe) = w.exe.as_deref() else { return false };
        let stem = std::path::Path::new(exe)
            .file_stem()
            .map(|s| s.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if stem.len() < 3 || matches!(stem.as_str(), "applicationframehost" | "explorer") {
            return false;
        }
        (!id.is_empty() && id.contains(&stem)) || (!app.is_empty() && (app == stem || app.replace(' ', "") == stem))
    };
    let found: Vec<&sys::OpenWindow> = windows.iter().filter(|w| matches(w)).collect();
    if found.is_empty() {
        return None;
    }
    if title.len() >= 2 {
        if let Some(w) = found.iter().find(|w| w.title.to_lowercase().contains(&title)) {
            return Some(w.hwnd);
        }
    }
    Some(found[0].hwnd)
}

/// Checklist PR: conta conectada, itens aguardando revisao e erro (se houver).
#[tauri::command]
fn checklist_status() -> checklist::Status {
    checklist::status()
}

/// Checklist PR: "Entrar com Google" (abre o navegador e espera o retorno).
#[tauri::command]
async fn checklist_login() -> Result<checklist::Status, String> {
    checklist::login().await
}

/// Checklist PR: "Sair" (apaga a sessao deste PC).
#[tauri::command]
async fn checklist_logout() -> Result<checklist::Status, String> {
    tauri::async_runtime::spawn_blocking(checklist::logout).await.map_err(|e| e.to_string())?;
    Ok(checklist::status())
}

/// Contas > Integracoes > Adicionar: le o dockia.json do link colado.
#[tauri::command]
async fn checklist_add(link: String) -> Result<checklist::Status, String> {
    checklist::add_integration(link).await
}

/// Contas > Integracoes > Remover: desconecta e esquece o Checklist PR.
#[tauri::command]
async fn checklist_remove() -> Result<checklist::Status, String> {
    tauri::async_runtime::spawn_blocking(checklist::remove_integration).await.map_err(|e| e.to_string())?;
    Ok(checklist::status())
}

/// Perfis de CFG desta conta salvos na nuvem (`null` = nenhum ainda).
#[tauri::command]
async fn account_profiles_pull() -> Result<Option<serde_json::Value>, String> {
    account::profiles_pull().await
}

/// Grava os perfis de CFG desta conta na nuvem (mesma lista em todos os PCs).
#[tauri::command]
async fn account_profiles_push(data: serde_json::Value) -> Result<(), String> {
    account::profiles_push(data).await
}

/// Conta Dockia (projeto proprio, separado do Checklist PR): estado atual.
#[tauri::command]
fn account_status() -> account::Status {
    account::status()
}

/// Conta Dockia: "Entrar com Google" (abre o navegador e espera o retorno).
#[tauri::command]
async fn account_login() -> Result<account::Status, String> {
    account::login().await
}

/// Conta Dockia: "Sair" (apaga a sessao deste PC; os perfis ficam na conta).
#[tauri::command]
async fn account_logout() -> Result<account::Status, String> {
    tauri::async_runtime::spawn_blocking(account::logout).await.map_err(|e| e.to_string())?;
    Ok(account::status())
}

/// Abre a agenda do Checklist PR no navegador.
#[tauri::command]
fn checklist_open_site() {
    let site = checklist::site_url();
    if !site.is_empty() {
        extras::open_url(&site);
    }
}

/// "Nao perturbe" do Windows: estado atual.
#[tauri::command]
fn dnd_get() -> Option<bool> {
    dnd::get()
}

/// Liga/desliga o "Nao perturbe". Devolve o estado que o Windows aceitou.
#[tauri::command]
fn dnd_set(on: bool) -> Option<bool> {
    dnd::set(on)
}

/// Aba pedida para a janela de configuracoes que ainda estava sendo criada.
static SETTINGS_SECTION: Mutex<Option<String>> = Mutex::new(None);

/// A janela de configuracoes, recem-criada, pergunta qual aba abrir.
#[tauri::command]
fn take_settings_section() -> Option<String> {
    SETTINGS_SECTION.lock().unwrap().take()
}

#[tauri::command]
async fn wifi_list(scan: bool) -> Result<net::WifiState, String> {
    mta(move || net::wifi_state(scan)).await
}

#[tauri::command]
async fn wifi_connect(ssid: String, password: Option<String>, auto: bool) -> Result<String, String> {
    mta(move || net::wifi_connect(&ssid, password.as_deref(), auto)).await
}

#[tauri::command]
async fn wifi_disconnect() -> Result<(), String> {
    mta(net::wifi_disconnect).await
}

#[tauri::command]
async fn bt_list() -> Result<Vec<net::BtDevice>, String> {
    mta(net::bt_devices).await
}

/// Vidro fosco: aplica efeito acrilico real (`SetWindowCompositionAttribute`) quando os
/// "Efeitos de transparencia" do Windows estao ativos; se estiverem desligados, mantem a janela
/// limpa/transparente para o CSS desenhar vidro translucido sem virar bloco cinza/preto opaco.
/// Devolve `true` se o blur real do Windows ficou ativo.
#[tauri::command]
fn set_bar_effect(app: AppHandle, window: WebviewWindow, frosted: bool) -> Result<bool, String> {
    let lbl = window.label();
    let is_dock = lbl == "dock" || lbl.starts_with("dock-");
    if is_dock {
        DOCK_FROSTED.store(frosted, Ordering::SeqCst);
    } else if lbl == "radio" {
        RADIO_FROSTED.store(frosted, Ordering::SeqCst);
    } else if lbl == "menu" {
        MENU_FROSTED.store(frosted, Ordering::SeqCst);
    }
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    let blur = sys::set_frosted(hwnd, frosted);
    if is_dock {
        DOCK_BLUR_LIVE.store(blur, Ordering::SeqCst);
        let full = app
            .try_state::<Shared>()
            .map(|s| s.0.lock().unwrap().config.full_width)
            .unwrap_or(true);
        sys::set_round_corners(hwnd, blur && !full);
    } else if matches!(lbl, "radio" | "menu") {
        sys::set_round_corners(hwnd, blur);
    }
    Ok(blur)
}

/// Re-sincroniza o vidro fosco de todas as janelas quando o usuario liga ou desliga
/// "Efeitos de transparencia" nas Configuracoes do Windows (sem precisar reiniciar o app).
fn sync_frosted_windows(app: &AppHandle, transparency_on: bool) {
    let full = app.state::<Shared>().0.lock().unwrap().config.full_width;
    let dock_on = DOCK_FROSTED.load(Ordering::SeqCst);
    let mut dock_live = false;
    for w in docks(app) {
        if let Ok(h) = w.hwnd() {
            let blur = sys::set_frosted(h.0 as isize, dock_on);
            dock_live = blur;
            sys::set_round_corners(h.0 as isize, blur && !full);
        }
    }
    DOCK_BLUR_LIVE.store(dock_live, Ordering::SeqCst);
    for (lbl, flag) in [("radio", &RADIO_FROSTED), ("menu", &MENU_FROSTED)] {
        if let Some(w) = app.get_webview_window(lbl) {
            if let Ok(h) = w.hwnd() {
                let blur = sys::set_frosted(h.0 as isize, flag.load(Ordering::SeqCst));
                sys::set_round_corners(h.0 as isize, blur);
            }
        }
    }
    let _ = app.emit("windows-transparency", transparency_on);
}

/// Cor de destaque do Windows (Personalizacao > Cores), como #rrggbb.
#[tauri::command]
fn get_windows_accent() -> Option<String> {
    sys::windows_accent()
}

/// App na frente do monitor desta barra (a barra pede ao abrir).
#[tauri::command]
fn get_monitor_focus(window: WebviewWindow, state: State<Shared>) -> Option<String> {
    state.0.lock().unwrap().monitor_focus.get(window.label()).cloned().flatten()
}

static SHOWN: AtomicBool = AtomicBool::new(false);

/// O frontend avisa que desenhou: posiciona e mostra a barra.
#[tauri::command]
fn dock_ready(window: WebviewWindow) -> Result<(), String> {
    place(&window).map_err(|e| e.to_string())?;
    // So mostra depois de desenhar (evita piscar com tamanho errado), e nao se a barra
    // estiver escondida agora (tela cheia, ocultar automaticamente).
    if !dock_is_hidden(window.label()) && !window.is_visible().unwrap_or(false) {
        window.show().map_err(|e| e.to_string())?;
    }
    SHOWN.store(true, Ordering::SeqCst);
    Ok(())
}

// ---------------------------------------------------------------------------
// Eventos do menu (menu de contexto e bandeja)
// ---------------------------------------------------------------------------

fn handle_menu(app: &AppHandle, id: &str) {
    let (action, key) = id.split_once('|').unwrap_or((id, ""));
    let shared = app.state::<Shared>();
    match action {
        "close" => {
            let hwnds = shared
                .0
                .lock()
                .unwrap()
                .windows
                .get(key)
                .cloned()
                .unwrap_or_default();
            for h in hwnds {
                sys::close(h);
            }
        }
        "pin" => {
            {
                let mut st = shared.0.lock().unwrap();
                let exe = st
                    .tiles
                    .iter()
                    .find(|t| t.key == key)
                    .and_then(|t| t.exe.clone());
                if let Some(exe) = exe {
                    if !st.config.pinned.iter().any(|p| p.to_lowercase() == key) {
                        st.config.pinned.push(exe);
                        config::save(&st.config_dir, &st.config);
                    }
                }
            }
            refresh(app);
        }
        "unpin" => {
            {
                let mut st = shared.0.lock().unwrap();
                st.config.pinned.retain(|p| p.to_lowercase() != key);
                config::save(&st.config_dir, &st.config);
            }
            refresh(app);
        }
        "toggle" => toggle_dock(app),
        "replace" => {
            let cfg = {
                let mut st = shared.0.lock().unwrap();
                st.config.replace_taskbar = !st.config.replace_taskbar;
                config::save(&st.config_dir, &st.config);
                st.config.clone()
            };
            apply_taskbar_mode(app);
            let _ = app.emit("settings-changed", cfg);
        }
        "settings" => show_settings(app, None),
        "quit" => app.exit(0),
        _ => {}
    }
}

/// Win+1...0: o N-esimo app da barra (como clicar nele). Win+T: o proximo app aberto.
fn on_hotkey(app: &AppHandle, h: hotkeys::Hotkey) {
    let order = {
        let o = TILE_ORDER.lock().unwrap().clone();
        if o.is_empty() {
            app.state::<Shared>().0.lock().unwrap().tiles.iter().map(|t| t.key.clone()).collect()
        } else {
            o
        }
    };
    match h {
        hotkeys::Hotkey::Card(kind) => {
            if kind == "clipboard" || kind == "launcher" {
                remember_prev_fg();
            }
            // Se o cursor/janela ativa estiver em outro monitor, abre na barra daquele monitor!
            let target = if kind == "clipboard" || kind == "launcher" {
                let fg = PREV_FG_HWND.load(Ordering::SeqCst);
                let mon = if fg != 0 { sys::dock_monitor(fg) } else { 0 };
                docks(app)
                    .into_iter()
                    .find(|w| w.hwnd().ok().is_some_and(|h| sys::dock_monitor(h.0 as isize) == mon))
                    .or_else(|| app.get_webview_window("dock"))
            } else {
                app.get_webview_window("dock")
            };
            if let Some(w) = target {
                let _ = app.emit_to(w.label(), "hotkey-card", kind);
            }
        }
        hotkeys::Hotkey::Topmost => {
            let fg = sys::foreground_hwnd();
            if fg != 0 && sys::window_pid(fg) != std::process::id() {
                let cls = sys::window_class_name(fg);
                if !matches!(
                    cls.as_str(),
                    "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd"
                ) {
                    let on = sys::set_topmost(fg, !sys::is_topmost(fg));
                    emit_toast(
                        app,
                        if on {
                            i18n::t("Sempre no topo: Ligado", "Always on top: On")
                        } else {
                            i18n::t("Sempre no topo: Desligado", "Always on top: Off")
                        },
                        None,
                    );
                }
            }
        }
        hotkeys::Hotkey::MoveMonitor => {
            let fg = sys::foreground_hwnd();
            if fg != 0 && sys::window_pid(fg) != std::process::id() {
                let cls = sys::window_class_name(fg);
                if !matches!(
                    cls.as_str(),
                    "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd"
                ) && sys::move_window_to_next_monitor(fg)
                {
                    emit_toast(
                        app,
                        i18n::t("Janela movida para outro monitor", "Window moved to next monitor"),
                        None,
                    );
                }
            }
        }
        hotkeys::Hotkey::ToggleDnd => {
            let cur = dnd::get().unwrap_or(false);
            if let Some(next) = dnd::set(!cur) {
                emit_toast(
                    app,
                    if next {
                        i18n::t("Não perturbe: Ligado", "Do not disturb: On")
                    } else {
                        i18n::t("Não perturbe: Desligado", "Do not disturb: Off")
                    },
                    None,
                );
            }
        }
        hotkeys::Hotkey::KillActive => {
            let fg = sys::foreground_hwnd();
            let pid = sys::window_pid(fg);
            if fg != 0 && pid > 4 && pid != std::process::id() {
                let cls = sys::window_class_name(fg);
                if !matches!(
                    cls.as_str(),
                    "Progman"
                        | "WorkerW"
                        | "Shell_TrayWnd"
                        | "Shell_SecondaryTrayWnd"
                        | "Windows.UI.Core.CoreWindow"
                ) {
                    let exe = sys::process_exe(pid);
                    if !exe.as_deref().is_some_and(sys::is_explorer) {
                        let app_clone = app.clone();
                        std::thread::spawn(move || {
                            let n = sys::kill_app(&[fg], exe.as_deref());
                            if n > 0 {
                                std::thread::sleep(Duration::from_millis(120));
                                refresh(&app_clone);
                                emit_toast(
                                    &app_clone,
                                    i18n::t("Tarefa finalizada", "Task ended"),
                                    None,
                                );
                            }
                        });
                    }
                }
            }
        }
        hotkeys::Hotkey::ToggleMic => {
            let app_clone = app.clone();
            std::thread::spawn(move || {
                if let Some(Some(muted)) = extras::in_mta(|| extras::toggle_mute(true)) {
                    emit_toast(
                        &app_clone,
                        if muted {
                            i18n::t("Microfone: Mudo", "Microphone: Muted")
                        } else {
                            i18n::t("Microfone: Ativo", "Microphone: Active")
                        },
                        None,
                    );
                }
            });
        }
        hotkeys::Hotkey::ToggleDock => {
            toggle_dock(app);
        }
        hotkeys::Hotkey::OpenSettings => {
            show_settings(app, None);
        }
        hotkeys::Hotkey::Media(act) => {
            std::thread::spawn(move || {
                let _ = extras::in_mta(move || extras::media_action(act));
            });
        }
        hotkeys::Hotkey::PastePlain => {
            std::thread::spawn(clipboard::paste_plain_text);
        }
        hotkeys::Hotkey::Nth(i) => {
            if let Some(key) = order.get(i) {
                click_tile(app, key);
            }
        }
        hotkeys::Hotkey::Cycle => {
            let (running, active): (Vec<String>, Option<String>) = {
                let shared = app.state::<Shared>();
                let st = shared.0.lock().unwrap();
                let running = order
                    .iter()
                    .filter(|k| st.tiles.iter().any(|t| &t.key == *k && t.running))
                    .cloned()
                    .collect();
                (running, st.tiles.iter().find(|t| t.active).map(|t| t.key.clone()))
            };
            if running.is_empty() {
                return;
            }
            let next = match active.and_then(|a| running.iter().position(|k| *k == a)) {
                Some(i) => (i + 1) % running.len(),
                None => 0,
            };
            let top = app
                .state::<Shared>()
                .0
                .lock()
                .unwrap()
                .windows
                .get(&running[next])
                .and_then(|v| v.first().copied());
            if let Some(h) = top {
                sys::activate(h);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Inicializacao
// ---------------------------------------------------------------------------

/// Fecha os outros processos do taskdock (o dock e o vigia dele) e espera terminarem.
fn stop_other_instances() {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };
    let Some(name) = std::env::current_exe()
        .ok()
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_lowercase()))
    else {
        return;
    };
    let me = std::process::id();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return };
        let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut pids = Vec::new();
        let mut ok = Process32FirstW(snap, &mut e).is_ok();
        while ok {
            let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
            let exe = String::from_utf16_lossy(&e.szExeFile[..len]).to_lowercase();
            if exe == name && e.th32ProcessID != me {
                pids.push(e.th32ProcessID);
            }
            ok = Process32NextW(snap, &mut e).is_ok();
        }
        let _ = CloseHandle(snap);
        for pid in pids {
            if let Ok(h) = OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, false, pid) {
                let _ = TerminateProcess(h, 0);
                WaitForSingleObject(h, 3000);
                let _ = CloseHandle(h);
            }
        }
    }
}

/// Check "Substituir a barra..." da bandeja: guardado para refletir mudancas feitas pelo menu do dock.
struct TrayCheck(CheckMenuItem<tauri::Wry>);

/// Itens de texto da bandeja: guardados para trocar de idioma sem recriar o menu.
struct TrayItems {
    toggle: MenuItem<tauri::Wry>,
    settings: MenuItem<tauri::Wry>,
    quit: MenuItem<tauri::Wry>,
}

fn tray_texts() -> [&'static str; 4] {
    [
        i18n::t("Mostrar/ocultar dock", "Show/hide dock"),
        i18n::t("Configurações", "Settings"),
        i18n::t("Substituir a barra de tarefas do Windows", "Replace the Windows taskbar"),
        i18n::t("Sair", "Quit"),
    ]
}

/// Troca o idioma do que o backend mostra (bandeja e titulo das configuracoes); as janelas
/// web recarregam sozinhas ao receber "language-changed".
fn apply_language(app: &AppHandle, lang: &str) {
    i18n::set_language(lang);
    let [toggle, settings, replace, quit] = tray_texts();
    if let Some(t) = app.try_state::<TrayItems>() {
        let _ = t.toggle.set_text(toggle);
        let _ = t.settings.set_text(settings);
        let _ = t.quit.set_text(quit);
    }
    if let Some(t) = app.try_state::<TrayCheck>() {
        let _ = t.0.set_text(replace);
    }
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.set_title(i18n::t("Configurações do Dockia", "Dockia Settings"));
    }
}

fn main() {
    // Modos sem interface: recuperacao manual e vigia. Rodam antes de iniciar o Tauri.
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("--restore-taskbar") => {
            taskbar::release(&config::config_dir(), None);
            return;
        }
        // Chamado pelo desinstalador (src-tauri/windows/hooks.nsh) antes de apagar os
        // arquivos: o desinstalador mataria o app (e o vigia) a forca, sem devolver a barra.
        Some("--uninstall") => {
            stop_other_instances();
            taskbar::release(&config::config_dir(), None);
            startup::set(false);
            return;
        }
        Some("--watchdog") => {
            if let Some(pid) = args.get(2).and_then(|s| s.parse().ok()) {
                taskbar::run_watchdog(pid, &config::config_dir());
            }
            return;
        }
        // Versao portatil recem-trocada: espera a anterior fechar e segue abrindo.
        Some("--after-update") => {
            if let Some(pid) = args.get(2).and_then(|s| s.parse().ok()) {
                update::wait_previous(pid);
            }
        }
        _ => {}
    }

    // Se o app der panic com a barra escondida, devolve antes de morrer.
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        taskbar::release_if_engaged(&config::config_dir());
        default_hook(info);
    }));

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            for w in docks(app) {
                let _ = w.show();
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .on_menu_event(|app, event| handle_menu(app, event.id().as_ref()))
        .invoke_handler(tauri::generate_handler![
            get_tiles, get_icon, tile_click, tile_menu, tile_action, tile_middle_click, get_tile_info, kill_exe, open_drive, cycle_apps,
            dock_menu, dock_ready, start_pressed, start_click, get_extras, audio_toggle, set_volume, media_control, media_open, set_brightness,
            radio_toggle, radio_states, set_mic_volume, media_volume, set_media_volume, media_seek, mixer, set_output, set_app_volume, radio_panel_switch, notif_list, notif_dismiss, notif_clear, notif_open, dnd_get, dnd_set, take_settings_section, shell_action, get_location, hide_menu, menu_fit, open_settings, widget_edit, app_quit,
            get_settings, set_setting, set_bar_bounds, set_tile_order, get_monitors, get_monitor_focus, get_dock_monitor, set_active_widgets, get_disks,
            export_cfg_file, import_cfg_file, import_config,
            toggle_tray, open_native_tray, get_tray_apps, tray_app_action, get_windows_accent, get_windows_transparency, set_bar_effect, get_dock_screen_rect, get_wallpaper_backdrop,
            radio_panel, radio_panel_height, hide_radio_panel, wifi_list, wifi_connect, wifi_disconnect, bt_list,
            clipboard_list, clipboard_paste, clipboard_pin, clipboard_delete, clipboard_clear, clipboard_add_text, copy_text,
            awake_get, awake_toggle, pick_color, open_url, launcher_items,
            show_preview, hide_preview, preview_hover, preview_activate, preview_close, preview_toggle_topmost,
            get_update, check_update, install_update,
            checklist_status, checklist_login, checklist_logout, checklist_add, checklist_remove, checklist_open_site, account_profiles_pull, account_profiles_push, account_status, account_login, account_logout
        ])
        .setup(|app| {
            let config_dir = config::config_dir();
            let config = config::load(&config_dir);
            let replace = config.replace_taskbar;
            i18n::set_language(&config.language);
            if let Some(w) = app.get_webview_window("settings") {
                let _ = w.set_title(i18n::t("Configurações do Dockia", "Dockia Settings"));
            }
            taskbar::set_hide_native(config.taskbar_mode == "hidden");
            hotkeys::set_enabled(config.win_hotkeys);
            hotkeys::set_cards(config.card_hotkeys);
            hotkeys::set_clipboard(config.clipboard_hotkey);
            hotkeys::set_extra(config.extra_hotkeys);
            clipboard::set_enabled(
                config.clipboard_hotkey
                    || (ACTIVE_WIDGETS.load(Ordering::Relaxed) & WIDGET_CLIP) != 0,
            );
            clipboard::start(app.handle().clone(), config_dir.clone());
            checklist::set_options(config.checklist_notify, config.checklist_reminders, config.checklist_interval);
            checklist::start(app.handle().clone(), config_dir.clone());
            account::start(app.handle().clone(), config_dir.clone());
            startup::migrate();
            app.manage(Shared(Mutex::new(Inner {
                config_dir,
                config,
                ..Default::default()
            })));

            // Icone na bandeja (so aparece com a barra do Windows visivel; com ela escondida
            // use o clique direito no fundo do dock).
            let [toggle_text, settings_text, replace_text, quit_text] = tray_texts();
            let toggle = MenuItem::with_id(app, "toggle|", toggle_text, true, None::<&str>)?;
            let replace_item = CheckMenuItem::with_id(
                app,
                "replace|",
                replace_text,
                true,
                replace,
                None::<&str>,
            )?;
            let settings = MenuItem::with_id(app, "settings|", settings_text, true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit|", quit_text, true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&toggle, &settings, &replace_item, &quit])?;
            let mut tray = TrayIconBuilder::new().tooltip("Dockia").menu(&tray_menu);
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            app.manage(TrayCheck(replace_item));
            app.manage(TrayItems { toggle, settings, quit });

            // Fim de sessao (logoff/desligar): devolve a barra antes de o Windows nos encerrar.
            // Tambem habilita arrastar .exe/.lnk na barra principal para fixar.
            if let Some(dock) = app.get_webview_window("dock") {
                attach_dock_drop(app.handle(), &dock);
                if let Ok(hwnd) = dock.hwnd() {
                    taskbar::watch_session_end(hwnd.0 as isize);
                }
            }

            // Esconde a barra nativa (se configurado) e posiciona o dock.
            apply_taskbar_mode(app.handle());

            // Win+1...0 e Win+T.
            let handle = app.handle().clone();
            hotkeys::start(move |h| on_hotkey(&handle, h));

            // Menu, cards e previa comecam escondidos: memoria baixa depois de carregarem.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(5));
                for label in ["menu", "radio", "preview"] {
                    if let Some(w) = handle.get_webview_window(label) {
                        if !w.is_visible().unwrap_or(false) {
                            webview_memory(&w, true);
                        }
                    }
                }
            });

            // Laco que acompanha as janelas abertas (300 ms) e o "ocultar automaticamente"
            // (100 ms quando ativo; quando desligado dorme 300 ms direto para cortar 3x acordadas).
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut tick: u32 = 0;
                loop {
                    let (fs_on, auto_on, auto_delay) = {
                        let st = handle.state::<Shared>();
                        let c = &st.0.lock().unwrap().config;
                        (c.hide_in_fullscreen, c.auto_hide, c.auto_hide_delay)
                    };
                    if SHOWN.load(Ordering::SeqCst) {
                        auto_hide_tick(&handle, auto_on, auto_delay);
                    }
                    let slow_step = !auto_on || tick % 3 == 0;
                    if slow_step {
                        refresh(&handle);
                        if SHOWN.load(Ordering::SeqCst) {
                            auto_hide_fullscreen(&handle, fs_on);
                        }
                        if sys::start_menu_open() {
                            *START_SEEN.lock().unwrap() = Some(Instant::now());
                        }
                        if REPLACE.load(Ordering::SeqCst) {
                            taskbar::enforce();
                        }
                        keep_in_place(&handle, tick % 15 == 0);
                    }
                    if (!auto_on && tick % 10 == 0) || (auto_on && tick % 30 == 0) {
                        sync_dock_windows(&handle);
                    }
                    tick = tick.wrapping_add(1);
                    std::thread::sleep(Duration::from_millis(if auto_on { 100 } else { 300 }));
                }
            });

            // Laco dos widgets de sistema (audio, midia, brilho, radios).
            let handle = app.handle().clone();
            devices::start();
            std::thread::spawn(move || extras_loop(handle));

            // Procura atualizacoes no GitHub (logo depois de abrir e a cada poucas horas).
            update::cleanup_old();
            update::spawn_checker(app.handle().clone());

            // Laco das estatisticas (CPU, RAM, bateria, rede, disco, memoria por app).
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut cpu = sys::CpuSampler::default();
                let mut net_sampler = sys::NetSampler::default();
                cpu.sample();
                net_sampler.sample();
                let cpu_cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
                let mut tick: u32 = 0;
                let mut focus_usage = HashMap::new();
                let mut last_transparency = sys::windows_transparency_enabled();
                let mut last_wp_mtime: u64 = 0;
                let mut last_cpu: f32 = 0.0;
                let mut last_mem: u32 = 0;
                let mut last_bat: Option<Battery> = None;
                loop {
                    std::thread::sleep(Duration::from_millis(1500));
                    let any_frosted = DOCK_FROSTED.load(Ordering::Relaxed)
                        || RADIO_FROSTED.load(Ordering::Relaxed)
                        || MENU_FROSTED.load(Ordering::Relaxed);
                    if any_frosted && tick % 2 == 0 {
                        let now_tr = sys::windows_transparency_enabled();
                        if now_tr != last_transparency {
                            last_transparency = now_tr;
                            sync_frosted_windows(&handle, now_tr);
                        }
                    }
                    // Se o dock usa "Vidro fosco" com blur de papel de parede (transparencia do
                    // Windows desligada), verifica a cada ~10,5 s se o papel de parede mudou.
                    if DOCK_FROSTED.load(Ordering::Relaxed) && !DOCK_BLUR_LIVE.load(Ordering::Relaxed) {
                        if tick % 7 == 0 {
                            let mt = sys::wallpaper_mtime();
                            if last_wp_mtime != 0 && mt != 0 && mt != last_wp_mtime {
                                let _ = handle.emit("wallpaper-changed", mt);
                            }
                            if mt != 0 {
                                last_wp_mtime = mt;
                            }
                        }
                    } else {
                        last_wp_mtime = 0;
                    }
                    let active_mask = ACTIVE_WIDGETS.load(Ordering::Relaxed);
                    let radio_open = handle
                        .get_webview_window("radio")
                        .is_some_and(|w| w.is_visible().unwrap_or(false));
                    let radio_kind = if radio_open {
                        RADIO.lock().unwrap().kind.clone()
                    } else {
                        String::new()
                    };

                    let want_sys = (active_mask & WIDGET_CPU_MEM != 0)
                        || (radio_open && matches!(radio_kind.as_str(), "cpu" | "ram"));
                    let want_procs = (active_mask & WIDGET_PROCS != 0)
                        || (radio_open && matches!(radio_kind.as_str(), "cpu" | "ram" | "focus"));
                    let want_bat = (active_mask & WIDGET_BAT != 0)
                        || (radio_open && matches!(radio_kind.as_str(), "battery" | "quick"));
                    let want_notif = (active_mask & WIDGET_NOTIF != 0)
                        || (radio_open && matches!(radio_kind.as_str(), "notif" | "quick"));
                    let want_net = (active_mask & WIDGET_NET != 0)
                        || (radio_open && matches!(radio_kind.as_str(), "net" | "wifi"));
                    let want_disk = (active_mask & WIDGET_DISK != 0)
                        || (radio_open && radio_kind == "disk");

                    if !want_sys && !want_procs && !want_bat && !want_notif && !want_net && !want_disk {
                        tick = tick.wrapping_add(1);
                        continue;
                    }

                    let mut cpu_procs = None;
                    let mut notif_count = None;
                    let mut dnd = None;
                    let procs = if tick % 2 == 0 {
                        if want_notif {
                            notif_count = extras::in_mta(notif::count).flatten();
                            dnd = dnd::get();
                        }
                        if want_procs {
                            let (top, top_cpu, usage) = memory_widgets(&handle);
                            focus_usage = usage;
                            cpu_procs = Some(top_cpu);
                            Some(top)
                        } else {
                            focus_usage.clear();
                            None
                        }
                    } else {
                        None
                    };
                    let net = if want_net { Some(net_sampler.sample()) } else { None };
                    let disks = if (tick % 20 == 0 && (active_mask & WIDGET_DISK != 0))
                        || (tick % 4 == 0 && radio_open && radio_kind == "disk")
                    {
                        Some(sys::disks())
                    } else {
                        None
                    };
                    if want_sys || want_procs {
                        last_cpu = cpu.sample();
                        last_mem = sys::memory_load();
                    }
                    if want_bat {
                        last_bat = sys::battery().map(|(percent, charging)| Battery { percent, charging });
                    }
                    tick = tick.wrapping_add(1);
                    let stats = Stats {
                        cpu: last_cpu,
                        mem: last_mem,
                        battery: last_bat.clone(),
                        procs,
                        cpu_procs,
                        notif_count,
                        dnd,
                        focus_usage: focus_usage.clone(),
                        total_mem: if want_sys || want_procs { sys::total_memory() } else { 0 },
                        avail_mem: if want_sys { sys::avail_memory() } else { 0 },
                        uptime: if radio_open && radio_kind == "cpu" { sys::uptime_secs() } else { 0 },
                        cpu_cores,
                        net,
                        disks,
                    };
                    let _ = handle.emit("stats", stats);
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("erro ao iniciar o Dockia")
        .run(|app, event| {
            // Saida normal (menu "Sair"): devolve a barra de tarefas do Windows.
            if let RunEvent::Exit = event {
                exit_cleanup(app);
            }
        });
}

#[cfg(test)]
mod tests {
    /// Diagnostico: `cargo test media_probe -- --nocapture --ignored`
    #[test]
    #[ignore]
    fn media_probe() {
        let src = crate::extras::in_mta(crate::extras::media_source).flatten();
        println!("fonte: {src:?}");
        if let Some((s, t)) = src {
            let wins = crate::sys::list_windows();
            let h = super::media_window(&wins, &s, &t);
            let w = wins.iter().find(|w| Some(w.hwnd) == h);
            println!("janela: {:?}", w.map(|w| (&w.title, &w.exe, &w.aumid)));
        }
    }
}

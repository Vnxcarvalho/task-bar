#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod config;
mod i18n;
mod devices;
mod net;
mod audio;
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
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::menu::{CheckMenuItem, ContextMenu, Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, RunEvent, State, Window,
    WebviewWindow,
};
use windows::Win32::Foundation::RECT;

/// Altura da janela da barra (px logicos): a barra + a distancia da borda. Quem calcula e o
/// frontend (depende de tamanho, padding etc.) e avisa por `set_bar_height`. A janela ocupa
/// a largura toda do monitor e, substituindo a barra do Windows, reserva essa faixa.
static BAR_HEIGHT: Mutex<f64> = Mutex::new(57.0);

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
) -> Tile {
    let count = group.map_or(0, |g| g.len());
    let is_active = match (group, active) {
        (Some(g), Some(a)) => g.iter().any(|w| w.hwnd == a),
        _ => false,
    };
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

/// Onde a barra deve ficar: posicao e tamanho (px fisicos) e, se precisar reservar espaco
/// na tela, o retangulo do monitor, a altura da faixa e se e no topo.
struct Layout {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    strip: Option<(RECT, i32, bool)>,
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
            let _ = tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App("index.html".into()))
                .title("taskdock")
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
                .build();
        }
        SYNCING_DOCKS.store(false, Ordering::SeqCst);
    });
}

/// Calcula o `Layout`: largura toda do monitor, colada na base (ou no topo).
///
/// Com a barra do Windows visivel, fica dentro da area de trabalho. Substituindo a barra,
/// usa o monitor inteiro: a area de trabalho ja desconta a nossa propria faixa, entao nao
/// serve de referencia. Com "ocultar automaticamente", nao reserva faixa.
fn layout(window: &WebviewWindow) -> tauri::Result<Option<Layout>> {
    let cfg = window.app_handle().state::<Shared>().0.lock().unwrap().config.clone();
    let Some(mon) = window_monitor(window, &cfg)? else {
        return Ok(None);
    };
    let scale = mon.scale_factor();
    let replace = REPLACE.load(Ordering::SeqCst);
    let top = cfg.position == "top";
    let (ax, ay, aw, ah) = if replace {
        (mon.position().x, mon.position().y, mon.size().width, mon.size().height)
    } else {
        let a = mon.work_area();
        (a.position.x, a.position.y, a.size.width, a.size.height)
    };
    let h = (*BAR_HEIGHT.lock().unwrap() * scale).round() as i32;
    Ok(Some(Layout {
        x: ax,
        y: if top { ay } else { ay + ah as i32 - h },
        w: aw,
        h: h as u32,
        strip: (replace && !cfg.auto_hide).then(|| {
            (
                RECT {
                    left: ax,
                    top: ay,
                    right: ax + aw as i32,
                    bottom: ay + ah as i32,
                },
                h,
                top,
            )
        }),
    }))
}

/// Dimensiona a janela e a posiciona na borda da tela.
fn place(window: &WebviewWindow) -> tauri::Result<()> {
    let Some(l) = layout(window)? else {
        return Ok(());
    };
    // 1) reserva a faixa primeiro: ao mudar a area de trabalho, o Windows pode empurrar
    //    a janela; 2) so depois fixa tamanho e posicao finais.
    if let Ok(hwnd) = window.hwnd() {
        match l.strip {
            Some((area, strip, top)) => taskbar::reserve(hwnd.0 as isize, area, strip, top),
            None => taskbar::unreserve(hwnd.0 as isize),
        }
    }
    window.set_size(PhysicalSize::new(l.w, l.h))?;
    window.set_position(PhysicalPosition::new(l.x, l.y))
}

/// Reposiciona todas as barras.
fn place_dock(app: &AppHandle) {
    for w in docks(app) {
        let _ = place(&w);
    }
}

/// Rede de seguranca: se algo (o Windows, troca de resolucao...) tirou a barra do lugar,
/// coloca de volta. Chamado no laco de 300 ms.
fn keep_in_place(app: &AppHandle) {
    for w in docks(app) {
        if !w.is_visible().unwrap_or(false) {
            continue;
        }
        if let (Ok(Some(l)), Ok(pos), Ok(size)) = (layout(&w), w.outer_position(), w.outer_size()) {
            if pos.x != l.x || pos.y != l.y || size.width != l.w || size.height != l.h {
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
    }

    // Reposiciona (e, se for o caso, reserva a faixa).
    place_dock(app);

    // Mantem o check da bandeja em sincronia quando a troca vem do menu do dock.
    if let Some(t) = app.try_state::<TrayCheck>() {
        let _ = t.0.set_checked(on);
    }
}

// ---------------------------------------------------------------------------
// Esconder/mostrar com animacao (tela cheia e "ocultar automaticamente")
// ---------------------------------------------------------------------------

/// Motivos para a barra estar escondida (bits). Ela so aparece com nenhum motivo.
const HIDE_FULLSCREEN: u8 = 1;
const HIDE_AUTO: u8 = 2;
static HIDE_MASK: AtomicU8 = AtomicU8::new(0);
/// Muda a cada esconder/mostrar: o "esconder depois da animacao" so vale se nada mudou.
static HIDE_GEN: AtomicU64 = AtomicU64::new(0);
/// Duracao da animacao de sair (igual a transicao do CSS, com uma folga).
const SLIDE_MS: u64 = 300;
/// Ultima vez que o mouse esteve na barra (ou num menu dela), para o "ocultar automaticamente".
static LAST_INSIDE: Mutex<Option<Instant>> = Mutex::new(None);
const AUTO_HIDE_DELAY: Duration = Duration::from_millis(700);

/// Liga/desliga um motivo de esconder. A barra desliza para fora da tela quando o primeiro
/// motivo aparece e volta quando o ultimo some.
fn set_hidden(app: &AppHandle, reason: u8, on: bool) {
    let old = if on {
        HIDE_MASK.fetch_or(reason, Ordering::SeqCst)
    } else {
        HIDE_MASK.fetch_and(!reason, Ordering::SeqCst)
    };
    let new = HIDE_MASK.load(Ordering::SeqCst);
    let ws = docks(app);
    if old == 0 && new != 0 {
        let gen = HIDE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        hide_preview_now(app);
        // O frontend desliza a barra para fora; a janela some quando a animacao acaba.
        let _ = app.emit("bar-hidden", true);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(SLIDE_MS));
            if HIDE_GEN.load(Ordering::SeqCst) == gen && HIDE_MASK.load(Ordering::SeqCst) != 0 {
                for w in &ws {
                    let _ = w.hide();
                }
            }
        });
    } else if old != 0 && new == 0 {
        HIDE_GEN.fetch_add(1, Ordering::SeqCst);
        // Mostra a janela com a barra ainda fora da tela e entao ela entra.
        for w in &ws {
            let _ = place(w);
            let _ = w.show();
        }
        let _ = app.emit("bar-hidden", false);
    }
}

/// Esconde a barra enquanto o app em foco estiver em tela cheia e a mostra de volta
/// quando ele sair (ou perder o foco). Chamado no laco de 300 ms.
fn auto_hide_fullscreen(app: &AppHandle, enabled: bool) {
    // Desligado nas configuracoes: se estava escondida, volta.
    let fs = if enabled { sys::fullscreen_on_primary() } else { Some(false) };
    if let Some(fs) = fs {
        set_hidden(app, HIDE_FULLSCREEN, fs);
    }
}

/// "Ocultar automaticamente": some quando o mouse sai da barra; volta ao encostar o mouse
/// na borda da tela. Chamado no laco (rapido, para a borda responder bem).
fn auto_hide_tick(app: &AppHandle, enabled: bool) {
    if !enabled {
        set_hidden(app, HIDE_AUTO, false);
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
        at_edge |= in_x && if top { cy <= l.y + 1 } else { cy >= l.y + l.h as i32 - 2 };
    }
    let popup_open = ["menu", "preview"]
        .iter()
        .any(|lbl| app.get_webview_window(lbl).is_some_and(|m| m.is_visible().unwrap_or(false)));

    let mut last = LAST_INSIDE.lock().unwrap();
    if HIDE_MASK.load(Ordering::SeqCst) & HIDE_AUTO != 0 {
        if at_edge {
            *last = Some(Instant::now());
            drop(last);
            set_hidden(app, HIDE_AUTO, false);
        }
    } else if inside || popup_open {
        *last = Some(Instant::now());
    } else if last.is_none_or(|t| t.elapsed() > AUTO_HIDE_DELAY) {
        drop(last);
        set_hidden(app, HIDE_AUTO, true);
    }
}

fn toggle_dock(app: &AppHandle) {
    // Mostrar/ocultar manual vence o automatico.
    if HIDE_MASK.swap(0, Ordering::SeqCst) != 0 {
        HIDE_GEN.fetch_add(1, Ordering::SeqCst);
        let _ = app.emit("bar-hidden", false);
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

/// Clique direito: menu de contexto nativo do Windows.
#[tauri::command]
fn tile_menu(
    app: AppHandle,
    window: Window,
    state: State<Shared>,
    key: String,
) -> Result<(), String> {
    let (tile, _) = {
        let st = state.0.lock().unwrap();
        let tile = st.tiles.iter().find(|t| t.key == key).cloned();
        (tile, ())
    };
    let Some(tile) = tile else { return Ok(()) };

    let e = |e: tauri::Error| e.to_string();
    let menu = Menu::new(&app).map_err(e)?;
    let mut any = false;

    if tile.running {
        let label = if tile.count > 1 {
            i18n::t("Fechar todas as janelas", "Close all windows")
        } else {
            i18n::t("Fechar janela", "Close window")
        };
        let item = MenuItem::with_id(&app, format!("close|{key}"), label, true, None::<&str>)
            .map_err(e)?;
        menu.append(&item).map_err(e)?;
        any = true;
    }
    if tile.exe.is_some() {
        let (id, label) = if tile.pinned {
            ("unpin", i18n::t("Desafixar do dock", "Unpin from dock"))
        } else {
            ("pin", i18n::t("Fixar no dock", "Pin to dock"))
        };
        let item = MenuItem::with_id(&app, format!("{id}|{key}"), label, true, None::<&str>)
            .map_err(e)?;
        menu.append(&item).map_err(e)?;
        any = true;
    }
    if any {
        // O menu nativo precisa do foco; guardamos quem tinha antes para devolver.
        let before = sys::foreground_hwnd();
        menu.popup(window).map_err(e)?;
        if before != 0 && sys::window_pid(before) != std::process::id() {
            sys::activate(before);
        }
    }
    Ok(())
}

/// Clique direito no fundo do dock: opcoes gerais. Fica aqui (e nao so na bandeja)
/// porque, com a barra do Windows escondida, a bandeja some junto.
#[tauri::command]
fn dock_menu(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    // Menu proprio (janela "menu", ui/menu.html): o nativo nao deixa ter icones e o
    // "Fechar" em vermelho. Abre com o canto de baixo no cursor, por cima da barra.
    let Some(menu) = app.get_webview_window("menu") else {
        return Ok(());
    };
    let e = |e: tauri::Error| e.to_string();
    hide_preview_now(&app);
    let (cx, cy) = sys::cursor_pos();
    let size = menu.outer_size().map_err(e)?;
    let (w, h) = (size.width as i32, size.height as i32);
    let mut x = cx;
    let mon = window.current_monitor().ok().flatten();
    if let Some(mon) = mon {
        let right = mon.position().x + mon.size().width as i32;
        x = x.min(right - w - 4).max(mon.position().x + 4);
    }
    // Barra embaixo: o menu abre para cima do cursor; barra em cima: para baixo.
    let top = app.state::<Shared>().0.lock().unwrap().config.position == "top";
    let y = if top { cy + 6 } else { cy - h - 6 };
    menu.set_position(PhysicalPosition::new(x, y)).map_err(e)?;
    webview_memory(&menu, false);
    menu.show().map_err(e)?;
    let _ = menu.set_focus();
    if let Ok(hwnd) = menu.hwnd() {
        sys::activate(hwnd.0 as isize);
    }
    let _ = menu.emit("menu-open", ());
    Ok(())
}

/// O menu mede o proprio conteudo e pede o tamanho (ao carregar e ao abrir o submenu
/// "Desligar ou sair"). Com a barra embaixo, cresce para cima: a borda de baixo fica no lugar.
#[tauri::command]
fn menu_fit(app: AppHandle, width: f64, height: f64) -> Result<(), String> {
    let Some(menu) = app.get_webview_window("menu") else {
        return Ok(());
    };
    let e = |e: tauri::Error| e.to_string();
    let old = menu.outer_size().map_err(e)?;
    let pos = menu.outer_position().map_err(e)?;
    menu.set_size(tauri::LogicalSize::new(width, height)).map_err(e)?;
    let new = menu.outer_size().map_err(e)?;
    // O menu carrega cedo: o estado pode ainda nao existir (e o menu estara escondido).
    let top = app
        .try_state::<Shared>()
        .is_some_and(|st| st.0.lock().unwrap().config.position == "top");
    if !top && menu.is_visible().unwrap_or(false) {
        let y = pos.y + old.height as i32 - new.height as i32;
        menu.set_position(PhysicalPosition::new(pos.x, y)).map_err(e)?;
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

/// Abre a janela de configuracoes, na aba `section` ("geral" ou "widgets").
fn show_settings(app: &AppHandle, section: Option<String>) {
    let Some(w) = app.get_webview_window("settings") else {
        // Criar janela na thread principal trava no Windows: cria em outra. A aba vai pela
        // SETTINGS_SECTION (a pagina pergunta ao carregar).
        *SETTINGS_SECTION.lock().unwrap() = Some(section.unwrap_or_else(|| "geral".into()));
        let app = app.clone();
        std::thread::spawn(move || {
            if app.get_webview_window("settings").is_some() {
                return;
            }
            let built = tauri::WebviewWindowBuilder::new(&app, "settings", tauri::WebviewUrl::App("settings.html".into()))
                .title(i18n::t("Configurações do taskdock", "taskdock Settings"))
                .inner_size(780.0, 720.0)
                .min_inner_size(640.0, 400.0)
                .resizable(true)
                .maximizable(false)
                .center()
                .background_color(tauri::window::Color(28, 28, 30, 255))
                .visible(true)
                .focused(true)
                .build();
            if let Ok(w) = built {
                if let Ok(hwnd) = w.hwnd() {
                    sys::activate(hwnd.0 as isize);
                }
            }
        });
        return;
    };
    {
        let _ = w.center();
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        if let Ok(hwnd) = w.hwnd() {
            sys::activate(hwnd.0 as isize);
        }
        let _ = w.emit("settings-section", section.unwrap_or_else(|| "geral".into()));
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
    } else if old.position != new.position || display_changed || old.auto_hide != new.auto_hide {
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

/// A barra mudou de altura (tamanho, padding, distancia da borda).
#[tauri::command]
fn set_bar_height(app: AppHandle, height: f64) {
    let h = height.clamp(20.0, 300.0);
    let changed = {
        let mut cur = BAR_HEIGHT.lock().unwrap();
        let changed = (*cur - h).abs() > 0.5;
        *cur = h;
        changed
    };
    if changed {
        place_dock(&app);
    }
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
        let sources: Vec<(isize, String)> = st
            .windows
            .get(&key)
            .map(|v| {
                v.iter()
                    .map(|h| (*h, st.titles.get(h).cloned().unwrap_or_default()))
                    .collect()
            })
            .unwrap_or_default();
        (st.config.window_previews, st.config.position == "top", sources)
    };
    if !enabled || sources.is_empty() || HIDE_MASK.load(Ordering::SeqCst) != 0 {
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

/// Sonda audio, midia, brilho e radios e avisa o frontend quando algo muda.
fn extras_loop(app: AppHandle) {
    extras::init_mta();
    extras::request_radio_access();
    let mut media_mgr = extras::media_manager();
    let mut brightness = extras::brightness();
    let mut tick: u32 = 0;
    loop {
        if media_mgr.is_none() && tick % 10 == 0 {
            media_mgr = extras::media_manager();
        }
        // DDC/CI e lento: le o brilho de vez em quando.
        if tick % 10 == 9 {
            brightness = extras::brightness();
        }
        let now = Extras {
            audio: extras::audio(),
            media: media_mgr.as_ref().and_then(extras::media),
            brightness,
            radios: extras::radios(),
            devices: devices::devices(),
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
    // CPU de cada programa desde a leitura anterior; os 3 que mais usam.
    let mut by_cpu: Vec<(String, f32)> = match prev.as_ref() {
        Some((t0, old)) => {
            let elapsed = now.duration_since(*t0).as_secs_f64() * 1e7 * cpus;
            list.iter()
                .filter_map(|(e, _, t)| {
                    let used = t.checked_sub(*old.get(&e.to_lowercase())?)? as f64;
                    (elapsed > 0.0).then(|| (e.clone(), (used / elapsed * 100.0).clamp(0.0, 100.0) as f32))
                })
                .collect()
        }
        None => Vec::new(),
    };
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
#[tauri::command]
fn toggle_tray(app: AppHandle, window: WebviewWindow, x: f64) {
    static WATCHING: AtomicBool = AtomicBool::new(false);
    let scale = window.scale_factor().unwrap_or(1.0);
    let left = window.outer_position().map(|p| p.x).unwrap_or(0);
    let center = left + (x * scale).round() as i32;
    let dock = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    std::thread::spawn(move || {
        let open = extras::toggle_tray_flyout(center, dock);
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

// ---------------------------------------------------------------------------
// Painel proprio de Wi-Fi / Bluetooth (janela "radio", ui/radio.html)
// ---------------------------------------------------------------------------

/// Onde o painel esta ancorado: centro (x), borda da area de trabalho (y) e se a barra
/// esta em cima; e qual painel esta aberto.
struct RadioPanel {
    kind: String,
    center: i32,
    edge: i32,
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
    top: false,
    closed_at: None,
    opened_at: None,
});

/// Largura (px CSS) de cada painel: estreito para os sliders verticais de volume/microfone.
fn panel_width(kind: &str) -> f64 {
    match kind {
        "volume" | "mic" => 60.0,
        "media" => 264.0,
        _ => 300.0,
    }
}
const RADIO_GAP: i32 = 8;

/// Poe o painel centralizado no botao, colado na area de trabalho (sem sair da tela).
fn place_radio(panel: &WebviewWindow) {
    let (center, edge, top) = {
        let r = RADIO.lock().unwrap();
        (r.center, r.edge, r.top)
    };
    let Ok(size) = panel.outer_size() else { return };
    let (w, h) = (size.width as i32, size.height as i32);
    let mut x = center - w / 2;
    if let Some(mon) = panel.current_monitor().ok().flatten() {
        let left = mon.position().x;
        x = x.min(left + mon.size().width as i32 - w - RADIO_GAP).max(left + RADIO_GAP);
    }
    let y = if top { edge + RADIO_GAP } else { edge - RADIO_GAP - h };
    let _ = panel.set_position(PhysicalPosition::new(x, y));
}

/// Abre (ou fecha, se ja estiver aberto) o painel `kind` ("wifi" ou "bluetooth") em cima do
/// botao, cujo centro e `x` (pixels CSS da barra).
#[tauri::command]
fn radio_panel(app: AppHandle, window: WebviewWindow, kind: String, x: f64) -> Result<(), String> {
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
        let left = window.outer_position().map(|p| p.x).unwrap_or(0);
        r.center = left + (x * scale).round() as i32;
        r.top = app.state::<Shared>().0.lock().unwrap().config.position == "top";
        let dock = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        if let Some((_, t, _, b)) = sys::work_area(dock) {
            r.edge = if r.top { t } else { b };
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
        let width = panel
            .outer_size()
            .ok()
            .zip(panel.scale_factor().ok())
            .map(|(s, k)| s.width as f64 / k)
            .unwrap_or(340.0);
        let _ = panel.set_size(tauri::LogicalSize::new(width, height.ceil()));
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

/// Clique numa notificacao: abre o app dela (pelo AppUserModelID).
#[tauri::command]
fn notif_open(aumid: String, app: Option<String>, title: Option<String>) {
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

/// Vidro fosco: efeito acrilico do proprio Windows atras da barra (o que esta atras fica
/// borrado). A cor por cima e o fundo translucido da barra, no CSS.
#[tauri::command]
fn set_bar_effect(window: WebviewWindow, frosted: bool) -> Result<(), String> {
    use tauri::window::{Effect, EffectsBuilder};
    let effects = frosted.then(|| EffectsBuilder::new().effect(Effect::Acrylic).build());
    window.set_effects(effects).map_err(|e| e.to_string())?;
    // Painel dos cards: com o vidro a janela fica com cantos arredondados (como o painel).
    if window.label() == "radio" {
        if let Ok(h) = window.hwnd() {
            sys::set_round_corners(h.0 as isize, frosted);
        }
    }
    Ok(())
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
    if HIDE_MASK.load(Ordering::SeqCst) == 0 && !window.is_visible().unwrap_or(false) {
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
            // A barra sabe onde fica cada widget: ela abre o card em cima dele.
            if let Some(w) = app.get_webview_window("dock") {
                let _ = w.emit("hotkey-card", kind);
            }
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
        let _ = w.set_title(i18n::t("Configurações do taskdock", "taskdock Settings"));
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
            get_tiles, get_icon, tile_click, tile_menu, dock_menu, dock_ready, start_pressed,
            start_click, get_extras, audio_toggle, set_volume, media_control, media_open, set_brightness,
            radio_toggle, set_mic_volume, media_volume, set_media_volume, media_seek, mixer, set_output, set_app_volume, radio_panel_switch, notif_list, notif_dismiss, notif_clear, notif_open, dnd_get, dnd_set, take_settings_section, shell_action, get_location, hide_menu, menu_fit, open_settings, app_quit,
            get_settings, set_setting, set_bar_height, set_tile_order, get_monitors, get_monitor_focus, toggle_tray, get_windows_accent, set_bar_effect,
            radio_panel, radio_panel_height, hide_radio_panel, wifi_list, wifi_connect, wifi_disconnect, bt_list,
            show_preview, hide_preview, preview_hover, preview_activate, preview_close,
            get_update, check_update, install_update
        ])
        .setup(|app| {
            let config_dir = config::config_dir();
            let config = config::load(&config_dir);
            let replace = config.replace_taskbar;
            i18n::set_language(&config.language);
            if let Some(w) = app.get_webview_window("settings") {
                let _ = w.set_title(i18n::t("Configurações do taskdock", "taskdock Settings"));
            }
            taskbar::set_hide_native(config.taskbar_mode == "hidden");
            hotkeys::set_enabled(config.win_hotkeys);
            hotkeys::set_cards(config.card_hotkeys);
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
            let mut tray = TrayIconBuilder::new().tooltip("taskdock").menu(&tray_menu);
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            app.manage(TrayCheck(replace_item));
            app.manage(TrayItems { toggle, settings, quit });

            // Fim de sessao (logoff/desligar): devolve a barra antes de o Windows nos encerrar.
            if let Some(Ok(hwnd)) = app.get_webview_window("dock").map(|w| w.hwnd()) {
                taskbar::watch_session_end(hwnd.0 as isize);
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
            // (100 ms, para a borda da tela responder rapido).
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut tick: u32 = 0;
                loop {
                    let (fs_on, auto_on) = {
                        let st = handle.state::<Shared>();
                        let c = &st.0.lock().unwrap().config;
                        (c.hide_in_fullscreen, c.auto_hide)
                    };
                    if SHOWN.load(Ordering::SeqCst) {
                        auto_hide_tick(&handle, auto_on);
                    }
                    if tick % 3 == 0 {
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
                        keep_in_place(&handle);
                    }
                    if tick % 30 == 0 {
                        sync_dock_windows(&handle);
                    }
                    tick = tick.wrapping_add(1);
                    std::thread::sleep(Duration::from_millis(100));
                }
            });

            // Laco dos widgets de sistema (audio, midia, brilho, radios).
            let handle = app.handle().clone();
            devices::start();
            std::thread::spawn(move || extras_loop(handle));

            // Procura atualizacoes no GitHub (logo depois de abrir e a cada poucas horas).
            update::cleanup_old();
            update::spawn_checker(app.handle().clone());

            // Laco das estatisticas (CPU, RAM, bateria, memoria por app).
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut cpu = sys::CpuSampler::default();
                cpu.sample();
                let mut tick: u32 = 0;
                let mut focus_usage = HashMap::new();
                loop {
                    std::thread::sleep(Duration::from_millis(1500));
                    let mut cpu_procs = None;
                    let mut notif_count = None;
                    let mut dnd = None;
                    let procs = if tick % 2 == 0 {
                        let (top, top_cpu, usage) = memory_widgets(&handle);
                        focus_usage = usage;
                        cpu_procs = Some(top_cpu);
                        notif_count = extras::in_mta(notif::count).flatten();
                        dnd = dnd::get();
                        Some(top)
                    } else {
                        None
                    };
                    tick = tick.wrapping_add(1);
                    let stats = Stats {
                        cpu: cpu.sample(),
                        mem: sys::memory_load(),
                        battery: sys::battery().map(|(percent, charging)| Battery {
                            percent,
                            charging,
                        }),
                        procs,
                        cpu_procs,
                        notif_count,
                        dnd,
                        focus_usage: focus_usage.clone(),
                        total_mem: sys::total_memory(),
                    };
                    let _ = handle.emit("stats", stats);
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("erro ao iniciar o taskdock")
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

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod config;
mod extras;
mod sys;
mod taskbar;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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

/// Altura da barra (px logicos). A janela ocupa a largura toda do monitor e, substituindo
/// a barra do Windows, reserva exatamente essa faixa (tooltips sao nativos e podem sair
/// da janela, entao nao precisa de folga em cima).
const BAR_HEIGHT: f64 = 56.0;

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

#[derive(Serialize, Clone)]
struct Stats {
    cpu: f32,
    mem: u32,
    battery: Option<Battery>,
    /// Os 3 programas que mais usam memoria (so vem a cada ~3 s).
    procs: Option<Vec<ProcMem>>,
    /// Memoria do app em foco, em bytes.
    focus_bytes: Option<u64>,
    total_mem: u64,
}

/// Estado dos widgets de sistema (audio, midia, brilho, radios).
#[derive(Serialize, Clone, PartialEq, Default)]
struct Extras {
    audio: extras::Audio,
    media: Option<extras::Media>,
    brightness: Option<u8>,
    radios: extras::Radios,
}

static EXTRAS: Mutex<Option<Extras>> = Mutex::new(None);

#[derive(Default)]
struct Inner {
    tiles: Vec<Tile>,
    /// tile key -> janelas (mais ao topo primeiro)
    windows: HashMap<String, Vec<isize>>,
    /// Ordem estavel dos apps em execucao que nao estao fixados.
    order: Vec<String>,
    /// exe (minusculo) -> nome amigavel
    names: HashMap<String, String>,
    /// exe (minusculo) -> data URL do icone
    icons: HashMap<String, Option<String>>, // so sucessos
    /// Ultima janela de app que teve foco (o dock nao ativa a si mesmo).
    last_active: Option<isize>,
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

fn tile_key(w: &sys::OpenWindow) -> String {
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
    let name = sys::file_description(exe).unwrap_or_else(|| {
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
        Some(g) if g.len() > 1 => format!("{name} · {} janelas", g.len()),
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

/// Recalcula os itens do dock e avisa o frontend se algo mudou.
fn refresh(app: &AppHandle) {
    let shared = app.state::<Shared>();
    let wins = sys::list_windows(); // fora do lock: faz varias chamadas ao Windows
    let fg = sys::foreground_hwnd();

    let changed = {
        let mut st = shared.0.lock().unwrap();

        let mut groups: HashMap<String, Vec<&sys::OpenWindow>> = HashMap::new();
        let mut seen: Vec<String> = Vec::new();
        for w in &wins {
            let k = tile_key(w);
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

        let pinned = st.config.pinned.clone();
        for exe in &pinned {
            let key = exe.to_lowercase();
            let name = friendly_name(&mut st, exe);
            let tile = make_tile(
                key.clone(),
                name,
                Some(exe.clone()),
                Some(exe.clone()),
                true,
                groups.get(&key),
                active,
            );
            tiles.push(tile);
        }

        let order = st.order.clone();
        for key in &order {
            let group = &groups[key];
            let first = group[0];
            let (name, exe, icon) = match &first.exe {
                Some(e) if !is_frame_host(e) => {
                    (friendly_name(&mut st, e), Some(e.clone()), Some(e.clone()))
                }
                Some(e) => (first.title.clone(), None, Some(e.clone())),
                None => (first.title.clone(), None, None),
            };
            tiles.push(make_tile(
                key.clone(),
                name,
                exe,
                icon,
                false,
                Some(group),
                active,
            ));
        }

        st.windows = groups
            .iter()
            .map(|(k, v)| (k.clone(), v.iter().map(|w| w.hwnd).collect()))
            .collect();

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
}

// ---------------------------------------------------------------------------
// Posicao da janela
// ---------------------------------------------------------------------------

/// Onde a barra deve ficar: posicao e tamanho (px fisicos) e, se estiver substituindo a
/// barra do Windows, o retangulo do monitor e a altura da faixa a reservar.
struct Layout {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    /// (retangulo do monitor, altura da faixa) - so quando substitui a barra.
    strip: Option<(RECT, i32)>,
}

/// Calcula o `Layout`: largura toda do monitor principal, colada na base.
///
/// Com a barra do Windows visivel, fica logo acima dela (base da area de trabalho).
/// Substituindo a barra, usa o monitor inteiro: a area de trabalho ja desconta a nossa
/// propria faixa, entao nao serve de referencia.
fn layout(window: &WebviewWindow) -> tauri::Result<Option<Layout>> {
    let Some(mon) = window.primary_monitor()? else {
        return Ok(None);
    };
    let scale = mon.scale_factor();
    let replace = REPLACE.load(Ordering::SeqCst);
    let (ax, ay, aw, ah) = if replace {
        (mon.position().x, mon.position().y, mon.size().width, mon.size().height)
    } else {
        let a = mon.work_area();
        (a.position.x, a.position.y, a.size.width, a.size.height)
    };
    let h = (BAR_HEIGHT * scale).round() as i32;
    Ok(Some(Layout {
        x: ax,
        y: ay + ah as i32 - h,
        w: aw,
        h: h as u32,
        strip: replace.then(|| {
            (
                RECT {
                    left: ax,
                    top: ay,
                    right: ax + aw as i32,
                    bottom: ay + ah as i32,
                },
                h,
            )
        }),
    }))
}

/// Dimensiona a janela e a posiciona na base da tela.
fn place(window: &WebviewWindow) -> tauri::Result<()> {
    let Some(l) = layout(window)? else {
        return Ok(());
    };
    // 1) reserva a faixa primeiro: ao mudar a area de trabalho, o Windows pode empurrar
    //    a janela; 2) so depois fixa tamanho e posicao finais.
    if let (Some((area, strip)), Ok(hwnd)) = (l.strip, window.hwnd()) {
        taskbar::reserve(hwnd.0 as isize, area, strip);
    }
    window.set_size(PhysicalSize::new(l.w, l.h))?;
    window.set_position(PhysicalPosition::new(l.x, l.y))
}

/// Rede de seguranca: se algo (o Windows, troca de resolucao...) tirou a barra do lugar,
/// coloca de volta. Chamado no laco de 300 ms.
fn keep_in_place(app: &AppHandle) {
    let Some(w) = app.get_webview_window("dock") else {
        return;
    };
    if !w.is_visible().unwrap_or(false) {
        return;
    }
    if let (Ok(Some(l)), Ok(pos), Ok(size)) = (layout(&w), w.outer_position(), w.outer_size()) {
        if pos.x != l.x || pos.y != l.y || size.width != l.w || size.height != l.h {
            let _ = place(&w);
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
    let window = app.get_webview_window("dock");

    if on {
        taskbar::engage(&dir);
        taskbar::spawn_watchdog();
        REPLACE.store(true, Ordering::SeqCst);
    } else {
        REPLACE.store(false, Ordering::SeqCst);
        if let Some(Ok(hwnd)) = window.as_ref().map(|w| w.hwnd()) {
            taskbar::unreserve(hwnd.0 as isize);
        }
        taskbar::release(&dir, None);
    }

    // Reposiciona (e, se for o caso, reserva a faixa).
    if let Some(w) = window {
        let _ = place(&w);
    }

    // Mantem o check da bandeja em sincronia quando a troca vem do menu do dock.
    if let Some(t) = app.try_state::<TrayCheck>() {
        let _ = t.0.set_checked(on);
    }
}

/// A barra foi escondida automaticamente por causa de um app em tela cheia?
static FULLSCREEN_HIDDEN: AtomicBool = AtomicBool::new(false);
/// Muda a cada esconder/mostrar: o "esconder depois da animacao" so vale se nada mudou.
static FULLSCREEN_GEN: AtomicU64 = AtomicU64::new(0);
/// Duracao da animacao de descer (igual a transicao do CSS, com uma folga).
const SLIDE_MS: u64 = 300;

/// Esconde a barra enquanto o app em foco estiver em tela cheia e a mostra de volta
/// quando ele sair (ou perder o foco). Chamado no laco de 300 ms.
fn auto_hide_fullscreen(app: &AppHandle) {
    let Some(fs) = sys::fullscreen_on_primary() else {
        return;
    };
    let Some(w) = app.get_webview_window("dock") else {
        return;
    };
    if fs {
        if !FULLSCREEN_HIDDEN.load(Ordering::SeqCst) && w.is_visible().unwrap_or(false) {
            FULLSCREEN_HIDDEN.store(true, Ordering::SeqCst);
            let gen = FULLSCREEN_GEN.fetch_add(1, Ordering::SeqCst) + 1;
            // O frontend desliza a barra para baixo; a janela some quando a animacao acaba.
            let _ = app.emit("fullscreen", true);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(SLIDE_MS));
                if FULLSCREEN_GEN.load(Ordering::SeqCst) == gen
                    && FULLSCREEN_HIDDEN.load(Ordering::SeqCst)
                {
                    let _ = w.hide();
                }
            });
        }
    } else if FULLSCREEN_HIDDEN.swap(false, Ordering::SeqCst) {
        FULLSCREEN_GEN.fetch_add(1, Ordering::SeqCst);
        // Mostra a janela com a barra ainda la embaixo e entao ela sobe.
        let _ = place(&w);
        let _ = w.show();
        let _ = app.emit("fullscreen", false);
    }
}

fn toggle_dock(app: &AppHandle) {
    // Mostrar/ocultar manual vence o automatico.
    if FULLSCREEN_HIDDEN.swap(false, Ordering::SeqCst) {
        FULLSCREEN_GEN.fetch_add(1, Ordering::SeqCst);
        let _ = app.emit("fullscreen", false);
    }
    if let Some(w) = app.get_webview_window("dock") {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
        } else {
            let _ = w.show();
        }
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
fn tile_click(state: State<Shared>, key: String) {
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
            "Fechar todas as janelas"
        } else {
            "Fechar janela"
        };
        let item = MenuItem::with_id(&app, format!("close|{key}"), label, true, None::<&str>)
            .map_err(e)?;
        menu.append(&item).map_err(e)?;
        any = true;
    }
    if tile.exe.is_some() {
        let (id, label) = if tile.pinned {
            ("unpin", "Desafixar do dock")
        } else {
            ("pin", "Fixar no dock")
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
fn dock_menu(app: AppHandle, window: Window) -> Result<(), String> {
    let e = |e: tauri::Error| e.to_string();
    let replace = CheckMenuItem::with_id(
        &app,
        "replace|",
        "Substituir a barra de tarefas do Windows",
        true,
        REPLACE.load(Ordering::SeqCst),
        None::<&str>,
    )
    .map_err(e)?;
    let quit = MenuItem::with_id(&app, "quit|", "Sair do taskdock", true, None::<&str>).map_err(e)?;
    let menu = Menu::with_items(&app, &[&replace, &quit]).map_err(e)?;

    let before = sys::foreground_hwnd();
    menu.popup(window).map_err(e)?;
    if before != 0 && sys::window_pid(before) != std::process::id() {
        sys::activate(before);
    }
    Ok(())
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

/// `toggle`, `next` ou `prev` na midia que esta tocando.
#[tauri::command]
async fn media_control(action: String) -> Result<(), String> {
    mta(move || extras::media_action(&action)).await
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

/// Os 3 programas que mais usam memoria e quanto usa o app em foco.
fn memory_widgets(app: &AppHandle) -> (Vec<ProcMem>, Option<u64>) {
    let list = extras::memory_by_exe();
    let shared = app.state::<Shared>();
    let mut st = shared.0.lock().unwrap();
    let focus_key = st.tiles.iter().find(|t| t.active).map(|t| t.key.clone());
    let focus = focus_key.and_then(|k| {
        list.iter()
            .find(|(exe, _)| exe.to_lowercase() == k)
            .map(|(_, b)| *b)
    });
    let top = list
        .into_iter()
        .take(3)
        .map(|(exe, bytes)| ProcMem {
            name: friendly_name(&mut st, &exe),
            exe,
            bytes,
        })
        .collect();
    (top, focus)
}

static SHOWN: AtomicBool = AtomicBool::new(false);

/// O frontend avisa que desenhou: posiciona e mostra a barra.
#[tauri::command]
fn dock_ready(window: WebviewWindow) -> Result<(), String> {
    place(&window).map_err(|e| e.to_string())?;
    // Mostra so na primeira vez (evita piscar com tamanho errado).
    if !SHOWN.swap(true, Ordering::SeqCst) {
        window.show().map_err(|e| e.to_string())?;
    }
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
            {
                let mut st = shared.0.lock().unwrap();
                st.config.replace_taskbar = !st.config.replace_taskbar;
                config::save(&st.config_dir, &st.config);
            }
            apply_taskbar_mode(app);
        }
        "quit" => app.exit(0),
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Inicializacao
// ---------------------------------------------------------------------------

/// Check "Substituir a barra..." da bandeja: guardado para refletir mudancas feitas pelo menu do dock.
struct TrayCheck(CheckMenuItem<tauri::Wry>);

fn main() {
    // Modos sem interface: recuperacao manual e vigia. Rodam antes de iniciar o Tauri.
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("--restore-taskbar") => {
            taskbar::release(&config::config_dir(), None);
            return;
        }
        Some("--watchdog") => {
            if let Some(pid) = args.get(2).and_then(|s| s.parse().ok()) {
                taskbar::run_watchdog(pid, &config::config_dir());
            }
            return;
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
            if let Some(w) = app.get_webview_window("dock") {
                let _ = w.show();
            }
        }))
        .on_menu_event(|app, event| handle_menu(app, event.id().as_ref()))
        .invoke_handler(tauri::generate_handler![
            get_tiles, get_icon, tile_click, tile_menu, dock_menu, dock_ready, start_pressed,
            start_click, get_extras, audio_toggle, set_volume, media_control, set_brightness,
            radio_toggle, shell_action, get_location
        ])
        .setup(|app| {
            let config_dir = config::config_dir();
            let config = config::load(&config_dir);
            let replace = config.replace_taskbar;
            app.manage(Shared(Mutex::new(Inner {
                config_dir,
                config,
                ..Default::default()
            })));

            // Icone na bandeja (so aparece com a barra do Windows visivel; com ela escondida
            // use o clique direito no fundo do dock).
            let toggle = MenuItem::with_id(app, "toggle|", "Mostrar/ocultar dock", true, None::<&str>)?;
            let replace_item = CheckMenuItem::with_id(
                app,
                "replace|",
                "Substituir a barra de tarefas do Windows",
                true,
                replace,
                None::<&str>,
            )?;
            let quit = MenuItem::with_id(app, "quit|", "Sair", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&toggle, &replace_item, &quit])?;
            let mut tray = TrayIconBuilder::new().tooltip("taskdock").menu(&tray_menu);
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            app.manage(TrayCheck(replace_item));

            // Fim de sessao (logoff/desligar): devolve a barra antes de o Windows nos encerrar.
            if let Some(Ok(hwnd)) = app.get_webview_window("dock").map(|w| w.hwnd()) {
                taskbar::watch_session_end(hwnd.0 as isize);
            }

            // Esconde a barra nativa (se configurado) e posiciona o dock.
            apply_taskbar_mode(app.handle());

            // Laco que acompanha as janelas abertas.
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                refresh(&handle);
                if SHOWN.load(Ordering::SeqCst) {
                    auto_hide_fullscreen(&handle);
                }
                if sys::start_menu_open() {
                    *START_SEEN.lock().unwrap() = Some(Instant::now());
                }
                if REPLACE.load(Ordering::SeqCst) {
                    taskbar::enforce();
                    keep_in_place(&handle);
                }
                std::thread::sleep(Duration::from_millis(300));
            });

            // Laco dos widgets de sistema (audio, midia, brilho, radios).
            let handle = app.handle().clone();
            std::thread::spawn(move || extras_loop(handle));

            // Laco das estatisticas (CPU, RAM, bateria, memoria por app).
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut cpu = sys::CpuSampler::default();
                cpu.sample();
                let mut tick: u32 = 0;
                let mut focus_bytes = None;
                loop {
                    std::thread::sleep(Duration::from_millis(1500));
                    let procs = if tick % 2 == 0 {
                        let (top, focus) = memory_widgets(&handle);
                        focus_bytes = focus;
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
                        focus_bytes,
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
                if let Some(Ok(hwnd)) = app.get_webview_window("dock").map(|w| w.hwnd()) {
                    taskbar::unreserve(hwnd.0 as isize);
                }
                taskbar::release_if_engaged(&config::config_dir());
            }
        });
}

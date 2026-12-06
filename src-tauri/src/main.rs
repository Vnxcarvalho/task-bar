#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod config;
mod sys;
mod taskbar;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::menu::{CheckMenuItem, ContextMenu, Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, RunEvent, State, Window,
    WebviewWindow,
};
use windows::Win32::Foundation::RECT;

/// Altura da janela: a barra em si + folga em cima para tooltip e efeito de zoom.
const DOCK_HEIGHT: f64 = 96.0;
/// Faixa reservada na base da tela quando o dock substitui a barra do Windows:
/// barra (60) + margem de baixo (8) + respiro em cima (8).
const STRIP_LOGICAL: f64 = 76.0;

/// O dock esta substituindo a barra de tarefas do Windows?
static REPLACE: AtomicBool = AtomicBool::new(false);
/// Ultima largura pedida pelo frontend (para reposicionar ao trocar de modo).
static LAST_WIDTH: Mutex<f64> = Mutex::new(420.0);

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

#[derive(Serialize, Clone)]
struct Stats {
    cpu: f32,
    mem: u32,
    battery: Option<Battery>,
}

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

/// Onde o dock deve ficar: posicao da janela (px fisicos) e, se estiver substituindo a
/// barra do Windows, o retangulo do monitor e a altura da faixa a reservar.
struct Layout {
    x: i32,
    y: i32,
    /// (retangulo do monitor, altura da faixa) - so quando substitui a barra.
    strip: Option<(RECT, i32)>,
}

/// Calcula o `Layout` para uma janela com `width` pixels logicos de largura.
///
/// Com a barra do Windows visivel, o dock fica logo acima dela (base da area de trabalho).
/// Substituindo a barra, usa o monitor inteiro: a area de trabalho ja desconta a nossa
/// propria faixa, entao nao serve de referencia.
fn layout(window: &WebviewWindow, width: f64) -> tauri::Result<Option<Layout>> {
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
    let w = (width * scale).round() as i32;
    let h = (DOCK_HEIGHT * scale).round() as i32;
    Ok(Some(Layout {
        x: ax + (aw as i32 - w) / 2,
        y: ay + ah as i32 - h,
        strip: replace.then(|| {
            (
                RECT {
                    left: ax,
                    top: ay,
                    right: ax + aw as i32,
                    bottom: ay + ah as i32,
                },
                (STRIP_LOGICAL * scale).round() as i32,
            )
        }),
    }))
}

/// Ajusta a largura da janela ao conteudo e a posiciona na base da tela.
fn place(window: &WebviewWindow, width: f64) -> tauri::Result<()> {
    window.set_size(LogicalSize::new(width, DOCK_HEIGHT))?;
    let Some(l) = layout(window, width)? else {
        return Ok(());
    };
    // 1) reserva a faixa primeiro: ao mudar a area de trabalho, o Windows pode empurrar
    //    a janela; 2) so depois fixa a posicao final.
    if let (Some((area, strip)), Ok(hwnd)) = (l.strip, window.hwnd()) {
        taskbar::reserve(hwnd.0 as isize, area, strip);
    }
    window.set_position(PhysicalPosition::new(l.x, l.y))
}

/// Rede de seguranca: se algo (o Windows, troca de resolucao...) tirou o dock do lugar,
/// coloca de volta. Chamado no laco de 300 ms.
fn keep_in_place(app: &AppHandle) {
    let Some(w) = app.get_webview_window("dock") else {
        return;
    };
    if !w.is_visible().unwrap_or(false) {
        return;
    }
    let width = *LAST_WIDTH.lock().unwrap();
    if let (Ok(Some(l)), Ok(pos)) = (layout(&w, width), w.outer_position()) {
        if pos.x != l.x || pos.y != l.y {
            let _ = place(&w, width);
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

    // Reposiciona (e, se for o caso, reserva a faixa) com a largura atual.
    if let Some(w) = window {
        let width = *LAST_WIDTH.lock().unwrap();
        let _ = place(&w, width);
    }

    // Mantem o check da bandeja em sincronia quando a troca vem do menu do dock.
    if let Some(t) = app.try_state::<TrayCheck>() {
        let _ = t.0.set_checked(on);
    }
}

fn toggle_dock(app: &AppHandle) {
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

static SHOWN: AtomicBool = AtomicBool::new(false);

/// O frontend informa a largura do conteudo; a janela acompanha.
#[tauri::command]
fn fit_window(window: WebviewWindow, width: f64) -> Result<(), String> {
    let width = width.clamp(80.0, 4000.0);
    *LAST_WIDTH.lock().unwrap() = width;
    place(&window, width).map_err(|e| e.to_string())?;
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
            get_tiles, get_icon, tile_click, tile_menu, dock_menu, fit_window, start_pressed,
            start_click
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
                if sys::start_menu_open() {
                    *START_SEEN.lock().unwrap() = Some(Instant::now());
                }
                if REPLACE.load(Ordering::SeqCst) {
                    taskbar::enforce();
                    keep_in_place(&handle);
                }
                std::thread::sleep(Duration::from_millis(300));
            });

            // Laco das estatisticas (CPU, RAM, bateria).
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut cpu = sys::CpuSampler::default();
                cpu.sample();
                loop {
                    std::thread::sleep(Duration::from_millis(1500));
                    let stats = Stats {
                        cpu: cpu.sample(),
                        mem: sys::memory_load(),
                        battery: sys::battery().map(|(percent, charging)| Battery {
                            percent,
                            charging,
                        }),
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

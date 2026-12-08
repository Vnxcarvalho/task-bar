//! Configuracao persistida em `%APPDATA%\dev.taskdock.app\config.json`.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Pasta de dados do app (a mesma que o Tauri usa para `app_config_dir`).
/// Calculada na mao porque o modo "vigia" e o `--restore-taskbar` rodam sem o Tauri.
pub fn config_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("dev.taskdock.app")
}

fn default_true() -> bool {
    true
}

fn default_size() -> u32 {
    100
}

fn default_spacing() -> u32 {
    4
}

fn default_padding() -> u32 {
    5
}

fn default_radius() -> u32 {
    14
}

fn default_icon_size() -> String {
    "large".into()
}

fn default_indicator() -> String {
    "dot".into()
}

fn default_position() -> String {
    "bottom".into()
}

fn default_taskbar_mode() -> String {
    "hidden".into()
}

fn default_language() -> String {
    "pt".into()
}

/// Todas as opcoes do app. Campos novos sempre com `#[serde(default)]`, para que um
/// config.json antigo continue valendo.
#[derive(Serialize, Deserialize, Clone)]
pub struct Config {
    /// Caminhos dos executaveis fixados no dock, na ordem em que aparecem.
    #[serde(default)]
    pub pinned: Vec<String>,

    // ----- Aparencia -----
    /// Escala da barra, em % (50-150).
    #[serde(default = "default_size")]
    pub size: u32,
    /// Espaco entre os itens, em px.
    #[serde(default = "default_spacing")]
    pub spacing: u32,
    /// Espaco entre os itens e as bordas da barra, em px.
    #[serde(default = "default_padding")]
    pub padding: u32,
    /// Arredondamento dos cantos dos itens, em px.
    #[serde(default = "default_radius")]
    pub radius: u32,
    /// Distancia entre a barra e a borda da tela, em px.
    #[serde(default)]
    pub edge_distance: u32,
    /// Barra na largura toda do monitor (desligado: so do tamanho do conteudo, centralizada).
    #[serde(default = "default_true")]
    pub full_width: bool,
    /// Nome do app ao passar o mouse.
    #[serde(default = "default_true")]
    pub names_on_hover: bool,
    /// Miniaturas das janelas ao passar o mouse num app aberto.
    #[serde(default = "default_true")]
    pub window_previews: bool,
    /// Janelas do mesmo programa num item so.
    #[serde(default = "default_true")]
    pub group_windows: bool,
    /// Mostra o botao Iniciar.
    #[serde(default = "default_true")]
    pub start_button: bool,
    /// Win+1...0 abre o N-esimo app; Win+T alterna entre os apps abertos.
    #[serde(default = "default_true")]
    pub win_hotkeys: bool,
    /// Win+Alt+V/M/N/C/Q abre o card do som, musica, notificacoes, calendario e ajustes.
    #[serde(default = "default_true")]
    pub card_hotkeys: bool,
    /// Link secreto iCal da agenda (Google Agenda...) para o card do relogio.
    #[serde(default)]
    pub calendar_url: Option<String>,
    /// "Cartao" (fundo arredondado) atras de cada app.
    #[serde(default = "default_true")]
    pub app_cards: bool,
    /// Contador de janelas no canto do app.
    #[serde(default = "default_true")]
    pub app_badges: bool,
    /// "small", "medium" ou "large".
    #[serde(default = "default_icon_size")]
    pub icon_size: String,
    /// Indicador de app aberto: "dot", "large" ou "line".
    #[serde(default = "default_indicator")]
    pub indicator: String,
    /// Ampliar os icones perto do cursor.
    #[serde(default)]
    pub magnification: bool,
    /// Esconde a barra quando o mouse sai dela; volta ao encostar na borda da tela.
    #[serde(default)]
    pub auto_hide: bool,
    /// Trava a ordem dos itens (sem arrastar).
    #[serde(default)]
    pub lock_dock: bool,

    // ----- Comportamento -----
    /// Idioma da interface: "pt" ou "en".
    #[serde(default = "default_language")]
    pub language: String,
    /// Esconde a barra enquanto um app esta em tela cheia ("modo jogo").
    #[serde(default = "default_true")]
    pub hide_in_fullscreen: bool,
    /// Relogio em 24 h (desligado: 12 h).
    #[serde(default = "default_true")]
    pub clock_24h: bool,
    /// Abrir junto com o Windows (o valor real vem do registro).
    #[serde(default)]
    pub launch_at_startup: bool,

    // ----- Tela -----
    /// "bottom" ou "top".
    #[serde(default = "default_position")]
    pub position: String,
    /// Esconde a barra de tarefas do Windows e usa o dock no lugar dela.
    #[serde(default = "default_true")]
    pub replace_taskbar: bool,
    /// Com a substituicao ligada: "hidden" (barra nativa some de vez) ou "autohide"
    /// (ela aparece ao encostar o mouse na borda).
    #[serde(default = "default_taskbar_mode")]
    pub taskbar_mode: String,
    /// Monitor da barra: 0 = principal; 1, 2... = monitores da esquerda para a direita.
    #[serde(default)]
    pub display: u32,
    /// Uma barra em cada monitor (a escolha de `display` fica guardada para quando desligar).
    #[serde(default)]
    pub all_displays: bool,

    // ----- Clima -----
    /// Coordenadas para o clima. Sem elas, usa a localizacao do Windows (se liberada).
    #[serde(default)]
    pub latitude: Option<f64>,
    #[serde(default)]
    pub longitude: Option<f64>,
}

impl Default for Config {
    fn default() -> Self {
        // Um objeto vazio passa por todos os `default` dos campos acima.
        serde_json::from_str("{}").expect("config padrao")
    }
}

impl Config {
    /// Corrige valores fora da faixa (config.json editado a mao, por exemplo).
    pub fn sanitize(&mut self) {
        self.size = self.size.clamp(50, 150);
        self.spacing = self.spacing.min(16);
        self.padding = self.padding.min(12);
        self.radius = self.radius.min(24);
        self.edge_distance = self.edge_distance.min(40);
        if !matches!(self.icon_size.as_str(), "small" | "medium" | "large") {
            self.icon_size = default_icon_size();
        }
        if !matches!(self.indicator.as_str(), "dot" | "large" | "line") {
            self.indicator = default_indicator();
        }
        if !matches!(self.position.as_str(), "bottom" | "top") {
            self.position = default_position();
        }
        if !matches!(self.taskbar_mode.as_str(), "hidden" | "autohide") {
            self.taskbar_mode = default_taskbar_mode();
        }
        if !matches!(self.language.as_str(), "pt" | "en") {
            self.language = default_language();
        }
    }
}

pub fn load(dir: &Path) -> Config {
    let mut c: Config = fs::read_to_string(dir.join("config.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    c.sanitize();
    c
}

pub fn save(dir: &Path, cfg: &Config) {
    if fs::create_dir_all(dir).is_err() {
        return;
    }
    if let Ok(json) = serde_json::to_string_pretty(cfg) {
        let _ = fs::write(dir.join("config.json"), json);
    }
}

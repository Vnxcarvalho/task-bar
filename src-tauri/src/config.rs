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

#[derive(Serialize, Deserialize, Clone)]
pub struct Config {
    /// Caminhos dos executaveis fixados no dock, na ordem em que aparecem.
    #[serde(default)]
    pub pinned: Vec<String>,
    /// Esconde a barra de tarefas do Windows e usa o dock no lugar dela.
    #[serde(default = "default_true")]
    pub replace_taskbar: bool,
    /// Coordenadas para o clima. Sem elas, usa a localizacao do Windows (se liberada).
    #[serde(default)]
    pub latitude: Option<f64>,
    #[serde(default)]
    pub longitude: Option<f64>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            pinned: Vec::new(),
            replace_taskbar: true,
            latitude: None,
            longitude: None,
        }
    }
}

pub fn load(dir: &Path) -> Config {
    fs::read_to_string(dir.join("config.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save(dir: &Path, cfg: &Config) {
    if fs::create_dir_all(dir).is_err() {
        return;
    }
    if let Ok(json) = serde_json::to_string_pretty(cfg) {
        let _ = fs::write(dir.join("config.json"), json);
    }
}

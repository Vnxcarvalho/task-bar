//! Atualizacoes automaticas: procura uma versao nova no GitHub (o `latest.json` da ultima
//! release, assinado com a chave do projeto), avisa a barra e a janela de configuracoes e,
//! quando o usuario pede, baixa e instala.

use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

/// Primeira verificacao depois de abrir e o intervalo entre as seguintes.
const FIRST_CHECK: Duration = Duration::from_secs(15);
const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);

/// Atualizacao encontrada (guardada para instalar sem procurar de novo).
static PENDING: Mutex<Option<Update>> = Mutex::new(None);

/// O que o frontend recebe: versao nova, a atual e as notas da release.
#[derive(Serialize, Clone)]
pub struct Info {
    pub version: String,
    pub current: String,
    pub notes: String,
}

fn info(u: &Update) -> Info {
    Info {
        version: u.version.clone(),
        current: u.current_version.clone(),
        notes: u.body.clone().unwrap_or_default(),
    }
}

/// Atualizacao ja encontrada, se houver.
pub fn pending() -> Option<Info> {
    PENDING.lock().unwrap().as_ref().map(info)
}

/// Procura agora. Achando, avisa as janelas com o evento "update-available".
pub async fn check(app: &AppHandle) -> Result<Option<Info>, String> {
    // Antes de o instalador fechar o app: devolve a barra do Windows (como ao sair).
    let handle = app.clone();
    let updater = app
        .updater_builder()
        .on_before_exit(move || crate::exit_cleanup(&handle))
        .build()
        .map_err(|e| e.to_string())?;
    let found = updater.check().await.map_err(|e| e.to_string())?;
    let out = found.as_ref().map(info);
    *PENDING.lock().unwrap() = found;
    if let Some(i) = &out {
        let _ = app.emit("update-available", i.clone());
    }
    Ok(out)
}

/// Verifica sozinho: logo depois de abrir e depois a cada poucas horas.
pub fn spawn_checker(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(FIRST_CHECK);
        loop {
            // Sem internet ou sem release ainda: tenta de novo no proximo ciclo.
            let _ = tauri::async_runtime::block_on(check(&app));
            std::thread::sleep(CHECK_EVERY);
        }
    });
}

/// Progresso do download para o frontend.
#[derive(Serialize, Clone)]
struct Progress {
    downloaded: u64,
    total: Option<u64>,
}

/// Baixa e instala a atualizacao encontrada. O instalador fecha o app, troca os arquivos
/// e abre a versao nova.
pub async fn install(app: &AppHandle) -> Result<(), String> {
    let update = PENDING
        .lock()
        .unwrap()
        .clone()
        .ok_or("nenhuma atualização encontrada")?;
    let mut downloaded = 0u64;
    let handle = app.clone();
    let bytes = update
        .download(
            move |chunk, total| {
                downloaded += chunk as u64;
                let _ = handle.emit("update-progress", Progress { downloaded, total });
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    update.install(bytes).map_err(|e| e.to_string())
}

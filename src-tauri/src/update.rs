//! Atualizacoes automaticas: procura uma versao nova no GitHub (o `latest.json` da ultima
//! release, assinado com a chave do projeto), avisa a barra e a janela de configuracoes e,
//! quando o usuario pede, baixa e instala.
//!
//! Versao instalada: baixa o instalador e deixa o plugin do Tauri rodar.
//! Versao portatil (o .exe solto, sem `uninstall.exe` ao lado): baixa o .exe portatil novo
//! (entrada `windows-x86_64-portable` do `latest.json`, com assinatura propria), troca o
//! arquivo no proprio lugar e reabre.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

/// Primeira verificacao depois de abrir e o intervalo entre as seguintes.
const FIRST_CHECK: Duration = Duration::from_secs(15);
const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);

/// Entrada do `latest.json` com o .exe portatil (o workflow de release a acrescenta).
const PORTABLE_TARGET: &str = "windows-x86_64-portable";

/// Atualizacao encontrada (guardada para instalar sem procurar de novo) e se ela e o
/// .exe portatil (troca no lugar) ou o instalador.
static PENDING: Mutex<Option<(Update, bool)>> = Mutex::new(None);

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
    PENDING.lock().unwrap().as_ref().map(|(u, _)| info(u))
}

/// O .exe em uso e a versao portatil? (O instalador sempre poe o `uninstall.exe` ao lado.)
pub fn is_portable() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| !d.join("uninstall.exe").exists()))
        .unwrap_or(false)
}

/// Procura agora. Achando, avisa as janelas com o evento "update-available".
pub async fn check(app: &AppHandle) -> Result<Option<Info>, String> {
    let found = if is_portable() {
        // Releases antigas nao tem a entrada portatil: ai oferece o instalador, como antes.
        match find(app, Some(PORTABLE_TARGET)).await {
            Ok(u) => u.map(|u| (u, true)),
            Err(_) => find(app, None).await?.map(|u| (u, false)),
        }
    } else {
        find(app, None).await?.map(|u| (u, false))
    };
    let out = found.as_ref().map(|(u, _)| info(u));
    *PENDING.lock().unwrap() = found;
    if let Some(i) = &out {
        let _ = app.emit("update-available", i.clone());
    }
    Ok(out)
}

async fn find(app: &AppHandle, target: Option<&str>) -> Result<Option<Update>, String> {
    // Antes de o instalador fechar o app: devolve a barra do Windows (como ao sair).
    let handle = app.clone();
    let mut builder = app
        .updater_builder()
        .on_before_exit(move || crate::exit_cleanup(&handle));
    if let Some(t) = target {
        builder = builder.target(t);
    }
    let updater = builder.build().map_err(|e| e.to_string())?;
    updater.check().await.map_err(|e| e.to_string())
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

/// Baixa e instala a atualizacao encontrada. Instalador: ele fecha o app, troca os arquivos
/// e abre a versao nova. Portatil: troca o .exe aqui mesmo e reabre.
pub async fn install(app: &AppHandle) -> Result<(), String> {
    let (update, portable) = PENDING
        .lock()
        .unwrap()
        .clone()
        .ok_or(crate::i18n::t("nenhuma atualização encontrada", "no update found"))?;
    let mut downloaded = 0u64;
    let handle = app.clone();
    // O download confere a assinatura com a chave publica do app antes de devolver.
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
    if !portable {
        return update.install(bytes).map_err(|e| e.to_string());
    }

    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    replace_exe(&exe, &bytes)?;
    // A versao nova espera esta fechar (instancia unica) antes de abrir.
    std::process::Command::new(&exe)
        .arg("--after-update")
        .arg(std::process::id().to_string())
        .spawn()
        .map_err(|e| format!("{}: {e}", crate::i18n::t("não consegui abrir a versão nova", "couldn't open the new version")))?;
    app.exit(0); // devolve a barra do Windows (RunEvent::Exit)
    Ok(())
}

fn sibling(exe: &Path, ext: &str) -> PathBuf {
    let mut s = exe.as_os_str().to_owned();
    s.push(ext);
    PathBuf::from(s)
}

/// Troca o .exe em uso pelo novo. O Windows nao deixa sobrescrever um .exe rodando, mas
/// deixa renomear: o atual vira `.old` (apagado na proxima abertura) e o novo assume o nome.
fn replace_exe(exe: &Path, bytes: &[u8]) -> Result<(), String> {
    let new = sibling(exe, ".new");
    let old = sibling(exe, ".old");
    std::fs::write(&new, bytes).map_err(|e| {
        let dir = exe.parent().map(|p| p.display().to_string()).unwrap_or_default();
        if crate::i18n::is_en() {
            format!("no permission to write to {dir} ({e}). Download the new version from GitHub.")
        } else {
            format!("sem permissão para gravar em {dir} ({e}). Baixe a versão nova no GitHub.")
        }
    })?;
    let _ = std::fs::remove_file(&old);
    if let Err(e) = std::fs::rename(exe, &old) {
        let _ = std::fs::remove_file(&new);
        return Err(format!("{}: {e}", crate::i18n::t("não consegui trocar o arquivo", "couldn't replace the file")));
    }
    if let Err(e) = std::fs::rename(&new, exe) {
        let _ = std::fs::rename(&old, exe); // desfaz
        let _ = std::fs::remove_file(&new);
        return Err(format!("{}: {e}", crate::i18n::t("não consegui trocar o arquivo", "couldn't replace the file")));
    }
    Ok(())
}

/// Chamado ao abrir com `--after-update <pid>`: espera a versao anterior fechar (e o
/// vigia dela devolver a barra) antes de seguir.
pub fn wait_previous(pid: u32) {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    unsafe {
        if let Ok(h) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            WaitForSingleObject(h, 20_000);
            let _ = CloseHandle(h);
        }
    }
    // O vigia da versao anterior reage ao fim dela: da tempo de ele terminar.
    std::thread::sleep(Duration::from_millis(1500));
}

/// Apaga o `.old` deixado por uma troca anterior (pode estar preso pelo vigia da versao
/// anterior por alguns segundos, entao tenta mais de uma vez).
pub fn cleanup_old() {
    let Ok(exe) = std::env::current_exe() else { return };
    let old = sibling(&exe, ".old");
    if !old.exists() {
        return;
    }
    std::thread::spawn(move || {
        for _ in 0..10 {
            if std::fs::remove_file(&old).is_ok() || !old.exists() {
                return;
            }
            std::thread::sleep(Duration::from_secs(3));
        }
    });
}

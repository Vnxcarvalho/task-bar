//! Conta Dockia: login com Google no projeto Supabase proprio do Dockia (dockia-tb) e
//! sincronizacao dos perfis de configuracao (CFG) da aba Contas.
//!
//! Separada do Checklist PR (checklist.rs), que e outro projeto Supabase: quem usa o Dockia
//! nao precisa ter acesso ao Checklist, e o banco do Checklist nao recebe usuarios do Dockia.
//! O fluxo de login e o mesmo (OAuth com PKCE, o navegador volta para 127.0.0.1), numa porta
//! propria para os dois logins nao se atrapalharem.
//!
//! Os perfis ficam na tabela `dockia_profiles` (supabase/dockia_profiles.sql): uma linha por
//! pessoa, protegida pela RLS. O refresh token fica no cofre de credenciais do Windows.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use windows::core::HSTRING;

use crate::checklist::{b64url, bigger_photo, iso, now, tokio_sleep, xml_escape, User, HTTP};
use crate::i18n::t;

// ---------------------------------------------------------------------------
// Projeto Supabase do Dockia
// ---------------------------------------------------------------------------

const SUPABASE_URL: &str = "https://knorjlhqrcarutgugznz.supabase.co";
/// Chave publica (publishable): pode ficar no app; quem protege os dados e a RLS do banco.
const ANON_KEY: &str = "sb_publishable_o7E84MtHQvBckIkrtXRBkQ_poefEvH_";
/// Porta do retorno do login. Precisa estar nas Redirect URLs do Supabase do Dockia:
/// http://127.0.0.1:47822/callback
const PORT: u16 = 47822;
const VAULT_RESOURCE: &str = "Dockia - Conta";
const VAULT_USER: &str = "refresh_token";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
const PROFILES_TABLE: &str = "dockia_profiles";

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------

/// O que a tela de Configuracoes mostra.
#[derive(Serialize, Clone, Debug, Default)]
pub struct Status {
    pub connected: bool,
    pub user: Option<User>,
    pub logging_in: bool,
    pub error: Option<String>,
    /// Foto do perfil Google como data URL (a CSP da janela so aceita imagens locais).
    pub photo: Option<String>,
}

struct Session {
    access: String,
    refresh: String,
    /// Quando o access token vence (segundos desde 1970). 0 = renovar ja.
    expires_at: u64,
    user: User,
}

/// Gravado em account.json: quem esta conectado (para mostrar sem rede).
#[derive(Serialize, Deserialize, Default)]
struct Saved {
    user: Option<User>,
}

#[derive(Serialize, Deserialize)]
struct SavedAvatar {
    url: String,
    data: String,
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);
static STATUS: LazyLock<Mutex<Status>> = LazyLock::new(|| Mutex::new(Status::default()));
static APP: Mutex<Option<AppHandle>> = Mutex::new(None);
static DIR: Mutex<Option<PathBuf>> = Mutex::new(None);
/// (endereco da foto no Google, data URL).
static AVATAR: Mutex<Option<(String, String)>> = Mutex::new(None);
/// Cada login novo cancela o anterior que ainda espera o navegador.
static LOGIN_GEN: AtomicU64 = AtomicU64::new(0);

// ---------------------------------------------------------------------------
// API usada pelo main.rs
// ---------------------------------------------------------------------------

pub fn status() -> Status {
    STATUS.lock().unwrap().clone()
}

/// Restaura a sessao guardada (sem rede: o token so e renovado quando precisar).
pub fn start(app: AppHandle, dir: PathBuf) {
    *APP.lock().unwrap() = Some(app);
    *DIR.lock().unwrap() = Some(dir.clone());
    std::thread::spawn(move || {
        crate::extras::init_mta();
        let saved = load_saved(&dir);
        if let Some(refresh) = vault_get() {
            *SESSION.lock().unwrap() = Some(Session {
                access: String::new(),
                refresh,
                expires_at: 0,
                user: saved.user.clone().unwrap_or_default(),
            });
            let photo = load_avatar(&dir);
            update_status(|s| {
                s.connected = true;
                s.user = saved.user.clone();
                s.photo = photo;
            });
        }
    });
}

/// "Entrar com Google": abre o navegador e espera o retorno. Devolve o estado novo.
pub async fn login() -> Result<Status, String> {
    let gen = LOGIN_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    update_status(|s| {
        s.logging_in = true;
        s.error = None;
    });
    let r = login_inner(gen).await;
    if LOGIN_GEN.load(Ordering::SeqCst) == gen {
        update_status(|s| {
            s.logging_in = false;
            if let Err(e) = &r {
                s.error = Some(e.clone());
            }
        });
    }
    r.map(|_| status())
}

/// "Sair": apaga a sessao deste PC (os perfis continuam salvos na conta).
pub fn logout() {
    LOGIN_GEN.fetch_add(1, Ordering::SeqCst);
    let old = SESSION.lock().unwrap().take();
    vault_remove();
    save_state(None);
    clear_avatar();
    if let Some(access) = old.map(|s| s.access).filter(|a| !a.is_empty()) {
        // Encerra a sessao tambem no Supabase (se der; sem rede, ela so expira).
        tauri::async_runtime::spawn(async move {
            let _ = HTTP
                .post(format!("{SUPABASE_URL}/auth/v1/logout"))
                .header("apikey", ANON_KEY)
                .bearer_auth(access)
                .send()
                .await;
        });
    }
    update_status(|s| *s = Status::default());
}

// ---------------------------------------------------------------------------
// Perfis de CFG (tabela dockia_profiles)
// ---------------------------------------------------------------------------

fn profiles_err(status: reqwest::StatusCode) -> String {
    match status.as_u16() {
        404 => t(
            "A sincronização de perfis ainda não está ativada no servidor (tabela dockia_profiles).",
            "Profile sync is not enabled on the server yet (dockia_profiles table).",
        )
        .to_string(),
        413 => "too_large".to_string(),
        n => format!("Dockia: HTTP {n}"),
    }
}

/// Perfis salvos na nuvem desta conta (`None` = ainda nao tem nada salvo).
pub async fn profiles_pull() -> Result<Option<Value>, String> {
    let (access, uid) = token().await?;
    let url = reqwest::Url::parse_with_params(
        &format!("{SUPABASE_URL}/rest/v1/{PROFILES_TABLE}"),
        &[("select", "data"), ("user_id", &format!("eq.{uid}"))],
    )
    .map_err(|e| e.to_string())?;
    let r = HTTP.get(url).header("apikey", ANON_KEY).bearer_auth(&access).send().await.map_err(|_| offline_msg())?;
    if r.status() == reqwest::StatusCode::UNAUTHORIZED {
        expire_token();
        return Err(offline_msg());
    }
    if !r.status().is_success() {
        return Err(profiles_err(r.status()));
    }
    let rows: Vec<Value> = r.json().await.map_err(|e| e.to_string())?;
    Ok(rows.into_iter().next().and_then(|mut v| v.get_mut("data").map(Value::take)))
}

/// Grava (upsert) a lista inteira de perfis desta conta.
pub async fn profiles_push(data: Value) -> Result<(), String> {
    let (access, uid) = token().await?;
    let body = serde_json::json!({ "user_id": uid, "data": data, "updated_at": iso(now()) });
    let r = HTTP
        .post(format!("{SUPABASE_URL}/rest/v1/{PROFILES_TABLE}?on_conflict=user_id"))
        .header("apikey", ANON_KEY)
        .header("Prefer", "resolution=merge-duplicates,return=minimal")
        .bearer_auth(&access)
        .json(&body)
        .send()
        .await
        .map_err(|_| offline_msg())?;
    if r.status() == reqwest::StatusCode::UNAUTHORIZED {
        expire_token();
        return Err(offline_msg());
    }
    if !r.status().is_success() {
        return Err(profiles_err(r.status()));
    }
    Ok(())
}

fn expire_token() {
    if let Some(s) = SESSION.lock().unwrap().as_mut() {
        s.expires_at = 0;
    }
}

// ---------------------------------------------------------------------------
// Login (OAuth do Supabase com PKCE)
// ---------------------------------------------------------------------------

async fn login_inner(gen: u64) -> Result<(), String> {
    use sha2::{Digest, Sha256};

    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw).map_err(|e| e.to_string())?;
    let verifier = b64url(&raw);
    let challenge = b64url(&Sha256::digest(verifier.as_bytes()));
    let redirect = format!("http://127.0.0.1:{PORT}/callback");

    // Um login anterior pode estar soltando a porta.
    let mut listener = None;
    for _ in 0..10 {
        match TcpListener::bind(("127.0.0.1", PORT)) {
            Ok(l) => {
                listener = Some(l);
                break;
            }
            Err(_) => tokio_sleep(Duration::from_millis(300)).await,
        }
    }
    let listener = listener.ok_or_else(|| {
        t("A porta 47822 está ocupada por outro programa.", "Port 47822 is in use by another program.").to_string()
    })?;

    let url = reqwest::Url::parse_with_params(
        &format!("{SUPABASE_URL}/auth/v1/authorize"),
        &[
            ("provider", "google"),
            ("redirect_to", redirect.as_str()),
            ("code_challenge", challenge.as_str()),
            ("code_challenge_method", "s256"),
            ("prompt", "select_account"),
        ],
    )
    .map_err(|e| e.to_string())?;
    crate::extras::open_url(url.as_str());

    let code = tauri::async_runtime::spawn_blocking(move || wait_for_code(listener, gen))
        .await
        .map_err(|e| e.to_string())??;

    let v = auth_post("pkce", serde_json::json!({ "auth_code": code, "code_verifier": verifier }))
        .await
        .map_err(|e| e.trim_start_matches("auth:").to_string())?;
    if LOGIN_GEN.load(Ordering::SeqCst) != gen {
        return Err(t("Login cancelado.", "Sign-in cancelled.").into());
    }
    let session = session_from(&v).ok_or_else(|| t("Resposta inesperada do servidor.", "Unexpected response from the server.").to_string())?;
    vault_set(&session.refresh);
    let user = session.user.clone();
    *SESSION.lock().unwrap() = Some(session);
    save_state(Some(&user));
    clear_avatar(); // outra conta pode ter entrado
    update_status(|s| {
        s.connected = true;
        s.user = Some(user.clone());
        s.error = None;
        s.photo = None;
    });
    refresh_avatar(&user.photo).await;
    Ok(())
}

/// Espera o navegador voltar em /callback com `?code=` (ou `?error=`).
fn wait_for_code(listener: TcpListener, gen: u64) -> Result<String, String> {
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let start = std::time::Instant::now();
    loop {
        if LOGIN_GEN.load(Ordering::SeqCst) != gen {
            return Err(t("Login cancelado.", "Sign-in cancelled.").into());
        }
        if start.elapsed() > LOGIN_TIMEOUT {
            return Err(t(
                "O login não voltou para o Dockia. Tente de novo.",
                "Sign-in did not come back to Dockia. Try again.",
            )
            .into());
        }
        match listener.accept() {
            Ok((stream, _)) => {
                if let Some(r) = handle_callback(stream) {
                    return r;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// `None` = nao era o retorno do login (favicon etc.): continua esperando.
fn handle_callback(mut stream: TcpStream) -> Option<Result<String, String>> {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut buf = [0u8; 8192];
    let n = stream.read(&mut buf).ok()?;
    let req = String::from_utf8_lossy(&buf[..n]);
    let path = req.lines().next()?.split_whitespace().nth(1)?.to_string();
    if !path.starts_with("/callback") {
        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return None;
    }
    let url = reqwest::Url::parse(&format!("http://127.0.0.1{path}")).ok()?;
    let q: HashMap<String, String> = url.query_pairs().into_owned().collect();
    let result = if let Some(code) = q.get("code").filter(|c| !c.is_empty()) {
        Ok(code.clone())
    } else {
        let msg = q
            .get("error_description")
            .or_else(|| q.get("error"))
            .cloned()
            .unwrap_or_else(|| t("O login não foi concluído.", "Sign-in was not completed.").into());
        Err(msg)
    };
    let (head, text) = match &result {
        Ok(_) => (
            t("Pronto! Você entrou na sua conta Dockia.", "Done! You are signed in to your Dockia account."),
            t("Pode fechar esta aba.", "You can close this tab."),
        ),
        Err(_) => (
            t("Não deu para entrar.", "Could not sign in."),
            t("Volte ao Dockia e tente de novo.", "Go back to Dockia and try again."),
        ),
    };
    let detail = result.as_ref().err().map(|e| format!("<p class=e>{}</p>", xml_escape(e))).unwrap_or_default();
    let body = format!(
        "<!doctype html><meta charset=utf-8><title>Dockia</title>\
         <style>body{{font:16px system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#f4f5f7;color:#1f1f1f}}\
         div{{background:#fff;padding:32px 40px;border-radius:14px;box-shadow:0 4px 24px #0002;text-align:center}}h1{{font-size:20px}}.e{{color:#b3261e}}</style>\
         <div><h1>{}</h1><p>{}</p>{}</div>",
        xml_escape(head),
        xml_escape(text),
        detail
    );
    let resp = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
    Some(result)
}

/// POST em /auth/v1/token. Erro "sessao invalida" vem como `Err` comecando com "auth:".
async fn auth_post(grant: &str, body: Value) -> Result<Value, String> {
    let r = HTTP
        .post(format!("{SUPABASE_URL}/auth/v1/token?grant_type={grant}"))
        .header("apikey", ANON_KEY)
        .json(&body)
        .send()
        .await
        .map_err(|_| offline_msg())?;
    let code = r.status();
    let v: Value = r.json().await.map_err(|e| e.to_string())?;
    if code.is_success() {
        Ok(v)
    } else if code.is_client_error() {
        let msg = v
            .get("error_description")
            .or_else(|| v.get("msg"))
            .or_else(|| v.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("sessão inválida");
        Err(format!("auth:{msg}"))
    } else {
        Err(offline_msg())
    }
}

fn offline_msg() -> String {
    t("Sem conexão com a conta Dockia.", "Can't reach your Dockia account.").into()
}

fn session_from(v: &Value) -> Option<Session> {
    let access = v.get("access_token")?.as_str()?.to_string();
    let refresh = v.get("refresh_token")?.as_str()?.to_string();
    let expires_at = v
        .get("expires_at")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| now() + v.get("expires_in").and_then(Value::as_u64).unwrap_or(3600));
    let u = v.get("user")?;
    let meta = u.get("user_metadata").cloned().unwrap_or_default();
    let s = |k: &str| meta.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let email = u.get("email").and_then(Value::as_str).unwrap_or("").to_string();
    let name = [s("full_name"), s("name")]
        .into_iter()
        .find(|n| !n.is_empty())
        .unwrap_or_else(|| email.split('@').next().unwrap_or("").to_string());
    let photo = [s("avatar_url"), s("picture")].into_iter().find(|n| !n.is_empty()).unwrap_or_default();
    Some(Session {
        access,
        refresh,
        expires_at,
        user: User { id: u.get("id")?.as_str()?.to_string(), email, name, photo },
    })
}

/// Access token valido e o id da pessoa (renova pelo refresh token quando precisa).
async fn token() -> Result<(String, String), String> {
    let refresh = {
        let g = SESSION.lock().unwrap();
        let s = g.as_ref().ok_or_else(|| t("Entre na sua conta Dockia.", "Sign in to your Dockia account.").to_string())?;
        if !s.access.is_empty() && s.expires_at > now() + 60 && !s.user.id.is_empty() {
            return Ok((s.access.clone(), s.user.id.clone()));
        }
        s.refresh.clone()
    };
    match auth_post("refresh_token", serde_json::json!({ "refresh_token": refresh })).await {
        Ok(v) => {
            let s = session_from(&v).ok_or_else(|| t("Resposta inesperada do servidor.", "Unexpected response from the server.").to_string())?;
            // O refresh token muda a cada renovacao: guarda o novo.
            vault_set(&s.refresh);
            let out = (s.access.clone(), s.user.id.clone());
            let user = s.user.clone();
            {
                let mut g = SESSION.lock().unwrap();
                if g.is_none() {
                    return Err(t("Login cancelado.", "Sign-in cancelled.").into()); // saiu enquanto renovava
                }
                *g = Some(s);
            }
            save_state(Some(&user));
            update_status(|st| st.user = Some(user.clone()));
            refresh_avatar(&user.photo).await;
            Ok(out)
        }
        Err(e) if e.starts_with("auth:") => {
            // Refresh token revogado ou expirado: precisa entrar de novo.
            logout();
            let msg = t(
                "A sessão da sua conta Dockia terminou. Entre de novo para sincronizar os perfis.",
                "Your Dockia account session ended. Sign in again to sync your profiles.",
            );
            update_status(|s| s.error = Some(msg.into()));
            Err(msg.into())
        }
        Err(e) => Err(e),
    }
}

// ---------------------------------------------------------------------------
// Cofre de credenciais do Windows
// ---------------------------------------------------------------------------

fn vault_get() -> Option<String> {
    use windows::Security::Credentials::PasswordVault;
    let vault = PasswordVault::new().ok()?;
    let cred = vault.Retrieve(&HSTRING::from(VAULT_RESOURCE), &HSTRING::from(VAULT_USER)).ok()?;
    cred.RetrievePassword().ok()?;
    let p = cred.Password().ok()?.to_string_lossy();
    (!p.is_empty()).then_some(p)
}

fn vault_set(refresh: &str) {
    let refresh = refresh.to_string();
    let _ = crate::extras::in_mta(move || -> windows::core::Result<()> {
        use windows::Security::Credentials::{PasswordCredential, PasswordVault};
        let vault = PasswordVault::new()?;
        if let Ok(old) = vault.Retrieve(&HSTRING::from(VAULT_RESOURCE), &HSTRING::from(VAULT_USER)) {
            let _ = vault.Remove(&old);
        }
        let cred = PasswordCredential::CreatePasswordCredential(
            &HSTRING::from(VAULT_RESOURCE),
            &HSTRING::from(VAULT_USER),
            &HSTRING::from(refresh),
        )?;
        vault.Add(&cred)
    });
}

fn vault_remove() {
    let _ = crate::extras::in_mta(|| -> windows::core::Result<()> {
        use windows::Security::Credentials::PasswordVault;
        let vault = PasswordVault::new()?;
        let cred = vault.Retrieve(&HSTRING::from(VAULT_RESOURCE), &HSTRING::from(VAULT_USER))?;
        vault.Remove(&cred)
    });
}

// ---------------------------------------------------------------------------
// account.json, foto e estado da tela
// ---------------------------------------------------------------------------

fn load_saved(dir: &Path) -> Saved {
    std::fs::read_to_string(dir.join("account.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_state(user: Option<&User>) {
    let Some(dir) = DIR.lock().unwrap().clone() else { return };
    if let Ok(json) = serde_json::to_string_pretty(&Saved { user: user.cloned() }) {
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(dir.join("account.json"), json);
    }
}

fn update_status(f: impl FnOnce(&mut Status)) {
    let s = {
        let mut st = STATUS.lock().unwrap();
        f(&mut st);
        st.clone()
    };
    if let Some(app) = APP.lock().unwrap().as_ref() {
        let _ = app.emit("account-status", s);
    }
}

fn avatar_file() -> Option<PathBuf> {
    DIR.lock().unwrap().as_ref().map(|d| d.join("account-avatar.json"))
}

fn load_avatar(dir: &Path) -> Option<String> {
    let s: SavedAvatar = serde_json::from_str(&std::fs::read_to_string(dir.join("account-avatar.json")).ok()?).ok()?;
    *AVATAR.lock().unwrap() = Some((s.url, s.data.clone()));
    Some(s.data)
}

fn clear_avatar() {
    *AVATAR.lock().unwrap() = None;
    if let Some(f) = avatar_file() {
        let _ = std::fs::remove_file(f);
    }
}

/// Baixa a foto (se mudou) e manda para a tela. Sem foto ou sem rede, fica a inicial.
async fn refresh_avatar(url: &str) {
    if url.is_empty() || AVATAR.lock().unwrap().as_ref().is_some_and(|(u, _)| u == url) {
        return;
    }
    let Ok(r) = HTTP.get(bigger_photo(url)).send().await else { return };
    if !r.status().is_success() {
        return;
    }
    let mime = r
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .unwrap_or("image/jpeg")
        .trim()
        .to_string();
    let Ok(bytes) = r.bytes().await else { return };
    if !mime.starts_with("image/") || bytes.is_empty() || bytes.len() > 1_000_000 {
        return;
    }
    let data = format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes));
    *AVATAR.lock().unwrap() = Some((url.to_string(), data.clone()));
    if let Some(f) = avatar_file() {
        if let Ok(json) = serde_json::to_string(&SavedAvatar { url: url.to_string(), data: data.clone() }) {
            let _ = std::fs::write(f, json);
        }
    }
    update_status(|s| s.photo = Some(data));
}

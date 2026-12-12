//! Integracao com o Checklist PR (o site "PR Agenda", em Supabase).
//!
//! O taskdock entra com a mesma conta Google do site (OAuth com PKCE: o navegador volta
//! para um servidorzinho em 127.0.0.1). Fica ligado no tempo real do Supabase (WebSocket):
//! qualquer mudanca na tabela `prs` que a pessoa pode ver dispara uma consulta na hora, e o
//! aviso sai em cerca de 1 s. A consulta a cada 30 s fica de reserva (rede caiu etc.). Quem decide o que
//! cada pessoa ve e o proprio banco (RLS em supabase/schema.sql do Checklist PR): o taskdock
//! so recebe os itens em que a pessoa e autora ou revisora marcada.
//!
//! Avisos (notificacoes do Windows, que tambem aparecem no sino da barra):
//!  - mudancas: item novo para revisar, item que voltou para revisao (revisor) e
//!    aprovado / reprovado / ajustes solicitados (autor);
//!  - lembrete: enquanto houver item em "Aguardando revisao" ha mais que o intervalo
//!    (10 min por padrao), um aviso com som a cada intervalo, ate um revisor agir.
//!
//! O refresh token fica no cofre de credenciais do Windows (PasswordVault), nunca no
//! config.json. No app vai so a chave publica (publishable) do Supabase, como no site.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use windows::core::HSTRING;

use crate::i18n::t;

// ---------------------------------------------------------------------------
// Qual Checklist PR (integracao adicionada pelo usuario)
// ---------------------------------------------------------------------------
//
// O Dockia nao vem ligado a nenhum Checklist PR: o usuario cola o link do da equipe dele em
// Contas > Integracoes e o app le `<link>/dockia.json`, publicado pelo proprio site:
//
//   { "dockia": "checklist-pr", "name": "PR Agenda",
//     "supabaseUrl": "https://xxxx.supabase.co", "anonKey": "sb_publishable_...",
//     "site": "https://agenda.exemplo.com" }
//
// `anonKey` e a chave publica (a mesma que o site usa no navegador); quem protege os dados e
// a RLS do banco. O Supabase desse site precisa aceitar http://127.0.0.1:47821/callback nas
// Redirect URLs. Fica gravado em checklist-integration.json.

const INTEGRATION_FILE: &str = "checklist-integration.json";

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub name: String,
    pub site: String,
    pub supabase_url: String,
    pub anon_key: String,
}

static ENDPOINT: Mutex<Option<Endpoint>> = Mutex::new(None);

fn endpoint() -> Option<Endpoint> {
    ENDPOINT.lock().unwrap().clone()
}
fn sb_url() -> String {
    endpoint().map(|e| e.supabase_url).unwrap_or_default()
}
fn anon_key() -> String {
    endpoint().map(|e| e.anon_key).unwrap_or_default()
}
/// Agenda (onde se aprova). Os avisos de revisao abrem aqui.
pub fn site_url() -> String {
    endpoint().map(|e| e.site).unwrap_or_default()
}
/// Porta do retorno do login. Precisa estar nas Redirect URLs do Supabase:
/// http://127.0.0.1:47821/callback
const PORT: u16 = 47821;

/// AppUserModelID proprio dos avisos: no Windows eles aparecem como "PR Agenda", com a
/// logo do site (registrado em `register_aumid`), e nao como taskdock.
pub const AUMID: &str = "dev.taskdock.app.pragenda";
const AUMID_NAME: &str = "PR Agenda";
const VAULT_RESOURCE: &str = "taskdock - Checklist PR";
const VAULT_USER: &str = "refresh_token";
const TOAST_GROUP: &str = "checklist";
const TOAST_REMINDER: &str = "lembrete";
const POLL_SECS: u64 = 30;
/// De quanto em quanto o laco olha se ha consulta pedida (tempo real, login...).
const TICK: Duration = Duration::from_millis(250);
const REALTIME_TOPIC: &str = "realtime:taskdock-prs";
const HEARTBEAT_SECS: u64 = 25;
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
/// Mudancas mais velhas que isso (PC desligado) nao viram aviso.
const MAX_CHANGE_AGE: u64 = 12 * 3600;
const MAX_CHANGES_PER_POLL: usize = 5;

const COLUMNS: &str = "id,kind,title,repo,url,status,status_by,author_id,author_name,reviewer_ids,approved_by_name,status_at,created_at";

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct User {
    pub id: String,
    pub email: String,
    pub name: String,
    pub photo: String,
}

/// O que a tela de Configuracoes mostra.
#[derive(Serialize, Clone, Debug, Default)]
pub struct Status {
    pub connected: bool,
    pub user: Option<User>,
    pub logging_in: bool,
    pub error: Option<String>,
    /// Itens aguardando a revisao desta pessoa.
    pub pending: usize,
    /// Ultima consulta que deu certo (segundos desde 1970).
    pub last_check: Option<u64>,
    /// Ligado no tempo real do Supabase (aviso na hora).
    pub realtime: bool,
    /// Foto do perfil Google como data URL (a CSP da janela so aceita imagens locais).
    pub photo: Option<String>,
    /// Integracao adicionada (nome e site do Checklist PR). Sem ela, a tela pede o link.
    pub integration: Option<IntegrationInfo>,
}

#[derive(Serialize, Clone, Debug)]
pub struct IntegrationInfo {
    pub name: String,
    pub site: String,
}

impl From<&Endpoint> for IntegrationInfo {
    fn from(e: &Endpoint) -> Self {
        Self { name: e.name.clone(), site: e.site.clone() }
    }
}

struct Session {
    access: String,
    refresh: String,
    /// Quando o access token vence (segundos desde 1970). 0 = renovar ja.
    expires_at: u64,
    user: User,
}

/// Gravado em checklist.json: quem esta conectado (para mostrar sem rede) e ate onde ja
/// avisamos as mudancas.
#[derive(Serialize, Deserialize, Default)]
struct Saved {
    user: Option<User>,
    cursor: Option<String>,
}

#[derive(Deserialize, Clone, Debug)]
struct Row {
    id: String,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    repo: String,
    #[serde(default)]
    url: String,
    status: String,
    status_by: Option<String>,
    author_id: String,
    #[serde(default)]
    author_name: String,
    #[serde(default)]
    reviewer_ids: Vec<String>,
    approved_by_name: Option<String>,
    status_at: Option<String>,
    created_at: String,
}

impl Row {
    fn status_time(&self) -> &str {
        self.status_at.as_deref().unwrap_or(&self.created_at)
    }
    /// Muda quando o item volta para revisao: o lembrete recomeca a contar.
    fn round(&self) -> String {
        format!("{}@{}", self.id, self.status_time())
    }
}

#[derive(Default)]
struct Reminder {
    /// Quando saiu o ultimo lembrete (segundos desde 1970).
    last: u64,
    /// Rodadas (`Row::round`) que ja entraram num lembrete.
    included: HashSet<String>,
    /// Ha um lembrete nosso na central.
    shown: bool,
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);
static STATUS: LazyLock<Mutex<Status>> = LazyLock::new(|| Mutex::new(Status::default()));
static APP: Mutex<Option<AppHandle>> = Mutex::new(None);
static DIR: Mutex<Option<PathBuf>> = Mutex::new(None);
static CURSOR: Mutex<Option<String>> = Mutex::new(None);
/// Mudancas ja avisadas (id@status_at), para nao repetir.
static SEEN: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));
static REMINDER: LazyLock<Mutex<Reminder>> = LazyLock::new(|| Mutex::new(Reminder::default()));
/// Nome de quem mudou o status (perfis do site).
static NAMES: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
/// Titulo do aviso -> link, para o clique no sino abrir o item (mais novos no fim).
static LINKS: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

static OPT_NOTIFY: AtomicBool = AtomicBool::new(true);
static OPT_REMIND: AtomicBool = AtomicBool::new(true);
static OPT_INTERVAL: AtomicU32 = AtomicU32::new(5);
/// Pede uma consulta agora (login, troca de opcao).
static KICK: AtomicBool = AtomicBool::new(false);
/// Cada login novo cancela o anterior que ainda espera o navegador.
static LOGIN_GEN: AtomicU64 = AtomicU64::new(0);

/// reqwest e tungstenite usam rustls sem provedor padrao (igual ao updater, que tambem usa o ring).
fn tls_provider() {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
}

pub(crate) static HTTP: LazyLock<reqwest::Client> = LazyLock::new(|| {
    tls_provider();
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent(concat!("Dockia/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("cliente http")
});

// ---------------------------------------------------------------------------
// API usada pelo main.rs
// ---------------------------------------------------------------------------

/// Opcoes das Configuracoes (chamado ao abrir e quando mudam).
pub fn set_options(notify: bool, remind: bool, interval_min: u32) {
    let changed = OPT_NOTIFY.swap(notify, Ordering::Relaxed) != notify
        | (OPT_REMIND.swap(remind, Ordering::Relaxed) != remind)
        | (OPT_INTERVAL.swap(interval_min.max(1), Ordering::Relaxed) != interval_min.max(1));
    if changed {
        KICK.store(true, Ordering::Relaxed);
    }
}

pub fn status() -> Status {
    STATUS.lock().unwrap().clone()
}

/// Comeca o laco de consultas (numa thread propria) e restaura a sessao guardada.
pub fn start(app: AppHandle, dir: PathBuf) {
    *APP.lock().unwrap() = Some(app);
    *DIR.lock().unwrap() = Some(dir.clone());
    let saved = load_saved(&dir);
    *CURSOR.lock().unwrap() = saved.cursor;
    *ENDPOINT.lock().unwrap() = load_integration(&dir);
    std::thread::spawn(move || {
        crate::extras::init_mta();
        register_aumid(&dir);
        let mut refresh = vault_get();
        // Sessao sem integracao (de antes das integracoes por link): nao tem a que servidor
        // pertence, entao e apagada; a pessoa cola o link e entra de novo.
        if endpoint().is_none() && (refresh.is_some() || saved.user.is_some()) {
            vault_remove();
            save_state(None);
            clear_avatar();
            refresh = None;
        }
        update_status(|s| s.integration = endpoint().as_ref().map(IntegrationInfo::from));
        if let Some(refresh) = refresh.filter(|_| endpoint().is_some()) {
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
        std::thread::spawn(realtime_loop);
        let mut last_poll: Option<std::time::Instant> = None;
        loop {
            let due = last_poll.is_none_or(|t| t.elapsed() >= Duration::from_secs(POLL_SECS));
            if KICK.swap(false, Ordering::Relaxed) || due {
                last_poll = Some(std::time::Instant::now());
                if SESSION.lock().unwrap().is_some() {
                    tauri::async_runtime::block_on(poll());
                }
            }
            std::thread::sleep(TICK);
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

/// "Sair": apaga a sessao deste PC e o lembrete da central.
pub fn logout() {
    LOGIN_GEN.fetch_add(1, Ordering::SeqCst);
    let refresh = SESSION.lock().unwrap().take().map(|s| (s.access, s.refresh));
    vault_remove();
    remove_reminder_toast();
    *REMINDER.lock().unwrap() = Reminder::default();
    save_state(None);
    clear_avatar();
    if let Some((access, _)) = refresh.filter(|(a, _)| !a.is_empty()) {
        // Encerra a sessao tambem no Supabase (se der; sem rede, ela so expira).
        let (base, key) = (sb_url(), anon_key());
        tauri::async_runtime::spawn(async move {
            let _ = HTTP
                .post(format!("{base}/auth/v1/logout"))
                .header("apikey", key)
                .bearer_auth(access)
                .send()
                .await;
        });
    }
    update_status(|s| *s = Status { integration: endpoint().as_ref().map(IntegrationInfo::from), ..Status::default() });
}

/// "Adicionar integracao": le `<link>/dockia.json` do Checklist PR da equipe e guarda.
pub async fn add_integration(link: String) -> Result<Status, String> {
    let bad = || {
        t(
            "Esse link não é de uma integração compatível com o Dockia.",
            "This link isn't an integration that works with Dockia.",
        )
        .to_string()
    };
    let raw = link.trim();
    if raw.is_empty() {
        return Err(t("Cole o link da integração.", "Paste the integration link.").into());
    }
    let with_scheme = if raw.contains("://") { raw.to_string() } else { format!("https://{raw}") };
    let url = reqwest::Url::parse(&with_scheme).map_err(|_| bad())?;
    if url.scheme() != "https" && !matches!(url.host_str(), Some("localhost" | "127.0.0.1")) {
        return Err(t("Use um link https://.", "Use an https:// link.").into());
    }
    // So o link exato do site: sem ?parametros, #trechos ou caminho a mais (o manifesto e
    // procurado so ali, sem tentar a raiz) e igual ao `site` declarado no proprio manifesto.
    if url.query().is_some() || url.fragment().is_some() || !url.username().is_empty() {
        return Err(bad());
    }
    let pasted = format!("{}{}", url.origin().ascii_serialization(), url.path().trim_end_matches('/'));
    let manifest_url = format!("{pasted}/dockia.json");
    let resp = HTTP.get(&manifest_url).send().await.map_err(|_| bad())?;
    if !resp.status().is_success() {
        return Err(bad());
    }
    let v: Value = resp.json().await.map_err(|_| bad())?;
    let s = |k: &str| v.get(k).and_then(|x| x.as_str()).map(|x| x.trim().to_string()).unwrap_or_default();
    if s("dockia") != "checklist-pr" {
        return Err(bad());
    }
    let supabase_url = s("supabaseUrl").trim_end_matches('/').to_string();
    let anon_key = s("anonKey");
    if !supabase_url.starts_with("https://") || anon_key.is_empty() || anon_key.len() > 512 {
        return Err(bad());
    }
    let site = s("site").trim_end_matches('/').to_string();
    let same_site = reqwest::Url::parse(&site)
        .map(|u| format!("{}{}", u.origin().ascii_serialization(), u.path().trim_end_matches('/')) == pasted)
        .unwrap_or(false);
    if !same_site {
        return Err(bad());
    }
    let name = match s("name") {
        x if !x.is_empty() => x.chars().take(40).collect(),
        _ => "Checklist PR".to_string(),
    };
    // Trocar de Checklist PR desconecta a conta do anterior.
    if endpoint().is_some_and(|e| e.supabase_url != supabase_url) {
        logout();
    }
    let ep = Endpoint { name, site, supabase_url, anon_key };
    save_integration(Some(&ep));
    *ENDPOINT.lock().unwrap() = Some(ep.clone());
    update_status(|st| {
        st.integration = Some(IntegrationInfo::from(&ep));
        st.error = None;
    });
    Ok(status())
}

/// "Remover integracao": desconecta e esquece o link.
pub fn remove_integration() {
    logout();
    *ENDPOINT.lock().unwrap() = None;
    save_integration(None);
    update_status(|s| *s = Status::default());
}

/// Clique num aviso nosso no sino: abre o item. `false` se o titulo nao e de um aviso nosso.
pub fn open_from_bell(title: &str) -> bool {
    let links = LINKS.lock().unwrap();
    let url = links
        .iter()
        .rev()
        .find(|(t, _)| t == title)
        .map(|(_, u)| u.clone())
        .unwrap_or_else(|| site_url());
    drop(links);
    crate::extras::open_url(&url);
    true
}

// ---------------------------------------------------------------------------
// Login (OAuth do Supabase com PKCE)
// ---------------------------------------------------------------------------

pub(crate) fn b64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

async fn login_inner(gen: u64) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    if endpoint().is_none() {
        return Err(t("Adicione o link da integração primeiro.", "Add the integration link first.").into());
    }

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
        t(
            "A porta 47821 está ocupada por outro programa.",
            "Port 47821 is in use by another program.",
        )
        .to_string()
    })?;

    let url = reqwest::Url::parse_with_params(
        &format!("{}/auth/v1/authorize", sb_url()),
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
    let session = session_from(&v).ok_or_else(|| t("Resposta inesperada do Supabase.", "Unexpected response from Supabase.").to_string())?;
    vault_set(&session.refresh);
    let user = session.user.clone();
    *SESSION.lock().unwrap() = Some(session);
    // Comeca a avisar so do que mudar daqui em diante.
    *CURSOR.lock().unwrap() = Some(iso(now()));
    SEEN.lock().unwrap().clear();
    *REMINDER.lock().unwrap() = Reminder::default();
    save_state(Some(&user));
    clear_avatar(); // outra conta pode ter entrado
    update_status(|s| {
        s.connected = true;
        s.user = Some(user.clone());
        s.error = None;
        s.photo = None;
    });
    KICK.store(true, Ordering::Relaxed);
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
                "O login não voltou para o Dockia. Confira se http://127.0.0.1:47821/callback está nas Redirect URLs do Supabase e tente de novo.",
                "Sign-in did not come back to Dockia. Check that http://127.0.0.1:47821/callback is in Supabase's Redirect URLs and try again.",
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
            t("Pronto! O Dockia está conectado ao Checklist PR.", "Done! Dockia is connected to Checklist PR."),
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

pub(crate) async fn tokio_sleep(d: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(d)).await;
}

/// POST em /auth/v1/token. Erro "sessao invalida" vem como `Err` comecando com "auth:".
async fn auth_post(grant: &str, body: Value) -> Result<Value, String> {
    let r = HTTP
        .post(format!("{}/auth/v1/token?grant_type={grant}", sb_url()))
        .header("apikey", anon_key())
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
    t("Sem conexão com o Checklist PR.", "Can't reach Checklist PR.").into()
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
        let s = g.as_ref().ok_or("desconectado")?;
        if !s.access.is_empty() && s.expires_at > now() + 60 && !s.user.id.is_empty() {
            return Ok((s.access.clone(), s.user.id.clone()));
        }
        s.refresh.clone()
    };
    match auth_post("refresh_token", serde_json::json!({ "refresh_token": refresh })).await {
        Ok(v) => {
            let s = session_from(&v).ok_or_else(|| t("Resposta inesperada do Supabase.", "Unexpected response from Supabase.").to_string())?;
            // O refresh token muda a cada renovacao: guarda o novo.
            vault_set(&s.refresh);
            let out = (s.access.clone(), s.user.id.clone());
            let user = s.user.clone();
            {
                // Escopo proprio: o lock nao pode atravessar o `await` abaixo (future Send).
                let mut g = SESSION.lock().unwrap();
                if g.is_none() {
                    return Err("desconectado".into()); // saiu enquanto renovava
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
                "A sessão do Checklist PR terminou. Entre de novo para voltar a receber os avisos.",
                "Your Checklist PR session ended. Sign in again to keep getting alerts.",
            );
            update_status(|s| s.error = Some(msg.into()));
            Err(msg.into())
        }
        Err(e) => Err(e),
    }
}

// ---------------------------------------------------------------------------
// Consulta e avisos
// ---------------------------------------------------------------------------

async fn rest(access: &str, table: &str, query: &[(&str, String)]) -> Result<Vec<Value>, String> {
    let url = reqwest::Url::parse_with_params(&format!("{}/rest/v1/{table}", sb_url()), query)
        .map_err(|e| e.to_string())?;
    let r = HTTP
        .get(url)
        .header("apikey", anon_key())
        .bearer_auth(access)
        .send()
        .await
        .map_err(|_| offline_msg())?;
    if r.status() == reqwest::StatusCode::UNAUTHORIZED {
        // Token recusado: forca renovar na proxima.
        if let Some(s) = SESSION.lock().unwrap().as_mut() {
            s.expires_at = 0;
        }
        return Err(offline_msg());
    }
    if !r.status().is_success() {
        return Err(format!("Checklist PR: HTTP {}", r.status().as_u16()));
    }
    r.json().await.map_err(|e| e.to_string())
}

fn rows(v: Vec<Value>) -> Vec<Row> {
    v.into_iter().filter_map(|x| serde_json::from_value(x).ok()).collect()
}

async fn poll() {
    let notify = OPT_NOTIFY.load(Ordering::Relaxed);
    let remind = OPT_REMIND.load(Ordering::Relaxed);
    if !notify && !remind {
        remove_reminder_toast();
        return;
    }
    let r = poll_inner(notify, remind).await;
    update_status(|s| match r {
        Ok(pending) => {
            s.pending = pending;
            s.error = None;
            s.last_check = Some(now());
        }
        Err(e) => {
            if SESSION.lock().unwrap().is_some() {
                s.error = Some(e);
            }
        }
    });
}

async fn poll_inner(notify: bool, remind: bool) -> Result<usize, String> {
    let (access, me) = token().await?;

    // 1) O que mudou desde a ultima consulta (a RLS so devolve os itens desta pessoa).
    let cursor = {
        let mut c = CURSOR.lock().unwrap();
        c.get_or_insert_with(|| iso(now())).clone()
    };
    let changed = rows(
        rest(
            &access,
            "prs",
            &[
                ("select", COLUMNS.into()),
                ("status_at", format!("gt.{cursor}")),
                ("order", "status_at.asc".into()),
                ("limit", "200".into()),
            ],
        )
        .await?,
    );
    if let Some(last) = changed.iter().filter_map(|r| r.status_at.clone()).last() {
        *CURSOR.lock().unwrap() = Some(last);
        let user = SESSION.lock().unwrap().as_ref().map(|s| s.user.clone());
        save_state(user.as_ref());
    }
    let mut shown = 0;
    for row in &changed {
        if !SEEN.lock().unwrap().insert(row.round()) {
            continue;
        }
        // Depois de muito tempo desligado: nada de rajada de avisos velhos.
        let age = now().saturating_sub(parse_iso(row.status_time()).unwrap_or(0));
        if age > MAX_CHANGE_AGE || shown >= MAX_CHANGES_PER_POLL {
            continue;
        }
        shown += 1;
        if notify {
            if let Some((title, body, url)) = change_text(&access, row, &me).await {
                show_toast(&title, &body, &url, &row.id, false);
            }
        }
    }

    // 2) O que espera a revisao desta pessoa: lembrete.
    let pending = rows(
        rest(
            &access,
            "prs",
            &[
                ("select", COLUMNS.into()),
                ("status", "eq.review".into()),
                ("reviewer_ids", format!("cs.{{{me}}}")),
                ("order", "status_at.asc".into()),
            ],
        )
        .await?,
    );
    if remind {
        reminder(&pending);
    } else {
        remove_reminder_toast();
    }
    Ok(pending.len())
}

/// (masculino, feminino) pelo tipo do item.
fn kind_label(kind: &str) -> (&'static str, bool) {
    match kind {
        "release" => (t("Release PRD", "PRD release"), true),
        "dba" => (t("Requisição DBA", "DBA request"), true),
        _ => (t("PR", "PR"), false),
    }
}

fn item_line(r: &Row) -> String {
    match (r.repo.trim(), r.title.trim()) {
        ("", t) => t.to_string(),
        (repo, "") => repo.to_string(),
        (repo, t) => format!("{repo}: {t}"),
    }
}

async fn change_text(access: &str, r: &Row, me: &str) -> Option<(String, String, String)> {
    if r.status_by.as_deref() == Some(me) {
        return None; // foi a propria pessoa
    }
    let (kind, fem) = kind_label(&r.kind);
    let g = |m: &'static str, f: &'static str| if fem { f } else { m };
    if r.author_id == me {
        let who = match r.status.as_str() {
            "approved" | "rejected" | "changes" => {
                let by = match (&r.approved_by_name, r.status.as_str()) {
                    (Some(n), "approved") if !n.is_empty() => n.clone(),
                    _ => name_of(access, r.status_by.as_deref()).await,
                };
                by
            }
            _ => return None,
        };
        let title = match r.status.as_str() {
            "approved" => format!("{kind} {} {} {who}", g(t("aprovado", "approved"), t("aprovada", "approved")), t("por", "by")),
            "rejected" => format!("{kind} {} {} {who}", g(t("reprovado", "rejected"), t("reprovada", "rejected")), t("por", "by")),
            _ => format!("{} {who}", t("Ajustes solicitados por", "Changes requested by")),
        };
        let url = if r.url.trim().is_empty() { site_url() } else { r.url.trim().to_string() };
        return Some((title, item_line(r), url));
    }
    if r.reviewer_ids.iter().any(|id| id == me) && r.status == "review" {
        let created = parse_iso(&r.created_at).unwrap_or(0);
        let at = parse_iso(r.status_time()).unwrap_or(0);
        let title = if at.saturating_sub(created) < 10 {
            format!("{} {kind} {}", g(t("Novo", "New"), t("Nova", "New")), t("para você revisar", "for you to review"))
        } else {
            format!("{kind} {}", g(t("voltou para revisão", "is back for review"), t("voltou para revisão", "is back for review")))
        };
        let from = if r.author_name.is_empty() { String::new() } else { format!(" · {}", r.author_name) };
        return Some((title, format!("{}{from}", item_line(r)), site_url()));
    }
    None
}

async fn name_of(access: &str, id: Option<&str>) -> String {
    let fallback = t("um revisor", "a reviewer").to_string();
    let Some(id) = id else { return fallback };
    if let Some(n) = NAMES.lock().unwrap().get(id) {
        return n.clone();
    }
    let found = rest(access, "profiles", &[("select", "id,name".into()), ("id", format!("eq.{id}"))])
        .await
        .ok()
        .and_then(|v| v.first().and_then(|p| p.get("name")).and_then(Value::as_str).map(str::to_string))
        .filter(|n| !n.is_empty());
    match found {
        Some(n) => {
            NAMES.lock().unwrap().insert(id.to_string(), n.clone());
            n
        }
        None => fallback,
    }
}

fn fmt_age(secs: u64) -> String {
    let m = secs / 60;
    if m < 60 {
        format!("{m} min")
    } else if m % 60 == 0 {
        format!("{} h", m / 60)
    } else {
        format!("{} h {} min", m / 60, m % 60)
    }
}

/// Lembrete: sai quando um item passa do intervalo e, depois, a cada intervalo, enquanto
/// houver item atrasado. Um aviso so para todos (o novo substitui o anterior na central).
fn reminder(pending: &[Row]) {
    let interval = OPT_INTERVAL.load(Ordering::Relaxed).max(1) as u64 * 60;
    let now = now();
    let overdue: Vec<(&Row, u64)> = pending
        .iter()
        .map(|r| (r, now.saturating_sub(parse_iso(r.status_time()).unwrap_or(now))))
        .filter(|(_, age)| *age >= interval)
        .collect();
    let mut st = REMINDER.lock().unwrap();
    if overdue.is_empty() {
        st.included.clear();
        if st.shown {
            st.shown = false;
            drop(st);
            remove_reminder_toast();
        }
        return;
    }
    let fresh = overdue.iter().any(|(r, _)| !st.included.contains(&r.round()));
    let due = now.saturating_sub(st.last) >= interval;
    if !fresh && !due {
        return;
    }
    st.last = now;
    st.included = overdue.iter().map(|(r, _)| r.round()).collect();
    st.shown = true;
    drop(st);

    let oldest = overdue.iter().map(|(_, a)| *a).max().unwrap_or(0);
    let (title, body) = if let [(r, age)] = overdue.as_slice() {
        let (kind, _) = kind_label(&r.kind);
        let from = if r.author_name.is_empty() { String::new() } else { format!("\n{} {}", t("De", "From"), r.author_name) };
        (
            format!("{kind} {} {}", t("aguardando sua revisão há", "waiting for your review for"), fmt_age(*age)),
            format!("{}{from}", item_line(r)),
        )
    } else {
        let list: Vec<String> = overdue.iter().take(3).map(|(r, _)| format!("• {}", item_line(r))).collect();
        let more = if overdue.len() > 3 {
            format!("\n+{} {}", overdue.len() - 3, t("outros", "more"))
        } else {
            String::new()
        };
        (
            format!(
                "{} {} ({} {})",
                overdue.len(),
                t("itens aguardando sua revisão", "items waiting for your review"),
                t("o mais antigo há", "oldest:"),
                fmt_age(oldest)
            ),
            format!("{}{more}", list.join("\n")),
        )
    };
    show_toast(&title, &body, &site_url(), TOAST_REMINDER, true);
}

// ---------------------------------------------------------------------------
// Tempo real (Supabase Realtime, protocolo Phoenix sobre WebSocket)
// ---------------------------------------------------------------------------

type Socket = tungstenite::WebSocket<rustls::StreamOwned<rustls::ClientConnection, TcpStream>>;

/// Fica conectado enquanto houver sessao; reconecta sozinho (2 s, 4 s ... ate 60 s).
fn realtime_loop() {
    let mut backoff = 2u64;
    loop {
        if SESSION.lock().unwrap().is_none() {
            std::thread::sleep(Duration::from_secs(1));
            continue;
        }
        let started = std::time::Instant::now();
        let _ = realtime_session();
        update_status(|s| s.realtime = false);
        if started.elapsed() > Duration::from_secs(60) {
            backoff = 2; // ficou de pe um tempo: o problema era passageiro
        }
        std::thread::sleep(Duration::from_secs(backoff));
        backoff = (backoff * 2).min(60);
    }
}

fn send(ws: &mut Socket, v: Value) -> Result<(), String> {
    ws.send(tungstenite::Message::text(v.to_string())).map_err(|e| e.to_string())
}

fn realtime_connect() -> Result<Socket, String> {
    use rustls_platform_verifier::ConfigVerifierExt;
    tls_provider();
    let base = sb_url();
    let host = base.trim_start_matches("https://").trim_end_matches('/');
    let anon = anon_key();
    let tcp = TcpStream::connect((host, 443)).map_err(|e| e.to_string())?;
    tcp.set_read_timeout(Some(Duration::from_secs(15))).ok();
    let config = rustls::ClientConfig::with_platform_verifier().map_err(|e| e.to_string())?;
    let name = rustls::pki_types::ServerName::try_from(host.to_string()).map_err(|e| e.to_string())?;
    let conn = rustls::ClientConnection::new(std::sync::Arc::new(config), name).map_err(|e| e.to_string())?;
    let tls = rustls::StreamOwned::new(conn, tcp);
    let url = format!("wss://{host}/realtime/v1/websocket?apikey={anon}&vsn=1.0.0");
    let (ws, _) = tungstenite::client(url.as_str(), tls).map_err(|e| e.to_string())?;
    // Leitura com prazo curto: o laco precisa mandar o heartbeat e ver troca de token.
    ws.get_ref().sock.set_read_timeout(Some(Duration::from_millis(500))).ok();
    Ok(ws)
}

/// Uma conexao: entra no canal de `prs` e pede consulta a cada mudanca. Volta quando cai.
fn realtime_session() -> Result<(), String> {
    let access = tauri::async_runtime::block_on(token())?;
    let mut joined_token = access.0;
    let mut ws = realtime_connect()?;
    send(
        &mut ws,
        serde_json::json!({
            "topic": REALTIME_TOPIC, "event": "phx_join", "ref": "1", "join_ref": "1",
            "payload": {
                "config": {
                    "broadcast": { "ack": false, "self": false },
                    "presence": { "key": "", "enabled": false },
                    "postgres_changes": [{ "event": "*", "schema": "public", "table": "prs" }],
                    "private": false
                },
                "access_token": joined_token
            }
        }),
    )?;
    let mut seq: u64 = 1;
    let mut last_beat = std::time::Instant::now();
    loop {
        // Saiu (ou trocou de conta): fecha.
        let current = SESSION.lock().unwrap().as_ref().map(|s| s.access.clone());
        let Some(current) = current else {
            let _ = ws.close(None);
            return Ok(());
        };
        // O token foi renovado pela consulta: o canal precisa do novo antes de o velho vencer.
        if !current.is_empty() && current != joined_token {
            seq += 1;
            send(
                &mut ws,
                serde_json::json!({ "topic": REALTIME_TOPIC, "event": "access_token", "ref": seq.to_string(),
                    "join_ref": "1", "payload": { "access_token": current } }),
            )?;
            joined_token = current;
        }
        if last_beat.elapsed() >= Duration::from_secs(HEARTBEAT_SECS) {
            seq += 1;
            send(&mut ws, serde_json::json!({ "topic": "phoenix", "event": "heartbeat", "payload": {}, "ref": seq.to_string() }))?;
            last_beat = std::time::Instant::now();
        }
        let msg = match ws.read() {
            Ok(m) => m,
            Err(tungstenite::Error::Io(e))
                if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) =>
            {
                continue;
            }
            Err(e) => return Err(e.to_string()),
        };
        let tungstenite::Message::Text(text) = msg else {
            if matches!(msg, tungstenite::Message::Close(_)) {
                return Err("fechado".into());
            }
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(text.as_str()) else { continue };
        let event = v.get("event").and_then(Value::as_str).unwrap_or("");
        let payload = v.get("payload").cloned().unwrap_or_default();
        let topic = v.get("topic").and_then(Value::as_str).unwrap_or("");
        match event {
            // Algo mudou num item que a pessoa pode ver (a RLS filtra no servidor).
            "postgres_changes" => KICK.store(true, Ordering::Relaxed),
            "phx_reply" if topic == REALTIME_TOPIC && v.get("ref").and_then(Value::as_str) == Some("1") => {
                if payload.get("status").and_then(Value::as_str) == Some("ok") {
                    update_status(|s| s.realtime = true);
                    // Pode ter mudado algo enquanto conectava.
                    KICK.store(true, Ordering::Relaxed);
                } else {
                    return Err(format!("realtime: {payload}"));
                }
            }
            "system" if payload.get("status").and_then(Value::as_str) == Some("error") => {
                return Err(format!("realtime: {payload}"));
            }
            "phx_error" | "phx_close" if topic == REALTIME_TOPIC => return Err(event.to_string()),
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Avisos do Windows
// ---------------------------------------------------------------------------

pub(crate) fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// Mostra um aviso do Windows. O clique (e o botao) abre `url` no navegador; o aviso fica
/// na central e, por isso, no sino da barra.
fn show_toast(title: &str, body: &str, url: &str, tag: &str, reminder: bool) {
    {
        let mut links = LINKS.lock().unwrap();
        links.retain(|(t, _)| t != title);
        links.push((title.to_string(), url.to_string()));
        let extra = links.len().saturating_sub(50);
        links.drain(..extra);
    }
    let sound = if reminder { "ms-winsoundevent:Notification.Reminder" } else { "ms-winsoundevent:Notification.Default" };
    let site = site_url();
    let site_button = if url != site {
        format!(
            r#"<action content="{}" activationType="protocol" arguments="{}"/>"#,
            xml_escape(t("Abrir agenda", "Open agenda")),
            xml_escape(&site)
        )
    } else {
        String::new()
    };
    // Logo do PR Agenda dentro do aviso: o icone do cabecalho (IconUri do AUMID) o Windows
    // guarda em cache e as vezes nao mostra; esta imagem aparece sempre.
    let logo = DIR
        .lock()
        .unwrap()
        .as_ref()
        .map(|d| d.join("checklist-pr.png"))
        .filter(|p| p.exists())
        .map(|p| {
            format!(
                r#"<image placement="appLogoOverride" hint-crop="none" src="file:///{}"/>"#,
                xml_escape(&p.to_string_lossy().replace('\\', "/"))
            )
        })
        .unwrap_or_default();
    let xml = format!(
        r#"<toast launch="{u}" activationType="protocol"><visual><binding template="ToastGeneric"><text>{ti}</text><text>{b}</text>{logo}</binding></visual><actions><action content="{open}" activationType="protocol" arguments="{u}"/>{site}</actions><audio src="{sound}"/></toast>"#,
        u = xml_escape(url),
        ti = xml_escape(title),
        b = xml_escape(body),
        open = xml_escape(t("Abrir", "Open")),
        site = site_button,
    );
    let tag = tag.chars().take(64).collect::<String>();
    let _ = crate::extras::in_mta(move || -> windows::core::Result<()> {
        use windows::Data::Xml::Dom::XmlDocument;
        use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
        let doc = XmlDocument::new()?;
        doc.LoadXml(&HSTRING::from(xml))?;
        let toast = ToastNotification::CreateToastNotification(&doc)?;
        toast.SetTag(&HSTRING::from(tag))?;
        toast.SetGroup(&HSTRING::from(TOAST_GROUP))?;
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(AUMID))?.Show(&toast)
    });
}

/// Tira o lembrete da central (ninguem mais espera a revisao desta pessoa).
fn remove_reminder_toast() {
    let _ = crate::extras::in_mta(|| -> windows::core::Result<()> {
        use windows::UI::Notifications::ToastNotificationManager;
        ToastNotificationManager::History()?.RemoveGroupedTagWithId(
            &HSTRING::from(TOAST_REMINDER),
            &HSTRING::from(TOAST_GROUP),
            &HSTRING::from(AUMID),
        )
    });
}

/// Registra o AppUserModelID dos avisos: nome "PR Agenda" e a logo do site (icons/pr-agenda.png,
/// copiada do icon.svg do Checklist PR). Funciona tambem na versao portatil, sem atalho.
fn register_aumid(dir: &Path) {
    use windows::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};
    const LOGO: &[u8] = include_bytes!("../icons/pr-agenda.png");
    // O Windows guarda a imagem pelo caminho: a logo nova vai com outro nome para trocar de verdade.
    let icon = dir.join("checklist-pr.png");
    if std::fs::metadata(&icon).map(|m| m.len() != LOGO.len() as u64).unwrap_or(true) {
        let _ = std::fs::create_dir_all(dir);
        let _ = std::fs::write(&icon, LOGO);
    }
    for old in ["checklist-icon.png", "pr-agenda.png"] {
        let _ = std::fs::remove_file(dir.join(old)); // nomes de versoes anteriores
    }
    // RegSetKeyValueW cria a chave se ainda nao existir.
    let key = HSTRING::from(format!("Software\\Classes\\AppUserModelId\\{AUMID}"));
    for (name, value) in [("DisplayName", AUMID_NAME.to_string()), ("IconUri", icon.to_string_lossy().into_owned())] {
        let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let _ = RegSetKeyValueW(
                HKEY_CURRENT_USER,
                &key,
                &HSTRING::from(name),
                REG_SZ.0,
                Some(wide.as_ptr() as *const core::ffi::c_void),
                (wide.len() * 2) as u32,
            );
        }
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
// Arquivo checklist.json e estado da tela
// ---------------------------------------------------------------------------

fn load_saved(dir: &Path) -> Saved {
    std::fs::read_to_string(dir.join("checklist.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn load_integration(dir: &Path) -> Option<Endpoint> {
    std::fs::read_to_string(dir.join(INTEGRATION_FILE))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

fn save_integration(ep: Option<&Endpoint>) {
    let Some(dir) = DIR.lock().unwrap().clone() else { return };
    let path = dir.join(INTEGRATION_FILE);
    match ep.and_then(|e| serde_json::to_string_pretty(e).ok()) {
        Some(json) => {
            let _ = std::fs::create_dir_all(&dir);
            let _ = std::fs::write(path, json);
        }
        None => {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn save_state(user: Option<&User>) {
    let Some(dir) = DIR.lock().unwrap().clone() else { return };
    let saved = Saved {
        user: user.cloned(),
        cursor: if user.is_some() { CURSOR.lock().unwrap().clone() } else { None },
    };
    if let Ok(json) = serde_json::to_string_pretty(&saved) {
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(dir.join("checklist.json"), json);
    }
}

fn update_status(f: impl FnOnce(&mut Status)) {
    let s = {
        let mut st = STATUS.lock().unwrap();
        f(&mut st);
        st.clone()
    };
    if let Some(app) = APP.lock().unwrap().as_ref() {
        let _ = app.emit("checklist-status", s);
    }
}

// ---------------------------------------------------------------------------
// Foto do perfil Google
// ---------------------------------------------------------------------------

/// (endereco da foto no Google, data URL). Guardada em checklist-avatar.json para aparecer
/// tambem sem rede.
static AVATAR: Mutex<Option<(String, String)>> = Mutex::new(None);

#[derive(Serialize, Deserialize)]
struct SavedAvatar {
    url: String,
    data: String,
}

fn avatar_file() -> Option<PathBuf> {
    DIR.lock().unwrap().as_ref().map(|d| d.join("checklist-avatar.json"))
}

fn load_avatar(dir: &Path) -> Option<String> {
    let s: SavedAvatar = serde_json::from_str(&std::fs::read_to_string(dir.join("checklist-avatar.json")).ok()?).ok()?;
    *AVATAR.lock().unwrap() = Some((s.url, s.data.clone()));
    Some(s.data)
}

fn clear_avatar() {
    *AVATAR.lock().unwrap() = None;
    if let Some(f) = avatar_file() {
        let _ = std::fs::remove_file(f);
    }
}

/// Foto do Google num tamanho bom para a tela (os enderecos terminam em "=s96-c").
pub(crate) fn bigger_photo(url: &str) -> String {
    if let Some(i) = url.rfind("=s") {
        let tail = &url[i + 2..];
        let digits = tail.trim_end_matches("-c");
        if !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()) {
            return format!("{}=s192-c", &url[..i]);
        }
    }
    url.to_string()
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

// ---------------------------------------------------------------------------
// Datas (ISO 8601 em UTC, como o Postgres devolve)
// ---------------------------------------------------------------------------

pub(crate) fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

pub(crate) fn iso(secs: u64) -> String {
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}+00:00", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// "2026-12-10T21:13:00.123456+00:00" -> segundos desde 1970.
fn parse_iso(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.len() < 19 {
        return None;
    }
    let n = |a: usize, z: usize| s.get(a..z)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (n(0, 4)?, n(5, 7)?, n(8, 10)?, n(11, 13)?, n(14, 16)?, n(17, 19)?);
    let mut secs = days_from_civil(y, mo, d) * 86400 + h * 3600 + mi * 60 + se;
    let tail = &s[19..];
    if let Some(p) = tail.find(['+', '-']) {
        let off = &tail[p + 1..];
        let oh = off.get(0..2)?.parse::<i64>().ok()?;
        let om = off.get(3..5).and_then(|x| x.parse::<i64>().ok()).unwrap_or(0);
        let sign = if tail.as_bytes()[p] == b'+' { 1 } else { -1 };
        secs -= sign * (oh * 3600 + om * 60);
    }
    u64::try_from(secs).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_round_trip() {
        for s in [0u64, 951_782_400, 1_765_401_180, 1_797_000_000] {
            assert_eq!(parse_iso(&iso(s)), Some(s));
        }
        assert_eq!(parse_iso("2026-12-10T21:13:00.123456+00:00"), parse_iso("2026-12-10T18:13:00-03:00"));
        assert_eq!(iso(1_765_401_180), "2025-12-10T21:13:00+00:00");
    }

    /// Conecta de verdade no Supabase (sem login: a RLS nao entrega nada, mas o canal abre).
    /// `cargo test realtime_join -- --ignored`
    #[test]
    #[ignore]
    fn realtime_join() {
        let mut ws = realtime_connect().expect("conectar");
        send(
            &mut ws,
            serde_json::json!({ "topic": REALTIME_TOPIC, "event": "phx_join", "ref": "1", "join_ref": "1",
                "payload": { "config": { "postgres_changes": [{ "event": "*", "schema": "public", "table": "prs" }], "private": false } } }),
        )
        .unwrap();
        let start = std::time::Instant::now();
        while start.elapsed() < Duration::from_secs(15) {
            if let Ok(tungstenite::Message::Text(t)) = ws.read() {
                let v: Value = serde_json::from_str(t.as_str()).unwrap();
                println!("{v}");
                if v["event"] == "phx_reply" {
                    assert_eq!(v["payload"]["status"], "ok", "{v}");
                    return;
                }
            }
        }
        panic!("sem resposta do canal");
    }

    #[test]
    fn photo_size() {
        assert_eq!(bigger_photo("https://lh3.googleusercontent.com/a/ABC=s96-c"), "https://lh3.googleusercontent.com/a/ABC=s192-c");
        assert_eq!(bigger_photo("https://x/y=s64"), "https://x/y=s192-c");
        assert_eq!(bigger_photo("https://x/y.png"), "https://x/y.png");
    }

    #[test]
    fn ages() {
        assert_eq!(fmt_age(600), "10 min");
        assert_eq!(fmt_age(3600), "1 h");
        assert_eq!(fmt_age(4200), "1 h 10 min");
    }
}

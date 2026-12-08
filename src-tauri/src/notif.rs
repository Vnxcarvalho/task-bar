//! Notificacoes do Windows (as mesmas da central de notificacoes), para o card do sino.
//! Usa o UserNotificationListener: o Windows libera para apps desktop sem pedir nada
//! (Configuracoes > Privacidade > Notificacoes pode bloquear; ai `allowed` vem falso).

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;
use windows::Foundation::Size;
use windows::Storage::Streams::DataReader;
use windows::UI::Notifications::Management::{UserNotificationListener, UserNotificationListenerAccessStatus};
use windows::UI::Notifications::{KnownNotificationBindings, NotificationKinds, UserNotification};

#[derive(Serialize, Clone, Debug)]
pub struct Notif {
    pub id: u32,
    pub app: String,
    /// AppUserModelID do app (para abrir o app ao clicar).
    pub aumid: String,
    pub title: String,
    pub body: String,
    /// Quando chegou, em ms desde 1970.
    pub time: i64,
    /// Logo do app como data URL.
    pub icon: Option<String>,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct NotifState {
    pub allowed: bool,
    pub items: Vec<Notif>,
}

/// Logo por app (ler a logo a cada abertura do card seria lento).
static LOGOS: Mutex<Option<HashMap<String, Option<String>>>> = Mutex::new(None);

fn listener() -> Option<UserNotificationListener> {
    let l = UserNotificationListener::Current().ok()?;
    let mut status = l.GetAccessStatus().ok()?;
    if status == UserNotificationListenerAccessStatus::Unspecified {
        status = l.RequestAccessAsync().ok()?.get().ok()?;
    }
    (status == UserNotificationListenerAccessStatus::Allowed).then_some(l)
}

fn logo(n: &UserNotification) -> Option<String> {
    use base64::Engine;
    let info = n.AppInfo().ok()?.DisplayInfo().ok()?;
    let r = info.GetLogo(Size { Width: 64.0, Height: 64.0 }).ok()?;
    let stream = r.OpenReadAsync().ok()?.get().ok()?;
    let size = stream.Size().ok()? as u32;
    if size == 0 || size > 1024 * 1024 {
        return None;
    }
    let reader = DataReader::CreateDataReader(&stream).ok()?;
    reader.LoadAsync(size).ok()?.get().ok()?;
    let mut buf = vec![0u8; size as usize];
    reader.ReadBytes(&mut buf).ok()?;
    Some(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(buf)))
}

fn read(n: &UserNotification) -> Option<Notif> {
    let id = n.Id().ok()?;
    let info = n.AppInfo().ok();
    let aumid = info.as_ref().and_then(|i| i.AppUserModelId().ok()).map(|s| s.to_string_lossy()).unwrap_or_default();
    let app = info
        .as_ref()
        .and_then(|i| i.DisplayInfo().ok())
        .and_then(|d| d.DisplayName().ok())
        .map(|s| s.to_string_lossy())
        .unwrap_or_default();
    let binding = n
        .Notification()
        .ok()?
        .Visual()
        .ok()?
        .GetBinding(&KnownNotificationBindings::ToastGeneric().ok()?)
        .ok()?;
    let texts: Vec<String> = binding
        .GetTextElements()
        .ok()?
        .into_iter()
        .filter_map(|t| t.Text().ok().map(|s| s.to_string_lossy()))
        .filter(|s| !s.trim().is_empty())
        .collect();
    let mut it = texts.into_iter();
    let title = it.next().unwrap_or_default();
    let body = it.collect::<Vec<_>>().join("\n");
    // 100 ns desde 1601 -> ms desde 1970.
    let time = n.CreationTime().map(|d| (d.UniversalTime - 116_444_736_000_000_000) / 10_000).unwrap_or(0);
    let icon = {
        let mut cache = LOGOS.lock().unwrap();
        let cache = cache.get_or_insert_with(HashMap::new);
        cache.entry(aumid.clone()).or_insert_with(|| logo(n)).clone()
    };
    Some(Notif { id, app, aumid, title, body, time, icon })
}

/// Notificacoes na central, mais novas primeiro.
pub fn list() -> NotifState {
    let Some(l) = listener() else { return NotifState::default() };
    let items = l
        .GetNotificationsAsync(NotificationKinds::Toast)
        .ok()
        .and_then(|op| op.get().ok())
        .map(|v| v.into_iter().filter_map(|n| read(&n)).collect::<Vec<_>>())
        .unwrap_or_default();
    let mut items = items;
    items.sort_by(|a, b| b.time.cmp(&a.time));
    NotifState { allowed: true, items }
}

/// Quantas notificacoes ha (para a bolinha no sino).
pub fn count() -> Option<usize> {
    let l = listener()?;
    let v = l.GetNotificationsAsync(NotificationKinds::Toast).ok()?.get().ok()?;
    Some(v.Size().ok()? as usize)
}

pub fn dismiss(id: u32) {
    if let Some(l) = listener() {
        let _ = l.RemoveNotification(id);
    }
}

/// Limpa a central. O ClearNotifications do Windows pode falhar em silencio para apps fora
/// da Store (o "Limpar tudo" nao fazia nada): dispensa uma por uma, como o X de cada item.
pub fn clear() {
    let Some(l) = listener() else { return };
    let _ = l.ClearNotifications();
    if let Some(list) = l.GetNotificationsAsync(NotificationKinds::Toast).ok().and_then(|op| op.get().ok()) {
        for n in list {
            if let Ok(id) = n.Id() {
                let _ = l.RemoveNotification(id);
            }
        }
    }
}

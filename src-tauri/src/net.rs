//! Painel proprio de Wi-Fi e Bluetooth (ui/radio.html), no lugar das paginas de
//! Configuracoes do Windows: redes Wi-Fi por perto (conectar, com senha se precisar, e
//! desconectar) e aparelhos Bluetooth pareados (conectado ou nao, e bateria).
//!
//! Usa as APIs WinRT do proprio Windows (Windows.Devices.WiFi e Windows.Devices.Bluetooth).
//! Tudo aqui bloqueia: chamar fora da thread da interface, numa thread MTA.

use serde::Serialize;
use std::collections::HashMap;
use windows::core::HSTRING;
use windows::Devices::Bluetooth::{
    BluetoothConnectionStatus, BluetoothDevice, BluetoothLEDevice, BluetoothMajorClass,
};
use windows::Devices::Enumeration::DeviceInformation;
use windows::Devices::WiFi::{
    WiFiAccessStatus, WiFiAdapter, WiFiAvailableNetwork, WiFiConnectionStatus, WiFiReconnectionKind,
};
use windows::Networking::Connectivity::NetworkAuthenticationType;
use windows::Security::Credentials::PasswordCredential;

// ---------------------------------------------------------------------------
// Wi-Fi
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
pub struct WifiNetwork {
    pub ssid: String,
    /// 0-4 barras.
    pub bars: u8,
    /// Pede senha (nao e rede aberta).
    pub secure: bool,
    pub connected: bool,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct WifiState {
    /// Ha uma placa de Wi-Fi.
    pub available: bool,
    /// O Windows deixou ler as redes (sem a localizacao ligada, o Windows 11 esconde os nomes).
    pub allowed: bool,
    pub connected: Option<String>,
    pub networks: Vec<WifiNetwork>,
}

fn adapter() -> Option<WiFiAdapter> {
    let list = WiFiAdapter::FindAllAdaptersAsync().ok()?.get().ok()?;
    list.GetAt(0).ok()
}

fn connected_ssid(a: &WiFiAdapter) -> Option<String> {
    let profile = a.NetworkAdapter().ok()?.GetConnectedProfileAsync().ok()?.get().ok()?;
    if !profile.IsWlanConnectionProfile().ok()? {
        return None;
    }
    let ssid = profile.WlanConnectionProfileDetails().ok()?.GetConnectedSsid().ok()?.to_string();
    (!ssid.is_empty()).then_some(ssid)
}

fn networks(a: &WiFiAdapter) -> Vec<WiFiAvailableNetwork> {
    let Ok(report) = a.NetworkReport() else { return Vec::new() };
    let Ok(list) = report.AvailableNetworks() else { return Vec::new() };
    list.into_iter().collect()
}

/// Redes por perto. `scan` procura de novo (leva alguns segundos); sem ele, usa a ultima
/// busca do Windows (instantaneo).
pub fn wifi_state(scan: bool) -> WifiState {
    let allowed = WiFiAdapter::RequestAccessAsync()
        .and_then(|op| op.get())
        .map(|s| s == WiFiAccessStatus::Allowed)
        .unwrap_or(false);
    let Some(a) = adapter() else {
        return WifiState { allowed, ..Default::default() };
    };
    if scan {
        if let Ok(op) = a.ScanAsync() {
            let _ = op.get();
        }
    }
    let connected = connected_ssid(&a);
    // Uma entrada por nome (o mesmo nome pode vir de varios pontos de acesso): o mais forte.
    let mut best: HashMap<String, WifiNetwork> = HashMap::new();
    for n in networks(&a) {
        let ssid = n.Ssid().map(|s| s.to_string()).unwrap_or_default();
        if ssid.is_empty() {
            continue; // rede oculta
        }
        let bars = n.SignalBars().unwrap_or(0).min(4);
        let secure = n
            .SecuritySettings()
            .and_then(|s| s.NetworkAuthenticationType())
            .map(|t| t != NetworkAuthenticationType::Open80211 && t != NetworkAuthenticationType::None)
            .unwrap_or(true);
        let net = WifiNetwork {
            connected: connected.as_deref() == Some(ssid.as_str()),
            ssid: ssid.clone(),
            bars,
            secure,
        };
        match best.get(&ssid) {
            Some(old) if old.bars >= bars => {}
            _ => {
                best.insert(ssid, net);
            }
        }
    }
    let mut list: Vec<WifiNetwork> = best.into_values().collect();
    // Conectada primeiro, depois pelo sinal e pelo nome.
    list.sort_by(|x, y| {
        y.connected
            .cmp(&x.connected)
            .then(y.bars.cmp(&x.bars))
            .then(x.ssid.to_lowercase().cmp(&y.ssid.to_lowercase()))
    });
    WifiState { available: true, allowed, connected, networks: list }
}

/// Conecta numa rede. Sem senha usa o perfil salvo no Windows (ou rede aberta); se a rede
/// pedir senha e nao houver perfil, devolve "need_password". Devolve "ok" ou o motivo.
pub fn wifi_connect(ssid: &str, password: Option<&str>, auto: bool) -> String {
    let Some(a) = adapter() else { return crate::i18n::t("Sem placa de Wi-Fi", "No Wi-Fi adapter").into() };
    let Some(net) = networks(&a)
        .into_iter()
        .find(|n| n.Ssid().map(|s| s.to_string() == ssid).unwrap_or(false))
    else {
        return crate::i18n::t("Rede fora de alcance", "Network out of range").into();
    };
    let kind = if auto { WiFiReconnectionKind::Automatic } else { WiFiReconnectionKind::Manual };
    let result = match password {
        Some(p) => PasswordCredential::new()
            .and_then(|c| {
                c.SetPassword(&HSTRING::from(p))?;
                a.ConnectWithPasswordCredentialAsync(&net, kind, &c)
            })
            .and_then(|op| op.get()),
        None => a.ConnectAsync(&net, kind).and_then(|op| op.get()),
    };
    match result.and_then(|r| r.ConnectionStatus()) {
        Ok(WiFiConnectionStatus::Success) => "ok".into(),
        Ok(WiFiConnectionStatus::InvalidCredential) if password.is_none() => "need_password".into(),
        Ok(WiFiConnectionStatus::InvalidCredential) => crate::i18n::t("Senha incorreta", "Wrong password").into(),
        Ok(WiFiConnectionStatus::NetworkNotAvailable) => crate::i18n::t("Rede fora de alcance", "Network out of range").into(),
        Ok(WiFiConnectionStatus::Timeout) => crate::i18n::t("A rede não respondeu", "The network didn't respond").into(),
        Ok(WiFiConnectionStatus::AccessRevoked) => crate::i18n::t("Acesso ao Wi-Fi negado pelo Windows", "Windows denied Wi-Fi access").into(),
        Ok(WiFiConnectionStatus::UnsupportedAuthenticationProtocol) => crate::i18n::t("Tipo de segurança não suportado", "Security type not supported").into(),
        Ok(_) => crate::i18n::t("Não foi possível conectar", "Couldn't connect").into(),
        Err(e) => format!("{} ({})", crate::i18n::t("Não foi possível conectar", "Couldn't connect"), e.message()),
    }
}

pub fn wifi_disconnect() {
    if let Some(a) = adapter() {
        let _ = a.Disconnect();
    }
}

// ---------------------------------------------------------------------------
// Bluetooth
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
pub struct BtDevice {
    pub name: String,
    /// mouse, keyboard, headset, phone, gamepad, computer, other
    pub kind: &'static str,
    pub connected: bool,
    /// Bateria (quando o aparelho informa).
    pub battery: Option<u8>,
}

fn kind_from_class(raw: u32, major: BluetoothMajorClass, name: &str) -> &'static str {
    let n = name.to_lowercase();
    if major == BluetoothMajorClass::AudioVideo {
        return "headset";
    }
    if major == BluetoothMajorClass::Phone {
        return "phone";
    }
    if major == BluetoothMajorClass::Computer {
        return "computer";
    }
    if major == BluetoothMajorClass::Peripheral {
        // Bits 6-7 da subclasse: 01 teclado, 10 apontador (mouse), 11 os dois.
        return match (raw >> 6) & 0b11 {
            0b01 => "keyboard",
            0b10 => "mouse",
            _ if n.contains("controller") || n.contains("gamepad") => "gamepad",
            _ => "keyboard",
        };
    }
    guess_kind(&n)
}

fn guess_kind(n: &str) -> &'static str {
    if n.contains("mouse") || n.contains("mx ") {
        "mouse"
    } else if n.contains("keyboard") || n.contains("teclado") || n.contains("keys") {
        "keyboard"
    } else if n.contains("buds") || n.contains("airpods") || n.contains("headset") || n.contains("fone") || n.contains("wh-") || n.contains("jbl") {
        "headset"
    } else if n.contains("iphone") || n.contains("galaxy") || n.contains("phone") || n.contains("pixel") {
        "phone"
    } else if n.contains("controller") || n.contains("gamepad") {
        "gamepad"
    } else {
        "other"
    }
}

/// Aparelhos pareados (classicos e Bluetooth LE), conectados primeiro.
pub fn bt_devices() -> Vec<BtDevice> {
    let batteries: HashMap<String, u8> = crate::devices::devices()
        .into_iter()
        .filter_map(|d| Some((d.name.to_lowercase(), d.percent?)))
        .collect();
    let mut out: Vec<BtDevice> = Vec::new();

    let find = |selector: windows::core::Result<HSTRING>| -> Vec<DeviceInformation> {
        selector
            .and_then(|s| DeviceInformation::FindAllAsyncAqsFilter(&s))
            .and_then(|op| op.get())
            .map(|c| c.into_iter().collect())
            .unwrap_or_default()
    };

    for info in find(BluetoothDevice::GetDeviceSelectorFromPairingState(true)) {
        let Ok(id) = info.Id() else { continue };
        let name = info.Name().map(|s| s.to_string()).unwrap_or_default();
        let Some(dev) = BluetoothDevice::FromIdAsync(&id).and_then(|op| op.get()).ok() else {
            continue;
        };
        let connected = dev.ConnectionStatus().map(|s| s == BluetoothConnectionStatus::Connected).unwrap_or(false);
        let kind = dev
            .ClassOfDevice()
            .and_then(|c| Ok((c.RawValue()?, c.MajorClass()?)))
            .map(|(raw, major)| kind_from_class(raw, major, &name))
            .unwrap_or_else(|_| guess_kind(&name.to_lowercase()));
        out.push(BtDevice { battery: batteries.get(&name.to_lowercase()).copied(), name, kind, connected });
    }

    for info in find(BluetoothLEDevice::GetDeviceSelectorFromPairingState(true)) {
        let Ok(id) = info.Id() else { continue };
        let name = info.Name().map(|s| s.to_string()).unwrap_or_default();
        // O mesmo aparelho pode aparecer como classico e como LE: fica um so.
        if name.is_empty() || out.iter().any(|d| d.name == name) {
            continue;
        }
        let Some(dev) = BluetoothLEDevice::FromIdAsync(&id).and_then(|op| op.get()).ok() else {
            continue;
        };
        let connected = dev.ConnectionStatus().map(|s| s == BluetoothConnectionStatus::Connected).unwrap_or(false);
        // Aparencia BLE: categoria 15 = HID (1 teclado, 2 mouse, 3 joystick, 4 gamepad).
        let kind = dev
            .Appearance()
            .and_then(|a| Ok((a.Category()?, a.SubCategory()?)))
            .map(|(cat, sub)| match (cat, sub) {
                (15, 1) => "keyboard",
                (15, 2) => "mouse",
                (15, 3) | (15, 4) => "gamepad",
                (1, _) => "phone",
                (2, _) => "computer",
                (37, _) | (65, _) => "headset",
                _ => guess_kind(&name.to_lowercase()),
            })
            .unwrap_or_else(|_| guess_kind(&name.to_lowercase()));
        out.push(BtDevice { battery: batteries.get(&name.to_lowercase()).copied(), name, kind, connected });
    }

    out.sort_by(|a, b| b.connected.cmp(&a.connected).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    out
}

#[cfg(test)]
mod tests {
    #[test]
    #[ignore]
    fn net_probe() {
        crate::extras::init_mta();
        println!("{:#?}", super::wifi_state(true));
        println!("{:#?}", super::bt_devices());
    }
}


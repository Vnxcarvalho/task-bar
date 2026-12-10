//! Bateria dos aparelhos conectados (widget "Dispositivos").
//!
//! Duas fontes:
//! - Logitech (receptor Unifying/Bolt/LIGHTSPEED ou cabo): o Windows nao sabe a bateria
//!   desses aparelhos, entao perguntamos direto ao aparelho pelo protocolo HID++ 2.0
//!   da Logitech (o mesmo que o G HUB/Options+ e o Solaar usam).
//! - Bluetooth: o proprio Windows guarda a bateria numa propriedade do aparelho
//!   (a mesma que aparece em Configuracoes > Bluetooth).
//!
//! A leitura roda numa thread propria a cada 60 s e o resultado fica em `DEVICES`.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use hidapi::{HidApi, HidDevice};
use serde::Serialize;
use windows::core::{GUID, PCWSTR};
use windows::Win32::Devices::DeviceAndDriverInstallation::{
    CM_Get_DevNode_PropertyW, CM_Get_Device_ID_ListW, CM_Get_Device_ID_List_SizeW,
    CM_Locate_DevNodeW, CM_GETIDLIST_FILTER_PRESENT, CM_LOCATE_DEVNODE_NORMAL, CR_SUCCESS,
};
use windows::Win32::Devices::Properties::DEVPROPTYPE;
use windows::Win32::Foundation::DEVPROPKEY;

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct DeviceBattery {
    pub name: String,
    /// mouse, keyboard, headset, phone, gamepad, other
    pub kind: &'static str,
    /// 0-100. Alguns aparelhos so informam um nivel (`level`), sem porcentagem.
    pub percent: Option<u8>,
    /// full, good, low, critical (quando nao ha porcentagem)
    pub level: Option<&'static str>,
    pub charging: bool,
    /// Aparelho dormindo/desligado: e a ultima leitura conhecida.
    pub stale: bool,
}

static DEVICES: Mutex<Vec<DeviceBattery>> = Mutex::new(Vec::new());
static GATE: std::sync::LazyLock<(Mutex<bool>, std::sync::Condvar)> =
    std::sync::LazyLock::new(|| (Mutex::new(false), std::sync::Condvar::new()));

/// Liga/desliga a leitura de baterias USB/Bluetooth. Quando desligado, a thread dorme em
/// `Condvar` no kernel (0 acordadas/minuto, 0% CPU e 0 handles HID); ao ligar, acorda na hora.
pub fn set_enabled(on: bool) {
    let (lock, cv) = &*GATE;
    let mut g = lock.lock().unwrap();
    if *g != on {
        *g = on;
        if on {
            cv.notify_one();
        }
    }
}

/// Por quanto tempo um aparelho Logitech que parou de responder (o mouse dorme
/// depois de alguns minutos parado) continua na lista com a ultima leitura.
const KEEP_STALE: Duration = Duration::from_secs(30 * 60);
const INTERVAL: Duration = Duration::from_secs(60);

/// Ultima leitura (vazia ate a primeira terminar).
pub fn devices() -> Vec<DeviceBattery> {
    DEVICES.lock().unwrap().clone()
}

/// Comeca a ler as baterias em segundo plano (dorme no kernel sem abrir HID nem Bluetooth enquanto desativado).
pub fn start() {
    std::thread::spawn(|| {
        let mut api: Option<HidApi> = None;
        // nome -> (ultima leitura, quando)
        let mut last_seen: HashMap<String, (DeviceBattery, Instant)> = HashMap::new();
        loop {
            {
                let (lock, cv) = &*GATE;
                let mut g = lock.lock().unwrap();
                while !*g {
                    g = cv.wait(g).unwrap();
                }
            }
            if api.is_none() {
                api = HidApi::new().ok();
            }
            let mut list = Vec::new();
            if let Some(api) = api.as_mut() {
                let _ = api.refresh_devices();
                let now = Instant::now();
                for d in logitech(api) {
                    last_seen.insert(d.name.clone(), (d, now));
                }
                last_seen.retain(|_, (_, t)| now.duration_since(*t) < KEEP_STALE);
                let mut lg: Vec<_> = last_seen
                    .values()
                    .map(|(d, t)| DeviceBattery { stale: *t != now, ..d.clone() })
                    .collect();
                lg.sort_by(|a, b| a.name.cmp(&b.name));
                list.extend(lg);
            }
            let seen: HashSet<String> = list.iter().map(|d| d.name.to_lowercase()).collect();
            list.extend(
                bluetooth()
                    .into_iter()
                    .filter(|d| !seen.contains(&d.name.to_lowercase())),
            );
            *DEVICES.lock().unwrap() = list;
            std::thread::sleep(INTERVAL);
        }
    });
}

// ---------------------------------------------------------------------------
// Logitech HID++ 2.0
// ---------------------------------------------------------------------------

const LOGITECH: u16 = 0x046d;
const SHORT: u8 = 0x10;
const LONG: u8 = 0x11;
const LONG_LEN: usize = 20;
/// Identifica nossas respostas (os 4 bits baixos do byte de funcao).
const SWID: u8 = 0x0a;
/// O aparelho sem fio pode levar mais de 400 ms para responder.
const TIMEOUT: Duration = Duration::from_millis(1200);

const F_DEVICE_NAME: u16 = 0x0005;
const F_BATTERY_STATUS: u16 = 0x1000;
const F_BATTERY_VOLTAGE: u16 = 0x1001;
const F_UNIFIED_BATTERY: u16 = 0x1004;

/// Um receptor (ou aparelho com cabo). No Windows cada tamanho de mensagem HID++ e uma
/// colecao HID separada: as respostas vem na "longa", mas os erros de "aparelho nao
/// encontrado" (HID++ 1.0) vem na "curta".
struct Receiver {
    long: HidDevice,
    short: Option<HidDevice>,
}

/// Todos os aparelhos Logitech com bateria, de todos os receptores/cabos.
fn logitech(api: &HidApi) -> Vec<DeviceBattery> {
    let hidpp: Vec<_> = api
        .device_list()
        .filter(|i| i.vendor_id() == LOGITECH && i.usage_page() == 0xff00)
        .collect();
    let mut out = Vec::new();
    for long in hidpp.iter().filter(|i| i.usage() == 0x0002) {
        let Ok(long_dev) = long.open_device(api) else { continue };
        // A colecao curta do mesmo aparelho/interface.
        let short = hidpp
            .iter()
            .find(|i| {
                i.usage() == 0x0001
                    && i.product_id() == long.product_id()
                    && i.interface_number() == long.interface_number()
                    && i.serial_number() == long.serial_number()
            })
            .and_then(|i| i.open_device(api).ok());
        let r = Receiver { long: long_dev, short };
        // Receptor: aparelhos nos indices 1-6. Cabo/Bluetooth direto: indice 0xFF.
        let mut found = false;
        for idx in 1..=6u8 {
            if let Some(d) = query_device(&r, idx) {
                out.push(d);
                found = true;
            }
        }
        if !found {
            out.extend(query_device(&r, 0xff));
        }
    }
    out
}

impl Receiver {
    /// Manda um pedido HID++ 2.0 e espera a resposta (ignora notificacoes no meio).
    fn request(&self, idx: u8, feature: u8, func: u8, params: &[u8]) -> Option<[u8; 16]> {
        let mut msg = [0u8; LONG_LEN];
        msg[0] = LONG;
        msg[1] = idx;
        msg[2] = feature;
        msg[3] = (func << 4) | SWID;
        msg[4..4 + params.len()].copy_from_slice(params);
        // Descarta respostas atrasadas de pedidos anteriores.
        let mut buf = [0u8; 64];
        while self.long.read_timeout(&mut buf, 0).is_ok_and(|n| n > 0) {}
        if let Some(s) = &self.short {
            while s.read_timeout(&mut buf, 0).is_ok_and(|n| n > 0) {}
        }
        self.long.write(&msg).ok()?;

        let deadline = Instant::now() + TIMEOUT;
        loop {
            let left = deadline.checked_duration_since(Instant::now())?;
            let wait = left.as_millis().clamp(1, 25) as i32;
            if let Some(s) = &self.short {
                // Erro HID++ 1.0 (indice vazio, aparelho desligado): [0x10, idx, 0x8F, ...]
                let n = s.read_timeout(&mut buf, 0).unwrap_or(0);
                if n >= 4 && buf[0] == SHORT && buf[1] == idx && buf[2] == 0x8f {
                    return None;
                }
            }
            let n = self.long.read_timeout(&mut buf, wait).ok()?;
            if n < 7 || buf[0] != LONG || buf[1] != idx {
                continue;
            }
            // Erro HID++ 2.0: [0x11, idx, 0xFF, feature, func|swid, codigo]
            if buf[2] == 0xff && buf[3] == feature && buf[4] == msg[3] {
                return None;
            }
            if buf[2] == 0x8f {
                return None;
            }
            if buf[2] == feature && buf[3] == msg[3] && n >= LONG_LEN {
                let mut p = [0u8; 16];
                p.copy_from_slice(&buf[4..20]);
                return Some(p);
            }
        }
    }
}

/// Indice de uma funcionalidade no aparelho (0 = nao tem).
fn feature_index(r: &Receiver, idx: u8, feature: u16) -> Option<u8> {
    let p = r.request(idx, 0x00, 0, &feature.to_be_bytes())?;
    (p[0] != 0).then_some(p[0])
}

fn query_device(r: &Receiver, idx: u8) -> Option<DeviceBattery> {
    // Root.GetProtocolVersion: so aparelhos HID++ 2.0 ligados respondem, devolvendo o
    // byte de "ping" que mandamos. A primeira mensagem depois de abrir o receptor costuma
    // se perder (ele esta acordando): tenta de novo uma vez.
    let ping = || r.request(idx, 0x00, 1, &[0, 0, 0x5a]);
    let p = ping().or_else(ping)?;
    if p[0] < 2 || p[2] != 0x5a {
        return None;
    }

    let (percent, level, charging) = battery(r, idx)?;
    let (name, kind) = name_and_kind(r, idx).unwrap_or_else(|| ("Logitech".into(), "other"));
    Some(DeviceBattery { name, kind, percent, level, charging, stale: false })
}

fn battery(r: &Receiver, idx: u8) -> Option<(Option<u8>, Option<&'static str>, bool)> {
    if let Some(f) = feature_index(r, idx, F_UNIFIED_BATTERY) {
        // get_status: [porcentagem, nivel, estado da carga, energia externa]
        let p = r.request(idx, f, 1, &[])?;
        let level = match p[1] {
            l if l & 8 != 0 => Some("full"),
            l if l & 4 != 0 => Some("good"),
            l if l & 2 != 0 => Some("low"),
            l if l & 1 != 0 => Some("critical"),
            _ => None,
        };
        let percent = (p[0] > 0 && p[0] <= 100).then_some(p[0]);
        return Some((percent, level, matches!(p[2], 1 | 2)));
    }
    if let Some(f) = feature_index(r, idx, F_BATTERY_STATUS) {
        // GetBatteryLevelStatus: [porcentagem, proximo nivel, estado]
        let p = r.request(idx, f, 0, &[])?;
        let percent = (p[0] > 0 && p[0] <= 100).then_some(p[0]);
        return Some((percent, None, matches!(p[2], 1 | 2 | 4)));
    }
    if let Some(f) = feature_index(r, idx, F_BATTERY_VOLTAGE) {
        // GetBatteryInfo: [tensao mV (2 bytes), flags]. Bit 7 = carregando.
        let p = r.request(idx, f, 0, &[])?;
        let mv = u16::from_be_bytes([p[0], p[1]]);
        return Some((Some(voltage_percent(mv)), None, p[2] & 0x80 != 0));
    }
    None
}

/// Estimativa da carga de uma bateria de litio pela tensao (curva usada pelo Solaar).
fn voltage_percent(mv: u16) -> u8 {
    const CURVE: [(u16, u8); 13] = [
        (4186, 100), (4067, 90), (3989, 80), (3922, 70), (3859, 60), (3811, 50), (3778, 40),
        (3751, 30), (3717, 20), (3671, 10), (3646, 5), (3579, 2), (3500, 0),
    ];
    if mv >= CURVE[0].0 {
        return 100;
    }
    for w in CURVE.windows(2) {
        let ((hi_v, hi_p), (lo_v, lo_p)) = (w[0], w[1]);
        if mv >= lo_v {
            let t = (mv - lo_v) as f32 / (hi_v - lo_v) as f32;
            return (lo_p as f32 + t * (hi_p - lo_p) as f32).round() as u8;
        }
    }
    0
}

fn name_and_kind(r: &Receiver, idx: u8) -> Option<(String, &'static str)> {
    let f = feature_index(r, idx, F_DEVICE_NAME)?;
    let len = r.request(idx, f, 0, &[])?[0] as usize;
    let mut name = Vec::new();
    while name.len() < len {
        let p = r.request(idx, f, 1, &[name.len() as u8])?;
        let take = (len - name.len()).min(16);
        name.extend_from_slice(&p[..take]);
    }
    let name = String::from_utf8_lossy(&name).trim_end_matches('\0').trim().to_string();
    let kind = match r.request(idx, f, 2, &[]).map(|p| p[0]) {
        Some(0) | Some(2) => "keyboard",
        Some(3) | Some(4) | Some(5) => "mouse",
        Some(8) => "headset",
        Some(10) => "gamepad",
        _ => "other",
    };
    Some((name, kind))
}

// ---------------------------------------------------------------------------
// Bluetooth (bateria que o Windows ja conhece)
// ---------------------------------------------------------------------------

const fn key(fmtid: u128, pid: u32) -> DEVPROPKEY {
    DEVPROPKEY { fmtid: GUID::from_u128(fmtid), pid }
}

/// Bateria em % (DEVPKEY_Bluetooth_Battery, nao documentada mas estavel desde o Win10).
const BATTERY: DEVPROPKEY = key(0x104ea319_6ee2_4701_bd47_8ddbf425bbe5, 2);
const FRIENDLY_NAME: DEVPROPKEY = key(0xa45c254e_df1c_4efd_8020_67d146a850e0, 14);
const DEVICE_DESC: DEVPROPKEY = key(0xa45c254e_df1c_4efd_8020_67d146a850e0, 2);
/// O aparelho fisico: todos os nos dele (um por servico) tem o mesmo.
const CONTAINER_ID: DEVPROPKEY = key(0x8c7ed206_3f8a_4827_b3ab_ae9e1faefc6c, 2);
/// Classe do aparelho Bluetooth (classico): telefone, audio, periferico...
const CLASS_OF_DEVICE: DEVPROPKEY = key(0x2bd67d8b_8beb_48d5_87e0_6cda3428040a, 10);

struct BtNode {
    battery: u8,
    name: String,
    cod: Option<u32>,
    /// No do aparelho (BTHENUM\Dev_..., BTHLE\Dev_...) e nao de um servico dele.
    is_device: bool,
}

fn bluetooth() -> Vec<DeviceBattery> {
    // Agrupa por aparelho fisico (um celular aparece como varios nos, com valores que
    // podem diferir: o do no do aparelho e o que o Windows mostra).
    let mut by_container: Vec<(Vec<u8>, BtNode)> = Vec::new();
    for id in present_device_ids() {
        let up = id.to_uppercase();
        if !(up.starts_with("BTHENUM\\") || up.starts_with("BTHLE\\") || up.starts_with("BTHLEDEVICE\\")) {
            continue;
        }
        let Some(inst) = locate(&id) else { continue };
        let Some(battery) = prop(inst, &BATTERY).and_then(|v| v.first().copied()) else { continue };
        if battery > 100 {
            continue;
        }
        let node = BtNode {
            battery,
            name: prop_string(inst, &FRIENDLY_NAME)
                .or_else(|| prop_string(inst, &DEVICE_DESC))
                .unwrap_or_else(|| "Bluetooth".into()),
            cod: prop(inst, &CLASS_OF_DEVICE)
                .filter(|v| v.len() >= 4)
                .map(|v| u32::from_le_bytes([v[0], v[1], v[2], v[3]])),
            is_device: up.split('\\').nth(1).is_some_and(|s| s.starts_with("DEV_")),
        };
        let container = prop(inst, &CONTAINER_ID).unwrap_or_else(|| id.into_bytes());
        match by_container.iter_mut().find(|(c, _)| *c == container) {
            Some((_, cur)) => {
                if node.is_device && !cur.is_device {
                    let cod = cur.cod.or(node.cod);
                    *cur = BtNode { cod, ..node };
                } else if cur.cod.is_none() {
                    cur.cod = node.cod;
                }
            }
            None => by_container.push((container, node)),
        }
    }
    by_container
        .into_iter()
        .map(|(_, n)| DeviceBattery {
            kind: kind_from_cod(n.cod).unwrap_or_else(|| kind_from_name(&n.name)),
            name: n.name,
            percent: Some(n.battery),
            level: None,
            charging: false,
            stale: false,
        })
        .collect()
}

fn kind_from_cod(cod: Option<u32>) -> Option<&'static str> {
    let cod = cod?;
    match (cod >> 8) & 0x1f {
        2 => Some("phone"),
        4 => Some("headset"),
        5 => match (cod >> 6) & 0x3 {
            1 => Some("keyboard"),
            2 | 3 => Some("mouse"),
            _ if matches!((cod >> 2) & 0xf, 1 | 2) => Some("gamepad"),
            _ => Some("other"),
        },
        _ => None,
    }
}

fn kind_from_name(name: &str) -> &'static str {
    let n = name.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| n.contains(w));
    if has(&["iphone", "galaxy", "pixel", "phone", "celular", "redmi", "motorola"]) {
        "phone"
    } else if has(&["buds", "airpods", "headset", "headphone", "fone", "wh-", "wf-", "jbl", "earbuds"]) {
        "headset"
    } else if has(&["mouse", "mx master", "mx anywhere"]) {
        "mouse"
    } else if has(&["keyboard", "teclado", "keys"]) {
        "keyboard"
    } else if has(&["controller", "gamepad", "xbox", "dualsense", "dualshock"]) {
        "gamepad"
    } else {
        "other"
    }
}

fn present_device_ids() -> Vec<String> {
    unsafe {
        let mut len = 0u32;
        if CM_Get_Device_ID_List_SizeW(&mut len, PCWSTR::null(), CM_GETIDLIST_FILTER_PRESENT) != CR_SUCCESS {
            return Vec::new();
        }
        let mut buf = vec![0u16; len as usize];
        if CM_Get_Device_ID_ListW(PCWSTR::null(), &mut buf, CM_GETIDLIST_FILTER_PRESENT) != CR_SUCCESS {
            return Vec::new();
        }
        buf.split(|&c| c == 0)
            .filter(|s| !s.is_empty())
            .map(String::from_utf16_lossy)
            .collect()
    }
}

fn locate(id: &str) -> Option<u32> {
    let w: Vec<u16> = id.encode_utf16().chain(Some(0)).collect();
    let mut inst = 0u32;
    let r = unsafe { CM_Locate_DevNodeW(&mut inst, PCWSTR(w.as_ptr()), CM_LOCATE_DEVNODE_NORMAL) };
    (r == CR_SUCCESS).then_some(inst)
}

fn prop(inst: u32, key: &DEVPROPKEY) -> Option<Vec<u8>> {
    unsafe {
        let mut ty = DEVPROPTYPE(0);
        let mut size = 0u32;
        let _ = CM_Get_DevNode_PropertyW(inst, key, &mut ty, None, &mut size, 0);
        if size == 0 {
            return None;
        }
        let mut buf = vec![0u8; size as usize];
        let r = CM_Get_DevNode_PropertyW(inst, key, &mut ty, Some(buf.as_mut_ptr()), &mut size, 0);
        (r == CR_SUCCESS).then_some(buf)
    }
}

fn prop_string(inst: u32, key: &DEVPROPKEY) -> Option<String> {
    let b = prop(inst, key)?;
    let w: Vec<u16> = b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    let s = String::from_utf16_lossy(&w).trim_end_matches('\0').trim().to_string();
    (!s.is_empty()).then_some(s)
}

#[cfg(test)]
mod tests {
    /// Diagnostico manual: `cargo test devices_probe -- --nocapture --ignored`
    #[test]
    #[ignore]
    fn devices_probe() {
        let api = hidapi::HidApi::new().unwrap();
        let t = std::time::Instant::now();
        println!("logitech: {:#?} ({:?})", super::logitech(&api), t.elapsed());
        println!("bluetooth: {:#?}", super::bluetooth());
    }
}


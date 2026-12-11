//! Bateria dos aparelhos conectados (widget "Dispositivos").
//!
//! Fontes:
//! - Logitech (receptor Unifying/Bolt/LIGHTSPEED ou cabo): o Windows nao sabe a bateria
//!   desses aparelhos, entao perguntamos direto ao aparelho pelo protocolo HID++ 2.0
//!   da Logitech (o mesmo que o G HUB/Options+ e o Solaar usam).
//! - HID padrao (qualquer marca, cabo ou receptor 2,4 GHz): aparelhos que descrevem a
//!   bateria no proprio descritor HID ("Battery Strength" ou "Battery System").
//! - Receptores 2,4 GHz da MCHOSE (headsets V9/S9/G9): canal proprio da marca.
//! - Bluetooth: o proprio Windows guarda a bateria numa propriedade do aparelho
//!   (a mesma que aparece em Configuracoes > Bluetooth).
//!
//! O mesmo aparelho vindo de duas fontes aparece uma vez so (pelo nome).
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
        let mut hid = HidSources::default();
        loop {
            {
                let (lock, cv) = &*GATE;
                let mut g = lock.lock().unwrap();
                if !*g {
                    // Desativado: nenhum aparelho HID fica aberto.
                    hid.release();
                }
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
                let seen: HashSet<String> = list.iter().map(|d| d.name.to_lowercase()).collect();
                list.extend(
                    hid.scan(api)
                        .into_iter()
                        .filter(|d| !seen.contains(&d.name.to_lowercase())),
                );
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
// HID: bateria pelo padrao (qualquer marca) e receptores MCHOSE 2,4 GHz
// ---------------------------------------------------------------------------

const MCHOSE: u16 = 0x291d;
/// Colecao do receptor MCHOSE por onde a bateria chega (relatorio 0x55).
const MCHOSE_PAGE: u16 = 0xff90;
const MCHOSE_REPORT: u8 = 0x55;
const MCHOSE_BATTERY: u8 = 0x65;
/// Pedir a bateria ao headset a cada leitura (60 s): o mesmo pedido que o MCHOSE HUB manda
/// (relatorio 0x55 com "65 01"), so de consulta. Autorizado pelo usuario em 11/12/2026; e o
/// unico comando que o Dockia manda ao receptor. Alem dele, escutamos os avisos que o
/// headset manda sozinho quando a bateria muda.
const MCHOSE_ASK: bool = true;
/// Sem resposta tantas vezes seguidas (headset desligado ou longe): pergunta mais devagar.
const MCHOSE_MAX_FAILS: u32 = 3;
const MCHOSE_SLOW_ASK: Duration = Duration::from_secs(5 * 60);

/// Onde fica a bateria num relatorio HID: "Battery Strength" (pagina 0x06, uso 0x20) ou o
/// estado de carga da pagina "Battery System" (0x85, usos 0x64/0x65).
#[derive(Clone, Copy, Debug, PartialEq)]
struct BatField {
    report_id: u8,
    /// Relatorio de "feature" (pedido ao aparelho, so leitura) ou de entrada.
    feature: bool,
    /// Bits contados a partir do primeiro byte depois do report id.
    bit_offset: u32,
    bit_size: u32,
    min: i32,
    max: i32,
}

#[derive(Clone, Copy, Default)]
struct Globals {
    page: u32,
    size: u32,
    count: u32,
    min: i32,
    max: i32,
    max_raw: u32,
    report_id: u8,
}

fn is_battery_usage(u: u32) -> bool {
    u == (0x06 << 16 | 0x20) || u == (0x85 << 16 | 0x64) || u == (0x85 << 16 | 0x65)
}

/// Le o descritor HID e acha o primeiro campo de bateria (entrada ou feature).
fn battery_field(desc: &[u8]) -> Option<BatField> {
    let mut g = Globals::default();
    let mut stack: Vec<Globals> = Vec::new();
    // Usos locais do proximo item principal: (pagina << 16) | uso.
    let mut usages: Vec<u32> = Vec::new();
    let (mut umin, mut umax) = (None::<u32>, None::<u32>);
    // Bits ja ocupados em cada relatorio: (tipo do item, report id).
    let mut offsets: HashMap<(u8, u8), u32> = HashMap::new();
    let mut i = 0;
    while i < desc.len() {
        let b = desc[i];
        if b == 0xfe {
            // Item longo (raro): [0xfe, tamanho, tag, dados...]
            i += 3 + *desc.get(i + 1)? as usize;
            continue;
        }
        let n = match b & 3 {
            3 => 4,
            s => s as usize,
        };
        let data = desc.get(i + 1..i + 1 + n)?;
        i += 1 + n;
        let raw = data.iter().rev().fold(0u32, |v, &x| (v << 8) | x as u32);
        let signed = if n > 0 && n < 4 && (raw >> (8 * n - 1)) & 1 == 1 {
            (raw | (!0u32 << (8 * n))) as i32
        } else {
            raw as i32
        };
        // Uso de 4 bytes ja traz a pagina; os menores usam a pagina atual.
        let usage = if n == 4 { raw } else { (g.page << 16) | raw };
        match ((b >> 2) & 3, b >> 4) {
            (1, 0x0) => g.page = raw,
            (1, 0x1) => g.min = signed,
            (1, 0x2) => {
                g.max = signed;
                g.max_raw = raw;
            }
            (1, 0x7) => g.size = raw,
            (1, 0x8) => g.report_id = raw as u8,
            (1, 0x9) => g.count = raw,
            (1, 0xa) => stack.push(g),
            (1, 0xb) => g = stack.pop().unwrap_or(g),
            (2, 0x0) => usages.push(usage),
            (2, 0x1) => umin = Some(usage),
            (2, 0x2) => umax = Some(usage),
            (0, tag) => {
                if matches!(tag, 0x8 | 0x9 | 0xb) {
                    if let (Some(a), Some(z)) = (umin, umax) {
                        usages.extend(a..=z.min(a.saturating_add(255)));
                    }
                    let key = (tag, g.report_id);
                    let start = *offsets.get(&key).unwrap_or(&0);
                    let constant = raw & 1 != 0;
                    let variable = raw & 2 != 0;
                    if tag != 0x9 && !constant && variable && (1..=32).contains(&g.size) {
                        for k in 0..g.count.min(256) {
                            let Some(&u) = usages.get(k as usize).or(usages.last()) else { break };
                            if is_battery_usage(u) {
                                // Maximo de 1 byte como 0xFF quer dizer 255, nao -1.
                                let max = if g.max < g.min { g.max_raw as i32 } else { g.max };
                                return Some(BatField {
                                    report_id: g.report_id,
                                    feature: tag == 0xb,
                                    bit_offset: start.saturating_add(k * g.size),
                                    bit_size: g.size,
                                    min: g.min,
                                    max,
                                });
                            }
                        }
                    }
                    offsets.insert(key, start.saturating_add(g.size.saturating_mul(g.count)));
                }
                usages.clear();
                umin = None;
                umax = None;
            }
            _ => {}
        }
    }
    None
}

/// `size` bits a partir do bit `off` (little-endian, como no HID).
fn bits(data: &[u8], off: u32, size: u32) -> Option<u32> {
    let mut v = 0u32;
    for k in 0..size {
        let bit = off + k;
        if (data.get((bit / 8) as usize)? >> (bit % 8)) & 1 == 1 {
            v |= 1 << k;
        }
    }
    Some(v)
}

/// Converte o valor do campo em porcentagem pela faixa que o aparelho declara.
fn field_percent(f: &BatField, data: &[u8]) -> Option<u8> {
    let raw = bits(data, f.bit_offset, f.bit_size)?;
    let v = if f.min < 0 && f.bit_size < 32 && (raw >> (f.bit_size - 1)) & 1 == 1 {
        (raw | (!0u32 << f.bit_size)) as i32
    } else {
        raw as i32
    };
    let p = if f.max > f.min {
        (v as i64 - f.min as i64) * 100 / (f.max as i64 - f.min as i64)
    } else {
        v as i64
    };
    (0..=100).contains(&p).then_some(p as u8)
}

/// Ultima bateria lida de uma colecao HID.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Reading {
    percent: Option<u8>,
    charging: bool,
    sleeping: bool,
}

/// Aviso de bateria do receptor MCHOSE: [0x55, 0x65, porcentagem, estado].
/// Estado: 2 descarregando, 3 carregando, 4 cheia (ainda no carregador), 0x1A headset
/// dormindo/desligado.
fn parse_mchose(buf: &[u8]) -> Option<Reading> {
    if buf.len() < 4 || buf[0] != MCHOSE_REPORT || buf[1] != MCHOSE_BATTERY {
        return None;
    }
    let sleeping = buf[3] == 0x1a;
    Some(Reading {
        percent: (!sleeping && buf[2] <= 100).then_some(buf[2]),
        charging: matches!(buf[3], 3 | 4),
        sleeping,
    })
}

/// Colecoes HID com bateria (fora Logitech, que tem leitura propria). Guarda o que nao
/// muda entre leituras (o descritor) e os aparelhos que precisam ficar abertos para os
/// avisos de bateria nao se perderem (o Windows guarda os relatorios numa fila).
#[derive(Default)]
struct HidSources {
    /// Caminho da colecao -> campo de bateria (None = sem bateria). Lido uma vez.
    fields: HashMap<String, Option<BatField>>,
    /// Colecoes abertas entre uma leitura e outra.
    held: HashMap<String, HidDevice>,
    /// Ultima bateria conhecida de cada colecao.
    last: HashMap<String, Reading>,
    /// Receptor MCHOSE: consultas seguidas sem resposta e quando perguntar de novo.
    ask_fail: HashMap<String, (u32, Instant)>,
}

impl HidSources {
    fn release(&mut self) {
        self.held.clear();
    }

    fn scan(&mut self, api: &HidApi) -> Vec<DeviceBattery> {
        let list: Vec<_> = api.device_list().collect();
        let path_of = |d: &hidapi::DeviceInfo| d.path().to_string_lossy().into_owned();
        let present: HashSet<String> = list.iter().map(|d| path_of(d)).collect();
        self.fields.retain(|p, _| present.contains(p));
        self.held.retain(|p, _| present.contains(p));
        self.last.retain(|p, _| present.contains(p));
        self.ask_fail.retain(|p, _| present.contains(p));

        // Todas as colecoes de cada aparelho fisico (para saber o tipo: mouse, headset...).
        let device_key = |d: &hidapi::DeviceInfo| {
            (d.vendor_id(), d.product_id(), d.serial_number().unwrap_or("").to_string())
        };
        let mut usages: HashMap<(u16, u16, String), Vec<(u16, u16)>> = HashMap::new();
        for d in &list {
            usages.entry(device_key(d)).or_default().push((d.usage_page(), d.usage()));
        }

        let mut out: Vec<((u16, u16, String), DeviceBattery)> = Vec::new();
        for d in &list {
            if d.vendor_id() == LOGITECH {
                continue; // HID++ ja cobre
            }
            let path = path_of(d);
            let reading = if d.vendor_id() == MCHOSE && d.usage_page() == MCHOSE_PAGE {
                // A consulta de bateria e de headset: so vai para receptor de headset.
                let all = usages.get(&device_key(d)).map(Vec::as_slice).unwrap_or(&[]);
                let headset = hid_kind(d.product_string().unwrap_or(""), all) == "headset";
                Some(self.mchose(api, d, &path, MCHOSE_ASK && headset))
            } else {
                let field = *self
                    .fields
                    .entry(path.clone())
                    .or_insert_with(|| {
                        let dev = d.open_device(api).ok()?;
                        let mut desc = [0u8; 4096];
                        let n = dev.get_report_descriptor(&mut desc).ok()?;
                        battery_field(&desc[..n])
                    });
                field.map(|f| self.standard(api, d, &path, &f))
            };
            let Some(r) = reading else { continue };
            let key = device_key(d);
            if out.iter().any(|(k, _)| *k == key) {
                continue; // outra colecao do mesmo aparelho
            }
            let name = d
                .product_string()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "USB".into());
            let kind = hid_kind(&name, usages.get(&key).map(Vec::as_slice).unwrap_or(&[]));
            out.push((
                key,
                DeviceBattery {
                    name,
                    kind,
                    percent: r.percent,
                    level: None,
                    charging: r.charging,
                    stale: r.sleeping,
                },
            ));
        }
        out.into_iter().map(|(_, d)| d).collect()
    }

    /// Bateria pelo descritor padrao: feature e pedida ao aparelho (so leitura); entrada
    /// vem da fila de relatorios (o aparelho fica aberto entre uma leitura e outra).
    fn standard(&mut self, api: &HidApi, d: &hidapi::DeviceInfo, path: &str, f: &BatField) -> Reading {
        let mut buf = [0u8; 513];
        buf[0] = f.report_id;
        // So "feature" pode ser pedido no Windows (a hidapi daqui nao tem GetInputReport).
        let asked = f.feature.then(|| d.open_device(api).ok()).flatten().and_then(|dev| {
            let n = dev.get_feature_report(&mut buf).ok()?;
            field_percent(f, buf.get(1..n)?)
        });
        let mut r = self.last.get(path).copied().unwrap_or(Reading { percent: None, charging: false, sleeping: false });
        if asked.is_some() {
            r.percent = asked;
        } else if !f.feature {
            if !self.held.contains_key(path) {
                if let Ok(dev) = d.open_device(api) {
                    let _ = dev.set_blocking_mode(false);
                    self.held.insert(path.to_string(), dev);
                }
            }
            if let Some(dev) = self.held.get(path) {
                let mut buf = [0u8; 512];
                while let Ok(n) = dev.read_timeout(&mut buf, 0) {
                    if n == 0 {
                        break;
                    }
                    // Sem report id o Windows tira o byte 0; com id, ele vem primeiro.
                    let data = if f.report_id == 0 { &buf[..n] } else if buf[0] == f.report_id { &buf[1..n] } else { continue };
                    if let Some(p) = field_percent(f, data) {
                        r.percent = Some(p);
                    }
                }
            }
        }
        self.last.insert(path.to_string(), r);
        r
    }

    /// Receptor MCHOSE: fica aberto (compartilhado, sem acesso exclusivo: o MCHOSE HUB pode
    /// usar ao mesmo tempo) para receber os avisos de bateria e, com `ask`, pergunta a
    /// bateria uma vez por leitura, esperando a resposta por ate 1 s.
    fn mchose(&mut self, api: &HidApi, d: &hidapi::DeviceInfo, path: &str, ask: bool) -> Reading {
        if !self.held.contains_key(path) {
            if let Ok(dev) = d.open_device(api) {
                let _ = dev.set_blocking_mode(false);
                self.held.insert(path.to_string(), dev);
            }
        }
        let mut r = self.last.get(path).copied().unwrap_or(Reading { percent: None, charging: false, sleeping: false });
        let Some(dev) = self.held.get(path) else { return r };
        let mut apply = |buf: &[u8]| {
            if let Some(b) = parse_mchose(buf) {
                // Dormindo: mantem a ultima porcentagem conhecida (aparece apagada).
                r = Reading { percent: b.percent.or(r.percent), ..b };
                true
            } else {
                false
            }
        };
        let mut buf = [0u8; 64];
        while let Ok(n) = dev.read_timeout(&mut buf, 0) {
            if n == 0 {
                break;
            }
            apply(&buf[..n]);
        }
        let (fails, next) = self.ask_fail.get(path).copied().unwrap_or((0, Instant::now()));
        if ask && Instant::now() >= next {
            let mut answered = false;
            let mut req = [0u8; 64];
            req[..3].copy_from_slice(&[MCHOSE_REPORT, MCHOSE_BATTERY, 0x01]);
            if dev.write(&req).is_ok() {
                let deadline = Instant::now() + Duration::from_millis(1000);
                while let Some(left) = deadline.checked_duration_since(Instant::now()) {
                    let wait = left.as_millis().clamp(1, 100) as i32;
                    let Ok(n) = dev.read_timeout(&mut buf, wait) else { break };
                    if n > 0 && apply(&buf[..n]) {
                        answered = true;
                        break;
                    }
                }
            }
            if answered {
                self.ask_fail.remove(path);
            } else {
                // Sem resposta: desligado ou fora de alcance (ultima leitura, apagada).
                r.sleeping = true;
                let fails = fails + 1;
                let wait = if fails >= MCHOSE_MAX_FAILS { MCHOSE_SLOW_ASK } else { Duration::ZERO };
                self.ask_fail.insert(path.to_string(), (fails, Instant::now() + wait));
            }
        }
        self.last.insert(path.to_string(), r);
        r
    }
}

/// Tipo pelo nome e, sem pista no nome, pelas colecoes do aparelho.
fn hid_kind(name: &str, usages: &[(u16, u16)]) -> &'static str {
    let by_name = kind_from_name(name);
    if by_name != "other" {
        return by_name;
    }
    let has = |page: u16, usage: u16| usages.iter().any(|&(p, u)| p == page && (usage == 0 || u == usage));
    if has(0x0b, 0) {
        "headset" // pagina de telefonia: botoes de atender/mudo de headset
    } else if has(0x01, 0x04) || has(0x01, 0x05) {
        "gamepad"
    } else if has(0x01, 0x02) {
        "mouse"
    } else if has(0x01, 0x06) {
        "keyboard"
    } else {
        "other"
    }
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

    /// Diagnostico manual: `cargo test hid_probe -- --nocapture --ignored`
    #[test]
    #[ignore]
    fn hid_probe() {
        let api = hidapi::HidApi::new().unwrap();
        let mut hid = super::HidSources::default();
        println!("hid: {:#?}", hid.scan(&api));
    }

    #[test]
    fn battery_strength_input() {
        // Controle: 16 botoes e depois "Battery Strength" (0-100) no relatorio 3.
        let desc = [
            0x05, 0x01, 0x09, 0x05, 0xa1, 0x01, 0x85, 0x03, //
            0x05, 0x09, 0x19, 0x01, 0x29, 0x10, 0x15, 0x00, 0x25, 0x01, 0x75, 0x01, 0x95, 0x10, 0x81, 0x02, //
            0x05, 0x06, 0x09, 0x20, 0x15, 0x00, 0x25, 0x64, 0x75, 0x08, 0x95, 0x01, 0x81, 0x02, //
            0xc0,
        ];
        let f = super::battery_field(&desc).unwrap();
        assert_eq!((f.report_id, f.feature, f.bit_offset, f.bit_size, f.min, f.max), (3, false, 16, 8, 0, 100));
        assert_eq!(super::field_percent(&f, &[0xff, 0xff, 75]), Some(75));
    }

    #[test]
    fn battery_system_feature_0_255() {
        // Estado de carga como feature, faixa 0-255 declarada com 1 byte (0xFF).
        let desc = [
            0x05, 0x85, 0x09, 0x65, 0x85, 0x07, 0x15, 0x00, 0x25, 0xff, 0x75, 0x08, 0x95, 0x01, 0xb1, 0x02,
        ];
        let f = super::battery_field(&desc).unwrap();
        assert_eq!((f.report_id, f.feature, f.bit_offset, f.max), (7, true, 0, 255));
        assert_eq!(super::field_percent(&f, &[255]), Some(100));
        assert_eq!(super::field_percent(&f, &[51]), Some(20));
    }

    #[test]
    fn no_battery_in_mchose_descriptor() {
        // Colecao 0xFF90 do receptor MCHOSE: so dados do fabricante.
        let desc = [
            0x06, 0x90, 0xff, 0x09, 0x01, 0xa1, 0x01, 0x85, 0x55, 0x09, 0x03, 0x15, 0x00, 0x26, 0xff, 0x00,
            0x75, 0x08, 0x95, 0x3f, 0x82, 0x02, 0x01, 0xc0,
        ];
        assert_eq!(super::battery_field(&desc), None);
    }

    #[test]
    fn mchose_reports() {
        let r = super::parse_mchose(&[0x55, 0x65, 95, 0x02]).unwrap();
        assert_eq!((r.percent, r.charging, r.sleeping), (Some(95), false, false));
        let r = super::parse_mchose(&[0x55, 0x65, 40, 0x03]).unwrap();
        assert!(r.charging);
        let r = super::parse_mchose(&[0x55, 0x65, 100, 0x04]).unwrap();
        assert_eq!((r.percent, r.charging), (Some(100), true));
        let r = super::parse_mchose(&[0x55, 0x65, 0, 0x1a]).unwrap();
        assert_eq!((r.percent, r.sleeping), (None, true));
        assert_eq!(super::parse_mchose(&[0x55, 0x10, 95, 0x02]), None);
        assert_eq!(super::hid_kind("MCHOSE V9 PRO", &[(0x0b, 1), (0xff90, 1)]), "headset");
    }
}


//! Historico proprio da area de transferencia (Win+V do taskdock).
//!
//! Usa `AddClipboardFormatListener` numa janela invisivel `HWND_MESSAGE`: dorme em kernel
//! (`GetMessageW`) com 0% de CPU ate o usuario copiar algo. Captura texto (`CF_UNICODETEXT`)
//! e imagens/prints (`CF_DIB`), gera miniaturas PNG leves e permite fixar, buscar, apagar e
//! colar direto no app anterior com Ctrl+V automatico.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::Cursor;
use std::mem::size_of;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{HANDLE, HGLOBAL, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::{BITMAPINFOHEADER, BI_BITFIELDS, BI_RGB};
use windows::Win32::System::DataExchange::{
    AddClipboardFormatListener, CloseClipboard, EmptyClipboard, GetClipboardData,
    IsClipboardFormatAvailable, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP,
    VIRTUAL_KEY, VK_CONTROL, VK_LSHIFT, VK_LWIN, VK_MENU, VK_RSHIFT, VK_RWIN, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, RegisterClassW,
    HWND_MESSAGE, MSG, WINDOW_EX_STYLE, WINDOW_STYLE, WM_CLIPBOARDUPDATE, WNDCLASSW,
};

const CF_DIB: u32 = 8;
const CF_UNICODETEXT: u32 = 13;

const MAX_TEXT_ITEMS: usize = 50;
const MAX_PINNED_TEXT: usize = 40;
const MAX_IMAGE_ITEMS: usize = 10;
const MAX_TEXT_CHARS: usize = 65_536;
const MAX_IMAGE_PIXELS: u64 = 16_000_000; // ~4K max
const THUMB_MAX_W: u32 = 280;
const THUMB_MAX_H: u32 = 150;

/// Item enviado para a UI (card do Win+V).
#[derive(Serialize, Clone)]
pub struct ClipItem {
    pub id: u64,
    /// "text" | "image"
    pub kind: String,
    pub text: Option<String>,
    /// Miniatura em `data:image/png;base64,...` (para imagens).
    pub thumb: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub pinned: bool,
    pub time: u64,
}

#[derive(Clone)]
struct Entry {
    item: ClipItem,
    hash: u64,
    /// PNG em resolucao original (em memoria, para restaurar na area de transferencia).
    full_png: Option<Vec<u8>>,
}

#[derive(Serialize, Deserialize)]
struct SavedText {
    text: String,
    pinned: bool,
    time: u64,
}

static ITEMS: LazyLock<Mutex<Vec<Entry>>> = LazyLock::new(|| Mutex::new(Vec::new()));
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static IGNORE_UNTIL_MS: AtomicU64 = AtomicU64::new(0);
static STARTED: AtomicBool = AtomicBool::new(false);
static CAPTURE_ON: AtomicBool = AtomicBool::new(true);
static APP: OnceLock<AppHandle> = OnceLock::new();
static SAVE_PATH: OnceLock<PathBuf> = OnceLock::new();

pub fn set_enabled(on: bool) {
    CAPTURE_ON.store(on, Ordering::Relaxed);
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn hash_bytes(b: &[u8]) -> u64 {
    let mut h = DefaultHasher::new();
    b.hash(&mut h);
    h.finish()
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn load_saved(path: &Path) {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return;
    };
    let Ok(list) = serde_json::from_str::<Vec<SavedText>>(&raw) else {
        return;
    };
    let mut items = ITEMS.lock().unwrap();
    for s in list.into_iter().take(MAX_TEXT_ITEMS + MAX_PINNED_TEXT) {
        if s.text.is_empty() {
            continue;
        }
        let hash = hash_bytes(s.text.as_bytes());
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        items.push(Entry {
            item: ClipItem {
                id,
                kind: "text".into(),
                text: Some(s.text),
                thumb: None,
                width: None,
                height: None,
                pinned: s.pinned,
                time: s.time,
            },
            hash,
            full_png: None,
        });
    }
}

fn persist_texts(entries: &[Entry]) {
    let Some(path) = SAVE_PATH.get() else {
        return;
    };
    let list: Vec<SavedText> = entries
        .iter()
        .filter(|e| e.item.kind == "text")
        .filter_map(|e| {
            Some(SavedText {
                text: e.item.text.clone()?,
                pinned: e.item.pinned,
                time: e.item.time,
            })
        })
        .collect();
    if let Ok(json) = serde_json::to_string(&list) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            let _ = std::fs::rename(tmp, path);
        }
    }
}

fn trim_entries(entries: &mut Vec<Entry>) {
    // Fixados sempre primeiro, depois mais recentes.
    entries.sort_by(|a, b| {
        b.item
            .pinned
            .cmp(&a.item.pinned)
            .then(b.item.time.cmp(&a.item.time))
    });
    let (mut unpin_txt, mut pin_txt, mut imgs) = (0usize, 0usize, 0usize);
    entries.retain(|e| {
        if e.item.kind == "image" {
            imgs += 1;
            imgs <= MAX_IMAGE_ITEMS
        } else if e.item.pinned {
            pin_txt += 1;
            pin_txt <= MAX_PINNED_TEXT
        } else {
            unpin_txt += 1;
            unpin_txt <= MAX_TEXT_ITEMS
        }
    });
}

fn emit_changed() {
    if let Some(app) = APP.get() {
        let _ = app.emit("clipboard-changed", ());
    }
}

fn push_text(mut text: String) {
    if text.trim().is_empty() {
        return;
    }
    if text.len() > MAX_TEXT_CHARS {
        let mut end = MAX_TEXT_CHARS;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
    let hash = hash_bytes(text.as_bytes());
    let mut items = ITEMS.lock().unwrap();
    let mut pinned = false;
    if let Some(pos) = items.iter().position(|e| e.item.kind == "text" && e.hash == hash) {
        pinned = items[pos].item.pinned;
        items.remove(pos);
    }
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    items.insert(
        0,
        Entry {
            item: ClipItem {
                id,
                kind: "text".into(),
                text: Some(text),
                thumb: None,
                width: None,
                height: None,
                pinned,
                time: now_ms(),
            },
            hash,
            full_png: None,
        },
    );
    trim_entries(&mut items);
    persist_texts(&items);
    drop(items);
    emit_changed();
}

fn encode_png(rgba: &[u8], w: u32, h: u32) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut enc = png::Encoder::new(&mut out, w, h);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.set_compression(png::Compression::Fast);
    let mut writer = enc.write_header().ok()?;
    writer.write_image_data(rgba).ok()?;
    drop(writer);
    Some(out)
}

fn scale_rgba(src: &[u8], w: u32, h: u32, max_w: u32, max_h: u32) -> (Vec<u8>, u32, u32) {
    if w <= max_w && h <= max_h {
        return (src.to_vec(), w, h);
    }
    let k = (max_w as f64 / w as f64).min(max_h as f64 / h as f64);
    let nw = ((w as f64 * k).round() as u32).max(1);
    let nh = ((h as f64 * k).round() as u32).max(1);
    let mut dst = vec![0u8; (nw * nh * 4) as usize];
    for y in 0..nh {
        let sy = ((y as u64 * h as u64) / nh as u64).min(h as u64 - 1) as usize;
        for x in 0..nw {
            let sx = ((x as u64 * w as u64) / nw as u64).min(w as u64 - 1) as usize;
            let si = (sy * w as usize + sx) * 4;
            let di = (y as usize * nw as usize + x as usize) * 4;
            dst[di..di + 4].copy_from_slice(&src[si..si + 4]);
        }
    }
    (dst, nw, nh)
}

fn dib_to_rgba(bytes: &[u8]) -> Option<(Vec<u8>, u32, u32)> {
    if bytes.len() < size_of::<BITMAPINFOHEADER>() {
        return None;
    }
    let hdr = unsafe { std::ptr::read_unaligned(bytes.as_ptr() as *const BITMAPINFOHEADER) };
    let hdr_size = hdr.biSize as usize;
    if hdr_size < size_of::<BITMAPINFOHEADER>() || hdr_size > bytes.len() {
        return None;
    }
    let w = hdr.biWidth;
    let h_signed = hdr.biHeight;
    if w <= 0 || h_signed == 0 {
        return None;
    }
    let w = w as u32;
    let h = h_signed.unsigned_abs();
    let top_down = h_signed < 0;
    if (w as u64) * (h as u64) > MAX_IMAGE_PIXELS {
        return None;
    }
    let bpp = hdr.biBitCount;
    if bpp != 24 && bpp != 32 {
        return None;
    }
    if hdr.biCompression != BI_RGB.0 && hdr.biCompression != BI_BITFIELDS.0 {
        return None;
    }
    // Em BI_BITFIELDS com BITMAPINFOHEADER (40 bytes), 3 DWORDs de mascara seguem o header.
    let masks_extra = if hdr.biCompression == BI_BITFIELDS.0 && hdr_size == 40 {
        12
    } else {
        0
    };
    let palette = if hdr.biClrUsed > 0 && bpp <= 8 {
        (hdr.biClrUsed as usize) * 4
    } else {
        0
    };
    let pix_off = hdr_size + masks_extra + palette;
    let stride = (((w as usize) * (bpp as usize) + 31) / 32) * 4;
    let needed = pix_off.checked_add(stride.checked_mul(h as usize)?)?;
    if bytes.len() < needed {
        return None;
    }
    let pix = &bytes[pix_off..];
    let mut rgba = vec![0u8; (w as usize) * (h as usize) * 4];
    let mut any_alpha = false;
    for y in 0..(h as usize) {
        let src_y = if top_down { y } else { (h as usize - 1) - y };
        let row = &pix[src_y * stride..src_y * stride + stride];
        for x in 0..(w as usize) {
            let di = (y * w as usize + x) * 4;
            if bpp == 32 {
                let si = x * 4;
                rgba[di] = row[si + 2];
                rgba[di + 1] = row[si + 1];
                rgba[di + 2] = row[si];
                let a = row[si + 3];
                if a != 0 {
                    any_alpha = true;
                }
                rgba[di + 3] = a;
            } else {
                let si = x * 3;
                rgba[di] = row[si + 2];
                rgba[di + 1] = row[si + 1];
                rgba[di + 2] = row[si];
                rgba[di + 3] = 255;
            }
        }
    }
    // Muitos prints no Windows colocam alpha=0 em todos os pixels de um DIB 32-bit.
    if bpp == 32 && !any_alpha {
        for px in rgba.chunks_exact_mut(4) {
            px[3] = 255;
        }
    }
    Some((rgba, w, h))
}

fn push_image(rgba: Vec<u8>, w: u32, h: u32) {
    let hash = hash_bytes(&rgba);
    let full_png = match encode_png(&rgba, w, h) {
        Some(p) => p,
        None => return,
    };
    let (tw_rgba, tw, th) = scale_rgba(&rgba, w, h, THUMB_MAX_W, THUMB_MAX_H);
    let thumb_png = match encode_png(&tw_rgba, tw, th) {
        Some(p) => p,
        None => return,
    };
    let thumb = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&thumb_png)
    );
    let mut items = ITEMS.lock().unwrap();
    let mut pinned = false;
    if let Some(pos) = items.iter().position(|e| e.item.kind == "image" && e.hash == hash) {
        pinned = items[pos].item.pinned;
        items.remove(pos);
    }
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    items.insert(
        0,
        Entry {
            item: ClipItem {
                id,
                kind: "image".into(),
                text: None,
                thumb: Some(thumb),
                width: Some(w),
                height: Some(h),
                pinned,
                time: now_ms(),
            },
            hash,
            full_png: Some(full_png),
        },
    );
    trim_entries(&mut items);
    drop(items);
    emit_changed();
}

fn capture_clipboard() {
    if !CAPTURE_ON.load(Ordering::Relaxed) || now_ms() < IGNORE_UNTIL_MS.load(Ordering::SeqCst) {
        return;
    }
    let mut opened = false;
    for _ in 0..5 {
        if unsafe { OpenClipboard(None) }.is_ok() {
            opened = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    if !opened {
        return;
    }

    let mut got_text: Option<String> = None;
    let mut got_dib: Option<Vec<u8>> = None;

    unsafe {
        if IsClipboardFormatAvailable(CF_UNICODETEXT).is_ok() {
            if let Ok(h) = GetClipboardData(CF_UNICODETEXT) {
                let hg = HGLOBAL(h.0);
                let sz = GlobalSize(hg);
                let ptr = GlobalLock(hg);
                if !ptr.is_null() && sz >= 2 {
                    let u16s = std::slice::from_raw_parts(ptr as *const u16, sz / 2);
                    let end = u16s.iter().position(|&c| c == 0).unwrap_or(u16s.len());
                    got_text = Some(String::from_utf16_lossy(&u16s[..end]));
                }
                if !ptr.is_null() {
                    let _ = GlobalUnlock(hg);
                }
            }
        } else if IsClipboardFormatAvailable(CF_DIB).is_ok() {
            if let Ok(h) = GetClipboardData(CF_DIB) {
                let hg = HGLOBAL(h.0);
                let sz = GlobalSize(hg);
                let ptr = GlobalLock(hg);
                if !ptr.is_null() && sz > size_of::<BITMAPINFOHEADER>() && sz <= 64 * 1024 * 1024 {
                    let slice = std::slice::from_raw_parts(ptr as *const u8, sz);
                    got_dib = Some(slice.to_vec());
                }
                if !ptr.is_null() {
                    let _ = GlobalUnlock(hg);
                }
            }
        }
        let _ = CloseClipboard();
    }

    if let Some(t) = got_text {
        push_text(t);
    } else if let Some(dib) = got_dib {
        // Codifica PNG fora do lock do clipboard (e rapido e nao trava outros apps).
        std::thread::spawn(move || {
            if let Some((rgba, w, h)) = dib_to_rgba(&dib) {
                push_image(rgba, w, h);
            }
        });
    }
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_CLIPBOARDUPDATE {
        capture_clipboard();
        return LRESULT(0);
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

/// Inicia o listener nativo de clipboard (0% CPU ocioso).
pub fn start(app: AppHandle, config_dir: PathBuf) {
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = APP.set(app);
    let path = config_dir.join("clipboard.json");
    load_saved(&path);
    let _ = SAVE_PATH.set(path);

    std::thread::spawn(|| unsafe {
        let cls_name = wide("TaskdockClipboardListener");
        let hinst = GetModuleHandleW(None).unwrap_or_default();
        let wc = WNDCLASSW {
            lpfnWndProc: Some(wnd_proc),
            hInstance: hinst.into(),
            lpszClassName: PCWSTR(cls_name.as_ptr()),
            ..Default::default()
        };
        let _ = RegisterClassW(&wc);
        let Ok(hwnd) = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            PCWSTR(cls_name.as_ptr()),
            PCWSTR::null(),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            Some(HWND_MESSAGE),
            None,
            Some(hinst.into()),
            None,
        ) else {
            return;
        };
        let _ = AddClipboardFormatListener(hwnd);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = DispatchMessageW(&msg);
        }
    });
}

pub fn list() -> Vec<ClipItem> {
    ITEMS.lock().unwrap().iter().map(|e| e.item.clone()).collect()
}

pub fn toggle_pin(id: u64) -> Vec<ClipItem> {
    let mut items = ITEMS.lock().unwrap();
    if let Some(e) = items.iter_mut().find(|e| e.item.id == id) {
        e.item.pinned = !e.item.pinned;
        trim_entries(&mut items);
        persist_texts(&items);
    }
    items.iter().map(|e| e.item.clone()).collect()
}

pub fn delete(id: u64) -> Vec<ClipItem> {
    let mut items = ITEMS.lock().unwrap();
    items.retain(|e| e.item.id != id);
    persist_texts(&items);
    items.iter().map(|e| e.item.clone()).collect()
}

/// Limpa todo o historico nao fixado (preserva itens fixados!).
pub fn clear_unpinned() -> Vec<ClipItem> {
    let mut items = ITEMS.lock().unwrap();
    items.retain(|e| e.item.pinned);
    persist_texts(&items);
    items.iter().map(|e| e.item.clone()).collect()
}

fn set_clipboard_bytes(format: u32, data: &[u8]) -> bool {
    IGNORE_UNTIL_MS.store(now_ms() + 1200, Ordering::SeqCst);
    let mut opened = false;
    for _ in 0..5 {
        if unsafe { OpenClipboard(None) }.is_ok() {
            opened = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    if !opened {
        return false;
    }
    let ok = unsafe {
        let _ = EmptyClipboard();
        let Ok(hg) = GlobalAlloc(GMEM_MOVEABLE, data.len()) else {
            let _ = CloseClipboard();
            return false;
        };
        let ptr = GlobalLock(hg);
        if ptr.is_null() {
            let _ = CloseClipboard();
            return false;
        }
        std::ptr::copy_nonoverlapping(data.as_ptr(), ptr as *mut u8, data.len());
        let _ = GlobalUnlock(hg);
        let res = SetClipboardData(format, Some(HANDLE(hg.0))).is_ok();
        let _ = CloseClipboard();
        res
    };
    ok
}

fn png_to_dib(png_bytes: &[u8]) -> Option<Vec<u8>> {
    let mut dec = png::Decoder::new(Cursor::new(png_bytes));
    dec.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = dec.read_info().ok()?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).ok()?;
    let w = info.width;
    let h = info.height;
    let src = &buf[..info.buffer_size()];
    let hdr = BITMAPINFOHEADER {
        biSize: size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: w as i32,
        biHeight: h as i32, // bottom-up padrao do Windows
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB.0,
        biSizeImage: w * h * 4,
        ..Default::default()
    };
    let mut out = Vec::with_capacity(size_of::<BITMAPINFOHEADER>() + (w * h * 4) as usize);
    let hdr_bytes = unsafe {
        std::slice::from_raw_parts(&hdr as *const BITMAPINFOHEADER as *const u8, size_of::<BITMAPINFOHEADER>())
    };
    out.extend_from_slice(hdr_bytes);
    for y in (0..h as usize).rev() {
        for x in 0..w as usize {
            let (r, g, b, a) = match info.color_type {
                png::ColorType::Rgba => {
                    let i = (y * w as usize + x) * 4;
                    (src[i], src[i + 1], src[i + 2], src[i + 3])
                }
                png::ColorType::Rgb => {
                    let i = (y * w as usize + x) * 3;
                    (src[i], src[i + 1], src[i + 2], 255)
                }
                png::ColorType::GrayscaleAlpha => {
                    let i = (y * w as usize + x) * 2;
                    (src[i], src[i], src[i], src[i + 1])
                }
                png::ColorType::Grayscale => {
                    let v = src[y * w as usize + x];
                    (v, v, v, 255)
                }
                _ => (0, 0, 0, 255),
            };
            out.extend_from_slice(&[b, g, r, a]);
        }
    }
    Some(out)
}

/// Coloca o item `id` de volta na area de transferencia do Windows.
pub fn copy_to_clipboard(id: u64) -> bool {
    let entry = {
        let items = ITEMS.lock().unwrap();
        items.iter().find(|e| e.item.id == id).cloned()
    };
    let Some(e) = entry else {
        return false;
    };
    if e.item.kind == "text" {
        if let Some(t) = e.item.text {
            let w: Vec<u16> = t.encode_utf16().chain(std::iter::once(0)).collect();
            let bytes = unsafe { std::slice::from_raw_parts(w.as_ptr() as *const u8, w.len() * 2) };
            return set_clipboard_bytes(CF_UNICODETEXT, bytes);
        }
    } else if let Some(png_bytes) = e.full_png {
        if let Some(dib) = png_to_dib(&png_bytes) {
            return set_clipboard_bytes(CF_DIB, &dib);
        }
    }
    false
}

/// Envia Ctrl+V para a janela ativa usando `SendInput` (API moderna do Windows).
pub fn send_ctrl_v() {
    let key = |vk: VIRTUAL_KEY, up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let vk_v = VIRTUAL_KEY(b'V' as u16);
    let inputs = [
        // Garante que Win/Alt/Shift nao estejam "presos" antes de colar.
        key(VK_LWIN, true),
        key(VK_RWIN, true),
        key(VK_MENU, true),
        key(VK_LSHIFT, true),
        key(VK_RSHIFT, true),
        key(VK_SHIFT, true),
        key(VK_CONTROL, false),
        key(vk_v, false),
        key(vk_v, true),
        key(VK_CONTROL, true),
    ];
    unsafe {
        let _ = SendInput(&inputs, size_of::<INPUT>() as i32);
    }
}

/// Adiciona um snippet fixado personalizado (ex.: e-mail, PIX, comando frequente).
pub fn add_pinned_text(mut text: String) -> Vec<ClipItem> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return list();
    }
    if text.len() > MAX_TEXT_CHARS {
        let mut end = MAX_TEXT_CHARS;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
    let hash = hash_bytes(text.as_bytes());
    let mut items = ITEMS.lock().unwrap();
    if let Some(pos) = items.iter().position(|e| e.item.kind == "text" && e.hash == hash) {
        items[pos].item.pinned = true;
        items[pos].item.time = now_ms();
    } else {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        items.insert(
            0,
            Entry {
                item: ClipItem {
                    id,
                    kind: "text".into(),
                    text: Some(text),
                    thumb: None,
                    width: None,
                    height: None,
                    pinned: true,
                    time: now_ms(),
                },
                hash,
                full_png: None,
            },
        );
    }
    trim_entries(&mut items);
    persist_texts(&items);
    let out: Vec<ClipItem> = items.iter().map(|e| e.item.clone()).collect();
    drop(items);
    emit_changed();
    out
}

/// Copia um texto arbitrario para a area de transferencia e adiciona no historico do Win+V.
pub fn copy_text_direct(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    let w: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = unsafe { std::slice::from_raw_parts(w.as_ptr() as *const u8, w.len() * 2) };
    let ok = set_clipboard_bytes(CF_UNICODETEXT, bytes);
    if ok {
        push_text(text.to_string());
    }
    ok
}

/// Ctrl+Shift+V: remove toda formatacao (HTML/RTF) do clipboard deixando apenas texto puro e cola.
pub fn paste_plain_text() {
    let mut opened = false;
    for _ in 0..5 {
        if unsafe { OpenClipboard(None) }.is_ok() {
            opened = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    if !opened {
        return;
    }
    let mut text: Option<String> = None;
    unsafe {
        if IsClipboardFormatAvailable(CF_UNICODETEXT).is_ok() {
            if let Ok(h) = GetClipboardData(CF_UNICODETEXT) {
                let hg = HGLOBAL(h.0);
                let sz = GlobalSize(hg);
                let ptr = GlobalLock(hg);
                if !ptr.is_null() && sz >= 2 {
                    let u16s = std::slice::from_raw_parts(ptr as *const u16, sz / 2);
                    let end = u16s.iter().position(|&c| c == 0).unwrap_or(u16s.len());
                    text = Some(String::from_utf16_lossy(&u16s[..end]));
                }
                if !ptr.is_null() {
                    let _ = GlobalUnlock(hg);
                }
            }
        }
        let _ = CloseClipboard();
    }
    if let Some(t) = text {
        let w: Vec<u16> = t.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = unsafe { std::slice::from_raw_parts(w.as_ptr() as *const u8, w.len() * 2) };
        let _ = set_clipboard_bytes(CF_UNICODETEXT, bytes);
        std::thread::sleep(Duration::from_millis(35));
        send_ctrl_v();
    }
}

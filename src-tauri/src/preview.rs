//! Previa das janelas ao passar o mouse num app aberto.
//!
//! A janela "preview" (ui/preview.html) desenha os cartoes e os titulos; as miniaturas
//! sao "ao vivo", compostas pelo proprio DWM por cima dela (`DwmRegisterThumbnail`), como
//! faz a barra do Windows.

use std::ffi::c_void;
use std::sync::Mutex;

use serde::Serialize;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Dwm::{
    DwmQueryThumbnailSourceSize, DwmRegisterThumbnail, DwmUnregisterThumbnail,
    DwmUpdateThumbnailProperties, DWM_THUMBNAIL_PROPERTIES, DWM_TNP_OPACITY,
    DWM_TNP_RECTDESTINATION, DWM_TNP_SOURCECLIENTAREAONLY, DWM_TNP_VISIBLE,
};

/// Medidas de cada cartao (px logicos).
pub const CELL_W: f64 = 220.0;
pub const THUMB_H: f64 = 124.0;
pub const TITLE_H: f64 = 26.0;
pub const PAD: f64 = 8.0;
pub const GAP: f64 = 8.0;
/// No maximo tantas janelas lado a lado.
pub const MAX_CELLS: usize = 6;

/// Miniaturas registradas agora (para desregistrar ao esconder).
static THUMBS: Mutex<Vec<isize>> = Mutex::new(Vec::new());

/// Um cartao, em px logicos dentro da janela de previa.
#[derive(Serialize, Clone)]
pub struct Cell {
    pub hwnd: isize,
    pub title: String,
    pub topmost: bool,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// Tamanho (logico) da janela de previa para `n` janelas.
pub fn popup_size(n: usize) -> (f64, f64) {
    let n = n.clamp(1, MAX_CELLS) as f64;
    (PAD * 2.0 + n * CELL_W + (n - 1.0) * GAP, PAD * 2.0 + TITLE_H + THUMB_H)
}

/// Cartoes para as janelas `sources` (hwnd, titulo, topmost), sem registrar nada ainda.
pub fn cells(sources: &[(isize, String, bool)]) -> Vec<Cell> {
    sources
        .iter()
        .take(MAX_CELLS)
        .enumerate()
        .map(|(i, (hwnd, title, topmost))| Cell {
            hwnd: *hwnd,
            title: title.clone(),
            topmost: *topmost,
            x: PAD + i as f64 * (CELL_W + GAP),
            y: PAD,
            w: CELL_W,
            h: TITLE_H + THUMB_H,
        })
        .collect()
}

/// Remove as miniaturas atuais.
pub fn clear() {
    let mut t = THUMBS.lock().unwrap();
    for h in t.drain(..) {
        unsafe {
            let _ = DwmUnregisterThumbnail(h);
        }
    }
}

/// Registra as miniaturas das janelas dos `cells` dentro de `dest` (`scale` = DPI da tela).
pub fn show(dest: isize, cells: &[Cell], scale: f64) {
    clear();
    let mut t = THUMBS.lock().unwrap();
    for c in cells {
        unsafe {
            let Ok(thumb) = DwmRegisterThumbnail(
                HWND(dest as *mut c_void),
                HWND(c.hwnd as *mut c_void),
            ) else {
                continue;
            };
            t.push(thumb);

            // Cabe a janela na area da miniatura, mantendo a proporcao.
            let (box_x, box_y) = (c.x + 6.0, c.y + TITLE_H);
            let (box_w, box_h) = (c.w - 12.0, THUMB_H - 6.0);
            let (mut w, mut h) = (box_w, box_h);
            if let Ok(src) = DwmQueryThumbnailSourceSize(thumb) {
                if src.cx > 0 && src.cy > 0 {
                    let r = (box_w / src.cx as f64).min(box_h / src.cy as f64);
                    w = src.cx as f64 * r;
                    h = src.cy as f64 * r;
                }
            }
            let x = box_x + (box_w - w) / 2.0;
            let y = box_y + (box_h - h) / 2.0;
            let props = DWM_THUMBNAIL_PROPERTIES {
                dwFlags: DWM_TNP_RECTDESTINATION
                    | DWM_TNP_VISIBLE
                    | DWM_TNP_OPACITY
                    | DWM_TNP_SOURCECLIENTAREAONLY,
                rcDestination: RECT {
                    left: (x * scale).round() as i32,
                    top: (y * scale).round() as i32,
                    right: ((x + w) * scale).round() as i32,
                    bottom: ((y + h) * scale).round() as i32,
                },
                opacity: 255,
                fVisible: true.into(),
                fSourceClientAreaOnly: false.into(),
                ..Default::default()
            };
            let _ = DwmUpdateThumbnailProperties(thumb, &props);
        }
    }
}

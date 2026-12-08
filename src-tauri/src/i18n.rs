//! Idioma dos textos que saem do backend (menus nativos, dicas dos apps, erros).
//! O frontend tem o proprio dicionario (ui/i18n.js); aqui so o que o Rust monta.

use std::sync::atomic::{AtomicBool, Ordering};

static EN: AtomicBool = AtomicBool::new(false);

/// Chamado ao carregar o config e quando o usuario troca o idioma.
pub fn set_language(lang: &str) {
    EN.store(lang == "en", Ordering::Relaxed);
}

pub fn is_en() -> bool {
    EN.load(Ordering::Relaxed)
}

/// Texto no idioma escolhido.
pub fn t(pt: &'static str, en: &'static str) -> &'static str {
    if is_en() {
        en
    } else {
        pt
    }
}

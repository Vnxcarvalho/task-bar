//! Agenda no card do relogio: baixa o "endereco secreto no formato iCal" (Google Agenda,
//! Outlook, iCloud...) com o HttpClient do Windows. A leitura dos eventos fica no card
//! (ui/cards.js), que ja tem o fuso horario e o idioma.
//!
//! O navegador da barra nao consegue baixar esse link (o Google nao libera CORS), por isso
//! o download e feito aqui.

use windows::core::HSTRING;
use windows::Foundation::Uri;
use windows::Web::Http::HttpClient;

/// So aceita https (ou webcal, que e o mesmo link com outro nome).
pub fn normalize(url: &str) -> Option<String> {
    let url = url.trim();
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("https://") {
        Some(url.to_string())
    } else if lower.starts_with("webcal://") {
        Some(format!("https://{}", &url["webcal://".len()..]))
    } else {
        None
    }
}

pub fn fetch(url: &str) -> Result<String, String> {
    let url = normalize(url).ok_or("o link precisa comecar com https://")?;
    let uri = Uri::CreateUri(&HSTRING::from(url)).map_err(|e| e.to_string())?;
    let client = HttpClient::new().map_err(|e| e.to_string())?;
    let text = client
        .GetStringAsync(&uri)
        .map_err(|e| e.to_string())?
        .get()
        .map_err(|e| e.to_string())?;
    let text = text.to_string_lossy();
    if !text.contains("BEGIN:VCALENDAR") {
        return Err("o link nao e de uma agenda iCal".into());
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::normalize;

    #[test]
    fn aceita_https_e_webcal() {
        assert_eq!(normalize(" https://a.b/c.ics ").as_deref(), Some("https://a.b/c.ics"));
        assert_eq!(normalize("webcal://a.b/c.ics").as_deref(), Some("https://a.b/c.ics"));
        assert_eq!(normalize("http://a.b/c.ics"), None);
        assert_eq!(normalize("file:///c:/x.ics"), None);
    }
}

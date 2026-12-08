// Pontinho de novidade: marca no menu e nas Configuracoes o que mudou numa versao,
// para o usuario achar o que e novo e onde fica. Some depois de visto.
//
// Para marcar algo novo: ponha `data-new="chave"` no elemento (ou `isNew: "chave"` numa
// linha das Configuracoes) e coloque a chave em NEWS. Use uma chave nova a cada versao
// (ex.: "menu-winx@0.3.7"), assim quem ja viu a anterior ve o ponto de novo.
// Chaves que sairem de NEWS deixam de mostrar ponto, mesmo que nunca vistas.
//
// O que ja foi visto fica no localStorage, compartilhado por todas as janelas do app.

const NEWS = new Set([
  "settings@0.3.11", // Configuracoes reorganizadas: aba Apps
  "widgetopts@0.3.11", // Widgets > Relogio e clima, Bateria, Cards
  "colors@0.3.11", // Aparencia > Cores
  "shortcuts@0.3.11", // Geral > Atalhos de teclado
  "calendar@0.3.11", // Widgets > Relogio > Agenda
  "logo@0.3.10", // Aparencia > Logo do botao Iniciar
  "borders@0.3.9", // Aparencia > Bordas: todas de uma vez ou uma por item
  "menu-winx@0.3.7", // atalhos do Windows no clique direito da barra
  "menu-power@0.3.7", // "Desligar ou sair" no clique direito
  "lang@0.3.6", // Geral > Idioma
]);

const NEWS_SEEN_KEY = "newsSeen";

function newsSeen() {
  try {
    return new Set(JSON.parse(localStorage.getItem(NEWS_SEEN_KEY) || "[]"));
  } catch {
    return new Set();
  }
}

/** A chave ainda e novidade (esta em NEWS e nao foi vista)? */
function isNew(key) {
  return !!key && NEWS.has(key) && !newsSeen().has(key);
}

/** Marca como vistas. So guarda as chaves que ainda estao em NEWS (a lista nao cresce para sempre). */
function markSeen(...keys) {
  const seen = newsSeen();
  for (const k of keys) if (k) seen.add(k);
  const keep = [...seen].filter((k) => NEWS.has(k));
  localStorage.setItem(NEWS_SEEN_KEY, JSON.stringify(keep));
}

/** Cria o pontinho. */
function newsDot() {
  const d = document.createElement("span");
  d.className = "news-dot";
  d.title = tr("Novidade");
  return d;
}

/** Poe (ou tira) o pontinho em cada `[data-new]` de `root`, conforme ja foi visto. */
function paintNews(root = document) {
  for (const el of root.querySelectorAll("[data-new]")) {
    const dot = el.querySelector(":scope > .news-dot");
    const want = isNew(el.dataset.new);
    if (want && !dot) el.appendChild(newsDot());
    else if (!want && dot) dot.remove();
  }
}

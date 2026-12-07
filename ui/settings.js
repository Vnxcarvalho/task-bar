// Janela de configuracoes. As opcoes ficam no config.json (pelo backend, comando
// set_setting); widgets escondidos e ordem dos itens ficam no localStorage, que e o
// mesmo da barra. Toda mudanca vale na hora.
const { invoke } = window.__TAURI__.core;
const { listen, emit } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
window.addEventListener("contextmenu", (e) => e.preventDefault());

let cfg = {};

// ---------------------------------------------------------------------------
// O que aparece em cada secao. `info` vira o tooltip do (i).
// ---------------------------------------------------------------------------

const SECTIONS = {
  "sec-aparencia": [
    { type: "slider", key: "size", label: "Tamanho", min: 50, max: 150, unit: "%", info: "Escala da barra inteira (ícones, widgets e textos)." },
    { type: "slider", key: "spacing", label: "Espaçamento", min: 0, max: 16, unit: "px", info: "Espaço entre os itens da barra." },
    { type: "slider", key: "padding", label: "Padding", min: 0, max: 12, unit: "px", info: "Espaço entre os itens e as bordas da barra." },
    { type: "slider", key: "radius", label: "Raio dos cantos", min: 0, max: 24, unit: "px", info: "Arredondamento dos cantos dos apps e widgets." },
    { type: "slider", key: "edge_distance", label: "Distância da borda", min: 0, max: 40, unit: "px", info: "Folga entre a barra e a borda da tela." },
    { type: "toggle", key: "full_width", label: "Largura total", info: "Ligado: a barra ocupa a largura toda da tela. Desligado: só o tamanho do conteúdo, centralizada." },
    { type: "toggle", key: "names_on_hover", label: "Nomes ao passar o mouse", info: "Mostra o nome do app e o título da janela ao passar o mouse." },
    { type: "toggle", key: "window_previews", label: "Prévia das janelas", info: "Miniaturas ao vivo das janelas ao parar o mouse num app aberto. Clique para trazer a janela; o X fecha." },
    { type: "toggle", key: "group_windows", label: "Agrupar janelas", info: "Ligado: janelas do mesmo programa ficam num item só. Desligado: um item por janela." },
    { type: "toggle", key: "start_button", label: "Botão Iniciar", info: "Mostra o botão Iniciar (o raio)." },
    { type: "toggle", key: "win_hotkeys", label: "Win+T e Win+1–0", info: "Win+1…Win+0 abre o 1º…10º app da barra; Win+T alterna entre os apps abertos." },
    { type: "toggle", key: "hide_in_fullscreen", label: "Modo jogo", info: "Esconde a barra enquanto um jogo, vídeo ou app está em tela cheia." },
    { type: "toggle", key: "app_cards", label: "Cartões dos apps", info: "Fundo arredondado atrás de cada app." },
    { type: "toggle", key: "app_badges", label: "Contador de janelas", info: "Bolinha no canto do app com o número de janelas abertas." },
    { type: "seg", key: "icon_size", label: "Ícones dos apps", options: [["small", "Pequeno"], ["medium", "Médio"], ["large", "Grande"]], info: "Tamanho dos ícones dos apps." },
    { type: "seg", key: "indicator", label: "Indicador de aberto", options: [["dot", "Ponto"], ["large", "Grande"], ["line", "Linha"]], info: "Marca embaixo dos apps abertos." },
    { type: "toggle", key: "magnification", label: "Ampliação", info: "Os ícones perto do cursor crescem, como no Dock do macOS." },
    { type: "toggle", key: "auto_hide", label: "Ocultar automaticamente", info: "A barra some quando o mouse sai dela e volta ao encostar o mouse na borda da tela." },
    { type: "toggle", key: "lock_dock", label: "Travar a barra", info: "Impede mudar os itens de lugar arrastando." },
  ],
  "sec-comportamento": [
    { type: "seg", key: "clock_24h", label: "Relógio", options: [[true, "24h"], [false, "12h"]], info: "Formato da hora na barra." },
    { type: "toggle", key: "launch_at_startup", label: "Abrir com o Windows", info: "Abre o taskdock automaticamente quando você entra no Windows." },
    { type: "button", label: "Ordem dos itens", text: "Restaurar", info: "Volta widgets e apps para a posição original.", action: resetLayout },
  ],
  "sec-tela": [
    { type: "seg", key: "position", label: "Posição", options: [["bottom", "Embaixo"], ["top", "Em cima"]], info: "Borda da tela onde a barra fica." },
    { type: "toggle", key: "replace_taskbar", label: "Substituir a barra do Windows", info: "Esconde a barra de tarefas do Windows e reserva o espaço para o taskdock." },
    { type: "seg", key: "taskbar_mode", label: "Barra de tarefas do Windows", options: [["hidden", "Oculta"], ["autohide", "Auto-ocultar"]], info: "Oculta: some de vez. Auto-ocultar: aparece ao encostar o mouse na borda da tela.", enabledBy: "replace_taskbar" },
    { type: "button", label: "Voltar para a barra do Windows", text: "Fechar dock", info: "Fecha o taskdock e devolve a barra de tarefas do Windows.", action: () => invoke("app_quit") },
    { type: "monitors", key: "display", label: "Monitor", info: "Em qual monitor a barra fica. \"Todos\" mostra uma barra em cada monitor." },
  ],
};

// ---------------------------------------------------------------------------
// Montagem das linhas
// ---------------------------------------------------------------------------

const updaters = []; // funcoes que atualizam os controles quando `cfg` muda

function info(text) {
  const i = document.createElement("span");
  i.className = "info";
  i.textContent = "i";
  i.title = text;
  return i;
}

function rowFor(item) {
  const row = document.createElement("div");
  row.className = "row";
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = item.label;
  row.append(label, info(item.info));

  if (item.type === "slider") {
    const value = document.createElement("span");
    value.className = "value";
    label.appendChild(value);
    const input = document.createElement("input");
    input.type = "range";
    input.className = "slider";
    input.min = item.min;
    input.max = item.max;
    const paint = (v) => {
      value.textContent = `${v} ${item.unit}`.replace(" %", "%");
      input.style.setProperty("--p", `${((v - item.min) / (item.max - item.min)) * 100}%`);
    };
    let timer = null;
    input.addEventListener("input", () => {
      const v = Number(input.value);
      paint(v);
      // Manda com um pequeno intervalo: a barra acompanha enquanto arrasta.
      clearTimeout(timer);
      timer = setTimeout(() => save(item.key, v), 40);
    });
    row.appendChild(input);
    updaters.push(() => {
      if (document.activeElement === input) return;
      input.value = cfg[item.key];
      paint(cfg[item.key]);
    });
  } else if (item.type === "toggle") {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "switch";
    input.addEventListener("change", () => save(item.key, input.checked));
    row.appendChild(input);
    updaters.push(() => (input.checked = !!cfg[item.key]));
  } else if (item.type === "seg") {
    const seg = document.createElement("div");
    seg.className = "seg";
    const buttons = item.options.map(([v, text]) => {
      const b = document.createElement("button");
      b.textContent = text;
      b.addEventListener("click", () => save(item.key, v));
      seg.appendChild(b);
      return [v, b];
    });
    row.appendChild(seg);
    updaters.push(() => {
      for (const [v, b] of buttons) b.classList.toggle("active", cfg[item.key] === v);
      if (item.enabledBy) row.classList.toggle("disabled", !cfg[item.enabledBy]);
    });
  } else if (item.type === "button") {
    const b = document.createElement("button");
    b.className = "btn";
    b.textContent = item.text;
    b.addEventListener("click", () => item.action(b));
    row.appendChild(b);
  } else if (item.type === "monitors") {
    const dots = document.createElement("div");
    dots.className = "dots";
    row.appendChild(dots);
    const render = async () => {
      const mons = await invoke("get_monitors");
      dots.innerHTML = "";
      const primary = mons.find((m) => m.primary)?.index ?? 1;
      const current = cfg.display || primary;
      for (const m of mons) {
        const b = document.createElement("button");
        b.textContent = m.index;
        b.title = `${m.name || "Monitor"} — ${m.width}×${m.height}${m.primary ? " (principal)" : ""}`;
        b.classList.toggle("active", !cfg.all_displays && m.index === current);
        // O principal fica salvo como 0 ("sempre o principal").
        b.addEventListener("click", () => save("display_choice", m.primary ? 0 : m.index));
        dots.appendChild(b);
      }
      // Uma barra em cada monitor.
      if (mons.length > 1 || cfg.all_displays) {
        const all = document.createElement("button");
        all.textContent = "Todos";
        all.title = "Mostra a barra em todos os monitores";
        all.classList.toggle("active", !!cfg.all_displays);
        all.addEventListener("click", () => save("display_choice", "all"));
        dots.appendChild(all);
      }
    };
    updaters.push(render);
  }
  return row;
}

for (const [id, items] of Object.entries(SECTIONS)) {
  const card = $(id);
  for (const item of items) card.appendChild(rowFor(item));
}

function refreshControls() {
  for (const u of updaters) u();
  $("lat").value = cfg.latitude ?? "";
  $("lon").value = cfg.longitude ?? "";
}

async function save(key, value) {
  try {
    cfg = await invoke("set_setting", { key, value });
  } catch (err) {
    console.error(err);
    cfg = await invoke("get_settings"); // desfaz na tela o que nao pegou
  }
  refreshControls();
}

async function resetLayout(btn) {
  await emit("reset-layout");
  btn.textContent = "Restaurado";
  setTimeout(() => (btn.textContent = "Restaurar"), 1500);
}

// ---------------------------------------------------------------------------
// Clima
// ---------------------------------------------------------------------------

function parseCoord(v, max) {
  const t = v.trim().replace(",", ".");
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && Math.abs(n) <= max ? n : NaN;
}

$("btn-coords").addEventListener("click", async () => {
  const status = $("coords-status");
  const lat = parseCoord($("lat").value, 90);
  const lon = parseCoord($("lon").value, 180);
  status.classList.remove("error");
  if (Number.isNaN(lat) || Number.isNaN(lon) || (lat == null) !== (lon == null)) {
    status.textContent = "Informe latitude (-90 a 90) e longitude (-180 a 180), ou deixe as duas em branco.";
    status.classList.add("error");
    return;
  }
  try {
    cfg = await invoke("set_setting", { key: "location", value: { latitude: lat, longitude: lon } });
    status.textContent = lat == null ? "Usando a localização do Windows." : "Salvo.";
  } catch (err) {
    status.textContent = String(err);
    status.classList.add("error");
  }
});

// ---------------------------------------------------------------------------
// Aba Widgets
// ---------------------------------------------------------------------------

// Mesmos ids dos widgets da barra (ui/index.html).
// O terceiro campo e o glifo da Segoe Fluent Icons (icones do Windows 11).
const WIDGETS = [
  ["focus", "App em foco", "\uE7F4"],
  ["procs", "Programas que mais usam memória", "\uE9D9"],
  ["audio", "Microfone e som", "\uE720"],
  ["media", "Mídia em reprodução", "\uE8D6"],
  ["bright", "Brilho", "\uE706"],
  ["g-cpu", "CPU", "\uE950"],
  ["g-mem", "Memória (RAM)", "\uE964"],
  ["devices", "Bateria dos dispositivos (mouse, teclado, fones...)", "\uE772"],
  ["g-bat", "Bateria (só em notebooks)", "\uE83F"],
  ["btn-quick", "Configurações rápidas", "\uE713"],
  ["toggles", "Atalhos (Wi-Fi, notificações, Bluetooth...)", "\uE701"],
  ["clock", "Data, hora e clima", "\uE823"],
];
const HIDDEN_KEY = "hiddenWidgets";

function hiddenWidgets() {
  try {
    const v = JSON.parse(localStorage.getItem(HIDDEN_KEY));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function renderWidgets() {
  const hidden = new Set(hiddenWidgets());
  const list = $("widget-list");
  list.innerHTML = "";
  for (const [id, name, glyph] of WIDGETS) {
    const row = document.createElement("label");
    row.className = "row";
    const ico = document.createElement("i");
    ico.className = "fi row-ico";
    ico.setAttribute("aria-hidden", "true");
    ico.textContent = glyph;
    const label = document.createElement("span");
    label.className = "label";
    label.textContent = name;
    const sw = document.createElement("input");
    sw.type = "checkbox";
    sw.className = "switch";
    sw.checked = !hidden.has(id);
    sw.addEventListener("change", () => {
      const h = new Set(hiddenWidgets());
      if (sw.checked) h.delete(id);
      else h.add(id);
      localStorage.setItem(HIDDEN_KEY, JSON.stringify([...h]));
      emit("widgets-changed");
    });
    row.append(ico, label, sw);
    list.appendChild(row);
  }
}

// ---------------------------------------------------------------------------
// Abas e inicio (a janela e criada escondida e reaproveitada; recarrega ao abrir)
// ---------------------------------------------------------------------------

function showTab(name) {
  for (const t of document.querySelectorAll(".tab")) t.classList.toggle("active", t.dataset.tab === name);
  for (const p of document.querySelectorAll(".page")) p.classList.toggle("active", p.id === `page-${name}`);
  window.scrollTo(0, 0);
}

for (const t of document.querySelectorAll(".tab")) {
  t.addEventListener("click", () => showTab(t.dataset.tab));
}

async function reload() {
  // Na abertura do app o backend pode ainda nao estar pronto: tenta de novo.
  for (let i = 0; ; i++) {
    try {
      cfg = await invoke("get_settings");
      break;
    } catch (err) {
      if (i >= 100) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  refreshControls();
  renderWidgets();
  $("coords-status").textContent = "";
}

listen("settings-section", (e) => {
  const tab = { widgets: "widgets", atualizacoes: "sobre", sobre: "sobre" }[e.payload] || "geral";
  showTab(tab);
  reload();
});
listen("settings-changed", (e) => {
  cfg = e.payload;
  refreshControls();
});

showTab("geral");
reload();

// ---------------------------------------------------------------------------
// Aba Sobre: versao e atualizacoes
// ---------------------------------------------------------------------------

/** Notas da release em texto simples (tira a marcacao mais comum do Markdown). */
function plainNotes(md) {
  return (md || "")
    .replace(/\r/g, "")
    .replace(/^#+\s*/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^>\s?/gm, "")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .trim();
}

function showUpdateInfo(u) {
  $("upd-box").hidden = !u;
  $("tab-dot").hidden = !u;
  if (!u) return;
  $("upd-version").textContent = u.version;
  $("upd-notes").textContent = plainNotes(u.notes);
}

async function loadUpdate() {
  const r = await invoke("get_update");
  $("upd-current").textContent = `versão ${r.current}`;
  showUpdateInfo(r.update);
}

$("btn-check").addEventListener("click", async () => {
  const btn = $("btn-check");
  const status = $("upd-status");
  btn.disabled = true;
  status.classList.remove("error");
  status.textContent = "Procurando...";
  try {
    const u = await invoke("check_update");
    showUpdateInfo(u);
    status.textContent = u ? "" : "Você já tem a versão mais recente.";
  } catch (err) {
    status.textContent = `Não deu para verificar agora: ${err}`;
    status.classList.add("error");
  }
  btn.disabled = false;
});

$("btn-install").addEventListener("click", async () => {
  const btn = $("btn-install");
  const status = $("upd-status");
  btn.disabled = true;
  $("btn-check").disabled = true;
  $("upd-bar").hidden = false;
  status.classList.remove("error");
  status.textContent = "Baixando...";
  try {
    await invoke("install_update");
    // Em geral o app fecha antes de chegar aqui (o instalador assume).
    status.textContent = "Instalando... o taskdock vai reabrir sozinho.";
  } catch (err) {
    status.textContent = `Falha ao atualizar: ${err}`;
    status.classList.add("error");
    btn.disabled = false;
    $("btn-check").disabled = false;
  }
});

listen("update-available", (e) => showUpdateInfo(e.payload));
listen("update-progress", (e) => {
  const { downloaded, total } = e.payload;
  const mb = (b) => (b / 1048576).toFixed(1);
  if (total) {
    $("upd-fill").style.width = `${Math.min(100, (downloaded / total) * 100)}%`;
    $("upd-status").textContent = `Baixando... ${mb(downloaded)} de ${mb(total)} MB`;
    if (downloaded >= total) $("upd-status").textContent = "Instalando... o taskdock vai reabrir sozinho.";
  } else {
    $("upd-status").textContent = `Baixando... ${mb(downloaded)} MB`;
  }
});

loadUpdate();

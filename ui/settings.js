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
  // ----- Geral -----
  "sec-geral": [
    { type: "seg", key: "language", label: "Idioma", isNew: "lang@0.3.6", options: [["pt", "Português"], ["en", "English"]], info: "Idioma do taskdock: barra, menus e configurações." },
    { type: "toggle", key: "launch_at_startup", label: "Abrir com o Windows", info: "Abre o taskdock automaticamente quando você entra no Windows." },
  ],
  "sec-tela": [
    { type: "seg", key: "position", label: "Posição", options: [["bottom", "Embaixo"], ["top", "Em cima"]], info: "Borda da tela onde a barra fica." },
    { type: "monitors", key: "display", label: "Monitor", info: "Em qual monitor a barra fica. \"Todos\" mostra uma barra em cada monitor." },
    { type: "toggle", key: "replace_taskbar", label: "Substituir a barra do Windows", info: "Esconde a barra de tarefas do Windows e reserva o espaço para o taskdock." },
    { type: "seg", key: "taskbar_mode", label: "Barra de tarefas do Windows", options: [["hidden", "Oculta"], ["autohide", "Auto-ocultar"]], info: "Oculta: some de vez. Auto-ocultar: aparece ao encostar o mouse na borda da tela.", enabledBy: "replace_taskbar" },
    { type: "button", label: "Voltar para a barra do Windows", text: "Fechar dock", info: "Fecha o taskdock e devolve a barra de tarefas do Windows.", action: () => invoke("app_quit") },
  ],
  "sec-comportamento": [
    { type: "toggle", key: "hide_in_fullscreen", label: "Modo jogo", info: "Esconde a barra enquanto um jogo, vídeo ou app está em tela cheia." },
    { type: "toggle", key: "auto_hide", label: "Ocultar automaticamente", info: "A barra some quando o mouse sai dela e volta ao encostar o mouse na borda da tela." },
    { type: "toggle", key: "lock_dock", label: "Travar a barra", info: "Impede mudar os itens de lugar arrastando." },
    { type: "button", label: "Ordem dos itens", text: "Restaurar", info: "Volta widgets e apps para a posição original.", action: resetLayout },
  ],
  "sec-atalhos": [
    { type: "toggle", key: "win_hotkeys", label: "Atalhos dos apps", info: "Win+1…Win+0 abre o 1º…10º app da barra; Win+T alterna entre os apps abertos." },
    { type: "toggle", key: "card_hotkeys", label: "Atalhos dos cards", info: "Win+Alt + uma letra abre o card de um widget (lista abaixo). De novo fecha." },
  ],
  // ----- Barra -----
  "sec-estilo": [
    { type: "slider", key: "size", label: "Tamanho", min: 50, max: 150, unit: "%", info: "Escala da barra inteira (ícones, widgets e textos)." },
    { type: "slider", key: "spacing", label: "Espaçamento", min: 0, max: 16, unit: "px", info: "Espaço entre os itens da barra." },
    { type: "slider", key: "padding", label: "Margem interna", min: 0, max: 12, unit: "px", info: "Espaço entre os itens e as bordas da barra." },
    { type: "slider", key: "radius", label: "Raio dos cantos", min: 0, max: 24, unit: "px", info: "Arredondamento dos cantos dos apps e widgets." },
    { type: "slider", key: "edge_distance", label: "Distância da borda", min: 0, max: 40, unit: "px", info: "Folga entre a barra e a borda da tela (barra flutuante)." },
    { type: "toggle", key: "full_width", label: "Largura total", info: "Ligado: a barra ocupa a largura toda da tela. Desligado: só o tamanho do conteúdo, centralizada." },
  ],
  // ----- Apps -----
  "sec-start": [
    { type: "toggle", key: "start_button", label: "Mostrar o botão Iniciar", info: "A logo que abre o menu Iniciar do Windows (clique direito: atalhos do sistema)." },
  ],
  "sec-apps": [
    { type: "seg", key: "icon_size", label: "Tamanho dos ícones", options: [["small", "Pequeno"], ["medium", "Médio"], ["large", "Grande"]], info: "Tamanho dos ícones dos apps." },
    { type: "toggle", key: "app_cards", label: "Cartões dos apps", info: "Fundo arredondado atrás de cada app." },
    { type: "seg", key: "indicator", label: "Indicador de aberto", options: [["dot", "Ponto"], ["large", "Grande"], ["line", "Linha"]], info: "Marca embaixo dos apps abertos (a cor fica em Aparência > Cores)." },
    { type: "toggle", key: "app_badges", label: "Contador de janelas", info: "Bolinha no canto do app com o número de janelas abertas." },
    { type: "toggle", key: "magnification", label: "Ampliação", info: "Os ícones perto do cursor crescem, como no Dock do macOS." },
  ],
  "sec-janelas": [
    { type: "toggle", key: "group_windows", label: "Agrupar janelas", info: "Ligado: janelas do mesmo programa ficam num item só. Desligado: um item por janela." },
    { type: "toggle", key: "window_previews", label: "Prévia das janelas", info: "Miniaturas ao vivo das janelas ao parar o mouse num app aberto. Clique para trazer a janela; o X fecha." },
    { type: "toggle", key: "names_on_hover", label: "Nomes e dicas ao passar o mouse", info: "Nome dos apps e a dica dos widgets (volume, bateria, Wi-Fi...) ao parar o mouse. Desligado: nenhum balão aparece na barra." },
  ],
  // ----- Widgets -----
};

// ---------------------------------------------------------------------------
// Montagem das linhas
// ---------------------------------------------------------------------------

const updaters = []; // funcoes que atualizam os controles quando `cfg` muda

/** Coluna de texto da linha: titulo (com um valor ao lado, opcional) e legenda embaixo. */
function labelBlock(text, sub) {
  const label = document.createElement("span");
  label.className = "label";
  const title = document.createElement("span");
  title.className = "title";
  title.textContent = tr(text);
  label.appendChild(title);
  if (sub) {
    const s = document.createElement("span");
    s.className = "sub";
    s.textContent = tr(sub);
    label.appendChild(s);
  }
  return { label, title };
}

function rowFor(item) {
  const row = document.createElement("div");
  row.className = "row";
  const { label, title } = labelBlock(item.label, item.info);
  if (item.isNew) title.dataset.new = item.isNew;
  row.append(label);

  if (item.type === "slider") {
    const value = document.createElement("span");
    value.className = "value";
    title.appendChild(value);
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
      b.textContent = tr(text);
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
    b.textContent = tr(item.text);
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
        b.title = `${m.name || tr("Monitor")} — ${m.width}×${m.height}${m.primary ? tr(" (principal)") : ""}`;
        b.classList.toggle("active", !cfg.all_displays && m.index === current);
        // O principal fica salvo como 0 ("sempre o principal").
        b.addEventListener("click", () => save("display_choice", m.primary ? 0 : m.index));
        dots.appendChild(b);
      }
      // Uma barra em cada monitor.
      if (mons.length > 1 || cfg.all_displays) {
        const all = document.createElement("button");
        all.textContent = tr("Todos");
        all.title = tr("Mostra a barra em todos os monitores");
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

const SHORTCUTS = [
  ["Win + 1 … 0", "Abre (ou traz para a frente) o 1º…10º app da barra", "win_hotkeys"],
  ["Win + T", "Passa para o próximo app aberto", "win_hotkeys"],
  ["Win + Alt + V", "Card do som (volume e saída de áudio)", "card_hotkeys"],
  ["Win + Alt + M", "Card da música que está tocando", "card_hotkeys"],
  ["Win + Alt + N", "Notificações (e o Não perturbe)", "card_hotkeys"],
  ["Win + Alt + C", "Calendário, agenda e clima", "card_hotkeys"],
  ["Win + Alt + Q", "Configurações rápidas", "card_hotkeys"],
  ["Esc", "Fecha o card aberto", null],
];

function renderShortcuts() {
  const box = $("atalhos-list");
  box.innerHTML = "";
  for (const [keys, what, key] of SHORTCUTS) {
    const row = document.createElement("div");
    row.className = "row shortcut";
    row.classList.toggle("off", !!key && cfg[key] === false);
    const k = document.createElement("span");
    k.className = "keys";
    for (const part of keys.split(" + ")) {
      const kbd = document.createElement("kbd");
      kbd.textContent = part;
      k.appendChild(kbd);
    }
    const t = document.createElement("span");
    t.className = "label";
    t.innerHTML = `<span class="sub"></span>`;
    t.firstChild.textContent = tr(what);
    row.append(k, t);
    box.appendChild(row);
  }
}

function refreshControls() {
  renderShortcuts();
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
  btn.textContent = tr("Restaurado");
  setTimeout(() => (btn.textContent = tr("Restaurar")), 1500);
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
    status.textContent = tr("Informe latitude (-90 a 90) e longitude (-180 a 180), ou deixe as duas em branco.");
    status.classList.add("error");
    return;
  }
  try {
    cfg = await invoke("set_setting", { key: "location", value: { latitude: lat, longitude: lon } });
    status.textContent = tr(lat == null ? "Usando a localização do Windows." : "Salvo.");
  } catch (err) {
    status.textContent = String(err);
    status.classList.add("error");
  }
});

// ---------------------------------------------------------------------------
// Aba Widgets
// ---------------------------------------------------------------------------

// Mesmos ids dos widgets da barra (ui/index.html): id, nome curto (no bloco), descricao
// (dica ao passar o mouse) e glifo da Segoe Fluent Icons (icones do Windows 11).
const WIDGETS = [
  ["focus", "App em foco", "Ícone, memória e CPU do app na frente", "\uE737"],
  ["procs", "Top memória", "Programas que mais usam memória", "\uE9D9"],
  ["audio", "Áudio", "Microfone e som", "\uE720"],
  ["media", "Mídia", "Música ou vídeo tocando, com a capa", "\uE8D6"],
  ["bright", "Brilho", "Brilho da tela", "\uE706"],
  ["g-cpu", "CPU", "Uso do processador", "\uE950"],
  ["g-mem", "RAM", "Uso da memória", "\uE964"],
  ["devices", "Dispositivos", "Bateria do mouse, teclado, fones...", "\uE772"],
  ["g-bat", "Bateria", "Bateria do notebook (só em notebooks)", "\uE83F"],
  ["btn-quick", "Ajustes rápidos", "Abre as Configurações rápidas do Windows", "\uE9E9"],
  ["wifi", "Wi-Fi", "Liga/desliga o Wi-Fi e mostra as redes", "\uE701"],
  ["bluetooth", "Bluetooth", "Liga/desliga o Bluetooth e mostra os dispositivos", "\uE702"],
  ["hotspot", "Hotspot", "Hotspot móvel", "\uE704"],
  ["tray", "Ícones ocultos", "Ícones da área de notificação do Windows", "\uE70E"],
  ["notif", "Notificações", "Central de notificações", "\uEA8F"],
  ["clock", "Relógio", "Data, hora e clima", "\uE823"],
  ["btn-desktop", "Área de trabalho", "Mostrar a área de trabalho (minimiza tudo)", "\uE7F4"],
  ["desk-edge", "Canto invisível", "Faixa invisível no canto direito: clique para mostrar a área de trabalho", "\uE7F4"],
];
const HIDDEN_KEY = "hiddenWidgets";

function hiddenWidgets() {
  try {
    const v = JSON.parse(localStorage.getItem(HIDDEN_KEY));
    // Ate a 0.3.4 Wi-Fi, Bluetooth e hotspot eram um widget so ("toggles").
    return Array.isArray(v) ? v.flatMap((id) => (id === "toggles" ? ["wifi", "bluetooth", "hotspot"] : [id])) : [];
  } catch {
    return [];
  }
}

// Uma secao por widget: o cabecalho mostra/esconde na barra (interruptor) e abre as opcoes
// dele (borda, cor e o que for so dele). "Todos os widgets", em cima, muda tudo de uma vez.
const openWidgets = new Set(JSON.parse(sessionStorage.getItem("openWidgets") || "[]"));
const BORDER_WIDGETS = () => WIDGETS.map(([id]) => id).filter((id) => id !== "desk-edge");

function setWidgetShown(id, on) {
  const h = new Set(hiddenWidgets());
  if (on) h.delete(id);
  else h.add(id);
  localStorage.setItem(HIDDEN_KEY, JSON.stringify([...h]));
  updateWidgetCount();
  emit("widgets-changed");
}

/** Linha de cor com o botao de voltar ao padrao. */
function colorRow(a, key, name, desc, def) {
  const ctrl = document.createElement("div");
  ctrl.className = "color-ctrl";
  ctrl.appendChild(apColor(a[key] || def, (v, done) => saveAppearance({ [key]: v }, { now: done, live: !done })));
  if (a[key]) {
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "color-reset";
    reset.title = tr("Voltar ao padrão");
    reset.innerHTML = '<i class="fi" aria-hidden="true">&#xE7A7;</i>';
    reset.addEventListener("click", () => saveAppearance({ [key]: null }, { now: true }));
    ctrl.appendChild(reset);
  }
  return apRow(name, desc, ctrl).row;
}

/** Opcoes de um widget (aparecem ao abrir a secao dele). */
function widgetRows(id, a, off) {
  const rows = [];
  const sw = (on, fn) => apSwitch(on, fn);
  if (id !== "desk-edge") {
    rows.push(
      apRow("Borda", "Linha em volta deste widget na barra.", sw(!off.has(id), (on) => {
        const n = bordersOff(appearance());
        if (on) n.delete(id);
        else n.add(id);
        saveBorders(n);
      })).row,
    );
  }
  if (id === "media") {
    const opt = (key, name, desc) =>
      apRow(name, desc, sw(a[key] !== false, (on) => saveAppearance({ [key]: on ? null : false }, { now: true }))).row;
    rows.push(
      opt("mediaArt", "Capa", "A capa do álbum no card. Clique nela (ou no nome da música) para abrir o app."),
      opt("mediaProgress", "Barra de progresso", "Tempo da música; clique ou arraste para pular (se o app deixar)."),
      opt("mediaVolume", "Volume do app", "Barrinha que muda o volume só do app que está tocando."),
      opt("mediaTint", "Cores da capa", "O card fica no tom da capa. Desligado: usa as cores do tema dos cards."),
    );
  } else if (id === "clock") {
    rows.push(
      apRow(
        "Formato da hora",
        null,
        apSeg([[true, "24h"], [false, "12h"]], cfg.clock_24h !== false, (v) => save("clock_24h", v).then(renderWidgets)),
      ).row,
      apRow("Segundos", "Mostra os segundos na hora.", sw(!!a.clockSeconds, (on) => saveAppearance({ clockSeconds: on || null }, { now: true }))).row,
      apRow("Dia e data", "Dia da semana e data ao lado da hora.", sw(a.clockDate !== false, (on) => saveAppearance({ clockDate: on ? null : false }, { now: true }))).row,
      apRow("Clima", "Temperatura e ícone do tempo embaixo da hora.", sw(a.clockWeather !== false, (on) => saveAppearance({ clockWeather: on ? null : false }, { now: true }))).row,
      $("clock-coords"),
      agendaRow(),
    );
  } else if (id === "g-bat") {
    rows.push(
      apRow("Estilo", "Anel com a porcentagem ou só o símbolo pequeno com a barrinha.", apSeg([["ring", "Anel"], ["icon", "Símbolo"]], a.batStyle || "ring", (v) => saveAppearance({ batStyle: v === "ring" ? null : v }, { now: true }))).row,
      colorRow(a, "batColor", "Cor", "Cor da carga (abaixo de 15% usa a cor Crítico, em Aparência > Cores).", "#7ee2a0"),
    );
  } else if (id === "g-cpu") {
    rows.push(colorRow(a, "cpuColor", "Cor", "Anel na barra e gráfico no card.", "#4fc3f7"));
  } else if (id === "g-mem") {
    rows.push(colorRow(a, "ramColor", "Cor", "Anel na barra e gráfico no card.", "#2f7bff"));
  } else if (id === "desk-edge") {
    const r = document.createElement("div");
    r.className = "row";
    r.appendChild(labelBlock("Como funciona", "Uma faixa fina e invisível na ponta direita da barra: clique para minimizar tudo e de novo para trazer as janelas. Pode usar junto ou no lugar do botão Área de trabalho.").label);
    rows.push(r);
  }
  return rows;
}

/** Link iCal da agenda (Google Agenda, Outlook, iCloud) para o card do relogio. */
function agendaRow() {
  const row = document.createElement("div");
  row.className = "row col";
  const label = labelBlock(
    "Agenda (Google Agenda e outras)",
    "Mostra os próximos compromissos no card do relógio, com o botão Entrar das reuniões (Meet, Zoom, Teams). No Google Agenda: Configurações > clique na sua agenda > Integrar agenda > copie o Endereço secreto no formato iCal e cole aqui.",
  ).label;
  label.querySelector(".title").dataset.new = "calendar@0.3.11";
  const line = document.createElement("div");
  line.className = "coords";
  const input = document.createElement("input");
  input.type = "password";
  input.placeholder = tr("https://calendar.google.com/calendar/ical/.../basic.ics");
  input.value = cfg.calendar_url || "";
  input.spellcheck = false;
  input.addEventListener("focus", () => (input.type = "text"));
  input.addEventListener("blur", () => (input.type = "password"));
  const btn = document.createElement("button");
  btn.className = "btn";
  btn.textContent = tr("Salvar");
  const status = document.createElement("span");
  status.className = "status";
  btn.addEventListener("click", async () => {
    const v = input.value.trim();
    status.classList.remove("error");
    if (v && !/^(https|webcal):\/\//i.test(v)) {
      status.textContent = tr("O link precisa começar com https:// (o Endereço secreto no formato iCal).");
      status.classList.add("error");
      return;
    }
    await save("calendar_url", v || null);
    if (!v) {
      status.textContent = tr("Agenda desligada.");
      return;
    }
    status.textContent = tr("Testando...");
    try {
      const text = await invoke("calendar_fetch");
      const n = (text?.match(/BEGIN:VEVENT/g) || []).length;
      status.textContent = tr("Agenda conectada ({n} eventos). Abra o card do relógio para ver.", { n });
      emit("agenda-changed");
    } catch (err) {
      status.textContent = tr("Não deu para ler: {e}", { e: String(err) });
      status.classList.add("error");
    }
  });
  line.append(input, btn);
  row.append(label, line, status);
  return row;
}

/** "Todos os widgets": bordas, fundo dos icones e tema dos cards de uma vez. */
function renderWidgetsAll(a, off) {
  const box = $("ap-widgets-all");
  box.innerHTML = "";
  const ids = BORDER_WIDGETS();
  const offCount = ids.filter((id) => off.has(id)).length;
  const all = apSwitch(offCount === 0, (on) => {
    const n = bordersOff(appearance());
    for (const id of ids) on ? n.delete(id) : n.add(id);
    saveBorders(n);
  });
  all.indeterminate = offCount > 0 && offCount < ids.length;
  all.classList.toggle("partial", all.indeterminate);
  box.append(
    apRow("Bordas em todos", tr("Liga ou desliga a borda de todos os widgets de uma vez ({on} de {total} com borda). Cada widget também tem a dele, abaixo.", { on: ids.length - offCount, total: ids.length }), all).row,
    apRow("Fundo dos ícones", "Círculo atrás do microfone, som, Wi-Fi, Bluetooth e outros. Desligado: fica só o símbolo.", apSwitch(a.iconBg !== false, (on) => saveAppearance({ iconBg: on ? null : false }, { now: true }))).row,
    apRow(
      "Tema dos cards",
      "Os cards que abrem ao clicar nos widgets e os painéis de Wi-Fi e Bluetooth. Sistema: claro ou escuro conforme o Windows. Vidro fosco: o que está atrás fica borrado.",
      apSeg(
        [["system", "Sistema"], ["dark", "Escuro"], ["light", "Claro"], ["glass", "Vidro fosco"]],
        a.cardTheme || "system",
        (v) => saveAppearance({ cardTheme: v === "system" ? null : v }, { now: true }),
      ),
    ).row,
  );
  const how = document.createElement("div");
  how.className = "row";
  how.appendChild(labelBlock("Como abrir os cards", "Clique no widget (música, CPU, memória, bateria, relógio, notificações, configurações rápidas). Volume e microfone: botão direito.").label);
  box.appendChild(how);
}

/** Aba Apps: bordas dos apps e do botao Iniciar. */
function renderAppBorders(a, off) {
  const box = $("ap-app-borders");
  box.innerHTML = "";
  const row = (id, name, desc) =>
    apRow(name, desc, apSwitch(!off.has(id), (on) => {
      const n = bordersOff(appearance());
      if (on) n.delete(id);
      else n.add(id);
      saveBorders(n);
    })).row;
  box.append(row("tiles", "Borda nos apps", "Linha em volta de cada app na barra."), row("start", "Borda no botão Iniciar", "Linha em volta da logo (estilo Botão)."));
}

function renderWidgets() {
  const a = appearance();
  const off = bordersOff(a);
  renderWidgetsAll(a, off);
  renderAppBorders(a, off);
  const hidden = new Set(hiddenWidgets());
  const list = $("widget-list");
  // O campo do clima volta para o esconderijo antes de redesenhar (senao some junto).
  const coords = $("clock-coords");
  document.querySelector("#page-widgets > [hidden]").appendChild(coords);
  list.innerHTML = "";
  for (const [id, name, desc, glyph] of WIDGETS) {
    const sec = document.createElement("div");
    sec.className = "wsec";
    sec.classList.toggle("open", openWidgets.has(id));
    const head = document.createElement("div");
    head.className = "wtile";
    head.setAttribute("role", "button");
    head.tabIndex = 0;
    const on = !hidden.has(id);
    head.classList.toggle("on", on);
    const ico = document.createElement("i");
    ico.className = "fi wtile-ico";
    ico.setAttribute("aria-hidden", "true");
    ico.textContent = glyph;
    const text = document.createElement("span");
    text.className = "wtile-text";
    const label = document.createElement("span");
    label.className = "wtile-name";
    label.textContent = tr(name);
    const caption = document.createElement("span");
    caption.className = "wtile-desc";
    caption.textContent = tr(desc);
    text.append(label, caption);
    const show = apSwitch(on, (v) => {
      head.classList.toggle("on", v);
      setWidgetShown(id, v);
    });
    show.title = tr("Mostrar na barra");
    show.addEventListener("click", (e) => e.stopPropagation());
    const chev = document.createElement("i");
    chev.className = "fi wsec-chev";
    chev.setAttribute("aria-hidden", "true");
    chev.innerHTML = "&#xE70D;";
    head.append(ico, text, show, chev);
    const toggle = () => {
      sec.classList.toggle("open");
      if (sec.classList.contains("open")) openWidgets.add(id);
      else openWidgets.delete(id);
      sessionStorage.setItem("openWidgets", JSON.stringify([...openWidgets]));
    };
    head.addEventListener("click", toggle);
    head.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
    });
    const body = document.createElement("div");
    body.className = "wsec-body";
    for (const r of widgetRows(id, a, off)) body.appendChild(r);
    sec.append(head, body);
    list.appendChild(sec);
  }
  updateWidgetCount();
}

function updateWidgetCount() {
  const hidden = new Set(hiddenWidgets());
  const on = WIDGETS.filter(([id]) => !hidden.has(id)).length;
  $("widget-count").textContent = tr("{on} de {total} na barra", { on, total: WIDGETS.length });
  $("widgets-all").hidden = on === WIDGETS.length;
}

function setAllWidgets(show) {
  const ids = WIDGETS.map(([id]) => id);
  const h = new Set(hiddenWidgets());
  for (const id of ids) show ? h.delete(id) : h.add(id);
  localStorage.setItem(HIDDEN_KEY, JSON.stringify([...h]));
  renderWidgets();
  emit("widgets-changed");
}
$("widgets-all").addEventListener("click", () => setAllWidgets(true));

// ---------------------------------------------------------------------------
// Abas e inicio (a janela e criada escondida e reaproveitada; recarrega ao abrir)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Aba Aparencia: temas, cor de destaque, estilo das pilulas e fundo da barra.
// Fica no localStorage (compartilhado com a barra) e a barra aplica ao receber
// "appearance-changed".
// ---------------------------------------------------------------------------

const APPEARANCE_KEY = "appearance";
const APPEARANCE_IMAGE_KEY = "appearanceImage";

const ACCENTS = [
  ["#ff2d55", "Rosa"],
  ["#ff453a", "Vermelho"],
  ["#ff9f0a", "Laranja"],
  ["#ffd60a", "Amarelo"],
  ["#30d158", "Verde"],
  ["#64d2ff", "Ciano"],
  ["#0a84ff", "Azul"],
  ["#5e5ce6", "Índigo"],
  ["#bf5af2", "Roxo"],
  ["#f4f4f6", "Branco"],
];

// Temas prontos: um clique troca cores, estilo e fundo de uma vez.
const THEMES = [
  { name: "Padrão", a: {}, preview: ["#0b0b0c", "#161617", "#ff2d55"] },
  { name: "Grafite", a: { accent: "#0a84ff", pillColor: "#232326", bgColor: "#18181a" }, preview: ["#18181a", "#232326", "#0a84ff"] },
  { name: "Meia-noite", a: { accent: "#64d2ff", pillColor: "#14213b", bgType: "gradient", bgColor: "#070b16", bgColor2: "#0f1d3d", bgAngle: 90 }, preview: ["#070b16", "#14213b", "#64d2ff"] },
  { name: "Floresta", a: { accent: "#30d158", pillColor: "#15241b", bgType: "gradient", bgColor: "#07110b", bgColor2: "#0e2416", bgAngle: 90 }, preview: ["#07110b", "#15241b", "#30d158"] },
  { name: "Aurora", a: { accent: "#bf5af2", pillStyle: "glass", bgType: "gradient", bgColor: "#2a0f3d", bgColor2: "#0b3a4a", bgAngle: 90 }, preview: ["#2a0f3d", "#0b3a4a", "#bf5af2"] },
  { name: "Pôr do sol", a: { accent: "#ff9f0a", pillStyle: "glass", bgType: "gradient", bgColor: "#3d1010", bgColor2: "#4a2a08", bgAngle: 90 }, preview: ["#3d1010", "#4a2a08", "#ff9f0a"] },
  { name: "Vidro fosco", a: { accent: "#f4f4f6", pillStyle: "glass", bgType: "frosted", bgColor: "#000000", bgOpacity: 25 }, preview: ["#2a2a2e", "#3a3a3e", "#f4f4f6"] },
  { name: "Minimalista", a: { accent: "#f4f4f6", pillStyle: "flat", bgType: "transparent" }, preview: ["#00000000", "#00000000", "#f4f4f6"] },
];

function appearance() {
  try {
    return JSON.parse(localStorage.getItem(APPEARANCE_KEY)) || {};
  } catch {
    return {};
  }
}

let apTimer = null;
// `live`: o usuario ainda esta arrastando (slider/cor). Nao redesenha a aba, senao o
// controle que esta sendo arrastado e recriado e o arraste para no meio.
function saveAppearance(next, { replace = false, now = false, live = false } = {}) {
  const a = replace ? next : { ...appearance(), ...next };
  for (const k of Object.keys(a)) if (a[k] == null) delete a[k];
  localStorage.setItem(APPEARANCE_KEY, JSON.stringify(a));
  applyOwnAccent();
  if (!live) renderAppearance();
  // Arrastando um slider: manda com um pequeno intervalo.
  clearTimeout(apTimer);
  if (now) emit("appearance-changed");
  else apTimer = setTimeout(() => emit("appearance-changed"), 30);
}

/** A janela de configuracoes tambem usa a cor de destaque (sliders, links). */
function applyOwnAccent() {
  const acc = appearance().accent;
  const root = document.documentElement.style;
  if (acc) root.setProperty("--accent", acc);
  else root.removeProperty("--accent");
  // Texto sobre a cor de destaque (aba ativa...): escuro se ela for clara (branco, amarelo).
  root.setProperty("--on-accent", isLight(acc) ? "#111113" : "#fff");
}

/** Cor clara o bastante para texto branco ficar ilegivel por cima (luminancia relativa). */
function isLight(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const lin = (v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const l = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return l > 0.45;
}

function apRow(label, infoText, control) {
  const row = document.createElement("div");
  row.className = "row";
  const { label: l } = labelBlock(label, infoText);
  row.append(l);
  if (control) row.append(control);
  return { row, label: l };
}

function apSeg(options, value, onPick) {
  const seg = document.createElement("div");
  seg.className = "seg";
  for (const [v, text] of options) {
    const b = document.createElement("button");
    b.textContent = tr(text);
    b.classList.toggle("active", v === value);
    b.addEventListener("click", () => onPick(v));
    seg.appendChild(b);
  }
  return seg;
}

function apColor(value, onPick) {
  const wrap = document.createElement("label");
  wrap.className = "color-pick";
  const dot = document.createElement("span");
  dot.className = "color-dot";
  dot.style.background = value;
  const input = document.createElement("input");
  input.type = "color";
  input.value = value;
  const code = document.createElement("span");
  code.className = "color-code";
  code.textContent = value.toUpperCase();
  input.addEventListener("input", () => {
    dot.style.background = input.value;
    code.textContent = input.value.toUpperCase();
    onPick(input.value, false);
  });
  input.addEventListener("change", () => onPick(input.value, true));
  wrap.append(dot, code, input);
  return wrap;
}

function apSwitch(on, onChange) {
  const input = document.createElement("input");
  input.type = "checkbox";
  input.className = "switch";
  input.checked = on;
  input.addEventListener("change", () => onChange(input.checked));
  return input;
}

function apSlider(min, max, value, unit, onChange) {
  const box = document.createElement("div");
  box.className = "ap-slider";
  const v = document.createElement("span");
  v.className = "value";
  const input = document.createElement("input");
  input.type = "range";
  input.className = "slider";
  input.min = min;
  input.max = max;
  input.value = value;
  const paint = (x) => {
    v.textContent = `${x}${unit}`;
    input.style.setProperty("--p", `${((x - min) / (max - min)) * 100}%`);
  };
  paint(value);
  input.addEventListener("input", () => {
    paint(Number(input.value));
    onChange(Number(input.value), false);
  });
  // Soltou: agora sim pode redesenhar a aba.
  input.addEventListener("change", () => onChange(Number(input.value), true));
  box.append(v, input);
  return box;
}

/** Abre o arquivo escolhido como imagem. Le como data URL: a CSP do app (`img-src 'self'
 *  data:`) bloqueia URLs `blob:` (createObjectURL), e a imagem nunca carregava. */
function fileImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("imagem invalida"));
    reader.onload = () => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("imagem invalida"));
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

/** Reduz a imagem escolhida para o tamanho da barra (cabe no localStorage). */
function loadImage(file) {
  return fileImage(file).then((img) => {
    const maxW = 2560;
    const maxH = 400;
    const k = Math.min(1, maxW / img.width, maxH / img.height);
    // Recorta a faixa do meio na proporcao de uma barra larga (mais nitido que esticar).
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * k);
    c.height = Math.round(img.height * k);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.85);
  });
}

// Bordas: uma chave para todos e uma para cada item. Fica em `appearance.noBorder` (ids
// sem borda). Ate a 0.3.8 era so `appearance.borders = false` (todos sem borda).
const BORDER_ITEMS = [
  ["tiles", "Apps", "Ícones dos apps na barra", ""],
  ["start", "Botão Iniciar", "A logo, no canto da barra", ""],
  ...WIDGETS.filter(([id]) => id !== "desk-edge"), // o canto invisivel nao tem borda
];

function bordersOff(a) {
  if (a.borders === false) return new Set(BORDER_ITEMS.map(([id]) => id));
  return new Set(Array.isArray(a.noBorder) ? a.noBorder : []);
}

function saveBorders(off) {
  saveAppearance({ borders: null, noBorder: off.size ? [...off] : null }, { now: true });
}

// Cores de cada parte (por cima do tema; escolher um tema as limpa). [chave, nome, legenda, padrao]
const COLOR_GROUPS = [
  [
    "Barra",
    [
      ["textColor", "Texto", "Nomes, porcentagens, relógio e data.", "#f4f4f6"],
      ["iconColor", "Ícones", "Ícones dos botões: som, microfone, Wi-Fi, notificações...", "#f4f4f6"],
      ["btnColor", "Botões", "Círculos e cápsulas atrás dos ícones.", "#242426"],
      ["borderColor", "Bordas", "Contorno dos widgets e dos apps (se as bordas estiverem ligadas).", "#2a2a2b"],
      ["trackColor", "Trilhos", "Fundo dos anéis de CPU, RAM e bateria e das barras.", "#2a2a2d"],
      ["dotColor", "Indicador de app aberto", "Ponto e barrinha embaixo dos apps. Padrão: a cor de destaque.", null],
    ],
  ],
  [
    "Alertas",
    [
      ["warnColor", "Atenção", "Uso alto (CPU acima de 70%, memória acima de 75%).", "#ffb86b"],
      ["badColor", "Crítico", "Uso muito alto e bateria baixa.", "#ff5f6d"],
    ],
  ],
  [
    "Cards",
    [
      ["cardBg", "Fundo", "Fundo dos cards e dos painéis de Wi-Fi e Bluetooth.", "#1b1b1d"],
      ["cardText", "Texto", "Textos dos cards.", "#f4f4f6"],
      ["cardRow", "Linhas e botões", "Itens das listas, botões e blocos dentro dos cards.", "#2a2a2d"],
    ],
  ],
];
// Restaurar todas as cores tambem limpa as dos widgets (CPU, memoria, bateria).
const COLOR_KEYS = [...COLOR_GROUPS.flatMap(([, items]) => items.map(([k]) => k)), "cpuColor", "ramColor", "batColor"];

function renderColors(a) {
  const box = $("ap-colors");
  if (!box) return;
  box.innerHTML = "";
  for (const [group, items] of COLOR_GROUPS) {
    const h = document.createElement("div");
    h.className = "color-group";
    h.textContent = tr(group);
    box.appendChild(h);
    for (const [key, name, desc, def] of items) {
      const value = a[key] || def || a.accent || "#ff2d55";
      const ctrl = document.createElement("div");
      ctrl.className = "color-ctrl";
      ctrl.appendChild(apColor(value, (v, done) => saveAppearance({ [key]: v }, { now: done, live: !done })));
      if (a[key]) {
        const reset = document.createElement("button");
        reset.type = "button";
        reset.className = "color-reset";
        reset.title = tr("Voltar ao padrão");
        reset.innerHTML = '<i class="fi" aria-hidden="true">&#xE7A7;</i>';
        reset.addEventListener("click", () => saveAppearance({ [key]: null }, { now: true }));
        ctrl.appendChild(reset);
      }
      box.appendChild(apRow(name, desc, ctrl).row);
    }
  }
  if (COLOR_KEYS.some((k) => a[k])) {
    const row = document.createElement("div");
    row.className = "row";
    const b = document.createElement("button");
    b.className = "btn";
    b.textContent = tr("Restaurar todas as cores");
    b.addEventListener("click", () => saveAppearance(Object.fromEntries(COLOR_KEYS.map((k) => [k, null])), { now: true }));
    row.appendChild(b);
    box.appendChild(row);
  }
}

/** Logo enviada: cabe inteira num quadrado de 128 px (sem cortar, fundo transparente). */
function loadLogo(file) {
  return fileImage(file).then((img) => {
    const size = 128;
    const w = img.naturalWidth || size;
    const h = img.naturalHeight || size;
    const k = Math.min(size / w, size / h);
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const ctx = c.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, (size - w * k) / 2, (size - h * k) / 2, w * k, h * k);
    return c.toDataURL("image/png");
  });
}

let winAccent = null;

function renderAppearance() {
  const a = appearance();

  // Temas
  const themes = $("ap-themes");
  themes.innerHTML = "";
  for (const t of THEMES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "theme";
    const own = ["imageBlur", "imageDim", "noBorder", "borders", "logo", "logoStyle", "iconBg", "cardTheme", "batStyle", "font", "animations", "clockSeconds", "clockDate", "clockWeather", "mediaArt", "mediaProgress", "mediaVolume", "mediaTint"]; // nao fazem parte do tema
    const same = JSON.stringify(t.a) === JSON.stringify(Object.fromEntries(Object.entries(a).filter(([k]) => !own.includes(k))));
    b.classList.toggle("active", same);
    const [bg, pill, acc] = t.preview;
    const prev = document.createElement("span");
    prev.className = "theme-prev";
    const dock = document.createElement("span");
    dock.className = "theme-dock";
    const kind = t.a.bgType || "solid";
    if (kind === "gradient") dock.style.background = `linear-gradient(90deg, ${t.a.bgColor}, ${t.a.bgColor2})`;
    else if (kind === "frosted") dock.classList.add("frosted");
    else if (kind === "transparent") dock.classList.add("clear");
    else dock.style.background = bg;
    // Apps de exemplo; o ultimo leva a cor de destaque do tema.
    for (const c of ["#0a84ff", "#30d158", "#ff9f0a", "#ff453a", acc]) {
      const p = document.createElement("span");
      p.className = "theme-app";
      p.style.background = c;
      if (t.a.pillStyle === "glass") p.style.boxShadow = "0 0 0 1.5px rgba(255,255,255,0.35)";
      else if (t.a.pillStyle !== "flat") p.style.boxShadow = `0 0 0 1.5px ${pill}`;
      dock.appendChild(p);
    }
    prev.appendChild(dock);
    const name = document.createElement("span");
    name.className = "theme-name";
    name.textContent = tr(t.name);
    b.append(prev, name);
    b.addEventListener("click", () => {
      // Mantem a imagem de fundo guardada (so troca o tipo de fundo), as bordas e a logo.
      const keep = Object.fromEntries(own.map((k) => [k, a[k]]));
      saveAppearance({ ...t.a, ...keep }, { replace: true, now: true });
    });
    themes.appendChild(b);
  }

  // Cor de destaque
  const acc = a.accent || "#ff2d55";
  const sw = $("ap-accents");
  sw.innerHTML = "";
  const swatch = (color, title, extraClass) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `swatch ${extraClass || ""}`;
    b.title = tr(title);
    b.style.background = color;
    b.classList.toggle("active", acc.toLowerCase() === color.toLowerCase());
    b.addEventListener("click", () => saveAppearance({ accent: color === "#ff2d55" ? null : color }, { now: true }));
    return b;
  };
  for (const [c, n] of ACCENTS) sw.appendChild(swatch(c, n));
  if (winAccent) sw.appendChild(swatch(winAccent, "Cor do Windows", "win"));
  const custom = apColor(acc, (v, done) => saveAppearance({ accent: v }, { now: done, live: !done }));
  custom.classList.add("custom");
  custom.title = tr("Outra cor");
  sw.appendChild(custom);

  // Logo do botao Iniciar: automatica (acompanha a cor de destaque) ou uma das cores.
  const logos = $("ap-logos");
  logos.innerHTML = "";
  const logoBtn = (id, title, extraClass) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `logo-pick ${extraClass || ""}`;
    b.title = tr(title);
    b.classList.toggle("active", (a.logo || null) === id);
    const img = document.createElement("img");
    img.src = logoSrc(id ?? logoForAccent(a.accent));
    img.alt = "";
    img.draggable = false;
    b.appendChild(img);
    b.addEventListener("click", () => saveAppearance({ logo: id }, { now: true }));
    return b;
  };
  logos.appendChild(logoBtn(null, "Automática: acompanha a cor de destaque", "auto"));
  for (const [id, name] of LOGOS) logos.appendChild(logoBtn(id, name));

  // Logo propria: escolhida (com um X para remover) e o "+" para enviar/trocar.
  if (customLogo()) {
    const mine = logoBtn("custom", "Sua logo", "custom");
    mine.querySelector("img").src = customLogo();
    const rm = document.createElement("span");
    rm.className = "logo-remove";
    rm.title = tr("Remover");
    rm.textContent = "×";
    rm.addEventListener("click", (e) => {
      e.stopPropagation();
      localStorage.removeItem(CUSTOM_LOGO_KEY);
      saveAppearance({ logo: a.logo === "custom" ? null : a.logo }, { now: true });
    });
    mine.appendChild(rm);
    logos.appendChild(mine);
  }
  const file = document.createElement("input");
  file.type = "file";
  file.accept = "image/png,image/jpeg,image/webp,image/svg+xml,image/gif,image/bmp,image/x-icon";
  file.hidden = true;
  const add = document.createElement("button");
  add.type = "button";
  add.className = "logo-pick add";
  add.title = tr(customLogo() ? "Trocar sua logo" : "Enviar sua logo (PNG, JPG, SVG...)");
  add.textContent = "+";
  add.addEventListener("click", () => file.click());
  file.addEventListener("change", async () => {
    const f = file.files?.[0];
    if (!f) return;
    try {
      localStorage.setItem(CUSTOM_LOGO_KEY, await loadLogo(f));
      saveAppearance({ logo: "custom" }, { now: true });
    } catch {
      add.title = tr("Imagem inválida");
      add.classList.add("error");
    }
  });
  logos.append(add, file);

  // Estilo da logo: grande (a marca do taskdock) ou dentro de um botao como os apps.
  const ls = $("ap-logo-style");
  ls.innerHTML = "";
  ls.append(
    labelBlock("Estilo da logo", "Grande e Média: sem fundo, como a marca do taskdock. Botão: num cartão do tamanho de um app.").label,
    apSeg(
      [["large", "Grande"], ["medium", "Média"], ["button", "Botão"]],
      a.logoStyle === "button" || a.logoStyle === "medium" ? a.logoStyle : "large",
      (v) => saveAppearance({ logoStyle: v === "large" ? null : v }, { now: true }),
    ),
  );

  // Estilo das pilulas
  const st = $("ap-style");
  st.innerHTML = "";
  st.append(
    apRow(
      "Estilo dos widgets",
      "Como os apps e widgets aparecem na barra: Sólido (cartões), Vidro (translúcido), Contorno (só a borda) ou Sem fundo.",
      apSeg(
        [["solid", "Sólido"], ["glass", "Vidro"], ["outline", "Contorno"], ["flat", "Sem fundo"]],
        a.pillStyle || "solid",
        (v) => saveAppearance({ pillStyle: v === "solid" ? null : v }, { now: true }),
      ),
    ).row,
  );
  // Fonte da barra e dos cards (as que vem com o Windows).
  st.append(
    apRow(
      "Fonte",
      "Letra da barra e dos cards.",
      apSeg(
        [["default", "Padrão"], ["segoe", "Segoe UI"], ["bahnschrift", "Bahnschrift"], ["cascadia", "Cascadia"], ["georgia", "Georgia"], ["comic", "Comic"]],
        a.font || "default",
        (v) => saveAppearance({ font: v === "default" ? null : v }, { now: true }),
      ),
    ).row,
  );
  // Animacoes (hover, cards abrindo, barra deslizando).
  st.append(apRow("Animações", "Movimentos suaves ao passar o mouse, abrir cards e mostrar ou esconder a barra. Desligado: tudo instantâneo.", apSwitch(a.animations !== false, (on) => saveAppearance({ animations: on ? null : false }, { now: true }))).row);
  if (!a.pillStyle || a.pillStyle === "solid") {
    st.append(apRow("Cor dos widgets", "Cor de fundo dos cartões dos widgets e apps.", apColor(a.pillColor || "#161617", (v, done) => saveAppearance({ pillColor: v }, { now: done, live: !done }))).row);
  }
  renderColors(a);
  renderWidgets();

  // Fundo da barra
  const bgEl = $("ap-bg");
  bgEl.innerHTML = "";
  const type = a.bgType || "solid";
  bgEl.append(
    apRow(
      "Tipo",
      "Cor sólida, gradiente de duas cores, vidro fosco (o que está atrás fica borrado, como no Windows 11), transparente (só os widgets) ou uma imagem sua.",
      apSeg(
        [["solid", "Cor"], ["gradient", "Gradiente"], ["frosted", "Vidro fosco"], ["transparent", "Transparente"], ["image", "Imagem"]],
        type,
        (v) => saveAppearance({ bgType: v === "solid" ? null : v }, { now: true }),
      ),
    ).row,
  );
  if (type === "solid" || type === "gradient") {
    bgEl.append(apRow(type === "gradient" ? "Cor inicial" : "Cor", null, apColor(a.bgColor || "#0b0b0c", (v, done) => saveAppearance({ bgColor: v }, { now: done, live: !done }))).row);
  }
  if (type === "gradient") {
    bgEl.append(apRow("Cor final", null, apColor(a.bgColor2 || "#1b2a4a", (v, done) => saveAppearance({ bgColor2: v }, { now: done, live: !done }))).row);
    bgEl.append(
      apRow(
        "Direção",
        null,
        apSeg([[90, "→"], [270, "←"], [0, "↑"], [180, "↓"], [135, "↘"]], a.bgAngle ?? 90, (v) => saveAppearance({ bgAngle: v }, { now: true })),
      ).row,
    );
  }
  if (type === "solid" || type === "gradient") {
    bgEl.append(apRow("Opacidade", "Abaixo de 100% a barra fica translúcida e mostra o que está atrás.", apSlider(10, 100, a.bgOpacity ?? 100, "%", (v, done) => saveAppearance({ bgOpacity: v === 100 ? null : v }, { now: done, live: !done }))).row);
  }
  if (type === "frosted") {
    bgEl.append(apRow("Cor do vidro", "Cor por cima do vidro fosco.", apColor(a.bgColor || "#0b0b0c", (v, done) => saveAppearance({ bgColor: v }, { now: done, live: !done }))).row);
    bgEl.append(apRow("Intensidade da cor", "Quanto da cor aparece por cima do vidro: 0% é só o vidro.", apSlider(0, 90, a.bgOpacity ?? 35, "%", (v, done) => saveAppearance({ bgOpacity: v }, { now: done, live: !done }))).row);
  }
  if (type === "image") {
    const has = !!localStorage.getItem(APPEARANCE_IMAGE_KEY);
    const pick = document.createElement("div");
    pick.className = "img-pick";
    if (has) {
      const thumb = document.createElement("span");
      thumb.className = "img-thumb";
      thumb.style.backgroundImage = `url("${localStorage.getItem(APPEARANCE_IMAGE_KEY)}")`;
      pick.appendChild(thumb);
    }
    const file = document.createElement("input");
    file.type = "file";
    file.accept = "image/*";
    file.hidden = true;
    const choose = document.createElement("button");
    choose.className = "btn";
    choose.textContent = tr(has ? "Trocar" : "Escolher imagem");
    choose.addEventListener("click", () => file.click());
    file.addEventListener("change", async () => {
      const f = file.files?.[0];
      if (!f) return;
      try {
        localStorage.setItem(APPEARANCE_IMAGE_KEY, await loadImage(f));
        saveAppearance({ bgType: "image" }, { now: true });
      } catch {
        choose.textContent = tr("Imagem inválida");
      }
    });
    pick.append(choose, file);
    if (has) {
      const rm = document.createElement("button");
      rm.className = "btn";
      rm.textContent = tr("Remover");
      rm.addEventListener("click", () => {
        localStorage.removeItem(APPEARANCE_IMAGE_KEY);
        saveAppearance({ bgType: null }, { now: true });
      });
      pick.appendChild(rm);
    }
    bgEl.append(apRow("Imagem", "A imagem cobre a barra inteira (corta o que sobrar). Prefira imagens largas.", pick).row);
    bgEl.append(apRow("Escurecer", "Deixa a imagem mais escura para os widgets ficarem legíveis.", apSlider(0, 80, a.imageDim ?? 30, "%", (v, done) => saveAppearance({ imageDim: v }, { now: done, live: !done }))).row);
    bgEl.append(apRow("Desfoque", "Desfoca a imagem.", apSlider(0, 20, a.imageBlur ?? 0, "px", (v, done) => saveAppearance({ imageBlur: v }, { now: done, live: !done }))).row);
  }
}

function shareStatus(text, error) {
  $("ap-share-row").hidden = false;
  const st = $("ap-share-status");
  st.textContent = tr(text);
  st.classList.toggle("error", !!error);
  clearTimeout(shareStatus.t);
  shareStatus.t = setTimeout(() => ($("ap-share-row").hidden = true), 4000);
}
$("ap-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(JSON.stringify({ taskdockTheme: 1, appearance: appearance() }));
    shareStatus("Tema copiado. Cole em outro PC (Colar tema) ou mande para alguém.");
  } catch {
    shareStatus("Não deu para copiar.", true);
  }
});
$("ap-paste").addEventListener("click", async () => {
  try {
    const data = JSON.parse(await navigator.clipboard.readText());
    if (data?.taskdockTheme !== 1 || typeof data.appearance !== "object") throw new Error();
    saveAppearance(data.appearance, { replace: true, now: true });
    shareStatus("Tema aplicado.");
  } catch {
    shareStatus("Copie um tema do taskdock primeiro (botão Copiar tema).", true);
  }
});

$("ap-reset").addEventListener("click", () => {
  localStorage.removeItem(APPEARANCE_IMAGE_KEY);
  saveAppearance({}, { replace: true, now: true });
});

invoke("get_windows_accent")
  .then((c) => {
    winAccent = c;
    renderAppearance();
  })
  .catch(() => {});
applyOwnAccent();
renderAppearance();

/** Pontinho na aba quando a pagina dela tem novidade ainda nao vista. */
function paintTabNews() {
  for (const t of document.querySelectorAll(".tab")) {
    const page = $(`page-${t.dataset.tab}`);
    const keys = [...(page?.querySelectorAll("[data-new]") || [])].map((el) => el.dataset.new);
    const want = keys.some(isNew);
    const dot = t.querySelector(":scope > .news-dot");
    if (want && !dot) t.appendChild(newsDot());
    else if (!want && dot) dot.remove();
  }
}

/** Abrir a aba conta como ver as novidades dela: o pontinho da aba some; os das linhas
 *  ficam ate a proxima vez que a janela abrir, para o usuario achar o que mudou. */
function seeTab(name) {
  const page = $(`page-${name}`);
  if (!page) return;
  markSeen(...[...page.querySelectorAll("[data-new]")].map((el) => el.dataset.new));
  paintTabNews();
}

function showTab(name, see = true) {
  sessionStorage.setItem("settingsTab", name);
  if (see) seeTab(name);
  for (const t of document.querySelectorAll(".tab")) t.classList.toggle("active", t.dataset.tab === name);
  for (const p of document.querySelectorAll(".page")) p.classList.toggle("active", p.id === `page-${name}`);
  document.querySelector(".content").scrollTo(0, 0);
}

for (const t of document.querySelectorAll(".tab")) {
  t.addEventListener("click", () => showTab(t.dataset.tab));
}

async function reload() {
  // Na abertura do app o backend pode ainda nao estar pronto: tenta de novo.
  for (let i = 0; ; i++) {
    try {
      cfg = await invoke("get_settings");
      syncLang(cfg);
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

function openSection(name) {
  // A janela acabou de abrir: pontinhos de acordo com o que ja foi visto.
  paintNews(document.querySelector(".content"));
  paintTabNews();
  const tab = { widgets: "widgets", aparencia: "aparencia", atualizacoes: "sobre", sobre: "sobre", geral: "geral", apps: "apps", barra: "dock", dock: "dock", atalhos: "geral" }[name] || "geral";
  showTab(tab);
  reload();
}
listen("settings-section", (e) => openSection(e.payload));
// A janela so e criada ao abrir: a aba pedida fica guardada no backend.
invoke("take_settings_section")
  .then((s) => openSection(s || "geral"))
  .catch(() => {});
listen("settings-changed", (e) => {
  cfg = e.payload;
  refreshControls();
});

// A janela nasce escondida: so pinta os pontinhos, sem contar a aba como vista.
paintNews(document.querySelector(".content"));
paintTabNews();
showTab(sessionStorage.getItem("settingsTab") || "dock", false);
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
  $("upd-current").textContent = tr("Versão {v}", { v: r.current });
  showUpdateInfo(r.update);
}

$("btn-check").addEventListener("click", async () => {
  const btn = $("btn-check");
  const status = $("upd-status");
  btn.disabled = true;
  status.classList.remove("error");
  status.textContent = tr("Procurando...");
  try {
    const u = await invoke("check_update");
    showUpdateInfo(u);
    status.textContent = u ? "" : tr("Você já tem a versão mais recente.");
  } catch (err) {
    status.textContent = tr("Não deu para verificar agora: {err}", { err });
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
  status.textContent = tr("Baixando...");
  try {
    await invoke("install_update");
    // Em geral o app fecha antes de chegar aqui (o instalador assume).
    status.textContent = tr("Instalando... o taskdock vai reabrir sozinho.");
  } catch (err) {
    status.textContent = tr("Falha ao atualizar: {err}", { err });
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
    $("upd-status").textContent = tr("Baixando... {mb} de {total} MB", { mb: mb(downloaded), total: mb(total) });
    if (downloaded >= total) $("upd-status").textContent = tr("Instalando... o taskdock vai reabrir sozinho.");
  } else {
    $("upd-status").textContent = tr("Baixando... {mb} MB", { mb: mb(downloaded) });
  }
});

loadUpdate();

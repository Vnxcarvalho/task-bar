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
    { type: "seg", key: "language", label: "Idioma", isNew: "lang@0.3.6", options: [["pt", "Português"], ["en", "English"]], info: "Idioma do Dockia: barra, menus e configurações." },
    { type: "toggle", key: "launch_at_startup", label: "Abrir com o Windows", info: "Abre o Dockia automaticamente quando você entra no Windows." },
  ],
  "sec-tela": [
    { type: "seg", key: "position", label: "Posição", options: [["bottom", "Embaixo"], ["top", "Em cima"]], info: "Borda da tela onde a barra fica." },
    { type: "monitors", key: "display", label: "Monitor", info: "Em qual monitor a barra fica. \"Todos\" mostra uma barra em cada monitor." },
    { type: "toggle", key: "replace_taskbar", label: "Substituir a barra do Windows", info: "Esconde a barra de tarefas do Windows e reserva o espaço para o Dockia." },
    { type: "seg", key: "taskbar_mode", label: "Barra de tarefas do Windows", options: [["hidden", "Oculta"], ["autohide", "Auto-ocultar"]], info: "Oculta: some de vez. Auto-ocultar: aparece ao encostar o mouse na borda da tela.", enabledBy: "replace_taskbar", adv: true },
    { type: "toggle", key: "reserve_space", label: "Reservar espaço na tela", isNew: "tela@0.3.12", info: "Mantém apps maximizados (ex.: WhatsApp) sem ficarem cobertos pela barra, mesmo quando a barra do Windows também estiver ativa.", disabledBy: "auto_hide" },
    { type: "toggle", key: "monitor_apps_only", label: "Apenas apps deste monitor", isNew: "tela@0.3.12", info: "Em vários monitores, cada barra mostra os apps fixados e apenas as janelas abertas naquele monitor.", enabledBy: "all_displays", adv: true },
    { type: "button", label: "Voltar para a barra do Windows", text: "Fechar dock", info: "Fecha o Dockia e devolve a barra de tarefas do Windows.", action: () => invoke("app_quit") },
  ],
  "sec-comportamento": [
    { type: "toggle", key: "hide_in_fullscreen", label: "Modo jogo", info: "Esconde a barra apenas no monitor onde há um jogo, vídeo ou app em tela cheia." },
    { type: "toggle", key: "auto_hide", label: "Ocultar automaticamente", info: "A barra some quando o mouse sai dela e volta ao encostar o mouse na borda da tela." },
    { type: "slider", key: "auto_hide_delay", label: "Atraso ao auto-ocultar", isNew: "behavior@0.3.12", min: 200, max: 3000, step: 100, unit: "ms", info: "Tempo de espera após o mouse sair da barra antes de esconder.", enabledBy: "auto_hide", adv: true },
    { type: "seg", key: "middle_click_action", label: "Botão do meio nos apps", isNew: "behavior@0.3.12", options: [["new_window", "Nova janela"], ["close", "Fechar"], ["kill", "Finalizar"], ["none", "Nada"]], info: "Ação ao clicar com a rodinha do mouse sobre um app na barra.", adv: true },
    { type: "seg", key: "bar_dblclick_action", label: "Duplo clique na barra", isNew: "behavior@0.3.12", options: [["none", "Nada"], ["desktop", "Área de trab."], ["taskmgr", "Ger. Tarefas"], ["lock", "Bloquear"]], info: "Ação ao dar duplo clique num espaço vazio da barra.", adv: true },
    { type: "seg", key: "bar_scroll_action", label: "Roda do mouse na barra", isNew: "behavior@0.3.12", options: [["none", "Nada"], ["volume", "Volume"], ["cycle_apps", "Alternar apps"]], info: "Ação ao rolar a rodinha do mouse sobre o fundo da barra.", adv: true },
    { type: "toggle", key: "app_menu_system", label: "Atalhos do sistema no menu de apps", isNew: "behavior@0.3.12", info: "Mostra Gerenciador de Tarefas, Explorador, Executar, Desligar e Área de trabalho no menu do botão direito dos apps.", adv: true },
    { type: "toggle", key: "lock_dock", label: "Travar a barra", info: "Impede mudar os itens de lugar arrastando." },
    { type: "button", label: "Ordem dos itens", text: "Restaurar", info: "Volta widgets e apps para a posição original.", action: resetLayout, adv: true },
  ],
  "sec-atalhos": [
    { type: "toggle", key: "clipboard_hotkey", label: "Área de transferência própria (Win+V)", isNew: "shortcuts@0.3.12", info: "Substitui o Win+V do Windows pelo histórico próprio do Dockia (textos, prints, busca, snippets e cores)." },
    { type: "toggle", key: "extra_hotkeys", label: "Atalhos de produtividade e Busca rápida", isNew: "shortcuts@0.3.12", info: "Win+Alt+Espaço (Busca rápida e calculadora), T (Sempre no topo), L (Mover monitor), D (Não perturbe), K (Finalizar app), G (Microfone), H/S (Barra/Config), ←/→/P (Mídia) e Ctrl+Shift+V (Colar texto puro)." },
    { type: "toggle", key: "win_hotkeys", label: "Atalhos dos apps", info: "Win+1…Win+0 abre o 1º…10º app da barra; Win+T alterna entre os apps abertos.", adv: true },
    { type: "toggle", key: "card_hotkeys", label: "Atalhos dos cards", info: "Win+Alt + uma letra abre o card de um widget (lista abaixo). De novo fecha.", adv: true },
  ],
  // ----- Barra -----
  "sec-estilo": [
    { type: "slider", key: "size", label: "Tamanho", min: 50, max: 150, unit: "%", info: "Escala da barra inteira (ícones, widgets e textos)." },
    { type: "slider", key: "spacing", label: "Espaçamento", min: 0, max: 16, unit: "px", info: "Espaço entre os itens da barra.", adv: true },
    { type: "slider", key: "padding", label: "Margem interna", min: 0, max: 12, unit: "px", info: "Espaço entre os itens e as bordas da barra.", adv: true },
    { type: "slider", key: "radius", label: "Raio dos cantos", min: 0, max: 24, unit: "px", info: "Arredondamento dos cantos dos apps e widgets." },
    { type: "slider", key: "edge_distance", label: "Distância da borda", min: 0, max: 40, unit: "px", info: "Folga entre a barra e a borda da tela (barra flutuante)." },
    { type: "toggle", key: "full_width", label: "Largura total", info: "Ligado: a barra ocupa a largura toda da tela. Desligado: só o tamanho do conteúdo." },
    { type: "seg", key: "bar_align", label: "Alinhamento da barra", isNew: "dock-fine@0.3.12", options: [["left", "Esquerda"], ["center", "Centro"], ["right", "Direita"]], info: "Posição horizontal quando a largura total está desligada.", disabledBy: "full_width", adv: true },
  ],
  // ----- Apps -----
  "sec-start": [
    { type: "toggle", key: "start_button", label: "Mostrar o botão Iniciar", info: "A logo que abre o menu Iniciar do Windows (clique direito: atalhos do sistema)." },
  ],
  "sec-apps": [
    { type: "seg", key: "icon_size", label: "Tamanho dos ícones", options: [["small", "Pequeno"], ["medium", "Médio"], ["large", "Grande"]], info: "Tamanho dos ícones dos apps." },
    { type: "toggle", key: "app_cards", label: "Cartões dos apps", info: "Fundo arredondado atrás de cada app." },
    { type: "seg", key: "indicator", label: "Indicador de aberto", options: [["dot", "Ponto"], ["large", "Grande"], ["line", "Linha"]], info: "Marca embaixo dos apps abertos (a cor fica em Aparência > Cores).", adv: true },
    { type: "seg", key: "hover_effect", label: "Efeito ao passar o mouse", isNew: "apps@0.3.12", options: [["lift", "Elevar"], ["bounce", "Saltar"], ["none", "Nenhum"]], info: "Animação dos ícones dos apps ao passar o cursor.", adv: true },
    { type: "toggle", key: "app_badges", label: "Contador de janelas", info: "Bolinha no canto do app com o número de janelas abertas.", adv: true },
    { type: "toggle", key: "magnification", label: "Ampliação", info: "Os ícones perto do cursor crescem, como no Dock do macOS." },
  ],
  "sec-janelas": [
    { type: "toggle", key: "group_windows", label: "Agrupar janelas", info: "Ligado: janelas do mesmo programa ficam num item só. Desligado: um item por janela.", adv: true },
    { type: "toggle", key: "window_previews", label: "Prévia das janelas", info: "Miniaturas ao vivo das janelas ao parar o mouse num app aberto. Clique para trazer; clique do meio ou X fecha; pino fixa no topo." },
    { type: "toggle", key: "names_on_hover", label: "Nomes e dicas ao passar o mouse", info: "Nome dos apps e a dica dos widgets (volume, bateria, Wi-Fi...) ao parar o mouse. Desligado: nenhum balão aparece na barra.", adv: true },
  ],
  // ----- Widgets -----
  // ----- Contas -----
  "sec-checklist": [
    { type: "toggle", key: "checklist_notify", label: "Avisar mudanças", info: "Item novo para você revisar, item que voltou para revisão e, nos seus itens, aprovado, reprovado ou ajustes solicitados." },
    { type: "toggle", key: "checklist_reminders", label: "Lembrar de revisar", info: "Enquanto um item marcado para você estiver em Aguardando revisão, um aviso com som se repete até alguém aprovar, reprovar ou pedir ajustes." },
    { type: "seg", key: "checklist_interval", label: "Intervalo do lembrete", options: [[5, "5 min"], [10, "10 min"], [15, "15 min"], [30, "30 min"]], info: "O primeiro lembrete sai depois desse tempo em Aguardando revisão e depois se repete no mesmo intervalo.", enabledBy: "checklist_reminders" },
  ],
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
  if (item.adv) row.dataset.adv = "1";
  const { label, title } = labelBlock(item.label, item.info);
  if (item.isNew) title.dataset.new = item.isNew;
  row.append(label);

  const applyEnabled = () => {
    const dis = (item.enabledBy && !cfg[item.enabledBy]) || (item.disabledBy && !!cfg[item.disabledBy]);
    if (item.enabledBy || item.disabledBy) row.classList.toggle("disabled", !!dis);
  };

  if (item.type === "slider") {
    const value = document.createElement("span");
    value.className = "value";
    title.appendChild(value);
    const input = document.createElement("input");
    input.type = "range";
    input.className = "slider";
    input.min = item.min;
    input.max = item.max;
    if (item.step) input.step = item.step;
    const paint = (v) => {
      value.textContent = `${v} ${item.unit}`.replace(" %", "%").replace(" ms", "ms");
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
      applyEnabled();
      if (document.activeElement === input) return;
      const v = cfg[item.key] ?? item.min;
      input.value = v;
      paint(v);
    });
  } else if (item.type === "toggle") {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "switch";
    input.addEventListener("change", () => save(item.key, input.checked));
    row.appendChild(input);
    updaters.push(() => {
      applyEnabled();
      input.checked = !!cfg[item.key];
    });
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
      applyEnabled();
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
  ["Win + Alt + Espaço", "Busca rápida: apps, janelas abertas, comandos e calculadora ao vivo", "extra_hotkeys"],
  ["Win + V", "Histórico da área de transferência (textos, prints, links, cores e snippets)", "clipboard_hotkey"],
  ["Ctrl + Shift + V", "Colar texto puro (remove formatação HTML/RTF automaticamente)", "extra_hotkeys"],
  ["Win + Alt + T", "Alternar Sempre no topo na janela ativa", "extra_hotkeys"],
  ["Win + Alt + L", "Mover a janela ativa para o próximo monitor", "extra_hotkeys"],
  ["Win + Alt + D", "Ligar / desligar Não perturbe imediatamente", "extra_hotkeys"],
  ["Win + Alt + G", "Mutar / desmutar o microfone globalmente", "extra_hotkeys"],
  ["Win + Alt + K", "Finalizar tarefa da janela ativa (igual Gerenciador de Tarefas)", "extra_hotkeys"],
  ["Win + Alt + ← / → / P", "Controles de mídia: faixa anterior, próxima e tocar/pausar", "extra_hotkeys"],
  ["Win + Alt + H", "Mostrar / ocultar a barra do Dockia", "extra_hotkeys"],
  ["Win + Alt + S", "Abrir as Configurações do Dockia", "extra_hotkeys"],
  ["Win + 1 … 0", "Abre (ou traz para a frente) o 1º…10º app da barra", "win_hotkeys"],
  ["Win + T", "Passa para o próximo app aberto", "win_hotkeys"],
  ["Win + Alt + V", "Card do som (volume e saída de áudio)", "card_hotkeys"],
  ["Win + Alt + M", "Card da música que está tocando", "card_hotkeys"],
  ["Win + Alt + N", "Notificações (e o Não perturbe)", "card_hotkeys"],
  ["Win + Alt + C", "Calendário e clima", "card_hotkeys"],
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

// Mesmos ids dos widgets da barra (ui/index.html): [id, nome curto, descricao, glifo, categoria].
const WIDGETS = [
  ["focus", "App em foco", "Ícone, memória, CPU e controles rápidos do app ativo", "\uE737", "system"],
  ["procs", "Top processos", "Programas que mais usam memória ou CPU", "\uE9D9", "system"],
  ["g-cpu", "CPU", "Uso do processador e gráfico ao vivo", "\uE950", "system"],
  ["g-mem", "RAM", "Uso de memória e processos", "\uE964", "system"],
  ["disk", "Armazenamento", "Espaço usado nos discos e acesso rápido no Explorador", "\uEDA2", "system"],
  ["devices", "Dispositivos", "Bateria do mouse, teclado, fones...", "\uE772", "system"],
  ["g-bat", "Bateria", "Bateria do notebook (só em notebooks)", "\uE83F", "system"],
  ["audio", "Áudio", "Microfone, som e mixer por app", "\uE720", "media"],
  ["media", "Mídia", "Música ou vídeo tocando, com capa e controles", "\uE8D6", "media"],
  ["bright", "Brilho", "Brilho da tela e predefinições rápidas", "\uE706", "media"],
  ["btn-quick", "Ajustes rápidos", "Card de atalhos rápidos, som, brilho e bateria", "\uE9E9", "media"],
  ["wifi", "Rede e Wi-Fi", "Status da internet (cabo/Wi-Fi/sem internet), velocidade opcional e redes Wi-Fi", "\uE701", "media"],
  ["bluetooth", "Bluetooth", "Liga/desliga o Bluetooth e mostra os dispositivos", "\uE702", "media"],
  ["hotspot", "Hotspot", "Hotspot móvel", "\uE704", "media"],
  ["tray", "Ícones ocultos", "Ícones da área de notificação do Windows", "\uE70E", "util"],
  ["notif", "Notificações", "Central de notificações e Não perturbe", "\uEA8F", "util"],
  ["clock", "Relógio", "Data, hora, calendário e clima", "\uE823", "util"],
  ["timer", "Temporizador", "Pomodoro, contagem regressiva e cronômetro", "\uE916", "util"],
  ["notes", "Notas rápidas", "Checklist de tarefas e bloco de rascunho", "\uE70B", "util"],
  ["tools", "Ferramentas", "Captura de tela, área de transf., emojis, terminal...", "\uEC7A", "util"],
  ["clip", "Área de transferência", "Histórico próprio (Win+V) com textos, prints, busca, links e snippets", "\uF0E3", "util"],
  ["power", "Energia", "Bloquear, suspender, hibernar, reiniciar e desligar", "\uE7E8", "util"],
  ["btn-desktop", "Área de trabalho", "Minimiza tudo ou executa ação rápida", "\uE7F4", "util"],
  ["desk-edge", "Canto invisível", "Faixa invisível no canto direito para minimizar tudo", "\uE7F4", "util"],
];

const WIDGET_CATS = [
  ["all", "Todos"],
  ["active", "Ativos"],
  ["system", "Sistema"],
  ["media", "Mídia & Controle"],
  ["util", "Utilidades"],
];

// Widgets que permitem trocar o icone principal na barra (mesmo mapa do ui/main.js).
const ICON_WIDGETS = new Set([
  "btn-quick", "wifi", "bluetooth", "hotspot", "tray", "notif", "timer", "notes",
  "tools", "clip", "power", "bright", "g-cpu", "g-mem", "disk", "btn-desktop",
]);

// Galeria de icones Fluent prontos para escolher com 1 clique.
const ICON_GALLERY = [
  "\uE950", "\uE964", "\uEDA2", "\uE968", "\uE706", "\uE701", "\uE702", "\uE704",
  "\uE9E9", "\uEA8F", "\uE916", "\uE70B", "\uEC7A", "\uE7E8", "\uE7F4", "\uE70E",
  "\uE713", "\uE734", "\uE735", "\uE945", "\uE770", "\uE756", "\uE72E", "\uE708",
  "\uE8B7", "\uE9D9", "\uE7C4", "\uE767", "\uE7F6", "\uE8D6", "\uE721", "\uE823",
];

const QUICK_TILES_LIST = [
  ["wifi", "Wi-Fi"],
  ["bt", "Bluetooth"],
  ["hotspot", "Hotspot"],
  ["out", "Som"],
  ["mic", "Microfone"],
  ["night", "Luz noturna"],
  ["dnd", "Não perturbe"],
  ["awake", "Manter acordado"],
  ["screenshot", "Captura"],
  ["lock", "Bloquear"],
];

let widgetCat = "all";
let knownDisks = [];
invoke("get_disks")
  .then((list) => {
    if (Array.isArray(list)) {
      knownDisks = list;
      renderWidgets();
    }
  })
  .catch(() => {});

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
// dele (borda, cor, icone e opcoes proprias). "Todos os widgets", em cima, muda tudo de uma vez.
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

function saveWidget(id, patch, opts = { now: true }) {
  const a = appearance();
  const widgets = { ...(a.widgets || {}) };
  const cur = { ...(widgets[id] || {}), ...patch };
  for (const k of Object.keys(cur)) if (cur[k] == null || cur[k] === "") delete cur[k];
  if (Object.keys(cur).length) widgets[id] = cur;
  else delete widgets[id];
  saveAppearance({ widgets: Object.keys(widgets).length ? widgets : null }, opts);
}

function resetWidget(id) {
  const a = appearance();
  const widgets = { ...(a.widgets || {}) };
  delete widgets[id];
  const off = bordersOff(a);
  off.delete(id);
  const patch = {
    widgets: Object.keys(widgets).length ? widgets : null,
    borders: null,
    noBorder: off.size ? [...off] : null,
  };
  if (id === "g-cpu") patch.cpuColor = null;
  if (id === "g-mem") patch.ramColor = null;
  if (id === "disk") patch.diskColor = null;
  if (id === "g-bat") {
    patch.batColor = null;
    patch.batStyle = null;
  }
  if (id === "media") {
    patch.mediaArt = null;
    patch.mediaProgress = null;
    patch.mediaVolume = null;
    patch.mediaTint = null;
    patch.mediaTintMode = null;
    patch.mediaCustomOpacity = null;
    patch.mediaOpacity = null;
  }
  if (id === "clock") {
    patch.clockSeconds = null;
    patch.clockDate = null;
    patch.clockWeather = null;
  }
  saveAppearance(patch, { now: true });
}

function widgetHasCustom(id, a, off) {
  if (a.widgets?.[id] && Object.keys(a.widgets[id]).length) return true;
  if (id !== "desk-edge" && off.has(id)) return true;
  if (id === "g-cpu" && a.cpuColor) return true;
  if (id === "g-mem" && a.ramColor) return true;
  if (id === "disk" && a.diskColor) return true;
  if (id === "g-bat" && (a.batColor || a.batStyle)) return true;
  if (id === "media" && (a.mediaArt === false || a.mediaProgress === false || a.mediaVolume === false || a.mediaTint === false || a.mediaTintMode === "vibrant" || a.mediaCustomOpacity)) return true;
  if (id === "clock" && (a.clockSeconds || a.clockDate === false || a.clockWeather === false)) return true;
  return false;
}

/** Linha de cor (aparencia global) com o botao de voltar ao padrao. */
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

/** Linha de cor especifica de um widget (appearance.widgets[id][field]). */
function wColorRow(id, w, field, name, desc, def) {
  const ctrl = document.createElement("div");
  ctrl.className = "color-ctrl";
  ctrl.appendChild(apColor(w[field] || def, (v, done) => saveWidget(id, { [field]: v }, { now: done, live: !done })));
  if (w[field]) {
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "color-reset";
    reset.title = tr("Voltar ao padrão");
    reset.innerHTML = '<i class="fi" aria-hidden="true">&#xE7A7;</i>';
    reset.addEventListener("click", () => saveWidget(id, { [field]: null }, { now: true }));
    ctrl.appendChild(reset);
  }
  return apRow(name, desc, ctrl).row;
}

/** Subtitulo interno dentro do card de opcoes do widget. */
function wGroup(text) {
  const g = document.createElement("div");
  g.className = "wsec-group";
  g.textContent = tr(text);
  return g;
}

/** Seletor visual de icone do widget (glifos Fluent + simbolo/emoji proprio). */
function iconPickerRow(id, w, defaultGlyph) {
  const row = document.createElement("div");
  row.className = "row col";
  row.appendChild(labelBlock("Ícone personalizado", "Escolha um ícone Fluent ou digite qualquer emoji/símbolo.").label);
  const picker = document.createElement("div");
  picker.className = "icon-picker";

  const grid = document.createElement("div");
  grid.className = "icon-grid";
  const glyphs = [defaultGlyph, ...ICON_GALLERY.filter((g) => g !== defaultGlyph)];
  for (const g of glyphs) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "icon-opt";
    const isDefault = g === defaultGlyph;
    const isActive = isDefault ? !w.icon : w.icon === g;
    b.classList.toggle("active", isActive);
    b.innerHTML = `<i class="fi" aria-hidden="true">${g}</i>`;
    b.title = isDefault ? tr("Ícone padrão") : tr("Usar este ícone");
    b.addEventListener("click", () => saveWidget(id, { icon: isDefault ? null : g }, { now: true }));
    grid.appendChild(b);
  }

  const customRow = document.createElement("div");
  customRow.className = "icon-custom-row";
  const inp = document.createElement("input");
  inp.type = "text";
  inp.className = "icon-custom";
  inp.maxLength = 4;
  inp.placeholder = tr("Emoji ou símbolo");
  if (w.icon && !glyphs.includes(w.icon)) inp.value = w.icon;
  const applyBtn = document.createElement("button");
  applyBtn.type = "button";
  applyBtn.className = "btn";
  applyBtn.textContent = tr("Usar");
  const applyVal = () => {
    const v = inp.value.trim();
    saveWidget(id, { icon: v || null }, { now: true });
  };
  applyBtn.addEventListener("click", applyVal);
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") applyVal();
  });
  customRow.append(inp, applyBtn);
  if (w.icon) {
    const clr = document.createElement("button");
    clr.type = "button";
    clr.className = "link-btn";
    clr.textContent = tr("Padrão");
    clr.addEventListener("click", () => saveWidget(id, { icon: null }, { now: true }));
    customRow.appendChild(clr);
  }

  picker.append(grid, customRow);
  row.appendChild(picker);
  return row;
}

/** Opcoes completas de um widget (aparecem ao expandir o card dele). */
function widgetRows(id, a, off, defaultGlyph) {
  const rows = [];
  const w = a.widgets?.[id] || {};
  const sw = (on, fn) => apSwitch(on, fn);
  const wSw = (field, def, name, desc) =>
    apRow(name, desc, sw(def ? w[field] !== false : !!w[field], (on) => saveWidget(id, { [field]: on === def ? null : on }, { now: true }))).row;
  const wSeg = (field, def, options, name, desc) =>
    apRow(name, desc, apSeg(options, w[field] ?? def, (v) => saveWidget(id, { [field]: v === def ? null : v }, { now: true }))).row;

  // --- 1. Opcoes exclusivas de comportamento / estilo deste widget ---
  const spec = [];
  if (id === "focus") {
    spec.push(
      wSeg("width", "normal", [["compact", "Compacto"], ["normal", "Normal"], ["wide", "Largo"]], "Largura", "Tamanho do cartão do app em foco na barra."),
      wSw("showSub", true, "Mostrar RAM e CPU", "Exibe o consumo ao lado do nome do app."),
      wSw("showTitle", true, "Mostrar título da janela", "Exibe o título da aba/documento abaixo do nome."),
      wSw("showBar", true, "Barra de memória", "Linha colorida na base indicando uso de RAM."),
      wColorRow(id, w, "barColor", "Cor da barra de memória", "Cor personalizada para a barrinha do App em foco.", a.accent || DEFAULT_ACCENT),
    );
  } else if (id === "procs") {
    spec.push(
      wSeg("metric", "mem", [["mem", "Memória"], ["cpu", "CPU"]], "Métrica exibida", "Mostra os processos que mais consomem RAM ou processador."),
      wSeg("rows", 3, [[2, "2 linhas"], [3, "3 linhas"]], "Quantidade de processos", "Quantos apps aparecem no widget."),
      wSw("showIcons", true, "Mostrar ícones", "Ícone de cada programa ao lado do nome."),
      wSeg("width", "normal", [["compact", "Compacto"], ["normal", "Normal"], ["wide", "Largo"]], "Largura", null),
    );
  } else if (id === "audio") {
    spec.push(
      wSw("showMic", true, "Botão do microfone", "Mostra o botão de silenciar/ativar o microfone."),
      wSw("showOut", true, "Botão de som", "Mostra o botão de volume na barra."),
      wSw("showPct", false, "Mostrar porcentagem", "Exibe o % do volume ao lado do ícone de som."),
      wSeg("outIcon", "speaker", [["speaker", "Alto-falante"], ["headphones", "Fone"]], "Ícone de saída", null),
      wSeg("clickAction", "mute", [["mute", "Silenciar"], ["mixer", "Abrir mixer"]], "Clique no botão de som", "O botão direito continua abrindo o slider vertical."),
      wSeg("scrollStep", 2, [[2, "2%"], [5, "5%"], [10, "10%"]], "Passo da roda do mouse", "Quanto o volume muda ao girar a rodinha sobre o som."),
    );
  } else if (id === "media") {
    const opt = (key, name, desc) =>
      apRow(name, desc, sw(a[key] !== false, (on) => saveAppearance({ [key]: on ? null : false }, { now: true }))).row;
    spec.push(
      wSeg("width", "normal", [["compact", "Compacto"], ["normal", "Normal"], ["wide", "Largo"]], "Largura na barra", null),
      wSw("showArt", true, "Capa no fundo da barra", "Mostra a capa desfocada atrás do título na barra."),
      wSw("showCtrl", true, "Botões na barra", "Controles Anterior / Tocar / Próxima direto na barra."),
      wSw("scrollTitle", true, "Rolar título longo", "Anima o nome da música quando não cabe no espaço."),
      opt("mediaArt", "Capa no card", "A capa do álbum no card. Clique nela (ou no nome da música) para abrir o app."),
      opt("mediaProgress", "Barra de progresso", "Tempo da música no card; clique ou arraste para pular."),
      opt("mediaVolume", "Volume do app", "Barrinha que muda o volume só do app que está tocando."),
      opt("mediaTint", "Cores da capa", "O card fica no tom da capa. Desligado: usa as cores do tema."),
    );
    if (a.mediaTint !== false) {
      spec.push(
        apRow(
          "Intensidade das cores",
          "Suave: tom discreto padrão. Vibrante: realça as cores reais da capa (branco mais branco, roxo mais roxo, etc.) mantendo a transparência configurada.",
          apSeg(
            [["normal", "Suave"], ["vibrant", "Vibrante"]],
            a.mediaTintMode === "vibrant" ? "vibrant" : "normal",
            (v) => saveAppearance({ mediaTintMode: v === "normal" ? null : v }, { now: true }),
          ),
        ).row,
      );
    }
    spec.push(
      apRow(
        "Transparência própria do card de música",
        "Ativa uma porcentagem de opacidade/transparência diferente só para o card de música, independente dos outros cards.",
        sw(!!a.mediaCustomOpacity, (on) => saveAppearance({ mediaCustomOpacity: on || null }, { now: true })),
      ).row,
    );
    if (a.mediaCustomOpacity) {
      spec.push(
        apRow(
          "Opacidade do card de música",
          "Quanto menor, mais transparente fica o card de música.",
          apSlider(15, 100, a.mediaOpacity ?? 70, "%", (v, done) => saveAppearance({ mediaOpacity: v }, { now: done, live: !done })),
        ).row,
      );
    }
  } else if (id === "bright") {
    spec.push(
      wSeg("style", "slider", [["slider", "Slider"], ["compact", "Compacto"]], "Estilo na barra", "Slider completo ou apenas ícone + porcentagem (clique abre o card)."),
      wColorRow(id, w, "barColor", "Cor da barra de brilho", "Cor de preenchimento do controle de brilho.", a.accent || DEFAULT_ACCENT),
    );
  } else if (id === "g-cpu") {
    spec.push(
      wSeg("style", "ring", [["ring", "Anel"], ["bar", "Barra"], ["text", "Texto"]], "Estilo na barra", null),
      colorRow(a, "cpuColor", "Cor do medidor", "Anel/barra no widget e gráfico no card.", "#4fc3f7"),
      apRow("Limite de atenção", "A partir desta % o medidor muda para a cor de atenção.", apSlider(40, 95, w.warn ?? 70, "%", (v, done) => saveWidget(id, { warn: v === 70 ? null : v }, { now: done, live: !done }))).row,
      apRow("Limite crítico", "A partir desta % o medidor muda para a cor crítica.", apSlider(50, 99, w.bad ?? 90, "%", (v, done) => saveWidget(id, { bad: v === 90 ? null : v }, { now: done, live: !done }))).row,
      wSeg("clickAction", "card", [["card", "Card CPU"], ["taskmgr", "Ger. Tarefas"]], "Ação ao clicar", null),
    );
  } else if (id === "g-mem") {
    spec.push(
      wSeg("style", "ring", [["ring", "Anel"], ["bar", "Barra"], ["text", "Texto"]], "Estilo na barra", null),
      wSeg("unit", "pct", [["pct", "Porcentagem (%)"], ["gb", "Gigabytes (GB)"]], "Unidade exibida", null),
      colorRow(a, "ramColor", "Cor do medidor", "Anel/barra no widget e gráfico no card.", "#2f7bff"),
      apRow("Limite de atenção", null, apSlider(40, 95, w.warn ?? 75, "%", (v, done) => saveWidget(id, { warn: v === 75 ? null : v }, { now: done, live: !done }))).row,
      apRow("Limite crítico", null, apSlider(50, 99, w.bad ?? 90, "%", (v, done) => saveWidget(id, { bad: v === 90 ? null : v }, { now: done, live: !done }))).row,
      wSeg("clickAction", "card", [["card", "Card RAM"], ["taskmgr", "Ger. Tarefas"]], "Ação ao clicar", null),
    );
  } else if (id === "disk") {
    const driveOpts = [["auto", "Auto"], ...knownDisks.slice(0, 4).map((d) => [d.drive, d.drive])];
    spec.push(
      wSeg("style", "ring", [["ring", "Anel"], ["bar", "Barra"], ["text", "Texto"]], "Estilo na barra", null),
      wSeg("drive", "auto", driveOpts, "Unidade monitorada", "Qual disco aparece na barra (o card sempre mostra todos)."),
      colorRow(a, "diskColor", "Cor do medidor", "Anel/barra na barra e barras no card de Armazenamento.", "#a78bfa"),
      apRow("Limite de atenção", null, apSlider(50, 95, w.warn ?? 80, "%", (v, done) => saveWidget(id, { warn: v === 80 ? null : v }, { now: done, live: !done }))).row,
      apRow("Limite crítico", null, apSlider(60, 99, w.bad ?? 92, "%", (v, done) => saveWidget(id, { bad: v === 92 ? null : v }, { now: done, live: !done }))).row,
    );
  } else if (id === "g-bat") {
    spec.push(
      apRow(
        "Estilo",
        "Anel, símbolo simples ou símbolo com porcentagem.",
        apSeg(
          [["ring", "Anel"], ["icon", "Símbolo"], ["icon-pct", "Símbolo + %"]],
          a.batStyle || "ring",
          (v) => saveAppearance({ batStyle: v === "ring" ? null : v }, { now: true }),
        ),
      ).row,
      colorRow(a, "batColor", "Cor da bateria", "Cor da carga normal.", "#30d158"),
      apRow("Alerta bateria baixa", "Fica vermelho abaixo desta porcentagem.", apSlider(5, 35, w.low ?? 15, "%", (v, done) => saveWidget(id, { low: v === 15 ? null : v }, { now: done, live: !done }))).row,
      wSw("showBolt", true, "Ícone de raio ao carregar", "Mostra o símbolo de raio quando a bateria está carregando."),
      wColorRow(id, w, "boltColor", "Cor do raio", "Cor personalizada para o ícone de raio enquanto carrega.", "#ffffff"),
    );
  } else if (id === "devices") {
    spec.push(
      wSw("showBolt", true, "Ícone de raio ao carregar", "Mostra o símbolo de raio nos periféricos enquanto carregam."),
      wColorRow(id, w, "boltColor", "Cor do raio", "Cor personalizada para o ícone de raio nos periféricos.", "#30d158"),
    );
    spec.push(wSeg("style", "ring", [["ring", "Anel"], ["compact", "Compacto"]], "Estilo na barra", null));
  } else if (id === "wifi") {
    spec.push(
      wSw("showSpeed", true, "Mostrar velocidade na barra", "Exibe a taxa de download/upload ao vivo ao lado do ícone de rede (desligue para ficar só o ícone)."),
      wSeg("speedStyle", "both", [["both", "Download e Upload"], ["compact", "Só Download"]], "Velocidade exibida", null),
      wSeg("unit", "bytes", [["bytes", "KB/s · MB/s"], ["bits", "Kb/s · Mb/s"]], "Unidade de velocidade", null),
      wColorRow(id, w, "dlColor", "Cor de Download", "Seta na barra e linha no gráfico.", "#3ccf6e"),
      wColorRow(id, w, "ulColor", "Cor de Upload", "Seta na barra e linha no gráfico.", "#4fc3f7"),
    );
  } else if (id === "tray") {
    spec.push(
      wSeg(
        "clickAction",
        "card",
        [["card", "Card do Dockia"], ["windows", "Bandeja do Windows"]],
        "Ação ao clicar",
        "O botão direito na setinha sempre abre a outra opção (a bandeja nativa do Windows tem os menus próprios de cada app).",
      ),
    );
  } else if (id === "clip") {
    const r = document.createElement("div");
    r.className = "row";
    r.appendChild(labelBlock("Como usar", "Aperte Win+V em qualquer app (ou clique neste botão) para abrir o histórico de textos, prints, links e cores. Use o botão + Snippet para fixar textos frequentes.").label);
    spec.push(r);
  } else if (id === "notif") {
    spec.push(
      wSeg("badgeStyle", "dot", [["dot", "Bolinha"], ["count", "Número"]], "Indicador de notificações", "Mostra uma bolinha ou o número exato de avisos no sino."),
      wSw("rightClickDnd", true, "Botão direito: Não perturbe", "Alterna o modo Não perturbe clicando com o botão direito no sino."),
    );
  } else if (id === "clock") {
    spec.push(
      apRow(
        "Formato da hora",
        null,
        apSeg([[true, "24h"], [false, "12h"]], cfg.clock_24h !== false, (v) => save("clock_24h", v).then(renderWidgets)),
      ).row,
      apRow("Segundos", "Mostra os segundos na hora.", sw(!!a.clockSeconds, (on) => saveAppearance({ clockSeconds: on || null }, { now: true }))).row,
      apRow("Dia e data", "Dia da semana e data ao lado da hora.", sw(a.clockDate !== false, (on) => saveAppearance({ clockDate: on ? null : false }, { now: true }))).row,
      wSeg("dateFmt", "short", [["short", "9 Dez"], ["numeric", "09/12"], ["full", "09/12/26"]], "Formato da data", null),
      wSeg("layout", "split", [["split", "Lado a lado"], ["stack", "Empilhado"]], "Disposição", "Organiza hora e data lado a lado ou uma embaixo da outra."),
      apRow("Clima", "Temperatura e ícone do tempo no relógio.", sw(a.clockWeather !== false, (on) => saveAppearance({ clockWeather: on ? null : false }, { now: true }))).row,
      wSeg("tempUnit", "c", [["c", "°C"], ["f", "°F"]], "Unidade de temperatura", null),
      wSeg("firstDay", 0, [[0, "Domingo"], [1, "Segunda"]], "Início da semana no calendário", null),
      wSw("rightClickCopy", false, "Botão direito: copiar data e hora", "Copia a data e a hora atuais ao clicar com o botão direito no relógio (desativado por padrão)."),
      $("clock-coords"),
    );
  } else if (id === "timer") {
    spec.push(
      wSeg("pomodoroMin", 25, [[15, "15m"], [25, "25m"], [45, "45m"], [50, "50m"]], "Duração padrão do Pomodoro", null),
      wSw("showText", true, "Mostrar tempo na barra", "Exibe a contagem regressiva ao lado do ícone enquanto roda."),
      wSw("sound", true, "Som ao terminar", "Toca um aviso suave quando o temporizador chega a zero."),
      wSw("autoDnd", false, "Ativar Não perturbe no Pomodoro", "Liga o Não perturbe ao iniciar o temporizador e desliga ao pausar, zerar ou terminar."),
    );
  } else if (id === "notes") {
    spec.push(wSw("showBadge", true, "Contador de tarefas", "Mostra na barra quantas tarefas pendentes existem."));
  } else if (id === "tools") {
    spec.push(
      wSeg(
        "clickAction",
        "card",
        [["card", "Abrir card"], ["screenshot", "Captura"], ["clipboard", "Transf."], ["emoji", "Emojis"], ["terminal", "Terminal"]],
        "Ação ao clicar",
        "O botão direito sempre abre o card completo de Ferramentas.",
      ),
    );
  } else if (id === "power") {
    spec.push(wSw("confirm", true, "Confirmar ações críticas", "Pede um segundo clique antes de Sair, Reiniciar ou Desligar."));
  } else if (id === "btn-quick") {
    const activeSet = new Set(Array.isArray(w.tiles) ? w.tiles : QUICK_TILES_LIST.map(([k]) => k));
    const qRow = document.createElement("div");
    qRow.className = "row col";
    qRow.appendChild(labelBlock("Botões no card de Ajustes rápidos", "Escolha quais atalhos aparecem na grade do card.").label);
    const grid = document.createElement("div");
    grid.className = "qtiles-grid";
    for (const [tk, tn] of QUICK_TILES_LIST) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `qtile-chip${activeSet.has(tk) ? " on" : ""}`;
      chip.textContent = tr(tn);
      chip.addEventListener("click", () => {
        const next = new Set(activeSet);
        if (next.has(tk) && next.size > 1) next.delete(tk);
        else next.add(tk);
        const allIds = QUICK_TILES_LIST.map(([k]) => k);
        const isAll = next.size === allIds.length;
        saveWidget(id, { tiles: isAll ? null : allIds.filter((x) => next.has(x)) }, { now: true });
      });
      grid.appendChild(chip);
    }
    qRow.appendChild(grid);
    spec.push(qRow);
  } else if (id === "btn-desktop") {
    spec.push(
      wSeg("clickAction", "desktop", [["desktop", "Área de trabalho"], ["task_view", "Visão tarefas"], ["lock", "Bloquear"]], "Ação ao clicar", null),
    );
  } else if (id === "desk-edge") {
    spec.push(
      apRow("Largura da faixa", "Espaço clicável na ponta direita da barra.", apSlider(4, 16, w.edgeWidth ?? 8, "px", (v, done) => saveWidget(id, { edgeWidth: v === 8 ? null : v }, { now: done, live: !done }))).row,
    );
    const r = document.createElement("div");
    r.className = "row";
    r.appendChild(labelBlock("Como funciona", "Uma faixa fina e invisível na ponta direita da barra: clique para minimizar tudo e de novo para trazer as janelas.").label);
    spec.push(r);
  }

  if (spec.length) {
    rows.push(wGroup("Comportamento e estilo"), ...spec);
  }

  // --- 2. Personalizacao visual universal do widget ---
  if (id !== "desk-edge") {
    rows.push(wGroup("Aparência do widget"));
    rows.push(
      apRow("Borda", "Linha em volta deste widget na barra.", sw(!off.has(id), (on) => {
        const n = bordersOff(appearance());
        if (on) n.delete(id);
        else n.add(id);
        saveBorders(n);
      })).row,
      wColorRow(id, w, "borderColor", "Cor da borda", "Contorno exclusivo para este widget.", a.borderColor || "#2a2a2b"),
      wColorRow(id, w, "bg", "Cor de fundo", "Fundo exclusivo do cartão deste widget.", a.pillColor || "#161617"),
      wColorRow(id, w, "color", "Cor do ícone / texto", "Cor personalizada de destaque dentro deste widget.", a.textColor || "#f4f4f6"),
    );
    const radCtrl = document.createElement("div");
    radCtrl.className = "color-ctrl";
    radCtrl.appendChild(
      apSlider(0, 24, w.radius ?? (cfg.radius ?? 14), "px", (v, done) => saveWidget(id, { radius: v }, { now: done, live: !done })),
    );
    if (w.radius != null) {
      const rReset = document.createElement("button");
      rReset.type = "button";
      rReset.className = "color-reset";
      rReset.title = tr("Voltar ao padrão");
      rReset.innerHTML = '<i class="fi" aria-hidden="true">&#xE7A7;</i>';
      rReset.addEventListener("click", () => saveWidget(id, { radius: null }, { now: true }));
      radCtrl.appendChild(rReset);
    }
    rows.push(apRow("Raio dos cantos", "Arredondamento exclusivo para este widget.", radCtrl).row);
    if (ICON_WIDGETS.has(id)) {
      rows.push(iconPickerRow(id, w, defaultGlyph));
    }

    // --- 3. Tamanho e posicao individual do widget ---
    rows.push(wGroup("Tamanho e posição"));
    const curZone = widgetCurrentZone(id);
    const posCtrl = document.createElement("div");
    posCtrl.className = "color-ctrl";
    const mkMv = (glyph, title, dir) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn";
      b.title = tr(title);
      b.innerHTML = `<i class="fi" aria-hidden="true">${glyph}</i>`;
      b.addEventListener("click", () => {
        moveWidgetInBar(id, dir);
        renderWidgets();
      });
      return b;
    };
    posCtrl.append(
      mkMv("&#xE76B;", "Mover para a esquerda", -1),
      apSeg(
        [["left", "Esq."], ["tiles", "Centro"], ["right", "Dir."]],
        curZone,
        (z) => {
          moveWidgetInBar(id, z);
          renderWidgets();
        },
      ),
      mkMv("&#xE76C;", "Mover para a direita", 1),
    );
    rows.push(apRow("Posição na barra", "Mude a zona ou empurre este widget para a esquerda/direita na barra.", posCtrl).row);
    const wSl = (field, label, desc, min, max, defVal, unit) => {
      const val = w[field] ?? defVal;
      const ctrl = sliderWithReset(
        min,
        max,
        val,
        unit,
        w[field] != null && w[field] !== defVal,
        (v, done) => saveWidget(id, { [field]: v === defVal ? null : v }, { now: done, live: !done }),
        () => saveWidget(id, { [field]: null }, { now: true }),
      );
      return apRow(label, desc, ctrl).row;
    };
    rows.push(
      wSl("scale", "Escala", "Tamanho individual só deste widget.", 70, 140, 100, "%"),
      wSl("ml", "Espaço à esquerda", "Distância extra antes deste widget.", 0, 48, 0, "px"),
      wSl("mr", "Espaço à direita", "Distância extra depois deste widget.", 0, 48, 0, "px"),
      wSl("oy", "Posição vertical", "Ajuste fino para cima (-) ou para baixo (+).", -8, 8, 0, "px"),
    );
  }

  if (widgetHasCustom(id, a, off)) {
    const resetWrap = document.createElement("div");
    resetWrap.className = "wsec-reset-row";
    const rb = document.createElement("button");
    rb.type = "button";
    rb.className = "link-btn";
    rb.textContent = tr("Restaurar padrão deste widget");
    rb.addEventListener("click", () => resetWidget(id));
    resetWrap.appendChild(rb);
    rows.push(resetWrap);
  }
  return rows;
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
  const rBorders = apRow("Bordas em todos", tr("Liga ou desliga a borda de todos os widgets de uma vez ({on} de {total} com borda). Cada widget também tem a dele, abaixo.", { on: ids.length - offCount, total: ids.length }), all).row;
  rBorders.dataset.adv = "1";
  const rIconBg = apRow("Fundo dos ícones", "Círculo atrás do microfone, som, Wi-Fi, Bluetooth e outros. Desligado: fica só o símbolo.", apSwitch(a.iconBg !== false, (on) => saveAppearance({ iconBg: on ? null : false }, { now: true }))).row;
  rIconBg.dataset.adv = "1";
  const rCardTheme = apRow(
    "Tema dos cards",
    "Os cards que abrem ao clicar nos widgets e os painéis de Wi-Fi e Bluetooth. Sistema: segue o Windows. Vidro: cristalino translúcido. Vidro fosco: embaçado/acetinado.",
    apSeg(
      [["system", "Sistema"], ["dark", "Escuro"], ["light", "Claro"], ["clear-glass", "Vidro"], ["glass", "Vidro fosco"]],
      a.cardTheme || "system",
      (v) => saveAppearance({ cardTheme: v === "system" ? null : v }, { now: true }),
    ),
  ).row;
  const how = document.createElement("div");
  how.className = "row";
  how.dataset.adv = "1";
  how.appendChild(labelBlock("Como abrir os cards e personalizar", "Clique no widget para abrir o card dele. Volume, microfone, brilho e App em foco: botão direito. Shift + botão direito em qualquer widget abre as opções dele aqui.").label);
  box.append(rBorders, rIconBg, rCardTheme);
  if (a.cardTheme === "clear-glass" || a.cardTheme === "glass") {
    const isClear = a.cardTheme === "clear-glass";
    const defCol = isClear ? "#121317" : "#18191e";
    const defOp = isClear ? 62 : winTransparency ? 52 : 86;
    const colorCtrl = document.createElement("div");
    colorCtrl.className = "color-ctrl";
    const qLight = document.createElement("button");
    qLight.type = "button";
    qLight.className = "btn";
    qLight.textContent = tr("Clarinho");
    qLight.addEventListener("click", () => saveAppearance({ cardGlassColor: "#eef2f8", cardGlassOpacity: isClear ? 34 : 58 }, { now: true }));
    const qDark = document.createElement("button");
    qDark.type = "button";
    qDark.className = "btn";
    qDark.textContent = tr("Fumê");
    qDark.addEventListener("click", () => saveAppearance({ cardGlassColor: "#121317", cardGlassOpacity: isClear ? 62 : 84 }, { now: true }));
    colorCtrl.append(
      qLight,
      qDark,
      apColor(a.cardGlassColor || defCol, (v, done) => saveAppearance({ cardGlassColor: v }, { now: done, live: !done })),
    );
    box.append(
      apRow("Cor do vidro dos cards", "Mude a tonalidade do vidro dos cards e menus (ex.: clarinho ou fumê).", colorCtrl).row,
      apRow(
        isClear ? "Transparência dos cards" : "Opacidade do fosco dos cards",
        "Quanto menor, mais transparente fica o card.",
        apSlider(15, 95, a.cardGlassOpacity ?? defOp, "%", (v, done) => saveAppearance({ cardGlassOpacity: v }, { now: done, live: !done })),
      ).row,
    );
  }
  if (a.cardTheme === "glass" && !winTransparency) box.append(transparencyWarnRow());
  box.append(how);
}

/** Slider com botao de voltar ao padrao ao lado quando alterado. */
function sliderWithReset(min, max, value, unit, isCustom, onChange, onReset) {
  const ctrl = document.createElement("div");
  ctrl.className = "color-ctrl";
  ctrl.appendChild(apSlider(min, max, value, unit, onChange));
  if (isCustom) {
    const rb = document.createElement("button");
    rb.type = "button";
    rb.className = "color-reset";
    rb.title = tr("Voltar ao padrão");
    rb.innerHTML = '<i class="fi" aria-hidden="true">&#xE7A7;</i>';
    rb.addEventListener("click", onReset);
    ctrl.appendChild(rb);
  }
  return ctrl;
}

const DEFAULT_BAR_ZONES = {
  left: ["start", "focus", "procs", "audio"],
  tiles: [],
  right: [
    "media", "bright", "g-cpu", "g-mem", "disk", "g-bat", "devices",
    "timer", "notes", "tools", "clip", "btn-quick",
    "wifi", "bluetooth", "hotspot", "tray", "notif", "power", "clock",
    "btn-desktop", "desk-edge",
  ],
};

function getBarLayout() {
  let l = null;
  try {
    const v = JSON.parse(localStorage.getItem("barLayout"));
    if (v && Array.isArray(v.left) && Array.isArray(v.tiles) && Array.isArray(v.right)) {
      l = { left: [...v.left], tiles: [...v.tiles], right: [...v.right] };
    }
  } catch {}
  if (!l) {
    l = { left: [...DEFAULT_BAR_ZONES.left], tiles: [...DEFAULT_BAR_ZONES.tiles], right: [...DEFAULT_BAR_ZONES.right] };
  }
  // Garante que todos os widgets conhecidos existem em alguma zona.
  const present = new Set([...l.left, ...l.tiles, ...l.right]);
  for (const [z, list] of Object.entries(DEFAULT_BAR_ZONES)) {
    for (const wid of list) {
      if (!present.has(wid)) {
        l[z].push(wid);
        present.add(wid);
      }
    }
  }
  return l;
}

function widgetCurrentZone(id) {
  const l = getBarLayout();
  for (const z of ["left", "tiles", "right"]) {
    if (l[z].includes(id)) return z;
  }
  return "right";
}

function moveWidgetInBar(id, target) {
  const l = getBarLayout();
  const zonesOrder = ["left", "tiles", "right"];
  let curZ = zonesOrder.find((z) => l[z].includes(id)) || "right";
  let idx = l[curZ].indexOf(id);
  if (idx < 0) {
    l[curZ].push(id);
    idx = l[curZ].length - 1;
  }
  if (typeof target === "string") {
    if (target === curZ) return;
    l[curZ].splice(idx, 1);
    l[target].push(id);
  } else {
    const hidden = new Set(hiddenWidgets());
    const step = target < 0 ? -1 : 1;
    const list = l[curZ];
    let pos = idx + step;
    while (pos >= 0 && pos < list.length && hidden.has(list[pos])) pos += step;
    if (pos >= 0 && pos < list.length) {
      list.splice(idx, 1);
      list.splice(pos, 0, id);
    } else {
      const nextZi = zonesOrder.indexOf(curZ) + step;
      if (nextZi >= 0 && nextZi < zonesOrder.length) {
        list.splice(idx, 1);
        const nz = zonesOrder[nextZi];
        if (step > 0) l[nz].unshift(id);
        else l[nz].push(id);
      }
    }
  }
  localStorage.setItem("barLayout", JSON.stringify(l));
  emit("layout-changed", { from: "settings", layout: l });
}

/** Aba Barra: ajustes finos de altura, distancias independentes e alinhamento do conteudo. */
function renderDockFine(a) {
  const box = $("ap-dock-fine");
  if (!box) return;
  box.innerHTML = "";
  const fineRow = (key, label, desc, min, max, defVal, unit, adv = false) => {
    const ctrl = sliderWithReset(
      min,
      max,
      a[key] ?? defVal,
      unit,
      a[key] != null && a[key] !== defVal,
      (v, done) => saveAppearance({ [key]: v === defVal ? null : v }, { now: done, live: !done }),
      () => saveAppearance({ [key]: null }, { now: true }),
    );
    const r = apRow(label, desc, ctrl).row;
    if (adv) r.dataset.adv = "1";
    return r;
  };
  const sp = cfg.spacing ?? 4;
  const pxDef = (cfg.padding ?? 5) + 2;
  box.append(
    fineRow("barHeight", "Altura da barra", "Altura exata dos ícones e widgets sem alterar a fonte.", 32, 68, 46, "px"),
    fineRow("barPadX", "Margem lateral", "Folga nas pontas esquerda e direita da barra.", 0, 32, pxDef, "px"),
    fineRow("appGap", "Distância entre apps", "Espaço exclusivo entre os ícones dos apps.", 0, 28, sp, "px"),
    fineRow("widgetGap", "Distância entre widgets", "Espaço exclusivo entre os widgets.", 0, 28, sp, "px", true),
    fineRow("groupGap", "Espaço entre grupos", "Separação entre esquerda, apps e direita.", 0, 48, sp, "px", true),
  );
  const alignRow = apRow(
    "Disposição na barra",
    "Como esquerda, apps e direita se distribuem na barra (em largura total).",
    apSeg(
      [["center", "Centro"], ["start", "Esquerda"], ["end", "Direita"], ["spread", "Pontas"]],
      a.barContentAlign || "center",
      (v) => saveAppearance({ barContentAlign: v === "center" ? null : v }, { now: true }),
    ),
  ).row;
  alignRow.classList.toggle("disabled", cfg.full_width === false);
  box.append(
    alignRow,
    fineRow("barOffsetX", "Deslocamento horizontal", "Empurra os itens para a esquerda (-) ou direita (+).", -200, 200, 0, "px", true),
  );
  const fineKeys = ["barHeight", "barPadX", "appGap", "widgetGap", "groupGap", "barContentAlign", "barOffsetX"];
  if (fineKeys.some((k) => a[k] != null)) {
    const r = document.createElement("div");
    r.className = "row";
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn";
    b.textContent = tr("Restaurar tamanhos da barra");
    b.addEventListener("click", () => saveAppearance(Object.fromEntries(fineKeys.map((k) => [k, null])), { now: true }));
    r.appendChild(b);
    box.appendChild(r);
  }
}

/** Aba Apps: tamanho exato dos icones, largura dos botoes e ajuste da logo Iniciar. */
function renderAppFine(a) {
  const box = $("ap-app-fine");
  if (!box) return;
  box.innerHTML = "";
  const defIco = cfg.icon_size === "small" ? 24 : cfg.icon_size === "medium" ? 28 : 32;
  const defTile = cfg.icon_size === "small" ? 40 : cfg.icon_size === "medium" ? 44 : 48;
  const fineRow = (key, label, desc, min, max, defVal, unit, adv = false) => {
    const ctrl = sliderWithReset(
      min,
      max,
      a[key] ?? defVal,
      unit,
      a[key] != null && a[key] !== defVal,
      (v, done) => saveAppearance({ [key]: v === defVal ? null : v }, { now: done, live: !done }),
      () => saveAppearance({ [key]: null }, { now: true }),
    );
    const r = apRow(label, desc, ctrl).row;
    if (adv) r.dataset.adv = "1";
    return r;
  };
  box.append(
    fineRow("iconPx", "Tamanho exato do ícone", "Ajusta o tamanho dos ícones dos apps pixel por pixel.", 16, 52, defIco, "px"),
    fineRow("tileW", "Largura / espaço por app", "Controla a largura de cada botão de app na barra.", 28, 72, defTile, "px"),
    fineRow("magStrength", "Intensidade da ampliação", "Quanto os ícones crescem na onda ao passar o mouse (com Ampliação ligada).", 15, 65, 38, "%"),
    fineRow("iconOffsetY", "Posição vertical dos ícones", "Sobe (-) ou desce (+) os ícones em relação ao indicador.", -8, 8, 0, "px", true),
    fineRow("logoPx", "Tamanho da logo (Iniciar)", "Tamanho exato do ícone do botão Iniciar.", 20, 64, 46, "px", true),
    fineRow("startGap", "Distância do botão Iniciar", "Espaço extra entre o botão Iniciar e o próximo item.", 0, 32, 2, "px", true),
  );
  const startZone = widgetCurrentZone("start");
  const stPos = document.createElement("div");
  stPos.className = "color-ctrl";
  const mkS = (glyph, title, dir) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn";
    b.title = tr(title);
    b.innerHTML = `<i class="fi" aria-hidden="true">${glyph}</i>`;
    b.addEventListener("click", () => {
      moveWidgetInBar("start", dir);
      renderAppFine(appearance());
    });
    return b;
  };
  stPos.append(
    mkS("&#xE76B;", "Mover para a esquerda", -1),
    apSeg([["left", "Esq."], ["tiles", "Centro"], ["right", "Dir."]], startZone, (z) => {
      moveWidgetInBar("start", z);
      renderAppFine(appearance());
    }),
    mkS("&#xE76C;", "Mover para a direita", 1),
  );
  const stRow = apRow("Posição do botão Iniciar", "Mova o botão Iniciar para qualquer zona ou lado.", stPos).row;
  stRow.dataset.adv = "1";
  box.appendChild(stRow);

  const keys = ["iconPx", "tileW", "magStrength", "iconOffsetY", "logoPx", "startGap"];
  if (keys.some((k) => a[k] != null)) {
    const r = document.createElement("div");
    r.className = "row";
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn";
    b.textContent = tr("Restaurar tamanhos dos ícones");
    b.addEventListener("click", () => saveAppearance(Object.fromEntries(keys.map((k) => [k, null])), { now: true }));
    r.appendChild(b);
    box.appendChild(r);
  }
}

updaters.push(() => {
  const a = appearance();
  renderDockFine(a);
  renderAppFine(a);
});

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

function renderWidgetCats() {
  const bar = $("widget-cats");
  if (!bar) return;
  bar.innerHTML = "";
  for (const [id, label] of WIDGET_CATS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `wcat${widgetCat === id ? " active" : ""}`;
    b.textContent = tr(label);
    b.addEventListener("click", () => {
      widgetCat = id;
      renderWidgets();
    });
    bar.appendChild(b);
  }
}

const NEW_WIDGETS_0312 = new Set([
  "disk", "timer", "notes", "tools", "clip", "power", "tray", "wifi", "media",
]);
let newsAtOpen = null;

function renderWidgets() {
  const a = appearance();
  const off = bordersOff(a);
  renderWidgetsAll(a, off);
  renderAppBorders(a, off);
  renderWidgetCats();
  const hidden = new Set(hiddenWidgets());
  const list = $("widget-list");
  // O campo do clima volta para o esconderijo antes de redesenhar (senao some junto).
  const coords = $("clock-coords");
  document.querySelector("#page-widgets > [hidden]").appendChild(coords);
  list.innerHTML = "";
  const searching = document.body.classList.contains("searching");
  for (const [id, name, desc, glyph, cat] of WIDGETS) {
    const on = !hidden.has(id);
    if (!searching) {
      if (widgetCat === "active" && !on) continue;
      if (widgetCat !== "all" && widgetCat !== "active" && cat !== widgetCat) continue;
    }
    const sec = document.createElement("div");
    sec.className = "wsec";
    sec.dataset.widgetId = id;
    sec.classList.toggle("open", openWidgets.has(id));
    const head = document.createElement("div");
    head.className = "wtile";
    head.setAttribute("role", "button");
    head.tabIndex = 0;
    head.classList.toggle("on", on);
    const ico = document.createElement("i");
    ico.className = "fi wtile-ico";
    ico.setAttribute("aria-hidden", "true");
    ico.textContent = a.widgets?.[id]?.icon || glyph;
    const text = document.createElement("span");
    text.className = "wtile-text";
    const label = document.createElement("span");
    label.className = "wtile-name";
    label.textContent = tr(name);
    if (NEW_WIDGETS_0312.has(id)) {
      label.dataset.new = "new-widgets@0.3.12";
      if (newsAtOpen ? newsAtOpen.has("new-widgets@0.3.12") : isNew("new-widgets@0.3.12")) {
        label.appendChild(newsDot());
      }
    }
    if (widgetHasCustom(id, a, off)) {
      const badge = document.createElement("span");
      badge.className = "wsec-badge";
      badge.textContent = tr("Personalizado");
      label.appendChild(badge);
    }
    const caption = document.createElement("span");
    caption.className = "wtile-desc";
    caption.textContent = tr(desc);
    text.append(label, caption);
    const show = apSwitch(on, (v) => {
      head.classList.toggle("on", v);
      setWidgetShown(id, v);
      if (widgetCat === "active" && !v) renderWidgets();
    });
    show.title = tr("Mostrar na barra");
    show.addEventListener("click", (e) => e.stopPropagation());
    const chev = document.createElement("i");
    chev.className = "fi wsec-chev";
    chev.setAttribute("aria-hidden", "true");
    chev.innerHTML = "&#xE70D;";
    head.append(ico, text, show, chev);
    const toggle = () => {
      // No Modo Basico (fora da busca), clicar na linha do widget liga/desliga direto.
      if (document.body.classList.contains("mode-basic") && !document.body.classList.contains("searching")) {
        show.checked = !show.checked;
        head.classList.toggle("on", show.checked);
        setWidgetShown(id, show.checked);
        if (widgetCat === "active" && !show.checked) renderWidgets();
        return;
      }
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
    for (const r of widgetRows(id, a, off, glyph)) body.appendChild(r);
    sec.append(head, body);
    list.appendChild(sec);
  }
  updateWidgetCount();
  if (searching) applySearch($("search-input").value);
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

// Cor de destaque padrao: o vermelho da logo do Dockia (sem valor salvo = esta cor).
const DEFAULT_ACCENT = "#e2243d";

const ACCENTS = [
  [DEFAULT_ACCENT, "Vermelho Dockia"],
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
  { name: "Padrão", a: {}, preview: ["#0b0b0c", "#161617", "#e2243d"] },
  { name: "Grafite", a: { accent: "#0a84ff", pillColor: "#232326", bgColor: "#18181a" }, preview: ["#18181a", "#232326", "#0a84ff"] },
  { name: "Meia-noite", a: { accent: "#64d2ff", pillColor: "#14213b", bgType: "gradient", bgColor: "#070b16", bgColor2: "#0f1d3d", bgAngle: 90 }, preview: ["#070b16", "#14213b", "#64d2ff"] },
  { name: "Floresta", a: { accent: "#30d158", pillColor: "#15241b", bgType: "gradient", bgColor: "#07110b", bgColor2: "#0e2416", bgAngle: 90 }, preview: ["#07110b", "#15241b", "#30d158"] },
  { name: "Aurora", a: { accent: "#bf5af2", pillStyle: "glass", bgType: "gradient", bgColor: "#2a0f3d", bgColor2: "#0b3a4a", bgAngle: 90 }, preview: ["#2a0f3d", "#0b3a4a", "#bf5af2"] },
  { name: "Pôr do sol", a: { accent: "#ff9f0a", pillStyle: "glass", bgType: "gradient", bgColor: "#3d1010", bgColor2: "#4a2a08", bgAngle: 90 }, preview: ["#3d1010", "#4a2a08", "#ff9f0a"] },
  { name: "Vidro", a: { accent: "#0a84ff", pillStyle: "flat", bgType: "glass", bgColor: "#f4f6fc", bgOpacity: 36 }, preview: ["#dce3f0", "#eef3fa", "#0a84ff"] },
  { name: "Vidro fosco", a: { accent: "#0a84ff", pillStyle: "glass", bgType: "frosted", bgColor: "#f4f6fc", bgOpacity: 38, frostOpacity: 92, frostBlur: 24 }, preview: ["#e4e8f2", "#f5f7fc", "#0a84ff"] },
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
// Restaurar todas as cores tambem limpa as dos widgets (CPU, memoria, disco, bateria).
const COLOR_KEYS = [...COLOR_GROUPS.flatMap(([, items]) => items.map(([k]) => k)), "cpuColor", "ramColor", "diskColor", "batColor"];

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
      const value = a[key] || def || a.accent || DEFAULT_ACCENT;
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
let winTransparency = true;

function transparencyWarnRow() {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "btn";
  b.textContent = tr("Ativar no Windows");
  b.addEventListener("click", () => invoke("shell_action", { action: "colors_settings" }).catch(() => {}));
  return apRow(
    "Efeitos de transparência desligados no Windows",
    "A barra já usa desfoque real do papel de parede; ative no Windows se quiser também borrar janelas passando atrás em tempo real.",
    b,
  ).row;
}

function renderAppearance() {
  const a = appearance();

  // Temas
  const themes = $("ap-themes");
  themes.innerHTML = "";
  for (const t of THEMES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "theme";
    const own = ["imageBlur", "imageDim", "frostBlur", "frostOpacity", "pillGlassOpacity", "cardGlassColor", "cardGlassOpacity", "barHeight", "barPadX", "appGap", "widgetGap", "groupGap", "barContentAlign", "barOffsetX", "iconPx", "tileW", "magStrength", "iconOffsetY", "logoPx", "startGap", "noBorder", "borders", "logo", "logoStyle", "iconBg", "cardTheme", "batStyle", "font", "animations", "clockSeconds", "clockDate", "clockWeather", "mediaArt", "mediaProgress", "mediaVolume", "mediaTint", "mediaTintMode", "mediaCustomOpacity", "mediaOpacity", "widgets"]; // nao fazem parte do tema
    const same = JSON.stringify(t.a) === JSON.stringify(Object.fromEntries(Object.entries(a).filter(([k]) => !own.includes(k))));
    b.classList.toggle("active", same);
    const [bg, pill, acc] = t.preview;
    const prev = document.createElement("span");
    prev.className = "theme-prev";
    const dock = document.createElement("span");
    dock.className = "theme-dock";
    const kind = t.a.bgType || "solid";
    if (kind === "gradient") dock.style.background = `linear-gradient(90deg, ${t.a.bgColor}, ${t.a.bgColor2})`;
    else if (kind === "glass") dock.classList.add("glass");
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
  const acc = a.accent || DEFAULT_ACCENT;
  const sw = $("ap-accents");
  sw.innerHTML = "";
  const swatch = (color, title, extraClass) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `swatch ${extraClass || ""}`;
    b.title = tr(title);
    b.style.background = color;
    b.classList.toggle("active", acc.toLowerCase() === color.toLowerCase());
    b.addEventListener("click", () => saveAppearance({ accent: color === DEFAULT_ACCENT ? null : color }, { now: true }));
    return b;
  };
  for (const [c, n] of ACCENTS) sw.appendChild(swatch(c, n));
  if (winAccent) sw.appendChild(swatch(winAccent, "Cor do Windows", "win"));
  const custom = apColor(acc, (v, done) => saveAppearance({ accent: v }, { now: done, live: !done }));
  custom.classList.add("custom");
  custom.title = tr("Outra cor");
  sw.appendChild(custom);

  // Logo do botao Iniciar: a do Dockia (padrao), uma do Windows ou a enviada pelo usuario.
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
  logos.appendChild(logoBtn(null, "Dockia (padrão)"));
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
    labelBlock("Estilo da logo", "Grande e Média: sem fundo, como a marca do Dockia. Botão: num cartão do tamanho de um app.").label,
    apSeg(
      [["large", "Grande"], ["medium", "Média"], ["button", "Botão"]],
      a.logoStyle === "button" || a.logoStyle === "large" ? a.logoStyle : "medium",
      (v) => saveAppearance({ logoStyle: v === "medium" ? null : v }, { now: true }),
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
  if (a.pillStyle === "glass") {
    st.append(
      apRow(
        "Transparência dos widgets (vidro)",
        "Opacidade do vidro dos cartões de widgets e apps na barra.",
        apSlider(2, 60, a.pillGlassOpacity ?? 7, "%", (v, done) => saveAppearance({ pillGlassOpacity: v === 7 ? null : v }, { now: done, live: !done })),
      ).row,
    );
  }
  renderColors(a);
  renderDockFine(a);
  renderAppFine(a);
  renderWidgets();

  // Fundo da barra
  const bgEl = $("ap-bg");
  bgEl.innerHTML = "";
  const type = a.bgType || "solid";
  bgEl.append(
    apRow(
      "Tipo",
      "Cor sólida, gradiente, Vidro (translúcido nítido com reflexo), Vidro fosco (fundo embaçado de verdade), transparente ou uma imagem sua.",
      apSeg(
        [["solid", "Cor"], ["gradient", "Gradiente"], ["glass", "Vidro"], ["frosted", "Vidro fosco"], ["transparent", "Transparente"], ["image", "Imagem"]],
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
  if (type === "glass" || type === "frosted") {
    const isGlass = type === "glass";
    const colorCtrl = document.createElement("div");
    colorCtrl.className = "color-ctrl";
    const qLight = document.createElement("button");
    qLight.type = "button";
    qLight.className = "btn";
    qLight.textContent = tr("Clarinho");
    qLight.addEventListener("click", () => saveAppearance({ bgColor: "#f4f6fc", bgOpacity: isGlass ? 36 : 38 }, { now: true }));
    const qDark = document.createElement("button");
    qDark.type = "button";
    qDark.className = "btn";
    qDark.textContent = tr("Fumê");
    qDark.addEventListener("click", () => saveAppearance({ bgColor: "#121318", bgOpacity: isGlass ? 54 : 34 }, { now: true }));
    colorCtrl.append(
      qLight,
      qDark,
      apColor(a.bgColor || (isGlass ? "#ffffff" : "#0b0b0c"), (v, done) => saveAppearance({ bgColor: v }, { now: done, live: !done })),
    );
    bgEl.append(
      apRow(
        "Cor do vidro",
        isGlass
          ? "Escolha transparente clarinho, fumê (igual aos cards) ou qualquer cor."
          : "Cor por cima do vidro fosco (clarinho, fumê ou qualquer tonalidade).",
        colorCtrl,
      ).row,
    );
    bgEl.append(
      apRow(
        "Transparência do vidro da barra",
        "Ajusta só o vidro da própria barra de tarefas, independente dos cards (0% é totalmente transparente).",
        apSlider(0, 95, a.bgOpacity ?? (isGlass ? 22 : 34), "%", (v, done) => saveAppearance({ bgOpacity: v }, { now: done, live: !done })),
      ).row,
    );
  }
  if (type === "frosted") {
    if (!winTransparency) {
      bgEl.append(
        apRow(
          "Opacidade do fosco",
          "Quanto do embaçado aparece na barra (abaixo de 100% mistura o fosco com transparência pura).",
          apSlider(10, 100, a.frostOpacity ?? 88, "%", (v, done) => saveAppearance({ frostOpacity: v }, { now: done, live: !done })),
        ).row,
      );
      bgEl.append(
        apRow(
          "Desfoque (fosco)",
          "Intensidade do embaçado do vidro fosco.",
          apSlider(4, 36, a.frostBlur ?? 20, "px", (v, done) => saveAppearance({ frostBlur: v }, { now: done, live: !done })),
        ).row,
      );
      bgEl.append(transparencyWarnRow());
    }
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
    shareStatus("Copie um tema do Dockia primeiro (botão Copiar tema).", true);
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
invoke("get_windows_transparency")
  .then((on) => {
    winTransparency = on !== false;
    renderAppearance();
  })
  .catch(() => {});
listen("windows-transparency", (e) => {
  winTransparency = e.payload !== false;
  renderAppearance();
});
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
  if (document.body.classList.contains("searching")) clearSearch(false);
  sessionStorage.setItem("settingsTab", name);
  if (see) seeTab(name);
  for (const t of document.querySelectorAll(".tab")) t.classList.toggle("active", t.dataset.tab === name);
  for (const p of document.querySelectorAll(".page")) p.classList.toggle("active", p.id === `page-${name}`);
  document.querySelector(".content").scrollTo(0, 0);
}

for (const t of document.querySelectorAll(".tab")) {
  t.addEventListener("click", () => showTab(t.dataset.tab));
}

// ---------------------------------------------------------------------------
// Busca instantanea em todas as abas e widgets
// ---------------------------------------------------------------------------

const normStr = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

function applySearch(raw) {
  const q = normStr(raw).trim();
  const clearBtn = $("search-clear");
  const banner = $("search-banner");
  clearBtn.hidden = !q;
  if (!q) {
    clearSearch(true);
    return;
  }
  const wasSearching = document.body.classList.contains("searching");
  document.body.classList.add("searching");
  if (!wasSearching) renderWidgets(); // mostra todos os widgets independente da categoria

  const terms = q.split(/\s+/).filter(Boolean);
  const matches = (txt) => {
    const n = normStr(txt);
    return terms.every((t) => n.includes(t));
  };

  let hits = 0;
  for (const page of document.querySelectorAll(".page")) {
    let pageHits = 0;
    for (const card of page.querySelectorAll(".card, .wgrid")) {
      // Opcoes de uma integracao que nao foi adicionada nao aparecem nem na busca.
      if (card.matches("#page-contas.no-integ .cl-needs-integ")) {
        card.classList.add("search-hide");
        continue;
      }
      let cardHits = 0;
      if (card.classList.contains("wgrid")) {
        for (const sec of card.querySelectorAll(".wsec")) {
          const ok = matches(sec.textContent);
          sec.classList.toggle("search-hide", !ok);
          if (ok) cardHits++;
        }
      } else {
        const rows = [...card.querySelectorAll(":scope > .row, :scope > #prof-list > .prof-row")];
        if (!rows.length) {
          const ok = matches(card.textContent);
          card.classList.toggle("search-hide", !ok);
          if (ok) pageHits++;
          continue;
        }
        for (const r of rows) {
          const ok = matches(r.textContent);
          r.classList.toggle("search-hide", !ok);
          if (ok) cardHits++;
        }
      }
      card.classList.toggle("search-hide", cardHits === 0);
      pageHits += cardHits;
    }
    // Esconde titulos h2 / cabecalhos sem resultados visiveis logo abaixo.
    for (const h of page.querySelectorAll("h2, .widgets-head, .wcat-bar, .hint.foot, .about")) {
      if (h.classList.contains("wcat-bar") || h.classList.contains("hint") || h.classList.contains("about")) {
        h.classList.add("search-hide");
        continue;
      }
      let next = h.nextElementSibling;
      let any = false;
      while (next && !["H2"].includes(next.tagName) && !next.classList.contains("widgets-head")) {
        if ((next.classList.contains("card") || next.classList.contains("wgrid")) && !next.classList.contains("search-hide")) {
          any = true;
          break;
        }
        next = next.nextElementSibling;
      }
      h.classList.toggle("search-hide", !any);
    }
    page.classList.toggle("search-empty", pageHits === 0);
    hits += pageHits;
  }
  banner.hidden = false;
  $("search-summary").textContent = hits
    ? tr("{n} resultado(s) para \"{q}\"", { n: hits, q: raw.trim() })
    : tr("Nenhuma opção encontrada para \"{q}\".", { q: raw.trim() });
}

function clearSearch(rerenderWidgets = true) {
  document.body.classList.remove("searching");
  $("search-input").value = "";
  $("search-clear").hidden = true;
  $("search-banner").hidden = true;
  for (const el of document.querySelectorAll(".search-hide")) el.classList.remove("search-hide");
  for (const p of document.querySelectorAll(".page.search-empty")) p.classList.remove("search-empty");
  if (rerenderWidgets) renderWidgets();
}

$("search-input").addEventListener("input", (e) => applySearch(e.target.value));
$("search-input").addEventListener("keydown", (e) => {
  if (e.key === "Escape") clearSearch(true);
});
$("search-clear").addEventListener("click", () => clearSearch(true));
$("search-reset").addEventListener("click", () => clearSearch(true));

// ---------------------------------------------------------------------------
// Modo Basico / Avancado
// ---------------------------------------------------------------------------

const SETTINGS_MODE_KEY = "settingsMode";

function setSettingsMode(mode) {
  const m = mode === "adv" ? "adv" : "basic";
  localStorage.setItem(SETTINGS_MODE_KEY, m);
  document.body.classList.toggle("mode-basic", m === "basic");
  document.body.classList.toggle("mode-adv", m === "adv");
  for (const b of document.querySelectorAll("#mode-switch .mode-btn")) {
    b.classList.toggle("active", b.dataset.mode === m);
  }
}

for (const b of document.querySelectorAll("#mode-switch .mode-btn")) {
  b.addEventListener("click", () => setSettingsMode(b.dataset.mode));
}
$("btn-open-adv")?.addEventListener("click", () => setSettingsMode("adv"));
setSettingsMode(localStorage.getItem(SETTINGS_MODE_KEY) || "basic");

// ---------------------------------------------------------------------------
// Perfis & CFG compartilhavel (.taskdock.json + codigo + perfis locais + predefinicoes)
// ---------------------------------------------------------------------------

const LAYOUT_KEY = "barLayout";
const PROFILES_KEY = "taskdockProfiles";
const AUTO_BACKUP_ID = "auto-backup";
const WIDGET_APPEARANCE_KEYS = [
  "widgets", "noBorder", "borders", "clockSeconds", "clockDate", "clockWeather",
  "mediaArt", "mediaProgress", "mediaVolume", "mediaTint", "batStyle",
  "cpuColor", "ramColor", "diskColor", "batColor",
];

// 7 predefinicoes completas prontas para aplicar em 1 clique ou exportar como .taskdock.json.
const CFG_PRESETS = [
  {
    // Ponto de partida para quem nao quer mexer em nada: visual original do Dockia so com o
    // basico (brilho, CPU e RAM; sem temporizador). `config` repete os padroes do
    // src-tauri/src/config.rs para desfazer o que outro preset tenha mudado; `appearance`
    // vazio volta tema, cores, logo e o fundo padrao da barra.
    id: "padrao",
    name: "Padrão",
    badge: "Básico",
    desc: "O visual original do Dockia, só com o essencial: brilho, CPU e RAM.",
    preview: { bg: "linear-gradient(135deg, #3a0d16 0%, #7c0b1d 55%, #1c0a0f 100%)", barClass: "full", barBg: "#0b0b0c", dots: ["#e2243d", "#4fc3f7", "#2f7bff", "#f4f4f6"] },
    pkg: {
      taskdockCfg: 2,
      name: "Padrão",
      config: {
        size: 100, spacing: 4, padding: 5, radius: 14, edge_distance: 0, full_width: true, bar_align: "center",
        names_on_hover: true, window_previews: true, group_windows: true, start_button: true,
        app_cards: true, app_badges: true, icon_size: "large", indicator: "dot", hover_effect: "lift",
        magnification: false, auto_hide: false, hide_in_fullscreen: true, middle_click_action: "new_window",
        bar_dblclick_action: "none", bar_scroll_action: "none", app_menu_system: true,
        position: "bottom", reserve_space: true,
      },
      appearance: {},
      hiddenWidgets: ["focus", "procs", "media", "disk", "devices", "timer", "notes", "tools", "clip", "power", "bluetooth", "hotspot", "notif", "btn-desktop"],
      barLayout: {
        left: ["start", "audio"],
        tiles: [],
        right: ["bright", "g-cpu", "g-mem", "g-bat", "btn-quick", "wifi", "tray", "clock"],
      },
    },
  },
  {
    id: "transparente",
    name: "Transparente",
    badge: "Destaque",
    featured: true,
    desc: "Barra 100% transparente sem bordas, destaque neutro prata, cards em vidro fosco fumê, música vibrante, relógio, Pomodoro, Notas e Win+V.",
    preview: { bg: "linear-gradient(135deg, #25411c 0%, #3d6328 50%, #1d3216 100%)", barClass: "full clear", dots: ["#b5b5b5", "#b8b8b8", "#f4f4f6", "#8c8c8c", "#b7b7b7"] },
    pkg: {
      taskdockCfg: 2,
      name: "Transparente",
      config: {
        size: 100, spacing: 4, padding: 5, radius: 14, edge_distance: 0, full_width: true, bar_align: "center",
        names_on_hover: false, window_previews: true, group_windows: true, start_button: true,
        app_cards: false, app_badges: true, icon_size: "medium", indicator: "dot", hover_effect: "lift",
        magnification: false, auto_hide: false, hide_in_fullscreen: true, middle_click_action: "close",
        bar_dblclick_action: "taskmgr", bar_scroll_action: "none", app_menu_system: true,
        position: "bottom", reserve_space: true,
      },
      appearance: {
        bgType: "transparent", pillStyle: "flat", borders: false, iconBg: false,
        cardTheme: "glass", cardGlassColor: "#545454", cardGlassOpacity: 50,
        accent: "#b7b7b7", cpuColor: "#b5b5b5", ramColor: "#b8b8b8",
        batStyle: "icon", batColor: "#8c8c8c",
        mediaVolume: false, mediaTintMode: "vibrant",
        widgets: {
          audio: { outIcon: "headphones", scrollStep: 5, clickAction: "mixer" },
          wifi: { showSpeed: false, unit: "bits", speedStyle: "compact", style: "simple" },
          notes: { showBadge: false },
          "btn-quick": { tiles: ["wifi", "bt", "hotspot", "out", "mic", "night", "dnd", "awake", "lock"] },
        },
      },
      hiddenWidgets: ["focus", "procs", "bright", "disk", "wifi", "bluetooth", "hotspot", "btn-desktop", "devices", "power", "tools"],
      barLayout: {
        left: ["start", "g-cpu", "g-mem", "media"],
        tiles: ["tray"],
        right: ["g-bat", "audio", "clock", "notif", "timer", "notes", "clip", "btn-quick"],
      },
    },
  },
  {
    id: "win11-glass",
    name: "Vidro Fosco (Windows 11)",
    badge: "Clean",
    desc: "Vidro acrílico translúcido com destaque azul, mídia, rede e Wi-Fi, Win+V e relógio com clima.",
    preview: { bg: "linear-gradient(135deg, #1b3a6b 0%, #3a6ea5 55%, #6aa2d8 100%)", barClass: "full frosted", dots: ["#0a84ff", "#64d2ff", "#f4f4f6", "#30d158", "#0a84ff"] },
    pkg: {
      taskdockCfg: 2,
      name: "Vidro Fosco (Windows 11)",
      config: {
        size: 100, spacing: 5, padding: 5, radius: 12, edge_distance: 0, full_width: true, bar_align: "center",
        names_on_hover: true, window_previews: true, group_windows: true, start_button: true,
        app_cards: true, app_badges: true, icon_size: "large", indicator: "line", hover_effect: "lift",
        magnification: false, auto_hide: false, hide_in_fullscreen: true, middle_click_action: "new_window",
        bar_dblclick_action: "none", bar_scroll_action: "volume", app_menu_system: true,
        position: "bottom", reserve_space: true,
      },
      appearance: {
        accent: "#0a84ff", bgType: "frosted", bgColor: "#0c0f16", bgOpacity: 32, frostOpacity: 90, frostBlur: 20, pillStyle: "glass", cardTheme: "glass", iconBg: true,
        widgets: { wifi: { showSpeed: false, style: "simple" } },
      },
      hiddenWidgets: ["focus", "procs", "bright", "g-cpu", "g-mem", "disk", "bluetooth", "hotspot", "timer", "notes", "tools", "power"],
      barLayout: {
        left: ["start"],
        tiles: [],
        right: ["media", "clip", "tray", "wifi", "audio", "notif", "btn-quick", "clock"],
      },
    },
  },
  {
    id: "gaming",
    name: "Gaming / Performance",
    badge: "FPS",
    desc: "Visual dark neon com CPU, RAM, Disco, velocidade da internet ao vivo, Modo Jogo e clique do meio finaliza tarefa.",
    preview: { bg: "linear-gradient(135deg, #1b0a28 0%, #320b2e 55%, #0e1022 100%)", barClass: "full", barBg: "linear-gradient(90deg, #09090d, #180d24)", dots: ["#4fc3f7", "#bf5af2", "#ff9f0a", "#3ccf6e", "#ff2d55"] },
    pkg: {
      taskdockCfg: 2,
      name: "Gaming / Performance",
      config: {
        size: 96, spacing: 4, padding: 5, radius: 12, edge_distance: 0, full_width: true, bar_align: "center",
        names_on_hover: true, window_previews: true, group_windows: true, start_button: true,
        app_cards: true, app_badges: true, icon_size: "medium", indicator: "line", hover_effect: "lift",
        magnification: false, auto_hide: false, hide_in_fullscreen: true, middle_click_action: "kill",
        bar_dblclick_action: "taskmgr", bar_scroll_action: "volume", app_menu_system: true,
        position: "bottom", reserve_space: true,
      },
      appearance: {
        accent: "#ff2d55", bgType: "gradient", bgColor: "#09090d", bgColor2: "#180d24", bgAngle: 90,
        pillStyle: "solid", pillColor: "#17151f", cardTheme: "dark", cpuColor: "#4fc3f7", ramColor: "#bf5af2", diskColor: "#ff9f0a",
        widgets: {
          "g-cpu": { style: "bar" },
          "g-mem": { style: "bar", unit: "gb" },
          disk: { style: "text" },
          wifi: { showSpeed: true, unit: "bits", speedStyle: "both", style: "simple" },
          audio: { outIcon: "headphones", showPct: true },
        },
      },
      hiddenWidgets: ["focus", "procs", "bright", "bluetooth", "hotspot", "timer", "notes", "power", "btn-desktop"],
      barLayout: {
        left: ["start", "g-cpu", "g-mem", "disk"],
        tiles: [],
        right: ["media", "wifi", "clip", "tools", "tray", "audio", "notif", "btn-quick", "clock"],
      },
    },
  },
  {
    id: "produtividade",
    name: "Produtividade / Trabalho",
    badge: "Foco",
    desc: "Grafite elegante com App em foco, Top processos, Pomodoro com Não perturbe, Notas e Win+V.",
    preview: { bg: "linear-gradient(135deg, #1b2824 0%, #243b34 55%, #172026 100%)", barClass: "full", barBg: "#16171a", dots: ["#30d158", "#64d2ff", "#f4f4f6", "#ffb86b", "#30d158"] },
    pkg: {
      taskdockCfg: 2,
      name: "Produtividade / Trabalho",
      config: {
        size: 100, spacing: 5, padding: 5, radius: 12, edge_distance: 0, full_width: true, bar_align: "center",
        names_on_hover: true, window_previews: true, group_windows: true, start_button: true,
        app_cards: true, app_badges: true, icon_size: "medium", indicator: "dot", hover_effect: "lift",
        magnification: false, auto_hide: false, hide_in_fullscreen: true, middle_click_action: "close",
        bar_dblclick_action: "desktop", bar_scroll_action: "cycle_apps", app_menu_system: true,
        position: "bottom", reserve_space: true,
      },
      appearance: {
        accent: "#30d158", bgType: "solid", bgColor: "#16171a", pillStyle: "solid", pillColor: "#222428", cardTheme: "dark",
        widgets: {
          focus: { width: "compact" },
          procs: { rows: 2, width: "compact" },
          timer: { autoDnd: true, showText: true },
          wifi: { showSpeed: false, style: "simple" },
          clock: { layout: "split" },
        },
      },
      hiddenWidgets: ["bright", "g-cpu", "g-mem", "disk", "bluetooth", "hotspot", "tools", "power", "btn-desktop"],
      barLayout: {
        left: ["start", "focus", "procs"],
        tiles: [],
        right: ["timer", "notes", "clip", "tray", "wifi", "audio", "notif", "btn-quick", "clock"],
      },
    },
  },
  {
    id: "minimal",
    name: "Minimalista Clean",
    badge: "Leve",
    desc: "Pílula compacta flutuante só com o essencial: Iniciar, seus apps, áudio, rede e relógio compacto.",
    preview: { bg: "linear-gradient(135deg, #27272e 0%, #3d3e4a 55%, #1c1d24 100%)", barClass: "float", barBg: "rgba(17, 17, 20, 0.9)", dots: ["#f4f4f6", "#a1a1aa", "#f4f4f6", "#64d2ff"] },
    pkg: {
      taskdockCfg: 2,
      name: "Minimalista Clean",
      config: {
        size: 95, spacing: 4, padding: 6, radius: 18, edge_distance: 8, full_width: false, bar_align: "center",
        names_on_hover: true, window_previews: true, group_windows: true, start_button: true,
        app_cards: false, app_badges: true, icon_size: "medium", indicator: "dot", hover_effect: "lift",
        magnification: false, auto_hide: false, hide_in_fullscreen: true, middle_click_action: "close",
        bar_dblclick_action: "none", bar_scroll_action: "volume", app_menu_system: true,
        position: "bottom", reserve_space: true,
      },
      appearance: {
        accent: "#f4f4f6", bgType: "solid", bgColor: "#111114", bgOpacity: 88, pillStyle: "flat", borders: false, iconBg: false, cardTheme: "dark",
        widgets: { wifi: { showSpeed: false, style: "simple" }, clock: { layout: "stack" } },
      },
      hiddenWidgets: ["focus", "procs", "media", "bright", "g-cpu", "g-mem", "disk", "bluetooth", "hotspot", "tray", "notif", "timer", "notes", "tools", "clip", "power", "btn-quick", "btn-desktop", "desk-edge"],
      barLayout: {
        left: ["start"],
        tiles: [],
        right: ["audio", "wifi", "clock"],
      },
    },
  },
  {
    id: "macos",
    name: "macOS Dock Flutuante",
    badge: "Dock",
    desc: "Dock flutuante estilo macOS em vidro fosco clarinho com cantos suaves, ampliação de ícones e efeito saltar.",
    preview: { bg: "linear-gradient(135deg, #d64b7c 0%, #7d59c1 48%, #3478e6 100%)", barClass: "float frosted mac", dots: ["#0a84ff", "#30d158", "#ff9f0a", "#ff453a", "#bf5af2"] },
    pkg: {
      taskdockCfg: 2,
      name: "macOS Dock Flutuante",
      config: {
        size: 105, spacing: 6, padding: 5, radius: 12, edge_distance: 8, full_width: false, bar_align: "center",
        names_on_hover: true, window_previews: true, group_windows: true, start_button: true,
        app_cards: false, app_badges: true, icon_size: "large", indicator: "dot", hover_effect: "bounce",
        magnification: true, auto_hide: false, hide_in_fullscreen: true, middle_click_action: "new_window",
        bar_dblclick_action: "none", bar_scroll_action: "none", app_menu_system: true,
        position: "bottom", reserve_space: true,
      },
      appearance: {
        accent: "#0a84ff", bgType: "frosted", bgColor: "#f4f6fc", bgOpacity: 38, frostOpacity: 92, frostBlur: 24,
        dotColor: "#1c1f26", pillStyle: "flat", borders: false, iconBg: false, cardTheme: "glass",
        cardGlassColor: "#eef2fa", cardGlassOpacity: 76,
        widgets: { wifi: { showSpeed: false, style: "simple" } },
      },
      hiddenWidgets: ["focus", "procs", "media", "bright", "g-cpu", "g-mem", "disk", "bluetooth", "hotspot", "timer", "notes", "tools", "power", "btn-desktop", "desk-edge"],
      barLayout: {
        left: ["start"],
        tiles: [],
        right: ["clip", "tray", "wifi", "audio", "notif", "btn-quick", "clock"],
      },
    },
  },
];

function saveAutoBackup() {
  const pkg = buildCfgPackage(tr("Backup automático"), {
    appearance: true,
    config: true,
    widgets: true,
    media: true,
    pinned: false,
  });
  const list = loadProfiles().filter((x) => x.id !== AUTO_BACKUP_ID);
  list.unshift({ id: AUTO_BACKUP_ID, name: tr("Backup automático"), auto: true, exportedAt: pkg.exportedAt, pkg });
  try {
    saveProfiles(list.slice(0, 16));
  } catch {
    delete pkg.bgImage;
    saveProfiles(list.slice(0, 16));
  }
  renderProfiles();
}

function renderCfgPresets() {
  const grid = $("cfg-presets");
  if (!grid) return;
  grid.innerHTML = "";
  for (const p of CFG_PRESETS) {
    const card = document.createElement("div");
    card.className = `preset-card${p.featured ? " featured" : ""}`;

    const prev = document.createElement("div");
    prev.className = "preset-prev";
    prev.style.background = p.preview.bg;
    if (p.badge) {
      const b = document.createElement("span");
      b.className = "preset-badge";
      b.textContent = tr(p.badge);
      prev.appendChild(b);
    }
    const barPrev = document.createElement("div");
    barPrev.className = `preset-bar ${p.preview.barClass}`;
    if (p.preview.barBg) barPrev.style.background = p.preview.barBg;
    for (const c of p.preview.dots) {
      const d = document.createElement("span");
      d.className = "preset-dot";
      d.style.background = c;
      barPrev.appendChild(d);
    }
    prev.appendChild(barPrev);

    const info = document.createElement("div");
    info.className = "preset-info";
    const title = document.createElement("b");
    title.textContent = tr(p.name);
    const desc = document.createElement("small");
    desc.textContent = tr(p.desc);
    info.append(title, desc);

    const acts = document.createElement("div");
    acts.className = "preset-acts";
    const applyBtn = document.createElement("button");
    applyBtn.type = "button";
    applyBtn.className = "btn primary";
    applyBtn.textContent = tr("Aplicar");
    applyBtn.addEventListener("click", async () => {
      await applyCfgPackage(p.pkg, { appearance: true, config: true, widgets: true, media: true, pinned: false });
      setCfgStatus("cfg-preset-status", tr("Predefinição \"{name}\" aplicada! Backup automático salvo em Perfis locais.", { name: tr(p.name) }));
      applyBtn.textContent = tr("Aplicado!");
      setTimeout(() => (applyBtn.textContent = tr("Aplicar")), 1600);
    });
    const expBtn = document.createElement("button");
    expBtn.type = "button";
    expBtn.className = "btn cfg-sec-btn";
    expBtn.textContent = tr("Exportar CFG");
    expBtn.addEventListener("click", async () => {
      const payload = { ...p.pkg, exportedAt: new Date().toISOString() };
      try {
        const saved = await invoke("export_cfg_file", {
          content: JSON.stringify(payload, null, 2),
          suggestedName: `dockia-${p.id}.taskdock.json`,
        });
        if (saved) setCfgStatus("cfg-preset-status", tr("Arquivo salvo em: {path}", { path: saved }));
      } catch (err) {
        setCfgStatus("cfg-preset-status", String(err), true);
      }
    });
    acts.append(applyBtn, expBtn);

    card.append(prev, info, acts);
    grid.appendChild(card);
  }
}

function getExpParts() {
  const out = {};
  for (const inp of document.querySelectorAll("#cfg-exp-checks input[data-part]")) {
    out[inp.dataset.part] = inp.checked;
  }
  return out;
}

function buildCfgPackage(name, parts) {
  const pkg = {
    taskdockCfg: 2,
    exportedAt: new Date().toISOString(),
    name: (name || "").trim() || tr("Perfil Dockia"),
  };
  const a = appearance();
  if (parts.appearance) {
    const base = { ...a };
    if (!parts.widgets) {
      for (const k of WIDGET_APPEARANCE_KEYS) delete base[k];
    }
    pkg.appearance = base;
  } else if (parts.widgets) {
    const wOnly = {};
    for (const k of WIDGET_APPEARANCE_KEYS) if (a[k] !== undefined) wOnly[k] = a[k];
    pkg.widgetAppearance = wOnly;
  }
  if (parts.config || parts.pinned) {
    const c = { ...cfg };
    delete c.launch_at_startup;
    delete c.settings_bounds;
    if (!parts.config) {
      pkg.config = { pinned: c.pinned || [] };
    } else {
      if (!parts.pinned) delete c.pinned;
      pkg.config = c;
    }
    pkg.hasPinned = !!parts.pinned && Array.isArray(cfg.pinned);
  }
  if (parts.widgets) {
    pkg.hiddenWidgets = hiddenWidgets();
    try {
      const lay = JSON.parse(localStorage.getItem(LAYOUT_KEY));
      if (lay && Array.isArray(lay.left) && Array.isArray(lay.tiles) && Array.isArray(lay.right)) {
        pkg.barLayout = lay;
      }
    } catch {}
  }
  if (parts.media) {
    const logo = localStorage.getItem(CUSTOM_LOGO_KEY);
    const bgImg = localStorage.getItem(APPEARANCE_IMAGE_KEY);
    if (logo) pkg.customLogo = logo;
    if (bgImg) pkg.bgImage = bgImg;
  }
  return pkg;
}

function setCfgStatus(id, msg, err = false) {
  const el = $(id);
  if (!el) return;
  el.textContent = tr(msg);
  el.classList.toggle("error", !!err);
}

$("cfg-export-file").addEventListener("click", async () => {
  const parts = getExpParts();
  if (!Object.values(parts).some(Boolean)) {
    return setCfgStatus("cfg-export-status", "Marque ao menos um item para exportar.", true);
  }
  const name = $("cfg-name").value.trim();
  const pkg = buildCfgPackage(name, parts);
  const slug = (name || "dockia-perfil")
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/gi, "-")
    .replace(/^-+|-+$/g, "") || "dockia-perfil";
  try {
    const savedPath = await invoke("export_cfg_file", {
      content: JSON.stringify(pkg, null, 2),
      suggestedName: `${slug}.taskdock.json`,
    });
    if (savedPath) setCfgStatus("cfg-export-status", tr("Arquivo salvo em: {path}", { path: savedPath }));
  } catch (err) {
    setCfgStatus("cfg-export-status", String(err), true);
  }
});

$("cfg-export-copy").addEventListener("click", async () => {
  const parts = getExpParts();
  if (!Object.values(parts).some(Boolean)) {
    return setCfgStatus("cfg-export-status", "Marque ao menos um item para copiar.", true);
  }
  const pkg = buildCfgPackage($("cfg-name").value.trim(), parts);
  try {
    await navigator.clipboard.writeText(JSON.stringify(pkg));
    setCfgStatus("cfg-export-status", "Código CFG copiado! Envie para outra pessoa ou cole em outro PC.");
  } catch {
    setCfgStatus("cfg-export-status", "Não foi possível copiar para a área de transferência.", true);
  }
});

let pendingImport = null;

function parseCfgText(text) {
  const raw = JSON.parse(String(text || "").trim());
  if (!raw || typeof raw !== "object") throw new Error("Arquivo inválido");
  // Compatibilidade com temas v1 ("Copiar tema" antigo).
  if (raw.taskdockTheme === 1 && raw.appearance && typeof raw.appearance === "object") {
    return { taskdockCfg: 2, name: tr("Tema importado"), appearance: raw.appearance };
  }
  if (raw.taskdockCfg !== 2) throw new Error("Este arquivo não é uma CFG válida do Dockia.");
  return raw;
}

function showImportPreview(pkg) {
  pendingImport = pkg;
  $("cfg-preview").hidden = false;
  $("cfg-prev-name").textContent = pkg.name || tr("Perfil Dockia");
  const dateStr = pkg.exportedAt ? new Date(pkg.exportedAt).toLocaleString(LOCALE) : "";
  $("cfg-prev-meta").textContent = dateStr ? tr("Exportado em {date}", { date: dateStr }) : tr("CFG pronta para aplicar");

  const box = $("cfg-imp-checks");
  box.innerHTML = "";
  const avail = [];
  if (pkg.appearance) avail.push(["appearance", "Tema, cores e fonte", true]);
  if (pkg.config && Object.keys(pkg.config).some((k) => k !== "pinned")) avail.push(["config", "Barra, tela e comportamento", true]);
  if (pkg.hiddenWidgets || pkg.barLayout || pkg.widgetAppearance || pkg.appearance?.widgets) avail.push(["widgets", "Widgets, ordem e personalização", true]);
  if (pkg.customLogo || pkg.bgImage) avail.push(["media", "Imagens personalizadas (logo / fundo)", true]);
  if (Array.isArray(pkg.config?.pinned)) avail.push(["pinned", tr("Apps fixados ({n})", { n: pkg.config.pinned.length }), false]);

  for (const [part, label, def] of avail) {
    const l = document.createElement("label");
    l.className = "cfg-chk";
    const inp = document.createElement("input");
    inp.type = "checkbox";
    inp.dataset.part = part;
    inp.checked = def;
    l.append(inp, document.createTextNode(` ${tr(label)}`));
    box.appendChild(l);
  }
  setCfgStatus("cfg-import-status", "");
}

async function applyCfgPackage(pkg, parts, { skipBackup = false } = {}) {
  if (!skipBackup) saveAutoBackup();
  // 1. Backend config (config.json)
  if ((parts.config || parts.pinned) && pkg.config && typeof pkg.config === "object") {
    const partial = { ...pkg.config };
    if (!parts.config) {
      for (const k of Object.keys(partial)) if (k !== "pinned") delete partial[k];
    }
    cfg = await invoke("import_config", { partial, includePinned: !!parts.pinned });
  }
  // 2. Media (logo / imagem de fundo)
  if (parts.media) {
    if (pkg.customLogo) localStorage.setItem(CUSTOM_LOGO_KEY, pkg.customLogo);
    if (pkg.bgImage) localStorage.setItem(APPEARANCE_IMAGE_KEY, pkg.bgImage);
  }
  // 3. Appearance & widget appearance
  let nextA = { ...appearance() };
  let apChanged = false;
  if (parts.appearance && pkg.appearance && typeof pkg.appearance === "object") {
    const keepW = {};
    if (!parts.widgets) {
      for (const k of WIDGET_APPEARANCE_KEYS) if (nextA[k] !== undefined) keepW[k] = nextA[k];
    }
    nextA = { ...pkg.appearance };
    if (!parts.widgets) {
      for (const k of WIDGET_APPEARANCE_KEYS) delete nextA[k];
      Object.assign(nextA, keepW);
    }
    apChanged = true;
  } else if (parts.widgets) {
    const src = pkg.widgetAppearance || pkg.appearance || {};
    for (const k of WIDGET_APPEARANCE_KEYS) {
      if (src[k] !== undefined) nextA[k] = src[k];
      else delete nextA[k];
    }
    apChanged = true;
  }
  if (apChanged) {
    saveAppearance(nextA, { replace: true, now: true });
  }
  // 4. Hidden widgets & bar layout
  if (parts.widgets) {
    if (Array.isArray(pkg.hiddenWidgets)) {
      localStorage.setItem(HIDDEN_KEY, JSON.stringify(pkg.hiddenWidgets));
      emit("widgets-changed");
    }
    if (pkg.barLayout && Array.isArray(pkg.barLayout.left) && Array.isArray(pkg.barLayout.tiles) && Array.isArray(pkg.barLayout.right)) {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(pkg.barLayout));
      emit("layout-changed", { from: "settings", layout: pkg.barLayout });
    }
  }
  refreshControls();
  renderAppearance();
  renderWidgets();
}

$("cfg-import-file").addEventListener("click", async () => {
  try {
    const text = await invoke("import_cfg_file");
    if (!text) return;
    showImportPreview(parseCfgText(text));
  } catch (err) {
    setCfgStatus("cfg-import-status", String(err), true);
  }
});

$("cfg-import-paste").addEventListener("click", async () => {
  try {
    const text = await navigator.clipboard.readText();
    showImportPreview(parseCfgText(text));
  } catch {
    setCfgStatus("cfg-import-status", "Cole um código CFG válido do Dockia na área de transferência.", true);
  }
});

const dropzone = $("cfg-dropzone");
dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("over");
});
dropzone.addEventListener("dragleave", () => dropzone.classList.remove("over"));
dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("over");
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      showImportPreview(parseCfgText(reader.result));
    } catch (err) {
      setCfgStatus("cfg-import-status", String(err), true);
    }
  };
  reader.readAsText(file);
});

$("cfg-prev-cancel").addEventListener("click", () => {
  pendingImport = null;
  $("cfg-preview").hidden = true;
});

$("cfg-apply-btn").addEventListener("click", async () => {
  if (!pendingImport) return;
  const parts = {};
  for (const inp of document.querySelectorAll("#cfg-imp-checks input[data-part]")) {
    parts[inp.dataset.part] = inp.checked;
  }
  if (!Object.values(parts).some(Boolean)) {
    return setCfgStatus("cfg-import-status", "Marque ao menos um item para aplicar.", true);
  }
  try {
    await applyCfgPackage(pendingImport, parts);
    pendingImport = null;
    $("cfg-preview").hidden = true;
    setCfgStatus("cfg-import-status", "CFG aplicada com sucesso!");
  } catch (err) {
    setCfgStatus("cfg-import-status", String(err), true);
  }
});

// Perfis locais salvos
function loadProfiles() {
  try {
    const v = JSON.parse(localStorage.getItem(PROFILES_KEY));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function saveProfiles(list) {
  localStorage.setItem(PROFILES_KEY, JSON.stringify(list));
}

function renderProfiles() {
  const box = $("prof-list");
  if (!box) return;
  const list = loadProfiles();
  box.innerHTML = "";
  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "prof-empty";
    empty.textContent = tr("Nenhum perfil local salvo ainda.");
    box.appendChild(empty);
    return;
  }
  for (const p of list) {
    const row = document.createElement("div");
    row.className = "prof-row";
    const meta = document.createElement("div");
    meta.className = "prof-meta";
    const b = document.createElement("b");
    b.textContent = p.name;
    if (p.auto || p.id === AUTO_BACKUP_ID) {
      const tag = document.createElement("span");
      tag.className = "prof-tag";
      tag.textContent = tr("Automático");
      b.appendChild(tag);
    }
    const sm = document.createElement("small");
    sm.textContent = p.exportedAt ? new Date(p.exportedAt).toLocaleString(LOCALE) : "";
    meta.append(b, sm);

    const btns = document.createElement("div");
    btns.className = "prof-btns";
    const applyB = document.createElement("button");
    applyB.type = "button";
    applyB.className = "btn";
    applyB.textContent = tr("Aplicar");
    applyB.addEventListener("click", async () => {
      await applyCfgPackage(
        p.pkg,
        { appearance: true, config: true, widgets: true, media: true, pinned: false },
        { skipBackup: p.id === AUTO_BACKUP_ID },
      );
      applyB.textContent = tr("Aplicado!");
      setTimeout(() => (applyB.textContent = tr("Aplicar")), 1500);
    });
    const expB = document.createElement("button");
    expB.type = "button";
    expB.className = "btn";
    expB.textContent = tr("Exportar");
    expB.addEventListener("click", async () => {
      const slug = p.name.toLowerCase().replace(/[^a-z0-9-_]+/gi, "-") || "perfil";
      await invoke("export_cfg_file", {
        content: JSON.stringify(p.pkg, null, 2),
        suggestedName: `${slug}.taskdock.json`,
      }).catch(() => {});
    });
    const delB = document.createElement("button");
    delB.type = "button";
    delB.className = "color-reset";
    delB.title = tr("Excluir perfil");
    delB.innerHTML = '<i class="fi" aria-hidden="true">&#xE74D;</i>';
    delB.addEventListener("click", () => {
      saveProfiles(loadProfiles().filter((x) => x.id !== p.id));
      renderProfiles();
    });
    btns.append(applyB, expB, delB);
    row.append(meta, btns);
    box.appendChild(row);
  }
}

$("prof-save").addEventListener("click", () => {
  const inp = $("prof-name");
  const name = inp.value.trim() || `${tr("Perfil")} ${loadProfiles().length + 1}`;
  const pkg = buildCfgPackage(name, { appearance: true, config: true, widgets: true, media: true, pinned: false });
  const list = loadProfiles();
  list.unshift({ id: Date.now() + Math.random(), name, exportedAt: pkg.exportedAt, pkg });
  try {
    saveProfiles(list.slice(0, 15));
    inp.value = "";
    renderProfiles();
  } catch {
    // Se a imagem de fundo for grande demais para caber varios perfis no localStorage, salva sem bgImage.
    delete pkg.bgImage;
    saveProfiles(list.slice(0, 15));
    inp.value = "";
    renderProfiles();
  }
});
renderCfgPresets();
renderProfiles();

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
  newsAtOpen = new Set([...NEWS].filter(isNew));
  paintNews(document.querySelector(".content"));
  paintTabNews();
  if (typeof name === "string" && name.startsWith("widget:")) {
    const wid = name.slice("widget:".length);
    setSettingsMode("adv");
    widgetCat = "all";
    openWidgets.add(wid);
    sessionStorage.setItem("openWidgets", JSON.stringify([...openWidgets]));
    showTab("widgets");
    reload().then(() => {
      const sec = document.querySelector(`.wsec[data-widget-id="${wid}"]`);
      if (sec) {
        sec.scrollIntoView({ behavior: "smooth", block: "center" });
        sec.classList.remove("highlight");
        void sec.offsetWidth;
        sec.classList.add("highlight");
      }
    });
    return;
  }
  const tab =
    {
      widgets: "widgets",
      aparencia: "aparencia",
      perfis: "perfis",
      cfg: "perfis",
      atualizacoes: "sobre",
      sobre: "sobre",
      geral: "geral",
      apps: "apps",
      barra: "dock",
      dock: "dock",
      atalhos: "geral",
      contas: "contas",
      checklist: "contas",
    }[name] || "geral";
  showTab(tab);
  reload();
}
listen("settings-section", (e) => openSection(e.payload));
// Widget tirado da barra pelo "-" (modo de edicao): atualiza os interruptores daqui.
window.addEventListener("storage", (e) => {
  if (e.key === HIDDEN_KEY) renderWidgets();
});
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
    status.textContent = tr("Instalando... o Dockia vai reabrir sozinho.");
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
    if (downloaded >= total) $("upd-status").textContent = tr("Instalando... o Dockia vai reabrir sozinho.");
  } else {
    $("upd-status").textContent = tr("Baixando... {mb} MB", { mb: mb(downloaded) });
  }
});

loadUpdate();

// ---------------------------------------------------------------------------
// Aba Contas: conta do Checklist PR (foto do Google) e perfis de CFG por conta
// ---------------------------------------------------------------------------

let clState = null; // conta do Checklist PR (avisos)
let acctState = null; // conta Dockia (perfis sincronizados)
let acctRenderedFor = null; // conta da lista de perfis na tela

/** Botao com icone da Segoe Fluent e texto. */
function acctBtn(glyph, text, cls, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `btn ${cls || ""}`.trim();
  if (glyph) {
    const i = document.createElement("i");
    i.className = "fi";
    i.setAttribute("aria-hidden", "true");
    i.textContent = glyph;
    b.appendChild(i);
  }
  b.append(tr(text));
  b.addEventListener("click", onClick);
  return b;
}

function acctAvatar(st, size) {
  const u = st.user || {};
  const av = document.createElement("span");
  av.className = "acct-avatar";
  av.style.setProperty("--s", `${size}px`);
  if (st.photo) {
    const img = document.createElement("img");
    img.src = st.photo;
    img.alt = "";
    img.draggable = false;
    av.appendChild(img);
  } else {
    av.textContent = (u.name || u.email || "?").trim().charAt(0).toUpperCase();
  }
  return av;
}

/** Rotulo pequeno em cima do nome: diz de que conta e o cartao (Dockia x integracao). */
function acctKicker(text) {
  const k = document.createElement("span");
  k.className = "acct-kicker";
  k.textContent = tr(text);
  return k;
}

function acctBrand(src) {
  const logo = document.createElement("img");
  logo.className = "acct-brand";
  logo.src = src;
  logo.alt = "";
  logo.draggable = false;
  return logo;
}

function acctChip(text, kind) {
  const c = document.createElement("span");
  c.className = `acct-chip ${kind || ""}`.trim();
  c.textContent = text;
  return c;
}

function renderChecklist(st) {
  const box = $("cl-account");
  if (!box || !st) return;
  clState = st;
  box.innerHTML = "";
  const integ = st.integration;
  $("page-contas")?.classList.toggle("no-integ", !integ);
  const integName = integ?.name || "Checklist PR";
  const siteHost = (() => {
    try {
      return new URL(integ?.site || "").host;
    } catch {
      return "";
    }
  })();

  if (!integ) {
    // Nenhuma integracao adicionada: cartao generico (sem citar nenhum servico) pedindo o link.
    const head = document.createElement("div");
    head.className = "acct-head";
    const info = document.createElement("div");
    info.className = "acct-info";
    const name = document.createElement("b");
    name.className = "acct-name";
    name.textContent = tr("Adicionar integração");
    const sub = document.createElement("span");
    sub.className = "acct-email";
    sub.textContent = tr("Recebeu um link de integração do Dockia? Cole aqui para conectar.");
    info.append(acctKicker("Integração"), name, sub);
    const ico = document.createElement("span");
    ico.className = "acct-brand integ-ico";
    ico.setAttribute("aria-hidden", "true");
    const glyph = document.createElement("i");
    glyph.className = "fi";
    glyph.textContent = "\uE71B";
    ico.appendChild(glyph);
    head.append(ico, info);

    const form = document.createElement("form");
    form.className = "integ-add";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "cfg-input";
    input.placeholder = tr("Link da integração (ex.: https://...)");
    input.spellcheck = false;
    input.autocomplete = "off";
    const add = acctBtn("", "Adicionar", "primary", () => {});
    add.type = "submit";
    form.append(input, add);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!input.value.trim()) return input.focus();
      add.disabled = true;
      input.disabled = true;
      add.lastChild.textContent = tr("Verificando...");
      try {
        renderChecklist(await invoke("checklist_add", { link: input.value }));
      } catch (err) {
        renderChecklist({ ...st, error: String(err) });
        const again = $("cl-account")?.querySelector(".integ-add input");
        if (again) {
          again.value = input.value;
          again.focus();
        }
      }
    });
    box.append(head, form);
  } else if (st.connected) {
    const u = st.user || {};
    const head = document.createElement("div");
    head.className = "acct-head";
    const info = document.createElement("div");
    info.className = "acct-info";
    const name = document.createElement("b");
    name.className = "acct-name";
    name.textContent = integName;
    const email = document.createElement("span");
    email.className = "acct-email";
    email.textContent = tr("Conectado como {email}", { email: u.email || u.name || "" });
    const chips = document.createElement("div");
    chips.className = "acct-chips";
    // Ao vivo (tempo real) nao mostra selo; fora dele mostra quando verificou pela ultima vez.
    if (!st.realtime) {
      if (st.last_check) {
        const t = new Date(st.last_check * 1000).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" });
        chips.appendChild(acctChip(tr("verificado às {t}", { t })));
      } else chips.appendChild(acctChip(tr("Verificando...")));
    }
    if (st.last_check) {
      const n = st.pending || 0;
      const chip = acctChip(n === 1 ? tr("1 item aguardando sua revisão") : tr("{n} itens aguardando sua revisão", { n }), n ? "warn" : "");
      // Selo clicavel: atalho para a agenda (o caminho principal e o botao "Abrir Checklist PR").
      chip.classList.add("link");
      chip.setAttribute("role", "button");
      chip.tabIndex = 0;
      chip.title = tr("Abrir Checklist PR");
      const open = () => invoke("checklist_open_site");
      chip.addEventListener("click", open);
      chip.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      });
      chips.appendChild(chip);
    }
    info.append(acctKicker("Integração"), name, email, chips);
    head.append(acctBrand("pr-agenda.png"), info);

    const acts = document.createElement("div");
    acts.className = "acct-actions";
    acts.append(
      acctBtn("\uE8A7", "Abrir Checklist PR", "cfg-sec-btn", () => invoke("checklist_open_site")),
      acctBtn("", "Desconectar", "cfg-sec-btn", async () => renderChecklist(await invoke("checklist_logout"))),
    );
    box.append(head, acts);
  } else {
    const head = document.createElement("div");
    head.className = "acct-head";
    const logo = acctBrand("pr-agenda.png");
    const info = document.createElement("div");
    info.className = "acct-info";
    const name = document.createElement("b");
    name.className = "acct-name";
    name.textContent = integName;
    const sub = document.createElement("span");
    sub.className = "acct-email";
    sub.textContent = st.logging_in
      ? tr("Termine o login na janela do navegador que abriu.")
      : tr("Adicionado ({site}). Entre com a conta Google que você usa nele para receber os avisos de revisão.", { site: siteHost || integName });
    info.append(acctKicker("Integração"), name, sub);
    head.append(logo, info);
    const acts = document.createElement("div");
    acts.className = "acct-actions";
    if (st.logging_in) {
      const wait = acctBtn("", "Aguardando o navegador...", "", () => {});
      wait.disabled = true;
      acts.append(wait, acctBtn("", "Cancelar", "", async () => renderChecklist(await invoke("checklist_logout"))));
    } else {
      acts.append(
        acctBtn("", "Remover", "cfg-sec-btn", async () => renderChecklist(await invoke("checklist_remove"))),
        acctBtn("\uE77B", "Entrar com Google", "primary", async () => {
          renderChecklist({ ...st, logging_in: true, error: null });
          try {
            renderChecklist(await invoke("checklist_login"));
          } catch {
            renderChecklist(await invoke("checklist_status"));
          }
        }),
      );
    }
    box.append(head, acts);
  }

  if (st.error) {
    const msg = document.createElement("div");
    msg.className = "status error acct-error";
    msg.textContent = st.error;
    box.appendChild(msg);
  }
}

// Integracoes da aba Contas (Checklist PR): fechadas ate o usuario abrir pela setinha; depois
// ficam como ele deixou (aberta ou fechada), tambem ao reabrir as configuracoes.
const INTEG_OPEN_KEY = "integOpen";
(function initIntegrations() {
  const page = $("page-contas");
  const btn = $("integ-toggle");
  if (!page || !btn) return;
  const set = (open) => {
    page.classList.toggle("integ-closed", !open);
    btn.setAttribute("aria-expanded", String(open));
  };
  set(localStorage.getItem(INTEG_OPEN_KEY) === "1");
  btn.addEventListener("click", () => {
    const open = page.classList.contains("integ-closed");
    localStorage.setItem(INTEG_OPEN_KEY, open ? "1" : "0");
    set(open);
  });
})();

/** Conta Dockia (projeto proprio): login com Google e os perfis sincronizados. */
function renderDockiaAccount(st) {
  const box = $("dk-account");
  if (!box || !st) return;
  acctState = st;
  box.innerHTML = "";

  const head = document.createElement("div");
  head.className = "acct-head";
  const info = document.createElement("div");
  info.className = "acct-info";
  const name = document.createElement("b");
  name.className = "acct-name";
  const sub = document.createElement("span");
  sub.className = "acct-email";
  const acts = document.createElement("div");
  acts.className = "acct-actions";

  if (st.connected) {
    const u = st.user || {};
    name.textContent = u.name || tr("Conectado");
    sub.textContent = u.email || "";
    const chips = document.createElement("div");
    chips.className = "acct-chips";
    chips.appendChild(acctChip(tr("Perfis sincronizados entre seus dispositivos")));
    info.append(acctKicker("Sua conta Dockia"), name, sub, chips);
    head.append(acctAvatar(st, 64), info);
    acts.append(acctBtn("\uF3B1", "Sair", "", async () => renderDockiaAccount(await invoke("account_logout"))));
  } else {
    const logo = acctBrand("logos/dockia.png");
    info.append(acctKicker("Sua conta Dockia"));
    name.textContent = tr("Entre na sua conta Dockia");
    sub.textContent = tr(
      st.logging_in
        ? "Termine o login na janela do navegador que abriu."
        : "Use sua conta Google para guardar seus perfis de configuração e ter o mesmo Dockia em qualquer dispositivo.",
    );
    head.append(logo, info);
    if (st.logging_in) {
      const wait = acctBtn("", "Aguardando o navegador...", "", () => {});
      wait.disabled = true;
      acts.append(wait, acctBtn("", "Cancelar", "", async () => renderDockiaAccount(await invoke("account_logout"))));
    } else {
      acts.append(
        acctBtn("\uE77B", "Entrar com Google", "primary", async () => {
          renderDockiaAccount({ ...st, logging_in: true, error: null });
          try {
            renderDockiaAccount(await invoke("account_login"));
          } catch {
            renderDockiaAccount(await invoke("account_status"));
          }
        }),
      );
    }
  }
  if (!st.connected) info.append(name, sub);
  box.append(head, acts);
  if (st.error) {
    const msg = document.createElement("div");
    msg.className = "status error acct-error";
    msg.textContent = st.error;
    box.appendChild(msg);
  }

  // A lista de perfis so muda com a conta (o estado chega a cada consulta e apagaria o que
  // esta sendo digitado no nome do perfil).
  const uid = acctUser()?.id || "";
  if (uid !== acctRenderedFor) {
    acctRenderedFor = uid;
    renderAccountProfiles();
    // Conta entrou (ou a janela abriu): traz os perfis da nuvem antes de aplicar o "ao entrar",
    // para um PC novo ja receber a configuracao da conta.
    if (uid) {
      migrateChecklistProfiles(uid);
      syncAccountProfiles(uid).finally(() => {
        if (acctRenderedFor !== uid) return;
        renderAccountProfiles();
        autoApplyAccountProfile();
      });
      return;
    }
  }
  autoApplyAccountProfile();
}

// ----- Perfis de CFG por conta -----
// Separados por conta (id do usuario no Supabase) e sincronizados na nuvem (tabela
// dockia_profiles): entrar com a mesma conta em outro PC traz os mesmos perfis, e o marcado
// com a estrela e aplicado sozinho. O localStorage guarda uma copia para funcionar offline;
// vence a versao com `updatedAt` mais novo.

const ACCT_PROFILES_KEY = "dockiaAccountProfiles"; // { [userId]: { auto: id|null, list: [...] } }
const ACCT_LAST_KEY = "dockiaLastAccount"; // ultima conta que teve o perfil aplicado

function acctStore() {
  try {
    const v = JSON.parse(localStorage.getItem(ACCT_PROFILES_KEY));
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function acctEntry(uid) {
  const e = acctStore()[uid];
  return { auto: e?.auto ?? null, list: Array.isArray(e?.list) ? e.list : [], updatedAt: Number(e?.updatedAt) || 0 };
}

function storeAcctEntry(uid, entry) {
  const all = acctStore();
  all[uid] = entry;
  try {
    localStorage.setItem(ACCT_PROFILES_KEY, JSON.stringify(all));
  } catch {
    // Imagem de fundo grande demais para o localStorage: guarda sem ela.
    for (const p of entry.list) delete p.pkg?.bgImage;
    localStorage.setItem(ACCT_PROFILES_KEY, JSON.stringify(all));
  }
}

/** Mudanca feita pelo usuario: grava aqui e manda para a nuvem (as outras maquinas recebem). */
function saveAcctEntry(uid, entry) {
  entry.updatedAt = Date.now();
  storeAcctEntry(uid, entry);
  scheduleAcctPush(uid);
}

let acctPushTimer = null;
function scheduleAcctPush(uid) {
  clearTimeout(acctPushTimer);
  acctPushTimer = setTimeout(() => pushAcctEntry(uid), 600);
}

async function pushAcctEntry(uid) {
  const entry = acctEntry(uid);
  try {
    await invoke("account_profiles_push", { data: entry });
  } catch (e) {
    if (String(e) === "too_large") {
      // Imagens personalizadas grandes demais para a nuvem: sobe os perfis sem elas.
      const slim = JSON.parse(JSON.stringify(entry));
      for (const p of slim.list) {
        delete p.pkg?.bgImage;
        delete p.pkg?.customLogo;
      }
      try {
        await invoke("account_profiles_push", { data: slim });
        setCfgStatus("acct-status", tr("Perfis sincronizados sem as imagens personalizadas (grandes demais)."));
      } catch (e2) {
        setCfgStatus("acct-status", String(e2), true);
      }
      return;
    }
    setCfgStatus("acct-status", tr("Não foi possível sincronizar os perfis: {err}", { err: String(e) }), true);
  }
}

/** Junta os perfis deste PC com os da nuvem: vence o mais novo; o perdedor e atualizado. */
async function syncAccountProfiles(uid) {
  let cloud;
  try {
    cloud = await invoke("account_profiles_pull");
  } catch (e) {
    setCfgStatus("acct-status", tr("Não foi possível sincronizar os perfis: {err}", { err: String(e) }), true);
    return;
  }
  const local = acctStore()[uid];
  const cloudAt = Number(cloud?.updatedAt) || 0;
  const localAt = Number(local?.updatedAt) || 0;
  if (cloud && Array.isArray(cloud.list) && cloudAt >= localAt) {
    storeAcctEntry(uid, { auto: cloud.auto ?? null, list: cloud.list, updatedAt: cloudAt });
  } else if (local && Array.isArray(local.list) && (local.list.length || cloud)) {
    // Perfis criados antes da sincronizacao (ou editados offline): sobe para a conta.
    if (!local.updatedAt) storeAcctEntry(uid, { ...local, updatedAt: Date.now() });
    await pushAcctEntry(uid);
  }
}

const acctUser = () => (acctState?.connected && acctState.user?.id ? acctState.user : null);

function acctSlug(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9-_]+/g, "-").replace(/^-+|-+$/g, "");
}

/** CFG do perfil com quem e a conta (so informativo: importar em outro PC funciona igual). */
function acctPackage(p, u) {
  return { ...p.pkg, name: p.name, account: { email: u.email, name: u.name } };
}

async function exportAcctProfile(p, u) {
  const who = acctSlug((u.email || "").split("@")[0]) || "conta";
  const saved = await invoke("export_cfg_file", {
    content: JSON.stringify(acctPackage(p, u), null, 2),
    suggestedName: `dockia-${who}-${acctSlug(p.name) || "perfil"}.taskdock.json`,
  }).catch((e) => setCfgStatus("acct-status", String(e), true));
  if (saved) setCfgStatus("acct-status", tr("Arquivo salvo em: {path}", { path: saved }));
}

function renderAccountProfiles() {
  const box = $("cl-profiles");
  if (!box) return;
  box.innerHTML = "";
  const u = acctUser();
  if (!u) {
    const empty = document.createElement("div");
    empty.className = "prof-empty";
    empty.textContent = tr("Entre com a sua conta para salvar perfis de configuração só seus.");
    box.appendChild(empty);
    return;
  }
  const entry = acctEntry(u.id);

  // Salvar a configuracao atual como perfil desta conta.
  const top = document.createElement("div");
  top.className = "row col";
  const { label } = labelBlock(
    "Salvar a configuração atual nesta conta",
    "Guarda tema, barra, widgets e imagens na sua conta: entrando com ela em outro dispositivo, os mesmos perfis aparecem. O perfil marcado com a estrela é aplicado sozinho quando esta conta entra.",
  );
  const form = document.createElement("div");
  form.className = "coords";
  const inp = document.createElement("input");
  inp.type = "text";
  inp.maxLength = 50;
  inp.placeholder = tr("Nome do perfil (ex.: Trabalho)");
  const save = acctBtn("\uE74E", "Salvar", "primary", () => {
    const name = inp.value.trim() || `${tr("Perfil")} ${entry.list.length + 1}`;
    const pkg = buildCfgPackage(name, { appearance: true, config: true, widgets: true, media: true, pinned: true });
    entry.list.unshift({ id: `${Date.now()}`, name, exportedAt: pkg.exportedAt, pkg });
    entry.list = entry.list.slice(0, 15);
    if (!entry.auto) entry.auto = entry.list[0].id; // o primeiro ja vira o "ao entrar"
    saveAcctEntry(u.id, entry);
    renderAccountProfiles();
    setCfgStatus("acct-status", tr("Perfil \"{name}\" salvo na conta {email}.", { name, email: u.email }));
  });
  const imp = acctBtn("\uE8B5", "Importar CFG", "", async () => {
    try {
      const text = await invoke("import_cfg_file");
      if (!text) return;
      const pkg = parseCfgText(text);
      const name = pkg.name || tr("Perfil importado");
      entry.list.unshift({ id: `${Date.now()}`, name, exportedAt: pkg.exportedAt || new Date().toISOString(), pkg });
      entry.list = entry.list.slice(0, 15);
      saveAcctEntry(u.id, entry);
      renderAccountProfiles();
      setCfgStatus("acct-status", tr("Perfil \"{name}\" importado para esta conta.", { name }));
    } catch (e) {
      setCfgStatus("acct-status", String(e?.message || e), true);
    }
  });
  inp.addEventListener("keydown", (e) => e.key === "Enter" && save.click());
  form.append(inp, save, imp);
  top.append(label, form);
  box.appendChild(top);

  const listBox = document.createElement("div");
  if (!entry.list.length) {
    const empty = document.createElement("div");
    empty.className = "prof-empty";
    empty.textContent = tr("Nenhum perfil nesta conta ainda.");
    listBox.appendChild(empty);
  }
  for (const p of entry.list) {
    const row = document.createElement("div");
    row.className = "prof-row";
    const star = document.createElement("button");
    star.type = "button";
    star.className = `acct-star ${entry.auto === p.id ? "on" : ""}`.trim();
    star.title = tr(entry.auto === p.id ? "Aplicado ao entrar (clique para desmarcar)" : "Aplicar ao entrar com esta conta");
    star.innerHTML = `<i class="fi" aria-hidden="true">${entry.auto === p.id ? "&#xE735;" : "&#xE734;"}</i>`;
    star.addEventListener("click", () => {
      entry.auto = entry.auto === p.id ? null : p.id;
      saveAcctEntry(u.id, entry);
      renderAccountProfiles();
    });
    const meta = document.createElement("div");
    meta.className = "prof-meta";
    const b = document.createElement("b");
    b.textContent = p.name;
    if (entry.auto === p.id) {
      const tag = document.createElement("span");
      tag.className = "prof-tag";
      tag.textContent = tr("Ao entrar");
      b.appendChild(tag);
    }
    const sm = document.createElement("small");
    sm.textContent = p.exportedAt ? new Date(p.exportedAt).toLocaleString(LOCALE) : "";
    meta.append(b, sm);

    const btns = document.createElement("div");
    btns.className = "prof-btns";
    const applyB = acctBtn("", "Aplicar", "", async () => {
      await applyCfgPackage(p.pkg, { appearance: true, config: true, widgets: true, media: true, pinned: !!p.pkg?.hasPinned });
      applyB.textContent = tr("Aplicado!");
      setTimeout(() => (applyB.textContent = tr("Aplicar")), 1500);
    });
    const upd = acctBtn("", "Atualizar", "", () => {
      p.pkg = buildCfgPackage(p.name, { appearance: true, config: true, widgets: true, media: true, pinned: true });
      p.exportedAt = p.pkg.exportedAt;
      saveAcctEntry(u.id, entry);
      renderAccountProfiles();
      setCfgStatus("acct-status", tr("Perfil \"{name}\" atualizado com a configuração atual.", { name: p.name }));
    });
    upd.title = tr("Substitui pelo que está configurado agora");
    const expB = acctBtn("", "Exportar", "", () => exportAcctProfile(p, u));
    const delB = document.createElement("button");
    delB.type = "button";
    delB.className = "color-reset";
    delB.title = tr("Excluir perfil");
    delB.innerHTML = '<i class="fi" aria-hidden="true">&#xE74D;</i>';
    delB.addEventListener("click", () => {
      entry.list = entry.list.filter((x) => x.id !== p.id);
      if (entry.auto === p.id) entry.auto = null;
      saveAcctEntry(u.id, entry);
      renderAccountProfiles();
    });
    btns.append(applyB, upd, expB, delB);
    row.append(star, meta, btns);
    listBox.appendChild(row);
  }
  box.appendChild(listBox);

  const status = document.createElement("div");
  status.className = "row status-row";
  const s = document.createElement("span");
  s.className = "status";
  s.id = "acct-status";
  status.appendChild(s);
  box.appendChild(status);
}

/** Conta nova entrou (ou trocou): aplica o perfil marcado dela, uma vez por login. */
async function autoApplyAccountProfile() {
  const u = acctUser();
  const last = localStorage.getItem(ACCT_LAST_KEY);
  if (!u) {
    if (acctState && !acctState.connected && !acctState.logging_in && last) localStorage.removeItem(ACCT_LAST_KEY);
    return;
  }
  if (last === u.id) return;
  localStorage.setItem(ACCT_LAST_KEY, u.id);
  const entry = acctEntry(u.id);
  const p = entry.list.find((x) => x.id === entry.auto);
  if (!p) return;
  await applyCfgPackage(p.pkg, { appearance: true, config: true, widgets: true, media: true, pinned: !!p.pkg?.hasPinned });
  setCfgStatus("acct-status", tr("Perfil \"{name}\" da sua conta aplicado.", { name: p.name }));
}

/** Ate a 0.3.13 os perfis ficavam na conta do Checklist PR (outro id de usuario). Se a conta
 *  Dockia tem o mesmo e-mail e ainda nao tem perfis neste PC, eles passam para ela. */
function migrateChecklistProfiles(uid) {
  const all = acctStore();
  if (all[uid]) return;
  const cl = clState?.user;
  const me = acctState?.user;
  if (!cl?.id || !all[cl.id] || !me?.email || (cl.email || "").toLowerCase() !== me.email.toLowerCase()) return;
  storeAcctEntry(uid, { ...all[cl.id], updatedAt: Date.now() });
  // Mesmo perfil "ao entrar" ja aplicado neste PC: nao aplica de novo so pela troca de id.
  if (localStorage.getItem(ACCT_LAST_KEY) === cl.id) localStorage.setItem(ACCT_LAST_KEY, uid);
}

listen("checklist-status", (e) => renderChecklist(e.payload));
listen("account-status", (e) => renderDockiaAccount(e.payload));
// Checklist primeiro: a migracao dos perfis antigos precisa saber quem estava nele.
invoke("checklist_status")
  .then(renderChecklist)
  .catch(() => {})
  .finally(() => invoke("account_status").then(renderDockiaAccount).catch(() => {}));

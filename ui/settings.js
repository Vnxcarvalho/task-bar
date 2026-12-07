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
    { type: "toggle", key: "names_on_hover", label: "Nomes ao passar o mouse", info: "Mostra o nome do app e o título da janela ao passar o mouse." },
    { type: "toggle", key: "window_previews", label: "Prévia das janelas", info: "Miniaturas ao vivo das janelas ao parar o mouse num app aberto. Clique para trazer a janela; o X fecha." },
    { type: "toggle", key: "group_windows", label: "Agrupar janelas", info: "Ligado: janelas do mesmo programa ficam num item só. Desligado: um item por janela." },
    { type: "toggle", key: "start_button", label: "Botão Iniciar", info: "Mostra o botão Iniciar (o raio)." },
    { type: "toggle", key: "win_hotkeys", label: "Win+T e Win+1–0", info: "Win+1…Win+0 abre o 1º…10º app da barra; Win+T alterna entre os apps abertos." },
    { type: "toggle", key: "hide_in_fullscreen", label: "Modo jogo", info: "Esconde a barra enquanto um jogo, vídeo ou app está em tela cheia." },
    { type: "toggle", key: "app_badges", label: "Contador de janelas", info: "Bolinha no canto do app com o número de janelas abertas." },
    { type: "toggle", key: "auto_hide", label: "Ocultar automaticamente", info: "A barra some quando o mouse sai dela e volta ao encostar o mouse na borda da tela." },
    { type: "toggle", key: "lock_dock", label: "Travar a barra", info: "Impede mudar os itens de lugar arrastando." },
  ],
  "sec-estilo": [
    { type: "slider", key: "size", label: "Tamanho", min: 50, max: 150, unit: "%", info: "Escala da barra inteira (ícones, widgets e textos)." },
    { type: "slider", key: "spacing", label: "Espaçamento", min: 0, max: 16, unit: "px", info: "Espaço entre os itens da barra." },
    { type: "slider", key: "padding", label: "Padding", min: 0, max: 12, unit: "px", info: "Espaço entre os itens e as bordas da barra." },
    { type: "slider", key: "radius", label: "Raio dos cantos", min: 0, max: 24, unit: "px", info: "Arredondamento dos cantos dos apps e widgets." },
    { type: "slider", key: "edge_distance", label: "Distância da borda", min: 0, max: 40, unit: "px", info: "Folga entre a barra e a borda da tela." },
    { type: "toggle", key: "full_width", label: "Largura total", info: "Ligado: a barra ocupa a largura toda da tela. Desligado: só o tamanho do conteúdo, centralizada." },
    { type: "toggle", key: "app_cards", label: "Cartões dos apps", info: "Fundo arredondado atrás de cada app." },
    { type: "seg", key: "icon_size", label: "Ícones dos apps", options: [["small", "Pequeno"], ["medium", "Médio"], ["large", "Grande"]], info: "Tamanho dos ícones dos apps." },
    { type: "seg", key: "indicator", label: "Indicador de aberto", options: [["dot", "Ponto"], ["large", "Grande"], ["line", "Linha"]], info: "Marca embaixo dos apps abertos." },
    { type: "toggle", key: "magnification", label: "Ampliação", info: "Os ícones perto do cursor crescem, como no Dock do macOS." },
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

// Lista (uma coluna) com icone, nome e legenda: clicar liga/desliga o widget na barra.
function renderWidgets() {
  const hidden = new Set(hiddenWidgets());
  const list = $("widget-list");
  list.innerHTML = "";
  for (const [id, name, desc, glyph] of WIDGETS) {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "wtile";
    const on = !hidden.has(id);
    tile.classList.toggle("on", on);
    tile.setAttribute("aria-pressed", String(on));
    const ico = document.createElement("i");
    ico.className = "fi wtile-ico";
    ico.setAttribute("aria-hidden", "true");
    ico.textContent = glyph;
    const text = document.createElement("span");
    text.className = "wtile-text";
    const label = document.createElement("span");
    label.className = "wtile-name";
    label.textContent = name;
    const caption = document.createElement("span");
    caption.className = "wtile-desc";
    caption.textContent = desc;
    text.append(label, caption);
    const sw = document.createElement("span");
    sw.className = "wtile-switch";
    sw.setAttribute("aria-hidden", "true");
    tile.append(ico, text, sw);
    tile.addEventListener("click", () => {
      const h = new Set(hiddenWidgets());
      const nowOn = h.has(id); // estava escondido: liga
      if (nowOn) h.delete(id);
      else h.add(id);
      localStorage.setItem(HIDDEN_KEY, JSON.stringify([...h]));
      tile.classList.toggle("on", nowOn);
      tile.setAttribute("aria-pressed", String(nowOn));
      updateWidgetCount();
      emit("widgets-changed");
    });
    list.appendChild(tile);
  }
  updateWidgetCount();
}

function updateWidgetCount() {
  const hidden = new Set(hiddenWidgets());
  const on = WIDGETS.filter(([id]) => !hidden.has(id)).length;
  $("widget-count").textContent = `${on} de ${WIDGETS.length} na barra`;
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
function saveAppearance(next, { replace = false, now = false } = {}) {
  const a = replace ? next : { ...appearance(), ...next };
  for (const k of Object.keys(a)) if (a[k] == null) delete a[k];
  localStorage.setItem(APPEARANCE_KEY, JSON.stringify(a));
  applyOwnAccent();
  renderAppearance();
  // Arrastando um slider: manda com um pequeno intervalo.
  clearTimeout(apTimer);
  if (now) emit("appearance-changed");
  else apTimer = setTimeout(() => emit("appearance-changed"), 30);
}

/** A janela de configuracoes tambem usa a cor de destaque (sliders, links). */
function applyOwnAccent() {
  const acc = appearance().accent;
  if (acc) document.documentElement.style.setProperty("--accent", acc);
  else document.documentElement.style.removeProperty("--accent");
}

function apRow(label, infoText, control) {
  const row = document.createElement("div");
  row.className = "row";
  const l = document.createElement("span");
  l.className = "label";
  l.textContent = label;
  row.append(l);
  if (infoText) row.append(info(infoText));
  if (control) row.append(control);
  return { row, label: l };
}

function apSeg(options, value, onPick) {
  const seg = document.createElement("div");
  seg.className = "seg";
  for (const [v, text] of options) {
    const b = document.createElement("button");
    b.textContent = text;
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
    onChange(Number(input.value));
  });
  box.append(v, input);
  return box;
}

/** Reduz a imagem escolhida para o tamanho da barra (cabe no localStorage). */
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const maxW = 2560;
      const maxH = 400;
      const k = Math.min(1, maxW / img.width, maxH / img.height);
      // Recorta a faixa do meio na proporcao de uma barra larga (mais nitido que esticar).
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * k);
      c.height = Math.round(img.height * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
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
    const same = JSON.stringify(t.a) === JSON.stringify(Object.fromEntries(Object.entries(a).filter(([k]) => k !== "imageBlur" && k !== "imageDim")));
    b.classList.toggle("active", same);
    const [bg, pill, acc] = t.preview;
    const prev = document.createElement("span");
    prev.className = "theme-prev";
    prev.style.background = t.a.bgType === "gradient" ? `linear-gradient(90deg, ${t.a.bgColor}, ${t.a.bgColor2})` : bg;
    for (let i = 0; i < 3; i++) {
      const p = document.createElement("span");
      p.className = "theme-pill";
      p.style.background = t.a.pillStyle === "glass" ? "rgba(255,255,255,0.14)" : pill;
      if (t.a.pillStyle === "flat") p.style.background = "transparent";
      if (i === 2) p.style.boxShadow = `inset 0 0 0 2px ${acc}`;
      prev.appendChild(p);
    }
    const name = document.createElement("span");
    name.className = "theme-name";
    name.textContent = t.name;
    b.append(prev, name);
    b.addEventListener("click", () => {
      // Mantem a imagem de fundo guardada (so troca o tipo de fundo).
      saveAppearance({ ...t.a }, { replace: true, now: true });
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
    b.title = title;
    b.style.background = color;
    b.classList.toggle("active", acc.toLowerCase() === color.toLowerCase());
    b.addEventListener("click", () => saveAppearance({ accent: color === "#ff2d55" ? null : color }, { now: true }));
    return b;
  };
  for (const [c, n] of ACCENTS) sw.appendChild(swatch(c, n));
  if (winAccent) sw.appendChild(swatch(winAccent, "Cor do Windows", "win"));
  const custom = apColor(acc, (v, done) => saveAppearance({ accent: v }, { now: done }));
  custom.classList.add("custom");
  custom.title = "Outra cor";
  sw.appendChild(custom);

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
  if (!a.pillStyle || a.pillStyle === "solid") {
    st.append(apRow("Cor dos widgets", "Cor de fundo dos cartões dos widgets e apps.", apColor(a.pillColor || "#161617", (v, done) => saveAppearance({ pillColor: v }, { now: done }))).row);
  }
  const borders = document.createElement("input");
  borders.type = "checkbox";
  borders.className = "switch";
  borders.checked = a.borders !== false;
  borders.addEventListener("change", () => saveAppearance({ borders: borders.checked ? null : false }, { now: true }));
  st.append(apRow("Bordas", "Linha fina em volta de cada widget.", borders).row);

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
    bgEl.append(apRow(type === "gradient" ? "Cor inicial" : "Cor", null, apColor(a.bgColor || "#0b0b0c", (v, done) => saveAppearance({ bgColor: v }, { now: done }))).row);
  }
  if (type === "gradient") {
    bgEl.append(apRow("Cor final", null, apColor(a.bgColor2 || "#1b2a4a", (v, done) => saveAppearance({ bgColor2: v }, { now: done }))).row);
    bgEl.append(
      apRow(
        "Direção",
        null,
        apSeg([[90, "→"], [270, "←"], [0, "↑"], [180, "↓"], [135, "↘"]], a.bgAngle ?? 90, (v) => saveAppearance({ bgAngle: v }, { now: true })),
      ).row,
    );
  }
  if (type === "solid" || type === "gradient") {
    bgEl.append(apRow("Opacidade", "Abaixo de 100% a barra fica translúcida e mostra o que está atrás.", apSlider(10, 100, a.bgOpacity ?? 100, "%", (v) => saveAppearance({ bgOpacity: v === 100 ? null : v }))).row);
  }
  if (type === "frosted") {
    bgEl.append(apRow("Cor do vidro", "Cor por cima do vidro fosco.", apColor(a.bgColor || "#0b0b0c", (v, done) => saveAppearance({ bgColor: v }, { now: done }))).row);
    bgEl.append(apRow("Intensidade da cor", "Quanto da cor aparece por cima do vidro: 0% é só o vidro.", apSlider(0, 90, a.bgOpacity ?? 35, "%", (v) => saveAppearance({ bgOpacity: v }))).row);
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
    choose.textContent = has ? "Trocar" : "Escolher imagem";
    choose.addEventListener("click", () => file.click());
    file.addEventListener("change", async () => {
      const f = file.files?.[0];
      if (!f) return;
      try {
        localStorage.setItem(APPEARANCE_IMAGE_KEY, await loadImage(f));
        saveAppearance({ bgType: "image" }, { now: true });
      } catch {
        choose.textContent = "Imagem inválida";
      }
    });
    pick.append(choose, file);
    if (has) {
      const rm = document.createElement("button");
      rm.className = "btn";
      rm.textContent = "Remover";
      rm.addEventListener("click", () => {
        localStorage.removeItem(APPEARANCE_IMAGE_KEY);
        saveAppearance({ bgType: null }, { now: true });
      });
      pick.appendChild(rm);
    }
    bgEl.append(apRow("Imagem", "A imagem cobre a barra inteira (corta o que sobrar). Prefira imagens largas.", pick).row);
    bgEl.append(apRow("Escurecer", "Deixa a imagem mais escura para os widgets ficarem legíveis.", apSlider(0, 80, a.imageDim ?? 30, "%", (v) => saveAppearance({ imageDim: v }))).row);
    bgEl.append(apRow("Desfoque", "Desfoca a imagem.", apSlider(0, 20, a.imageBlur ?? 0, "px", (v) => saveAppearance({ imageBlur: v }))).row);
  }
}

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
  const tab = { widgets: "widgets", aparencia: "aparencia", atualizacoes: "sobre", sobre: "sobre" }[e.payload] || "geral";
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

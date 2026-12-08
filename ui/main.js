// Frontend do taskdock: so desenha o que o backend (Rust) manda.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
// Label desta barra ("dock", "dock-1"...): com dois monitores ha uma barra por monitor.
const MY_LABEL = window.__TAURI__.webviewWindow.getCurrentWebviewWindow().label;

const $ = (id) => document.getElementById(id);
const bar = $("bar");
const tilesEl = $("tiles");

// Nao queremos o menu de contexto do navegador.
window.addEventListener("contextmenu", (e) => e.preventDefault());

// Clique direito na barra (fora dos apps): opcoes gerais (substituir a barra do Windows, sair).
bar.addEventListener("contextmenu", (e) => {
  if (e.target.closest(".tile")) return;
  invoke("dock_menu");
});

// ---------------------------------------------------------------------------
// Botao Iniciar. O estado "menu aberto?" e lido ao PRESSIONAR (antes de o clique
// fechar o menu) e a acao acontece ao soltar.
// ---------------------------------------------------------------------------

const startEl = $("start");
startEl.addEventListener("mousedown", (e) => {
  if (e.button === 0) invoke("start_pressed");
});
startEl.addEventListener("click", () => invoke("start_click"));

// ---------------------------------------------------------------------------
// Arrastar e soltar: qualquer item da barra (Iniciar, widgets e apps) pode ir para
// qualquer lugar. A barra tem tres zonas (esquerda, apps, direita) que so definem a
// ordem - na tela os itens ficam todos colados. A ordem de cada zona fica salva como
// lista de ids. Widgets usam o id do elemento; apps, "app:<chave>".
// ---------------------------------------------------------------------------

const zones = {
  left: document.querySelector(".group.left"),
  tiles: tilesEl,
  right: document.querySelector(".group.right"),
};
const LAYOUT_KEY = "barLayout";

// O raio comeca depois do microfone/fone, como no print original.
zones.left.appendChild(startEl);

// Widgets fixos (tudo o que ja esta nas zonas no HTML) e sua zona original.
const widgets = new Map(); // id -> elemento
const widgetHome = new Map(); // id -> zona padrao
for (const [zone, el] of Object.entries(zones)) {
  for (const child of el.children) {
    child.dataset.id = child.id;
    widgets.set(child.id, child);
    widgetHome.set(child.id, zone);
  }
}

// Ate a 0.3.4 Wi-Fi, Bluetooth e hotspot eram um widget so ("toggles").
const SPLIT_WIDGETS = { toggles: ["wifi", "bluetooth", "hotspot"] };
const splitIds = (ids) => ids.flatMap((id) => SPLIT_WIDGETS[id] || [id]);

let layout = loadLayout();

// Widgets que o usuario escondeu (aba "Widgets" das configuracoes).
const HIDDEN_KEY = "hiddenWidgets";

function applyHiddenWidgets() {
  let hidden = [];
  try {
    hidden = splitIds(JSON.parse(localStorage.getItem(HIDDEN_KEY)) || []);
  } catch {}
  for (const [id, el] of widgets) el.classList.toggle("user-hidden", hidden.includes(id));
  $("btn-desktop").classList.toggle("user-hidden", hidden.includes("btn-desktop"));
  $("desk-edge").classList.toggle("user-hidden", hidden.includes("desk-edge"));
  queueFit();
}

// Quando a barra nao cabe na tela, esconde widgets nesta ordem (o app em foco por ultimo) ate
// caber. Antes eram larguras fixas de tela (@media), que escondiam o brilho em 1536 px
// (1920 com escala de 125%) mesmo com espaco sobrando.
const AUTO_HIDE_ORDER = ["procs", "media", "devices", "bright", "focus"];
let fitQueued = false;

function fitWidgets() {
  fitQueued = false;
  const els = AUTO_HIDE_ORDER.map((id) => $(id)).filter(Boolean);
  for (const el of els) el.classList.remove("auto-hidden");
  for (const el of els) {
    if (bar.scrollWidth <= bar.clientWidth + 1) break;
    el.classList.add("auto-hidden");
  }
}

function queueFit() {
  if (fitQueued) return;
  fitQueued = true;
  requestAnimationFrame(fitWidgets);
}

new ResizeObserver(queueFit).observe(bar);
// Apps abrindo/fechando, widgets escondidos/mostrados, textos mudando.
new MutationObserver(queueFit).observe(bar, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
applyHiddenWidgets();

let drag = null;
let suppressClick = false;

// ---------------------------------------------------------------------------
// Configuracoes (janela de configuracoes -> config.json -> evento "settings-changed")
// ---------------------------------------------------------------------------

let cfg = {
  size: 100,
  spacing: 4,
  padding: 5,
  radius: 14,
  edge_distance: 0,
  full_width: true,
  names_on_hover: true,
  window_previews: true,
  start_button: true,
  app_cards: true,
  app_badges: true,
  icon_size: "large",
  indicator: "dot",
  magnification: false,
  lock_dock: false,
  clock_24h: true,
  position: "bottom",
};

// "Nomes e dicas ao passar o mouse" desligado: nenhum balao na barra, nem dos widgets
// (o title vai para data-tip e volta quando a opcao e ligada de novo).
const tipObserver = new MutationObserver((list) => {
  for (const m of list) stripTip(m.target);
});
function stripTip(el) {
  const t = el.getAttribute("title");
  if (t) {
    el.dataset.tip = t;
    el.removeAttribute("title");
  }
}
function applyTips() {
  if (cfg.names_on_hover === false) {
    for (const el of document.querySelectorAll("[title]")) stripTip(el);
    tipObserver.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["title"] });
  } else {
    tipObserver.disconnect();
    for (const el of document.querySelectorAll("[data-tip]")) {
      if (!el.hasAttribute("title")) el.setAttribute("title", el.dataset.tip);
      delete el.dataset.tip;
    }
  }
}

function applySettings(next) {
  cfg = { ...cfg, ...next };
  const root = document.documentElement.style;
  root.setProperty("--zoom", String(cfg.size / 100));
  root.setProperty("--gap", `${cfg.spacing}px`);
  root.setProperty("--pad", `${cfg.padding}px`);
  root.setProperty("--radius", `${cfg.radius}px`);
  root.setProperty("--edge", `${cfg.edge_distance}px`);

  const b = document.body.classList;
  b.toggle("pos-top", cfg.position === "top");
  b.toggle("compact", !cfg.full_width);
  b.toggle("no-cards", !cfg.app_cards);
  b.toggle("no-badges", !cfg.app_badges);
  b.toggle("magnify", cfg.magnification);
  b.toggle("locked", cfg.lock_dock);
  for (const s of ["small", "medium", "large"]) b.toggle(`icons-${s}`, cfg.icon_size === s);
  for (const s of ["dot", "large", "line"]) b.toggle(`ind-${s}`, cfg.indicator === s);
  startEl.classList.toggle("setting-hidden", !cfg.start_button);

  // Nomes ao passar o mouse: o tooltip dos apps.
  for (const t of tiles) {
    const el = els.get(t.key);
    if (el) el.title = cfg.names_on_hover ? t.tip : "";
  }
  applyTips();
  if (!cfg.magnification) resetMagnify();
  renderClock();
  queueFit();
  requestAnimationFrame(reportHeight);
}

// ---------------------------------------------------------------------------
// Aparencia (aba Aparencia das configuracoes): cores, estilo das pilulas e fundo da barra.
// Fica no localStorage (o mesmo das configuracoes); a imagem de fundo vai numa chave
// separada, ja reduzida pelas configuracoes.
// ---------------------------------------------------------------------------

const APPEARANCE_KEY = "appearance";
const APPEARANCE_IMAGE_KEY = "appearanceImage";

function hexToRgba(hex, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** Clareia (amt > 0) ou escurece uma cor #rrggbb. */
function shade(hex, amt) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const c = [16, 8, 0].map((s) => Math.max(0, Math.min(255, ((n >> s) & 255) + amt)));
  return `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/** Fontes (Aparencia > Estilo > Fonte); as que vem com o Windows 10/11. */
const FONTS = {
  segoe: '"Segoe UI", system-ui, sans-serif',
  bahnschrift: 'Bahnschrift, "Segoe UI", sans-serif',
  cascadia: '"Cascadia Code", Consolas, monospace',
  georgia: 'Georgia, "Times New Roman", serif',
  comic: '"Comic Sans MS", "Segoe Print", cursive',
};

let barFrosted = false; // efeito acrilico ligado nesta janela

function applyAppearance() {
  let a = {};
  try {
    a = JSON.parse(localStorage.getItem(APPEARANCE_KEY)) || {};
  } catch {}
  const root = document.documentElement.style;
  const set = (k, v) => (v == null ? root.removeProperty(k) : root.setProperty(k, v));

  set("--accent", a.accent || null);
  set("--bat", a.batColor || null);
  document.body.classList.toggle("bat-icon", a.batStyle === "icon");
  // Cor das pilulas e dos botoes dentro delas (um pouco mais claros).
  set("--pill-bg", a.pillColor || null);
  set("--btn-bg", a.pillColor ? shade(a.pillColor, 14) : null);
  set("--btn-hover", a.pillColor ? shade(a.pillColor, 26) : null);
  // Cores personalizadas (Aparencia > Cores): cada uma por cima do tema.
  if (a.btnColor) {
    set("--btn-bg", a.btnColor);
    set("--btn-hover", shade(a.btnColor, 12));
  }
  set("--text", a.textColor || null);
  set("--muted", a.textColor ? `color-mix(in srgb, ${a.textColor} 50%, transparent)` : null);
  set("--dim", a.textColor ? `color-mix(in srgb, ${a.textColor} 72%, transparent)` : null);
  set("--icon", a.iconColor || null);
  set("--pill-border", a.borderColor || null);
  set("--track", a.trackColor || null);
  set("--dot", a.dotColor || null);
  set("--cpu", a.cpuColor || null);
  set("--ram", a.ramColor || null);
  set("--warn", a.warnColor || null);
  set("--bad", a.badColor || null);
  set("--font", FONTS[a.font] || null);
  // Relogio (aba Widgets) e animacoes (aba Aparencia).
  clockOpts = { seconds: !!a.clockSeconds, date: a.clockDate !== false, weather: a.clockWeather !== false };
  document.body.classList.toggle("no-clock-date", !clockOpts.date);
  document.body.classList.toggle("no-clock-weather", !clockOpts.weather);
  document.body.classList.toggle("no-anim", a.animations === false);
  renderClock();

  const b = document.body.classList;
  for (const st of ["outline", "flat", "glass"]) b.toggle(`pills-${st}`, a.pillStyle === st);
  // Logo do botao Iniciar (e do "App em foco" na area de trabalho). Grande (padrao), media
  // (`logoStyle: "medium"`) ou dentro de um botao do tamanho de um app (`"button"`).
  b.toggle("logo-large", a.logoStyle !== "button" && a.logoStyle !== "medium");
  b.toggle("logo-medium", a.logoStyle === "medium");
  const logo = logoSrc(currentLogo(a));
  if ($("start-logo").getAttribute("src") !== logo) {
    $("start-logo").src = logo;
    for (const img of document.querySelectorAll(".focus-logo")) img.src = $("start-logo").src;
  }

  // Bordas: todas (`borders: false`, ate a 0.3.8) ou so as de alguns itens (`noBorder`).
  const off = new Set(Array.isArray(a.noBorder) ? a.noBorder : []);
  const allOff = a.borders === false;
  b.toggle("no-tile-borders", allOff || off.has("tiles"));
  for (const [id, el] of [...widgets, ["btn-desktop", $("btn-desktop")]]) {
    el.classList.toggle("no-border", allOff || off.has(id));
  }
  // Sem o circulo/capsula atras dos icones (a pilula em volta fica).
  b.toggle("no-icon-bg", a.iconBg === false);

  // Fundo da barra.
  const opacity = (a.bgOpacity ?? 100) / 100;
  const color = a.bgColor || "#0b0b0c";
  let bg = null;
  let image = null;
  if (a.bgType === "transparent") bg = "transparent";
  // Vidro fosco: o Windows borra o que esta atras; aqui so a cor por cima (translucida).
  else if (a.bgType === "frosted") bg = hexToRgba(a.bgColor || "#0b0b0c", (a.bgOpacity ?? 35) / 100);
  else if (a.bgType === "gradient")
    bg = `linear-gradient(${a.bgAngle ?? 90}deg, ${hexToRgba(color, opacity)}, ${hexToRgba(a.bgColor2 || "#1b2a4a", opacity)})`;
  else if (a.bgType === "image") {
    const img = localStorage.getItem(APPEARANCE_IMAGE_KEY);
    if (img) {
      image = `url("${img}")`;
      bg = "#000";
    }
  } else if (a.bgColor || a.bgOpacity != null) bg = hexToRgba(color, opacity);
  set("--bar-bg", bg);
  set("--bar-image", image);
  set("--bg-blur", image ? `${a.imageBlur ?? 0}px` : null);
  set("--bg-bright", image ? String(1 - (a.imageDim ?? 30) / 100) : null);
  // Linha fina na borda da barra: some no fundo transparente.
  bar.style.borderColor = a.bgType === "transparent" ? "transparent" : "";

  const frosted = a.bgType === "frosted";
  if (frosted !== barFrosted) {
    barFrosted = frosted;
    invoke("set_bar_effect", { frosted }).catch(() => {});
  }
}

/** Avisa o backend da altura da janela (barra + distancia da borda). */
let lastHeight = 0;
function reportHeight() {
  const h = Math.ceil(bar.getBoundingClientRect().height + cfg.edge_distance);
  if (h && h !== lastHeight) {
    lastHeight = h;
    invoke("set_bar_height", { height: h });
  }
}

/** Ordem dos apps como aparecem na barra (o Win+1...0 usa). */
function sendTileOrder() {
  const keys = Object.values(zones)
    .flatMap((z) => [...z.children])
    .filter((c) => c.classList.contains("tile"))
    .map((c) => c.dataset.key);
  invoke("set_tile_order", { keys });
}

function loadLayout() {
  try {
    const v = JSON.parse(localStorage.getItem(LAYOUT_KEY));
    if (v && Array.isArray(v.left) && Array.isArray(v.tiles) && Array.isArray(v.right)) {
      for (const z of ["left", "tiles", "right"]) v[z] = splitIds(v[z]);
      return v;
    }
  } catch {}
  return null; // sem layout salvo: ordem do HTML e dos apps como vem do backend
}

function saveLayout() {
  const ids = (z) => [...z.children].map((c) => c.dataset.id).filter(Boolean);
  // Mantem apps que estao fechados agora, para voltarem ao mesmo lugar quando abrirem.
  const present = new Set(Object.values(zones).flatMap(ids));
  const keepClosed = (zone) =>
    (layout?.[zone] || []).filter((id) => id.startsWith("app:") && !id.startsWith("app:win:") && !present.has(id));
  layout = {};
  for (const [zone, el] of Object.entries(zones)) {
    // Fechados vao para o fim da zona em que estavam (a posicao exata nao da para saber).
    layout[zone] = [...ids(el), ...keepClosed(zone)];
  }
  localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
}

/** Coloca cada item na zona e na ordem salvas. Itens novos: widgets na zona padrao,
 *  apps no fim da zona de apps (na ordem do backend). */
function arrange(appEls) {
  const all = new Map([...widgets, ...appEls.map((el) => [el.dataset.id, el])]);
  const placed = new Set();
  const order = { left: [], tiles: [], right: [] };
  if (layout) {
    for (const zone of Object.keys(order)) {
      for (const id of layout[zone]) {
        if (all.has(id) && !placed.has(id)) {
          order[zone].push(all.get(id));
          placed.add(id);
        }
      }
    }
  }
  // Widget novo (ainda fora do layout salvo): entra logo depois do vizinho que tinha no
  // HTML, e nao no fim da zona.
  const homeOrder = [...widgets.keys()];
  for (const [id, el] of widgets) {
    if (placed.has(id)) continue;
    const list = order[widgetHome.get(id)];
    const prevId = homeOrder.slice(0, homeOrder.indexOf(id)).reverse().find((p) => list.some((e) => e.id === p));
    const at = prevId ? list.findIndex((e) => e.id === prevId) + 1 : 0;
    list.splice(at, 0, el);
    placed.add(id);
  }
  for (const el of appEls) {
    if (!placed.has(el.dataset.id)) order.tiles.push(el);
  }
  for (const [zone, list] of Object.entries(order)) {
    const z = zones[zone];
    list.forEach((el, i) => {
      if (z.children[i] !== el) z.insertBefore(el, z.children[i] || null);
    });
  }
  sendTileOrder();
}

/** Item arrastavel sob o ponteiro (filho direto de uma zona). */
function itemAt(target) {
  for (let el = target; el && el !== bar; el = el.parentElement) {
    if (el.parentElement && zoneOfEl(el.parentElement)) return el;
  }
  return null;
}

function zoneOfEl(el) {
  return Object.keys(zones).find((k) => zones[k] === el);
}

/** Itens visiveis de todas as zonas, menos o que esta sendo arrastado. */
function dropCandidates() {
  return Object.values(zones)
    .flatMap((z) => [...z.children])
    .filter((c) => c !== drag?.el && c.getBoundingClientRect().width > 0);
}

/** Anima (FLIP) os itens da barra de onde estavam para onde `mutate` os deixou. */
function flip(mutate) {
  const items = dropCandidates();
  const before = new Map(items.map((el) => [el, el.getBoundingClientRect().left]));
  mutate();
  for (const el of items) {
    const dx = before.get(el) - el.getBoundingClientRect().left;
    if (Math.abs(dx) < 0.5) continue;
    el.style.transition = "none";
    el.style.transform = `translateX(${dx}px)`;
    requestAnimationFrame(() => {
      el.style.transition = "transform 0.18s ease";
      el.style.transform = "";
      clearTimeout(el._flipTimer);
      el._flipTimer = setTimeout(() => (el.style.transition = ""), 200);
    });
  }
}

/** Move o item arrastado para o vao mais perto de `x`. */
function moveDragTo(x) {
  const el = drag.el;
  let best = null;
  let bestRect = null;
  let bestD = Infinity;
  for (const c of dropCandidates()) {
    const r = c.getBoundingClientRect();
    const d = Math.abs(x - (r.left + r.width / 2));
    if (d < bestD) {
      best = c;
      bestRect = r;
      bestD = d;
    }
  }
  if (!best) return;
  const parent = best.parentElement;
  const ref = x < bestRect.left + bestRect.width / 2 ? best : best.nextElementSibling;
  if (ref === el || (el.parentElement === parent && el.nextElementSibling === ref)) return;
  flip(() => parent.insertBefore(el, ref));
}

/** Faz o item seguir o cursor a partir de onde ele esta no layout. */
function followPointer(x) {
  const el = drag.el;
  el.style.transform = "none";
  const left = el.getBoundingClientRect().left;
  el.style.transform = `translateX(${x - drag.grab - left}px) scale(1.06)`;
}

bar.addEventListener("pointerdown", (e) => {
  hidePreview(true);
  if (cfg.lock_dock) return; // "Travar a barra"
  if (e.button !== 0 || e.target.closest(".slider")) return; // o slider de brilho tem arrasto proprio
  const el = itemAt(e.target);
  if (!el) return;
  drag = { el, id: e.pointerId, x: e.clientX, grab: e.clientX - el.getBoundingClientRect().left, active: false };
});

window.addEventListener("pointermove", (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  if (!drag.active) {
    if (Math.abs(e.clientX - drag.x) < 6) return; // ainda e um clique
    drag.active = true;
    drag.el.setPointerCapture(e.pointerId);
    drag.el.classList.add("dragging");
    bar.classList.add("arranging");
  }
  moveDragTo(e.clientX);
  followPointer(e.clientX);
});

function endDrag(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const { el, active } = drag;
  drag = null;
  if (!active) return;
  // O clique que vem logo apos soltar nao deve acionar o item.
  suppressClick = true;
  setTimeout(() => (suppressClick = false), 300);
  el.classList.remove("dragging");
  bar.classList.remove("arranging");
  el.classList.add("dropping");
  el.style.transform = "";
  setTimeout(() => el.classList.remove("dropping"), 220);
  saveLayout();
  sendTileOrder();
  // Outros monitores: as outras barras aplicam a mesma ordem na hora.
  window.__TAURI__.event.emit("layout-changed", { from: MY_LABEL, layout }).catch(() => {});
}

window.addEventListener("pointerup", endDrag);
window.addEventListener("pointercancel", endDrag);
window.addEventListener(
  "click",
  (e) => {
    if (!suppressClick) return;
    suppressClick = false;
    e.stopPropagation();
    e.preventDefault();
  },
  true,
);

// ---------------------------------------------------------------------------
// Ampliacao: os icones perto do cursor crescem (como no Dock do macOS)
// ---------------------------------------------------------------------------

const MAG_MAX = 0.3; // +30% no icone sob o cursor
const MAG_RANGE = 110; // px ate onde o efeito chega

function resetMagnify() {
  for (const el of els.values()) {
    const icon = el.querySelector(".icon, .fallback");
    if (icon) icon.style.transform = "";
  }
}

bar.addEventListener("mousemove", (e) => {
  if (!cfg.magnification || drag?.active) return;
  for (const el of els.values()) {
    const icon = el.querySelector(".icon, .fallback");
    if (!icon) continue;
    const r = el.getBoundingClientRect();
    const d = Math.abs(e.clientX - (r.left + r.width / 2));
    const s = 1 + MAG_MAX * Math.max(0, 1 - d / MAG_RANGE);
    icon.style.transform = s > 1.001 ? `scale(${s.toFixed(3)})` : "";
  }
});
bar.addEventListener("mouseleave", resetMagnify);

// ---------------------------------------------------------------------------
// Icones (cache por executavel)
// ---------------------------------------------------------------------------

const iconCache = new Map(); // caminho -> Promise<dataURL|null> (so guarda sucessos)

function loadIcon(path) {
  if (!path) return Promise.resolve(null);
  const k = path.toLowerCase();
  if (!iconCache.has(k)) {
    const p = invoke("get_icon", { path })
      .catch(() => null)
      .then((url) => {
        if (!url) iconCache.delete(k); // falhou: deixa tentar de novo depois
        return url;
      });
    iconCache.set(k, p);
  }
  return iconCache.get(k);
}

// Aplica o icone no item; se o Windows ainda nao entregou, tenta de novo.
function applyIcon(el, path, attempt = 0) {
  loadIcon(path).then((url) => {
    if (el.dataset.iconPath !== (path || "")) return; // item mudou nesse meio tempo
    if (!url) {
      if (path && attempt < 6) setTimeout(() => applyIcon(el, path, attempt + 1), 1500 * (attempt + 1));
      return;
    }
    let img = el.querySelector("img.icon");
    if (!img) {
      img = document.createElement("img");
      img.className = "icon";
      img.alt = "";
      img.draggable = false;
      el.insertBefore(img, el.firstChild);
    }
    img.src = url;
    el.querySelector(".fallback")?.remove();
  });
}

// ---------------------------------------------------------------------------
// Apps
// ---------------------------------------------------------------------------

const els = new Map(); // key -> elemento
let tiles = [];

function createTile(t) {
  const el = document.createElement("div");
  el.className = "tile";
  el.dataset.key = t.key;
  el.dataset.id = `app:${t.key}`;

  const fb = document.createElement("div");
  fb.className = "fallback";
  el.appendChild(fb);

  const dot = document.createElement("span");
  dot.className = "dot";
  el.appendChild(dot);

  const badge = document.createElement("span");
  badge.className = "badge";
  badge.hidden = true;
  el.appendChild(badge);

  el.addEventListener("click", () => invoke("tile_click", { key: el.dataset.key }));
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    hidePreview(true);
    invoke("tile_menu", { key: el.dataset.key });
  });
  // Previa das janelas: depois de um instante com o mouse em cima de um app aberto.
  el.addEventListener("mouseenter", () => {
    clearTimeout(previewTimer);
    if (!cfg.window_previews || drag?.active || !el.classList.contains("running")) return;
    previewTimer = setTimeout(() => {
      const r = el.getBoundingClientRect();
      invoke("show_preview", { key: el.dataset.key, x: r.left + r.width / 2 });
    }, previewOpen ? 60 : 450);
    previewOpen = true;
  });
  el.addEventListener("mouseleave", () => {
    clearTimeout(previewTimer);
    hidePreview(false);
  });
  return el;
}

let previewTimer = null;
let previewOpen = false; // ja tem uma previa aberta? (passar para o vizinho e instantaneo)
let previewCloseTimer = null;

function hidePreview(now) {
  clearTimeout(previewTimer);
  invoke("hide_preview", { now: !!now });
  clearTimeout(previewCloseTimer);
  previewCloseTimer = setTimeout(() => (previewOpen = false), now ? 0 : 400);
}

function updateTile(el, t) {
  el.classList.toggle("running", t.running);
  el.classList.toggle("active", t.active);
  el.title = cfg.names_on_hover ? t.tip : "";

  const badge = el.querySelector(".badge");
  badge.hidden = t.count < 2;
  badge.textContent = t.count;

  const fb = el.querySelector(".fallback");
  if (fb) fb.textContent = (t.name || "?").trim().charAt(0).toUpperCase() || "?";

  if (el.dataset.iconPath !== (t.icon_path || "")) {
    el.dataset.iconPath = t.icon_path || "";
    applyIcon(el, t.icon_path);
  }
}

function renderTiles(list) {
  tiles = list;
  const seen = new Set();
  const appEls = list.map((t) => {
    let el = els.get(t.key);
    if (!el) {
      el = createTile(t);
      els.set(t.key, el);
    }
    updateTile(el, t);
    seen.add(t.key);
    return el;
  });
  for (const [key, el] of els) {
    if (!seen.has(key)) {
      if (drag?.el === el) drag = null;
      el.remove();
      els.delete(key);
    }
  }
  // Durante um arrasto nao reorganiza (so atualiza estados); apps novos entram no fim.
  if (drag?.active) {
    for (const el of appEls) if (!el.isConnected) tilesEl.appendChild(el);
  } else {
    arrange(appEls);
  }
  renderFocus();
}

// ---------------------------------------------------------------------------
// App em foco
// ---------------------------------------------------------------------------

// Cada barra mostra o app que esta na frente do SEU monitor (o backend manda a chave
// pelo evento "monitor-focus", so para esta janela), com memoria e CPU dele.
let monitorFocusKey = null;
let focusUsage = {}; // chave do app -> { bytes, cpu }
let totalMem = 0;

function renderFocus() {
  const t = tiles.find((x) => x.key === monitorFocusKey);
  const usage = t ? focusUsage[t.key] : null;
  const iconBox = $("focus-icon");
  setText($("focus-name"), t ? t.name : tr("Área de trabalho"));
  setText($("focus-sub"), usage ? `${fmtBytes(usage.bytes)} · ${Math.round(usage.cpu)}%` : t ? tr("na tela") : "");
  // O tooltip vem como "Nome — titulo"; mostra so o titulo.
  let title = "–";
  if (t) {
    const i = t.tip.indexOf(" — ");
    title = i >= 0 ? t.tip.slice(i + 3) : t.tip;
  }
  setText($("focus-title"), title);
  $("focus").title = t
    ? t.tip + (usage ? `
${tr("Memória: {mem} · CPU: {cpu}%", { mem: fmtBytes(usage.bytes), cpu: usage.cpu.toFixed(1) })}` : "")
    : "";
  const pct = usage && totalMem ? Math.min(100, (usage.bytes / totalMem) * 100) : 0;
  const width = `${Math.round(pct)}%`;
  if ($("focus-bar").style.width !== width) $("focus-bar").style.width = width;

  const path = t?.icon_path || "";
  if (iconBox.dataset.iconPath === path && iconBox.firstChild) return;
  iconBox.dataset.iconPath = path;
  iconBox.classList.remove("has-img");
  iconBox.innerHTML = "";
  if (!t) {
    const logo = document.createElement("img");
    logo.className = "focus-logo";
    logo.src = $("start-logo").src;
    logo.alt = "";
    logo.draggable = false;
    iconBox.appendChild(logo);
    return;
  }
  const letter = document.createElement("span");
  letter.className = "letter";
  letter.textContent = (t.name || "?").charAt(0).toUpperCase();
  iconBox.appendChild(letter);
  loadIcon(path).then((url) => {
    if (!url || iconBox.dataset.iconPath !== path) return;
    iconBox.innerHTML = "";
    const img = document.createElement("img");
    img.src = url;
    img.alt = "";
    iconBox.appendChild(img);
    iconBox.classList.add("has-img");
  });
}

$("focus").addEventListener("click", () => {
  const t = tiles.find((x) => x.key === monitorFocusKey);
  if (t) invoke("tile_click", { key: t.key });
});

// ---------------------------------------------------------------------------
// Estatisticas: CPU, RAM, bateria e programas que mais usam memoria
// ---------------------------------------------------------------------------

function fmtBytes(b) {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(b / 1024 ** 2)} MB`;
}

function setGauge(id, value, warn, bad, text) {
  const g = $(id);
  const fg = g.querySelector(".ring-fg");
  // circunferencia de r=15.5 ~ 97.4; usamos pathLength implicito via dasharray proporcional.
  const c = 2 * Math.PI * 15.5;
  const v = Math.max(0, Math.min(100, value));
  // Arredonda para 1%: o anel nao muda a olho nu com menos que isso.
  const dash = `${((Math.round(v) / 100) * c).toFixed(2)} ${c.toFixed(2)}`;
  if (fg.dataset.dash !== dash) {
    fg.dataset.dash = dash;
    fg.style.strokeDasharray = dash;
  }
  fg.classList.toggle("warn", warn != null && v >= warn && v < bad);
  fg.classList.toggle("bad", bad != null && v >= bad);
  setText(g.querySelector(".gauge-val"), String(text ?? Math.round(v)));
}

function renderProcs(list) {
  const box = $("procs");
  const key = list.map((p) => p.exe || p.name).join("|");
  if (box.dataset.key === key) {
    box.querySelectorAll(".proc").forEach((row, i) => {
      const p = list[i];
      const mem = fmtBytes(p.bytes);
      setText(row.querySelector(".pm"), mem);
      row.title = `${p.name} — ${mem}`;
    });
    return;
  }
  box.dataset.key = key;
  box.innerHTML = "";
  for (const p of list) {
    const row = document.createElement("div");
    row.className = "proc";
    row.title = `${p.name} — ${fmtBytes(p.bytes)}`;
    const ic = document.createElement("span");
    ic.className = "pi";
    row.appendChild(ic);
    const n = document.createElement("span");
    n.className = "pn";
    n.textContent = p.name;
    row.appendChild(n);
    const m = document.createElement("span");
    m.className = "pm";
    m.textContent = fmtBytes(p.bytes);
    row.appendChild(m);
    box.appendChild(row);
    loadIcon(p.exe).then((url) => {
      if (!url) return;
      const img = document.createElement("img");
      img.src = url;
      img.alt = "";
      ic.replaceWith(img);
    });
  }
}

function renderStats(s) {
  setGauge("g-cpu", s.cpu, 70, 90);
  setGauge("g-mem", s.mem, 75, 90);
  $("g-cpu").title = `CPU: ${Math.round(s.cpu)}%`;
  $("g-mem").title = s.total_mem ? tr("Memória: {pct}% de {total}", { pct: s.mem, total: fmtBytes(s.total_mem) }) : tr("Memória: {pct}%", { pct: s.mem });

  const bat = $("g-bat");
  if (s.battery) {
    bat.hidden = false;
    const p = s.battery.percent;
    setGauge("g-bat", p, null, null, `${p}`);
    const fg = bat.querySelector(".ring-fg");
    fg.classList.toggle("bad", !s.battery.charging && p <= 15);
    // Estilo "Simbolo": a barrinha dentro da bateria.
    const shape = bat.querySelector(".bat-shape");
    const bp = `${Math.max(4, Math.min(100, p))}%`;
    if (shape.style.getPropertyValue("--bp") !== bp) shape.style.setProperty("--bp", bp);
    shape.classList.toggle("bad", !s.battery.charging && p <= 15);
    bat.title = tr(s.battery.charging ? "Bateria: {p}% (carregando)" : "Bateria: {p}%", { p });
    // Notebook; carregando, o raio (como nos outros aparelhos).
    bat.classList.toggle("charging", !!s.battery.charging);
    setText(bat.querySelector(".gauge-ico"), s.battery.charging ? "\uE945" : "\uE7F8");
  } else {
    bat.hidden = true;
  }

  if (s.procs) renderProcs(s.procs);
  // Bolinha no sino quando ha notificacoes na central.
  if (s.dnd != null && s.dnd !== dndOn) {
    // "Nao perturbe" ligado: o sino vira lua.
    dndOn = s.dnd;
    $("btn-notif").classList.toggle("dnd", dndOn);
    $("btn-notif").querySelector(".fi").innerHTML = dndOn ? "&#xE708;" : "&#xEA8F;";
  }
  if (s.notif_count != null) {
    $("btn-notif").classList.toggle("has-notif", s.notif_count > 0);
    $("btn-notif").title =
      (s.notif_count > 0 ? tr("Notificações ({n})", { n: s.notif_count }) : tr("Notificações")) + (dndOn ? " · " + tr("Não perturbe ligado") : "");
  }
  totalMem = s.total_mem;
  focusUsage = s.focus_usage || {};
  renderFocus();
}

$("procs").addEventListener("click", () => openRadioPanel("ram", $("procs")));
$("btn-desktop").addEventListener("click", () => invoke("shell_action", { action: "desktop" }));
$("desk-edge").addEventListener("click", () => invoke("shell_action", { action: "desktop" }));

// ---------------------------------------------------------------------------
// Audio, midia, brilho e radios
// ---------------------------------------------------------------------------

// Glifos da Segoe Fluent Icons (fonte de icones do Windows 11) que mudam com o estado.
const GLYPH = {
  mic: "\uE720",
  "mic-off": "\uF781",
  volume: "\uE767",
  mute: "\uE74F",
  play: "\uF5B0",
  pause: "\uF8AE",
};

function setIcon(btn, id) {
  setText(btn.querySelector(".fi"), GLYPH[id]);
}

let extras = null;

function renderAudio(a) {
  const mic = $("btn-mic");
  const micMuted = a.mic_muted === true;
  mic.classList.toggle("off", micMuted);
  setIcon(mic, micMuted ? "mic-off" : "mic");
  mic.title = tr(a.mic_muted == null ? "Sem microfone" : micMuted ? "Microfone mudo (clique para ativar)" : "Microfone ativo (clique para silenciar)");

  const out = $("btn-out");
  const outMuted = a.out_muted === true;
  out.classList.toggle("off", outMuted);
  setIcon(out, outMuted ? "mute" : "volume");
  out.title = outMuted ? tr("Som mudo") : tr("Volume {v}% (roda do mouse ajusta, clique silencia)", { v: a.volume ?? "–" });
}

function renderMedia(m) {
  const box = $("media");
  const wrap = box.querySelector(".media-title");
  const text = $("media-text");
  box.classList.toggle("idle", !m);
  const label = m ? (m.artist ? `${m.title} — ${m.artist}` : m.title) : tr("Nada tocando");
  if (text.textContent !== label) {
    text.textContent = label;
    box.title = m ? `${label}\n${tr("Clique para abrir")}` : label;
    // Rola o titulo so quando nao cabe.
    wrap.classList.remove("scroll");
    requestAnimationFrame(() => {
      if (text.scrollWidth > wrap.clientWidth) {
        wrap.style.setProperty("--marquee-time", `${Math.max(8, label.length * 0.28)}s`);
        wrap.classList.add("scroll");
      }
    });
  }
  setIcon($("media-toggle"), m && m.playing ? "pause" : "play");
  renderMediaArt(m?.art || null);
}

// Capa no fundo do widget de midia. Troca suave: some, troca a imagem e aparece.
let mediaArt = null;
function renderMediaArt(art) {
  if (art === mediaArt) return;
  mediaArt = art;
  const box = $("media");
  const el = $("media-art");
  if (!art) {
    box.classList.remove("has-art");
    return;
  }
  const show = () => {
    if (mediaArt !== art) return;
    el.style.backgroundImage = `url("${art}")`;
    box.classList.add("has-art");
  };
  if (box.classList.contains("has-art")) {
    box.classList.remove("has-art");
    setTimeout(show, 450);
  } else {
    show();
  }
}

let dragging = false;

function renderBrightness(v) {
  const box = $("bright");
  box.classList.toggle("disabled", v == null);
  box.title = v == null ? tr("Este monitor não permite ajustar o brilho (DDC/CI desligado?)") : "";
  if (dragging) return;
  $("bright-value").textContent = v == null ? "–" : `${v}%`;
  $("bright-fill").style.width = `${v ?? 0}%`;
}

function renderRadios(r) {
  for (const [cap, on, name] of [
    ["cap-wifi", r.wifi, "Wi-Fi"],
    ["cap-bt", r.bluetooth, "Bluetooth"],
  ]) {
    const el = $(cap);
    el.classList.toggle("on", on === true);
    el.classList.toggle("off", on === false);
  }
}

// Mudancas feitas aqui (clique/roda) valem na tela ate o backend confirmar. O backend le o
// audio a cada 1 s, entao uma leitura feita antes do clique pode chegar depois dele e
// desfazer o estado por um instante (o outro botao "piscava" com o estado antigo).
const AUDIO_HOLD_MS = 1500;
const audioLocal = {}; // campo -> { value, until }

function setAudioLocal(changes) {
  const until = performance.now() + AUDIO_HOLD_MS;
  for (const [k, v] of Object.entries(changes)) audioLocal[k] = { value: v, until };
  extras = extras || { audio: {} };
  extras.audio = { ...extras.audio, ...changes };
  renderAudio(extras.audio);
}

function mergeAudio(a) {
  const now = performance.now();
  const out = { ...a };
  for (const [k, o] of Object.entries(audioLocal)) {
    if (now > o.until || a[k] === o.value) delete audioLocal[k]; // confirmado ou expirou
    else out[k] = o.value;
  }
  return out;
}

// Bateria dos aparelhos conectados. Glifos da Segoe Fluent Icons por tipo.
const DEVICE_GLYPH = {
  mouse: "\uE962",
  keyboard: "\uE765",
  headset: "\uE7F6",
  phone: "\uE8EA",
  gamepad: "\uE7FC",
  other: "\uE772",
};
const LEVEL_PERCENT = { full: 100, good: 60, low: 20, critical: 5 };
const LEVEL_TEXT = { full: "cheia", good: "boa", low: "baixa", critical: "crítica" };
let lastDevicesKey = "";

function renderDevices(list) {
  list = list || [];
  const key = JSON.stringify(list);
  if (key === lastDevicesKey) return;
  lastDevicesKey = key;

  const box = $("devices");
  box.hidden = list.length === 0;
  box.innerHTML = "";
  const c = 2 * Math.PI * 15.5;
  for (const d of list) {
    const pct = d.percent ?? LEVEL_PERCENT[d.level] ?? 0;
    const el = document.createElement("div");
    el.className = "dev";
    el.classList.toggle("charging", d.charging);
    el.classList.toggle("stale", d.stale);
    el.innerHTML =
      '<svg class="ring" viewBox="0 0 36 36"><circle class="ring-bg" cx="18" cy="18" r="15.5" /><circle class="ring-fg" cx="18" cy="18" r="15.5" /></svg>' +
      '<i class="fi gauge-ico" aria-hidden="true"></i><span class="gauge-val"></span>';
    el.querySelector(".gauge-ico").textContent = d.charging ? "\uE945" : DEVICE_GLYPH[d.kind] || DEVICE_GLYPH.other;
    el.querySelector(".gauge-val").textContent = d.percent != null ? d.percent : "–";
    const fg = el.querySelector(".ring-fg");
    fg.style.strokeDasharray = `${(pct / 100) * c} ${c}`;
    if (!d.charging) {
      fg.style.stroke = pct <= 15 ? "var(--bad)" : pct <= 30 ? "var(--warn)" : "";
    }
    const amount = d.percent != null ? `${d.percent}%` : tr("bateria {level}", { level: LEVEL_TEXT[d.level] ? tr(LEVEL_TEXT[d.level]) : "?" });
    el.title =
      `${d.name}: ${amount}` +
      (d.charging ? tr(" (carregando)") : "") +
      (d.stale ? tr(" · em repouso, última leitura conhecida") : "");
    box.appendChild(el);
  }
}

// Painel proprio (janela "radio"), centralizado em cima do item: Wi-Fi, Bluetooth e os
// cards dos widgets (ui/cards.js: som, midia, brilho, sistema, bateria, relogio).
let cardAnchor = null; // widget com o card aberto (fica marcado enquanto o card esta aberto)
function openRadioPanel(kind, el) {
  const r = el.getBoundingClientRect();
  if (kind === "wifi" || kind === "bluetooth") {
    // Gira a setinha na hora; o backend confirma ("radio-panel") e avisa quando fecha.
    const cap = $(kind === "wifi" ? "cap-wifi" : "cap-bt");
    const opening = !cap.classList.contains("panel-open");
    $("cap-wifi").classList.remove("panel-open");
    $("cap-bt").classList.remove("panel-open");
    cap.classList.toggle("panel-open", opening);
  } else {
    cardAnchor?.classList.remove("card-open");
    cardAnchor = el;
  }
  invoke("radio_panel", { kind, x: r.left + r.width / 2 });
}
listen("radio-panel", (e) => {
  $("cap-wifi").classList.toggle("panel-open", e.payload === "wifi");
  $("cap-bt").classList.toggle("panel-open", e.payload === "bluetooth");
  const card = e.payload && e.payload !== "wifi" && e.payload !== "bluetooth";
  cardAnchor?.classList.toggle("card-open", !!card);
  if (!card) cardAnchor = null;
});

/** Abre o card `kind` com o botao direito em `el` (sem o menu da barra). */
function cardOnRightClick(el, kind, anchor = el) {
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    openRadioPanel(kind, anchor);
  });
}
$("devices").addEventListener("click", () => openRadioPanel("bluetooth", $("devices")));

var dndOn = null;

// Win+Alt+V/M/N/C/Q: abre o card em cima do widget (ou no meio da barra, se ele estiver
// escondido). De novo fecha, como o clique.
const HOTKEY_ANCHOR = { volume: "btn-out", media: "media", notif: "btn-notif", clock: "clock", quick: "btn-quick" };
listen("hotkey-card", (e) => {
  const el = $(HOTKEY_ANCHOR[e.payload]);
  const visible = el && el.getClientRects().length > 0 && el.getBoundingClientRect().width > 0;
  openRadioPanel(e.payload, visible ? el : $("bar"));
});

function renderExtras(x) {
  x = { ...x, audio: mergeAudio(x.audio) };
  extras = x;
  renderDevices(x.devices);
  renderAudio(x.audio);
  renderMedia(x.media);
  renderBrightness(x.brightness);
  renderRadios(x.radios);
}

// Audio
// Mostra o novo estado na hora (sem esperar o Windows) e corrige com a resposta.
async function toggleAudio(target, field) {
  if (extras?.audio?.[field] != null) setAudioLocal({ [field]: !extras.audio[field] });
  const v = await invoke("audio_toggle", { target }).catch(() => null);
  if (v != null) setAudioLocal({ [field]: v });
}
$("btn-mic").addEventListener("click", () => toggleAudio("mic", "mic_muted"));
$("btn-out").addEventListener("click", () => toggleAudio("out", "out_muted"));
// Botao direito no som / no microfone: card com o slider vertical do volume / do nivel
// do microfone (o clique normal continua silenciando).
cardOnRightClick($("btn-out"), "volume");
cardOnRightClick($("btn-mic"), "mic");
$("btn-out").addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    if (!extras || extras.audio.volume == null) return;
    const v = Math.max(0, Math.min(100, extras.audio.volume + (e.deltaY < 0 ? 2 : -2)));
    setAudioLocal({ volume: v, out_muted: false });
    invoke("set_volume", { value: v });
  },
  { passive: false },
);

// Midia
// Clique no widget (fora dos botoes): abre o app que esta tocando (Spotify, a janela do
// navegador com o YouTube...).
// Clique no widget (fora dos botoes): card com a capa, os controles e "Abrir app".
$("media").addEventListener("click", (e) => {
  if (e.target.closest("button")) return;
  openRadioPanel("media", $("media"));
});
$("media-prev").addEventListener("click", () => invoke("media_control", { action: "prev" }));
$("media-next").addEventListener("click", () => invoke("media_control", { action: "next" }));
$("media-toggle").addEventListener("click", () => {
  if (extras?.media) renderMedia({ ...extras.media, playing: !extras.media.playing });
  invoke("media_control", { action: "toggle" });
});

// Brilho: arrastar no trilho (o valor e enviado com intervalo, DDC/CI e lento)
const track = $("bright-track");
let pendingBright = null;
let sendingBright = false;

async function flushBrightness() {
  if (sendingBright || pendingBright == null) return;
  sendingBright = true;
  const v = pendingBright;
  pendingBright = null;
  await invoke("set_brightness", { value: v }).catch(() => {});
  sendingBright = false;
  if (pendingBright != null) flushBrightness();
}

function brightFromEvent(e) {
  const r = track.getBoundingClientRect();
  const v = Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * 100);
  $("bright-value").textContent = `${v}%`;
  $("bright-fill").style.width = `${v}%`;
  if (extras) extras.brightness = v;
  pendingBright = v;
  flushBrightness();
}

track.addEventListener("pointerdown", (e) => {
  if (extras?.brightness == null) return;
  dragging = true;
  track.setPointerCapture(e.pointerId);
  brightFromEvent(e);
});
track.addEventListener("pointermove", (e) => dragging && brightFromEvent(e));
track.addEventListener("pointerup", () => (dragging = false));
track.addEventListener("pointercancel", () => (dragging = false));
$("bright").addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    if (extras?.brightness == null) return;
    const v = Math.max(0, Math.min(100, extras.brightness + (e.deltaY < 0 ? 5 : -5)));
    extras.brightness = v;
    $("bright-value").textContent = `${v}%`;
    $("bright-fill").style.width = `${v}%`;
    pendingBright = v;
    flushBrightness();
  },
  { passive: false },
);
$("bright").addEventListener("contextmenu", (e) => {
  e.preventDefault();
  e.stopPropagation();
  invoke("shell_action", { action: "display" });
});

// Radios e atalhos
async function toggleRadio(kind) {
  const v = await invoke("radio_toggle", { kind }).catch(() => null);
  if (v != null && extras) {
    extras.radios = { ...extras.radios, [kind === "wifi" ? "wifi" : "bluetooth"]: v };
    renderRadios(extras.radios);
  }
}
$("btn-wifi").addEventListener("click", () => toggleRadio("wifi"));
$("btn-bt").addEventListener("click", () => toggleRadio("bluetooth"));
$("btn-wifi-menu").addEventListener("click", () => openRadioPanel("wifi", $("cap-wifi")));
$("btn-bt-menu").addEventListener("click", () => openRadioPanel("bluetooth", $("cap-bt")));

const shellButtons = {
  "btn-hotspot": "hotspot",
};
// Configuracoes rapidas e notificacoes: cards proprios (com atalho para os do Windows).
$("btn-quick").addEventListener("click", () => openRadioPanel("quick", $("btn-quick")));
$("btn-notif").addEventListener("click", () => openRadioPanel("notif", $("btn-notif")));
for (const [id, action] of Object.entries(shellButtons)) {
  $(id).addEventListener("click", () => invoke("shell_action", { action }));
}
// Icones ocultos: a setinha vira para baixo enquanto o painel do Windows esta aberto (gira
// na hora do clique; o backend confirma e avisa quando ele fecha sozinho).
// O painel abre centralizado em cima do botao, onde quer que ele esteja na barra.
$("btn-eject").addEventListener("click", () => {
  const btn = $("btn-eject");
  btn.classList.toggle("open");
  const r = btn.getBoundingClientRect();
  invoke("toggle_tray", { x: r.left + r.width / 2 });
});
listen("tray-flyout", (e) => $("btn-eject").classList.toggle("open", !!e.payload));
// Cards: CPU/RAM/memoria -> Sistema, bateria, relogio -> calendario e clima.
$("g-cpu").addEventListener("click", () => openRadioPanel("cpu", $("g-cpu")));
$("g-mem").addEventListener("click", () => openRadioPanel("ram", $("g-mem")));
$("g-bat").addEventListener("click", () => openRadioPanel("battery", $("g-bat")));
$("clock").addEventListener("click", () => openRadioPanel("clock", $("clock")));

// ---------------------------------------------------------------------------
// Relogio
// ---------------------------------------------------------------------------

var clockOpts = { seconds: false, date: true, weather: true };

/** So escreve quando muda (com segundos o relogio roda a cada segundo). */
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function renderClock() {
  const now = new Date();
  setText($("clock-wday"), now.toLocaleDateString(LOCALE, { weekday: "long" }).toUpperCase());
  const month = now.toLocaleDateString(LOCALE, { month: "short" }).replace(".", "");
  setText($("clock-day"), `${now.getDate()} ${month.charAt(0).toUpperCase()}${month.slice(1)}`);
  setText(
    $("clock-time"),
    now.toLocaleTimeString(LOCALE, {
      hour: "2-digit",
      minute: "2-digit",
      ...(clockOpts.seconds ? { second: "2-digit" } : {}),
      hour12: !cfg.clock_24h,
    }),
  );
  $("clock").title = now.toLocaleDateString(LOCALE, { dateStyle: "full" });
}

// ---------------------------------------------------------------------------
// Clima (Open-Meteo, sem chave). Coordenadas: config.json ou localizacao do Windows.
// ---------------------------------------------------------------------------

const W = {
  sun: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4.5" class="fill"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8"/></svg>',
  moon: '<svg viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" class="fill"/></svg>',
  partly: '<svg viewBox="0 0 24 24"><circle cx="8.5" cy="8.5" r="3.5"/><path d="M7 20h10a4 4 0 0 0 0-8 5 5 0 0 0-9.6 1.5A3.3 3.3 0 0 0 7 20z" class="fill" style="stroke:none"/></svg>',
  cloud: '<svg viewBox="0 0 24 24"><path d="M6.5 19h11a4.5 4.5 0 0 0 0-9 6 6 0 0 0-11.5 2A3.5 3.5 0 0 0 6.5 19z" class="fill" style="stroke:none"/></svg>',
  fog: '<svg viewBox="0 0 24 24"><path d="M4 9h16M3 13h18M5 17h14"/></svg>',
  rain: '<svg viewBox="0 0 24 24"><path d="M6.5 15h11a4 4 0 0 0 0-8 5.5 5.5 0 0 0-10.6 1.8A3.2 3.2 0 0 0 6.5 15z" class="fill" style="stroke:none"/><path d="M8 18l-1 3M12 18l-1 3M16 18l-1 3"/></svg>',
  snow: '<svg viewBox="0 0 24 24"><path d="M6.5 14h11a4 4 0 0 0 0-8 5.5 5.5 0 0 0-10.6 1.8A3.2 3.2 0 0 0 6.5 14z" class="fill" style="stroke:none"/><path d="M8 18h.01M12 20h.01M16 18h.01" style="stroke-width:2.6"/></svg>',
  storm: '<svg viewBox="0 0 24 24"><path d="M6.5 14h11a4 4 0 0 0 0-8 5.5 5.5 0 0 0-10.6 1.8A3.2 3.2 0 0 0 6.5 14z" class="fill" style="stroke:none"/><path d="M12.5 15l-2 3.5h3l-2 3.5"/></svg>',
};

function weatherIcon(code, isDay) {
  if (code === 0) return isDay ? W.sun : W.moon;
  if (code <= 2) return W.partly;
  if (code === 3) return W.cloud;
  if (code <= 48) return W.fog;
  if (code <= 67 || (code >= 80 && code <= 82)) return W.rain;
  if (code <= 77 || code === 85 || code === 86) return W.snow;
  return W.storm;
}

let geo = null;

async function updateWeather() {
  try {
    if (!geo) geo = await invoke("get_location");
    if (!geo) return;
    const [lat, lon] = geo;
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(2)}&longitude=${lon.toFixed(2)}&current=temperature_2m,weather_code,is_day`;
    const r = await fetch(url);
    if (!r.ok) return;
    const c = (await r.json()).current;
    $("weather-ico").innerHTML = weatherIcon(c.weather_code, c.is_day === 1);
    $("weather-temp").textContent = `${Math.round(c.temperature_2m)}°`;
    $("weather").hidden = false;
  } catch {
    // sem rede: tenta de novo no proximo ciclo
  }
}

// ---------------------------------------------------------------------------
// Inicio
// ---------------------------------------------------------------------------

/** O backend registra o estado logo depois de criar as janelas: nas primeiras chamadas ele
 *  pode ainda nao estar pronto ("state not managed"). Tenta de novo por alguns segundos. */
async function invokeReady(cmd, args) {
  for (let i = 0; ; i++) {
    try {
      return await invoke(cmd, args);
    } catch (err) {
      if (i >= 100 || !String(err).includes("state not managed")) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

// ---------------------------------------------------------------------------
// Atualizacao: aviso na barra; o clique abre as configuracoes na parte "Atualizacoes"
// ---------------------------------------------------------------------------

const updatePill = $("update-pill");

function showUpdate(info) {
  if (!info) return;
  updatePill.hidden = false;
  $("update-text").textContent = tr("Atualizar para {v}", { v: info.version });
  updatePill.title = tr("Versão {v} disponível (você tem a {cur})", { v: info.version, cur: info.current });
}

updatePill.addEventListener("click", () => invoke("open_settings", { section: "atualizacoes" }));

async function start() {
  // Primeiro escuta, depois pede o estado atual (evita perder o primeiro evento).
  await listen("tiles", (e) => renderTiles(e.payload));
  await listen("stats", (e) => renderStats(e.payload));
  // So os eventos desta barra (cada monitor tem a sua).
  await window.__TAURI__.webviewWindow.getCurrentWebviewWindow().listen("monitor-focus", (e) => {
    monitorFocusKey = e.payload;
    renderFocus();
  });
  monitorFocusKey = await invoke("get_monitor_focus").catch(() => null);
  await listen("extras", (e) => renderExtras(e.payload));
  // Mudancas feitas na janela de configuracoes.
  await listen("widgets-changed", applyHiddenWidgets);
  await listen("appearance-changed", applyAppearance);
  applyAppearance();
  // Item arrastado na barra de outro monitor: mesma ordem e zonas aqui.
  await listen("layout-changed", (e) => {
    const p = e.payload;
    if (!p || p.from === MY_LABEL || !p.layout) return;
    const v = p.layout;
    if (!Array.isArray(v.left) || !Array.isArray(v.tiles) || !Array.isArray(v.right)) return;
    layout = { left: splitIds(v.left), tiles: splitIds(v.tiles), right: splitIds(v.right) };
    if (drag) return; // arrastando aqui ao mesmo tempo: vale o que soltar por ultimo
    arrange(tiles.map((t) => els.get(t.key)).filter(Boolean));
    queueFit();
  });
  await listen("reset-layout", () => {
    localStorage.removeItem(LAYOUT_KEY);
    layout = null;
    arrange(tiles.map((t) => els.get(t.key)).filter(Boolean));
  });
  await listen("weather-config", () => {
    geo = null;
    $("weather").hidden = true;
    updateWeather();
  });
  await listen("settings-changed", (e) => applySettings(e.payload));
  await listen("update-available", (e) => showUpdate(e.payload));
  // Tela cheia ou "ocultar automaticamente": a barra sai da tela (true) ou volta (false).
  await listen("bar-hidden", (e) => {
    if (e.payload) {
      bar.classList.add("slid-out");
    } else {
      // Garante um quadro com a barra fora da tela antes de entrar (a janela acabou de reaparecer).
      requestAnimationFrame(() => requestAnimationFrame(() => bar.classList.remove("slid-out")));
    }
  });

  const initial = await invokeReady("get_settings");
  syncLang(initial);
  applySettings(initial);
  // Com segundos: a cada segundo; sem: a cada 5 s (basta para a virada do minuto).
  (function tickClock() {
    renderClock();
    setTimeout(tickClock, clockOpts.seconds ? 1000 - (Date.now() % 1000) : 5000);
  })();
  new ResizeObserver(reportHeight).observe(bar);

  renderTiles(await invokeReady("get_tiles"));
  const x = await invokeReady("get_extras");
  if (x) renderExtras(x);
  else renderMedia(null);

  showUpdate((await invokeReady("get_update")).update);
  reportHeight();
  await invoke("dock_ready");

  updateWeather();
  setInterval(updateWeather, 15 * 60 * 1000);
}

start();

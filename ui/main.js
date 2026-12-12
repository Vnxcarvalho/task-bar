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

// Clique direito na barra (fora dos apps): opcoes gerais. Shift+clique direito num widget
// abre as configuracoes dele direto!
bar.addEventListener("contextmenu", (e) => {
  if (e.target.closest(".tile")) return;
  if (e.shiftKey) {
    const pill = e.target.closest(".pill[id]");
    if (pill && pill.id) {
      e.preventDefault();
      invoke("open_settings", { section: `widget:${pill.id}` });
      return;
    }
  }
  invoke("dock_menu");
});

// Duplo clique no fundo vazio da barra (acao configuravel).
bar.addEventListener("dblclick", (e) => {
  if (e.target !== bar) return;
  const act = cfg.bar_dblclick_action || "none";
  if (act === "none") return;
  if (act === "settings") invoke("open_settings", { section: "geral" });
  else invoke("shell_action", { action: act });
});

// Roda do mouse no fundo vazio da barra (volume ou alternar apps).
bar.addEventListener(
  "wheel",
  (e) => {
    if (e.target !== bar) return;
    const act = cfg.bar_scroll_action || "none";
    if (act === "none") return;
    e.preventDefault();
    if (act === "volume" && extras && extras.audio.volume != null) {
      const step = wCfg("audio").scrollStep || 2;
      const v = Math.max(0, Math.min(100, extras.audio.volume + (e.deltaY < 0 ? step : -step)));
      setAudioLocal({ volume: v, out_muted: false });
      invoke("set_volume", { value: v });
    } else if (act === "cycle_apps") {
      invoke("cycle_apps", { dir: e.deltaY > 0 ? 1 : -1 });
    }
  },
  { passive: false },
);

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

// Migracao (uma vez): instalacoes que ficaram com uma logo classica do Windows (ex.: o antigo
// preset Transparente usava a do XP) passam a usar a do Dockia, o novo padrao. Quem quiser a
// do Windows de volta escolhe de novo em Aparencia > Logo; a logo enviada ("custom") fica.
(function initDockiaLogo() {
  if (localStorage.getItem("v0313DockiaLogo")) return;
  localStorage.setItem("v0313DockiaLogo", "1");
  try {
    const a = JSON.parse(localStorage.getItem("appearance")) || {};
    if (typeof a.logo === "string" && a.logo.startsWith("windows-")) {
      delete a.logo;
      localStorage.setItem("appearance", JSON.stringify(a));
    }
  } catch {}
})();

// Ate a 0.3.4 Wi-Fi, Bluetooth e hotspot eram um widget so ("toggles").
const SPLIT_WIDGETS = { toggles: ["wifi", "bluetooth", "hotspot"] };
const splitIds = (ids) => ids.flatMap((id) => SPLIT_WIDGETS[id] || [id]);

let layout = loadLayout();

// Widgets que o usuario escondeu (aba "Widgets" das configuracoes).
const HIDDEN_KEY = "hiddenWidgets";

// Migracao: esconde "notes" e "power" por padrao na primeira vez, e unifica o antigo "net" em "wifi".
(function initDefaultHidden() {
  let hidden = [];
  try {
    hidden = splitIds(JSON.parse(localStorage.getItem(HIDDEN_KEY)) || []);
  } catch {}
  let changed = false;
  if (!localStorage.getItem("v04WidgetsInit")) {
    localStorage.setItem("v04WidgetsInit", "1");
    // Primeira execucao (padrao de fabrica): so o essencial. Armazenamento, temporizador,
    // notificacoes/Nao perturbe, ferramentas e hotspot ficam escondidos ate o usuario ligar.
    for (const id of ["notes", "power", "disk", "timer", "notif", "tools", "hotspot"]) {
      if (!hidden.includes(id)) {
        hidden.push(id);
        changed = true;
      }
    }
  }
  if (!localStorage.getItem("v05NetUnified")) {
    localStorage.setItem("v05NetUnified", "1");
    const hadNetVisible = !hidden.includes("net");
    if (hidden.includes("net")) {
      hidden = hidden.filter((id) => id !== "net");
      changed = true;
    }
    if (hadNetVisible && hidden.includes("wifi")) {
      hidden = hidden.filter((id) => id !== "wifi");
      changed = true;
    }
    // Transfere cores/unidade/estilo do antigo widget "net" para o unificado "wifi".
    try {
      const a = JSON.parse(localStorage.getItem("appearance")) || {};
      if (a.widgets?.net) {
        const wn = a.widgets.net;
        const ww = { ...(a.widgets.wifi || {}) };
        if (ww.showSpeed === undefined) ww.showSpeed = true;
        if (wn.unit && !ww.unit) ww.unit = wn.unit;
        if (wn.dlColor && !ww.dlColor) ww.dlColor = wn.dlColor;
        if (wn.ulColor && !ww.ulColor) ww.ulColor = wn.ulColor;
        if (wn.style === "compact" && !ww.speedStyle) ww.speedStyle = "compact";
        a.widgets.wifi = ww;
        delete a.widgets.net;
        localStorage.setItem("appearance", JSON.stringify(a));
      }
    } catch {}
  }
  if (changed) localStorage.setItem(HIDDEN_KEY, JSON.stringify(hidden));
})();

function reportActiveWidgets(hidden) {
  // So a barra principal avisa o backend (evita duplicar com 2 monitores).
  // Cada bit libera a sondagem apenas do que esta visivel: o que voce nao usa custa 0% CPU!
  if (MY_LABEL !== "dock") return;
  let mask = 0;
  const on = (id) => !hidden.includes(id);
  if (on("wifi")) mask |= 1 << 0;
  if (on("disk")) mask |= 1 << 1;
  if (on("notif")) mask |= 1 << 2;
  if (on("focus") || on("procs")) mask |= 1 << 4;
  if (on("media")) mask |= 1 << 5;
  if (on("audio")) mask |= 1 << 6;
  if (on("bright")) mask |= 1 << 7;
  if (on("wifi") || on("bluetooth")) mask |= 1 << 8;
  if (on("devices")) mask |= 1 << 9;
  if (on("g-cpu") || on("g-mem")) mask |= 1 << 10;
  if (on("g-bat")) mask |= 1 << 11;
  if (on("clip")) mask |= 1 << 12;
  invoke("set_active_widgets", { mask }).catch(() => {});
}

function applyHiddenWidgets(sync = true) {
  let hidden = [];
  try {
    hidden = splitIds(JSON.parse(localStorage.getItem(HIDDEN_KEY)) || []);
  } catch {}
  for (const [id, el] of widgets) el.classList.toggle("user-hidden", hidden.includes(id));
  $("btn-desktop").classList.toggle("user-hidden", hidden.includes("btn-desktop"));
  $("desk-edge").classList.toggle("user-hidden", hidden.includes("desk-edge"));
  if (sync !== false) {
    reportActiveWidgets(hidden);
    if (!hidden.includes("clock")) {
      startClockLoop();
      if (lastWeatherC == null) updateWeather();
    } else {
      stopClockLoop();
    }
  }
  queueFit();
}

// ---------------------------------------------------------------------------
// Modo de edicao dos widgets ("Widgets..." no clique direito da barra ou de um app): cada
// widget ganha um "-" vermelho que o tira da barra na hora. Sai com "Concluir", com um
// clique no fundo vazio da barra ou ao fechar as configuracoes.
// ---------------------------------------------------------------------------

const REMOVABLE_WIDGETS = new Set([
  "focus", "procs", "g-cpu", "g-mem", "disk", "devices", "g-bat", "audio", "media", "bright",
  "btn-quick", "wifi", "bluetooth", "hotspot", "tray", "notif", "clock", "timer", "notes",
  "tools", "clip", "power", "btn-desktop",
]);
let widgetEdit = false;
const editDone = document.createElement("button");
editDone.className = "pill edit-done";
editDone.hidden = true;
editDone.innerHTML = '<i class="fi" aria-hidden="true">&#xE73E;</i><span></span>';
bar.appendChild(editDone);

function removeWidgetFromBar(id) {
  let hidden = [];
  try {
    hidden = splitIds(JSON.parse(localStorage.getItem(HIDDEN_KEY)) || []);
  } catch {}
  if (!hidden.includes(id)) hidden.push(id);
  localStorage.setItem(HIDDEN_KEY, JSON.stringify(hidden));
  // As outras barras e as configuracoes recebem o evento "storage" do localStorage.
  applyHiddenWidgets();
}

function setWidgetEdit(on) {
  widgetEdit = !!on;
  bar.classList.toggle("widget-edit", widgetEdit);
  editDone.hidden = !widgetEdit;
  editDone.querySelector("span").textContent = tr("Concluir");
  editDone.title = tr("Sair da edição dos widgets");
  for (const [id, el] of widgets) {
    el.querySelector(":scope > .w-del")?.remove();
    if (!widgetEdit || !REMOVABLE_WIDGETS.has(id)) continue;
    const b = document.createElement("button");
    b.className = "w-del";
    b.title = tr("Remover da barra");
    b.setAttribute("aria-label", tr("Remover da barra"));
    b.textContent = "\u2212";
    b.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      removeWidgetFromBar(id);
    });
    el.appendChild(b);
  }
  queueFit();
}

editDone.addEventListener("click", (e) => {
  e.stopPropagation();
  invoke("widget_edit", { on: false }).catch(() => setWidgetEdit(false));
});
// Em edicao, clicar num widget nao abre o card dele; clicar no fundo vazio encerra.
bar.addEventListener(
  "click",
  (e) => {
    if (!widgetEdit || e.target.closest(".w-del, .edit-done")) return;
    e.stopPropagation();
    e.preventDefault();
    if (e.target === bar) invoke("widget_edit", { on: false }).catch(() => setWidgetEdit(false));
  },
  true,
);
listen("widget-edit", (e) => setWidgetEdit(e.payload));

// Quando a barra nao cabe na tela, esconde widgets nesta ordem (o app em foco por ultimo) ate
// caber. Antes eram larguras fixas de tela (@media), que escondiam o brilho em 1536 px
// (1920 com escala de 125%) mesmo com espaco sobrando.
const AUTO_HIDE_ORDER = ["procs", "media", "devices", "bright", "disk", "focus"];
let fitQueued = false;

function fitWidgets() {
  fitQueued = false;
  const els = AUTO_HIDE_ORDER.map((id) => $(id)).filter(Boolean);
  for (const el of els) el.classList.remove("auto-hidden");
  const zoom = (cfg.size || 100) / 100;
  const maxW = cfg.full_width
    ? bar.clientWidth + 1
    : Math.max(320, Math.floor(((window.screen.availWidth || window.screen.width || 1920) - 16) / zoom));
  for (const el of els) {
    if (bar.scrollWidth <= maxW) break;
    el.classList.add("auto-hidden");
  }
  reportBounds();
}

function queueFit() {
  if (fitQueued) return;
  fitQueued = true;
  requestAnimationFrame(fitWidgets);
}

new ResizeObserver(queueFit).observe(bar);
// Observa apenas mudancas de filhos nas zonas (apps/widgets entrando/saindo), sem disparar
// em toda mudanca de texto do relogio ou dos medidores (economiza layout/CPU).
const fitObs = new MutationObserver(queueFit);
for (const z of Object.values(zones)) fitObs.observe(z, { childList: true });
applyHiddenWidgets(false);

let drag = null;
let suppressClick = false;
let myMonitor = 0;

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
  bar_align: "center",
  names_on_hover: true,
  window_previews: true,
  start_button: true,
  app_cards: true,
  app_badges: true,
  icon_size: "large",
  indicator: "dot",
  hover_effect: "lift",
  magnification: false,
  lock_dock: false,
  clock_24h: true,
  position: "bottom",
  all_displays: false,
  monitor_apps_only: false,
  middle_click_action: "new_window",
  bar_dblclick_action: "none",
  bar_scroll_action: "none",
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
  const prevFilter = cfg.monitor_apps_only || cfg.all_displays;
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
  b.toggle("align-left", cfg.bar_align === "left");
  b.toggle("align-right", cfg.bar_align === "right");
  b.toggle("hover-bounce", cfg.hover_effect === "bounce");
  b.toggle("hover-none", cfg.hover_effect === "none");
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
  if ((cfg.monitor_apps_only || cfg.all_displays) !== prevFilter || cfg.monitor_apps_only) {
    invoke("get_dock_monitor").then((m) => {
      if (m) myMonitor = m;
      renderTiles(allTiles);
    }).catch(() => {});
  }
  renderClock();
  syncFrostRect();
  queueFit();
  requestAnimationFrame(() => reportBounds(true));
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

let barGlass = false; // modo "Vidro" (cristalino translucido, sem embaçar, 0% blur)
let barFrosted = false; // modo "Vidro fosco" (Acrylic real ou desfoque do papel de parede)
let barBlurLive = false; // blur real do DWM ativo (Efeitos de transparencia do Windows ligados)
let curAppearance = {};

// Cache leve do papel de parede pre-borrado (usado SOMENTE em "Vidro fosco" quando
// "Efeitos de transparencia" do Windows esta desligado; liberado ao sair desse modo).
let frostRaw = null; // { url, style, tile, mtime }
let frostRect = null; // { rx, ry, mw, mh } em px CSS relativos ao monitor
let frostDataUrl = null;
let frostBuiltKey = "";
let frostGen = 0;

function clearFrostWallpaper() {
  frostGen++;
  frostRaw = null;
  frostDataUrl = null;
  frostBuiltKey = "";
  const root = document.documentElement.style;
  for (const k of ["--frost-wp", "--frost-w", "--frost-h", "--frost-x", "--frost-y", "--frost-tint", "--frost-alpha"]) {
    root.removeProperty(k);
  }
  document.body.classList.remove("wp-frost");
}

function syncFrostRect(rect) {
  if (rect && rect.mw > 0 && rect.mh > 0) frostRect = rect;
  if (!barFrosted || barBlurLive || !frostDataUrl || !frostRect) return;
  const zoom = (cfg.size || 100) / 100 || 1;
  const root = document.documentElement.style;
  root.setProperty("--frost-w", `${(frostRect.mw / zoom).toFixed(2)}px`);
  root.setProperty("--frost-h", `${(frostRect.mh / zoom).toFixed(2)}px`);
  root.setProperty("--frost-x", `${(-frostRect.rx / zoom).toFixed(2)}px`);
  root.setProperty("--frost-y", `${(-frostRect.ry / zoom).toFixed(2)}px`);
}

function loadImg(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

async function buildBlurredWallpaper(raw, mw, mh, blurPx) {
  const img = await loadImg(raw.url);
  const iw = img.naturalWidth || mw;
  const ih = img.naturalHeight || mh;
  const scale = Math.min(0.35, 720 / Math.max(mw, 1));
  const cw = Math.max(160, Math.round(mw * scale));
  const ch = Math.max(90, Math.round(mh * scale));

  const src = document.createElement("canvas");
  src.width = cw;
  src.height = ch;
  const sctx = src.getContext("2d");
  sctx.fillStyle = "#101216";
  sctx.fillRect(0, 0, cw, ch);
  if (raw.style === 2) {
    sctx.drawImage(img, 0, 0, cw, ch);
  } else if (raw.style === 6) {
    const k = Math.min(cw / iw, ch / ih);
    const dw = iw * k;
    const dh = ih * k;
    sctx.drawImage(img, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
  } else if (raw.style === 0 && !raw.tile) {
    const dw = iw * scale;
    const dh = ih * scale;
    sctx.drawImage(img, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
  } else {
    // Fill (10) / Span (22) / padrao: cobre todo o monitor mantendo proporcao (cover)
    const k = Math.max(cw / iw, ch / ih);
    const dw = iw * k;
    const dh = ih * k;
    sctx.drawImage(img, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
  }

  const blur = Math.max(1, blurPx * scale);
  const pad = Math.ceil(blur * 2.5);
  const padded = document.createElement("canvas");
  padded.width = cw + pad * 2;
  padded.height = ch + pad * 2;
  const pctx = padded.getContext("2d");
  // Estica levemente nas bordas para o blur nao puxar preto/transparente nos cantos da tela
  pctx.drawImage(src, 0, 0, cw, ch, 0, 0, padded.width, padded.height);
  pctx.drawImage(src, pad, pad);

  const out = document.createElement("canvas");
  out.width = cw;
  out.height = ch;
  const octx = out.getContext("2d");
  octx.filter = `blur(${blur.toFixed(1)}px) saturate(1.32)`;
  octx.drawImage(padded, -pad, -pad);
  return out.toDataURL("image/jpeg", 0.86);
}

async function ensureFrostWallpaper(forceReload = false) {
  if (!barFrosted || barBlurLive) {
    clearFrostWallpaper();
    return;
  }
  const gen = ++frostGen;
  if (!frostRect) {
    const r = await invoke("get_dock_screen_rect").catch(() => null);
    if (gen !== frostGen) return;
    if (r && r.mw > 0 && r.mh > 0) frostRect = r;
  }
  if (!frostRaw || forceReload) {
    const data = await invoke("get_wallpaper_backdrop").catch(() => null);
    if (gen !== frostGen) return;
    if (!data?.url) {
      document.body.classList.remove("wp-frost");
      return;
    }
    frostRaw = data;
  }
  const mw = frostRect?.mw || window.screen.width || 1920;
  const mh = frostRect?.mh || window.screen.height || 1080;
  const blurPx = Math.max(6, Math.min(36, Number(curAppearance.frostBlur ?? 20)));
  const key = `${frostRaw.mtime}:${blurPx}:${Math.round(mw)}x${Math.round(mh)}`;
  if (key !== frostBuiltKey || !frostDataUrl) {
    try {
      const url = await buildBlurredWallpaper(frostRaw, mw, mh, blurPx);
      if (gen !== frostGen) return;
      frostDataUrl = url;
      frostBuiltKey = key;
    } catch {
      return;
    }
  }
  document.documentElement.style.setProperty("--frost-wp", `url("${frostDataUrl}")`);
  syncFrostRect();
  applyFrostedClasses();
}

function isLightHex(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return false;
  const n = parseInt(m[1], 16);
  return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) > 170;
}

function applyFrostedClasses() {
  const b = document.body.classList;
  const useWp = barFrosted && !barBlurLive && !!frostDataUrl;
  const gCol = curAppearance.bgColor || (barGlass ? "#ffffff" : "#0b0b0c");
  const gOp = curAppearance.bgOpacity ?? (barGlass ? 22 : 34);
  const lightGlass = (barGlass || barFrosted) && isLightHex(gCol);
  b.toggle("bar-glass", barGlass);
  b.toggle("bar-frosted", barFrosted);
  b.toggle("bar-light-glass", lightGlass);
  b.toggle("bar-light-ink", lightGlass && gOp >= 30 && !curAppearance.textColor && !curAppearance.iconColor);
  b.toggle("dwm-blur", barFrosted && barBlurLive);
  b.toggle("wp-frost", useWp);
  b.toggle("css-glass", barFrosted && !barBlurLive && !useWp);
}

/** Opcoes personalizadas de um widget especifico (appearance.widgets[id]). */
function wCfg(id) {
  return (curAppearance && curAppearance.widgets && curAppearance.widgets[id]) || {};
}

/** Elemento de icone principal de cada widget (para trocar o icone individualmente). */
const WIDGET_ICON_SEL = {
  "btn-quick": "#btn-quick > .fi",
  wifi: "#btn-wifi > .fi",
  bluetooth: "#btn-bt > .fi",
  hotspot: "#btn-hotspot > .fi",
  tray: "#btn-eject > .fi",
  notif: "#btn-notif > .fi",
  timer: "#btn-timer > .fi",
  notes: "#btn-notes > .fi",
  tools: "#btn-tools > .fi",
  clip: "#btn-clip > .fi",
  power: "#btn-power > .fi",
  bright: "#bright-head > .ico",
  "g-cpu": "#g-cpu > .gauge-ico",
  "g-mem": "#g-mem > .gauge-ico",
  disk: "#disk > .gauge-ico",
  "btn-desktop": "#btn-desktop > .fi",
};

function applyWidgetCustomization(a) {
  const map = a.widgets || {};
  const allIds = [...widgets.keys(), "btn-desktop", "desk-edge"];
  for (const id of allIds) {
    const el = $(id);
    if (!el) continue;
    const w = map[id] || {};
    // Fundo, borda, cor e raio individuais.
    if (w.bg) {
      el.style.setProperty("--w-bg", w.bg);
      el.setAttribute("data-custom-bg", "");
    } else {
      el.style.removeProperty("--w-bg");
      el.removeAttribute("data-custom-bg");
    }
    if (w.borderColor) {
      el.style.setProperty("--w-border", w.borderColor);
      el.setAttribute("data-custom-border", "");
    } else {
      el.style.removeProperty("--w-border");
      el.removeAttribute("data-custom-border");
    }
    if (w.color) {
      el.style.setProperty("--w-color", w.color);
      el.setAttribute("data-custom-color", "");
    } else {
      el.style.removeProperty("--w-color");
      el.removeAttribute("data-custom-color");
    }
    if (w.radius != null) {
      el.style.setProperty("--w-radius", `${w.radius}px`);
      el.setAttribute("data-custom-radius", "");
    } else {
      el.style.removeProperty("--w-radius");
      el.removeAttribute("data-custom-radius");
    }
    // Escala, margens e deslocamento vertical individuais (0% custo em repouso).
    el.style.zoom = w.scale != null && w.scale !== 100 ? String(w.scale / 100) : "";
    el.style.marginLeft = w.ml ? `${w.ml}px` : "";
    el.style.marginRight = w.mr ? `${w.mr}px` : "";
    el.style.translate = w.oy ? `0 ${w.oy}px` : "";
    // Largura / estilo genericos.
    el.classList.toggle("w-compact", w.width === "compact" || w.style === "compact");
    el.classList.toggle("w-wide", w.width === "wide");
    el.classList.toggle("w-style-bar", w.style === "bar");
    el.classList.toggle("w-style-text", w.style === "text");
    el.classList.toggle("w-simple", w.style === "simple");
    // Icone personalizado (salva o original para restaurar ao limpar).
    const sel = WIDGET_ICON_SEL[id];
    if (sel) {
      const ico = document.querySelector(sel);
      if (ico) {
        if (ico.dataset.origIcon == null) ico.dataset.origIcon = ico.textContent;
        // Nao sobrescreve o sino se "Nao perturbe" estiver ligado.
        if (!(id === "notif" && dndOn)) {
          ico.textContent = w.icon || ico.dataset.origIcon;
        }
      }
    }
  }

  // Opcoes exclusivas por widget.
  const wf = map.focus || {};
  $("focus").classList.toggle("hide-sub", wf.showSub === false);
  $("focus").classList.toggle("hide-title", wf.showTitle === false);
  $("focus").classList.toggle("hide-bar", wf.showBar === false);
  if (wf.barColor) {
    $("focus").style.setProperty("--focus-bar", wf.barColor);
    $("focus").setAttribute("data-bar-color", "");
  } else {
    $("focus").style.removeProperty("--focus-bar");
    $("focus").removeAttribute("data-bar-color");
  }

  const wp = map.procs || {};
  $("procs").classList.toggle("hide-icons", wp.showIcons === false);

  const wa = map.audio || {};
  $("btn-mic").hidden = wa.showMic === false;
  $("btn-out").hidden = wa.showOut === false;
  $("btn-out").classList.toggle("has-pct", !!wa.showPct);
  $("vol-pct").hidden = !wa.showPct;

  const wm = map.media || {};
  $("media").classList.toggle("hide-art", wm.showArt === false);
  $("media").classList.toggle("hide-ctrl", wm.showCtrl === false);

  const wb = map.bright || {};
  if (wb.barColor) {
    $("bright").style.setProperty("--bright-bar", wb.barColor);
    $("bright").setAttribute("data-bar-color", "");
  } else {
    $("bright").style.removeProperty("--bright-bar");
    $("bright").removeAttribute("data-bar-color");
  }

  const ww = map.wifi || {};
  const showSpd = ww.showSpeed !== false;
  $("net-vals").hidden = !showSpd;
  $("wifi").classList.toggle("has-speed", showSpd);
  $("wifi").classList.toggle("speed-compact", ww.speedStyle === "compact");
  if (ww.dlColor) $("wifi").style.setProperty("--net-dl", ww.dlColor);
  else $("wifi").style.removeProperty("--net-dl");
  if (ww.ulColor) $("wifi").style.setProperty("--net-ul", ww.ulColor);
  else $("wifi").style.removeProperty("--net-ul");

  const wd = map.disk || {};
  if (wd.color) $("disk").style.setProperty("--disk", wd.color);
  else $("disk").style.removeProperty("--disk");

  const wbat = map["g-bat"] || {};
  $("g-bat").classList.toggle("hide-bolt", wbat.showBolt === false);
  if (wbat.boltColor) $("g-bat").style.setProperty("--bat-bolt", wbat.boltColor);
  else $("g-bat").style.removeProperty("--bat-bolt");

  const wdev = map.devices || {};
  $("devices").classList.toggle("hide-bolt", wdev.showBolt === false);
  if (wdev.boltColor) $("devices").style.setProperty("--dev-bolt", wdev.boltColor);
  else $("devices").style.removeProperty("--dev-bolt");

  const wnot = map.notif || {};
  $("notif").classList.toggle("badge-count", wnot.badgeStyle === "count");

  const wc = map.clock || {};
  $("clock").classList.toggle("w-stack", wc.layout === "stack");

  const wedge = map["desk-edge"] || {};
  $("desk-edge").style.width = wedge.edgeWidth ? `${wedge.edgeWidth}px` : "";
}

function applyAppearance() {
  let a = {};
  try {
    a = JSON.parse(localStorage.getItem(APPEARANCE_KEY)) || {};
  } catch {}
  curAppearance = a;
  const root = document.documentElement.style;
  const set = (k, v) => (v == null ? root.removeProperty(k) : root.setProperty(k, v));

  set("--accent", a.accent || null);
  set("--bat", a.batColor || null);
  document.body.classList.toggle("bat-icon", a.batStyle === "icon");
  document.body.classList.toggle("bat-icon-pct", a.batStyle === "icon-pct");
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
  set("--disk", a.diskColor || null);
  set("--warn", a.warnColor || null);
  set("--bad", a.badColor || null);
  set("--font", FONTS[a.font] || null);
  // Ajustes finos de tamanho, distancia e posicao (puro CSS, 0% CPU extra).
  set("--pill-h", a.barHeight != null ? `${a.barHeight}px` : null);
  set("--bar-px", a.barPadX != null ? `${a.barPadX}px` : null);
  set("--app-gap", a.appGap != null ? `${a.appGap}px` : null);
  set("--widget-gap", a.widgetGap != null ? `${a.widgetGap}px` : null);
  set("--group-gap", a.groupGap != null ? `${a.groupGap}px` : null);
  set("--bar-ox", a.barOffsetX ? `${a.barOffsetX}px` : null);
  set("--icon-px", a.iconPx != null ? `${a.iconPx}px` : null);
  set("--tile-w", a.tileW != null ? `${a.tileW}px` : null);
  set("--icon-oy", a.iconOffsetY ? `${a.iconOffsetY}px` : null);
  set("--logo-px", a.logoPx != null ? `${a.logoPx}px` : null);
  set("--start-gap", a.startGap != null ? `${a.startGap}px` : null);
  set("--pill-glass-op", a.pillGlassOpacity != null ? String(a.pillGlassOpacity / 100) : null);
  for (const al of ["start", "end", "spread"]) {
    document.body.classList.toggle(`bar-content-${al}`, a.barContentAlign === al);
  }
  // Relogio (aba Widgets) e animacoes (aba Aparencia).
  const prevSec = clockOpts.seconds;
  const prevWeather = clockOpts.weather;
  clockOpts = {
    seconds: !!a.clockSeconds,
    date: a.clockDate !== false,
    weather: a.clockWeather !== false,
    tempUnit: a.widgets?.clock?.tempUnit || "c",
    dateFmt: a.widgets?.clock?.dateFmt || "short",
  };
  document.body.classList.toggle("no-clock-date", !clockOpts.date);
  document.body.classList.toggle("no-clock-weather", !clockOpts.weather);
  document.body.classList.toggle("no-anim", a.animations === false);
  applyWidgetCustomization(a);
  if (prevSec !== clockOpts.seconds) startClockLoop();
  else renderClock();
  if (!prevWeather && clockOpts.weather && lastWeatherC == null) updateWeather();
  renderWeatherTemp();
  if (lastStats) renderStats(lastStats);
  if (extras) {
    renderAudio(extras.audio);
    if (extras.devices) renderDevices(extras.devices);
  }
  renderNotesBadge();
  renderTimerPill();

  const b = document.body.classList;
  for (const st of ["outline", "flat", "glass"]) b.toggle(`pills-${st}`, a.pillStyle === st);
  // Logo do botao Iniciar (e do "App em foco" na area de trabalho). Media (padrao, sem valor
  // salvo), grande (`logoStyle: "large"`) ou dentro de um botao do tamanho de um app (`"button"`).
  // Antes o padrao era a grande (salva como nada): essas instalacoes passam a usar a media.
  b.toggle("logo-large", a.logoStyle === "large");
  b.toggle("logo-medium", a.logoStyle !== "button" && a.logoStyle !== "large");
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
  const glass = a.bgType === "glass";
  const frosted = a.bgType === "frosted";
  if (a.bgType === "transparent") bg = "transparent";
  // Vidro: semi-transparente limpo (igual ao card, podendo ser clarinho ou fume, 0% blur).
  else if (glass) bg = hexToRgba(a.bgColor || "#ffffff", (a.bgOpacity ?? 22) / 100);
  // Vidro fosco: blur real (Acrylic do Windows ou papel de parede pre-desfocado) + cor por cima.
  else if (frosted) bg = hexToRgba(a.bgColor || "#0b0b0c", (a.bgOpacity ?? 34) / 100);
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
  set("--frost-tint", frosted ? bg : null);
  set("--frost-alpha", frosted ? String(Math.max(0.1, Math.min(1, (a.frostOpacity ?? 88) / 100))) : null);
  // Linha fina na borda da barra: some no fundo transparente.
  bar.style.borderColor = a.bgType === "transparent" ? "transparent" : "";

  barGlass = glass;
  if (frosted !== barFrosted) {
    barFrosted = frosted;
    if (!frosted) clearFrostWallpaper();
    invoke("set_bar_effect", { frosted })
      .then((live) => {
        barBlurLive = frosted && !!live;
        if (barFrosted && !barBlurLive) ensureFrostWallpaper();
        else clearFrostWallpaper();
        applyFrostedClasses();
        reportBounds(true);
      })
      .catch(() => {});
  } else if (barFrosted && !barBlurLive) {
    ensureFrostWallpaper();
  } else if (!barFrosted) {
    clearFrostWallpaper();
  }
  applyFrostedClasses();
  queueFit();
  requestAnimationFrame(() => reportBounds(true));
}

/** Avisa o backend das dimensoes reais de `#bar` (sem `edge_distance`, que o backend aplica
 *  na posicao Y). Com `full_width` desligado, a janela do Windows encolhe exatamente para a
 *  largura da pilula — sem faixa sobrando nas laterais e com cliques livres em volta! */
let lastBoundsKey = "";
function reportBounds(force = false) {
  const rect = bar.getBoundingClientRect();
  const h = Math.ceil(rect.height);
  if (!h || h < 16) return;
  const zoom = (cfg.size || 100) / 100;
  const w = cfg.full_width ? 0 : Math.ceil(Math.max(bar.scrollWidth * zoom, rect.width)) + 2;
  const key = `${w}x${h}`;
  if (key === lastBoundsKey && !force) return;
  lastBoundsKey = key;
  invoke("set_bar_bounds", { width: w, height: h }).catch(() => {});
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
  if (e.target.closest(".w-del, .edit-done")) return; // "-" do modo de edicao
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
// Ampliacao estilo macOS Dock: onda cossenoidal suave, elevacao leve e abertura
// lateral entre vizinhos (sem sobrepor icones, 0% CPU quando parada ou desligada).
// ---------------------------------------------------------------------------

const MAG_RANGE = 148; // px ate onde a onda chega
let magRaf = 0;
let magX = null;

function magItems() {
  const list = [];
  if (cfg.start_button && !startEl.classList.contains("setting-hidden")) {
    const logo = startEl.querySelector(".startlogo");
    if (logo) list.push([startEl, logo, true]);
  }
  for (const el of els.values()) {
    const icon = el.querySelector(".icon, .fallback");
    if (icon) list.push([el, icon, false]);
  }
  return list;
}

function resetMagnify() {
  if (magRaf) {
    cancelAnimationFrame(magRaf);
    magRaf = 0;
  }
  magX = null;
  bar.classList.add("mag-exit");
  for (const [el, icon] of magItems()) {
    icon.style.transform = "";
    el.style.zIndex = "";
  }
}

function paintMagnify() {
  magRaf = 0;
  if (!cfg.magnification || drag?.active || magX == null) return;
  bar.classList.remove("mag-exit");
  const strength = Math.max(0.15, Math.min(0.65, Number(curAppearance.magStrength ?? 38) / 100));
  const dir = cfg.position === "top" ? 1 : -1;
  const items = magItems();
  const centers = items.map(([el]) => {
    const r = el.getBoundingClientRect();
    return r.left + r.width / 2;
  });
  // 100% GPU transform (zero reflow / zero ResizeObserver): onda cossenoidal + elevacao +
  // afastamento lateral dos vizinhos com seno (0 sob o cursor, maximo nos vizinhos imediatos).
  for (let i = 0; i < items.length; i++) {
    const [el, icon, isStart] = items[i];
    const dx = centers[i] - magX;
    const d = Math.abs(dx);
    if (d >= MAG_RANGE) {
      if (icon.style.transform) icon.style.transform = "";
      if (el.style.zIndex) el.style.zIndex = "";
      continue;
    }
    const ratio = d / MAG_RANGE;
    const wave = Math.pow((1 + Math.cos(Math.PI * ratio)) / 2, 1.15);
    const maxBoost = isStart ? strength * 0.65 : strength;
    const scale = 1 + maxBoost * wave;
    const lift = dir * (isStart ? 2.2 : 4.2) * wave;
    const push = isStart ? 0 : Math.sign(dx) * Math.sin(Math.PI * ratio) * Math.min(11, maxBoost * 18) * (1 - ratio * 0.35);
    icon.style.transform = `translate3d(${push.toFixed(2)}px, ${lift.toFixed(2)}px, 0) scale(${scale.toFixed(3)})`;
    el.style.zIndex = wave > 0.65 ? "2" : wave > 0.25 ? "1" : "";
  }
}

bar.addEventListener("mousemove", (e) => {
  if (!cfg.magnification || drag?.active) return;
  magX = e.clientX;
  if (!magRaf) magRaf = requestAnimationFrame(paintMagnify);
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
let allTiles = [];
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
  el.addEventListener("auxclick", (e) => {
    if (e.button === 1) {
      e.preventDefault();
      invoke("tile_middle_click", { key: el.dataset.key });
    }
  });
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
  allTiles = list || [];
  // Em varios monitores com "Apenas apps deste monitor": mantem fixados + apps abertos neste monitor.
  const filtered =
    cfg.all_displays && cfg.monitor_apps_only && myMonitor
      ? allTiles.filter((t) => t.pinned || (Array.isArray(t.monitors) && t.monitors.includes(myMonitor)))
      : allTiles;
  tiles = filtered;
  const seen = new Set();
  const appEls = filtered.map((t) => {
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
  const t = allTiles.find((x) => x.key === monitorFocusKey);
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
  const t = allTiles.find((x) => x.key === monitorFocusKey);
  if (t) invoke("tile_click", { key: t.key });
});
$("focus").addEventListener("contextmenu", (e) => {
  if (e.shiftKey) return;
  e.preventDefault();
  e.stopPropagation();
  if (monitorFocusKey) {
    localStorage.setItem("focusCardKey", monitorFocusKey);
    openRadioPanel("focus", $("focus"));
  }
});

// ---------------------------------------------------------------------------
// Estatisticas: CPU, RAM, Disco, Rede, bateria e programas que mais usam memoria/CPU
// ---------------------------------------------------------------------------

function fmtBytes(b) {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(b / 1024 ** 2)} MB`;
}

function fmtRate(bps, bits) {
  const v = bits ? bps * 8 : bps;
  const u = bits ? ["b/s", "Kb/s", "Mb/s", "Gb/s"] : ["B/s", "KB/s", "MB/s", "GB/s"];
  const k = bits ? 1000 : 1024;
  if (v < k) return `${Math.round(v)} ${u[0]}`;
  if (v < k * k) return `${(v / k).toFixed(v < k * 10 ? 1 : 0)} ${u[1]}`;
  if (v < k * k * k) return `${(v / (k * k)).toFixed(1)} ${u[2]}`;
  return `${(v / (k * k * k)).toFixed(2)} ${u[3]}`;
}

function setGauge(id, value, warn, bad, text) {
  const g = $(id);
  if (!g) return;
  const fg = g.querySelector(".ring-fg");
  const c = 2 * Math.PI * 15.5;
  const v = Math.max(0, Math.min(100, value));
  const dash = `${((Math.round(v) / 100) * c).toFixed(2)} ${c.toFixed(2)}`;
  if (fg && fg.dataset.dash !== dash) {
    fg.dataset.dash = dash;
    fg.style.strokeDasharray = dash;
  }
  const isWarn = warn != null && v >= warn && (bad == null || v < bad);
  const isBad = bad != null && v >= bad;
  if (fg) {
    fg.classList.toggle("warn", isWarn);
    fg.classList.toggle("bad", isBad);
  }
  const barFill = g.querySelector(".gauge-bar > span");
  if (barFill) {
    const gp = `${Math.round(v)}%`;
    if (barFill.style.getPropertyValue("--gp") !== gp) barFill.style.setProperty("--gp", gp);
    barFill.classList.toggle("warn", isWarn);
    barFill.classList.toggle("bad", isBad);
  }
  setText(g.querySelector(".gauge-val"), String(text ?? Math.round(v)));
}

let lastStats = null;

function renderProcs(list, isCpu = false) {
  const box = $("procs");
  const maxRows = wCfg("procs").rows === 2 ? 2 : 3;
  const slice = (list || []).slice(0, maxRows);
  const key = (isCpu ? "c:" : "m:") + slice.map((p) => p.exe || p.name).join("|");
  const valOf = (p) => (isCpu ? `${p.cpu.toFixed(1)}%` : fmtBytes(p.bytes));
  if (box.dataset.key === key) {
    box.querySelectorAll(".proc").forEach((row, i) => {
      const p = slice[i];
      if (!p) return;
      const val = valOf(p);
      setText(row.querySelector(".pm"), val);
      row.title = `${p.name} — ${val}`;
    });
    return;
  }
  box.dataset.key = key;
  box.innerHTML = "";
  for (const p of slice) {
    const row = document.createElement("div");
    row.className = "proc";
    row.title = `${p.name} — ${valOf(p)}`;
    const ic = document.createElement("span");
    ic.className = "pi";
    row.appendChild(ic);
    const n = document.createElement("span");
    n.className = "pn";
    n.textContent = p.name;
    row.appendChild(n);
    const m = document.createElement("span");
    m.className = "pm";
    m.textContent = valOf(p);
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

const WIFI_BARS_GLYPH = ["\uE871", "\uE872", "\uE873", "\uE874", "\uE701"];
let lastNet = null;

function renderNet(net) {
  if (!net) return;
  lastNet = net;
  const ww = wCfg("wifi");
  const bits = ww.unit === "bits";
  const box = $("wifi");
  const ico = $("btn-wifi").querySelector(".fi");
  const hasWifiRadio = extras?.radios?.wifi != null;
  const offline = net.status === "offline";
  const local = net.status === "local";
  const isEth = !offline && net.kind === "ethernet";
  box.classList.toggle("net-offline", offline);
  box.classList.toggle("net-local", local);
  box.classList.toggle("is-ethernet", !hasWifiRadio);

  let glyph;
  if (offline || local) {
    glyph = "\uF384"; // Globo sem internet (Windows 11)
  } else if (ww.icon) {
    glyph = ww.icon;
  } else if (isEth) {
    glyph = "\uE839"; // Cabo Ethernet
  } else if (net.kind === "wifi") {
    glyph = WIFI_BARS_GLYPH[Math.max(0, Math.min(4, net.bars ?? 4))];
  } else {
    glyph = "\uE701";
  }
  setText(ico, glyph);

  setText($("net-dl"), fmtRate(net.rx_bps || 0, bits));
  setText($("net-ul"), fmtRate(net.tx_bps || 0, bits));
  const head = offline
    ? tr("Sem acesso à internet")
    : local
      ? tr("Sem internet (apenas rede local)")
      : net.ssid || net.interface || tr("Rede e Wi-Fi");
  box.title = `${head}\n↓ ${fmtRate(net.rx_bps || 0, bits)}  ↑ ${fmtRate(net.tx_bps || 0, bits)}`;
}

function renderDisk(disks) {
  if (!disks || !disks.length) return;
  const wd = wCfg("disk");
  const want = wd.drive && wd.drive !== "auto" ? disks.find((d) => d.drive === wd.drive) : null;
  const d = want || disks[0];
  const warn = wd.warn ?? 80;
  const bad = wd.bad ?? 92;
  const label = wd.style === "text" || wd.style === "bar" ? `${d.drive} ${d.used_pct}%` : `${d.used_pct}`;
  setGauge("disk", d.used_pct, warn, bad, label);
  $("disk").title = `${d.drive} ${d.label ? `(${d.label}) ` : ""}— ${d.used_pct}% (${fmtBytes(d.free)} ${tr("livres")} / ${fmtBytes(d.total)})`;
}

function renderStats(s) {
  lastStats = {
    ...s,
    procs: s.procs || lastStats?.procs,
    cpu_procs: s.cpu_procs || lastStats?.cpu_procs,
    disks: s.disks || lastStats?.disks,
    net: s.net || lastStats?.net,
    notif_count: s.notif_count ?? lastStats?.notif_count,
  };
  const wCpu = wCfg("g-cpu");
  const wMem = wCfg("g-mem");
  const cpuText = wCpu.style === "text" || wCpu.style === "bar" ? `${Math.round(s.cpu)}%` : `${Math.round(s.cpu)}`;
  setGauge("g-cpu", s.cpu, wCpu.warn ?? 70, wCpu.bad ?? 90, cpuText);
  const usedBytes = s.total_mem ? (s.total_mem * s.mem) / 100 : 0;
  const memText =
    wMem.unit === "gb" && s.total_mem
      ? `${(usedBytes / 1024 ** 3).toFixed(1)}G`
      : wMem.style === "text" || wMem.style === "bar"
        ? `${s.mem}%`
        : `${s.mem}`;
  setGauge("g-mem", s.mem, wMem.warn ?? 75, wMem.bad ?? 90, memText);
  $("g-cpu").title = `CPU: ${Math.round(s.cpu)}%`;
  $("g-mem").title = s.total_mem ? tr("Memória: {pct}% de {total}", { pct: s.mem, total: fmtBytes(s.total_mem) }) : tr("Memória: {pct}%", { pct: s.mem });

  if (lastStats.net) renderNet(lastStats.net);
  if (lastStats.disks) renderDisk(lastStats.disks);

  const bat = $("g-bat");
  if (s.battery) {
    bat.hidden = false;
    const p = s.battery.percent;
    const low = wCfg("g-bat").low ?? 15;
    setGauge("g-bat", p, null, null, `${p}`);
    const fg = bat.querySelector(".ring-fg");
    fg.classList.toggle("bad", !s.battery.charging && p <= low);
    // Estilo "Simbolo": a barrinha dentro da bateria.
    const shape = bat.querySelector(".bat-shape");
    const bp = `${Math.max(4, Math.min(100, p))}%`;
    if (shape.style.getPropertyValue("--bp") !== bp) shape.style.setProperty("--bp", bp);
    shape.classList.toggle("bad", !s.battery.charging && p <= low);
    setText(bat.querySelector(".bat-pct"), `${p}%`);
    bat.title = tr(s.battery.charging ? "Bateria: {p}% (carregando)" : "Bateria: {p}%", { p });
    bat.classList.toggle("charging", !!s.battery.charging);
    const showBolt = wCfg("g-bat").showBolt !== false;
    setText(bat.querySelector(".gauge-ico"), s.battery.charging && showBolt ? "\uE945" : "\uE7F8");
  } else {
    bat.hidden = true;
  }

  const procsMetric = wCfg("procs").metric || "mem";
  if (procsMetric === "cpu" && lastStats.cpu_procs) renderProcs(lastStats.cpu_procs, true);
  else if (lastStats.procs) renderProcs(lastStats.procs, false);

  // Bolinha ou contador no sino quando ha notificacoes na central.
  if (s.dnd != null && s.dnd !== dndOn) {
    dndOn = s.dnd;
    $("btn-notif").classList.toggle("dnd", dndOn);
    const customIco = wCfg("notif").icon || "\uEA8F";
    setText($("btn-notif").querySelector(".fi"), dndOn ? "\uE708" : customIco);
  }
  if (s.notif_count != null) {
    $("btn-notif").classList.toggle("has-notif", s.notif_count > 0);
    const countEl = $("notif-count");
    const showNum = wCfg("notif").badgeStyle === "count" && s.notif_count > 0 && !dndOn;
    countEl.hidden = !showNum;
    if (showNum) setText(countEl, s.notif_count > 99 ? "99+" : String(s.notif_count));
    $("btn-notif").title =
      (s.notif_count > 0 ? tr("Notificações ({n})", { n: s.notif_count }) : tr("Notificações")) + (dndOn ? " · " + tr("Não perturbe ligado") : "");
  }
  totalMem = s.total_mem;
  focusUsage = s.focus_usage || {};
  renderFocus();
}

$("procs").addEventListener("click", () => openRadioPanel(wCfg("procs").metric === "cpu" ? "cpu" : "ram", $("procs")));
$("btn-desktop").addEventListener("click", () => {
  const act = wCfg("btn-desktop").clickAction || "desktop";
  invoke("shell_action", { action: act });
});
$("desk-edge").addEventListener("click", () => invoke("shell_action", { action: "desktop" }));

// ---------------------------------------------------------------------------
// Audio, midia, brilho e radios
// ---------------------------------------------------------------------------

const GLYPH = {
  mic: "\uE720",
  "mic-off": "\uF781",
  volume: "\uE767",
  headphones: "\uE7F6",
  mute: "\uE74F",
  play: "\uF5B0",
  pause: "\uF8AE",
};

function setIcon(btn, id) {
  setText(btn.querySelector(".fi"), GLYPH[id]);
}

let extras = null;

function renderAudio(a) {
  const wa = wCfg("audio");
  const mic = $("btn-mic");
  const micMuted = a.mic_muted === true;
  mic.classList.toggle("off", micMuted);
  setIcon(mic, micMuted ? "mic-off" : "mic");
  mic.title = tr(a.mic_muted == null ? "Sem microfone" : micMuted ? "Microfone mudo (clique para ativar)" : "Microfone ativo (clique para silenciar)");

  const out = $("btn-out");
  const outMuted = a.out_muted === true;
  out.classList.toggle("off", outMuted);
  const outGlyph = outMuted ? "mute" : wa.outIcon === "headphones" ? "headphones" : "volume";
  setIcon(out, outGlyph);
  const pct = $("vol-pct");
  if (wa.showPct) setText(pct, outMuted ? tr("Mudo") : `${a.volume ?? "–"}%`);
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
    wrap.classList.remove("scroll");
    if (wCfg("media").scrollTitle !== false) {
      requestAnimationFrame(() => {
        if (text.scrollWidth > wrap.clientWidth) {
          wrap.style.setProperty("--marquee-time", `${Math.max(8, label.length * 0.28)}s`);
          wrap.classList.add("scroll");
        }
      });
    }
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
  for (const [cap, on] of [
    ["cap-wifi", r.wifi],
    ["cap-bt", r.bluetooth],
  ]) {
    const el = $(cap);
    el.classList.toggle("on", on === true);
    el.classList.toggle("off", on === false);
  }
  $("wifi").classList.toggle("is-ethernet", r.wifi == null);
  if (lastNet) renderNet(lastNet);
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
    const devBolt = wCfg("devices").showBolt !== false;
    el.querySelector(".gauge-ico").textContent = d.charging && devBolt ? "\uE945" : DEVICE_GLYPH[d.kind] || DEVICE_GLYPH.other;
    el.querySelector(".gauge-val").textContent = d.percent != null ? d.percent : "–";
    const fg = el.querySelector(".ring-fg");
    fg.style.strokeDasharray = `${(pct / 100) * c} ${c}`;
    if (!d.charging) {
      fg.style.stroke = pct <= 15 ? "var(--bad)" : pct <= 30 ? "var(--warn)" : "";
    }
    const amount =
      d.percent != null
        ? `${d.percent}%`
        : d.level
          ? tr("bateria {level}", { level: LEVEL_TEXT[d.level] ? tr(LEVEL_TEXT[d.level]) : "?" })
          : tr("bateria ainda não informada");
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
  trayCardOpen = e.payload === "tray";
  syncTrayArrow();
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
// Widget "Dispositivos": abre o card com a bateria dos aparelhos (antes abria o do Bluetooth).
$("devices").addEventListener("click", () => openRadioPanel("devices", $("devices")));

var dndOn = null;

// Win+Alt+V/M/N/C/Q: abre o card em cima do widget (ou no meio da barra, se ele estiver
// escondido). De novo fecha, como o clique.
const HOTKEY_ANCHOR = { volume: "btn-out", media: "media", notif: "btn-notif", clock: "clock", quick: "btn-quick", clipboard: "clip", launcher: "bar" };
window.__TAURI__.webviewWindow.getCurrentWebviewWindow().listen("hotkey-card", (e) => {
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
$("btn-out").addEventListener("click", () => {
  if (wCfg("audio").clickAction === "mixer") openRadioPanel("mixer", $("btn-out"));
  else toggleAudio("out", "out_muted");
});
// Botao direito no som / no microfone: card com o slider vertical do volume / do nivel
// do microfone (o clique normal continua silenciando ou abre o mixer).
cardOnRightClick($("btn-out"), "volume");
cardOnRightClick($("btn-mic"), "mic");
$("btn-out").addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    if (!extras || extras.audio.volume == null) return;
    const step = wCfg("audio").scrollStep || 2;
    const v = Math.max(0, Math.min(100, extras.audio.volume + (e.deltaY < 0 ? step : -step)));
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
$("bright-head").addEventListener("click", () => openRadioPanel("bright", $("bright")));
$("bright").addEventListener("contextmenu", (e) => {
  if (e.shiftKey) return;
  e.preventDefault();
  e.stopPropagation();
  openRadioPanel("bright", $("bright"));
});

// Radios e atalhos
// Wi-Fi e Bluetooth sem a setinha: o clique abre o card (Rede ou aparelhos), que tem o
// liga/desliga no topo (ui/radio.js).
$("btn-wifi").addEventListener("click", () => openRadioPanel("wifi", $("wifi")));
$("net-vals").addEventListener("click", () => openRadioPanel("wifi", $("wifi")));
$("btn-bt").addEventListener("click", () => openRadioPanel("bluetooth", $("bluetooth")));

const shellButtons = {
  "btn-hotspot": "hotspot",
};
// Configuracoes rapidas e notificacoes: cards proprios (com atalho para os do Windows).
$("btn-quick").addEventListener("click", () => openRadioPanel("quick", $("btn-quick")));
$("btn-notif").addEventListener("click", () => openRadioPanel("notif", $("btn-notif")));
$("btn-notif").addEventListener("contextmenu", async (e) => {
  if (e.shiftKey || wCfg("notif").rightClickDnd === false) return;
  e.preventDefault();
  e.stopPropagation();
  const want = !dndOn;
  const got = await invoke("dnd_set", { on: want }).catch(() => null);
  if (got != null) {
    dndOn = got;
    $("btn-notif").classList.toggle("dnd", dndOn);
    setText($("btn-notif").querySelector(".fi"), dndOn ? "\uE708" : (wCfg("notif").icon || "\uEA8F"));
  }
});
for (const [id, action] of Object.entries(shellButtons)) {
  $(id).addEventListener("click", () => invoke("shell_action", { action }));
}
// Icones ocultos: abre o card proprio do taskdock (ou a bandeja nativa do Windows);
// o botao direito na setinha sempre abre a outra opcao. A setinha gira enquanto aberto.
let trayFlyoutOpen = false;
let trayCardOpen = false;
function syncTrayArrow() {
  $("btn-eject").classList.toggle("open", trayFlyoutOpen || trayCardOpen);
}
function openNativeTrayBtn() {
  const r = $("btn-eject").getBoundingClientRect();
  invoke("toggle_tray", { x: r.left + r.width / 2 });
}
$("btn-eject").addEventListener("click", () => {
  if (wCfg("tray").clickAction === "windows") openNativeTrayBtn();
  else openRadioPanel("tray", $("tray"));
});
$("btn-eject").addEventListener("contextmenu", (e) => {
  if (e.shiftKey) return;
  e.preventDefault();
  e.stopPropagation();
  if (wCfg("tray").clickAction === "windows") openRadioPanel("tray", $("tray"));
  else openNativeTrayBtn();
});
listen("tray-flyout", (e) => {
  trayFlyoutOpen = !!e.payload;
  syncTrayArrow();
});

// Cards dos medidores, utilidades e novos widgets.
$("g-cpu").addEventListener("click", () => {
  if (wCfg("g-cpu").clickAction === "taskmgr") invoke("shell_action", { action: "taskmgr" });
  else openRadioPanel("cpu", $("g-cpu"));
});
$("g-mem").addEventListener("click", () => {
  if (wCfg("g-mem").clickAction === "taskmgr") invoke("shell_action", { action: "taskmgr" });
  else openRadioPanel("ram", $("g-mem"));
});
$("disk").addEventListener("click", () => openRadioPanel("disk", $("disk")));
$("g-bat").addEventListener("click", () => openRadioPanel("battery", $("g-bat")));
$("clock").addEventListener("click", () => openRadioPanel("clock", $("clock")));
$("clock").addEventListener("contextmenu", (e) => {
  if (e.shiftKey) return;
  if (!wCfg("clock").rightClickCopy) return;
  e.preventDefault();
  e.stopPropagation();
  const now = new Date();
  const stamp = `${now.toLocaleDateString(LOCALE)} ${now.toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: !cfg.clock_24h })}`;
  invoke("copy_text", { text: stamp, toast: `${tr("Data e hora copiadas:")} ${stamp}` }).catch(() => {});
});
$("timer").addEventListener("click", () => openRadioPanel("timer", $("timer")));
$("notes").addEventListener("click", () => openRadioPanel("notes", $("notes")));
$("clip").addEventListener("click", () => openRadioPanel("clipboard", $("clip")));
$("power").addEventListener("click", () => openRadioPanel("power", $("power")));
$("tools").addEventListener("click", () => {
  const act = wCfg("tools").clickAction || "card";
  if (act === "card") openRadioPanel("tools", $("tools"));
  else if (act === "clipboard") openRadioPanel("clipboard", $("tools"));
  else invoke("shell_action", { action: act });
});
cardOnRightClick($("tools"), "tools");

// ---------------------------------------------------------------------------
// Timer / Pomodoro e Notas rapidas (sincronizados com os cards; 0% CPU quando parados)
// ---------------------------------------------------------------------------

const TIMER_KEY = "taskdockTimer";
const NOTES_KEY = "taskdockNotes";
let timerTickId = null;

function playChime() {
  if (MY_LABEL !== "dock" || wCfg("timer").sound === false) return;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const notes = [587.33, 880];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const t0 = ctx.currentTime + i * 0.16;
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.exponentialRampToValueAtTime(0.14, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.45);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.46);
    });
    setTimeout(() => ctx.close().catch(() => {}), 900);
  } catch {}
}

function fmtTimerShort(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function renderTimerPill() {
  let t = null;
  try {
    t = JSON.parse(localStorage.getItem(TIMER_KEY));
  } catch {}
  const box = $("timer");
  const txt = $("timer-txt");
  const showTxt = wCfg("timer").showText !== false;
  if (!t || (!t.running && !t.paused)) {
    box.classList.remove("running");
    txt.hidden = true;
    clearInterval(timerTickId);
    timerTickId = null;
    return;
  }
  const now = Date.now();
  let sec = 0;
  if (t.mode === "stopwatch") {
    sec = (t.elapsedMs || 0) + (t.running ? now - t.startedAt : 0);
    sec = Math.floor(sec / 1000);
  } else {
    const remMs = t.running ? t.endAt - now : t.remainingMs || 0;
    if (t.running && remMs <= 0) {
      // Terminou! Toca o aviso, desliga Nao perturbe se foi ativado pelo Pomodoro e limpa.
      const done = { ...t, running: false, paused: false, remainingMs: 0, finishedAt: now, dndOwned: false };
      localStorage.setItem(TIMER_KEY, JSON.stringify(done));
      if (t.dndOwned && MY_LABEL === "dock") {
        invoke("dnd_set", { on: false }).catch(() => {});
      }
      playChime();
      box.classList.remove("running");
      txt.hidden = true;
      clearInterval(timerTickId);
      timerTickId = null;
      return;
    }
    sec = Math.ceil(remMs / 1000);
  }
  box.classList.toggle("running", !!t.running);
  txt.hidden = !showTxt;
  if (showTxt) setText(txt, fmtTimerShort(sec));
  box.title = `${tr("Temporizador / Pomodoro")} · ${fmtTimerShort(sec)}`;
  if (t.running && !timerTickId) {
    timerTickId = setInterval(renderTimerPill, 1000);
  } else if (!t.running && timerTickId) {
    clearInterval(timerTickId);
    timerTickId = null;
  }
}

function renderNotesBadge() {
  const badge = $("notes-badge");
  if (wCfg("notes").showBadge === false) {
    badge.hidden = true;
    return;
  }
  let count = 0;
  try {
    const data = JSON.parse(localStorage.getItem(NOTES_KEY));
    if (data && Array.isArray(data.tasks)) count = data.tasks.filter((x) => !x.done).length;
  } catch {}
  badge.hidden = count === 0;
  if (count > 0) setText(badge, count > 99 ? "99+" : String(count));
}

window.addEventListener("storage", (e) => {
  if (e.key === TIMER_KEY) renderTimerPill();
  if (e.key === NOTES_KEY) renderNotesBadge();
  if (e.key === APPEARANCE_KEY) applyAppearance();
  if (e.key === HIDDEN_KEY) applyHiddenWidgets();
});

// ---------------------------------------------------------------------------
// Relogio
// ---------------------------------------------------------------------------

var clockOpts = { seconds: false, date: true, weather: true, tempUnit: "c", dateFmt: "short" };

/** So escreve quando muda (com segundos o relogio roda a cada segundo). */
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function renderClock() {
  if ($("clock")?.classList.contains("user-hidden")) return;
  const now = new Date();
  const fmt = clockOpts.dateFmt || "short";
  setText($("clock-wday"), now.toLocaleDateString(LOCALE, { weekday: fmt === "numeric" ? "short" : "long" }).replace(".", "").toUpperCase());
  if (fmt === "numeric") {
    const d = String(now.getDate()).padStart(2, "0");
    const m = String(now.getMonth() + 1).padStart(2, "0");
    setText($("clock-day"), `${d}/${m}`);
  } else if (fmt === "full") {
    const d = String(now.getDate()).padStart(2, "0");
    const m = String(now.getMonth() + 1).padStart(2, "0");
    setText($("clock-day"), `${d}/${m}/${String(now.getFullYear()).slice(-2)}`);
  } else {
    const month = now.toLocaleDateString(LOCALE, { month: "short" }).replace(".", "");
    setText($("clock-day"), `${now.getDate()} ${month.charAt(0).toUpperCase()}${month.slice(1)}`);
  }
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

let clockTimerId = null;
function stopClockLoop() {
  if (clockTimerId) {
    clearTimeout(clockTimerId);
    clockTimerId = null;
  }
}
function startClockLoop() {
  stopClockLoop();
  if ($("clock")?.classList.contains("user-hidden")) return;
  renderClock();
  clockTimerId = setTimeout(startClockLoop, clockOpts.seconds ? 1000 - (Date.now() % 1000) : 5000);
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
let lastWeatherC = null;

function renderWeatherTemp() {
  if (lastWeatherC == null) return;
  const f = clockOpts.tempUnit === "f";
  const val = f ? Math.round((lastWeatherC * 9) / 5 + 32) : Math.round(lastWeatherC);
  setText($("weather-temp"), `${val}°${f ? "F" : ""}`);
}

async function updateWeather() {
  if ($("clock")?.classList.contains("user-hidden") || !clockOpts.weather) return;
  try {
    if (!geo) geo = await invoke("get_location");
    if (!geo) return;
    const [lat, lon] = geo;
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(2)}&longitude=${lon.toFixed(2)}&current=temperature_2m,weather_code,is_day`;
    const r = await fetch(url);
    if (!r.ok) return;
    const c = (await r.json()).current;
    lastWeatherC = c.temperature_2m;
    $("weather-ico").innerHTML = weatherIcon(c.weather_code, c.is_day === 1);
    renderWeatherTemp();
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

let toastTimer = null;
function showDockToast(text, color) {
  const el = $("dock-toast");
  if (!el || !text) return;
  const r = bar.getBoundingClientRect();
  if (r.width > 0 && r.height > 0) {
    el.style.left = `${r.left + r.width / 2}px`;
    el.style.top = `${r.top + r.height / 2}px`;
  }
  setText($("toast-text"), text);
  const sw = $("toast-swatch");
  if (color) {
    sw.style.background = color;
    sw.hidden = false;
  } else {
    sw.hidden = true;
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2100);
}

async function start() {
  // Primeiro escuta, depois pede o estado atual (evita perder o primeiro evento).
  await listen("tiles", (e) => renderTiles(e.payload));
  await listen("stats", (e) => renderStats(e.payload));
  await window.__TAURI__.webviewWindow.getCurrentWebviewWindow().listen("toast", (e) => {
    if (e.payload?.text) showDockToast(e.payload.text, e.payload.color || null);
  });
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
  // Item arrastado na barra de outro monitor (ou importado por CFG): mesma ordem e zonas aqui.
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
  await listen("timer-sync", renderTimerPill);
  await listen("notes-sync", renderNotesBadge);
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
  await listen("windows-transparency", (e) => {
    barBlurLive = barFrosted && !!e.payload;
    if (barFrosted && !barBlurLive) ensureFrostWallpaper();
    else clearFrostWallpaper();
    applyFrostedClasses();
    reportBounds(true);
  });
  await listen("wallpaper-changed", () => {
    if (barFrosted && !barBlurLive) ensureFrostWallpaper(true);
  });
  await window.__TAURI__.webviewWindow.getCurrentWebviewWindow().listen("dock-rect", (e) => {
    if (e.payload) {
      syncFrostRect(e.payload);
      if (barFrosted && !barBlurLive && !frostDataUrl) ensureFrostWallpaper();
    }
  });
  // Tela cheia (por monitor) ou "ocultar automaticamente": a barra sai da tela (true) ou volta (false).
  await window.__TAURI__.webviewWindow.getCurrentWebviewWindow().listen("bar-hidden", (e) => {
    if (e.payload) {
      if (barFrosted && barBlurLive) invoke("set_bar_effect", { frosted: false }).catch(() => {});
      bar.classList.add("slid-out");
    } else {
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          bar.classList.remove("slid-out");
          if (barFrosted && barBlurLive) {
            invoke("set_bar_effect", { frosted: true })
              .then((live) => {
                barBlurLive = !!live;
                applyFrostedClasses();
              })
              .catch(() => {});
            reportBounds(true);
          }
        }),
      );
    }
  });

  const initial = await invokeReady("get_settings");
  syncLang(initial);
  applySettings(initial);
  // Avisa o backend quais widgets estao visiveis (com Shared garantido) e liga o relogio so se visivel.
  applyHiddenWidgets(true);

  renderTiles(await invokeReady("get_tiles"));
  const x = await invokeReady("get_extras");
  if (x) renderExtras(x);
  else renderMedia(null);

  showUpdate((await invokeReady("get_update")).update);
  reportBounds(true);
  await invoke("dock_ready");
  reportBounds(true);
  myMonitor = await invoke("get_dock_monitor").catch(() => 0);
  if (cfg.monitor_apps_only) renderTiles(allTiles);
  renderTimerPill();
  renderNotesBadge();

  updateWeather();
  setInterval(updateWeather, 15 * 60 * 1000);
}

start();

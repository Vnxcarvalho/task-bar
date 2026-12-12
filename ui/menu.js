// Menu do clique direito na barra E nos icones de apps (janela "menu").
// Reaproveita a mesma janela (zero processo extra de WebView2 / zero RAM extra).
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

window.addEventListener("contextmenu", (e) => e.preventDefault());

const panelDock = document.getElementById("panel-dock");
const panelApp = document.getElementById("panel-app");
const powerItem = document.getElementById("power-item");
const powerSub = document.getElementById("power-sub");

let mode = "dock"; // "dock" ou "app"
let activePanel = panelDock;

const FONTS = {
  segoe: '"Segoe UI", system-ui, sans-serif',
  bahnschrift: 'Bahnschrift, "Segoe UI", sans-serif',
  cascadia: '"Cascadia Code", Consolas, monospace',
  georgia: 'Georgia, "Times New Roman", serif',
  comic: '"Comic Sans MS", "Segoe Print", cursive',
};
const lightQuery = window.matchMedia("(prefers-color-scheme: light)");
let glassOn = false;
let glassBlurLive = false;

function applyMenuTheme() {
  let a = {};
  try {
    a = JSON.parse(localStorage.getItem("appearance")) || {};
  } catch {}
  const root = document.documentElement.style;
  const set = (k, v) => (v ? root.setProperty(k, v) : root.removeProperty(k));
  const mix = (c, p) => `color-mix(in srgb, ${c} ${p}%, transparent)`;
  const pref = a.cardTheme || "system";
  const t = pref === "system" ? (lightQuery.matches ? "light" : "dark") : pref;
  const clearGlass = t === "clear-glass";
  const frosted = t === "glass";
  const translucent = frosted || clearGlass;

  document.documentElement.classList.toggle("theme-light", t === "light");
  document.documentElement.classList.toggle("theme-clear-glass", clearGlass);
  document.documentElement.classList.toggle("theme-glass", frosted);
  document.documentElement.classList.toggle("no-anim", a.animations === false);

  set("--accent", a.accent || null);
  set("--font", (a.font && FONTS[a.font]) || null);
  let bgVal = null;
  if (translucent && (a.cardGlassColor || a.cardGlassOpacity != null)) {
    const col = a.cardGlassColor || a.cardBg || (clearGlass ? "#121317" : "#18191e");
    const defOp = clearGlass ? 62 : glassBlurLive ? 56 : 86;
    const op = Math.max(15, Math.min(95, Number(a.cardGlassOpacity ?? defOp)));
    bgVal = mix(col, op);
  } else if (a.cardBg) {
    bgVal = translucent ? mix(a.cardBg, clearGlass ? 62 : 58) : a.cardBg;
  }
  set("--bg", bgVal);
  const isLightHex = (hex) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
    if (!m) return false;
    const n = parseInt(m[1], 16);
    return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) > 165;
  };
  const lightGlass = translucent && a.cardGlassColor && isLightHex(a.cardGlassColor) && (a.cardGlassOpacity ?? 62) >= 52;
  const txt = a.cardText || (lightGlass ? "#16171c" : null);
  set("--text", txt);
  set("--muted", txt ? mix(txt, 58) : null);
  set("--ico", txt ? mix(txt, 82) : null);
  set("--hover", a.cardRow ? mix(a.cardRow, translucent ? 65 : 90) : lightGlass ? "rgba(0,0,0,0.08)" : null);
  set("--chip", a.cardRow || (lightGlass ? "rgba(0,0,0,0.08)" : null));

  if (frosted !== glassOn) {
    glassOn = frosted;
    invoke("set_bar_effect", { frosted })
      .then((live) => {
        glassBlurLive = frosted && !!live;
        document.documentElement.classList.toggle("theme-glass-soft", frosted && !glassBlurLive);
      })
      .catch(() => {});
  }
  document.documentElement.classList.toggle("theme-glass-soft", frosted && !glassBlurLive);
}
applyMenuTheme();
lightQuery.addEventListener("change", applyMenuTheme);
listen("appearance-changed", applyMenuTheme);
listen("windows-transparency", (e) => {
  glassBlurLive = glassOn && !!e.payload;
  document.documentElement.classList.toggle("theme-glass-soft", glassOn && !glassBlurLive);
});
window.addEventListener("storage", (e) => {
  if (e.key === "appearance") applyMenuTheme();
});

const fmtBytes = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const iconCache = new Map();
function getIcon(path) {
  if (!path) return Promise.resolve(null);
  const k = path.toLowerCase();
  if (!iconCache.has(k)) {
    iconCache.set(
      k,
      invoke("get_icon", { path })
        .catch(() => null)
        .then((u) => {
          if (!u) iconCache.delete(k);
          return u;
        }),
    );
  }
  return iconCache.get(k);
}

/** Ajusta a janela ao tamanho do conteudo visivel. */
function fit() {
  const r = activePanel.getBoundingClientRect();
  return invoke("menu_fit", { width: Math.ceil(r.width), height: Math.ceil(r.height) });
}

function setPowerOpen(itemEl, subEl, open) {
  itemEl.classList.toggle("open", open);
  subEl.classList.toggle("open", open);
  return fit();
}

let shown = false;
async function hide() {
  const was = shown;
  shown = false;
  panelDock.classList.add("off");
  panelApp.classList.add("off");
  if (was && mode === "dock") {
    markSeen(...[...panelDock.querySelectorAll("[data-new]")].map((el) => el.dataset.new));
  }
  await invoke("hide_menu");
  if (powerSub.classList.contains("open")) setPowerOpen(powerItem, powerSub, false);
}

window.addEventListener("blur", hide);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hide();
});

const shell = (action) => async () => {
  await hide();
  invoke("shell_action", { action });
};

const actions = {
  widgets: async () => {
    await hide();
    invoke("widget_edit", { on: true });
  },
  settings: () => invoke("open_settings", { section: "geral" }),
  profiles: () => invoke("open_settings", { section: "perfis" }),
  power_menu: () => setPowerOpen(powerItem, powerSub, !powerSub.classList.contains("open")),
  quit: () => invoke("app_quit"),
};
for (const a of [
  "installed_apps", "power_options", "event_viewer", "system", "device_manager", "network",
  "disk_management", "computer_management", "terminal", "terminal_admin", "taskmgr",
  "win_settings", "explorer", "search", "run", "lock", "sign_out", "sleep", "shutdown",
  "restart", "desktop",
]) {
  actions[a] = shell(a);
}

for (const el of panelDock.querySelectorAll(".item")) {
  el.addEventListener("click", () => actions[el.dataset.action]?.());
}

// ---------------------------------------------------------------------------
// Card do clique direito em um APP (igual ao estilo do print, com acoes uteis
// do app + atalhos do 3o print + Fechar normal + Finalizar tarefa)
// ---------------------------------------------------------------------------

function makeItem({ glyph, text, cls = "", extra = "", onClick }) {
  const el = document.createElement("div");
  el.className = `item${cls ? ` ${cls}` : ""}`;
  el.innerHTML = `<i class="fi" aria-hidden="true">${glyph}</i><span class="txt">${esc(tr(text))}</span>${extra}`;
  el.addEventListener("click", onClick);
  return el;
}

function makeSep() {
  const s = document.createElement("div");
  s.className = "sep";
  return s;
}

function renderAppMenu(t) {
  panelApp.innerHTML = "";

  // Cabecalho do app: icone, nome e consumo de RAM/CPU (ou selo de 2o plano).
  const head = document.createElement("div");
  head.className = "app-head";
  const ico = document.createElement("div");
  ico.className = "app-ico";
  ico.textContent = (t.name || "?").trim().charAt(0).toUpperCase() || "?";
  const meta = document.createElement("div");
  meta.className = "app-meta";
  const nm = document.createElement("span");
  nm.className = "app-name";
  nm.textContent = t.name;
  const sub = document.createElement("span");
  sub.className = "app-sub";
  if (t.running && t.mem_bytes != null) {
    const winTxt = t.count > 1 ? ` · ${t.count} ${tr("janelas")}` : "";
    sub.textContent = `${fmtBytes(t.mem_bytes)} · ${Math.round(t.cpu_pct || 0)}% CPU${winTxt}`;
  } else if (t.running) {
    sub.textContent = t.count > 1 ? `${t.count} ${tr("janelas abertas")}` : tr("Em execução");
  } else if (t.bg_running) {
    sub.textContent = tr("Rodando em segundo plano");
  } else {
    sub.textContent = tr("Fixado no dock");
  }
  meta.append(nm, sub);
  head.append(ico, meta);
  if (t.bg_running) {
    const pill = document.createElement("span");
    pill.className = "app-pill";
    pill.textContent = tr("2º plano");
    head.appendChild(pill);
  }
  panelApp.appendChild(head);
  panelApp.appendChild(makeSep());

  if (t.icon_path) {
    getIcon(t.icon_path).then((url) => {
      if (url && ico.isConnected) ico.innerHTML = `<img src="${url}" alt="" />`;
    });
  }

  const runTile = (action) => async () => {
    await hide();
    invoke("tile_action", { key: t.key, action });
  };

  // --- Acoes uteis para o icone do app ---
  if (!t.running && t.exe) {
    panelApp.appendChild(makeItem({ glyph: "&#xE768;", text: "Abrir", onClick: runTile("launch") }));
  }
  if (t.running && t.exe) {
    panelApp.appendChild(makeItem({ glyph: "&#xE8A7;", text: "Abrir nova janela", onClick: runTile("new_window") }));
  }
  if (t.can_run_admin) {
    panelApp.appendChild(makeItem({ glyph: "&#xE7EF;", text: "Executar como administrador", onClick: runTile("run_admin") }));
  }
  if (t.can_open_location) {
    panelApp.appendChild(makeItem({ glyph: "&#xED25;", text: "Abrir local do arquivo", onClick: runTile("open_location") }));
  }
  if (t.running) {
    if (t.minimized) {
      panelApp.appendChild(makeItem({ glyph: "&#xE923;", text: "Restaurar janela", onClick: runTile("restore") }));
    } else {
      panelApp.appendChild(makeItem({ glyph: "&#xE921;", text: t.count > 1 ? "Minimizar todas" : "Minimizar", onClick: runTile("minimize") }));
      panelApp.appendChild(
        makeItem({
          glyph: t.maximized ? "&#xE923;" : "&#xE922;",
          text: t.maximized ? "Restaurar tamanho" : "Maximizar",
          onClick: runTile(t.maximized ? "restore" : "maximize"),
        }),
      );
    }
    if (t.count > 1) {
      panelApp.appendChild(makeItem({ glyph: "&#xE8A9;", text: "Trazer todas para frente", onClick: runTile("bring_all") }));
    }
    panelApp.appendChild(
      makeItem({
        glyph: "&#xE718;",
        text: "Sempre no topo",
        cls: t.topmost ? "checked" : "",
        extra: t.topmost ? '<i class="check" aria-hidden="true">&#xE73E;</i>' : "",
        onClick: runTile("toggle_topmost"),
      }),
    );
  }
  if (t.exe) {
    panelApp.appendChild(
      makeItem({
        glyph: t.pinned ? "&#xE77A;" : "&#xE840;",
        text: t.pinned ? "Desafixar do dock" : "Fixar no dock",
        onClick: runTile(t.pinned ? "unpin" : "pin"),
      }),
    );
  }

  // --- Widgets: mostra o "-" em cada widget da barra para tirar com um clique ---
  panelApp.appendChild(makeSep());
  panelApp.appendChild(
    makeItem({
      glyph: "&#xF0E2;",
      text: "Widgets...",
      onClick: async () => {
        await hide();
        invoke("widget_edit", { on: true });
      },
    }),
  );

  // --- Atalhos rapidos do sistema (exatamente como no 3o print: sem Pesquisar e sem Configuracoes do Windows) ---
  if (t.show_system !== false) {
    panelApp.appendChild(makeSep());
    panelApp.appendChild(makeItem({ glyph: "&#xE9D9;", text: "Gerenciador de Tarefas", onClick: shell("taskmgr") }));
    panelApp.appendChild(makeItem({ glyph: "&#xEC50;", text: "Explorador de Arquivos", onClick: shell("explorer") }));
    panelApp.appendChild(makeItem({ glyph: "&#xE768;", text: "Executar", onClick: shell("run") }));

    panelApp.appendChild(makeSep());
    const pSub = document.createElement("div");
    pSub.className = "sub";
    const pItem = makeItem({
      glyph: "&#xE7E8;",
      text: "Desligar ou sair",
      extra: '<i class="chev" aria-hidden="true">&#xE76C;</i>',
      onClick: () => setPowerOpen(pItem, pSub, !pSub.classList.contains("open")),
    });
    for (const [g, label, act] of [
      ["&#xE72E;", "Bloquear", "lock"],
      ["&#xE77B;", "Sair", "sign_out"],
      ["&#xE708;", "Suspender", "sleep"],
      ["&#xE7E8;", "Desligar", "shutdown"],
      ["&#xE777;", "Reiniciar", "restart"],
    ]) {
      pSub.appendChild(makeItem({ glyph: g, text: label, onClick: shell(act) }));
    }
    panelApp.append(pItem, pSub);
    panelApp.appendChild(makeItem({ glyph: "&#xE7F4;", text: "Área de trabalho", onClick: shell("desktop") }));
  }

  // --- Fechar normal + Finalizar tarefa (inclusive em segundo plano!) ---
  if (t.running || t.bg_running) {
    panelApp.appendChild(makeSep());
    if (t.running) {
      panelApp.appendChild(
        makeItem({
          glyph: "&#xE711;",
          text: t.count > 1 ? "Fechar todas as janelas" : "Fechar janela",
          cls: "warn",
          onClick: runTile("close"),
        }),
      );
    }
    panelApp.appendChild(
      makeItem({
        glyph: "&#xEA39;",
        text: t.bg_running && !t.running ? "Finalizar tarefa (2º plano)" : "Finalizar tarefa",
        cls: "danger",
        onClick: runTile("kill"),
      }),
    );
  }
}

paintNews();
fit();
invoke("hide_menu");

listen("menu-open", async (e) => {
  panelDock.classList.add("off");
  panelApp.classList.add("off");
  applyMenuTheme();
  const payload = e.payload;
  shown = true;
  if (payload && payload.mode === "app") {
    mode = "app";
    panelDock.hidden = true;
    panelApp.hidden = false;
    activePanel = panelApp;
    renderAppMenu(payload);
  } else {
    mode = "dock";
    panelApp.hidden = true;
    panelDock.hidden = false;
    activePanel = panelDock;
    paintNews();
  }
  await fit();
  requestAnimationFrame(() => activePanel.classList.remove("off"));
  window.focus();
});

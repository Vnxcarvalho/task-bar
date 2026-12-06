// Frontend do taskdock: so desenha o que o backend (Rust) manda.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const dock = document.getElementById("dock");
const tilesEl = document.getElementById("tiles");
const tipEl = document.getElementById("tip");

// Nao queremos o menu de contexto do navegador.
window.addEventListener("contextmenu", (e) => e.preventDefault());

// Clique direito no fundo do dock (fora dos apps): opcoes gerais (substituir a barra
// do Windows, sair). Os itens de app tem o proprio menu.
dock.addEventListener("contextmenu", (e) => {
  // Itens de app tem menu proprio; o botao Iniciar usa o menu geral do dock.
  if (e.target.closest(".tile:not(.start)")) return;
  hideTip();
  invoke("dock_menu");
});

// Botao Iniciar. O estado "menu aberto?" e lido ao PRESSIONAR (antes de o clique
// fechar o menu) e a acao acontece ao soltar.
const startEl = document.getElementById("start");
startEl.addEventListener("mousedown", (e) => {
  if (e.button === 0) invoke("start_pressed");
});
startEl.addEventListener("click", () => invoke("start_click"));
startEl.addEventListener("mouseenter", () => showTip(startEl));
startEl.addEventListener("mouseleave", hideTip);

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
    scheduleFit();
  });
}

// ---------------------------------------------------------------------------
// Itens do dock
// ---------------------------------------------------------------------------

const els = new Map(); // key -> elemento

function createTile(t) {
  const el = document.createElement("div");
  el.className = "tile";
  el.dataset.key = t.key;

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
    hideTip();
    invoke("tile_menu", { key: el.dataset.key });
  });
  el.addEventListener("mouseenter", () => showTip(el));
  el.addEventListener("mouseleave", hideTip);

  return el;
}

function updateTile(el, t) {
  el.classList.toggle("running", t.running);
  el.classList.toggle("active", t.active);
  el.dataset.tip = t.tip;

  const badge = el.querySelector(".badge");
  badge.hidden = t.count < 2;
  badge.textContent = t.count;

  // Tooltip aberto acompanha mudancas de texto (ex.: titulo da janela).
  if (tipEl.classList.contains("show") && tipEl.dataset.for === t.key) {
    tipEl.textContent = t.tip;
  }

  const letter = (t.name || "?").trim().charAt(0).toUpperCase() || "?";
  const fb = el.querySelector(".fallback");
  if (fb) fb.textContent = letter;

  // Troca a "letra" pelo icone real assim que ele chegar.
  if (el.dataset.iconPath !== (t.icon_path || "")) {
    el.dataset.iconPath = t.icon_path || "";
    applyIcon(el, t.icon_path);
  }
}

function renderTiles(tiles) {
  const seen = new Set();
  tiles.forEach((t, i) => {
    let el = els.get(t.key);
    if (!el) {
      el = createTile(t);
      els.set(t.key, el);
    }
    updateTile(el, t);
    seen.add(t.key);
    if (tilesEl.children[i] !== el) {
      tilesEl.insertBefore(el, tilesEl.children[i] || null);
    }
  });
  for (const [key, el] of els) {
    if (!seen.has(key)) {
      el.remove();
      els.delete(key);
    }
  }
  scheduleFit();
}

// ---------------------------------------------------------------------------
// Tooltip
// ---------------------------------------------------------------------------

function showTip(el) {
  const text = el.dataset.tip;
  if (!text) return;
  tipEl.textContent = text;
  tipEl.dataset.for = el.dataset.key;
  tipEl.classList.add("show");

  const r = el.getBoundingClientRect();
  const tw = tipEl.offsetWidth;
  let x = r.left + r.width / 2 - tw / 2;
  x = Math.max(4, Math.min(x, window.innerWidth - tw - 4));
  tipEl.style.left = `${x}px`;
  tipEl.style.top = "2px";
}

function hideTip() {
  tipEl.classList.remove("show");
}

// ---------------------------------------------------------------------------
// Janela acompanha a largura do conteudo
// ---------------------------------------------------------------------------

let fitTimer = null;
let lastWidth = 0;

function scheduleFit() {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(fit, 30);
}

function fit() {
  const w = Math.ceil(dock.getBoundingClientRect().width) + 16; // 8px de folga de cada lado
  if (w === lastWidth) return;
  lastWidth = w;
  invoke("fit_window", { width: w });
}

new ResizeObserver(scheduleFit).observe(dock);

// ---------------------------------------------------------------------------
// Widgets
// ---------------------------------------------------------------------------

function level(el, value, warn, bad) {
  el.classList.toggle("warn", value >= warn && value < bad);
  el.classList.toggle("bad", value >= bad);
}

function renderStats(s) {
  const cpu = document.getElementById("v-cpu");
  cpu.textContent = `${Math.round(s.cpu)}%`;
  level(cpu, s.cpu, 70, 90);

  const mem = document.getElementById("v-mem");
  mem.textContent = `${s.mem}%`;
  level(mem, s.mem, 75, 90);

  const bat = document.getElementById("w-bat");
  if (s.battery) {
    bat.hidden = false;
    const v = document.getElementById("v-bat");
    v.textContent = `${s.battery.percent}%`;
    v.classList.toggle("ok", s.battery.charging);
    v.classList.toggle("bad", !s.battery.charging && s.battery.percent <= 15);
    document.getElementById("l-bat").textContent = s.battery.charging ? "CARREG." : "BAT";
  } else {
    bat.hidden = true;
  }
}

function renderClock() {
  const now = new Date();
  document.getElementById("clock-time").textContent = now.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  const date = now.toLocaleDateString([], {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  // Primeira letra maiuscula so (a CSS "capitalize" deixaria "De" no meio).
  document.getElementById("clock-date").textContent = date.charAt(0).toUpperCase() + date.slice(1);
}

// ---------------------------------------------------------------------------
// Inicio
// ---------------------------------------------------------------------------

async function start() {
  // Primeiro escuta, depois pede o estado atual (evita perder o primeiro evento).
  await listen("tiles", (e) => renderTiles(e.payload));
  await listen("stats", (e) => renderStats(e.payload));

  renderClock();
  setInterval(renderClock, 5000);

  renderTiles(await invoke("get_tiles"));
  scheduleFit();
}

start();

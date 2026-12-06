// Frontend do taskdock: so desenha o que o backend (Rust) manda.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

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
    invoke("tile_menu", { key: el.dataset.key });
  });
  return el;
}

function updateTile(el, t) {
  el.classList.toggle("running", t.running);
  el.classList.toggle("active", t.active);
  el.title = t.tip;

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
  list.forEach((t, i) => {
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
  renderFocus();
}

// ---------------------------------------------------------------------------
// App em foco
// ---------------------------------------------------------------------------

let focusBytes = null;
let totalMem = 0;

function renderFocus() {
  const t = tiles.find((x) => x.active);
  const iconBox = $("focus-icon");
  $("focus-name").textContent = t ? t.name : "Área de trabalho";
  $("focus-sub").textContent = t ? (focusBytes ? fmtBytes(focusBytes) : "em foco") : "";
  // O tooltip vem como "Nome — titulo"; mostra so o titulo.
  let title = "–";
  if (t) {
    const i = t.tip.indexOf(" — ");
    title = i >= 0 ? t.tip.slice(i + 3) : t.tip;
  }
  $("focus-title").textContent = title;
  $("focus").title = t ? t.tip : "";
  const pct = t && focusBytes && totalMem ? Math.min(100, (focusBytes / totalMem) * 100) : 0;
  $("focus-bar").style.width = `${pct}%`;

  const path = t?.icon_path || "";
  if (iconBox.dataset.iconPath === path && iconBox.firstChild) return;
  iconBox.dataset.iconPath = path;
  iconBox.classList.remove("has-img");
  iconBox.innerHTML = "";
  if (!t) {
    iconBox.innerHTML = '<svg viewBox="0 0 24 24" style="width:22px;height:22px;color:#fff"><use href="#i-bolt" class="fill" /></svg>';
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
  const t = tiles.find((x) => x.active);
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
  fg.style.strokeDasharray = `${(v / 100) * c} ${c}`;
  fg.classList.toggle("warn", warn != null && v >= warn && v < bad);
  fg.classList.toggle("bad", bad != null && v >= bad);
  g.querySelector(".gauge-val").textContent = text ?? Math.round(v);
}

function renderProcs(list) {
  const box = $("procs");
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
  $("g-mem").title = `Memória: ${s.mem}%${s.total_mem ? ` de ${fmtBytes(s.total_mem)}` : ""}`;

  const bat = $("g-bat");
  if (s.battery) {
    bat.hidden = false;
    const p = s.battery.percent;
    setGauge("g-bat", p, null, null, `${p}`);
    const fg = bat.querySelector(".ring-fg");
    fg.classList.toggle("bad", !s.battery.charging && p <= 15);
    bat.title = s.battery.charging ? `Bateria: ${p}% (carregando)` : `Bateria: ${p}%`;
  } else {
    bat.hidden = true;
  }

  if (s.procs) renderProcs(s.procs);
  totalMem = s.total_mem;
  if (focusBytes !== s.focus_bytes) {
    focusBytes = s.focus_bytes;
    renderFocus();
  }
}

$("procs").addEventListener("click", () => invoke("shell_action", { action: "taskmgr" }));

// ---------------------------------------------------------------------------
// Audio, midia, brilho e radios
// ---------------------------------------------------------------------------

function setIcon(btn, id) {
  btn.querySelector("use").setAttribute("href", `#${id}`);
}

let extras = null;

function renderAudio(a) {
  const mic = $("btn-mic");
  const micMuted = a.mic_muted === true;
  mic.classList.toggle("off", micMuted);
  setIcon(mic, micMuted ? "i-mic-off" : "i-mic");
  mic.title = a.mic_muted == null ? "Sem microfone" : micMuted ? "Microfone mudo (clique para ativar)" : "Microfone ativo (clique para silenciar)";

  const out = $("btn-out");
  const outMuted = a.out_muted === true;
  out.classList.toggle("off", outMuted);
  setIcon(out, outMuted ? "i-headphones-off" : "i-headphones");
  out.title = outMuted ? "Som mudo" : `Volume ${a.volume ?? "–"}% (roda do mouse ajusta, clique silencia)`;
}

function renderMedia(m) {
  const box = $("media");
  const wrap = box.querySelector(".media-title");
  const text = $("media-text");
  box.classList.toggle("idle", !m);
  const label = m ? (m.artist ? `${m.title} — ${m.artist}` : m.title) : "Nada tocando";
  if (text.textContent !== label) {
    text.textContent = label;
    box.title = label;
    // Rola o titulo so quando nao cabe.
    wrap.classList.remove("scroll");
    requestAnimationFrame(() => {
      if (text.scrollWidth > wrap.clientWidth) {
        wrap.style.setProperty("--marquee-time", `${Math.max(8, label.length * 0.28)}s`);
        wrap.classList.add("scroll");
      }
    });
  }
  setIcon($("media-toggle"), m && m.playing ? "i-pause" : "i-play");
}

let dragging = false;

function renderBrightness(v) {
  const box = $("bright");
  box.classList.toggle("disabled", v == null);
  box.title = v == null ? "Este monitor não permite ajustar o brilho (DDC/CI desligado?)" : "";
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
    el.querySelector(".cap-main").title =
      on == null ? `${name} indisponível` : on ? `${name} ligado (clique para desligar)` : `${name} desligado (clique para ligar)`;
  }
}

function renderExtras(x) {
  extras = x;
  renderAudio(x.audio);
  renderMedia(x.media);
  renderBrightness(x.brightness);
  renderRadios(x.radios);
}

// Audio
$("btn-mic").addEventListener("click", async () => {
  const v = await invoke("audio_toggle", { target: "mic" }).catch(() => null);
  if (v != null && extras) renderAudio({ ...extras.audio, mic_muted: v });
});
$("btn-out").addEventListener("click", async () => {
  const v = await invoke("audio_toggle", { target: "out" }).catch(() => null);
  if (v != null && extras) renderAudio({ ...extras.audio, out_muted: v });
});
$("btn-out").addEventListener("contextmenu", (e) => {
  e.preventDefault();
  e.stopPropagation();
  invoke("shell_action", { action: "sound" });
});
$("btn-out").addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    if (!extras || extras.audio.volume == null) return;
    const v = Math.max(0, Math.min(100, extras.audio.volume + (e.deltaY < 0 ? 2 : -2)));
    extras.audio = { ...extras.audio, volume: v, out_muted: false };
    renderAudio(extras.audio);
    invoke("set_volume", { value: v });
  },
  { passive: false },
);

// Midia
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

const shellButtons = {
  "btn-wifi-menu": "wifi_menu",
  "btn-bt-menu": "bluetooth_menu",
  "btn-notif": "notifications",
  "btn-hotspot": "hotspot",
  "btn-eject": "eject",
  "btn-quick": "quick_settings",
};
for (const [id, action] of Object.entries(shellButtons)) {
  $(id).addEventListener("click", () => invoke("shell_action", { action }));
}
$("g-cpu").addEventListener("click", () => invoke("shell_action", { action: "taskmgr" }));
$("g-mem").addEventListener("click", () => invoke("shell_action", { action: "taskmgr" }));
$("clock").addEventListener("click", () => invoke("shell_action", { action: "notifications" }));

// ---------------------------------------------------------------------------
// Relogio
// ---------------------------------------------------------------------------

function renderClock() {
  const now = new Date();
  $("clock-wday").textContent = now.toLocaleDateString([], { weekday: "long" }).toUpperCase();
  const month = now.toLocaleDateString([], { month: "short" }).replace(".", "");
  $("clock-day").textContent = `${now.getDate()} ${month.charAt(0).toUpperCase()}${month.slice(1)}`;
  $("clock-time").textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  $("clock").title = now.toLocaleDateString([], { dateStyle: "full" });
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

async function start() {
  // Primeiro escuta, depois pede o estado atual (evita perder o primeiro evento).
  await listen("tiles", (e) => renderTiles(e.payload));
  await listen("stats", (e) => renderStats(e.payload));
  await listen("extras", (e) => renderExtras(e.payload));
  // App em tela cheia: desce a barra (true) ou sobe de volta (false).
  await listen("fullscreen", (e) => {
    if (e.payload) {
      bar.classList.add("slid-down");
    } else {
      // Garante um quadro com a barra la embaixo antes de subir (a janela acabou de reaparecer).
      requestAnimationFrame(() => requestAnimationFrame(() => bar.classList.remove("slid-down")));
    }
  });

  renderClock();
  setInterval(renderClock, 5000);

  renderTiles(await invoke("get_tiles"));
  const x = await invoke("get_extras");
  if (x) renderExtras(x);
  else renderMedia(null);

  await invoke("dock_ready");

  updateWeather();
  setInterval(updateWeather, 15 * 60 * 1000);
}

start();

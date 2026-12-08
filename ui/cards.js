// Cards dos widgets (mesma janela "radio" do Wi-Fi/Bluetooth, ui/radio.html): Som, Midia,
// Brilho, Sistema (CPU/RAM), Bateria e Relogio (calendario + clima). O radio.js chama
// `CARDS[kind].mount(body, foot)` ao abrir e `update()` quando chegam dados novos
// ("extras" a cada ~1 s, "stats" a cada ~1,5 s), sem remontar: assim um slider sendo
// arrastado nao "pula".
//
// Usa `invoke`, `listen`, `$`, `esc`, `shell`, `link` e `kind` do radio.js.

let cx = null; // ultimo "extras" (audio, midia, brilho, aparelhos)
let cs = null; // ultimo "stats" (CPU, RAM, bateria, processos)

const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
};
const fi = (glyph) => `<i class="fi" aria-hidden="true">${glyph}</i>`;
const fmtBytes = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);

/** Slider 0-100 com rotulo e valor. `onInput(v)` a cada movimento; `held()` diz se o
 *  usuario esta arrastando (para o `set` vindo do Windows nao brigar com o dedo). */
function slider(glyph, onInput) {
  const row = el("div", "c-slider");
  const ico = el("button", "c-slider-ico", fi(glyph));
  const input = el("input");
  input.type = "range";
  input.min = 0;
  input.max = 100;
  const val = el("span", "c-slider-val", "–");
  row.append(ico, input, val);
  let holding = false;
  const paint = (v) => {
    input.value = v;
    input.style.setProperty("--p", `${v}%`);
    val.textContent = `${v}%`;
  };
  input.addEventListener("pointerdown", () => (holding = true));
  input.addEventListener("pointerup", () => (holding = false));
  input.addEventListener("input", () => {
    paint(+input.value);
    onInput(+input.value);
  });
  row.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (input.disabled) return;
      const v = Math.max(0, Math.min(100, +input.value + (e.deltaY < 0 ? 2 : -2)));
      paint(v);
      onInput(v);
    },
    { passive: false },
  );
  return {
    row,
    ico,
    set(v) {
      input.disabled = v == null;
      if (v == null) {
        val.textContent = "–";
        input.style.setProperty("--p", "0%");
      } else if (!holding) paint(v);
    },
  };
}

/** Envia valores com intervalo (brilho por DDC/CI e lento; volume tambem nao precisa de
 *  uma chamada por pixel). */
function throttled(send) {
  let pending = null;
  let busy = false;
  const flush = async () => {
    if (busy || pending == null) return;
    busy = true;
    const v = pending;
    pending = null;
    await send(v).catch(() => {});
    busy = false;
    flush();
  };
  return (v) => {
    pending = v;
    flush();
  };
}

/** Anel de porcentagem (como os da barra). */
function ring(cls) {
  const r = el(
    "div",
    `c-ring ${cls || ""}`,
    '<svg viewBox="0 0 36 36"><circle class="bg" cx="18" cy="18" r="15.5"/><circle class="fg" cx="18" cy="18" r="15.5"/></svg><span class="c-ring-val">–</span>',
  );
  const c = 2 * Math.PI * 15.5;
  r.set = (v, text, warn, bad) => {
    const p = Math.max(0, Math.min(100, v ?? 0));
    const fg = r.querySelector(".fg");
    fg.style.strokeDasharray = `${(p / 100) * c} ${c}`;
    fg.classList.toggle("warn", warn != null && p >= warn && p < bad);
    fg.classList.toggle("bad", bad != null && p >= bad);
    r.querySelector(".c-ring-val").textContent = text ?? (v == null ? "–" : `${Math.round(p)}%`);
  };
  return r;
}

function actions(list) {
  const a = el("div", "actions c-actions");
  for (const [text, fn, primary] of list) {
    const b = el("button", primary ? "btn primary" : "btn");
    b.textContent = tr(text);
    b.addEventListener("click", fn);
    a.appendChild(b);
  }
  return a;
}

const shellBtn = (action) => () => shell(action);

// ---------------------------------------------------------------------------
// Som
// ---------------------------------------------------------------------------

const audioCard = {
  glyph: "\uE767",
  title: "Som",
  mount(body, foot) {
    // Volume da saida: o icone silencia; mexer no slider tira do mudo (como no Windows).
    const sendVol = throttled((v) => invoke("set_volume", { value: v }));
    this.vol = slider("\uE767", (v) => {
      if (cx?.audio) cx.audio = { ...cx.audio, volume: v, out_muted: false };
      sendVol(v);
      this.paint();
    });
    this.vol.ico.addEventListener("click", () => this.toggle("out", "out_muted"));

    // Nivel do microfone: o icone silencia; mexer no slider tira do mudo.
    const sendMic = throttled((v) => invoke("set_mic_volume", { value: v }));
    this.mic = slider("\uE720", (v) => {
      if (cx?.audio) cx.audio = { ...cx.audio, mic_volume: v, mic_muted: false };
      sendMic(v);
      this.paint();
    });
    this.mic.ico.addEventListener("click", () => this.toggle("mic", "mic_muted"));

    this.volSub = el("span", "c-sub");
    this.micSub = el("span", "c-sub");
    const sec = (name, sub) => {
      const s = el("div", "section c-section", esc(tr(name)));
      s.appendChild(sub);
      return s;
    };
    body.append(sec("Volume", this.volSub), this.vol.row, sec("Microfone", this.micSub), this.mic.row);

    foot.appendChild(link("\uE9E9", "Mixer de volume", "volume_mixer"));
    foot.appendChild(link("\uE713", "Configurações de som", "sound"));
    this.update();
  },
  async toggle(target, field) {
    if (cx?.audio?.[field] != null) {
      cx.audio = { ...cx.audio, [field]: !cx.audio[field] };
      this.paint();
    }
    const v = await invoke("audio_toggle", { target }).catch(() => null);
    if (v != null && cx?.audio) {
      cx.audio = { ...cx.audio, [field]: v };
      this.paint();
    }
  },
  update() {
    this.paint();
  },
  paint() {
    const a = cx?.audio || {};
    const outMuted = a.out_muted === true;
    const micMuted = a.mic_muted === true;
    this.vol.set(a.out_muted == null ? null : (a.volume ?? null));
    this.vol.ico.innerHTML = fi(outMuted ? "\uE74F" : "\uE767");
    this.vol.ico.title = tr(outMuted ? "Ativar som" : "Silenciar");
    this.vol.row.classList.toggle("muted", outMuted);
    this.volSub.textContent = tr(a.out_muted == null ? "Sem saída de som" : outMuted ? "Mudo" : "");

    this.mic.set(a.mic_muted == null ? null : (a.mic_volume ?? null));
    this.mic.ico.innerHTML = fi(micMuted ? "\uF781" : "\uE720");
    this.mic.ico.title = tr(micMuted ? "Ativar microfone" : "Silenciar microfone");
    this.mic.row.classList.toggle("muted", micMuted);
    this.micSub.textContent = tr(a.mic_muted == null ? "Sem microfone" : micMuted ? "Mudo" : "");
  },
};

// ---------------------------------------------------------------------------
// Midia
// ---------------------------------------------------------------------------

const mediaCard = {
  glyph: "",
  title: "Tocando agora",
  mount(body, foot) {
    this.box = el("div", "c-media");
    this.art = el("div", "c-media-art", fi(""));
    this.text = el("div", "c-media-text");
    this.ctrl = el("div", "c-media-ctrl");
    const btn = (glyph, title, action) => {
      const b = el("button", "c-round", fi(glyph));
      b.title = tr(title);
      b.addEventListener("click", () => {
        if (action === "toggle" && cx?.media) {
          cx.media = { ...cx.media, playing: !cx.media.playing };
          this.paint();
        }
        invoke("media_control", { action });
      });
      return b;
    };
    this.play = btn("", "Tocar/pausar", "toggle");
    this.play.classList.add("big");
    this.ctrl.append(btn("", "Anterior", "prev"), this.play, btn("", "Próxima", "next"));
    this.box.append(this.art, this.text, this.ctrl);
    body.appendChild(this.box);
    this.open = actions([
      [
        "Abrir app",
        () => {
          invoke("media_open");
          invoke("hide_radio_panel");
        },
      ],
    ]);
    body.appendChild(this.open);
    foot.appendChild(link("", "Configurações de som", "sound"));
    this.lastArt = undefined;
    this.update();
  },
  update() {
    this.paint();
  },
  paint() {
    const m = cx?.media;
    this.box.classList.toggle("idle", !m);
    this.open.hidden = !m;
    this.text.innerHTML = m
      ? `<b>${esc(m.title)}</b><small>${esc(m.artist || "")}</small>`
      : `<b>${esc(tr("Nada tocando"))}</b><small>${esc(tr("Toque algo no Spotify, no navegador..."))}</small>`;
    this.play.innerHTML = fi(m?.playing ? "" : "");
    for (const b of this.ctrl.querySelectorAll("button")) b.disabled = !m;
    const art = m?.art || null;
    if (art !== this.lastArt) {
      this.lastArt = art;
      this.art.style.backgroundImage = art ? `url("${art}")` : "";
      this.art.classList.toggle("has-art", !!art);
    }
  },
};

// ---------------------------------------------------------------------------
// Brilho
// ---------------------------------------------------------------------------

const brightCard = {
  glyph: "",
  title: "Brilho",
  mount(body, foot) {
    const send = throttled((v) => invoke("set_brightness", { value: v }));
    this.s = slider("", (v) => {
      if (cx) cx.brightness = v;
      send(v);
    });
    body.append(el("div", "section", tr("Monitor")), this.s.row);
    this.note = el("div", "notice c-note");
    this.note.innerHTML = `${fi("")}<span>${tr("Este monitor não permite ajustar o brilho. Ligue o <strong>DDC/CI</strong> no menu do monitor.")}</span>`;
    body.appendChild(this.note);
    foot.appendChild(link("", "Luz noturna", "night_light"));
    foot.appendChild(link("", "Configurações de tela", "display"));
    this.update();
  },
  update() {
    const v = cx?.brightness ?? null;
    this.s.set(v);
    this.note.hidden = v != null || !cx;
  },
};

// ---------------------------------------------------------------------------
// Sistema (CPU, RAM, programas que mais usam memoria)
// ---------------------------------------------------------------------------

const iconCache = new Map();
function exeIcon(path) {
  if (!iconCache.has(path)) iconCache.set(path, invoke("get_icon", { path }).catch(() => null));
  return iconCache.get(path);
}

const systemCard = {
  glyph: "",
  title: "Sistema",
  mount(body, foot) {
    const rings = el("div", "c-rings");
    this.cpu = ring();
    this.mem = ring("ram");
    const cell = (r, name) => {
      const c = el("div", "c-ring-cell");
      c.append(r, el("span", "c-ring-name", esc(tr(name))));
      return c;
    };
    this.memName = el("small", "c-ring-sub");
    const memCell = cell(this.mem, "Memória");
    memCell.appendChild(this.memName);
    rings.append(cell(this.cpu, "CPU"), memCell);
    body.appendChild(rings);
    body.appendChild(el("div", "section", tr("Usando mais memória")));
    this.list = el("div", "c-procs");
    body.appendChild(this.list);
    body.appendChild(actions([["Gerenciador de Tarefas", shellBtn("taskmgr"), true]]));
    foot.appendChild(link("", "Sobre o sistema", "system"));
    this.lastProcs = "";
    this.update();
  },
  update() {
    if (!cs) {
      this.list.innerHTML = `<div class="c-empty">${esc(tr("Carregando..."))}</div>`;
      return;
    }
    this.cpu.set(cs.cpu, null, 70, 90);
    this.mem.set(cs.mem, null, 75, 90);
    this.memName.textContent = cs.total_mem ? tr("de {total}", { total: fmtBytes(cs.total_mem) }) : "";
    const procs = cs.procs || this.procs;
    if (!procs) return;
    this.procs = procs;
    const key = JSON.stringify(procs);
    if (key === this.lastProcs) return;
    this.lastProcs = key;
    this.list.innerHTML = "";
    const max = Math.max(...procs.map((p) => p.bytes), 1);
    for (const p of procs) {
      const row = el(
        "div",
        "c-proc",
        `<span class="c-proc-ico"></span><span class="c-proc-name">${esc(p.name)}</span><span class="c-proc-mem">${fmtBytes(p.bytes)}</span><span class="c-proc-bar"><span style="width:${(p.bytes / max) * 100}%"></span></span>`,
      );
      this.list.appendChild(row);
      exeIcon(p.exe).then((url) => {
        if (url) row.querySelector(".c-proc-ico").innerHTML = `<img src="${url}" alt="" />`;
      });
    }
  },
};

// ---------------------------------------------------------------------------
// Bateria (notebook e aparelhos conectados)
// ---------------------------------------------------------------------------

const LEVEL_PERCENT = { full: 100, good: 60, low: 20, critical: 5 };
const DEV_GLYPH = { mouse: "", keyboard: "", headset: "", phone: "", gamepad: "", other: "" };

const batteryCard = {
  glyph: "",
  title: "Bateria",
  mount(body, foot) {
    this.main = el("div", "c-battery");
    this.ring = ring("bat");
    this.info = el("div", "c-battery-info");
    this.main.append(this.ring, this.info);
    body.appendChild(this.main);
    this.devTitle = el("div", "section", tr("Aparelhos"));
    this.devs = el("div", "c-devs");
    body.append(this.devTitle, this.devs);
    foot.appendChild(link("", "Energia e bateria", "battery_settings"));
    this.update();
  },
  update() {
    const b = cs?.battery;
    this.main.hidden = !b;
    if (b) {
      this.ring.set(b.percent, `${b.percent}%`);
      this.ring.querySelector(".fg").classList.toggle("bad", !b.charging && b.percent <= 15);
      this.ring.classList.toggle("charging", b.charging);
      this.info.innerHTML =
        `<b>${esc(tr(b.charging ? "Carregando" : "Na bateria"))}</b>` +
        `<small>${esc(tr(b.percent >= 100 && b.charging ? "Carga completa" : b.charging ? "Conectado na tomada" : b.percent <= 15 ? "Bateria baixa: conecte o carregador" : "Desconectado da tomada"))}</small>`;
    }
    const list = cx?.devices || [];
    this.devTitle.hidden = !list.length;
    this.devs.innerHTML = "";
    for (const d of list) {
      const pct = d.percent ?? LEVEL_PERCENT[d.level] ?? 0;
      const color = d.charging ? "" : pct <= 15 ? "var(--bad)" : pct <= 30 ? "var(--warn)" : "";
      this.devs.appendChild(
        el(
          "div",
          `c-dev${d.stale ? " stale" : ""}`,
          `<span class="item-ico">${fi(d.charging ? "" : DEV_GLYPH[d.kind] || DEV_GLYPH.other)}</span>` +
            `<span class="c-dev-name">${esc(d.name)}</span>` +
            `<span class="c-dev-bar"><span style="width:${pct}%;${color ? `background:${color}` : ""}"></span></span>` +
            `<span class="c-dev-val">${d.percent != null ? `${d.percent}%` : "–"}</span>`,
        ),
      );
    }
    if (!b && !list.length && cs) {
      this.devs.innerHTML = `<div class="c-empty">${esc(tr("Nenhuma bateria encontrada."))}</div>`;
    }
  },
};

// ---------------------------------------------------------------------------
// Relogio: hora, calendario do mes e clima
// ---------------------------------------------------------------------------

const WEATHER_GLYPH = (code, day = true) =>
  code === 0 ? (day ? "☀️" : "\u{1F319}") : code <= 2 ? "⛅" : code === 3 ? "☁️" : code <= 48 ? "\u{1F32B}️" : code <= 67 || (code >= 80 && code <= 82) ? "\u{1F327}️" : code <= 77 || code === 85 || code === 86 ? "❄️" : "⛈️";
const WEATHER_TEXT = (code) =>
  code === 0 ? "Céu limpo" : code <= 2 ? "Parcialmente nublado" : code === 3 ? "Nublado" : code <= 48 ? "Neblina" : code <= 67 || (code >= 80 && code <= 82) ? "Chuva" : code <= 77 || code === 85 || code === 86 ? "Neve" : "Tempestade";

let weatherCache = null; // { at, data }

const clockCard = {
  glyph: "",
  title: "Calendário",
  mount(body, foot) {
    this.month = new Date();
    this.month.setDate(1);
    this.head = el("div", "c-clock");
    body.appendChild(this.head);
    this.cal = el("div", "c-cal");
    body.appendChild(this.cal);
    this.weather = el("div", "c-weather");
    body.appendChild(this.weather);
    foot.appendChild(link("", "Notificações", "notifications"));
    foot.appendChild(link("", "Data e hora", "date_time"));
    // Formato da hora como na barra (Configuracoes > Geral > Relogio).
    invoke("get_settings")
      .then((s) => {
        this.h12 = s?.clock_24h === false;
        this.tick();
      })
      .catch(() => {});
    this.renderCal();
    this.tick();
    clearInterval(this.timer);
    this.timer = setInterval(() => (kind === "clock" ? this.tick() : clearInterval(this.timer)), 1000);
    this.loadWeather();
  },
  update() {},
  tick() {
    const now = new Date();
    this.head.innerHTML =
      `<b>${now.toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: this.h12 === true })}</b>` +
      `<small>${esc(now.toLocaleDateString(LOCALE, { dateStyle: "full" }))}</small>`;
    if (this.today !== now.toDateString()) this.renderCal();
  },
  renderCal() {
    const today = new Date();
    this.today = today.toDateString();
    const m = this.month;
    this.cal.innerHTML = "";
    const nav = el("div", "c-cal-nav");
    const title = el("span", "c-cal-title", esc(m.toLocaleDateString(LOCALE, { month: "long", year: "numeric" })));
    const mk = (glyph, d) => {
      const b = el("button", "icon-btn", fi(glyph));
      b.addEventListener("click", () => {
        this.month = d === 0 ? new Date(today.getFullYear(), today.getMonth(), 1) : new Date(m.getFullYear(), m.getMonth() + d, 1);
        this.renderCal();
      });
      return b;
    };
    const todayBtn = el("button", "c-cal-today", esc(tr("Hoje")));
    todayBtn.addEventListener("click", () => {
      this.month = new Date(today.getFullYear(), today.getMonth(), 1);
      this.renderCal();
    });
    nav.append(title, todayBtn, mk("", -1), mk("", 1));
    this.cal.appendChild(nav);

    const grid = el("div", "c-cal-grid");
    // Semana comecando no domingo (como no Windows em pt-BR/en-US).
    const base = new Date(2024, 0, 7); // um domingo
    for (let i = 0; i < 7; i++) {
      const d = new Date(base);
      d.setDate(base.getDate() + i);
      grid.appendChild(el("span", "c-cal-wd", esc(d.toLocaleDateString(LOCALE, { weekday: "narrow" }))));
    }
    const start = new Date(m.getFullYear(), m.getMonth(), 1 - m.getDay());
    for (let i = 0; i < 42; i++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      const c = el("span", "c-cal-day", String(d.getDate()));
      c.classList.toggle("other", d.getMonth() !== m.getMonth());
      c.classList.toggle("today", d.toDateString() === this.today);
      grid.appendChild(c);
    }
    this.cal.appendChild(grid);
  },
  async loadWeather() {
    const show = (d) => {
      const c = d.current;
      const days = d.daily.time
        .slice(1, 5)
        .map((t, i) => {
          const day = new Date(`${t}T12:00`);
          return `<div class="c-wday"><small>${esc(day.toLocaleDateString(LOCALE, { weekday: "short" }).replace(".", ""))}</small><span>${WEATHER_GLYPH(d.daily.weather_code[i + 1])}</span><small><b>${Math.round(d.daily.temperature_2m_max[i + 1])}°</b> ${Math.round(d.daily.temperature_2m_min[i + 1])}°</small></div>`;
        })
        .join("");
      this.weather.innerHTML =
        `<div class="c-wnow"><span class="c-wico">${WEATHER_GLYPH(c.weather_code, c.is_day === 1)}</span>` +
        `<span><b>${Math.round(c.temperature_2m)}°</b><small>${esc(tr(WEATHER_TEXT(c.weather_code)))} · ${Math.round(d.daily.temperature_2m_max[0])}° / ${Math.round(d.daily.temperature_2m_min[0])}°</small></span></div>` +
        `<div class="c-wdays">${days}</div>`;
    };
    if (weatherCache && Date.now() - weatherCache.at < 15 * 60 * 1000) return show(weatherCache.data);
    this.weather.innerHTML = "";
    try {
      const geo = await invoke("get_location");
      if (!geo) return;
      const [lat, lon] = geo;
      const url =
        `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(2)}&longitude=${lon.toFixed(2)}` +
        "&current=temperature_2m,weather_code,is_day&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=5";
      const r = await fetch(url);
      if (!r.ok) return;
      const data = await r.json();
      weatherCache = { at: Date.now(), data };
      if (kind === "clock") show(data);
    } catch {
      // sem rede: o card fica so com o calendario
    }
  },
};

const CARDS = {
  audio: audioCard,
  media: mediaCard,
  brightness: brightCard,
  system: systemCard,
  battery: batteryCard,
  clock: clockCard,
};

/** Chamado pelo radio.js (carregado depois deste arquivo). */
function initCards() {
  listen("extras", (e) => {
    cx = e.payload;
    if (CARDS[kind]) CARDS[kind].update();
  });
  listen("stats", (e) => {
    cs = { ...e.payload, procs: e.payload.procs || cs?.procs };
    if (CARDS[kind]) CARDS[kind].update();
  });
}

/** Ao abrir um card: o estado mais recente que o backend ja tem. */
async function loadCardData() {
  const x = await invoke("get_extras").catch(() => null);
  if (x) cx = x;
}

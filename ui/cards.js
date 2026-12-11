// Cards dos widgets (mesma janela "radio" do Wi-Fi/Bluetooth, ui/radio.html): Volume e
// Microfone (sliders verticais), Midia, CPU, Memoria, Bateria, Relogio (calendario + clima),
// Configuracoes rapidas e Notificacoes. O radio.js chama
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
const fmtNetBytes = (b) =>
  b >= 1024 ** 3
    ? `${(b / 1024 ** 3).toFixed(2)} GB`
    : b >= 1024 ** 2
      ? `${(b / 1024 ** 2).toFixed(1)} MB`
      : b >= 1024
        ? `${Math.round(b / 1024)} KB`
        : `${Math.round(b || 0)} B`;
const fmtRate = (bps, bits) => {
  const v = bits ? (bps || 0) * 8 : bps || 0;
  const u = bits ? ["b/s", "Kb/s", "Mb/s", "Gb/s"] : ["B/s", "KB/s", "MB/s", "GB/s"];
  const k = bits ? 1000 : 1024;
  if (v < k) return `${Math.round(v)} ${u[0]}`;
  if (v < k * k) return `${(v / k).toFixed(v < k * 10 ? 1 : 0)} ${u[1]}`;
  if (v < k * k * k) return `${(v / (k * k)).toFixed(1)} ${u[2]}`;
  return `${(v / (k * k * k)).toFixed(2)} ${u[3]}`;
};
const fmtUptime = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
};
const wOpt = (id) => (typeof cardColors !== "undefined" && cardColors?.widgets?.[id]) || {};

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
// Volume e microfone: cards estreitos com slider vertical (botao direito no widget)
// ---------------------------------------------------------------------------

/** Card vertical de um nivel de audio. `field`/`mutedField` em `cx.audio`; `target` e o
 *  alvo do audio_toggle; `cmd` o comando que ajusta o nivel. */
/** Troca o card aberto por outro no mesmo lugar (ex.: volume -> ajustes do som). */
async function switchCard(k) {
  conceal();
  await invoke("radio_panel_switch", { kind: k }).catch(() => {});
  kind = k;
  const ready = render();
  if (ready && typeof ready.then === "function") {
    await Promise.race([ready.catch(() => {}), new Promise((r) => setTimeout(r, 180))]);
  }
  await reveal();
}

/** 0:00 / 1:02:03 */
function fmtTime(ms) {
  const t = Math.floor(ms / 1000);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

function levelCard({ glyph, mutedGlyph, title, field, mutedField, target, cmd, settings, settingsTitle, missing, more }) {
  return {
    glyph,
    title,
    compact: true,
    mount(body) {
      const send = throttled((v) => invoke(cmd, { value: v }));
      this.val = el("span", "c-v-val", "–");
      this.input = el("input");
      this.input.type = "range";
      this.input.min = 0;
      this.input.max = 100;
      this.input.className = "c-v-range";
      let holding = false;
      this.input.addEventListener("pointerdown", () => (holding = true));
      this.input.addEventListener("pointerup", () => (holding = false));
      this.held = () => holding;
      const set = (v) => {
        if (cx?.audio) cx.audio = { ...cx.audio, [field]: v, [mutedField]: false };
        send(v);
        this.paint();
      };
      this.input.addEventListener("input", () => set(+this.input.value));
      const wrap = el("div", "c-v-track");
      wrap.appendChild(this.input);
      wrap.addEventListener(
        "wheel",
        (e) => {
          e.preventDefault();
          if (this.input.disabled) return;
          set(Math.max(0, Math.min(100, +this.input.value + (e.deltaY < 0 ? 2 : -2))));
        },
        { passive: false },
      );
      this.mute = el("button", "c-v-btn");
      this.mute.addEventListener("click", async () => {
        if (cx?.audio?.[mutedField] != null) {
          cx.audio = { ...cx.audio, [mutedField]: !cx.audio[mutedField] };
          this.paint();
        }
        const v = await invoke("audio_toggle", { target }).catch(() => null);
        if (v != null && cx?.audio) {
          cx.audio = { ...cx.audio, [mutedField]: v };
          this.paint();
        }
      });
      // Volume: o icone de ajustes abre o card de saida e apps; microfone: as configuracoes.
      const gear = el("button", "c-v-btn c-v-gear", fi(more ? "\uE9E9" : "\uE713"));
      gear.title = tr(more ? "Saída de som e volume dos apps" : settingsTitle);
      gear.addEventListener("click", () => (more ? switchCard(more) : shell(settings)));
      body.append(this.val, wrap, this.mute, gear);
      this.update();
    },
    update() {
      this.paint();
    },
    paint() {
      const a = cx?.audio || {};
      const none = a[mutedField] == null;
      const muted = a[mutedField] === true;
      const v = none ? null : (a[field] ?? null);
      this.input.disabled = v == null;
      if (!this.held()) this.input.value = v ?? 0;
      this.input.style.setProperty("--p", `${v ?? 0}%`);
      this.input.classList.toggle("muted", muted);
      this.val.textContent = none ? "–" : muted ? tr("Mudo") : `${v}%`;
      this.val.title = none ? tr(missing) : "";
      this.mute.innerHTML = fi(muted ? mutedGlyph : glyph);
      this.mute.classList.toggle("off", muted);
      this.mute.disabled = none;
      this.mute.title = tr(muted ? "Ativar" : "Silenciar");
    },
  };
}

const volumeCard = levelCard({
  glyph: "\uE767",
  mutedGlyph: "\uE74F",
  title: "Volume",
  field: "volume",
  mutedField: "out_muted",
  target: "out",
  cmd: "set_volume",
  settings: "sound",
  settingsTitle: "Configurações de som",
  missing: "Sem saída de som",
  more: "mixer",
});

// ---------------------------------------------------------------------------
// Ajustes do som: saida (fone, caixa, HDMI) e volume de cada app
// ---------------------------------------------------------------------------

const mixerCard = {
  glyph: "\uE9E9",
  title: "Som",
  mount(body, foot) {
    // Volume geral como primeiro slider do card (sincronizado ao vivo com cx.audio).
    this.masterTitle = el("div", "section", esc(tr("Volume geral")));
    const sendMaster = throttled((v) => invoke("set_volume", { value: v }));
    this.master = slider("\uE767", (v) => {
      if (cx?.audio) cx.audio = { ...cx.audio, volume: v, out_muted: false };
      sendMaster(v);
      this.paintMaster();
    });
    this.master.row.classList.add("c-mix-master");
    this.master.ico.title = tr("Silenciar");
    this.master.ico.addEventListener("click", async () => {
      if (cx?.audio?.out_muted != null) {
        cx.audio = { ...cx.audio, out_muted: !cx.audio.out_muted };
        this.paintMaster();
      }
      const muted = await invoke("audio_toggle", { target: "out" }).catch(() => null);
      if (muted != null && cx?.audio) {
        cx.audio = { ...cx.audio, out_muted: muted };
        this.paintMaster();
      }
    });
    this.outTitle = el("div", "section", esc(tr("Saída")));
    this.outs = el("div", "c-outs");
    this.appTitle = el("div", "section", esc(tr("Apps")));
    this.apps = el("div", "c-mix");
    this.empty = el("div", "c-mix-empty", esc(tr("Nenhum app tocando som agora.")));
    body.append(this.masterTitle, this.master.row, this.outTitle, this.outs, this.appTitle, this.apps, this.empty);
    // Volta para o card de volume (vira um icone no cabecalho, como os outros atalhos).
    const back = el("button", "link", fi("\uE767") + esc(tr("Volume geral")));
    back.addEventListener("click", () => switchCard("volume"));
    foot.appendChild(back);
    foot.appendChild(link("\uE713", "Configurações de som", "sound"));
    foot.appendChild(link("\uE8A7", "Mixer de volume do Windows", "volume_mixer"));
    this.rows = new Map();
    this.sig = "";
    this.last = 0;
    this.paintMaster();
    this.load();
  },
  paintMaster() {
    if (!this.master) return;
    const a = cx?.audio || {};
    const none = a.out_muted == null;
    const muted = a.out_muted === true;
    const v = none ? null : (a.volume ?? 0);
    this.master.set(v);
    this.master.ico.disabled = none;
    this.master.ico.innerHTML = fi(muted ? "\uE74F" : (v ?? 0) < 34 ? "\uE993" : (v ?? 0) < 67 ? "\uE994" : "\uE767");
    this.master.ico.title = tr(muted ? "Ativar" : "Silenciar");
    this.master.row.classList.toggle("muted", muted);
  },
  async load() {
    this.last = Date.now();
    const m = await invoke("mixer").catch(() => null);
    if (!m || mountedCard !== this) return;
    this.paintOutputs(m.outputs || []);
    this.paintApps(m.apps || []);
  },
  update() {
    this.paintMaster();
    // Os dados do mixer nao vem nos eventos: rele a cada 2 s com o card aberto.
    if (Date.now() - this.last > 2000) this.load();
  },
  paintOutputs(list) {
    this.outTitle.hidden = this.outs.hidden = !list.length;
    this.outs.innerHTML = "";
    for (const o of list) {
      const b = el("button", `item c-out${o.default ? " on" : ""}`);
      b.innerHTML = `<span class="item-ico">${fi(/fone|head|ear|airpod|buds/i.test(o.name) ? "\uE7F6" : /hdmi|monitor|display|tv/i.test(o.name) ? "\uE7F4" : "\uE767")}</span><span class="c-out-name">${esc(o.name)}</span>${o.default ? `<span class="c-out-check">${fi("\uE73E")}</span>` : ""}`;
      b.title = o.name;
      b.addEventListener("click", async () => {
        if (o.default) return;
        for (const x of this.outs.children) x.classList.remove("on");
        b.classList.add("on");
        await invoke("set_output", { id: o.id }).catch(() => {});
        this.load();
      });
      this.outs.appendChild(b);
    }
  },
  paintApps(list) {
    this.empty.hidden = list.length > 0;
    const sig = list.map((a) => a.pid).join(",");
    if (sig !== this.sig) {
      this.sig = sig;
      this.apps.innerHTML = "";
      this.rows.clear();
      for (const a of list) {
        const row = el("div", "c-mix-row");
        const ico = el("span", "c-mix-ico", fi("\uE767"));
        if (a.exe)
          exeIcon(a.exe).then((url) => {
            if (url) ico.innerHTML = `<img src="${url}" alt="">`;
          });
        const name = el("span", "c-mix-name", esc(a.name));
        const s = slider("\uE767", throttled((v) => invoke("set_app_volume", { pid: a.pid, volume: v, muted: v === 0 ? null : false })));
        s.row.classList.add("c-mix-slider");
        s.ico.title = tr("Silenciar o app");
        s.ico.addEventListener("click", () => {
          const r = this.rows.get(a.pid);
          r.muted = !r.muted;
          invoke("set_app_volume", { pid: a.pid, volume: null, muted: r.muted });
          this.paintRow(r);
        });
        const top = el("div", "c-mix-top");
        top.append(ico, name);
        row.append(top, s.row);
        this.apps.appendChild(row);
        this.rows.set(a.pid, { s, muted: a.muted, volume: a.volume });
      }
    }
    for (const a of list) {
      const r = this.rows.get(a.pid);
      if (!r) continue;
      r.muted = a.muted;
      r.volume = a.volume;
      this.paintRow(r);
    }
  },
  paintRow(r) {
    r.s.set(r.volume);
    r.s.ico.innerHTML = fi(r.muted ? "\uE74F" : r.volume < 34 ? "\uE993" : r.volume < 67 ? "\uE994" : "\uE767");
    r.s.row.classList.toggle("muted", r.muted);
  },
};

const micCard = levelCard({
  glyph: "\uE720",
  mutedGlyph: "\uF781",
  title: "Microfone",
  field: "mic_volume",
  mutedField: "mic_muted",
  target: "mic",
  cmd: "set_mic_volume",
  settings: "mic_settings",
  settingsTitle: "Configurações do microfone",
  missing: "Sem microfone",
});

// ---------------------------------------------------------------------------
// Midia
// ---------------------------------------------------------------------------

/** Opcoes do card de musica (Widgets > Midia), na aparencia. */
function mediaOpts() {
  const a = (typeof cardColors !== "undefined" && cardColors) || {};
  return {
    art: a.mediaArt !== false,
    progress: a.mediaProgress !== false,
    volume: a.mediaVolume !== false,
    tint: a.mediaTint !== false,
    vibrant: a.mediaTintMode === "vibrant",
    customOpacity: !!a.mediaCustomOpacity,
    opacity: Math.max(15, Math.min(100, Number(a.mediaOpacity ?? 70))),
  };
}

const mediaCard = {
  glyph: "\uE8D6",
  title: "Tocando agora",
  bare: true, // sem cabecalho e rodape: a capa e o player ocupam o card
  mount(body) {
    this.box = el("div", "c-media");
    // Capa grande: o clique abre o app que esta tocando (Spotify, a aba do navegador...).
    this.art = el("button", "c-media-art", `${fi("\uE8D6")}<span class="c-media-open">${fi("\uE8A7")}${esc(tr("Abrir app"))}</span>`);
    this.art.title = tr("Abrir app");
    this.art.addEventListener("click", () => {
      if (!cx?.media) return;
      invoke("media_open");
      hide();
    });
    this.text = el("div", "c-media-text");
    this.text.addEventListener("click", () => {
      if (!cx?.media) return;
      invoke("media_open");
      hide();
    });
    this.ctrl = el("div", "c-media-ctrl");
    const btn = (glyph, title, action) => {
      const b = el("button", "c-round", fi(glyph));
      b.title = tr(title);
      b.addEventListener("click", () => {
        if (action === "toggle" && cx?.media) {
          // Mostra o novo estado na hora e segura por um instante: a leitura do Windows
          // (a cada 1 s) pode chegar antes de ele aplicar o clique e "desfazer" o botao.
          cx.media = { ...cx.media, playing: !cx.media.playing };
          this.hold = { playing: cx.media.playing, until: performance.now() + 1500 };
          this.paint();
        }
        invoke("media_control", { action });
      });
      return b;
    };
    this.play = btn("\uF5B0", "Tocar/pausar", "toggle");
    this.play.classList.add("big");
    this.ctrl.append(btn("\uF8AC", "Anterior", "prev"), this.play, btn("\uF8AD", "Próxima", "next"));
    // Volume so do app que esta tocando (o mesmo do Mixer de Volume do Windows).
    const sendVol = throttled((v) => invoke("set_media_volume", { value: v }));
    this.vol = el("div", "c-mvol");
    this.vol.hidden = true;
    this.volIco = el("button", "c-mvol-ico", fi(""));
    this.volIco.title = tr("Silenciar o app");
    this.volInput = el("input");
    this.volInput.type = "range";
    this.volInput.min = 0;
    this.volInput.max = 100;
    const paintVol = (v) => {
      this.volInput.value = v;
      this.volInput.style.setProperty("--p", `${v}%`);
      this.volIco.innerHTML = fi(v === 0 ? "" : v < 34 ? "" : v < 67 ? "" : "");
      this.vol.title = tr("Volume do app: {v}%", { v });
    };
    this.paintVol = paintVol;
    const setVol = (v) => {
      if (v > 0) this.lastVol = v;
      paintVol(v);
      sendVol(v);
    };
    this.volInput.addEventListener("input", () => setVol(+this.volInput.value));
    this.vol.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        setVol(Math.max(0, Math.min(100, +this.volInput.value + (e.deltaY < 0 ? 5 : -5))));
      },
      { passive: false },
    );
    this.volIco.addEventListener("click", () => setVol(+this.volInput.value === 0 ? this.lastVol || 50 : 0));
    this.vol.append(this.volIco, this.volInput);
    // Progresso da faixa: tempo atual, barra (clicar/arrastar pula, se o app deixar) e duracao.
    this.prog = el("div", "c-prog");
    this.progCur = el("span", "c-prog-t", "0:00");
    this.progEnd = el("span", "c-prog-t", "0:00");
    this.progInput = el("input");
    this.progInput.type = "range";
    this.progInput.min = 0;
    this.progInput.max = 1000;
    this.progInput.addEventListener("pointerdown", () => (this.seeking = true));
    this.progInput.addEventListener("input", () => {
      const m = cx?.media;
      if (!m?.duration) return;
      const ms = (+this.progInput.value / 1000) * m.duration;
      this.progCur.textContent = fmtTime(ms);
      this.progInput.style.setProperty("--p", `${this.progInput.value / 10}%`);
    });
    this.progInput.addEventListener("change", () => {
      const m = cx?.media;
      this.seeking = false;
      if (!m?.duration || !m.seekable) return;
      const ms = Math.round((+this.progInput.value / 1000) * m.duration);
      invoke("media_seek", { ms });
      // Mostra a nova posicao ja (o app informa a dele um pouco depois).
      cx.media = { ...m, position: ms, updated: Date.now() };
      this.tickProgress();
    });
    this.prog.append(this.progCur, this.progInput, this.progEnd);
    this.prog.hidden = true;
    clearInterval(this.progTimer);
    this.progTimer = setInterval(() => {
      if (mountedCard !== this || $("panel").classList.contains("off")) return clearInterval(this.progTimer);
      this.tickProgress();
    }, 500);
    this.box.append(this.art, this.text, this.prog, this.ctrl, this.vol);
    body.appendChild(this.box);
    this.lastArt = undefined;
    this.hold = null;
    this.volFor = null;
    this.update();
  },
  /** Posicao atual: a informada pelo app mais o tempo desde entao (se estiver tocando). */
  tickProgress() {
    const m = cx?.media;
    const show = !!(m && m.duration > 0 && m.position != null) && mediaOpts().progress;
    this.prog.hidden = !show;
    if (!show || this.seeking) return;
    let pos = m.position;
    if (m.playing && m.updated) pos += Math.max(0, Date.now() - m.updated);
    pos = Math.min(Math.max(0, pos), m.duration);
    const v = Math.round((pos / m.duration) * 1000);
    this.progInput.value = v;
    this.progInput.style.setProperty("--p", `${v / 10}%`);
    this.progInput.disabled = !m.seekable;
    this.progCur.textContent = fmtTime(pos);
    this.progEnd.textContent = fmtTime(m.duration);
  },
  /** Le o volume do app quando muda quem esta tocando (some se o app nao tiver sessao). */
  async loadVolume() {
    const v = await invoke("media_volume").catch(() => null);
    if (kind !== "media") return;
    this.vol.hidden = v == null || !mediaOpts().volume;
    if (v != null) {
      if (v > 0) this.lastVol = v;
      this.paintVol(v);
    }
  },
  update() {
    if (this.hold && cx?.media) {
      if (performance.now() > this.hold.until || cx.media.playing === this.hold.playing) this.hold = null;
      else cx.media = { ...cx.media, playing: this.hold.playing };
    }
    this.paint();
  },
  /** Aplica as opcoes de novo (mudaram nas Configuracoes com o card aberto). */
  applyOpts() {
    this.volFor = null;
    this.lastArt = undefined;
    this.paint();
  },
  paint() {
    const m = cx?.media;
    const o = mediaOpts();
    this.box.classList.toggle("idle", !m);
    this.box.classList.toggle("no-art", !o.art);
    this.art.hidden = !o.art;
    const text = m
      ? `<b>${esc(m.title)}</b><small>${esc(m.artist || "")}</small>`
      : `<b>${esc(tr("Nada tocando"))}</b><small>${esc(tr("Toque algo no Spotify, no navegador..."))}</small>`;
    if (this.text.innerHTML !== text) this.text.innerHTML = text;
    // So troca o icone quando muda (trocar o conteudo do botao no meio do clique fazia
    // o clique "falhar" as vezes).
    const g = m?.playing ? "\uF8AE" : "\uF5B0";
    if (this.play.dataset.g !== g) {
      this.play.dataset.g = g;
      this.play.innerHTML = fi(g);
    }
    for (const b of this.ctrl.querySelectorAll("button")) b.disabled = !m;
    this.art.disabled = !m;
    this.tickProgress();
    const who = m ? `${m.title}|${m.artist}` : null;
    if (who !== this.volFor) {
      this.volFor = who;
      if (m) this.loadVolume();
      else this.vol.hidden = true;
    }
    const art = m?.art || null;
    if (art !== this.lastArt) {
      this.lastArt = art;
      this.art.style.backgroundImage = art ? `url("${art}")` : "";
      this.art.classList.toggle("has-art", !!art);
      tintFromArt(art);
    }
  },
};

/** Pinta o card com as cores da capa: fundo escuro no tom dela, botao de play claro. */
function tintFromArt(art) {
  const panel = $("panel");
  const clear = () => {
    panel.removeAttribute("style");
    panel.classList.remove("tinted", "tinted-light");
  };
  if (!art || !mediaOpts().tint) return clear();
  const img = new Image();
  img.onload = () => {
    if (kind !== "media" || mediaCard.lastArt !== art) return;
    const n = 24;
    const c = document.createElement("canvas");
    c.width = n;
    c.height = n;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, n, n);
    let d;
    try {
      d = ctx.getImageData(0, 0, n, n).data;
    } catch {
      return clear();
    }
    // Media ponderada pela saturacao: a cor "da capa", nao o cinza do fundo dela.
    // Tambem mede luminosidade media e fracao de pixels claros (para capas brancas com desenho preto).
    let r = 0;
    let g = 0;
    let b = 0;
    let w = 0;
    let sumL = 0;
    let lightPx = 0;
    let cnt = 0;
    for (let i = 0; i < d.length; i += 4) {
      const [pr, pg, pb] = [d[i], d[i + 1], d[i + 2]];
      const max = Math.max(pr, pg, pb);
      const min = Math.min(pr, pg, pb);
      const sat = max === 0 ? 0 : (max - min) / max;
      const k = 0.15 + sat * sat * 3 * (max > 30 ? 1 : 0.2);
      r += pr * k;
      g += pg * k;
      b += pb * k;
      w += k;
      const lum = (0.299 * pr + 0.587 * pg + 0.114 * pb) / 255;
      sumL += lum;
      if (lum > 0.7) lightPx++;
      cnt++;
    }
    let [h, s] = rgbToHsl(r / w, g / w, b / w);
    const avgL = cnt ? sumL / cnt : 0.35;
    const lightFrac = cnt ? lightPx / cnt : 0;
    // Capa quase sem cor (preto e branco): tons neutros, sem puxar para um matiz qualquer.
    if (s < 0.1) s = 0;
    const sat = (max) => Math.min(s, max);
    const theme = document.documentElement.classList;
    const isClear = theme.contains("theme-clear-glass");
    const isFrosted = theme.contains("theme-glass");
    const isSoft = theme.contains("theme-glass-soft");
    const translucent = isClear || isFrosted;
    const defOp = isClear ? 62 : isSoft ? 86 : 55;
    const opts = mediaOpts();
    const configuredAlpha = opts.customOpacity
      ? opts.opacity / 100
      : translucent
        ? Math.max(0.15, Math.min(0.95, Number(cardColors?.cardGlassOpacity ?? defOp) / 100))
        : 1;
    const vibrant = opts.vibrant;
    let isLightCard = false;
    let vars;
    if (vibrant) {
      // Modo Vibrante (opcional, desligado por padrao): mantem a transparencia configurada,
      // realca a cor da capa e inverte texto/botoes/barras para alto contraste quando o fundo e claro.
      const a = configuredAlpha;
      const isWhiteCover = s < 0.14 && (avgL > 0.48 || lightFrac > 0.34);
      if (isWhiteCover) {
        isLightCard = true;
        const wl = Math.min(0.96, Math.max(0.9, avgL + 0.24));
        vars = {
          bg: hsla(0, 0, wl, a),
          row: "rgba(0,0,0,.09)",
          "row-hover": "rgba(0,0,0,.16)",
          ctrl: "rgba(0,0,0,.22)",
          text: "#111116",
          muted: "rgba(17,17,22,.64)",
          line: "rgba(0,0,0,.12)",
          border: "rgba(255,255,255,.5)",
          accent: "#111116",
          "on-accent": "#fff",
        };
      } else if (s >= 0.14) {
        const vs = Math.min(0.95, Math.max(s * 1.45, 0.65));
        const vl = avgL > 0.66 ? Math.min(0.82, avgL + 0.04) : Math.max(0.28, Math.min(0.46, avgL * 0.98));
        // Amarelo/ciano/verde-claro percebem mais brilho visual que azul/roxo na mesma luminosidade HSL.
        const brightHue = h >= 42 && h <= 185;
        isLightCard = vl > (brightHue ? 0.5 : 0.6);
        vars = {
          bg: hsla(h, vs, vl, a),
          row: hsla(h, Math.min(0.95, vs * 0.92), isLightCard ? Math.max(0.18, vl - 0.12) : Math.min(0.62, vl + 0.11), a),
          "row-hover": hsla(h, Math.min(0.95, vs * 0.92), isLightCard ? Math.max(0.14, vl - 0.18) : Math.min(0.68, vl + 0.17), a),
          ctrl: isLightCard ? "rgba(0,0,0,.22)" : "rgba(255,255,255,.22)",
          text: isLightCard ? "#111116" : "#fff",
          muted: isLightCard ? "rgba(17,17,22,.66)" : "rgba(255,255,255,.78)",
          line: isLightCard ? "rgba(0,0,0,.12)" : "rgba(255,255,255,.16)",
          border: isLightCard ? "rgba(255,255,255,.42)" : "rgba(255,255,255,.22)",
          accent: isLightCard ? "#111116" : hsl(h, Math.min(0.98, vs + 0.06), 0.82),
          "on-accent": isLightCard ? "#fff" : hsl(h, vs, 0.18),
        };
      } else {
        const dl = Math.max(0.08, Math.min(0.22, avgL * 0.4));
        vars = {
          bg: hsla(0, 0, dl, a),
          row: hsla(0, 0, dl + 0.09, a),
          "row-hover": hsla(0, 0, dl + 0.15, a),
          ctrl: "rgba(255,255,255,.2)",
          text: "#fff",
          muted: "rgba(255,255,255,.68)",
          line: "rgba(255,255,255,.12)",
          border: "rgba(255,255,255,.16)",
          accent: "#f4f4f6",
          "on-accent": "#111116",
        };
      }
    } else if (theme.contains("theme-light")) {
      // Claro: fundo claro no tom da capa, texto escuro (respeitando transparencia propria se ativa).
      isLightCard = true;
      const a = configuredAlpha;
      const bg = hsla(h, sat(0.45), 0.92, a);
      vars = {
        bg,
        row: hsla(h, sat(0.4), 0.85, a),
        "row-hover": hsla(h, sat(0.4), 0.8, a),
        text: "#17171a",
        muted: "rgba(0,0,0,.56)",
        line: "rgba(0,0,0,.08)",
        border: "rgba(0,0,0,.1)",
        accent: hsl(h, s ? Math.min(Math.max(s, 0.4), 0.8) : 0, s ? 0.38 : 0.15),
        "on-accent": "#fff",
      };
    } else {
      // Escuro, Vidro e Vidro fosco (mantendo a transparencia configurada).
      const a = configuredAlpha;
      const bg = hsla(h, sat(0.55), 0.17, a);
      vars = {
        bg,
        row: hsla(h, sat(0.5), 0.25, a),
        "row-hover": hsla(h, sat(0.5), 0.31, a),
        text: "#fff",
        muted: "rgba(255,255,255,.66)",
        line: "rgba(255,255,255,.1)",
        border: "rgba(255,255,255,.12)",
        accent: hsl(h, s ? Math.min(Math.max(s, 0.35), 0.85) : 0, s ? 0.72 : 0.92),
        "on-accent": hsl(h, sat(0.55), 0.17),
      };
    }
    panel.classList.add("tinted");
    panel.classList.toggle("tinted-light", isLightCard);
    panel.style.cssText = Object.entries(vars)
      .map(([k, v]) => `--${k}:${v}`)
      .join(";");
  };
  img.src = art;
}

function rgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h * 60, s, l];
}

const hsl = (h, s, l) => `hsl(${h.toFixed(0)} ${(s * 100).toFixed(0)}% ${(l * 100).toFixed(0)}%)`;
const hsla = (h, s, l, a) => `hsl(${h.toFixed(0)} ${(s * 100).toFixed(0)}% ${(l * 100).toFixed(0)}% / ${a})`;

// ---------------------------------------------------------------------------
// CPU e memoria (cards separados): anel, grafico do ultimo minuto e os programas
// ---------------------------------------------------------------------------

const iconCache = new Map();
function exeIcon(path) {
  if (!iconCache.has(path)) iconCache.set(path, invoke("get_icon", { path }).catch(() => null));
  return iconCache.get(path);
}

// Historico (o card recebe "stats" mesmo fechado, entao o grafico ja abre preenchido).
const HIST = 60;
const cpuHist = [];
const memHist = [];
const netDlHist = [];
const netUlHist = [];

function spark(values, maxVal = 100) {
  const w = 300;
  const h = 56;
  if (values.length < 2) return `<svg class="c-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"></svg>`;
  const cap = Math.max(maxVal || 1, 1);
  const step = w / (HIST - 1);
  const x0 = w - (values.length - 1) * step;
  const pts = values.map((v, i) => `${(x0 + i * step).toFixed(1)},${(h - (Math.max(0, Math.min(cap, v)) / cap) * (h - 2) - 1).toFixed(1)}`);
  return (
    `<svg class="c-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">` +
    `<path class="area" d="M${x0.toFixed(1)},${h} L${pts.join(" L")} L${w},${h} Z"/>` +
    `<path class="line" d="M${pts.join(" L")}"/></svg>`
  );
}

function dualSpark(dl, ul, dlColor, ulColor) {
  const w = 300;
  const h = 58;
  const maxV = Math.max(1024, ...dl, ...ul) * 1.15;
  const mkPath = (arr) => {
    if (arr.length < 2) return null;
    const step = w / (HIST - 1);
    const x0 = w - (arr.length - 1) * step;
    const pts = arr.map((v, i) => `${(x0 + i * step).toFixed(1)},${(h - (Math.max(0, v) / maxV) * (h - 4) - 2).toFixed(1)}`);
    return { x0, pts };
  };
  const pDl = mkPath(dl);
  const pUl = mkPath(ul);
  let inner = "";
  if (pDl) {
    inner +=
      `<path d="M${pDl.x0.toFixed(1)},${h} L${pDl.pts.join(" L")} L${w},${h} Z" style="fill:color-mix(in srgb,${dlColor} 20%,transparent)"/>` +
      `<path class="line" d="M${pDl.pts.join(" L")}" style="stroke:${dlColor}"/>`;
  }
  if (pUl) {
    inner +=
      `<path d="M${pUl.x0.toFixed(1)},${h} L${pUl.pts.join(" L")} L${w},${h} Z" style="fill:color-mix(in srgb,${ulColor} 14%,transparent)"/>` +
      `<path class="line" d="M${pUl.pts.join(" L")}" style="stroke:${ulColor}"/>`;
  }
  return `<svg class="c-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">${inner}</svg>`;
}

function procRows(list, box, value, barPct) {
  box.innerHTML = "";
  for (const p of list) {
    const row = el(
      "div",
      "c-proc",
      `<span class="c-proc-ico"></span><span class="c-proc-name">${esc(p.name)}</span><span class="c-proc-mem">${value(p)}</span><button class="c-proc-kill" title="${esc(tr("Finalizar tarefa"))}">${fi("\uE711")}</button><span class="c-proc-bar"><span style="width:${barPct(p)}%"></span></span>`,
    );
    const killBtn = row.querySelector(".c-proc-kill");
    killBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!p.exe) return;
      row.classList.add("killing");
      invoke("kill_exe", { exe: p.exe }).catch(() => {});
    });
    box.appendChild(row);
    exeIcon(p.exe).then((url) => {
      if (url) row.querySelector(".c-proc-ico").innerHTML = `<img src="${url}" alt="" />`;
    });
  }
}

function usageCard({ glyph, title, ringCls, hist, value, warn, bad, sub, listTitle, procs, procValue, procPct }) {
  return {
    glyph,
    title,
    mount(body, foot) {
      const top = el("div", "c-usage");
      this.ring = ring(ringCls);
      this.sub = el("div", "c-usage-info");
      top.append(this.ring, this.sub);
      this.chart = el("div", "c-chart");
      this.list = el("div", "c-procs");
      // Lista nova a cada abertura: sem isso, reabrir o card mostrava a lista vazia.
      this.lastProcs = null;
      body.append(top, this.chart, el("div", "section", esc(tr(listTitle))), this.list);
      foot.appendChild(link("\uE9D9", "Gerenciador de Tarefas", "taskmgr"));
      foot.appendChild(link("\uE7F8", "Sobre o sistema", "system"));
      this.lastProcs = "";
      this.update();
    },
    update() {
      if (!cs) {
        this.list.innerHTML = `<div class="c-empty">${esc(tr("Carregando..."))}</div>`;
        return;
      }
      const v = value(cs);
      this.ring.set(v, null, warn, bad);
      this.sub.innerHTML = sub(cs);
      this.chart.innerHTML = spark(hist);
      const list = procs(cs);
      if (!list) {
        if (!this.lastProcs) this.list.innerHTML = `<div class="c-empty">${esc(tr("Carregando..."))}</div>`;
        return;
      }
      const key = JSON.stringify(list.map((p) => [p.exe, Math.round(procValue(p, true))]));
      if (key === this.lastProcs) return;
      this.lastProcs = key;
      procRows(list, this.list, (p) => procValue(p), (p) => procPct(p, list));
    },
  };
}

const cpuCard = usageCard({
  glyph: "\uE950",
  title: "Processador",
  hist: cpuHist,
  value: (s) => s.cpu,
  warn: 70,
  bad: 90,
  sub: (s) => {
    const parts = [];
    if (s.cpu_cores) parts.push(`${s.cpu_cores} ${tr("núcleos")}`);
    if (s.uptime) parts.push(`${tr("Ativo há")} ${fmtUptime(s.uptime)}`);
    return `<b>${Math.round(s.cpu)}%</b><small>${esc(parts.length ? parts.join(" · ") : tr("em uso agora"))}</small>`;
  },
  listTitle: "Usando mais CPU",
  procs: (s) => s.cpu_procs,
  procValue: (p, raw) => (raw ? p.cpu * 10 : `${p.cpu.toFixed(1)}%`),
  procPct: (p) => Math.min(100, p.cpu),
});

const ramCard = usageCard({
  glyph: "\uE964",
  title: "Memória",
  ringCls: "ram",
  hist: memHist,
  value: (s) => s.mem,
  warn: 75,
  bad: 90,
  sub: (s) =>
    s.total_mem
      ? `<b>${fmtBytes((s.total_mem * s.mem) / 100)}</b><small>${esc(
          tr("de {total} em uso", { total: fmtBytes(s.total_mem) }) + (s.avail_mem ? ` · ${fmtBytes(s.avail_mem)} ${tr("livres")}` : ""),
        )}</small>`
      : `<b>${s.mem}%</b><small>${esc(tr("em uso"))}</small>`,
  listTitle: "Usando mais memória",
  procs: (s) => s.procs,
  procValue: (p, raw) => (raw ? p.bytes / 1e6 : fmtBytes(p.bytes)),
  procPct: (p, list) => (p.bytes / Math.max(...list.map((x) => x.bytes), 1)) * 100,
});

// ---------------------------------------------------------------------------
// Configuracoes rapidas (botao com os sliders): atalhos e niveis num lugar so
// ---------------------------------------------------------------------------

const quickCard = {
  glyph: "\uE9E9",
  title: "Configurações rápidas",
  mount(body, foot) {
    this.grid = el("div", "c-qgrid");
    const tile = (id, glyph, name, onClick, more) => {
      const b = el("button", "c-qtile");
      b.innerHTML = `<span class="c-qtile-ico">${fi(glyph)}</span><span class="c-qtile-name">${esc(tr(name))}</span><span class="c-qtile-sub"></span>`;
      b.addEventListener("click", onClick);
      if (more) {
        const m = el("span", "c-qtile-more", fi("\uE76C"));
        m.title = tr("Mais opções");
        m.addEventListener("click", (e) => {
          e.stopPropagation();
          more();
        });
        b.appendChild(m);
      }
      this[id] = b;
      this.grid.appendChild(b);
    };
    const radio = (k) => async () => {
      const v = await invoke("radio_toggle", { kind: k }).catch(() => null);
      if (v != null) {
        radios = { ...radios, [k]: v };
        this.paint();
      }
    };
    // Setinha: troca este card pelo painel de Wi-Fi/Bluetooth, na mesma posicao.
    const panel = (k) => () => {
      kind = k;
      render();
      load(false).then(() => k === "wifi" && load(true));
    };
    const allowed = Array.isArray(wOpt("btn-quick").tiles) ? new Set(wOpt("btn-quick").tiles) : null;
    const maybeTile = (id, glyph, name, onClick, more) => {
      if (allowed && !allowed.has(id)) {
        this[id] = null;
        return;
      }
      tile(id, glyph, name, onClick, more);
    };
    maybeTile("wifi", "\uE701", "Wi-Fi", radio("wifi"), panel("wifi"));
    maybeTile("bt", "\uE702", "Bluetooth", radio("bluetooth"), panel("bluetooth"));
    maybeTile("hotspot", "\uE704", "Hotspot", () => shell("hotspot"));
    maybeTile("out", "\uE767", "Som", () => this.toggle("out", "out_muted"));
    maybeTile("mic", "\uE720", "Microfone", () => this.toggle("mic", "mic_muted"));
    maybeTile("night", "\uE708", "Luz noturna", () => shell("night_light"));
    maybeTile("dnd", "\uE708", "Não perturbe", async () => {
      const want = !this.dnd;
      this.dnd = want;
      this.paint();
      const got = await invoke("dnd_set", { on: want }).catch(() => null);
      if (got != null) {
        this.dnd = got;
        this.paint();
      }
    });
    maybeTile("awake", "\uE793", "Manter acordado", async () => {
      const got = await invoke("awake_toggle").catch(() => null);
      if (got != null) {
        this.awake = !!got;
        this.paint();
      }
    });
    maybeTile("screenshot", "\uF407", "Captura", () => shell("screenshot"));
    maybeTile("lock", "\uE72E", "Bloquear", () => shell("lock"));
    this.dnd = cs?.dnd ?? false;
    this.awake = false;
    invoke("dnd_get")
      .then((v) => {
        if (v != null && mountedCard === this) {
          this.dnd = v;
          this.paint();
        }
      })
      .catch(() => {});
    invoke("awake_get")
      .then((v) => {
        if (v != null && mountedCard === this) {
          this.awake = !!v;
          this.paint();
        }
      })
      .catch(() => {});
    body.appendChild(this.grid);

    const sendVol = throttled((v) => invoke("set_volume", { value: v }));
    this.vol = slider("\uE767", (v) => {
      if (cx?.audio) cx.audio = { ...cx.audio, volume: v, out_muted: false };
      sendVol(v);
      this.paint();
    });
    this.vol.ico.addEventListener("click", () => this.toggle("out", "out_muted"));
    const sendBright = throttled((v) => invoke("set_brightness", { value: v }));
    this.bright = slider("\uE706", (v) => {
      if (cx) cx.brightness = v;
      sendBright(v);
    });
    this.bright.ico.addEventListener("click", () => shell("display"));
    // Nivel da bateria (so em notebooks), como no rodape do painel do Windows.
    this.bat = el("button", "c-qbat");
    this.bat.title = tr("Energia e bateria");
    this.bat.addEventListener("click", () => shell("battery_settings"));
    body.append(this.vol.row, this.bright.row, this.bat);

    foot.appendChild(link("\uE713", "Todas as configurações", "win_settings"));
    foot.appendChild(link("\uE8A7", "Do Windows", "quick_settings"));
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
    if (cx?.radios) radios = cx.radios;
    this.paint();
  },
  paint() {
    const a = cx?.audio || {};
    const set = (b, on, sub, glyph, disabled) => {
      if (!b) return;
      b.classList.toggle("on", on);
      b.disabled = !!disabled;
      b.querySelector(".c-qtile-sub").textContent = tr(sub);
      if (glyph) b.querySelector(".c-qtile-ico").innerHTML = fi(glyph);
    };
    set(this.wifi, radios.wifi === true, radios.wifi == null ? "Indisponível" : radios.wifi ? "Ligado" : "Desligado", null, radios.wifi == null);
    set(this.bt, radios.bluetooth === true, radios.bluetooth == null ? "Indisponível" : radios.bluetooth ? "Ligado" : "Desligado", null, radios.bluetooth == null);
    set(this.hotspot, false, "Configurar");
    set(this.out, a.out_muted === false, a.out_muted == null ? "Sem saída" : a.out_muted ? "Mudo" : "Ativo", a.out_muted ? "\uE74F" : "\uE767", a.out_muted == null);
    set(this.mic, a.mic_muted === false, a.mic_muted == null ? "Sem microfone" : a.mic_muted ? "Mudo" : "Ativo", a.mic_muted ? "\uF781" : "\uE720", a.mic_muted == null);
    set(this.night, false, "Configurar");
    if (cs?.dnd != null) this.dnd = cs.dnd;
    set(this.dnd, this.dnd === true, this.dnd ? "Ligado" : "Desligado");
    set(this.awake, this.awake === true, this.awake ? "Tela ativa" : "Desligado");
    set(this.screenshot, false, "Win+Shift+S");
    set(this.lock, false, "Win+L");
    this.vol.set(a.out_muted == null ? null : (a.volume ?? null));
    this.vol.ico.innerHTML = fi(a.out_muted ? "\uE74F" : "\uE767");
    this.vol.row.classList.toggle("muted", a.out_muted === true);
    const b = cs?.battery;
    this.bat.hidden = !b;
    if (b) {
      const low = !b.charging && b.percent <= 15;
      this.bat.classList.toggle("bad", low);
      this.bat.innerHTML =
        `<span class="c-qbat-shape${b.charging ? " charging" : ""}"><span style="width:${Math.max(4, b.percent)}%"></span></span>` +
        `<b>${b.percent}%</b><small>${esc(tr(b.charging ? (b.percent >= 100 ? "Carga completa" : "Carregando") : low ? "Bateria baixa" : "Na bateria"))}</small>`;
    }
    this.bright.set(cx?.brightness ?? null);
    this.bright.row.title = cx?.brightness == null ? tr("Este monitor não permite ajustar o brilho (DDC/CI desligado?)") : "";
  },
};

// ---------------------------------------------------------------------------
// Notificacoes (as da central do Windows)
// ---------------------------------------------------------------------------

function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return tr("agora");
  if (s < 3600) return tr("{n} min", { n: Math.floor(s / 60) });
  if (s < 86400) return tr("{n} h", { n: Math.floor(s / 3600) });
  return new Date(ms).toLocaleDateString(LOCALE, { day: "numeric", month: "short" });
}

const notifCard = {
  glyph: "\uEA8F",
  title: "Notificações",
  mount(body, foot) {
    this.body = body;
    this.clear = el("button", "c-head-btn", esc(tr("Limpar")));
    this.clear.title = tr("Limpar tudo");
    this.clear.hidden = true;
    this.clear.addEventListener("click", async () => {
      await invoke("notif_clear").catch(() => {});
      this.load();
    });
    $("panel").querySelector(".head").insertBefore(this.clear, $("btn-refresh"));
    this.dndBtn = el("button", "icon-btn c-dnd", fi("&#xE708;"));
    this.dndBtn.addEventListener("click", async () => {
      const want = !this.dnd;
      this.setDnd(want);
      const got = await invoke("dnd_set", { on: want }).catch(() => null);
      if (got != null) this.setDnd(got);
    });
    $("panel").querySelector(".head").insertBefore(this.dndBtn, this.clear);
    this.setDnd(cs?.dnd ?? null);
    invoke("dnd_get").then((v) => v != null && kind === "notif" && this.setDnd(v)).catch(() => {});
    foot.appendChild(link("\uE713", "Configurações", "notif_settings"));
    foot.appendChild(link("\uE8A7", "Central do Windows", "notifications"));
    this.state = null;
    this.paint();
    this.load();
  },
  unmount() {
    this.clear?.remove();
    this.dndBtn?.remove();
  },
  /** "Nao perturbe": botao aceso e o aviso no topo da lista. */
  setDnd(on) {
    if (on == null) {
      this.dndBtn.hidden = true;
      return;
    }
    const changed = this.dnd !== on;
    this.dnd = on;
    this.dndBtn.hidden = false;
    this.dndBtn.classList.toggle("on", on);
    this.dndBtn.title = tr(on ? "Não perturbe: ligado (clique para desligar)" : "Não perturbe: desligado (clique para ligar)");
    if (changed && this.state) this.paint();
  },
  async load() {
    const s = await invoke("notif_list").catch(() => null);
    if (kind !== "notif") return;
    this.state = s || { allowed: false, items: [] };
    this.paint();
  },
  update() {
    // A cada ~3 s chega a contagem: se mudou, recarrega a lista.
    if (this.state && cs?.notif_count != null && cs.notif_count !== this.state.items.length) this.load();
  },
  paint() {
    const body = this.body;
    body.innerHTML = "";
    const s = this.state;
    this.clear.hidden = !s?.items?.length;
    if (this.dnd) {
      body.appendChild(el("div", "c-dnd-note", fi("&#xE708;") + esc(tr("Não perturbe ligado: os avisos não aparecem na tela, mas continuam chegando aqui."))));
    }
    if (!s) return body.appendChild(notice("\uEA8F", "Carregando..."));
    if (!s.allowed) {
      return body.appendChild(
        notice("\uEA8F", "O Windows bloqueou o acesso às <strong>notificações</strong> para apps.", [
          ["Permitir acesso", "notif_privacy", true],
          ["Central do Windows", "notifications"],
        ]),
      );
    }
    if (!s.items.length) return body.appendChild(notice("\uE73E", "Nenhuma notificação nova."));
    // Agrupadas por app, na ordem da mais nova.
    const groups = new Map();
    for (const n of s.items) {
      const k = n.aumid || n.app;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(n);
    }
    for (const list of groups.values()) {
      const first = list[0];
      const g = el("div", "c-ngroup");
      g.innerHTML =
        `<div class="c-napp">${first.icon ? `<img src="${first.icon}" alt="" />` : `<span class="c-nletter">${esc((first.app || "?").charAt(0))}</span>`}` +
        `<span>${esc(first.app || tr("Aplicativo"))}</span></div>`;
      for (const n of list) {
        const item = el(
          "div",
          "c-notif",
          `<div class="c-ntop"><b>${esc(n.title || first.app)}</b><small>${esc(ago(n.time))}</small></div>` + (n.body ? `<p>${esc(n.body)}</p>` : ""),
        );
        item.title = tr("Abrir a janela do app");
        item.addEventListener("click", () => {
          invoke("notif_open", { aumid: n.aumid, app: first.app || null, title: n.title || null });
          invoke("notif_dismiss", { id: n.id });
          hide();
        });
        const x = el("button", "c-nclose", fi("\uE711"));
        x.title = tr("Dispensar");
        x.addEventListener("click", async (e) => {
          e.stopPropagation();
          this.state.items = this.state.items.filter((i) => i.id !== n.id);
          this.paint();
          await invoke("notif_dismiss", { id: n.id }).catch(() => {});
        });
        item.appendChild(x);
        g.appendChild(item);
      }
      body.appendChild(g);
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
// Dispositivos: a bateria do mouse, teclado, fones... (clique no widget "Dispositivos").
// Mesma lista do widget: aparelhos Logitech (receptor ou cabo) e Bluetooth que informam a
// bateria (src-tauri/src/devices.rs).
// ---------------------------------------------------------------------------

const devicesCard = {
  glyph: "\uE772",
  title: "Dispositivos",
  mount(body, foot) {
    this.list = el("div", "c-devtiles");
    body.appendChild(this.list);
    foot.appendChild(link("\uE713", "Bluetooth e dispositivos", "bluetooth_menu"));
    this.update();
  },
  update() {
    const list = cx?.devices || [];
    this.list.innerHTML = "";
    if (!list.length) {
      this.list.innerHTML = `<div class="c-empty">${esc(tr("Nenhum aparelho com bateria encontrado."))}</div>`;
      return;
    }
    // Um bloco por aparelho, como o do mouse na barra: anel da bateria em volta do icone e a
    // porcentagem embaixo (o icone muda pelo tipo: headset, mouse, teclado, controle...).
    const c = 2 * Math.PI * 15.5;
    for (const d of list) {
      const pct = d.percent ?? LEVEL_PERCENT[d.level] ?? 0;
      const tone = d.charging ? "" : d.percent == null && d.level == null ? "" : pct <= 15 ? "bad" : pct <= 30 ? "warn" : "";
      const state = d.charging
        ? pct >= 100
          ? "Carga completa"
          : "Carregando"
        : d.stale
          ? d.percent == null
            ? "Desligado ou em repouso"
            : "Em repouso (última leitura)"
          : d.percent == null && d.level == null
            ? "Bateria ainda não informada"
            : "Conectado";
      const val = d.percent != null ? `${d.percent}%` : "–";
      const tile = el(
        "div",
        `c-devtile${d.stale ? " stale" : ""}${tone ? ` ${tone}` : ""}`,
        `<span class="c-devtile-ring"><svg viewBox="0 0 36 36"><circle class="bg" cx="18" cy="18" r="15.5"/>` +
          `<circle class="fg" cx="18" cy="18" r="15.5" style="stroke-dasharray:${(pct / 100) * c} ${c}"/></svg>` +
          `${fi(DEV_GLYPH[d.kind] || DEV_GLYPH.other)}</span>` +
          `<b class="c-devtile-val">${d.charging ? fi("\uE945") : ""}${val}</b>` +
          `<small class="c-devtile-name">${esc(d.name)}</small>`,
      );
      tile.title = `${d.name}: ${val} · ${tr(state)}`;
      this.list.appendChild(tile);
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
    this.timer = setInterval(() => {
      // Fechou ou trocou de card: para (ao abrir de novo o card monta outro relogio).
      if (kind !== "clock" || $("panel").classList.contains("off")) clearInterval(this.timer);
      else this.tick();
    }, 1000);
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
    const firstDay = wOpt("clock").firstDay === 1 ? 1 : 0; // 0 = domingo, 1 = segunda
    const base = new Date(2024, 0, 7 + firstDay);
    for (let i = 0; i < 7; i++) {
      const d = new Date(base);
      d.setDate(base.getDate() + i);
      grid.appendChild(el("span", "c-cal-wd", esc(d.toLocaleDateString(LOCALE, { weekday: "narrow" }))));
    }
    const offset = (m.getDay() - firstDay + 7) % 7;
    const start = new Date(m.getFullYear(), m.getMonth(), 1 - offset);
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
      const toF = wOpt("clock").tempUnit === "f";
      const deg = (t) => Math.round(toF ? (t * 9) / 5 + 32 : t);
      const unit = toF ? "°F" : "°";
      const days = d.daily.time
        .slice(1, 5)
        .map((t, i) => {
          const day = new Date(`${t}T12:00`);
          return `<div class="c-wday"><small>${esc(day.toLocaleDateString(LOCALE, { weekday: "short" }).replace(".", ""))}</small><span>${WEATHER_GLYPH(d.daily.weather_code[i + 1])}</span><small><b>${deg(d.daily.temperature_2m_max[i + 1])}°</b> ${deg(d.daily.temperature_2m_min[i + 1])}°</small></div>`;
        })
        .join("");
      this.weather.innerHTML =
        `<div class="c-wnow"><span class="c-wico">${WEATHER_GLYPH(c.weather_code, c.is_day === 1)}</span>` +
        `<span><b>${deg(c.temperature_2m)}${unit}</b><small>${esc(tr(WEATHER_TEXT(c.weather_code)))} · ${deg(d.daily.temperature_2m_max[0])}° / ${deg(d.daily.temperature_2m_min[0])}°</small></span></div>` +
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

// ---------------------------------------------------------------------------
// Rede (download/upload em tempo real, grafico duplo e totais da sessao)
// ---------------------------------------------------------------------------

const netCard = {
  glyph: "\uE968",
  title: "Rede",
  mount(body, foot) {
    this.iface = el("div", "c-net-iface");
    this.rates = el("div", "c-net-rates");
    this.chart = el("div", "c-chart");
    this.totals = el("div", "c-net-totals");
    body.append(this.iface, this.rates, this.chart, this.totals);
    foot.appendChild(link("\uE713", "Configurações de rede", "network"));
    foot.appendChild(link("\uE9D9", "Gerenciador de Tarefas", "taskmgr"));
    this.update();
  },
  update() {
    const n = cs?.net;
    const wn = wOpt("net");
    const bits = wn.unit === "bits";
    const dlCol = wn.dlColor || "#3ccf6e";
    const ulCol = wn.ulColor || "#4fc3f7";
    if (!n) {
      this.iface.textContent = tr("Medindo tráfego de rede...");
      this.rates.innerHTML = "";
      this.chart.innerHTML = "";
      this.totals.innerHTML = "";
      return;
    }
    this.iface.innerHTML = `${fi("\uE839")} <span>${esc(n.interface || tr("Conexão ativa"))}</span>`;
    this.rates.innerHTML =
      `<div class="c-net-box"><span class="c-net-dot" style="background:${dlCol}"></span><div><small>${esc(tr("Download"))}</small><b>${esc(fmtRate(n.rx_bps, bits))}</b></div></div>` +
      `<div class="c-net-box"><span class="c-net-dot" style="background:${ulCol}"></span><div><small>${esc(tr("Upload"))}</small><b>${esc(fmtRate(n.tx_bps, bits))}</b></div></div>`;
    this.chart.innerHTML = dualSpark(netDlHist, netUlHist, dlCol, ulCol);
    this.totals.innerHTML =
      `<span>${esc(tr("Sessão:"))} ↓ <b>${esc(fmtNetBytes(n.rx_total))}</b></span>` +
      `<span>↑ <b>${esc(fmtNetBytes(n.tx_total))}</b></span>`;
  },
};

// ---------------------------------------------------------------------------
// Armazenamento / Discos
// ---------------------------------------------------------------------------

const diskCard = {
  glyph: "\uEDA2",
  title: "Armazenamento",
  mount(body, foot) {
    this.list = el("div", "c-disks");
    body.appendChild(this.list);
    foot.appendChild(link("\uE8B7", "Explorador de Arquivos", "explorer"));
    foot.appendChild(link("\uEDA2", "Gerenciamento de Disco", "disk_management"));
    this.paint(cs?.disks);
    return invoke("get_disks")
      .then((d) => {
        if (mountedCard !== this) return;
        cs = { ...(cs || {}), disks: d };
        this.paint(d);
      })
      .catch(() => {});
  },
  update() {
    if (cs?.disks) this.paint(cs.disks);
  },
  paint(list) {
    if (!list) {
      this.list.innerHTML = `<div class="c-empty">${esc(tr("Carregando..."))}</div>`;
      return;
    }
    if (!list.length) {
      this.list.innerHTML = `<div class="c-empty">${esc(tr("Nenhum disco encontrado."))}</div>`;
      return;
    }
    const wd = wOpt("disk");
    const warn = wd.warn ?? 80;
    const bad = wd.bad ?? 92;
    this.list.innerHTML = "";
    for (const d of list) {
      const cls = d.used_pct >= bad ? "bad" : d.used_pct >= warn ? "warn" : "";
      const row = el("button", "c-disk");
      row.title = tr("Abrir {drive} no Explorador", { drive: d.drive });
      row.innerHTML =
        `<span class="item-ico">${fi(d.removable ? "\uE88E" : "\uEDA2")}</span>` +
        `<div class="c-disk-body">` +
        `<div class="c-disk-top"><b>${esc(d.drive)} ${esc(d.label || tr("Disco local"))}</b><span class="c-disk-pct ${cls}">${d.used_pct}%</span></div>` +
        `<div class="c-disk-bar"><span class="${cls}" style="width:${d.used_pct}%"></span></div>` +
        `<div class="c-disk-sub">${esc(tr("{free} livres de {total}", { free: fmtBytes(d.free), total: fmtBytes(d.total) }))}</div>` +
        `</div>`;
      row.addEventListener("click", () => {
        invoke("open_drive", { drive: d.drive }).catch(() => {});
        hide();
      });
      this.list.appendChild(row);
    }
  },
};

// ---------------------------------------------------------------------------
// Brilho (slider amplo + predefinicoes rapidas + Luz noturna)
// ---------------------------------------------------------------------------

const brightCard = {
  glyph: "\uE706",
  title: "Brilho",
  mount(body, foot) {
    const send = throttled((v) => invoke("set_brightness", { value: v }));
    this.s = slider("\uE706", (v) => {
      if (cx) cx.brightness = v;
      send(v);
      this.paintPresets(v);
    });
    this.presets = el("div", "c-presets");
    for (const p of [25, 50, 75, 100]) {
      const b = el("button", "c-preset", `${p}%`);
      b.dataset.v = p;
      b.addEventListener("click", () => {
        if (cx?.brightness == null) return;
        cx.brightness = p;
        this.s.set(p);
        this.paintPresets(p);
        send(p);
      });
      this.presets.appendChild(b);
    }
    this.note = el("div", "c-empty", esc(tr("Este monitor não permite ajustar o brilho (DDC/CI desligado?)")));
    this.note.hidden = true;
    const night = el("button", "c-row-btn", `${fi("\uE708")}<span>${esc(tr("Luz noturna"))}</span>${fi("\uE76C")}`);
    night.addEventListener("click", () => shell("night_light"));
    body.append(this.s.row, this.presets, this.note, night);
    foot.appendChild(link("\uE7F4", "Configurações de tela", "display"));
    this.update();
  },
  update() {
    const v = cx?.brightness ?? null;
    this.s.set(v);
    this.note.hidden = v != null;
    for (const b of this.presets.children) b.disabled = v == null;
    this.paintPresets(v);
  },
  paintPresets(v) {
    for (const b of this.presets.children) {
      b.classList.toggle("on", v != null && Math.abs(v - Number(b.dataset.v)) <= 3);
    }
  },
};

// ---------------------------------------------------------------------------
// App em foco (acoes rapidas da janela ativa no monitor)
// ---------------------------------------------------------------------------

const focusCard = {
  glyph: "\uE737",
  title: "App em foco",
  mount(body) {
    this.body = body;
    return this.load();
  },
  update() {},
  async load() {
    const key = localStorage.getItem("focusCardKey");
    if (!key) {
      this.body.innerHTML = `<div class="c-empty">${esc(tr("Nenhum app em foco agora."))}</div>`;
      return;
    }
    const info = await invoke("get_tile_info", { key }).catch(() => null);
    if (mountedCard !== this) return;
    if (!info) {
      this.body.innerHTML = `<div class="c-empty">${esc(tr("Nenhum app em foco agora."))}</div>`;
      return;
    }
    this.paint(info);
  },
  paint(info) {
    this.body.innerHTML = "";
    const head = el("div", "c-focus-head");
    const ico = el("span", "c-focus-ico", esc((info.name || "?").charAt(0).toUpperCase()));
    const src = info.icon_path || info.exe;
    if (src) {
      exeIcon(src).then((url) => {
        if (url) ico.innerHTML = `<img src="${url}" alt="">`;
      });
    }
    const stats = [];
    if (info.mem_bytes != null) stats.push(fmtBytes(info.mem_bytes));
    if (info.cpu_pct != null) stats.push(`CPU ${info.cpu_pct.toFixed(1)}%`);
    if (info.count > 1) stats.push(`${info.count} ${tr("janelas")}`);
    const meta = el(
      "div",
      "c-focus-meta",
      `<b>${esc(info.name)}</b><small>${esc(stats.join(" · ") || tr("Em execução"))}</small>`,
    );
    head.append(ico, meta);
    this.body.appendChild(head);

    const grid = el("div", "c-tool-grid");
    const act = (glyph, label, action, opts = {}) => {
      const b = el("button", `c-tool-btn${opts.on ? " on" : ""}${opts.danger ? " danger" : ""}`);
      b.innerHTML = `${fi(glyph)}<span>${esc(tr(label))}</span>`;
      b.addEventListener("click", async () => {
        await invoke("tile_action", { key: info.key, action }).catch(() => {});
        if (action === "toggle_topmost" || action === "pin" || action === "unpin") {
          setTimeout(() => mountedCard === this && this.load(), 120);
        } else {
          hide();
        }
      });
      grid.appendChild(b);
    };
    if (info.running) {
      act("\uE718", "Sempre no topo", "toggle_topmost", { on: info.topmost });
      act(info.maximized ? "\uE923" : "\uE922", info.maximized ? "Restaurar" : "Maximizar", info.maximized ? "restore" : "maximize");
      act("\uE921", "Minimizar", "minimize");
    }
    if (info.exe) act("\uE8A7", "Nova janela", "new_window");
    if (info.can_open_location) act("\uE8B7", "Abrir local", "open_location");
    if (info.can_run_admin) act("\uEA18", "Como admin", "run_admin");
    act(info.pinned ? "\uE77A" : "\uE840", info.pinned ? "Desafixar" : "Fixar no dock", info.pinned ? "unpin" : "pin");
    if (info.count > 1) act("\uE7C4", "Trazer todas", "bring_all");
    this.body.appendChild(grid);

    if (info.running || info.bg_running) {
      const dangerRow = el("div", "c-focus-danger");
      if (info.running) {
        const closeBtn = el("button", "btn", `${fi("\uE711")} ${esc(tr(info.count > 1 ? "Fechar janelas" : "Fechar janela"))}`);
        closeBtn.addEventListener("click", () => {
          invoke("tile_action", { key: info.key, action: "close" }).catch(() => {});
          hide();
        });
        dangerRow.appendChild(closeBtn);
      }
      const killBtn = el("button", "btn c-btn-danger", `${fi("\uE894")} ${esc(tr("Finalizar tarefa"))}`);
      killBtn.addEventListener("click", () => {
        invoke("tile_action", { key: info.key, action: "kill" }).catch(() => {});
        hide();
      });
      dangerRow.appendChild(killBtn);
      this.body.appendChild(dangerRow);
    }
  },
};

// ---------------------------------------------------------------------------
// Temporizador / Pomodoro e Cronometro
// ---------------------------------------------------------------------------

const TIMER_KEY = "taskdockTimer";
function readTimer() {
  try {
    return JSON.parse(localStorage.getItem(TIMER_KEY)) || null;
  } catch {
    return null;
  }
}
function saveTimer(state) {
  if (state) localStorage.setItem(TIMER_KEY, JSON.stringify(state));
  else localStorage.removeItem(TIMER_KEY);
  emit("timer-sync").catch(() => {});
}
function fmtClockTimer(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const timerCard = {
  glyph: "\uE916",
  title: "Temporizador",
  mount(body) {
    const saved = readTimer();
    this.mode = saved?.mode || "timer";
    this.totalMs = saved?.totalMs || (wOpt("timer").pomodoroMin || 25) * 60000;
    const tabs = el("div", "c-tabs");
    this.tabTimer = el("button", "c-tab", esc(tr("Temporizador")));
    this.tabSw = el("button", "c-tab", esc(tr("Cronômetro")));
    this.tabTimer.addEventListener("click", () => this.switchMode("timer"));
    this.tabSw.addEventListener("click", () => this.switchMode("stopwatch"));
    tabs.append(this.tabTimer, this.tabSw);

    this.display = el("div", "c-timer-val", "25:00");
    this.barWrap = el("div", "c-timer-bar", "<span></span>");
    this.presets = el("div", "c-presets");
    for (const min of [5, 15, 25, 45]) {
      const b = el("button", "c-preset", `${min}m`);
      b.dataset.min = min;
      b.addEventListener("click", () => {
        this.totalMs = min * 60000;
        saveTimer({ mode: "timer", running: false, paused: false, totalMs: this.totalMs, remainingMs: this.totalMs });
        this.paint();
      });
      this.presets.appendChild(b);
    }
    const custom = el("input", "c-timer-custom");
    custom.type = "number";
    custom.min = 1;
    custom.max = 240;
    custom.placeholder = tr("Min");
    custom.title = tr("Minutos personalizados");
    custom.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const m = Math.max(1, Math.min(240, Math.round(Number(custom.value) || 0)));
      if (!m) return;
      this.totalMs = m * 60000;
      custom.value = "";
      saveTimer({ mode: "timer", running: false, paused: false, totalMs: this.totalMs, remainingMs: this.totalMs });
      this.paint();
    });
    this.presets.appendChild(custom);

    const ctrls = el("div", "c-timer-ctrls");
    this.btnMain = el("button", "btn primary", esc(tr("Iniciar")));
    this.btnMain.addEventListener("click", () => this.toggle());
    this.btnReset = el("button", "btn", esc(tr("Zerar")));
    this.btnReset.addEventListener("click", () => this.reset());
    ctrls.append(this.btnMain, this.btnReset);

    body.append(tabs, this.display, this.barWrap, this.presets, ctrls);
    this.paint();
    clearInterval(this.iv);
    this.iv = setInterval(() => {
      if (mountedCard !== this || $("panel").classList.contains("off")) return clearInterval(this.iv);
      this.paint();
    }, 250);
  },
  unmount() {
    clearInterval(this.iv);
  },
  update() {},
  switchMode(m) {
    if (this.mode === m) return;
    this.mode = m;
    const cur = readTimer();
    if (!cur?.running) {
      saveTimer(
        m === "stopwatch"
          ? { mode: "stopwatch", running: false, paused: false, elapsedMs: 0 }
          : { mode: "timer", running: false, paused: false, totalMs: this.totalMs, remainingMs: this.totalMs },
      );
    }
    this.paint();
  },
  toggle() {
    const now = Date.now();
    const cur = readTimer();
    if (this.mode === "stopwatch") {
      if (cur?.mode === "stopwatch" && cur.running) {
        const elapsedMs = (cur.elapsedMs || 0) + (now - cur.startedAt);
        saveTimer({ mode: "stopwatch", running: false, paused: true, elapsedMs });
      } else {
        const elapsedMs = cur?.mode === "stopwatch" ? cur.elapsedMs || 0 : 0;
        saveTimer({ mode: "stopwatch", running: true, paused: false, elapsedMs, startedAt: now });
      }
    } else {
      if (cur?.mode === "timer" && cur.running) {
        const remainingMs = Math.max(0, cur.endAt - now);
        if (cur.dndOwned) invoke("dnd_set", { on: false }).catch(() => {});
        saveTimer({ mode: "timer", running: false, paused: true, totalMs: cur.totalMs || this.totalMs, remainingMs, dndOwned: false });
      } else {
        const rem = cur?.mode === "timer" && cur.remainingMs > 0 ? cur.remainingMs : this.totalMs;
        const tot = cur?.mode === "timer" && cur.totalMs ? cur.totalMs : this.totalMs;
        const wantDnd = wOpt("timer").autoDnd === true;
        if (wantDnd) invoke("dnd_set", { on: true }).catch(() => {});
        saveTimer({ mode: "timer", running: true, paused: false, totalMs: tot, remainingMs: rem, endAt: now + rem, dndOwned: wantDnd });
      }
    }
    this.paint();
  },
  reset() {
    const cur = readTimer();
    if (cur?.dndOwned) invoke("dnd_set", { on: false }).catch(() => {});
    saveTimer(
      this.mode === "stopwatch"
        ? { mode: "stopwatch", running: false, paused: false, elapsedMs: 0 }
        : { mode: "timer", running: false, paused: false, totalMs: this.totalMs, remainingMs: this.totalMs, dndOwned: false },
    );
    this.paint();
  },
  paint() {
    const cur = readTimer();
    if (cur?.running) this.mode = cur.mode || "timer";
    const isSw = this.mode === "stopwatch";
    this.tabTimer.classList.toggle("on", !isSw);
    this.tabSw.classList.toggle("on", isSw);
    this.presets.hidden = isSw;
    this.barWrap.hidden = isSw;

    const now = Date.now();
    let sec = 0;
    let running = false;
    if (isSw) {
      running = cur?.mode === "stopwatch" && cur.running;
      const ms = (cur?.mode === "stopwatch" ? cur.elapsedMs || 0 : 0) + (running ? now - cur.startedAt : 0);
      sec = Math.floor(ms / 1000);
    } else {
      running = cur?.mode === "timer" && cur.running;
      const tot = cur?.mode === "timer" && cur.totalMs ? cur.totalMs : this.totalMs;
      const rem = running ? Math.max(0, cur.endAt - now) : cur?.mode === "timer" && cur.remainingMs != null ? cur.remainingMs : this.totalMs;
      sec = Math.ceil(rem / 1000);
      const pct = tot > 0 ? Math.max(0, Math.min(100, (rem / tot) * 100)) : 0;
      this.barWrap.firstChild.style.width = `${pct.toFixed(1)}%`;
      for (const b of this.presets.querySelectorAll(".c-preset")) {
        b.classList.toggle("on", Number(b.dataset.min) * 60000 === tot);
      }
    }
    this.display.textContent = fmtClockTimer(sec);
    this.btnMain.textContent = tr(running ? "Pausar" : cur?.paused ? "Retomar" : "Iniciar");
  },
};

// ---------------------------------------------------------------------------
// Notas rapidas (checklist de tarefas + rascunho livre)
// ---------------------------------------------------------------------------

const NOTES_KEY = "taskdockNotes";
function readNotes() {
  try {
    const d = JSON.parse(localStorage.getItem(NOTES_KEY));
    if (d && typeof d === "object") return { tasks: Array.isArray(d.tasks) ? d.tasks : [], scratch: String(d.scratch || "") };
  } catch {}
  return { tasks: [], scratch: "" };
}
function saveNotes(data) {
  localStorage.setItem(NOTES_KEY, JSON.stringify(data));
  emit("notes-sync").catch(() => {});
}

const notesCard = {
  glyph: "\uE70B",
  title: "Notas rápidas",
  mount(body) {
    this.tab = "tasks";
    this.data = readNotes();
    const tabs = el("div", "c-tabs");
    this.tabTasks = el("button", "c-tab on", esc(tr("Tarefas")));
    this.tabScratch = el("button", "c-tab", esc(tr("Rascunho")));
    this.tabTasks.addEventListener("click", () => {
      this.tab = "tasks";
      this.paint();
    });
    this.tabScratch.addEventListener("click", () => {
      this.tab = "scratch";
      this.paint();
    });
    tabs.append(this.tabTasks, this.tabScratch);

    this.tasksBox = el("div", "c-notes-pane");
    this.addForm = el("div", "c-note-add");
    this.addInput = el("input");
    this.addInput.type = "text";
    this.addInput.placeholder = tr("Nova tarefa... (Enter)");
    this.addInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") this.addTask();
    });
    const addBtn = el("button", "btn primary", fi("\uE710"));
    addBtn.title = tr("Adicionar");
    addBtn.addEventListener("click", () => this.addTask());
    this.addForm.append(this.addInput, addBtn);
    this.list = el("div", "c-task-list");
    this.taskFoot = el("div", "c-task-foot");
    this.tasksBox.append(this.addForm, this.list, this.taskFoot);

    this.scratchBox = el("div", "c-notes-pane");
    this.area = el("textarea", "c-scratch");
    this.area.placeholder = tr("Escreva anotações rápidas aqui...");
    this.area.value = this.data.scratch;
    this.area.addEventListener("input", () => {
      this.data.scratch = this.area.value;
      saveNotes(this.data);
    });
    this.scratchBox.appendChild(this.area);

    body.append(tabs, this.tasksBox, this.scratchBox);
    this.paint();
  },
  update() {},
  addTask() {
    const text = this.addInput.value.trim();
    if (!text) return;
    this.data.tasks.unshift({ id: Date.now() + Math.random(), text, done: false });
    this.addInput.value = "";
    saveNotes(this.data);
    this.paint();
  },
  paint() {
    const isTasks = this.tab === "tasks";
    this.tabTasks.classList.toggle("on", isTasks);
    this.tabScratch.classList.toggle("on", !isTasks);
    this.tasksBox.hidden = !isTasks;
    this.scratchBox.hidden = isTasks;
    if (!isTasks) return;

    this.list.innerHTML = "";
    if (!this.data.tasks.length) {
      this.list.innerHTML = `<div class="c-empty">${esc(tr("Nenhuma tarefa ainda."))}</div>`;
    } else {
      for (const t of this.data.tasks) {
        const row = el("div", `c-task${t.done ? " done" : ""}`);
        const chk = el("input");
        chk.type = "checkbox";
        chk.checked = !!t.done;
        chk.addEventListener("change", () => {
          t.done = chk.checked;
          saveNotes(this.data);
          this.paint();
        });
        const txt = el("span", "c-task-txt", esc(t.text));
        txt.addEventListener("click", () => {
          t.done = !t.done;
          saveNotes(this.data);
          this.paint();
        });
        const del = el("button", "c-task-del", fi("\uE711"));
        del.title = tr("Remover");
        del.addEventListener("click", () => {
          this.data.tasks = this.data.tasks.filter((x) => x.id !== t.id);
          saveNotes(this.data);
          this.paint();
        });
        row.append(chk, txt, del);
        this.list.appendChild(row);
      }
    }
    const pending = this.data.tasks.filter((x) => !x.done).length;
    const doneCount = this.data.tasks.length - pending;
    this.taskFoot.innerHTML = "";
    const count = el("span", "", esc(tr("{n} pendentes", { n: pending })));
    this.taskFoot.appendChild(count);
    if (doneCount > 0) {
      const clr = el("button", "c-head-btn", esc(tr("Limpar concluídas")));
      clr.addEventListener("click", () => {
        this.data.tasks = this.data.tasks.filter((x) => !x.done);
        saveNotes(this.data);
        this.paint();
      });
      this.taskFoot.appendChild(clr);
    }
  },
};

// ---------------------------------------------------------------------------
// Ferramentas rapidas do Windows
// ---------------------------------------------------------------------------

const toolsCard = {
  glyph: "\uEC7A",
  title: "Ferramentas",
  mount(body) {
    const grid = el("div", "c-tool-grid");
    const items = [
      ["\uEF3C", "Conta-gotas (#HEX)", "pick_color"],
      ["\uE793", "Manter acordado", "awake"],
      ["\uE721", "Busca rápida", "launcher"],
      ["\uF0E3", "Área de transf.", "clipboard"],
      ["\uF407", "Captura de tela", "screenshot"],
      ["\uE76E", "Emojis", "emoji"],
      ["\uE8EF", "Calculadora", "calculator"],
      ["\uE756", "Terminal", "terminal"],
      ["\uEA18", "Terminal (Admin)", "terminal_admin"],
      ["\uE9D9", "Ger. de Tarefas", "taskmgr"],
    ];
    this.awakeBtn = null;
    for (const [g, label, action] of items) {
      const b = el("button", "c-tool-btn", `${fi(g)}<span>${esc(tr(label))}</span>`);
      if (action === "awake") this.awakeBtn = b;
      b.addEventListener("click", async () => {
        if (action === "clipboard") switchCard("clipboard");
        else if (action === "launcher") switchCard("launcher");
        else if (action === "pick_color") {
          hide();
          invoke("pick_color").catch(() => {});
        } else if (action === "awake") {
          const on = await invoke("awake_toggle").catch(() => null);
          if (on != null && this.awakeBtn) this.awakeBtn.classList.toggle("on", !!on);
        } else shell(action);
      });
      grid.appendChild(b);
    }
    invoke("awake_get")
      .then((on) => {
        if (mountedCard === this && this.awakeBtn) this.awakeBtn.classList.toggle("on", !!on);
      })
      .catch(() => {});
    body.appendChild(grid);
  },
  update() {},
};

// ---------------------------------------------------------------------------
// Area de transferencia propria (Win+V do taskdock)
// ---------------------------------------------------------------------------

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const HTTP_URL_RE = /^https?:\/\/\S+$/i;

const clipboardCard = {
  glyph: "\uF0E3",
  title: "Área de transferência",
  mount(body) {
    this.items = [];
    this.filter = "all"; // "all" | "pinned" | "image"
    this.query = "";
    this.selIdx = 0;

    this.addBtn = el("button", "c-head-btn", `${fi("\uE710")} ${esc(tr("Snippet"))}`);
    this.addBtn.title = tr("Adicionar texto fixado (e-mail, PIX, comando)");
    this.addBtn.addEventListener("click", () => {
      this.addWrap.hidden = !this.addWrap.hidden;
      if (!this.addWrap.hidden) setTimeout(() => this.addInput.focus(), 20);
    });
    $("panel").querySelector(".head").insertBefore(this.addBtn, $("btn-refresh"));

    this.clearBtn = el("button", "c-head-btn", esc(tr("Limpar")));
    this.clearBtn.title = tr("Limpar itens não fixados");
    this.clearBtn.hidden = true;
    this.clearBtn.addEventListener("click", async () => {
      this.items = (await invoke("clipboard_clear").catch(() => null)) || [];
      this.paint();
    });
    $("panel").querySelector(".head").insertBefore(this.clearBtn, $("btn-refresh"));

    this.addWrap = el("div", "c-note-add c-clip-add");
    this.addWrap.hidden = true;
    this.addInput = el("input");
    this.addInput.type = "text";
    this.addInput.placeholder = tr("Novo snippet fixado... (Enter para salvar)");
    const saveSnippet = async () => {
      const txt = this.addInput.value.trim();
      if (!txt) return;
      const next = await invoke("clipboard_add_text", { text: txt }).catch(() => null);
      if (Array.isArray(next)) {
        this.items = next;
        this.addInput.value = "";
        this.addWrap.hidden = true;
        this.paint();
      }
    };
    this.addInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        saveSnippet();
      } else if (e.key === "Escape") {
        e.stopPropagation();
        this.addWrap.hidden = true;
      }
    });
    const saveBtn = el("button", "btn primary", fi("\uE73E"));
    saveBtn.title = tr("Salvar");
    saveBtn.addEventListener("click", saveSnippet);
    this.addWrap.append(this.addInput, saveBtn);

    const searchWrap = el("div", "c-clip-search", fi("\uE721"));
    this.search = el("input");
    this.search.type = "search";
    this.search.placeholder = tr("Buscar no histórico... (Enter para colar)");
    this.search.addEventListener("input", () => {
      this.query = this.search.value.trim().toLowerCase();
      this.selIdx = 0;
      this.paint();
    });
    searchWrap.appendChild(this.search);

    const tabs = el("div", "c-tabs c-clip-tabs");
    this.tabBtns = [
      ["all", "Tudo"],
      ["pinned", "Fixados"],
      ["image", "Imagens"],
    ].map(([id, label]) => {
      const b = el("button", `c-tab${id === "all" ? " on" : ""}`, esc(tr(label)));
      b.addEventListener("click", () => {
        this.filter = id;
        this.selIdx = 0;
        for (const x of this.tabBtns) x.el.classList.toggle("on", x.id === id);
        this.paint();
      });
      tabs.appendChild(b);
      return { id, el: b };
    });

    this.list = el("div", "c-clip-list");
    this.hint = el("div", "c-clip-hint", esc(tr("Clique ou Enter cola direto no app anterior · Win+V")));
    body.append(this.addWrap, searchWrap, tabs, this.list, this.hint);

    this.onKey = (e) => {
      if (mountedCard !== this) return;
      if (document.activeElement === this.addInput) return;
      const vis = this.filtered();
      if (!vis.length) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        this.selIdx = (this.selIdx + 1) % vis.length;
        this.paint();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        this.selIdx = (this.selIdx - 1 + vis.length) % vis.length;
        this.paint();
      } else if (e.key === "Enter") {
        e.preventDefault();
        const pick = vis[this.selIdx] || vis[0];
        if (pick) this.paste(pick.id, true);
      }
    };
    window.addEventListener("keydown", this.onKey);
    const p = this.load();
    setTimeout(() => this.search?.focus({ preventScroll: true }), 40);
    return p;
  },
  unmount() {
    this.addBtn?.remove();
    this.clearBtn?.remove();
    if (this.onKey) window.removeEventListener("keydown", this.onKey);
  },
  update() {},
  async load() {
    const list = await invoke("clipboard_list").catch(() => null);
    if (mountedCard !== this || !Array.isArray(list)) return;
    this.items = list;
    this.paint();
  },
  filtered() {
    return this.items.filter((it) => {
      if (this.filter === "pinned" && !it.pinned) return false;
      if (this.filter === "image" && it.kind !== "image") return false;
      if (this.query) {
        if (it.kind === "text") return (it.text || "").toLowerCase().includes(this.query);
        return `${it.width || ""}x${it.height || ""} imagem image`.includes(this.query);
      }
      return true;
    });
  },
  paste(id, autoPaste) {
    if (autoPaste) {
      conceal();
      lastH = 0;
    }
    invoke("clipboard_paste", { id, autoPaste }).catch(() => {});
  },
  paint() {
    const hasUnpinned = this.items.some((x) => !x.pinned);
    this.clearBtn.hidden = !hasUnpinned;
    const list = this.filtered();
    if (this.selIdx >= list.length) this.selIdx = Math.max(0, list.length - 1);
    this.list.innerHTML = "";
    if (!list.length) {
      this.list.innerHTML = `<div class="c-empty">${esc(
        tr(this.items.length ? "Nenhum item corresponde ao filtro." : "Seu histórico está vazio. Copie um texto ou print (Ctrl+C / Win+Shift+S) para começar!"),
      )}</div>`;
      return;
    }
    list.forEach((it, idx) => {
      const card = el("div", `c-clip-item${it.pinned ? " pinned" : ""}${idx === this.selIdx ? " selected" : ""}`);
      card.addEventListener("click", () => this.paste(it.id, true));
      const trimmed = (it.text || "").trim();
      const isHex = it.kind === "text" && HEX_COLOR_RE.test(trimmed);
      const isUrl = it.kind === "text" && HTTP_URL_RE.test(trimmed);

      if (it.kind === "image" && it.thumb) {
        const wrap = el("div", "c-clip-img-wrap");
        const img = el("img", "c-clip-thumb");
        img.src = it.thumb;
        img.alt = "";
        wrap.appendChild(img);
        card.appendChild(wrap);
      } else if (isHex) {
        const row = el("div", "c-clip-color-row");
        const sw = el("span", "c-clip-swatch");
        sw.style.background = trimmed;
        const txt = el("span", "c-clip-text", esc(trimmed.toUpperCase()));
        row.append(sw, txt);
        card.appendChild(row);
      } else {
        const txt = el("div", "c-clip-text");
        txt.textContent = (it.text || "").slice(0, 320);
        card.appendChild(txt);
      }

      const foot = el("div", "c-clip-foot");
      const meta = el("span", "c-clip-meta");
      meta.textContent =
        it.kind === "image"
          ? `${it.width || "?"}×${it.height || "?"} · ${ago(it.time)}`
          : isHex
            ? `${tr("Cor HEX")} · ${ago(it.time)}`
            : isUrl
              ? `${tr("Link")} · ${ago(it.time)}`
              : `${(it.text || "").length} ${tr("caract.")} · ${ago(it.time)}`;

      const acts = el("div", "c-clip-acts");
      if (isUrl) {
        const openBtn = el("button", "c-clip-act", fi("\uE8A7"));
        openBtn.title = tr("Abrir link no navegador");
        openBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          invoke("open_url", { url: trimmed }).catch(() => {});
          hide();
        });
        acts.appendChild(openBtn);
      }
      const pinBtn = el("button", `c-clip-act${it.pinned ? " on" : ""}`, fi(it.pinned ? "\uE77A" : "\uE718"));
      pinBtn.title = tr(it.pinned ? "Desafixar" : "Fixar");
      pinBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const next = await invoke("clipboard_pin", { id: it.id }).catch(() => null);
        if (Array.isArray(next)) {
          this.items = next;
          this.paint();
        }
      });
      const copyBtn = el("button", "c-clip-act", fi("\uE8C8"));
      copyBtn.title = tr("Apenas copiar (sem colar)");
      copyBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.paste(it.id, false);
        copyBtn.innerHTML = fi("\uE73E");
        copyBtn.classList.add("on");
        setTimeout(() => {
          copyBtn.innerHTML = fi("\uE8C8");
          copyBtn.classList.remove("on");
        }, 900);
      });
      const delBtn = el("button", "c-clip-act del", fi("\uE74D"));
      delBtn.title = tr("Remover");
      delBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const next = await invoke("clipboard_delete", { id: it.id }).catch(() => null);
        if (Array.isArray(next)) {
          this.items = next;
          this.paint();
        }
      });
      acts.append(pinBtn, copyBtn, delBtn);
      foot.append(meta, acts);
      card.appendChild(foot);
      this.list.appendChild(card);
    });
  },
};

// ---------------------------------------------------------------------------
// Busca rapida / Paleta de comandos + Calculadora (Win+Alt+Espaco)
// ---------------------------------------------------------------------------

/** Avaliador matematico seguro (sem eval/Function): +, -, *, /, %, ^ e parenteses. */
function evalMathExpr(raw) {
  const s = raw.trim().replace(/,/g, ".").replace(/×/g, "*").replace(/÷/g, "/");
  if (!s || !/^[0-9+\-*/().%^\s]+$/.test(s) || !/[+\-*/%^]/.test(s)) return null;
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let num = "";
      let dots = 0;
      while (i < s.length && /[0-9.]/.test(s[i])) {
        if (s[i] === ".") dots++;
        num += s[i++];
      }
      if (dots > 1 || num === ".") return null;
      tokens.push({ t: "n", v: parseFloat(num) });
      continue;
    }
    tokens.push({ t: "op", v: ch });
    i++;
  }
  if (!tokens.length) return null;
  let pos = 0;
  const peek = () => tokens[pos];
  const take = () => tokens[pos++];
  function parseAdd() {
    let left = parseMul();
    if (left == null) return null;
    while (peek()?.t === "op" && (peek().v === "+" || peek().v === "-")) {
      const op = take().v;
      const right = parseMul();
      if (right == null) return null;
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }
  function parseMul() {
    let left = parsePow();
    if (left == null) return null;
    while (peek()?.t === "op" && (peek().v === "*" || peek().v === "/" || peek().v === "%")) {
      const op = take().v;
      const right = parsePow();
      if (right == null) return null;
      if (op === "*") left *= right;
      else if (op === "/") left = right === 0 ? NaN : left / right;
      else left = left % right;
    }
    return left;
  }
  function parsePow() {
    let left = parseUnary();
    if (left == null) return null;
    if (peek()?.t === "op" && peek().v === "^") {
      take();
      const right = parsePow();
      if (right == null) return null;
      left = Math.pow(left, right);
    }
    return left;
  }
  function parseUnary() {
    if (peek()?.t === "op" && (peek().v === "+" || peek().v === "-")) {
      const op = take().v;
      const v = parseUnary();
      if (v == null) return null;
      return op === "-" ? -v : v;
    }
    return parsePrimary();
  }
  function parsePrimary() {
    const tk = peek();
    if (!tk) return null;
    if (tk.t === "n") {
      take();
      return tk.v;
    }
    if (tk.t === "op" && tk.v === "(") {
      take();
      const v = parseAdd();
      if (v == null || peek()?.t !== "op" || peek().v !== ")") return null;
      take();
      return v;
    }
    return null;
  }
  const res = parseAdd();
  if (res == null || pos !== tokens.length || !Number.isFinite(res)) return null;
  return Number(res.toPrecision(12));
}

const LAUNCHER_CMDS = [
  { id: "settings", glyph: "\uE713", title: "Configurações do Dockia", sub: "Abrir painel de personalização", kw: "config settings opcoes painel", run: () => { hide(); invoke("open_settings", { section: "geral" }); } },
  { id: "widgets", glyph: "\uE74C", title: "Personalizar Widgets", sub: "Ativar, esconder ou editar widgets", kw: "widgets barra modulos", run: () => { hide(); invoke("open_settings", { section: "widgets" }); } },
  { id: "perfis", glyph: "\uE74E", title: "Presets", sub: "Presets prontos, exportar e importar CFG", kw: "cfg perfil preset backup transparente", run: () => { hide(); invoke("open_settings", { section: "perfis" }); } },
  { id: "clipboard", glyph: "\uF0E3", title: "Área de transferência (Win+V)", sub: "Histórico de textos, prints e snippets", kw: "clipboard copiar colar historico win+v", run: () => switchCard("clipboard") },
  { id: "awake", glyph: "\uE793", title: "Manter acordado (Cafeína)", sub: "Impedir descanso de tela e suspensão", kw: "awake cafeina tela acordado energia", run: () => { hide(); invoke("awake_toggle").catch(() => {}); } },
  { id: "picker", glyph: "\uEF3C", title: "Conta-gotas (Copiar cor #HEX)", sub: "Capturar a cor de qualquer pixel da tela", kw: "cor color picker hex conta gotas", run: () => { hide(); invoke("pick_color").catch(() => {}); } },
  { id: "dnd", glyph: "\uE708", title: "Alternar Não perturbe", sub: "Silenciar avisos do Windows", kw: "dnd nao perturbe silencioso foco", run: async () => { const cur = await invoke("dnd_get").catch(() => false); await invoke("dnd_set", { on: !cur }).catch(() => {}); hide(); } },
  { id: "timer", glyph: "\uE916", title: "Temporizador / Pomodoro", sub: "Abrir contagem regressiva e cronômetro", kw: "timer pomodoro cronometro relogio", run: () => switchCard("timer") },
  { id: "notes", glyph: "\uE70B", title: "Notas rápidas", sub: "Checklist de tarefas e rascunho", kw: "notas tarefas todo rascunho", run: () => switchCard("notes") },
  { id: "calc", glyph: "\uE8EF", title: "Calculadora do Windows", sub: "Abrir aplicativo Calculadora", kw: "calculadora calc matematica", run: () => shell("calculator") },
  { id: "term", glyph: "\uE756", title: "Terminal", sub: "Abrir Terminal / PowerShell", kw: "terminal powershell cmd console", run: () => shell("terminal") },
  { id: "taskmgr", glyph: "\uE9D9", title: "Gerenciador de Tarefas", sub: "Abrir Task Manager", kw: "gerenciador tarefas processos cpu ram", run: () => shell("taskmgr") },
  { id: "explorer", glyph: "\uE8B7", title: "Explorador de Arquivos", sub: "Abrir pastas do Windows", kw: "explorer arquivos pastas", run: () => shell("explorer") },
  { id: "lock", glyph: "\uE72E", title: "Bloquear tela", sub: "Win+L", kw: "bloquear lock sair tela", run: () => shell("lock") },
  { id: "sleep", glyph: "\uE708", title: "Suspender computador", sub: "Colocar PC em suspensão", kw: "suspender dormir sleep", run: () => shell("sleep") },
  { id: "restart", glyph: "\uE777", title: "Reiniciar computador", sub: "Reiniciar o Windows agora", kw: "reiniciar restart reboot", run: () => shell("restart") },
  { id: "shutdown", glyph: "\uE7E8", title: "Desligar computador", sub: "Desligar o Windows agora", kw: "desligar shutdown power off", run: () => shell("shutdown") },
];

const launcherCard = {
  glyph: "\uE721",
  title: "Busca rápida",
  mount(body) {
    this.data = { windows: [], apps: [] };
    this.query = "";
    this.selIdx = 0;

    const searchWrap = el("div", "c-clip-search c-launch-search", fi("\uE721"));
    this.search = el("input");
    this.search.type = "search";
    this.search.placeholder = tr("Buscar app, janela, comando ou calcular (ex.: 250*1.15)...");
    this.search.addEventListener("input", () => {
      this.query = this.search.value;
      this.selIdx = 0;
      this.paint();
    });
    searchWrap.appendChild(this.search);

    this.list = el("div", "c-launch-list");
    this.hint = el("div", "c-clip-hint", esc(tr("↑↓ navegar · Enter executar · Esc fechar · Win+Alt+Espaço")));
    body.append(searchWrap, this.list, this.hint);

    this.onKey = (e) => {
      if (mountedCard !== this) return;
      const items = this.results();
      if (!items.length) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        this.selIdx = (this.selIdx + 1) % items.length;
        this.paint();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        this.selIdx = (this.selIdx - 1 + items.length) % items.length;
        this.paint();
      } else if (e.key === "Enter") {
        e.preventDefault();
        const pick = items[this.selIdx] || items[0];
        if (pick) pick.run();
      }
    };
    window.addEventListener("keydown", this.onKey);
    const p = invoke("launcher_items")
      .then((d) => {
        if (mountedCard !== this || !d) return;
        this.data = d;
        this.paint();
      })
      .catch(() => {});
    setTimeout(() => this.search?.focus({ preventScroll: true }), 40);
    return p;
  },
  unmount() {
    if (this.onKey) window.removeEventListener("keydown", this.onKey);
  },
  update() {},
  results() {
    const q = this.query.trim().toLowerCase();
    const out = [];
    // 1) Calculadora ao vivo
    const calc = evalMathExpr(this.query);
    if (calc != null) {
      const fmt = calc.toLocaleString(LOCALE, { maximumFractionDigits: 8 });
      out.push({
        kind: "calc",
        glyph: "\uE8EF",
        title: `= ${fmt}`,
        sub: tr("Enter para copiar resultado"),
        run: () => {
          invoke("copy_text", { text: String(calc), toast: `${tr("Copiado:")} ${fmt}` }).catch(() => {});
          hide();
        },
      });
    }
    // 2) Janelas abertas
    for (const w of this.data.windows || []) {
      const hay = `${w.name} ${w.title}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      out.push({
        kind: "win",
        iconPath: w.icon_path,
        title: w.name,
        sub: w.title !== w.name ? w.title : tr("Janela aberta"),
        tag: tr("Janela"),
        run: () => {
          invoke("preview_activate", { hwnd: w.hwnd }).catch(() => {});
          hide();
        },
      });
    }
    // 3) Apps fixados que ainda nao estao abertos (ou todos quando filtrando)
    for (const a of this.data.apps || []) {
      if (a.running && !q) continue;
      const hay = `${a.name} ${a.exe || ""}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      if (a.running && out.some((x) => x.kind === "win" && x.title === a.name)) continue;
      out.push({
        kind: "app",
        iconPath: a.icon_path,
        title: a.name,
        sub: tr(a.running ? "Em execução" : "Abrir aplicativo"),
        tag: tr("App"),
        run: () => {
          invoke("tile_click", { key: a.key }).catch(() => {});
          hide();
        },
      });
    }
    // 4) Comandos rapidos
    for (const c of LAUNCHER_CMDS) {
      const hay = `${c.title} ${tr(c.title)} ${c.sub} ${tr(c.sub)} ${c.kw}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      out.push({
        kind: "cmd",
        glyph: c.glyph,
        title: tr(c.title),
        sub: tr(c.sub),
        tag: tr("Comando"),
        run: c.run,
      });
    }
    return out.slice(0, q ? 12 : 9);
  },
  paint() {
    const items = this.results();
    if (this.selIdx >= items.length) this.selIdx = Math.max(0, items.length - 1);
    this.list.innerHTML = "";
    if (!items.length) {
      this.list.innerHTML = `<div class="c-empty">${esc(tr("Nenhum resultado encontrado."))}</div>`;
      return;
    }
    items.forEach((it, idx) => {
      const row = el("button", `c-launch-item${it.kind === "calc" ? " calc" : ""}${idx === this.selIdx ? " selected" : ""}`);
      const ico = el("span", "c-launch-ico");
      if (it.iconPath) {
        ico.textContent = (it.title || "?").charAt(0).toUpperCase();
        exeIcon(it.iconPath).then((url) => {
          if (url) ico.innerHTML = `<img src="${url}" alt="">`;
        });
      } else {
        ico.innerHTML = fi(it.glyph || "\uE721");
      }
      const txt = el("span", "c-launch-txt", `<b>${esc(it.title)}</b><small>${esc(it.sub || "")}</small>`);
      row.append(ico, txt);
      if (it.tag) row.appendChild(el("span", "c-launch-tag", esc(it.tag)));
      row.addEventListener("click", () => it.run());
      this.list.appendChild(row);
    });
  },
};

// ---------------------------------------------------------------------------
// Energia (com confirmacao em 2 cliques para acoes criticas)
// ---------------------------------------------------------------------------

const powerCard = {
  glyph: "\uE7E8",
  title: "Energia",
  mount(body) {
    const grid = el("div", "c-power-grid");
    const needConfirm = wOpt("power").confirm !== false;
    let armed = null;
    let armTimer = null;
    const items = [
      ["\uE72E", "Bloquear", "lock", false],
      ["\uE708", "Suspender", "sleep", false],
      ["\uE823", "Hibernar", "hibernate", false],
      ["\uF3B1", "Sair da conta", "sign_out", true],
      ["\uE777", "Reiniciar", "restart", true],
      ["\uE7E8", "Desligar", "shutdown", true],
    ];
    for (const [g, label, action, danger] of items) {
      const b = el("button", `c-power-btn${danger ? " danger" : ""}`);
      const resetBtn = () => {
        b.classList.remove("armed");
        b.innerHTML = `${fi(g)}<span>${esc(tr(label))}</span>`;
      };
      resetBtn();
      b.addEventListener("click", () => {
        if (danger && needConfirm && armed !== b) {
          if (armed) armed._reset?.();
          armed = b;
          b._reset = resetBtn;
          b.classList.add("armed");
          b.innerHTML = `${fi("\uE7BA")}<span>${esc(tr("Confirmar?"))}</span>`;
          clearTimeout(armTimer);
          armTimer = setTimeout(() => {
            if (armed === b) {
              resetBtn();
              armed = null;
            }
          }, 4000);
          return;
        }
        clearTimeout(armTimer);
        shell(action);
      });
      grid.appendChild(b);
    }
    body.appendChild(grid);
  },
  update() {},
};

// ---------------------------------------------------------------------------
// Bandeja / Icones ocultos (apps em 2o plano + acoes + ponte p/ menus nativos)
// ---------------------------------------------------------------------------

const trayCard = {
  glyph: "\uE70E",
  title: "Ícones ocultos",
  mount(body, foot) {
    this.body = body;
    this.apps = [];
    this.selected = null;
    this.query = "";

    const top = el("div", "c-tray-top");
    this.summary = el("span", "c-tray-sum", esc(tr("Carregando...")));
    this.filterBtn = el("button", "c-tray-chip", esc(tr("Só 2º plano")));
    this.onlyTray = false;
    this.filterBtn.addEventListener("click", () => {
      this.onlyTray = !this.onlyTray;
      this.filterBtn.classList.toggle("on", this.onlyTray);
      this.paint();
    });
    top.append(this.summary, this.filterBtn);

    this.search = el("input", "c-input c-tray-search");
    this.search.type = "search";
    this.search.placeholder = tr("Filtrar apps...");
    this.search.hidden = true;
    this.search.addEventListener("input", () => {
      this.query = this.search.value.trim().toLowerCase();
      this.paint();
    });

    this.grid = el("div", "c-tray-grid");
    this.selBox = el("div", "c-tray-sel");
    this.selBox.hidden = true;

    const nativeRow = el("button", "c-tray-native");
    nativeRow.innerHTML = `${fi("\uE8A7")}<span>${esc(tr("Bandeja do Windows (menus próprios)"))}</span>${fi("\uE76C")}`;
    nativeRow.title = tr("Abre a bandeja nativa do Windows neste monitor para acessar menus internos de cada app");
    nativeRow.addEventListener("click", () => {
      conceal();
      invoke("open_native_tray").catch(() => {});
    });

    this.hint = el("div", "c-tray-hint", esc(tr("Clique: abrir · Botão direito: ações do app")));

    body.append(top, this.search, this.grid, this.selBox, nativeRow, this.hint);

    const refreshLink = el("button", "link", `${fi("\uE72C")}${esc(tr("Atualizar"))}`);
    refreshLink.addEventListener("click", () => this.load());
    foot.appendChild(refreshLink);

    const winLink = el("button", "link", `${fi("\uE8A7")}${esc(tr("Bandeja do Windows (menus próprios)"))}`);
    winLink.addEventListener("click", () => {
      conceal();
      invoke("open_native_tray").catch(() => {});
    });
    foot.appendChild(winLink);

    return this.load();
  },
  update() {},
  async load() {
    const list = await invoke("get_tray_apps").catch(() => []);
    if (mountedCard !== this) return;
    this.apps = Array.isArray(list) ? list : [];
    if (this.selected && !this.apps.some((a) => a.exe === this.selected.exe)) {
      this.selected = null;
    } else if (this.selected) {
      this.selected = this.apps.find((a) => a.exe === this.selected.exe) || null;
    }
    this.search.hidden = this.apps.length <= 12;
    this.paint();
  },
  paint() {
    const bgCount = this.apps.filter((a) => a.in_tray).length;
    const openCount = this.apps.length - bgCount;
    this.summary.textContent = tr("{bg} em 2º plano · {open} abertos", { bg: bgCount, open: openCount });

    const list = this.apps.filter((a) => {
      if (this.onlyTray && !a.in_tray) return false;
      if (this.query && !a.name.toLowerCase().includes(this.query) && !a.exe.toLowerCase().includes(this.query)) {
        return false;
      }
      return true;
    });

    this.grid.innerHTML = "";
    if (!list.length) {
      this.grid.innerHTML = `<div class="c-empty c-tray-empty">${esc(tr("Nenhum app encontrado."))}</div>`;
    } else {
      for (const a of list) {
        const b = el("button", `c-tray-item${a.in_tray ? " is-bg" : " is-open"}${this.selected?.exe === a.exe ? " sel" : ""}`);
        const ico = el("span", "c-tray-ico", esc((a.name || "?").charAt(0).toUpperCase()));
        exeIcon(a.exe).then((url) => {
          if (url && ico.isConnected) ico.innerHTML = `<img src="${url}" alt="">`;
        });
        const dot = el("span", "c-tray-dot");
        const name = el("span", "c-tray-lbl", esc(a.name));
        b.append(ico, dot, name);
        const st = a.in_tray ? tr("2º plano") : tr("Aberto");
        const ram = a.mem_bytes ? ` · ${fmtBytes(a.mem_bytes)}` : "";
        b.title = `${a.name} (${st}${ram})`;
        b.addEventListener("click", () => {
          invoke("tray_app_action", { exe: a.exe, hwnd: a.hwnd ?? null, action: "open" }).catch(() => {});
          hide();
        });
        b.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.selected = this.selected?.exe === a.exe ? null : a;
          this.paint();
        });
        this.grid.appendChild(b);
      }
    }
    this.paintSelected();
    syncHeight(false);
  },
  paintSelected() {
    const a = this.selected;
    this.selBox.hidden = !a;
    if (!a) {
      this.selBox.innerHTML = "";
      return;
    }
    this.selBox.innerHTML = "";
    const head = el("div", "c-tray-sel-head");
    const ico = el("span", "c-tray-sel-ico", esc((a.name || "?").charAt(0).toUpperCase()));
    exeIcon(a.exe).then((url) => {
      if (url && ico.isConnected) ico.innerHTML = `<img src="${url}" alt="">`;
    });
    const parts = [a.in_tray ? tr("2º plano") : tr("Aberto")];
    if (a.mem_bytes) parts.push(fmtBytes(a.mem_bytes));
    if (a.procs > 1) parts.push(`${a.procs} ${tr("proc.")}`);
    const meta = el("div", "c-tray-sel-meta", `<b>${esc(a.name)}</b><small>${esc(parts.join(" · "))}</small>`);
    const closeSel = el("button", "c-tray-sel-x", fi("\uE711"));
    closeSel.title = tr("Fechar");
    closeSel.addEventListener("click", () => {
      this.selected = null;
      this.paint();
    });
    head.append(ico, meta, closeSel);

    const acts = el("div", "c-tray-acts");
    const mk = (glyph, label, action, danger = false) => {
      const btn = el("button", `c-tray-act${danger ? " danger" : ""}`, `${fi(glyph)}<span>${esc(tr(label))}</span>`);
      btn.addEventListener("click", async () => {
        await invoke("tray_app_action", { exe: a.exe, hwnd: a.hwnd ?? null, action }).catch(() => {});
        if (action === "kill") {
          this.selected = null;
          setTimeout(() => mountedCard === this && this.load(), 260);
        } else {
          hide();
        }
      });
      acts.appendChild(btn);
    };
    mk("\uE8A7", a.in_tray ? "Abrir" : "Mostrar", "open");
    mk("\uE8B7", "Abrir local", "location");
    mk("\uEA18", "Como admin", "admin");
    mk("\uE894", "Finalizar tarefa", "kill", true);

    this.selBox.append(head, acts);
  },
};

const CARDS = {
  mixer: mixerCard,
  volume: volumeCard,
  mic: micCard,
  media: mediaCard,
  cpu: cpuCard,
  ram: ramCard,
  battery: batteryCard,
  devices: devicesCard,
  clock: clockCard,
  quick: quickCard,
  notif: notifCard,
  disk: diskCard,
  bright: brightCard,
  focus: focusCard,
  timer: timerCard,
  notes: notesCard,
  tools: toolsCard,
  power: powerCard,
  clipboard: clipboardCard,
  launcher: launcherCard,
  tray: trayCard,
};

/** Card montado agora (o radio.js marca ao montar). Dados que chegam entre o "abrir" e a
 *  montagem nao podem chamar `update()` num card ainda sem os elementos. */
let mountedCard = null;
function updateCard() {
  const c = CARDS[kind];
  if (!c || c !== mountedCard) return;
  // Painel fechado: nao redesenha (os dados chegam a cada 1-1,5 s; ao abrir, o card e
  // montado de novo com o mais recente).
  if ($("panel").classList.contains("off")) return;
  try {
    c.update();
  } catch (err) {
    console.error(err);
  }
}

/** Chamado pelo radio.js (carregado depois deste arquivo). */
function initCards() {
  listen("extras", (e) => {
    cx = e.payload;
    updateCard();
  });
  listen("stats", (e) => {
    const p = e.payload;
    cs = {
      ...p,
      procs: p.procs || cs?.procs,
      cpu_procs: p.cpu_procs || cs?.cpu_procs,
      disks: p.disks || cs?.disks,
      net: p.net || cs?.net,
      notif_count: p.notif_count ?? cs?.notif_count,
      dnd: p.dnd ?? cs?.dnd,
    };
    for (const [h, v] of [
      [cpuHist, p.cpu],
      [memHist, p.mem],
    ]) {
      h.push(v);
      if (h.length > HIST) h.shift();
    }
    if (p.net) {
      netDlHist.push(p.net.rx_bps || 0);
      netUlHist.push(p.net.tx_bps || 0);
      if (netDlHist.length > HIST) netDlHist.shift();
      if (netUlHist.length > HIST) netUlHist.shift();
    }
    if (typeof updateNetLive === "function") updateNetLive();
    updateCard();
  });
  listen("clipboard-changed", () => {
    if (mountedCard === clipboardCard && !$("panel").classList.contains("off")) {
      clipboardCard.load();
    }
  });
  listen("awake-changed", (e) => {
    const on = !!e.payload;
    if (mountedCard === quickCard) {
      quickCard.awake = on;
      quickCard.paint();
    } else if (mountedCard === toolsCard && toolsCard.awakeBtn) {
      toolsCard.awakeBtn.classList.toggle("on", on);
    }
  });
}

/** Ao abrir um card: o estado mais recente que o backend ja tem. */
async function loadCardData() {
  const x = await invoke("get_extras").catch(() => null);
  if (x) cx = x;
}

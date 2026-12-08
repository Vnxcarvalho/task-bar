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
  render();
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
    this.outTitle = el("div", "section", esc(tr("Saída")));
    this.outs = el("div", "c-outs");
    this.appTitle = el("div", "section", esc(tr("Apps")));
    this.apps = el("div", "c-mix");
    this.empty = el("div", "c-mix-empty", esc(tr("Nenhum app tocando som agora.")));
    body.append(this.outTitle, this.outs, this.appTitle, this.apps, this.empty);
    // Volta para o card de volume (vira um icone no cabecalho, como os outros atalhos).
    const back = el("button", "link", fi("\uE767") + esc(tr("Volume geral")));
    back.addEventListener("click", () => switchCard("volume"));
    foot.appendChild(back);
    foot.appendChild(link("\uE713", "Configurações de som", "sound"));
    foot.appendChild(link("\uE8A7", "Mixer de volume do Windows", "volume_mixer"));
    this.rows = new Map();
    this.sig = "";
    this.last = 0;
    this.load();
  },
  async load() {
    this.last = Date.now();
    const m = await invoke("mixer").catch(() => null);
    if (!m || mountedCard !== this) return;
    this.paintOutputs(m.outputs || []);
    this.paintApps(m.apps || []);
  },
  update() {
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
  return { art: a.mediaArt !== false, progress: a.mediaProgress !== false, volume: a.mediaVolume !== false, tint: a.mediaTint !== false };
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
    panel.classList.remove("tinted");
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
    let r = 0;
    let g = 0;
    let b = 0;
    let w = 0;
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
    }
    let [h, s] = rgbToHsl(r / w, g / w, b / w);
    // Capa quase sem cor (preto e branco): tons neutros, sem puxar para um matiz qualquer.
    if (s < 0.1) s = 0;
    const sat = (max) => Math.min(s, max);
    const theme = document.documentElement.classList;
    let vars;
    if (theme.contains("theme-light")) {
      // Claro: fundo claro no tom da capa, texto escuro.
      const bg = hsl(h, sat(0.45), 0.92);
      vars = {
        bg,
        row: hsl(h, sat(0.4), 0.85),
        "row-hover": hsl(h, sat(0.4), 0.8),
        text: "#17171a",
        muted: "rgba(0,0,0,.56)",
        line: "rgba(0,0,0,.08)",
        border: "rgba(0,0,0,.1)",
        accent: hsl(h, s ? Math.min(Math.max(s, 0.4), 0.8) : 0, s ? 0.38 : 0.15),
        "on-accent": "#fff",
      };
    } else {
      // Escuro e vidro fosco (translucido, para o vidro aparecer por tras).
      const a = theme.contains("theme-glass") ? 0.55 : 1;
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

function spark(values) {
  const w = 300;
  const h = 56;
  if (values.length < 2) return `<svg class="c-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"></svg>`;
  const step = w / (HIST - 1);
  const x0 = w - (values.length - 1) * step;
  const pts = values.map((v, i) => `${(x0 + i * step).toFixed(1)},${(h - (Math.max(0, Math.min(100, v)) / 100) * (h - 2) - 1).toFixed(1)}`);
  return (
    `<svg class="c-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">` +
    `<path class="area" d="M${x0.toFixed(1)},${h} L${pts.join(" L")} L${w},${h} Z"/>` +
    `<path class="line" d="M${pts.join(" L")}"/></svg>`
  );
}

function procRows(list, box, value, barPct) {
  box.innerHTML = "";
  for (const p of list) {
    const row = el(
      "div",
      "c-proc",
      `<span class="c-proc-ico"></span><span class="c-proc-name">${esc(p.name)}</span><span class="c-proc-mem">${value(p)}</span><span class="c-proc-bar"><span style="width:${barPct(p)}%"></span></span>`,
    );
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
  sub: (s) => `<b>${Math.round(s.cpu)}%</b><small>${esc(tr("em uso agora"))}</small>`,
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
      ? `<b>${fmtBytes((s.total_mem * s.mem) / 100)}</b><small>${esc(tr("de {total} em uso", { total: fmtBytes(s.total_mem) }))}</small>`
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
    tile("wifi", "\uE701", "Wi-Fi", radio("wifi"), panel("wifi"));
    tile("bt", "\uE702", "Bluetooth", radio("bluetooth"), panel("bluetooth"));
    tile("hotspot", "\uE704", "Hotspot", () => shell("hotspot"));
    tile("out", "\uE767", "Som", () => this.toggle("out", "out_muted"));
    tile("mic", "\uE720", "Microfone", () => this.toggle("mic", "mic_muted"));
    tile("night", "\uE708", "Luz noturna", () => shell("night_light"));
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
// Relogio: hora, calendario do mes e clima
// ---------------------------------------------------------------------------

const WEATHER_GLYPH = (code, day = true) =>
  code === 0 ? (day ? "☀️" : "\u{1F319}") : code <= 2 ? "⛅" : code === 3 ? "☁️" : code <= 48 ? "\u{1F32B}️" : code <= 67 || (code >= 80 && code <= 82) ? "\u{1F327}️" : code <= 77 || code === 85 || code === 86 ? "❄️" : "⛈️";
const WEATHER_TEXT = (code) =>
  code === 0 ? "Céu limpo" : code <= 2 ? "Parcialmente nublado" : code === 3 ? "Nublado" : code <= 48 ? "Neblina" : code <= 67 || (code >= 80 && code <= 82) ? "Chuva" : code <= 77 || code === 85 || code === 86 ? "Neve" : "Tempestade";

let weatherCache = null; // { at, data }

// ---------------------------------------------------------------------------
// Agenda (iCal): leitura simples dos eventos, com repeticoes (diaria, semanal, mensal, anual)
// ---------------------------------------------------------------------------

let agendaCache = null;

function icsText(v) {
  return v.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
}

/** Hora no fuso `tz` (ex.: America/Sao_Paulo) -> Date. Fuso desconhecido: hora local. */
function icsZoned(y, mo, d, h, mi, s, tz) {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const off = (t) => {
      const p = fmt.formatToParts(new Date(t));
      const g = (k) => +p.find((x) => x.type === k).value;
      return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - t;
    };
    const guess = Date.UTC(y, mo, d, h, mi, s);
    let t = guess - off(guess);
    t = guess - off(t);
    return new Date(t);
  } catch {
    return new Date(y, mo, d, h, mi, s);
  }
}

function icsDate(v, p = {}) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?/.exec(v || "");
  if (!m) return null;
  const y = +m[1], mo = +m[2] - 1, d = +m[3];
  if (!m[4]) return new Date(y, mo, d); // dia inteiro
  const h = +m[4], mi = +m[5], s = +(m[6] || 0);
  if (m[7]) return new Date(Date.UTC(y, mo, d, h, mi, s));
  if (p.TZID) return icsZoned(y, mo, d, h, mi, s, p.TZID.replace(/"/g, ""));
  return new Date(y, mo, d, h, mi, s);
}

function icsDuration(v) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?/.exec(v || "");
  if (!m) return null;
  return ((+m[2] || 0) * 7 * 864e5 + (+m[3] || 0) * 864e5 + (+m[4] || 0) * 36e5 + (+m[5] || 0) * 6e4 + (+m[6] || 0) * 1e3) * (m[1] === "-" ? -1 : 1);
}

function icsParse(text) {
  const lines = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const events = [];
  let cur = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      cur = { exdates: [] };
      continue;
    }
    if (line === "END:VEVENT") {
      if (cur) events.push(cur);
      cur = null;
      continue;
    }
    if (!cur) continue;
    const i = line.indexOf(":");
    if (i < 0) continue;
    const [name, ...params] = line.slice(0, i).split(";");
    const p = Object.fromEntries(params.map((x) => x.split("=")));
    const value = line.slice(i + 1);
    switch (name.toUpperCase()) {
      case "SUMMARY": cur.title = icsText(value); break;
      case "LOCATION": cur.location = icsText(value); break;
      case "DESCRIPTION": cur.desc = icsText(value); break;
      case "URL": cur.url = value; break;
      case "UID": cur.uid = value; break;
      case "STATUS": cur.status = value.toUpperCase(); break;
      case "X-GOOGLE-CONFERENCE": cur.meet = value; break;
      case "DTSTART":
        cur.start = icsDate(value, p);
        cur.allDay = p.VALUE === "DATE" || /^\d{8}$/.test(value);
        break;
      case "DTEND": cur.end = icsDate(value, p); break;
      case "DURATION": cur.dur = icsDuration(value); break;
      case "RRULE": cur.rrule = Object.fromEntries(value.split(";").map((x) => x.split("="))); break;
      case "EXDATE": for (const v of value.split(",")) cur.exdates.push(+icsDate(v, p)); break;
      case "RECURRENCE-ID": cur.recurId = +icsDate(value, p); break;
    }
  }
  return events;
}

const ICS_DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/** Inicios das repeticoes de `start` ate `to` (pula direto para perto de `from`). */
function icsExpand(start, r, from, to) {
  const interval = Math.max(1, +(r.INTERVAL || 1));
  const count = r.COUNT ? +r.COUNT : Infinity;
  const until = r.UNTIL ? icsDate(r.UNTIL) : null;
  const H = start.getHours(), M = start.getMinutes(), S = start.getSeconds();
  const out = [];
  let n = 0;
  const take = (d) => {
    if (d < start) return true;
    if ((until && d > until) || d > to || n >= count) return false;
    n++;
    out.push(d);
    return true;
  };
  const days = r.BYDAY ? r.BYDAY.split(",") : null;
  // Sem COUNT da para pular os periodos antigos (eventos que repetem ha anos).
  const skip = (unit) => (count === Infinity ? Math.max(0, Math.floor((from - start) / unit / interval) - 1) : 0);
  if (r.FREQ === "DAILY") {
    for (let i = skip(864e5); i < 4000; i++) {
      if (!take(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i * interval, H, M, S))) break;
    }
  } else if (r.FREQ === "WEEKLY") {
    const wd = (days || [ICS_DAYS[start.getDay()]]).map((x) => ICS_DAYS.indexOf(x.slice(-2))).filter((x) => x >= 0).sort();
    const week0 = new Date(start.getFullYear(), start.getMonth(), start.getDate() - start.getDay());
    outer: for (let w = skip(7 * 864e5); w < 2000; w++) {
      for (const dw of wd) {
        const d = new Date(week0.getFullYear(), week0.getMonth(), week0.getDate() + w * interval * 7 + dw, H, M, S);
        if (!take(d)) break outer;
      }
    }
  } else if (r.FREQ === "MONTHLY") {
    const nth = days && /^-?\d/.exec(days[0]) ? /^(-?\d)(\w\w)$/.exec(days[0]) : null;
    for (let i = skip(30 * 864e5); i < 600; i++) {
      const y = start.getFullYear(), mo = start.getMonth() + i * interval;
      let d;
      if (nth) {
        // Ex.: 2TU = segunda terca do mes; -1FR = ultima sexta.
        const want = ICS_DAYS.indexOf(nth[2]);
        const k = +nth[1];
        if (k > 0) {
          const first = new Date(y, mo, 1);
          d = new Date(y, mo, 1 + ((want - first.getDay() + 7) % 7) + (k - 1) * 7, H, M, S);
        } else {
          const last = new Date(y, mo + 1, 0);
          d = new Date(y, mo, last.getDate() - ((last.getDay() - want + 7) % 7) + (k + 1) * 7, H, M, S);
        }
        if (d.getMonth() !== new Date(y, mo, 1).getMonth()) continue;
      } else {
        d = new Date(y, mo, start.getDate(), H, M, S);
        if (d.getDate() !== start.getDate()) continue; // dia 31 em mes curto
      }
      if (!take(d)) break;
    }
  } else if (r.FREQ === "YEARLY") {
    for (let i = skip(365 * 864e5); i < 200; i++) {
      if (!take(new Date(start.getFullYear() + i * interval, start.getMonth(), start.getDate(), H, M, S))) break;
    }
  }
  return out;
}

/** Ocorrencias entre `from` e `to`, em ordem (canceladas e excecoes de fora). */
function icsOccurrences(events, from, to) {
  const moved = new Map();
  for (const e of events) {
    if (e.recurId != null && e.uid) {
      if (!moved.has(e.uid)) moved.set(e.uid, new Set());
      moved.get(e.uid).add(e.recurId);
    }
  }
  const out = [];
  for (const e of events) {
    if (!e.start || e.status === "CANCELLED") continue;
    const len = e.end ? e.end - e.start : e.dur ?? (e.allDay ? 864e5 : 0);
    const push = (st) => {
      const en = new Date(+st + len);
      if ((en > from || +en === +st && st >= from) && st < to) out.push({ ...e, start: st, end: en });
    };
    if (!e.rrule || e.recurId != null) {
      push(e.start);
      continue;
    }
    const skip = new Set([...e.exdates, ...(moved.get(e.uid) || [])]);
    for (const st of icsExpand(e.start, e.rrule, from, to)) if (!skip.has(+st)) push(st);
  }
  return out.sort((a, b) => a.start - b.start);
}

/** "Hoje 14:00 – 15:00", "Amanhã, o dia todo", "qua., 10 de dez. 09:30". */
function agendaWhen(e, today) {
  const day = new Date(e.start.getFullYear(), e.start.getMonth(), e.start.getDate());
  const diff = Math.round((day - today) / 864e5);
  const label =
    diff === 0 ? tr("Hoje") : diff === 1 ? tr("Amanhã") : e.start.toLocaleDateString(LOCALE, { weekday: "short", day: "numeric", month: "short" });
  if (e.allDay) return `${label}, ${tr("o dia todo")}`;
  const t = (d) => d.toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" });
  return `${label} ${t(e.start)}${+e.end > +e.start ? ` – ${t(e.end)}` : ""}`;
}

/** Link da reuniao (Google Meet, Zoom, Teams), se houver. */
function meetingLink(e) {
  if (e.meet && /^https:\/\//.test(e.meet)) return e.meet;
  const re = /https:\/\/(?:meet\.google\.com\/[a-z0-9-]+|[\w.-]*zoom\.us\/j\/[^\s"<>]+|teams\.(?:microsoft|live)\.com\/[^\s"<>]+)/i;
  for (const t of [e.location, e.desc, e.url]) {
    const m = t && re.exec(t);
    if (m) return m[0];
  }
  return null;
}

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
    this.agenda = el("div", "c-agenda");
    this.agenda.hidden = true;
    body.appendChild(this.agenda);
    this.loadAgenda();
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
  /** Proximos compromissos (link iCal em Configuracoes > Widgets > Relogio). */
  async loadAgenda(force = false) {
    if (!force && agendaCache && Date.now() - agendaCache.at < 10 * 60 * 1000) return this.paintAgenda();
    try {
      const text = await invoke("calendar_fetch");
      agendaCache = { at: Date.now(), events: text ? icsParse(text) : null, error: null };
    } catch (err) {
      agendaCache = { at: Date.now(), events: null, error: String(err) };
    }
    if (kind === "clock") this.paintAgenda();
  },
  paintAgenda() {
    const box = this.agenda;
    const c = agendaCache;
    box.innerHTML = "";
    box.hidden = !c || (!c.events && !c.error);
    if (box.hidden) return;
    const head = el("div", "section", esc(tr("Agenda")));
    box.appendChild(head);
    if (c.error) {
      box.appendChild(el("div", "c-agenda-empty", esc(tr("Não deu para ler a agenda. Confira o link em Configurações > Widgets > Relógio."))));
      return;
    }
    const now = new Date();
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const to = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 7);
    const list = icsOccurrences(c.events, now, to).slice(0, 4);
    if (!list.length) {
      box.appendChild(el("div", "c-agenda-empty", esc(tr("Nada nos próximos 7 dias."))));
      return;
    }
    for (const e of list) {
      const row = el("div", "c-event");
      const live = e.start <= now && e.end > now;
      row.classList.toggle("live", live);
      const when = live ? tr("Agora") : agendaWhen(e, from);
      row.innerHTML = `<span class="c-event-bar"></span><span class="c-event-text"><b>${esc(e.title || tr("(sem título)"))}</b><small>${esc(when)}</small></span>`;
      const link = meetingLink(e);
      if (link) {
        const join = el("button", "c-event-join", fi("&#xE714;") + esc(tr("Entrar")));
        join.title = link;
        join.addEventListener("click", () => {
          invoke("open_link", { url: link }).catch(() => {});
          hide();
        });
        row.appendChild(join);
      }
      box.appendChild(row);
    }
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
  mixer: mixerCard,
  volume: volumeCard,
  mic: micCard,
  media: mediaCard,
  cpu: cpuCard,
  ram: ramCard,
  battery: batteryCard,
  clock: clockCard,
  quick: quickCard,
  notif: notifCard,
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
      notif_count: p.notif_count ?? cs?.notif_count,
    };
    for (const [h, v] of [
      [cpuHist, p.cpu],
      [memHist, p.mem],
    ]) {
      h.push(v);
      if (h.length > HIST) h.shift();
    }
    updateCard();
  });
}

/** Ao abrir um card: o estado mais recente que o backend ja tem. */
async function loadCardData() {
  const x = await invoke("get_extras").catch(() => null);
  if (x) cx = x;
}

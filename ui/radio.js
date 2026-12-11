// Painel proprio de Wi-Fi / Bluetooth (janela "radio"). O backend abre em cima do botao
// ">" da barra e manda "radio-open" com o tipo; aqui monta a lista e conversa com o
// Windows pelos comandos wifi_list, wifi_connect, wifi_disconnect e bt_list.
const { invoke } = window.__TAURI__.core;
const { listen, emit } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

window.addEventListener("contextmenu", (e) => e.preventDefault());

let kind = "wifi";
let radios = {}; // { wifi, bluetooth } ligado/desligado
let wifi = null; // ultimo WifiState
let devices = null; // ultima lista de aparelhos Bluetooth
let openSsid = null; // rede com os detalhes abertos
let busy = null; // ssid conectando
let errorFor = {}; // ssid -> mensagem
let needPass = new Set(); // redes que pediram senha
let scanning = false;

// Sem "piscada": o painel fica invisivel (opacidade 0) ate o card novo estar montado e com o
// tamanho certo, e some antes da janela esconder (senao, ao abrir de novo, o Windows mostra
// por um instante o ultimo quadro, com o card anterior).
function conceal() {
  $("panel").classList.add("off");
  $("panel").classList.remove("enter");
}

// Fila serializada de altura: impede que duas chamadas simultaneas de `radio_panel_height`
// cheguem fora de ordem no backend e deixem o card cortado na altura antiga!
let lastH = 0;
let heightBusy = false;
let heightPending = false;
let heightWaiters = [];

function measureHeight() {
  const p = $("panel");
  return Math.ceil(Math.max(p.getBoundingClientRect().height, p.offsetHeight));
}

function syncHeight(force = false) {
  if (force) lastH = 0;
  heightPending = true;
  return new Promise((resolve) => {
    heightWaiters.push(resolve);
    flushHeight();
  });
}

async function flushHeight() {
  if (heightBusy) return;
  heightBusy = true;
  try {
    while (heightPending) {
      heightPending = false;
      const h = measureHeight();
      if (h && h !== lastH) {
        lastH = h;
        await invoke("radio_panel_height", { height: h }).catch(() => {});
      }
    }
  } finally {
    heightBusy = false;
    const ws = heightWaiters;
    heightWaiters = [];
    for (const r of ws) r();
    if (heightPending) flushHeight();
  }
}

async function reveal() {
  await syncHeight(true);
  requestAnimationFrame(() => {
    $("panel").classList.remove("off");
    $("panel").classList.add("enter");
    // Confirma a altura no frame seguinte (caso fontes/imagens tenham acabado de pintar).
    requestAnimationFrame(() => syncHeight(false));
  });
}
let hiding = false;
function hide() {
  if (hiding) return;
  hiding = true;
  conceal();
  // Espera o quadro invisivel ser pintado antes de esconder a janela.
  requestAnimationFrame(() =>
    setTimeout(async () => {
      const closed = await invoke("hide_radio_panel").catch(() => true);
      hiding = false;
      if (closed === false) reveal();
      else lastH = 0;
    }, 0),
  );
}
window.addEventListener("blur", hide);
// Clique de novo no mesmo widget: o backend pede para fechar por aqui.
listen("radio-close", hide);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hide();
});

// Cor de destaque da aba Aparencia (mesmo localStorage da barra).
function applyAccent() {
  try {
    const a = JSON.parse(localStorage.getItem("appearance")) || {};
    const root = document.documentElement.style;
    if (a.accent) root.setProperty("--accent", a.accent);
    else root.removeProperty("--accent");
    // Texto/icone em cima da cor de destaque: escuro se ela for clara (branco, amarelo).
    root.setProperty("--on-accent", isLight(a.accent) ? "#111113" : "#fff");
    document.documentElement.classList.toggle("accent-light", isLight(a.accent));
    cardTheme = a.cardTheme || "system";
    cardColors = a;
  } catch {}
  applyTheme();
  if (kind === "media" && mountedCard === mediaCard) mediaCard.applyOpts();
  if (kind === "clock" && mountedCard === clockCard) {
    clockCard.renderCal();
    clockCard.loadWeather();
  }
  if (kind === "quick" && mountedCard === quickCard) render();
}

/** Cores dos cards (Aparencia > Cores), por cima do tema. No vidro fosco o fundo fica
 *  translucido. */
let cardColors = {};
const CARD_FONTS = {
  segoe: '"Segoe UI", system-ui, sans-serif',
  bahnschrift: 'Bahnschrift, "Segoe UI", sans-serif',
  cascadia: '"Cascadia Code", Consolas, monospace',
  georgia: 'Georgia, "Times New Roman", serif',
  comic: '"Comic Sans MS", "Segoe Print", cursive',
};
function currentCardMode() {
  return cardTheme === "system" ? (lightQuery.matches ? "light" : "dark") : cardTheme;
}

function applyCardColors(mode) {
  const a = cardColors || {};
  const root = document.documentElement.style;
  const set = (k, v) => (v ? root.setProperty(k, v) : root.removeProperty(k));
  const mix = (c, p) => `color-mix(in srgb, ${c} ${p}%, transparent)`;
  const translucent = mode === "glass" || mode === "clear-glass";
  const mediaCustom = kind === "media" && !!a.mediaCustomOpacity;
  const mediaOp = Math.max(15, Math.min(100, Number(a.mediaOpacity ?? 70)));
  let bgVal = null;
  if (mediaCustom) {
    const defBase = mode === "light" ? "#f6f6f8" : mode === "clear-glass" ? "#121317" : "#1b1b1d";
    const col = (translucent && a.cardGlassColor) || a.cardBg || defBase;
    bgVal = mediaOp >= 100 ? col : mix(col, mediaOp);
  } else if (translucent && (a.cardGlassColor || a.cardGlassOpacity != null)) {
    const col = a.cardGlassColor || a.cardBg || (mode === "clear-glass" ? "#121317" : "#18191e");
    const defOp = mode === "clear-glass" ? 62 : glassBlurLive ? 52 : 86;
    const op = Math.max(15, Math.min(95, Number(a.cardGlassOpacity ?? defOp)));
    bgVal = mix(col, op);
  } else if (a.cardBg) {
    bgVal = translucent ? mix(a.cardBg, mode === "clear-glass" ? 62 : 55) : a.cardBg;
  }
  set("--bg", bgVal);
  // Se o usuario escolheu um vidro bem claro nos cards com alta opacidade, mantem texto legivel.
  const effOp = mediaCustom ? mediaOp : (a.cardGlassOpacity ?? 62);
  const lightGlass = translucent && a.cardGlassColor && isLight(a.cardGlassColor) && effOp >= 52;
  const autoText = lightGlass ? "#16171c" : null;
  const txt = a.cardText || autoText;
  set("--text", txt);
  set("--text-2", txt ? mix(txt, 78) : null);
  set("--muted", txt ? mix(txt, 58) : null);
  set("--faint", txt ? mix(txt, 28) : null);
  // Linhas, botoes e chips: a mesma cor em tons diferentes.
  const r = a.cardRow;
  set("--row", r || (lightGlass ? "rgba(0,0,0,0.07)" : null));
  set("--chip", r || (lightGlass ? "rgba(0,0,0,0.09)" : null));
  set("--row-hover", r ? `color-mix(in srgb, ${r} 82%, #fff)` : lightGlass ? "rgba(0,0,0,0.12)" : null);
  set("--ctrl", r ? `color-mix(in srgb, ${r} 80%, #fff)` : lightGlass ? "rgba(0,0,0,0.14)" : null);
  set("--ctrl-hover", r ? `color-mix(in srgb, ${r} 70%, #fff)` : lightGlass ? "rgba(0,0,0,0.2)" : null);
  for (const [k, v] of [["--bat", a.batColor], ["--cpu", a.cpuColor], ["--ram", a.ramColor], ["--disk", a.diskColor], ["--warn", a.warnColor], ["--bad", a.badColor]]) set(k, v || null);
  set("--font", CARD_FONTS[a.font] || null);
  document.documentElement.classList.toggle("no-anim", a.animations === false);
}

// Tema dos paineis: Sistema (segue o Windows), Escuro, Claro, Vidro (semi-transparente) ou Vidro fosco.
let cardTheme = "system";
// Comeca desligado: chamar o efeito da janela para "desligar" sem ele nunca ter sido
// ligado fazia o Windows desenhar uma borda/cantos em volta do painel.
let glassOn = false;
let glassBlurLive = false;
const lightQuery = window.matchMedia("(prefers-color-scheme: light)");
function applyTheme() {
  const t = cardTheme === "system" ? (lightQuery.matches ? "light" : "dark") : cardTheme;
  const cls = document.documentElement.classList;
  for (const k of ["dark", "light", "clear-glass", "glass"]) cls.toggle(`theme-${k}`, t === k);
  // Card de musica aberto: refaz as cores da capa no tema novo.
  if (kind === "media" && mediaCard.lastArt) tintFromArt(mediaCard.lastArt);
  const frosted = t === "glass";
  applyCardColors(t);
  if (frosted !== glassOn) {
    glassOn = frosted;
    invoke("set_bar_effect", { frosted })
      .then((live) => {
        glassBlurLive = frosted && !!live;
        cls.toggle("theme-glass-soft", frosted && !glassBlurLive);
        applyCardColors(t);
      })
      .catch(() => {});
  }
  cls.toggle("theme-glass-soft", frosted && !glassBlurLive);
}
lightQuery.addEventListener("change", applyTheme);
listen("appearance-changed", applyAccent);
listen("windows-transparency", (e) => {
  glassBlurLive = glassOn && !!e.payload;
  document.documentElement.classList.toggle("theme-glass-soft", glassOn && !glassBlurLive);
});
// A gravacao do localStorage pela janela de Configuracoes chega aqui um pouco depois do
// aviso acima: o evento "storage" garante que o tema novo seja lido.
window.addEventListener("storage", (e) => {
  if (e.key === "appearance") applyAccent();
});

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

// A janela acompanha a altura do conteudo (o backend reposiciona em cima do botao).
new ResizeObserver(() => {
  if (!$("panel").classList.contains("off")) syncHeight(false);
}).observe($("panel"));

// ---------------------------------------------------------------------------

const WIFI_BARS = ["", "", "", "", ""];
const DEVICE_GLYPH = {
  mouse: "",
  keyboard: "",
  headset: "",
  phone: "",
  gamepad: "",
  computer: "",
  other: "",
};

function shell(action) {
  invoke("shell_action", { action });
  hide();
}

function link(glyph, text, action) {
  const b = document.createElement("button");
  b.className = "link";
  b.innerHTML = `<i class="fi" aria-hidden="true">${glyph}</i>${esc(tr(text))}`;
  b.addEventListener("click", () => shell(action));
  return b;
}

function notice(glyph, html, buttons = []) {
  const d = document.createElement("div");
  d.className = "notice";
  d.innerHTML = `<i class="fi" aria-hidden="true">${glyph}</i><span>${tr(html)}</span>`;
  if (buttons.length) {
    const a = document.createElement("div");
    a.className = "actions";
    for (const [text, action, primary] of buttons) {
      const b = document.createElement("button");
      b.className = primary ? "btn primary" : "btn";
      b.textContent = tr(text);
      b.addEventListener("click", () => shell(action));
      a.appendChild(b);
    }
    d.appendChild(a);
  }
  return d;
}

function header() {
  const card = CARDS[kind];
  $("radio-switch").hidden = !!card;
  $("panel").classList.toggle("compact", !!card?.compact);
  $("panel").classList.toggle("bare", !!card?.bare);
  // Cores que um card poe no painel (o de midia usa as da capa).
  $("panel").removeAttribute("style");
  $("panel").classList.remove("tinted");
  // Botoes que um card poe no cabecalho (ex.: "Limpar tudo" das notificacoes).
  for (const b of document.querySelectorAll(".head .c-head-btn, .head .c-head-ico")) b.remove();
  $("panel").dataset.kind = kind;
  if (card) {
    $("head-ico").textContent = card.glyph;
    $("head-title").textContent = tr(card.title);
    $("btn-refresh").hidden = true;
    return;
  }
  if (kind === "wifi") {
    const n = typeof cs !== "undefined" ? cs?.net : null;
    const offline = n?.status === "offline" || n?.status === "local";
    const isEth = !offline && n?.kind === "ethernet";
    $("head-ico").textContent = offline ? "\uF384" : isEth ? "\uE839" : "\uE701";
    $("head-title").textContent = tr("Rede e Wi-Fi");
    const hasWifi = radios.wifi != null;
    const sw = $("radio-switch");
    sw.hidden = !hasWifi;
    sw.checked = radios.wifi === true;
    sw.disabled = !hasWifi;
    $("btn-refresh").hidden = radios.wifi !== true;
    $("btn-refresh").classList.toggle("spin", scanning);
    return;
  }
  const on = radios.bluetooth;
  $("head-ico").textContent = "";
  $("head-title").textContent = "Bluetooth";
  const sw = $("radio-switch");
  // Sem adaptador Bluetooth (ou com o adaptador USB desconectado) nao ha o que ligar.
  sw.hidden = on == null;
  sw.checked = on === true;
  sw.disabled = on == null;
  $("btn-refresh").hidden = on !== true;
  $("btn-refresh").classList.toggle("spin", scanning);
}

$("radio-switch").addEventListener("change", async () => {
  const k = kind === "wifi" ? "wifi" : "bluetooth";
  const v = await invoke("radio_toggle", { kind: k }).catch(() => null);
  if (v != null) radios = { ...radios, [k]: v };
  render();
  if (v) load(true);
});

$("btn-refresh").addEventListener("click", () => load(true));

// ---------------------------------------------------------------------------
// Wi-Fi
// ---------------------------------------------------------------------------

function wifiItem(n) {
  const item = document.createElement("div");
  item.className = "item";
  item.classList.toggle("connected", n.connected);
  item.classList.toggle("open", openSsid === n.ssid);

  const row = document.createElement("div");
  row.className = "item-row";
  const sub = tr(busy === n.ssid ? "Conectando..." : n.connected ? "Conectado" : n.secure ? "Protegida" : "Aberta");
  row.innerHTML =
    `<span class="item-ico"><i class="fi" aria-hidden="true">${WIFI_BARS[Math.max(0, Math.min(4, n.bars))]}</i></span>` +
    `<span class="item-text"><span class="item-name">${esc(n.ssid)}</span><span class="item-sub">${sub}</span></span>` +
    (n.secure ? `<i class="fi item-lock" aria-hidden="true"></i>` : "");
  row.addEventListener("click", () => {
    openSsid = openSsid === n.ssid ? null : n.ssid;
    render();
  });
  item.appendChild(row);

  if (openSsid === n.ssid) {
    const d = document.createElement("div");
    d.className = "item-detail";
    if (n.connected) {
      const a = document.createElement("div");
      a.className = "actions";
      const b = document.createElement("button");
      b.className = "btn";
      b.textContent = tr("Desconectar");
      b.addEventListener("click", async () => {
        busy = n.ssid;
        render();
        await invoke("wifi_disconnect").catch(() => {});
        busy = null;
        openSsid = null;
        await load(false);
      });
      a.appendChild(b);
      d.appendChild(a);
    } else {
      let pass = null;
      if (n.secure && needPass.has(n.ssid)) {
        pass = document.createElement("input");
        pass.type = "password";
        pass.className = "pass";
        pass.placeholder = tr("Senha da rede");
        pass.addEventListener("keydown", (e) => {
          if (e.key === "Enter") connect.click();
        });
        d.appendChild(pass);
        setTimeout(() => pass.focus(), 0);
      }
      const auto = document.createElement("label");
      auto.className = "check";
      auto.innerHTML = `<input type="checkbox" checked /> ${tr("Conectar automaticamente")}`;
      d.appendChild(auto);
      if (errorFor[n.ssid]) {
        const er = document.createElement("span");
        er.className = "error";
        er.textContent = errorFor[n.ssid];
        d.appendChild(er);
      }
      const a = document.createElement("div");
      a.className = "actions";
      const connect = document.createElement("button");
      connect.className = "btn primary";
      connect.textContent = tr(busy === n.ssid ? "Conectando..." : "Conectar");
      connect.disabled = busy != null;
      connect.addEventListener("click", async () => {
        const password = pass ? pass.value : null;
        if (pass && !password) return pass.focus();
        busy = n.ssid;
        delete errorFor[n.ssid];
        render();
        const r = await invoke("wifi_connect", {
          ssid: n.ssid,
          password,
          auto: auto.querySelector("input").checked,
        }).catch((e) => String(e));
        busy = null;
        if (r === "ok") {
          needPass.delete(n.ssid);
          openSsid = null;
          await load(false);
          return;
        }
        if (r === "need_password") needPass.add(n.ssid);
        else errorFor[n.ssid] = r;
        render();
      });
      a.appendChild(connect);
      d.appendChild(a);
    }
    item.appendChild(d);
  }
  return item;
}

function paintNetLive(box) {
  if (!box) return;
  const n = typeof cs !== "undefined" ? cs?.net : null;
  const ww = wOpt("wifi");
  const bits = ww.unit === "bits";
  const dlCol = ww.dlColor || "#3ccf6e";
  const ulCol = ww.ulColor || "#4fc3f7";
  const offline = n?.status === "offline";
  const local = n?.status === "local";
  const isEth = !offline && n?.kind === "ethernet";
  const statusCls = offline ? "offline" : local ? "local" : "online";
  const statusIcon = offline || local ? "\uF384" : isEth ? "\uE839" : "\uE701";
  const titleTxt = offline
    ? tr("Sem acesso à internet")
    : local
      ? tr("Sem internet (rede local)")
      : n?.ssid || n?.interface || tr("Conexão ativa");
  const subTxt = offline
    ? tr("Verifique o cabo ou o Wi-Fi")
    : local
      ? tr("Conectado à rede local, sem acesso externo")
      : isEth
        ? `${tr("Cabo Ethernet")} · ${tr("Conectado")}`
        : `${tr("Wi-Fi")} · ${tr("Conectado")}`;

  // Atualiza tambem o icone do cabecalho se mudou de online <-> offline.
  if (kind === "wifi") {
    $("head-ico").textContent = statusIcon;
  }

  let html =
    `<div class="c-net-status ${statusCls}">` +
    `<span class="c-net-sico"><i class="fi" aria-hidden="true">${statusIcon}</i></span>` +
    `<div class="c-net-smeta"><b>${esc(titleTxt)}</b><small>${esc(subTxt)}</small></div>` +
    `<span class="c-net-sdot"></span></div>`;

  if (n) {
    html +=
      `<div class="c-net-rates">` +
      `<div class="c-net-box"><span class="c-net-dot" style="background:${dlCol}"></span><div><small>${esc(tr("Download"))}</small><b>${esc(fmtRate(n.rx_bps, bits))}</b></div></div>` +
      `<div class="c-net-box"><span class="c-net-dot" style="background:${ulCol}"></span><div><small>${esc(tr("Upload"))}</small><b>${esc(fmtRate(n.tx_bps, bits))}</b></div></div>` +
      `</div>` +
      `<div class="c-chart">${dualSpark(netDlHist, netUlHist, dlCol, ulCol)}</div>` +
      `<div class="c-net-totals"><span>${esc(tr("Sessão:"))} ↓ <b>${esc(fmtNetBytes(n.rx_total))}</b></span><span>↑ <b>${esc(fmtNetBytes(n.tx_total))}</b></span></div>`;
  }
  box.innerHTML = html;
}

function updateNetLive() {
  if (kind !== "wifi" || $("panel").classList.contains("off")) return;
  paintNetLive($("net-live-box"));
}

function renderWifi(body, foot) {
  // 1) Status da internet + velocidade ao vivo + grafico duplo (atualiza sem remontar o Wi-Fi).
  const live = document.createElement("div");
  live.id = "net-live-box";
  live.className = "c-net-live";
  paintNetLive(live);
  body.appendChild(live);

  // 2) Redes Wi-Fi (so aparece se o PC tiver placa Wi-Fi).
  const hasWifi = radios.wifi != null;
  if (hasWifi) {
    const sec = document.createElement("div");
    sec.className = "section";
    sec.textContent = tr("Wi-Fi");
    body.appendChild(sec);
    if (radios.wifi === false) {
      body.appendChild(notice("", "O Wi-Fi está <strong>desligado</strong>. Use o botão acima para ligar."));
    } else if (!wifi) {
      body.appendChild(notice("", "Procurando redes..."));
    } else if (!wifi.allowed || !wifi.available) {
      body.appendChild(
        notice(
          "",
          "O Windows só mostra as redes Wi-Fi para apps com a <strong>Localização</strong> ligada.",
          [
            ["Ativar localização", "location_settings", true],
            ["Lista do Windows", "wifi_menu"],
          ],
        ),
      );
    } else if (!wifi.networks.length) {
      body.appendChild(notice("", scanning ? "Procurando redes..." : "Nenhuma rede encontrada."));
    } else {
      const connected = wifi.networks.filter((n) => n.connected);
      const others = wifi.networks.filter((n) => !n.connected);
      for (const n of connected) body.appendChild(wifiItem(n));
      if (others.length) {
        const s = document.createElement("div");
        s.className = "section";
        s.textContent = tr("Redes disponíveis");
        body.appendChild(s);
        for (const n of others) body.appendChild(wifiItem(n));
      }
    }
  }
  foot.appendChild(link("", "Configurações de rede", "network"));
  if (hasWifi) foot.appendChild(link("", "Mais configurações de Wi-Fi", "wifi_settings"));
  foot.appendChild(link("", "Gerenciador de Tarefas", "taskmgr"));
}

// ---------------------------------------------------------------------------
// Bluetooth
// ---------------------------------------------------------------------------

function btItem(d) {
  const item = document.createElement("div");
  item.className = "item";
  item.classList.toggle("connected", d.connected);
  const row = document.createElement("div");
  row.className = "item-row";
  row.innerHTML =
    `<span class="item-ico"><i class="fi" aria-hidden="true">${DEVICE_GLYPH[d.kind] || DEVICE_GLYPH.other}</i></span>` +
    `<span class="item-text"><span class="item-name">${esc(d.name)}</span><span class="item-sub">${tr(d.connected ? "Conectado" : "Pareado")}</span></span>` +
    (d.battery != null ? `<span class="item-bat"><i class="fi" aria-hidden="true"></i>${d.battery}%</span>` : "");
  // Conectar/desconectar aparelhos Bluetooth nao tem API publica no Windows: abre a pagina.
  row.title = tr("Gerenciar nas Configurações do Windows");
  row.addEventListener("click", () => shell("bluetooth_menu"));
  item.appendChild(row);
  return item;
}

function renderBluetooth(body, foot) {
  if (radios.bluetooth == null) {
    // Antes ficava preso em "Carregando aparelhos..." (a lista so e pedida com o radio ligado).
    body.appendChild(notice("\uE702", "Nenhum adaptador Bluetooth encontrado. Se ele for USB, confira se está conectado."));
  } else if (radios.bluetooth === false) {
    body.appendChild(notice("", "O Bluetooth está <strong>desligado</strong>. Use o botão acima para ligar."));
  } else if (!devices) {
    body.appendChild(notice("", "Carregando aparelhos..."));
  } else if (!devices.length) {
    body.appendChild(notice("", "Nenhum aparelho pareado ainda."));
  } else {
    const on = devices.filter((d) => d.connected);
    const off = devices.filter((d) => !d.connected);
    for (const [title, list] of [
      ["Conectados", on],
      ["Pareados", off],
    ]) {
      if (!list.length) continue;
      const s = document.createElement("div");
      s.className = "section";
      s.textContent = tr(title);
      body.appendChild(s);
      for (const d of list) body.appendChild(btItem(d));
    }
  }
  foot.appendChild(link("", "Adicionar aparelho", "bt_add"));
  foot.appendChild(link("", "Mais configurações", "bluetooth_menu"));
}

// ---------------------------------------------------------------------------

function render() {
  applyCardColors(currentCardMode());
  header();
  const body = $("body");
  const foot = $("foot");
  body.innerHTML = "";
  foot.innerHTML = "";
  // Tira os botoes que o card anterior pos no cabecalho (Limpar tudo, Nao perturbe).
  mountedCard?.unmount?.();
  for (const b of $("panel").querySelectorAll(".head .c-head-btn, .head .c-dnd")) b.remove();
  mountedCard = null;
  if (CARDS[kind]) {
    mountedCard = CARDS[kind];
    const ready = CARDS[kind].mount(body, foot);
    // Atalhos (Configuracoes, Data e hora...) viram icones no canto superior direito.
    const anchor = $("btn-refresh");
    for (const l of [...foot.querySelectorAll(".link")]) {
      const b = document.createElement("button");
      b.className = "icon-btn c-head-ico";
      b.title = l.textContent.trim();
      b.innerHTML = l.querySelector(".fi")?.outerHTML || "";
      b.disabled = l.disabled;
      b.addEventListener("click", () => l.click());
      anchor.parentNode.insertBefore(b, anchor);
      l.remove();
    }
    return ready;
  } else if (kind === "wifi") renderWifi(body, foot);
  else renderBluetooth(body, foot);
  // Atalhos (Configuracoes, Data e hora...) viram icones no canto superior direito, no
  // lugar dos botoes do rodape.
  const anchor = $("btn-refresh");
  for (const l of [...foot.querySelectorAll(".link")]) {
    const b = document.createElement("button");
    b.className = "icon-btn c-head-ico";
    b.title = l.textContent.trim();
    b.innerHTML = l.querySelector(".fi")?.outerHTML || "";
    b.disabled = l.disabled;
    b.addEventListener("click", () => l.click());
    anchor.parentNode.insertBefore(b, anchor);
    l.remove();
  }
}

let loadSeq = 0;
async function load(scan) {
  const seq = ++loadSeq;
  if (CARDS[kind]) return;
  if (kind === "wifi") {
    if (radios.wifi !== true) return render();
    scanning = scan;
    render();
    const w = await invoke("wifi_list", { scan }).catch(() => null);
    if (seq !== loadSeq) return;
    scanning = false;
    if (w) wifi = w;
  } else {
    if (radios.bluetooth !== true) return render();
    scanning = true;
    render();
    const d = await invoke("bt_list").catch(() => null);
    if (seq !== loadSeq) return;
    scanning = false;
    if (d) devices = d;
  }
  render();
}

listen("radio-open", async (e) => {
  conceal();
  kind = CARDS[e.payload] || e.payload === "bluetooth" ? e.payload : "wifi";
  openSsid = null;
  errorFor = {};
  applyAccent();
  const x = await invoke("get_extras").catch(() => null);
  if (x?.radios) radios = x.radios;
  if (x) cx = x;
  // Wi-Fi/Bluetooth: le o estado na hora. O de get_extras pode ainda nao existir (o laco so
  // sonda os radios com o widget visivel), e o card ficava esperando para sempre.
  if (kind === "wifi" || kind === "bluetooth") {
    const r = await invoke("radio_states").catch(() => null);
    if (r) radios = r;
  }
  // Um erro ao montar o card nao pode deixar o painel invisivel (era preciso clicar de novo).
  try {
    const ready = render();
    // Espera o carregamento rapido do card (ex.: historico do Win+V, <1 ms) antes de medir a altura.
    if (ready && typeof ready.then === "function") {
      await Promise.race([ready.catch(() => {}), new Promise((r) => setTimeout(r, 180))]);
    }
  } catch (err) {
    console.error(err);
  }
  await reveal();
  if (CARDS[kind]) return;
  if (kind === "wifi" && radios.wifi !== true) return;
  // Primeiro o que o Windows ja sabe (instantaneo), depois uma busca nova.
  await load(false);
  if (kind === "wifi") load(true);
});

// Wi-Fi/Bluetooth ligado ou desligado por fora (pela barra ou pelo Windows).
listen("extras", (e) => {
  const r = e.payload?.radios;
  if (!r || (r.wifi === radios.wifi && r.bluetooth === radios.bluetooth)) return;
  const k = kind === "wifi" || kind === "bluetooth" ? kind : null;
  const turnedOn = k && r[k] === true && radios[k] !== true;
  radios = r;
  // Ligou com o card aberto: carrega a lista (antes so redesenhava e ficava sem aparelhos).
  if (turnedOn && !$("panel").classList.contains("off")) load(k === "wifi");
  else render();
});

initCards();
applyAccent();
render();

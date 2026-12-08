// Menu do clique direito na barra (janela "menu"). Some ao perder o foco.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

window.addEventListener("contextmenu", (e) => e.preventDefault());

const panel = document.getElementById("panel");
const powerItem = document.getElementById("power-item");
const powerSub = document.getElementById("power-sub");

/** Ajusta a janela ao tamanho do conteudo (muda ao abrir/fechar o submenu). */
function fit() {
  const r = panel.getBoundingClientRect();
  return invoke("menu_fit", { width: Math.ceil(r.width), height: Math.ceil(r.height) });
}

function setPowerOpen(open) {
  powerItem.classList.toggle("open", open);
  powerSub.classList.toggle("open", open);
  return fit();
}

let shown = false;
async function hide() {
  // Esconde sempre, mesmo sem `shown`: se a pagina recarregar com o menu aberto, `shown`
  // volta a false e a janela (transparente) ficaria por cima da barra, engolindo o mouse.
  const was = shown;
  shown = false;
  // As novidades que estavam na tela foram vistas: na proxima vez, sem pontinho.
  if (was) markSeen(...[...panel.querySelectorAll("[data-new]")].map((el) => el.dataset.new));
  await invoke("hide_menu");
  // Fecha o submenu ja escondido, para o menu abrir no tamanho normal da proxima vez.
  if (powerSub.classList.contains("open")) setPowerOpen(false);
}

// Perdeu o foco (clique fora, Alt+Tab...): fecha.
window.addEventListener("blur", hide);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hide();
});

/** Fecha o menu e roda uma acao do Windows (extras::shell_action). */
const shell = (action) => async () => {
  await hide();
  invoke("shell_action", { action });
};

const actions = {
  widgets: () => invoke("open_settings", { section: "widgets" }),
  settings: () => invoke("open_settings", { section: "geral" }),
  power_menu: () => setPowerOpen(!powerSub.classList.contains("open")),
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

for (const el of document.querySelectorAll(".item")) {
  el.addEventListener("click", () => actions[el.dataset.action]?.());
}

paintNews();
fit();
// A pagina (re)carregou: o menu comeca fechado (ver `hide`).
invoke("hide_menu");

// Ao abrir: pontinhos atualizados (podem ter sido vistos em outra janela) e foco no menu
// (para o "blur" funcionar).
listen("menu-open", () => {
  shown = true;
  paintNews();
  window.focus();
});

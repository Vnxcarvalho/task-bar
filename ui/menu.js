// Menu do clique direito na barra (janela "menu"). Some ao perder o foco.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

window.addEventListener("contextmenu", (e) => e.preventDefault());

const hide = () => invoke("hide_menu");

// Perdeu o foco (clique fora, Alt+Tab...): fecha.
window.addEventListener("blur", hide);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hide();
});

const actions = {
  widgets: () => invoke("open_settings", { section: "widgets" }),
  settings: () => invoke("open_settings", { section: "geral" }),
  taskmgr: async () => {
    await hide();
    invoke("shell_action", { action: "taskmgr" });
  },
  quit: () => invoke("app_quit"),
};

for (const el of document.querySelectorAll(".item")) {
  el.addEventListener("click", () => actions[el.dataset.action]?.());
}

// Ao abrir, garante o foco no menu (para o "blur" funcionar).
listen("menu-open", () => window.focus());

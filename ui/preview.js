// Previa das janelas (janela "preview"). O backend posiciona a janela e desenha as
// miniaturas ao vivo por cima; aqui ficam os cartoes, titulos e o botao fechar.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const cellsEl = document.getElementById("cells");
window.addEventListener("contextmenu", (e) => e.preventDefault());

document.body.addEventListener("mouseenter", () => invoke("preview_hover", { inside: true }));
document.body.addEventListener("mouseleave", () => invoke("preview_hover", { inside: false }));

listen("preview-data", (e) => {
  cellsEl.innerHTML = "";
  for (const c of e.payload.cells) {
    const cell = document.createElement("div");
    cell.className = "cell";
    Object.assign(cell.style, { left: `${c.x}px`, top: `${c.y}px`, width: `${c.w}px`, height: `${c.h}px` });
    cell.title = c.title;

    const head = document.createElement("div");
    head.className = "head";
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = c.title || tr("Janela");
    const close = document.createElement("button");
    close.className = "close";
    close.title = tr("Fechar janela");
    close.innerHTML = '<i class="fi" aria-hidden="true">\uE8BB</i>';
    close.addEventListener("click", (ev) => {
      ev.stopPropagation();
      invoke("preview_close", { hwnd: c.hwnd });
    });
    head.append(title, close);

    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = tr("minimizada");

    cell.append(head, empty);
    cell.addEventListener("click", () => invoke("preview_activate", { hwnd: c.hwnd }));
    cellsEl.appendChild(cell);
  }
});

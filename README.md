# taskdock

Dock para Windows feito com **Tauri 2** (Rust + WebView2). Fica centralizado na base da tela,
no lugar da barra de tarefas do Windows, e mostra os apps abertos, apps fixados e alguns widgets.
O executável de release tem ~3,6 MB.

## O que já faz (MVP)

- **Botão Iniciar**: primeiro item do dock; abre e fecha o menu Iniciar (simula a tecla
  Windows). Detecta se o menu já estava aberto ao pressionar o mouse, porque o próprio
  clique no dock fecha o menu e, sem isso, o botão o reabriria. Clique direito abre o menu
  geral do dock.
- **Apps abertos**: lista as janelas que apareceriam na barra de tarefas, agrupadas por
  programa (com contador quando há várias janelas), na ordem em que foram abertas.
- **Clique**: abre o app (se fixado e fechado), traz a janela para frente, minimiza se já
  estiver em foco e alterna entre janelas quando há mais de uma.
- **Menu (botão direito)**: fixar/desafixar no dock e fechar janela(s). Menu nativo do Windows.
- **Fixados** persistem em `%APPDATA%\dev.taskdock.app\config.json`.
- **Ícones** extraídos do próprio executável; indicador de app aberto/em foco.
- **Widgets**: CPU, RAM, bateria (só em notebooks) e relógio/data.
- **Substitui a barra de tarefas do Windows** (ligado por padrão): ao abrir, esconde a barra
  nativa, libera o espaço dela e reserva uma faixa para o dock (janelas maximizadas param
  acima dele). Ao sair, tudo volta ao que era. Veja a seção abaixo.
- **Menu do dock** (botão direito no fundo, fora dos apps): liga/desliga a substituição da
  barra e sai do app. Também existe um ícone na bandeja, mas ele fica dentro da barra do
  Windows: com ela escondida, use o menu do dock.
- Instância única; o dock não rouba o foco ao ser clicado.

## Substituir a barra de tarefas (e como recuperar)

O que acontece ao ligar:

1. a barra nativa vai para "ocultar automaticamente" (`SHAppBarMessage`/`ABM_SETSTATE`).
   Sem isso ela continuaria reservando 48 px de tela mesmo escondida;
2. a janela dela (`Shell_TrayWnd` do Explorer) é escondida e reescondida se reaparecer;
3. o dock registra uma faixa (AppBar) de 76 px na base do monitor principal.

Tudo é reversível, e o estado original fica em `%APPDATA%\dev.taskdock.app\taskbar-state.json`
até ser restaurado. A barra volta quando você:

- sai pelo menu do dock ou desmarca "Substituir a barra de tarefas do Windows";
- o app dá erro (panic), ou o Windows faz logoff/desliga/reinicia;
- o processo é **morto à força** (Gerenciador de Tarefas etc.): um processo vigia
  (`taskdock.exe --watchdog <pid>`, sem janela) percebe e devolve a barra.

Se mesmo assim a barra ficar sumida, com o dock fechado rode:

```powershell
& ".\src-tauri\target\release\taskdock.exe" --restore-taskbar
```

(Sem terminal à mão: Win + R, cole o caminho entre aspas, adicione ` --restore-taskbar` e Enter.)
Para desligar de vez, desmarque a opção no menu do dock (grava `replace_taskbar: false`
no `config.json`).

## Como rodar

Pré-requisitos: Rust (MSVC), Node.js e o WebView2 (já vem no Windows 11).

```powershell
npm install        # só instala o CLI do Tauri
npm run dev        # abre o dock em modo desenvolvimento (recarrega ao salvar)
npm run build      # gera src-tauri\target\release\taskdock.exe
```

## Estrutura

```
ui/                    frontend (HTML/CSS/JS puro, sem bundler)
  index.html style.css main.js
src-tauri/
  tauri.conf.json      janela transparente, sem borda, sempre no topo
  capabilities/        permissões do frontend
  src/main.rs          estado, laço de atualização (300 ms), comandos, menu, bandeja
  src/sys.rs           Win32: EnumWindows, ícones, ativar/fechar janela, CPU/RAM/bateria
  src/taskbar.rs       esconder/restaurar a barra nativa, faixa AppBar, processo vigia
  src/config.rs        config.json (apps fixados, replace_taskbar)
```

Fluxo: uma thread no Rust consulta as janelas a cada 300 ms e só emite o evento `tiles`
quando algo mudou; o frontend apenas desenha e chama os comandos `tile_click`,
`tile_menu`, `get_icon` e `fit_window` (a janela acompanha a largura do conteúdo).

## Limitações conhecidas / próximos passos

- Apps da Microsoft Store (UWP, ex.: Calculadora) aparecem com ícone genérico e não
  podem ser fixados (o processo dono da janela é o `ApplicationFrameHost`).
- **Sem barra nativa, some também** a área de notificação (ícones da bandeja, volume, rede,
  Central de Ações) e o relógio nativo. O dock tem relógio e botão Iniciar, mas não replica
  os ícones da bandeja.
- O menu Iniciar às vezes demora mais de 1 s para aparecer depois do clique (latência do
  próprio Windows, igual à da tecla Windows).
- **Vários monitores**: o dock só existe no monitor principal e só a barra dele é escondida.
  Como "ocultar automaticamente" é uma configuração global do Windows, a barra dos outros
  monitores passa a aparecer só ao encostar o mouse na borda (volta ao normal ao sair).
- Outro programa que também esconda/substitua a barra (ex.: outros substitutos de barra) pode brigar
  com este. O código procura a barra pelo dono do shell (não só pelo nome), porque
  substitutos criam janelas `Shell_TrayWnd` falsas.
- Sem tratamento de apps em tela cheia: o dock fica por cima de vídeos/jogos em tela cheia.
- Sem desfoque real do fundo (só translúcido); dá para usar `window-vibrancy`.
- Só monitor principal; não reposiciona ao mudar resolução/DPI (mas se o Windows tirar o dock
  do lugar, o laço de 300 ms o recoloca).
- Ideias de widgets: clima (Open-Meteo), volume, Wi-Fi/Bluetooth, lixeira, "manter acordado",
  iniciar com o Windows, reordenar itens arrastando.

## Licença

[MIT](LICENSE) — use, modifique e distribua à vontade, mantendo o aviso de copyright.

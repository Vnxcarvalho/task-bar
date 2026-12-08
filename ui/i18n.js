// Idioma da interface (Configuracoes > Geral > Idioma). O texto do codigo e do HTML e em
// portugues; em ingles, `tr()` e `translateDom()` trocam pelo equivalente do dicionario.
// O idioma fica no config.json (o backend usa nos menus nativos) e tambem aqui no
// localStorage, para a janela ja abrir no idioma certo. Ao trocar, toda janela recarrega.

const LANG_KEY = "lang";
const LANG = localStorage.getItem(LANG_KEY) === "en" ? "en" : "pt";
const LOCALE = LANG === "en" ? "en-US" : "pt-BR";
document.documentElement.lang = LOCALE;

const EN = {
  // ----- Barra -----
  "Iniciar": "Start",
  "Área de trabalho": "Desktop",
  "em foco": "in focus",
  "na tela": "on screen",
  "Programas que mais usam memória (clique: Gerenciador de Tarefas)": "Apps using the most memory (click: Task Manager)",
  "Microfone": "Microphone",
  "Som": "Sound",
  "Nada tocando": "Nothing playing",
  "Anterior": "Previous",
  "Tocar/pausar": "Play/pause",
  "Próxima": "Next",
  "Brilho": "Brightness",
  "Uso de CPU": "CPU usage",
  "Memória em uso": "Memory in use",
  "Bateria": "Battery",
  "Configurações rápidas": "Quick settings",
  "Redes Wi-Fi": "Wi-Fi networks",
  "Aparelhos Bluetooth": "Bluetooth devices",
  "Hotspot móvel": "Mobile hotspot",
  "Mostrar ícones ocultos": "Show hidden icons",
  "Notificações": "Notifications",
  "Nova versão disponível": "New version available",
  "Atualizar": "Update",
  "Mostrar área de trabalho": "Show desktop",
  "Memória: {mem} · CPU: {cpu}%": "Memory: {mem} · CPU: {cpu}%",
  "Memória: {pct}%": "Memory: {pct}%",
  "Memória: {pct}% de {total}": "Memory: {pct}% of {total}",
  "Bateria: {p}%": "Battery: {p}%",
  "Bateria: {p}% (carregando)": "Battery: {p}% (charging)",
  "Sem microfone": "No microphone",
  "Microfone mudo (clique para ativar)": "Microphone muted (click to unmute)",
  "Microfone ativo (clique para silenciar)": "Microphone on (click to mute)",
  "Som mudo": "Sound muted",
  "Volume {v}% (roda do mouse ajusta, clique silencia)": "Volume {v}% (scroll to adjust, click to mute)",
  "Este monitor não permite ajustar o brilho (DDC/CI desligado?)": "This monitor doesn't allow brightness control (DDC/CI off?)",
  "cheia": "full",
  "boa": "good",
  "baixa": "low",
  "crítica": "critical",
  "bateria {level}": "battery {level}",
  " (carregando)": " (charging)",
  " · em repouso, última leitura conhecida": " · asleep, last known reading",
  "Atualizar para {v}": "Update to {v}",
  "Versão {v} disponível (você tem a {cur})": "Version {v} available (you have {cur})",

  // ----- Menu do clique direito -----
  "Widgets...": "Widgets...",
  "Configurações": "Settings",
  "Gerenciador de Tarefas": "Task Manager",
  "Fechar": "Quit",
  "Aplicativos instalados": "Installed apps",
  "Opções de energia": "Power Options",
  "Visualizador de Eventos": "Event Viewer",
  "Sistema": "System",
  "Gerenciador de Dispositivos": "Device Manager",
  "Conexões de rede": "Network Connections",
  "Gerenciamento de Disco": "Disk Management",
  "Gerenciamento do Computador": "Computer Management",
  "Terminal": "Terminal",
  "Terminal (Admin)": "Terminal (Admin)",
  "Configurações do Windows": "Windows Settings",
  "Explorador de Arquivos": "File Explorer",
  "Pesquisar": "Search",
  "Executar": "Run",
  "Desligar ou sair": "Shut down or sign out",
  "Bloquear": "Lock",
  "Sair": "Sign out",
  "Suspender": "Sleep",
  "Desligar": "Shut down",
  "Reiniciar": "Restart",
  "Novidade": "New",

  // ----- Previa das janelas -----
  "Janela": "Window",
  "Fechar janela": "Close window",
  "minimizada": "minimized",

  // ----- Painel Wi-Fi / Bluetooth -----
  "Procurar de novo": "Scan again",
  "Ligar/desligar": "Turn on/off",
  "Conectando...": "Connecting...",
  "Conectado": "Connected",
  "Protegida": "Secured",
  "Aberta": "Open",
  "Desconectar": "Disconnect",
  "Senha da rede": "Network password",
  "Conectar automaticamente": "Connect automatically",
  "Conectar": "Connect",
  "O Wi-Fi está <strong>desligado</strong>. Use o botão acima para ligar.": "Wi-Fi is <strong>off</strong>. Use the switch above to turn it on.",
  "Procurando redes...": "Looking for networks...",
  "O Windows só mostra as redes Wi-Fi para apps com a <strong>Localização</strong> ligada.": "Windows only shows Wi-Fi networks to apps when <strong>Location</strong> is on.",
  "Ativar localização": "Turn on location",
  "Lista do Windows": "Windows list",
  "Nenhuma rede encontrada.": "No networks found.",
  "Redes disponíveis": "Available networks",
  "Mais configurações de Wi-Fi": "More Wi-Fi settings",
  "Pareado": "Paired",
  "Gerenciar nas Configurações do Windows": "Manage in Windows Settings",
  "O Bluetooth está <strong>desligado</strong>. Use o botão acima para ligar.": "Bluetooth is <strong>off</strong>. Use the switch above to turn it on.",
  "Carregando aparelhos...": "Loading devices...",
  "Nenhum aparelho pareado ainda.": "No paired devices yet.",
  "Conectados": "Connected",
  "Pareados": "Paired",
  "Adicionar aparelho": "Add device",
  "Mais configurações": "More settings",

  // ----- Configuracoes: menu e paginas -----
  "Configurações do taskdock": "taskdock Settings",
  "Aparência": "Appearance",
  "Geral": "General",
  "Sobre": "About",
  "Barra": "Bar",
  "Tela": "Screen",
  "Tema": "Theme",
  "Restaurar padrão": "Reset to default",
  "Cor de destaque": "Accent",
  "Estilo": "Style",
  "Fundo da barra": "Bar background",
  "Mostrar na barra": "Show on the bar",
  "Mostrar todos": "Show all",
  "Clique para mostrar ou esconder. Dica: arraste qualquer item da barra para mudar de lugar.": "Click to show or hide. Tip: drag any item on the bar to move it.",
  "Comportamento": "Behavior",
  "Clima": "Weather",
  "Deixe em branco para usar a localização do Windows.": "Leave blank to use the Windows location.",
  "Latitude (ex.: -23.55)": "Latitude (e.g. -23.55)",
  "Longitude (ex.: -46.63)": "Longitude (e.g. -46.63)",
  "Salvar": "Save",
  "© 2026 Vnxcarvalho · Todos os direitos reservados": "© 2026 Vnxcarvalho · All rights reserved",
  "Atualizações": "Updates",
  "Procurar atualizações": "Check for updates",
  "O taskdock procura sozinho ao abrir e a cada 6 horas. Ao instalar, ele fecha, atualiza e abre de novo.": "taskdock checks on its own at launch and every 6 hours. When installing, it closes, updates and opens again.",
  "Procurar": "Check",
  "Versão": "Version",
  "disponível": "available",
  "Baixar e instalar": "Download and install",
  "Versão {v}": "Version {v}",
  "Procurando...": "Checking...",
  "Você já tem a versão mais recente.": "You already have the latest version.",
  "Não deu para verificar agora: {err}": "Couldn't check right now: {err}",
  "Baixando...": "Downloading...",
  "Baixando... {mb} MB": "Downloading... {mb} MB",
  "Baixando... {mb} de {total} MB": "Downloading... {mb} of {total} MB",
  "Instalando... o taskdock vai reabrir sozinho.": "Installing... taskdock will reopen on its own.",
  "Falha ao atualizar: {err}": "Update failed: {err}",

  // ----- Configuracoes: Geral -----
  "Idioma": "Language",
  "Idioma do taskdock: barra, menus e configurações.": "taskdock language: bar, menus and settings.",

  // ----- Configuracoes: opcoes -----
  "Nomes ao passar o mouse": "Names on hover",
  "Mostra o nome do app e o título da janela ao passar o mouse.": "Shows the app name and window title when hovering.",
  "Prévia das janelas": "Window previews",
  "Miniaturas ao vivo das janelas ao parar o mouse num app aberto. Clique para trazer a janela; o X fecha.": "Live window thumbnails when hovering an open app. Click to bring the window up; the X closes it.",
  "Agrupar janelas": "Group windows",
  "Ligado: janelas do mesmo programa ficam num item só. Desligado: um item por janela.": "On: windows of the same app share one item. Off: one item per window.",
  "Botão Iniciar": "Start button",
  "Mostra o botão Iniciar (o raio).": "Shows the Start button (the bolt).",
  "Win+T e Win+1–0": "Win+T and Win+1–0",
  "Win+1…Win+0 abre o 1º…10º app da barra; Win+T alterna entre os apps abertos.": "Win+1…Win+0 opens the 1st…10th app on the bar; Win+T cycles through open apps.",
  "Modo jogo": "Game mode",
  "Esconde a barra enquanto um jogo, vídeo ou app está em tela cheia.": "Hides the bar while a game, video or app is full screen.",
  "Contador de janelas": "Window count",
  "Bolinha no canto do app com o número de janelas abertas.": "Badge on the app's corner with the number of open windows.",
  "Ocultar automaticamente": "Auto-hide",
  "A barra some quando o mouse sai dela e volta ao encostar o mouse na borda da tela.": "The bar hides when the mouse leaves it and comes back when the mouse touches the screen edge.",
  "Travar a barra": "Lock the bar",
  "Impede mudar os itens de lugar arrastando.": "Prevents moving items by dragging.",
  "Tamanho": "Size",
  "Escala da barra inteira (ícones, widgets e textos).": "Scale of the whole bar (icons, widgets and text).",
  "Espaçamento": "Spacing",
  "Espaço entre os itens da barra.": "Space between items on the bar.",
  "Padding": "Padding",
  "Espaço entre os itens e as bordas da barra.": "Space between the items and the bar's edges.",
  "Raio dos cantos": "Corner radius",
  "Arredondamento dos cantos dos apps e widgets.": "Roundness of app and widget corners.",
  "Distância da borda": "Edge distance",
  "Folga entre a barra e a borda da tela.": "Gap between the bar and the screen edge.",
  "Largura total": "Full width",
  "Ligado: a barra ocupa a largura toda da tela. Desligado: só o tamanho do conteúdo, centralizada.": "On: the bar spans the whole screen. Off: only as wide as its content, centered.",
  "Cartões dos apps": "App cards",
  "Fundo arredondado atrás de cada app.": "Rounded background behind each app.",
  "Ícones dos apps": "App icons",
  "Pequeno": "Small",
  "Médio": "Medium",
  "Grande": "Large",
  "Tamanho dos ícones dos apps.": "Size of the app icons.",
  "Indicador de aberto": "Open indicator",
  "Ponto": "Dot",
  "Linha": "Line",
  "Marca embaixo dos apps abertos.": "Mark under open apps.",
  "Ampliação": "Magnification",
  "Os ícones perto do cursor crescem, como no Dock do macOS.": "Icons near the cursor grow, like the macOS Dock.",
  "Relógio": "Clock",
  "Formato da hora na barra.": "Time format on the bar.",
  "Abrir com o Windows": "Open at login",
  "Abre o taskdock automaticamente quando você entra no Windows.": "Opens taskdock automatically when you sign in to Windows.",
  "Ordem dos itens": "Item order",
  "Restaurar": "Restore",
  "Restaurado": "Restored",
  "Volta widgets e apps para a posição original.": "Puts widgets and apps back in their original position.",
  "Posição": "Position",
  "Embaixo": "Bottom",
  "Em cima": "Top",
  "Borda da tela onde a barra fica.": "Screen edge where the bar sits.",
  "Substituir a barra do Windows": "Replace the Windows taskbar",
  "Esconde a barra de tarefas do Windows e reserva o espaço para o taskdock.": "Hides the Windows taskbar and reserves the space for taskdock.",
  "Barra de tarefas do Windows": "Windows taskbar",
  "Oculta": "Hidden",
  "Auto-ocultar": "Auto-hide",
  "Oculta: some de vez. Auto-ocultar: aparece ao encostar o mouse na borda da tela.": "Hidden: gone for good. Auto-hide: shows up when the mouse touches the screen edge.",
  "Voltar para a barra do Windows": "Go back to the Windows taskbar",
  "Fechar dock": "Quit dock",
  "Fecha o taskdock e devolve a barra de tarefas do Windows.": "Quits taskdock and brings back the Windows taskbar.",
  "Monitor": "Display",
  "Em qual monitor a barra fica. \"Todos\" mostra uma barra em cada monitor.": "Which display the bar is on. \"All\" shows a bar on every display.",
  " (principal)": " (main)",
  "Todos": "All",
  "Mostra a barra em todos os monitores": "Shows the bar on every display",
  "Informe latitude (-90 a 90) e longitude (-180 a 180), ou deixe as duas em branco.": "Enter latitude (-90 to 90) and longitude (-180 to 180), or leave both blank.",
  "Usando a localização do Windows.": "Using the Windows location.",
  "Salvo.": "Saved.",

  // ----- Configuracoes: widgets -----
  "App em foco": "App in focus",
  "Ícone, memória e CPU do app na frente": "Icon, memory and CPU of the front app",
  "Top memória": "Top memory",
  "Programas que mais usam memória": "Apps using the most memory",
  "Áudio": "Audio",
  "Microfone e som": "Microphone and sound",
  "Mídia": "Media",
  "Música ou vídeo tocando, com a capa": "Music or video playing, with artwork",
  "Brilho da tela": "Screen brightness",
  "Uso do processador": "Processor usage",
  "Uso da memória": "Memory usage",
  "Dispositivos": "Devices",
  "Bateria do mouse, teclado, fones...": "Mouse, keyboard, headphone battery...",
  "Bateria do notebook (só em notebooks)": "Laptop battery (laptops only)",
  "Ajustes rápidos": "Quick settings",
  "Abre as Configurações rápidas do Windows": "Opens Windows Quick Settings",
  "Liga/desliga o Wi-Fi e mostra as redes": "Turns Wi-Fi on/off and shows networks",
  "Liga/desliga o Bluetooth e mostra os dispositivos": "Turns Bluetooth on/off and shows devices",
  "Ícones ocultos": "Hidden icons",
  "Ícones da área de notificação do Windows": "Windows notification area icons",
  "Central de notificações": "Notification center",
  "Data, hora e clima": "Date, time and weather",
  "Mostrar a área de trabalho (minimiza tudo)": "Show the desktop (minimizes everything)",
  "{on} de {total} na barra": "{on} of {total} on the bar",

  // ----- Configuracoes: aparencia -----
  "Rosa": "Pink",
  "Vermelho": "Red",
  "Laranja": "Orange",
  "Amarelo": "Yellow",
  "Verde": "Green",
  "Ciano": "Cyan",
  "Azul": "Blue",
  "Índigo": "Indigo",
  "Roxo": "Purple",
  "Branco": "White",
  "Padrão": "Default",
  "Grafite": "Graphite",
  "Meia-noite": "Midnight",
  "Floresta": "Forest",
  "Aurora": "Aurora",
  "Pôr do sol": "Sunset",
  "Vidro fosco": "Frosted glass",
  "Minimalista": "Minimal",
  "Cor do Windows": "Windows color",
  "Outra cor": "Other color",
  "Estilo dos widgets": "Widget style",
  "Como os apps e widgets aparecem na barra: Sólido (cartões), Vidro (translúcido), Contorno (só a borda) ou Sem fundo.": "How apps and widgets look on the bar: Solid (cards), Glass (translucent), Outline (border only) or None.",
  "Sólido": "Solid",
  "Vidro": "Glass",
  "Contorno": "Outline",
  "Sem fundo": "None",
  "Cor dos widgets": "Widget color",
  "Cor de fundo dos cartões dos widgets e apps.": "Background color of the widget and app cards.",
  "Bordas": "Borders",
  "Linha fina em volta de cada widget.": "Thin line around each widget.",
  "Tipo": "Type",
  "Cor sólida, gradiente de duas cores, vidro fosco (o que está atrás fica borrado, como no Windows 11), transparente (só os widgets) ou uma imagem sua.": "Solid color, two-color gradient, frosted glass (what's behind is blurred, like Windows 11), transparent (widgets only) or your own image.",
  "Cor": "Color",
  "Gradiente": "Gradient",
  "Transparente": "Transparent",
  "Imagem": "Image",
  "Cor inicial": "Start color",
  "Cor final": "End color",
  "Direção": "Direction",
  "Opacidade": "Opacity",
  "Abaixo de 100% a barra fica translúcida e mostra o que está atrás.": "Below 100% the bar turns translucent and shows what's behind it.",
  "Cor do vidro": "Glass color",
  "Cor por cima do vidro fosco.": "Color over the frosted glass.",
  "Intensidade da cor": "Color intensity",
  "Quanto da cor aparece por cima do vidro: 0% é só o vidro.": "How much color shows over the glass: 0% is glass only.",
  "Trocar": "Change",
  "Escolher imagem": "Choose image",
  "Imagem inválida": "Invalid image",
  "Remover": "Remove",
  "A imagem cobre a barra inteira (corta o que sobrar). Prefira imagens largas.": "The image covers the whole bar (the rest is cropped). Wide images work best.",
  "Escurecer": "Darken",
  "Deixa a imagem mais escura para os widgets ficarem legíveis.": "Darkens the image so widgets stay readable.",
  "Desfoque": "Blur",
  "Desfoca a imagem.": "Blurs the image.",
};

/** Texto no idioma escolhido. `{nome}` no texto e trocado por `vars.nome`. */
function tr(text, vars) {
  let s = LANG === "en" ? (EN[text] ?? text) : text;
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  return s;
}

/** Traduz o HTML fixo da pagina: textos e os atributos title/placeholder/aria-label. */
function translateDom(root = document) {
  if (LANG !== "en") return;
  if (root === document && EN[document.title]) document.title = EN[document.title];
  const walker = document.createTreeWalker(root.body || root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const key = n.nodeValue.trim();
    if (key && EN[key] != null) n.nodeValue = n.nodeValue.replace(key, EN[key]);
  }
  for (const el of (root.body || root).querySelectorAll("[title],[placeholder],[aria-label]")) {
    for (const a of ["title", "placeholder", "aria-label"]) {
      const v = el.getAttribute(a);
      if (v && EN[v] != null) el.setAttribute(a, EN[v]);
    }
  }
}

/** O config.json manda: se ele diz outro idioma (ex.: localStorage limpo), acerta e recarrega. */
function syncLang(cfg) {
  const want = cfg && cfg.language === "en" ? "en" : "pt";
  if (want !== LANG) {
    localStorage.setItem(LANG_KEY, want);
    location.reload();
  }
}

translateDom();
// Trocou o idioma nas configuracoes: recarrega para montar tudo de novo no idioma novo.
window.__TAURI__?.event.listen("language-changed", (e) => {
  if ((e.payload === "en" ? "en" : "pt") !== LANG) {
    localStorage.setItem(LANG_KEY, e.payload);
    location.reload();
  }
});

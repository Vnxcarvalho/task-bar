# Dockia

> Antes chamado **taskdock**. Ao atualizar (ou instalar o Dockia por cima), o taskdock
> antigo é removido sozinho e as configurações continuam.

Barra para Windows 11 que substitui a barra de tarefas nativa: apps abertos e fixados,
widgets do sistema, prévia das janelas e muitas opções de aparência. Feita com
**Tauri 2** (Rust + WebView2): leve, instalador de ~1,4 MB.

## Download

**[⬇ Baixar a versão mais recente](https://github.com/Vnxcarvalho/task-bar/releases/latest)**

Na página da versão, em *Assets*, escolha:

| Arquivo | Para quem |
| --- | --- |
| `Dockia_<versão>_x64-setup.exe` | **Recomendado.** Instala para o seu usuário (sem pedir administrador), cria atalho no menu Iniciar e aparece em "Aplicativos instalados" para desinstalar. |
| `Dockia_<versão>_x64_portable.exe` | Versão portátil: um único `.exe`, roda sem instalar. |

Requisitos: Windows 10/11 64 bits com o WebView2 (já vem no Windows 11; no Windows 10 o
instalador baixa se faltar).

> **Aviso do Windows SmartScreen:** o executável não tem assinatura digital paga, então o
> Windows pode mostrar "O Windows protegeu o computador". Clique em **Mais informações →
> Executar assim mesmo**. O código-fonte completo está neste repositório.

## Atualizações

O Dockia procura versões novas sozinho (ao abrir e a cada 6 horas). Quando sai uma,
aparece o botão **Atualizar** na barra: clique para ver as novidades e em **Baixar e
instalar**. Ele fecha, atualiza e abre de novo. Também dá para procurar na hora em
Configurações → **Sobre**.

As atualizações são assinadas digitalmente: o app só instala pacotes publicados por este
repositório.

## Recursos

- **Apps**: janelas abertas (agrupadas por programa ou uma por janela), apps fixados,
  contador de janelas, indicador de aberto/em foco. Clique abre, traz para frente, minimiza
  ou alterna entre janelas; botão direito fixa/desafixa e fecha.
- **Prévia das janelas**: miniaturas ao vivo ao parar o mouse num app aberto; clique para
  trazer a janela, `X` para fechá-la.
- **Botão Iniciar** (o raio), **Win+1…Win+0** para abrir o N-ésimo app e **Win+T** para
  alternar entre os apps.
- **Widgets**: app em foco (um por monitor, com memória e CPU), programas que mais usam
  memória, microfone/som, mídia em reprodução, brilho, CPU, RAM, bateria, bateria dos
  dispositivos (mouse/teclado Logitech via receptor e aparelhos Bluetooth), Wi-Fi,
  Bluetooth, hotspot, ícones ocultos, notificações, data/hora/clima e mostrar a área de
  trabalho. Cada um pode ser arrastado e escondido. Quando falta espaço, os menos
  essenciais somem sozinhos.
- **Painel de Wi-Fi e Bluetooth** próprio (a setinha ">"): redes por perto, conectar com
  senha e desconectar; aparelhos Bluetooth pareados, conectados e bateria. O Windows 11
  só mostra as redes para apps com a **Localização** ligada.
- **Ícones ocultos**: o painel de ícones da bandeja do Windows, aberto centralizado em
  cima do botão.
- **Arraste para reorganizar** apps, widgets e o botão Iniciar (a ordem fica salva).
- **Modo jogo**: a barra desce e some quando um app está em tela cheia.
- **Ocultar automaticamente**: some quando o mouse sai e volta ao encostar na borda.
- **Vários monitores**: escolha o monitor ou mostre uma barra em **todos**.

## Configurações

Clique com o botão direito no fundo da barra → **Configurações**. Tudo vale na hora:

- **Geral**: nomes ao passar o mouse, prévia das janelas, agrupar janelas, botão
  Iniciar, atalhos Win, modo jogo, contadores dos apps, ocultar automaticamente e travar
  a barra.
- **Aparência**: temas prontos, cor de destaque (ou a do Windows), estilo dos widgets
  (sólido, vidro, contorno, sem fundo), cor e bordas; fundo da barra em cor, gradiente,
  **vidro fosco** (acrílico do Windows), transparente ou imagem; tamanho, espaçamento,
  padding, raio dos cantos, distância da borda, largura total, cartões, tamanho dos
  ícones, indicador e ampliação (efeito Dock do macOS).
- **Comportamento**: relógio 24 h/12 h, abrir com o Windows, restaurar a ordem dos itens.
- **Tela**: barra embaixo ou em cima, substituir a barra do Windows (oculta ou
  auto-ocultar), monitor.
- **Clima**: latitude/longitude (em branco usa a localização do Windows).
- **Widgets**: lista com ícone e legenda para ligar e desligar cada um.

As opções ficam em `%APPDATA%\dev.taskdock.app\config.json`.

## Voltar para a barra do Windows

- Botão direito na barra → **Fechar**, ou em Configurações → Tela → **Fechar dock**: a
  barra nativa volta na hora.
- Se o Dockia travar ou for encerrado à força, um processo vigia devolve a barra.
- Se ainda assim ela ficar sumida, pressione **Win + R** e rode:

  ```
  "%LOCALAPPDATA%\Dockia\Dockia.exe" --restore-taskbar
  ```

  (na versão portátil, use o caminho de onde está o `.exe`).

Para desinstalar: **Configurações do Windows → Aplicativos → Aplicativos instalados →
Dockia → Desinstalar**. O desinstalador fecha o Dockia, devolve a
barra do Windows como era antes e remove o "abrir com o Windows" (gancho em
[`src-tauri/windows/hooks.nsh`](src-tauri/windows/hooks.nsh), que roda `Dockia.exe --uninstall`).

Se a barra ficou sumida depois de desinstalar uma versão anterior: Gerenciador de Tarefas
→ **Windows Explorer** → **Reiniciar**, e desmarque **Configurações → Personalização →
Barra de tarefas → Comportamentos → Ocultar automaticamente a barra de tarefas**.

## Compilar a partir do código

Pré-requisitos: [Rust](https://rustup.rs) (toolchain MSVC) e [Node.js](https://nodejs.org).

```powershell
npm install        # instala o CLI do Tauri
npm run dev        # roda em modo desenvolvimento (recarrega ao salvar)
npm run build      # gera o .exe e o instalador em src-tauri\target\release\
```

Feche o Dockia antes de rodar de novo: com ele aberto, o `.exe` fica travado e
a compilação falha com "Acesso negado".

## Publicar uma versão nova

O GitHub Actions ([`release.yml`](.github/workflows/release.yml)) compila, assina e publica
a release sempre que chega uma tag `v*`.

### Configuração única: chave de assinatura

As atualizações são assinadas com uma chave do Tauri. A pública fica em
`src-tauri/tauri.conf.json` (`plugins.updater.pubkey`); a privada fica só na sua máquina,
em `~/.tauri/taskdock.key`, com a senha em `~/.tauri/taskdock.key.password`.

O workflow precisa de dois *secrets* do repositório (**Settings → Secrets and variables →
Actions**):

| Secret | Valor |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | conteúdo de `~/.tauri/taskdock.key` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | senha dessa chave |

Pelo [GitHub CLI](https://cli.github.com), num terminal bash (Git Bash):

```bash
gh secret set TAURI_SIGNING_PRIVATE_KEY --repo Vnxcarvalho/task-bar --body "$(cat ~/.tauri/taskdock.key)"
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --repo Vnxcarvalho/task-bar --body "$(cat ~/.tauri/taskdock.key.password)"
gh secret list --repo Vnxcarvalho/task-bar   # confere se os dois aparecem
```

Guarde a chave privada com cuidado (e faça backup): sem ela não dá para publicar
atualizações que os apps instalados aceitem. Se trocar de chave, quem tem uma versão antiga
precisa reinstalar manualmente.

### Soltar uma versão

Com tudo commitado na `main`:

```powershell
npm run release -- 0.3.0 "- Novidade 1\n- Correção 2"
```

O script ([`scripts/release.mjs`](scripts/release.mjs)):

1. recusa se houver mudanças sem commit ou se a tag já existir;
2. atualiza a versão em `tauri.conf.json`, `package.json`, `Cargo.toml` e nos lockfiles;
3. faz o commit "Versão X.Y.Z" e cria a tag anotada `vX.Y.Z` com as notas;
4. envia o commit e a tag.

As notas (use `\n` para quebrar linha) aparecem na página da release e no aviso de
atualização dentro do app. Sem notas, fica "Versão X.Y.Z do Dockia.".

Em uns 5 a 7 minutos a release aparece com o instalador (`_x64-setup.exe` e `.sig`), a
versão portátil (`_x64_portable.exe` e `.sig`) e o `latest.json`, e quem já tem o app recebe o aviso.
A versão instalada se atualiza pelo instalador; a portátil (a partir da 0.3.1) troca o próprio
`.exe` no lugar, pela entrada `windows-x86_64-portable` do `latest.json`.
Acompanhe em **Actions** ou com `gh run watch`.

> Prefira sempre o script. Se criar a tag na mão, a versão em `tauri.conf.json` precisa ser
> igual à tag (sem o `v`), senão o workflow para com "A tag ... não bate com a versão".

### Republicar uma versão

Para refazer uma release que já existe (por exemplo, depois de corrigir o workflow), rode
o workflow manualmente informando a tag. Os arquivos da release são substituídos:

```bash
gh workflow run release.yml --repo Vnxcarvalho/task-bar --ref main -f tag=v0.2.0
```

Ou em **Actions → Release → Run workflow**. O workflow usado é o da `main`, mas o código
compilado é o da tag.

## Estrutura

```
ui/                     frontend (HTML/CSS/JS puro, sem bundler)
  index.html main.js style.css      a barra
  settings.*                        janela de configurações
  menu.*  preview.*                 menu do botão direito e prévia das janelas
  radio.*                           painel de Wi-Fi e Bluetooth
src-tauri/
  tauri.conf.json       janelas, CSP e instalador
  src/main.rs           estado, laço de atualização, comandos, esconder/mostrar
  src/sys.rs            Win32: janelas, ícones, CPU/RAM/bateria, tela cheia
  src/extras.rs         áudio, mídia, brilho, rádios, localização, atalhos do sistema
  src/devices.rs        bateria dos dispositivos (HID++ da Logitech e Bluetooth)
  src/net.rs            redes Wi-Fi e aparelhos Bluetooth (painel próprio)
  src/taskbar.rs        esconder/restaurar a barra nativa, faixa AppBar, processo vigia
  src/preview.rs        miniaturas DWM das janelas
  src/hotkeys.rs        Win+1…0 e Win+T (hook de teclado)
  src/startup.rs        abrir com o Windows
  src/update.rs         procurar, baixar e instalar atualizações
  src/config.rs         config.json
```

## Limitações conhecidas

- Apps da Microsoft Store (UWP, ex.: Configurações, Calculadora) ainda não podem ser fixados.
  Os ícones de todos os apps seguem o AppUserModelID da janela, como a barra do Windows
  (ex.: o roxo do Brave Nightly, que usa o mesmo `brave.exe` do Brave).
- Outros programas que também substituem a barra de tarefas podem conflitar com este.

## Privacidade

Sem conta, nada sai do seu computador. A Conta Dockia (opcional) guarda nome, e-mail, foto
e os perfis de configuração que você salvar. Detalhes em
[Política de Privacidade](docs/PRIVACY.md).

## Licença

[MIT](LICENSE)

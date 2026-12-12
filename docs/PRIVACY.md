# Política de Privacidade do Dockia

_Última atualização: 11 de dezembro de 2026_

O Dockia é uma barra para Windows de código aberto
([github.com/Vnxcarvalho/task-bar](https://github.com/Vnxcarvalho/task-bar)). Esta página
explica quais dados ele usa, onde ficam e como apagar.

## Resumo

- Sem conta, **nada sai do seu computador**: tema, widgets, apps fixados e demais
  configurações ficam só no seu dispositivo.
- A **Conta Dockia** é opcional. Ao entrar com Google, o Dockia guarda seu nome, e-mail,
  foto e os **perfis de configuração** que você salvar, para usar os mesmos perfis em outros
  dispositivos.
- O Dockia **não vende, não compartilha para publicidade e não usa seus dados para rastrear
  você**. Não há anúncios nem telemetria.

## Conta Dockia (login com Google)

Quando você clica em **Entrar com Google** na aba Contas, o login é feito pelo Google e pelo
[Supabase](https://supabase.com), o serviço que hospeda a conta do Dockia. O Dockia recebe
do Google somente:

- seu **nome**, **e-mail** e **foto de perfil**;
- um identificador da conta.

O Dockia **não** pede acesso ao seu Gmail, Drive, contatos, agenda nem a nenhum outro dado
da sua conta Google.

Com a conta conectada, o Dockia guarda no Supabase os **perfis de configuração** que você
salvar na aba Contas. Um perfil pode conter: tema e cores, posição e tamanho da barra, quais
widgets aparecem e como, imagens personalizadas (logo e fundo, se você usar) e a lista de
apps fixados (nome e caminho do programa no seu computador). Cada conta só consegue ler e
alterar os próprios perfis.

O acesso de login fica guardado no Cofre de Credenciais do Windows do seu dispositivo, não em
arquivos de texto.

## Integrações (opcional)

Na seção **Integrações** da aba Contas é possível adicionar, pelo link recebido da sua
equipe, uma ferramenta compatível com o Dockia. Cada integração usa uma conta própria,
naquele serviço, e serve só para mostrar avisos no seu computador. Sem integração
adicionada, nada é enviado a nenhum desses serviços.

## Serviços de terceiros usados pelo app

- **Clima no relógio:** a previsão vem do [Open-Meteo](https://open-meteo.com), usando a
  localização que você informar nas Configurações (latitude e longitude). Desligue o clima
  no widget Relógio para não fazer essa consulta.
- **Atualizações:** o Dockia consulta o GitHub para saber se há versão nova e baixar a
  atualização.
- **Foto do perfil:** a foto da sua conta Google é baixada dos servidores do Google para
  aparecer na aba Contas.

Esses serviços recebem o endereço IP do seu computador ao serem acessados, como acontece em
qualquer conexão com a internet.

## Como apagar seus dados

- **Neste dispositivo:** clique em **Sair** na Conta Dockia (apaga o acesso salvo) e
  desinstale o app.
- **Na nuvem:** exclua os perfis na aba Contas (a exclusão vale para todos os dispositivos).
  Para apagar a conta inteira (nome, e-mail, foto e perfis), abra um pedido em
  [Issues do repositório](https://github.com/Vnxcarvalho/task-bar/issues) com o título
  "Excluir minha conta Dockia"; não escreva dados pessoais na issue, entraremos em contato
  pelo e-mail da conta.
- Você também pode remover o acesso do Dockia à sua conta Google em
  [myaccount.google.com/permissions](https://myaccount.google.com/permissions).

## Mudanças nesta política

Se esta política mudar, a nova versão fica nesta página, com a data no topo.

---

# Dockia Privacy Policy (English)

_Last updated: December 11, 2026_

Dockia is an open-source taskbar for Windows
([github.com/Vnxcarvalho/task-bar](https://github.com/Vnxcarvalho/task-bar)).

- **Without an account, nothing leaves your computer.** Theme, widgets, pinned apps and
  other settings stay on your device.
- The **Dockia account is optional.** When you sign in with Google, Dockia receives only
  your **name, email address and profile photo** (plus an account identifier) and stores
  the **setup profiles** you save, so you can use them on your other devices. Profiles may
  include theme and colors, bar layout, widget options, custom images and the list of
  pinned apps (name and program path). Data is hosted on [Supabase](https://supabase.com)
  and each account can only read and change its own profiles.
- Dockia does **not** request access to Gmail, Drive, contacts, calendar or any other
  Google data, and does **not** sell or share your data for advertising. There are no ads
  and no telemetry.
- Optional **integrations**, added from a link your team gives you, use their own account
  on that service and only show alerts on your computer. Without one, nothing is sent.
- Third-party services: weather from [Open-Meteo](https://open-meteo.com) using the
  location you enter (turn weather off in the Clock widget to avoid it), update checks on
  GitHub, and your Google profile photo from Google's servers.
- **Delete your data:** click **Sign out** and uninstall to clear this device; delete
  profiles in the Accounts tab to remove them from the cloud; to delete your whole account,
  open an issue titled "Delete my Dockia account" in the
  [repository](https://github.com/Vnxcarvalho/task-bar/issues) without personal details and
  we will contact you at your account email. You can also revoke Dockia's access at
  [myaccount.google.com/permissions](https://myaccount.google.com/permissions).

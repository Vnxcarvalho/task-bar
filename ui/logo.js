// Logo do botao Iniciar (ui/logos/<id>.png), usada pela barra e pelas configuracoes.
// Fica em `appearance.logo` (localStorage): uma das logos abaixo, a enviada pelo usuario
// ("custom") ou nada = a do Dockia (padrao). Ids antigos (as logos coloridas do taskdock,
// removidas) caem no padrao.

const DEFAULT_LOGO = "dockia";

const LOGOS = [
  // Logos classicas do Windows (a do Dockia e o botao "padrao", sem id).
  ["windows-xp", "Windows XP"],
  ["windows-7", "Windows 7"],
  ["windows-11", "Windows 11"],
];

/** Logo padrao. Antes acompanhava a cor de destaque (logos coloridas); hoje e sempre a do
 *  Dockia. O nome ficou pelos lugares que ainda chamam com a cor. */
function logoForAccent() {
  return DEFAULT_LOGO;
}

// Logo enviada pelo usuario (`appearance.logo = "custom"`): PNG 128x128 em data URL, numa
// chave separada (como a imagem de fundo).
const CUSTOM_LOGO_KEY = "appearanceLogo";
const customLogo = () => localStorage.getItem(CUSTOM_LOGO_KEY);

/** Logo em uso para a aparencia `a` (escolhida, enviada ou automatica). */
function currentLogo(a) {
  if (a?.logo === "custom" && customLogo()) return "custom";
  return LOGOS.some(([id]) => id === a?.logo) ? a.logo : logoForAccent(a?.accent);
}

const logoSrc = (id) => (id === "custom" ? customLogo() || logoSrc(logoForAccent()) : `logos/${id}.png`);

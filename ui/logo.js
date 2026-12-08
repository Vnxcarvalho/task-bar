// Logo do botao Iniciar (ui/logos/<cor>.png), usada pela barra e pelas configuracoes.
// Fica em `appearance.logo` (localStorage): uma das cores abaixo, ou nada = automatica,
// que acompanha a cor de destaque.

const LOGOS = [
  // id, nome, matiz (0-360) usado pela escolha automatica
  ["rosa", "Rosa", 340],
  ["vermelha", "Vermelha", 0],
  ["laranja", "Laranja", 32],
  ["verde", "Verde", 100],
  ["azul", "Azul", 200],
  ["roxa", "Roxa", 275],
  ["branca", "Branca", null],
  // Logos classicas do Windows (fora da escolha automatica pela cor).
  ["windows-xp", "Windows XP", null],
  ["windows-7", "Windows 7", null],
  ["windows-11", "Windows 11", null],
];

const DEFAULT_ACCENT = "#ff2d55";

/** Logo que combina com a cor de destaque: a de matiz mais proximo; branca para cores
 *  sem saturacao (cinza, branco). */
function logoForAccent(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || DEFAULT_ACCENT);
  if (!m) return "rosa";
  const n = parseInt(m[1], 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (s < 0.25 || l > 0.9) return "branca";
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  let best = "rosa";
  let bestDist = Infinity;
  for (const [id, , hue] of LOGOS) {
    if (hue == null) continue;
    const dist = Math.min(Math.abs(h - hue), 360 - Math.abs(h - hue));
    if (dist < bestDist) {
      bestDist = dist;
      best = id;
    }
  }
  return best;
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

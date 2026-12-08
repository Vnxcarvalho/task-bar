// Solta uma versao nova: atualiza o numero da versao, faz o commit, cria a tag e envia.
// O GitHub Actions (.github/workflows/release.yml) compila e publica a release; quem tem
// o taskdock instalado recebe o aviso de atualizacao.
//
//   npm run release -- 0.2.0 "Novidades: ...; Correcoes: ..."
//
// Versao de teste (ex.: da develop): use um sufixo, como 0.3.11-dev.1. Ela sai como
// pre-release e quem usa a versao normal nao recebe o aviso de atualizacao.
//
// As notas aparecem na pagina da release e no aviso dentro do app. Use \n para quebrar
// linha (ex.: "- Item 1\n- Item 2").
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const [version, notesArg = ""] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version || "")) {
  console.error('Uso: npm run release -- <versao> "<notas>"   (ex.: 0.2.0 ou, de teste, 0.2.1-dev.1)');
  process.exit(1);
}
const notes = notesArg.replace(/\\n/g, "\n").trim();
const tag = `v${version}`;
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

if (git("status", "--porcelain", "--untracked-files=no")) {
  console.error("Há mudanças sem commit. Faça o commit (ou descarte) antes de soltar uma versão.");
  process.exit(1);
}
if (git("tag", "-l", tag)) {
  console.error(`A tag ${tag} já existe.`);
  process.exit(1);
}

/** Troca a versao preservando o fim de linha (CRLF) do arquivo. */
function bump(path, re, value) {
  const s = readFileSync(path, "utf8");
  if (!re.test(s)) throw new Error(`Versão não encontrada em ${path}`);
  writeFileSync(path, s.replace(re, value));
}

bump("src-tauri/tauri.conf.json", /("version":\s*")[^"]+(")/, `$1${version}$2`);
bump("package.json", /("version":\s*")[^"]+(")/, `$1${version}$2`);
bump("src-tauri/Cargo.toml", /^(version\s*=\s*")[^"]+(")/m, `$1${version}$2`);
bump("src-tauri/Cargo.lock", /(name = "taskdock"\r?\nversion = ")[^"]+(")/, `$1${version}$2`);
try {
  bump("package-lock.json", /("name":\s*"taskdock",\s*"version":\s*")[^"]+(")/g, `$1${version}$2`);
} catch {}

git("add", "src-tauri/tauri.conf.json", "package.json", "package-lock.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock");
git("commit", "-m", `Versão ${version}`);
git("tag", "-a", tag, "-m", notes || `Versão ${version}`);
git("push", "origin", "HEAD");
git("push", "origin", tag);

const repo = git("remote", "get-url", "origin").replace(/\.git$/, "").replace(/^git@github\.com:/, "https://github.com/");
console.log(`\nVersão ${version} enviada. Acompanhe a publicação em ${repo}/actions`);

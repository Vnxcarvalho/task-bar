// Usado pelo workflow de release: acrescenta a versao portatil ao latest.json, para que o
// .exe portatil se atualize no proprio lugar (o app procura a entrada
// "windows-x86_64-portable"; ver src-tauri/src/update.rs).
//
//   node scripts/add-portable.mjs <latest.json> <arquivo.sig> <url do .exe portatil>
import { readFileSync, writeFileSync } from "node:fs";

const [jsonPath, sigPath, url] = process.argv.slice(2);
if (!jsonPath || !sigPath || !url) {
  console.error("Uso: node scripts/add-portable.mjs <latest.json> <arquivo.sig> <url>");
  process.exit(1);
}

const latest = JSON.parse(readFileSync(jsonPath, "utf8"));
latest.platforms ??= {};
latest.platforms["windows-x86_64-portable"] = {
  signature: readFileSync(sigPath, "utf8").trim(),
  url,
};
writeFileSync(jsonPath, JSON.stringify(latest, null, 2));
console.log(`windows-x86_64-portable -> ${url}`);

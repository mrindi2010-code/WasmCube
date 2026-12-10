// WasmCube — empaqueta el emulador en un único HTML (sin dependencias, funciona con doble clic).
//   node build/build.mjs            → build/WasmCube-<versión>.html
// Toma index.html y sustituye cada <link rel="stylesheet"> y cada <script src> por su contenido en línea,
// en el mismo orden. La versión sale de WASMCUBE_VERSION en js/core/constants.js.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const read = rel => readFileSync(join(root, rel), "utf8");

const version = (read("js/core/constants.js").match(/WASMCUBE_VERSION\s*=\s*"([^"]+)"/) || [])[1];
if (!version) throw new Error("No se encuentra WASMCUBE_VERSION en js/core/constants.js");

let html = read("index.html");
let css = 0, js = 0;

// Hojas de estilo
html = html.replace(/<link\s+rel="stylesheet"\s+href="([^"]+)"\s*\/?>/g, (_, href) => {
  css++;
  return "<style>\n" + read(href).replace(/<\/style/gi, "<\\/style") + "\n</style>";
});

// Scripts (los defer pasan a ser scripts normales: están al final del <body>, así que el orden y el DOM no cambian)
html = html.replace(/<script\s+(?:defer\s+)?src="([^"]+)"\s*(?:defer\s*)?><\/script>/g, (_, src) => {
  js++;
  const code = read(src).replace(/<\/script/gi, "<\\/script");
  return "<script>\n// ---- " + src + " ----\n" + code + "\n</script>";
});

if (/<script[^>]+src=|<link[^>]+stylesheet/i.test(html)) throw new Error("Quedan recursos externos sin empaquetar");

const banner = "<!--\n  WasmCube " + version + " — emulador de GameCube en un solo archivo.\n" +
  "  Código abierto bajo licencia MIT: https://github.com/mrindi2010-code/WasmCube\n" +
  "  Generado con build/build.mjs; no editar a mano.\n-->\n";
html = html.replace(/^<!DOCTYPE html>\s*/i, "<!DOCTYPE html>\n" + banner);

const out = join(here, "WasmCube-" + version + ".html");
writeFileSync(out, html);
console.log("WasmCube " + version + ": " + css + " CSS + " + js + " JS → " + out + " (" + Math.round(html.length / 1024) + " KB)");

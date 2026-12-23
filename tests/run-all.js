// Ejecuta todas las pruebas sin navegador (las mismas que lista el README). Uso: node tests/run-all.js  (o npm test)
"use strict";
const { spawnSync } = require("child_process"), path = require("path");
// "archivo|VAR=valor": la misma prueba con una variable de entorno (jit.test.js con JIT=wasm prueba el JIT a Wasm)
const tests = ["core.test.js", "gpu.test.js", "gxstate.test.js", "vtx.test.js", "jit.test.js", "jit.test.js|JIT=wasm", "wasmjit.test.js", "input.test.js", "audio.test.js",
  "memcard.test.js", "savestate.test.js", "stability.test.js", "report.test.js", "launcher.smoke.js"];
let failed = 0;
for (const t of tests) {
  const [file, env] = t.split("|"), [k, v] = (env || "").split("=");
  const r = spawnSync(process.execPath, [path.join(__dirname, file)], { encoding: "utf8", env: env ? { ...process.env, [k]: v } : process.env });
  const out = ((r.stdout || "") + (r.stderr || "")).trim().split("\n");
  const ok = r.status === 0;
  if (!ok) failed++;
  console.log((ok ? "  ok    " : "  FALLO ") + t.padEnd(22) + (out[out.length - 1] || ""));
  if (!ok) console.log(out.slice(-15).map(l => "        " + l).join("\n"));
}
console.log(failed ? failed + " pruebas fallidas" : "Todas las pruebas OK");
process.exit(failed ? 1 : 0);

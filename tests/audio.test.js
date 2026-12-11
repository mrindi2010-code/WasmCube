// Pruebas de la salida de sonido (sin tarjeta de sonido):  node tests/audio.test.js
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const ctx = vm.createContext({ console });
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "js", "core", "audio.js"), "utf8"), ctx, { filename: "audio.js" });
const run = c => vm.runInContext(c, ctx);

let failed = 0, passed = 0;
const check = (n, c, x = "") => { if (c) passed++; else { failed++; console.error("FALLO: " + n + (x ? " → " + x : "")); } };

// La salida de reserva (ScriptProcessor) compila el mismo núcleo con new Function
run(`globalThis.Core = new Function(AUDIO_CORE_SRC + "\\nreturn CubeAudioCore;")();`);
check("el núcleo compila fuera del worklet", run(`typeof Core`) === "function");
check("el worklet registra cube-audio", run(`AUDIO_WORKLET_SRC.includes('registerProcessor("cube-audio"')`));

// 32 kHz → 32 kHz: tras llenar la cola, sale la misma señal (rampa) por los dos canales
run(`globalThis.c = new Core(32000); const d = new Float32Array(32000 * 2 * 0.2);
     for (let i = 0; i < d.length / 2; i++) { d[2 * i] = (i % 100) / 100; d[2 * i + 1] = -(i % 100) / 100; }
     c.msg(d); globalThis.L = new Float32Array(128); globalThis.R = new Float32Array(128); c.render(L, R);`);
check("suena con la cola llena", run(`L.some(v => v !== 0)`), run(`Array.from(L.slice(0, 4)).join()`));
check("izquierdo y derecho separados", run(`L.every((v, i) => Math.abs(v + R[i]) < 1e-6)`));
// 48 kHz: config de frecuencia
run(`c.msg({ cfg: { rate: 48000, latency: 0.15 } })`);
check("frecuencia y latencia configurables", run(`c.rate === 48000 && Math.abs(c.target - 7200) < 1e-6`));
// Cola vacía → silencio (no ruido ni NaN)
run(`globalThis.e = new Core(48000); e.render(L, R);`);
check("sin datos: silencio", run(`L.every(v => v === 0) && R.every(v => v === 0)`));
// "clear" vacía la cola
run(`c.msg("clear")`); check("clear vacía la cola", run(`c.fill === 0 && c.q.length === 0`));

// Emulación al 75 %: el audio se estira pero el tono (1 kHz) no baja, y no hay cortes
run(`globalThis.tone = speed => { const c = new Core(48000); let ph = 0, acc = 0;
  const feed = n => { const d = new Float32Array(n * 2); for (let i = 0; i < n; i++) { const v = 0.5 * Math.sin(2 * Math.PI * 1000 * ph++ / 32000); d[2 * i] = v; d[2 * i + 1] = v; } c.msg(d); };
  feed(4000); const L = new Float32Array(128), R = new Float32Array(128), out = [];
  for (let k = 0; k < 2000; k++) { acc += 128 * 32000 / 48000 * speed; const n = Math.floor(acc); acc -= n; feed(n); c.render(L, R); if (k >= 1000) out.push(...L); }
  let last = -1, sum = 0, cnt = 0, quiet = 0;
  for (let i = 1; i < out.length; i++) if (out[i - 1] < 0 && out[i] >= 0) { if (last >= 0) { sum += i - last; cnt++; if (i - last > 100) quiet++; } last = i; }
  return { hz: 48000 / (sum / cnt), quiet, r: c.r }; }`);
for (const sp of [1, 0.75, 0.5]) {
  const t = run(`tone(${sp})`);
  check(`tono a ${sp * 100} % de velocidad`, Math.abs(t.hz - 1000) < 5 && t.quiet === 0, JSON.stringify(t));
}

if (failed) { console.error(`${failed} fallidas, ${passed} OK`); process.exit(1); }
console.log(`Sonido OK (${passed} pruebas)`);

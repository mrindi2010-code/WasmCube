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

// La emulación se para (sin datos): el sonido se desvanece sin saltos y luego calla; al volver entra con fundido
{ const r = run(`(() => { const c = new Core(48000); let ph = 0;
    const feed = n => { const d = new Float32Array(n * 2); for (let i = 0; i < n; i++) { const v = 0.5 * Math.sin(2 * Math.PI * 1000 * ph++ / 32000); d[2 * i] = v; d[2 * i + 1] = v; } c.msg(d); };
    feed(8000); const L = new Float32Array(128), R = new Float32Array(128), out = [];
    for (let k = 0; k < 120; k++) { c.render(L, R); out.push(...L); }       // ~0,3 s sin datos nuevos
    feed(8000); for (let k = 0; k < 60; k++) { c.render(L, R); out.push(...L); }
    let jump = 0, zeros = 0; for (let i = 1; i < out.length; i++) { jump = Math.max(jump, Math.abs(out[i] - out[i - 1])); if (out[i] === 0) zeros++; }
    return { jump, zeros, back: Math.max(...out.slice(130 * 128, 150 * 128).map(Math.abs)) }; })()`);
  check("sin datos: fundido sin chasquidos", r.jump < 0.1 && r.zeros > 1000 && r.back > 0.45, JSON.stringify(r)); }

// Voz de JAudio con el mezclador automático (0x58 = 1): 0x50 = panorama (0 izquierda, 0x7F derecha), 0x52 = volumen
const dsp = vm.createContext({ console, Math });
for (const f of ["constants.js", "dsp.js"]) vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "js", "core", f), "utf8"), dsp, { filename: f });
const jaMix = (pan, vol) => vm.runInContext(`(() => {
  const bus = { mem8: new Uint8Array(0x10000), aram8: new Uint8Array(0x10000) };
  for (let i = 0; i < 0x4000; i += 2) { const v = Math.round(Math.sin(i / 20) * 20000) & 0xFFFF; bus.aram8[i] = v >> 8; bus.aram8[i + 1] = v & 255; }
  const u = new DspUcodeHle(bus, "jaudio", 0), m = bus.mem8, pb = 0x1000, w16 = (o, x) => { m[pb + o] = x >> 8; m[pb + o + 1] = x & 255; };
  w16(0x00, 1); w16(0x04, 0x1000); w16(0x100, 0x10); w16(0x11C, 0); w16(0x11E, 0x1F00);
  w16(0x50, ${pan} << 8); w16(0x52, ${vol} << 8); w16(0x58, 1);
  u.jaPb = 0x80000000 + pb; u.jaVoices = 1;
  const mix = new Float32Array(160), e = [0, 0];
  for (let k = 0; k < 3; k++) { mix.fill(0); u.jaVoicesMix(mix, 80); }
  for (let i = 0; i < 80; i++) { e[0] += mix[2 * i] ** 2; e[1] += mix[2 * i + 1] ** 2; }
  return e.map(x => Math.sqrt(x / 80));
})()`, dsp);
{ const [l, r] = jaMix(0x7F, 0x7F); check("JAudio: 0x50 = 0x7F suena a la derecha", r > 5000 && l < r * 0.02, l + "/" + r); }
{ const [l, r] = jaMix(0x40, 0x7F); check("JAudio: 0x50 = 0x40 suena al centro", Math.abs(l - r) < r * 0.03, l + "/" + r); }
{ const [l, r] = jaMix(0x00, 0x7F); check("JAudio: 0x50 = 0 suena a la izquierda", l > 5000 && r < l * 0.02, l + "/" + r); }
{ const [l, r] = jaMix(0x40, 0x00); check("JAudio: 0x52 = 0 no suena", l === 0 && r === 0, l + "/" + r); }

// Voz de JAudio con bucle: 0x110 = inicio, 0x114 = fin, 0x11C = total. Detrás del fin del bucle la ARAM tiene otra cosa
// (aquí, ruido a toda escala) que no debe sonar nunca; la voz sigue sonando tras varias vueltas.
{ const r = vm.runInContext(`(() => {
  const bus = { mem8: new Uint8Array(0x10000), aram8: new Uint8Array(0x10000) }, LS = 300, LE = 1000, N = 5000;
  for (let i = 0; i < N; i++) { const v = (i < LE ? Math.round(Math.sin(i / 7) * 20000) : (i & 1 ? 32767 : -32768)) & 0xFFFF; bus.aram8[2 * i] = v >> 8; bus.aram8[2 * i + 1] = v & 255; }
  const u = new DspUcodeHle(bus, "jaudio", 0), m = bus.mem8, pb = 0x1000, w16 = (o, x) => { m[pb + o] = x >> 8; m[pb + o + 1] = x & 255; };
  w16(0x00, 1); w16(0x04, 0x1000); w16(0x100, 0x10); w16(0x102, 0xFFFF);
  w16(0x110, 0); w16(0x112, LS); w16(0x114, 0); w16(0x116, LE); w16(0x11C, 0); w16(0x11E, N);
  w16(0x50, 0); w16(0x52, 0x7F00); w16(0x58, 1);
  u.jaPb = 0x80000000 + pb; u.jaVoices = 1;
  const mix = new Float32Array(160); let peak = 0, last = 0;
  for (let k = 0; k < 60; k++) { mix.fill(0); u.jaVoicesMix(mix, 80);
    for (let i = 0; i < 160; i++) peak = Math.max(peak, Math.abs(mix[i]));
    last = 0; for (let i = 0; i < 80; i++) last = Math.max(last, Math.abs(mix[2 * i])); }
  return { peak: Math.round(peak), last: Math.round(last), done: m[pb + 3] };
})()`, dsp);
  check("JAudio: el bucle va de 0x110 a 0x114 sin tocar lo que hay detrás", r.peak <= 20000 && r.last > 10000 && r.done === 0, JSON.stringify(r)); }

// Atascos del hilo principal de 100 ms cada 1,5 s (la emulación pierde ese tiempo: el limitador no lo recupera) con el
// margen normal: el audio no debe quedarse sin datos. Con el margen de 80 ms de antes se cortaba en cada atasco.
run(`globalThis.hitch = () => { const c = new Core(48000); c.msg({ cfg: { rate: 32000, latency: AUDIO_LATENCY.normal } });
  let ph = 0, t = 0, emu = 0, nextBlk = 0, tA = 0, nextRaf = 0, frame = 0; const L = new Float32Array(128), R = new Float32Array(128);
  const feed = n => { const d = new Float32Array(n * 2); for (let i = 0; i < n; i++) { const v = 0.5 * Math.sin(2 * Math.PI * 440 * ph++ / 32000); d[2 * i] = v; d[2 * i + 1] = v; } c.msg(d); };
  let stats = null; c.onStats = s => { stats = s; };
  while (t < 15000) {
    if (tA <= t) { c.render(L, R); tA += 128 / 48; }
    if (nextRaf <= t) { let dt = 16.67; if (++frame % 90 === 0) dt += 100; emu += Math.min(dt, 25); while (nextBlk <= emu) { feed(560); nextBlk += 560 / 32; } nextRaf = t + dt; }
    t = Math.min(tA, nextRaf);
  }
  return stats; }`);
{ const s = run(`hitch()`);
  check("atascos de 100 ms: sin cortes con el margen normal", s && s.starved === 0 && s.gaps === 0, JSON.stringify(s));
  check("estadísticas de la cola", s && s.grains > 500 && s.targetMs === 120 && s.stretched > 0, JSON.stringify(s)); }

if (failed) { console.error(`${failed} fallidas, ${passed} OK`); process.exit(1); }
console.log(`Sonido OK (${passed} pruebas)`);

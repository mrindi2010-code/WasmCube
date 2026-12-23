// Fallos del entorno que no deben romper la partida: disco que falla, almacenamiento lleno, estados dañados, cargas
// simultáneas y pérdida de la GPU.  node tests/stability.test.js
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const { miniIso } = require("./mini-iso.js");

/* IndexedDB de mentira: guarda en memoria; con full = true cada transacción se aborta (como con el disco lleno) */
const store = {}; let full = false, opens = 0;
const db = { close() {}, transaction(name) {
  const s = store[name] || (store[name] = {}), tx = {}, puts = [];
  tx.objectStore = () => ({
    get(k) { const r = {}; setTimeout(() => { r.result = s[k]; r.onsuccess(); }, 1); return r; },
    put(v, k) { puts.push([k, ArrayBuffer.isView(v) ? v.slice() : v]); return {}; } });
  setTimeout(() => { if (full) { if (tx.onabort) tx.onabort(); return; } for (const [k, v] of puts) s[k] = v; if (tx.oncomplete) tx.oncomplete(); }, 2);
  return tx;
} };
const indexedDB = { open() { opens++; const r = { result: db }; setTimeout(() => r.onsuccess(), 1); return r; } };
const quiet = { log: console.log, warn() {}, error() {} };
const ctx = vm.createContext({ console: quiet, performance, TextDecoder, TextEncoder, WebAssembly, setTimeout, clearTimeout,
  Blob, Response, CompressionStream, DecompressionStream, indexedDB, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
  localStorage: { getItem: () => null, setItem() {} } });
const root = path.join(__dirname, "..");
const scripts = [...fs.readFileSync(path.join(root, "index.html"), "utf8").matchAll(/<script[^>]*src="(js\/core\/[^"]+)"/g)].map(m => m[1]);
for (const f of scripts) vm.runInContext(fs.readFileSync(path.join(root, f), "utf8"), ctx, { filename: f });
const run = c => vm.runInContext(c, ctx);

let failed = 0, passed = 0;
const check = (n, c, x = "") => { if (c) passed++; else { failed++; console.error("FALLO: " + n + " " + x); } };
const throwsMsg = async p => { try { await p; return null; } catch (e) { return e.message; } };
/* Archivo cuya lectura falla `fails` veces; `delay` retrasa cada lectura */
const file = (bytes, o = {}) => ({ name: "mini.iso", size: bytes.length, slice: (a, b) => ({ arrayBuffer: async () => {
  if (o.delay) await new Promise(r => setTimeout(r, o.delay));
  if (o.fails > 0) { o.fails--; throw new Error("NotReadableError"); }
  return bytes.slice(a, b).buffer;
} }) });

(async () => {
  run("DISC_RETRY_MS.fill(1)");
  // ---- disco ----
  ctx.f1 = file(miniIso(), { fails: 2 });
  check("una lectura que falla se reintenta", await run(`new DiscStreamReader(f1).readBytes(0, 4).then(b => b[0])`) === 0x47);
  ctx.f2 = file(miniIso(), { fails: 1e9 });
  check("si no se puede leer, error claro", /No se puede leer el archivo/.test(await throwsMsg(run(`new DiscStreamReader(f2).readBytes(0, 4)`))));

  // ---- emulador completo, sin pantalla ----
  run(`globalThis.emu = new CubeEmulator(null); emu.msgs = []; emu.on("status", m => emu.msgs.push(m));
    emu.gfx.gl = {}; `);                                  // evaluateCompatibility pide WebGL2
  const load = (id, o) => { ctx.f = file(miniIso(id), o); return run(`emu.loadIso(f, null)`); };
  ctx.cut = file(miniIso().slice(0, 0x3080));
  check("ISO cortada: error claro", /incompleta/.test(await throwsMsg(run(`emu.loadIso(cut, null)`))));
  await load("GAAE");
  check("carga la ISO mínima", run(`emu.disc.boot.gameId === "GAAE" && !emu.cpu.halted && emu.bus.read32(0x80003100) === 0x38630001`));
  run(`emu.cpu.runTimeBudget(50, 20000)`);
  check("ejecuta el bucle", run(`emu.cpu.gpr[3] > 100`));

  // Lectura del DVD que se pasa un poco del final de una ISO recortada: se completa con ceros
  await run(`(() => { const b = emu.bus, r = b.regs; b.mem8.fill(0xEE, 0x100000, 0x100800); r.di_cmdbuf0 = 0xA8000000; r.di_cmdbuf1 = (0x10000 - 0x20) / 4;
    r.di_mar = 0x100000; r.di_length = 0x800; r.di_cr = 3; r.di_sr = 0; return b.triggerDiDma(); })()`);
  check("cola de la ISO recortada con ceros", run(`(emu.bus.regs.di_sr & DISR.DEINT) === 0 && (emu.bus.regs.di_sr & DISR.TCINT) !== 0 && emu.bus.mem8[0x100400] === 0`));

  // ---- Memory Card al cambiar de juego ----
  run(`emu.mcStore.data[0xB000] = 0x5A; emu.scheduleCardSave();`);
  await load("GBBE");
  check("la partida pendiente se guarda antes de cambiar de juego", store.cards["MC_A_GAAE"][0xB000] === 0x5A);
  check("la tarjeta del juego nuevo no recibe la del anterior", run(`emu.mcStore.data[0xB000]`) === 0xFF && store.cards["MC_A_GBBE"][0xB000] === 0xFF);
  check("una sola conexión a IndexedDB", opens === 1, String(opens));
  check("importar algo que no es una tarjeta se rechaza", /no es una Memory Card/.test(await throwsMsg(run(`emu.importCard(new Uint8Array(8256))`))));

  // ---- dos cargas a la vez y Jugar a mitad ----
  const a = load("GCCE", { delay: 5 }), b = load("GDDE");
  run(`emu.play()`);
  check("no se puede jugar a mitad de una carga", run(`emu.running`) === false);
  await Promise.all([a, b]);
  check("dos cargas seguidas: gana la última, entera", run(`emu.disc.boot.gameId === "GDDE" && emu.bus.mem8[1] === 0x44 && emu.mcStore.gameKey === "MC_A_GDDE"`));

  // ---- estados guardados ----
  run(`emu.bus.write32(0x80200000, 0x11112222); emu.cpu.gpr[7] = 77;`);
  ctx.st = await run(`emu.saveState()`);
  run(`emu.bus.write32(0x80200000, 0x33334444); emu.cpu.gpr[7] = 1; globalThis.g0 = emu.cpu.gpr;`);
  const cut = await throwsMsg(run(`emu.loadState(st.slice(0, st.length >> 1))`));
  const junk = await throwsMsg(run(`emu.loadState(new Uint8Array([1, 2, 3, 4, 5]))`));
  check("estado cortado o basura: error claro", /dañado/.test(cut) && /dañado/.test(junk), cut + " | " + junk);
  // bien comprimido pero con un registro de otro tamaño
  ctx.odd = await run(`(async () => { const g = emu.cpu.gpr; emu.cpu.gpr = new Uint32Array(8); const s = await createSavestate(emu); emu.cpu.gpr = g; return s; })()`);
  check("estado con tamaños que no cuadran: rechazado", /dañado/.test(await throwsMsg(run(`emu.loadState(odd)`))));
  check("un estado rechazado no toca la partida", run(`emu.bus.read32(0x80200000) === 0x33334444 && emu.cpu.gpr[7] === 1`));
  await run(`emu.loadState()`);
  check("el estado bueno se carga en las mismas vistas", run(`emu.bus.read32(0x80200000) === 0x11112222 && emu.cpu.gpr[7] === 77 && emu.cpu.gpr === g0`));

  // ---- almacenamiento lleno ----
  full = true; run(`emu.msgs.length = 0; emu.bus.write32(0x80200000, 0x55556666)`);
  check("estado sin espacio: avisa", /no ha podido guardarlo/.test(await throwsMsg(run(`emu.saveState()`))));
  run(`emu.bus.write32(0x80200000, 0)`); await run(`emu.loadState()`);
  check("y se puede cargar desde la memoria", run(`emu.bus.read32(0x80200000)`) === 0x55556666);
  run(`emu.mcStore.data[0xB000] = 1; emu.scheduleCardSave()`); await run(`emu.flushCard()`);
  check("partida sin espacio: avisa y no dice que se guardó", run(`emu.msgs.some(m => m.level === "err" && /NO se ha guardado/.test(m.text)) && !emu.msgs.some(m => /^Partida guardada/.test(m.text))`));
  full = false;

  // ---- pérdida de la GPU ----
  run(`emu.play(); emu.gfx.glLost = true; emu._onGlContext("lost")`);
  check("sin GPU se para", run(`!emu.running && emu._glResume`));
  run(`emu.gfx.glLost = false; emu._onGlContext("restored")`);
  check("al volver la GPU sigue solo", run(`emu.running`));
  run(`emu.pause(); emu.gfx.glLost = true; emu._onGlContext("lost"); emu.gfx.glLost = false; emu._onGlContext("restored")`);
  check("si estaba en pausa, sigue en pausa", run(`!emu.running`));

  // ---- fallo de arranque ----
  run(`emu.bus.init = () => Promise.reject(new Error("fallo"))`);
  await throwsMsg(run(`emu.reset(true)`));
  check("un reinicio fallido no deja jugar con la RAM a medias", run(`!emu.running && emu.cpu.halted`));

  console.log(failed ? failed + " fallos" : "Estabilidad OK (" + passed + " pruebas)");
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error("FALLO: " + e.stack); process.exit(1); });

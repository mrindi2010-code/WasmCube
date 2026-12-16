// Grabador de reportes de diagnóstico (js/core/report.js) sin navegador:  node tests/report.test.js
// Comprueba que registra frames, CPU, JIT, texturas y eventos, que el reporte se puede serializar y que al parar
// deja el núcleo exactamente como estaba (sin envoltorios en prototipos, globales ni instancias).
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const ctx = vm.createContext({ console, performance, TextDecoder, TextEncoder, WebAssembly, Math, setTimeout, Blob });
for (const f of ["constants.js", "dsp.js", "exi.js", "bus.js", "cpu.js", "jit.js", "texture.js", "gpu.js", "report.js"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "js", "core", f), "utf8"), ctx, { filename: f });
}
const run = c => vm.runInContext(c, ctx);

let failed = 0, passed = 0;
function check(name, cond, extra = "") { if (cond) passed++; else { failed++; console.error("FALLO: " + name + (extra ? " → " + extra : "")); } }

(async () => {
  await run(`globalThis.bus = new GcBusBridge(); bus.init(null)`);
  run(`
    globalThis.cpu = new GekkoCPU(bus); globalThis.gx = new FlipperWebGL2(null, bus); bus.gx = gx; bus.cpu = cpu;
    class FakeEmu { constructor() { this.cpu = cpu; this.bus = bus; this.gfx = gx; this.audio = null; this.disc = null; this.settings = { sound: true };
      this._t = { credit: 1e6 }; this.seen = []; this.running = true; }
      emit(ev, d) { this.seen.push(ev); } get presetName() { return "balanced"; } }
    globalThis.emu = new FakeEmu();
    // Bucle: addi r3,r3,1 ; b -4
    bus.write32(0x80003000, 0x38630001); bus.write32(0x80003004, 0x4BFFFFFC);
    cpu.reset(0x80003000);
    globalThis.orig = { rtb: GekkoCPU.prototype.runTimeBudget, ce: GcBusBridge.prototype.checkEvents, dec: decodeGxTexture,
      jit: jitCompileBlock, rf: FlipperWebGL2.prototype.renderFrame, emit: FakeEmu.prototype.emit, err: console.error };
    globalThis.rec = new DiagRecorder(emu);
  `);

  run(`rec.start("detallado")`);
  check("activo", run(`rec.active && rec.status().active`));
  check("sin propiedades nuevas en la CPU", !run(`Object.prototype.hasOwnProperty.call(cpu, "runTimeBudget")`));
  for (let i = 0; i < 6; i++) {
    run(`cpu.runTimeBudget(3, 200000); gx.renderFrame(true);`);
    run(`emu.emit("stats", { speedPct: 80, fps: 60, vps: 48, mips: 300 })`);
  }
  run(`decodeGxTexture(bus.mem8, 0x1000, 8, 8, 4, null); decodeGxTexture(bus.mem8, 0x1000, 8, 8, 4, null)`);
  run(`cpu.hleLog.push("prueba HLE")`);
  run(`emu.emit("status", { level: "err", text: "fallo de prueba" })`);
  check("emit original sigue funcionando", run(`emu.seen.includes("status") && emu.seen.includes("stats")`));

  const rep = run(`globalThis.rep = rec.stop(); rep`);
  check("inactivo tras parar", !run(`rec.active`));
  check("frames registrados", rep.frames.kept === 6, rep.frames.kept);
  check("columnas", rep.frames.rows[0].length === rep.frames.columns.length && rep.frames.columns.length === 24);
  check("instrucciones por frame", rep.frames.rows[1][4] > 0, rep.frames.rows[1][4]);
  check("tiempo de CPU medido", rep.frames.rows.some(r => r[2] > 0));
  check("muestreo del PC", rep.cpu.pcSamples > 0 && rep.cpu.hotspots.length > 0, rep.cpu.pcSamples);
  check("hotspot dentro del bucle", rep.cpu.hotspots.some(h => h.pc === "0x80003000" || h.pc === "0x80003004"), JSON.stringify(rep.cpu.hotspots.slice(0, 2)));
  check("JIT: bloque compilado con desensamblado", rep.cpu.jit.blocks >= 1 && rep.cpu.jit.compiled.length >= 1 && rep.cpu.jit.compiled[0].code.length === 2,
    JSON.stringify(rep.cpu.jit));
  check("texturas", rep.textures.decodes === 2 && rep.textures.byFormat.RGB565 && rep.textures.byFormat.RGB565.decodes === 2 && rep.textures.unique === 1);
  const cats = new Set(rep.events.list.map(e => e[1]));
  for (const c of ["sistema", "textura", "cpu", "error"]) check("evento " + c, cats.has(c), [...cats].join(","));
  check("fotos por segundo", rep.perSecond.length === 6 && rep.perSecond[0].speedPct === 80);
  check("resumen con hallazgos", rep.summary && rep.summary.speedPct && rep.summary.speedPct.avg === 80 && rep.summary.findings.length > 0);
  const json = JSON.stringify(rep);
  check("serializable", json.length > 1000 && JSON.parse(json).format === "wasmcube-report");

  // Todo vuelve a como estaba
  check("runTimeBudget restaurado", run(`GekkoCPU.prototype.runTimeBudget === orig.rtb`));
  check("checkEvents restaurado", run(`GcBusBridge.prototype.checkEvents === orig.ce`));
  check("renderFrame restaurado", run(`FlipperWebGL2.prototype.renderFrame === orig.rf`));
  check("emit restaurado", run(`FakeEmu.prototype.emit === orig.emit`));
  check("globales restauradas", run(`decodeGxTexture === orig.dec && jitCompileBlock === orig.jit`));
  check("console restaurada", run(`console.error === orig.err`));
  check("hleLog.push restaurado", run(`!Object.prototype.hasOwnProperty.call(cpu.hleLog, "push")`));
  check("sin propiedades propias añadidas", run(`["runTimeBudget","takeException"].every(k => !Object.prototype.hasOwnProperty.call(cpu, k)) && !Object.prototype.hasOwnProperty.call(bus, "checkEvents")`));

  // Archivo
  const out = await run(`DiagRecorder.toBlob(rep)`);
  check("archivo .json", /^WasmCube-reporte-sin-juego-\d{8}-\d{6}\.json$/.test(out.name), out.name);

  // Sin grabar no hay sobrecoste: el bucle sigue corriendo igual
  run(`cpu.runTimeBudget(2, 100000)`);
  check("sigue ejecutando tras parar", run(`cpu.gpr[3]`) > 0);

  console.log((failed ? "FALLOS: " + failed : "OK") + " — " + passed + " comprobaciones del grabador de reportes");
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

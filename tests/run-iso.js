// Arranca una ISO real con el nÃºcleo en Node (sin navegador) y diagnostica hasta dÃ³nde llega.
//   node tests/run-iso.js "<ruta.iso>" [segundos=20]
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const iso = process.argv[2], seconds = +(process.argv[3] || 20);
if (!iso) { console.error("uso: node tests/run-iso.js <iso> [segundos]"); process.exit(2); }

// Se ejecuta en el contexto principal (sin sandbox vm: ~3x más rápido)
globalThis.TRACE = process.env.TRACE; const ctx = null;
for (const f of ["constants.js", "disc.js", "dsp.js", "exi.js", "bus.js", "cpu.js", "jit.js", "wasmjit.js", "texture.js", "gpu.js"]) {
  vm.runInThisContext(fs.readFileSync(path.join(__dirname, "..", "js", "core", f), "utf8"), { filename: f });
}
// File mÃ­nimo respaldado por fs (DiscStreamReader solo usa .size y .slice().arrayBuffer())
const fd = fs.openSync(iso, "r"), size = fs.fstatSync(fd).size;
globalThis.nodeFile = {
  size, name: path.basename(iso),
  slice(a, b) { return { arrayBuffer: async () => { const n = Math.max(0, Math.min(b, size) - a); const buf = Buffer.alloc(n); fs.readSync(fd, buf, 0, n, a); return buf.buffer.slice(buf.byteOffset, buf.byteOffset + n); } }; }
};
const run = c => vm.runInThisContext(c);

function writePng(file, W, H, raw, zlib) {
  const crc = b => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    let r = 0xFFFFFFFF; for (const v of b) r = t[(r ^ v) & 255] ^ (r >>> 8); return (r ^ 0xFFFFFFFF) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

(async () => {
  await run(`(async () => {
    globalThis.reader = new DiscStreamReader(nodeFile, 64);
    const bootBytes = await reader.readBytes(0, BOOT_HEADER_SIZE);
    globalThis.boot = parseBootHeader(new DataView(bootBytes.buffer));
    const bi2 = { simMemSize: (await reader.readView(BI2_OFFSET, 0x20)).getUint32(4, false) >>> 0 };
    globalThis.dol = parseDolHeader(await reader.readView(boot.dolOffset, DOL_HEADER_SIZE), boot.dolOffset);
    const fstBytes = await reader.readBytes(boot.fstOffset, boot.fstSize);
    globalThis.bus = new GcBusBridge(); globalThis.cpu = new GekkoCPU(bus); globalThis.gx = new FlipperWebGL2(null, bus);
    await bus.init(reader); bus.traceLimit = +(globalThis.TRACE||6); bus.setVideoStandard(boot.regionInfo.tvMode); if (boot.regionInfo.tvMode === 1) bus.ipl.setEuRgb60(true);
    bus.initOsLowMem(bootBytes, await reader.readBytes(BI2_OFFSET, BI2_FULL_SIZE), fstBytes, boot, bi2);
    if (dol.bssSize) bus.mem8.fill(0, dol.bssAddr - MEM1_BASE, dol.bssAddr - MEM1_BASE + dol.bssSize);
    for (const s of dol.sections) bus.mem8.set(await reader.readBytes(s.discOffset, s.size), s.ramAddr - MEM1_BASE);
    cpu.reset(dol.entryPoint);
    if (process.env.JIT === "wasm" || process.env.JIT === "mix") {
      if (!cpu.enableWasmJit(true)) throw new Error("JIT a Wasm no disponible");
      cpu.wasmJit.onlyLoops = process.env.JIT === "mix";
    }
    globalThis.cardData = new Uint8Array(MC_SIZE).fill(0xFF); globalThis.cardWrites = 0;
    bus.attachMemoryCard(cardData, () => cardWrites++);
  })()`);
  // CARD=ruta.raw → usa esa Memory Card (y la guarda al terminar si el juego escribió)
  if (process.env.CARD && fs.existsSync(process.env.CARD)) run("cardData").set(fs.readFileSync(process.env.CARD).subarray(0, 2 * 1024 * 1024));
  // Igual que la app: tarjeta en blanco → formateada, y la SRAM del IPL con el flash ID de la tarjeta
  run(`if (mcIsBlank(cardData)) mcFormat(cardData, 0); if (mcHeaderOk(cardData)) bus.ipl.setCardFlashId(0, mcFlashIdFor(cardData));`);
  console.log(`Juego: ${run("boot.gameId")} "${run("boot.internalTitle")}" entry=${run("hex32(dol.entryPoint)")}`);

  // HOOK=ruta.js → ejecuta un script de depuración propio con acceso a bus/cpu/gx antes de arrancar
  globalThis.INPUTS = process.env.INPUTS; globalThis.require = require;
  for (const h of (process.env.HOOK || "").split(";").filter(Boolean)) console.log("HOOK:", run(fs.readFileSync(h, "utf8")));
  // WATCH=0x500 → avisa (una vez por origen) cuando algo escribe en esa dirección física
  if (process.env.WATCH) run(`(() => {
    const W = ${process.env.WATCH} & 0x01FFFFFC, seen = new Set();
    const hit = (what, a) => { const k = what + hex32(cpu.pc); if (seen.has(k) || seen.size > 20) return; seen.add(k);
      console.log("WATCH " + what + " pc=" + hex32(cpu.pc) + " lr=" + hex32(cpu.lr) + " addr=" + hex32(a) + " insns=" + cpu.totalInsns); };
    for (const fn of ["write8", "write16", "write32"]) { const o = bus[fn].bind(bus);
      bus[fn] = (a, v) => { if (((a >>> 0) & 0x01FFFFFC) === W && (a >>> 0) < 0xC8000000) hit(fn + "=" + hex32(v), a); return o(a, v); }; }
    // Stores con ruta rápida (stw/stwu/stwx escriben directo en mem32): interceptar la instrucción
    const exec = cpu.execDecoded.bind(cpu), g = cpu.gpr;
    cpu.execDecoded = d => {
      const k = d.kind;
      if (k === 84 || k === 85 || k === 86) {
        const ea = ((d.ra === 0 && k !== 85 ? 0 : g[d.ra]) + (k === 86 ? g[d.rb] : d.simm)) >>> 0;
        if ((ea & 0x01FFFFFC) === W && ea < 0xC8000000) { cpu.pc = d.pc; hit("stw=" + hex32(g[d.rd]) + " @" + hex32(d.pc), ea); }
      }
      return exec(d);
    };
    // Registro de los últimos bloques ejecutados; se detiene cuando la palabra vigilada pasa a 0
    const ring = new Array(48).fill(0); let ri = 0; globalThis.__ring = () => ring.slice(ri).concat(ring.slice(0, ri)).map(hex32);
    const gob = cpu.getOrCompileBlock.bind(cpu);
    cpu.getOrCompileBlock = pc => {
      if (!globalThis.__z && bus.mem32[W >>> 2] === 0 && bus.bootActivity.vectorsSet) {
        globalThis.__z = true; console.log("WATCH → 0 antes del bloque " + hex32(pc) + ". Bloques previos: " + globalThis.__ring().join(" "));
      }
      ring[ri] = pc; ri = (ri + 1) % ring.length; return gob(pc);
    };
    const set = bus.mem8.set.bind(bus.mem8), fill = bus.mem8.fill.bind(bus.mem8);
    bus.mem8.set = (src, off = 0) => { if (off <= W && W < off + src.length) hit("DMA set", off); return set(src, off); };
    bus.mem8.fill = (v, s = 0, e = bus.mem8.length) => { if (s <= W && W < e) hit("fill", s); return fill(v, s, e); };
  })()`);
  // FIFOTRACE=1 → registra las últimas escrituras de la CPU al FIFO de GX y las muestra en la primera desincronización
  if (process.env.FIFOTRACE) run(`(() => {
    const ring = []; let shown = false;
    for (const [fn, n] of [["write8", 1], ["write16", 2], ["write32", 4]]) { const o = bus[fn].bind(bus);
      bus[fn] = (a, v) => { if (((a >>> 0) & 0x1FFFFFFF) === 0x0C008000) { ring.push(hex32(cpu.pc) + ":" + n + ":" + (v >>> 0).toString(16)); if (ring.length > 80) ring.shift(); } return o(a, v); }; }
    const rc = gx.runCommands.bind(gx);
    gx.runCommands = (m, p, e) => { const r = rc(m, p, e); if (gx.firstBad && !shown) { shown = true; console.log("FIFO desync:", JSON.stringify(gx.firstBad)); console.log("Últimas escrituras CPU→FIFO (pc:bytes:valor):\\n  " + ring.join("\\n  ")); } return r; };
  })()`);
  // PNG=ruta.png → vuelca el framebuffer externo (XFB, YUYV 640×480) que el juego está mostrando
  function dumpXfb(outPath) {
    const zlib = require("zlib");
    const xfb = run("gx.getActiveXfbPhys()"), geo = run("gx.xfbGeometry(gx.getActiveXfbPhys())"), W = geo.w, H = +(process.env.PNG_H || geo.h), STR = geo.stride;
    const mem = run("bus.mem8"), raw = Buffer.alloc((W * 3 + 1) * H);
    const clamp = v => v < 0 ? 0 : v > 255 ? 255 : v;
    for (let y = 0; y < H; y++) {
      raw[y * (W * 3 + 1)] = 0;
      for (let x = 0; x < W; x += 2) {
        const o = xfb + y * STR + x * 2, Y1 = mem[o], U = mem[o + 1] - 128, Y2 = mem[o + 2], V = mem[o + 3] - 128;
        for (const [k, Yv] of [[0, Y1], [1, Y2]]) {
          const c = 1.164 * (Yv - 16), p = y * (W * 3 + 1) + 1 + (x + k) * 3;
          raw[p] = clamp(c + 1.596 * V); raw[p + 1] = clamp(c - 0.392 * U - 0.813 * V); raw[p + 2] = clamp(c + 2.017 * U);
        }
      }
    }
    const crc = b => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
      let r = 0xFFFFFFFF; for (const v of b) r = t[(r ^ v) & 255] ^ (r >>> 8); return (r ^ 0xFFFFFFFF) >>> 0; };
    const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]);
      const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
    fs.writeFileSync(outPath, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr),
      chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
    console.log("XFB 0x" + xfb.toString(16) + " → " + outPath);
  }
  // PNGEVERY=N → además guarda una captura cada N campos de vídeo (ruta-<campo>.png)
  let nextShot = +(process.env.PNGEVERY || 0);
  const t0 = Date.now(), pcHist = new Map();
  let lastReport = t0;
  while (Date.now() - t0 < seconds * 1000 && !run("cpu.halted")) {
    run("cpu.runTimeBudget(16)");
    await new Promise(r => setTimeout(r, 0)); // deja completar las lecturas DMA del DVD
    if (nextShot && process.env.PNG && run("bus.fieldCount") >= nextShot) {
      dumpXfb(process.env.PNG.replace(/\.png$/, "-" + run("bus.fieldCount") + ".png")); nextShot = run("bus.fieldCount") + +process.env.PNGEVERY;
    }
    const pc = run("cpu.pc"); const k = (pc & ~0xFF) >>> 0; pcHist.set(k, (pcHist.get(k) || 0) + 1);
    if (process.env.WATCH && !globalThis.__zeroSeen && run(`bus.read32(${process.env.WATCH} | 0x80000000) === 0`)) {
      globalThis.__zeroSeen = true;
      console.log("CERO en " + process.env.WATCH + " tras insns=" + run("cpu.totalInsns") + " pc=" + run("hex32(cpu.pc)") +
        " copias=" + run("gx.efbCopies") + " últimas copias=" + run("JSON.stringify(gx.copyLog||[])") + "\n  MMIO: " + run("bus.mmioTrace.join(' | ')"));
    }
    if (Date.now() - lastReport > 2000) {
      lastReport = Date.now();
      console.log(run(`[(cpu.totalInsns/1e6).toFixed(1)+"M insns", "PC="+hex32(cpu.pc), "LR="+hex32(cpu.lr), "MSR="+hex32(cpu.msr),
        "irq="+cpu.irqCount, "VIfields="+bus.fieldCount, "DVD="+bus.dvdReads, "copias="+gx.efbCopies, "tri="+gx.trisTotal,
        "INTSR="+hex32(bus.regs.pi_intsr), "INTMR="+hex32(bus.regs.pi_intmr)].join("  ")`));
    }
  }
  const secs = (Date.now() - t0) / 1000;
  console.log("\n=== Resumen tras " + secs.toFixed(1) + " s ===");
  console.log(run(`JSON.stringify({ insnsM: +(cpu.totalInsns/1e6).toFixed(1), mips: +(cpu.totalInsns/1e6/${secs}).toFixed(1),
    halted: cpu.halted, haltReason: cpu.haltReason, pc: hex32(cpu.pc), lr: hex32(cpu.lr), irqs: cpu.irqCount,
    fields: bus.fieldCount, dvdReads: bus.dvdReads, efbCopies: gx.efbCopies, tris: gx.trisTotal, prims: gx.gxPrimCount,
    gxBytes: bus.devCounts.gx, jitBlocks: cpu.jitBlocks,
    wasm: cpu.wasmJit && { blocks: cpu.wasmJit.blocks, rejected: cpu.wasmJit.rejected, stale: cpu.wasmJit.stale, batches: cpu.wasmJit.batches, skipped: cpu.wasmJit.skipped, err: cpu.wasmJit.lastError },
    boot: bus.bootActivity, devCounts: bus.devCounts, xfb: hex32(gx.getActiveXfbPhys()) }, null, 1)`));
  console.log("Ãšltimos MMIO:", run("bus.mmioTrace.join(' | ')"));
  console.log("Log HLE:", run("cpu.hleLog.slice(-12).join(' | ')"));
  console.log("PC mÃ¡s frecuentes (bloques de 256 B):");
  [...pcHist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).forEach(([k, v]) => console.log("  " + "0x" + k.toString(16).toUpperCase() + "  " + v));
  console.log("Desensamblado en PC:\n" + run(`Array.from({length: 12}, (_, i) => cpu.disassembleOne((cpu.pc - 16 + i*4)>>>0)).join("\\n")`));
  // DISASM=0x8034BF68:24,0x80340A70:16  â†’ desensamblar rangos extra
  for (const spec of (process.env.DISASM || "").split(",").filter(Boolean)) {
    const [a, n] = spec.split(":");
    console.log("\n--- " + a + " ---\n" + run(`Array.from({length: ${+n || 16}}, (_, i) => cpu.disassembleOne((${a} + i*4)>>>0)).join("\\n")`));
  }
  if (process.env.EVAL) console.log("\nEVAL:", run(process.env.EVAL));
  if (process.env.PNG) dumpXfb(process.env.PNG);
  // EFBPNG=ruta.png → vuelca el framebuffer interno (EFB 640×528) tal cual lo dejó el último dibujo
  if (process.env.EFBPNG) {
    const zlib = require("zlib"), W = 640, H = 528, efb = run("gx.efb"), raw = Buffer.alloc((W * 3 + 1) * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const s = (y * W + x) * 4, d = y * (W * 3 + 1) + 1 + x * 3; raw[d] = efb[s]; raw[d + 1] = efb[s + 1]; raw[d + 2] = efb[s + 2]; }
    writePng(process.env.EFBPNG, W, H, raw, zlib);
  }
  if (process.env.CARD && run("cardWrites") > 0) { fs.writeFileSync(process.env.CARD, run("cardData")); console.log("Memory Card guardada en " + process.env.CARD + " (" + run("cardWrites") + " escrituras)"); }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });



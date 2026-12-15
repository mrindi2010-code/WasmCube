// Banco de pruebas sintético de la CPU emulada: un bucle típico de juego (cargas y escrituras, llamadas a funciones
// hoja, coma flotante y paired singles con psq_l/psq_st cuantizados) en el JIT a JS y en el JIT a Wasm.
//   node tests/bench-cpu.js [segundos por ronda = 2] [rondas = 3]
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
for (const f of ["constants.js", "dsp.js", "exi.js", "bus.js", "cpu.js", "jit.js", "wasmjit.js"])
  vm.runInThisContext(fs.readFileSync(path.join(__dirname, "..", "js", "core", f), "utf8"), { filename: f });
const secs = +(process.argv[2] || 2), rounds = +(process.argv[3] || 3);

const D = (op, rd, ra, imm) => ((op << 26) | (rd << 21) | (ra << 16) | (imm & 0xFFFF)) >>> 0;
const X = (rd, ra, rb, xo, rc = 0) => ((31 << 26) | (rd << 21) | (ra << 16) | (rb << 11) | (xo << 1) | rc) >>> 0;
const A = (op, d, a, b, c, xo) => ((op << 26) | (d << 21) | (a << 16) | (b << 11) | (c << 6) | (xo << 1)) >>> 0;
const B = (from, to, lk) => ((18 << 26) | ((to - from) & 0x03FFFFFC) | (lk ? 1 : 0)) >>> 0;
const BC = (bo, bi, from, to) => ((16 << 26) | (bo << 21) | (bi << 16) | ((to - from) & 0xFFFC)) >>> 0;
const BLR = ((19 << 26) | (20 << 21) | (16 << 1)) >>> 0;
const PSQ = (op, fd, ra, w, i, off) => ((op << 26) | (fd << 21) | (ra << 16) | (w << 15) | (i << 12) | (off & 0xFFF)) >>> 0;
const CODE = 0x80300000, LEAF = 0x80300400, LEAF2 = 0x80300800, DATA = 0x80400000;

function program() {
  const main = [
    D(15, 5, 0, DATA >>> 16),            // lis r5, DATA
    D(14, 3, 0, 0),                      // li r3, 0
    // bucle exterior (CODE+8)
    D(14, 6, 0, 64), X(6, 9, 0, 467),     // li r6, 64 ; mtctr r6
    D(14, 7, 5, 0x100),                  // addi r7, r5, 0x100
    // bucle interior (CODE+20): copia y suma de un array de vértices s16 → float
    PSQ(56, 1, 7, 0, 1, 0),              // psq_l f1, 0(r7), 0, qr1
    PSQ(56, 2, 7, 0, 1, 4),              // psq_l f2, 4(r7), 0, qr1
    A(4, 3, 1, 2, 0, 21),                // ps_add f3, f1, f2
    A(4, 3, 3, 0, 4, 25),                // ps_mul f3, f3, f4
    PSQ(60, 3, 7, 0, 2, 0x400),          // psq_st f3, 0x400(r7), 0, qr2
    D(32, 8, 7, 8), D(14, 8, 8, 3), D(36, 8, 7, 0x800),   // lwz / addi / stw
    D(14, 7, 7, 8),                      // addi r7, r7, 8
    BC(16, 0, CODE + 56, CODE + 20),     // bdnz interior
    B(CODE + 60, LEAF, 1),               // bl leaf
    B(CODE + 64, LEAF2, 1),              // bl leaf2
    D(14, 3, 3, 1),                      // addi r3, r3, 1
    D(11, 0, 3, 0x7FFF),                 // cmpwi r3, 0x7FFF
    BC(4, 2, CODE + 76, CODE + 8),       // bne exterior
    D(14, 3, 0, 0), B(CODE + 84, CODE + 8, 0)
  ];
  const leaf = [                         // función hoja: un poco de aritmética entera y FP escalar
    D(32, 9, 5, 0), D(32, 10, 5, 4), X(9, 11, 10, 266), X(11, 11, 10, 235),
    ((21 << 26) | (11 << 21) | (11 << 16) | (3 << 11) | (0 << 6) | (27 << 1)) >>> 0,   // rlwinm
    D(36, 11, 5, 12), D(48, 5, 5, 16), A(59, 5, 5, 4, 0, 21), D(52, 5, 5, 20), BLR
  ];
  const leaf2 = [                        // otra hoja con un bucle corto propio (bdnz) y comparaciones
    X(0, 8, 0, 339), D(14, 12, 0, 8), X(12, 9, 0, 467), X(0, 8, 0, 467),
    D(34, 9, 5, 0x40), X(9, 9, 12, 266), D(38, 9, 5, 0x40), BC(16, 0, LEAF2 + 28, LEAF2 + 16),
    X(0, 8, 0, 467), D(10, 0, 9, 100), BLR
  ];
  return { main, leaf, leaf2 };
}

function setup(mode) {
  const bus = new GcBusBridge();
  return bus.init(null).then(() => {
    const cpu = new GekkoCPU(bus);
    const p = program();
    p.main.forEach((w, i) => bus.write32(CODE + i * 4, w));
    p.leaf.forEach((w, i) => bus.write32(LEAF + i * 4, w));
    p.leaf2.forEach((w, i) => bus.write32(LEAF2 + i * 4, w));
    for (let i = 0; i < 0x1000; i += 4) bus.write32(DATA + i, (i * 2654435761) >>> 0 & 0x3FFF3FFF);
    cpu.reset(CODE); cpu.msr = 0x2032;      // FP activo, sin interrupciones externas
    cpu.gqr[1] = (7 << 16) | (8 << 24);   // carga s16 escalada
    cpu.gqr[2] = 7 | (4 << 8);            // escritura s16
    cpu.fpr[4] = cpu.ps1[4] = 0.5;
    if (mode === "wasm") { cpu.enableWasmJit(true); cpu.wasmJit.sync = true; }
    return { bus, cpu };
  });
}

(async () => {
  const res = { js: [], wasm: [] };
  for (let r = 0; r < rounds; r++) {
    for (const mode of ["js", "wasm"]) {
      const { cpu } = await setup(mode);
      const t0 = Date.now(); let warm = 0;
      while (Date.now() - t0 < 300) cpu.runTimeBudget(16);             // calentar (compilar)
      warm = cpu.totalInsns;
      const t1 = performance.now();
      while (performance.now() - t1 < secs * 1000) cpu.runTimeBudget(16);
      const mips = (cpu.totalInsns - warm) / ((performance.now() - t1) / 1000) / 1e6;
      res[mode].push(mips);
      const w = cpu.wasmJit;
      console.log(`${mode.padEnd(4)} ronda ${r + 1}: ${mips.toFixed(1)} MIPS` + (w ? `  (bloques Wasm ${w.blocks}, rechazados ${w.rejected})` : "") +
        (cpu.halted ? "  PARADA: " + cpu.haltReason : ""));
    }
  }
  const med = a => a.slice().sort((x, y) => x - y)[a.length >> 1];
  console.log(`Mediana: JS ${med(res.js).toFixed(1)} MIPS, Wasm ${med(res.wasm).toFixed(1)} MIPS (${((med(res.wasm) / med(res.js) - 1) * 100).toFixed(1)} %)`);
})();

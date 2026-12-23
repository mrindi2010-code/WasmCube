// Prueba del JIT a Wasm con bloques enlazados: el mismo programa (un árbol de funciones aleatorias con marco de pila,
// bucles bdnz, coma flotante y psq_l/psq_st cuantizados) se ejecuta con el JIT a JS y con el JIT a Wasm a través del
// despachador real (cpu.runTimeBudget), que encadena bloques Wasm por la tabla y con llamadas de cola directas.
// Al terminar, el programa se queda en `b .`; registros, CR/XER/CTR y memoria tienen que coincidir.  node tests/wasmjit.test.js
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const ctx = vm.createContext({ console, performance, TextDecoder, TextEncoder, WebAssembly, Math, setTimeout });
for (const f of ["constants.js", "dsp.js", "exi.js", "bus.js", "cpu.js", "jit.js", "wasmjit.js"])
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "js", "core", f), "utf8"), ctx, { filename: f });
const run = c => vm.runInContext(c, ctx);

const D = (op, rd, ra, imm) => ((op << 26) | (rd << 21) | (ra << 16) | (imm & 0xFFFF)) >>> 0;
const X = (rd, ra, rb, xo, rc = 0) => ((31 << 26) | (rd << 21) | (ra << 16) | (rb << 11) | (xo << 1) | rc) >>> 0;
const A = (op, d, a, b, c, xo) => ((op << 26) | (d << 21) | (a << 16) | (b << 11) | (c << 6) | (xo << 1)) >>> 0;
const B = (from, to, lk) => ((18 << 26) | ((to - from) & 0x03FFFFFC) | (lk ? 1 : 0)) >>> 0;
const BC = (bo, bi, from, to) => ((16 << 26) | (bo << 21) | (bi << 16) | ((to - from) & 0xFFFC)) >>> 0;
const BLR = ((19 << 26) | (20 << 21) | (16 << 1)) >>> 0;
const PSQ = (op, fd, ra, w, i, off) => ((op << 26) | (fd << 21) | (ra << 16) | (w << 15) | (i << 12) | (off & 0xFFF)) >>> 0;
const TREE = 0x80500000, MAIN = 0x804FF000, DATA = 0x80400000;

function program(seed) {
  const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
  const fns = [];
  for (let i = 0; i < 31; i++) {
    const at = TREE + i * 0x400, w = [], pc = () => at + w.length * 4;
    w.push(D(37, 1, 1, -32), X(0, 8, 0, 339), D(36, 0, 1, 36));
    const body = () => {
      for (let k = 2 + rnd(8); k > 0; k--) {
        const r = 6 + rnd(7), a = 6 + rnd(7), b = 6 + rnd(7);
        switch (rnd(14)) {
          case 0: w.push(D(14, r, a, rnd(200) - 100)); break;
          case 1: w.push(X(r, a, b, 266, rnd(2))); break;
          case 2: w.push(((21 << 26) | (a << 21) | (r << 16) | (rnd(32) << 11) | (rnd(32) << 6) | (rnd(32) << 1) | rnd(2)) >>> 0); break;
          case 3: w.push(D(32, r, 5, rnd(256) * 4)); break;
          case 4: w.push(D(36, a, 5, 0x400 + rnd(256) * 4)); break;
          case 5: w.push(D(48, 1 + rnd(6), 5, rnd(64) * 4), A(59, 1 + rnd(6), 1 + rnd(6), 1 + rnd(6), 1 + rnd(6), 29)); break;
          case 6: w.push(X(r, a, b, 316, rnd(2))); break;
          case 7: {                                                                    // cmpwi + salto corto que se salta dos addi
            const at = pc();
            w.push(D(11, rnd(8) << 2, a, rnd(100)), BC(pick(rnd, [12, 4]), rnd(32), at + 4, at + 16), D(14, r, r, 3), D(14, b, b, -7)); break;
          }
          case 8: w.push(X(r, a, b, 491)); break;                                      // divw
          case 9: w.push(X(r, 0, 0, 19)); break;                                       // mfcr
          case 10: w.push(PSQ(56, 1 + rnd(6), 5, rnd(2), 1 + rnd(3), rnd(128) * 4), PSQ(60, 1 + rnd(6), 5, rnd(2), 1 + rnd(3), 0x800 + rnd(128) * 4)); break;
          case 11: w.push(A(4, 1 + rnd(6), 1 + rnd(6), 1 + rnd(6), 1 + rnd(6), 29)); break;   // ps_madd
          case 12: {                                                                   // bucle bdnz corto
            w.push(D(14, 12, 0, 2 + rnd(5)), X(12, 9, 0, 467));
            const top = pc(); w.push(X(r, a, r, 266), D(36, r, 5, 0xC00 + rnd(64) * 4), BC(16, 0, pc() + 8, top)); break;
          }
          default: w.push(X(r, 26, 0, 339), D(14, r, r, 1)); break;                  // mfspr SRR0 (al intérprete) + addi
        }
      }
    };
    body();
    if (i < 15) { w.push(B(pc(), TREE + (2 * i + 1) * 0x400, 1)); body(); w.push(B(pc(), TREE + (2 * i + 2) * 0x400, 1)); }
    body();
    w.push(D(32, 0, 1, 36), X(0, 8, 0, 467), D(14, 1, 1, 32), BLR);
    fns.push(w);
  }
  const main = [D(15, 5, 0, DATA >>> 16), D(15, 1, 0, 0x8100), D(14, 3, 0, 400),
    B(MAIN + 12, TREE, 1), D(14, 3, 3, -1), D(11, 0, 3, 0), BC(4, 2, MAIN + 24, MAIN + 12), B(MAIN + 28, MAIN + 28, 0)];
  return { fns, main };
}
function pick(rnd, a) { return a[rnd(a.length)]; }

(async () => {
  let failed = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const p = program(seed * 7919);
    const res = [];
    for (const mode of ["js", "wasm"]) {
      await run(`globalThis.bus = new GcBusBridge(); bus.init(null)`);
      run(`globalThis.cpu = new GekkoCPU(bus);`);
      p.fns.forEach((f, i) => f.forEach((w, k) => run(`bus.write32(${TREE + i * 0x400 + k * 4}, ${w})`)));
      p.main.forEach((w, i) => run(`bus.write32(${MAIN + i * 4}, ${w})`));
      run(`for (let i = 0; i < 0x1000; i += 4) bus.write32(${DATA} + i, (Math.imul(i, 2654435761) ^ ${seed}) >>> 0 & 0x3FFF3FFF);
        cpu.reset(${MAIN}); cpu.msr = 0x2032; cpu.srr0 = 0x1234;
        for (let i = 0; i < 8; i++) cpu.gqr[i] = (((4 + (i & 3)) << 16) | ((i * 3) << 24) | (4 + ((i + 1) & 3)) | ((i * 5) << 8)) >>> 0;
        ${mode === "wasm" ? "cpu.enableWasmJit(true); cpu.wasmJit.sync = true;" : ""}
        for (let k = 0; k < 400 && cpu.pc !== ${MAIN + 28}; k++) cpu.runTimeBudget(1e9, 200000);
        cpu.runTimeBudget(1e9, 5000);`);
      res.push(run(`({ pc: cpu.pc, g: Array.from(cpu.gpr), f: Array.from(cpu.fpr).map(String), p: Array.from(cpu.ps1).map(String),
        cr: cpu.cr, xer: cpu.xer, ctr: cpu.ctr, lr: cpu.lr, m: Array.from(bus.mem8.subarray(${DATA - 0x80000000}, ${DATA - 0x80000000 + 0x1000})).join(","),
        s: Array.from(bus.mem8.subarray(0x00FFF000, 0x01000000)).join(","), insns: cpu.totalInsns,
        w: cpu.wasmJit && { blocks: cpu.wasmJit.blocks, interp: cpu.wasmJit.interpCalls, batches: cpu.wasmJit.batches } })`));
    }
    const [a, b] = res, diffs = [];
    if (a.pc !== MAIN + 28) diffs.push("el programa no terminó (pc " + a.pc.toString(16) + ")");
    for (const k of ["pc", "cr", "xer", "ctr", "lr", "m", "s"]) if (a[k] !== b[k]) diffs.push(k);
    for (let r = 0; r < 32; r++) {
      if (a.g[r] !== b.g[r]) diffs.push(`r${r}: ${a.g[r].toString(16)} vs ${b.g[r].toString(16)}`);
      if (a.f[r] !== b.f[r]) diffs.push(`f${r}`); if (a.p[r] !== b.p[r]) diffs.push(`ps1_${r}`);
    }
    if (!b.w || b.w.blocks < 20) diffs.push("casi no se compiló nada a Wasm: " + JSON.stringify(b.w));
    if (diffs.length) { failed++; console.error(`FALLO semilla ${seed}: ` + diffs.slice(0, 8).join("; ")); }
  }
  console.log(failed ? `${failed} programas distintos` : "JIT a Wasm enlazado idéntico al JIT a JS en 12 programas");
  process.exit(failed ? 1 : 0);
})();

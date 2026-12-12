// Los decodificadores de vértices generados dan lo mismo que decodeVertex (formatos y datos aleatorios).
// node tests/vtx.test.js   (SEED=n, N=casos)
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const ctx = vm.createContext({ console, performance, TextDecoder, WebAssembly, Math });
for (const f of ["constants.js", "dsp.js", "exi.js", "bus.js", "cpu.js", "jit.js", "texture.js", "gpu.js"]) vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "js", "core", f), "utf8"), ctx, { filename: f });
const run = c => vm.runInContext(c, ctx);

let seed = +(process.env.SEED || 12345);
const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed; };
const N = +(process.env.N || 3000);

(async () => {
  await run(`globalThis.bus = new GcBusBridge(); bus.init(null)`);
  run(`globalThis.gx = new FlipperWebGL2(null, bus);`);
  const gx = run("gx"), mem = run("bus.mem8");
  for (let i = 0x100000; i < 0x140000; i++) mem[i] = rnd() & 255;
  let bad = 0, firstBad = null;
  for (let n = 0; n < N; n++) {
    const vat = rnd() & 7;
    // VCD aleatorio; los formatos float (4) se evitan a veces para cubrir los enteros
    gx.writeCp(0x50, rnd() & 0x1FFFF); gx.writeCp(0x60, rnd() & 0xFFFF);
    gx.writeCp(0x70 + vat, rnd()); gx.writeCp(0x80 + vat, rnd()); gx.writeCp(0x90 + vat, rnd());
    gx.writeCp(0x30, rnd()); gx.writeCp(0x40, rnd());
    for (let a = 0; a < 16; a++) { gx.writeCp(0xA0 + a, 0x100000 + (rnd() & 0xFFF)); gx.writeCp(0xB0 + a, rnd() & 0x3F); }
    const L = gx.vertexLayout(vat);
    if (!L.decode) { bad++; firstBad = firstBad || "sin decodificador"; continue; }
    const m = new Uint8Array(L.size * 3 + 8); for (let i = 0; i < m.length; i++) m[i] = rnd() & 255;
    const va = gx._va;
    va.fill(-7); gx.decodeVertex(m, 0, L); const ref = Float64Array.from(va);
    va.fill(-7); L.decode(gx, m, 0, va, mem, 0, 1, 0);
    const big = new Float32Array(200); big.fill(-7); L.decode(gx, m, 0, big, mem, 100, 1, 0);
    // Varios vértices en una llamada = los mismos uno a uno
    const many = new Float32Array(3 * 44), one = new Float32Array(3 * 44);
    L.decode(gx, m, 0, many, mem, 0, 3, 44);
    for (let k = 0; k < 3; k++) L.decode(gx, m, k * L.size, one, mem, k * 44, 1, 0);
    for (let i = 0; i < 3 * 44; i++) if (many[i] !== one[i] && !(many[i] !== many[i] && one[i] !== one[i])) { bad++; firstBad = firstBad || `caso ${n} lote: [${i}]`; break; }
    for (let i = 0; i < 42; i++) if (Math.fround(va[i]) !== big[100 + i] && !(va[i] !== va[i] && big[100 + i] !== big[100 + i])) { bad++; firstBad = firstBad || `caso ${n} con base: va[${i}]`; break; }
    for (let i = 0; i < 42; i++) {
      const x = ref[i], y = va[i];
      if (!(x === y || (x !== x && y !== y))) { bad++; firstBad = firstBad || `caso ${n} va[${i}] ${x} != ${y}`; break; }
    }
    // Formato compacto de la GPU (dos vértices seguidos) = el de la CPU empaquetado con packRawVertex
    const RF = run("RAW_FLOATS"), rawDec = gx.compileDecoder(L, true);
    const rv = new Float32Array(RF * 3), rb = new Uint8ClampedArray(rv.buffer), pv = new Float32Array(RF * 3), pb = new Uint8ClampedArray(pv.buffer);
    rv.fill(-7); pv.fill(-7);
    rawDec(gx, m, 0, rv, mem, RF, 2, RF, rb, new Uint32Array(rv.buffer), new Float64Array(rv.buffer), new DataView(m.buffer), run("bus.dv"));
    for (let k = 0; k < 2; k++) { va.fill(-7); gx.decodeVertex(m, k * L.size, L); run("packRawVertex")(va, pv, pb, (k + 1) * RF); }
    // Bit a bit (los bytes de color e índices pueden formar un NaN); solo se acepta NaN ≠ NaN en los flotantes
    const rw = new Uint32Array(rv.buffer), pw = new Uint32Array(pv.buffer);
    for (let i = 0; i < RF * 3; i++) if (rw[i] !== pw[i] && !(i % RF < 22 && rv[i] !== rv[i] && pv[i] !== pv[i])) { bad++; firstBad = firstBad || `caso ${n} compacto: [${i}] ${rw[i].toString(16)} != ${pw[i].toString(16)}`; break; }
  }
  if (bad) { console.error(`FALLO: ${bad}/${N} vértices distintos; primero: ${firstBad}`); process.exit(1); }
  console.log(`Decodificadores de vértices idénticos en ${N}/${N} formatos aleatorios`);
})();

// Prueba diferencial del JIT: bloques aleatorios ejecutados por el intérprete y por el código compilado
// deben dejar exactamente el mismo estado (registros, CR/XER/LR/CTR, PC y memoria).  node tests/jit.test.js
// Con JIT=wasm se prueba el JIT a WebAssembly (js/core/wasmjit.js) en vez del de JavaScript.
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");

const ctx = vm.createContext({ console, performance, TextDecoder, TextEncoder, WebAssembly, Math, setTimeout });
const WASM = process.env.JIT === "wasm";
for (const f of ["constants.js", "dsp.js", "exi.js", "bus.js", "cpu.js", "jit.js", "wasmjit.js"])
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "js", "core", f), "utf8"), ctx, { filename: f });
const run = code => vm.runInContext(code, ctx);

let seed = +(process.env.SEED || 12345);
const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed; };
const ri = n => rnd() % n;
const pick = a => a[ri(a.length)];

const BASES = [1, 2, 3, 4];                       // registros base para memoria (nunca destino)
const dst = () => 5 + ri(27);                     // r5..r31
const src = () => ri(32);
const fr = () => ri(32);
const D = (op, rd, ra, imm) => ((op << 26) | (rd << 21) | (ra << 16) | (imm & 0xFFFF)) >>> 0;
const X = (rd, ra, rb, xo, rc = 0) => ((31 << 26) | (rd << 21) | (ra << 16) | (rb << 11) | (xo << 1) | rc) >>> 0;
const A = (op, d, a, b, c, xo) => ((op << 26) | (d << 21) | (a << 16) | (b << 11) | (c << 6) | (xo << 1)) >>> 0;
const off = () => (ri(64) * 4 - 128) + pick([0, 0, 0, 1, 2]);   // a veces desalineado

const GEN = [
  () => D(14, dst(), src(), rnd()), () => D(15, dst(), src(), rnd()), () => D(7, dst(), src(), rnd()),
  () => D(12, dst(), src(), rnd()), () => D(13, dst(), src(), rnd()), () => D(8, dst(), src(), rnd()),
  () => D(24, src(), dst(), rnd()), () => D(25, src(), dst(), rnd()), () => D(26, src(), dst(), rnd()),
  () => D(27, src(), dst(), rnd()), () => D(28, src(), dst(), rnd()), () => D(29, src(), dst(), rnd()),
  () => D(10, ri(8) << 2, src(), rnd()), () => D(11, ri(8) << 2, src(), rnd()),
  () => X(ri(8) << 2, src(), src(), 0), () => X(ri(8) << 2, src(), src(), 32),
  ...[266, 10, 138, 202, 40, 8, 136, 200, 104, 235, 75, 11, 491, 459].map(xo => () => X(dst(), src(), src(), xo, ri(2))),
  ...[444, 412, 316, 28, 60, 476, 124, 284, 954, 922, 26, 24, 536].map(xo => () => X(src(), dst(), src(), xo, ri(2))),
  () => X(src(), dst(), ri(32), 824, ri(2)),
  () => ((21 << 26) | (src() << 21) | (dst() << 16) | (ri(32) << 11) | (ri(32) << 6) | (ri(32) << 1) | ri(2)) >>> 0,
  () => ((20 << 26) | (src() << 21) | (dst() << 16) | (ri(32) << 11) | (ri(32) << 6) | (ri(32) << 1) | ri(2)) >>> 0,
  () => X(dst(), 0, 0, 19), () => X(dst(), 8, 0, 339), () => X(dst(), 9, 0, 339), () => X(dst(), 1, 0, 339),
  () => X(src(), 9, 0, 467), () => X(src(), 1, 0, 467),
  // sraw, operaciones de CR, mcrf, mfmsr, SPR (GQR, SPRG, SRR0/1, HID2)
  () => X(src(), dst(), src(), 792, ri(2)),
  ...[257, 449, 193, 289, 33, 225, 129, 417].map(xo => () => ((19 << 26) | (ri(32) << 21) | (ri(32) << 16) | (ri(32) << 11) | (xo << 1)) >>> 0),
  () => ((19 << 26) | ((ri(8) << 2) << 21) | ((ri(8) << 2) << 16)) >>> 0,
  () => X(dst(), 0, 0, 83),
  ...[912, 915, 272, 275, 26, 27, 920].map(spr => () => X(dst(), spr & 31, spr >>> 5, 339)),
  ...[912, 917, 273, 26, 27].map(spr => () => X(src(), spr & 31, spr >>> 5, 467)),
  () => D(46, 20 + ri(12), pick(BASES), off() & ~3), () => D(47, ri(32), pick(BASES), off() & ~3),
  // memoria entera
  ...[32, 34, 40, 42, 36, 38, 44].map(op => () => D(op, op >= 36 ? src() : dst(), pick(BASES), off())),
  ...[33, 35, 41, 43, 37, 39, 45].map(op => () => D(op, op >= 37 ? src() : dst(), pick(BASES), off())),
  ...[23, 87, 279, 343, 151, 215, 407].map(xo => () => X(xo >= 151 && xo !== 279 && xo !== 343 ? src() : dst(), pick(BASES), 0, xo)),
  // coma flotante
  ...[48, 49, 50, 51, 52, 53, 54, 55].map(op => () => D(op, fr(), pick(BASES), off() & ~3)),
  ...[21, 20, 25, 18, 24, 22, 29, 28, 31, 30].map(xo => () => A(59, fr(), fr(), fr(), fr(), xo)),
  ...[21, 20, 25, 18, 22, 26, 29, 28, 31, 30, 23].map(xo => () => A(63, fr(), fr(), fr(), fr(), xo)),
  ...[72, 40, 264, 136, 12, 0, 32, 15, 14].map(xo => () => A(63, fr(), fr(), fr(), 0, 0) | (xo << 1)),
  ...[18, 20, 21, 23, 24, 25, 26, 28, 29, 30, 31, 10, 11, 12, 13, 14, 15].map(xo => () => A(4, fr(), fr(), fr(), fr(), xo)),
  ...[40, 72, 136, 264, 528, 560, 592, 624, 0, 64, 32, 96].map(xo => () => A(4, fr(), fr(), fr(), 0, 0) | (xo << 1)),
  ...[56, 57, 60, 61].map(op => () => ((op << 26) | (fr() << 21) | (pick(BASES) << 16) | (ri(2) << 15) | (ri(8) << 12) | ((off() & ~3) & 0xFFF)) >>> 0),
];
// Saltos que terminan el bloque
const BRANCH = [
  () => ((16 << 26) | (pick([4, 12, 20, 16, 18, 0, 2, 8, 10]) << 21) | (ri(32) << 16) | 8 | 1) >>> 0,       // bcl +8
  () => ((16 << 26) | (20 << 21) | 8) >>> 0,                                                               // bc siempre +8
  () => ((19 << 26) | (20 << 21) | (16 << 1) | ri(2)) >>> 0,                                               // blr(l)
  () => ((19 << 26) | (pick([20, 12, 4]) << 21) | (ri(32) << 16) | (16 << 1) | 1) >>> 0,                  // bclrl
  () => ((19 << 26) | (pick([20, 12, 4]) << 21) | (ri(32) << 16) | (528 << 1) | ri(2)) >>> 0,             // bcctr
  () => ((18 << 26) | 0x40 | ri(2)) >>> 0,                                                                // b/bl +0x40
  len => ((18 << 26) | ((-len * 4) & 0x03FFFFFC)) >>> 0,                                                  // b al inicio
];
// Salidas intermedias de superbloque (condicionales sin enlace): el bloque sigue si no se toman
const MID = [
  () => ((16 << 26) | (pick([4, 12, 16, 18, 0, 2, 8, 10]) << 21) | (ri(32) << 16) | pick([8, 12, 16, 20])) >>> 0, // bc hacia delante
  () => ((19 << 26) | (pick([12, 4]) << 21) | (ri(32) << 16) | (16 << 1)) >>> 0,                          // beqlr/bnelr
  pos => ((16 << 26) | (pick([16, 16, 0, 8, 4, 12]) << 21) | (ri(32) << 16) | ((-pos * 4) & 0xFFFC)) >>> 0, // vuelta al inicio
  // vuelta a una instrucción intermedia (bucle interno del superbloque)
  pos => ((16 << 26) | (pick([16, 16, 0, 8, 4, 12]) << 21) | (ri(32) << 16) | ((-(1 + ri(Math.max(1, pos - 1))) * 4) & 0xFFFC)) >>> 0,
];

(async () => {
  await run(`globalThis.bus = new GcBusBridge(); bus.init(null)`);
  run(`globalThis.cpu = new GekkoCPU(bus); globalThis.wj = new WasmJit(cpu); cpu.jitLim = 256;`);
  const CODE = 0x80200000, DATA = 0x80100000;
  run(`globalThis.__snap = () => ({ g: Array.from(cpu.gpr), f: Array.from(cpu.fpr), p: Array.from(cpu.ps1), cr: cpu.cr, xer: cpu.xer,
    lr: cpu.lr, ctr: cpu.ctr, pc: cpu.pc, x: [cpu.srr0, cpu.srr1, cpu.hid2, cpu.msr, ...cpu.sprg, ...cpu.gqr], m: bus.mem8.slice(${DATA - 0x80000000 - 0x2000}, ${DATA - 0x80000000 + 0x2000}), l: bus.lc8.slice(0, 0x800) });
    globalThis.__load = s => { cpu.gpr.set(s.g); cpu.fpr.set(s.f); cpu.ps1.set(s.p); cpu.cr = s.cr; cpu.xer = s.xer; cpu.lr = s.lr; cpu.ctr = s.ctr;
      cpu.pc = s.pc; if (s.x) { [cpu.srr0, cpu.srr1, cpu.hid2, cpu.msr] = s.x; cpu.sprg.set(s.x.slice(4, 8)); cpu.gqr.set(s.x.slice(8)); }
      bus.mem8.set(s.m, ${DATA - 0x80000000 - 0x2000}); bus.lc8.set(s.l, 0); };`);
  const same = (a, b) => a === b || (Number.isNaN(a) && Number.isNaN(b));
  let failed = 0, blocks = 0, compiled = 0;
  const N = +(process.env.N || 3000);
  for (let it = 0; it < N && failed < 5; it++) {
    const len = 1 + ri(12), words = [];
    for (let i = 0; i < len; i++) words.push(ri(6) === 0 && i > 0 ? pick(MID)(i) : pick(GEN)());
    words.push(pick(BRANCH)(words.length));
    words.forEach((w, i) => run(`bus.write32(${CODE + i * 4}, ${w})`));
    // Estado inicial aleatorio
    const g = Array.from({ length: 32 }, () => pick([rnd(), rnd() & 0xFF, 0, 1, 0x80000000, 0xFFFFFFFF, 31, 32]) >>> 0);
    BASES.forEach((r, i) => { g[r] = DATA + i * 64; });
    if (ri(4) === 0) g[4] = 0xE0000100;               // a veces en la caché bloqueada (RE4 guarda ahí matrices y vértices)
    const fv = () => pick([0, -0, 1.5, -2.25, 3.0e38, 1e-40, (rnd() / 65536) - 32768, Infinity, NaN, 0.5]);
    const st = { g, f: Array.from({ length: 32 }, fv), p: Array.from({ length: 32 }, fv), cr: rnd(), xer: (rnd() & 0xE000007F) >>> 0,
      lr: CODE + 0x100, ctr: pick([0, 1, 2, 100, CODE + 0x80]), pc: CODE,
      m: null };
    const mem = Array.from({ length: 1536 }, () => rnd() & 0xFF);
    const gqr = Array.from({ length: 8 }, () => ((pick([0, 4, 5, 6, 7]) << 16) | (ri(64) << 24) | pick([0, 4, 5, 6, 7]) | (ri(64) << 8)) >>> 0);
    run(`cpu.gqr.set(${JSON.stringify(gqr)}); globalThis.__st = ${JSON.stringify(st, (k, v) => (typeof v === "number" && !Number.isFinite(v)) || Object.is(v, -0) ? String(v === 0 ? "-0" : v) : v)};
      for (const k of ["f","p"]) __st[k] = __st[k].map(x => typeof x === "string" ? (x === "-0" ? -0 : Number(x)) : x);
      bus.mem8.fill(0, ${DATA - 0x80000000 - 0x2000}, ${DATA - 0x80000000 + 0x2000}); bus.mem8.set(${JSON.stringify(mem)}, ${DATA - 0x80000000 - 512});
      __st.x = [0x80001234, 0x9032, 0, 0x9032, 11, 22, 33, 44, ...cpu.gqr];
      __st.m = bus.mem8.slice(${DATA - 0x80000000 - 0x2000}, ${DATA - 0x80000000 + 0x2000});
      for (let i = 0; i < 0x800; i++) bus.lc8[i] = (i * 167 + ${rnd() & 0xFF}) & 0xFF; __st.l = bus.lc8.slice(0, 0x800);`);
    // Mismo decodificado que el emulador (superbloque)
    run(`globalThis.__insns = cpu.decodeBlock(${CODE});`);
    // El JIT a Wasm especializa psq_l/psq_st para los GQR del momento de compilar: a veces se compila con otros
    // (el estado de __st trae los buenos) para probar también la guarda y el camino general
    if (WASM && ri(3) === 0) run(`cpu.gqr.set(${JSON.stringify(Array.from({ length: 8 }, () => ((pick([0, 4, 5, 6, 7]) << 16) | (ri(64) << 24) | pick([0, 4, 5, 6, 7]) | (ri(64) << 8)) >>> 0))})`);
    // Se compila primero: el JIT marca (d._jin) los saltos que resuelve dentro del bloque
    const ok = run(`(() => { globalThis.__fn = ${WASM ? "wj.compileNow(__insns)" : "jitCompileBlock(cpu, __insns)"}; return !!__fn; })()`);
    // Intérprete: sigue los saltos internos que el JIT resuelve dentro del bloque; los de vuelta atrás, mientras
    // no pase de 256 instrucciones (igual que el bucle del JIT)
    run(`__load(__st); { const n = __insns.length, map = new Map(__insns.map((d, i) => [d.pc >>> 0, i])); let idx = 0, cnt = 0, e0 = 0;
      while (idx < n) { const d = __insns[idx]; cpu.execDecoded(d); if (cpu.halted) break;
        if (d.isTerm && cpu.pc !== ((d.pc + 4) >>> 0)) { const j = map.get(cpu.pc >>> 0);
          if (!d._jin || j === undefined || cpu.idleHit) break;
          cnt += idx + 1 - e0; e0 = j; if (j <= idx && !(cnt < 256)) break; idx = j; continue; }
        idx++; }
      cpu.idleHit = false; globalThis.__a = __snap(); }`);
    // JIT
    if (ok) run(`__load(__st); __fn(cpu); cpu.idleHit = false; globalThis.__b = __snap();`);
    blocks++;
    if (!ok) continue;
    compiled++;
    const a = run("({...__a, m: null})"), b = run("({...__b, m: null})");
    const memDiff = run(`(() => { for (let i = 0; i < __a.m.length; i++) if (__a.m[i] !== __b.m[i]) return i; return -1; })()`);
    const diffs = [];
    for (const k of ["cr", "xer", "lr", "ctr", "pc"]) if (a[k] !== b[k]) diffs.push(`${k}: ${a[k].toString(16)} vs ${b[k].toString(16)}`);
    a.x.forEach((v, i) => { if (v !== b.x[i]) diffs.push(`spr#${i}: ${v.toString(16)} vs ${b.x[i].toString(16)}`); });
    for (let r = 0; r < 32; r++) {
      if (a.g[r] !== b.g[r]) diffs.push(`r${r}: ${a.g[r].toString(16)} vs ${b.g[r].toString(16)}`);
      if (!same(a.f[r], b.f[r])) diffs.push(`f${r}: ${a.f[r]} vs ${b.f[r]}`);
      if (!same(a.p[r], b.p[r])) diffs.push(`ps1_${r}: ${a.p[r]} vs ${b.p[r]}`);
    }
    if (memDiff >= 0) diffs.push("memoria distinta en +" + memDiff);
    const lcDiff = run(`(() => { for (let i = 0; i < __a.l.length; i++) if (__a.l[i] !== __b.l[i]) return i; return -1; })()`);
    if (lcDiff >= 0) diffs.push("caché bloqueada distinta en +" + lcDiff);
    if (diffs.length) {
      failed++;
      console.error("FALLO bloque " + it + ":\n  " + run(`__insns.map(d => cpu.disassembleOne(d.pc)).join("\\n  ")`) + "\n  → " + diffs.slice(0, 6).join("; "));
    }
  }
  const name = WASM ? "JIT a Wasm" : "JIT";
  console.log(failed ? `${name}: ${failed} bloques distintos (de ${compiled} compilados)` : `${name} idéntico al intérprete en ${compiled}/${blocks} bloques aleatorios`);
  process.exit(failed ? 1 : 0);
})();

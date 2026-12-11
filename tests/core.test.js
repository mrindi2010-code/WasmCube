// Pruebas del núcleo (CPU + bus) en Node, sin navegador:  node tests/core.test.js
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");

const root = path.join(__dirname, "..");
const ctx = vm.createContext({ console, performance, TextDecoder, TextEncoder, WebAssembly, Math, setTimeout });
for (const f of ["constants.js", "disc.js", "dsp.js", "exi.js", "bus.js", "cpu.js", "jit.js"]) {
  vm.runInContext(fs.readFileSync(path.join(root, "js", "core", f), "utf8"), ctx, { filename: f });
}
const run = code => vm.runInContext(code, ctx);

let failed = 0, passed = 0;
function check(name, cond, extra = "") {
  if (cond) passed++; else { failed++; console.error("FALLO: " + name + (extra ? " → " + extra : "")); }
}

(async () => {
  await run(`globalThis.bus = new GcBusBridge(); bus.init(null)`);
  run(`globalThis.cpu = new GekkoCPU(bus);`);
  const W = (a, v) => run(`bus.write32(${a >>> 0}, ${v >>> 0})`);
  const R = a => run(`bus.read32(${a >>> 0})`);
  const exec = (raw, setup = "") => run(`${setup}; cpu.execDecoded(cpu.decode(0x80002000, ${raw >>> 0}));`);

  // Memoria big-endian y MMIO
  W(0x80001000, 0xDEADBEEF); check("MEM1 BE", R(0x80001000) === 0xDEADBEEF);
  run(`bus.write16(0xCC004010, 0x1234)`); check("MI MMIO", run(`bus.read16(0xCC004010)`) === 0x1234);
  check("Reset no pulsado (RSWST)", (R(0xCC003000) & 0x10000) !== 0);

  // Instrucciones básicas (mismo test que el auto-test original)
  run(`cpu.reset(0x80002000)`); W(0x80002000, 0x3860002A); W(0x80002004, 0x5464043E);
  run(`cpu.stepInstruction(); cpu.stepInstruction();`);
  check("li + rlwinm", run(`cpu.gpr[4]`) === 42);

  // mulhw / mulhwu contra BigInt
  let mulOk = true;
  for (let i = 0; i < 4000; i++) {
    const a = (Math.random() * 2 ** 32) >>> 0, b = (Math.random() * 2 ** 32) >>> 0;
    const s = Number((BigInt.asIntN(32, BigInt(a)) * BigInt.asIntN(32, BigInt(b))) >> 32n & 0xFFFFFFFFn) >>> 0;
    const u = Number((BigInt(a) * BigInt(b)) >> 32n & 0xFFFFFFFFn) >>> 0;
    if (run(`mulhs32(${a | 0}, ${b | 0})`) !== s || run(`mulhu32(${a}, ${b})`) !== u) { mulOk = false; console.error(a, b); break; }
  }
  for (const [a, b] of [[0x80000000, 0x80000000], [0xFFFFFFFF, 0xFFFFFFFF], [0x80000000, 0x7FFFFFFF], [1, 0xFFFFFFFF]]) {
    const s = Number((BigInt.asIntN(32, BigInt(a)) * BigInt.asIntN(32, BigInt(b))) >> 32n & 0xFFFFFFFFn) >>> 0;
    if (run(`mulhs32(${a | 0}, ${b | 0})`) !== s) mulOk = false;
  }
  check("mulhw/mulhwu sin BigInt", mulOk);

  // srawi r3,r3,4 con rA == rS (antes calculaba CA con el valor ya desplazado)
  exec(0x7C632670, "cpu.gpr[3] = 0xFFFFFFF1; cpu.xer = 0");
  check("srawi resultado", run(`cpu.gpr[3]`) === 0xFFFFFFFF);
  check("srawi CA con rA==rS", (run(`cpu.xer`) & 0x20000000) !== 0);
  exec(0x7C632670, "cpu.gpr[3] = 0xFFFFFFF0; cpu.xer = 0");
  check("srawi CA=0 sin bits perdidos", (run(`cpu.xer`) & 0x20000000) === 0);

  // fctiwz con desbordamiento: antes envolvía (v|0) antes de saturar
  exec(0xFC40081E, "cpu.fpr[1] = 3e9");
  check("fctiwz satura", run(`(cpu.fView.setFloat64(0, cpu.fpr[2]), cpu.fView.getInt32(4))`) === 2147483647);
  exec(0xFC40081C, "cpu.fpr[1] = 2.5"); // fctiw: a par
  check("fctiw redondeo a par", run(`(cpu.fView.setFloat64(0, cpu.fpr[2]), cpu.fView.getInt32(4))`) === 2);
  exec(0xFC40081E, "cpu.fpr[1] = 123.75");
  check("fctiwz normal", run(`(cpu.fView.setFloat64(0, cpu.fpr[2]), cpu.fView.getInt32(4))`) === 123);

  // lfs rellena ps0 y ps1
  W(0x80003000, 0x40490FDB); // ~3.14159
  exec(0xC0230000, "cpu.gpr[3] = 0x80003000"); // lfs f1,0(r3)
  check("lfs → ps1", Math.abs(run(`cpu.ps1[1]`) - 3.14159) < 1e-5 && run(`cpu.fpr[1] === cpu.ps1[1]`));

  // psq_l f2,0(r3),0,qr1 con GQR1 = s16 escala 8 (ld_type=7, ld_scale=8)
  W(0x80003100, 0x01000200); // 256, 512 en s16
  exec(0xE0431000, "cpu.gpr[3] = 0x80003100; cpu.gqr[1] = (8 << 24) | (7 << 16)");
  check("psq_l s16 descuantizado", run(`cpu.fpr[2]`) === 1 && run(`cpu.ps1[2]`) === 2);
  // psq_l float, W=1 → ps1 = 1.0
  W(0x80003200, 0x40000000); // 2.0f
  exec(0xE0438000, "cpu.gpr[3] = 0x80003200; cpu.gqr[0] = 0");
  check("psq_l W=1", run(`cpu.fpr[2]`) === 2 && run(`cpu.ps1[2]`) === 1);
  // psq_st f2 (2.0, 1.0) como u8 escala 0 en qr2 (st_type=4)
  exec(0xF0432000, "cpu.gpr[3] = 0x80003300; cpu.gqr[2] = 4");
  check("psq_st u8", run(`bus.read8(0x80003300)`) === 2 && run(`bus.read8(0x80003301)`) === 1);

  // ps_add f4,f2,f3 ; ps_merge10 ; ps_sum0
  run(`cpu.fpr[2]=1; cpu.ps1[2]=2; cpu.fpr[3]=10; cpu.ps1[3]=20;`);
  exec(0x1082182A); check("ps_add", run(`cpu.fpr[4]`) === 11 && run(`cpu.ps1[4]`) === 22);
  exec(0x10821CA0); check("ps_merge10", run(`cpu.fpr[4]`) === 2 && run(`cpu.ps1[4]`) === 10);
  exec(0x10821814, "cpu.fpr[0]=7; cpu.ps1[0]=9"); // ps_sum0 f4,f2,f0,f3 (C=f0)
  check("ps_sum0", run(`cpu.fpr[4]`) === 21 && run(`cpu.ps1[4]`) === 9); // a0 + b1 = 1 + 20

  // Invalidación de bloques: modificar código dentro de un bloque ya compilado
  run(`cpu.reset(0x80004000)`);
  W(0x80004000, 0x38600001); W(0x80004004, 0x38800002); W(0x80004008, 0x4E800020); // li r3,1; li r4,2; blr
  run(`cpu.lr = 0x80004000; cpu.stepBlock();`);
  check("bloque 1ª vez", run(`cpu.gpr[4]`) === 2);
  W(0x80004004, 0x38800007); // li r4,7 a mitad de bloque
  run(`cpu.pc = 0x80004000; cpu.stepBlock();`);
  check("bloque invalidado al reescribir código", run(`cpu.gpr[4]`) === 7);

  // Un memset con bdnz NO debe saltarse (antes se saltaba si CTR > 4096)
  run(`cpu.reset(0x80005000)`);
  W(0x80005000, 0x90A30000); // stw r5,0(r3)
  W(0x80005004, 0x38630004); // addi r3,r3,4
  W(0x80005008, 0x4200FFF8); // bdnz -8
  W(0x8000500C, 0x4E800020);
  run(`cpu.gpr[3] = 0x80100000; cpu.gpr[5] = 0xAABBCCDD; cpu.ctr = 5000; cpu.lr = 0x8000500C;
       for (let k = 0; k < 20000 && cpu.pc !== 0x8000500C; k++) cpu.stepBlock();`);
  check("bucle memset completo", R(0x80100000 + 4999 * 4) === 0xAABBCCDD && R(0x80100000 + 5000 * 4) === 0);

  // FPU no disponible: con MSR[FP] apagado la excepción salta en la primera instrucción de coma flotante (SRR0 = lfs);
  // lo anterior del bloque ya se ha ejecutado, como en el hardware (puede ser el cambio de contexto del hilo)
  run(`cpu.reset(0x80007000)`);
  W(0x80000800, 0x4C000064); // rfi (manejador instalado)
  W(0x80007000, 0x38600005); // li r3,5
  W(0x80007004, 0xC0230000); // lfs f1,0(r3)
  W(0x80007008, 0x4E800020);
  run(`cpu.msr = 0x8000 | 0x0030; cpu.gpr[3] = 0; cpu.stepBlock();`);
  check("FPU no disponible → 0x800 en el lfs", run(`cpu.pc`) === 0x80000800 && run(`cpu.srr0`) === 0x80007004 &&
    run(`cpu.gpr[3]`) === 5 && (run(`cpu.srr1`) & 0x2000) === 0 && (run(`cpu.msr`) & 0xA000) === 0);
  run(`cpu.msr = 0x2030; cpu.gpr[3] = 0; cpu.pc = 0x80007000; cpu.stepBlock();`);
  check("con MSR[FP] el bloque se ejecuta", run(`cpu.gpr[3]`) === 5 && run(`cpu.pc`) !== 0x80000800);

  // JAudio (HLE): preparación, búferes de salida y un frame con una voz AFC en ARAM → muestras en el búfer izquierdo
  run(`globalThis.__ja = []; const ja = new DspUcodeHle(bus, "jaudio", 0); const op = bus.dspPush;
       bus.dspPush = (m, irq) => __ja.push(m >>> 0);
       const pb = 0x00300000, m = bus.mem8, w16 = (o, v) => { m[pb + o] = v >> 8; m[pb + o + 1] = v & 255; };
       m.fill(0, pb, pb + 0x180 * 4);
       w16(0x00, 1); w16(0x04, 0x1000); w16(0x08, 1); w16(0x10, 0x0D00); w16(0x12, 0x4000); w16(0x18, 0x0D60); w16(0x1A, 0x4000);
       w16(0x100, 9); w16(0x118, 0); w16(0x11A, 0x1000); w16(0x11C, 0); w16(0x11E, 64);
       for (let b = 0; b < 4; b++) { bus.aram8[0x1000 + b * 9] = 0x80; bus.aram8.fill(0x77, 0x1000 + b * 9 + 1, 0x1000 + b * 9 + 9); }
       for (const x of [5, 0x81000004, 0x80300000, 0, 0, 0, 3, 0x82070000, 0x80310000, 0x80310460, 0, 0, 0]) ja.mail(x);
       bus.dspPush = op; globalThis.__jaO = (m[0x310002] << 24 | m[0x310003] << 16) >> 16;`);
  check("JAudio: respuestas de lote y frame", run(`__ja.join(",")`) === [0xDCD10004, 0xF3558100, 0xDCD10004, 0xF3558207, 0xDCD10004, 0xF355FF00].join(","), run(`__ja.map(x=>x.toString(16)).join(",")`));
  check("JAudio: voz AFC mezclada en el búfer izquierdo", run(`__jaO`) === 896, run(`__jaO`));
  { const o = run(`Array.from(afcDecodeBlock.length ? (() => { const out = new Int16Array(16), h = [100, 50]; afcDecodeBlock(new Uint8Array([0x0A, 0, 0, 0, 0, 0, 0, 0, 0]), 0, 9, AFC_COEFS, h, out); return out.slice(0, 2); })() : [])`);
    check("AFC: predicción con el par 10 (2,5·y1 − 1,5·y2)", o[0] === 175 && o[1] === 287, o); }

  // psq_l desde la caché bloqueada (0xE0000000): el JIT da lo mismo que el intérprete (float y s16 con escala)
  run(`cpu.reset(0x80008000)`);
  W(0x80008000, 0xE0230000); // psq_l f1,0(r3),0,0 (GQR0)
  W(0x80008004, 0xE0431008); // psq_l f2,8(r3),0,1 (GQR1)
  W(0x80008008, 0x4E800020);
  run(`const L = bus.lc8; L.set([0x3F, 0xC0, 0, 0, 0xC1, 0x20, 0, 0, 0xFF, 0x00, 0x01, 0x00], 0x10);
       cpu.gqr[0] = 0; cpu.gqr[1] = (7 << 16) | (2 << 24); cpu.msr = 0x2030; cpu.gpr[3] = 0xE0000010;
       const blk = cpu.getOrCompileBlock(0x80008000);
       for (const d of blk) { cpu.execDecoded(d); if (d.isTerm) break; }
       globalThis.__psqI = [cpu.fpr[1], cpu.ps1[1], cpu.fpr[2], cpu.ps1[2]];
       cpu.fpr[1] = cpu.ps1[1] = cpu.fpr[2] = cpu.ps1[2] = 0; cpu.pc = 0x80008000;
       const fn = jitCompileBlock(cpu, blk); fn(cpu);
       globalThis.__psqJ = [cpu.fpr[1], cpu.ps1[1], cpu.fpr[2], cpu.ps1[2]];`);
  check("psq_l en la caché bloqueada: JIT = intérprete", run(`__psqI.join()`) === run(`__psqJ.join()`) && run(`__psqI.join()`) === "1.5,-10,-64,64",
    run(`__psqI.join() + " / " + __psqJ.join()`));

  // Bucle DCFlushRange (dcbf + addi + bdnz) sí se acelera
  run(`cpu.reset(0x80006000)`);
  W(0x80006000, 0x7C0018AC); // dcbf 0,r3
  W(0x80006004, 0x38630020); // addi r3,r3,32
  W(0x80006008, 0x4200FFF8); // bdnz -8
  W(0x8000600C, 0x4E800020); // blr (vuelve a 0x8000600C: el superbloque sigue de largo tras el bdnz)
  run(`cpu.gpr[3] = 0x80200000; cpu.ctr = 100000; cpu.lr = 0x8000600C; const before = cpu.totalInsns;
       for (let k = 0; k < 10 && cpu.pc !== 0x8000600C; k++) cpu.stepBlock();
       globalThis.ffInsns = cpu.totalInsns - before;`);
  check("DCFlushRange acelerado", run(`cpu.pc`) === 0x8000600C && run(`cpu.gpr[3]`) === 0x80200000 + 100000 * 32, "r3=" + run(`hex32(cpu.gpr[3])`));

  // DI: una lectura correcta activa TCINT (0x10), no DEINT (0x04)
  run(`bus.reader = { size: 1 << 20, readBytes: async (o, l) => new Uint8Array(l).fill(0x5A) };
       bus.write32(0xCC006000, 0x08); // TCINTMASK
       bus.write32(0xCC006008, 0xA8000000); bus.write32(0xCC00600C, 0); bus.write32(0xCC006014, 0x00010000);
       bus.write32(0xCC006018, 0x20); bus.write32(0xCC00601C, 3);`);
  await new Promise(r => setTimeout(r, 10));
  const disr = R(0xCC006000);
  check("DI TCINT tras lectura", (disr & 0x10) !== 0 && (disr & 0x04) === 0, hex(disr));
  check("DI → PI_INTSR.DI", (R(0xCC003000) & 4) !== 0);
  check("DI datos copiados", run(`bus.read8(0x80010000)`) === 0x5A);
  run(`bus.write32(0xCC006000, 0x18)`); // borra TCINT, mantiene máscara
  check("DI TCINT reconocido", (R(0xCC003000) & 4) === 0 && (R(0xCC006000) & 0x10) === 0);

  // DI con los datos ya en la caché del lector: termina como evento temporizado, sin esperar al archivo
  run(`bus.reader = { size: 1 << 20, readBytes: async () => { throw new Error("no debería leer"); }, peek: (o, l) => new Uint8Array(l).fill(0x3C) };
       bus.write32(0xCC006008, 0xA8000000); bus.write32(0xCC00600C, 0); bus.write32(0xCC006014, 0x00020000);
       bus.write32(0xCC006018, 0x20); bus.write32(0xCC00601C, 3);
       globalThis.diEarly = { sr: bus.read32(0xCC006000), cr: bus.read32(0xCC00601C), mem: bus.read8(0x80020000), at: bus.diDmaAt - cpu.totalInsns };
       bus.checkEvents(bus.diDmaAt);`);
  const early = run(`diEarly`);
  check("DI en caché: no termina al pedirla", (early.sr & 0x10) === 0 && (early.cr & 1) === 1 && early.mem !== 0x3C && early.at >= 48600, JSON.stringify(early));
  check("DI en caché: termina en su evento", (R(0xCC006000) & 0x10) !== 0 && (R(0xCC00601C) & 1) === 0 && run(`bus.read8(0x80020000)`) === 0x3C);
  run(`bus.write32(0xCC006000, 0x18)`);

  // PE: token con interrupción → PI bit 9; finish → bit 10; escribir 1 borra
  run(`bus.write16(0xCC00100A, 0x3); bus.peSignalToken(0x1234, true); bus.peSignalFinish();`);
  check("PE token/finish → PI 9/10", (R(0xCC003000) & 0x600) === 0x600 && run(`bus.read16(0xCC00100E)`) === 0x1234);
  run(`bus.write16(0xCC00100A, 0x3 | 0x4)`);
  check("PE ack token mantiene finish", (R(0xCC003000) & 0x600) === 0x400);

  // VI: retrace programado por instrucciones emuladas
  run(`bus.write16(0xCC002030, 0x1000); bus.checkEvents(bus.nextFieldAt + 1)`);
  check("VI retrace → PI bit 8", (R(0xCC003000) & 0x100) !== 0);
  run(`bus.write16(0xCC002030, 0x1000)`); // el handler escribe 0 en el bit 15
  check("VI ack", (R(0xCC003000) & 0x100) === 0);

  // SI: puerto 2 sin mando
  run(`bus.write32(0xCC006434, (1 << 1) | 1)`);
  check("SI puerto 2 sin respuesta", (R(0xCC006434) & 0x20000000) !== 0);
  check("C-stick centrado", (R(0xCC006408) >>> 16) === 0x8080);

  // Rendimiento aproximado del intérprete (bucle de enteros)
  run(`cpu.reset(0x80007000);`);
  const prog = [0x38630001, 0x7C842214, 0x54A5103A, 0x7CC62A78, 0x2C030000, 0x4200FFEC];
  prog.forEach((w, i) => W(0x80007000 + i * 4, w));
  W(0x80007018, 0x48000000);
  run(`cpu.ctr = 0xFFFFFFFF; cpu.msr = 0; const t0 = performance.now(), i0 = cpu.totalInsns;
       cpu.runTimeBudget(400); globalThis.mips = (cpu.totalInsns - i0) / ((performance.now() - t0) * 1000);`);
  console.log("Intérprete: ~" + run(`mips.toFixed(1)`) + " MIPS en este PC (Node)");

  // Locked cache (0xE0000000) no debe solaparse con MEM1 (bug de comparación con signo que borraba los vectores del OS)
  run(`bus.write32(0x80000500, 0x7C9043A6); bus.write32(0xE0000500, 0); bus.write8(0xE0000504, 0x55); bus.write16(0xE0000508, 0x1234)`);
  check("LC separada de MEM1", run(`bus.read32(0x80000500)`) === 0x7C9043A6 && run(`bus.read8(0xE0000504)`) === 0x55 && run(`bus.read16(0xE0000508)`) === 0x1234);

  // DSP: reset → 0x8071FEED; arranque IROM → DSP_INIT
  run(`bus.write16(0xCC00500A, 0x0001)`);
  check("DSP reset saluda 0x8071FEED", run(`bus.read16(0xCC005004)`) === 0x8071 && run(`bus.read16(0xCC005006)`) === 0xFEED);
  run(`for (const m of [0x80F3A001, 0x003DC160, 0x80F3C002, 0, 0x80F3A002, 0x100, 0x80F3B002, 0, 0x80F3D001, 0]) { bus.write16(0xCC005000, m >>> 16); bus.write16(0xCC005002, m & 0xFFFF); }`);
  check("DSP ucode arranca con DSP_INIT", run(`bus.read16(0xCC005004)`) === 0xDCD1 && run(`bus.read16(0xCC005006)`) === 0x0000);

  // VI: la frecuencia de campo sigue a la temporización que programa el juego (PAL 625 medias líneas → 50 Hz;
  // PAL60/NTSC 525 → 60 Hz) y la línea actual cuenta 625 líneas en PAL y 525 en NTSC
  run(`bus.setVideoStandard(1)`);
  const viProg = (vtr, vtoHi, vtoLo) => run(`bus.write16(0xCC002000, ${vtr}); bus.write16(0xCC00200C, ${vtoHi}); bus.write16(0xCC00200E, ${vtoLo});`);
  viProg(0x1095, 0x17, 0x39);
  check("VI PAL 50 Hz", run(`Math.round(CPU_CLOCK_HZ / bus.insnsPerField)`) === 50 && run(`bus.tvMode`) === 1);
  const maxLine = () => run(`(() => { let m = 0; for (let i = 0; i < 2000; i++) { cpu.totalInsns = bus.nextFieldAt - bus.insnsPerField + i * bus.insnsPerField / 2000; m = Math.max(m, bus.read16(0xCC00202C)); } return m; })()`);
  check("VI PAL cuenta 625 líneas", maxLine() === 625, "max=" + maxLine());
  viProg(0x0E06, 0x13, 0x28);
  check("VI PAL60 → 60 Hz", run(`Math.round(CPU_CLOCK_HZ / bus.insnsPerField)`) === 60 && run(`bus.tvMode`) === 0);
  check("VI NTSC cuenta 525 líneas", maxLine() === 525, "max=" + maxLine());
  check("SRAM EuRGB60", run(`bus.ipl.setEuRgb60(true), bus.ipl.sram[0x11] & 0x40`) === 0x40);
  // DSP_CSR: las máscaras se pueden poner y quitar (escribir 0 en AIDINTMSK la borra)
  run(`bus.write16(0xCC00500A, 0x0010)`);
  const m1 = run(`bus.regs.dsp[0x0A >> 1] & 0x10`);
  run(`bus.write16(0xCC00500A, 0x0000)`);
  check("DSP_CSR máscara escribible", m1 === 0x10 && run(`bus.regs.dsp[0x0A >> 1] & 0x10`) === 0);

  // Lector de la ISO: lee tramos de 1 MB y adelanta el siguiente cuando las lecturas van seguidas
  const disc = await run(`(async () => {
    const SZ = 8 << 20, img = new Uint8Array(SZ); for (let i = 0; i < SZ; i++) img[i] = (i * 7 + (i >> 11)) & 0xFF;
    let calls = 0;
    const file = { size: SZ, slice: (a, b) => ({ arrayBuffer: async () => { calls++; return img.slice(a, Math.min(b, SZ)).buffer; } }) };
    const r = new DiscStreamReader(file, 24);
    let ok = true;
    for (let off = 0x1000; off < 0x1000 + (4 << 20); off += 0x20000) {
      const got = r.peek(off, 0x20000) || await r.readBytes(off, 0x20000);
      for (let k = 0; k < got.length; k += 997) if (got[k] !== img[off + k]) ok = false;
      await new Promise(q => setTimeout(q, 0));
    }
    return { ok, calls, peekMiss: r.peek(7 << 20, 64) === null };
  })()`);
  check("ISO: datos correctos", disc.ok);
  check("ISO: tramos de varios bloques (pocas lecturas del archivo)", disc.calls <= 8, "lecturas=" + disc.calls);
  check("ISO: peek sin datos devuelve null", disc.peekMiss);

  console.log(`${passed} pruebas OK, ${failed} fallidas`);
  process.exit(failed ? 1 : 0);
})();
function hex(v) { return "0x" + (v >>> 0).toString(16); }

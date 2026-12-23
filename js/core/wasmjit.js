/* WasmCube — recompilador de bloques PowerPC a WebAssembly (experimental, se activa con ?jit=wasm).
 *
 * Por qué existe: el JIT a JavaScript (jit.js) pasa ~20 % del tiempo despachando bloques (una llamada de JS cada
 * 7-9 instrucciones) y cada registro del Gekko es una lectura o escritura en un Uint32Array. Aquí:
 *   - Los registros que usa un bloque se cargan en variables locales de Wasm al entrar y se guardan al salir, así que
 *     dentro del bloque (y en las vueltas de un bucle sobre sí mismo) viven en registros de la máquina.
 *   - Los bloques se enlazan entre sí sin volver a JS: al salir, si el PC de destino tiene un bloque Wasm en la tabla
 *     (WJ_TAGS lleva su PC), se le llama con una llamada de cola (return_call_indirect). La pila no crece.
 *   - MEM1, la caché bloqueada, los registros, las páginas con código y sus generaciones están en la misma
 *     WebAssembly.Memory del bus (ver WJ_* en constants.js): las cargas y escrituras rápidas no salen de Wasm.
 *
 * Semántica: la misma que jit.js instrucción a instrucción (tests/jit.test.js con JIT=wasm lo compara con el
 * intérprete). Un bloque con alguna instrucción no traducida aquí no se compila a Wasm: se queda en el JIT a JS.
 * Los caminos lentos (MMIO, direcciones fuera de MEM1, psq_l/psq_st con tipos raros) llaman al bus de JS.
 *
 * Cómo se entra: cada bloque instalado tiene una función de JS (la misma interfaz que jit.js: fn(cpu) → instrucciones
 * ejecutadas) que copia CR, XER, LR, CTR y MSR a la memoria, llama al bloque con el límite de instrucciones que le
 * deja el despachador (cpu.jitLim) y lee de vuelta lo que cambió. Los bloques se compilan por lotes y de forma
 * asíncrona (Chrome no deja compilar módulos grandes de forma síncrona en el hilo principal); mientras, corre el
 * bloque de JS. */
"use strict";

const WJ_BATCH = 48;                     // bloques por módulo (compilar de uno en uno cuesta mucho más)

/* Índices de las variables locales de cada bloque. Parámetros: 0 = instrucciones ya ejecutadas en la cadena,
 * 1 = límite (si se llega, no se enlaza: el despachador tiene que mirar eventos e interrupciones). */
const WL = {
  CNT: 0, LIM: 1, R0: 2, CR: 34, XER: 35, LR: 36, CTR: 37, EA: 38, P: 39, V: 40, S: 41, T: 42, NPC: 43, HP: 44, V2: 45,
  I64: 46, F0: 47, Q0: 79, X: 111, Y: 112, Z: 113, SC: 114
};
const WJ_I32_LOCALS = 44, WJ_F64_LOCALS = 68;      // 2..45 i32, 46 i64, 47..114 f64

function wjU(out, v) { v >>>= 0; do { let b = v & 0x7F; v >>>= 7; if (v) b |= 0x80; out.push(b); } while (v); }
function wjS(out, v) {
  v |= 0;
  for (;;) { const b = v & 0x7F; v >>= 7; if ((v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40))) { out.push(b); return; } out.push(b | 0x80); }
}
function wjStr(out, s) { wjU(out, s.length); for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i)); }
function wjSec(out, id, body) { out.push(id); wjU(out, body.length); for (const b of body) out.push(b); }
const WJ_F64B = new Float64Array(1), WJ_F64U8 = new Uint8Array(WJ_F64B.buffer);

/* Importaciones (índices de función) */
const WJ_IMPORTS = 14;                  // funciones importadas por cada módulo de bloques (WI)
const WI = { R8: 0, R16: 1, R32: 2, W8: 3, W16: 4, W32: 5, RF32: 6, RF64: 7, WF64: 8, CW: 9, VEC: 10, PSL: 11, PSS: 12, EX: 13 };

/* ¿Soporta el motor llamadas de cola? (Chrome 112+, Node 20+). Sin ellas no hay enlaces directos entre bloques del
 * mismo módulo (todo va por el despachador). */
const WJ_TAILCALL = (() => {
  try {
    return typeof WebAssembly === "object" && WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0,
      1, 5, 1, 0x60, 0, 1, 0x7F, 3, 2, 1, 0, 10, 6, 1, 4, 0, 0x12, 0, 0x0B]));
  } catch (e) { return false; }
})();

/* ¿Se puede traducir el bloque? No: palabras a cero (las vigila el intérprete), bucles de espera (el despachador los
 * salta) y bucles de caché (el intérprete se los salta enteros). */
function wjCanTranslate(cpu, insns) {
  for (const d of insns) {
    if (d.raw === 0) return false;
    if (d.kind !== OP.BC || d.aa) continue;
    const t = (d.pc + d.branchImm) >>> 0;
    if (!cpu.isCodeAddr(t) || !(d.branchImm < 0 && d.branchImm >= -64)) continue;
    if (d._idle === undefined) d._idle = cpu.idleLoopLoads(d, t);
    if (d._idle) return false;
    if ((d.rd & 0x16) === 0x10 && cpu.analyzeCacheLoop(d, t)) return false;
  }
  return true;
}

/* ¿El bloque vuelve a su propio inicio (b/bc sin enlace)? Ahí Wasm gana con claridad: los registros se quedan en
 * locales durante todas las vueltas. En código de llamadas cortas el JIT a JS de V8 actual es igual o más rápido. */
// ¿Tiene el bloque algún bucle (salto hacia atrás a su inicio o a una instrucción suya)? Es lo que el modo mixto
// pasa a Wasm: ahí los registros en locales ganan; en código con muchas llamadas cortas gana el JIT a JS.
function wjHasSelfLoop(insns) {
  const start = insns[0].pc >>> 0, end = insns[insns.length - 1].pc >>> 0;
  for (const d of insns) {
    if ((d.kind !== OP.B && d.kind !== OP.BC) || d.lk) continue;
    const t = d.aa ? (d.branchImm >>> 0) : ((d.pc + d.branchImm) >>> 0);
    if (t >= start && t <= (d.pc >>> 0) && t <= end) return true;
  }
  return false;
}

/* Despachador en Wasm: run(ranura, cnt, lim) llama al bloque de esa ranura de la tabla y sigue con el que este le
 * devuelva hasta que devuelva -1. Es el único módulo que importa la tabla de enlaces: V8 guarda en cada instancia que
 * la importa una copia de 65 536 entradas (~1,5 MB), y con un módulo por lote eso se comía la memoria. */
function wjDispatcherBytes() {
  const o = [0, 97, 115, 109, 1, 0, 0, 0];
  wjSec(o, 1, [2, 0x60, 2, 0x7F, 0x7F, 1, 0x7F, 0x60, 3, 0x7F, 0x7F, 0x7F, 1, 0x7F]);
  const imp = [2]; wjStr(imp, "e"); wjStr(imp, "t"); imp.push(0x01, 0x70, 0x00); wjU(imp, WJ_SLOTS);
  wjStr(imp, "e"); wjStr(imp, "m"); imp.push(0x02, 0x01); wjU(imp, WJ_MEM_PAGES); wjU(imp, WJ_MEM_MAX);
  wjSec(o, 2, imp);
  wjSec(o, 3, [1, 1]);
  const ex = [1]; wjStr(ex, "run"); ex.push(0, 0); wjSec(o, 7, ex);
  // (param slot cnt lim): loop { slot = call_indirect(cnt, lim, slot); cnt = mem[WJ_CNT]; br_if slot >= 0 } → cnt
  const body = [0, 0x03, 0x40, 0x20, 1, 0x20, 2, 0x20, 0, 0x11, 0, 0, 0x21, 0, 0x41, 0, 0x28, 2];
  wjU(body, WJ_WORDS + 28);
  body.push(0x21, 1, 0x20, 0, 0x41, 0, 0x4E, 0x0D, 0, 0x0B, 0x20, 1, 0x0B);
  const code = [1]; wjU(code, body.length); code.push(...body); wjSec(o, 10, code);
  return new Uint8Array(o);
}

/* Traduce un bloque a los bytes de una función Wasm (cuerpo con sus locales), o null si no conviene (bucles de espera
 * o de caché, palabras a cero). Las instrucciones raras que no se traducen las ejecuta el intérprete sin salir del bloque.
 * Va en dos pasadas: la primera solo averigua qué registros usa y escribe el bloque, porque cada llamada al intérprete
 * tiene que guardarlos antes y volver a leerlos después. */
function wjTranslate(cpu, insns, pre, links) {
  const n = insns.length, bus = cpu.bus, SZ = MEM1_SIZE, LCB = MEM1_SIZE + ARAM_SIZE;
  for (const d of insns) { d._jin = false; if (d.raw === 0) return null; }
  const start = insns[0].pc >>> 0;
  const pg0 = ((start & 0x1FFFFFFF) >>> PAGE_SHIFT) % PAGE_COUNT, pg1 = ((insns[n - 1].pc & 0x1FFFFFFF) >>> PAGE_SHIFT) % PAGE_COUNT;
  const g0 = bus.pageGen[pg0], g1 = bus.pageGen[pg1];
  const addr = l => l >= WL.Q0 ? WJ_PS1 + (l - WL.Q0) * 8 : l >= WL.F0 ? WJ_FPR + (l - WL.F0) * 8
    : l >= WL.CR ? WJ_WORDS + (l - WL.CR) * 4 : WJ_GPR + (l - WL.R0) * 4;
  const isF = l => l >= WL.F0;
  const c = [];
  const used = new Set(), dirty = new Set();
  const preUsed = pre ? [...pre.used].sort((a, b) => a - b) : [], preDirty = preUsed.filter(l => pre.dirty.has(l));
  let dep = 0;                                       // construcciones abiertas dentro del loop (para br)
  const op = (...b) => { for (const x of b) c.push(x); };
  const I = v => { c.push(0x41); wjS(c, v); };
  const L64 = v => { c.push(0x42); wjS(c, v); };     // i64.const (valores de 32 bits con signo)
  const F = v => { c.push(0x44); WJ_F64B[0] = v; for (let i = 0; i < 8; i++) c.push(WJ_F64U8[i]); };
  const get = i => { c.push(0x20); wjU(c, i); };
  const set = i => { c.push(0x21); wjU(c, i); };
  const tee = i => { c.push(0x22); wjU(c, i); };
  const mem = (o, off) => { c.push(o, 0); wjU(c, off); };   // alineación 1: el Gekko admite accesos sin alinear
  const call = f => { c.push(0x10); wjU(c, f); };
  // Registros del Gekko en locales (se cargan al entrar si se usan, se guardan al salir si se escriben)
  // Un registro que se escribe antes de leerse y antes de cualquier salida (o llamada al intérprete) no hace falta
  // cargarlo en el prólogo: ninguna salida guardaría su valor sin haberlo escrito antes (writeFirst).
  const seen = new Set(), writeFirst = new Set();
  let exitSeen = false;
  const acc = (l, w) => {
    used.add(l);
    if (!seen.has(l)) { seen.add(l); if (w && !exitSeen) writeFirst.add(l); }
    if (w) dirty.add(l);
  };
  const rg = r => { acc(WL.R0 + r, false); get(WL.R0 + r); };
  const wg = r => { acc(WL.R0 + r, true); set(WL.R0 + r); };
  const sp = l => { acc(l, false); get(l); };                  // CR, XER, LR, CTR
  const wsp = l => { acc(l, true); set(l); };
  const rf = r => { acc(WL.F0 + r, false); get(WL.F0 + r); };
  const wf = r => { acc(WL.F0 + r, true); set(WL.F0 + r); };
  const rq = r => { acc(WL.Q0 + r, false); get(WL.Q0 + r); };
  const wq = r => { acc(WL.Q0 + r, true); set(WL.Q0 + r); };
  const IF = (t = 0x40) => { op(0x04, t); dep++; };
  const ELSE = () => op(0x05);
  const END = () => { op(0x0B); dep--; };
  const bswap = () => { tee(WL.V); I(8); op(0x77); I(0x00FF00FF); op(0x71); get(WL.V); I(8); op(0x78); I(0xFF00FF00 | 0); op(0x71, 0x72); };
  const bswap64 = () => {                            // i64 en la pila → i64 con los bytes al revés
    tee(WL.I64); op(0xA7); bswap(); op(0xAD); L64(32); op(0x86);
    get(WL.I64); L64(32); op(0x88, 0xA7); bswap(); op(0xAD, 0x84);
  };
  const fround = () => op(0xB6, 0xBB);               // f64 → f32 → f64 (Math.fround)
  // Salida del bloque: suma las instrucciones de esta pasada, guarda el PC de destino y va al epílogo
  // HP lleva a qué destino fijo enlazar directamente (índice en `direct`) o -1 (destino dinámico: por la tabla)
  const direct = [], directIdx = new Map();
  const exitTo = (k, emitPc, id = -1) => {
    exitSeen = true; get(WL.CNT); I(k); op(0x6A); set(WL.CNT); emitPc(); set(WL.NPC); I(id); set(WL.HP); op(0x0C); wjU(c, 1 + dep);
  };
  const exitConst = (k, pc) => {
    const t = pc >>> 0;
    let id = -1;
    if (links && links.has(t)) {                     // el destino va en el mismo módulo: llamada de cola directa
      id = directIdx.get(t);
      if (id === undefined) { id = direct.length; direct.push([t, links.get(t)]); directIdx.set(t, id); }
    }
    exitTo(k, () => I(pc | 0), id);
  };
  // ¿p (local P) dentro de MEM1 con `extra` bytes más? (sin signo)
  const inMem = extra => { get(WL.EA); I(0x80000000 | 0); op(0x6B); tee(WL.P); I(SZ - extra); op(0x49); };
  const codeCheck = (plus) => {                      // escritura en una página con código → bus.codeWrite
    get(WL.P); if (plus) { I(plus); op(0x6A); } I(PAGE_SHIFT); op(0x76); mem(0x2D, WJ_CODEPAGE); IF();
    get(WL.P); if (plus) { I(plus); op(0x6A); } call(WI.CW); END();
  };
  const ld32 = () => { inMem(3); IF(0x7F); get(WL.P); mem(0x28, 0); bswap(); ELSE(); get(WL.EA); call(WI.R32); END(); };
  const st32 = (val, vec) => {
    inMem(3); IF(); get(WL.P); val(); bswap(); mem(0x36, 0);
    if (vec) { get(WL.P); I(0x500); op(0x46); IF(); call(WI.VEC); END(); }
    codeCheck(0); ELSE(); get(WL.EA); val(); call(WI.W32); END();
  };
  const ldF32 = () => { inMem(3); IF(0x7C); get(WL.P); mem(0x28, 0); bswap(); op(0xBE, 0xBB); ELSE(); get(WL.EA); call(WI.RF32); END(); };
  // ea = base + desplazamiento (ra = 0 → 0 en las formas sin actualización)
  const eaD = (d, upd) => { if (d.ra === 0 && !upd) I(d.simm); else { rg(d.ra); if (d.simm) { I(d.simm); op(0x6A); } } set(WL.EA); };
  const eaX = (d, upd) => { if (d.ra === 0 && !upd) rg(d.rb); else { rg(d.ra); rg(d.rb); op(0x6A); } set(WL.EA); };
  const eaImm = (d, imm, upd) => { if (d.ra === 0 && !upd) I(imm); else { rg(d.ra); if (imm) { I(imm); op(0x6A); } } set(WL.EA); };
  const updRa = d => { get(WL.EA); wg(d.ra); };
  const cr0 = () => {                                // CR0 según el valor con signo en V2 (y SO de XER)
    sp(WL.CR); I(0x0FFFFFFF); op(0x71);
    I(8); I(4); I(2); get(WL.V2); I(0); op(0x4A, 0x1B); get(WL.V2); I(0); op(0x48, 0x1B);
    sp(WL.XER); I(31); op(0x76, 0x72); I(28); op(0x74, 0x72); wsp(WL.CR);
  };
  const res = (r, rc) => { if (rc) { tee(WL.V2); wg(r); cr0(); } else wg(r); };
  const setCA = () => {                              // bit de acarreo (i32 0/1 en la pila) → XER[CA]
    I(29); op(0x74); sp(WL.XER); I(~0x20000000); op(0x71, 0x72); wsp(WL.XER);
  };
  // Suma con acarreo en 64 bits: deja el resultado de 32 bits en la pila y actualiza CA
  const add64 = (parts) => {
    parts[0](); op(0xAD); for (let i = 1; i < parts.length; i++) { parts[i](); op(0xAD, 0x7C); }
    tee(WL.I64); L64(32); op(0x88, 0xA7); setCA(); get(WL.I64); op(0xA7);
  };
  const caBit = () => { sp(WL.XER); I(29); op(0x76); I(1); op(0x71); };
  const notReg = r => () => { rg(r); I(-1); op(0x73); };
  const cmpCr = (field, emitC) => {                  // CR[field] = valor de 4 bits que deja emitC
    const sh = (7 - (field >>> 2)) * 4;
    sp(WL.CR); I(~(0xF << sh)); op(0x71); emitC(); if (sh) { I(sh); op(0x74); } op(0x72); wsp(WL.CR);
  };
  const icmp = (d, A, B, signed) => cmpCr(d.rd, () => {
    I(8); I(4); I(2); A(); B(); op(signed ? 0x4A : 0x4B, 0x1B); A(); B(); op(signed ? 0x48 : 0x49, 0x1B);
    sp(WL.XER); I(31); op(0x76, 0x72);
  });
  const fcmp = (field, A, B) => cmpCr(field, () => {
    I(1); I(8); I(4); I(2); A(); B(); op(0x64, 0x1B); A(); B(); op(0x63, 0x1B);
    A(); A(); op(0x62); B(); B(); op(0x62, 0x72, 0x1B);
  });
  const crBit = bi => { sp(WL.CR); I(31 - bi); op(0x76); I(1); op(0x71); };
  // Condición de bc/bclr/bcctr en la pila (decrementa CTR si toca), o null si siempre se cumple
  const bcond = (bo, bi) => {
    let n = 0;
    if ((bo & 4) === 0) { sp(WL.CTR); I(1); op(0x6B); tee(WL.CTR); dirty.add(WL.CTR); if (!(bo & 2)) { I(0); op(0x47); } else op(0x45); n++; }
    if ((bo & 16) === 0) { crBit(bi); if (!((bo >>> 3) & 1)) op(0x45); if (n) op(0x71); n++; }
    return n > 0;
  };
  const isCode = () => {                             // ¿T es una dirección de código válida? (cpu.isCodeAddr)
    get(WL.T); I(28); op(0x76); tee(WL.S); op(0x45); get(WL.S); I(8); op(0x46, 0x72); get(WL.S); I(12); op(0x46, 0x72);
    get(WL.T); I(0x1FFFFFFF); op(0x71); I(0x100); op(0x6B); I(SZ - 0x100); op(0x49, 0x71);
  };
  const selfLoop = k => {                            // vuelta al inicio: sigue en el loop si queda margen y el código no cambió
    exitSeen = true;
    get(WL.CNT); I(k + 1); op(0x6A); tee(WL.CNT); get(WL.LIM); op(0x48);
    I(0); mem(0x28, WJ_PAGEGEN + pg0 * 4); I(g0 | 0); op(0x46, 0x71);
    I(0); mem(0x28, WJ_PAGEGEN + pg1 * 4); I(g1 | 0); op(0x46, 0x71);
    op(0x0D); wjU(c, dep);                           // br_if al loop
    I(start | 0); set(WL.NPC); I(-1); set(WL.HP); op(0x0C); wjU(c, 1 + dep);
  };
  const isCodeConst = t => cpu.isCodeAddr(t);
  const idxOf = new Map(insns.map((d, i) => [d.pc >>> 0, i]));
  // Instrucción no traducida: el intérprete la ejecuta sobre la memoria (cpu.gpr… y WJ_WORDS), así que antes se guardan
  // los registros escritos y después se vuelven a leer todos los usados. Si era un salto o paró la CPU, se sale sin
  // enlazar (puede haber cambiado el MSR: sc, rfi, mtmsr).
  const fb = k => {
    exitSeen = true;
    const d = insns[k];
    for (const l of preDirty) { I(0); get(l); mem(isF(l) ? 0x39 : 0x36, addr(l)); }
    I(d.pc | 0); I(d.raw | 0); call(WI.EX); set(WL.S);
    for (const l of preUsed) { I(0); mem(isF(l) ? 0x2B : 0x28, addr(l)); set(l); }
    const out = () => { I(0); set(WL.LIM); get(WL.CNT); I(k + 1); op(0x6A); set(WL.CNT); I(0); mem(0x28, WJ_WORDS + 16); set(WL.NPC); I(-1); set(WL.HP); op(0x0C); wjU(c, 1 + dep); };
    if (d.isTerm) out(); else { get(WL.S); IF(); out(); END(); }
  };
  const brT = d => d.aa ? (d.branchImm >>> 0) : ((d.pc + d.branchImm) >>> 0);

  // Bucles internos: un b/bc sin enlace de la instrucción k a una j anterior (0 < j ≤ k) del propio bloque. Cada uno es
  // un `loop` de Wasm de j a k; tienen que estar anidados (los que se cruzan con otro ya aceptado salen del bloque).
  const loops = [];
  for (let k = 0; k < n; k++) {
    const d = insns[k];
    if ((d.kind !== OP.B && d.kind !== OP.BC) || d.lk) continue;
    const t = brT(d), j = idxOf.get(t);
    if (j === undefined || j === 0 || j > k || !isCodeConst(t)) continue;
    const L = loops.find(x => x.j === j);
    if (L) { if (k > L.k) L.k = k; continue; }
    loops.push({ j, k, level: 0 });
  }
  for (let i = 0; i < loops.length; i++) {          // fuera los que se cruzan (ni dentro ni fuera de uno anterior)
    const a = loops[i];
    if (loops.some((b, x) => x < i && !b.bad && a.j < b.j && a.k >= b.j && a.k < b.k)) a.bad = true;
    else if (loops.some((b, x) => x < i && !b.bad && b.j < a.j && b.k >= a.j && b.k < a.k)) a.bad = true;
  }
  const loopAt = new Map(loops.filter(L => !L.bad).map(L => [L.j, L]));
  const innerLoop = (k, L, t) => {                   // vuelta a la instrucción L.j del bloque
    exitSeen = true;
    // cnt lleva las instrucciones como si cada pasada empezara en 0: al volver a j se descuentan las j que la
    // siguiente salida contará de más (y se suman si al final no se vuelve)
    get(WL.CNT); I(k + 1 - L.j); op(0x6A); tee(WL.CNT); I(L.j); op(0x6A); get(WL.LIM); op(0x48);
    I(0); mem(0x28, WJ_PAGEGEN + pg0 * 4); I(g0 | 0); op(0x46, 0x71);
    I(0); mem(0x28, WJ_PAGEGEN + pg1 * 4); I(g1 | 0); op(0x46, 0x71);
    op(0x0D); wjU(c, dep - L.level);
    get(WL.CNT); I(L.j); op(0x6A); set(WL.CNT); I(t | 0); set(WL.NPC); I(-1); set(WL.HP); op(0x0C); wjU(c, 1 + dep);
  };
  const open = k => {
    const ls = loops.filter(L => !L.bad && L.j === k).sort((a, b) => b.k - a.k);
    for (const L of ls) { op(0x03, 0x40); dep++; L.level = dep; }
  };
  const close = k => {
    const ls = loops.filter(L => !L.bad && L.k === k).sort((a, b) => b.j - a.j);
    for (const L of ls) { op(0x0B); dep--; }
  };

  for (let k = 0; k < n; k++) {
    const d = insns[k], rd = d.rd, ra = d.ra, rb = d.rb, K = d.kind;
    open(k);
    switch (K) {
      case OP.NOP: break;
      case OP.ADDI: case OP.ADDIS: {
        const imm = K === OP.ADDI ? d.simm : (d.simm << 16);
        if (ra === 0) I(imm); else { rg(ra); I(imm); op(0x6A); }
        wg(rd); break;
      }
      case OP.ADD: rg(ra); rg(rb); op(0x6A); res(rd, d.rc); break;
      case OP.SUBF: rg(rb); rg(ra); op(0x6B); res(rd, d.rc); break;
      case OP.NEG: I(0); rg(ra); op(0x6B); res(rd, d.rc); break;
      case OP.MULLI: rg(ra); I(d.simm); op(0x6C); wg(rd); break;
      case OP.MULLW: rg(ra); rg(rb); op(0x6C); res(rd, d.rc); break;
      case OP.ADDIC: case OP.ADDIC_RC: add64([() => rg(ra), () => I(d.simm)]); res(rd, K === OP.ADDIC_RC); break;
      case OP.ADDC: add64([() => rg(ra), () => rg(rb)]); res(rd, d.rc); break;
      case OP.ADDE: add64([() => rg(ra), () => rg(rb), caBit]); res(rd, d.rc); break;
      case OP.ADDZE: add64([() => rg(ra), caBit]); res(rd, d.rc); break;
      case OP.SUBFC: add64([notReg(ra), () => rg(rb), () => I(1)]); res(rd, d.rc); break;
      case OP.SUBFE: add64([notReg(ra), () => rg(rb), caBit]); res(rd, d.rc); break;
      case OP.SUBFZE: add64([notReg(ra), caBit]); res(rd, d.rc); break;
      case OP.SUBFIC: add64([notReg(ra), () => I(d.simm), () => I(1)]); wg(rd); break;
      case OP.DIVW:
        // b = 0 → 0; INT_MIN / -1 → INT_MIN (como JS con |0); si no, división con signo (Wasm atraparía esos dos casos)
        rg(rb); op(0x45); IF(0x7F); I(0); ELSE();
        rg(ra); I(0x80000000 | 0); op(0x46); rg(rb); I(-1); op(0x46, 0x71); IF(0x7F); I(0x80000000 | 0); ELSE(); rg(ra); rg(rb); op(0x6D); END();
        END(); res(rd, d.rc); break;
      case OP.DIVWU: rg(rb); op(0x45); IF(0x7F); I(0); ELSE(); rg(ra); rg(rb); op(0x6E); END(); res(rd, d.rc); break;
      case OP.MULHW: rg(ra); op(0xAC); rg(rb); op(0xAC, 0x7E); L64(32); op(0x87, 0xA7); res(rd, d.rc); break;
      case OP.MULHWU: rg(ra); op(0xAD); rg(rb); op(0xAD, 0x7E); L64(32); op(0x88, 0xA7); res(rd, d.rc); break;
      case OP.ORI: rg(rd); I(d.uimm); op(0x72); wg(ra); break;
      case OP.ORIS: rg(rd); I(d.uimm << 16); op(0x72); wg(ra); break;
      case OP.XORI: rg(rd); I(d.uimm); op(0x73); wg(ra); break;
      case OP.XORIS: rg(rd); I(d.uimm << 16); op(0x73); wg(ra); break;
      case OP.ANDI: rg(rd); I(d.uimm); op(0x71); res(ra, 1); break;
      case OP.ANDIS: rg(rd); I(d.uimm << 16); op(0x71); res(ra, 1); break;
      case OP.OR: rg(rd); rg(rb); op(0x72); res(ra, d.rc); break;
      case OP.ORC: rg(rd); rg(rb); I(-1); op(0x73, 0x72); res(ra, d.rc); break;
      case OP.XOR: rg(rd); rg(rb); op(0x73); res(ra, d.rc); break;
      case OP.AND: rg(rd); rg(rb); op(0x71); res(ra, d.rc); break;
      case OP.ANDC: rg(rd); rg(rb); I(-1); op(0x73, 0x71); res(ra, d.rc); break;
      case OP.NAND: rg(rd); rg(rb); op(0x71); I(-1); op(0x73); res(ra, d.rc); break;
      case OP.NOR: rg(rd); rg(rb); op(0x72); I(-1); op(0x73); res(ra, d.rc); break;
      case OP.EQV: rg(rd); rg(rb); op(0x73); I(-1); op(0x73); res(ra, d.rc); break;
      case OP.EXTSB: rg(rd); op(0xC0); res(ra, d.rc); break;
      case OP.EXTSH: rg(rd); op(0xC1); res(ra, d.rc); break;
      case OP.CNTLZW: rg(rd); op(0x67); res(ra, d.rc); break;
      case OP.SLW: case OP.SRW:                      // desplazamientos de 32 o más dan 0 (Wasm usaría el módulo 32)
        rg(rd); rg(rb); op(K === OP.SLW ? 0x74 : 0x76); I(0); rg(rb); I(0x20); op(0x71, 0x45, 0x1B); res(ra, d.rc); break;
      case OP.SRAWI: {
        const sh = rb, m = sh > 0 ? ((1 << sh) - 1) | 0 : 0;
        rg(rd); set(WL.V); get(WL.V); I(sh); op(0x75); res(ra, 0);          // rd puede ser ra: el valor se guarda antes
        get(WL.V); I(0); op(0x48); get(WL.V); I(m); op(0x71); I(0); op(0x47, 0x71); setCA();
        if (d.rc) { rg(ra); set(WL.V2); cr0(); }
        break;
      }
      case OP.SRAW:
        // s ≥ 32: todo signo (sv >> 31) y se pierde cualquier bit distinto de cero
        rg(rb); I(0x3F); op(0x71); set(WL.S);
        rg(rd); set(WL.V);
        get(WL.V); get(WL.S); I(31); get(WL.S); I(31); op(0x49, 0x1B); op(0x75); set(WL.T);
        get(WL.V); I(0); op(0x48);
        get(WL.V); I(-1); I(1); get(WL.S); op(0x74); I(1); op(0x6B); get(WL.S); I(31); op(0x4B, 0x1B); op(0x71); I(0); op(0x47, 0x71);
        setCA(); get(WL.T); res(ra, d.rc); break;
      case OP.RLWINM: rg(rd); if (rb) { I(rb); op(0x77); } I(d.mask | 0); op(0x71); res(ra, d.rc); break;
      case OP.RLWIMI:
        rg(rd); if (rb) { I(rb); op(0x77); } I(d.mask | 0); op(0x71); rg(ra); I(~d.mask); op(0x71, 0x72); res(ra, d.rc); break;
      case OP.CR_OP: {
        const x = d.xo, bit = (1 << (31 - rd)) | 0;
        const A = () => crBit(ra), B = () => crBit(rb);
        const e = {
          257: () => { A(); B(); op(0x71); }, 449: () => { A(); B(); op(0x72); }, 193: () => { A(); B(); op(0x73); },
          289: () => { A(); B(); op(0x46); }, 33: () => { A(); B(); op(0x72, 0x45); }, 225: () => { A(); B(); op(0x71, 0x45); },
          129: () => { A(); B(); op(0x45, 0x71); }, 417: () => { A(); B(); op(0x45, 0x72); }
        }[x];
        sp(WL.CR); I(~bit); op(0x71);
        if (e) { e(); I(31 - rd); op(0x74, 0x72); }
        wsp(WL.CR); break;
      }
      case OP.MCRF: cmpCr(rd, () => { sp(WL.CR); I((7 - (ra >>> 2)) * 4); op(0x76); I(0xF); op(0x71); }); break;
      case OP.MFMSR: I(0); mem(0x28, WJ_WORDS + 20); wg(rd); break;
      case OP.MFCR: sp(WL.CR); wg(rd); break;
      case OP.MFSPR: {
        const spr = ra | (rb << 5);
        if (spr === 8) sp(WL.LR); else if (spr === 9) sp(WL.CTR); else if (spr === 1) sp(WL.XER);
        else if (spr >= 912 && spr <= 919) { I(0); mem(0x28, WJ_GQR + (spr - 912) * 4); }
        else { fb(k); break; }
        wg(rd); break;
      }
      case OP.MTSPR: {
        const spr = ra | (rb << 5);
        if (spr === 8) { rg(rd); wsp(WL.LR); } else if (spr === 9) { rg(rd); wsp(WL.CTR); } else if (spr === 1) { rg(rd); wsp(WL.XER); }
        else if (spr >= 912 && spr <= 919) { I(0); rg(rd); mem(0x36, WJ_GQR + (spr - 912) * 4); }
        else fb(k);
        break;
      }
      case OP.CMPWI: icmp(d, () => rg(ra), () => I(d.simm), true); break;
      case OP.CMPW: icmp(d, () => rg(ra), () => rg(rb), true); break;
      case OP.CMPLWI: icmp(d, () => rg(ra), () => I(d.uimm), false); break;
      case OP.CMPLW: icmp(d, () => rg(ra), () => rg(rb), false); break;

      /* ---- memoria entera ---- */
      case OP.LWZ: case OP.LWZU: eaD(d, K === OP.LWZU); ld32(); wg(rd); if (K === OP.LWZU) updRa(d); break;
      case OP.LWZX: eaX(d, false); ld32(); wg(rd); break;
      case OP.LBZ: case OP.LBZX: case OP.LBZU:
        if (K === OP.LBZX) eaX(d, false); else eaD(d, K === OP.LBZU);
        inMem(0); IF(0x7F); get(WL.P); mem(0x2D, 0); ELSE(); get(WL.EA); call(WI.R8); END(); wg(rd);
        if (K === OP.LBZU) updRa(d); break;
      case OP.LHZ: case OP.LHZX: case OP.LHZU: case OP.LHA: case OP.LHAX: case OP.LHAU: {
        const x = K === OP.LHZX || K === OP.LHAX, u = K === OP.LHZU || K === OP.LHAU, sx = K === OP.LHA || K === OP.LHAX || K === OP.LHAU;
        if (x) eaX(d, false); else eaD(d, u);
        inMem(1); IF(0x7F); get(WL.P); mem(0x2F, 0); tee(WL.V); I(8); op(0x74); get(WL.V); I(8); op(0x76, 0x72); I(0xFFFF); op(0x71);
        ELSE(); get(WL.EA); call(WI.R16); END();
        if (sx) op(0xC1);
        wg(rd); if (u) updRa(d); break;
      }
      case OP.STW: case OP.STWU: eaD(d, K === OP.STWU); st32(() => rg(rd), true); if (K === OP.STWU) updRa(d); break;
      case OP.STWX: eaX(d, false); st32(() => rg(rd), true); break;
      case OP.STB: case OP.STBX: case OP.STBU:
        if (K === OP.STBX) eaX(d, false); else eaD(d, K === OP.STBU);
        inMem(0); IF(); get(WL.P); rg(rd); mem(0x3A, 0); codeCheck(0); ELSE(); get(WL.EA); rg(rd); call(WI.W8); END();
        if (K === OP.STBU) updRa(d); break;
      case OP.STH: case OP.STHX: case OP.STHU:
        if (K === OP.STHX) eaX(d, false); else eaD(d, K === OP.STHU);
        inMem(1); IF(); get(WL.P); rg(rd); tee(WL.V); I(8); op(0x74); get(WL.V); I(8); op(0x76); I(0xFF); op(0x71, 0x72); mem(0x3B, 0);
        codeCheck(0); ELSE(); get(WL.EA); rg(rd); call(WI.W16); END();
        if (K === OP.STHU) updRa(d); break;
      case OP.LMW: case OP.STMW:
        eaD(d, false); get(WL.EA); set(WL.HP);         // la base se lee una vez (lmw puede sobrescribir ra)
        for (let r = rd; r < 32; r++) {
          get(WL.HP); if (r > rd) { I((r - rd) * 4); op(0x6A); } set(WL.EA);
          if (K === OP.LMW) { ld32(); wg(r); } else st32(() => rg(r), true);
        }
        break;

      /* ---- coma flotante: memoria ---- */
      case OP.LFS: case OP.LFSX: case OP.LFSU:
        if (K === OP.LFSX) eaX(d, false); else eaD(d, K === OP.LFSU);
        ldF32(); tee(WL.X); wf(rd); get(WL.X); wq(rd); if (K === OP.LFSU) updRa(d); break;
      case OP.LFD: case OP.LFDX: case OP.LFDU:
        if (K === OP.LFDX) eaX(d, false); else eaD(d, K === OP.LFDU);
        inMem(7); IF(0x7C); get(WL.P); mem(0x29, 0); bswap64(); op(0xBF); ELSE(); get(WL.EA); call(WI.RF64); END();
        wf(rd); if (K === OP.LFDU) updRa(d); break;
      case OP.STFS: case OP.STFSX: case OP.STFSU:
        if (K === OP.STFSX) eaX(d, false); else eaD(d, K === OP.STFSU);
        st32(() => { rf(rd); op(0xB6, 0xBC); }, true); if (K === OP.STFSU) updRa(d); break;
      case OP.STFD: case OP.STFDX: case OP.STFDU:
        if (K === OP.STFDX) eaX(d, false); else eaD(d, K === OP.STFDU);
        inMem(7); IF(); get(WL.P); rf(rd); op(0xBD); bswap64(); mem(0x37, 0); codeCheck(0); codeCheck(4);
        ELSE(); get(WL.EA); rf(rd); call(WI.WF64); END();
        if (K === OP.STFDU) updRa(d); break;
      case OP.PSQ_L: case OP.PSQ_LU: {
        const u = K === OP.PSQ_LU, w = (d.raw >>> 15) & 1, i = (d.raw >>> 12) & 7, off = (d.raw << 20) >> 20;
        eaImm(d, off, u);
        // HP = dirección en la memoria Wasm (MEM1 o la caché bloqueada), o -1 si va por el camino lento
        const hostAddr = () => {
          inMem(7); IF(0x7F); get(WL.P); ELSE();
          get(WL.EA); I(0xFFFFC000 | 0); op(0x71); I(0xE0000000 | 0); op(0x46); get(WL.EA); I(0x3FFF); op(0x71); I(0x3FF8); op(0x4D, 0x71);
          IF(0x7F); get(WL.EA); I(0x3FFF); op(0x71); I(LCB); op(0x6A); ELSE(); I(-1); END(); END(); set(WL.HP);
        };
        const qload = (o, size, signed, scale) => {  // entero cuantizado en HP+o → f64
          get(WL.HP);
          if (size === 1) mem(signed ? 0x2C : 0x2D, o);
          else { mem(0x2F, o); tee(WL.V); I(8); op(0x74); get(WL.V); I(8); op(0x76, 0x72); if (signed) op(0xC1); else { I(0xFFFF); op(0x71); } }
          op(0xB7); scale(); op(0xA2); fround();
        };
        const qboth = (size, signed, scale) => { qload(0, size, signed, scale); wf(rd); if (w) F(1); else qload(size, size, signed, scale); wq(rd); };
        const fboth = () => {
          get(WL.HP); mem(0x28, 0); bswap(); op(0xBE, 0xBB); wf(rd);
          if (w) F(1); else { get(WL.HP); mem(0x28, 4); bswap(); op(0xBE, 0xBB); } wq(rd);
        };
        // Camino lento: el intérprete escribe en cpu.fpr/ps1 (esta misma memoria) → se vuelven a leer
        const slow = () => { I(rd); get(WL.EA); I(w); I(i); call(WI.PSL); I(0); mem(0x2B, WJ_FPR + rd * 8); wf(rd); I(0); mem(0x2B, WJ_PS1 + rd * 8); wq(rd); };
        // Especializado para el GQR que tiene ahora (los juegos casi nunca lo cambian en el mismo sitio): tipo y escala
        // constantes, sin cargar el GQR ni elegir el tipo en cada pasada. Si el GQR cambió, el camino general.
        const gq = cpu.gqr[i] >>> 0, ty = (gq >>> 16) & 7, sc = GQR_DEQUANT[(gq >>> 24) & 0x3F];
        const spec = ty === 0 || ty >= 4;
        if (spec) {
          I(0); mem(0x28, WJ_GQR + i * 4); I(gq | 0); op(0x46); IF();
          hostAddr(); get(WL.HP); I(-1); op(0x47); IF();
          if (ty === 0) fboth(); else qboth(ty === 5 || ty === 7 ? 2 : 1, ty >= 6, () => F(sc));
          ELSE(); slow(); END();
          ELSE();
        }
        I(0); mem(0x28, WJ_GQR + i * 4); tee(WL.T); I(16); op(0x76); I(7); op(0x71); set(WL.S);
        hostAddr();
        const scl = () => get(WL.SC);
        get(WL.HP); I(-1); op(0x47); get(WL.S); op(0x45, 0x71); IF();
        fboth();
        ELSE(); get(WL.HP); I(-1); op(0x47); get(WL.S); I(4); op(0x4F, 0x71); IF();
        get(WL.T); I(24); op(0x76); I(0x3F); op(0x71); I(3); op(0x74); mem(0x2B, WJ_DEQ); set(WL.SC);
        get(WL.S); I(7); op(0x46); IF(); qboth(2, true, scl); ELSE();
        get(WL.S); I(5); op(0x46); IF(); qboth(2, false, scl); ELSE();
        get(WL.S); I(4); op(0x46); IF(); qboth(1, false, scl); ELSE(); qboth(1, true, scl); END(); END(); END();
        ELSE(); slow(); END(); END();
        if (spec) END();
        if (u) updRa(d);
        break;
      }
      case OP.PSQ_ST: case OP.PSQ_STU: {
        const u = K === OP.PSQ_STU, w = (d.raw >>> 15) & 1, i = (d.raw >>> 12) & 7, off = (d.raw << 20) >> 20;
        eaImm(d, off, u);
        const fstore = () => {                       // flotantes en MEM1 (P ya calculado)
          get(WL.P); rf(rd); op(0xB6, 0xBC); bswap(); mem(0x36, 0);
          if (!w) { get(WL.P); rq(rd); op(0xB6, 0xBC); bswap(); mem(0x36, 4); }
          codeCheck(0); codeCheck(4);
        };
        const quantOk = () => {                      // ¿MEM1 o caché bloqueada? (deja P calculado)
          inMem(7);
          get(WL.EA); I(0xFFFFC000 | 0); op(0x71); I(0xE0000000 | 0); op(0x46); get(WL.EA); I(0x3FFF); op(0x71); I(0x3FFC); op(0x4D, 0x71);
          op(0x72);
        };
        const setHP = () => { get(WL.P); get(WL.EA); I(0x3FFF); op(0x71); I(LCB); op(0x6A); get(WL.P); I(SZ - 7); op(0x49, 0x1B); set(WL.HP); };
        // v = trunc(x·escala); NaN → 0; saturar según el tipo (en f64, antes de pasar a entero) y escribir en big-endian
        const qst1 = (lane, o, t, scale) => {
          if (lane) rq(rd); else rf(rd); scale(); op(0xA2, 0x9D); tee(WL.Y); get(WL.Y); op(0x62); IF(0x7C); F(0); ELSE(); get(WL.Y); END();
          const [lo, hi] = t === 4 ? [0, 255] : t === 6 ? [-128, 127] : t === 5 ? [0, 65535] : [-32768, 32767];
          F(lo); op(0xA5); F(hi); op(0xA4); op(0xFC, 0x02); set(WL.V2);
          if (t === 4 || t === 6) { get(WL.HP); get(WL.V2); mem(0x3A, o); }
          else { get(WL.HP); get(WL.V2); I(8); op(0x76); I(0xFF); op(0x71); get(WL.V2); I(8); op(0x74, 0x72); mem(0x3B, 2 * o); }
        };
        // codeWrite (solo MEM1): en el primer byte de cada elemento, como jit.js
        const qcode = t => { get(WL.P); I(SZ - 7); op(0x49); IF(); codeCheck(0); if (!w) codeCheck(t === 4 || t === 6 ? 1 : 2); END(); };
        const slow = () => { I(0); rf(rd); mem(0x39, WJ_FPR + rd * 8); I(0); rq(rd); mem(0x39, WJ_PS1 + rd * 8); I(rd); get(WL.EA); I(w); I(i); call(WI.PSS); };
        const gq = cpu.gqr[i] >>> 0, ty = gq & 7, sc = GQR_QUANT[(gq >>> 8) & 0x3F];
        I(0); mem(0x28, WJ_GQR + i * 4); I(gq | 0); op(0x46); IF();     // especializado para el GQR actual
        if (ty < 4) { inMem(7); IF(); fstore(); ELSE(); slow(); END(); }
        else {
          quantOk(); IF(); setHP(); qst1(0, 0, ty, () => F(sc)); if (!w) qst1(1, 1, ty, () => F(sc)); qcode(ty); ELSE(); slow(); END();
        }
        ELSE();
        I(0); mem(0x28, WJ_GQR + i * 4); tee(WL.T); I(7); op(0x71); set(WL.S);
        get(WL.S); I(4); op(0x49); inMem(7); op(0x71); IF();
        fstore();
        ELSE();
        get(WL.S); I(4); op(0x4F); quantOk(); op(0x71); IF();
        get(WL.T); I(8); op(0x76); I(0x3F); op(0x71); I(3); op(0x74); mem(0x2B, WJ_QNT); set(WL.SC);
        setHP();
        const scl = () => get(WL.SC);
        for (const t of [4, 6, 5]) { get(WL.S); I(t); op(0x46); IF(); qst1(0, 0, t, scl); if (!w) qst1(1, 1, t, scl); qcode(t); ELSE(); }
        qst1(0, 0, 7, scl); if (!w) qst1(1, 1, 7, scl); qcode(7);
        END(); END(); END();
        ELSE(); slow(); END(); END();
        END();
        if (u) updRa(d);
        break;
      }

      /* ---- coma flotante: aritmética ---- */
      case OP.FPU_S: {
        const x5 = d.xo & 0x1F, A = () => rf(ra), B = () => rf(rb), C = () => rf(d.mb);
        const e = {
          21: () => { A(); B(); op(0xA0); }, 20: () => { A(); B(); op(0xA1); }, 25: () => { A(); C(); op(0xA2); },
          18: () => { A(); B(); op(0xA3); }, 24: () => { F(1); B(); op(0xA3); }, 22: () => { B(); op(0x9F); },
          29: () => { A(); C(); op(0xA2); B(); op(0xA0); }, 28: () => { A(); C(); op(0xA2); B(); op(0xA1); },
          31: () => { A(); C(); op(0xA2); B(); op(0xA0, 0x9A); }, 30: () => { A(); C(); op(0xA2); B(); op(0xA1, 0x9A); }
        }[x5];
        if (e) { e(); fround(); tee(WL.X); wf(rd); get(WL.X); wq(rd); }
        break;
      }
      case OP.FPU_D: {
        const xo = d.xo, x5 = xo & 0x1F, A = () => rf(ra), B = () => rf(rb), C = () => rf(d.mb);
        if (xo === 72) { B(); wf(rd); }
        else if (xo === 40) { B(); op(0x9A); wf(rd); }
        else if (xo === 264) { B(); op(0x99); wf(rd); }
        else if (xo === 136) { B(); op(0x99, 0x9A); wf(rd); }
        else if (xo === 12) { B(); fround(); tee(WL.X); wf(rd); get(WL.X); wq(rd); }
        else if (xo === 0 || xo === 32) fcmp(rd, A, B);
        else if (xo === 15 || xo === 14) {
          // fctiwz / fctiw: entero saturado (NaN → 0x80000000) en la palabra baja y 0x43300000 en la alta
          B(); op(xo === 15 ? 0x9D : 0x9E); tee(WL.X); get(WL.X); op(0x62); IF(0x7F); I(0x80000000 | 0); ELSE(); get(WL.X); op(0xFC, 0x02); END();
          op(0xAD); L64(0x43300000); L64(32); op(0x86, 0x84, 0xBF); wf(rd);
        }
        else if (xo === 583 || xo === 711) fb(k);
        else {
          const e = {
            21: () => { A(); B(); op(0xA0); }, 20: () => { A(); B(); op(0xA1); }, 25: () => { A(); C(); op(0xA2); },
            18: () => { A(); B(); op(0xA3); }, 22: () => { B(); op(0x9F); }, 26: () => { F(1); B(); op(0x9F, 0xA3); },
            29: () => { A(); C(); op(0xA2); B(); op(0xA0); }, 28: () => { A(); C(); op(0xA2); B(); op(0xA1); },
            31: () => { A(); C(); op(0xA2); B(); op(0xA0, 0x9A); }, 30: () => { A(); C(); op(0xA2); B(); op(0xA1, 0x9A); },
            23: () => { C(); B(); A(); F(0); op(0x66, 0x1B); }
          }[x5];
          if (e) { e(); wf(rd); }
        }
        break;
      }
      case OP.PS: {
        const r = d.raw, x6 = (r >>> 1) & 0x3F, x5 = (r >>> 1) & 0x1F, x10 = d.xo, C = d.mb;
        if (x6 === 6 || x6 === 7 || x6 === 38 || x6 === 39) { fb(k); break; }
        const a0 = () => rf(ra), a1 = () => rq(ra), b0 = () => rf(rb), b1 = () => rq(rb), c0 = () => rf(C), c1 = () => rq(C);
        const bin = (x, y, o) => () => { x(); y(); op(o); };
        const madd = (a, c_, b, sub, neg) => () => { a(); c_(); op(0xA2); b(); op(sub ? 0xA1 : 0xA0); if (neg) op(0x9A); };
        const sel = (a, c_, b) => () => { c_(); b(); a(); F(0); op(0x66, 0x1B); };
        const two = {
          18: [bin(a0, b0, 0xA3), bin(a1, b1, 0xA3)], 20: [bin(a0, b0, 0xA1), bin(a1, b1, 0xA1)], 21: [bin(a0, b0, 0xA0), bin(a1, b1, 0xA0)],
          23: [sel(a0, c0, b0), sel(a1, c1, b1)], 24: [() => { F(1); b0(); op(0xA3); }, () => { F(1); b1(); op(0xA3); }],
          25: [bin(a0, c0, 0xA2), bin(a1, c1, 0xA2)],
          26: [() => { F(1); b0(); op(0x9F, 0xA3); }, () => { F(1); b1(); op(0x9F, 0xA3); }],
          28: [madd(a0, c0, b0, 1, 0), madd(a1, c1, b1, 1, 0)], 29: [madd(a0, c0, b0, 0, 0), madd(a1, c1, b1, 0, 0)],
          30: [madd(a0, c0, b0, 1, 1), madd(a1, c1, b1, 1, 1)], 31: [madd(a0, c0, b0, 0, 1), madd(a1, c1, b1, 0, 1)],
          10: [bin(a0, b1, 0xA0), c1], 11: [c0, bin(a0, b1, 0xA0)],
          12: [bin(a0, c0, 0xA2), bin(a1, c0, 0xA2)], 13: [bin(a0, c1, 0xA2), bin(a1, c1, 0xA2)],
          14: [madd(a0, c0, b0, 0, 0), madd(a1, c0, b1, 0, 0)], 15: [madd(a0, c1, b0, 0, 0), madd(a1, c1, b1, 0, 0)]
        }[x5];
        // Las dos mitades se calculan antes de escribir (rd puede ser también un operando)
        if (two) { two[0](); set(WL.X); two[1](); set(WL.Y); get(WL.X); fround(); wf(rd); get(WL.Y); fround(); wq(rd); break; }
        const un = o => x => () => { x(); op(...o); };
        const mv = {
          40: [un([0x9A])(b0), un([0x9A])(b1)], 72: [b0, b1], 136: [un([0x99, 0x9A])(b0), un([0x99, 0x9A])(b1)],
          264: [un([0x99])(b0), un([0x99])(b1)], 528: [a0, b0], 560: [a0, b1], 592: [a1, b0], 624: [a1, b1]
        }[x10];
        if (mv) { mv[0](); set(WL.X); mv[1](); set(WL.Y); get(WL.X); wf(rd); get(WL.Y); wq(rd); break; }
        if (x10 === 0 || x10 === 32) { fcmp(rd, a0, b0); break; }
        if (x10 === 64 || x10 === 96) { fcmp(rd, a1, b1); break; }
        fb(k); break;
      }

      /* ---- saltos ---- */
      case OP.B: {
        const t = brT(d);
        if (!isCodeConst(t)) { fb(k); break; }
        if (d.lk) { I((d.pc + 4) | 0); wsp(WL.LR); }
        if (!d.lk && t === start) { d._jin = true; selfLoop(k); break; }
        if (!d.lk && loopAt.has(idxOf.get(t)) && idxOf.get(t) <= k) { d._jin = true; innerLoop(k, loopAt.get(idxOf.get(t)), t); break; }
        exitConst(k + 1, t); break;
      }
      case OP.BC: {
        const bo = rd, bi = ra, t = brT(d), fall = (d.pc + 4) >>> 0;
        if (!isCodeConst(t)) { fb(k); break; }
        const shortBack = !d.aa && d.branchImm < 0 && d.branchImm >= -64;
        // Bucles de espera y de caché: los resuelve el JIT a JS (saltarse el tiempo muerto vale más que traducirlos)
        if (shortBack && t < d.pc) {                 // ¿bucle que solo sondea memoria? (el despachador lo salta)
          if (d._idle === undefined) d._idle = cpu.idleLoopLoads(d, t);
          if (d._idle) return null;
        }
        if (shortBack && (bo & 0x16) === 0x10 && cpu.isCodeAddr(t) && cpu.analyzeCacheLoop(d, t)) return null;
        if (d.lk) { I(fall | 0); wsp(WL.LR); }
        const hasCond = bcond(bo, bi);
        if (!hasCond) I(1);
        IF();
        const jt = idxOf.get(t);
        if (!d.lk && t === start) { d._jin = true; selfLoop(k); }
        else if (!d.lk && loopAt.has(jt) && jt <= k) { d._jin = true; innerLoop(k, loopAt.get(jt), t); }
        else exitConst(k + 1, t);
        END();
        if (k === n - 1) exitConst(k + 1, fall);
        break;
      }
      case OP.BCLR: case OP.BCCTR: {
        const bo = rd, bi = ra, fall = (d.pc + 4) >>> 0;
        // Destino inválido: se devuelve el control con el PC en el propio salto, sin ejecutarlo (LIM = 0 para no
        // enlazar, y la marca de WJ_WORDS+24 para que la entrada lo pase al intérprete, con su recuperación de
        // saltos basura, igual que jit.js)
        sp(K === OP.BCLR ? WL.LR : WL.CTR); I(~3); op(0x71); set(WL.T);
        isCode(); op(0x45); IF(); I(0); set(WL.LIM); I(0); I(1); mem(0x36, WJ_WORDS + 24); exitConst(k, d.pc); END();
        if (d.lk) { I(fall | 0); wsp(WL.LR); }
        const hasCond = bcond(bo, bi);
        if (hasCond) { IF(); exitTo(k + 1, () => get(WL.T)); END(); if (k === n - 1) exitConst(k + 1, fall); }
        else exitTo(k + 1, () => get(WL.T));
        break;
      }
      default:
        fb(k);
    }
    close(k);
  }
  exitConst(n, (insns[n - 1].pc + 4) | 0);

  // Prólogo (cargar lo usado) + block $exit { loop $top { cuerpo } } + epílogo (guardar lo escrito, enlazar)
  if (!pre) return wjTranslate(cpu, insns, { used, dirty, writeFirst }, links);
  const out = [];
  wjU(out, 3); wjU(out, WJ_I32_LOCALS); out.push(0x7F); wjU(out, 1); out.push(0x7E); wjU(out, WJ_F64_LOCALS); out.push(0x7C);
  const sorted = [...used].sort((a, b) => a - b);
  for (const l of sorted) { if (pre.writeFirst.has(l)) continue; out.push(0x41, 0); out.push(isF(l) ? 0x2B : 0x28, isF(l) ? 3 : 2); wjU(out, addr(l)); out.push(0x21); wjU(out, l); }
  out.push(0x02, 0x40, 0x03, 0x40);
  for (const b of c) out.push(b);
  out.push(0x0B, 0x0B);
  for (const l of sorted) {
    if (!dirty.has(l)) continue;
    out.push(0x41, 0, 0x20); wjU(out, l); out.push(isF(l) ? 0x39 : 0x36, isF(l) ? 3 : 2); wjU(out, addr(l));
  }
  out.push(0x41, 0, 0x20); wjU(out, WL.NPC); out.push(0x36, 2); wjU(out, WJ_WORDS + 16);   // pc
  // Enlace: si quedan instrucciones y la ranura del destino lleva su PC, se devuelve esa ranura y el despachador Wasm
  // llama a ese bloque sin volver a JS; si no, -1 (con MSR[FP] apagado no se enlaza: el destino podría usar la FPU y
  // tiene que pasar por el despachador de JS). Devuelve la ranura; las instrucciones quedan en WJ_WORDS+28.
  out.push(0x41, 0x7F, 0x21, WL.V);
  out.push(0x20, WL.CNT, 0x20, WL.LIM, 0x48, 0x41, 0, 0x28, 2); wjU(out, WJ_WORDS + 20);
  out.push(0x41, 13, 0x76, 0x41, 1, 0x71, 0x71, 0x04, 0x40);
  if (direct.length) {
    // Destinos fijos del mismo módulo: br_table por HP; si la ranura sigue llevando ese PC, return_call directo
    // (sin pasar por el despachador ni por call_indirect). Si no, sigue al camino de la tabla.
    const m = direct.length;
    out.push(0x02, 0x40); for (let i = 0; i < m; i++) out.push(0x02, 0x40);
    out.push(0x20, WL.HP, 0x0E); wjU(out, m); for (let i = 0; i <= m; i++) wjU(out, i);
    for (let i = 0; i < m; i++) {
      const [t, f] = direct[i];
      out.push(0x0B, 0x41, 0); out.push(0x28, 2); wjU(out, WJ_TAGS + ((t >>> 2) & (WJ_SLOTS - 1)) * 4);
      out.push(0x41); wjS(out, t | 0); out.push(0x46, 0x04, 0x40);
      out.push(0x20, WL.CNT, 0x20, WL.LIM, 0x12); wjU(out, f); out.push(0x0B);
      out.push(0x0C); wjU(out, m - 1 - i);
    }
    out.push(0x0B);
  }
  out.push(0x20, WL.NPC, 0x41, 2, 0x76, 0x41); wjS(out, WJ_SLOTS - 1); out.push(0x71, 0x22, WL.T);
  out.push(0x41, 2, 0x74, 0x28, 2); wjU(out, WJ_TAGS); out.push(0x20, WL.NPC, 0x46, 0x04, 0x40);
  out.push(0x20, WL.T, 0x21, WL.V);
  out.push(0x0B, 0x0B);
  out.push(0x41, 0, 0x20, WL.CNT, 0x36, 2); wjU(out, WJ_WORDS + 28);
  out.push(0x20, WL.V, 0x0B);
  return out;
}

/* Módulo con varios bloques: importa la memoria y los accesos lentos del bus (no la tabla); exporta b0, b1… */
function wjModuleBytes(bodies) {
  const o = [0, 97, 115, 109, 1, 0, 0, 0];
  const I32 = 0x7F, F64 = 0x7C;
  const types = [[[I32, I32], [I32]], [[I32], [I32]], [[I32, I32], []], [[I32], [F64]], [[I32, F64], []], [[I32], []], [[], []],
    [[I32, I32, I32, I32], []], [[I32, I32], [I32]]];
  const t = []; wjU(t, types.length);
  for (const [p, r] of types) { t.push(0x60); wjU(t, p.length); t.push(...p); wjU(t, r.length); t.push(...r); }
  wjSec(o, 1, t);
  const imp = [], fnImp = [["r8", 1], ["r16", 1], ["r32", 1], ["w8", 2], ["w16", 2], ["w32", 2], ["rf32", 3], ["rf64", 3],
    ["wf64", 4], ["cw", 5], ["vec", 6], ["psl", 7], ["pss", 7], ["ex", 8]];
  wjU(imp, fnImp.length + 1);
  wjStr(imp, "e"); wjStr(imp, "m"); imp.push(0x02, 0x01); wjU(imp, WJ_MEM_PAGES); wjU(imp, WJ_MEM_MAX);
  for (const [nm, ty] of fnImp) { wjStr(imp, "e"); wjStr(imp, nm); imp.push(0x00); wjU(imp, ty); }
  wjSec(o, 2, imp);
  const fs = []; wjU(fs, bodies.length); for (let i = 0; i < bodies.length; i++) fs.push(0); wjSec(o, 3, fs);
  const ex = []; wjU(ex, bodies.length);
  for (let i = 0; i < bodies.length; i++) { wjStr(ex, "b" + i); ex.push(0); wjU(ex, fnImp.length + i); }
  wjSec(o, 7, ex);
  const code = []; wjU(code, bodies.length);
  for (const b of bodies) { wjU(code, b.length); for (const x of b) code.push(x); }
  wjSec(o, 10, code);
  return new Uint8Array(o);
}

class WasmJit {
  constructor(cpu) {
    const bus = cpu.bus;
    this.cpu = cpu; this.bus = bus;
    this.table = new WebAssembly.Table({ element: "anyfunc", initial: WJ_SLOTS });
    const u = a => a >>> 0;
    this.imports = { e: {
      m: bus.memory,
      r8: a => bus.read8(u(a)), r16: a => bus.read16(u(a)), r32: a => bus.read32(u(a)),
      w8: (a, v) => bus.write8(u(a), v & 0xFF), w16: (a, v) => bus.write16(u(a), v & 0xFFFF), w32: (a, v) => bus.write32(u(a), u(v)),
      rf32: a => cpu.readF32Mem(u(a)), rf64: a => cpu.readF64Mem(u(a)), wf64: (a, v) => cpu.writeF64Mem(u(a), v),
      cw: p => bus.codeWrite(p), vec: () => { bus.bootActivity.vectorsSet = true; },
      psl: (r, a, w, i) => cpu.psqLoad(r, u(a), w, i), pss: (r, a, w, i) => cpu.psqStore(r, u(a), w, i),
      ex: (pc, raw) => this.interp(u(pc), u(raw))
    } };
    this.run = new WebAssembly.Instance(new WebAssembly.Module(wjDispatcherBytes()), { e: { t: this.table, m: bus.memory } }).exports.run;
    this.dc = new Map();                     // instrucciones decodificadas para el intérprete, por PC
    new Float64Array(bus.memory.buffer, WJ_DEQ, 64).set(GQR_DEQUANT);
    new Float64Array(bus.memory.buffer, WJ_QNT, 64).set(GQR_QUANT);
    this.st = new Uint32Array(bus.memory.buffer, WJ_WORDS, 8);   // cr xer lr ctr pc msr deopt cnt
    this.queue = []; this.inFlight = 0;
    this.sync = false;                       // true: compilar en el acto (pruebas en Node)
    this.onlyLoops = false;                  // true: solo los bloques con bucle sobre sí mismos (modo mixto)
    this.skipped = 0;
    this.blocks = 0; this.rejected = 0; this.interpCalls = 0; this.batches = 0; this.stale = 0;
  }
  /* Una instrucción no traducida: los registros especiales pasan de la memoria a la CPU y vuelta. Devuelve 1 si la CPU
   * se detuvo. */
  interp(pc, raw) {
    let d = this.dc.get(pc);
    if (d === undefined || d.raw !== raw) { d = this.cpu.decode(pc, raw); this.dc.set(pc, d); }
    const c = this.cpu, S = this.st;
    c.cr = S[0]; c.xer = S[1]; c.lr = S[2]; c.ctr = S[3]; c.pc = pc;
    c.execDecoded(d);
    S[0] = c.cr; S[1] = c.xer; S[2] = c.lr; S[3] = c.ctr; S[4] = c.pc; S[5] = c.msr;
    this.interpCalls++;
    return c.halted ? 1 : 0;
  }
  /* Función de entrada con la interfaz de jit.js: fn(cpu) → instrucciones ejecutadas. */
  entry(fn, pc) {
    const S = this.st, W = this.bus.wjTags, run = this.run, ws = (pc >>> 2) & (WJ_SLOTS - 1);
    return function wasmBlock(c) {
      S[0] = c.cr; S[1] = c.xer; S[2] = c.lr; S[3] = c.ctr; S[5] = c.msr;
      let n;
      if (W[ws] === pc) n = run(ws, 0, c.jitLim);          // el bloque está en la tabla: todo dentro de Wasm
      else { const s = fn(0, c.jitLim); n = s >= 0 ? run(s, S[7], c.jitLim) : S[7]; }   // ranura ocupada por otro
      c.cr = S[0]; c.xer = S[1]; c.lr = S[2]; c.ctr = S[3]; c.pc = S[4];
      // blr/bctr a una dirección basura: lo ejecuta el intérprete (como jit.js)
      if (S[6]) { S[6] = 0; c.execDecoded(c.decode(c.pc, c.bus.read32(c.pc))); return n + 1; }
      return n;
    };
  }
  /* Un bloque caliente ya compilado a JS: a la cola para Wasm. */
  enqueue(insns, slot) {
    if (insns.wq) return;
    insns.wq = true;
    if (!wjCanTranslate(this.cpu, insns)) { this.rejected++; return; }
    if (this.onlyLoops && !wjHasSelfLoop(insns)) { this.skipped++; return; }
    const b = this.bus, pc = insns[0].pc >>> 0, pg = a => ((a & 0x1FFFFFFF) >>> PAGE_SHIFT) % PAGE_COUNT;
    const p0 = pg(pc), p1 = pg(insns[insns.length - 1].pc);
    this.queue.push({ insns, slot, pc, p0, g0: b.pageGen[p0], p1, g1: b.pageGen[p1] });
    if (this.queue.length >= WJ_BATCH) this.flush();
  }
  flush() {
    if (!this.queue.length) return;
    const q0 = this.queue; this.queue = [];
    // Bloques cuyo código cambió mientras esperaban: fuera. Los demás se traducen ahora, sabiendo qué índice de
    // función tendrá cada uno en el módulo (enlaces directos entre ellos).
    const b = this.bus, q = q0.filter(e => b.pageGen[e.p0] === e.g0 && b.pageGen[e.p1] === e.g1);
    this.stale += q0.length - q.length;
    if (!q.length) return;
    const links = WJ_TAILCALL ? new Map(q.map((e, i) => [e.pc, WJ_IMPORTS + i])) : null;
    const bodies = q.map(e => wjTranslate(this.cpu, e.insns, null, links));
    const bytes = wjModuleBytes(bodies);
    this.batches++;
    if (this.sync) { this.install(q, new WebAssembly.Instance(new WebAssembly.Module(bytes), this.imports)); return; }
    this.inFlight++;
    WebAssembly.instantiate(bytes, this.imports).then(r => { this.inFlight--; this.install(q, r.instance); },
      e => { this.inFlight--; this.rejected += q.length; this.lastError = String(e); });
  }
  install(q, inst) {
    const cpu = this.cpu, b = this.bus, tags = cpu.blockTags, objs = cpu.blockObjs, fns = cpu.blockFn, W = b.wjTags;
    q.forEach((e, i) => {
      if (b.pageGen[e.p0] !== e.g0 || b.pageGen[e.p1] !== e.g1) { this.stale++; return; }   // el código cambió
      const fn = inst.exports["b" + i], entry = this.entry(fn, e.pc);
      e.insns.jit = entry; e.insns.wasm = fn;
      if (tags[e.slot] === e.pc && objs[e.slot] && objs[e.slot].insns === e.insns) fns[e.slot] = entry;
      if (e.pc !== 0x80000500) { const ws = (e.pc >>> 2) & (WJ_SLOTS - 1); this.table.set(ws, fn); W[ws] = e.pc; }
      this.blocks++;
    });
  }
  /* Para pruebas: compila un bloque suelto en el acto (sin instalarlo en la tabla de enlaces). */
  compileNow(insns) {
    if (!wjCanTranslate(this.cpu, insns)) return null;
    const body = wjTranslate(this.cpu, insns);
    const inst = new WebAssembly.Instance(new WebAssembly.Module(wjModuleBytes([body])), this.imports);
    return this.entry(inst.exports.b0, insns[0].pc >>> 0);
  }
}

/* WasmCube — intérprete PowerPC Gekko (750CL) con caché de bloques decodificados.
 * Incluye enteros, FPU, paired singles (ps_*, psq_l/st con GQR), excepciones externas y decrementador. */
"use strict";

const OP = {
  ILLEGAL: 0, NOP: 1, ADDI: 2, ADDIS: 3, ADD: 4, ADDC: 5, ADDE: 6, ADDZE: 7, ADDME: 8,
  ADDIC: 9, ADDIC_RC: 10, SUBF: 11, SUBFC: 12, SUBFE: 13, SUBFZE: 14, SUBFME: 15, SUBFIC: 16,
  NEG: 17, MULLI: 18, MULLW: 19, MULHW: 20, MULHWU: 21, DIVW: 22, DIVWU: 23,
  ORI: 24, ORIS: 25, XORI: 26, XORIS: 27, ANDI: 28, ANDIS: 29,
  OR: 30, ORC: 31, XOR: 32, AND: 33, ANDC: 34, NAND: 35, NOR: 36, EQV: 37,
  EXTSB: 38, EXTSH: 39, CNTLZW: 40, SLW: 41, SRW: 42, SRAW: 43, SRAWI: 44,
  RLWINM: 45, RLWIMI: 46, RLWNM: 47, CMPWI: 48, CMPW: 49, CMPLWI: 50, CMPLW: 51,
  MFCR: 52, MCRXR: 53, MTCRF: 54, MCRF: 55, CR_OP: 56,
  LBZ: 57, LBZU: 58, LBZX: 59, LBZUX: 60, LHZ: 61, LHZU: 62, LHZX: 63, LHZUX: 64,
  LHA: 65, LHAU: 66, LHAX: 67, LHAUX: 68, LWZ: 69, LWZU: 70, LWZX: 71, LWZUX: 72,
  LWARX: 73, LWBRX: 74, LHBRX: 75, STB: 76, STBU: 77, STBX: 78, STBUX: 79,
  STH: 80, STHU: 81, STHX: 82, STHUX: 83, STW: 84, STWU: 85, STWX: 86, STWUX: 87,
  STWBRX: 88, STHBRX: 89, STWCX: 90, LMW: 91, STMW: 92, DCBZ: 93,
  B: 94, BC: 95, BCLR: 96, BCCTR: 97, MFSPR: 98, MTSPR: 99, MFTB: 100,
  MFMSR: 101, MTMSR: 102, MFSR: 103, MTSR: 104, RFI: 105, SC: 106,
  LFS: 107, LFSU: 108, LFSX: 109, LFSUX: 110, LFD: 111, LFDU: 112, LFDX: 113, LFDUX: 114,
  STFS: 115, STFSU: 116, STFSX: 117, STFSUX: 118, STFD: 119, STFDU: 120, STFDX: 121, STFDUX: 122,
  FPU_S: 123, FPU_D: 124, PS: 125, PSQ_L: 126, PSQ_LU: 127, PSQ_ST: 128, PSQ_STU: 129,
  STFIWX: 130, LSWI: 131, STSWI: 132, ICBI: 133
};
/* Índice de la primera instrucción del bloque que usa la FPU antes de cambiar el MSR, o -1. Cargas/almacenes FP
 * (también indexados y psq), aritmética FP y paired singles. Si antes aparece mtmsr/rfi/sc (p. ej. el propio
 * manejador que enciende FP) no se comprueba. */
function blockFpuIndex(insns) {
  for (let i = 0; i < insns.length; i++) {
    const d = insns[i], op = d.raw >>> 26, xo = (d.raw >>> 1) & 0x3FF;
    if (d.kind === OP.MTMSR || d.kind === OP.RFI || d.kind === OP.SC) return -1;
    if ((op >= 48 && op <= 63 && op !== 58 && op !== 62) || (op === 4 && xo !== 1014)) return i;
    if (op === 31 && (xo === 535 || xo === 567 || xo === 599 || xo === 631 || xo === 663 || xo === 695 ||
                      xo === 727 || xo === 759 || xo === 983)) return i;
  }
  return -1;
}
/* Salto condicional que puede seguir de largo sin efectos (sin LK): no termina un superbloque. */
function isSoftExit(d) {
  return (d.kind === OP.BC || d.kind === OP.BCLR) && !d.lk && (d.rd & 0x14) !== 0x14;
}
const OP_NAMES = Object.fromEntries(Object.entries(OP).map(([k, v]) => [v, k.toLowerCase()]));
/* Instrucciones de caché/sincronización sin efecto en el intérprete (dcbst, dcbf, dcbtst, dcbt,
 * tlbie, tlbia, dcbi, slbia, tlbsync, sync, dcba, eieio) + tw. */
const OP31_NOPS = new Set([4, 54, 86, 246, 278, 306, 370, 470, 498, 566, 598, 758, 854]);

function rotl32(v, sh) { return sh === 0 ? (v >>> 0) : (((v << sh) | (v >>> (32 - sh))) >>> 0); }
function ppcMask(mb, me) { const s = (0xFFFFFFFF >>> mb) >>> 0, e = (0xFFFFFFFF << (31 - me)) >>> 0; return (mb <= me) ? ((s & e) >>> 0) : ((s | e) >>> 0); }
/* Parte alta de 32×32→64 sin BigInt (BigInt es ~50× más lento en el bucle caliente). */
function mulhs32(a, b) {
  const ah = a >> 16, al = a & 0xFFFF, bh = b >> 16, bl = b & 0xFFFF;
  return (ah * bh + Math.floor((ah * bl + al * bh + Math.floor(al * bl / 65536)) / 65536)) >>> 0;
}
function mulhu32(a, b) {
  const ah = a >>> 16, al = a & 0xFFFF, bh = b >>> 16, bl = b & 0xFFFF;
  return (ah * bh + Math.floor((ah * bl + al * bh + Math.floor(al * bl / 65536)) / 65536)) >>> 0;
}
/* Escalas de cuantización GQR: campo de 6 bits con signo. */
const GQR_DEQUANT = new Float64Array(64), GQR_QUANT = new Float64Array(64);
for (let i = 0; i < 64; i++) { const s = i < 32 ? i : i - 64; GQR_DEQUANT[i] = Math.pow(2, -s); GQR_QUANT[i] = Math.pow(2, s); }

class GekkoCPU {
  constructor(bus) {
    this.bus = bus; this.bus.cpu = this;
    // GPR, FPR, PS1 y GQR viven en la memoria Wasm del bus (zona WJ_STATE): el JIT a Wasm los lee y escribe ahí
    const mb = bus.memory ? bus.memory.buffer : null;
    this.gpr = mb ? new Uint32Array(mb, WJ_GPR, 32) : new Uint32Array(32);
    this.fpr = mb ? new Float64Array(mb, WJ_FPR, 32) : new Float64Array(32);
    this.ps1 = mb ? new Float64Array(mb, WJ_PS1, 32) : new Float64Array(32);
    this.fBuf = new ArrayBuffer(8); this.fView = new DataView(this.fBuf);
    this.gqr = mb ? new Uint32Array(mb, WJ_GQR, 8) : new Uint32Array(8); this.sprg = new Uint32Array(4); this.sr = new Uint32Array(16);
    this.sprMisc = new Uint32Array(1024);
    this.blockTags = new Uint32Array(BLOCK_CACHE_MASK + 1);
    this.blockObjs = new Array(BLOCK_CACHE_MASK + 1);
    // Función JIT de cada ranura para el encadenado rápido. bus.invalidatePage borra las ranuras de la página escrita
    // (y de la anterior, por los bloques que cruzan), así que aquí no hace falta mirar la generación de las páginas.
    this.blockFn = new Array(BLOCK_CACHE_MASK + 1).fill(null);
    bus.blockFn = this.blockFn;
    this.compiledBlocks = 0; this.decPending = false; this.irqCount = 0; this.idleInsns = 0;
    this.recoverBadJumps = true;
    // Recompilador de bloques a JS (js/core/jit.js); se desactiva solo si el archivo no está cargado
    this.jitEnabled = typeof jitCompileBlock === "function"; this.jitBlocks = 0;
    // JIT a WebAssembly (js/core/wasmjit.js): opcional. Los bloques que ya compiló el JIT a JS se traducen además a Wasm
    // por lotes; jitLim es cuántas instrucciones puede encadenar un bloque Wasm antes de volver al despachador.
    this.wasmJit = null; this.jitLim = 0;
    this.hleLog = [];
    this.reset(0x80000000);
  }
  /* Activa el JIT a WebAssembly (?jit=wasm). Devuelve false si el motor o el bus no lo permiten. */
  enableWasmJit(on) {
    if (!on) { this.wasmJit = null; return false; }
    if (this.wasmJit) return true;
    if (typeof WasmJit !== "function" || !this.bus.memory) return false;
    try { this.wasmJit = new WasmJit(this); } catch (e) { this.wasmJit = null; return false; }
    return true;
  }
  reset(entryPc) {
    this.gpr.fill(0); this.fpr.fill(0); this.ps1.fill(0); this.gqr.fill(0); this.sprg.fill(0); this.sr.fill(0); this.sprMisc.fill(0);
    this.tbAcc = 0; this._zeroRun = 0; this._illRun = 0; this._vecStuck = 0; this._peStorm = 0;
    this.gpr[1] = 0x817FE000; this.pc = entryPc >>> 0; this.npc = (entryPc + 4) >>> 0;
    this.lr = this.ctr = this.cr = this.xer = this.fpscr = this.hid0 = this.hid2 = this.l2cr = this.srr0 = this.srr1 = this.wpar = 0;
    this.dec = 0x7FFFFFFF; this.decPending = false; this.irqCount = 0;
    this.msr = 0x2030; this.tb = 0;
    this.totalInsns = 0; this.cacheHits = 0; this.cacheMisses = 0;
    this.halted = false; this.haltReason = "";
    this.blockTags.fill(0); this.blockObjs.fill(undefined); this.compiledBlocks = 0; this.jitBlocks = 0;
    if (this.bus.clearJitSlots) this.bus.clearJitSlots(); else this.blockFn.fill(null);
    this.hleLog = ["Reset CPU -> __start=" + hex32(this.pc)];
  }
  /* Avanza el reloj emulado n instrucciones (≈ ciclos): time base y decrementador a 1/12. */
  advance(n) {
    this.totalInsns += n;
    this.tbAcc += n;
    if (this.tbAcc >= TB_DIVIDER) {
      const t = Math.floor(this.tbAcc / TB_DIVIDER); this.tbAcc -= t * TB_DIVIDER;
      this.tb += t;
      const prev = this.dec; this.dec = (prev - t) >>> 0;
      if ((prev & 0x80000000) === 0 && (this.dec & 0x80000000) !== 0) this.decPending = true;
    }
  }
  setCA(c) { this.xer = c ? ((this.xer | 0x20000000) >>> 0) : ((this.xer & ~0x20000000) >>> 0); }
  updateCR0(val) { const s = val | 0; let c = s < 0 ? 8 : (s > 0 ? 4 : 2); if (this.xer & 0x80000000) c |= 1; this.cr = ((this.cr & 0x0FFFFFFF) | (c << 28)) >>> 0; }
  branchCondOk(bo, bi) {
    let ctrOk = true;
    if ((bo & 4) === 0) { this.ctr = (this.ctr - 1) >>> 0; ctrOk = (bo & 2) ? (this.ctr === 0) : (this.ctr !== 0); }
    let condOk = true;
    if ((bo & 16) === 0) condOk = (((this.cr >>> (31 - bi)) & 1) === ((bo >>> 3) & 1));
    return ctrOk && condOk;
  }
  /** True if addr can be executed as code inside MEM1 mirrors. */
  isCodeAddr(addr) {
    const a = (addr & ~3) >>> 0;
    const phys = (a & 0x1FFFFFFF) >>> 0;
    const reg = (a >>> 28) & 0xF;
    return (reg === 0 || reg === 8 || reg === 0xC) && phys < MEM1_SIZE && phys >= 0x100;
  }
  /** Pick a safe recovery PC when a branch target is garbage. */
  safeRecoverPc(preferred) {
    if (!this.recoverBadJumps) return 0;
    if (this.isCodeAddr(preferred)) return (preferred & ~3) >>> 0;
    if (this.isCodeAddr(this.lr)) return (this.lr & ~3) >>> 0;
    if (this.isCodeAddr(this.srr0)) return (this.srr0 & ~3) >>> 0;
    return 0;
  }
  readF32Mem(ea) { this.fView.setUint32(0, this.bus.read32(ea), false); return this.fView.getFloat32(0, false); }
  writeF32Mem(ea, val) { this.fView.setFloat32(0, val, false); this.bus.write32(ea, this.fView.getUint32(0, false)); }
  readF64Mem(ea) { this.fView.setUint32(0, this.bus.read32(ea), false); this.fView.setUint32(4, this.bus.read32((ea + 4) >>> 0), false); return this.fView.getFloat64(0, false); }
  writeF64Mem(ea, val) { this.fView.setFloat64(0, val, false); this.bus.write32(ea, this.fView.getUint32(0, false)); this.bus.write32((ea + 4) >>> 0, this.fView.getUint32(4, false)); }

  decode(pc, raw) {
    const op = (raw >>> 26) & 0x3F, rd = (raw >>> 21) & 0x1F, ra = (raw >>> 16) & 0x1F;
    const rb = (raw >>> 11) & 0x1F, mb = (raw >>> 6) & 0x1F, me = (raw >>> 1) & 0x1F;
    const xo = (raw >>> 1) & 0x3FF, rc = (raw & 1) !== 0, lk = rc, aa = (raw & 2) !== 0;
    const uimm = raw & 0xFFFF, simm = (raw << 16) >> 16;
    let kind = OP.ILLEGAL, mask = 0, branchImm = simm, isTerm = false;

    switch (op) {
      case 3: kind = OP.NOP; break; // twi
      case 4: kind = OP.PS; break;
      case 7: kind = OP.MULLI; break; case 8: kind = OP.SUBFIC; break;
      case 10: kind = OP.CMPLWI; break; case 11: kind = OP.CMPWI; break;
      case 12: kind = OP.ADDIC; break; case 13: kind = OP.ADDIC_RC; break;
      case 14: kind = OP.ADDI; break; case 15: kind = OP.ADDIS; break;
      case 16: kind = OP.BC; branchImm = ((raw & 0xFFFC) << 16) >> 16; isTerm = true; break;
      case 17: kind = OP.SC; isTerm = true; break;
      case 18: kind = OP.B; branchImm = ((raw & 0x03FFFFFC) << 6) >> 6; isTerm = true; break;
      case 19:
        if (xo === 16) { kind = OP.BCLR; isTerm = true; }
        else if (xo === 528) { kind = OP.BCCTR; isTerm = true; }
        else if (xo === 50) { kind = OP.RFI; isTerm = true; }
        else if (xo === 150) kind = OP.NOP; else if (xo === 0) kind = OP.MCRF; else kind = OP.CR_OP;
        break;
      case 20: kind = OP.RLWIMI; mask = ppcMask(mb, me); break;
      case 21: kind = OP.RLWINM; mask = ppcMask(mb, me); break;
      case 23: kind = OP.RLWNM; mask = ppcMask(mb, me); break;
      case 24: kind = (raw === 0x60000000) ? OP.NOP : OP.ORI; break;
      case 25: kind = OP.ORIS; break; case 26: kind = OP.XORI; break; case 27: kind = OP.XORIS; break;
      case 28: kind = OP.ANDI; break; case 29: kind = OP.ANDIS; break;
      case 31: {
        const xo9 = xo & 0x1FF;
        if (xo === 0) kind = OP.CMPW; else if (xo === 19) kind = OP.MFCR; else if (xo === 20) kind = OP.LWARX;
        else if (xo === 23) kind = OP.LWZX; else if (xo === 24) kind = OP.SLW; else if (xo === 26) kind = OP.CNTLZW;
        else if (xo === 28) kind = OP.AND; else if (xo === 32) kind = OP.CMPLW; else if (xo === 55) kind = OP.LWZUX;
        else if (xo === 60) kind = OP.ANDC; else if (xo === 83) kind = OP.MFMSR; else if (xo === 87) kind = OP.LBZX;
        else if (xo === 119) kind = OP.LBZUX; else if (xo === 124) kind = OP.NOR; else if (xo === 144) kind = OP.MTCRF;
        else if (xo === 146) kind = OP.MTMSR; else if (xo === 150) kind = OP.STWCX; else if (xo === 151) kind = OP.STWX;
        else if (xo === 183) kind = OP.STWUX; else if (xo === 210 || xo === 242) kind = OP.MTSR; else if (xo === 215) kind = OP.STBX;
        else if (xo === 247) kind = OP.STBUX; else if (xo === 279) kind = OP.LHZX; else if (xo === 284) kind = OP.EQV;
        else if (xo === 311) kind = OP.LHZUX; else if (xo === 316) kind = OP.XOR; else if (xo === 339) kind = OP.MFSPR;
        else if (xo === 343) kind = OP.LHAX; else if (xo === 371) kind = OP.MFTB; else if (xo === 375) kind = OP.LHAUX;
        else if (xo === 407) kind = OP.STHX; else if (xo === 412) kind = OP.ORC; else if (xo === 439) kind = OP.STHUX;
        else if (xo === 444) kind = OP.OR; else if (xo === 467) kind = OP.MTSPR; else if (xo === 476) kind = OP.NAND;
        else if (xo === 512) kind = OP.MCRXR; else if (xo === 534) kind = OP.LWBRX; else if (xo === 535) kind = OP.LFSX;
        else if (xo === 536) kind = OP.SRW; else if (xo === 567) kind = OP.LFSUX; else if (xo === 595 || xo === 659) kind = OP.MFSR;
        else if (xo === 599) kind = OP.LFDX; else if (xo === 631) kind = OP.LFDUX; else if (xo === 662) kind = OP.STWBRX;
        else if (xo === 663) kind = OP.STFSX; else if (xo === 695) kind = OP.STFSUX; else if (xo === 727) kind = OP.STFDX;
        else if (xo === 759) kind = OP.STFDUX; else if (xo === 790) kind = OP.LHBRX; else if (xo === 792) kind = OP.SRAW;
        else if (xo === 824) kind = OP.SRAWI; else if (xo === 918) kind = OP.STHBRX; else if (xo === 922) kind = OP.EXTSH;
        else if (xo === 954) kind = OP.EXTSB; else if (xo === 1014) kind = OP.DCBZ;
        else if (xo === 983) kind = OP.STFIWX; else if (xo === 597) kind = OP.LSWI; else if (xo === 725) kind = OP.STSWI;
        else if (xo === 982) kind = OP.ICBI;
        else if (OP31_NOPS.has(xo)) kind = OP.NOP;
        else if (xo9 === 266) kind = OP.ADD; else if (xo9 === 10) kind = OP.ADDC; else if (xo9 === 138) kind = OP.ADDE;
        else if (xo9 === 202) kind = OP.ADDZE; else if (xo9 === 234) kind = OP.ADDME; else if (xo9 === 40) kind = OP.SUBF;
        else if (xo9 === 8) kind = OP.SUBFC; else if (xo9 === 136) kind = OP.SUBFE; else if (xo9 === 200) kind = OP.SUBFZE;
        else if (xo9 === 232) kind = OP.SUBFME; else if (xo9 === 104) kind = OP.NEG; else if (xo9 === 235) kind = OP.MULLW;
        else if (xo9 === 75) kind = OP.MULHW; else if (xo9 === 11) kind = OP.MULHWU; else if (xo9 === 491) kind = OP.DIVW;
        else if (xo9 === 459) kind = OP.DIVWU;
        break;
      }
      case 32: kind = OP.LWZ; break; case 33: kind = OP.LWZU; break; case 34: kind = OP.LBZ; break; case 35: kind = OP.LBZU; break;
      case 36: kind = OP.STW; break; case 37: kind = OP.STWU; break; case 38: kind = OP.STB; break; case 39: kind = OP.STBU; break;
      case 40: kind = OP.LHZ; break; case 41: kind = OP.LHZU; break; case 42: kind = OP.LHA; break; case 43: kind = OP.LHAU; break;
      case 44: kind = OP.STH; break; case 45: kind = OP.STHU; break; case 46: kind = OP.LMW; break; case 47: kind = OP.STMW; break;
      case 48: kind = OP.LFS; break; case 49: kind = OP.LFSU; break; case 50: kind = OP.LFD; break; case 51: kind = OP.LFDU; break;
      case 52: kind = OP.STFS; break; case 53: kind = OP.STFSU; break; case 54: kind = OP.STFD; break; case 55: kind = OP.STFDU; break;
      case 56: kind = OP.PSQ_L; break; case 57: kind = OP.PSQ_LU; break;
      case 60: kind = OP.PSQ_ST; break; case 61: kind = OP.PSQ_STU; break;
      case 59: kind = OP.FPU_S; break; case 63: kind = OP.FPU_D; break;
    }
    if (kind === OP.ILLEGAL) isTerm = true;
    return { pc, raw, op, rd, ra, rb, mb, xo, rc, lk, aa, uimm, simm, branchImm, mask, kind, isTerm };
  }

  /* Bloque básico decodificado. Se invalida cuando cambia la generación de las páginas
   * de 4 KB que ocupa (escrituras de CPU, DMA de DVD/ARAM, icbi). */
  getOrCompileBlock(startPc) {
    const slot = (startPc >>> 2) & BLOCK_CACHE_MASK, gen = this.bus.pageGen;
    if (this.blockTags[slot] === startPc) {
      const b = this.blockObjs[slot];
      if (gen[b.p0] === b.g0 && gen[b.p1] === b.g1) { this.cacheHits++; return b.insns; }
    }
    this.cacheMisses++;
    const insns = this.decodeBlock(startPc);
    const bus = this.bus, pg = pc => ((pc & 0x1FFFFFFF) >>> PAGE_SHIFT) % PAGE_COUNT, CL = bus.codeLine;
    const p0 = pg(startPc), p1 = pg(insns[insns.length - 1].pc);
    bus.codePage[p0] = 1; bus.codePage[p1] = 1;
    for (const d of insns) CL[((d.pc & 0x1FFFFFFF) >>> 5) % CL.length] = 1;   // líneas de 32 bytes con código (bus.codeWrite)
    if (this.blockTags[slot] === 0) this.compiledBlocks++;
    this.blockTags[slot] = startPc; this.blockFn[slot] = null;
    insns.jit = undefined; insns.hits = 0;            // JIT: función compilada (o false si no se pudo) y contador de uso
    insns.fpAt = blockFpuIndex(insns);                // ¿necesita MSR[FP]? (excepción "FPU no disponible")
    insns.fp = insns.fpAt >= 0;
    this.blockObjs[slot] = { insns, p0, g0: gen[p0], p1, g1: gen[p1] };
    return insns;
  }

  /* Instrucciones de un bloque desde startPc.
   * Superbloque: un salto condicional sin enlace (bc/bclr que puede no tomarse) no corta el bloque; el camino
   * que sigue de largo continúa dentro. Así un bucle con varias salidas es una sola función del JIT.
   * Los saltos incondicionales (b, bl) sí lo cortan: seguirlos (copiar el destino dentro del bloque) duplica el
   * código de las funciones llamadas en cada llamador y en V8 resultó más lento (medido en Sunshine). */
  decodeBlock(startPc) {
    const insns = []; let cur = startPc >>> 0;
    for (let i = 0; i < 64; i++) {
      const d = this.decode(cur, this.bus.read32(cur));
      insns.push(d); cur = (cur + 4) >>> 0;
      if (d.isTerm && !isSoftExit(d)) break;
    }
    return insns;
  }

  execDecoded(d) {
    const g = this.gpr, f = this.fpr, mem32 = this.bus.mem32;
    let npc = (d.pc + 4) >>> 0;
    if (d.raw !== 0) { this._zeroRun = 0; this._illRun = 0; }

    switch (d.kind) {
      case 1: /*NOP*/ break;
      case 125: /*PS*/ this.execPairedSingle(d); break;
      case 126: /*PSQ_L*/ case 127: /*PSQ_LU*/ {
        const ea = (((d.kind === OP.PSQ_L && d.ra === 0) ? 0 : g[d.ra]) + ((d.raw << 20) >> 20)) >>> 0;
        this.psqLoad(d.rd, ea, (d.raw >>> 15) & 1, (d.raw >>> 12) & 7);
        if (d.kind === OP.PSQ_LU) g[d.ra] = ea;
        break;
      }
      case 128: /*PSQ_ST*/ case 129: /*PSQ_STU*/ {
        const ea = (((d.kind === OP.PSQ_ST && d.ra === 0) ? 0 : g[d.ra]) + ((d.raw << 20) >> 20)) >>> 0;
        this.psqStore(d.rd, ea, (d.raw >>> 15) & 1, (d.raw >>> 12) & 7);
        if (d.kind === OP.PSQ_STU) g[d.ra] = ea;
        break;
      }
      case 130: /*STFIWX*/ { this.fView.setFloat64(0, f[d.rd], false); this.bus.write32(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0, this.fView.getUint32(4, false)); break; }
      case 131: /*LSWI*/ case 132: /*STSWI*/ {
        let ea = (d.ra === 0 ? 0 : g[d.ra]) >>> 0, n = d.rb === 0 ? 32 : d.rb, r = (d.rd - 1) & 31, sh = 0;
        for (; n > 0; n--, ea = (ea + 1) >>> 0) {
          if (sh === 0) { r = (r + 1) & 31; if (d.kind === OP.LSWI) g[r] = 0; }
          if (d.kind === OP.LSWI) g[r] = (g[r] | (this.bus.read8(ea) << (24 - sh))) >>> 0;
          else this.bus.write8(ea, (g[r] >>> (24 - sh)) & 0xFF);
          sh = (sh + 8) & 31;
        }
        break;
      }
      case 133: /*ICBI*/ { const ea = ((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0; this.bus.notifyRange((ea & 0x01FFFFE0) % MEM1_SIZE, 32); break; }
      case 2: /*ADDI*/   g[d.rd] = ((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0; break;
      case 3: /*ADDIS*/  g[d.rd] = ((d.ra === 0 ? 0 : g[d.ra]) + (d.simm << 16)) >>> 0; break;
      case 4: /*ADD*/    g[d.rd] = (g[d.ra] + g[d.rb]) >>> 0; if (d.rc) this.updateCR0(g[d.rd]); break;
      case 5: /*ADDC*/   { const s = (g[d.ra] >>> 0) + (g[d.rb] >>> 0); this.setCA(s > 0xFFFFFFFF); g[d.rd] = s >>> 0; if (d.rc) this.updateCR0(g[d.rd]); break; }
      case 6: /*ADDE*/   { const s = (g[d.ra] >>> 0) + (g[d.rb] >>> 0) + ((this.xer >>> 29) & 1); this.setCA(s > 0xFFFFFFFF); g[d.rd] = s >>> 0; if (d.rc) this.updateCR0(g[d.rd]); break; }
      case 7: /*ADDZE*/  { const s = (g[d.ra] >>> 0) + ((this.xer >>> 29) & 1); this.setCA(s > 0xFFFFFFFF); g[d.rd] = s >>> 0; if (d.rc) this.updateCR0(g[d.rd]); break; }
      case 8: /*ADDME*/  { const s = (g[d.ra] >>> 0) + ((this.xer >>> 29) & 1) + 0xFFFFFFFF; this.setCA(s > 0xFFFFFFFF); g[d.rd] = s >>> 0; if (d.rc) this.updateCR0(g[d.rd]); break; }
      case 9: /*ADDIC*/  { const s = (g[d.ra] >>> 0) + (d.simm >>> 0); this.setCA(s > 0xFFFFFFFF); g[d.rd] = s >>> 0; break; }
      case 10: /*ADDIC_RC*/{ const s = (g[d.ra] >>> 0) + (d.simm >>> 0); this.setCA(s > 0xFFFFFFFF); g[d.rd] = s >>> 0; this.updateCR0(g[d.rd]); break; }
      case 11: /*SUBF*/   g[d.rd] = (g[d.rb] - g[d.ra]) >>> 0; if (d.rc) this.updateCR0(g[d.rd]); break;
      case 12: /*SUBFC*/  { const s = ((~g[d.ra]) >>> 0) + (g[d.rb] >>> 0) + 1; this.setCA(s > 0xFFFFFFFF); g[d.rd] = s >>> 0; if (d.rc) this.updateCR0(g[d.rd]); break; }
      case 13: /*SUBFE*/  { const s = ((~g[d.ra]) >>> 0) + (g[d.rb] >>> 0) + ((this.xer >>> 29) & 1); this.setCA(s > 0xFFFFFFFF); g[d.rd] = s >>> 0; if (d.rc) this.updateCR0(g[d.rd]); break; }
      case 14: /*SUBFZE*/ { const s = ((~g[d.ra]) >>> 0) + ((this.xer >>> 29) & 1); this.setCA(s > 0xFFFFFFFF); g[d.rd] = s >>> 0; if (d.rc) this.updateCR0(g[d.rd]); break; }
      case 15: /*SUBFME*/ { const s = ((~g[d.ra]) >>> 0) + ((this.xer >>> 29) & 1) + 0xFFFFFFFF; this.setCA(s > 0xFFFFFFFF); g[d.rd] = s >>> 0; if (d.rc) this.updateCR0(g[d.rd]); break; }
      case 16: /*SUBFIC*/ { const s = ((~g[d.ra]) >>> 0) + (d.simm >>> 0) + 1; this.setCA(s > 0xFFFFFFFF); g[d.rd] = s >>> 0; break; }
      case 17: /*NEG*/    g[d.rd] = (-(g[d.ra] | 0)) >>> 0; if (d.rc) this.updateCR0(g[d.rd]); break;
      case 18: /*MULLI*/  g[d.rd] = Math.imul(g[d.ra] | 0, d.simm) >>> 0; break;
      case 19: /*MULLW*/  g[d.rd] = Math.imul(g[d.ra] | 0, g[d.rb] | 0) >>> 0; if (d.rc) this.updateCR0(g[d.rd]); break;
      case 20: /*MULHW*/  g[d.rd] = mulhs32(g[d.ra] | 0, g[d.rb] | 0); if (d.rc) this.updateCR0(g[d.rd]); break;
      case 21: /*MULHWU*/ g[d.rd] = mulhu32(g[d.ra] >>> 0, g[d.rb] >>> 0); if (d.rc) this.updateCR0(g[d.rd]); break;
      case 22: /*DIVW*/   g[d.rd] = (g[d.rb] | 0) ? (((g[d.ra] | 0) / (g[d.rb] | 0)) | 0) >>> 0 : 0; if (d.rc) this.updateCR0(g[d.rd]); break;
      case 23: /*DIVWU*/  g[d.rd] = (g[d.rb] >>> 0) ? (((g[d.ra] >>> 0) / (g[d.rb] >>> 0)) >>> 0) : 0; if (d.rc) this.updateCR0(g[d.rd]); break;
      case 24: /*ORI*/    g[d.ra] = (g[d.rd] | d.uimm) >>> 0; break;
      case 25: /*ORIS*/   g[d.ra] = (g[d.rd] | (d.uimm << 16)) >>> 0; break;
      case 26: /*XORI*/   g[d.ra] = (g[d.rd] ^ d.uimm) >>> 0; break;
      case 27: /*XORIS*/  g[d.ra] = (g[d.rd] ^ (d.uimm << 16)) >>> 0; break;
      case 28: /*ANDI*/   g[d.ra] = (g[d.rd] & d.uimm) >>> 0; this.updateCR0(g[d.ra]); break;
      case 29: /*ANDIS*/  g[d.ra] = (g[d.rd] & (d.uimm << 16)) >>> 0; this.updateCR0(g[d.ra]); break;
      case 30: /*OR*/     g[d.ra] = (g[d.rd] | g[d.rb]) >>> 0; if (d.rc) this.updateCR0(g[d.ra]); break;
      case 31: /*ORC*/    g[d.ra] = (g[d.rd] | ~g[d.rb]) >>> 0; if (d.rc) this.updateCR0(g[d.ra]); break;
      case 32: /*XOR*/    g[d.ra] = (g[d.rd] ^ g[d.rb]) >>> 0; if (d.rc) this.updateCR0(g[d.ra]); break;
      case 33: /*AND*/    g[d.ra] = (g[d.rd] & g[d.rb]) >>> 0; if (d.rc) this.updateCR0(g[d.ra]); break;
      case 34: /*ANDC*/   g[d.ra] = (g[d.rd] & ~g[d.rb]) >>> 0; if (d.rc) this.updateCR0(g[d.ra]); break;
      case 35: /*NAND*/   g[d.ra] = (~(g[d.rd] & g[d.rb])) >>> 0; if (d.rc) this.updateCR0(g[d.ra]); break;
      case 36: /*NOR*/    g[d.ra] = (~(g[d.rd] | g[d.rb])) >>> 0; if (d.rc) this.updateCR0(g[d.ra]); break;
      case 37: /*EQV*/    g[d.ra] = (~(g[d.rd] ^ g[d.rb])) >>> 0; if (d.rc) this.updateCR0(g[d.ra]); break;
      case 38: /*EXTSB*/  g[d.ra] = ((g[d.rd] << 24) >> 24) >>> 0; if (d.rc) this.updateCR0(g[d.ra]); break;
      case 39: /*EXTSH*/  g[d.ra] = ((g[d.rd] << 16) >> 16) >>> 0; if (d.rc) this.updateCR0(g[d.ra]); break;
      case 40: /*CNTLZW*/ g[d.ra] = Math.clz32(g[d.rd]); if (d.rc) this.updateCR0(g[d.ra]); break;
      case 41: /*SLW*/    { const s = g[d.rb] & 0x3F; g[d.ra] = s < 32 ? (g[d.rd] << s) >>> 0 : 0; if (d.rc) this.updateCR0(g[d.ra]); break; }
      case 42: /*SRW*/    { const s = g[d.rb] & 0x3F; g[d.ra] = s < 32 ? (g[d.rd] >>> s) >>> 0 : 0; if (d.rc) this.updateCR0(g[d.ra]); break; }
      case 43: /*SRAW*/   {
        const s = g[d.rb] & 0x3F, sv = g[d.rd] | 0;
        const lost = s >= 32 ? (sv !== 0) : (s > 0 && (sv & ((1 << s) - 1)) !== 0);
        g[d.ra] = s < 32 ? (sv >> s) >>> 0 : (sv < 0 ? 0xFFFFFFFF : 0);
        this.setCA(sv < 0 && lost); if (d.rc) this.updateCR0(g[d.ra]); break;
      }
      case 44: /*SRAWI*/  {
        const sv = g[d.rd] | 0, sh = d.rb;
        g[d.ra] = (sv >> sh) >>> 0;
        this.setCA(sv < 0 && sh > 0 && (sv & ((1 << sh) - 1)) !== 0); if (d.rc) this.updateCR0(g[d.ra]); break;
      }
      case 45: /*RLWINM*/ g[d.ra] = (rotl32(g[d.rd], d.rb) & d.mask) >>> 0; if (d.rc) this.updateCR0(g[d.ra]); break;
      case 46: /*RLWIMI*/ g[d.ra] = ((rotl32(g[d.rd], d.rb) & d.mask) | (g[d.ra] & ~d.mask)) >>> 0; if (d.rc) this.updateCR0(g[d.ra]); break;
      case 47: /*RLWNM*/  g[d.ra] = (rotl32(g[d.rd], g[d.rb] & 0x1F) & d.mask) >>> 0; if (d.rc) this.updateCR0(g[d.ra]); break;
      case 48: /*CMPWI*/  { const a = g[d.ra] | 0, b = d.simm, sh = (7 - (d.rd >>> 2)) * 4; let c = a < b ? 8 : (a > b ? 4 : 2); if (this.xer & 0x80000000) c |= 1; this.cr = ((this.cr & ~(0xF << sh)) | (c << sh)) >>> 0; break; }
      case 49: /*CMPW*/   { const a = g[d.ra] | 0, b = g[d.rb] | 0, sh = (7 - (d.rd >>> 2)) * 4; let c = a < b ? 8 : (a > b ? 4 : 2); if (this.xer & 0x80000000) c |= 1; this.cr = ((this.cr & ~(0xF << sh)) | (c << sh)) >>> 0; break; }
      case 50: /*CMPLWI*/ { const a = g[d.ra] >>> 0, b = d.uimm, sh = (7 - (d.rd >>> 2)) * 4; let c = a < b ? 8 : (a > b ? 4 : 2); if (this.xer & 0x80000000) c |= 1; this.cr = ((this.cr & ~(0xF << sh)) | (c << sh)) >>> 0; break; }
      case 51: /*CMPLW*/  { const a = g[d.ra] >>> 0, b = g[d.rb] >>> 0, sh = (7 - (d.rd >>> 2)) * 4; let c = a < b ? 8 : (a > b ? 4 : 2); if (this.xer & 0x80000000) c |= 1; this.cr = ((this.cr & ~(0xF << sh)) | (c << sh)) >>> 0; break; }
      case 52: /*MFCR*/   g[d.rd] = this.cr; break;
      case 53: /*MCRXR*/  { const sh = (7 - (d.rd >>> 2)) * 4; this.cr = ((this.cr & ~(0xF << sh)) | ((this.xer >>> 28) << sh)) >>> 0; this.xer &= 0x0FFFFFFF; break; }
      case 54: /*MTCRF*/  { const crm = (d.raw >>> 12) & 0xFF; let mask = 0; for (let i = 0; i < 8; i++) if (crm & (1 << (7 - i))) mask |= (0xF << (28 - i * 4)); this.cr = ((this.cr & ~mask) | (g[d.rd] & mask)) >>> 0; break; }
      case 55: /*MCRF*/   { const crfD = d.rd >>> 2, crfS = d.ra >>> 2, val = (this.cr >>> ((7 - crfS) * 4)) & 0xF, sh = (7 - crfD) * 4; this.cr = ((this.cr & ~(0xF << sh)) | (val << sh)) >>> 0; break; }
      case 56: /*CR_OP*/ {
        const bA = (this.cr >>> (31 - d.ra)) & 1, bB = (this.cr >>> (31 - d.rb)) & 1; let res = 0;
        if (d.xo === 257) res = bA & bB; else if (d.xo === 449) res = bA | bB; else if (d.xo === 193) res = bA ^ bB;
        else if (d.xo === 289) res = (bA === bB) ? 1 : 0; else if (d.xo === 33) res = (~(bA | bB)) & 1;
        else if (d.xo === 225) res = (~(bA & bB)) & 1; else if (d.xo === 129) res = bA & (~bB & 1); else if (d.xo === 417) res = bA | (~bB & 1);
        const sh = 31 - d.rd; this.cr = res ? ((this.cr | (1 << sh)) >>> 0) : ((this.cr & ~(1 << sh)) >>> 0); break;
      }
      case 69: /*LWZ*/ {
        const ea = ((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0, p = (ea - MEM1_BASE) >>> 0;
        if (p < MEM1_SIZE && (p & 3) === 0) { const v = mem32[p >>> 2]; g[d.rd] = (((v & 0xFF) << 24) | ((v & 0xFF00) << 8) | ((v >>> 8) & 0xFF00) | (v >>> 24)) >>> 0; }
        else g[d.rd] = this.bus.read32(ea);
        break;
      }
      case 70: /*LWZU*/ {
        const ea = (g[d.ra] + d.simm) >>> 0, p = (ea - MEM1_BASE) >>> 0;
        if (p < MEM1_SIZE && (p & 3) === 0) { const v = mem32[p >>> 2]; g[d.rd] = (((v & 0xFF) << 24) | ((v & 0xFF00) << 8) | ((v >>> 8) & 0xFF00) | (v >>> 24)) >>> 0; }
        else g[d.rd] = this.bus.read32(ea);
        g[d.ra] = ea; break;
      }
      case 71: /*LWZX*/ {
        const ea = ((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0, p = (ea - MEM1_BASE) >>> 0;
        if (p < MEM1_SIZE && (p & 3) === 0) { const v = mem32[p >>> 2]; g[d.rd] = (((v & 0xFF) << 24) | ((v & 0xFF00) << 8) | ((v >>> 8) & 0xFF00) | (v >>> 24)) >>> 0; }
        else g[d.rd] = this.bus.read32(ea);
        break;
      }
      case 72: /*LWZUX*/ { const ea = (g[d.ra] + g[d.rb]) >>> 0; g[d.rd] = this.bus.read32(ea); g[d.ra] = ea; break; }
      case 73: /*LWARX*/ g[d.rd] = this.bus.read32(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0); break;
      case 74: /*LWBRX*/ { const v = this.bus.read32(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0); g[d.rd] = (((v & 0xFF) << 24) | ((v & 0xFF00) << 8) | ((v >>> 8) & 0xFF00) | (v >>> 24)) >>> 0; break; }
      case 75: /*LHBRX*/ { const v = this.bus.read16(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0); g[d.rd] = (((v & 0xFF) << 8) | (v >>> 8)) & 0xFFFF; break; }
      case 57: /*LBZ*/   g[d.rd] = this.bus.read8(((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0); break;
      case 58: /*LBZU*/  { const ea = (g[d.ra] + d.simm) >>> 0; g[d.rd] = this.bus.read8(ea); g[d.ra] = ea; break; }
      case 59: /*LBZX*/  g[d.rd] = this.bus.read8(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0); break;
      case 60: /*LBZUX*/ { const ea = (g[d.ra] + g[d.rb]) >>> 0; g[d.rd] = this.bus.read8(ea); g[d.ra] = ea; break; }
      case 61: /*LHZ*/   g[d.rd] = this.bus.read16(((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0); break;
      case 62: /*LHZU*/  { const ea = (g[d.ra] + d.simm) >>> 0; g[d.rd] = this.bus.read16(ea); g[d.ra] = ea; break; }
      case 63: /*LHZX*/  g[d.rd] = this.bus.read16(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0); break;
      case 64: /*LHZUX*/ { const ea = (g[d.ra] + g[d.rb]) >>> 0; g[d.rd] = this.bus.read16(ea); g[d.ra] = ea; break; }
      case 65: /*LHA*/   g[d.rd] = ((this.bus.read16(((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0) << 16) >> 16) >>> 0; break;
      case 66: /*LHAU*/  { const ea = (g[d.ra] + d.simm) >>> 0; g[d.rd] = ((this.bus.read16(ea) << 16) >> 16) >>> 0; g[d.ra] = ea; break; }
      case 67: /*LHAX*/  g[d.rd] = ((this.bus.read16(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0) << 16) >> 16) >>> 0; break;
      case 68: /*LHAUX*/ { const ea = (g[d.ra] + g[d.rb]) >>> 0; g[d.rd] = ((this.bus.read16(ea) << 16) >> 16) >>> 0; g[d.ra] = ea; break; }
      case 84: /*STW*/ {
        const ea = ((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0, p = (ea - MEM1_BASE) >>> 0;
        if (p < MEM1_SIZE && (p & 3) === 0) { const v = g[d.rd]; mem32[p >>> 2] = (((v & 0xFF) << 24) | ((v & 0xFF00) << 8) | ((v >>> 8) & 0xFF00) | (v >>> 24)) >>> 0; if (p === 0x0500) this.bus.bootActivity.vectorsSet = true; if (this.bus.codePage[p >>> PAGE_SHIFT]) this.bus.codeWrite(p); }
        else this.bus.write32(ea, g[d.rd]);
        break;
      }
      case 85: /*STWU*/ {
        const ea = (g[d.ra] + d.simm) >>> 0, p = (ea - MEM1_BASE) >>> 0;
        if (p < MEM1_SIZE && (p & 3) === 0) { const v = g[d.rd]; mem32[p >>> 2] = (((v & 0xFF) << 24) | ((v & 0xFF00) << 8) | ((v >>> 8) & 0xFF00) | (v >>> 24)) >>> 0; if (this.bus.codePage[p >>> PAGE_SHIFT]) this.bus.codeWrite(p); }
        else this.bus.write32(ea, g[d.rd]);
        g[d.ra] = ea; break;
      }
      case 86: /*STWX*/ {
        const ea = ((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0, p = (ea - MEM1_BASE) >>> 0;
        if (p < MEM1_SIZE && (p & 3) === 0) { const v = g[d.rd]; mem32[p >>> 2] = (((v & 0xFF) << 24) | ((v & 0xFF00) << 8) | ((v >>> 8) & 0xFF00) | (v >>> 24)) >>> 0; if (this.bus.codePage[p >>> PAGE_SHIFT]) this.bus.codeWrite(p); }
        else this.bus.write32(ea, g[d.rd]);
        break;
      }
      case 87: /*STWUX*/ { const ea = (g[d.ra] + g[d.rb]) >>> 0; this.bus.write32(ea, g[d.rd]); g[d.ra] = ea; break; }
      case 76: /*STB*/   this.bus.write8(((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0, g[d.rd]); break;
      case 77: /*STBU*/  { const ea = (g[d.ra] + d.simm) >>> 0; this.bus.write8(ea, g[d.rd]); g[d.ra] = ea; break; }
      case 78: /*STBX*/  this.bus.write8(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0, g[d.rd]); break;
      case 79: /*STBUX*/ { const ea = (g[d.ra] + g[d.rb]) >>> 0; this.bus.write8(ea, g[d.rd]); g[d.ra] = ea; break; }
      case 80: /*STH*/   this.bus.write16(((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0, g[d.rd]); break;
      case 81: /*STHU*/  { const ea = (g[d.ra] + d.simm) >>> 0; this.bus.write16(ea, g[d.rd]); g[d.ra] = ea; break; }
      case 82: /*STHX*/  this.bus.write16(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0, g[d.rd]); break;
      case 83: /*STHUX*/ { const ea = (g[d.ra] + g[d.rb]) >>> 0; this.bus.write16(ea, g[d.rd]); g[d.ra] = ea; break; }
      case 88: /*STWBRX*/{ const v = g[d.rd]; this.bus.write32(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0, (((v & 0xFF) << 24) | ((v & 0xFF00) << 8) | ((v >>> 8) & 0xFF00) | (v >>> 24)) >>> 0); break; }
      case 89: /*STHBRX*/{ const v = g[d.rd]; this.bus.write16(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0, (((v & 0xFF) << 8) | ((v >>> 8) & 0xFF))); break; }
      case 90: /*STWCX*/ { this.bus.write32(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0, g[d.rd]); this.cr = ((this.cr & 0x0FFFFFFF) | ((2 | ((this.xer >>> 31) & 1)) << 28)) >>> 0; break; }
      case 91: /*LMW*/   { let ea = ((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0; for (let r = d.rd; r < 32; r++, ea = (ea + 4) >>> 0) g[r] = this.bus.read32(ea); break; }
      case 92: /*STMW*/  { let ea = ((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0; for (let r = d.rd; r < 32; r++, ea = (ea + 4) >>> 0) this.bus.write32(ea, g[r]); break; }
      case 93: /*DCBZ*/  { const ea = (((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) & ~31) >>> 0; for (let i = 0; i < 32; i += 4) this.bus.write32((ea + i) >>> 0, 0); break; }
      // lfs* rellena ps0 y ps1 (comportamiento Gekko)
      case 107: /*LFS*/   f[d.rd] = this.ps1[d.rd] = this.readF32Mem(((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0); break;
      case 108: /*LFSU*/  { const ea = (g[d.ra] + d.simm) >>> 0; f[d.rd] = this.ps1[d.rd] = this.readF32Mem(ea); g[d.ra] = ea; break; }
      case 109: /*LFSX*/  f[d.rd] = this.ps1[d.rd] = this.readF32Mem(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0); break;
      case 110: /*LFSUX*/ { const ea = (g[d.ra] + g[d.rb]) >>> 0; f[d.rd] = this.ps1[d.rd] = this.readF32Mem(ea); g[d.ra] = ea; break; }
      case 111: /*LFD*/   f[d.rd] = this.readF64Mem(((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0); break;
      case 112: /*LFDU*/  { const ea = (g[d.ra] + d.simm) >>> 0; f[d.rd] = this.readF64Mem(ea); g[d.ra] = ea; break; }
      case 113: /*LFDX*/  f[d.rd] = this.readF64Mem(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0); break;
      case 114: /*LFDUX*/ { const ea = (g[d.ra] + g[d.rb]) >>> 0; f[d.rd] = this.readF64Mem(ea); g[d.ra] = ea; break; }
      case 115: /*STFS*/  this.writeF32Mem(((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0, f[d.rd]); break;
      case 116: /*STFSU*/ { const ea = (g[d.ra] + d.simm) >>> 0; this.writeF32Mem(ea, f[d.rd]); g[d.ra] = ea; break; }
      case 117: /*STFSX*/ this.writeF32Mem(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0, f[d.rd]); break;
      case 118: /*STFSUX*/{ const ea = (g[d.ra] + g[d.rb]) >>> 0; this.writeF32Mem(ea, f[d.rd]); g[d.ra] = ea; break; }
      case 119: /*STFD*/  this.writeF64Mem(((d.ra === 0 ? 0 : g[d.ra]) + d.simm) >>> 0, f[d.rd]); break;
      case 120: /*STFDU*/ { const ea = (g[d.ra] + d.simm) >>> 0; this.writeF64Mem(ea, f[d.rd]); g[d.ra] = ea; break; }
      case 121: /*STFDX*/ this.writeF64Mem(((d.ra === 0 ? 0 : g[d.ra]) + g[d.rb]) >>> 0, f[d.rd]); break;
      case 122: /*STFDUX*/{ const ea = (g[d.ra] + g[d.rb]) >>> 0; this.writeF64Mem(ea, f[d.rd]); g[d.ra] = ea; break; }
      case 123: /*FPU_S*/ {
        // Operaciones single: el resultado va a ps0 y ps1
        const xo5 = d.xo & 0x1F, a = f[d.ra], b = f[d.rb], c = f[d.mb];
        let r;
        if (xo5 === 21) r = a + b; else if (xo5 === 20) r = a - b;
        else if (xo5 === 25) r = a * c; else if (xo5 === 18) r = a / b;
        else if (xo5 === 24) r = 1.0 / b; else if (xo5 === 22) r = Math.sqrt(b);
        else if (xo5 === 29) r = a * c + b; else if (xo5 === 28) r = a * c - b;
        else if (xo5 === 31) r = -(a * c + b); else if (xo5 === 30) r = -(a * c - b);
        else break;
        f[d.rd] = this.ps1[d.rd] = Math.fround(r);
        break;
      }
      case 124: /*FPU_D*/ {
        const xo5 = d.xo & 0x1F;
        if (d.xo === 72) f[d.rd] = f[d.rb]; else if (d.xo === 40) f[d.rd] = -f[d.rb];
        else if (d.xo === 264) f[d.rd] = Math.abs(f[d.rb]); else if (d.xo === 136) f[d.rd] = -Math.abs(f[d.rb]);
        else if (d.xo === 12) f[d.rd] = this.ps1[d.rd] = Math.fround(f[d.rb]);
        else if (d.xo === 14 || d.xo === 15) {
          const x = f[d.rb];
          let v = d.xo === 15 ? Math.trunc(x) : Math.round(x);
          if (d.xo === 14 && Math.abs(x % 1) === 0.5 && (v % 2) !== 0) v -= 1; // redondeo a par
          const iv = Number.isNaN(v) ? -2147483648 : (v > 2147483647 ? 2147483647 : (v < -2147483648 ? -2147483648 : v));
          this.fView.setUint32(0, 0x43300000, false); this.fView.setInt32(4, iv, false);
          f[d.rd] = this.fView.getFloat64(0, false);
        }
        else if (d.xo === 0 || d.xo === 32) {
          const a = f[d.ra], b = f[d.rb], c = (Number.isNaN(a) || Number.isNaN(b)) ? 1 : (a < b ? 8 : (a > b ? 4 : 2));
          const sh = (7 - (d.rd >>> 2)) * 4; this.cr = ((this.cr & ~(0xF << sh)) | (c << sh)) >>> 0;
        }
        else if (d.xo === 583) { this.fView.setUint32(0, 0, false); this.fView.setUint32(4, this.fpscr, false); f[d.rd] = this.fView.getFloat64(0, false); }
        else if (d.xo === 711) { this.fView.setFloat64(0, f[d.rb], false); this.fpscr = this.fView.getUint32(4, false); }
        else if (xo5 === 21) f[d.rd] = f[d.ra] + f[d.rb]; else if (xo5 === 20) f[d.rd] = f[d.ra] - f[d.rb];
        else if (xo5 === 25) f[d.rd] = f[d.ra] * f[d.mb]; else if (xo5 === 18) f[d.rd] = f[d.ra] / f[d.rb];
        else if (xo5 === 22) f[d.rd] = Math.sqrt(f[d.rb]); else if (xo5 === 26) f[d.rd] = 1.0 / Math.sqrt(f[d.rb]);
        else if (xo5 === 29) f[d.rd] = f[d.ra] * f[d.mb] + f[d.rb]; else if (xo5 === 28) f[d.rd] = f[d.ra] * f[d.mb] - f[d.rb];
        else if (xo5 === 31) f[d.rd] = -(f[d.ra] * f[d.mb] + f[d.rb]); else if (xo5 === 30) f[d.rd] = -(f[d.ra] * f[d.mb] - f[d.rb]);
        else if (xo5 === 23) f[d.rd] = (f[d.ra] >= 0) ? f[d.mb] : f[d.rb];
        break;
      }
      case 94: /*B*/ {
        if (d.lk) this.lr = (d.pc + 4) >>> 0;
        let t = d.aa ? (d.branchImm >>> 0) : ((d.pc + d.branchImm) >>> 0);
        if (!this.isCodeAddr(t)) { this.hleLog.push("B bloq " + hex32(t)); t = this.safeRecoverPc(0); if (!t) t = (d.pc + 4) >>> 0; }
        npc = t;
        break;
      }
      case 95: /*BC*/ {
        if (d.lk) this.lr = (d.pc + 4) >>> 0;
        // Avance rápido de bucles DCFlushRange/ICInvalidateRange (bdnz sobre dcbf/dcbi/icbi + addi).
        // SOLO si el cuerpo no hace nada más: un bucle de memset/memcpy se ejecuta de verdad.
        const bo = d.rd;
        const target = d.aa ? (d.branchImm >>> 0) : ((d.pc + d.branchImm) >>> 0);
        if ((bo & 0x16) === 0x10 && !d.aa && d.branchImm < 0 && d.branchImm >= -64 && this.ctr > 64) {
          const ff = this.analyzeCacheLoop(d, target);
          if (ff) {
            const k = (this.ctr - 1) >>> 0; // iteraciones restantes del cuerpo
            for (const [r, s] of ff.addis) {
              const start = g[r] >>> 0, end = (start + s * k) >>> 0;
              if (ff.icbi) { const a = Math.min(start, end) & 0x01FFFFFF; this.bus.notifyRange(a, Math.min(Math.abs(s * k) + 32, MEM1_SIZE - a)); }
              g[r] = end;
            }
            this.ctr = 0;
            this.advance(k * (ff.len + 1));
            npc = (d.pc + 4) >>> 0;
            break;
          }
        }
        if (this.branchCondOk(d.rd, d.ra)) {
          if (!this.isCodeAddr(target)) {
            this.hleLog.push("BC basura " + hex32(target));
            const r = this.safeRecoverPc(0);
            npc = r ? r : ((d.pc + 4) >>> 0);
          } else {
            npc = target;
            // Bucle de espera ocioso (p. ej. el idle del OS: lwz/cmpwi/beq): saltar hasta el próximo evento
            if (target < d.pc && d.pc - target <= 64 && this.analyzeIdleLoop(d, target)) this.idleHit = true;
          }
        }
        break;
      }
      case 96: /*BCLR*/ {
        let t = (this.lr & ~3) >>> 0;
        if (d.lk) this.lr = (d.pc + 4) >>> 0;
        if (this.branchCondOk(d.rd, d.ra)) {
          if (!this.isCodeAddr(t)) {
            this.hleLog.push("BLR basura LR=" + hex32(this.lr));
            t = this.safeRecoverPc(this.srr0);
            if (!t) t = (d.pc + 4) >>> 0;
          }
          npc = t;
        }
        break;
      }
      case 97: /*BCCTR*/ {
        let t = (this.ctr & ~3) >>> 0;
        if (d.lk) this.lr = (d.pc + 4) >>> 0;
        if (this.branchCondOk(d.rd, d.ra)) {
          if (!this.isCodeAddr(t)) {
            this.hleLog.push("BCTR basura CTR=" + hex32(this.ctr));
            t = this.safeRecoverPc(this.lr);
            if (!t) t = (d.pc + 4) >>> 0;
          }
          npc = t;
        }
        break;
      }
      case 98: /*MFSPR*/ {
        const spr = d.ra | (d.rb << 5);
        if (spr === 1) g[d.rd] = this.xer; else if (spr === 8) g[d.rd] = this.lr; else if (spr === 9) g[d.rd] = this.ctr;
        else if (spr === 22) g[d.rd] = this.dec; else if (spr === 26) g[d.rd] = this.srr0; else if (spr === 27) g[d.rd] = this.srr1;
        else if (spr >= 272 && spr <= 275) g[d.rd] = this.sprg[spr - 272]; else if (spr === 287) g[d.rd] = 0x00083214;
        else if (spr >= 912 && spr <= 919) g[d.rd] = this.gqr[spr - 912]; else if (spr === 920) g[d.rd] = this.hid2;
        else if (spr === 921) g[d.rd] = this.wpar; else if (spr === 1008) g[d.rd] = this.hid0; else if (spr === 1017) g[d.rd] = this.l2cr;
        else if (spr === 268) g[d.rd] = this.tb >>> 0; else if (spr === 269) g[d.rd] = (this.tb / 0x100000000) >>> 0;
        else g[d.rd] = this.sprMisc[spr & 1023];
        break;
      }
      case 99: /*MTSPR*/ {
        const spr = d.ra | (d.rb << 5);
        if (spr === 1) this.xer = g[d.rd]; else if (spr === 8) this.lr = g[d.rd]; else if (spr === 9) this.ctr = g[d.rd];
        else if (spr === 22) { this.dec = g[d.rd]; this.decPending = false; }
        else if (spr === 26) this.srr0 = g[d.rd]; else if (spr === 27) this.srr1 = g[d.rd];
        else if (spr >= 272 && spr <= 275) this.sprg[spr - 272] = g[d.rd]; else if (spr >= 912 && spr <= 919) this.gqr[spr - 912] = g[d.rd];
        else if (spr === 920) this.hid2 = g[d.rd]; else if (spr === 921) this.wpar = g[d.rd];
        else if (spr === 1008) this.hid0 = g[d.rd]; else if (spr === 1017) this.l2cr = g[d.rd];
        else if (spr === 284) this.tb = Math.floor(this.tb / 0x100000000) * 0x100000000 + g[d.rd];
        else if (spr === 285) this.tb = g[d.rd] * 0x100000000 + (this.tb % 0x100000000);
        else if (spr === 923) { this.sprMisc[923] = g[d.rd]; this.lockedCacheDma(); }
        else this.sprMisc[spr & 1023] = g[d.rd];
        break;
      }
      case 100: /*MFTB*/  { const tbr = d.ra | (d.rb << 5); g[d.rd] = (tbr === 269) ? ((this.tb / 0x100000000) >>> 0) : (this.tb >>> 0); break; }
      case 101: /*MFMSR*/ g[d.rd] = this.msr; break;
      case 102: /*MTMSR*/ { const was = this.msr; this.msr = g[d.rd]; if ((this.msr & ~was) & 0x8000) this.eeRaised = true; break; }
      case 103: /*MFSR*/  g[d.rd] = this.sr[d.ra & 15]; break;
      case 104: /*MTSR*/  this.sr[d.ra & 15] = g[d.rd]; break;
      case 105: /*RFI*/ {
        if (this.srr1 & 0x8000) this.eeRaised = true;
        this.msr = this.srr1;
        let t = this.srr0 >>> 0;
        if (!this.isCodeAddr(t)) {
          this.hleLog.push("RFI basura SRR0=" + hex32(t));
          t = this.safeRecoverPc(this.lr);
          if (!t) t = (d.pc + 4) >>> 0;
        }
        npc = t;
        break;
      }
      case 106: /*SC*/ {
        // System call. Real OS installs a handler at 0x80000C00.
        // If the vector is empty / invalid (common early or if apploader skipped it),
        // HLE the syscall as a no-op return so the game does not jump into zeros and die.
        const vec = this.bus.read32(0x80000C00) >>> 0;
        if (vec === 0 || vec === 0xFFFFFFFF) {
          this.hleLog.push("SC HLE @ " + hex32(d.pc) + " (vector vacío)");
          npc = (d.pc + 4) >>> 0; // return to next instruction
        } else {
          this.srr0 = (d.pc + 4) >>> 0;
          this.srr1 = (this.msr & 0x87C0FFFF) >>> 0;
          this.msr = (this.msr & ~0x8000) >>> 0;
          npc = 0x80000C00;
        }
        break;
      }
      case 0: /*ILLEGAL*/
      default:
        if (d.raw === 0) {
          // Alignment padding between functions: skip a few zeros as NOP
          this._zeroRun = (this._zeroRun || 0) + 1;
          if (this._zeroRun <= 16) {
            npc = (d.pc + 4) >>> 0;
            break;
          }
          this._zeroRun = 0;
          const rec = this.safeRecoverPc(this.lr);
          if (rec && rec !== (d.pc >>> 0)) {
            this.hleLog.push("zero-pad @ " + hex32(d.pc) + " → " + hex32(rec));
            npc = rec;
            break;
          }
          // Last resort: return via LR if aligned
          if (this.isCodeAddr(this.lr)) {
            npc = (this.lr & ~3) >>> 0;
            break;
          }
          this.halted = true;
          this.haltReason = "Bloque de ceros en " + hex32(d.pc) + " (LR=" + hex32(this.lr) + ")";
        } else {
          this._zeroRun = 0;
          this._illRun = (this._illRun || 0) + 1;
          const rec = this.safeRecoverPc(this.lr);
          if (rec && this._illRun < 32) {
            this.hleLog.push("ill " + hex32(d.raw) + " @ " + hex32(d.pc) + " → " + hex32(rec));
            npc = rec;
            break;
          }
          this.halted = true;
          this.haltReason = "Opcode no soportado " + hex32(d.raw) + " (op=" + d.op + ") en " + hex32(d.pc);
        }
        this.hleLog.push(this.haltReason);
        npc = d.pc;
        break;
    }
    this.pc = npc;
  }

  stepInstruction() {
    if (this.halted) return;
    this.execDecoded(this.decode(this.pc, this.bus.read32(this.pc)));
    this.advance(1);
  }
  stepBlock() {
    if (this.halted) return;
    const blk = this.getOrCompileBlock(this.pc);
    if (blk.fp && !(this.msr & 0x2000)) { this.advance(this.fpuGate(blk)); return; }
    let i = 0;
    for (const n = blk.length; i < n; i++) {
      if (this.halted) break;
      const d = blk[i];
      this.execDecoded(d);
      if (d.isTerm && this.pc !== ((d.pc + 4) >>> 0)) { i++; break; }   // salida intermedia del superbloque
    }
    this.advance(i);
  }

  /* DMA de la caché bloqueada (DMA_U = SPR 922, DMA_L = SPR 923). Lo usan los decodificadores de vídeo THP
   * y muchas rutinas de copia rápida: mueve líneas de 32 bytes entre RAM y la caché bloqueada (0xE0000000). */
  lockedCacheDma() {
    const u = this.sprMisc[922] >>> 0, l = this.sprMisc[923] >>> 0;
    if (!(l & 2)) return;                                   // DMA_T
    let lines = ((u & 0x1F) << 2) | ((l >>> 2) & 3);
    if (lines === 0) lines = 128;
    const mem = (u & 0x01FFFFE0) >>> 0, lc = (l & 0x3FE0) >>> 0, len = Math.min(lines * 32, 0x4000 - lc);
    const bus = this.bus;
    if (mem + len <= MEM1_SIZE && len > 0) {
      if (l & 0x10) bus.lc8.set(bus.mem8.subarray(mem, mem + len), lc);        // RAM → caché
      else { bus.mem8.set(bus.lc8.subarray(lc, lc + len), mem); bus.notifyRange(mem, len); } // caché → RAM
    }
    this.sprMisc[923] = (l & ~2) >>> 0;                    // transferencia terminada
  }

  /* Toma una excepción externa/decrementador si MSR[EE] y hay algo pendiente. */
  checkInterrupts() {
    if (!(this.msr & 0x8000)) return false;
    const regs = this.bus.regs;
    const pending = (regs.pi_intsr & regs.pi_intmr & 0xFFFF) >>> 0;
    if (pending && this.bus.read32(0x80000500) !== 0) {
      this.takeException(0x80000500);
      return true;
    }
    if (this.decPending && this.bus.read32(0x80000900) !== 0) {
      this.decPending = false;
      this.takeException(0x80000900);
      return true;
    }
    return false;
  }
  takeException(vector) {
    this.srr0 = this.pc >>> 0; this.srr1 = (this.msr & 0x87C0FFFF) >>> 0;
    // Al entrar en una excepción el procesador apaga EE, PR, FP, FE0/FE1, SE y BE. FP importa: el sistema del juego
    // guarda los registros de coma flotante de forma perezosa (ver fpuUnavailable).
    this.msr = (this.msr & ~0x0000EF00) >>> 0; this.pc = vector; this.npc = (vector + 4) >>> 0;
    this.irqCount++;
  }
  /* Bloque con instrucciones de coma flotante y MSR[FP] apagado → excepción 0x800 "FPU no disponible". El sistema
   * operativo de GameCube cambia de hilo con FP apagado y, en esta excepción, guarda los registros FP del hilo
   * anterior y carga los del actual. Sin ella todos los hilos compartían los mismos registros FP y una interrupción a
   * mitad de un cálculo lo estropeaba (RE4 acababa con infinitos y un hilo girando sin fin).
   * La excepción salta en la primera instrucción de coma flotante, con SRR0 apuntando a ella, como en el hardware;
   * las anteriores del bloque se ejecutan antes en el intérprete. Si una de ellas cambia el contexto del hilo
   * (OSSetCurrentContext), el manejador tiene que ver ya el contexto nuevo para dar los registros FP al hilo
   * correcto: con la excepción al inicio de un bloque largo, Sunshine llegó a esperar para siempre un mail del DSP.
   * Devuelve las instrucciones ejecutadas. */
  fpuGate(blk) {
    const at = blk.fpAt;
    for (let i = 0; i < at; i++) {
      const d = blk[i];
      this.execDecoded(d);
      if (this.halted || this.pc !== blk[i + 1].pc) return i + 1;    // salió del bloque antes de llegar
    }
    this.fpuUnavailable();                 // excepción (o, sin manejador instalado, enciende FP y sigue desde aquí)
    return at;
  }
  /* Sin manejador instalado (vector 0x800 vacío) no se lanza: solo se enciende FP. */
  fpuUnavailable() {
    if (this.bus.read32(0x80000800) === 0) { this.msr = (this.msr | 0x2000) >>> 0; return false; }
    this.takeException(0x80000800);
    this.fpuExceptions = (this.fpuExceptions || 0) + 1;
    return true;
  }

  /* Ejecuta bloques hasta agotar el presupuesto de tiempo (ms) o un tope de instrucciones. */
  runTimeBudget(budgetMs, maxInsns = Infinity) {
    const deadline = performance.now() + budgetMs, stopAt = this.totalInsns + maxInsns;
    // Eventos e interrupciones se miran cada CHECK instrucciones (~2 µs del Gekko: latencia invisible para los juegos)
    // y el reloj del navegador cada 8 de esas: performance.now() a millones de llamadas por segundo costaba un 10 %.
    const CHECK = 1024, bus = this.bus;
    let checkCtr = 0, nowCtr = 0;
    if (this.hleLog.length > 40) this.hleLog.splice(0, this.hleLog.length - 20);
    const tags = this.blockTags, objs = this.blockObjs, gen = this.bus.pageGen, fns = this.blockFn, wj = this.wasmJit;
    this.discWait = false;
    if (wj) wj.flush();                                     // los bloques que quedaron en cola, a compilar (asíncrono)
    while (!this.halted) {
      const pcCheck = this.pc >>> 0;
      // Camino rápido: bloque ya en caché y válido (un PC en caché siempre es código ejecutable)
      let blk = null;
      if (tags[(pcCheck >>> 2) & BLOCK_CACHE_MASK] === pcCheck && pcCheck !== 0x80000500) {
        const bo = objs[(pcCheck >>> 2) & BLOCK_CACHE_MASK];
        if (gen[bo.p0] === bo.g0 && gen[bo.p1] === bo.g1) {
          blk = bo.insns; this._vecStuck = 0; this.cacheHits++;
          if (blk.jit && fns[(pcCheck >>> 2) & BLOCK_CACHE_MASK] === null) fns[(pcCheck >>> 2) & BLOCK_CACHE_MASK] = blk.jit;
        }
      }
      if (blk === null) {
      // Stuck in external IRQ vector with nothing useful pending → resume
      if (pcCheck === 0x80000500) {
        this._vecStuck = (this._vecStuck || 0) + 1;
        if (this._vecStuck > 64) {
          this.bus.regs.pi_intsr &= ~0x700; // drop PE+VI
          for (const off of [0x18, 0x1A, 0x1C, 0x1E]) this.bus.regs.vi[off] &= ~0x8000;
          const resume = this.isCodeAddr(this.srr0) ? (this.srr0 >>> 0) : (this.isCodeAddr(this.lr) ? (this.lr >>> 0) : 0);
          if (resume) {
            this.msr = this.srr1 || this.msr;
            this.pc = resume; this.npc = (resume + 4) >>> 0;
            this._vecStuck = 0;
            this.hleLog.push("IRQ vector stuck → force RFI to " + hex32(resume));
            continue;
          }
        }
      } else {
        this._vecStuck = 0;
      }
      if (!this.isCodeAddr(pcCheck)) {
        const recover = this.safeRecoverPc(this.srr0);
        if (recover && recover !== pcCheck) {
          this.hleLog.push("PC basura " + hex32(pcCheck) + " → recovery " + hex32(recover) +
            " (LR=" + hex32(this.lr) + " SRR0=" + hex32(this.srr0) + ")");
          this.pc = recover;
          this.npc = (recover + 4) >>> 0;
          continue;
        }
        this.halted = true;
        this.haltReason = "PC inválido " + hex32(pcCheck) + " sin recovery. LR=" + hex32(this.lr) + " SRR0=" + hex32(this.srr0);
        return;
      }
      blk = this.getOrCompileBlock(this.pc);
      }
      let i = 0;
      if (blk.fp && !(this.msr & 0x2000)) i = this.fpuGate(blk);
      else if (blk.jit) {
        // Los bloques del JIT nunca contienen palabras a cero ni ilegales: cortan las rachas que vigila el intérprete
        this._zeroRun = 0; this._illRun = 0;
        const lim = Math.min(CHECK - checkCtr, bus.nextEventAt - this.totalInsns);   // sin pasarse del siguiente campo de vídeo
        this.jitLim = lim;                                  // los bloques Wasm se encadenan solos hasta aquí
        i = blk.jit(this);
        // Encadenado: si el siguiente bloque ya está compilado y no hay nada que atender, se ejecuta sin
        // volver a pasar por la recuperación de PC, el vector de IRQ ni la compilación. El reloj se adelanta
        // de una vez al salir (como mucho 256 instrucciones de retraso, lo mismo que la comprobación de eventos).
        let acc = 0;
        while (acc + i < lim && !this.halted && !this.idleHit && !this.eeRaised) {
          const npc = this.pc >>> 0, slot = (npc >>> 2) & BLOCK_CACHE_MASK, nf = fns[slot];
          if (nf === null || tags[slot] !== npc || npc === 0x80000500 || !(this.msr & 0x2000)) break;
          acc += i;
          this.jitLim = lim - acc;
          i = nf(this);
        }
        if (acc) { this.advance(acc); checkCtr += acc; }
      } else {
        if (blk.jit === undefined && this.jitEnabled && ++blk.hits >= JIT_HOT_THRESHOLD) {
          blk.jit = jitCompileBlock(this, blk) || false;
          if (blk.jit) {
            this.jitBlocks++; fns[(pcCheck >>> 2) & BLOCK_CACHE_MASK] = blk.jit;
            if (wj) wj.enqueue(blk, (pcCheck >>> 2) & BLOCK_CACHE_MASK);
          }
        }
        for (const n = blk.length; i < n; i++) {
          if (this.halted) break;
          const d = blk[i];
          this.execDecoded(d);
          if (d.isTerm && this.pc !== ((d.pc + 4) >>> 0)) { i++; break; }   // salida intermedia del superbloque
        }
      }
      this.advance(i);
      if (this.halted) return;
      // MSR[EE] acaba de activarse (mtmsr/rfi): una interrupción pendiente se toma inmediatamente, como en el hardware
      if (this.eeRaised) { this.eeRaised = false; this.checkInterrupts(); }
      if (this.idleHit) {
        this.idleHit = false;
        // Esperando al DVD (lectura asíncrona del archivo): devolver el control para que termine
        if (this.bus.diBusy > 0) { this.discWait = true; break; }
        this.skipIdle();
        checkCtr = CHECK; nowCtr = 7;
      }
      checkCtr += i;
      // Interrupciones, eventos de VI/audio y FIFO de GX cada CHECK instrucciones (o al llegar el siguiente campo)
      if (checkCtr >= CHECK || this.totalInsns >= bus.nextEventAt) {
        checkCtr = 0;
        bus.checkEvents(this.totalInsns);
        if (bus.gxWgpPos > 0 && bus.gx) bus.gx.processWgpFifo();
        this.checkInterrupts();
        if (this.totalInsns >= stopAt) break;
        if (++nowCtr >= 8) { nowCtr = 0; if (performance.now() >= deadline) break; }
      }
    }
  }

  /* ¿El bucle [target, branch] solo lee memoria y compara? Entonces no puede salir hasta que algo externo
   * (interrupción, DMA) cambie la memoria: es seguro adelantar el reloj hasta el siguiente evento. */
  analyzeIdleLoop(br, target) {
    if (!(this.msr & 0x8000)) return false;          // sin interrupciones nada puede sacarlo del bucle salvo un DMA
    if (br._idle === undefined) br._idle = this.idleLoopLoads(br, target);
    if (!br._idle) return false;
    // Solo si lee RAM: un registro de hardware (contador de audio, VI…) cambia con el tiempo y debe sondearse de verdad
    for (const d of br._idle) {
      const ea = ((d.ra ? this.gpr[d.ra] : 0) + d.simm) >>> 0;
      if (ea >= 0xC8000000) return false;
    }
    return true;
  }
  /* Recorre una iteración del bucle (siguiendo un `bl` a una función hoja corta) y comprueba que sea idempotente:
   * solo cargas, comparaciones y aritmética simple, sin escrituras en memoria ni dependencias entre iteraciones
   * (ningún registro se lee antes de escribirse si el propio bucle lo modifica). Devuelve las cargas o null. */
  idleLoopLoads(br, target) {
    const loads = [], readFirst = new Set(), written = new Set();
    const use = r => { if (!written.has(r)) readFirst.add(r); };
    const def = r => written.add(r);
    let a = target >>> 0, ret = 0, steps = 0;
    while (steps++ < 48) {
      if (a === br.pc && !ret) break;
      const d = this.decode(a, this.bus.read32(a)), k = d.kind;
      let next = (a + 4) >>> 0;
      switch (k) {
        case OP.LWZ: case OP.LBZ: case OP.LHZ: case OP.LHA:
          if (d.ra) use(d.ra);
          if (d.ra && written.has(d.ra)) return null;           // puntero calculado dentro del bucle
          loads.push(d); def(d.rd); break;
        case OP.CMPWI: case OP.CMPLWI: use(d.ra); break;
        case OP.CMPW: case OP.CMPLW: use(d.ra); use(d.rb); break;
        case OP.ANDI: case OP.RLWINM: case OP.EXTSB: case OP.EXTSH: case OP.ORI: use(d.rd); def(d.ra); break;
        case OP.OR: case OP.AND: use(d.rd); use(d.rb); def(d.ra); break;
        case OP.ADDI: case OP.ADDIS: if (d.ra) use(d.ra); def(d.rd); break;
        case OP.NOP: break;
        case OP.B:
          if (d.aa) return null;
          if (d.lk) { if (ret) return null; ret = next; }        // un único nivel de llamada
          next = (a + d.branchImm) >>> 0; break;
        case OP.BCLR:
          if (!ret || d.rd !== 20) return null;                  // solo blr incondicional de la función hoja
          next = ret; ret = 0; break;
        default: return null;
      }
      a = next;
    }
    if (a !== br.pc || ret) return null;
    for (const r of readFirst) if (written.has(r)) return null;
    return loads.length ? loads : null;
  }
  /* Adelanta el reloj emulado hasta el próximo evento (campo de vídeo, DMA de audio) o el vencimiento del decrementador. */
  skipIdle() {
    let delta = this.bus.nextEventAt - this.totalInsns;
    if (!(this.dec & 0x80000000)) delta = Math.min(delta, (this.dec + 1) * TB_DIVIDER);
    delta = Math.ceil(delta);
    if (delta > 0) { this.advance(delta); this.idleInsns += delta; }
  }

  /* ¿El cuerpo del bucle [target, branch) es solo dcbf/dcbst/dcbi/dcbt/icbi/sync + addi rX,rX,imm? */
  analyzeCacheLoop(br, target) {
    if (br._ff !== undefined) return br._ff;
    let ok = true, icbi = false; const addis = [];
    const len = ((br.pc - target) >>> 2);
    for (let a = target; a !== br.pc && ok; a = (a + 4) >>> 0) {
      const d = this.decode(a, this.bus.read32(a));
      if (d.kind === OP.ICBI) icbi = true;
      else if (d.kind === OP.ADDI && d.rd === d.ra && d.ra !== 0) addis.push([d.rd, d.simm]);
      else if (!(d.kind === OP.NOP && (d.op === 31 || d.op === 19))) ok = false;
    }
    br._ff = (ok && addis.length > 0) ? { addis, icbi, len } : null;
    return br._ff;
  }

  /* ---------------- Paired singles ---------------- */
  psqLoad(fd, ea, w, i) {
    const gqr = this.gqr[i], type = (gqr >>> 16) & 7, scale = GQR_DEQUANT[(gqr >>> 24) & 0x3F];
    // Camino rápido para enteros cuantizados (u8/s8/u16/s16) en MEM1 o en la caché bloqueada
    if (type >= 4) {
      let m = null, p = (ea - 0x80000000) >>> 0;
      if (p <= MEM1_SIZE - 4) m = this.bus.mem8;
      else if (((ea & 0xFFFFC000) >>> 0) === 0xE0000000 && (ea & 0x3FFF) <= 0x3FFC) { m = this.bus.lc8; p = ea & 0x3FFF; }
      if (m !== null) {
        let a, b;
        if (type === 4) { a = m[p]; b = m[p + 1]; }
        else if (type === 6) { a = (m[p] << 24) >> 24; b = (m[p + 1] << 24) >> 24; }
        else if (type === 5) { a = (m[p] << 8) | m[p + 1]; b = (m[p + 2] << 8) | m[p + 3]; }
        else { a = (((m[p] << 8) | m[p + 1]) << 16) >> 16; b = (((m[p + 2] << 8) | m[p + 3]) << 16) >> 16; }
        this.fpr[fd] = Math.fround(a * scale);
        this.ps1[fd] = w ? 1.0 : Math.fround(b * scale);
        return;
      }
    }
    const size = type === 4 || type === 6 ? 1 : (type === 5 || type === 7 ? 2 : 4);
    this.fpr[fd] = Math.fround(this.psqRead(ea, type, scale));
    this.ps1[fd] = w ? 1.0 : Math.fround(this.psqRead((ea + size) >>> 0, type, scale));
  }
  psqRead(addr, type, scale) {
    switch (type) {
      case 4: return this.bus.read8(addr) * scale;
      case 5: return this.bus.read16(addr) * scale;
      case 6: return ((this.bus.read8(addr) << 24) >> 24) * scale;
      case 7: return ((this.bus.read16(addr) << 16) >> 16) * scale;
      default: return this.readF32Mem(addr);
    }
  }
  psqStore(fs, ea, w, i) {
    const gqr = this.gqr[i], type = gqr & 7, scale = GQR_QUANT[(gqr >>> 8) & 0x3F];
    const size = type === 4 || type === 6 ? 1 : (type === 5 || type === 7 ? 2 : 4);
    this.psqWrite(ea, this.fpr[fs], type, scale);
    if (!w) this.psqWrite((ea + size) >>> 0, this.ps1[fs], type, scale);
  }
  psqWrite(addr, v, type, scale) {
    if (type < 4) { this.writeF32Mem(addr, v); return; }
    let q = Math.trunc(v * scale);
    if (q !== q) q = 0;
    if (type === 4) this.bus.write8(addr, q < 0 ? 0 : (q > 255 ? 255 : q));
    else if (type === 5) this.bus.write16(addr, q < 0 ? 0 : (q > 65535 ? 65535 : q));
    else if (type === 6) this.bus.write8(addr, (q < -128 ? -128 : (q > 127 ? 127 : q)) & 0xFF);
    else this.bus.write16(addr, (q < -32768 ? -32768 : (q > 32767 ? 32767 : q)) & 0xFFFF);
  }
  execPairedSingle(d) {
    const f = this.fpr, p = this.ps1, g = this.gpr, D = d.rd, A = d.ra, B = d.rb, C = d.mb;
    const xo6 = (d.raw >>> 1) & 0x3F, xo5 = (d.raw >>> 1) & 0x1F, xo10 = d.xo;
    // psq_lx / psq_stx / psq_lux / psq_stux
    if (xo6 === 6 || xo6 === 7 || xo6 === 38 || xo6 === 39) {
      const upd = xo6 >= 38;
      const ea = (((A === 0 && !upd) ? 0 : g[A]) + g[B]) >>> 0;
      const w = (d.raw >>> 10) & 1, i = (d.raw >>> 7) & 7;
      if (xo6 & 1) this.psqStore(D, ea, w, i); else this.psqLoad(D, ea, w, i);
      if (upd) g[A] = ea;
      return;
    }
    const fr = Math.fround;
    const a0 = f[A], a1 = p[A], b0 = f[B], b1 = p[B], c0 = f[C], c1 = p[C];
    let r0, r1;
    switch (xo5) {
      case 18: r0 = a0 / b0; r1 = a1 / b1; break;                       // ps_div
      case 20: r0 = a0 - b0; r1 = a1 - b1; break;                       // ps_sub
      case 21: r0 = a0 + b0; r1 = a1 + b1; break;                       // ps_add
      case 23: r0 = a0 >= 0 ? c0 : b0; r1 = a1 >= 0 ? c1 : b1; break;   // ps_sel
      case 24: r0 = 1 / b0; r1 = 1 / b1; break;                         // ps_res
      case 25: r0 = a0 * c0; r1 = a1 * c1; break;                       // ps_mul
      case 26: r0 = 1 / Math.sqrt(b0); r1 = 1 / Math.sqrt(b1); break;   // ps_rsqrte
      case 28: r0 = a0 * c0 - b0; r1 = a1 * c1 - b1; break;             // ps_msub
      case 29: r0 = a0 * c0 + b0; r1 = a1 * c1 + b1; break;             // ps_madd
      case 30: r0 = -(a0 * c0 - b0); r1 = -(a1 * c1 - b1); break;       // ps_nmsub
      case 31: r0 = -(a0 * c0 + b0); r1 = -(a1 * c1 + b1); break;       // ps_nmadd
      case 10: r0 = a0 + b1; r1 = c1; break;                            // ps_sum0
      case 11: r0 = c0; r1 = a0 + b1; break;                            // ps_sum1
      case 12: r0 = a0 * c0; r1 = a1 * c0; break;                       // ps_muls0
      case 13: r0 = a0 * c1; r1 = a1 * c1; break;                       // ps_muls1
      case 14: r0 = a0 * c0 + b0; r1 = a1 * c0 + b1; break;             // ps_madds0
      case 15: r0 = a0 * c1 + b0; r1 = a1 * c1 + b1; break;             // ps_madds1
      default:
        switch (xo10) {
          case 0: case 32: case 64: case 96: {                          // ps_cmpu0/cmpo0/cmpu1/cmpo1
            const x = xo10 >= 64 ? a1 : a0, y = xo10 >= 64 ? b1 : b0;
            const c = (Number.isNaN(x) || Number.isNaN(y)) ? 1 : (x < y ? 8 : (x > y ? 4 : 2));
            const sh = (7 - (D >>> 2)) * 4; this.cr = ((this.cr & ~(0xF << sh)) | (c << sh)) >>> 0;
            return;
          }
          case 40: f[D] = -b0; p[D] = -b1; return;                      // ps_neg
          case 72: f[D] = b0; p[D] = b1; return;                        // ps_mr
          case 136: f[D] = -Math.abs(b0); p[D] = -Math.abs(b1); return; // ps_nabs
          case 264: f[D] = Math.abs(b0); p[D] = Math.abs(b1); return;   // ps_abs
          case 528: f[D] = a0; p[D] = b0; return;                       // ps_merge00
          case 560: f[D] = a0; p[D] = b1; return;                       // ps_merge01
          case 592: f[D] = a1; p[D] = b0; return;                       // ps_merge10
          case 624: f[D] = a1; p[D] = b1; return;                       // ps_merge11
          case 1014: {                                                  // dcbz_l
            const ea = (((A === 0 ? 0 : g[A]) + g[B]) & ~31) >>> 0;
            for (let k = 0; k < 32; k += 4) this.bus.write32((ea + k) >>> 0, 0);
            return;
          }
          default: return; // resto: sin efecto
        }
    }
    f[D] = fr(r0); p[D] = fr(r1);
  }
  disassembleOne(addr) {
    const raw = this.bus.read32(addr), d = this.decode(addr, raw);
    let mn = OP_NAMES[d.kind] || "unk", args = "";
    if (d.kind === OP.B) { mn = d.lk ? "bl" : "b"; args = hex32(d.aa ? d.branchImm : ((addr + d.branchImm) >>> 0)); }
    else if (d.kind === OP.BC) { mn = d.lk ? "bcl" : "bc"; args = "bo=" + d.rd + ", bi=" + d.ra + ", " + hex32(d.aa ? d.branchImm : ((addr + d.branchImm) >>> 0)); }
    else if (d.kind === OP.BCLR) { mn = (d.rd === 20 && !d.lk) ? "blr" : "bclr"; }
    else if ([OP.ADDI,OP.ADDIS,OP.ORI,OP.ORIS,OP.LWZ,OP.STW,OP.LBZ,OP.STB,OP.LHZ,OP.STH].includes(d.kind)) args = "r" + d.rd + ", r" + d.ra + ", 0x" + d.uimm.toString(16).toUpperCase();
    else if ([OP.LFS,OP.LFD,OP.STFS,OP.STFD].includes(d.kind)) args = "f" + d.rd + ", 0x" + d.uimm.toString(16).toUpperCase() + "(r" + d.ra + ")";
    else if (d.kind === OP.MFSPR || d.kind === OP.MTSPR) args = "r" + d.rd + ", spr(" + (d.ra | (d.rb << 5)) + ")";
    else if (d.kind !== OP.NOP) args = "r" + d.rd + ", r" + d.ra + ", r" + d.rb;
    return hex32(addr) + ": " + raw.toString(16).toUpperCase().padStart(8,"0") + "  " + mn.padEnd(8," ") + " " + args;
  }
}

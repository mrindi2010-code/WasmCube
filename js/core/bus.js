/* WasmCube — bus de memoria y MMIO de Flipper (PI, VI, PE, CP, DSP/ARAM, DI, SI, EXI, AI).
 * MEM1 (24 MB) + ARAM (16 MB) + locked cache (16 KB) viven en un WebAssembly.Memory. */
"use strict";

function _uleb128(v) { const o = []; v >>>= 0; do { let b = v & 0x7F; v >>>= 7; if (v) b |= 0x80; o.push(b); } while (v); return o; }
function _wStr(s) { const b = Array.from(s, c => c.charCodeAt(0)); return [..._uleb128(b.length), ...b]; }
function _wSec(id, p) { return [id, ..._uleb128(p.length), ...p]; }
function _wCode(ops) { const b = [0x00, ...ops, 0x0B]; return [..._uleb128(b.length), ...b]; }

/* Módulo Wasm mínimo (read32/write32 big-endian) que importa la memoria compartida. */
function buildMem1WasmBytes() {
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00,
    ..._wSec(1, [0x02, 0x60, 0x01, 0x7F, 0x01, 0x7F, 0x60, 0x02, 0x7F, 0x7F, 0x00]),
    ..._wSec(2, [0x01, ..._wStr("env"), ..._wStr("memory"), 0x02, 0x01, ..._uleb128(656), ..._uleb128(800)]),
    ..._wSec(3, [0x02, 0, 1]),
    ..._wSec(7, [0x02, ..._wStr("read32"), 0, 0, ..._wStr("write32"), 0, 1]),
    ..._wSec(10, [
      0x02,
      ..._wCode([0x20, 0x00, 0x2D, 0x00, 0x00, 0x41, 0x18, 0x74, 0x20, 0x00, 0x2D, 0x00, 0x01, 0x41, 0x10, 0x74, 0x72, 0x20, 0x00, 0x2D, 0x00, 0x02, 0x41, 0x08, 0x74, 0x72, 0x20, 0x00, 0x2D, 0x00, 0x03, 0x72]),
      ..._wCode([0x20, 0x00, 0x20, 0x01, 0x41, 0x18, 0x76, 0x3A, 0x00, 0x00, 0x20, 0x00, 0x20, 0x01, 0x41, 0x10, 0x76, 0x3A, 0x00, 0x01, 0x20, 0x00, 0x20, 0x01, 0x41, 0x08, 0x76, 0x3A, 0x00, 0x02, 0x20, 0x00, 0x20, 0x01, 0x3A, 0x00, 0x03])
    ])
  ]);
}

class GcBusBridge {
  constructor() {
    this.memory = null; this.wasm = null;
    this.mem8 = null; this.mem32 = null; this.dv = null; this.aram8 = null; this.lc8 = null; this.lc32 = null;
    this.reader = null; this.cpu = null; this.gx = null;
    this.gxWgp = new Uint8Array(1024 * 1024); this.gxWgpPos = 0; this.wgpRam = false;
    // Invalidación de código JIT/caché de bloques: la generación va por página de 4 KB, pero lo que dispara la
    // invalidación es escribir en una línea de 32 bytes que contiene código ya decodificado (codeLine). Con solo la
    // página, la página 0 (vectores de excepción en 0x500/0x900/0xC00 junto a las globales del SO en 0xC0-0xFF, que
    // se escriben en cada cambio de hilo) se invalidaba cientos de veces por segundo y el JIT recompilaba los
    // manejadores sin parar: Sunshine caía al 2-10 % en las escenas con voces.
    // La memoria (MEM1, ARAM, caché bloqueada y la zona de estado del JIT a Wasm) se crea aquí, de forma síncrona,
    // para que la CPU pueda poner sus registros en ella al construirse. Nunca crece: crecer separaría las vistas.
    this.memory = new WebAssembly.Memory({ initial: WJ_MEM_PAGES, maximum: WJ_MEM_MAX });
    const buf = this.memory.buffer;
    this.mem8 = new Uint8Array(buf, 0, MEM1_SIZE);
    this.mem32 = new Uint32Array(buf, 0, MEM1_SIZE >>> 2);
    // MEM1 en big-endian para el JIT: getUint32/getFloat32 se quedan en una carga y un bswap, en vez de girar
    // los bytes a mano (7 operaciones) y pasar los flotantes por un array auxiliar
    this.dv = new DataView(buf, 0, MEM1_SIZE);
    this.aram8 = new Uint8Array(buf, MEM1_SIZE, ARAM_SIZE);
    this.lc8 = new Uint8Array(buf, MEM1_SIZE + ARAM_SIZE, 16384);
    this.lc32 = new Uint32Array(buf, MEM1_SIZE + ARAM_SIZE, 4096);
    // Páginas con código y sus generaciones: el JIT a Wasm las lee directamente
    this.codePage = new Uint8Array(buf, WJ_CODEPAGE, PAGE_COUNT); this.pageGen = new Uint32Array(buf, WJ_PAGEGEN, PAGE_COUNT);
    this.wjTags = new Uint32Array(buf, WJ_TAGS, WJ_SLOTS);
    this.codeLine = new Uint8Array(MEM1_SIZE >>> 5);
    this.padState = { buttons: 0, stickX: 128, stickY: 128, cX: 128, cY: 128, l: 0, r: 0 };
    this.discGeneration = 0;
    this.insnsPerField = CPU_CLOCK_HZ / 60; this.nextFieldAt = this.insnsPerField;
    this.aiDmaAt = AI_DMA_IDLE; this.arDmaAt = AI_DMA_IDLE; this.diDmaAt = AI_DMA_IDLE; this.diPending = null;
    this.nextEventAt = this.nextFieldAt;
    this.onDiDone = null;      // el emulador lo pone cuando la CPU paró a esperar una lectura del archivo
    this.onDiscError = null;   // aviso de que el archivo de la ISO ya no se puede leer
    this.audioOut = null;      // salida de sonido (js/core/audio.js), la pone el emulador
    // Ritmo real del DMA de audio (un AIDINT por bloque, 5 ms con AX) y sonido. false = un AIDINT por campo de vídeo
    // (?audio=0). El emulador lo activa por defecto.
    this.aiRealTime = true;
    this.viIrqEnabled = true; this.fieldCount = 0;
    this.memCard = null; this.ipl = new ExiIpl(0);
    this.resetRegs();
  }

  resetRegs() {
    this.bootActivity = { vectorsSet: false, dspReady: false, aramReady: false, dvdUsed: false, viSet: false, dvdCompletions: 0 };
    this.devCounts = { vi: 0, pe: 0, gx: 0, dsp: 0, ai: 0, exi: 0, si: 0, di: 0 };
    this.mmioTrace = []; this.traceLimit = this.traceLimit || 6; this.dvdReads = 0; this.fieldCount = 0; this.wgpRam = false;
    this.dspQueue = []; this.dspRom = { active: true, cmd: 0, regs: {} }; this.dspUcode = null;
    this.nextFieldAt = this.insnsPerField; this.aiDmaAt = AI_DMA_IDLE; this.arDmaAt = AI_DMA_IDLE;
    this.diDmaAt = AI_DMA_IDLE; this.diPending = null; this.updateNextEvent();
    this.discGeneration++; this.diBusy = 0; // descarta DMAs de DVD pendientes de una sesión anterior
    this.regs = {
      pi_intsr: PI_INT.RSWST, // RSWST=1 → botón reset NO pulsado
      pi_intmr: 0, pi_fifo_base: 0, pi_fifo_end: 0, pi_fifo_wp: 0, pi_fifo_rp: 0, pi_console_type: 3,
      vi: new Uint16Array(64), pe: new Uint16Array(32), cp: new Uint16Array(64),
      mi: new Uint16Array(32), dsp: new Uint16Array(32),
      dspMboxInH: 0, dspMboxInL: 0, dspMboxOutH: 0, dspMboxOutL: 0,
      arDmaMm: 0, arDmaAr: 0, arDmaCnt: 0,
      di_sr: 0, di_cvr: 0, di_cmdbuf0: 0, di_cmdbuf1: 0, di_cmdbuf2: 0, di_mar: 0, di_length: 0, di_cr: 0, di_immbuf: 0, di_cfg: 1,
      exi: new Uint32Array(16), si: new Uint32Array(64), siBuf: new Uint32Array(32), siSr: 0, ai: new Uint32Array(8)
    };
  }

  /* Frecuencia de campo según la temporización que programa el juego (no la región del disco): medias líneas por
   * campo = 3·EQU + PRB + 2·ACV + PSB (VTR 0x2000, VTO 0x200C/0x200E). 525 → 60 Hz (NTSC, PAL60/EuRGB60);
   * 625 → 50 Hz (PAL). Así un juego PAL que elige 60 Hz va de verdad a 60 campos por segundo. */
  updateViTiming() {
    const vi = this.regs.vi, vtr = vi[0], equ = vtr & 15, acv = (vtr >>> 4) & 0x3FF;
    const prb = vi[7] & 0x3FF, psb = vi[6] & 0x3FF, half = 3 * equ + prb + 2 * acv + psb;
    if (!equ || acv < 100 || half < 400 || half > 760) return;    // a medio programar: esperar al resto
    const mode = half <= 570 ? 0 : 1;
    if (mode !== this.tvMode) this.setVideoStandard(mode, true);
  }

  setVideoStandard(tvMode, keepPhase) {
    this.tvMode = tvMode;
    this.insnsPerField = CPU_CLOCK_HZ / (tvMode === 1 ? 50 : 60);
    const now = keepPhase && this.cpu ? this.cpu.totalInsns : 0;
    this.nextFieldAt = now + this.insnsPerField; this.updateNextEvent();
  }

  traceMmio(msg) { if (this.mmioTrace.length >= this.traceLimit) this.mmioTrace.shift(); this.mmioTrace.push(msg); }

  async init(reader) {
    this.reader = reader;
    if (!this.wasm) {
      const { instance } = await WebAssembly.instantiate(buildMem1WasmBytes(), { env: { memory: this.memory } });
      this.wasm = instance.exports;
    }
    this.mem32.fill(0); this.aram8.fill(0); this.lc32.fill(0); this.gxWgpPos = 0;
    this.codePage.fill(0); this.codeLine.fill(0); for (let i = 0; i < PAGE_COUNT; i++) this.pageGen[i]++; this.clearJitSlots();
    this.resetRegs();
  }

  /* ---- invalidación de código ---- */
  invalidatePage(pg) {
    this.pageGen[pg]++; this.codePage[pg] = 0; this.codeLine.fill(0, pg << (PAGE_SHIFT - 5), (pg + 1) << (PAGE_SHIFT - 5));
    const f = this.blockFn;                                  // ranuras del encadenado JIT de esta página y la anterior
    if (f) { const M = f.length - 1, s = ((pg - 1) << 10) & M; for (let k = 0; k < 2048; k++) f[(s + k) & M] = null; }
    // Igual con los enlaces entre bloques Wasm: un bloque solo salta a otro si la ranura lleva su PC
    const W = this.wjTags, M = WJ_SLOTS - 1, s = ((pg - 1) << 10) & M;
    for (let k = 0; k < 2048; k++) W[(s + k) & M] = 0;
  }
  /* Olvida todo el encadenado del JIT (reset, carga de estado). */
  clearJitSlots() { if (this.blockFn) this.blockFn.fill(null); this.wjTags.fill(0); }
  /* Escritura de la CPU en `p` (física, en MEM1) de una página con código: invalida solo si toca una línea con código. */
  codeWrite(p) { if (this.codeLine[p >>> 5]) this.invalidatePage(p >>> PAGE_SHIFT); }
  notifyRange(phys, len) {
    if (len <= 0) return;
    const a = phys >>> PAGE_SHIFT, b = Math.min(PAGE_COUNT - 1, (phys + len - 1) >>> PAGE_SHIFT), L = this.codeLine;
    for (let pg = a; pg <= b; pg++) {
      if (!this.codePage[pg]) continue;
      const l0 = Math.max(phys, pg << PAGE_SHIFT) >>> 5, l1 = (Math.min(phys + len, (pg + 1) << PAGE_SHIFT) - 1) >>> 5;
      for (let l = l0; l <= l1; l++) if (L[l]) { this.invalidatePage(pg); break; }
    }
  }

  /* ---- accesos CPU ---- */
  read8(a) {
    const u = a >>> 0, p = (u & 0x1FFFFFFF) >>> 0;
    if ((u >>> 29) !== 7 && p < MEM1_SIZE) return this.mem8[p];
    if ((u & 0xFFFFC000) >>> 0 === 0xE0000000) return this.lc8[u & 0x3FFF];
    return (this.read32(u & ~3) >>> ((3 - (u & 3)) * 8)) & 0xFF;
  }
  read16(a) {
    const u = a >>> 0, p = (u & 0x1FFFFFFF) >>> 0;
    if ((u >>> 29) !== 7 && p + 1 < MEM1_SIZE) return ((this.mem8[p] << 8) | this.mem8[p + 1]) >>> 0;
    if ((u & 0xFFFFC000) >>> 0 === 0xE0000000) { const lp = u & 0x3FFF; return ((this.lc8[lp] << 8) | this.lc8[(lp + 1) & 0x3FFF]) >>> 0; }  // caché bloqueada: sin alinear, como la memoria
    if ((p & 0xFFFF0000) >>> 0 === 0x0C000000) return this.mmioRead16(p);
    if ((p & 0xFF000000) >>> 0 === 0x08000000 && this.gx) return (this.gx.efbPeek(p & ~3) >>> ((2 - (p & 2)) * 8)) & 0xFFFF;
    return 0;
  }
  read32(a) {
    const u = a >>> 0, p = (u & 0x1FFFFFFF) >>> 0;
    if ((u >>> 29) !== 7 && p + 3 < MEM1_SIZE) {
      if ((p & 3) === 0) return bswap32(this.mem32[p >>> 2]);
      const m = this.mem8; return ((m[p] << 24) | (m[p + 1] << 16) | (m[p + 2] << 8) | m[p + 3]) >>> 0;
    }
    if ((u & 0xFFFFC000) >>> 0 === 0xE0000000) {
      if (!(u & 3)) return bswap32(this.lc32[(u & 0x3FFC) >>> 2]);
      const l = this.lc8, lp = u & 0x3FFF;
      return ((l[lp] << 24) | (l[(lp + 1) & 0x3FFF] << 16) | (l[(lp + 2) & 0x3FFF] << 8) | l[(lp + 3) & 0x3FFF]) >>> 0;
    }
    if ((p & 0xFFFF0000) >>> 0 === 0x0C000000) return this.mmioRead32(p) >>> 0;
    if ((p & 0xFF000000) >>> 0 === 0x08000000 && this.gx) return this.gx.efbPeek(p & ~3) >>> 0;   // EFB (ver efbPeek)
    return 0;
  }
  write8(a, val) {
    const u = a >>> 0, v = val & 0xFF, p = (u & 0x1FFFFFFF) >>> 0;
    if ((u >>> 29) !== 7 && p < MEM1_SIZE) {
      this.mem8[p] = v;
      if (this.codePage[p >>> PAGE_SHIFT]) this.codeWrite(p);
      return;
    }
    if ((u & 0xFFFFC000) >>> 0 === 0xE0000000) { this.lc8[u & 0x3FFF] = v; return; }
    if ((p & 0xFFFFF000) === 0x0C008000) { if (this.wgpRam) this.wgpToRam(v, 1); else if (this.gxWgpPos < this.gxWgp.length) { this.gxWgp[this.gxWgpPos++] = v; this.devCounts.gx++; } }
  }
  write16(a, val) {
    const u = a >>> 0, v = val & 0xFFFF, p = (u & 0x1FFFFFFF) >>> 0;
    if ((u >>> 29) !== 7 && p + 1 < MEM1_SIZE) {
      this.mem8[p] = v >>> 8; this.mem8[p + 1] = v & 0xFF;
      if (this.codePage[p >>> PAGE_SHIFT]) this.codeWrite(p);
      return;
    }
    if ((u & 0xFFFFC000) >>> 0 === 0xE0000000) { const lp = u & 0x3FFF; this.lc8[lp] = v >>> 8; this.lc8[(lp + 1) & 0x3FFF] = v & 0xFF; return; }
    if ((p & 0xFFFFF000) === 0x0C008000 && this.wgpRam) { this.wgpToRam(v, 2); return; }
    if ((p & 0xFFFFF000) === 0x0C008000 && this.gxWgpPos + 2 <= this.gxWgp.length) {
      this.gxWgp[this.gxWgpPos++] = v >>> 8; this.gxWgp[this.gxWgpPos++] = v & 0xFF; this.devCounts.gx++; return;
    }
    if ((p & 0xFFFF0000) >>> 0 === 0x0C000000) this.mmioWrite16(p, v);
  }
  write32(a, val) {
    const u = a >>> 0, v = val >>> 0, p = (u & 0x1FFFFFFF) >>> 0;
    if ((u >>> 29) !== 7 && p + 3 < MEM1_SIZE) {
      if ((p & 3) === 0) this.mem32[p >>> 2] = bswap32(v);
      else { const m = this.mem8; m[p] = v >>> 24; m[p + 1] = (v >>> 16) & 0xFF; m[p + 2] = (v >>> 8) & 0xFF; m[p + 3] = v & 0xFF; }
      if (p === 0x0500) this.bootActivity.vectorsSet = true;
      if (this.codePage[p >>> PAGE_SHIFT]) this.codeWrite(p);
      return;
    }
    if ((u & 0xFFFFC000) >>> 0 === 0xE0000000) {
      if (!(u & 3)) { this.lc32[(u & 0x3FFC) >>> 2] = bswap32(v); return; }
      const l = this.lc8, lp = u & 0x3FFF;
      l[lp] = v >>> 24; l[(lp + 1) & 0x3FFF] = (v >>> 16) & 0xFF; l[(lp + 2) & 0x3FFF] = (v >>> 8) & 0xFF; l[(lp + 3) & 0x3FFF] = v & 0xFF; return;
    }
    if ((p & 0xFFFFF000) === 0x0C008000 && this.wgpRam) { this.wgpToRam(v, 4); return; }
    if ((p & 0xFFFFF000) === 0x0C008000 && this.gxWgpPos + 4 <= this.gxWgp.length) {
      const g = this.gxWgp;
      g[this.gxWgpPos++] = v >>> 24; g[this.gxWgpPos++] = (v >>> 16) & 0xFF;
      g[this.gxWgpPos++] = (v >>> 8) & 0xFF; g[this.gxWgpPos++] = v & 0xFF;
      this.devCounts.gx++;
      return;
    }
    if ((p & 0xFF000000) >>> 0 === 0x08000000) { if (this.gx) this.gx.efbPoke(p & ~3, v); return; }   // EFB (ver efbPoke)
    if ((p & 0xFFFF0000) >>> 0 === 0x0C000000) this.mmioWrite32(p, v);
  }

  /* ---- FIFO de la CPU ----
   * Normalmente la FIFO de la CPU es la de la GPU (enlazadas, CP_CR bit 4) y lo que entra por el gather pipe se procesa
   * directamente. GXBeginDisplayList desenlaza y apunta la FIFO de la CPU (PI_FIFO_BASE/END/WP) a un búfer de RAM: lo
   * escrito debe quedar en ese búfer para que GXCallDisplayList lo ejecute después, no ir a la GPU. */
  updateWgpTarget() {
    const cp = this.regs.cp, cpBase = (((cp[0x11] << 16) | cp[0x10]) & 0x03FFFFE0) >>> 0;
    const piBase = (this.regs.pi_fifo_base & 0x03FFFFE0) >>> 0;
    this.wgpRam = !(cp[1] & 0x10) && piBase !== 0 && cpBase !== 0 && piBase !== cpBase;
  }
  wgpToRam(v, n) {
    const r = this.regs, m = this.mem8, base = r.pi_fifo_base & 0x03FFFFE0, end = r.pi_fifo_end & 0x03FFFFE0;
    let wp = r.pi_fifo_wp & 0x03FFFFFF, wrap = r.pi_fifo_wp & 0x04000000;
    for (let k = n - 1; k >= 0; k--) {
      if (wp < MEM1_SIZE) { m[wp] = (v >>> (k * 8)) & 0xFF; if (this.codePage[wp >>> PAGE_SHIFT]) this.codeWrite(wp); }
      if (++wp >= end && end > base) { wp = base; wrap = 0x04000000; }
    }
    r.pi_fifo_wp = (wp | wrap) >>> 0;
  }

  /* ---- eventos temporizados (llamado por la CPU cada ~256 instrucciones) ---- */
  /* Eventos temporizados: campo de vídeo, fin de cada bloque del DMA de audio y fin del DMA de ARAM.
   * La CPU no pasa de nextEventAt. */
  checkEvents(insns) {
    if (insns < this.nextEventAt) return;
    if (insns >= this.arDmaAt) this.aramDmaDone();
    if (insns >= this.diDmaAt) this.diDmaDone();
    if (insns >= this.aiDmaAt) this.aiDmaDone(insns);
    if (insns >= this.nextFieldAt) {
      this.nextFieldAt += this.insnsPerField;
      if (this.nextFieldAt <= insns) this.nextFieldAt = insns + this.insnsPerField; // muy atrasados: no acumular
      this.fieldCount++;
      if (this.gx) this.gx.onField();
      if (this.viIrqEnabled) this.raiseViRetrace();
      this.tickPeripherals();
    }
    this.updateNextEvent();
  }
  updateNextEvent() { this.nextEventAt = Math.min(this.nextFieldAt, this.aiDmaAt, this.arDmaAt, this.diDmaAt); }

  /* ---- DMA de audio (AI): reproduce bloques de 32 bytes de RAM (pares de 16 bits a 32 kHz) ----
   * Al arrancar (bit 15 de 0x0C005036) se toman dirección y longitud; cuando termina el bloque salta AIDINT y el DMA
   * vuelve a empezar con lo que haya entonces en los registros (el juego los cambia en la interrupción). Con AX son
   * 160 muestras = 5 ms: el ritmo de esa interrupción es el reloj del audio de todo el juego. */
  aiDmaControl() {
    if (!(this.regs.dsp[0x36 >> 1] & 0x8000)) { this.aiDmaAt = AI_DMA_IDLE; this.updateNextEvent(); return; }
    if (this.aiDmaAt === AI_DMA_IDLE) this.aiDmaStart(this.cpu ? this.cpu.totalInsns : 0);
  }
  aiDmaStart(at) {
    const d = this.regs.dsp, blocks = d[0x36 >> 1] & 0x7FFF;
    const addr = (((d[0x30 >> 1] << 16) | d[0x32 >> 1]) & 0x01FFFFE0) >>> 0;
    if (!blocks) { this.aiDmaAt = AI_DMA_IDLE; this.updateNextEvent(); return; }
    // Frecuencia del DMA: AICR bit 6 (AIDFR) = 1 → 32 kHz (lo normal: AX y JAudio mezclan a 32 kHz), 0 → 48 kHz
    const rate = (this.regs.ai[0] & 0x40) ? 32000 : 48000;
    if (this.aiRealTime && this.audioOut && addr + blocks * 32 <= this.mem8.length) this.audioOut.pushBE(this.mem8, addr, blocks * 8, rate);
    this.aiDmaLen = blocks; this.aiDmaFrom = at;
    this.aiDmaAt = at + (this.aiRealTime ? blocks * 8 * CPU_CLOCK_HZ / rate : this.insnsPerField);
    this.updateNextEvent();
  }
  aiDmaDone(insns) {
    const at = this.aiDmaAt;
    this.regs.dsp[DSP_CSR] |= DSPCSR.AIDINT;
    this.updateDspInterrupt();
    if (this.regs.dsp[0x36 >> 1] & 0x8000) this.aiDmaStart(insns - at > CPU_CLOCK_HZ / 50 ? insns : at);
    else { this.aiDmaAt = AI_DMA_IDLE; this.updateNextEvent(); }
  }
  aiDmaBlocksLeft() {
    if (this.aiDmaAt === AI_DMA_IDLE || !this.cpu) return 0;
    const left = (this.aiDmaAt - this.cpu.totalInsns) / (this.aiDmaAt - this.aiDmaFrom);
    return Math.max(0, Math.min(this.aiDmaLen, Math.ceil(left * this.aiDmaLen)));
  }
  fieldPosition(insns) {
    const start = this.nextFieldAt - this.insnsPerField;
    return Math.min(0.9999, Math.max(0, (insns - start) / this.insnsPerField));
  }
  raiseViRetrace() {
    const vi = this.regs.vi; let any = false;
    for (const idx of [0x18, 0x1A, 0x1C, 0x1E]) {           // DI0..DI3 (mitad alta)
      if (vi[idx] & 0x1000) { vi[idx] |= 0x8000; any = true; } // ENB → INT
    }
    if (any) this.regs.pi_intsr |= PI_INT.VI;
  }

  /* ---- PE (pixel engine): interrupciones de token y draw-done ---- */
  peSignalToken(token, withIrq) {
    this.regs.pe[0x0E >> 1] = token & 0xFFFF;
    if (!withIrq) return;
    this.regs.pe[0x0A >> 1] |= 0x4;
    if (this.regs.pe[0x0A >> 1] & 0x1) this.regs.pi_intsr |= PI_INT.PE_TOKEN;
  }
  peSignalFinish() {
    this.regs.pe[0x0A >> 1] |= 0x8;
    if (this.regs.pe[0x0A >> 1] & 0x2) this.regs.pi_intsr |= PI_INT.PE_FINISH;
  }

  /* ---- DVD: estado de interrupción ---- */
  updateDiInterrupt() {
    const s = this.regs.di_sr;
    const on = ((s & DISR.TCINT) && (s & DISR.TCINTMASK)) || ((s & DISR.DEINT) && (s & DISR.DEINTMASK)) || ((s & DISR.BRKINT) && (s & DISR.BRKINTMASK));
    if (on) this.regs.pi_intsr |= PI_INT.DI; else this.regs.pi_intsr &= ~PI_INT.DI;
  }
  completeDi(error) {
    this.regs.di_cr &= ~1;
    this.regs.di_sr |= error ? DISR.DEINT : DISR.TCINT;
    this.bootActivity.dvdCompletions++;
    this.updateDiInterrupt();
  }
  /* Fin de una lectura de DVD que ya estaba en la caché (evento temporizado de triggerDiDma). */
  diDmaDone() {
    const p = this.diPending;
    this.diDmaAt = AI_DMA_IDLE; this.diPending = null; this.updateNextEvent();
    if (!p) return;
    this.mem8.set(p.bytes, p.memPhys);
    this.notifyRange(p.memPhys, p.len);
    this.regs.di_mar = (p.memPhys + p.len) >>> 0;
    this.regs.di_length = 0;
    this.completeDi(false);
  }

  /* DMA de ARAM. La copia se hace al arrancar, pero el fin (bit 0x200 de DSP_CSR a 0, contador a 0 y ARINT)
   * llega después del tiempo que tarda en el hardware: la ARAM es DRAM de 8 bits a 81 MHz, unos 81 MB/s, o sea
   * ~6 ciclos de CPU por byte (16 KB ≈ 200 µs). Si terminara al instante, la interrupción entraría en cuanto el
   * juego reactiva las interrupciones dentro de ARQPostRequest, antes de que el que pidió la copia marque
   * "copia en curso": el streaming de RE4 se quedaba esperando un aviso que ya había pasado y las escenas
   * se quedaban mudas. */
  executeAramDma() {
    if (this.arDmaAt !== AI_DMA_IDLE) this.aramDmaDone();      // no se solapan: la anterior termina antes
    const len = (this.regs.arDmaCnt & 0x03FFFFE0) >>> 0;
    const aramToMem1 = (this.regs.arDmaCnt & 0x80000000) !== 0;
    const mm = (this.regs.arDmaMm & 0x01FFFFE0) >>> 0, ar = (this.regs.arDmaAr & 0x03FFFFE0) >>> 0;
    if (len > 0 && mm + len <= MEM1_SIZE) {
      if (aramToMem1) {
        if (ar + len <= ARAM_SIZE) this.mem8.set(this.aram8.subarray(ar, ar + len), mm);
        else this.mem8.fill(0, mm, mm + len);
        this.notifyRange(mm, len);
      } else if (ar + len <= ARAM_SIZE) {
        this.aram8.set(this.mem8.subarray(mm, mm + len), ar);
      }
      this.bootActivity.aramReady = true;
    }
    if (!this.cpu) { this.aramDmaDone(); return; }
    this.regs.dsp[DSP_CSR] |= 0x0200;                          // DMA de ARAM en curso (ARGetDMAStatus)
    this.arDmaAt = this.cpu.totalInsns + Math.max(64, len * ARAM_DMA_CYCLES_PER_BYTE);
    this.updateNextEvent();
  }
  aramDmaDone() {
    this.arDmaAt = AI_DMA_IDLE;
    this.regs.arDmaCnt &= 0x80000000; // contador a 0 = DMA terminado
    this.regs.dsp[DSP_CSR] = (this.regs.dsp[DSP_CSR] & ~0x0200) | DSPCSR.ARINT;
    this.updateDspInterrupt();
    this.updateNextEvent();
  }

  /* ---- DSP (HLE) ----
   * DSP_CSR: 0x08 AIDINT/0x10 máscara, 0x20 ARINT/0x40 máscara, 0x80 DSPINT/0x100 máscara.
   * El DSP real ejecuta un microcódigo propio de cada juego; aquí se emula su protocolo de buzones:
   *   IROM: tras reset envía 0x8071FEED y recibe pares comando/dato 0x80F3xxxx que cargan y arrancan el ucode.
   *   ucode: al arrancar envía DSP_INIT (0xDCD10000, con interrupción) y, según la familia, un saludo extra. */
  updateDspInterrupt() {
    const c = this.regs.dsp[DSP_CSR];
    const on = ((c & DSPCSR.AIDINT) && (c & DSPCSR.AIDINTMSK)) || ((c & DSPCSR.ARINT) && (c & DSPCSR.ARINTMSK)) ||
               ((c & DSPCSR.DSPINT) && (c & DSPCSR.DSPINTMSK));
    if (on) this.regs.pi_intsr |= PI_INT.DSP; else this.regs.pi_intsr &= ~PI_INT.DSP;
  }
  dspReset() {
    this.dspQueue = []; this.dspRom = { active: true, cmd: 0, regs: {} }; this.dspUcode = null;
    this.regs.dspMboxOutH = 0; this.regs.dspMboxOutL = 0;
    this.dspPush(0x8071FEED, false);
    this.bootActivity.dspReady = true;
  }
  dspPush(mail, irq) { this.dspQueue.push([mail >>> 0, irq]); this.dspPump(); }
  /* Quita un mail que el CPU todavía no ha leído (en el buzón o en la cola). */
  dspDropMail(mail) {
    this.dspQueue = this.dspQueue.filter(q => q[0] !== mail >>> 0);
    if ((this.regs.dspMboxOutH & 0x8000) && (((this.regs.dspMboxOutH << 16) | this.regs.dspMboxOutL) >>> 0) === mail >>> 0) {
      this.regs.dspMboxOutH &= ~0x8000; this.dspPump();
    }
  }
  dspPump() {
    if ((this.regs.dspMboxOutH & 0x8000) || !this.dspQueue.length) return;
    const [mail, irq] = this.dspQueue.shift();
    this.regs.dspMboxOutH = mail >>> 16; this.regs.dspMboxOutL = mail & 0xFFFF;
    this.traceMmio("DSP_OUT=" + hex32(mail));
    if (irq) { this.regs.dsp[DSP_CSR] |= DSPCSR.DSPINT; this.updateDspInterrupt(); }
  }

  handleDspMailIn() {
    const mail = ((this.regs.dspMboxInH << 16) | this.regs.dspMboxInL) >>> 0;
    this.regs.dspMboxInH &= ~0x8000;
    this.traceMmio("DSP_IN=" + hex32(mail));
    const rom = this.dspRom;
    if (rom && rom.active) {                       // protocolo de arranque de la IROM
      if (rom.cmd) {
        rom.regs[rom.cmd] = mail; const cmd = rom.cmd; rom.cmd = 0;
        if (cmd === 0x80F3D001) this.dspBootUcode();
      } else if ((mail >>> 16) === 0x80F3) rom.cmd = mail;
      return;
    }
    if (this.dspUcode) this.dspUcode.mail(mail);
  }

  dspBootUcode() {
    const r = this.dspRom.regs, addr = (r[0x80F3A001] || 0) & 0x01FFFFFF, len = (r[0x80F3A002] || 0) & 0xFFFF;
    let h = 0x811C9DC5;                            // FNV-1a del ucode para identificar la familia
    for (let i = 0; i < len && addr + i < MEM1_SIZE; i++) h = Math.imul(h ^ this.mem8[addr + i], 0x01000193) >>> 0;
    this.dspRom.active = false;
    this.dspUcode = createDspUcode(this, h, addr, len);
    this.traceMmio("DSP ucode " + hex32(h) + " (" + len + " B) → " + this.dspUcode.name);
    this.dspUcode.boot();
  }

  /* Periféricos de audio: una vez por campo de vídeo. */
  tickPeripherals() {
    if (this.dspUcode && this.dspUcode.tick) this.dspUcode.tick();
    const aicr = this.regs.ai[0];
    if ((aicr & 0x01) && (aicr & 0x04)) { this.regs.ai[0] |= 0x08; this.regs.pi_intsr |= PI_INT.AI; }
  }

  padHi() { const s = this.padState; return (((s.buttons | 0x0080) << 16) | (s.stickX << 8) | s.stickY) >>> 0; }
  padLo() { const s = this.padState; return ((s.cX << 24) | (s.cY << 16) | (s.l << 8) | s.r) >>> 0; }

  mmioRead32Direct(pa) {
    switch (pa >>> 0) {
      case 0x0C003000: return this.regs.pi_intsr; case 0x0C003004: return this.regs.pi_intmr;
      case 0x0C00300C: return this.regs.pi_fifo_base; case 0x0C003010: return this.regs.pi_fifo_end;
      case 0x0C003014: return this.regs.pi_fifo_wp; case 0x0C00302C: return this.regs.pi_console_type;
      case 0x0C006000: return this.regs.di_sr; case 0x0C006004: return this.regs.di_cvr;
      case 0x0C006008: return this.regs.di_cmdbuf0; case 0x0C00600C: return this.regs.di_cmdbuf1;
      case 0x0C006010: return this.regs.di_cmdbuf2; case 0x0C006014: return this.regs.di_mar;
      case 0x0C006018: return this.regs.di_length; case 0x0C00601C: return this.regs.di_cr;
      case 0x0C006020: return this.regs.di_immbuf; case 0x0C006024: return this.regs.di_cfg;
      case 0x0C006404: return this.padHi();
      case 0x0C006408: return this.padLo();
      case 0x0C006438: return (this.regs.siSr | 0x00080808 | 0x20000000) >>> 0; // NOREP en puertos 2-4, RDST0
      case 0x0C006C08: {                                                       // AISCNT
        if (!this.cpu || !(this.regs.ai[0] & 1)) return this.regs.ai[2];
        const rate = (this.regs.ai[0] & 0x40) ? 32000 : 48000;
        return Math.floor(this.cpu.totalInsns * rate / CPU_CLOCK_HZ) >>> 0;
      }
      default: {
        const blk = pa & 0xFF00;
        if (blk === 0x6400) return (pa >= 0x0C006480) ? (this.regs.siBuf[(pa - 0x0C006480) >> 2] || 0) : (this.regs.si[(pa & 0xFF) >> 2] || 0);
        if (blk === 0x6800) return this.exiRead((pa & 0x3F) >> 2);
        if (blk === 0x6C00) return this.regs.ai[(pa & 0x1F) >> 2] || 0;
        return 0;
      }
    }
  }

  mmioRead16(pa) {
    const b = pa & 0xFF00, r = (pa & 0xFF) >> 1;
    if (b === 0x2000) {
      if ((pa === 0x0C00202C || pa === 0x0C00202E) && this.cpu) {
        // Línea y punto actuales del VI: 525 líneas de 858 puntos en NTSC, 625 de 864 en PAL
        const pal = this.tvMode === 1, lines = pal ? 625 : 525, dots = pal ? 864 : 858;
        const f = this.bus_fieldPos(), line = Math.floor(f * lines);
        return pa === 0x0C00202C ? (line + 1) : (Math.floor((f * lines - line) * dots) + 1);
      }
      return this.regs.vi[r] || 0;
    }
    if (b === 0x0000) return this.regs.cp[r] || 0;
    if (b === 0x1000) return this.regs.pe[r] || 0;
    if (b === 0x4000) return this.regs.mi[r] || 0;
    if (b === 0x5000) {
      if (pa === 0x0C005000) return this.regs.dspMboxInH & ~0x8000;
      if (pa === 0x0C005002) return this.regs.dspMboxInL;
      if (pa === 0x0C005004) return this.regs.dspMboxOutH;
      if (pa === 0x0C005006) { const lo = this.regs.dspMboxOutL; this.regs.dspMboxOutH &= ~0x8000; this.dspPump(); return lo; }
      if (pa === 0x0C00500A) return (this.regs.dsp[r] || 0) & ~0x0001;
      if (pa === 0x0C005016) return (this.regs.dsp[r] || 0) | 0x0001;
      if (pa === 0x0C00503A) return this.aiDmaBlocksLeft();                       // bloques de audio por enviar
      if (pa === 0x0C005020) return this.regs.arDmaMm >>> 16; if (pa === 0x0C005022) return this.regs.arDmaMm & 0xFFFF;
      if (pa === 0x0C005024) return this.regs.arDmaAr >>> 16; if (pa === 0x0C005026) return this.regs.arDmaAr & 0xFFFF;
      if (pa === 0x0C005028) return this.regs.arDmaCnt >>> 16; if (pa === 0x0C00502A) return this.regs.arDmaCnt & 0xFFFF;
      return this.regs.dsp[r] || 0;
    }
    const w = this.mmioRead32Direct(pa & ~3);
    return (pa & 2) ? (w & 0xFFFF) : (w >>> 16);
  }
  bus_fieldPos() { return this.fieldPosition(this.cpu ? this.cpu.totalInsns : 0); }

  mmioRead32(pa) {
    const b = pa & 0xFF00;
    if (b === 0x0000 || b === 0x1000 || b === 0x2000 || b === 0x4000 || b === 0x5000) {
      return ((this.mmioRead16(pa) << 16) | this.mmioRead16(pa + 2)) >>> 0;
    }
    return this.mmioRead32Direct(pa) >>> 0;
  }

  mmioWrite16(pa, val) {
    const b = pa & 0xFF00, r = (pa & 0xFF) >> 1;
    if (b === 0x2000) {
      this.devCounts.vi++;
      let store = (pa === 0x0C002002) ? (val & ~0x0002) : val;
      if (pa >= 0x0C002030 && pa <= 0x0C00203E) {
        // DIn: escribir el bit 15 a 0 reconoce la interrupción
        if ((r & 1) === 0) store = (store & ~0x8000) | (this.regs.vi[r] & val & 0x8000);
        this.regs.vi[r] = store;
        const anyVi = (this.regs.vi[0x18] | this.regs.vi[0x1A] | this.regs.vi[0x1C] | this.regs.vi[0x1E]) & 0x8000;
        if (!anyVi) this.regs.pi_intsr &= ~PI_INT.VI;
      } else {
        this.regs.vi[r] = store;
        if (pa === 0x0C002000 || pa === 0x0C00200C || pa === 0x0C00200E) this.updateViTiming();
      }
      if (pa === 0x0C00201C || pa === 0x0C00201E || pa === 0x0C002000 ||
        pa === 0x0C002002 || (pa >= 0x0C002010 && pa <= 0x0C00202E)) this.bootActivity.viSet = true;
    } else if (b === 0x0000) {
      this.regs.cp[r] = val;
      if (r === 1 || r === 0x10 || r === 0x11) this.updateWgpTarget();
    } else if (b === 0x1000) {
      this.devCounts.pe++;
      if (pa === 0x0C00100A) {
        // PE_ISR: bit0/1 = enable token/finish, bit2/3 = estado (escribir 1 borra)
        let next = (this.regs.pe[r] & 0xC) | (val & 0x3);
        if (val & 0x4) { next &= ~0x4; this.regs.pi_intsr &= ~PI_INT.PE_TOKEN; }
        if (val & 0x8) { next &= ~0x8; this.regs.pi_intsr &= ~PI_INT.PE_FINISH; }
        this.regs.pe[r] = next;
      } else {
        this.regs.pe[r] = val;
      }
    } else if (b === 0x4000) {
      this.regs.mi[r] = val;
    } else if (b === 0x5000) {
      this.devCounts.dsp++;
      if (pa === 0x0C005000) this.regs.dspMboxInH = val;
      else if (pa === 0x0C005002) { this.regs.dspMboxInL = val; this.handleDspMailIn(); }
      else if (pa === 0x0C00500A) {
        const cur = this.regs.dsp[r], wasHalted = (cur & 0x0004) !== 0, nowUnhalted = (val & 0x0004) === 0;
        const w1c = val & 0x00A8;
        this.regs.dsp[r] = ((cur & ~w1c) & 0x02A8) | (val & 0x0154);   // 0x200 (DMA de ARAM en curso) es de solo lectura
        // Reset del DSP, o quitar HALT → la IROM arranca de nuevo y saluda con 0x8071FEED
        if ((val & 0x0001) || (wasHalted && nowUnhalted) || ((val & 0x0800) && nowUnhalted)) this.dspReset();
        this.updateDspInterrupt();
      }
      else if (pa === 0x0C005016) this.regs.dsp[r] = val | 0x0001;
      else if (pa === 0x0C005020) this.regs.arDmaMm = ((val << 16) | (this.regs.arDmaMm & 0xFFFF)) >>> 0;
      else if (pa === 0x0C005022) this.regs.arDmaMm = ((this.regs.arDmaMm & 0xFFFF0000) | val) >>> 0;
      else if (pa === 0x0C005024) this.regs.arDmaAr = ((val << 16) | (this.regs.arDmaAr & 0xFFFF)) >>> 0;
      else if (pa === 0x0C005026) this.regs.arDmaAr = ((this.regs.arDmaAr & 0xFFFF0000) | val) >>> 0;
      else if (pa === 0x0C005028) this.regs.arDmaCnt = ((val << 16) | (this.regs.arDmaCnt & 0xFFFF)) >>> 0;
      else if (pa === 0x0C00502A) { this.regs.arDmaCnt = ((this.regs.arDmaCnt & 0xFFFF0000) | val) >>> 0; this.executeAramDma(); }
      else if (pa === 0x0C005036) { this.regs.dsp[r] = val; this.aiDmaControl(); }
      else this.regs.dsp[r] = val;
    }
  }

  mmioWrite32(pa, v) {
    const b = pa & 0xFF00;
    if (b === 0x0000 || b === 0x1000 || b === 0x2000 || b === 0x4000 || b === 0x5000) {
      this.mmioWrite16(pa, v >>> 16); this.mmioWrite16(pa + 2, v & 0xFFFF); return;
    }
    switch (pa >>> 0) {
      case 0x0C003000: this.regs.pi_intsr = (this.regs.pi_intsr & ~(v & ~PI_INT.RSWST)) >>> 0; break;
      case 0x0C003004: this.regs.pi_intmr = v; break;
      case 0x0C00300C: this.regs.pi_fifo_base = v; this.updateWgpTarget(); break;
      case 0x0C003010: this.regs.pi_fifo_end = v; break;
      case 0x0C003014: this.regs.pi_fifo_wp = v; this.regs.pi_fifo_rp = v; break;
      case 0x0C006000:
        // DI_SR: DEINT/TCINT/BRKINT se borran escribiendo 1; las máscaras y BRK se escriben tal cual.
        this.regs.di_sr = ((this.regs.di_sr & ~(v & 0x54)) & 0x54) | (v & 0x2B);
        this.updateDiInterrupt();
        break;
      case 0x0C006004: this.regs.di_cvr = v & 0x6; break;
      case 0x0C006008: this.regs.di_cmdbuf0 = v; break; case 0x0C00600C: this.regs.di_cmdbuf1 = v; break;
      case 0x0C006010: this.regs.di_cmdbuf2 = v; break; case 0x0C006014: this.regs.di_mar = (v & 0x03FFFFE0) >>> 0; break;
      case 0x0C006018: this.regs.di_length = (v & 0x03FFFFE0) >>> 0; break;
      case 0x0C00601C: this.regs.di_cr = v & 7; if (v & 1) this.triggerDiDma(); break;
      case 0x0C006020: this.regs.di_immbuf = v; break;
      default: {
        if (b === 0x6800) {
          this.devCounts.exi++;
          this.exiWrite((pa & 0x3F) >> 2, v);
        } else if (b === 0x6400) {
          this.devCounts.si++;
          if (pa >= 0x0C006480) this.regs.siBuf[(pa - 0x0C006480) >> 2] = v;
          else if (pa === 0x0C006434) this.siComCsrWrite(v);
          else if (pa === 0x0C006438) this.regs.siSr &= ~(v & 0x0F0F0F0F);
          else this.regs.si[(pa & 0xFF) >> 2] = v;
        } else if (b === 0x6C00) {
          this.devCounts.ai++;
          if (pa === 0x0C006C00) {
            if (v & 0x08) this.regs.pi_intsr &= ~PI_INT.AI;
            this.regs.ai[0] = (v & ~0x08 & ~0x20) | (this.regs.ai[0] & 0x08 & ~(v & 0x08));
            if (v & 0x20) this.regs.ai[2] = 0; // SCRESET
          }
          else this.regs.ai[(pa & 0x1F) >> 2] = v;
        }
      }
    }
  }

  /* ---- EXI: canal 0 = Memory Card A (dispositivo 0) + IPL/RTC/SRAM (dispositivo 1); canales 1 y 2 vacíos ---- */
  attachMemoryCard(data, onDirty) { this.memCard = data ? new ExiMemoryCard(data, onDirty) : null; }
  exiDevice(ch, cs) {
    if (ch !== 0) return null;
    if (cs & 1) return this.memCard;
    if (cs & 2) return this.ipl;
    return null;
  }
  exiRead(i) {
    const v = this.regs.exi[i] || 0;
    if (i === 0 && this.memCard) return (v | 0x1000) >>> 0;        // EXT: tarjeta insertada en la ranura A
    return v >>> 0;
  }
  exiWrite(i, v) {
    const ch = Math.floor(i / 5), reg = i % 5, regs = this.regs.exi;
    if (ch > 2) return;
    if (reg === 0) {                                                  // CSR
      const prev = regs[i], w1c = v & 0x080A;                         // EXIINT, TCINT, EXTINT: se borran con 1
      regs[i] = ((prev & 0x080A & ~w1c) | (v & 0x27F5) | (prev & 0x2000)) >>> 0;
      const pcs = (prev >>> 7) & 7, cs = (regs[i] >>> 7) & 7;
      if (pcs !== cs) {
        const od = this.exiDevice(ch, pcs), nd = this.exiDevice(ch, cs);
        if (od) od.deselect();
        if (nd) nd.select();
      }
    } else if (reg === 3) {                                           // CR: arrancar transferencia
      regs[i] = v >>> 0;
      if (v & 1) this.exiTransfer(ch, v);
    } else regs[i] = v >>> 0;
    this.updateExiInterrupt();
  }
  exiTransfer(ch, cr) {
    const base = ch * 5, regs = this.regs.exi, dev = this.exiDevice(ch, (regs[base] >>> 7) & 7), rw = (cr >>> 2) & 3;
    if (cr & 2) {                                                     // DMA
      const mar = (regs[base + 1] & 0x01FFFFE0) >>> 0, len = (regs[base + 2] & 0x03FFFFE0) >>> 0;
      if (len && mar + len <= MEM1_SIZE) {
        const m = this.mem8;
        if (rw === 0) { for (let k = 0; k < len; k++) m[mar + k] = dev ? dev.read() : 0; this.notifyRange(mar, len); }
        else if (rw === 1 && dev) for (let k = 0; k < len; k++) dev.write(m[mar + k]);
      }
    } else {                                                          // inmediata: 1-4 bytes en EXI_DATA (MSB primero)
      const n = ((cr >>> 4) & 3) + 1, data = regs[base + 4] >>> 0;
      let out = 0;
      for (let k = 0; k < n; k++) {
        const sh = 24 - k * 8;
        if (rw !== 0 && dev) dev.write((data >>> sh) & 0xFF);
        if (rw !== 1) out |= ((dev ? dev.read() : 0) & 0xFF) << sh;
      }
      if (rw !== 1) regs[base + 4] = out >>> 0;
    }
    regs[base + 3] = (cr & ~1) >>> 0;
    regs[base] |= 0x08;                                               // TCINT
  }
  updateExiInterrupt() {
    const regs = this.regs.exi;
    if (this.memCard && this.memCard.pendingIrq) { this.memCard.pendingIrq = false; regs[0] |= 0x02; }
    let on = false;
    for (let ch = 0; ch < 3; ch++) {
      const c = regs[ch * 5];
      if (((c & 0x3) === 0x3) || ((c & 0xC) === 0xC) || ((c & 0xC00) === 0xC00)) on = true;
    }
    if (on) this.regs.pi_intsr |= PI_INT.EXI; else this.regs.pi_intsr &= ~PI_INT.EXI;
  }

  /* SI: transferencia de comando a un mando. Solo el puerto 1 tiene mando conectado. */
  siComCsrWrite(v) {
    const IDX = 0x34 >> 2;
    if (v & 1) {
      const ch = (v >>> 1) & 3;
      if (ch !== 0) {
        this.regs.si[IDX] = ((v & ~1) | 0x80000000 | 0x20000000) >>> 0; // TCINT + COMERR (sin respuesta)
        this.regs.siSr |= 0x08 << ((3 - ch) * 8);
      } else {
        const cmd = (this.regs.siBuf[0] >>> 24) & 0xFF;
        if (cmd === 0x00 || cmd === 0xFF) { this.regs.siBuf[0] = 0x09000000; this.regs.siBuf[1] = 0; }
        else if (cmd === 0x40) { this.regs.siBuf[0] = this.padHi(); this.regs.siBuf[1] = this.padLo(); }
        // origen: botones, stick X/Y, C-stick X/Y, L, R (y analógicos A/B): sticks centrados en 0x80
        else if (cmd === 0x41 || cmd === 0x42) { this.regs.siBuf[0] = 0x00808080; this.regs.siBuf[1] = 0x80800000; this.regs.siBuf[2] = 0; }
        this.regs.si[IDX] = ((v & ~1 & ~0x20000000) | 0x80000000) >>> 0;
      }
      if (v & 0x40000000) this.regs.pi_intsr |= PI_INT.SI;
    } else {
      if (v & 0x80000000) { this.regs.si[IDX] &= ~0x80000000; this.regs.pi_intsr &= ~PI_INT.SI; }
      this.regs.si[IDX] = ((this.regs.si[IDX] & 0x80000000) | (v & 0x7FFFFFFF)) >>> 0;
    }
  }

  async triggerDiDma() {
    this.bootActivity.dvdUsed = true;
    this.dvdReads++; this.devCounts.di++;
    const gen = this.discGeneration;
    const cmd = (this.regs.di_cmdbuf0 >>> 24) & 0xFF, isDma = (this.regs.di_cr & 2) !== 0;
    const memPhys = (this.regs.di_mar & 0x01FFFFE0) >>> 0;
    const len = (this.regs.di_length & 0x03FFFFE0) >>> 0;

    if (cmd === 0xA8 && isDma && len > 0 && this.reader) {
      const discOff = (this.regs.di_cmdbuf1 * 4) >>> 0;
      this.traceMmio("DI_READ " + hex32(discOff) + " -> " + hex32(memPhys) + " (" + len + "B)");
      // Las ISO recortadas acaban justo tras el último archivo y el juego lee múltiplos de 32 bytes o de un sector: si
      // solo falta la cola de la lectura, se completa con ceros en vez de dar error de disco.
      if (memPhys + len <= MEM1_SIZE && discOff < this.reader.size && discOff + len <= this.reader.size + 2048) {
        if (this.diDmaAt !== AI_DMA_IDLE) this.diDmaDone();   // no se solapan: la anterior termina antes
        // Datos ya en la caché (lo normal con la lectura adelantada): la CPU sigue corriendo y el fin llega como
        // un evento tras el tiempo de la transferencia. Antes la CPU se paraba en cada lectura hasta el siguiente
        // frame del navegador, así que una carga de RE4 (cientos de lecturas de 128 KB) se arrastraba a 3 VPS y
        // el sonido se quedaba sin datos mientras tanto.
        const ready = this.cpu && this.reader.peek ? this.reader.peek(discOff, len) : null;
        if (ready) {
          this.diPending = { bytes: ready, memPhys, len };
          this.diDmaAt = this.cpu.totalInsns + Math.max(DI_DMA_MIN_CYCLES, len * DI_DMA_CYCLES_PER_BYTE);
          this.updateNextEvent();
          return;
        }
        this.diBusy = (this.diBusy || 0) + 1;
        try {
          // Una lectura de una sesión anterior (reset, estado cargado) no descuenta: el contador ya se puso a cero
          const bytes = await this.reader.readBytes(discOff, len).finally(() => { if (gen === this.discGeneration) this.diBusy--; });
          if (gen !== this.discGeneration) return; // se cargó otra ISO / reset mientras leíamos
          this.mem8.set(bytes, memPhys);
          if (bytes.length < len) this.mem8.fill(0, memPhys + bytes.length, memPhys + len);
          this.notifyRange(memPhys, len);
          this.regs.di_mar = (memPhys + len) >>> 0;
          this.regs.di_length = 0;
          this.completeDi(false);
        } catch (e) {
          if (gen === this.discGeneration) { this.completeDi(true); if (this.onDiscError) this.onDiscError(e); }
        }
        // La CPU paró a esperar estos datos: que siga ya, sin esperar al siguiente frame del navegador
        if (gen === this.discGeneration && this.onDiDone) { const w = this.onDiDone; this.onDiDone = null; w(); }
      } else {
        this.traceMmio("DI_READ fuera de rango " + hex32(memPhys) + "+" + len);
        this.regs.di_length = 0;
        this.completeDi(true);
      }
    } else if (cmd === 0x12 && isDma && len >= 32) {
      if (memPhys + 32 <= MEM1_SIZE) {
        this.mem8.fill(0, memPhys, memPhys + 32);
        this.write32(MEM1_BASE + memPhys, 0x00000002);       // ID de unidad
        this.write32(MEM1_BASE + memPhys + 4, 0x20020402);
      }
      this.regs.di_length = 0; this.completeDi(false);
    } else {
      // Comandos inmediatos: 0xE0 (error), 0xE1-E4 (streaming), 0xAB (seek), 0xE3 (stop motor)...
      this.traceMmio("DI_IMM 0x" + cmd.toString(16));
      this.regs.di_immbuf = 0;
      this.completeDi(false);
    }
  }

  initOsLowMem(bootBytes, bi2Bytes, fstBytes, boot, bi2) {
    this.mem8.set(bootBytes.subarray(0, 0x20), 0);
    const align32 = n => (n + 31) & ~31;
    const fstRamAddr = (MEM1_END - align32(Math.max(boot.fstSize, boot.fstMaxSize))) >>> 0;
    const bi2RamAddr = (fstRamAddr - BI2_FULL_SIZE) >>> 0;
    this.mem8.set(fstBytes, fstRamAddr - MEM1_BASE); this.mem8.set(bi2Bytes, bi2RamAddr - MEM1_BASE);
    this.write32(0x80000020, 0x0D15EA5E); this.write32(0x80000024, 1);
    this.write32(0x80000028, MEM1_SIZE); this.write32(0x8000002C, 3);
    this.write32(0x80000030, 0x80500000); this.write32(0x80000034, bi2RamAddr);
    this.write32(0x80000038, fstRamAddr); this.write32(0x8000003C, boot.fstMaxSize || boot.fstSize);
    this.write32(0x800000CC, boot.regionInfo.tvMode); this.write32(0x800000D0, ARAM_SIZE);
    this.write32(0x800000F0, bi2.simMemSize || MEM1_SIZE); this.write32(0x800000F4, bi2RamAddr);
    this.write32(0x800000F8, 162000000); this.write32(0x800000FC, CPU_CLOCK_HZ);
    // 0x800030D8: tiempo de sistema del OS (OSTime de 64 bits que se suma al time base). Debe empezar en 0;
    // un valor basura aquí deja todas las alarmas (y con ellas la detección de mandos del SI) sin disparar.
    this.write32(0x800030D8, 0); this.write32(0x800030DC, 0);
  }
}

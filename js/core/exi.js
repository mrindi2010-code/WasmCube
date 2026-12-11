/* WasmCube — dispositivos EXI: Memory Card (ranura A) e IPL/RTC/SRAM (canal 0, dispositivo 1).
 * El bus (bus.js) mueve los bytes de las transferencias inmediatas y DMA; estos objetos responden byte a byte
 * como el hardware real, a partir de la documentación pública del protocolo de la Memory Card. */
"use strict";

const MC_STATUS = { READY: 0x01, PROGRAM_ERROR: 0x08, ERASE_ERROR: 0x10, SLEEP: 0x20, UNLOCKED: 0x40, BUSY: 0x80 };

class ExiMemoryCard {
  /** @param {Uint8Array} data imagen .raw de la tarjeta  @param {Function} onDirty llamado tras escribir */
  constructor(data, onDirty) {
    this.data = data; this.onDirty = onDirty || (() => {});
    this.id = (data.length / (128 * 1024)) >>> 0;   // tamaño en Mbit: 2 MB → 0x10 (251 bloques)
    this.status = MC_STATUS.READY | MC_STATUS.UNLOCKED; // desbloqueada: el SDK no necesita el reto del DSP
    this.irqEnabled = false; this.pendingIrq = false;
    this.cmd = []; this.addr = 0; this.readPos = 0;
  }
  select() { this.cmd = []; this.readPos = 0; }
  /* Al soltar el chip select se ejecutan borrado y programación (como en la flash real). */
  deselect() {
    const c = this.cmd, op = c[0];
    if (op === 0xF1 && c.length >= 3) {                              // borrar sector (8 KB)
      const a = (((c[1] & 0x7F) << 17) | (c[2] << 9)) & ~0x1FFF;
      if (a < this.data.length) this.data.fill(0xFF, a, Math.min(this.data.length, a + 0x2000));
      this.done();
    } else if (op === 0xF4 && c.length >= 3) {                       // borrar tarjeta
      this.data.fill(0xFF); this.done();
    } else if (op === 0xF2 && c.length > 5) {                        // programar página (hasta 128 bytes)
      const a = this.decodeAddr(c), page = a & ~0x7F;
      for (let i = 5; i < c.length; i++) { const p = page + ((a + i - 5) & 0x7F); if (p < this.data.length) this.data[p] = c[i]; }
      this.done();
    } else if (op === 0x89) {                                        // limpiar estado
      this.status &= ~(MC_STATUS.PROGRAM_ERROR | MC_STATUS.ERASE_ERROR);
    }
    this.cmd = [];
  }
  done() { this.onDirty(); if (this.irqEnabled) this.pendingIrq = true; }
  decodeAddr(c) { return (((c[1] & 0x7F) << 17) | (c[2] << 9) | ((c[3] & 3) << 7) | (c[4] & 0x7F)) >>> 0; }
  write(b) {
    const c = this.cmd;
    if (c.length < 256) c.push(b & 0xFF);
    else if (c[0] === 0xF2) c.push(b & 0xFF);
    if (c[0] === 0x81 && c.length === 2) this.irqEnabled = (b & 1) !== 0;
    if (c[0] === 0x52 && c.length === 5) { this.addr = this.decodeAddr(c); this.readPos = 0; }
  }
  read() {
    const c = this.cmd, op = c[0];
    if (op === 0x00) {                                               // ID de EXI (big-endian)
      const k = this.readPos++;
      return k < 4 ? (this.id >>> ((3 - k) * 8)) & 0xFF : 0;
    }
    if (op === 0x83) return this.status;                             // estado
    if (op === 0x52) {                                               // lectura de la matriz
      const p = (this.addr + this.readPos++) % this.data.length;
      return this.data[p];
    }
    return 0xFF;
  }
}

/* ---- Formato de la Memory Card (como CARDFormat del SDK) ----
 * Bloque 0: cabecera (serie derivada del flash ID de la SRAM y la hora de formateo), bloques 1-2: directorio,
 * bloques 3-4: tabla de asignación. Todas con sumas de control. Una tarjeta en blanco (0xFF) hace que el juego
 * diga "la tarjeta está dañada, ¿formatear o jugar sin guardar?"; Dolphin evita eso creando tarjetas ya formateadas. */
const MC_BLOCK = 0x2000, MC_VALID_SIZES = [0x80000, 0x100000, 0x200000, 0x400000, 0x800000, 0x1000000];

function mcChecksum(d, off, len) {
  let sum = 0, inv = 0;
  for (let i = off; i < off + len; i += 2) { const w = (d[i] << 8) | d[i + 1]; sum = (sum + w) & 0xFFFF; inv = (inv + (w ^ 0xFFFF)) & 0xFFFF; }
  return [sum === 0xFFFF ? 0 : sum, inv === 0xFFFF ? 0 : inv];
}
function mcPut16(d, o, v) { d[o] = (v >>> 8) & 0xFF; d[o + 1] = v & 0xFF; }
function mcGet16(d, o) { return (d[o] << 8) | d[o + 1]; }
function mcSealed(d, off, len) { const [s, i] = mcChecksum(d, off, len); return mcGet16(d, off + len) === s && mcGet16(d, off + len + 2) === i; }
function mcSeal(d, off, len) { const [s, i] = mcChecksum(d, off, len); mcPut16(d, off + len, s); mcPut16(d, off + len + 2, i); }

/* Mismo generador que el SDK y Dolphin: rand = (rand * 0x41C64E6D + 0x3039) >> 16 sobre 64 bits. */
function mcSerialMask(formatTime) {
  const M = (1n << 64n) - 1n, out = new Uint8Array(12);
  let r = BigInt.asUintN(64, formatTime);
  for (let i = 0; i < 12; i++) {
    r = ((r * 0x41C64E6Dn + 0x3039n) & M) >> 16n; out[i] = Number(r & 0xFFn);
    r = (((r * 0x41C64E6Dn + 0x3039n) & M) >> 16n) & 0x7FFFn;
  }
  return out;
}
function mcFormatTime(d) { let t = 0n; for (let i = 0; i < 8; i++) t = (t << 8n) | BigInt(d[0x0C + i]); return t; }

function mcIsBlank(d) { for (let i = 0; i < 0x200; i++) if (d[i] !== 0xFF) return false; return true; }
function mcHeaderOk(d) { return d.length >= 5 * MC_BLOCK && mcSealed(d, 0, 0x1FC); }

/** Formatea `d` (tarjeta de d.length bytes) como lo haría el SDK con flash ID 0 en la SRAM.  @param encode 0=ANSI 1=SJIS */
function mcFormat(d, encode = 0) {
  d.fill(0xFF);
  const secs = BigInt(Math.max(0, Math.floor(Date.now() / 1000) - 946684800));
  const time = secs * 40500000n;                                   // OSTime: ticks del bus (40,5 MHz) desde el 1-1-2000
  const mask = mcSerialMask(time);
  for (let i = 0; i < 12; i++) d[i] = mask[i];                     // flash ID 0 + rand
  for (let i = 0; i < 8; i++) d[0x0C + i] = Number((time >> BigInt(56 - i * 8)) & 0xFFn);
  d.fill(0, 0x14, 0x20);                                           // sesgo del RTC, idioma, estado DTV
  mcPut16(d, 0x20, 0);                                             // formateada en la ranura A
  mcPut16(d, 0x22, (d.length / 0x20000) >>> 0);                    // tamaño en Mbit
  mcPut16(d, 0x24, encode);
  mcSeal(d, 0, 0x1FC);
  for (let k = 0; k < 2; k++) {                                    // directorio (vacío) ×2
    const o = (1 + k) * MC_BLOCK;
    mcPut16(d, o + 0x1FFA, k); mcSeal(d, o, 0x1FFC);
  }
  const blocks = d.length / MC_BLOCK;
  for (let k = 0; k < 2; k++) {                                    // tabla de asignación ×2
    const o = (3 + k) * MC_BLOCK;
    d.fill(0, o, o + MC_BLOCK);
    mcPut16(d, o + 4, k); mcPut16(d, o + 6, blocks - 5); mcPut16(d, o + 8, 4);   // código, bloques libres, último usado
    const [s, i] = mcChecksum(d, o + 4, 0x1FFC); mcPut16(d, o, s); mcPut16(d, o + 2, i);
  }
  return d;
}

/* Flash ID que debe tener la SRAM para que el SDK acepte esta tarjeta (VerifyID compara serial[i] con
 * flashID[i] + rand). Así valen tarjetas formateadas en otra consola o en Dolphin (igual que SetCardFlashID de Dolphin). */
function mcFlashIdFor(d) {
  const mask = mcSerialMask(mcFormatTime(d)), id = new Uint8Array(12);
  for (let i = 0; i < 12; i++) id[i] = (d[i] - mask[i]) & 0xFF;
  return id;
}

/* IPL: RTC (segundos desde el 1-1-2000) y SRAM de 64 bytes con sumas válidas. La ROM (fuentes del BIOS) no se
 * incluye: es código de Nintendo; las lecturas devuelven ceros. */
class ExiIpl {
  constructor(region) {
    this.sram = new Uint8Array(64);
    this.sram[0x12] = 0;                                             // idioma: inglés
    this.sram[0x13] = 0x24;                                          // flags: sonido estéreo + IPL ya configurado
    if (region === 1) this.sram[0x11] = 0;                           // PAL
    this.fixChecksums();
    this.cmd = 0; this.n = 0; this.pos = 0;
  }
  fixChecksums() {
    const s = this.sram;
    let sum = 0, inv = 0;
    for (let o = 0x0C; o < 0x14; o += 2) { const w = (s[o] << 8) | s[o + 1]; sum = (sum + w) & 0xFFFF; inv = (inv + (~w & 0xFFFF)) & 0xFFFF; }
    s[0] = sum >> 8; s[1] = sum & 255; s[2] = inv >> 8; s[3] = inv & 255;
    for (let k = 0; k < 2; k++) {                                    // suma del flash ID de cada ranura
      let c = 0; for (let i = 0; i < 12; i++) c = (c + s[0x14 + k * 12 + i]) & 0xFF;
      s[0x3A + k] = (c ^ 0xFF) & 0xFF;
    }
  }
  /** Modo EuRGB60 ("PAL60", bit 6 del byte 0x11): los juegos PAL que lo admiten preguntan al arrancar si se quiere
   * jugar a 60 Hz (Sunshine: "Would you like to display in 60Hz mode?", Sí por defecto). */
  setEuRgb60(on) { this.sram[0x11] = on ? (this.sram[0x11] | 0x40) : (this.sram[0x11] & ~0x40); this.fixChecksums(); }
  /** Copia el flash ID de la tarjeta de la ranura `slot` a la SRAM (0x14 + slot·12) y rehace las sumas. */
  setCardFlashId(slot, id) { this.sram.set(id, 0x14 + slot * 12); this.fixChecksums(); }
  select() { this.cmd = 0; this.n = 0; this.pos = 0; }
  deselect() { if (this.isSram() && (this.cmd & 0x80000000)) this.fixChecksums(); }
  isRtc() { return ((this.cmd & 0x7FFFFF00) >>> 0) === 0x20000000; }
  isSram() { return ((this.cmd & 0x7FFFFF00) >>> 0) === 0x20000100; }
  rtc() { return (Math.floor(Date.now() / 1000) - 946684800) >>> 0; }
  write(b) {
    if (this.n < 4) { this.cmd = ((this.cmd << 8) | (b & 0xFF)) >>> 0; this.n++; if (this.n === 4) this.pos = this.isSram() ? (((this.cmd & 0x7FFFFFFF) - 0x20000100) >>> 6) & 63 : 0; return; }
    if (this.isSram() && (this.cmd & 0x80000000)) { this.sram[this.pos & 63] = b & 0xFF; this.pos++; }
  }
  read() {
    if (this.n < 4) return 0;
    if (this.isRtc()) { const k = this.pos++; return k < 4 ? (this.rtc() >>> ((3 - k) * 8)) & 0xFF : 0; }
    if (this.isSram()) return this.sram[(this.pos++) & 63];
    return 0;
  }
}

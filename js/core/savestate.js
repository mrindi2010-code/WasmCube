/* WasmCube — estados guardados (savestates): RAM, ARAM, CPU, registros de hardware y de GX.
 * Formato: "CWSS" + versión + JSON (con referencias a bloques binarios) + bloques, todo comprimido con gzip.
 * Lo que vive en la GPU (EFB, copias a textura) no se guarda: el juego lo vuelve a dibujar en el siguiente frame. */
"use strict";

const SAVESTATE_VERSION = 1;

const SS_CPU_FIELDS = ["gpr", "fpr", "ps1", "gqr", "sprg", "sr", "sprMisc", "cr", "xer", "lr", "ctr", "msr", "pc", "npc", "fpscr",
  "hid0", "hid2", "l2cr", "srr0", "srr1", "wpar", "dec", "decPending", "tb", "tbAcc", "totalInsns", "eeRaised", "idleInsns", "irqCount"];
const SS_BUS_FIELDS = ["mem8", "aram8", "lc8", "regs", "dspQueue", "dspRom", "dspUcode", "fieldCount", "nextFieldAt", "aiDmaAt", "aiDmaLen", "aiDmaFrom", "arDmaAt", "insnsPerField",
  "bootActivity", "devCounts", "dvdReads", "gxWgp", "gxWgpPos", "memCard", "ipl"];
const SS_GFX_FIELDS = ["bp", "cp", "xf", "tevReg", "konst", "tmem", "bpMask", "clearColor", "clearZ", "efbCopies", "frameNo"];
const SS_SKIP = new Set(["bus", "data", "onDirty"]);      // referencias que no se guardan (la tarjeta tiene su propio guardado)
const SS_CLASSES = () => ({ DspUcodeHle: typeof DspUcodeHle !== "undefined" ? DspUcodeHle : null,
  ExiMemoryCard: typeof ExiMemoryCard !== "undefined" ? ExiMemoryCard : null, ExiIpl: typeof ExiIpl !== "undefined" ? ExiIpl : null });

function ssPack(v, blobs) {
  if (v === null || typeof v !== "object") return typeof v === "function" ? undefined : v;
  if (ArrayBuffer.isView(v)) { blobs.push(new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice()); return { $t: v.constructor.name, $b: blobs.length - 1 }; }
  if (Array.isArray(v)) return v.map(x => ssPack(x, blobs));
  const cls = v.constructor && v.constructor !== Object ? v.constructor.name : null;
  if (cls && !(cls in SS_CLASSES())) return undefined;
  const o = cls ? { $c: cls } : {};
  for (const k of Object.keys(v)) { if (SS_SKIP.has(k)) continue; const p = ssPack(v[k], blobs); if (p !== undefined) o[k] = p; }
  return o;
}

function ssUnpack(p, blobs, cur, ctx) {
  if (p === null || typeof p !== "object") return p;
  if (Array.isArray(p)) return p.map(x => ssUnpack(x, blobs, undefined, ctx));
  if (p.$t) {
    const b = blobs[p.$b], C = globalThis[p.$t];
    if (cur && ArrayBuffer.isView(cur) && cur.byteLength === b.byteLength) { new Uint8Array(cur.buffer, cur.byteOffset, cur.byteLength).set(b); return cur; }
    const copy = b.slice(); return new C(copy.buffer, 0, copy.byteLength / C.BYTES_PER_ELEMENT);
  }
  let o = cur;
  if (p.$c) {
    const C = SS_CLASSES()[p.$c];
    // El ucode se rehace entero: sus campos se crean sobre la marcha y los que no trae el estado serían de la partida actual
    if (!o || !(o instanceof C) || p.$c === "DspUcodeHle") { o = Object.create(C.prototype); o.bus = ctx.bus; }
  } else if (!o || typeof o !== "object") o = {};
  for (const k of Object.keys(p)) if (k !== "$c") o[k] = ssUnpack(p[k], blobs, o[k], ctx);
  return o;
}

function ssPick(obj, fields, blobs) { const o = {}; for (const f of fields) if (obj[f] !== undefined) o[f] = ssPack(obj[f], blobs); return o; }
function ssPut(obj, packed, blobs, ctx) { for (const k of Object.keys(packed)) obj[k] = ssUnpack(packed[k], blobs, obj[k], ctx); }

async function ssGzip(bytes, mode) {
  const s = new Blob([bytes]).stream().pipeThrough(mode ? new CompressionStream("gzip") : new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/* Captura el estado del emulador → Uint8Array (comprimido). */
async function createSavestate(emu) {
  const blobs = [], cpu = emu.cpu, bus = emu.bus, gfx = emu.gfx;
  if (gfx.hw) gfx.hw.flush();
  const head = { v: SAVESTATE_VERSION, game: emu.disc && emu.disc.boot.gameId, time: Date.now(),
    cpu: ssPick(cpu, SS_CPU_FIELDS, blobs), bus: ssPick(bus, SS_BUS_FIELDS, blobs), gfx: ssPick(gfx, SS_GFX_FIELDS, blobs) };
  // La Memory Card va dentro del estado: el juego guarda en RAM una copia de su directorio y, si al cargar un
  // estado antiguo la tarjeta fuera más nueva, el siguiente guardado del juego podría dañar las partidas.
  if (bus.memCard && bus.memCard.data) { blobs.push(bus.memCard.data.slice()); head.card = blobs.length - 1; }
  const json = new TextEncoder().encode(JSON.stringify(head));
  let size = 12 + json.length; for (const b of blobs) size += 4 + b.length;
  const out = new Uint8Array(size), dv = new DataView(out.buffer);
  out.set([0x43, 0x57, 0x53, 0x53]); dv.setUint32(4, SAVESTATE_VERSION); dv.setUint32(8, json.length); out.set(json, 12);
  let o = 12 + json.length;
  for (const b of blobs) { dv.setUint32(o, b.length); out.set(b, o + 4); o += 4 + b.length; }
  return ssGzip(out, true);
}

const SS_ARRAYS = new Set(["Uint8Array", "Int8Array", "Uint8ClampedArray", "Uint16Array", "Int16Array", "Uint32Array", "Int32Array", "Float32Array", "Float64Array"]);
/* Comprueba el estado entero antes de tocar nada: si el archivo está cortado o dañado, la partida en curso sigue intacta. */
function ssCheck(p, blobs) {
  if (p === null || typeof p !== "object") return;
  if (Array.isArray(p)) { for (const x of p) ssCheck(x, blobs); return; }
  if (p.$t !== undefined) {
    if (!SS_ARRAYS.has(p.$t) || !blobs[p.$b] || blobs[p.$b].length % globalThis[p.$t].BYTES_PER_ELEMENT) throw new Error("bloque no válido");
    return;
  }
  if (p.$c !== undefined && !SS_CLASSES()[p.$c]) throw new Error("clase desconocida");
  for (const k of Object.keys(p)) ssCheck(p[k], blobs);
}
/* Las memorias y los registros se rellenan en su sitio (el JIT captura sus vistas): tienen que medir lo mismo. */
function ssCheckSizes(obj, packed, fields, blobs) {
  if (!packed || typeof packed !== "object") throw new Error("faltan datos");
  for (const k of Object.keys(packed)) {
    if (!fields.includes(k)) throw new Error("campo desconocido " + k);
    if (ArrayBuffer.isView(obj[k]) && !(packed[k] && packed[k].$t && blobs[packed[k].$b].length === obj[k].byteLength)) throw new Error("tamaño de " + k);
  }
}
/* Descomprime y separa cabecera y bloques. */
async function ssParse(gz) {
  const raw = await ssGzip(gz, false), dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw[0] !== 0x43 || raw[1] !== 0x57 || raw[2] !== 0x53 || raw[3] !== 0x53) throw new Error("firma");
  if (dv.getUint32(4) !== SAVESTATE_VERSION) return { version: dv.getUint32(4) };
  const jl = dv.getUint32(8), head = JSON.parse(new TextDecoder().decode(raw.subarray(12, 12 + jl)));
  const blobs = []; let o = 12 + jl;
  while (o < raw.length) {
    const n = dv.getUint32(o);
    if (o + 4 + n > raw.length) throw new Error("archivo cortado");
    blobs.push(raw.subarray(o + 4, o + 4 + n)); o += 4 + n;
  }
  return { version: SAVESTATE_VERSION, head, blobs };
}

/* Restaura un estado creado por createSavestate. Devuelve la cabecera (juego, fecha). */
async function loadSavestate(emu, gz) {
  const bad = e => new Error("El archivo no es un estado de WasmCube o está dañado (" + (e && e.message || e) + ").");
  let st;
  try { st = await ssParse(gz); } catch (e) { throw bad(e); }
  if (st.version !== SAVESTATE_VERSION) throw new Error("Estado de otra versión de WasmCube.");
  const { head, blobs } = st;
  if (emu.disc && head.game && head.game !== emu.disc.boot.gameId) throw new Error("Este estado es de otro juego (" + head.game + ").");
  const cpu = emu.cpu, bus = emu.bus, gfx = emu.gfx, ctx = { bus };
  try {
    ssCheck(head, blobs);
    ssCheckSizes(cpu, head.cpu, SS_CPU_FIELDS, blobs); ssCheckSizes(bus, head.bus, SS_BUS_FIELDS, blobs); ssCheckSizes(gfx, head.gfx, SS_GFX_FIELDS, blobs);
  } catch (e) { throw bad(e); }
  ssPut(cpu, head.cpu, blobs, ctx); ssPut(bus, head.bus, blobs, ctx); ssPut(gfx, head.gfx, blobs, ctx);
  // El tamaño que anuncia la tarjeta es el de la conectada ahora, que puede no ser la del estado (tarjeta importada)
  if (bus.memCard && bus.memCard.data) bus.memCard.id = (bus.memCard.data.length / 0x20000) >>> 0;
  // Bytes de la tarjeta del estado (los aplica Emulator.loadState, que también la guarda en disco)
  head.cardBytes = head.card !== undefined && blobs[head.card] ? blobs[head.card].slice() : null;
  // Todo lo derivado se reconstruye: código JIT, cachés de vértices/texturas/estado, lecturas de DVD en curso
  cpu.blockTags.fill(0); cpu.blockObjs.fill(undefined); bus.clearJitSlots();
  bus.codePage.fill(0); bus.codeLine.fill(0); for (let i = 0; i < bus.pageGen.length; i++) bus.pageGen[i]++;
  bus.discGeneration++; bus.diBusy = 0; bus.updateWgpTarget();
  // Lectura de DVD a medias al guardar (DI_CR con TSTART): la lectura asíncrona del archivo se perdió con la sesión
  // anterior. Se vuelve a pedir con los mismos registros; si no, el juego espera un aviso que nunca llega y, tras
  // la cinemática (RE4 lee el disco al terminarla), se queda en negro y acaba en "An error has occurred".
  bus.diDmaAt = AI_DMA_IDLE; bus.diPending = null; bus.onDiDone = null;
  if ((bus.regs.di_cr & 1) && bus.reader) bus.triggerDiDma();
  // DMA de audio: si el estado no lo traía (estados antiguos) o no cuadra con el reloj, se arranca de nuevo
  const aiNow = cpu.totalInsns;
  if (!(bus.regs.dsp[0x36 >> 1] & 0x8000)) bus.aiDmaAt = AI_DMA_IDLE;
  else if (!(bus.aiDmaAt >= aiNow - CPU_CLOCK_HZ && bus.aiDmaAt <= aiNow + CPU_CLOCK_HZ)) { bus.aiDmaAt = AI_DMA_IDLE; bus.aiDmaControl(); }
  // DMA de ARAM a medias: si el estado no lo traía o no cuadra con el reloj, se da por terminado ahora
  if (head.bus.arDmaAt === undefined) bus.arDmaAt = AI_DMA_IDLE;
  if (!(bus.arDmaAt === AI_DMA_IDLE || (bus.arDmaAt >= aiNow - CPU_CLOCK_HZ && bus.arDmaAt <= aiNow + CPU_CLOCK_HZ))) bus.aramDmaDone();
  else if (bus.arDmaAt === AI_DMA_IDLE) bus.regs.dsp[DSP_CSR] &= ~0x0200;
  // La frecuencia de campo sale de la temporización del VI guardada (p. ej. un juego PAL que eligió 60 Hz)
  bus.tvMode = Math.round(CPU_CLOCK_HZ / bus.insnsPerField) === 50 ? 1 : 0;
  bus.updateNextEvent();
  if (bus.audioOut) bus.audioOut.clear();
  // Estados de versiones anteriores con AX: el saludo de JAudio tapaba el buzón y el audio quedaba parado
  if (bus.dspUcode && bus.dspUcode.family === "ax") bus.dspDropMail(0xF3551111);
  cpu.halted = false; cpu.haltReason = "";
  gfx.afterStateLoad();
  return head;
}

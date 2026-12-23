/* WasmCube — lectura de imagen ISO/GCM y parsers de cabeceras (boot.bin, DOL, FST, banner). */
"use strict";

const DISC_RETRY_MS = [100, 400, 1500];     // esperas entre reintentos de una lectura fallida

/* Lector por streaming con caché LRU de bloques: la ISO nunca se carga entera en RAM
 * (importante en Chromebooks de 4 GB) y las lecturas repetidas del DVD no tocan disco. */
class DiscStreamReader {
  constructor(file, cacheBlocks = 48) {
    this.file = file; this.size = file.size; this.totalBytesRead = 0;
    this.blockSize = 256 * 1024; this.maxBlocks = Math.max(12, cacheBlocks); this.cache = new Map();
    // Cada lectura del archivo (Blob.slice) cuesta 20-30 ms en Chrome/Brave aunque sea de 32 bytes, así que se
    // leen tramos de varios bloques de una vez y, cuando el juego lee seguido (lo normal al cargar una zona o en
    // el streaming de las cinemáticas), el tramo siguiente se pide antes de que haga falta.
    this.runBlocks = 4; this.pending = new Map(); this.lastIdx = -2;
    this.lastBlock = Math.ceil(this.size / this.blockSize);
  }
  /* Lee del archivo con reintentos: un disco externo que se duerme o una unidad de red fallan a veces una sola vez, y
   * sin reintentar el juego recibía un error de lectura del DVD y se quedaba en su pantalla de error. */
  async _read(off, end) {
    for (let i = 0; ; i++) {
      try { return new Uint8Array(await this.file.slice(off, end).arrayBuffer()); }
      catch (e) {
        if (i >= DISC_RETRY_MS.length) throw new Error("No se puede leer el archivo del juego (¿se movió, se borró o se desconectó el disco?). Vuelve a cargarlo.", { cause: e });
        await new Promise(r => setTimeout(r, DISC_RETRY_MS[i]));
      }
    }
  }
  _put(idx, b) {
    this.cache.delete(idx); this.cache.set(idx, b);
    while (this.cache.size > this.maxBlocks) this.cache.delete(this.cache.keys().next().value);
  }
  /* Pide de una vez hasta runBlocks bloques seguidos a partir de idx (los que no estén ya en caché o pedidos). */
  _fetchRun(idx) {
    const bs = this.blockSize;
    let n = 0;
    while (n < this.runBlocks && idx + n < this.lastBlock && !this.cache.has(idx + n) && !this.pending.has(idx + n)) n++;
    if (!n) return null;
    const p = this._read(idx * bs, Math.min(this.size, (idx + n) * bs)).then(all => {
      this.totalBytesRead += all.length;
      for (let k = 0; k < n && k * bs < all.length; k++) this._put(idx + k, all.subarray(k * bs, Math.min(all.length, (k + 1) * bs)));
    }).finally(() => { for (let k = 0; k < n; k++) if (this.pending.get(idx + k) === p) this.pending.delete(idx + k); });
    for (let k = 0; k < n; k++) this.pending.set(idx + k, p);
    return p;
  }
  /* Lectura seguida: se mantiene pedido al menos un tramo por delante del bloque que se acaba de usar. */
  _ahead(idx) {
    const seq = idx === this.lastIdx || idx === this.lastIdx + 1;
    this.lastIdx = idx;
    if (!seq) return;
    for (let k = 1; k <= this.runBlocks; k++) {
      const n = idx + k;
      if (n >= this.lastBlock) return;
      if (!this.cache.has(n) && !this.pending.has(n)) { const p = this._fetchRun(n); if (p) p.catch(() => {}); return; }
    }
  }
  async _block(idx) {
    let b = this.cache.get(idx);
    if (b) this._put(idx, b);                          // el más reciente para la LRU
    else {
      await (this.pending.get(idx) || this._fetchRun(idx));
      b = this.cache.get(idx);
      if (!b) {                                        // expulsado antes de usarlo: se lee solo
        const off = idx * this.blockSize;
        b = await this._read(off, Math.min(this.size, off + this.blockSize));
        this.totalBytesRead += b.length; this._put(idx, b);
      }
    }
    this._ahead(idx);
    return b;
  }
  /* Sin esperar: los bytes si todo el tramo ya está en la caché, o null. */
  peek(off, len) {
    const bs = this.blockSize;
    if (len <= 0 || len > bs * 4 || off < 0 || off + len > this.size) return null;
    const i0 = Math.floor(off / bs), i1 = Math.floor((off + len - 1) / bs);
    for (let i = i0; i <= i1; i++) if (!this.cache.has(i)) return null;
    const out = new Uint8Array(len);
    let done = 0;
    for (let i = i0; i <= i1; i++) {
      const blk = this.cache.get(i), inner = off + done - i * bs, n = Math.min(len - done, blk.length - inner);
      out.set(blk.subarray(inner, inner + n), done); done += n;
      this._put(i, blk); this._ahead(i);
    }
    return out;
  }
  async readBytes(off, len) {
    off = Math.max(0, off); len = Math.max(0, Math.min(len, this.size - off));
    const out = new Uint8Array(len);
    // Lecturas grandes (carga del DOL, DMAs de varios MB) van directas, sin ensuciar la caché.
    if (len > this.blockSize * 4) {
      out.set(await this._read(off, off + len));
      this.totalBytesRead += len;
      return out;
    }
    let done = 0;
    while (done < len) {
      const pos = off + done, idx = Math.floor(pos / this.blockSize), inner = pos - idx * this.blockSize;
      const blk = await this._block(idx);
      const n = Math.min(len - done, blk.length - inner);
      if (n <= 0) break;
      out.set(blk.subarray(inner, inner + n), done);
      done += n;
    }
    return out;
  }
  async readView(off, len) { const b = await this.readBytes(off, len); return new DataView(b.buffer, b.byteOffset, b.byteLength); }
}

function parseBootHeader(view) {
  const b = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  const rKey = String.fromCharCode(b[3]), rInfo = REGION_CODES[rKey] || { name: rKey, encoding: "windows-1252", tvMode: 0 };
  return {
    gameId: String.fromCharCode(b[0], b[1], b[2], b[3]), makerCode: String.fromCharCode(b[4], b[5]),
    regionInfo: rInfo, magicWord: view.getUint32(0x1C, false) >>> 0,
    internalTitle: decodeCString(b, 0x20, 0x3E0, rInfo.encoding),
    dolOffset: view.getUint32(0x420, false) >>> 0, fstOffset: view.getUint32(0x424, false) >>> 0,
    fstSize: view.getUint32(0x428, false) >>> 0, fstMaxSize: view.getUint32(0x42C, false) >>> 0
  };
}

function parseDolHeader(view, dolOff) {
  const sections = []; let totalPayloadSize = 0;
  for (let i = 0; i < 7; i++) {
    const fo = view.getUint32(i * 4, false) >>> 0, ra = view.getUint32(0x48 + i * 4, false) >>> 0, sz = view.getUint32(0x90 + i * 4, false) >>> 0;
    if (sz && fo) { sections.push({ name: ".text" + i, discOffset: dolOff + fo, ramAddr: ra, size: sz, loaded: false }); totalPayloadSize += sz; }
  }
  for (let i = 0; i < 11; i++) {
    const fo = view.getUint32(0x1C + i * 4, false) >>> 0, ra = view.getUint32(0x64 + i * 4, false) >>> 0, sz = view.getUint32(0xAC + i * 4, false) >>> 0;
    if (sz && fo) { sections.push({ name: ".data" + i, discOffset: dolOff + fo, ramAddr: ra, size: sz, loaded: false }); totalPayloadSize += sz; }
  }
  return { sections, bssAddr: view.getUint32(0xD8, false) >>> 0, bssSize: view.getUint32(0xDC, false) >>> 0, entryPoint: view.getUint32(0xE0, false) >>> 0, totalPayloadSize };
}

function parseFst(view, enc) {
  const b = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  if (b.length < 12) return { totalEntries: 0, entries: [] };
  const totalEntries = Math.min(view.getUint32(8, false) >>> 0, Math.floor(b.length / 12));
  const strOff = totalEntries * 12;
  const entries = [], stack = [{ name: "", endIdx: totalEntries }];
  for (let i = 1; i < totalEntries; i++) {
    while (stack.length > 1 && i >= stack[stack.length - 1].endIdx) stack.pop();
    const base = i * 12, flags = view.getUint8(base);
    const nameOff = (view.getUint8(base + 1) << 16) | (view.getUint8(base + 2) << 8) | view.getUint8(base + 3);
    const p1 = view.getUint32(base + 4, false) >>> 0, p2 = view.getUint32(base + 8, false) >>> 0;
    const name = decodeCString(b, strOff + nameOff, 512, enc);
    const parent = stack.map(d => d.name).filter(Boolean).join("/");
    const fullPath = parent ? "/" + parent + "/" + name : "/" + name;
    if (flags === 1) { entries.push({ index: i, isDir: true, fullPath: fullPath + "/", offset: p1, size: p2 }); stack.push({ name, endIdx: p2 }); }
    else entries.push({ index: i, isDir: false, fullPath, offset: p1, size: p2 });
  }
  return { totalEntries, entries };
}

/* Banner opening.bnr: imagen 96×32 RGB5A3 en tiles 4×4 + textos. */
function decodeOpeningBanner(view, canvas, enc) {
  const b = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  const magic = String.fromCharCode(b[0], b[1], b[2], b[3]);
  if (magic !== "BNR1" && magic !== "BNR2") return null;
  const ctx = canvas.getContext("2d"), img = ctx.createImageData(96, 32), rgba = img.data;
  let src = 0x20;
  for (let ty = 0; ty < 32; ty += 4) for (let tx = 0; tx < 96; tx += 4)
    for (let py = 0; py < 4; py++) for (let px = 0; px < 4; px++) {
      const p = view.getUint16(src, false); src += 2;
      let r, g, bl, a;
      if (p & 0x8000) { r = ((p >> 10) & 0x1F) * 255 / 31; g = ((p >> 5) & 0x1F) * 255 / 31; bl = (p & 0x1F) * 255 / 31; a = 255; }
      else { a = ((p >> 12) & 7) * 255 / 7; r = ((p >> 8) & 15) * 17; g = ((p >> 4) & 15) * 17; bl = (p & 15) * 17; }
      const idx = ((ty + py) * 96 + (tx + px)) * 4; rgba[idx] = r | 0; rgba[idx + 1] = g | 0; rgba[idx + 2] = bl | 0; rgba[idx + 3] = a | 0;
    }
  ctx.putImageData(img, 0, 0);
  return {
    title: decodeCString(b, 0x1860, 0x40, enc) || decodeCString(b, 0x1820, 0x20, enc),
    maker: decodeCString(b, 0x18A0, 0x40, enc) || decodeCString(b, 0x1840, 0x20, enc)
  };
}

function evaluateCompatibility(boot, dol, fileSize, hasGl2) {
  const dolInBounds = boot.dolOffset > 0 && boot.dolOffset + DOL_HEADER_SIZE <= fileSize;
  const entryValid = dol.entryPoint >= MEM1_BASE && dol.entryPoint < MEM1_END;
  const memFits = dol.sections.every(s => s.ramAddr >= MEM1_BASE && (s.ramAddr + s.size) <= MEM1_END);
  const checks = [
    { label: "Firma GameCube", ok: boot.magicWord === GC_MAGIC_WORD },
    { label: "Ejecutable .DOL válido", ok: dolInBounds && dol.sections.length > 0 },
    { label: "Cabe en MEM1 (24 MB)", ok: memFits && entryValid },
    { label: "WebGL2 + WebAssembly", ok: hasGl2 && typeof WebAssembly === "object" }
  ];
  return { compatible: checks.every(c => c.ok), checks };
}

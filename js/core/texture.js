/* CubeWasm — formatos de textura de GX: decodificación (RAM → RGBA8) y codificación (copias EFB → textura).
 * Las texturas de GameCube están en bloques (tiles) big-endian. Píxeles decodificados en un Uint32
 * little-endian: r | g << 8 | b << 16 | a << 24 (el mismo empaquetado que el EFB). */
"use strict";

const TEXFMT = { I4: 0, I8: 1, IA4: 2, IA8: 3, RGB565: 4, RGB5A3: 5, RGBA8: 6, CI4: 8, CI8: 9, CI14X2: 10, CMPR: 14 };
/* [ancho de bloque, alto de bloque, bytes por bloque] */
const TEX_BLOCK = {
  0: [8, 8, 32], 1: [8, 4, 32], 2: [8, 4, 32], 3: [4, 4, 32], 4: [4, 4, 32], 5: [4, 4, 32], 6: [4, 4, 64],
  8: [8, 8, 32], 9: [8, 4, 32], 10: [4, 4, 32], 14: [8, 8, 32]
};

function texPack(r, g, b, a) { return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0; }
function texRgb565(v) { const r = (v >>> 11) & 31, g = (v >>> 5) & 63, b = v & 31; return texPack((r << 3) | (r >>> 2), (g << 2) | (g >>> 4), (b << 3) | (b >>> 2), 255); }
function texRgb5a3(v) {
  if (v & 0x8000) { const r = (v >>> 10) & 31, g = (v >>> 5) & 31, b = v & 31; return texPack((r << 3) | (r >>> 2), (g << 3) | (g >>> 2), (b << 3) | (b >>> 2), 255); }
  const a = (v >>> 12) & 7, r = (v >>> 8) & 15, g = (v >>> 4) & 15, b = v & 15;
  return texPack(r * 17, g * 17, b * 17, (a << 5) | (a << 2) | (a >>> 1));
}
function texIa8(v) { const a = v >>> 8, i = v & 255; return texPack(i, i, i, a); }
/* Entrada de paleta (TLUT) de 16 bits → RGBA */
function texTlutEntry(v, tlutFmt) { return tlutFmt === 1 ? texRgb565(v) : (tlutFmt === 2 ? texRgb5a3(v) : texIa8(v)); }

/** Tamaño en bytes en RAM de una textura de w×h en el formato dado (nivel 0). */
function texDataSize(w, h, fmt) {
  const b = TEX_BLOCK[fmt]; if (!b) return 0;
  return Math.ceil(w / b[0]) * Math.ceil(h / b[1]) * b[2];
}

/**
 * Decodifica una textura. `mem` = MEM1, `addr` = dirección física, `tlut` = { mem, off, fmt } para CI*.
 * Devuelve Uint32Array de w*h píxeles.
 */
function decodeGxTexture(mem, addr, w, h, fmt, tlut) {
  const out = new Uint32Array(w * h), blk = TEX_BLOCK[fmt];
  if (!blk) { out.fill(0xFFFF00FF); return out; }                       // formato desconocido: magenta
  const [bw, bh, bsz] = blk, bx = Math.ceil(w / bw), by = Math.ceil(h / bh), lim = mem.length;
  let p = addr;
  const pal = (fmt === 8 || fmt === 9 || fmt === 10) ? buildPalette(tlut, fmt === 8 ? 16 : (fmt === 9 ? 256 : 16384)) : null;
  for (let ty = 0; ty < by; ty++) {
    for (let tx = 0; tx < bx; tx++, p += bsz) {
      if (p + bsz > lim) return out;
      const x0 = tx * bw, y0 = ty * bh;
      switch (fmt) {
        case 0: case 8: // I4 / CI4: 2 píxeles por byte, nibble alto primero
          for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
            const byte = mem[p + y * 4 + (x >> 1)], v = (x & 1) ? (byte & 15) : (byte >> 4);
            put(x0 + x, y0 + y, fmt === 0 ? texPack(v * 17, v * 17, v * 17, v * 17) : pal[v]);
          }
          break;
        case 1: case 9: // I8 / CI8
          for (let y = 0; y < 4; y++) for (let x = 0; x < 8; x++) {
            const v = mem[p + y * 8 + x];
            put(x0 + x, y0 + y, fmt === 1 ? texPack(v, v, v, v) : pal[v]);
          }
          break;
        case 2: // IA4: nibble alto = alfa, bajo = intensidad
          for (let y = 0; y < 4; y++) for (let x = 0; x < 8; x++) {
            const v = mem[p + y * 8 + x], a = (v >> 4) * 17, i = (v & 15) * 17;
            put(x0 + x, y0 + y, texPack(i, i, i, a));
          }
          break;
        case 3: case 4: case 5: case 10: // 16 bits por píxel, bloques de 4×4
          for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
            const o = p + (y * 4 + x) * 2, v = (mem[o] << 8) | mem[o + 1];
            put(x0 + x, y0 + y, fmt === 3 ? texIa8(v) : fmt === 4 ? texRgb565(v) : fmt === 5 ? texRgb5a3(v) : pal[v & 0x3FFF]);
          }
          break;
        case 6: // RGBA8: 32 bytes AR seguidos de 32 bytes GB
          for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
            const o = p + (y * 4 + x) * 2;
            put(x0 + x, y0 + y, texPack(mem[o + 1], mem[o + 32], mem[o + 33], mem[o]));
          }
          break;
        case 14: // CMPR (S3TC/DXT1): 4 sub-bloques de 4×4 de 8 bytes
          for (let s = 0; s < 4; s++) decodeCmprSub(mem, p + s * 8, x0 + (s & 1) * 4, y0 + (s >> 1) * 4, put);
          break;
      }
    }
  }
  return out;
  function put(x, y, c) { if (x < w && y < h) out[y * w + x] = c; }
}

function buildPalette(tlut, n) {
  const pal = new Uint32Array(n);
  if (!tlut || !tlut.mem) { for (let i = 0; i < n; i++) pal[i] = texPack(i & 255, i & 255, i & 255, 255); return pal; }
  const m = tlut.mem;
  for (let i = 0; i < n; i++) {
    const o = tlut.off + i * 2;
    pal[i] = o + 1 < m.length ? texTlutEntry((m[o] << 8) | m[o + 1], tlut.fmt) : 0;
  }
  return pal;
}

const _cmprPal = new Uint32Array(4);
function decodeCmprSub(mem, p, x0, y0, put) {
  const c0 = (mem[p] << 8) | mem[p + 1], c1 = (mem[p + 2] << 8) | mem[p + 3];
  const e0 = texRgb565(c0), e1 = texRgb565(c1);
  const r0 = e0 & 255, g0 = (e0 >>> 8) & 255, b0 = (e0 >>> 16) & 255, r1 = e1 & 255, g1 = (e1 >>> 8) & 255, b1 = (e1 >>> 16) & 255;
  _cmprPal[0] = e0; _cmprPal[1] = e1;
  if (c0 > c1) {
    _cmprPal[2] = texPack(((2 * r0 + r1) / 3) | 0, ((2 * g0 + g1) / 3) | 0, ((2 * b0 + b1) / 3) | 0, 255);
    _cmprPal[3] = texPack(((r0 + 2 * r1) / 3) | 0, ((g0 + 2 * g1) / 3) | 0, ((b0 + 2 * b1) / 3) | 0, 255);
  } else {
    _cmprPal[2] = texPack((r0 + r1) >> 1, (g0 + g1) >> 1, (b0 + b1) >> 1, 255);
    _cmprPal[3] = 0;                                                    // transparente
  }
  for (let y = 0; y < 4; y++) {
    const bits = mem[p + 4 + y];
    for (let x = 0; x < 4; x++) put(x0 + x, y0 + y, _cmprPal[(bits >> (6 - x * 2)) & 3]);
  }
}

/* ---------------- Codificación (copia EFB → textura) ----------------
 * `src(x, y)` devuelve el píxel RGBA empaquetado del rectángulo origen (ya escalado).
 * Formatos de copia: 0 R4/I4, 1 R8/I8, 2 RA4/IA4, 3 RA8/IA8, 4 RGB565, 5 RGB5A3, 6 RGBA8, 7 A8, 8 R8, 9 G8,
 * 10 B8, 11 RG8, 12 GB8. Con `intensity` los formatos 0-3 y 8 convierten RGB a luminancia (Y de BT.601). */
const EFB_COPY_LAYOUT = { 0: 0, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 1, 8: 1, 9: 1, 10: 1, 11: 3, 12: 3 };

function encodeGxTexture(mem, addr, w, h, copyFmt, intensity, strideBytes, src) {
  const layout = EFB_COPY_LAYOUT[copyFmt];
  if (layout === undefined) return 0;
  const [bw, bh, bsz] = TEX_BLOCK[layout], bx = Math.ceil(w / bw), by = Math.ceil(h / bh);
  const rowBytes = strideBytes > 0 ? strideBytes : bx * bsz;
  const lum = c => { const r = c & 255, g = (c >>> 8) & 255, b = (c >>> 16) & 255; return Math.min(255, ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16); };
  // canal "principal" y "secundario" según el formato
  const ch1 = c => {
    switch (copyFmt) {
      case 7: return c >>> 24;                       // A8
      case 9: case 12: return (c >>> 8) & 255;       // G8 / GB8
      case 10: return (c >>> 16) & 255;              // B8
      default: return intensity ? lum(c) : (c & 255);// R / I
    }
  };
  const ch2 = c => (copyFmt === 11 ? (c >>> 8) & 255 : copyFmt === 12 ? (c >>> 16) & 255 : (c >>> 24));
  let end = 0;
  for (let ty = 0; ty < by; ty++) {
    for (let tx = 0; tx < bx; tx++) {
      const p = addr + ty * rowBytes + tx * bsz;
      if (p + bsz > mem.length) continue;
      end = Math.max(end, p + bsz);
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
        const px = tx * bw + x, py = ty * bh + y;
        const c = (px < w && py < h) ? src(px, py) : 0;
        switch (layout) {
          case 0: { const o = p + y * 4 + (x >> 1), v = ch1(c) >> 4; mem[o] = (x & 1) ? ((mem[o] & 0xF0) | v) : ((mem[o] & 0x0F) | (v << 4)); break; }
          case 1: mem[p + y * 8 + x] = ch1(c); break;
          case 2: mem[p + y * 8 + x] = ((c >>> 28) << 4) | (ch1(c) >> 4); break;
          case 3: { const o = p + (y * 4 + x) * 2; // IA8 / RA8 / RG8 / GB8: primer byte = "alto"
            if (copyFmt === 3) { mem[o] = c >>> 24; mem[o + 1] = ch1(c); } else { mem[o] = ch2(c); mem[o + 1] = ch1(c); }
            break; }
          case 4: { const o = p + (y * 4 + x) * 2, r = c & 255, g = (c >>> 8) & 255, b = (c >>> 16) & 255;
            const v = ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3); mem[o] = v >> 8; mem[o + 1] = v & 255; break; }
          case 5: { const o = p + (y * 4 + x) * 2, r = c & 255, g = (c >>> 8) & 255, b = (c >>> 16) & 255, a = c >>> 24;
            const v = a >= 0xE0 ? (0x8000 | ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)) : (((a >> 5) << 12) | ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
            mem[o] = v >> 8; mem[o + 1] = v & 255; break; }
          case 6: { const o = p + (y * 4 + x) * 2;
            mem[o] = c >>> 24; mem[o + 1] = c & 255; mem[o + 32] = (c >>> 8) & 255; mem[o + 33] = (c >>> 16) & 255; break; }
        }
      }
    }
  }
  return end > addr ? end - addr : 0;
}

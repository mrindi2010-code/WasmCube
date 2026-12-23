/* WasmCube — formatos de textura de GX: decodificación (RAM → RGBA8) y codificación (copias EFB → textura).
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

/* Tablas de 65536 colores (RGB565 y RGB5A3): decodificar un píxel de 16 bits es una lectura. Se crean al usarlas. */
let _lut565 = null, _lut5a3 = null;
function texLut(tlutFmt) {
  if (tlutFmt === 1) {
    if (_lut565 === null) { _lut565 = new Uint32Array(65536); for (let i = 0; i < 65536; i++) _lut565[i] = texRgb565(i); }
    return _lut565;
  }
  if (_lut5a3 === null) { _lut5a3 = new Uint32Array(65536); for (let i = 0; i < 65536; i++) _lut5a3[i] = texRgb5a3(i); }
  return _lut5a3;
}

/**
 * Decodifica una textura. `mem` = MEM1, `addr` = dirección física, `tlut` = { mem, off, fmt } para CI*.
 * Devuelve Uint32Array de w*h píxeles (`dst` si se pasa uno de ese tamaño: las texturas animadas reutilizan el suyo).
 * Un bucle por formato, sin llamadas por píxel: al entrar en una escena se decodifican decenas de texturas en el mismo
 * frame y era un tirón visible. Los bloques del borde derecho e inferior se recortan con xn/yn.
 */
function decodeGxTexture(mem, addr, w, h, fmt, tlut, dst) {
  const out = dst && dst.length === w * h ? dst : new Uint32Array(w * h), blk = TEX_BLOCK[fmt];
  if (!blk) { out.fill(0xFFFF00FF); return out; }                       // formato desconocido: magenta
  const bw = blk[0], bh = blk[1], bsz = blk[2], lim = mem.length;
  const pal = (fmt === 8 || fmt === 9 || fmt === 10) ? buildPalette(tlut, fmt === 8 ? 16 : (fmt === 9 ? 256 : 16384)) : null;
  const lut = fmt === 4 ? texLut(1) : fmt === 5 ? texLut(2) : pal, mask = fmt === 10 ? 0x3FFF : 0xFFFF;
  let p = addr;
  for (let y0 = 0; y0 < h; y0 += bh) {
    const yn = Math.min(bh, h - y0);
    for (let x0 = 0; x0 < w; x0 += bw, p += bsz) {
      if (p + bsz > lim) { if (out === dst) clearFrom(x0, y0); return out; }
      const xn = Math.min(bw, w - x0);
      let row = y0 * w + x0;
      switch (fmt) {
        case 0: // I4: 2 píxeles por byte, nibble alto primero
          for (let y = 0; y < yn; y++, row += w) for (let x = 0, s = p + y * 4; x < xn; x++) {
            const v = (x & 1) ? (mem[s + (x >> 1)] & 15) : (mem[s + (x >> 1)] >> 4);
            out[row + x] = v * 0x11111111;
          }
          break;
        case 8: // CI4
          for (let y = 0; y < yn; y++, row += w) for (let x = 0, s = p + y * 4; x < xn; x++)
            out[row + x] = pal[(x & 1) ? (mem[s + (x >> 1)] & 15) : (mem[s + (x >> 1)] >> 4)];
          break;
        case 1: // I8
          for (let y = 0; y < yn; y++, row += w) for (let x = 0, s = p + y * 8; x < xn; x++) out[row + x] = mem[s + x] * 0x01010101;
          break;
        case 9: // CI8
          for (let y = 0; y < yn; y++, row += w) for (let x = 0, s = p + y * 8; x < xn; x++) out[row + x] = pal[mem[s + x]];
          break;
        case 2: // IA4: nibble alto = alfa, bajo = intensidad
          for (let y = 0; y < yn; y++, row += w) for (let x = 0, s = p + y * 8; x < xn; x++) {
            const v = mem[s + x];
            out[row + x] = ((v >> 4) * 0x11 << 24) | ((v & 15) * 0x111111);
          }
          break;
        case 3: // IA8: alfa e intensidad
          for (let y = 0; y < yn; y++, row += w) for (let x = 0, s = p + y * 8; x < xn; x++, s += 2)
            out[row + x] = (mem[s] << 24) | (mem[s + 1] * 0x010101);
          break;
        case 4: case 5: case 10: // RGB565, RGB5A3 y CI14: 16 bits por píxel, bloques de 4×4
          for (let y = 0; y < yn; y++, row += w) for (let x = 0, s = p + y * 8; x < xn; x++, s += 2)
            out[row + x] = lut[((mem[s] << 8) | mem[s + 1]) & mask];
          break;
        case 6: // RGBA8: 32 bytes AR seguidos de 32 bytes GB
          for (let y = 0; y < yn; y++, row += w) for (let x = 0, s = p + y * 8; x < xn; x++, s += 2)
            out[row + x] = (mem[s] << 24) | (mem[s + 33] << 16) | (mem[s + 32] << 8) | mem[s + 1];
          break;
        case 14: // CMPR (S3TC/DXT1): 4 sub-bloques de 4×4 de 8 bytes
          for (let sb = 0; sb < 4; sb++) {
            const sx = (sb & 1) * 4, sy = (sb >> 1) * 4;
            if (sx < xn && sy < yn) decodeCmprSub(mem, p + sb * 8, out, row + sy * w + sx, w, Math.min(4, xn - sx), Math.min(4, yn - sy));
          }
          break;
      }
    }
  }
  return out;
  /* La memoria se acaba a mitad: con un búfer reutilizado, lo que falta no puede quedarse con la imagen anterior */
  function clearFrom(x0, y0) {
    for (let y = y0; y < h; y++) out.fill(0, y * w + (y < y0 + bh ? x0 : 0), (y + 1) * w);
  }
}

function buildPalette(tlut, n) {
  const pal = new Uint32Array(n);
  if (!tlut || !tlut.mem) { for (let i = 0; i < n; i++) pal[i] = texPack(i & 255, i & 255, i & 255, 255); return pal; }
  const m = tlut.mem, lut = tlut.fmt === 1 || tlut.fmt === 2 ? texLut(tlut.fmt) : null, last = m.length - 1;
  for (let i = 0, o = tlut.off; i < n && o < last; i++, o += 2) {
    const v = (m[o] << 8) | m[o + 1];
    pal[i] = lut !== null ? lut[v] : texTlutEntry(v, tlut.fmt);
  }
  return pal;
}

function decodeCmprSub(mem, p, out, row, w, xn, yn) {
  const c0 = (mem[p] << 8) | mem[p + 1], c1 = (mem[p + 2] << 8) | mem[p + 3], lut = texLut(1);
  // Enteros de 32 bits con signo (| 0): sin él los colores con alfa 255 no caben en un entero pequeño y V8 usa flotantes
  const e0 = lut[c0] | 0, e1 = lut[c1] | 0;
  const r0 = e0 & 255, g0 = (e0 >>> 8) & 255, b0 = (e0 >>> 16) & 255, r1 = e1 & 255, g1 = (e1 >>> 8) & 255, b1 = (e1 >>> 16) & 255;
  let e2 = 0, e3 = 0;                                                    // e3 = 0: transparente
  if (c0 > c1) {
    e2 = -16777216 | (((2 * b0 + b1) / 3) | 0) << 16 | (((2 * g0 + g1) / 3) | 0) << 8 | (((2 * r0 + r1) / 3) | 0);
    e3 = -16777216 | (((b0 + 2 * b1) / 3) | 0) << 16 | (((g0 + 2 * g1) / 3) | 0) << 8 | (((r0 + 2 * r1) / 3) | 0);
  } else e2 = -16777216 | ((b0 + b1) >> 1) << 16 | ((g0 + g1) >> 1) << 8 | ((r0 + r1) >> 1);
  for (let y = 0; y < yn; y++, row += w) {
    const bits = mem[p + 4 + y];
    for (let x = 0; x < xn; x++) { const i = (bits >> (6 - x * 2)) & 3; out[row + x] = i < 2 ? (i === 0 ? e0 : e1) : (i === 2 ? e2 : e3); }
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

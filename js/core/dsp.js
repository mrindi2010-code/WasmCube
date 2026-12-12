/* WasmCube — HLE del microcódigo del DSP.
 * El DSP de audio ejecuta un ucode que trae cada juego. No se ejecuta: se reproduce su protocolo de buzones
 * para que el juego no se quede esperando, y las voces se mezclan aquí (AX y JAudio). Falta la reverb/AUX de JAudio.
 *   - "ax":    ucode AX del SDK (la mayoría de juegos, p. ej. Resident Evil 4). Listas de comandos 0xBABExxxx + dirección,
 *              al terminar cada lista responde DSP_YIELD. Las voces se mezclan aquí (ver axCommandList).
 *   - "jaudio": ucode de JSystem/JAudio ("familia Zelda": Mario Sunshine, Zelda WW, Pikmin…). Saludo 0xF3551111 tras
 *              DSP_INIT; cada comando se confirma con DSP_SYNC + 0xF355xxxx y cada frame con DSP_FRAME_END. */
"use strict";

// FNV-1a de ucodes conocidos → familia. Si no se reconoce, se deduce por el primer mail que envía el juego.
const DSP_UCODE_FAMILIES = {};
const AX_SAMPLES = 160;    // muestras por frame de AX (5 ms a 32 kHz)

/* Coeficientes por defecto del ADPCM "AFC" de JAudio (16 pares, 4.11). El juego suele pasar su propia tabla. */
const AFC_COEFS = new Int16Array([0, 0, 0x0800, 0, 0, 0x0800, 0x0400, 0x0400, 0x1000, -0x0800, 0x0E00, -0x0600, 0x0C00, -0x0400,
  0x1200, -0x0A00, 0x1068, -0x08C8, 0x12C0, -0x08FC, 0x1400, -0x0C00, 0x0800, -0x0800, 0x0400, -0x0400, -0x0400, 0x0400, -0x0400, 0, -0x0800, 0]);

/* Decodifica un bloque AFC (9 bytes → 16 muestras, o 5 bytes → 16 muestras de 2 bits) en out[0..15].
 * Cabecera: nibble alto = escala (delta = 1 << escala), nibble bajo = índice del par de coeficientes. hist = [yn1, yn2]. */
function afcDecodeBlock(src, off, bytes, coefs, hist, out) {
  const hdr = src[off], delta = 1 << (hdr >> 4), ci = (hdr & 15) * 2, c1 = coefs[ci], c2 = coefs[ci + 1];
  let y1 = hist[0], y2 = hist[1];
  for (let i = 0; i < 16; i++) {
    let n;
    if (bytes === 9) { const b = src[off + 1 + (i >> 1)]; n = (i & 1) ? (b & 15) : (b >> 4); n = (n << 28) >> 28; n = (n * delta) << 11; }
    else { const b = src[off + 1 + (i >> 2)]; n = (b >> (6 - 2 * (i & 3))) & 3; n = (n << 30) >> 30; n = (n * delta) << 13; }
    let v = (n + c1 * y1 + c2 * y2) >> 11;
    v = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
    out[i] = v; y2 = y1; y1 = v;
  }
  hist[0] = y1; hist[1] = y2;
}

function createDspUcode(bus, hash, addr, len) {
  const fam = DSP_UCODE_FAMILIES[hash] || "auto";
  return new DspUcodeHle(bus, fam, hash);
}

class DspUcodeHle {
  constructor(bus, family, hash) {
    this.bus = bus; this.family = family; this.hash = hash;
    this.cmdlistSize = -1;   // AX: siguiente mail es la dirección de la lista
    this.pending = 0;        // JAudio: palabras pendientes del comando actual
    this.cmdWords = [];
    this.uploadMails = 0;    // mails de "nuevo ucode" pendientes
    this.mails = 0;
  }
  get name() { return "HLE " + this.family; }

  boot() {
    this.bus.dspPush(DSP_MAIL.INIT, true);
    // El saludo de JAudio se envía siempre: el driver AX lo ignora (solo atiende mails 0xDCD1xxxx con interrupción),
    // y el driver de JAudio espera exactamente un mail tras DSP_INIT.
    if (this.family !== "ax") this.bus.dspPush(0xF3551111, false);
  }

  mail(m) {
    this.mails++;
    const bus = this.bus;
    if (this.uploadMails > 0) { if (--this.uploadMails === 0) { bus.dspRom.active = true; } return; }
    if (this.family === "auto") {
      this.family = ((m >>> 16) === 0xBABE) ? "ax" : "jaudio";
      // Era AX: el saludo de JAudio sigue en el buzón sin leer (el driver AX solo lee con interrupción) y taparía
      // la respuesta a esta lista; el audio se quedaría parado y con él los juegos que esperan a que avance (RE4).
      if (this.family === "ax") bus.dspDropMail(0xF3551111);
    }

    if (this.family === "ax") {
      if (this.cmdlistSize >= 0) {               // dirección de la lista de comandos → procesada → YIELD
        this.axCommandList(m >>> 0, this.cmdlistSize);
        this.cmdlistSize = -1;
        bus.dspPush(DSP_MAIL.YIELD, true);
        return;
      }
      if ((m >>> 16) === 0xBABE) { this.cmdlistSize = m & 0xFFFF; return; }
      if (m === 0xCDD10000) { bus.dspPush(DSP_MAIL.RESUME, true); return; }       // reanudar
      if (m === 0xCDD10001) { this.uploadMails = 4; return; }                     // cambiar de ucode
      if (m === 0xCDD10002) { bus.dspRom.active = true; bus.dspPush(0x8071FEED, false); return; } // reset
      return;                                                                      // 0xCDD10003 continuar
    }

    // JAudio / familia Zelda: el CPU envía primero el número de palabras (bit 31 = 0) y luego las palabras del lote;
    // la primera palabra lleva el id en los bits 24-30 (0x01 preparación, 0x02 búferes de salida). Cada frame de
    // audio llega como un lote de cuenta 0 con 2 palabras. Los mails 0xCDD1xxxx son del gestor de tareas.
    if (this.pending > 0) {
      this.cmdWords.push(m);
      if (--this.pending === 0) this.finishBatch();
      return;
    }
    if ((m >>> 16) === 0xCDD1) {
      if (m === 0xCDD10000) bus.dspPush(DSP_MAIL.RESUME, true);
      else if (m === 0xCDD10001) this.uploadMails = 4;
      else if (m === 0xCDD10002) { bus.dspRom.active = true; bus.dspPush(0x8071FEED, false); }
      return;                                            // 0xCDD10003 = continuar
    }
    if (m & 0x80000000) {                                // sincronización de render → fin de frame de audio
      this.frames = (this.frames || 0) + 1;
      bus.dspPush(DSP_MAIL.FRAME_END, true);
      return;
    }
    this.cmdWords = [];
    // El driver JAudio pide cada frame con un lote de cuenta 0 seguido de 2 palabras (máscaras de sincronía de voces)
    this.jaIsFrame = (m & 0xFFFF) === 0;
    this.pending = (m & 0xFFFF) || 2;
  }

  /* AX: cada lista de comandos es un frame de 5 ms (160 muestras a 32 kHz). Se mezclan las voces (PB) y el resultado
   * se escribe en el búfer de salida que indica el comando 0x000E; el juego lo manda luego al DAC con el DMA de audio
   * (bus.js lo lee y lo reproduce). Comandos vistos: 0000 setup, 0002 primera PB, 0003 procesar, 0004/0005 aux,
   * 0007, 000A, 0012, 000E salida (surround, LR), 000F fin. Se buscan por su forma (id + direcciones de RAM). */
  axCommandList(addr, size) {
    const m = this.bus.mem8, p0 = addr & 0x01FFFFFF, n = Math.min(size, 0x400) >>> 1;
    if (p0 + n * 2 > m.length) return;
    const w = i => (m[p0 + i * 2] << 8) | m[p0 + i * 2 + 1], isAddr = i => (w(i) & 0xFE00) === 0x8000;
    let pb = 0, out = 0;
    for (let i = 0; i + 2 < n; i++) {
      const c = w(i);
      if (c === 0x000F) break;
      if (c === 0x0002 && !pb && isAddr(i + 1)) { pb = ((w(i + 1) << 16) | w(i + 2)) >>> 0; i += 2; }
      else if (c === 0x000E && i + 4 < n && isAddr(i + 1) && isAddr(i + 3)) { out = ((w(i + 3) << 16) | w(i + 4)) >>> 0; i += 4; }
    }
    if (!pb) return;
    this.axFirstPb = pb;
    const mix = this.axMix || (this.axMix = new Float32Array(AX_SAMPLES * 2));
    mix.fill(0);
    this.axVoices(pb, mix);
    if (out) {
      // 160 pares de 16 bits big-endian: derecho, izquierdo (el orden que espera el DAC)
      const o = out & 0x01FFFFFF;
      if (o + AX_SAMPLES * 4 <= m.length) for (let i = 0; i < AX_SAMPLES; i++) {
        const l = Math.max(-32768, Math.min(32767, Math.round(mix[2 * i]))), r = Math.max(-32768, Math.min(32767, Math.round(mix[2 * i + 1])));
        m[o + 4 * i] = (r >> 8) & 0xFF; m[o + 4 * i + 1] = r & 0xFF; m[o + 4 * i + 2] = (l >> 8) & 0xFF; m[o + 4 * i + 3] = l & 0xFF;
      }
    }
  }

  /* Mezcla las voces activas en mix (L,R intercalados) y las avanza como el DSP: posición, bucle, fin de voz.
   * Formatos: ADPCM del DSP (direcciones en nibbles; tramas de 8 bytes = cabecera + 14 muestras), PCM16 y PCM8.
   * Remuestreo lineal con el ratio 16.16 de la PB. Las voces con música en streaming (RE4) dependen de que la
   * posición avance a su ritmo real: el juego rellena el búfer de ARAM según la ve pasar. */
  axVoices(pb, mix) {
    const m = this.bus.mem8, ar = this.bus.aram8, arLen = ar ? ar.length : 0, N = AX_SAMPLES;
    const r16 = (p, o) => (m[p + o] << 8) | m[p + o + 1];
    const s16 = (p, o) => (r16(p, o) << 16) >> 16;
    const w16 = (p, o, v) => { m[p + o] = (v >>> 8) & 0xFF; m[p + o + 1] = v & 0xFF; };
    const r32 = (p, o) => ((r16(p, o) << 16) | r16(p, o + 2)) >>> 0;
    const w32 = (p, o, v) => { w16(p, o, v >>> 16); w16(p, o + 2, v & 0xFFFF); };
    for (let k = 0; k < 128 && pb; k++) {
      const p = pb & 0x01FFFFFF;
      if (p + 0xC0 > m.length) break;
      pb = r32(p, 0x00);
      if (r16(p, 0x0E) !== 1) continue;                               // estado: 1 = reproduciendo
      const fmt = r16(p, 0x70), adpcm = fmt === 0x00, pcm16 = fmt === 0x0A;
      if (!adpcm && !pcm16 && fmt !== 0x19) continue;
      let ratio = r32(p, 0xA6);
      if (!ratio || ratio > 0x100000) continue;
      const stream = r16(p, 0x10) !== 0, loopOn = r16(p, 0x6E) !== 0;
      const loopA = r32(p, 0x72), endA = r32(p, 0x76);
      let cur = r32(p, 0x7A), frac = r16(p, 0xAA), ps = r16(p, 0xA0), yn1 = s16(p, 0xA2), yn2 = s16(p, 0xA4);
      let sa = s16(p, 0xB0), sb = s16(p, 0xB2), playing = true;
      let ve = r16(p, 0x64); const dve = s16(p, 0x66);
      // Volúmenes izq./der. con su incremento por muestra (vDeltaL 0x14, vDeltaR 0x18): el DSP los suma en cada
      // muestra y devuelve el volumen final a la PB. Sin la rampa, los fundidos iban a saltos (chasquidos).
      let vl = r16(p, 0x12), vr = r16(p, 0x16); const dl = s16(p, 0x14), dr = s16(p, 0x18);
      const coef = this.axCoef || (this.axCoef = new Int16Array(16));
      for (let i = 0; i < 16; i++) coef[i] = s16(p, 0x7E + i * 2);
      // Siguiente muestra de la voz (0 si ya terminó)
      const next = () => {
        if (!playing) return 0;
        let v = 0;
        if (adpcm) {
          if ((cur & 15) < 2) { cur = (cur & ~15) + 2; const hb = (cur >>> 1) - 1; ps = hb < arLen ? ar[hb] : 0; }
          const byte = (cur >>> 1) < arLen ? ar[cur >>> 1] : 0;
          let nib = (cur & 1) ? byte & 15 : byte >> 4; if (nib >= 8) nib -= 16;
          const ci = (ps >> 4) & 7, c1 = coef[ci * 2], c2 = coef[ci * 2 + 1];
          v = Math.floor(((nib << (ps & 15)) * 2048 + c1 * yn1 + c2 * yn2 + 1024) / 2048);
          v = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
          yn2 = yn1; yn1 = v;
        } else if (pcm16) { const a = cur * 2; v = a + 1 < arLen ? ((ar[a] << 24) | (ar[a + 1] << 16)) >> 16 : 0; }
        else v = cur < arLen ? (ar[cur] << 24) >> 16 : 0;
        if (cur >= endA) {
          if (loopOn) {
            cur = loopA;
            if (adpcm && !stream) { ps = r16(p, 0xB4); yn1 = s16(p, 0xB6); yn2 = s16(p, 0xB8); }
          } else { playing = false; cur = endA; }
        } else cur++;
        return v;
      };
      for (let i = 0; i < N; i++) {
        const smp = (sa + (sb - sa) * (frac / 65536)) * (ve / 32768) / 32768;
        mix[2 * i] += smp * vl; mix[2 * i + 1] += smp * vr;
        frac += ratio;
        while (frac >= 0x10000) { frac -= 0x10000; sa = sb; sb = next(); }
        if (dve) { ve += dve; ve = ve < 0 ? 0 : ve > 0x7FFF ? 0x7FFF : ve; }
        if (dl) { vl += dl; vl = vl < 0 ? 0 : vl > 0x7FFF ? 0x7FFF : vl; }
        if (dr) { vr += dr; vr = vr < 0 ? 0 : vr > 0x7FFF ? 0x7FFF : vr; }
      }
      if (dl) w16(p, 0x12, vl);
      if (dr) w16(p, 0x16, vr);
      if (!playing) sa = sb = 0;
      w32(p, 0x7A, cur); w16(p, 0xAA, frac & 0xFFFF); w16(p, 0xA0, ps & 0xFFFF); w16(p, 0xA2, yn1 & 0xFFFF); w16(p, 0xA4, yn2 & 0xFFFF);
      w16(p, 0xB0, sa & 0xFFFF); w16(p, 0xB2, sb & 0xFFFF); w16(p, 0x64, ve);
      if (!playing) w16(p, 0x0E, 0);                                   // fin de la voz → parada
    }
  }

  finishBatch() {
    // El lote se confirma con DSP_SYNC + 0xF355xxxx, donde xxxx = mitad alta de la primera palabra: es la clave con la
    // que el driver JAudio registró el callback que espera la respuesta.
    const w = this.cmdWords;
    this.lastBatch = w.slice(0, 8).map(hex32).join(" ");
    const first = w.length ? w[0] : 0, id = (first >>> 24) & 0x7F;
    let reply = (0xF3550000 | (first >>> 16)) >>> 0;
    if (this.jaIsFrame) {
      // Generar un frame (80 muestras a 32 kHz) en los búferes; el driver espera 0xF355FFxx ("frame hecho")
      this.jaRenderFrame();
      reply = 0xF355FF00;
    } else if (id === 0x01 && w.length >= 2) {
      // Preparación: nº de voces, tabla de voces (0x180 bytes cada una) y tablas del ucode
      this.jaVoices = first & 0xFFFF; this.jaPb = w[1] >>> 0; this.jaTables = w.slice(2).map(x => x >>> 0);
    } else if (id === 0x02 && w.length >= 3) {
      // Búferes de salida del bloque: izquierdo y derecho, (bits 16-23) frames de 80 muestras
      this.jaFrames = (first >>> 16) & 0xFF; this.jaOutL = w[1] >>> 0; this.jaOutR = w[2] >>> 0; this.jaFrame = 0;
    }
    this.bus.dspPush(DSP_MAIL.SYNC, true);
    this.bus.dspPush(reply, false);
  }

  /* JAudio: mezcla un frame de 80 muestras de todas las voces en los búferes L/R del bloque actual (16 bits BE). */
  jaRenderFrame() {
    const m = this.bus.mem8, N = 80, f = this.jaFrame || 0;
    this.jaFrame = f + 1; this.jaRendered = (this.jaRendered || 0) + 1;
    if (!this.jaOutL || !this.jaFrames || f >= this.jaFrames) return;
    const mix = this.jaMix || (this.jaMix = new Float32Array(N * 2));
    mix.fill(0);
    if (this.jaPb) this.jaVoicesMix(mix, N);
    const put = (base, ch) => {
      const o = (base & 0x01FFFFFF) + f * N * 2;
      if (o + N * 2 > m.length) return;
      for (let i = 0; i < N; i++) { const v = Math.max(-32768, Math.min(32767, Math.round(mix[2 * i + ch]))); m[o + 2 * i] = (v >> 8) & 0xFF; m[o + 2 * i + 1] = v & 0xFF; }
    };
    put(this.jaOutL, 0); put(this.jaOutR, 1);
  }

  /* Voces JAudio: bloques de 0x180 bytes en RAM (campos deducidos de lo que escribe Super Mario Sunshine):
   *   0x00 activa · 0x02 fin alcanzado (lo escribe el DSP) · 0x04 paso de remuestreo (0x1000 = 1,0) · 0x08 reiniciar
   *   0x10 + 8·k (k = 0..3): búfer de mezcla (0x0D00 izq., 0x0D60 der., 0x0DC0/0x0E20 envío a reverberación) y volumen
   *   0x50 panorama y 0x52 volumen (mezclador automático, 0x58 = 1, cuando los 4 volúmenes directos son 0)
   *   0x100 formato (9 = AFC 9 bytes, 5 = AFC 5 bytes, 8 = PCM8, 0x10 = PCM16) · 0x102 bucle · 0x104/0x106 historial
   *   ADPCM del punto de bucle · 0x110 inicio del bucle · 0x114 fin del bucle · 0x118 dirección en ARAM · 0x11C nº de
   *   muestras. Son los campos de la ficha de la onda (WSYS) que el juego copia: inicio, fin y total. En las ondas con
   *   bucle, la ARAM solo guarda los datos hasta el fin del bucle (el tamaño en bytes de la ficha llega justo ahí), y
   *   lo que sigue es otra onda: antes se tomaba 0x114 como inicio y el total como fin, y en Sunshine las voces con
   *   bucle tocaban datos ajenos (ráfagas de ruido saturado) o se quedaban zumbando en las últimas ~30 muestras en
   *   vez de volver al principio de la pista.
   * El estado interno (posición, fracción, historial) vive en this.jaSt porque no se sabe dónde lo guarda el ucode. */
  jaVoicesMix(mix, n) {
    const m = this.bus.mem8, ar = this.bus.aram8, base = this.jaPb & 0x01FFFFFF, nv = Math.min(this.jaVoices || 64, 128);
    const st = this.jaSt || (this.jaSt = []);
    const coefs = this.jaCoefs || (this.jaCoefs = this.jaReadCoefs());
    const hist = this.jaHist || (this.jaHist = new Int32Array(2));
    for (let v = 0; v < nv; v++) {
      const p = base + v * 0x180;
      if (p + 0x180 > m.length) break;
      const r16 = o => (m[p + o] << 8) | m[p + o + 1], s16 = o => (r16(o) << 16) >> 16;
      const r32 = o => ((r16(o) << 16) | r16(o + 2)) >>> 0;
      const w16 = (o, x) => { m[p + o] = (x >> 8) & 0xFF; m[p + o + 1] = x & 0xFF; };
      let s = st[v];
      if (!r16(0x00)) { if (s) s.on = false; continue; }
      const addr = r32(0x118), count = r32(0x11C);
      if (!s || !s.on || r16(0x08) || s.addr !== addr) {
        s = st[v] = { on: true, addr, pos: 0, frac: 0, y1: 0, y2: 0, blk: -1, lb: -1, l1: 0, l2: 0, a: 0, b: 0, done: false };
        if (r16(0x08)) w16(0x08, 0);
      }
      if (s.done) continue;
      const fmt = r16(0x100);
      const afc = fmt === 9 ? 9 : fmt === 5 ? 5 : 0;
      if (!afc && fmt !== 8 && fmt !== 0x10) continue;            // formatos sin soportar (sintetizados, etc.)
      // Volúmenes: directos por búfer, o volumen + ángulo
      // El canal lo da la ranura, no el identificador: la 0 es la izquierda (0x0D00 o, en muchas voces de Sunshine,
      // 0x24BC), la 1 la derecha (0x0D60) y la 2/3 los envíos de reverberación izq./der. (0x0DC0/0x0E20). Antes solo
      // se reconocía 0x0D00 y las voces con 0x24BC sonaban solo por la derecha: el canal derecho iba al doble y saturaba.
      let gl = 0, gr = 0;
      for (let k = 0; k < 4; k++) {
        const vol = r16(0x12 + 8 * k) / 32768;
        if (!vol) continue;
        const g = k < 2 ? vol : vol * 0.35;
        if (k & 1) gr += g; else gl += g;
      }
      // Mezclador automático (0x58 = 1): panorama en el byte alto de 0x50, de 0 (izquierda) a 127 (derecha) con el
      // centro en 64, y volumen en 0x52; potencia constante. Se ve en Sunshine: los efectos de Mario y los objetos
      // cercanos tienen 0x50 ≈ 0x38-0x40 y 0x52 variable con la distancia, un ambiente estéreo son dos voces iguales
      // con 0x50 = 0x1E y 0x54, y el "Super Mario Sunshine!" del logo son dos copias que se abren de 0x40 a 0x00 y a
      // 0x7F. Al revés (como estaba) los efectos sonaban por la derecha y el soplido del logo, que el juego manda con
      // volumen 0, sonaba como ruido por la izquierda.
      if (!gl && !gr && r16(0x52)) {
        const vol = r16(0x52) / 32768, pan = Math.min(127, r16(0x50) >> 8) / 127, a = pan * Math.PI / 2;
        gl = vol * Math.cos(a); gr = vol * Math.sin(a);
      }
      // El DSP pasa del volumen del frame anterior al nuevo a lo largo del frame: sin esa rampa, cada cambio de
      // volumen (envolventes, fundidos, panorama de un objeto que se mueve) era un escalón audible
      const gl0 = s.gl === undefined ? gl : s.gl, gr0 = s.gr === undefined ? gr : s.gr;
      s.gl = gl; s.gr = gr;
      const dgl = (gl - gl0) / n, dgr = (gr - gr0) / n;
      // Con bucle se toca de 0 al fin del bucle (sin incluirlo) y se vuelve al inicio; sin bucle, hasta el total
      const loopStart = r32(0x110), loopEnd = r32(0x114);
      const loop = r16(0x102) !== 0 && loopStart < loopEnd && loopEnd <= count, end = loop ? loopEnd : count;
      const step = r16(0x04) / 4096;
      const loopBlk = loopStart >> 4;
      const sample = i => {                                        // muestra i de la fuente (con historial ADPCM)
        if (fmt === 0x10) { const a = (addr + 2 * i) & 0xFFFFFF; return ((ar[a] << 24) | (ar[a + 1] << 16)) >> 16; }
        if (fmt === 8) return ((ar[(addr + i) & 0xFFFFFF] << 24) >> 16);
        const b = i >> 4;
        if (b !== s.blk) {
          if (b !== s.blk + 1) {                                    // salto (bucle): historial guardado del bloque
            if (b === s.lb) { s.y1 = s.l1; s.y2 = s.l2; } else { s.y1 = s16(0x104); s.y2 = s16(0x106); }
          }
          if (b === loopBlk && s.lb < 0) { s.lb = b; s.l1 = s.y1; s.l2 = s.y2; }
          const off = (addr + b * afc) & 0xFFFFFF;
          // Bloque decodificado en el estado de la voz (sin crear arrays: antes eran dos por cada 16 muestras y voz)
          const c = s.cache || (s.cache = new Int16Array(16));
          if (off + afc > ar.length) { c.fill(0); s.blk = b; return 0; }
          hist[0] = s.y1; hist[1] = s.y2; afcDecodeBlock(ar, off, afc, coefs, hist, c); s.y1 = hist[0]; s.y2 = hist[1];
          s.blk = b;
        }
        return s.cache[i & 15];
      };
      let pos = s.pos, frac = s.frac, a = s.a, b = s.b, live = true;
      if (pos === 0 && frac === 0 && s.blk < 0) { a = 0; b = sample(0); }
      for (let i = 0; i < n; i++) {
        if (live) {
          const x = a + (b - a) * frac;
          mix[2 * i] += x * (gl0 + dgl * i); mix[2 * i + 1] += x * (gr0 + dgr * i);
        }
        frac += step;
        while (frac >= 1 && live) {
          frac -= 1; pos++;
          if (pos >= end) {
            if (loop) pos = loopStart;
            else { live = false; break; }
          }
          a = b; b = sample(pos);
        }
      }
      s.pos = pos; s.frac = frac; s.a = a; s.b = b;
      if (!live) { s.done = true; w16(0x02, 1); }                  // fin de una voz sin bucle
    }
  }
  jaReadCoefs() {
    // La 2.ª tabla que pasa el juego en la preparación es la de coeficientes AFC (16 pares); si no, la de por defecto
    const m = this.bus.mem8, t = this.jaTables && this.jaTables[1];
    if (t) { const o = t & 0x01FFFFFF, c = new Int16Array(32); for (let i = 0; i < 32; i++) c[i] = ((m[o + 2 * i] << 24) | (m[o + 2 * i + 1] << 16)) >> 16;
      if (c[2] === 0x0800 && c[5] === 0x0800) return c; }
    return AFC_COEFS;
  }
}

// Gancho de diagnóstico del sonido para tests/run-iso.js (HOOK=tests/audio-capture.js).
// Graba lo que el DMA de audio manda a la tarjeta (WAV a 32 kHz) y comprueba si el juego cambia un bloque mientras
// "suena": el DMA real lee la RAM poco a poco durante el bloque, y el emulador lo copia entero al empezar. Si el juego
// (o el DSP) escribe ese búfer después de arrancar el DMA, lo que se oye es una mezcla de datos viejos y nuevos.
//   AUDIOWAV=salida.wav HOOK=tests/audio-capture.js node tests/run-iso.js "<iso>" 60
// Al terminar escribe el WAV y un resumen (salida.json) con estadísticas por bloque.
"use strict";
(() => {
  const fs = require("fs");
  const out = process.env.AUDIOWAV || "audio-capture.wav";
  const chunks = [];                 // Int16Array intercalados L,R
  const blocks = [];                 // { at, addr, frames, rate, changed, renders }
  let cur = null, renders = 0, jaMails = 0;
  bus.aiRealTime = true;
  bus.audioOut = {
    pushBE(mem8, addr, frames, rate) {
      const pcm = new Int16Array(frames * 2), snap = mem8.slice(addr, addr + frames * 4);
      for (let i = 0; i < frames; i++) {
        const a = addr + 4 * i;
        pcm[2 * i + 1] = (mem8[a] << 8) | mem8[a + 1];       // derecho
        pcm[2 * i] = (mem8[a + 2] << 8) | mem8[a + 3];       // izquierdo
      }
      chunks.push(pcm);
      cur = { at: cpu.totalInsns, addr, frames, rate, snap, renders: 0 };
      blocks.push(cur);
    },
    flush() {}
  };
  // Al terminar cada bloque: ¿cambió la RAM del bloque mientras sonaba?
  const done = bus.aiDmaDone.bind(bus);
  bus.aiDmaDone = insns => {
    if (cur && cur.snap) {
      const m = bus.mem8; let diff = 0, first = -1;
      for (let i = 0; i < cur.snap.length; i++) if (m[cur.addr + i] !== cur.snap[i]) { diff++; if (first < 0) first = i; }
      cur.changed = diff; cur.firstChanged = first; cur.dur = insns - cur.at; cur.snap = null;
    }
    return done(insns);
  };
  if (typeof DspUcodeHle === "function") {
    const rf = DspUcodeHle.prototype.jaRenderFrame;
    DspUcodeHle.prototype.jaRenderFrame = function () { renders++; if (cur) cur.renders++; return rf.call(this); };
    const ml = DspUcodeHle.prototype.mail;
    DspUcodeHle.prototype.mail = function (m) { jaMails++; return ml.call(this, m); };
  }
  process.on("exit", () => {
    let n = 0; for (const c of chunks) n += c.length;
    const all = new Int16Array(n); let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
    const rate = blocks.length ? blocks[blocks.length - 1].rate : 32000;
    const hdr = Buffer.alloc(44);
    hdr.write("RIFF", 0); hdr.writeUInt32LE(36 + all.length * 2, 4); hdr.write("WAVE", 8); hdr.write("fmt ", 12);
    hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(2, 22); hdr.writeUInt32LE(rate, 24);
    hdr.writeUInt32LE(rate * 4, 28); hdr.writeUInt16LE(4, 32); hdr.writeUInt16LE(16, 34); hdr.write("data", 36);
    hdr.writeUInt32LE(all.length * 2, 40);
    fs.writeFileSync(out, Buffer.concat([hdr, Buffer.from(all.buffer)]));
    // Estadísticas: recortes, saltos bruscos entre muestras, silencio, bloques cambiados mientras sonaban
    let clip = 0, jumps = 0, silent = 0, peak = 0;
    for (let i = 0; i < all.length; i++) { const v = all[i], a = v < 0 ? -v : v; if (a >= 32767) clip++; if (a > peak) peak = a;
      if (i >= 2 && Math.abs(v - all[i - 2]) > 12000) jumps++; }
    for (let i = 0; i + 2 * 320 <= all.length; i += 2 * 320) { let e = 0; for (let j = 0; j < 640; j++) e = Math.max(e, Math.abs(all[i + j])); if (e < 8) silent++; }
    const changed = blocks.filter(b => b.changed > 0);
    const sizes = {}; for (const b of blocks) sizes[b.frames] = (sizes[b.frames] || 0) + 1;
    const addrs = {}; for (const b of blocks) addrs[b.addr.toString(16)] = (addrs[b.addr.toString(16)] || 0) + 1;
    const ucode = bus.dspUcode || bus.ucode || null;
    const summary = {
      seconds: all.length / 2 / rate, blocks: blocks.length, framesPerBlock: sizes, addrs, rate,
      peak, clipPct: +(100 * clip / all.length).toFixed(3), bigJumpsPerSec: +(jumps / (all.length / 2 / rate)).toFixed(1),
      silent10msPct: +(100 * silent / Math.max(1, all.length / 640)).toFixed(1),
      changedWhilePlaying: changed.length, changedPct: +(100 * changed.length / Math.max(1, blocks.length)).toFixed(1),
      changedExamples: changed.slice(0, 12).map(b => ({ addr: b.addr.toString(16), frames: b.frames, changed: b.changed, firstByte: b.firstChanged, renders: b.renders })),
      rendersPerBlock: blocks.slice(-20).map(b => b.renders), jaRenders: renders, dspMails: jaMails,
      ucodeFamily: ucode && ucode.family
    };
    fs.writeFileSync(out.replace(/\.wav$/i, "") + ".json", JSON.stringify(summary, null, 1));
    console.log("AUDIO → " + out + "\n" + JSON.stringify(summary, null, 1));
  });
  return "captura de audio activa → " + out;
})()

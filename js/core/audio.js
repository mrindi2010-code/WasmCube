/* WasmCube — salida de sonido.
 * El DMA de audio (bus.js) entrega bloques de pares de 16 bits big-endian (derecho, izquierdo) a 32 kHz. Aquí se
 * pasan a flotante, se juntan por frame del navegador y se envían a un AudioWorklet que los remuestrea a la frecuencia
 * de la tarjeta de sonido. Si la emulación va más lenta que el tiempo real, el worklet reproduce un poco más despacio
 * (baja el tono) en vez de cortar a trozos; si se acumula demasiado, descarta lo más viejo para no ir con retraso. */
"use strict";

const AUDIO_RATE = 32000;
/* Margen de audio en cola (segundos): más margen = menos cortes si el PC va justo, pero más retraso */
const AUDIO_LATENCY = { low: 0.05, normal: 0.08, high: 0.15 };

const AUDIO_WORKLET_SRC = `
class CubeAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.q = []; this.qi = 0; this.fill = 0; this.avg = 0; this.started = false;
    this.pos = 0; this.l0 = 0; this.r0 = 0; this.l1 = 0; this.r1 = 0;
    this.rate = ${AUDIO_RATE}; this.lat = 0.08;
    this.base = this.rate / sampleRate;
    this.target = this.rate * this.lat;              // ~80 ms en cola
    this.port.onmessage = e => {
      const d = e.data;
      if (d === "clear") { this.q = []; this.qi = 0; this.fill = 0; this.avg = 0; this.started = false; return; }
      if (d && d.cfg) {                              // frecuencia de la consola (32/48 kHz) y latencia
        if (d.cfg.rate) this.rate = d.cfg.rate;
        if (d.cfg.latency) this.lat = d.cfg.latency;
        this.base = this.rate / sampleRate; this.target = this.rate * this.lat;
        return;
      }
      this.q.push(d); this.fill += d.length / 2;
      // Demasiado retraso (pestaña en segundo plano, tirón): tirar lo más viejo
      while (this.fill > this.rate * Math.max(0.3, this.lat * 3) && this.q.length > 1) {
        const c = this.q.shift(); this.fill -= (c.length - this.qi) / 2; this.qi = 0;
      }
    };
  }
  next() {
    while (this.q.length && this.qi >= this.q[0].length) { this.q.shift(); this.qi = 0; }
    this.l0 = this.l1; this.r0 = this.r1;
    if (!this.q.length) { this.l1 *= 0.995; this.r1 *= 0.995; this.started = false; return; }
    const c = this.q[0]; this.l1 = c[this.qi]; this.r1 = c[this.qi + 1]; this.qi += 2; this.fill--;
  }
  process(inputs, outputs) {
    const out = outputs[0], L = out[0], R = out[1] || out[0], n = L.length;
    if (!this.started && this.fill < this.target * 0.5) { L.fill(0); if (R !== L) R.fill(0); return true; }
    this.started = true;
    this.avg += (this.fill - this.avg) * 0.01;
    const ratio = this.avg / this.target;
    const k = ratio < 0.6 ? Math.max(0.5, ratio / 0.6) : ratio > 1.6 ? Math.min(1.04, 1 + (ratio - 1.6) * 0.05) : 1;
    const step = this.base * k;
    for (let i = 0; i < n; i++) {
      this.pos += step;
      while (this.pos >= 1) { this.pos -= 1; this.next(); }
      L[i] = this.l0 + (this.l1 - this.l0) * this.pos;
      R[i] = this.r0 + (this.r1 - this.r0) * this.pos;
    }
    return true;
  }
}
registerProcessor("cube-audio", CubeAudio);
`;

class AudioOut {
  constructor() {
    this.ctx = null; this.node = null; this.gain = null; this.ready = false;
    this.enabled = true; this.volume = 1; this.latency = AUDIO_LATENCY.normal; this.rate = AUDIO_RATE;
    this.buf = new Float32Array(AUDIO_RATE / 4 * 2); this.len = 0;   // hasta 250 ms entre envíos
    this.peak = 0; this.frames = 0;
  }

  /* Debe llamarse desde un gesto del usuario (botón Jugar): los navegadores no dejan sonar antes. */
  start() {
    if (!this.enabled) return;
    if (this.ctx) { if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {}); return; }
    const AC = typeof window !== "undefined" && (window.AudioContext || window.webkitAudioContext);
    if (!AC) return;
    try { this.ctx = new AC({ latencyHint: "interactive" }); } catch { return; }
    if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
    if (!this.ctx.audioWorklet) return;
    const url = URL.createObjectURL(new Blob([AUDIO_WORKLET_SRC], { type: "application/javascript" }));
    this.ctx.audioWorklet.addModule(url).then(() => {
      this.node = new AudioWorkletNode(this.ctx, "cube-audio", { numberOfInputs: 0, outputChannelCount: [2] });
      this.gain = this.ctx.createGain(); this.gain.gain.value = this.volume;
      this.node.connect(this.gain).connect(this.ctx.destination);
      this.node.port.postMessage({ cfg: { rate: this.rate, latency: this.latency } });
      this.ready = true;
    }).catch(() => {}).finally(() => URL.revokeObjectURL(url));
  }
  suspend() { if (this.ctx && this.ctx.state === "running") this.ctx.suspend().catch(() => {}); this.clear(); }
  clear() { this.len = 0; if (this.node) this.node.port.postMessage("clear"); }
  setVolume(v) {
    this.volume = v;
    if (this.gain) { if (this.ctx) this.gain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02); else this.gain.gain.value = v; }
  }
  setLatency(s) { this.latency = s; if (this.node) this.node.port.postMessage({ cfg: { latency: s } }); }

  /* frames pares (derecho, izquierdo) de 16 bits big-endian a partir de mem8[addr] */
  pushBE(mem8, addr, frames, rate = AUDIO_RATE) {
    this.frames += frames;
    if (!this.ready) return;
    if (rate !== this.rate) { this.flush(); this.rate = rate; this.node.port.postMessage({ cfg: { rate } }); }
    if (this.len + frames * 2 > this.buf.length) this.flush();
    const b = this.buf; let j = this.len, pk = this.peak;
    for (let i = 0, a = addr; i < frames; i++, a += 4) {
      const r = ((mem8[a] << 24) | (mem8[a + 1] << 16)) >> 16, l = ((mem8[a + 2] << 24) | (mem8[a + 3] << 16)) >> 16;
      b[j++] = l / 32768; b[j++] = r / 32768;
      const m = l > r ? (l > -r ? l : -r) : (r > -l ? r : -l); if (m > pk) pk = m;
    }
    this.len = j; this.peak = pk;
  }
  /* Una vez por frame del navegador: manda lo acumulado al worklet */
  flush() {
    if (!this.len || !this.node) { this.len = 0; return; }
    const chunk = this.buf.slice(0, this.len);
    this.node.port.postMessage(chunk, [chunk.buffer]);
    this.len = 0;
  }
}

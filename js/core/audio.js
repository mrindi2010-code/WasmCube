/* WasmCube — salida de sonido.
 * El DMA de audio (bus.js) entrega bloques de pares de 16 bits big-endian (derecho, izquierdo) a 32 kHz. Aquí se
 * pasan a flotante, se juntan por frame del navegador y se envían a un AudioWorklet que los remuestrea a la frecuencia
 * de la tarjeta de sonido. Si la emulación va más lenta que el tiempo real, el audio se estira sin cambiar de tono
 * (WSOLA) en vez de cortarse; si se acumula demasiado, salta hacia delante para no ir con retraso. */
"use strict";

const AUDIO_RATE = 32000;
/* Margen de audio en cola (segundos): más margen = menos cortes si el PC va justo, pero más retraso */
/* 1.3.1: "normal" pasa de 80 a 120 ms. Con 80 ms, cualquier atasco del hilo principal de más de ~100 ms (compilar un
 * shader, una lectura de la ISO, el recolector de basura) vaciaba la cola: el audio se repetía, se callaba y volvía con
 * un fundido; en Sunshine eso pasaba varias veces por minuto y sonaba a "audio roto". */
const AUDIO_LATENCY = { low: 0.06, normal: 0.12, high: 0.2 };

/* Cola + remuestreo + estirado de tiempo, compartidos por el AudioWorklet y por la salida de reserva (ScriptProcessor).
 * Las muestras de la consola van a un anillo. La salida se construye con ventanas de 40 ms solapadas al 50 % (Hann,
 * suman 1). Cada ventana lee el anillo a la frecuencia justa (el tono no cambia nunca) y la siguiente empieza "hop · r"
 * muestras más adelante: r = 1 reconstruye la señal exacta; r < 1 la estira (emulación lenta: el audio dura más sin
 * bajar de tono) y r > 1 la acorta para recuperar retraso. Con r ≠ 1 el inicio de cada ventana se ajusta unos pocos ms
 * hacia donde la forma de onda encaja mejor con la anterior (WSOLA), para que no se oigan saltos de fase. */
const AUDIO_CORE_SRC = `
class CubeAudioCore {
  constructor(sampleRate) {
    this.sr = sampleRate;
    this.N = 65536; this.mask = this.N - 1;          // anillo de frames estéreo (~1,4 s a 48 kHz)
    this.buf = new Float32Array(this.N * 2);
    this.rate = ${AUDIO_RATE}; this.lat = 0.08;
    this.Go = Math.max(256, Math.round(sampleRate * 0.04) & ~1); this.Ho = this.Go / 2;
    this.win = new Float32Array(this.Go);
    for (let i = 0; i < this.Go; i++) { const s = Math.sin(Math.PI * i / this.Go); this.win[i] = s * s; }
    this.ref = new Float32Array(256);
    this.onStats = null; this.statT = 0;               // estadísticas cada ~100 ms (función que recibe un objeto)
    this.st = { grains: 0, stretched: 0, squeezed: 0, starved: 0, gaps: 0, skips: 0, fillMin: Infinity };
    this.setup();
    this.reset();
  }
  setup() { this.base = this.rate / this.sr; this.target = this.rate * this.lat; this.maxFill = this.rate * Math.max(0.3, this.lat * 3); }
  reset() {
    this.w = 0;                                      // frames escritos (absoluto)
    this.g0 = 0; this.g1 = 0; this.nom = 0; this.t = 0; // ventana vieja, nueva, posición nominal, muestra dentro del salto
    this.started = false; this.avg = 0; this.r = 1; this.starve = 0; this.ga = 1; this.gb = 1;
    this.rp0 = 0;                                    // parado: desde dónde hay datos sin sonar
    this.fill = 0; this.q = [];
  }
  msg(d) {
    if (d === "clear") { this.buf.fill(0); this.reset(); return; }
    if (d && d.cfg) {                                // frecuencia de la consola (32/48 kHz) y latencia
      if (d.cfg.rate) this.rate = d.cfg.rate;
      if (d.cfg.latency) this.lat = d.cfg.latency;
      this.setup();
      return;
    }
    const b = this.buf, m = this.mask, n = d.length >> 1;
    let w = this.w;
    for (let i = 0; i < n; i++, w++) { const k = (w & m) * 2; b[k] = d[2 * i]; b[k + 1] = d[2 * i + 1]; }
    this.w = w;
    this.fill = this.w - (this.started ? this.g1 + this.t * this.base : this.rp0);
  }
  /* Muestra interpolada del anillo en la posición x (frames); c = 0 izquierdo, 1 derecho */
  at(x, c) {
    const i = Math.floor(x), f = x - i, b = this.buf, m = this.mask;
    const a = b[((i & m) << 1) + c], z = b[(((i + 1) & m) << 1) + c];
    return a + (z - a) * f;
  }
  mono(i) { const b = this.buf, k = (i & this.mask) << 1; return b[k] + b[k + 1]; }
  /* Mejor inicio cerca de "nom" para continuar la ventana actual (correlación normalizada) */
  align(nom, hi) {
    const M = 256, S = Math.min(128, Math.floor(this.Ho * this.base / 2)), cont = Math.floor(this.g1 + this.Ho * this.base);
    const ref = this.ref;
    for (let j = 0; j < M; j++) ref[j] = this.mono(cont + j);
    const n0 = Math.floor(nom);
    let best = nom, bestScore = -Infinity;
    for (let d = -S; d <= S; d += 2) {
      const x = n0 + d;
      if (x < this.g1 || x > hi) continue;
      let xy = 0, yy = 1e-9;
      for (let j = 0; j < M; j += 2) { const y = this.mono(x + j); xy += ref[j] * y; yy += y * y; }
      const sc = xy / Math.sqrt(yy);
      if (sc > bestScore) { bestScore = sc; best = x + (nom - n0); }
    }
    return best;
  }
  /* Elige dónde empieza la siguiente ventana */
  nextGrain() {
    const span = this.Go * this.base + 2, avail = this.w - span;
    const fill = this.w - (this.g1 + this.Ho * this.base) - span;   // margen más allá de lo que necesita la ventana
    this.avg += (fill - this.avg) * 0.15;
    const ratio = this.avg / this.target;
    // Se empieza a estirar con la cola al 80 % del margen (antes al 70 %): así un atasco la encuentra más llena
    let r = ratio < 0.8 ? Math.max(0.25, ratio / 0.8) : ratio > 1.5 ? Math.min(1.5, 1 + (ratio - 1.5) * 0.5) : 1;
    if (Math.abs(r - 1) < 0.02) r = 1;
    this.r = r;
    const st = this.st; st.grains++; if (r < 1) st.stretched++; else if (r > 1) st.squeezed++;
    if (fill < st.fillMin) st.fillMin = fill;
    let start;
    if (fill > this.maxFill) {                       // demasiado retraso (pestaña en segundo plano): saltar hacia delante
      start = this.w - this.target - span; this.nom = start; this.avg = this.target; this.starve = 0; st.skips++;
    } else {
      this.nom += this.Ho * this.base * r;
      if (r === 1) start = this.g1 + this.Ho * this.base;
      else start = this.align(this.nom, avail);
      if (r === 1) this.nom = start;
    }
    if (start > avail) {                             // sin datos: repetir lo último un poco y luego callar
      start = Math.max(this.g1, avail); st.starved++;
      if (++this.starve > 3) { st.gaps++; return false; }
    } else this.starve = 0;
    this.g0 = this.g1; this.g1 = start;
    // Volumen de la ventana: al repetir por falta de datos baja a 2/3, 1/3 y 0, y vuelve a 1 cuando llegan. Antes
    // las repeticiones sonaban a todo volumen y el corte final era seco: cuando la emulación se atascaba un momento
    // (al empezar una cinemática, por ejemplo) se oía un zumbido fuerte y un chasquido.
    this.ga = this.gb; this.gb = this.starve ? Math.max(0, 1 - this.starve / 3) : 1;
    return true;
  }
  /* Manda las estadísticas acumuladas (cuántas ventanas se estiraron, cuántas veces se quedó sin datos…) */
  report(n) {
    this.statT += n;
    if (this.statT < this.sr / 10 || !this.onStats) return;
    this.statT = 0;
    const st = this.st;
    this.onStats({ grains: st.grains, stretched: st.stretched, squeezed: st.squeezed, starved: st.starved, gaps: st.gaps, skips: st.skips,
      fillMs: this.started ? Math.max(0, this.fill) / this.rate * 1000 : 0, fillMinMs: st.fillMin === Infinity ? 0 : Math.max(0, st.fillMin) / this.rate * 1000,
      targetMs: this.lat * 1000, r: this.r, playing: this.started });
    st.fillMin = Infinity;
  }
  render(L, R) {
    const n = L.length;
    this.report(n);
    if (!this.started) {
      const span = this.Go * this.base + 2;
      this.fill = this.w - this.rp0;
      if (this.fill < this.target * 0.5 + span) { L.fill(0); if (R !== L) R.fill(0); return; }
      // Arrancar: la primera ventana deja "target" de margen por delante
      const s = Math.max(this.rp0, this.w - this.target - span);
      this.g1 = s; this.g0 = s - this.Ho * this.base; this.nom = s; this.t = 0; this.avg = this.target;
      this.started = true; this.starve = 0; this.ga = 0; this.gb = 1;   // entra con un fundido de una ventana
    }
    const win = this.win, Ho = this.Ho, base = this.base;
    for (let i = 0; i < n; i++) {
      if (this.t >= Ho) {
        this.t = 0;
        if (!this.nextGrain()) {                     // cola vacía: silencio hasta que se vuelva a llenar
          this.started = false; this.rp0 = Math.min(this.w, this.g1 + this.Ho * this.base); this.fill = this.w - this.rp0;
          for (let j = i; j < n; j++) { L[j] = 0; if (R !== L) R[j] = 0; }
          return;
        }
      }
      const t = this.t, g = this.ga + (this.gb - this.ga) * t / Ho, w0 = win[t + Ho] * g, w1 = win[t] * g;
      const x0 = this.g0 + (t + Ho) * base, x1 = this.g1 + t * base;
      L[i] = this.at(x0, 0) * w0 + this.at(x1, 0) * w1;
      R[i] = this.at(x0, 1) * w0 + this.at(x1, 1) * w1;
      this.t++;
    }
    this.fill = this.w - (this.g1 + this.t * base);
  }
}`;
const AUDIO_WORKLET_SRC = AUDIO_CORE_SRC + `
class CubeAudio extends AudioWorkletProcessor {
  constructor() { super(); this.c = new CubeAudioCore(sampleRate); this.port.onmessage = e => this.c.msg(e.data); this.c.onStats = s => this.port.postMessage(s); }
  process(inputs, outputs) { const o = outputs[0]; this.c.render(o[0], o[1] || o[0]); return true; }
}
registerProcessor("cube-audio", CubeAudio);
`;

class AudioOut {
  constructor() {
    this.ctx = null; this.node = null; this.port = null; this.gain = null; this.ready = false;
    this.mode = "";                                  // cómo suena: worklet, worklet (data:), script, o el error
    this.enabled = true; this.volume = 1; this.latency = AUDIO_LATENCY.normal; this.rate = AUDIO_RATE;
    this.buf = new Float32Array(AUDIO_RATE / 4 * 2); this.len = 0;   // hasta 250 ms entre envíos
    this.peak = 0; this.frames = 0;
    // Lo que cuenta la salida (núcleo del worklet), sumado desde que se arrancó: para el panel y los reportes
    this.stats = { fillMs: 0, fillMinMs: 0, targetMs: 0, r: 1, playing: false, grains: 0, stretched: 0, squeezed: 0, starved: 0, gaps: 0, skips: 0 };
    this.statsAt = 0;
  }
  onStats(s) { this.stats = s; this.statsAt = typeof performance !== "undefined" ? performance.now() : 0; }

  /* Debe llamarse desde un gesto del usuario (botón Jugar): los navegadores no dejan sonar antes. */
  start() {
    if (!this.enabled) return;
    if (this.ctx) { if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {}); return; }
    const AC = typeof window !== "undefined" && (window.AudioContext || window.webkitAudioContext);
    if (!AC) return;
    try { this.ctx = new AC({ latencyHint: "interactive" }); } catch { return; }
    if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
    this.mode = "cargando…";
    // 1) AudioWorklet desde un blob: (páginas http/https); 2) desde un data: (archivo abierto con doble clic, file://,
    // donde Chrome/Brave rechazan los blob:); 3) ScriptProcessor, más antiguo pero disponible en todas partes.
    const blobUrl = URL.createObjectURL(new Blob([AUDIO_WORKLET_SRC], { type: "application/javascript" }));
    const dataUrl = "data:application/javascript;base64," + btoa(unescape(encodeURIComponent(AUDIO_WORKLET_SRC)));
    const attempt = (url, mode) => this.ctx.audioWorklet.addModule(url).then(() => {
      this.node = new AudioWorkletNode(this.ctx, "cube-audio", { numberOfInputs: 0, outputChannelCount: [2] });
      this.port = this.node.port;
      // Si el procesador lanza, el navegador lo deja mudo para siempre: se pasa a la salida de reserva
      this.node.onprocessorerror = () => {
        console.warn("Audio: el AudioWorklet falló, se usa ScriptProcessor");
        this.ready = false; this.node.disconnect(); if (this.gain) this.gain.disconnect();
        this.startScriptProcessor();
      };
      this.port.onmessage = e => { if (e.data && e.data.grains !== undefined) this.onStats(e.data); };
      this.connect(mode);
    });
    let p = this.ctx.audioWorklet ? attempt(blobUrl, "AudioWorklet")
      .catch(e => { console.warn("Audio: worklet blob: rechazado, probando data:", e); return attempt(dataUrl, "AudioWorklet (data:)"); })
      : Promise.reject(new Error("sin AudioWorklet"));
    p.catch(e => {
      console.warn("Audio: sin AudioWorklet, se usa ScriptProcessor", e);
      this.startScriptProcessor();
    }).finally(() => URL.revokeObjectURL(blobUrl));
  }
  /* Salida de reserva: la misma cola y el mismo remuestreo, en el hilo principal */
  startScriptProcessor() {
    try {
      const Core = new Function(AUDIO_CORE_SRC + "\nreturn CubeAudioCore;")();
      const core = new Core(this.ctx.sampleRate);
      core.onStats = s => this.onStats(s);
      this.node = this.ctx.createScriptProcessor(2048, 0, 2);
      this.node.onaudioprocess = e => core.render(e.outputBuffer.getChannelData(0), e.outputBuffer.getChannelData(1));
      this.port = { postMessage: d => core.msg(d) };
      this.connect("ScriptProcessor");
    } catch (e) { this.mode = "error: " + (e && e.message || e); console.error("Audio: no hay salida de sonido", e); }
  }
  connect(mode) {
    this.gain = this.ctx.createGain(); this.gain.gain.value = this.volume;
    this.node.connect(this.gain).connect(this.ctx.destination);
    this.port.postMessage({ cfg: { rate: this.rate, latency: this.latency } });
    this.mode = mode; this.ready = true;
  }
  suspend() { if (this.ctx && this.ctx.state === "running") this.ctx.suspend().catch(() => {}); this.clear(); }
  clear() { this.len = 0; if (this.port) this.port.postMessage("clear"); }
  setVolume(v) {
    this.volume = v;
    if (this.gain) { if (this.ctx) this.gain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02); else this.gain.gain.value = v; }
  }
  setLatency(s) { this.latency = s; if (this.port) this.port.postMessage({ cfg: { latency: s } }); }

  /* frames pares (derecho, izquierdo) de 16 bits big-endian a partir de mem8[addr] */
  pushBE(mem8, addr, frames, rate = AUDIO_RATE) {
    this.frames += frames;
    if (!this.ready) return;
    if (rate !== this.rate) { this.flush(); this.rate = rate; this.port.postMessage({ cfg: { rate } }); }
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
    if (!this.len || !this.port) { this.len = 0; return; }
    const chunk = this.buf.slice(0, this.len);
    this.port.postMessage(chunk, [chunk.buffer]);
    this.len = 0;
  }
}

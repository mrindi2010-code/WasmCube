/* WasmCube — grabador de reportes de diagnóstico ("Avanzado → Grabar reporte").
 *
 * Mientras graba, anota lo que pasa dentro del emulador para poder analizarlo después sin tener el juego delante:
 *  - una fila por cada frame del navegador: tiempo de CPU emulada y de dibujo, instrucciones, campos de vídeo,
 *    imágenes presentadas, texturas decodificadas, shaders nuevos, bloques del JIT, interrupciones, audio, DVD…;
 *  - una foto por segundo con las estadísticas del emulador, la memoria y el estado del sonido;
 *  - eventos sueltos: texturas (formato, tamaño, dirección, coste), copias EFB, lecturas del DVD (con el archivo del
 *    disco al que pertenecen), mails y ucode del DSP, shaders, bloques compilados, cortes y chasquidos del audio,
 *    errores, avisos de la consola, tareas largas del navegador y cambios de pestaña;
 *  - perfil de la CPU emulada: direcciones donde más tiempo pasa el juego (muestreo del PC), interrupciones por
 *    causa y, en el nivel detallado, el desensamblado de cada bloque que compila el JIT.
 *
 * Registrar cada instrucción una a una no es posible: el Gekko ejecuta ~486 millones por segundo y solo anotarlas
 * costaría más que emularlas. Por eso la CPU se muestrea (cada 1024 instrucciones el planificador mira el PC) y se
 * anota cada bloque que se compila, que es donde están los fallos del JIT.
 *
 * Coste: no toca el núcleo cuando no graba. Al empezar envuelve unos pocos métodos (en la instancia o en el prototipo,
 * con una comprobación de instancia) y los deja como estaban al parar. Los datos van a búferes circulares de tamaño
 * fijo, así que la memoria no crece aunque se grabe durante horas: se conservan los últimos ~10 minutos de frames y
 * los últimos eventos. Mide tiempo real del navegador (performance.now) solo para el reporte: nunca entra en el reloj
 * emulado, que sigue contando instrucciones. */
"use strict";

/* Columnas de la tabla de frames (una fila por frame del navegador). */
const DIAG_FRAME_COLS = [
  "t_ms",          // desde que empezó la grabación
  "dt_ms",         // desde el frame anterior (16,7 a 60 Hz; más = tirón)
  "cpu_ms",        // tiempo dentro de la CPU emulada (runTimeBudget, incluidas las reanudaciones tras leer del DVD)
  "render_ms",     // tiempo en renderFrame (presentar, WebGL)
  "insns",         // instrucciones emuladas en este frame
  "fields",        // campos de vídeo emulados (60 por segundo = 100 %)
  "presented",     // imágenes distintas mostradas
  "efb_copies",
  "tex_decodes",   // texturas decodificadas (no estaban en la caché o cambiaron)
  "tex_ms",
  "shaders",       // programas WebGL nuevos
  "jit_blocks",    // bloques compilados por el JIT a JS
  "jit_ms",
  "block_misses",  // bloques que hubo que decodificar
  "irqs",
  "audio_frames",  // muestras estéreo que el juego entregó al DMA de audio (32 000/s a velocidad real)
  "dvd_reads",
  "disc_wait",     // 1 si la CPU se quedó esperando una lectura del archivo de la ISO
  "audio_rms",     // nivel de la salida de audio (lo que suena)
  "audio_zero_ms", // silencio total más largo dentro del frame
  "audio_jump",    // mayor salto entre dos muestras seguidas (chasquidos)
  "credit_minsns", // crédito del limitador de velocidad (millones de instrucciones; negativo = va por delante)
  "tris",
  "audio_queue_ms" // sonido en cola en el AudioWorklet (si baja a 0 hay corte; el margen está en perSecond.audioQueue.targetMs)
];
const DIAG_FRAME_CAP = 36000;                 // ~10 minutos a 60 Hz
const DIAG_LEVELS = {
  normal:    { label: "Normal", events: 60000, perCatPerSec: 60, pcEvery: 8, jitDisasm: 0 },
  detallado: { label: "Detallado", events: 250000, perCatPerSec: 2000, pcEvery: 1, jitDisasm: 6000 }
};
const DIAG_TEXFMT_NAMES = { 0: "I4", 1: "I8", 2: "IA4", 3: "IA8", 4: "RGB565", 5: "RGB5A3", 6: "RGBA8", 8: "CI4", 9: "CI8", 10: "CI14X2", 14: "CMPR" };

class DiagRecorder {
  constructor(emu) {
    this.emu = emu;
    this.active = false;
    this.level = "normal";
    this._undo = [];
  }

  /* ---------------- control ---------------- */
  start(level) {
    if (this.active) return;
    this.level = DIAG_LEVELS[level] ? level : "normal";
    const L = DIAG_LEVELS[this.level];
    this.cfg = L;
    this.t0 = performance.now();
    this.startedAt = new Date();
    // Frames: búfer circular de Float32 (cabe de sobra: 23 columnas × 36 000 filas ≈ 3,3 MB)
    this.fr = new Float32Array(DIAG_FRAME_CAP * DIAG_FRAME_COLS.length); this.frN = 0;
    this.acc = this._zeroAcc();
    // Eventos: también circular (se quedan los últimos)
    this.evT = new Float64Array(L.events); this.evC = new Array(L.events); this.evM = new Array(L.events);
    this.evN = 0; this.evCounts = {}; this.evDropped = {}; this.evSec = {}; this.evSecAt = 0;
    this.perSecond = [];
    this.tex = { byFmt: {}, unique: new Map(), total: 0, ms: 0 };
    this.irqVec = {}; this.irqCause = {};
    this.pcHist = new Map(); this.pcSamples = 0; this.pcTick = 0;
    this.jit = { blocks: 0, ms: 0, insns: 0, disasm: [] };
    this.dvd = { reads: 0, hits: 0, misses: 0, bytes: 0, waitMs: 0, maxWaitMs: 0, byFile: new Map() };
    this.shaders = { created: 0, forced: 0, failed: 0 };
    this.audio = { pushed: 0, pushCalls: 0, dropouts: 0, clicks: 0, maxFlushGapMs: 0, lastFlush: 0, rates: {} };
    this.console = [];
    this.longTasks = { n: 0, ms: 0, max: 0 };
    this.prev = this._counters();
    this.lastFrameT = 0;
    this._fstIndex = null;
    this.active = true;
    try { this._install(); } catch (e) { this._uninstall(); this.active = false; throw e; }
    this.event("sistema", "Grabación iniciada (nivel " + L.label + ")" + (this.emu.running ? " con el juego en marcha" : ""));
  }

  /* Para y devuelve el reporte (objeto). La interfaz lo convierte en archivo con toBlob(). */
  stop() {
    if (!this.active) return null;
    this.event("sistema", "Grabación detenida");
    let report;
    try { report = this.buildReport(); }
    finally { this._uninstall(); this.active = false; }
    return report;
  }

  status() {
    if (!this.active) return { active: false };
    return { active: true, level: this.level, secs: (performance.now() - this.t0) / 1000,
      frames: Math.min(this.frN, DIAG_FRAME_CAP), events: Math.min(this.evN, this.evT.length) };
  }

  /* ---------------- ganchos ---------------- */
  /* Envuelve obj[key]. Si el método es propio de la instancia se sustituye ahí; si viene del prototipo se envuelve en
   * el prototipo y solo actúa para esta instancia (añadir propiedades a la CPU o al bus cambiaría su "forma" en V8 y
   * todos los bloques del JIT se desoptimizarían de golpe). */
  _patch(inst, key, make) {
    if (!inst) return;
    let owner = inst;
    while (owner && !Object.prototype.hasOwnProperty.call(owner, key)) owner = Object.getPrototypeOf(owner);
    if (!owner || typeof owner[key] !== "function") return;
    const orig = owner[key], hook = make(orig);
    const wrapped = owner === inst ? hook : function (...a) { return this === inst ? hook.apply(this, a) : orig.apply(this, a); };
    owner[key] = wrapped;
    this._undo.push(() => { if (owner[key] === wrapped) owner[key] = orig; });
  }
  /* Funciones globales (scripts clásicos): las llamadas desde otros archivos las buscan en el objeto global. */
  _patchGlobal(name, make) {
    const g = globalThis;
    if (typeof g[name] !== "function") return;
    const orig = g[name], w = make(orig);
    g[name] = w;
    this._undo.push(() => { if (g[name] === w) g[name] = orig; });
  }
  _listen(target, type, fn, opts) {
    if (!target || !target.addEventListener) return;
    target.addEventListener(type, fn, opts);
    this._undo.push(() => target.removeEventListener(type, fn, opts));
  }

  _install() {
    const rec = this, emu = this.emu, cpu = emu.cpu, bus = emu.bus, gfx = emu.gfx, A = this.acc;
    const now = () => performance.now();

    // CPU emulada: tiempo de cada tramo
    this._patch(cpu, "runTimeBudget", orig => function (...a) {
      const t = now();
      try { return orig.apply(this, a); } finally { rec.acc.cpuMs += now() - t; }
    });
    // Interrupciones por vector y, las externas (0x500), por causa
    this._patch(cpu, "takeException", orig => function (vector) {
      const v = vector >>> 0, k = "0x" + v.toString(16).toUpperCase();
      rec.irqVec[k] = (rec.irqVec[k] || 0) + 1;
      if (v === 0x80000500 || v === 0x500) {
        const p = (bus.regs.pi_intsr & bus.regs.pi_intmr) >>> 0;
        for (const name in PI_INT) if (p & PI_INT[name]) rec.irqCause[name] = (rec.irqCause[name] || 0) + 1;
      }
      return orig.call(this, vector);
    });
    // Muestreo del PC: el planificador llama a checkEvents cada ~1024 instrucciones
    const every = this.cfg.pcEvery;
    this._patch(bus, "checkEvents", orig => function (insns) {
      if (++rec.pcTick >= every) {
        rec.pcTick = 0; rec.pcSamples++;
        const pc = cpu.pc >>> 0;
        rec.pcHist.set(pc, (rec.pcHist.get(pc) || 0) + 1);
      }
      return orig.call(this, insns);
    });
    // Mensajes del HLE de la CPU (PC basura, recuperaciones…)
    if (Array.isArray(cpu.hleLog)) {
      const arr = cpu.hleLog, had = Object.prototype.hasOwnProperty.call(arr, "push");
      const push = function (...items) { for (const m of items) rec.event("cpu", String(m)); return Array.prototype.push.apply(this, items); };
      arr.push = push;
      this._undo.push(() => { if (arr.push === push) { if (had) return; delete arr.push; } });
    }
    // JIT a JS: cada bloque compilado
    this._patchGlobal("jitCompileBlock", orig => function (c, insns) {
      const t = now(), fn = orig.apply(this, arguments), ms = now() - t;
      rec.acc.jitBlocks++; rec.acc.jitMs += ms;
      rec.jit.blocks++; rec.jit.ms += ms; rec.jit.insns += insns.length;
      if (rec.jit.disasm.length < rec.cfg.jitDisasm) {
        const lines = [];
        for (const d of insns) { try { lines.push(c.disassembleOne(d.pc)); } catch (e) { lines.push(hex32(d.pc)); } }
        rec.jit.disasm.push({ t: Math.round(now() - rec.t0), pc: hex32(insns[0].pc), n: insns.length, ms: +ms.toFixed(3), ok: !!fn, code: lines });
      } else if (rec.level === "detallado" || !fn) {
        rec.event("jit", "bloque " + hex32(insns[0].pc) + " (" + insns.length + " instr., " + ms.toFixed(2) + " ms)" + (fn ? "" : " NO COMPILADO"));
      }
      return fn;
    });
    // Texturas: cada decodificación (la caché de gpu.js evita las repetidas)
    this._patchGlobal("decodeGxTexture", orig => function (mem, addr, w, h, fmt, tlut) {
      const t = now(), out = orig.apply(this, arguments), ms = now() - t;
      rec._texture(addr, w, h, fmt, tlut, ms);
      return out;
    });
    // Copias EFB (a la textura o al XFB)
    this._patch(gfx, "efbCopy", orig => function (val) {
      const bp = this.bp, tl = bp[0x49], wh = bp[0x4A];
      const dst = ((bp[0x4B] & 0x00FFFFFF) << 5) & 0x01FFFFFF;
      const r = orig.call(this, val);
      if (rec.level === "detallado") {
        rec.event("efb", ((val & (1 << 14)) ? "→XFB " : "→textura fmt " + ((val >>> 4) & 15) + " ") + (((wh & 0x3FF) + 1) + "x" + (((wh >>> 10) & 0x3FF) + 1)) +
          " desde (" + (tl & 0x3FF) + "," + ((tl >>> 10) & 0x3FF) + ") a " + hex32(dst) + ((val & (1 << 11)) ? " +borrado" : ""));
      }
      return r;
    });
    // Frame del navegador: aquí se cierra la fila de la tabla
    this._patch(gfx, "renderFrame", orig => function (isRunning) {
      const t = now();
      const r = orig.apply(this, arguments);
      rec.acc.renderMs += now() - t;
      if (isRunning) rec._endFrame();
      return r;
    });
    // Shaders WebGL
    const hw = gfx.hw;
    if (hw) {
      this._patch(hw, "program", orig => function (stages, coordProj, swaps, pe, key, raw, sync) {
        const known = this.progs && this.progs.has((raw ? "R" : "P") + key);
        const t = now(), p = orig.apply(this, arguments), ms = now() - t;
        if (!known) {
          rec.acc.shaders++; rec.shaders.created++;
          rec.event("shader", "programa nuevo #" + (this.progs ? this.progs.size : "?") + " (" + (stages ? stages.length || stages : "?") + " etapas TEV" +
            (raw ? ", vértices en CPU" : "") + (sync ? ", síncrono" : "") + ") " + ms.toFixed(1) + " ms");
        }
        return p;
      });
      this._patch(hw, "finishProgram", orig => function (key, p, force) {
        const t = now(), out = orig.apply(this, arguments), ms = now() - t;
        if (force) rec.shaders.forced++;
        if (p && p.pending && out === null && (force || this.progs.get(key) === null)) { rec.shaders.failed++; rec.event("error", "shader rechazado: " + (this.error || "?")); }
        if (ms > 8) rec.event("shader", "esperando al compilador " + ms.toFixed(1) + " ms" + (force ? " (forzado)" : ""));
        return out;
      });
    }
    // DVD: cada lectura, si estaba en la caché y a qué archivo del disco pertenece
    this._patch(bus, "triggerDiDma", orig => function (...a) {
      const r = this.regs, cmd = (r.di_cmdbuf0 >>> 24) & 0xFF, off = (r.di_cmdbuf1 * 4) >>> 0, len = (r.di_length & 0x03FFFFE0) >>> 0;
      const busy0 = this.diBusy || 0, t = now();
      const p = orig.apply(this, a);
      if (cmd === 0xA8) {
        const miss = (this.diBusy || 0) > busy0;
        rec.dvd.reads++; rec.dvd.bytes += len; rec.acc.dvdReads++;
        if (miss) rec.dvd.misses++; else rec.dvd.hits++;
        const file = rec._fileAt(off);
        if (file) { const f = rec.dvd.byFile.get(file.path) || { reads: 0, bytes: 0 }; f.reads++; f.bytes += len; rec.dvd.byFile.set(file.path, f); }
        const where = file ? file.path + (off > file.offset ? " +" + hex32(off - file.offset) : "") : hex32(off);
        if (miss && p && p.then) {
          p.then(() => {
            const ms = now() - t;
            rec.dvd.waitMs += ms; if (ms > rec.dvd.maxWaitMs) rec.dvd.maxWaitMs = ms;
            rec.event("dvd", "lectura " + where + " (" + len + " B) desde el archivo: " + ms.toFixed(1) + " ms");
          }, () => {});
        } else rec.event("dvd", "lectura " + where + " (" + len + " B) en caché");
      } else rec.event("dvd", "comando DI 0x" + cmd.toString(16).toUpperCase());
      return p;
    });
    // Trazas de MMIO del bus: mails del DSP, ucode, etc.
    this._patch(bus, "traceMmio", orig => function (msg) {
      const m = String(msg);
      if (!m.startsWith("DI_READ")) rec.event(m.startsWith("DSP") ? "dsp" : "mmio", m);
      return orig.call(this, msg);
    });
    // Audio: lo que el juego entrega y cada cuánto llega al AudioWorklet
    const au = emu.audio;
    if (au) {
      this._patch(au, "pushBE", orig => function (mem8, addr, frames, rate) {
        rec.acc.audioFrames += frames; rec.audio.pushed += frames; rec.audio.pushCalls++;
        const k = String(rate || AUDIO_RATE); rec.audio.rates[k] = (rec.audio.rates[k] || 0) + frames;
        return orig.apply(this, arguments);
      });
      this._patch(au, "flush", orig => function () {
        if (this.len) {
          const t = now();
          if (rec.audio.lastFlush) { const g = t - rec.audio.lastFlush; if (g > rec.audio.maxFlushGapMs) rec.audio.maxFlushGapMs = g; if (g > (this.latency || 0.08) * 1000) rec.event("audio", "hueco de " + g.toFixed(0) + " ms sin enviar sonido (margen " + Math.round((this.latency || 0.08) * 1000) + " ms)"); }
          rec.audio.lastFlush = t;
        }
        return orig.apply(this, arguments);
      });
    }
    // Estado, avisos y estadísticas del emulador
    this._patch(emu, "emit", orig => function (ev, data) {
      try {
        if (ev === "stats") rec._second(data);
        else if (ev === "state") { rec.event("estado", String(data)); if (data === "halted") rec.event("error", "CPU detenida: " + (cpu.haltReason || "?")); }
        else if (ev === "status" && data) rec.event(data.level === "err" ? "error" : data.level === "warn" ? "aviso" : "estado", String(data.text));
        else if (ev !== "stats") rec.event("estado", String(ev));
      } catch (e) { /* el reporte nunca debe romper el emulador */ }
      return orig.apply(this, arguments);
    });
    // Consola, errores y navegador
    if (typeof console !== "undefined") {
      for (const k of ["error", "warn"]) {
        const orig = console[k], w = function (...a) {
          try {
            const s = a.map(x => x instanceof Error ? (x.stack || x.message) : typeof x === "object" ? DiagRecorder._safeJson(x) : String(x)).join(" ").slice(0, 2000);
            rec.event(k === "error" ? "error" : "consola", s);
            if (rec.console.length < 500) rec.console.push({ t: Math.round(performance.now() - rec.t0), k, s });
          } catch (e) { /* nada */ }
          return orig.apply(this, a);
        };
        console[k] = w;
        this._undo.push(() => { if (console[k] === w) console[k] = orig; });
      }
    }
    if (typeof window !== "undefined") {
      this._listen(window, "error", e => this.event("error", (e.message || "error") + (e.filename ? " @ " + e.filename.split("/").pop() + ":" + e.lineno : "") + (e.error && e.error.stack ? "\n" + e.error.stack : "")));
      this._listen(window, "unhandledrejection", e => this.event("error", "promesa rechazada: " + (e.reason && (e.reason.stack || e.reason.message) || e.reason)));
      this._listen(window, "blur", () => this.event("sistema", "la ventana perdió el foco"));
      this._listen(window, "focus", () => this.event("sistema", "la ventana recuperó el foco"));
      this._listen(window, "gamepadconnected", e => this.event("sistema", "mando conectado: " + (e.gamepad && e.gamepad.id)));
      this._listen(window, "gamepaddisconnected", e => this.event("sistema", "mando desconectado: " + (e.gamepad && e.gamepad.id)));
    }
    if (typeof document !== "undefined") {
      this._listen(document, "visibilitychange", () => this.event("sistema", "pestaña " + (document.hidden ? "oculta (el navegador frena la emulación)" : "visible")));
      this._listen(document, "fullscreenchange", () => this.event("sistema", document.fullscreenElement ? "pantalla completa" : "salió de pantalla completa"));
    }
    if (typeof PerformanceObserver !== "undefined") {
      try {
        const po = new PerformanceObserver(list => {
          for (const e of list.getEntries()) {
            this.longTasks.n++; this.longTasks.ms += e.duration; if (e.duration > this.longTasks.max) this.longTasks.max = e.duration;
            if (e.duration >= 100) this.event("sistema", "tarea larga del navegador: " + e.duration.toFixed(0) + " ms");
          }
        });
        po.observe({ type: "longtask", buffered: false });
        this._undo.push(() => po.disconnect());
      } catch (e) { /* no soportado */ }
    }
    this._undo.push(() => this._audioUntap());
  }

  _uninstall() {
    const u = this._undo; this._undo = [];
    for (let i = u.length - 1; i >= 0; i--) { try { u[i](); } catch (e) { /* seguir con el resto */ } }
  }

  /* ---------------- datos ---------------- */
  _zeroAcc() {
    return { cpuMs: 0, renderMs: 0, texDecodes: 0, texMs: 0, shaders: 0, jitBlocks: 0, jitMs: 0, audioFrames: 0, dvdReads: 0, rms: 0, zeroMs: 0, jump: 0 };
  }
  _counters() {
    const e = this.emu, c = e.cpu, b = e.bus, g = e.gfx;
    return { insns: c.totalInsns || 0, fields: b.fieldCount || 0, presented: g.presented || 0, copies: g.efbCopies || 0,
      misses: c.cacheMisses || 0, irqs: c.irqCount || 0 };
  }

  /* Evento suelto. Por categoría y segundo hay un tope (el resto solo se cuenta) para que una ráfaga de mails del DSP
   * no se coma el búfer. */
  event(cat, msg) {
    if (!this.active) return;
    const t = performance.now() - this.t0, sec = Math.floor(t / 1000);
    if (sec !== this.evSecAt) { this.evSecAt = sec; this.evSec = {}; }
    this.evCounts[cat] = (this.evCounts[cat] || 0) + 1;
    const n = (this.evSec[cat] || 0) + 1; this.evSec[cat] = n;
    if (n > this.cfg.perCatPerSec && cat !== "error" && cat !== "sistema" && cat !== "estado") { this.evDropped[cat] = (this.evDropped[cat] || 0) + 1; return; }
    const cap = this.evT.length, i = this.evN % cap;
    this.evT[i] = t; this.evC[i] = cat; this.evM[i] = msg.length > 4000 ? msg.slice(0, 4000) + "…" : msg;
    this.evN++;
  }

  _texture(addr, w, h, fmt, tlut, ms) {
    const A = this.acc, T = this.tex, name = DIAG_TEXFMT_NAMES[fmt] || ("fmt" + fmt);
    const bytes = typeof texDataSize === "function" ? texDataSize(w, h, fmt) : 0;
    A.texDecodes++; A.texMs += ms; T.total++; T.ms += ms;
    const f = T.byFmt[name] || (T.byFmt[name] = { decodes: 0, bytes: 0, ms: 0, maxW: 0, maxH: 0 });
    f.decodes++; f.bytes += bytes; f.ms += ms; if (w > f.maxW) f.maxW = w; if (h > f.maxH) f.maxH = h;
    const key = addr + ":" + w + ":" + h + ":" + fmt;
    let u = T.unique.get(key);
    if (!u) {
      if (T.unique.size < 20000) T.unique.set(key, u = { addr: hex32(addr | 0x80000000), w, h, fmt: name, bytes, decodes: 0, ms: 0, first: Math.round(performance.now() - this.t0) });
    }
    if (u) { u.decodes++; u.ms += ms; }
    this.event("textura", name + " " + w + "x" + h + " @" + hex32(addr | 0x80000000) + " " + bytes + " B" +
      (tlut ? " paleta@" + tlut.off + " fmt" + tlut.fmt : "") + " " + ms.toFixed(2) + " ms" + (u && u.decodes > 1 ? " (redecodificada ×" + u.decodes + ")" : ""));
  }

  /* Archivo del disco (FST) que contiene un offset: búsqueda binaria sobre los archivos ordenados. */
  _fileAt(off) {
    const d = this.emu.disc;
    if (!d || !d.fst || !d.fst.entries) return null;
    if (!this._fstIndex) this._fstIndex = d.fst.entries.filter(e => !e.isDir && e.size > 0).sort((a, b) => a.offset - b.offset).map(e => ({ path: e.fullPath, offset: e.offset, size: e.size }));
    const a = this._fstIndex;
    let lo = 0, hi = a.length - 1, best = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (a[m].offset <= off) { best = m; lo = m + 1; } else hi = m - 1; }
    if (best < 0) return null;
    const f = a[best];
    return off < f.offset + f.size ? f : null;
  }

  /* Cierra la fila del frame actual. */
  _endFrame() {
    const t = performance.now(), A = this.acc, c = this._counters(), p = this.prev, emu = this.emu;
    this._audioPoll();
    const NC = DIAG_FRAME_COLS.length, o = (this.frN % DIAG_FRAME_CAP) * NC, F = this.fr;
    const tt = emu._t || {};
    F[o] = t - this.t0; F[o + 1] = this.lastFrameT ? t - this.lastFrameT : 0;
    F[o + 2] = A.cpuMs; F[o + 3] = A.renderMs; F[o + 4] = c.insns - p.insns; F[o + 5] = c.fields - p.fields;
    F[o + 6] = c.presented - p.presented; F[o + 7] = c.copies - p.copies; F[o + 8] = A.texDecodes; F[o + 9] = A.texMs;
    F[o + 10] = A.shaders; F[o + 11] = A.jitBlocks; F[o + 12] = A.jitMs; F[o + 13] = c.misses - p.misses;
    F[o + 14] = c.irqs - p.irqs; F[o + 15] = A.audioFrames; F[o + 16] = A.dvdReads; F[o + 17] = emu.cpu.discWait ? 1 : 0;
    F[o + 18] = A.rms; F[o + 19] = A.zeroMs; F[o + 20] = A.jump; F[o + 21] = (tt.credit || 0) / 1e6; F[o + 22] = emu.gfx.trisThisFrame || 0;
    F[o + 23] = emu.audio && emu.audio.stats && emu.audio.stats.playing ? emu.audio.stats.fillMs : 0;
    // Tirón: un frame de más de 50 ms. Se anota con su causa más probable
    const dt = F[o + 1];
    if (dt > 50) {
      const parts = [["CPU", A.cpuMs], ["dibujo", A.renderMs], ["texturas", A.texMs], ["JIT", A.jitMs]].sort((x, y) => y[1] - x[1]);
      this.event("tirón", "frame de " + dt.toFixed(0) + " ms (CPU " + A.cpuMs.toFixed(1) + ", dibujo " + A.renderMs.toFixed(1) + ", texturas " + A.texMs.toFixed(1) +
        ", JIT " + A.jitMs.toFixed(1) + ", shaders " + A.shaders + (emu.cpu.discWait ? ", esperando al DVD" : "") + ") → " +
        (parts[0][1] > dt * 0.3 ? parts[0][0] : "fuera del emulador (navegador, GC, pestaña)"));
    }
    this.frN++; this.lastFrameT = t; this.prev = c;
    this.acc = this._zeroAcc();
  }

  /* Foto por segundo (llega con el evento "stats" del emulador). */
  _second(st) {
    const emu = this.emu, g = emu.gfx, au = emu.audio, cpu = emu.cpu, t = performance.now() - this.t0;
    const s = Object.assign({ t: Math.round(t) }, DiagRecorder._round(st));
    if (st && st.boot) s.boot = st.boot.text;
    if (st && st.audio) s.audioQueue = DiagRecorder._round(st.audio);   // cola del AudioWorklet, ventanas estiradas, veces sin datos
    if (typeof performance !== "undefined" && performance.memory) s.heapMB = Math.round(performance.memory.usedJSHeapSize / 1048576);
    s.texCache = g.texCache ? g.texCache.size : 0; s.texCacheMB = Math.round((g.texCacheBytes || 0) / 1048576);
    if (g.hw) { s.programs = g.hw.progs ? g.hw.progs.size : 0; s.pendingPrograms = g.hw.pendingPrograms || 0; s.efbCopiesGpu = g.hw.copies ? g.hw.copies.size : 0; }
    s.jitBlocks = cpu.jitBlocks || 0; s.compiledBlocks = cpu.compiledBlocks || 0;
    if (cpu.wasmJit) { const w = cpu.wasmJit; s.wasm = { blocks: w.blocks, rejected: w.rejected, batches: w.batches, stale: w.stale, queue: w.queue ? w.queue.length : 0 }; }
    if (emu.disc && emu.disc.reader) { const r = emu.disc.reader; s.discMB = Math.round(r.totalBytesRead / 1048576); s.discCache = r.cache ? r.cache.size : 0; s.discPending = r.pending ? r.pending.size : 0; }
    s.dvdReads = emu.bus.dvdReads || 0;
    if (au) {
      const prev = this._lastAudioPushed || 0, rate = +Object.keys(this.audio.rates)[0] || AUDIO_RATE;
      s.audio = { mode: au.mode, ctx: au.ctx ? au.ctx.state : "sin crear", latency: au.latency, volume: +(au.volume || 0).toFixed(2),
        pushedPct: +(((this.audio.pushed - prev) / rate) * 100 / Math.max(0.5, (t - (this._lastSecT || 0)) / 1000)).toFixed(1),
        peak: au.peak || 0, dropouts: this.audio.dropouts, clicks: this.audio.clicks };
      if (au.ctx) { s.audio.sampleRate = au.ctx.sampleRate; s.audio.baseLatency = au.ctx.baseLatency; s.audio.outputLatency = au.ctx.outputLatency; }
      this._lastAudioPushed = this.audio.pushed;
    }
    if (this.level === "detallado") s.regs = { pc: hex32(cpu.pc), lr: hex32(cpu.lr), msr: hex32(cpu.msr), srr0: hex32(cpu.srr0), intsr: hex32(emu.bus.regs.pi_intsr), intmr: hex32(emu.bus.regs.pi_intmr) };
    this._lastSecT = t;
    if (this.perSecond.length < 7200) this.perSecond.push(s);
    this._audioTap();
  }

  /* ---------------- salida de audio ----------------
   * Un AnalyserNode escucha lo mismo que llega a los altavoces (después del volumen) por una rama muda. Así se ven
   * los cortes de verdad (el AudioWorklet se queda sin datos y saca ceros) y los chasquidos (saltos bruscos), sin
   * tocar audio.js. */
  _audioTap() {
    const au = this.emu.audio;
    if (!au || !au.ctx || !au.gain || (this.tap && this.tap.gain === au.gain)) return;
    this._audioUntap();
    try {
      const ctx = au.ctx, an = ctx.createAnalyser(), z = ctx.createGain();
      an.fftSize = 8192; z.gain.value = 0;
      au.gain.connect(an); an.connect(z); z.connect(ctx.destination);
      this.tap = { gain: au.gain, an, z, ctx, buf: new Float32Array(an.fftSize), lastT: ctx.currentTime, zeroRun: 0, hadSound: false, prev: 0 };
      this.event("audio", "escuchando la salida: " + ctx.sampleRate + " Hz, " + au.mode + ", latencia base " + ((ctx.baseLatency || 0) * 1000).toFixed(1) + " ms");
    } catch (e) { this.tap = null; this.event("aviso", "no se pudo escuchar la salida de audio: " + e.message); }
  }
  _audioUntap() {
    const t = this.tap; this.tap = null;
    if (!t) return;
    try { t.gain.disconnect(t.an); t.an.disconnect(); t.z.disconnect(); } catch (e) { /* ya desconectado */ }
  }
  _audioPoll() {
    const tp = this.tap, A = this.acc;
    if (!tp) return;
    const ctx = tp.ctx, sr = ctx.sampleRate, ct = ctx.currentTime;
    let n = Math.round((ct - tp.lastT) * sr); tp.lastT = ct;
    if (n <= 0 || ctx.state !== "running") return;
    if (n > tp.buf.length) { this.event("audio", "el análisis perdió " + ((n - tp.buf.length) / sr * 1000).toFixed(0) + " ms (el hilo principal estuvo bloqueado)"); n = tp.buf.length; }
    tp.an.getFloatTimeDomainData(tp.buf);
    const b = tp.buf, from = b.length - n, au = this.emu.audio, muted = !au || !(au.volume > 0);
    let sum = 0, jump = 0, maxZero = 0, z = tp.zeroRun, prev = tp.prev;
    const minRun = Math.round(sr * 0.008), maxRun = sr * 2;          // corte: entre 8 ms y 2 s de ceros entre sonido
    for (let i = from; i < b.length; i++) {
      const x = b[i]; sum += x * x;
      const d = x > prev ? x - prev : prev - x; if (d > jump) jump = d; prev = x;
      if (x > -1e-6 && x < 1e-6) { z++; if (z > maxZero) maxZero = z; }
      else {
        if (z >= minRun && z <= maxRun && tp.hadSound && !muted) {
          this.audio.dropouts++;
          this.event("audio", "corte de " + (z / sr * 1000).toFixed(0) + " ms (silencio total entre sonido)");
        }
        z = 0; tp.hadSound = true;
      }
    }
    tp.zeroRun = z; tp.prev = prev;
    const rms = Math.sqrt(sum / n);
    // Chasquido: un salto mayor que 0,6 de escala con sonido moderado alrededor (no un golpe de percusión fuerte)
    if (jump > 0.6 && rms < 0.25 && !muted) { this.audio.clicks++; this.event("audio", "chasquido: salto de " + jump.toFixed(2) + " (nivel " + rms.toFixed(3) + ")"); }
    A.rms = Math.max(A.rms, rms); A.zeroMs = Math.max(A.zeroMs, maxZero / sr * 1000); A.jump = Math.max(A.jump, jump);
  }

  /* ---------------- reporte ---------------- */
  buildReport() {
    const emu = this.emu, cpu = emu.cpu, bus = emu.bus, g = emu.gfx, d = emu.disc, now = performance.now();
    const NC = DIAG_FRAME_COLS.length, nF = Math.min(this.frN, DIAG_FRAME_CAP), f0 = this.frN - nF, rows = [];
    for (let k = 0; k < nF; k++) {
      const o = ((f0 + k) % DIAG_FRAME_CAP) * NC, row = new Array(NC);
      for (let c = 0; c < NC; c++) { const v = this.fr[o + c]; row[c] = Number.isInteger(v) ? v : +v.toFixed(c === 18 || c === 20 ? 4 : 2); }
      rows.push(row);
    }
    const cap = this.evT.length, nE = Math.min(this.evN, cap), e0 = this.evN - nE, events = [];
    for (let k = 0; k < nE; k++) { const i = (e0 + k) % cap; events.push([Math.round(this.evT[i]), this.evC[i], this.evM[i]]); }

    // Perfil de la CPU: direcciones más muestreadas, con su desensamblado
    const hot = [...this.pcHist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 60).map(([pc, n]) => {
      let code = [];
      if (bus.mem8) for (let i = 0; i < 4; i++) { try { code.push(cpu.disassembleOne((pc + i * 4) >>> 0)); } catch (e) { break; } }
      return { pc: hex32(pc), pct: +(n * 100 / Math.max(1, this.pcSamples)).toFixed(2), samples: n, code };
    });
    const texTop = [...this.tex.unique.values()].sort((a, b) => b.ms - a.ms).slice(0, 80).map(u => Object.assign({}, u, { ms: +u.ms.toFixed(2) }));
    const byFmt = {};
    for (const k in this.tex.byFmt) { const f = this.tex.byFmt[k]; byFmt[k] = Object.assign({}, f, { ms: +f.ms.toFixed(2) }); }
    const dvdFiles = [...this.dvd.byFile.entries()].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 60).map(([path, v]) => ({ path, reads: v.reads, bytes: v.bytes }));

    const report = {
      format: "wasmcube-report", formatVersion: 1,
      generated: new Date().toISOString(), startedAt: this.startedAt.toISOString(),
      durationS: +((now - this.t0) / 1000).toFixed(1), level: this.level,
      app: { version: typeof WASMCUBE_VERSION !== "undefined" ? WASMCUBE_VERSION : "?",
        url: typeof location !== "undefined" ? location.protocol + (location.search || "") : "node",
        renderer: g.renderMode, resScale: emu.resScale, jit: cpu.wasmJit ? "wasm" : (cpu.jitEnabled ? "js" : "intérprete"),
        frameSkip: emu.frameSkip, speedLimit: emu.speedLimit, preset: emu.presetName },
      host: DiagRecorder._host(g),
      settings: Object.assign({}, emu.settings, { controls: undefined }),
      game: d ? { id: d.boot.gameId, title: d.boot.internalTitle, maker: d.boot.makerCode,
        region: d.boot.regionInfo && d.boot.regionInfo.name, tvMode: d.boot.regionInfo && d.boot.regionInfo.tvMode,
        isoMB: Math.round(d.file.size / 1048576), entry: hex32(d.dol.entryPoint), compat: d.compat && d.compat.compatible,
        dspUcode: bus.dspUcode ? bus.dspUcode.name : null } : null,
      summary: null,
      frames: { columns: DIAG_FRAME_COLS, total: this.frN, kept: nF, rows },
      perSecond: this.perSecond,
      events: { total: this.evN, kept: nE, countsByCategory: this.evCounts, notRecordedByCategory: this.evDropped, list: events },
      cpu: { pc: hex32(cpu.pc), lr: hex32(cpu.lr), ctr: hex32(cpu.ctr), msr: hex32(cpu.msr), srr0: hex32(cpu.srr0), srr1: hex32(cpu.srr1),
        halted: !!cpu.halted, haltReason: cpu.haltReason || null, totalInsns: cpu.totalInsns,
        gpr: Array.from(cpu.gpr || [], v => hex32(v)), pcSamples: this.pcSamples, pcSampleEvery: this.cfg.pcEvery * 1024 + " instr. aprox.",
        hotspots: hot, interruptsByVector: this.irqVec, externalInterruptsByCause: this.irqCause,
        jit: { blocks: this.jit.blocks, ms: +this.jit.ms.toFixed(1), avgInsns: this.jit.blocks ? +(this.jit.insns / this.jit.blocks).toFixed(1) : 0, compiled: this.jit.disasm },
        hleLog: (cpu.hleLog || []).slice(-40), mmioTrace: (bus.mmioTrace || []).slice(-40),
        disasmAtPc: (() => { const out = []; if (bus.mem8) for (let i = -4; i < 8; i++) { try { out.push(cpu.disassembleOne((cpu.pc + i * 4) >>> 0)); } catch (e) { break; } } return out; })() },
      textures: { decodes: this.tex.total, ms: +this.tex.ms.toFixed(1), unique: this.tex.unique.size, byFormat: byFmt, slowest: texTop },
      shaders: this.shaders,
      dvd: { reads: this.dvd.reads, fromCache: this.dvd.hits, fromFile: this.dvd.misses, MB: +(this.dvd.bytes / 1048576).toFixed(1),
        waitMs: +this.dvd.waitMs.toFixed(0), maxWaitMs: +this.dvd.maxWaitMs.toFixed(0), files: dvdFiles },
      audio: Object.assign({}, this.audio, { lastFlush: undefined, mode: emu.audio ? emu.audio.mode : null, enabled: emu.audio ? emu.audio.enabled : false,
        maxFlushGapMs: +this.audio.maxFlushGapMs.toFixed(0), analysed: !!this.tap }),
      browser: { longTasks: { n: this.longTasks.n, ms: Math.round(this.longTasks.ms), max: Math.round(this.longTasks.max) }, console: this.console }
    };
    report.summary = this._summary(report, rows);
    return report;
  }

  /* Resumen legible y hallazgos automáticos: lo primero que hay que mirar. */
  _summary(r, rows) {
    const S = {}, notes = [];
    const run = rows.filter(x => x[1] > 0);
    const dts = run.map(x => x[1]).sort((a, b) => a - b), q = p => dts.length ? dts[Math.min(dts.length - 1, Math.floor(p * dts.length))] : 0;
    S.frames = run.length;
    if (run.length) {
      const sum = k => run.reduce((a, x) => a + x[k], 0);
      S.frameMs = { median: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), p99: +q(0.99).toFixed(1), max: +dts[dts.length - 1].toFixed(1) };
      S.avgCpuMs = +(sum(2) / run.length).toFixed(2); S.avgRenderMs = +(sum(3) / run.length).toFixed(2);
      S.stutters50ms = run.filter(x => x[1] > 50).length; S.stutters100ms = run.filter(x => x[1] > 100).length;
      S.texMsTotal = +sum(9).toFixed(1); S.jitMsTotal = +sum(12).toFixed(1); S.discWaitFrames = run.filter(x => x[17]).length;
      const secs = (run[run.length - 1][0] - run[0][0]) / 1000 || 1;
      S.vps = +(sum(5) / secs).toFixed(1); S.mips = +(sum(4) / secs / 1e6).toFixed(1);
    }
    const ps = r.perSecond.filter(s => s.speedPct > 0);
    if (ps.length) {
      const sp = ps.map(s => s.speedPct).sort((a, b) => a - b);
      S.speedPct = { avg: +(sp.reduce((a, b) => a + b, 0) / sp.length).toFixed(1), p10: +sp[Math.floor(sp.length * 0.1)].toFixed(1), min: +sp[0].toFixed(1) };
      if (S.speedPct.avg < 95) notes.push("La emulación va al " + S.speedPct.avg + " % de media (mínimo " + S.speedPct.min + " %). Por debajo del 100 % el sonido se estira y puede entrecortarse.");
    }
    S.audio = { dropouts: r.audio.dropouts, clicks: r.audio.clicks, maxFlushGapMs: r.audio.maxFlushGapMs, mode: r.audio.mode };
    const aq = r.perSecond.filter(s => s.audioQueue);
    if (aq.length) {
      const sum = k => aq.reduce((a, s) => a + (s.audioQueue[k] || 0), 0);
      S.audio.queueStarved = sum("starved"); S.audio.queueGaps = sum("gaps");
      S.audio.stretchPctAvg = +(sum("stretchPct") / aq.length).toFixed(1);
      S.audio.queueMinMs = Math.min(...aq.map(s => s.audioQueue.fillMinMs));
      if (S.audio.queueGaps) notes.push("La cola de sonido se vació " + S.audio.queueGaps + " veces (" + S.audio.queueStarved + " ventanas sin datos).");
      if (S.audio.stretchPctAvg > 20) notes.push("El " + S.audio.stretchPctAvg + " % del sonido se estiró porque la emulación no llegaba al 100 %.");
    }
    if (r.audio.dropouts) notes.push(r.audio.dropouts + " cortes de audio (silencio total entre sonido). Mira los eventos \"audio\" y \"tirón\" cercanos.");
    if (r.audio.clicks) notes.push(r.audio.clicks + " chasquidos en la salida de audio.");
    if (r.audio.maxFlushGapMs > 120) notes.push("Hubo un hueco de " + r.audio.maxFlushGapMs + " ms sin mandar sonido al AudioWorklet (frames del navegador muy largos).");
    if (S.stutters100ms) notes.push(S.stutters100ms + " frames de más de 100 ms (tirones). Los eventos \"tirón\" dicen la causa probable.");
    if (r.textures.ms > 1000) notes.push("Decodificar texturas costó " + (r.textures.ms / 1000).toFixed(1) + " s en total.");
    if (r.shaders.created > 50) notes.push(r.shaders.created + " shaders nuevos durante la grabación (cada uno puede tardar en compilar).");
    if (r.dvd.fromFile && r.dvd.maxWaitMs > 50) notes.push("Lecturas del DVD que no estaban en caché: " + r.dvd.fromFile + " (la más lenta, " + r.dvd.maxWaitMs + " ms).");
    if (r.cpu.halted) notes.push("La CPU se detuvo: " + r.cpu.haltReason);
    const errs = r.events.countsByCategory.error || 0;
    if (errs) notes.push(errs + " errores registrados (categoría \"error\").");
    if (r.browser.longTasks.n) notes.push(r.browser.longTasks.n + " tareas largas del navegador (" + r.browser.longTasks.ms + " ms en total).");
    if (r.cpu.hotspots.length && r.cpu.hotspots[0].pct > 30) notes.push("La CPU pasa el " + r.cpu.hotspots[0].pct + " % del tiempo en " + r.cpu.hotspots[0].pc + " (¿bucle de espera no detectado?).");
    S.findings = notes;
    return S;
  }

  /* Reporte → archivo. JSON legible; si pasa de 20 MB se comprime con gzip (si el navegador sabe). */
  static async toBlob(report) {
    const text = JSON.stringify(report);
    const base = "WasmCube-reporte-" + ((report.game && report.game.id) || "sin-juego") + "-" + report.startedAt.replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
    if (text.length > 20 * 1048576 && typeof CompressionStream !== "undefined") {
      const s = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
      return { blob: await new Response(s).blob(), name: base + ".json.gz" };
    }
    return { blob: new Blob([text], { type: "application/json" }), name: base + ".json" };
  }

  static _host(g) {
    const h = { cores: typeof HOST_CORES !== "undefined" ? HOST_CORES : null, ramGB: typeof HOST_RAM_GB !== "undefined" ? HOST_RAM_GB : null,
      gpu: g.gpuName, discreteGpu: typeof HOST_DISCRETE_GPU !== "undefined" ? HOST_DISCRETE_GPU : null,
      farbled: typeof HOST_FARBLED !== "undefined" ? HOST_FARBLED : null, mobile: typeof HOST_MOBILE !== "undefined" ? HOST_MOBILE : null };
    if (typeof navigator !== "undefined") {
      h.userAgent = navigator.userAgent; h.language = navigator.language;
      if (navigator.userAgentData) h.brands = (navigator.userAgentData.brands || []).map(b => b.brand + " " + b.version).join(", ");
    }
    if (typeof screen !== "undefined") h.screen = screen.width + "x" + screen.height;
    if (typeof devicePixelRatio !== "undefined") h.dpr = devicePixelRatio;
    if (typeof crossOriginIsolated !== "undefined") h.crossOriginIsolated = crossOriginIsolated;
    return h;
  }
  static _round(o) {
    const out = {};
    if (!o) return out;
    for (const k in o) { const v = o[k]; if (typeof v === "number") out[k] = Number.isInteger(v) ? v : +v.toFixed(2); else if (typeof v !== "object") out[k] = v; }
    return out;
  }
  static _safeJson(x) { try { return JSON.stringify(x).slice(0, 500); } catch (e) { return String(x); } }
}

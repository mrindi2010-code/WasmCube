/* WasmCube — controlador del emulador (sin DOM). El launcher solo llama a estos métodos
 * y escucha eventos: "state", "stats", "status", "error". */
"use strict";

/* Presets de rendimiento.
 *  cpuShare: fracción del intervalo entre frames del monitor dedicada a la CPU emulada.
 *  triBudget: triángulos por frame del juego en el rasterizador por software.
 *  skip: frames del juego que no se rasterizan entre dos que sí (frameskip real). */
const PERF_PRESETS = {
  low:      { label: "Chromebook / equipo modesto", cpuShare: 0.80, triBudget: 50000, skip: 1, discCache: 24 },
  balanced: { label: "Equilibrado",                 cpuShare: 0.80, triBudget: 200000, skip: 0, discCache: 48 },
  high:     { label: "PC potente",                  cpuShare: 0.86, triBudget: Infinity, skip: 0, discCache: 96 }
};
function detectPerfPreset() {
  // Brave (y otros con anti-huellas) falsean núcleos y RAM al azar: una GPU dedicada es mejor pista
  if (typeof HOST_DISCRETE_GPU !== "undefined" && HOST_DISCRETE_GPU) return "high";
  if (typeof HOST_MOBILE !== "undefined" && HOST_MOBILE) return "low";
  if (typeof HOST_FARBLED !== "undefined" && HOST_FARBLED) return "high";   // datos falsos: equipo de escritorio
  if (HOST_CORES <= 4 && HOST_RAM_GB <= 4) return "low";
  if (HOST_CORES >= 8 && HOST_RAM_GB >= 8) return "high";
  return "balanced";
}

class CubeEmulator {
  constructor(canvas) {
    this.bus = new GcBusBridge();
    // Sonido: DMA de audio a su ritmo real + mezcla de voces del DSP + AudioWorklet. Se configura en applySettings
    // (sonido sí/no, volumen, latencia); ?audio=0 en la URL lo quita siempre.
    this.audio = typeof AudioOut === "function" ? new AudioOut() : null;
    this.bus.audioOut = this.audio;
    this.cpu = new GekkoCPU(this.bus);
    this.gfx = new FlipperWebGL2(canvas, this.bus);
    this.input = new InputManager(this.bus);
    this.mcStore = new MemoryCardStore();
    this.listeners = {};
    this.disc = null;        // { reader, boot, bi2, dol, fst, fstBytes, bootBytes, compat, banner }
    this.running = false; this.rafId = 0;
    this.settings = loadSettings();
    this.applySettings(this.settings);
    this.stats = { fps: 0, gameFps: 0, mips: 0, speedPct: 0 };
    this._t = { lastFrame: 0, lastStat: 0, lastInsns: 0, frames: 0, copies: 0, emaFrame: 16.7, emaRender: 1 };
    this._opTail = Promise.resolve(); this._booting = 0; this._glResume = false; this._memState = null; this._shots = [];
    this.gfx.onContext = ev => this._onGlContext(ev);
    this.bus.onDiscError = e => this.emit("status", { level: "err", text: e.message });
    this._loop = this._loop.bind(this); this._discResume = this._discResume.bind(this);
  }

  on(ev, fn) { (this.listeners[ev] || (this.listeners[ev] = [])).push(fn); }
  emit(ev, data) { for (const fn of this.listeners[ev] || []) { try { fn(data); } catch (e) { console.error(e); } } }

  get presetName() { return this.settings.perfPreset === "auto" ? detectPerfPreset() : this.settings.perfPreset; }
  get preset() { return PERF_PRESETS[this.presetName] || PERF_PRESETS.balanced; }

  applySettings(patch) {
    this.settings = saveSettings(patch);
    const p = this.preset;
    this.gfx.triBudget = this.settings.triCap > 0 ? this.settings.triCap : p.triBudget;
    // ?gx=soft|gpu|compare en la URL tiene prioridad (depuración)
    const urlGx = typeof location !== "undefined" ? new URLSearchParams(location.search).get("gx") : null;
    const wantGx = urlGx || this.settings.renderer || "gpu";
    if (wantGx !== this.gfx.renderMode) this.gfx.setRenderer(wantGx);
    // Resolución interna: "auto" = 2× con gráfica dedicada (bordes mucho más suaves, le sobra potencia) y nativa con
    // la integrada (una Intel UHD a 2× no llega: la intro de RE4 baja al 50 %); ?res=N en la URL
    const urlRes = typeof location !== "undefined" ? new URLSearchParams(location.search).get("res") : null;
    const rs = urlRes || this.settings.resScale;
    const discrete = typeof HOST_DISCRETE_GPU !== "undefined" && HOST_DISCRETE_GPU;
    const wantRes = rs === "auto" || !rs ? (discrete ? 2 : 1) : (parseInt(rs, 10) || 1);
    this.resScale = this.gfx.setResScale(wantRes);
    this.gfx.pixelated = this.settings.scale === "pixel";
    // ?vtx=cpu: transformación de vértices en la CPU (depuración)
    if (typeof location !== "undefined") this.gfx.gpuVertices = new URLSearchParams(location.search).get("vtx") !== "cpu";
    // ?speed=max quita el limitador de velocidad (pruebas de rendimiento)
    this.speedLimit = typeof location === "undefined" || new URLSearchParams(location.search).get("speed") !== "max";
    // ?jit=wasm: todo bloque al JIT a WebAssembly (experimental, js/core/wasmjit.js); ?jit=mix: solo los bloques con
    // bucles, que es donde Wasm gana (+25-45 % en Chromium), y el resto en JS; ?jit=js o sin parámetro: solo el JIT a JS
    if (typeof location !== "undefined") {
      const jm = new URLSearchParams(location.search).get("jit");
      if (this.cpu.enableWasmJit(jm === "wasm" || jm === "mix")) this.cpu.wasmJit.onlyLoops = jm === "mix";
    }
    this.bus.viIrqEnabled = this.settings.viIrq !== false;
    this.frameSkip = this.settings.frameSkip === "auto" ? p.skip : (parseInt(this.settings.frameSkip, 10) || 0);
    // Controles
    if (this.input) this.input.setControls(this.settings.controls);
    // Sonido: sin él, el DMA de audio vuelve al ritmo antiguo (un AIDINT por campo) y no se mezcla nada audible
    const urlAudio = typeof location === "undefined" || new URLSearchParams(location.search).get("audio") !== "0";
    const wantAudio = urlAudio && this.settings.sound !== false;
    this.bus.aiRealTime = wantAudio;
    if (this.audio) {
      const was = this.audio.enabled;
      this.audio.enabled = wantAudio;
      const vol = Math.max(0, Math.min(100, +this.settings.volume || 0)) / 100;
      this.audio.setVolume(this.settings.muted ? 0 : vol * vol);             // curva cuadrática: más natural al oído
      this.audio.setLatency(AUDIO_LATENCY[this.settings.audioLatency] || AUDIO_LATENCY.normal);
      if (!wantAudio && was) this.audio.suspend();
      else if (wantAudio && !was && this.running) this.audio.start();
    }
    return this.settings;
  }

  /* Cargar un juego, reiniciar y los estados guardados van de uno en uno: todos esperan al disco o a IndexedDB a mitad de
   * camino, y dos a la vez (dos archivos soltados seguidos, F4 durante un reinicio) mezclaban la memoria de los dos. */
  async _exclusive(fn) {
    const prev = this._opTail;
    let done; this._opTail = new Promise(r => { done = r; });
    try { await prev; return await fn(); } finally { done(); }
  }
  /* Igual, con la RAM a medio preparar: mientras dura no se puede jugar. */
  async _bootExclusive(fn) {
    this.pause(); this._booting++;
    try { return await this._exclusive(fn); } finally { this._booting--; }
  }

  /* La GPU se perdió o volvió (ver watchContext en gpu.js). El juego espera parado y sigue solo donde estaba. */
  _onGlContext(ev) {
    if (ev === "lost") {
      const was = this.running || this._glResume;
      this.pause(); this._glResume = was;
      this.emit("status", { level: "warn", text: "El navegador ha perdido la tarjeta gráfica. El juego espera a recuperarla; si no vuelve en unos segundos, guarda un estado (F2) y recarga la página." });
      return;
    }
    if (ev === "failed") { this._glResume = false; this.emit("status", { level: "err", text: "No se pudieron recuperar los gráficos. Guarda un estado (F2) y recarga la página." }); return; }
    this.resScale = this.gfx.hw ? this.gfx.hw.S : 1;
    this.emit("status", { level: "info", text: "Gráficos recuperados", clear: true });
    if (this._glResume) { this._glResume = false; this.play(); } else this.gfx.renderFrame(false);
  }

  /* ---------------- Carga de disco ---------------- */
  loadIso(file, bannerCanvas) { return this._bootExclusive(() => this._loadIso(file, bannerCanvas)); }
  async _loadIso(file, bannerCanvas) {
    await this.settleCard();                                 // la partida del juego anterior, antes de cambiar de tarjeta
    const reader = new DiscStreamReader(file, this.preset.discCache);
    if (file.size < APPLOADER_OFFSET + 0x20) throw new Error("El archivo es demasiado pequeño para ser una ISO de GameCube.");
    const bootBytes = await reader.readBytes(0, BOOT_HEADER_SIZE);
    const head4 = String.fromCharCode(bootBytes[0], bootBytes[1], bootBytes[2], bootBytes[3]);
    if (["RVZ\x01", "CISO", "WIA\x01", "WBFS"].includes(head4) || (bootBytes[0] === 0x01 && bootBytes[1] === 0xC0 && bootBytes[2] === 0x0B && bootBytes[3] === 0xB1)) {
      throw new Error("Formato comprimido (" + head4.replace(/[^\x20-\x7E]/g, "") + "). Convierte a .ISO/.GCM sin comprimir (Dolphin → clic derecho → Convertir).");
    }
    const boot = parseBootHeader(new DataView(bootBytes.buffer));
    if (boot.magicWord !== GC_MAGIC_WORD) {
      throw new Error(boot.magicWord === WII_MAGIC_WORD ? "Es un disco de Wii, no de GameCube." : "No es una imagen de GameCube (firma " + hex32(boot.magicWord) + ").");
    }
    const bi2View = await reader.readView(BI2_OFFSET, 0x20);
    const bi2 = { simMemSize: bi2View.getUint32(4, false) >>> 0 };
    // ISO cortada (descarga a medias): se dice claro en vez de fallar con un error interno o arrancar con datos a cero
    if (boot.dolOffset + DOL_HEADER_SIZE > file.size || boot.fstOffset + boot.fstSize > file.size || boot.fstSize > MEM1_SIZE / 2)
      throw new Error("La ISO está incompleta o dañada (faltan el ejecutable o la lista de archivos).");
    const dol = parseDolHeader(await reader.readView(boot.dolOffset, DOL_HEADER_SIZE), boot.dolOffset);
    const fstBytes = await reader.readBytes(boot.fstOffset, boot.fstSize);
    const fst = parseFst(new DataView(fstBytes.buffer), boot.regionInfo.encoding);

    let banner = null;
    const bnr = fst.entries.find(e => !e.isDir && e.fullPath.toLowerCase() === "/opening.bnr");
    if (bnr && bnr.size >= 0x1960 && bannerCanvas) {
      banner = decodeOpeningBanner(await reader.readView(bnr.offset, Math.min(bnr.size, 0x2000)), bannerCanvas, boot.regionInfo.encoding);
    }
    const compat = evaluateCompatibility(boot, dol, file.size, !!this.gfx.gl);
    this.disc = { file, reader, boot, bi2, dol, fst, fstBytes, bootBytes, compat, banner };

    await this.loadCardForGame(boot.gameId);
    if (compat.compatible) {
      try { await this.bootFromDisc(); }
      catch (e) { this.disc = null; this.emit("state", this.stateName()); throw e; }      // a medio cargar: no se puede jugar
    }
    // Que el navegador no borre las partidas y los estados cuando le falte espacio
    if (typeof navigator !== "undefined" && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    this.emit("state", this.stateName());
    return this.disc;
  }

  /* Prepara RAM como lo deja el IPL: low memory del OS, FST/BI2 al final de MEM1, DOL cargado. */
  async bootFromDisc() {
    const d = this.disc, bus = this.bus;
    this.cpu.halted = true; this.cpu.haltReason = "Arranque a medias";      // cpu.reset lo quita al terminar
    await bus.init(d.reader);
    bus.setVideoStandard(d.boot.regionInfo.tvMode);
    // Juegos PAL: la consola anuncia el modo 60 Hz (EuRGB60); los que lo admiten lo ofrecen al arrancar
    if (d.boot.regionInfo.tvMode === 1) bus.ipl.setEuRgb60(this.settings.pal60 !== false);
    bus.viIrqEnabled = this.settings.viIrq !== false;
    const bi2Full = await d.reader.readBytes(BI2_OFFSET, BI2_FULL_SIZE);
    bus.initOsLowMem(d.bootBytes, bi2Full, d.fstBytes, d.boot, d.bi2);
    const { dol } = d;
    if (dol.bssSize > 0 && dol.bssAddr >= MEM1_BASE && dol.bssAddr + dol.bssSize <= MEM1_END) {
      bus.mem8.fill(0, dol.bssAddr - MEM1_BASE, dol.bssAddr - MEM1_BASE + dol.bssSize);
    }
    for (const sec of dol.sections) {
      bus.mem8.set(await d.reader.readBytes(sec.discOffset, sec.size), sec.ramAddr - MEM1_BASE);
      sec.loaded = true;
    }
    this.cpu.reset(dol.entryPoint);
    this.cpu.recoverBadJumps = true;
    this.gfx.resetState();
    this._t.lastInsns = 0;
  }

  /* ---------------- Estados guardados (savestates) ---------------- */
  stateKey() { return "SS_" + (this.disc ? this.disc.boot.gameId : "none"); }
  saveState() { return this._exclusive(() => this._saveState()); }
  async _saveState() {
    if (!this.disc || !this.bus.wasm) throw new Error("No hay ningún juego en marcha.");
    const key = this.stateKey(), bytes = await createSavestate(this);
    if (!await idbPut("states", key, bytes)) {
      this._memState = { key, bytes };
      throw new Error("El navegador no ha podido guardarlo (¿sin espacio?). Queda en memoria hasta cerrar la pestaña: expórtalo ahora.");
    }
    this._memState = null;
    return bytes;
  }
  async lastState() {
    if (this._memState && this._memState.key === this.stateKey()) return this._memState.bytes;
    const b = await idbGet("states", this.stateKey()); return b instanceof Uint8Array ? b : null;
  }
  loadState(bytes) { return this._exclusive(() => this._loadState(bytes)); }
  async _loadState(bytes) {
    if (!this.disc || !this.bus.wasm) throw new Error("Carga primero el juego.");
    const imported = !!bytes;
    bytes = bytes || await this.lastState();
    if (!bytes) throw new Error("Todavía no hay ningún estado guardado para este juego.");
    const head = await loadSavestate(this, bytes);
    this._t.lastInsns = this.cpu.totalInsns; this._t.credit = 0;
    await this.restoreStateCard(head);
    if (imported) await idbPut("states", this.stateKey(), bytes);
    if (!this.running) this.emit("state", this.stateName());                 // p. ej. estaba "detenido" y ya se puede seguir
    return head;
  }

  /* La tarjeta vuelve a como estaba al guardar el estado. Si la actual tenía partidas posteriores al estado,
   * se devuelve una copia (head.newerCard) para que la interfaz la descargue y no se pierdan. */
  async restoreStateCard(head) {
    const st = this.mcStore, b = head.cardBytes;
    head.cardBytes = null;
    if (!st || !st.data || !b || b.length !== st.data.length) return;
    let same = true;
    for (let i = 0; i < b.length; i++) if (b[i] !== st.data[i]) { same = false; break; }
    if (same) return;
    if (!mcIsBlank(st.data) && st.time > head.time)
      head.newerCard = { blob: new Blob([st.data.slice()], { type: "application/octet-stream" }),
        name: this.disc.boot.gameId + "_MemoryCardA_" + new Date(st.time).toISOString().replace(/[:.]/g, "-") + ".raw" };
    st.data.set(b);
    this.attachCard();
    clearTimeout(this._cardTimer);
    st.time = Date.now();
    await this.flushCard();
  }

  stateName() { return !this.disc ? "empty" : (this.running ? "playing" : (this.cpu.halted ? "halted" : "ready")); }

  /* ---------------- Control ---------------- */
  play() {
    if (this.running || !this.disc || !this.disc.compat.compatible) return;
    if (this._booting) return;
    if (this.gfx.glLost) { this._glResume = true; return; }                  // sigue solo cuando vuelva la GPU
    if (this.cpu.halted) {
      this.reset(true).catch(e => this.emit("status", { level: "err", text: "No se pudo reiniciar: " + e.message }));
      return;
    }
    if (this.audio) this.audio.start();
    this.running = true;
    const now = performance.now();
    Object.assign(this._t, { lastFrame: now, lastStat: now, lastInsns: this.cpu.totalInsns, frames: 0, copies: this.gfx.efbCopies, credit: 0,
      fields: this.bus.fieldCount, presented: this.gfx.presented });
    this.emit("state", "playing");
    this.rafId = requestAnimationFrame(this._loop);
  }
  pause() {
    this._glResume = false;
    if (!this.running) return;
    this.running = false;
    if (this.audio) this.audio.suspend();
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    if (this._shots.length) { this.gfx.renderFrame(false); this._takeShots(); }
    this.emit("state", this.stateName());
  }
  /* Para por un fallo (CPU detenida o excepción). */
  _stop() {
    this.running = false; this.rafId = 0; this.bus.onDiDone = null;
    if (this.audio) this.audio.suspend();
    this._takeShots();
  }
  _crash(err) {
    console.error(err);
    const gl = this.gfx.gl;
    this._stop();
    // La GPU puede perderse a mitad de un frame y hacer fallar una llamada antes de que llegue el aviso: no es un error
    // del emulador, se sigue al recuperarla.
    if (gl && gl.isContextLost && gl.isContextLost()) this._glResume = true;
    else this.emit("status", { level: "err", text: "Error interno en " + hex32(this.cpu.pc) + ": " + err.message });
    this.emit("state", this.stateName());
  }
  _takeShots() { const s = this._shots; this._shots = []; for (const grab of s) grab(); }
  async reset(autoPlay = true) {
    if (!this.disc) return;
    await this._bootExclusive(() => this.disc && this.bootFromDisc());
    if (!this.disc) return;
    this.gfx.renderFrame(false);
    this.emit("state", "ready");
    this.emit("status", { level: "info", text: "Reiniciado en " + hex32(this.disc.dol.entryPoint) });
    if (autoPlay) this.play();
  }

  /** Captura PNG de la imagen que se ve (→ Blob). El canvas de WebGL no conserva su contenido entre frames
   *  (preserveDrawingBuffer: false, que es más rápido), así que se copia justo después de dibujar, en la misma tarea:
   *  toBlob toma la copia en el momento de la llamada. */
  screenshot() {
    return new Promise((res, rej) => {
      const grab = () => {
        try { this.gfx.canvas.toBlob(b => (b ? res(b) : rej(new Error("No se pudo capturar la imagen"))), "image/png"); }
        catch (e) { rej(e); }
      };
      this.gfx.forcePresent = true;                      // el lienzo solo se puede copiar justo después de pintarlo
      if (this.running) this._shots.push(grab);
      else { this.gfx.renderFrame(false); grab(); }
    });
  }

  /* ---------------- Bucle principal ---------------- */
  _loop(now) {
    if (!this.running) return;
    const t = this._t, cpu = this.cpu, gfx = this.gfx;
    try {
      const dt = now - t.lastFrame; t.lastFrame = now;
      t.emaFrame = t.emaFrame * 0.9 + Math.min(Math.max(dt, 4), 50) * 0.1;
      this.input.poll();

      // Presupuesto de CPU = parte del intervalo de refresco menos lo que cuesta presentar. En monitores de 120-144 Hz
      // se trocea como si fuera de 60 Hz: con rodajas de ~5 ms el coste fijo de cada frame (presentar, componer)
      // se comía buena parte del tiempo. Si la emulación va por delante, el limitador corta antes y no se pierde nada.
      const budget = Math.max(2, Math.max(t.emaFrame, 1000 / 60) * this.preset.cpuShare - t.emaRender);
      gfx.skipEvery = this.frameSkip;
      this.bus.onDiDone = null; t.cpuDeadline = performance.now() + budget;
      if (this.speedLimit) {
        // Limitador a velocidad real: como mucho las instrucciones que la consola ejecuta en el tiempo transcurrido.
        // Sin él, las escenas ligeras iban por encima del 100 % y la velocidad del juego subía y bajaba.
        // El crédito acumulado se limita a ~1,5 frames: tras un tramo lento la emulación no "recupera" el tiempo
        // perdido corriendo por encima del 100 % (antes llegaba a 106-110 % en escenas ligeras).
        // Excepción: si la cola de sonido se ha vaciado por un atasco (shader, lectura de la ISO, recolector), se deja
        // correr un poco por delante hasta rellenarla. Sin esto, cada atasco perdía para siempre ese trozo de audio, la
        // cola quedaba casi vacía y el siguiente atasco la agotaba: repeticiones, silencios y fundidos cada pocos segundos.
        let lim = CPU_CLOCK_HZ * 0.025, extra = 0;
        const as = this.audio && this.audio.ready && this.audio.stats;
        if (as && as.playing && now - this.audio.statsAt < 300 && as.fillMs < as.targetMs * 0.75) {
          extra = CPU_CLOCK_HZ * Math.min(0.005, (as.targetMs * 0.75 - as.fillMs) / 1000 * 0.25);
          lim = CPU_CLOCK_HZ * 0.04;
        }
        t.credit = Math.max(-lim, Math.min(lim, (t.credit || 0) + CPU_CLOCK_HZ * Math.min(dt, 50) / 1000 + extra));
        if (t.credit > 0) { const i0 = cpu.totalInsns; cpu.runTimeBudget(budget, t.credit); t.credit -= cpu.totalInsns - i0; }
      } else cpu.runTimeBudget(budget);
      // Paró a esperar una lectura de la ISO: en cuanto llegue sigue en este mismo frame (no al siguiente)
      if (cpu.discWait) this.bus.onDiDone = this._discResume;

      if (this.audio) this.audio.flush();
      const r0 = performance.now();
      const hasVideo = gfx.renderFrame(true);
      t.emaRender = t.emaRender * 0.9 + (performance.now() - r0) * 0.1;
      if (this._shots.length) this._takeShots();
      t.frames++;

      if (now - t.lastStat >= 1000) {
        const sec = (now - t.lastStat) / 1000;
        const insns = cpu.totalInsns - t.lastInsns;
        const fields = this.bus.fieldCount - (t.fields || 0), hz = CPU_CLOCK_HZ / this.bus.insnsPerField;
        this.stats = {
          fps: Math.round(t.frames / sec),                                   // refrescos del monitor
          vps: Math.round(fields / sec), hz: Math.round(hz),                 // campos de vídeo: 60 (o 50 PAL) = 100 %
          gameFps: Math.round((gfx.presented - (t.presented || 0)) / sec),   // imágenes distintas que se ven por segundo
          mips: insns / sec / 1e6,
          speedPct: insns / sec / CPU_CLOCK_HZ * 100,
          hasVideo, mode: gfx.modeLabel, tris: gfx.trisThisFrame, dropped: gfx.trisDropped,
          irqs: cpu.irqCount, fields: this.bus.fieldCount,
          cacheRate: (cpu.cacheHits + cpu.cacheMisses) ? cpu.cacheHits / (cpu.cacheHits + cpu.cacheMisses) : 0,
          boot: this.bootStage(),
          audio: this.audioStats(t)
        };
        t.copies = gfx.efbCopies; t.fields = this.bus.fieldCount; t.presented = gfx.presented;
        t.lastStat = now; t.lastInsns = cpu.totalInsns; t.frames = 0;
        this.emit("stats", this.stats);
      }

      if (cpu.halted) {
        this._stop();
        this.emit("status", { level: "warn", text: "Ejecución detenida: " + cpu.haltReason });
        this.emit("state", "halted");
        return;
      }
      this.rafId = requestAnimationFrame(this._loop);
    } catch (err) { this._crash(err); }
  }

  /* La CPU paró a esperar una lectura del archivo de la ISO (cada una tarda 20-30 ms en el navegador) y los datos
   * ya llegaron: sigue con lo que quede del presupuesto de este frame. */
  _discResume() {
    const t = this._t, cpu = this.cpu;
    if (!this.running) return;
    const left = t.cpuDeadline - performance.now();
    if (left < 1) return;
    try {
      if (this.speedLimit) {
        if (!(t.credit > 0)) return;
        const i0 = cpu.totalInsns; cpu.runTimeBudget(left, t.credit); t.credit -= cpu.totalInsns - i0;
      } else cpu.runTimeBudget(left);
      if (cpu.discWait) this.bus.onDiDone = this._discResume;
    } catch (err) { if (this.rafId) cancelAnimationFrame(this.rafId); this._crash(err); }
  }

  /* Estado de la salida de sonido en el último segundo: cola (ms), cuántas ventanas se estiraron (emulación lenta) y
   * cuántas veces se quedó sin datos (repeticiones y cortes). Para el panel y para los reportes. */
  audioStats(t) {
    const a = this.audio;
    if (!a || !a.ready) return null;
    const s = a.stats, p = t.audioPrev || s; t.audioPrev = s;
    const grains = Math.max(1, s.grains - p.grains);
    return { fillMs: Math.round(s.fillMs), fillMinMs: Math.round(s.fillMinMs), targetMs: Math.round(s.targetMs),
      stretchPct: Math.round(100 * (s.stretched - p.stretched) / grains), starved: s.starved - p.starved, gaps: s.gaps - p.gaps,
      totalGaps: s.gaps, totalStarved: s.starved, mode: a.mode };
  }

  bootStage() {
    const a = this.bus.bootActivity;
    if (this.gfx.efbCopies > 0) return { pct: 100, text: "Renderizando" };
    if (a.viSet) return { pct: 92, text: "Vídeo configurado, esperando el primer frame…" };
    if (a.dvdUsed) return { pct: 75, text: "Leyendo DVD (" + this.bus.dvdReads + " lecturas)" };
    if (a.dspReady || a.aramReady) return { pct: 55, text: "DSP y ARAM inicializados" };
    if (a.vectorsSet) return { pct: 35, text: "OS inicializado, vectores de interrupción listos" };
    return { pct: 15, text: "Ejecutando __start" };
  }

  /* ---------------- Memory Card ---------------- */
  /* Elige la copia más reciente (navegador o carpeta), formatea si está en blanco y la conecta a la ranura A. */
  async loadCardForGame(gameId) {
    const st = this.mcStore;
    await st.loadForGame(gameId);
    this._cardPendingFolder = false; this._cardFolderChecked = !SaveFolder.handle;
    if (SaveFolder.handle) {
      const f = await this.readFolderCard(gameId, true);
      // Antes la copia de la carpeta pisaba siempre a la del navegador, aunque fuera vieja (o la tarjeta en
      // blanco que se escribió al elegir la carpeta) → el juego veía la tarjeta "dañada" y pedía formatear.
      if (f && !mcIsBlank(f.data) && (mcIsBlank(st.data) || f.time > st.time)) await st.importBytes(f.data, f.time);
      else if (!mcIsBlank(st.data) && (!f || st.time > f.time)) this._cardPendingFolder = true;
    }
    // Recién formateada = hora 0: cualquier partida real (de la carpeta, al dar permiso) es más nueva y gana.
    if (st.ensureFormatted(0)) { st.time = 0; await st.save(); this._cardPendingFolder = !!SaveFolder.handle; }
    this.attachCard();
    if (this._cardPendingFolder) this.flushCardToFolder(false);
  }
  /* El juego lee y escribe directamente en mcStore.data. La SRAM recibe el flash ID que corresponde a la
   * tarjeta: si no coincide, el SDK la da por dañada aunque el formato sea correcto (p. ej. tarjetas de Dolphin). */
  attachCard() {
    const d = this.mcStore.data;
    this.bus.attachMemoryCard(d, () => this.scheduleCardSave());
    if (mcHeaderOk(d)) this.bus.ipl.setCardFlashId(0, mcFlashIdFor(d));
  }
  /* Guarda la tarjeta (IndexedDB y, si hay, la carpeta elegida) un momento después de la última escritura del juego. */
  scheduleCardSave() {
    this.mcStore.touch();
    clearTimeout(this._cardTimer);
    this._cardTimer = setTimeout(() => this.flushCard(), 1500);
  }
  flushCard() {
    clearTimeout(this._cardTimer); this._cardTimer = 0;
    return (this._cardFlush = this._flushCard());
  }
  /* Termina lo que quede por guardar de la tarjeta actual (escritura reciente del juego o guardado a medias). */
  async settleCard() {
    if (this._cardTimer) await this.flushCard(); else if (this._cardFlush) await this._cardFlush;
  }
  async _flushCard() {
    const saved = await this.mcStore.save();
    this._cardPendingFolder = !!SaveFolder.handle;
    const toFolder = await this.flushCardToFolder(false);
    if (!saved && !toFolder) {
      this.emit("status", { level: "err", text: "¡La partida NO se ha guardado! El navegador no deja escribir (¿sin espacio o en modo privado?). Usa \"Exportar\" en la Memory Card antes de cerrar." });
      return;
    }
    this.emit("status", { level: "info", text: "Partida guardada en la Memory Card" + (toFolder ? " (carpeta)" : "") });
  }
  /* Lee la tarjeta de la carpeta; null si no hay permiso todavía (entonces no se escribe nada en la carpeta
   * hasta poder leerla, para no pisar una partida que solo esté allí). */
  async readFolderCard(gameId, interactive) {
    const f = await SaveFolder.readCard(gameId, interactive);
    if (f && f.denied) return null;
    this._cardFolderChecked = true;
    return f;
  }
  /* Escribe en la carpeta. Sin un clic del usuario el navegador no deja pedir permiso: entonces queda pendiente
   * y la interfaz lo reintenta con el siguiente clic o tecla (interactive=true). */
  async flushCardToFolder(interactive) {
    if (!this._cardPendingFolder || !SaveFolder.handle || !this.disc) return false;
    if (!this._cardFolderChecked) {
      if (!interactive) { this.emit("cardPermission", true); return false; }
      const f = await this.readFolderCard(this.disc.boot.gameId, true);
      if (!this._cardFolderChecked) return false;
      if (f && !mcIsBlank(f.data) && f.time > this.mcStore.time) {
        this._cardPendingFolder = false;
        this.emit("status", { level: "warn", text: "La carpeta tiene una partida más reciente de este juego. Vuelve a cargar el juego para usarla." });
        return false;
      }
    }
    const disc = this.disc, ok = await SaveFolder.writeCard(disc.boot.gameId, this.mcStore.data, interactive);
    if (this.disc !== disc) return ok;                       // se cambió de juego mientras se escribía
    if (ok) this._cardPendingFolder = false;
    else if (!interactive) this.emit("cardPermission", true);
    return ok;
  }
  get cardPendingFolder() { return !!this._cardPendingFolder; }
  async exportCard() {
    const gid = this.disc ? this.disc.boot.gameId : "GC";
    if (SaveFolder.handle && await SaveFolder.writeCard(gid, this.mcStore.data, true)) return { savedTo: "/" + gid + "/card_A.raw" };
    return { blob: new Blob([this.mcStore.data], { type: "application/octet-stream" }), name: gid + "_MemoryCardA.raw" };
  }
  async importCard(buf) {
    // Cualquier otro archivo (.gci, una ISO…) sustituía a la tarjeta y se perdían las partidas
    if (!MC_VALID_SIZES.includes(buf.length) || !(mcHeaderOk(buf) || mcIsBlank(buf)))
      throw new Error("El archivo no es una Memory Card .raw válida; la tarjeta actual no se ha tocado.");
    if (!await this.mcStore.importBytes(buf)) this.emit("status", { level: "warn", text: "El navegador no ha podido guardar la tarjeta importada: solo durará hasta cerrar la pestaña." });
    this.attachCard();
    if (this.disc && SaveFolder.handle) await SaveFolder.writeCard(this.disc.boot.gameId, this.mcStore.data, true);
  }
  /* Al elegir carpeta: si ya tiene la tarjeta del juego y es más nueva se usa; si no, se copia la actual. */
  async adoptSaveFolder() {
    if (!this.disc) return;
    const gid = this.disc.boot.gameId, f = await this.readFolderCard(gid, true);
    if (f && !mcIsBlank(f.data) && f.time > this.mcStore.time) { await this.mcStore.importBytes(f.data, f.time); this.attachCard(); }
    else { this._cardPendingFolder = true; await this.flushCardToFolder(true); }
  }
}

/* Auto-test del núcleo al arrancar el launcher (memoria, MMIO, CPU, FPU, paired singles, WebGL2). */
async function runCoreSelfTest(gfx) {
  const bus = new GcBusBridge();
  await bus.init(null);
  bus.write32(0x80001000, 0xDEADBEEF);
  if (bus.read32(0x80001000) !== 0xDEADBEEF) throw new Error("MEM1 big-endian");
  bus.write16(0xCC004010, 0x1234);
  if (bus.read16(0xCC004010) !== 0x1234) throw new Error("MMIO");
  const cpu = new GekkoCPU(bus);
  cpu.reset(0x80002000);
  bus.write32(0x80002000, 0x3860002A); bus.write32(0x80002004, 0x5464043E);
  cpu.stepInstruction(); cpu.stepInstruction();
  if (cpu.gpr[4] !== 42) throw new Error("CPU enteros");
  cpu.fpr[1] = 123.75;
  cpu.execDecoded(cpu.decode(0x80002008, 0xFC40081E));
  cpu.execDecoded(cpu.decode(0x8000200C, 0xD8410000));
  if (bus.read32(cpu.gpr[1] + 4) !== 123) throw new Error("FPU fctiwz");
  cpu.fpr[2] = 1; cpu.ps1[2] = 2; cpu.fpr[3] = 10; cpu.ps1[3] = 20;
  cpu.execDecoded(cpu.decode(0x80002010, 0x1082182A));
  if (cpu.fpr[4] !== 11 || cpu.ps1[4] !== 22) throw new Error("Paired singles");
  if (gfx && !gfx.gl) throw new Error("WebGL2 no disponible");
  if (gfx && !gfx.shadersOk) throw new Error("Shaders WebGL2");
  return true;
}

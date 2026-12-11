/* WasmCube — launcher: conecta la interfaz con CubeEmulator. No contiene lógica de emulación. */
"use strict";

(function () {
  const $ = id => document.getElementById(id);
  const FST_PAGE = 100;

  const emu = new CubeEmulator($("glCanvas"));
  if (typeof window !== "undefined") window.cubeEmu = emu;            // acceso desde la consola para depurar
  emu.input.attach(window);
  window.cubewasm = window.wasmcube = emu; // acceso desde la consola para depurar
  if (typeof WASMCUBE_VERSION !== "undefined" && $("appVersion")) $("appVersion").textContent = "v" + WASMCUBE_VERSION;
  if (typeof WASMCUBE_VERSION !== "undefined" && $("noticeVersion")) $("noticeVersion").textContent = WASMCUBE_VERSION;

  const ui = { fstFiltered: [], fstPage: 1 };

  /* ---------------- utilidades de interfaz ---------------- */
  function banner(level, html) {
    const b = $("statusBanner");
    if (!level) { b.className = "banner hidden"; b.innerHTML = ""; return; }
    b.className = "banner " + level; b.innerHTML = html;
  }
  function chip(el, text, level) { el.textContent = text; el.className = "chip" + (level ? " " + level : ""); }
  function kv(el, pairs) { el.innerHTML = pairs.map(([k, v]) => `<div class="k">${escapeHtml(k)}</div><div class="v">${escapeHtml(v)}</div>`).join(""); }
  function download(blob, name) {
    const url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  function setOverlay(visible, title, sub, pct, spinning) {
    $("overlay").classList.toggle("hidden", !visible);
    if (title !== undefined) $("overlayTitle").textContent = title;
    if (sub !== undefined) $("overlaySub").textContent = sub || " ";
    if (pct !== undefined) $("progressBar").style.width = pct + "%";
    if (spinning !== undefined) $("spinner").classList.toggle("paused", !spinning);
  }

  /* ---------------- arranque ---------------- */
  $("hwLine").textContent = "GPU: " + emu.gfx.gpuName + (HOST_FARBLED ? " • núcleos/RAM ocultos por el navegador"
    : " • " + HOST_CORES + " hilos • ~" + HOST_RAM_GB + " GB RAM");
  const refreshHelp = () => { $("controlsHelp").textContent = "Controles: " + emu.input.helpText() + " • También funcionan mandos USB/Bluetooth (Xbox o compatibles)."; };
  refreshHelp();

  runCoreSelfTest(emu.gfx)
    .then(() => chip($("chipSelfTest"), "Auto-test OK", "ok"))
    .catch(e => { chip($("chipSelfTest"), "Auto-test: " + e.message, "err"); banner("err", "<strong>El navegador no supera el auto-test:</strong> " + escapeHtml(e.message) + ". Usa Chrome, Brave o Edge actualizados con aceleración por hardware activada."); });

  function refreshPresetUi() {
    const p = emu.preset;
    chip($("chipPreset"), "Perfil: " + p.label + (emu.settings.perfPreset === "auto" ? " (auto)" : ""));
    kv($("perfInfo"), [
      ["Perfil activo", p.label],
      ["CPU por frame", Math.round(p.cpuShare * 100) + "% del refresco"],
      ["Gráficos", emu.gfx.renderMode === "soft" ? "Software" + (emu.gfx.hwError ? " (GPU no disponible: " + emu.gfx.hwError + ")" : "") : emu.gfx.renderMode === "gpu" ? "GPU (WebGL2)" : "Comparación GPU/software"],
      ["Triángulos/frame", Number.isFinite(emu.gfx.triBudget) ? String(emu.gfx.triBudget) : "sin límite"],
      ["Frameskip", String(emu.frameSkip)], ["Resolución interna", (emu.resScale || 1) + "×"],
      ["Caché de disco", p.discCache * 256 / 1024 + " MB"]
    ]);
  }

  // Ajustes guardados → controles
  const s = emu.settings;
  $("selPreset").value = s.perfPreset; $("selFrameSkip").value = String(s.frameSkip);
  $("selTriCap").value = String(s.triCap || 0); $("selScale").value = s.scale;
  $("selRenderer").value = emu.gfx.renderMode === "soft" ? "soft" : "gpu";
  $("selRes").value = String(s.resScale || "auto");
  $("chkViIrq").checked = s.viIrq !== false; $("chkHud").checked = s.showHud !== false;
  applyScale(s.scale); refreshPresetUi();
  $("chkSound").checked = s.sound !== false; $("selLatency").value = s.audioLatency || "normal";
  refreshVolumeUi();

  if (SaveFolder.supported()) {
    SaveFolder.restore().then(h => { if (h) $("cardState").textContent = "Carpeta de guardado: " + h.name; });
  } else {
    $("btnSaveDir").disabled = true;
    $("btnSaveDir").title = "Este navegador no permite elegir carpetas (en Brave: brave://flags → File System Access API).";
  }

  /* ---------------- cargar juego ---------------- */
  async function loadFile(file) {
    if (!file) return;
    banner(null);
    setOverlay(true, "Leyendo " + file.name + "…", "", 5, true);
    try {
      const d = await emu.loadIso(file, $("bnrCanvas"));
      showGame(d);
      if (d.compat.compatible) setOverlay(true, "Listo — pulsa ▶ Jugar", "Entry point " + hex32(d.dol.entryPoint), 15, false);
      else setOverlay(true, "Esta imagen no se puede arrancar", d.compat.checks.filter(c => !c.ok).map(c => c.label).join(" • "), 0, false);
    } catch (err) {
      console.error(err);
      banner("err", "<strong>No se pudo cargar el juego:</strong> " + escapeHtml(err.message));
      setOverlay(true, "Carga un juego para empezar", "", 0, false);
    }
  }

  function showGame(d) {
    const { boot, dol, compat, banner: bnr, file } = d;
    $("dropzone").classList.add("hidden"); $("gameInfo").classList.remove("hidden");
    $("gameTitle").textContent = (bnr && bnr.title) || boot.internalTitle || boot.gameId;
    $("gameSub").textContent = [boot.gameId, boot.regionInfo.name, MAKER_CODES[boot.makerCode] || ("Fabricante " + boot.makerCode), formatBytes(file.size)].join(" • ");
    chip($("chipCompat"), compat.compatible ? "Arrancable" : "No arrancable", compat.compatible ? "ok" : "err");
    $("compatChecks").innerHTML = compat.checks.map(c => `<span class="${c.ok ? "ok" : "bad"}">${c.ok ? "✓" : "✗"} ${escapeHtml(c.label)}</span>`).join("");
    $("btnPlay").disabled = !compat.compatible; $("btnReset").disabled = !compat.compatible;
    $("memAddr").value = hex32(dol.entryPoint);
    $("cardState").textContent = "Memory Card de " + boot.gameId + (SaveFolder.handle ? " • carpeta: " + SaveFolder.handle.name : " • guardada en el navegador");

    kv($("bootMeta"), [
      ["Título interno", boot.internalTitle], ["Game ID", boot.gameId], ["Región", boot.regionInfo.name],
      ["Firma", hex32(boot.magicWord)], ["Offset .DOL", hex32(boot.dolOffset)], ["FST", hex32(boot.fstOffset) + " (" + formatBytes(boot.fstSize) + ")"]
    ]);
    kv($("dolMeta"), [
      ["Entry point", hex32(dol.entryPoint)], ["Tamaño", formatBytes(dol.totalPayloadSize)],
      ["Secciones", String(dol.sections.length)], [".bss", hex32(dol.bssAddr) + " (" + formatBytes(dol.bssSize) + ")"]
    ]);
    $("dolSections").innerHTML = dol.sections.map(sec => `<tr><td>${sec.name}</td><td>${hex32(sec.discOffset)}</td><td>${hex32(sec.ramAddr)}</td><td>${formatBytes(sec.size)}</td></tr>`).join("");
    ui.fstFiltered = d.fst.entries; ui.fstPage = 1; $("fstSearch").value = "";
    renderFst(); renderCpu(); renderMem();
  }

  // Depuración: ?iso=ruta/juego.iso carga la imagen desde el servidor local
  const isoParam = new URLSearchParams(location.search).get("iso");
  if (isoParam) {
    setOverlay(true, "Descargando " + isoParam + "…", "", 5, true);
    fetch(isoParam).then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.blob(); })
      .then(b => loadFile(new File([b], isoParam.split("/").pop())))
      .catch(err => banner("err", "<strong>No se pudo descargar " + escapeHtml(isoParam) + ":</strong> " + escapeHtml(err.message)));
  }
  $("fileInput").addEventListener("change", e => { loadFile(e.target.files[0]); e.target.value = ""; });
  $("dropzone").addEventListener("click", () => $("fileInput").click());
  $("dropzone").addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("fileInput").click(); } });
  $("btnChange").addEventListener("click", () => { emu.pause(); $("fileInput").click(); });

  // Arrastrar y soltar en toda la ventana
  let dragDepth = 0;
  window.addEventListener("dragenter", e => { e.preventDefault(); dragDepth++; document.body.classList.add("dragging"); });
  window.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove("dragging"); } });
  window.addEventListener("dragover", e => e.preventDefault());
  window.addEventListener("drop", e => {
    e.preventDefault(); dragDepth = 0; document.body.classList.remove("dragging");
    const f = e.dataTransfer && e.dataTransfer.files[0];
    if (f) loadFile(f);
  });

  /* ---------------- transporte ---------------- */
  $("btnPlay").addEventListener("click", () => { banner(null); emu.play(); });
  $("btnPause").addEventListener("click", () => emu.pause());
  $("btnReset").addEventListener("click", async () => {
    $("btnReset").disabled = true;
    try { banner(null); await emu.reset(true); }
    catch (e) { banner("err", "<strong>No se pudo reiniciar:</strong> " + escapeHtml(e.message)); }
    finally { $("btnReset").disabled = false; }
  });

  emu.on("state", st => {
    const playing = st === "playing";
    document.body.classList.toggle("playing", playing);
    $("btnPlay").classList.toggle("hidden", playing);
    $("btnPause").classList.toggle("hidden", !playing);
    $("btnPlay").textContent = st === "halted" ? "↺ Volver a empezar" : "▶ Jugar";
    $("spinner").classList.toggle("paused", !playing);
    $("hud").classList.toggle("hidden", !(playing && $("chkHud").checked));
    if (!playing) { renderCpu(); if (emu.disc) $("overlayTitle").textContent = st === "halted" ? "Detenido" : "En pausa — pulsa ▶ Jugar"; }
    if (st !== "playing" && !emu.stats.hasVideo) setOverlay(!!emu.disc || st === "empty");
  });

  emu.on("status", ({ level, text }) => banner(level, escapeHtml(text)));

  /* La carpeta de guardado necesita un clic para renovar el permiso: el siguiente clic o tecla lo pide y guarda. */
  let cardPermAsked = false;
  emu.on("cardPermission", () => {
    if (cardPermAsked) return; cardPermAsked = true;
    $("cardState").textContent = "Haz clic en la página para permitir guardar en la carpeta " + (SaveFolder.handle ? SaveFolder.handle.name : "");
    const retry = async () => {
      window.removeEventListener("pointerdown", retry, true); window.removeEventListener("keydown", retry, true);
      cardPermAsked = false;
      if (await emu.flushCardToFolder(true)) $("cardState").textContent = "Memory Card guardada en la carpeta: /" + emu.disc.boot.gameId + "/card_A.raw";
    };
    window.addEventListener("pointerdown", retry, true); window.addEventListener("keydown", retry, true);
  });
  // Si se cierra la pestaña con una escritura pendiente, se guarda ya (IndexedDB) en vez de esperar al temporizador.
  window.addEventListener("pagehide", () => { if (emu._cardTimer) emu.flushCard(); });

  emu.on("stats", st => {
    const speed = st.speedPct < 10 ? st.speedPct.toFixed(1) : Math.round(st.speedPct);
    chip($("chipSpeed"), "Velocidad: " + speed + "%", st.speedPct >= 90 ? "ok" : (st.speedPct >= 40 ? "warn" : "err"));
    // VPS = campos de vídeo por segundo (60, o 50 en PAL, = 100 %). FPS = imágenes distintas del juego:
    // RE4 y Sunshine dibujan 30 por segundo en una GameCube real aunque la tele refresque a 60.
    $("hud").textContent = `${st.vps}/${st.hz} VPS • ${st.gameFps} FPS juego • ${speed}%`;
    $("hud").title = "VPS: refrescos de la consola por segundo (" + st.hz + " = velocidad real). FPS juego: imágenes nuevas por segundo (muchos juegos de GameCube van a 30). MIPS: " + st.mips.toFixed(1);
    if (st.hasVideo) setOverlay(false);
    else setOverlay(true, st.boot.text, "PC " + hex32(emu.cpu.pc) + " • " + st.mips.toFixed(1) + " MIPS • " + speed + "% de una GameCube", st.boot.pct, true);
    const pad = emu.input.gamepadName;
    chip($("chipPad"), pad ? "🎮 " + pad.replace(/\(.*?\)/g, "").trim().slice(0, 28) : "⌨ Teclado");
    if ($("advanced").open) { renderMetrics(st); renderCpu(); }
  });

  /* ---------------- estados guardados ---------------- */
  const stateBtns = ["btnStateSave", "btnStateLoad", "btnStateExport", "btnStateImport"];
  async function stateAction(fn, okMsg) {
    for (const b of stateBtns) $(b).disabled = true;
    try { const r = await fn(); if (okMsg) banner("info", okMsg(r)); }
    catch (e) { banner("err", "<strong>Estado:</strong> " + escapeHtml(e.message)); }
    finally { for (const b of stateBtns) $(b).disabled = !emu.disc; }
  }
  const doSave = () => stateAction(() => emu.saveState(), b => `Estado guardado (${(b.length / 1048576).toFixed(1)} MB). F4 o "Cargar estado" vuelve aquí.`);
  const doLoad = (bytes) => stateAction(() => emu.loadState(bytes), h => {
    if (!h.newerCard) return "Estado cargado (" + new Date(h.time).toLocaleString() + ").";
    download(h.newerCard.blob, h.newerCard.name);
    return "Estado cargado. La Memory Card vuelve a como estaba en el estado; la que tenías (con partidas más nuevas) se ha descargado como " +
      escapeHtml(h.newerCard.name) + ". Puedes recuperarla con \"📥 Importar .raw\".";
  });
  $("btnStateSave").addEventListener("click", doSave);
  $("btnStateLoad").addEventListener("click", () => doLoad());
  $("btnStateExport").addEventListener("click", () => stateAction(async () => {
    const b = await emu.lastState(); if (!b) throw new Error("Guarda primero un estado.");
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([b])); a.download = emu.disc.boot.gameId + "-" + Date.now() + ".cwss"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }));
  $("btnStateImport").addEventListener("click", () => $("stateInput").click());
  $("stateInput").addEventListener("change", async e => {
    const f = e.target.files[0]; e.target.value = ""; if (f) doLoad(new Uint8Array(await f.arrayBuffer()));
  });
  window.addEventListener("keydown", e => {
    if (!emu.disc || e.repeat) return;
    if (e.key === "F2") { e.preventDefault(); doSave(); }
    else if (e.key === "F4") { e.preventDefault(); doLoad(); }
  });
  emu.on("state", () => { for (const b of stateBtns) $(b).disabled = !emu.disc; });

  /* ---------------- ajustes rápidos ---------------- */
  function applyScale(v) {
    $("stage").classList.toggle("pixel", v === "pixel");
    $("stage").classList.toggle("stretch", v === "stretch");
  }
  $("selPreset").addEventListener("change", e => { emu.applySettings({ perfPreset: e.target.value }); refreshPresetUi(); });
  $("selRenderer").addEventListener("change", e => { emu.applySettings({ renderer: e.target.value }); e.target.value = emu.gfx.renderMode === "soft" ? "soft" : "gpu"; refreshPresetUi(); });
  $("selScale").addEventListener("change", e => { emu.applySettings({ scale: e.target.value }); applyScale(e.target.value); });
  $("selRes").addEventListener("change", e => { emu.applySettings({ resScale: e.target.value }); refreshPresetUi(); });
  $("chkHud").addEventListener("change", e => { emu.applySettings({ showHud: e.target.checked }); $("hud").classList.toggle("hidden", !(e.target.checked && emu.running)); });
  $("selFrameSkip").addEventListener("change", e => { emu.applySettings({ frameSkip: e.target.value }); refreshPresetUi(); });
  $("selTriCap").addEventListener("change", e => { emu.applySettings({ triCap: parseInt(e.target.value, 10) || 0 }); refreshPresetUi(); });
  $("chkViIrq").addEventListener("change", e => emu.applySettings({ viIrq: e.target.checked }));
  $("chkRecover").addEventListener("change", e => { emu.cpu.recoverBadJumps = e.target.checked; });

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else if ($("stage").requestFullscreen) $("stage").requestFullscreen().catch(() => {});
  }
  $("btnFullscreen").addEventListener("click", toggleFullscreen);
  $("glCanvas").addEventListener("dblclick", toggleFullscreen);

  /* ---------------- Sonido ---------------- */
  function refreshVolumeUi() {
    const st = emu.settings, v = Math.round(+st.volume || 0), off = st.muted || st.sound === false || v === 0;
    $("rngVolume").value = String(v); $("volVal").textContent = String(v);
    $("btnMute").textContent = off ? "🔇" : (v < 40 ? "🔈" : "🔊");
    $("btnMute").classList.toggle("off", !!off);
    const a = emu.audio;
    kv($("audioInfo"), [
      ["Salida", a && a.ctx ? (a.ctx.sampleRate / 1000).toFixed(1) + " kHz (" + a.ctx.state + ")" + (a.mode ? " • " + a.mode : "") : "se activa al pulsar Jugar"],
      ["Consola", a ? (a.rate / 1000) + " kHz" : "—"],
      ["Microcódigo DSP", emu.bus.dspUcode ? emu.bus.dspUcode.name : "—"]
    ]);
  }
  $("rngVolume").addEventListener("input", e => { emu.applySettings({ volume: +e.target.value, muted: false }); refreshVolumeUi(); });
  $("btnMute").addEventListener("click", () => {
    if (emu.settings.sound === false) { emu.applySettings({ sound: true, muted: false }); $("chkSound").checked = true; }
    else emu.applySettings({ muted: !emu.settings.muted });
    if (!emu.settings.muted && emu.running && emu.audio) emu.audio.start();
    refreshVolumeUi();
  });
  $("chkSound").addEventListener("change", e => { emu.applySettings({ sound: e.target.checked }); refreshVolumeUi(); });
  $("selLatency").addEventListener("change", e => emu.applySettings({ audioLatency: e.target.value }));
  $("advanced").addEventListener("toggle", () => { if ($("advanced").open) refreshVolumeUi(); });

  /* ---------------- Controles (reasignables) ---------------- */
  const ctl = { cap: null, raf: 0 };
  function saveControls(c) { emu.applySettings({ controls: c }); refreshHelp(); renderControls(); }
  function renderControls() {
    const c = emu.input.controls, body = $("ctlBody");
    body.innerHTML = "";
    for (const g of GC_CONTROLS) {
      const tr = document.createElement("tr");
      const th = document.createElement("td"); th.textContent = g.label; th.className = "ctl-name"; tr.appendChild(th);
      for (const [kind, slot] of [["keys", 0], ["keys", 1], ["pad", 0], ["pad", 1]]) {
        const td = document.createElement("td"), b = document.createElement("button");
        const val = c[kind][g.id][slot];
        b.type = "button"; b.className = "ctl-bind" + (val ? "" : " empty") + (kind === "pad" ? " pad" : "");
        b.textContent = val ? (kind === "keys" ? keyName(val) : padInputName(val)) : "—";
        if (ctl.cap && ctl.cap.id === g.id && ctl.cap.kind === kind && ctl.cap.slot === slot) { b.classList.add("listening"); b.textContent = kind === "keys" ? "Pulsa una tecla…" : "Pulsa en el mando…"; }
        b.addEventListener("click", () => startCapture(g.id, kind, slot));
        td.appendChild(b); tr.appendChild(td);
      }
      body.appendChild(tr);
    }
    $("ctlDead").value = String(c.deadzone); $("ctlDeadVal").textContent = Math.round(c.deadzone * 100) + " %";
    const gp = InputManager.firstPad();
    chip($("ctlPad"), gp ? "🎮 " + gp.id.replace(/\(.*?\)/g, "").trim().slice(0, 32) + (gp.mapping === "standard" ? "" : " (no estándar)") : "Sin mando: pulsa un botón", gp ? "ok" : "");
  }
  function setBinding(id, kind, slot, val) {
    const c = JSON.parse(JSON.stringify(emu.input.controls));
    // Una tecla/entrada solo puede mover un control: se quita de donde estuviera
    if (val) for (const k in c[kind]) c[kind][k] = c[kind][k].filter(x => x !== val);
    const arr = c[kind][id].slice(); arr[slot] = val; c[kind][id] = arr.filter(Boolean);
    saveControls(c);
  }
  function stopCapture() {
    ctl.cap = null; emu.input.captureKey = null;
    if (ctl.raf) cancelAnimationFrame(ctl.raf); ctl.raf = 0;
  }
  function startCapture(id, kind, slot) {
    stopCapture();
    ctl.cap = { id, kind, slot };
    renderControls();
    if (kind === "keys") {
      emu.input.captureKey = code => {
        stopCapture();
        if (code === "Escape") renderControls();
        else setBinding(id, kind, slot, code === "Delete" || code === "Backspace" ? null : code);
      };
    } else {
      // Mando: se espera a que no haya nada pulsado y luego se toma la primera entrada que se active
      let armed = false;
      const tick = () => {
        const hit = emu.input.scanPad();
        if (!armed) armed = hit === null;
        else if (hit) { stopCapture(); setBinding(id, kind, slot, hit); return; }
        ctl.raf = requestAnimationFrame(tick);
      };
      emu.input.captureKey = code => {                    // Esc / Supr también valen para la columna del mando
        stopCapture();
        if (code === "Delete" || code === "Backspace") setBinding(id, kind, slot, null); else renderControls();
      };
      ctl.raf = requestAnimationFrame(tick);
    }
  }
  function openControls() {
    const d = $("dlgControls");
    emu.input.enabled = false; emu.input.keys.clear();
    renderControls();
    if (d.showModal) d.showModal(); else d.setAttribute("open", "");
  }
  function closeControls() {
    stopCapture(); emu.input.enabled = true;
    const d = $("dlgControls"); if (d.close) d.close(); else d.removeAttribute("open");
  }
  $("btnControls").addEventListener("click", openControls);
  $("ctlClose").addEventListener("click", closeControls);
  $("dlgControls").addEventListener("close", () => { stopCapture(); emu.input.enabled = true; });
  $("dlgControls").addEventListener("cancel", e => { if (ctl.cap) { e.preventDefault(); stopCapture(); renderControls(); } });
  $("ctlDead").addEventListener("input", e => {
    const c = JSON.parse(JSON.stringify(emu.input.controls)); c.deadzone = +e.target.value;
    emu.applySettings({ controls: c }); $("ctlDeadVal").textContent = Math.round(c.deadzone * 100) + " %";
  });
  $("ctlResetKeys").addEventListener("click", () => { const c = JSON.parse(JSON.stringify(emu.input.controls)); c.keys = DEFAULT_KEYS; saveControls(c); });
  $("ctlResetPad").addEventListener("click", () => { const c = JSON.parse(JSON.stringify(emu.input.controls)); c.pad = DEFAULT_PAD; c.deadzone = 0.15; saveControls(c); });
  window.addEventListener("gamepadconnected", () => { if ($("dlgControls").open) renderControls(); });

  /* ---------------- Memory Card ---------------- */
  $("btnCardImport").addEventListener("click", () => $("cardInput").click());
  $("cardInput").addEventListener("change", async e => {
    const f = e.target.files[0]; e.target.value = "";
    if (!f) return;
    await emu.importCard(new Uint8Array(await f.arrayBuffer()));
    $("cardState").textContent = "Importada: " + f.name;
  });
  $("btnCardExport").addEventListener("click", async () => {
    const r = await emu.exportCard();
    if (r.savedTo) $("cardState").textContent = "Guardada en la carpeta: " + r.savedTo;
    else download(r.blob, r.name);
  });
  $("btnSaveDir").addEventListener("click", async () => {
    try {
      const h = await SaveFolder.pick();
      $("cardState").textContent = "Carpeta de guardado: " + h.name;
      await emu.adoptSaveFolder();
    } catch (e) { if (e && e.name !== "AbortError") banner("warn", "No se pudo usar la carpeta: " + escapeHtml(e.message)); }
  });

  /* ---------------- depurador ---------------- */
  function renderCpu() {
    if (!$("advanced").open) return;
    const cpu = emu.cpu, bus = emu.bus, dc = bus.devCounts;
    if (!bus.mem8) return;
    const dis = [];
    for (let i = 0; i < 8; i++) dis.push((i === 0 ? "▶ " : "  ") + cpu.disassembleOne((cpu.pc + i * 4) >>> 0));
    $("cpuDisasm").textContent = dis.join("\n");
    $("cpuSpecial").textContent = [
      "PC   " + hex32(cpu.pc) + "   LR  " + hex32(cpu.lr) + "   CTR " + hex32(cpu.ctr),
      "MSR  " + hex32(cpu.msr) + "   CR  " + hex32(cpu.cr) + "   DEC " + hex32(cpu.dec),
      "INTSR " + hex32(bus.regs.pi_intsr) + "  INTMR " + hex32(bus.regs.pi_intmr),
      "Instrucciones " + cpu.totalInsns.toLocaleString() + " • IRQs " + cpu.irqCount,
      "MMIO VI:" + dc.vi + " PE:" + dc.pe + " GX:" + dc.gx + " DSP:" + dc.dsp + " AI:" + dc.ai + " EXI:" + dc.exi + " SI:" + dc.si + " DI:" + dc.di,
      "— Últimos eventos —", ...(bus.mmioTrace.length ? bus.mmioTrace : ["(ninguno)"]),
      ...cpu.hleLog.slice(-4)
    ].join("\n");
    let h = "";
    for (let i = 0; i < 32; i++) h += `<div><b>r${i}</b><span>${hex32(cpu.gpr[i])}</span></div>`;
    $("cpuGpr").innerHTML = h;
  }
  function renderMem() {
    if (!emu.bus.mem8) return;
    const addr = (parseInt($("memAddr").value, 16) >>> 0) & ~3, lines = [];
    if (Number.isNaN(addr)) return;
    for (let r = 0; r < 64; r += 16) {
      const w = [];
      for (let c = 0; c < 16; c += 4) w.push(emu.bus.read32((addr + r + c) >>> 0).toString(16).toUpperCase().padStart(8, "0"));
      lines.push(hex32(addr + r) + "  " + w.join(" "));
    }
    $("memDump").textContent = lines.join("\n");
  }
  function renderMetrics(st) {
    const bus = emu.bus, mb = bus.memory ? bus.memory.buffer.byteLength / 1048576 : 0;
    const items = [
      ["GPU", emu.gfx.gpuName], ["FPS pantalla", st.fps], ["VPS (campos de vídeo)", (st.vps || 0) + " / " + (st.hz || 60)], ["FPS del juego", st.gameFps],
      ["MIPS", st.mips.toFixed(2)], ["Velocidad", st.speedPct.toFixed(1) + "%"], ["Modo de vídeo", st.mode],
      ["Triángulos (frame)", st.tris], ["Triángulos descartados", st.dropped], ["Campos VI", st.fields],
      ["Interrupciones", st.irqs], ["Caché de bloques", (st.cacheRate * 100).toFixed(1) + "%"],
      ["Memoria emulada", mb.toFixed(1) + " MB"], ["Lecturas DVD", bus.dvdReads],
      ["Leído del disco", formatBytes(emu.disc ? emu.disc.reader.totalBytesRead : 0)]
    ];
    $("metrics").innerHTML = items.map(([k, v]) => `<div class="metric"><span>${escapeHtml(k)}</span><b>${escapeHtml(v)}</b></div>`).join("");
  }
  function renderFst() {
    const total = ui.fstFiltered.length, pages = Math.max(1, Math.ceil(total / FST_PAGE));
    ui.fstPage = Math.min(ui.fstPage, pages);
    const slice = ui.fstFiltered.slice((ui.fstPage - 1) * FST_PAGE, ui.fstPage * FST_PAGE);
    $("fstTotal").textContent = emu.disc ? emu.disc.fst.totalEntries : 0;
    $("fstPage").textContent = ui.fstPage + "/" + pages;
    $("btnFstPrev").disabled = ui.fstPage <= 1; $("btnFstNext").disabled = ui.fstPage >= pages;
    $("fstBody").innerHTML = slice.map(e => `<tr><td>${e.index}</td><td>${e.isDir ? "DIR" : "FILE"}</td><td>${escapeHtml(e.fullPath)}</td><td>${e.isDir ? "-" : hex32(e.offset)}</td><td>${e.isDir ? "-" : formatBytes(e.size)}</td></tr>`).join("");
  }

  const EMPTY_STATS = { fps: 0, vps: 0, hz: 60, gameFps: 0, mips: 0, speedPct: 0, mode: "-", tris: 0, dropped: 0, fields: 0, irqs: 0, cacheRate: 0 };
  $("advanced").addEventListener("toggle", () => {
    if ($("advanced").open) { renderCpu(); renderMem(); renderMetrics(Object.assign({}, EMPTY_STATS, emu.stats)); }
  });
  $("btnStep").addEventListener("click", () => { emu.pause(); emu.cpu.stepInstruction(); renderCpu(); });
  $("btnBlock").addEventListener("click", () => { emu.pause(); emu.cpu.stepBlock(); renderCpu(); });
  $("btnMemRead").addEventListener("click", renderMem);
  $("memAddr").addEventListener("keydown", e => { if (e.key === "Enter") renderMem(); });
  $("fstSearch").addEventListener("input", () => {
    if (!emu.disc) return;
    const q = $("fstSearch").value.trim().toLowerCase();
    ui.fstFiltered = q ? emu.disc.fst.entries.filter(e => e.fullPath.toLowerCase().includes(q)) : emu.disc.fst.entries;
    ui.fstPage = 1; renderFst();
  });
  $("btnFstPrev").addEventListener("click", () => { ui.fstPage--; renderFst(); });
  $("btnFstNext").addEventListener("click", () => { ui.fstPage++; renderFst(); });

  setOverlay(true, "Carga un juego para empezar", "", 0, false);
  emu.gfx.renderFrame(false);
})();

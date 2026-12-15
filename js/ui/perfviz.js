/* WasmCube — gráficos de rendimiento del launcher (SVG a mano, sin dependencias).
 * Recibe las estadísticas que CubeEmulator emite una vez por segundo y dibuja:
 *  - el HUD dentro de la pantalla (velocidad, estado con texto y la línea de los últimos 60 s);
 *  - el panel lateral: cuatro indicadores con su minigráfico y la línea de velocidad de los últimos 2 minutos,
 *    con cruz y etiqueta al pasar el ratón y una vista en tabla.
 * Los colores son fijos (variables --viz-* del CSS) y no cambian con el tema: el estado siempre lleva su palabra
 * (Fluido / Jugable / Lento) además del color, para que no dependa de distinguir colores. */
"use strict";

const PERF_HISTORY_LEN = 120;      // muestras de 1 s: 2 minutos

class PerfHistory {
  constructor(len = PERF_HISTORY_LEN) { this.len = len; this.items = []; }
  push(st) {
    this.items.push({ t: Date.now(), speed: +st.speedPct || 0, vps: st.vps || 0, hz: st.hz || 60, gameFps: st.gameFps || 0, mips: +st.mips || 0 });
    if (this.items.length > this.len) this.items.shift();
  }
  clear() { this.items.length = 0; }
  last(n) { return n ? this.items.slice(-n) : this.items; }
  get latest() { return this.items[this.items.length - 1] || null; }
}

/* Estado según la velocidad: con 95 % o más el juego se nota a su ritmo; por debajo del 70 % se nota lento. */
function perfStatus(speed, running) {
  if (!running) return { cls: "idle", text: "En pausa" };
  if (speed >= 95) return { cls: "good", text: "Fluido" };
  if (speed >= 70) return { cls: "warn", text: "Jugable" };
  return { cls: "crit", text: "Lento" };
}
const fmtPct = v => (v < 10 ? v.toFixed(1) : String(Math.round(v)));
const svgEsc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/* Minigráfico: línea fina en gris (dato secundario) y el último punto en el color de la serie.
 * ref: línea de referencia discontinua (100 % en la velocidad). */
function sparklineSvg(values, w, h, opts = {}) {
  if (!values.length) return `<svg viewBox="0 0 ${w} ${h}" aria-hidden="true"></svg>`;
  const max = Math.max(opts.min || 1, ...values, opts.ref || 0) * 1.08;
  const n = Math.max(values.length, opts.slots || values.length);
  const x = i => (n <= 1 ? w : (i + (n - values.length)) / (n - 1) * (w - 4) + 2);
  const y = v => h - 2 - (v / max) * (h - 4);
  let d = "";
  values.forEach((v, i) => { d += (i ? "L" : "M") + x(i).toFixed(1) + " " + y(v).toFixed(1); });
  const lx = x(values.length - 1), ly = y(values[values.length - 1]);
  const ref = opts.ref ? `<line x1="0" x2="${w}" y1="${y(opts.ref).toFixed(1)}" y2="${y(opts.ref).toFixed(1)}" stroke="var(--viz-axis)" stroke-dasharray="3 3" stroke-width="1"/>` : "";
  return `<svg viewBox="0 0 ${w} ${h}" aria-hidden="true">${ref}` +
    `<path d="${d}" fill="none" stroke="${opts.color || "rgba(255,255,255,.45)"}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>` +
    `<circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="2.5" fill="var(--viz-series)"/></svg>`;
}

class PerfPanel {
  constructor(root, history) {
    this.root = root; this.h = history; this.running = false; this.hover = -1;
    root.innerHTML = `
      <div class="kpis">
        <div class="kpi" data-k="speed"><div class="kpi-label">Velocidad</div><div class="kpi-value">—</div><span class="status idle"><i></i><span>En pausa</span></span><svg></svg></div>
        <div class="kpi" data-k="vps"><div class="kpi-label">Campos por segundo</div><div class="kpi-value">—</div><svg></svg></div>
        <div class="kpi" data-k="fps"><div class="kpi-label">FPS del juego</div><div class="kpi-value">—</div><svg></svg></div>
        <div class="kpi" data-k="mips"><div class="kpi-label">MIPS (CPU emulada)</div><div class="kpi-value">—</div><svg></svg></div>
      </div>
      <div class="vchart">
        <div class="vchart-title">Velocidad, últimos 2 minutos</div>
        <div class="vchart-sub">% de una GameCube real; la línea discontinua es el 100 %</div>
        <svg class="vplot" role="img" aria-label="Velocidad de la emulación en los últimos 2 minutos"></svg>
        <div class="vtip hidden"></div>
        <details class="vtable"><summary>Ver como tabla</summary>
          <div class="table-wrap"><table><thead><tr><th>Hace</th><th class="num">Velocidad</th><th class="num">VPS</th><th class="num">FPS</th><th class="num">MIPS</th></tr></thead><tbody></tbody></table></div>
        </details>
      </div>`;
    this.kpi = {};
    for (const el of root.querySelectorAll(".kpi")) this.kpi[el.dataset.k] = { val: el.querySelector(".kpi-value"), svg: el.querySelector("svg"), el };
    this.status = root.querySelector(".kpi .status");
    this.plot = root.querySelector(".vplot"); this.tip = root.querySelector(".vtip");
    this.table = root.querySelector(".vtable"); this.tbody = this.table.querySelector("tbody");
    this.plot.addEventListener("pointermove", e => this._onHover(e));
    this.plot.addEventListener("pointerleave", () => { this.hover = -1; this.tip.classList.add("hidden"); this.drawChart(); });
    this.table.addEventListener("toggle", () => this.drawTable());
    if (typeof ResizeObserver === "function") new ResizeObserver(() => this.drawChart()).observe(this.plot);
    this.update();
  }

  setRunning(r) { this.running = r; this.update(); }

  update() {
    const L = this.h.latest, last60 = this.h.last(60);
    const st = perfStatus(L ? L.speed : 0, this.running && !!L);
    this.status.className = "status " + st.cls; this.status.lastElementChild.textContent = st.text;
    // Por indicador: valor (HTML) y minigráfico (serie y opciones)
    const defs = {
      speed: [L && fmtPct(L.speed) + "<small>%</small>", s => s.speed, { ref: 100, min: 100 }],
      vps: [L && L.vps + "<small>/ " + L.hz + "</small>", s => s.vps, { ref: L ? L.hz : 60, min: 1 }],
      fps: [L && String(L.gameFps), s => s.gameFps, { min: 1 }],
      mips: [L && L.mips.toFixed(L.mips < 100 ? 1 : 0), s => s.mips, { min: 1 }]
    };
    for (const key in this.kpi) {
      const k = this.kpi[key], [html, pick, opts] = defs[key];
      k.val.innerHTML = html || "—";
      k.svg.outerHTML = sparklineSvg(last60.map(pick), 140, 22, Object.assign({ slots: 60 }, opts));
      k.svg = k.el.querySelector("svg");
    }
    this.drawChart(); this.drawTable();
  }

  /* Escala del gráfico grande. Se recalcula con el tamaño real del SVG para no deformar textos ni grosores. */
  _geom() {
    const w = Math.max(200, this.plot.clientWidth || 300), h = 132;
    const pad = { l: 30, r: 8, t: 10, b: 18 };
    const data = this.h.items;
    const top = Math.max(120, Math.ceil(Math.max(0, ...data.map(d => d.speed)) / 20) * 20);
    const X = i => pad.l + (i + (PERF_HISTORY_LEN - data.length)) / (PERF_HISTORY_LEN - 1) * (w - pad.l - pad.r);
    const Y = v => pad.t + (1 - Math.min(v, top) / top) * (h - pad.t - pad.b);
    return { w, h, pad, data, top, X, Y };
  }

  drawChart() {
    const g = this._geom(), { w, h, pad, data, top, X, Y } = g;
    let s = "";
    // Rejilla y eje: tenues, para que manden los datos
    for (const v of [0, 50, 100, top > 140 ? top : null].filter(v => v !== null)) {
      const y = Y(v).toFixed(1);
      if (v === 100) s += `<line x1="${pad.l}" x2="${w - pad.r}" y1="${y}" y2="${y}" stroke="var(--viz-axis)" stroke-width="1" stroke-dasharray="4 3"/>`;
      else s += `<line x1="${pad.l}" x2="${w - pad.r}" y1="${y}" y2="${y}" stroke="var(--viz-grid)" stroke-width="1"/>`;
      s += `<text class="tick" x="${pad.l - 6}" y="${(+y + 3).toFixed(1)}" text-anchor="end">${v}%</text>`;
    }
    const xl = [[0, "−2 min"], [60, "−1 min"], [PERF_HISTORY_LEN - 1, "ahora"]];
    for (const [i, t] of xl) {
      const x = pad.l + i / (PERF_HISTORY_LEN - 1) * (w - pad.l - pad.r);
      s += `<text class="tick" x="${x.toFixed(1)}" y="${h - 4}" text-anchor="${i === 0 ? "start" : i === PERF_HISTORY_LEN - 1 ? "end" : "middle"}">${t}</text>`;
    }
    if (data.length) {
      let d = "";
      data.forEach((p, i) => { d += (i ? "L" : "M") + X(i).toFixed(1) + " " + Y(p.speed).toFixed(1); });
      const base = Y(0).toFixed(1);
      s += `<path d="${d}L${X(data.length - 1).toFixed(1)} ${base}L${X(0).toFixed(1)} ${base}Z" fill="var(--viz-series)" fill-opacity=".12"/>`;
      s += `<path d="${d}" fill="none" stroke="var(--viz-series)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
      const hi = this.hover >= 0 && this.hover < data.length ? this.hover : data.length - 1;
      if (this.hover >= 0) s += `<line x1="${X(hi).toFixed(1)}" x2="${X(hi).toFixed(1)}" y1="${pad.t}" y2="${h - pad.b}" stroke="var(--viz-axis)" stroke-width="1"/>`;
      // Marcador de 8 px con un anillo del color del fondo para separarlo de la línea
      s += `<circle cx="${X(hi).toFixed(1)}" cy="${Y(data[hi].speed).toFixed(1)}" r="4" fill="var(--viz-series)" stroke="var(--panel-solid)" stroke-width="2"/>`;
    } else {
      s += `<text class="tick" x="${(pad.l + w - pad.r) / 2}" y="${(h - pad.b) / 2 + 4}" text-anchor="middle">Sin datos: pulsa Jugar</text>`;
    }
    s += `<rect x="${pad.l}" y="0" width="${w - pad.l - pad.r}" height="${h}" fill="transparent"/>`;
    this.plot.setAttribute("viewBox", `0 0 ${w} ${h}`);
    this.plot.innerHTML = s;
  }

  _onHover(e) {
    const g = this._geom(), data = g.data;
    if (!data.length) return;
    const r = this.plot.getBoundingClientRect();
    const px = (e.clientX - r.left) * (g.w / r.width);
    // Índice más cercano (la zona activa es toda la altura del gráfico, no solo la línea)
    let best = 0, bd = Infinity;
    for (let i = 0; i < data.length; i++) { const dd = Math.abs(g.X(i) - px); if (dd < bd) { bd = dd; best = i; } }
    this.hover = best; this.drawChart();
    const p = data[best], ago = Math.round((Date.now() - p.t) / 1000);
    this.tip.innerHTML = `<b>${fmtPct(p.speed)} %</b> · ${p.vps}/${p.hz} VPS · ${p.gameFps} FPS<br><span class="muted">${ago <= 1 ? "ahora" : "hace " + ago + " s"}</span>`;
    const tx = g.X(best) * r.width / g.w, ty = g.Y(p.speed) * r.height / g.h;
    this.tip.style.left = Math.max(60, Math.min(r.width - 60, tx)) + "px";
    this.tip.style.top = (this.plot.offsetTop + ty - 10) + "px";
    this.tip.classList.remove("hidden");
  }

  drawTable() {
    if (!this.table.open) return;
    const now = Date.now();
    this.tbody.innerHTML = this.h.items.slice(-30).reverse().map(p => {
      const ago = Math.round((now - p.t) / 1000);
      return `<tr><td>${ago <= 1 ? "ahora" : ago + " s"}</td><td class="num">${fmtPct(p.speed)} %</td><td class="num">${p.vps}/${p.hz}</td><td class="num">${p.gameFps}</td><td class="num">${p.mips.toFixed(1)}</td></tr>`;
    }).join("") || `<tr><td colspan="5" class="muted">Sin datos todavía</td></tr>`;
  }
}

/* HUD sobre la imagen del juego */
function renderPerfHud(el, history, running) {
  const L = history.latest;
  if (!L) { el.innerHTML = ""; return; }
  const st = perfStatus(L.speed, running);
  el.innerHTML = `<div class="hud-top"><span class="hud-val">${fmtPct(L.speed)}<small>%</small></span>` +
    `<span class="status ${st.cls}"><i></i>${svgEsc(st.text)}</span></div>` +
    `<div class="hud-sub">${L.vps}/${L.hz} VPS · ${L.gameFps} FPS</div>` +
    sparklineSvg(history.last(60).map(s => s.speed), 150, 22, { ref: 100, min: 100, slots: 60, color: "var(--viz-series)" });
  el.title = "VPS: refrescos de la consola por segundo (" + L.hz + " = velocidad real). FPS: imágenes nuevas por segundo (muchos juegos de GameCube van a 30). MIPS: " + L.mips.toFixed(1);
}

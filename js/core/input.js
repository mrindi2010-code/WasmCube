/* WasmCube — entrada: teclado + mandos (Gamepad API, mapeo estándar Xbox/PlayStation), con controles reasignables.
 * Cada control de GameCube tiene hasta 2 teclas y 2 entradas del mando. Una entrada del mando es "bN" (botón N, con su
 * valor analógico) o "aN+" / "aN-" (eje N en ese sentido). Los gatillos L/R son analógicos si se asignan a LT/RT. */
"use strict";

const PAD = { LEFT: 0x0001, RIGHT: 0x0002, DOWN: 0x0004, UP: 0x0008, Z: 0x0010, R: 0x0020, L: 0x0040, A: 0x0100, B: 0x0200, X: 0x0400, Y: 0x0800, START: 0x1000 };

/* Controles de GameCube en el orden en que se muestran */
const GC_CONTROLS = [
  { id: "A", label: "A", bit: PAD.A }, { id: "B", label: "B", bit: PAD.B }, { id: "X", label: "X", bit: PAD.X }, { id: "Y", label: "Y", bit: PAD.Y },
  { id: "Z", label: "Z", bit: PAD.Z }, { id: "START", label: "Start", bit: PAD.START },
  { id: "L", label: "L (gatillo)", bit: PAD.L, trig: "l" }, { id: "R", label: "R (gatillo)", bit: PAD.R, trig: "r" },
  { id: "SUP", label: "Stick ↑", stick: "sy", dir: 1 }, { id: "SDOWN", label: "Stick ↓", stick: "sy", dir: -1 },
  { id: "SLEFT", label: "Stick ←", stick: "sx", dir: -1 }, { id: "SRIGHT", label: "Stick →", stick: "sx", dir: 1 },
  { id: "CUP", label: "C-stick ↑", stick: "cy", dir: 1 }, { id: "CDOWN", label: "C-stick ↓", stick: "cy", dir: -1 },
  { id: "CLEFT", label: "C-stick ←", stick: "cx", dir: -1 }, { id: "CRIGHT", label: "C-stick →", stick: "cx", dir: 1 },
  { id: "DUP", label: "Cruceta ↑", bit: PAD.UP }, { id: "DDOWN", label: "Cruceta ↓", bit: PAD.DOWN },
  { id: "DLEFT", label: "Cruceta ←", bit: PAD.LEFT }, { id: "DRIGHT", label: "Cruceta →", bit: PAD.RIGHT }
];

const DEFAULT_KEYS = {
  A: ["KeyZ"], B: ["KeyX"], X: ["KeyC"], Y: ["KeyV"], Z: ["Space"], START: ["Enter"], L: ["KeyQ"], R: ["KeyE"],
  SUP: ["KeyW", "ArrowUp"], SDOWN: ["KeyS", "ArrowDown"], SLEFT: ["KeyA", "ArrowLeft"], SRIGHT: ["KeyD", "ArrowRight"],
  CUP: ["KeyI"], CDOWN: ["KeyK"], CLEFT: ["KeyJ"], CRIGHT: ["KeyL"], DUP: ["KeyT"], DDOWN: ["KeyG"], DLEFT: ["KeyF"], DRIGHT: ["KeyH"]
};
/* Mando Xbox (mapeo estándar del navegador): A→A, X→B, B→X, Y→Y, RB/LB→Z, Menú→Start, LT/RT→L/R */
const DEFAULT_PAD = {
  A: ["b0"], B: ["b2"], X: ["b1"], Y: ["b3"], Z: ["b5", "b4"], START: ["b9"], L: ["b6"], R: ["b7"],
  SUP: ["a1-"], SDOWN: ["a1+"], SLEFT: ["a0-"], SRIGHT: ["a0+"], CUP: ["a3-"], CDOWN: ["a3+"], CLEFT: ["a2-"], CRIGHT: ["a2+"],
  DUP: ["b12"], DDOWN: ["b13"], DLEFT: ["b14"], DRIGHT: ["b15"]
};
const DEFAULT_CONTROLS = { keys: DEFAULT_KEYS, pad: DEFAULT_PAD, deadzone: 0.15 };

const XBOX_BUTTON_NAMES = ["A", "B", "X", "Y", "LB", "RB", "LT", "RT", "View", "Menú", "L3", "R3", "Cruceta ↑", "Cruceta ↓", "Cruceta ←", "Cruceta →", "Xbox"];
const XBOX_AXIS_NAMES = { "a0-": "Stick izq. ←", "a0+": "Stick izq. →", "a1-": "Stick izq. ↑", "a1+": "Stick izq. ↓",
  "a2-": "Stick der. ←", "a2+": "Stick der. →", "a3-": "Stick der. ↑", "a3+": "Stick der. ↓" };

function keyName(code) {
  if (!code) return "—";
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^Numpad/.test(code)) return "Num " + code.slice(6);
  const map = { ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Space: "Espacio", Enter: "Enter", Tab: "Tab",
    ShiftLeft: "Shift izq.", ShiftRight: "Shift der.", ControlLeft: "Ctrl izq.", ControlRight: "Ctrl der.", AltLeft: "Alt", AltRight: "Alt Gr",
    Backspace: "Retroceso", Semicolon: "Ñ", Comma: ",", Period: ".", Slash: "-", Minus: "'", Equal: "¡", BracketLeft: "`", BracketRight: "+",
    Backslash: "Ç", Quote: "´", Backquote: "º", IntlBackslash: "<", CapsLock: "Bloq Mayús" };
  return map[code] || code;
}
function padInputName(b) {
  if (!b) return "—";
  if (b[0] === "b") { const i = +b.slice(1); return XBOX_BUTTON_NAMES[i] || "Botón " + i; }
  return XBOX_AXIS_NAMES[b] || ("Eje " + b.slice(1, -1) + (b.endsWith("+") ? " +" : " −"));
}

/* Copia limpia de una configuración (rellena lo que falte con los valores por defecto) */
function normalizeControls(c) {
  const out = { keys: {}, pad: {}, deadzone: 0.15 };
  for (const k of GC_CONTROLS) {
    const kk = c && c.keys && Array.isArray(c.keys[k.id]) ? c.keys[k.id] : DEFAULT_KEYS[k.id];
    const pp = c && c.pad && Array.isArray(c.pad[k.id]) ? c.pad[k.id] : DEFAULT_PAD[k.id];
    out.keys[k.id] = kk.filter(x => typeof x === "string" && x).slice(0, 2);
    out.pad[k.id] = pp.filter(x => typeof x === "string" && /^(b\d+|a\d+[+-])$/.test(x)).slice(0, 2);
  }
  const dz = c && c.deadzone !== null && c.deadzone !== undefined ? +c.deadzone : NaN;
  out.deadzone = Number.isFinite(dz) && dz >= 0 && dz <= 0.6 ? dz : 0.15;
  return out;
}

class InputManager {
  constructor(bus) {
    this.bus = bus; this.keys = new Set(); this.enabled = true;
    this.gamepadName = ""; this.captureKey = null;
    this.setControls(DEFAULT_CONTROLS);
  }
  setControls(c) {
    this.controls = normalizeControls(c);
    this.boundKeys = new Set();
    for (const id in this.controls.keys) for (const k of this.controls.keys[id]) this.boundKeys.add(k);
  }
  helpText() {
    const k = this.controls.keys, n = id => (k[id] || []).map(keyName).join("/") || "—";
    return `Stick: ${n("SUP")} ${n("SLEFT")} ${n("SDOWN")} ${n("SRIGHT")} • C-stick: ${n("CUP")} ${n("CLEFT")} ${n("CDOWN")} ${n("CRIGHT")} • ` +
      `A=${n("A")} • B=${n("B")} • X=${n("X")} • Y=${n("Y")} • Z=${n("Z")} • Start=${n("START")} • L/R=${n("L")}/${n("R")} • ` +
      `Cruceta=${n("DUP")}${n("DLEFT")}${n("DDOWN")}${n("DRIGHT")}`;
  }
  attach(target) {
    const ignore = e => {
      const t = e.target;
      return t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    };
    target.addEventListener("keydown", e => {
      if (this.captureKey) { e.preventDefault(); const cb = this.captureKey; this.captureKey = null; cb(e.code); return; }
      if (ignore(e) || !this.enabled) return;
      if (this.boundKeys.has(e.code)) {
        this.keys.add(e.code);
        if (e.code === "Space" || e.code === "Tab" || e.code.startsWith("Arrow")) e.preventDefault(); // sin scroll de la página
      }
    });
    target.addEventListener("keyup", e => this.keys.delete(e.code));
    target.addEventListener("blur", () => this.keys.clear());
    target.addEventListener("gamepadconnected", e => { this.gamepadName = e.gamepad.id; });
    target.addEventListener("gamepaddisconnected", () => { this.gamepadName = ""; });
  }
  static axis(v) { return Math.max(0, Math.min(255, Math.round(128 + v * 127))); }
  static firstPad() {
    let pads = [];
    // Dentro de un iframe sin permiso para mandos getGamepads() lanza: no debe parar la emulación
    try { if (typeof navigator !== "undefined" && navigator.getGamepads) pads = navigator.getGamepads(); } catch { /* sin mandos */ }
    for (const gp of pads) if (gp && gp.connected) return gp;
    return null;
  }
  /* Valor 0..1 de una entrada del mando */
  padValue(gp, b, dz) {
    if (b.charCodeAt(0) === 98) { const x = gp.buttons[+b.slice(1)]; return x ? (x.pressed ? Math.max(x.value, 0.95) : x.value) : 0; }
    let v = gp.axes[+b.slice(1, -1)] || 0;
    if (b.endsWith("-")) v = -v;
    return v <= dz ? 0 : Math.min(1, (v - dz) / (1 - dz));
  }
  /* Para asignar: la primera entrada del mando que se esté pulsando ("bN" / "aN±"), o null */
  scanPad() {
    const gp = InputManager.firstPad(); if (!gp) return null;
    for (let i = 0; i < gp.buttons.length; i++) if (gp.buttons[i] && (gp.buttons[i].pressed || gp.buttons[i].value > 0.6)) return "b" + i;
    for (let i = 0; i < gp.axes.length; i++) { const v = gp.axes[i] || 0; if (Math.abs(v) > 0.6) return "a" + i + (v > 0 ? "+" : "-"); }
    return null;
  }

  /* Llamar una vez por frame: vuelca teclado + mando en el estado del puerto 1 */
  poll() {
    const k = this.keys, s = this.bus.padState, c = this.controls;
    const gp = InputManager.firstPad();
    if (gp) this.gamepadName = gp.id;
    const dz = c.deadzone;
    let buttons = 0, l = 0, r = 0;
    const st = { sx: 0, sy: 0, cx: 0, cy: 0 };
    for (const ctl of GC_CONTROLS) {
      let v = 0;
      for (const code of c.keys[ctl.id]) if (k.has(code)) { v = 1; break; }
      if (gp && v < 1) for (const b of c.pad[ctl.id]) { const x = this.padValue(gp, b, dz); if (x > v) v = x; }
      if (!v) continue;
      if (ctl.stick) st[ctl.stick] += v * ctl.dir;
      else if (ctl.trig) { if (ctl.trig === "l") l = v; else r = v; if (v > 0.9) buttons |= ctl.bit; }
      else if (v >= 0.5) buttons |= ctl.bit;
    }
    const cl = x => x > 1 ? 1 : x < -1 ? -1 : x;
    // Con un diálogo abierto (ayuda, controles) el juego no recibe nada: antes los sticks y gatillos sí pasaban
    if (!this.enabled) { buttons = 0; l = r = 0; st.sx = st.sy = st.cx = st.cy = 0; }
    s.buttons = buttons;
    s.stickX = InputManager.axis(cl(st.sx)); s.stickY = InputManager.axis(cl(st.sy));
    s.cX = InputManager.axis(cl(st.cx)); s.cY = InputManager.axis(cl(st.cy));
    s.l = Math.round(l * 255); s.r = Math.round(r * 255);
  }
}

/* WasmCube — entrada: teclado + mandos (Gamepad API, mapeo estándar Xbox/PlayStation). */
"use strict";

const PAD = { LEFT: 0x0001, RIGHT: 0x0002, DOWN: 0x0004, UP: 0x0008, Z: 0x0010, R: 0x0020, L: 0x0040, A: 0x0100, B: 0x0200, X: 0x0400, Y: 0x0800, START: 0x1000 };

const KEY_BUTTONS = {
  KeyZ: PAD.A, KeyX: PAD.B, KeyC: PAD.X, KeyV: PAD.Y, Enter: PAD.START, Space: PAD.Z,
  KeyQ: PAD.L, KeyE: PAD.R, KeyT: PAD.UP, KeyG: PAD.DOWN, KeyF: PAD.LEFT, KeyH: PAD.RIGHT
};
const KEY_HELP = "Stick: WASD/flechas • C-stick: IJKL • A=Z • B=X • X=C • Y=V • Start=Enter • L/R=Q/E • Z=Espacio • Cruceta=TFGH";

/* Mapeo estándar del navegador → GameCube (A abajo, B izquierda, X derecha, Y arriba, como en Dolphin) */
const GAMEPAD_BUTTONS = [[0, PAD.A], [2, PAD.B], [1, PAD.X], [3, PAD.Y], [9, PAD.START], [5, PAD.Z], [4, PAD.Z],
  [12, PAD.UP], [13, PAD.DOWN], [14, PAD.LEFT], [15, PAD.RIGHT]];

class InputManager {
  constructor(bus) {
    this.bus = bus; this.keys = new Set(); this.enabled = true;
    this.gamepadName = "";
  }
  attach(target) {
    const ignore = e => {
      const t = e.target;
      return t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    };
    target.addEventListener("keydown", e => {
      if (ignore(e) || !this.enabled) return;
      if (KEY_BUTTONS[e.code] || /^(Arrow|Key[WASDIJKL])/.test(e.code)) {
        this.keys.add(e.code);
        if (e.code === "Space" || e.code.startsWith("Arrow")) e.preventDefault(); // sin scroll de la página
      }
    });
    target.addEventListener("keyup", e => this.keys.delete(e.code));
    target.addEventListener("blur", () => this.keys.clear());
    target.addEventListener("gamepadconnected", e => { this.gamepadName = e.gamepad.id; });
    target.addEventListener("gamepaddisconnected", () => { this.gamepadName = ""; });
  }
  static axis(v) { return Math.max(0, Math.min(255, Math.round(128 + v * 127))); }

  /* Llamar una vez por frame: vuelca teclado + mando en el estado del puerto 1 */
  poll() {
    const k = this.keys, s = this.bus.padState;
    let buttons = 0;
    for (const code of k) if (KEY_BUTTONS[code]) buttons |= KEY_BUTTONS[code];
    let sx = 0, sy = 0, cx = 0, cy = 0;
    if (k.has("ArrowLeft") || k.has("KeyA")) sx -= 1;
    if (k.has("ArrowRight") || k.has("KeyD")) sx += 1;
    if (k.has("ArrowUp") || k.has("KeyW")) sy += 1;
    if (k.has("ArrowDown") || k.has("KeyS")) sy -= 1;
    if (k.has("KeyJ")) cx -= 1; if (k.has("KeyL")) cx += 1;
    if (k.has("KeyI")) cy += 1; if (k.has("KeyK")) cy -= 1;
    let lt = (buttons & PAD.L) ? 255 : 0, rt = (buttons & PAD.R) ? 255 : 0;

    const pads = (typeof navigator !== "undefined" && navigator.getGamepads) ? navigator.getGamepads() : [];
    for (const gp of pads) {
      if (!gp || !gp.connected) continue;
      this.gamepadName = gp.id;
      for (const [i, bit] of GAMEPAD_BUTTONS) if (gp.buttons[i] && gp.buttons[i].pressed) buttons |= bit;
      const dz = v => Math.abs(v) < 0.15 ? 0 : v;
      const ax = dz(gp.axes[0] || 0), ay = dz(gp.axes[1] || 0), bx = dz(gp.axes[2] || 0), by = dz(gp.axes[3] || 0);
      if (ax || ay) { sx = ax; sy = -ay; }
      if (bx || by) { cx = bx; cy = -by; }
      const l = gp.buttons[6] ? gp.buttons[6].value : 0, r = gp.buttons[7] ? gp.buttons[7].value : 0;
      lt = Math.max(lt, Math.round(l * 255)); rt = Math.max(rt, Math.round(r * 255));
      if (l > 0.9) buttons |= PAD.L;
      if (r > 0.9) buttons |= PAD.R;
      break; // solo el primer mando → puerto 1
    }
    s.buttons = this.enabled ? buttons : 0;
    s.stickX = InputManager.axis(sx); s.stickY = InputManager.axis(sy);
    s.cX = InputManager.axis(cx); s.cY = InputManager.axis(cy);
    s.l = lt; s.r = rt;
  }
}

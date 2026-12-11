// Pruebas de los controles reasignables (teclado + mando Xbox simulado):  node tests/input.test.js
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");

const root = path.join(__dirname, "..");
const pad = { id: "Xbox Wireless Controller (STANDARD GAMEPAD)", connected: true, mapping: "standard",
  buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })), axes: [0, 0, 0, 0] };
const ctx = vm.createContext({ console, navigator: { getGamepads: () => [null, pad] } });
for (const f of ["constants.js", "input.js"]) vm.runInContext(fs.readFileSync(path.join(root, "js", "core", f), "utf8"), ctx, { filename: f });
const run = code => vm.runInContext(code, ctx);

let failed = 0, passed = 0;
const check = (name, cond, extra = "") => { if (cond) passed++; else { failed++; console.error("FALLO: " + name + (extra ? " → " + extra : "")); } };

run(`globalThis.bus = { padState: { buttons: 0, stickX: 128, stickY: 128, cX: 128, cY: 128, l: 0, r: 0 } };
     globalThis.inp = new InputManager(bus);
     globalThis.L = {}; inp.attach({ addEventListener: (t, f) => { L[t] = f; } });
     globalThis.key = (t, code) => L[t]({ code, target: { tagName: "BODY" }, preventDefault() {} });`);
const S = () => run(`JSON.stringify(bus.padState)`), st = () => JSON.parse(S());

// Mando Xbox por defecto: A → A, X → B, stick izquierdo, LT analógico
pad.buttons[0].pressed = true; pad.buttons[0].value = 1;
run(`inp.poll()`); check("Xbox A → GameCube A", st().buttons === 0x0100, S());
pad.buttons[0].pressed = false; pad.buttons[0].value = 0;
pad.buttons[2].pressed = true; pad.buttons[2].value = 1;
run(`inp.poll()`); check("Xbox X → GameCube B", st().buttons === 0x0200, S());
pad.buttons[2].pressed = false; pad.buttons[2].value = 0;
pad.axes[0] = -1; pad.axes[1] = 1;
run(`inp.poll()`); check("stick izquierdo (izquierda y abajo)", st().stickX === 1 && st().stickY === 1, S());
pad.axes[0] = 0.1; pad.axes[1] = 0;
run(`inp.poll()`); check("zona muerta", st().stickX === 128, S());
pad.axes[0] = 0;
pad.buttons[6].value = 0.5;
run(`inp.poll()`); check("LT a medias: L analógico sin botón", st().l === 128 && !(st().buttons & 0x40), S());
pad.buttons[6].value = 1; pad.buttons[6].pressed = true;
run(`inp.poll()`); check("LT a fondo: L analógico + botón", st().l === 255 && (st().buttons & 0x40) !== 0, S());
pad.buttons[6].value = 0; pad.buttons[6].pressed = false;

// Teclado por defecto y reasignación
run(`key("keydown", "KeyZ"); inp.poll()`); check("tecla Z → A", st().buttons === 0x0100, S());
run(`key("keyup", "KeyZ"); inp.setControls({ keys: { A: ["KeyP"] }, pad: { A: ["b3"] } }); key("keydown", "KeyZ"); inp.poll()`);
check("Z ya no es A tras reasignar", st().buttons === 0, S());
run(`key("keyup", "KeyZ"); key("keydown", "KeyP"); inp.poll()`); check("P → A tras reasignar", st().buttons === 0x0100, S());
run(`key("keyup", "KeyP")`);
pad.buttons[3].pressed = true; pad.buttons[3].value = 1;
run(`inp.poll()`); check("Xbox Y → A tras reasignar", (st().buttons & 0x0100) !== 0, S());
check("lo no reasignado sigue por defecto", run(`inp.controls.keys.B.join()`) === "KeyX" && run(`inp.controls.pad.SUP.join()`) === "a1-");
run(`globalThis.__scan = inp.scanPad()`); check("scanPad detecta el botón pulsado", run(`__scan`) === "b3", run(`__scan`));
pad.buttons[3].pressed = false; pad.buttons[3].value = 0;
pad.axes[2] = 0.9; run(`globalThis.__scan = inp.scanPad()`); check("scanPad detecta un eje", run(`__scan`) === "a2+", run(`__scan`));
pad.axes[2] = 0;
check("nombres legibles", run(`keyName("ArrowUp") + "|" + padInputName("b7") + "|" + padInputName("a1-")`) === "↑|RT|Stick izq. ↑");
check("sin configuración guardada → zona muerta 0,15", run(`new InputManager(bus).controls.deadzone`) === 0.15 && run(`normalizeControls(null).deadzone`) === 0.15);
check("configuración inválida → por defecto", run(`normalizeControls({ keys: { A: [42] }, pad: { A: ["zz"] }, deadzone: 9 }).deadzone`) === 0.15 &&
  run(`normalizeControls({ keys: { A: [42] } }).keys.A.length`) === 0);

if (failed) { console.error(`${failed} fallidas, ${passed} OK`); process.exit(1); }
console.log(`Controles OK (${passed} pruebas)`);

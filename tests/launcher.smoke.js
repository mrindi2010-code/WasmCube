// Humo del launcher: ejecuta TODOS los scripts de index.html contra un DOM simulado con los IDs reales
// del HTML. Falla si el JS usa un id inexistente o lanza al arrancar.  node tests/launcher.smoke.js
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]));
const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map(m => m[1]);

const missing = new Set(), errors = [];
function el(id) {
  const listeners = {};
  const classes = new Set();
  return {
    id, value: "", checked: true, open: false, disabled: false, textContent: "", innerHTML: "", style: {}, files: [],
    width: 640, height: 480, tagName: "DIV",
    classList: { add: c => classes.add(c), remove: c => classes.delete(c), toggle: (c, on) => (on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c), contains: c => classes.has(c) },
    addEventListener: (t, f) => (listeners[t] = listeners[t] || []).push(f),
    _fire(t, e = {}) { (listeners[t] || []).forEach(f => f(Object.assign({ preventDefault() {}, target: this }, e))); },
    getContext: () => null, click() {}, focus() {}, requestFullscreen: () => Promise.resolve(),
    dataset: {}, children: [], setAttribute() {}, getAttribute: () => null, appendChild() {}, remove() {},
    querySelector: () => el("q"), querySelectorAll: () => [], get lastElementChild() { return el("q"); },
    set className(v) { classes.clear(); v.split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); }, get className() { return [...classes].join(" "); }
  };
}
const elements = {};
const document = {
  getElementById: id => { if (!ids.has(id)) { missing.add(id); return null; } return elements[id] || (elements[id] = el(id)); },
  createElement: () => el("tmp"), body: Object.assign(el("body"), { appendChild() {} }), documentElement: el("html"),
  addEventListener() {}, fullscreenElement: null, querySelector: () => null, querySelectorAll: () => []
};
const winListeners = {};
const window = {
  addEventListener: (t, f) => (winListeners[t] = winListeners[t] || []).push(f), showDirectoryPicker: undefined
};
const ctx = vm.createContext({
  console, performance, TextDecoder, TextEncoder, WebAssembly, Math, setTimeout, clearTimeout, Promise, Blob, URL, URLSearchParams, location: { search: "" }, fetch: () => Promise.reject(new Error("sin red")),
  document, window, navigator: { hardwareConcurrency: 4, deviceMemory: 4, getGamepads: () => [] },
  localStorage: { _s: {}, getItem(k) { return this._s[k] ?? null; }, setItem(k, v) { this._s[k] = String(v); } },
  indexedDB: { open() { const r = {}; setTimeout(() => r.onerror && r.onerror()); return r; } },
  requestAnimationFrame: () => 1, cancelAnimationFrame() {}
});
ctx.globalThis = ctx;

for (const s of scripts) {
  try { vm.runInContext(fs.readFileSync(path.join(root, s), "utf8"), ctx, { filename: s }); }
  catch (e) { errors.push(s + ": " + e.message); }
}
setTimeout(() => {
  // Simular interacciones de la interfaz que no requieren un juego cargado
  try {
    elements.advanced.open = true; elements.advanced._fire("toggle");
    elements.selPreset.value = "low"; elements.selPreset._fire("change");
    elements.selScale.value = "pixel"; elements.selScale._fire("change");
    elements.selFrameSkip.value = "2"; elements.selFrameSkip._fire("change");
    elements.btnMemRead._fire("click");
    winListeners.keydown.forEach(f => f({ code: "KeyZ", target: { tagName: "BODY" }, preventDefault() {} }));
    vm.runInContext("window.cubewasm.input.poll()", ctx);
    if (vm.runInContext("window.cubewasm.bus.padState.buttons", ctx) !== 0x0100) errors.push("tecla Z no mapea a A");
    winListeners.keydown.forEach(f => f({ code: "KeyW", target: { tagName: "INPUT" }, preventDefault() {} }));
    vm.runInContext("window.cubewasm.input.poll()", ctx);
    if (vm.runInContext("window.cubewasm.bus.padState.stickY", ctx) !== 128) errors.push("teclear en un input mueve el stick");
    if (!/Chromebook/.test(elements.chipPreset.textContent)) errors.push("el preset no se refleja: " + elements.chipPreset.textContent);
  } catch (e) { errors.push("interacciÃ³n: " + e.stack); }

  if (missing.size) errors.push("ids usados por el JS que no existen en index.html: " + [...missing].join(", "));
  console.log("Scripts cargados:", scripts.length, "â€¢ ids en HTML:", ids.size);
  console.log("Auto-test chip:", elements.chipSelfTest && elements.chipSelfTest.textContent);
  if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
  console.log("Launcher OK");
}, 300);


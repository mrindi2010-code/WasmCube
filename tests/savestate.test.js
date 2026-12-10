// Estados guardados: la Memory Card viaja dentro del estado y se recupera al cargarlo.  node tests/savestate.test.js
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const ctx = vm.createContext({ console, performance, TextDecoder, TextEncoder, WebAssembly, Math, Date, setTimeout,
  Blob, Response, CompressionStream, DecompressionStream });
for (const f of ["constants.js", "dsp.js", "exi.js", "bus.js", "cpu.js", "savestate.js"])
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "js", "core", f), "utf8"), ctx, { filename: f });
const run = c => vm.runInContext(c, ctx);
(async () => {
  await run(`(async () => {
    globalThis.bus = new GcBusBridge(); await bus.init(null); globalThis.cpu = new GekkoCPU(bus);
    globalThis.card = new Uint8Array(MC_SIZE).fill(0xFF); mcFormat(card, 0); bus.attachMemoryCard(card, () => {});
    globalThis.emu = { cpu, bus, gfx: { hw: null, afterStateLoad() {} }, disc: { boot: { gameId: "TEST01" } } };
    bus.write32(0x80001000, 0x12345678); card[0x6000] = 0xAB;
    globalThis.st = await createSavestate(emu);
  })()`);
  const r = await run(`(async () => {
    bus.write32(0x80001000, 0); card[0x6000] = 0xCD;
    const h = await loadSavestate(emu, st);
    return { ram: bus.read32(0x80001000) >>> 0, card: h.cardBytes && h.cardBytes[0x6000], len: h.cardBytes && h.cardBytes.length,
      same: bus.memCard.data === card };
  })()`);
  const ok = r.ram === 0x12345678 && r.card === 0xAB && r.len === run("MC_SIZE") && r.same;
  console.log(ok ? "Estados guardados OK (RAM y Memory Card)" : "FALLO estados guardados: " + JSON.stringify(r));
  process.exit(ok ? 0 : 1);
})();

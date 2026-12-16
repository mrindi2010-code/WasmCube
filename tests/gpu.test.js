// Prueba del pipeline GX: FIFO → CP/XF/BP → vértices → rasterizador → copia EFB→XFB.  node tests/gpu.test.js
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const ctx = vm.createContext({ console, performance, TextDecoder, WebAssembly, Math });
for (const f of ["constants.js", "dsp.js", "exi.js", "bus.js", "cpu.js", "jit.js", "texture.js", "gpu.js"]) vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "js", "core", f), "utf8"), ctx, { filename: f });
const run = c => vm.runInContext(c, ctx);

let failed = 0, passed = 0;
const check = (n, c, x = "") => { if (c) passed++; else { failed++; console.error("FALLO: " + n + (x ? " → " + x : "")); } };

(async () => {
  await run(`globalThis.bus = new GcBusBridge(); bus.init(null)`);
  run(`globalThis.cpu = new GekkoCPU(bus); globalThis.gx = new FlipperWebGL2(null, bus);`);

  const bytes = [];
  const u8 = v => bytes.push(v & 255);
  const u16 = v => { u8(v >>> 8); u8(v); };
  const u32 = v => { u8(v >>> 24); u8(v >>> 16); u8(v >>> 8); u8(v); };
  const f32 = v => { const b = new DataView(new ArrayBuffer(4)); b.setFloat32(0, v); u32(b.getUint32(0)); };
  const cp = (r, v) => { u8(0x08); u8(r); u32(v); };
  const xf = (addr, vals) => { u8(0x10); u32(((vals.length - 1) << 16) | addr); vals.forEach(f32); };
  const bp = v => { u8(0x61); u32(v); };

  cp(0x50, (1 << 9) | (1 << 13));                       // VCD: posición y color0 directos
  cp(0x70, 1 | (4 << 1) | (1 << 13) | (5 << 14));       // VAT0: XYZ f32, RGBA8888
  cp(0x30, 0);                                          // matriz de posición 0
  xf(0x0000, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);     // identidad 3×4
  xf(0x101A, [320, -240, 16777215, 342 + 320, 342 + 240, 16777215]); // viewport 640×480
  u8(0x10); u32((6 << 16) | 0x1020); [1, 0, 1, 0, -1, 0].forEach(f32); u32(1); // proyección ortográfica
  bp((0x4F << 24) | 0x00FF00);                         // clear A=0xFF? (A en bits 8-15), R=0
  bp((0x50 << 24) | 0x0000FF);                          // clear G=0 B=0xFF → azul
  bp((0x40 << 24) | 0x17);                              // ZMODE: test + update
  xf(0x1009, [0]); bytes.splice(bytes.length - 4, 4); u32(1);   // 1 canal de color
  u8(0x10); u32(0x100E); u32(1);                        // color0: material = color de vértice, sin iluminación
  u8(0x10); u32(0x1010); u32(1);                        // alfa0 igual
  bp((0x41 << 24) | 0x18);                              // PE: escribir color y alfa
  bp((0x28 << 24) | (0 << 7));                          // TEV etapa 0: canal color0, sin textura
  bp((0xF6 << 24) | 4); bp((0xF7 << 24) | 14);         // tabla de swap 0 = identidad (como GXInit)
  bp((0xF3 << 24) | (7 << 16) | (7 << 19));             // prueba alfa: siempre
  bp((0xC0 << 24) | 0xFFFA);                            // color = RASC (a=b=c=0, d=RASC)
  bp((0xC1 << 24) | (5 << 4) | (7 << 7) | (7 << 10) | (7 << 13)); // alfa = RASA
  const drawStart = bytes.length;
  u8(0x90); u16(3);                                     // TRIANGLES, VAT0, 3 vértices
  for (const [x, y] of [[-0.5, -0.5], [0.5, -0.5], [0, 0.5]]) { f32(x); f32(y); f32(0); u32(0xFF0000FF); }
  bp((0x49 << 24) | 0);                                 // copia: origen (0,0)
  bp((0x4A << 24) | (479 << 10) | 639);                 // 640×480
  bp((0x4B << 24) | (0x00400000 >>> 5));                // destino XFB 0x00400000
  bp((0x4D << 24) | 40);                                // stride 1280 B
  bp((0x48 << 24) | 0xBEEF);                            // token con interrupción
  bp((0x52 << 24) | (1 << 14) | (1 << 11));             // copiar a XFB + limpiar

  // Enviar por el write-gather pipe en dos tandas, cortando a mitad del comando de dibujo
  const cut = drawStart + 20;
  const send = (a, b) => { for (let i = a; i < b; i++) run(`bus.write8(0xCC008000, ${bytes[i]})`); run(`gx.processWgpFifo()`); };
  send(0, cut);
  check("comando incompleto conservado", run(`bus.gxWgpPos`) === cut - drawStart, "pos=" + run(`bus.gxWgpPos`));
  send(cut, bytes.length);
  check("FIFO consumido", run(`bus.gxWgpPos`) === 0);

  if (process.env.DBG) console.log(run(`JSON.stringify({tris: gx.trisTotal, ttf: gx.trisThisFrame, st: gx.drawState && {r: !!gx.drawState.raster, cull: gx.drawState.cull, nc: gx.drawState.numColorChans, S: [gx.drawState.S.x0,gx.drawState.S.y0,gx.drawState.S.x1,gx.drawState.S.y1]}, v: Array.from(gx._V.slice(0,12)).map(x=>+x.toFixed(2)), bp41: gx.bp[0x41], bp0: gx.bp[0]})`));
  check("triángulo dibujado", run(`gx.trisTotal`) === 1 && run(`gx.efbCopies`) === 1);
  const Y = (x, y) => run(`bus.mem8[0x00400000 + ${y} * 1280 + ${x} * 2]`);
  const red = ((66 * 255 + 128) >> 8) + 16, blue = ((25 * 255 + 128) >> 8) + 16; // Y de BT.601 para rojo puro y azul puro
  check("centro rojo (TEV = color de vértice)", Y(320, 260) === red, "Y=" + Y(320, 260));
  // La copia ocurre ANTES del clear (como en el hardware): la esquina conserva el color inicial del EFB
  const init = ((66 * 0x0A + 129 * 0x0D + 25 * 0x17 + 128) >> 8) + 16;
  check("esquina = EFB previo a la copia", Y(10, 10) === init && init !== blue, "Y=" + Y(10, 10) + " esperado " + init);
  check("XFB activo = última copia", run(`gx.getActiveXfbPhys()`) === 0x00400000);
  check("PE token", run(`bus.read16(0xCC00100E)`) === 0xBEEF);
  // psq_st/stfd escriben en 0xCC008000 y 0xCC008004: ambas mitades deben llegar al FIFO
  run(`bus.gxWgpPos = 0; bus.write32(0xCC008000, 0x11223344); bus.write32(0xCC008004, 0x55667788); bus.write8(0xCC008010, 0x99)`);
  check("toda la página 0xCC008xxx alimenta el FIFO", run(`bus.gxWgpPos`) === 9 && run(`bus.gxWgp[4]`) === 0x55 && run(`bus.gxWgp[8]`) === 0x99);
  run(`bus.gxWgpPos = 0`);
  check("EFB limpiado tras la copia", run(`gx.efb32[260 * 640 + 320]`) === run(`gx.clearColor`));

  // Niebla: A = 1.0 (flotante de 20 bits), B = mantisa 2^23 con exponente 1 → 1.0, C = 0.5, color 0x112233
  run(`gx.bp[0xEE] = 0x3F800; gx.bp[0xEF] = 0x800000; gx.bp[0xF0] = 1; gx.bp[0xF1] = (2 << 21) | 0x3F000; gx.bp[0xF2] = 0x112233`);
  check("parámetros de niebla", run(`JSON.stringify(gx.fogParams())`) === "[2,1,0.5,17,34,51]", run(`JSON.stringify(gx.fogParams())`));

  // Ajuste de rango de la niebla: centro (con +342) y 10 muestras u4.8 de 12 bits, dos por registro
  run(`gx.bp[0xE8] = (1 << 10) | 662; gx.bp[0xE9] = 256 | (512 << 12); gx.bp[0xED] = (384 << 12)`);
  check("ajuste de rango de la niebla", run(`JSON.stringify(gx.fogParams().slice(6))`) === "[662,1,2,0,0,0,0,0,0,0,1.5]", run(`JSON.stringify(gx.fogParams())`));
  run(`gx.bp[0xE8] = 0`);

  // Líneas y puntos (se ensanchan en pantalla según BP 0x22) y Z temprana
  bytes.length = 0;
  const draw = (cmd, verts, col) => { u8(cmd); u16(verts.length); for (const [x, y] of verts) { f32(x); f32(y); f32(0); u32(col); } };
  bp((0x40 << 24) | 0);                                 // sin Z
  bp((0x22 << 24) | (36 << 8) | 24);                    // línea de 4 px, punto de 6 px
  draw(0xA8, [[-0.5, 0], [0.5, 0]], 0x00FF00FF);        // LINES horizontal: y = 240, x = 160..480
  draw(0xB0, [[0.6, 0.2], [0.6, -0.2]], 0xFF0000FF);    // LINESTRIP vertical: x = 512, y = 192..288
  draw(0xB8, [[0, -0.5]], 0xFFFF00FF);                  // POINTS en (320, 360)
  send(0, bytes.length);
  const E = (x, y) => run(`gx.efb32[${y} * 640 + ${x}] & 0xFFFFFF`);
  check("línea horizontal de 4 px de alto", E(320, 238) === 0x00FF00 && E(320, 241) === 0x00FF00 && E(320, 237) !== 0x00FF00 && E(320, 242) !== 0x00FF00,
    [237, 238, 241, 242].map(y => E(320, y).toString(16)).join(","));
  check("tira de líneas vertical (se ensancha en X)", E(510, 240) === 0x0000FF && E(513, 240) === 0x0000FF && E(509, 240) !== 0x0000FF && E(514, 240) !== 0x0000FF, [500, 505, 509, 510, 513, 514, 520].map(x => E(x, 240).toString(16)).join(","));
  check("punto de 6 px", E(317, 360) === 0x00FFFF && E(322, 360) === 0x00FFFF && E(323, 360) !== 0x00FFFF && E(320, 356) !== 0x00FFFF);

  // Z temprana: con la prueba alfa siempre fallando, el píxel no pinta color pero sí escribe su Z (BP 0x43 bit 6)
  for (const early of [1, 0]) {
    bytes.length = 0;
    run(`gx.zbuf.fill(123)`);
    bp((0x40 << 24) | 0x1F);                            // Z: siempre, con escritura
    bp((0xF3 << 24) | (0 << 16) | (0 << 19));           // prueba alfa: nunca
    bp((0x43 << 24) | (early << 6));
    draw(0x90, [[-0.5, -0.5], [0.5, -0.5], [0, 0.5]], 0xFF00FFFF);
    send(0, bytes.length);
    const z = run(`gx.zbuf[260 * 640 + 320]`), c = E(320, 260);
    if (early) check("Z temprana escribe la Z aunque falle la prueba alfa", z > 16777000 && c !== 0xFF00FF, "z=" + z);
    else check("Z tardía no escribe la Z si falla la prueba alfa", z === 123 && c !== 0xFF00FF, "z=" + z);
  }

  // Acceso de la CPU al EFB (0x08000000 | tipo << 22 | y << 12 | x << 2): color 0xAARRGGBB y Z de 24 bits
  run(`gx.bp[0x43] = 0; gx.efb32[100 * 640 + 50] = 0x80332211; gx.zbuf[100 * 640 + 50] = 0x123456`);
  const pk = a => run(`bus.read32(${a}) >>> 0`);
  check("lectura de color del EFB por la CPU", pk(0xC8000000 + (100 << 12) + (50 << 2)) === 0xFF112233, pk(0xC8000000 + (100 << 12) + (50 << 2)).toString(16));
  check("lectura de Z del EFB por la CPU", pk(0xC8400000 + (100 << 12) + (50 << 2)) === 0x123456);
  run(`gx.bp[0x43] = 1`);
  check("alfa del EFB en RGBA6", pk(0xC8000000 + (100 << 12) + (50 << 2)) === 0x80112233);
  run(`bus.write32(0xC8000000 + (7 << 12) + (9 << 2), 0xFFAABBCC); bus.write32(0xC8400000 + (7 << 12) + (9 << 2), 0x00ABCDEF)`);
  check("escritura de color y Z del EFB por la CPU", run(`gx.efb32[7 * 640 + 9] >>> 0`) === 0xFFCCBBAA && run(`gx.zbuf[7 * 640 + 9]`) === 0xABCDEF);
  run(`gx.bp[0x43] = 0`);

  console.log(`${passed} pruebas GX OK, ${failed} fallidas`);
  process.exit(failed ? 1 : 0);
})();

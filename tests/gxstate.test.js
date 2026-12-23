// Atajos del GX que no deben cambiar la imagen: node tests/gxstate.test.js   (SEED=n)
//  1. Los decodificadores de texturas dan lo mismo que una versión ingenua, píxel a píxel (también sobre un búfer usado).
//  2. Saltarse escrituras repetidas de BP/XF y reutilizar el estado dibuja los mismos triángulos con el mismo estado que
//     rehacerlo todo en cada comando (con un WebGL simulado que recuerda el contenido de cada textura).
//  3. Paletas distintas en la misma TMEM dentro de un frame, texturas animadas y presentación de imágenes repetidas.
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const ctx = vm.createContext({ console, performance, TextDecoder, WebAssembly, Math });
for (const f of ["constants.js", "dsp.js", "exi.js", "bus.js", "cpu.js", "jit.js", "texture.js", "gpu.js", "gxgl.js"]) vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "js", "core", f), "utf8"), ctx, { filename: f });
const run = c => vm.runInContext(c, ctx);

let failed = 0, passed = 0;
const check = (n, c, x = "") => { if (c) passed++; else { failed++; console.error("FALLO: " + n + (x ? " → " + x : "")); } };
const mkRnd = seed => () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed >>> 8; };
const SEED = +(process.env.SEED || 7);
const hash = (a, h = 1) => { for (let i = 0; i < a.length; i++) { h = Math.imul(h ^ a[i], 0x01000193); h ^= h >>> 15; } return h; };

/* ---- 1. Texturas ---- */
function naive(mem, addr, w, h, fmt, tl) {
  const out = new Uint32Array(w * h), [bw, bh, bsz] = run("TEX_BLOCK")[fmt], u16 = o => (mem[o] << 8) | mem[o + 1];
  const x5 = v => (v << 3) | (v >> 2), x6 = v => (v << 2) | (v >> 4), rgba = (r, g, b, a) => ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
  const c565 = v => rgba(x5(v >> 11), x6((v >> 5) & 63), x5(v & 31), 255), ia8 = v => rgba(v & 255, v & 255, v & 255, v >> 8);
  const c5a3 = v => v & 0x8000 ? rgba(x5((v >> 10) & 31), x5((v >> 5) & 31), x5(v & 31), 255)
    : rgba(((v >> 8) & 15) * 17, ((v >> 4) & 15) * 17, (v & 15) * 17, ((v >> 12) << 5) | ((v >> 12) << 2) | (v >> 13));
  const pal = i => { const v = (tl.mem[tl.off + i * 2] << 8) | tl.mem[tl.off + i * 2 + 1]; return tl.fmt === 1 ? c565(v) : tl.fmt === 2 ? c5a3(v) : ia8(v); };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = addr + (Math.floor(y / bh) * Math.ceil(w / bw) + Math.floor(x / bw)) * bsz, i = x % bw, j = y % bh, n = j * bw + i;
    const b8 = mem[p + n], b4 = (mem[p + (n >> 1)] >> (n & 1 ? 0 : 4)) & 15, v = u16(p + n * 2);
    let c;
    if (fmt === 0) c = rgba(b4 * 17, b4 * 17, b4 * 17, b4 * 17);
    else if (fmt === 1) c = rgba(b8, b8, b8, b8);
    else if (fmt === 2) c = rgba((b8 & 15) * 17, (b8 & 15) * 17, (b8 & 15) * 17, (b8 >> 4) * 17);
    else if (fmt === 3) c = ia8(v); else if (fmt === 4) c = c565(v); else if (fmt === 5) c = c5a3(v);
    else if (fmt === 6) c = rgba(mem[p + n * 2 + 1], mem[p + n * 2 + 32], mem[p + n * 2 + 33], mem[p + n * 2]);
    else if (fmt === 8) c = pal(b4); else if (fmt === 9) c = pal(b8); else if (fmt === 10) c = pal(v & 0x3FFF);
    else {
      const s = p + ((j >> 2) * 2 + (i >> 2)) * 8, c0 = u16(s), c1 = u16(s + 2), k = (mem[s + 4 + (j & 3)] >> (6 - (i & 3) * 2)) & 3;
      const A = c565(c0), B = c565(c1), mix = f => rgba(f(A & 255, B & 255), f((A >> 8) & 255, (B >> 8) & 255), f((A >> 16) & 255, (B >> 16) & 255), 255);
      c = k === 0 ? A : k === 1 ? B : c0 > c1 ? mix(k === 2 ? (a, b) => Math.floor((2 * a + b) / 3) : (a, b) => Math.floor((a + 2 * b) / 3)) : k === 2 ? mix((a, b) => (a + b) >> 1) : 0;
    }
    out[y * w + x] = c;
  }
  return out;
}
function testTextures() {
  const rnd = mkRnd(SEED), mem = new Uint8Array(1 << 17), tm = new Uint8Array(1 << 16), decode = run("decodeGxTexture");
  for (let i = 0; i < mem.length; i++) mem[i] = rnd() & 255;
  for (let i = 0; i < tm.length; i++) tm[i] = rnd() & 255;
  for (const fmt of [0, 1, 2, 3, 4, 5, 6, 8, 9, 10, 14]) {
    let ok = true;
    for (const [w, h] of [[32, 32], [8, 4], [1, 1], [13, 7], [61, 30], [5, 17]]) for (let tf = 0; tf < 3; tf++) {
      const tl = { mem: tm, off: 512, fmt: tf }, ref = naive(mem, 64, w, h, fmt, tl), used = new Uint32Array(w * h).fill(0x12345678);
      const a = decode(mem, 64, w, h, fmt, tl), b = decode(mem, 64, w, h, fmt, tl, used);
      if (b !== used || a.some((v, i) => v !== ref[i]) || b.some((v, i) => v !== ref[i])) ok = false;
    }
    check("textura formato " + fmt, ok);
  }
  // Fin de la memoria a mitad de textura: lo que falta queda a cero aunque el búfer trajera otra imagen
  const cut = decode(mem, mem.length - 64, 16, 8, 1, null), re = decode(mem, mem.length - 64, 16, 8, 1, null, new Uint32Array(128).fill(9));
  check("textura cortada por el fin de la memoria", cut.every((v, i) => v === re[i]) && re[127] === 0);
}

/* ---- WebGL simulado: todo devuelve algo válido y las texturas recuerdan una suma de su contenido ---- */
function fakeGl() {
  let next = 0x100, unit = 0; const bound = [], count = {};
  const t = { count, getExtension: () => null, getParameter: () => 8192, getShaderParameter: () => true, getProgramParameter: () => true, getUniformLocation: () => ({}), checkFramebufferStatus: () => 1,
    FRAMEBUFFER_COMPLETE: 1, TEXTURE0: 0, activeTexture: u => { unit = u; }, bindTexture: (_, x) => { bound[unit] = x; },
    texSubImage2D: (_, l, x, y, w, h, f, ty, px) => { count.tex = (count.tex || 0) + 1; if (bound[unit] && px) bound[unit]["s" + l] = hash(px); } };
  for (const n of ["Texture", "Buffer", "Shader", "Program", "Framebuffer", "Renderbuffer", "VertexArray", "Sampler"]) t["create" + n] = () => { count[n] = (count[n] || 0) + 1; return {}; };
  return new Proxy(t, { get(o, n) { return n in o ? o[n] : (o[n] = /^[A-Z0-9_]+$/.test(n) ? next++ : () => { count[n] = (count[n] || 0) + 1; }); } });
}
async function makeGx() {
  ctx.fake = fakeGl();
  await run(`globalThis.bus = new GcBusBridge(); bus.init(null)`);
  const gx = run(`globalThis.gx = new FlipperWebGL2({ width: 640, height: 480, getContext: () => fake }, bus); gx.setRenderer("gpu"); gx`);
  return { gx, bus: ctx.bus, gl: ctx.fake };
}

/* ---- Lista de comandos aleatoria: materiales que se repiten enteros, como los reescribe el SDK ---- */
function commands(rnd, objs) {
  const out = []; let b = [];
  const u8 = v => b.push(v & 255), u16 = v => { u8(v >> 8); u8(v); }, u32 = v => { u16(v >>> 16); u16(v); }, end = () => { out.push(Uint8Array.from(b)); b = []; };
  const dv = new DataView(new ArrayBuffer(4)), f32 = v => { dv.setFloat32(0, v); u32(dv.getUint32(0)); }, R = n => rnd() % n, F = () => R(2001) / 1000 - 1;
  const cp = (r, v) => { u8(8); u8(r); u32(v); end(); }, bp = (r, v) => { u8(0x61); u32(((r << 24) | (v & 0xFFFFFF)) >>> 0); end(); };
  const xf = (a, v, w = f32) => { u8(0x10); u32(((v.length - 1) << 16) | a); v.forEach(w); end(); };
  cp(0x50, (1 << 9) | (1 << 13)); cp(0x60, 1); cp(0x70, 1 | (4 << 1) | (1 << 13) | (5 << 14) | (1 << 21) | (4 << 22));
  xf(0x101A, [320, -240, 16777215, 662, 582, 16777215]); xf(0x1020, [1, 0, 1, 0, -1, 0]); xf(0x1026, [1], u32); xf(0x1009, [1], u32); xf(0x103F, [1], u32); xf(0x1040, [5 << 7], u32);
  for (let i = 0; i < 8; i += 2) { bp(0xF6 + i, 4); bp(0xF7 + i, 14); }
  const mats = Array.from({ length: 10 }, () => ({ tex: R(8), cenv: [0xF8AF, 0x8AFF, 0xFFFA][R(3)] | (1 << 19), blend: [0x18, 0x19 | (4 << 8) | (5 << 5), 0x818][R(3)], alpha: R(3) ? 0x3F0000 : (4 << 16) | (7 << 19) | R(200),
    z: R(4) ? 0x17 : 7, early: R(4) === 0, konst: rnd() & 0xFF0FF, mat: rnd() * 256 >>> 0, fog: R(4) === 0, dst: R(8) === 0, ind: R(6) === 0, lit: R(2), stages: 1 + R(2) }));
  for (let o = 0; o < objs; o++) {
    const M = mats[R(3) ? o % 3 : R(10)];
    bp(0x00, ((M.stages - 1) << 10) | (R(3) << 14) | (M.ind ? 1 << 16 : 0)); bp(0xFE, 0x40); bp(0x43, M.early ? 0x40 : 0);
    bp(0x80, 5 | (1 << 4)); bp(0x88, 31 | (31 << 10) | ([4, 5, 6, 14, 1, 0, 2, 3][M.tex] << 20)); bp(0x94, (0x100000 + M.tex * 0x4000) >>> 5); bp(0x28, 0x40 | (0x40 << 12));
    for (let s = 0; s < M.stages; s++) { bp(0xC0 + s * 2, M.cenv); bp(0xC1 + s * 2, (4 << 4) | (7 << 7) | (7 << 10) | (7 << 13) | (1 << 19)); }
    bp(0x10, M.ind ? (7 << 4) | (1 << 9) : 0); bp(0x27, 0); bp(0x06, 300 | (1 << 22));
    bp(0xE0, M.konst | 0x800000); bp(0xE2, 100 | (R(2) << 12)); bp(0xF3, M.alpha); bp(0x40, M.z); bp(0x41, M.blend); bp(0x42, M.dst ? 0x140 : 0); bp(0x43, M.early ? 0x40 : 0);
    bp(0xEE, 0x3F000); bp(0xEF, 0x800000); bp(0xF0, 1); bp(0xF1, (M.fog ? 2 << 21 : 0) | 0x3E800); bp(0xF2, 0x8090A0);
    if (R(6) === 0) { const v = R(2) ? 7 : 1; bp(0x40, v); bp(0x40, M.z); }                    // cambia y vuelve sin dibujar
    if (R(5) === 0) bp(0x20, ((342 + R(50)) << 12) | 342); bp(0x21, (981 << 12) | 821);
    if (R(5) === 0) { bp(0x47, R(65536)); bp(0x30, R(256)); bp(0x4F, R(65536)); }
    if (R(12) === 0) { bp(0x49, R(100)); bp(0x4A, 31 | (63 << 10)); bp(0x4B, (0x100000 + R(2) * 0x4000) >>> 5); bp(0x4D, 8); bp(0x52, R(2) ? 4 << 4 : (4 << 4) | (1 << 11)); }
    xf(0x100C, [M.mat], u32); xf(0x100E, [M.lit ? 0x787 : 1, 1, 1, 1], u32); xf(0x60A, [F() > 0 ? 1 : 2, 0, 0]);
    if (R(2)) xf(0, [1, 0, 0, F(), 0, 1, 0, F(), 0, 0, 1, 0]);
    const line = R(15) === 0;
    if (line) bp(0x22, 24 | (36 << 8));
    u8(line ? 0xA8 : [0x90, 0x98, 0x80, 0xA0][R(4)]); u16(12);
    for (let i = 0; i < 12; i++) { f32(F()); f32(F()); f32(F() / 2); u32(rnd() * 256 >>> 0); f32(F()); f32(F()); }
    end();
  }
  bp(0x49, 0); bp(0x4A, (479 << 10) | 639); bp(0x4B, 0x400000 >>> 5); bp(0x4D, 40); bp(0x52, (1 << 14) | (1 << 11));
  return out;
}

/* Triángulos en orden, cada uno con una suma de sus vértices y de todo el estado con el que se pintó */
async function trace(slow) {
  const { gx, bus, gl } = await makeGx(), hw = gx.hw, rnd = mkRnd(SEED + 1), tris = [], keys = new Map();
  for (let i = 0; i < 0x20000; i++) bus.mem8[0x100000 + i] = rnd() & 255;
  hw.flush = (orig => function () { this._n = [this.nr, this.ni, this.nv]; return orig.call(this); })(hw.flush);
  hw.onFlush = (cur, n) => {
    // El programa provisional de las indirectas no cuenta; `multi` = lotes de varias pasadas, donde también importa el corte
    let st = keys.get(cur.args[0]); if (st === undefined) keys.set(cur.args[0], st = hash(Buffer.from(cur.args[0])));
    st = hash([cur.sc.x0, cur.sc.y0, cur.sc.x1, cur.sc.y1, cur.cull, cur.scOffX, cur.scOffY, cur.constA * 255, cur.zPre ? 1 : 0, cur.raw ? 1 : 0], st);
    st = hash(cur.K, hash(cur.R, st)); if (cur.raw) st = hash(gx.xf, st);
    if (cur.fog) st = hash(new Uint32Array(Float64Array.from(cur.fog).buffer), st); if (cur.IM) st = hash(new Uint32Array(Float32Array.from(cur.IM).buffer), st);
    for (let i = 0; i < cur.tex.length; i += 2) { const u = cur.tex[i + 1]; st = hash([cur.tex[i], u.gpuTex ? 77 : hw.glTexture(u).s0, u.ws, u.wt, u.lin, u.minF], st); }
    const F = cur.raw ? 28 : 36, W = new Uint32Array((cur.raw ? hw.rawVerts : hw.verts).buffer), v = i => W.subarray(i * F, i * F + F);
    for (let i = 0; i < n; i += 3) tris.push(hash(v(cur.raw ? hw.rawIdx[i + 2] : i + 2), hash(v(cur.raw ? hw.rawIdx[i + 1] : i + 1), hash(v(cur.raw ? hw.rawIdx[i] : i), st))));
    if (cur.zPre || cur.constA >= 0) tris.push(-1);
  };
  for (let f = 0; f < 4; f++) {
    for (let i = 0; i < 64; i++) bus.mem8[0x100000 + (rnd() % 0x20000)] ^= 0x55;
    for (const c of commands(rnd, 150)) {
      if (slow) { hw.flush(); gx.stateDirty = true; gx.snapOk = false; gx.texGen++; gx.cfgCache.clear(); hw.xfDirty = 0x1FFFF; }
      gx.runCommands(c, 0, c.length);
    }
  }
  return { tris, draws: hw.draws, gl };
}

(async () => {
  testTextures();

  const fast = await trace(false), slow = await trace(true);
  let i = 0; while (i < slow.tris.length && fast.tris[i] === slow.tris[i]) i++;
  check("mismos triángulos con el mismo estado", slow.tris.length > 1000 && i === slow.tris.length && fast.tris.length === i, `difieren en el ${i} de ${slow.tris.length} / ${fast.tris.length}`);
  check("menos lotes que rehaciendo todo", fast.draws <= slow.draws, fast.draws + " / " + slow.draws);

  // Paletas: dos cargas en la misma TMEM dentro del mismo frame
  const { gx, bus, gl } = await makeGx(), mem = bus.mem8, bp = (r, v) => gx.writeBp(((r << 24) | (v & 0xFFFFFF)) >>> 0);
  for (let k = 0; k < 32; k++) { mem[0x200000 + k] = 0x11; mem[0x210000 + k] = 0xFF; mem[0x220000 + k] = 0x55; }
  bp(0x88, 7 | (7 << 10) | (8 << 20)); bp(0x94, 0x200000 >>> 5); bp(0x98, 0);
  const pal = a => { bp(0x64, a >>> 5); bp(0x65, 1 << 10); gx.bindTexture(0); return gx.texUnits[0].data[0]; };
  const p1 = pal(0x210000), p2 = pal(0x220000), p3 = pal(0x210000);
  check("dos paletas en el mismo frame", p1 === 0xFFFFFFFF && p2 === 0x55555555 && p3 === p1, [p1, p2, p3].map(v => v.toString(16)).join());

  // Textura animada: mismo objeto de WebGL, contenido nuevo
  bp(0x88, 7 | (3 << 10) | (1 << 20)); bp(0x94, 0x230000 >>> 5);
  gx.bindTexture(0); const u = gx.texUnits[0], t1 = gx.hw.glTexture(u), s1 = t1.s0, made = gl.count.Texture;
  mem[0x230000] = 99; gx.frameNo++; gx.bindTexture(0); const t2 = gx.hw.glTexture(u);
  check("textura animada actualizada en su sitio", t1 === t2 && t2.s0 !== s1 && gl.count.Texture === made && u.data[0] === 0x63636363);

  // Imagen repetida: no se vuelve a pintar hasta que hay otra copia, o si la pide una captura
  const copy = () => { bp(0x4A, (479 << 10) | 639); bp(0x4B, 0x400000 >>> 5); bp(0x4D, 40); bp(0x52, 1 << 14); };
  const paint = () => { const n = gl.count.drawArrays | 0, ok = gx.renderFrame(true); return ok ? (gl.count.drawArrays | 0) - n : -1; };
  copy(); const a = [paint(), paint()]; copy(); a.push(paint(), paint()); gx.forcePresent = true; a.push(paint(), paint()); gx.canvas.width = 800; a.push(paint());
  check("solo se presenta lo que cambia", a.join() === "1,0,1,0,1,0,1", a.join());
  let n = 0; for (let k = 0; k < 45; k++) n += paint();
  check("redibujado de seguridad", n >= 2 && n <= 4, n);

  console.log(`${passed} pruebas del estado GX OK, ${failed} fallidas`);
  process.exit(failed ? 1 : 0);
})();

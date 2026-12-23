/* WasmCube — Flipper GX: procesador de comandos (FIFO + display lists), decodificador de vértices
 * (VCD/VAT, directo e indexado), XF (matrices, proyección, viewport, iluminación por vértice y generación
 * de coordenadas de textura), rasterizador por software con texturas, TEV, prueba alfa, Z y mezcla,
 * copias EFB→XFB y EFB→textura, y presentación del XFB por WebGL2.
 *
 * El rasterizador compila una función JavaScript por cada configuración distinta de TEV/mezcla/Z
 * (caché por clave), así el bucle por píxel no interpreta registros.
 *
 * Texturas indirectas y niebla solo en la GPU (gxgl.js). Pendiente: mipmaps en el renderizador por software (se usa siempre el nivel 0), líneas y puntos. */
"use strict";

const _f32 = new Float32Array(1), _u32 = new Uint32Array(_f32.buffer);
const COMP_SIZE = [1, 1, 2, 2, 4, 4, 4, 4];
const COL_SIZE = [2, 3, 4, 2, 3, 4, 4, 4];
/* Vértice transformado: 0 sx, 1 sy, 2 sz, 3 1/w, 4-7 color0 RGBA, 8-11 color1 RGBA, 12-35 (s,t,q)×8, 36-39 clip x,y,z,w */
const VS = 40, V_CLIP = 36, V_TEX = 12;
const ZMAX = 16777215;

function rdU16(m, o) { return (m[o] << 8) | m[o + 1]; }
function rdU32(m, o) { return ((m[o] << 24) | (m[o + 1] << 16) | (m[o + 2] << 8) | m[o + 3]) >>> 0; }
function rdComp(m, o, fmt) {
  switch (fmt) {
    case 0: return m[o];
    case 1: return (m[o] << 24) >> 24;
    case 2: return rdU16(m, o);
    case 3: return (rdU16(m, o) << 16) >> 16;
    default: _u32[0] = rdU32(m, o); return _f32[0];
  }
}
/* Color de vértice → out[k..k+3] = R,G,B,A (0-255) */
function rdColorTo(m, o, fmt, out, k) {
  let r, g, b, a = 255;
  switch (fmt) {
    case 0: { const v = rdU16(m, o); r = ((v >> 11) & 31) * 255 / 31; g = ((v >> 5) & 63) * 255 / 63; b = (v & 31) * 255 / 31; break; }
    case 1: case 2: r = m[o]; g = m[o + 1]; b = m[o + 2]; break;
    case 3: { const v = rdU16(m, o); r = ((v >> 12) & 15) * 17; g = ((v >> 8) & 15) * 17; b = ((v >> 4) & 15) * 17; a = (v & 15) * 17; break; }
    case 4: { const v = (m[o] << 16) | (m[o + 1] << 8) | m[o + 2]; r = ((v >> 18) & 63) * 255 / 63; g = ((v >> 12) & 63) * 255 / 63; b = ((v >> 6) & 63) * 255 / 63; a = (v & 63) * 255 / 63; break; }
    default: r = m[o]; g = m[o + 1]; b = m[o + 2]; a = m[o + 3];
  }
  out[k] = r; out[k + 1] = g; out[k + 2] = b; out[k + 3] = a;
}
function s11(v) { return ((v & 0x7FF) << 21) >> 21; }

/* Vértice compacto para la GPU (los vértices los transforma el vertex shader): RAW_FLOATS flotantes = RAW_BYTES bytes.
 *   flotantes 0-2 posición, 3-5 normal, 6-21 (s,t)×8;  bytes 88-95 color0/color1 RGBA (0-255),
 *   96 índice de la matriz de posición, 97-104 de las de textura, 105-107 ¿hay normal, color0, color1?, 108-111 libres.
 * Con un número par de flotantes cada vértice empieza en múltiplo de 8 bytes: los pares (s,t) que faltan se ponen
 * a cero con una sola escritura de 64 bits. */
const RAW_FLOATS = 28, RAW_BYTES = RAW_FLOATS * 4, RAW_COL = 88, RAW_PM = 96, RAW_FLAGS = 105;
/* Copia los atributos de _va (formato de la CPU) al formato compacto: solo si no se pudo compilar el decodificador */
function packRawVertex(va, vb, ub, b) {
  for (let k = 0; k < 6; k++) vb[b + k] = va[k];
  for (let k = 0; k < 16; k++) vb[b + 6 + k] = va[14 + k];
  const B = b * 4;
  for (let k = 0; k < 8; k++) ub[B + RAW_COL + k] = va[6 + k];
  for (let k = 0; k < 9; k++) ub[B + RAW_PM + k] = va[30 + k];
  for (let k = 0; k < 3; k++) ub[B + RAW_FLAGS + k] = va[39 + k];
}

/* ---- Muestreo de texturas (global: lo llaman las funciones de rasterizado generadas) ---- */
function gxWrap(x, n, mode) {
  if (mode === 1) { x %= n; return x < 0 ? x + n : x; }
  if (mode === 2) { const p = n * 2; x %= p; if (x < 0) x += p; return x < n ? x : p - 1 - x; }
  return x < 0 ? 0 : (x >= n ? n - 1 : x);
}
function gxSample(tx, s, t, T) {
  if (!tx) { T[0] = T[1] = T[2] = T[3] = 255; return; }
  const w = tx.w, h = tx.h, d = tx.data, mw = tx.mw, mh = tx.mh;
  if (!(s === s)) s = 0; if (!(t === t)) t = 0;                  // NaN
  if (tx.lin) {
    const fx = s * w - 0.5, fy = t * h - 0.5, x0 = Math.floor(fx), y0 = Math.floor(fy);
    const ax = ((fx - x0) * 256) | 0, ay = ((fy - y0) * 256) | 0;
    let xa, xb, ya, yb;
    if (mw >= 0) { xa = x0 & mw; xb = (x0 + 1) & mw; }
    else if (tx.ws === 0) { xa = x0 < 0 ? 0 : (x0 >= w ? w - 1 : x0); xb = x0 + 1 < 0 ? 0 : (x0 + 1 >= w ? w - 1 : x0 + 1); }
    else { xa = gxWrap(x0, w, tx.ws); xb = gxWrap(x0 + 1, w, tx.ws); }
    if (mh >= 0) { ya = (y0 & mh) * w; yb = ((y0 + 1) & mh) * w; }
    else if (tx.wt === 0) { ya = (y0 < 0 ? 0 : (y0 >= h ? h - 1 : y0)) * w; yb = (y0 + 1 < 0 ? 0 : (y0 + 1 >= h ? h - 1 : y0 + 1)) * w; }
    else { ya = gxWrap(y0, h, tx.wt) * w; yb = gxWrap(y0 + 1, h, tx.wt) * w; }
    const c00 = d[ya + xa], c10 = d[ya + xb], c01 = d[yb + xa], c11 = d[yb + xb];
    if (c00 === c10 && c00 === c01 && c00 === c11) {              // zona uniforme: sin mezcla
      T[0] = c00 & 255; T[1] = (c00 >>> 8) & 255; T[2] = (c00 >>> 16) & 255; T[3] = c00 >>> 24; return;
    }
    const w00 = (256 - ax) * (256 - ay), w10 = ax * (256 - ay), w01 = (256 - ax) * ay, w11 = ax * ay;
    T[0] = ((c00 & 255) * w00 + (c10 & 255) * w10 + (c01 & 255) * w01 + (c11 & 255) * w11) >>> 16;
    T[1] = (((c00 >>> 8) & 255) * w00 + ((c10 >>> 8) & 255) * w10 + ((c01 >>> 8) & 255) * w01 + ((c11 >>> 8) & 255) * w11) >>> 16;
    T[2] = (((c00 >>> 16) & 255) * w00 + ((c10 >>> 16) & 255) * w10 + ((c01 >>> 16) & 255) * w01 + ((c11 >>> 16) & 255) * w11) >>> 16;
    T[3] = ((c00 >>> 24) * w00 + (c10 >>> 24) * w10 + (c01 >>> 24) * w01 + (c11 >>> 24) * w11) >>> 16;
  } else {
    const xi = Math.floor(s * w), yi = Math.floor(t * h);
    const yy = mh >= 0 ? (yi & mh) : (tx.wt === 0 ? (yi < 0 ? 0 : (yi >= h ? h - 1 : yi)) : gxWrap(yi, h, tx.wt));
    const xx = mw >= 0 ? (xi & mw) : (tx.ws === 0 ? (xi < 0 ? 0 : (xi >= w ? w - 1 : xi)) : gxWrap(xi, w, tx.ws));
    const c = d[yy * w + xx];
    T[0] = c & 255; T[1] = (c >>> 8) & 255; T[2] = (c >>> 16) & 255; T[3] = c >>> 24;
  }
}

/* Vista flotante de 32 bits para leer flotantes empaquetados de los registros */
const GX_F32 = (() => { const f32 = new Float32Array(1); return { f32, u32: new Uint32Array(f32.buffer) }; })();

/* Registros BP de los que depende el estado de dibujo (prepareDrawState): etapas del TEV, texturas, indirectas, scissor,
 * Z, mezcla y niebla. Los demás (copias del EFB, color de borrado, tamaño de línea, escalas SU…) no obligan a cortar el
 * lote ni a rehacer el estado. 0x45, 0x47, 0x48, 0x52, 0x65, 0x66 y 0xE0-0xE7 tienen su propio tratamiento en writeBp. */
const BP_DRAW = new Uint8Array(256);
for (const [a, b] of [[0x00, 0x00], [0x06, 0x0E], [0x10, 0x21], [0x25, 0x2F], [0x40, 0x43], [0x59, 0x59], [0x80, 0xBF], [0xC0, 0xDF], [0xE8, 0xF3], [0xF6, 0xFD]])
  for (let r = a; r <= b; r++) BP_DRAW[r] = 1;
const BP_DRAW_LIST = [...BP_DRAW.keys()].filter(r => BP_DRAW[r] === 1);
/* Registros XF de los que depende: nº de canales, control de los canales y nº/tipo de coordenadas de textura.
 * Matrices, viewport, proyección, luces y materiales se leen al transformar cada vértice. */
const XF_DRAW_LIST = [0x1009, 0x100E, 0x100F, 0x1010, 0x1011, 0x103F, 0x1040, 0x1041, 0x1042, 0x1043, 0x1044, 0x1045, 0x1046, 0x1047];
const XF_DRAW = new Uint8Array(0x1100);
for (const a of XF_DRAW_LIST) XF_DRAW[a] = 1;

class FlipperWebGL2 {
  constructor(canvas, bus) {
    this.canvas = canvas; this.bus = bus; this.bus.gx = this;
    this.gl = canvas ? canvas.getContext("webgl2", {
      alpha: false, antialias: false, depth: false, stencil: false,
      preserveDrawingBuffer: false, desynchronized: true, powerPreference: "high-performance"
    }) : null;
    this.shadersOk = false;
    this.efbW = 640; this.efbH = 528;
    this.efb = new Uint8ClampedArray(this.efbW * this.efbH * 4);
    this.efb32 = new Uint32Array(this.efb.buffer);
    this.zbuf = new Float32Array(this.efbW * this.efbH);
    this.xf = new Uint32Array(0x1100); this.xfF = new Float32Array(this.xf.buffer);
    this.tmem = new Uint8Array(1024 * 1024);
    this.rasterCache = new Map();
    this.triBudget = Infinity; // triángulos por frame (tope de seguridad del preset; al superarlo faltan objetos)
    this.hw = null; this.renderMode = "soft"; this.cmp = null; this.xfbSig = 0;
    this.resetState();
    if (this.gl) this.initShaders();
    this.gpuName = this.detectGpuName();
    this.watchContext();
  }

  /* El navegador puede quitarle la GPU a la página (reinicio del driver, suspensión del portátil, falta de memoria de
   * vídeo). Sin preventDefault() no la devuelve nunca; al devolverla, todos los objetos de WebGL han desaparecido y hay
   * que crearlos de nuevo. onContext("lost" | "restored" | "failed") lo pone el emulador, que para y reanuda. */
  watchContext() {
    const c = this.canvas;
    this.glLost = false; this.onContext = null; this.lostMode = null; this.lostScale = 0;
    if (!this.gl || !c || !c.addEventListener) return;
    c.addEventListener("webglcontextlost", e => {
      e.preventDefault(); this.glLost = true;
      if (this.onContext) this.onContext("lost");
    });
    c.addEventListener("webglcontextrestored", () => {
      this.glLost = false;
      let ok = false;
      try { ok = this.rebuildGl(); } catch (e) { console.error("No se pudieron rehacer los gráficos:", e); }
      if (this.onContext) this.onContext(ok ? "restored" : "failed");
    });
  }
  /* Rehace shaders, texturas y renderizador tras recuperar la GPU. El EFB y las copias que solo vivían en ella se
   * pierden, igual que al cargar un estado: el juego los vuelve a dibujar en los siguientes frames. */
  rebuildGl() {
    const mode = this.lostMode || this.renderMode, scale = this.lostScale || (this.hw ? this.hw.S : 1), wasGpu = this.renderMode === "gpu";
    this.lostMode = null; this.lostScale = 0; this.shown = null;
    this.hw = null; this.renderMode = "soft"; this.drawState = null; this.stateDirty = true;
    this.peekCRows.fill(-1); this.peekZRows.fill(-1); this.copiesSinceShow = 1;
    for (const u of this.texUnits) u.gpuTex = null;
    if (wasGpu) this.efb32.fill(this.clearColor);              // la copia en RAM no se actualiza en modo GPU: es vieja
    this.initShaders();
    if (!this.shadersOk) return false;
    this.setRenderer(mode); this.setResScale(scale);
    return true;
  }

  /* Tras cargar un estado guardado: descarta todo lo derivado de los registros y de la RAM. */
  afterStateLoad() {
    this.layoutCache = new Map(); this.layoutByVat = new Array(8).fill(null); this.texCache = new Map(); this.texCacheBytes = 0;
    this.stateDirty = true; this.drawState = null; this.xfbInfo = null; this.dlDepth = 0;
    this.snapOk = false; this.texGen++; this.tmemGen++; this.shown = null;
    if (this.hw) { this.hw.nv = this.hw.nr = this.hw.ni = 0; this.hw.cur = null; this.hw.xfDirty = 0x1FFFF; this.hw.xfWords = this.xf; for (const d of [...this.hw.copies.keys()]) this.hw.dropCopy(d); }
  }

  resetState() {
    this.cp = new Uint32Array(256); this.bp = new Uint32Array(256); this.bpMask = 0xFFFFFF;
    this.xf.fill(0); this.tmem.fill(0);
    this.tevReg = new Int32Array(16); this.konst = new Int32Array(16);
    this.cmdLog = new Array(16); this.cmdLogI = 0; this.badOps = 0; this.firstBad = null;
    this.layoutCache = new Map(); this.layoutByVat = new Array(8).fill(null); this.texCache = new Map(); this.texCacheBytes = 0;
    this.clearColor = 0xFF170D0A >>> 0; this.clearZ = ZMAX;
    this.efbWrites = 0; this.efbPeeks = 0; this.peekCRows = new Float64Array(1024).fill(-1); this.peekZRows = new Float64Array(1024).fill(-1);
    this.efb32.fill(this.clearColor); this.zbuf.fill(ZMAX);
    this.gxDrawCount = 0; this.gxPrimCount = 0; this.trisThisFrame = 0; this.trisDropped = 0; this.trisTotal = 0;
    this.lastCopyAddr = 0; this.copiesSinceShow = 0; this.framesSinceUpload = 99; this.texCopies = 0;
    this.xfbInfo = null; this.frameNo = 1;
    this.efbCopies = 0; this.skipEvery = this.skipEvery || 0; this.skipRaster = false;
    this.presented = 0; this.xfbGen = new Map(); this.shownKey = -1; this.peStall = 0;
    this.shown = null; this.forcePresent = false;
    this.modeLabel = "WebGL2 640×480 (Listo)";
    this.dlDepth = 0;
    this.stateDirty = true; this.drawState = null; this.scOffX = 0; this.scOffY = 0;
    if (this.hw) this.hw.xfDirty = 0x1FFFF;                // la XF se ha puesto a cero sin pasar por writeXf
    // Evitar trabajo repetido entre dibujos: registros con los que se calculó drawState, configuraciones de TEV ya
    // descifradas y versiones de las texturas de la GPU/RAM (texGen) y de la TMEM (tmemGen, tlutHashes)
    this.snapOk = false; this.bpSnap = new Uint32Array(256); this.xfSnap = new Uint32Array(XF_DRAW_LIST.length); this.snapFrame = -1; this.snapTexGen = -1;
    this.cfgCache = new Map(); this.cfgRegs = new Uint32Array(96); this._tmpT = new Int32Array(4);
    this.texGen = (this.texGen | 0) + 1; this.tmemGen = (this.tmemGen | 0) + 1; this.tlutHashes = new Map(); this.tlutHashGen = -1;
    if (this.gpuVertices === undefined) this.gpuVertices = true;  // transformación e iluminación de vértices en la GPU (modo gpu)
    this.texUnits = Array.from({ length: 8 }, () => ({ w: 1, h: 1, data: new Uint32Array([0xFFFFFFFF]), ws: 0, wt: 0, lin: 0, mw: 0, mh: 0, minF: 0, minLod: 0, maxLod: 0, levels: null, ver: 0, memo: null }));
    this._va = new Float64Array(64); this._lit = new Float64Array(4);
    this._cvSrc = null; this._cv = null;                 // DataView del último buffer de comandos (drawPrimitive)
  }

  /* Renderizador del EFB: "gpu" (WebGL2, gxgl.js), "soft" (JavaScript) o "compare" (los dos a la vez;
   * manda el software y en cada frame se mide cuánto difiere la imagen de la GPU). */
  setRenderer(mode) {
    if (mode !== "gpu" && mode !== "compare") mode = "soft";
    if (this.glLost) { this.lostMode = mode; return this.renderMode; }      // se aplica al recuperar la GPU
    if (mode !== "soft" && !this.hw && this.gl && typeof GxHardware === "function") {
      const hw = new GxHardware(this.gl, this.efbW, this.efbH);
      if (hw.ok) { this.hw = hw; hw.xfWords = this.xf; } else this.hwError = hw.error;
    }
    if (!this.hw) mode = "soft";
    if (this.hw) {
      this.hw.flush();
      if (mode !== "gpu") for (const [dst, c] of [...this.hw.copies]) this.materializeCopy(dst, c);
      if (mode !== "soft") this.hw.uploadColor(this.efb);       // conserva lo que ya hay pintado
      if (this.renderMode === "gpu" && mode === "soft") this.hw.readColor(this.efb, 0, this.efbH);
      this.hw.restoreDefault();
    }
    this.renderMode = mode; this.stateDirty = true; this.snapOk = false; this.texGen++;
    this.cmp = mode === "compare" ? { frames: 0, bad: 0, last: 0, worst: 0, buf: new Uint8ClampedArray(this.efb.length) } : null;
    return mode;
  }
  get useHw() { return this.renderMode !== "soft" && this.hw !== null; }

  detectGpuName() {
    if (!this.gl) return "Sin WebGL2";
    try {
      const dbg = this.gl.getExtension("WEBGL_debug_renderer_info");
      if (dbg) return String(this.gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)).replace(/ANGLE \((.+)\)/, "$1").slice(0, 60);
    } catch { /* algunos navegadores lo bloquean */ }
    return this.gl.getParameter(this.gl.RENDERER) || "WebGL2";
  }

  compileProgram(vsSrc, fsSrc) {
    const gl = this.gl, comp = (t, s) => { const sh = gl.createShader(t); gl.shaderSource(sh, s); gl.compileShader(sh); return sh; };
    const p = gl.createProgram(); gl.attachShader(p, comp(gl.VERTEX_SHADER, vsSrc)); gl.attachShader(p, comp(gl.FRAGMENT_SHADER, fsSrc)); gl.linkProgram(p);
    return p;
  }

  /* El XFB está en RAM como YUYV (2 píxeles = 4 bytes). Se sube como textura RGBA (un texel = 2 píxeles)
   * y el shader reconstruye RGB con texelFetch, usando el tamaño real de la última copia al XFB. */
  initShaders() {
    const gl = this.gl;
    this.xfbProg = this.compileProgram(
      "#version 300 es\nconst vec2 P[4]=vec2[](vec2(-1,-1),vec2(1,-1),vec2(-1,1),vec2(1,1));const vec2 U[4]=vec2[](vec2(0,1),vec2(1,1),vec2(0,0),vec2(1,0));out vec2 vUv;void main(){gl_Position=vec4(P[gl_VertexID],0.0,1.0);vUv=U[gl_VertexID];}",
      "#version 300 es\nprecision highp float;uniform highp sampler2D uTex;uniform vec2 uSize;in vec2 vUv;out vec4 o;void main(){vec2 p=min(floor(vUv*uSize),uSize-1.0);vec4 t=texelFetch(uTex,ivec2(int(p.x)/2,int(p.y)),0);float Y=(mod(p.x,2.0)<0.5)?t.r:t.b;float y=(Y-0.0625)*1.16438356;float u=t.g-0.5;float v=t.a-0.5;o=vec4(clamp(vec3(y+1.596*v,y-0.3917*u-0.8129*v,y+2.0172*u),0.0,1.0),1.0);}"
    );
    this.uSize = gl.getUniformLocation(this.xfbProg, "uSize");
    this.rgbProg = this.compileProgram(
      "#version 300 es\nconst vec2 P[4]=vec2[](vec2(-1,-1),vec2(1,-1),vec2(-1,1),vec2(1,1));const vec2 U[4]=vec2[](vec2(0,1),vec2(1,1),vec2(0,0),vec2(1,0));out vec2 vUv;void main(){gl_Position=vec4(P[gl_VertexID],0.0,1.0);vUv=U[gl_VertexID];}",
      // XFB de la GPU (a la resolución interna): filtro bilineal al tamaño de la pantalla; si la imagen es mayor
      // que el lienzo se promedian 4 muestras (supermuestreo: bordes suaves). uNear = "píxeles nítidos".
      "#version 300 es\nprecision highp float;uniform highp sampler2D uTex;uniform vec2 uSize;uniform vec2 uTexSz;uniform vec2 uRatio;uniform int uNear;in vec2 vUv;out vec4 o;" +
      "void main(){if(uNear==1){vec2 p=min(floor(vUv*uSize),uSize-1.0);o=vec4(texelFetch(uTex,ivec2(p),0).rgb,1.0);return;}" +
      "vec2 c=vUv*uSize;vec2 lo=vec2(0.5),hi=uSize-0.5;" +
      "if(uRatio.x<=1.25&&uRatio.y<=1.25){o=vec4(texture(uTex,clamp(c,lo,hi)/uTexSz).rgb,1.0);return;}" +
      "vec2 d=uRatio*0.25;vec3 a=texture(uTex,clamp(c+vec2(-d.x,-d.y),lo,hi)/uTexSz).rgb+texture(uTex,clamp(c+vec2(d.x,-d.y),lo,hi)/uTexSz).rgb+" +
      "texture(uTex,clamp(c+vec2(-d.x,d.y),lo,hi)/uTexSz).rgb+texture(uTex,clamp(c+vec2(d.x,d.y),lo,hi)/uTexSz).rgb;o=vec4(a*0.25,1.0);}"
    );
    if (!gl.getProgramParameter(this.rgbProg, gl.LINK_STATUS)) this.rgbProg = null;
    this.uSizeRgb = this.rgbProg && gl.getUniformLocation(this.rgbProg, "uSize");
    if (this.rgbProg) { this.uTexSzRgb = gl.getUniformLocation(this.rgbProg, "uTexSz"); this.uRatioRgb = gl.getUniformLocation(this.rgbProg, "uRatio"); this.uNearRgb = gl.getUniformLocation(this.rgbProg, "uNear"); }
    this.xfbTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.xfbTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.texW = 360; this.texH = 576;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, this.texW, this.texH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.shadersOk = !!gl.getProgramParameter(this.xfbProg, gl.LINK_STATUS);
  }

  /* Cada campo de vídeo: si el VI muestra una imagen distinta de la del campo anterior (otro XFB o una copia
   * nueva en el mismo), cuenta como frame presentado. Es lo que se ve en la tele: como mucho 60 (50 en PAL). */
  onField() {
    const a = this.getActiveXfbPhys();
    if (!a) return;
    const key = a * 4096 + ((this.xfbGen.get(a) || 0) & 4095);
    if (key !== this.shownKey) { this.shownKey = key; this.presented++; }
  }

  /* ---------------- VI: framebuffer externo activo ---------------- */
  getActiveXfbPhys() {
    const vi = this.bus.regs.vi;
    const decode = (hi, lo) => {
      const reg = (((hi & 0xFFFF) << 16) | (lo & 0xFFFF)) >>> 0;
      // Bit 28 (POFF): dirección en páginas de 32 bytes; si no, dirección directa de 24 bits
      let addr = (reg & 0x10000000) ? ((reg & 0x00FFFFFF) << 5) : (reg & 0x00FFFFFF);
      addr = (addr & 0x01FFFFFF) >>> 0;
      return (addr > 0 && addr + 640 * 480 * 2 <= MEM1_SIZE) ? addr : 0;
    };
    return decode(vi[0x1C >> 1], vi[0x1E >> 1]) || decode(vi[0x24 >> 1], vi[0x26 >> 1]) || this.lastCopyAddr;
  }
  /* Geometría del XFB en `addr`: la de la última copia EFB→XFB si coincide; si no, 640×480. */
  xfbGeometry(addr) {
    const i = this.xfbInfo;
    if (i && i.addr === addr) return i;
    return { addr, w: 640, h: 480, stride: 1280 };
  }

  /* ---------------- Procesador de comandos ---------------- */
  /* Llamado por la CPU: consume el write-gather pipe y conserva un comando incompleto para la próxima vez. */
  processWgpFifo() {
    const bus = this.bus, end = bus.gxWgpPos;
    if (end === 0) return;
    const used = this.runCommands(bus.gxWgp, 0, end);
    if (used >= end) bus.gxWgpPos = 0;
    else if (used > 0) { bus.gxWgp.copyWithin(0, used, end); bus.gxWgpPos = end - used; }
    else if (end >= bus.gxWgp.length - 64) bus.gxWgpPos = 0; // basura que no avanza: descartar
  }

  /* Devuelve la posición del primer byte no consumido (inicio de un comando incompleto o `end`). */
  runCommands(m, pos, end) {
    while (pos < end) {
      const start = pos, cmd = m[pos++];
      if (cmd === 0x00 || cmd === 0x44 || cmd === 0x48) continue;           // NOP / métricas / invalidar caché de vértices
      if (cmd === 0x08) {                                                   // CP
        if (pos + 5 > end) return start;
        this.writeCp(m[pos], rdU32(m, pos + 1)); pos += 5; continue;
      }
      if (cmd === 0x10) {                                                   // XF
        if (pos + 4 > end) return start;
        const hdr = rdU32(m, pos), n = ((hdr >>> 16) & 0xF) + 1, addr = hdr & 0xFFFF;
        if (pos + 4 + n * 4 > end) return start;
        this.writeXfBlock(addr, m, pos + 4, n);
        pos += 4 + n * 4; continue;
      }
      if (cmd === 0x20 || cmd === 0x28 || cmd === 0x30 || cmd === 0x38) {   // XF indexado (matrices/luces)
        if (pos + 4 > end) return start;
        this.loadIndexedXf((cmd - 0x20) >> 3, rdU32(m, pos)); pos += 4; continue;
      }
      if (cmd === 0x40) {                                                   // llamar display list
        if (pos + 8 > end) return start;
        this.callDisplayList(rdU32(m, pos), rdU32(m, pos + 4)); pos += 8; continue;
      }
      if (cmd === 0x61) {                                                   // BP
        if (pos + 4 > end) return start;
        // Draw done (0x45) o token con interrupción (0x48) mientras la CPU no ha confirmado la anterior del PE: la FIFO
        // espera. En la consola la GPU va en paralelo y la CPU atiende cada una antes de que llegue la siguiente; aquí
        // la FIFO se procesa a ráfagas y las dos saltaban juntas. El manejador del token confirma con
        // PE_CTRL = PE_CTRL | 4, que reescribe también el bit de FINISH pendiente y lo borraba: el juego se quedaba
        // esperando el draw done para siempre (pantalla negra en Sunshine al terminar un vídeo).
        const reg = m[pos];
        // (con la FIFO casi llena no se espera: lo que no cupiera se perdería y desincronizaría todos los comandos)
        if ((reg === 0x45 || reg === 0x48) && m === this.bus.gxWgp && end < m.length - 65536 && this.pePending()) {
          if (++this.peStall < 4096) return start;                           // (tope por si la CPU no la atiende)
        }
        this.peStall = 0;
        this.writeBp(rdU32(m, pos)); pos += 4; continue;
      }
      if (cmd >= 0x80 && cmd < 0xC0) {                                      // primitivas
        if (pos + 2 > end) return start;
        const count = rdU16(m, pos), L = this.vertexLayout(cmd & 7);
        if (pos + 2 + count * L.size > end) return start;
        this.drawPrimitive((cmd >> 3) & 7, m, pos + 2, count, L);
        this.cmdLog[this.cmdLogI++ & 15] = start | (cmd << 24) >>> 0;
        pos += 2 + count * L.size; continue;
      }
      // opcode desconocido: se salta 1 byte para resincronizar (y se guarda un diagnóstico)
      this.badOps++;
      if (!this.firstBad) {
        const log = []; for (let k = 0; k < 16; k++) { const e = this.cmdLog[(this.cmdLogI + k) & 15]; if (e !== undefined) log.push(e); }
        this.firstBad = { cmd, at: start, inDl: m !== this.bus.gxWgp, prims: log.map(e => ({ op: (e >>> 24).toString(16), off: e & 0xFFFFFF })),
          bytes: Array.from(m.slice(Math.max(0, start - 48), start + 8), b => b.toString(16).padStart(2, "0")).join(" ") };
      }
    }
    return pos;
  }

  /* ¿Hay una interrupción del PE (token o draw done) levantada, habilitada y sin confirmar por la CPU? */
  pePending() {
    const r = this.bus.regs, c = r.pe[0x0A >> 1], mr = r.pi_intmr;
    return ((c & 0x5) === 0x5 && (mr & PI_INT.PE_TOKEN) !== 0) || ((c & 0xA) === 0xA && (mr & PI_INT.PE_FINISH) !== 0);
  }

  callDisplayList(addr, size) {
    const p = (addr & 0x01FFFFFF) >>> 0;
    if (this.dlDepth > 3 || size === 0 || p + size > MEM1_SIZE) return;
    this.dlDepth++;
    try { this.runCommands(this.bus.mem8, p, p + size); } finally { this.dlDepth--; }
  }

  writeCp(reg, val) {
    this.cp[reg] = val >>> 0;
    if (reg >= 0x50 && reg < 0xA0) this.layoutByVat.fill(null);  // VCD / VAT (layoutCache va por clave: se conserva)
  }
  /* Escribe `n` palabras de la XF desde m[pos]. Los juegos reenvían matrices, luces y materiales aunque no cambien:
   * solo una palabra distinta corta el lote de vértices crudos (que usa la XF al dibujarse) y marca su fila. */
  writeXfBlock(addr, m, pos, n) {
    const xf = this.xf, hw = this.hw;
    if (hw !== null && hw.multi) hw.flush();
    for (let i = 0; i < n; i++, addr++, pos += 4) {
      if (addr >= 0x1100) return;
      const val = ((m[pos] << 24) | (m[pos + 1] << 16) | (m[pos + 2] << 8) | m[pos + 3]) >>> 0;
      if (xf[addr] === val) continue;
      if (hw !== null) { if (hw.nr !== 0) hw.flush(); hw.xfDirty |= 1 << (addr >>> 8); }
      xf[addr] = val;
      if (XF_DRAW[addr] === 1) this.stateDirty = true;
    }
  }
  loadIndexedXf(n, v) {
    const idx = v >>> 16, size = ((v >>> 12) & 0xF) + 1, addr = v & 0xFFF;
    const base = (this.cp[0xAC + n] & 0x01FFFFFF) >>> 0, stride = this.cp[0xBC + n] & 0xFFFF;
    const src = base + idx * stride, mem = this.bus.mem8;
    if (src + size * 4 > MEM1_SIZE) return;
    this.writeXfBlock(addr, mem, src, size);
  }

  writeBp(v) {
    const hw = this.hw;
    // Lotes de varias pasadas (Z temprana, alfa constante): no se juntan con los dibujos siguientes, cambiaría el resultado
    if (hw !== null && hw.multi) hw.flush();
    const reg = v >>> 24; let val = v & 0xFFFFFF;
    if (reg === 0xFE) { this.bpMask = val; return; }                          // máscara para la siguiente escritura
    if (this.bpMask !== 0xFFFFFF) { val = (this.bp[reg] & ~this.bpMask) | (val & this.bpMask); this.bpMask = 0xFFFFFF; }
    if (BP_DRAW[reg] === 1) {
      // El SDK reescribe el material entero en cada objeto: si el valor es el mismo no hay nada que rehacer. Si cambia,
      // el lote pendiente se pinta en prepareDrawState (ya lleva capturado su estado), y solo si se vuelve a dibujar.
      if (this.bp[reg] !== val) { this.bp[reg] = val; this.stateDirty = true; }
      return;
    }
    this.bp[reg] = val;
    switch (reg) {
      case 0x45: if ((val & 0xFF) === 2) this.bus.peSignalFinish(); return;   // draw done
      case 0x47: this.bus.peSignalToken(val & 0xFFFF, false); return;          // token
      case 0x48: this.bus.peSignalToken(val & 0xFFFF, true); return;           // token + interrupción
      case 0x4F: this.clearColor = ((this.clearColor & 0x00FFFF00) | ((val & 0xFF00) << 16) | (val & 0xFF)) >>> 0; return; // A,R
      case 0x50: this.clearColor = ((this.clearColor & 0xFF0000FF) | ((val & 0xFF) << 16) | (val & 0xFF00)) >>> 0; return; // G,B
      case 0x51: this.clearZ = val & ZMAX; return;
      case 0x52: this.efbCopy(val); return;
      case 0x65: this.loadTlut(); this.texGen++; this.stateDirty = true; return;
      case 0x66: this.texGen++; this.stateDirty = true; return;                // invalidar la caché de texturas
    }
    if (reg >= 0xE0 && reg <= 0xE7) {                                          // registros de color del TEV / constantes
      const i = ((reg - 0xE0) >> 1) * 4, konst = (val >>> 23) & 1, lo = s11(val), hi = s11(val >>> 12);
      const dst = konst ? this.konst : this.tevReg, a = i + (reg & 1 ? 2 : 0), b = i + (reg & 1 ? 1 : 3);
      const va = konst ? val & 255 : lo, vb = konst ? (val >>> 12) & 255 : hi;
      if (dst[a] === va && dst[b] === vb) return;
      if (hw !== null && (hw.nv || hw.ni)) hw.flush();                         // el lote pendiente los lee al dibujarse
      dst[a] = va; dst[b] = vb;                                                // valores leídos en vivo: no recompila
    }
  }

  /* BP 0x64/0x65: copia una paleta de RAM a la TMEM. */
  loadTlut() {
    const src = ((this.bp[0x64] & 0x1FFFFF) << 5) & 0x01FFFFFF, dst = (this.bp[0x65] & 0x3FF) << 9;
    const len = ((this.bp[0x65] >>> 10) & 0x7FF) * 32, mem = this.bus.mem8;
    if (!mem || !len) return;
    const n = Math.min(len, MEM1_SIZE - src, this.tmem.length - dst);
    if (n > 0) { this.tmem.set(mem.subarray(src, src + n), dst); this.tmemGen++; }
  }

  /* ---------------- Vértices ---------------- */
  vertexLayout(vat) {
    const cached = this.layoutByVat[vat];
    if (cached !== null) return cached;
    return (this.layoutByVat[vat] = this.buildLayout(vat));
  }
  buildLayout(vat) {
    const lo = this.cp[0x50], hi = this.cp[0x60], A = this.cp[0x70 + vat], B = this.cp[0x80 + vat], C = this.cp[0x90 + vat];
    const key = vat + ":" + lo + ":" + hi + ":" + A + ":" + B + ":" + C;
    let L = this.layoutCache.get(key);
    if (L) return L;
    let off = 0;
    L = { size: 0, pmidx: -1, tmidx: [-1, -1, -1, -1, -1, -1, -1, -1], posMode: 0, posOff: 0, posCnt: 3, posFmt: 0, posScale: 1,
          nrmMode: 0, nrmOff: 0, nrmFmt: 0, nrmScale: 1, nrmNbt: 0, nrmIdx3: 0,
          colMode: [0, 0], colOff: [0, 0], colFmt: [5, 5], tex: [] };
    if (lo & 1) { L.pmidx = off; off++; }
    for (let t = 0; t < 8; t++) if (lo & (2 << t)) { L.tmidx[t] = off; off++; }   // índices de matriz de textura
    L.posMode = (lo >>> 9) & 3; L.posOff = off;
    L.posCnt = (A & 1) ? 3 : 2; L.posFmt = (A >>> 1) & 7;
    L.posScale = L.posFmt >= 4 ? 1 : 1 / (1 << ((A >>> 4) & 31));
    off += L.posMode === 1 ? L.posCnt * COMP_SIZE[L.posFmt] : (L.posMode === 2 ? 1 : (L.posMode === 3 ? 2 : 0));
    const nm = (lo >>> 11) & 3, nbt = (A >>> 9) & 1, nfmt = (A >>> 10) & 7, idx3 = (A >>> 31) & 1;
    L.nrmMode = nm; L.nrmOff = off; L.nrmFmt = nfmt; L.nrmNbt = nbt; L.nrmIdx3 = idx3;
    L.nrmScale = nfmt === 1 || nfmt === 0 ? 1 / 64 : (nfmt === 3 || nfmt === 2 ? 1 / 16384 : 1);
    if (nm === 1) off += (nbt ? 9 : 3) * COMP_SIZE[nfmt];
    else if (nm >= 2) off += (nbt && idx3 ? 3 : 1) * (nm === 2 ? 1 : 2);
    for (let c = 0; c < 2; c++) {
      const cm = (lo >>> (13 + c * 2)) & 3, cfmt = (A >>> (14 + c * 4)) & 7;
      L.colMode[c] = cm; L.colOff[c] = off; L.colFmt[c] = cfmt;
      off += cm === 1 ? COL_SIZE[cfmt] : (cm === 2 ? 1 : (cm === 3 ? 2 : 0));
    }
    const texFmt = [
      [(A >>> 21) & 1, (A >>> 22) & 7, (A >>> 25) & 31], [B & 1, (B >>> 1) & 7, (B >>> 4) & 31], [(B >>> 9) & 1, (B >>> 10) & 7, (B >>> 13) & 31],
      [(B >>> 18) & 1, (B >>> 19) & 7, (B >>> 22) & 31], [(B >>> 27) & 1, (B >>> 28) & 7, C & 31], [(C >>> 5) & 1, (C >>> 6) & 7, (C >>> 9) & 31],
      [(C >>> 14) & 1, (C >>> 15) & 7, (C >>> 18) & 31], [(C >>> 23) & 1, (C >>> 24) & 7, (C >>> 27) & 31]
    ];
    for (let t = 0; t < 8; t++) {
      const tm = (hi >>> (t * 2)) & 3, [cnt, fmt, sh] = texFmt[t];
      L.tex.push({ mode: tm, off, cnt: cnt ? 2 : 1, fmt, scale: fmt >= 4 ? 1 : 1 / (1 << sh) });
      off += tm === 1 ? (cnt ? 2 : 1) * COMP_SIZE[fmt] : (tm === 2 ? 1 : (tm === 3 ? 2 : 0));
    }
    L.size = off;
    L.decode = this.compileDecoder(L);
    if (this.layoutCache.size > 4096) this.layoutCache.clear();
    this.layoutCache.set(key, L);
    return L;
  }

  /* Genera un decodificador especializado para este formato de vértice (mismo resultado que decodeVertex).
   * raw = false: atributos en _va (Float64Array, lo usa la transformación en la CPU).
   * raw = true: vértice compacto para la GPU (RAW_BYTES bytes, ver gxgl.js): posición, normal y coordenadas de
   * textura en coma flotante y colores, índices de matriz y banderas en bytes. Con ~100 000 vértices por campo en RE4
   * los 176 bytes de antes eran 17 MB por campo para bufferData; así son 11. */
  compileDecoder(L, raw = false) {
    const S = [];
    // Destino de cada atributo: flotantes en va[b+k], bytes en ub[B+k] (B = b*4) en el formato compacto
    const NRM = 3, TEX = raw ? 6 : 14, col = c => raw ? `ub,B+${RAW_COL + c * 4}` : `va,b+${6 + c * 4}`;
    const by = k => raw ? `ub[B+${k}]` : `va[b+${k}]`, FL = raw ? RAW_FLAGS : 39, PM = raw ? RAW_PM : 30;
    // En el formato compacto (el de la GPU, el caliente) los componentes de 16 y 32 bits se leen con DataView
    // big-endian: md es el del buffer de comandos m (mem8 o el gather pipe) y dv el de MEM1 (mem). V8 los deja en
    // una carga y un bswap; antes eran dos lecturas de byte con desplazamientos, y los float una llamada a rdComp.
    const DV = src => src === "m" ? "md" : "dv";
    const rd = (src, p, fmt) => {
      switch (fmt) {
        case 0: return `${src}[${p}]`;
        case 1: return `(${src}[${p}]<<24>>24)`;
        case 2: return raw ? `${DV(src)}.getUint16(${p})` : `(${src}[${p}]<<8|${src}[${p}+1])`;
        case 3: return raw ? `${DV(src)}.getInt16(${p})` : `((${src}[${p}]<<24|${src}[${p}+1]<<16)>>16)`;
        default: return raw ? `${DV(src)}.getFloat32(${p})` : `rdComp(${src},${p},4)`;
      }
    };
    const idxExpr = (mode, off) => mode === 2 ? `m[o+${off}]` : raw ? `md.getUint16(o+${off})` : `(m[o+${off}]<<8|m[o+${off + 1}])`;
    // Bases y pasos de los arrays indexados: se leen una vez por llamada (no cambian dentro de una primitiva)
    const used = new Set();
    const arr = (n, mode, off) => { used.add(n); return `(aB${n}+${idxExpr(mode, off)}*aS${n})>>>0`; };
    const sc = v => v === 1 ? "" : "*" + v;
    S.push(raw ? "let a=0,p=0;const B=b<<2;" : "let a=0,p=0;");
    // posición
    // Índices de matriz constantes (vienen de CP 0x30/0x40) en el formato compacto: tres palabras de 32 bits por
    // vértice en vez de 12 bytes sueltos; las banderas de normal y colores van en la tercera.
    const constIdx = raw && L.pmidx < 0 && L.tmidx.every(x => x < 0);
    if (constIdx) S.push("uw[b+24]=w0;uw[b+25]=w1;uw[b+26]=w2;");
    if (!L.posMode) S.push("va[b+0]=va[b+1]=va[b+2]=0;");
    else {
      const cs = COMP_SIZE[L.posFmt], ps = sc(L.posScale);
      if (L.posMode === 1) {
        S.push(`va[b+0]=${rd("m", `o+${L.posOff}`, L.posFmt)}${ps};va[b+1]=${rd("m", `o+${L.posOff + cs}`, L.posFmt)}${ps};`);
        S.push(L.posCnt === 3 ? `va[b+2]=${rd("m", `o+${L.posOff + 2 * cs}`, L.posFmt)}${ps};` : "va[b+2]=0;");
      } else {
        S.push(`a=${arr(0, L.posMode, L.posOff)};if(a+${cs * 3}<=${MEM1_SIZE}){va[b+0]=${rd("mem", "a", L.posFmt)}${ps};va[b+1]=${rd("mem", `a+${cs}`, L.posFmt)}${ps};` +
          (L.posCnt === 3 ? `va[b+2]=${rd("mem", `a+${2 * cs}`, L.posFmt)}${ps};` : "va[b+2]=0;") + "}else va[b+0]=va[b+1]=va[b+2]=0;");
      }
    }
    // normal
    const yes = constIdx ? "" : `${by(FL)}=1;`, no = constIdx ? (L.nrmMode ? `ub[B+${FL}]=0;` : "") : `${by(FL)}=0;`;
    if (!L.nrmMode) S.push(no);
    else {
      const cs = COMP_SIZE[L.nrmFmt], ns = sc(L.nrmScale);
      if (L.nrmMode === 1) S.push(`va[b+${NRM}]=${rd("m", `o+${L.nrmOff}`, L.nrmFmt)}${ns};va[b+${NRM + 1}]=${rd("m", `o+${L.nrmOff + cs}`, L.nrmFmt)}${ns};va[b+${NRM + 2}]=${rd("m", `o+${L.nrmOff + 2 * cs}`, L.nrmFmt)}${ns};${yes}`);
      else S.push(`a=${arr(1, L.nrmMode, L.nrmOff)};if(a+${cs * 3}<=${MEM1_SIZE}){va[b+${NRM}]=${rd("mem", "a", L.nrmFmt)}${ns};va[b+${NRM + 1}]=${rd("mem", `a+${cs}`, L.nrmFmt)}${ns};va[b+${NRM + 2}]=${rd("mem", `a+${2 * cs}`, L.nrmFmt)}${ns};${yes}}else{${no}}`);
    }
    // colores
    for (let c = 0; c < 2; c++) {
      const mode = L.colMode[c], fmt = L.colFmt[c], w = raw ? "ub" : "va", k = raw ? `B+${RAW_COL + c * 4}` : `b+${6 + c * 4}`;
      // En el formato compacto RGB8/RGBX8/RGBA8 se copian con una sola escritura de 32 bits (R en el byte bajo)
      // Desde MEM1 (índice comprobado con a+4 ≤ MEM1_SIZE) con una lectura little-endian de 32 bits: el byte de R
      // queda abajo, igual que en el formato compacto. Desde el buffer de comandos, byte a byte (un RGB8 directo al
      // final de m no tiene un cuarto byte detrás)
      const word = (src, p) => src === "mem" ? (fmt === 1 || fmt === 2 ? `uw[b+${(RAW_COL >> 2) + c}]=dv.getUint32(${p},true)|0xFF000000;`
        : `uw[b+${(RAW_COL >> 2) + c}]=dv.getUint32(${p},true);`)
        : fmt === 1 || fmt === 2 ? `uw[b+${(RAW_COL >> 2) + c}]=${src}[${p}]|${src}[${p}+1]<<8|${src}[${p}+2]<<16|0xFF000000;`
        : `uw[b+${(RAW_COL >> 2) + c}]=${src}[${p}]|${src}[${p}+1]<<8|${src}[${p}+2]<<16|${src}[${p}+3]<<24;`;
      const rdc = (src, p) => raw && fmt !== 0 && fmt !== 3 && fmt !== 4 ? word(src, p) : `rdColorTo(${src},${p},${fmt},${col(c)});`;
      const white = raw ? `uw[b+${(RAW_COL >> 2) + c}]=-1;` : `${w}[${k}]=${w}[${k}+1]=${w}[${k}+2]=${w}[${k}+3]=255;`;
      if (!constIdx) S.push(`${by(FL + 1 + c)}=${mode ? 1 : 0};`);
      if (mode === 1) S.push(rdc("m", `o+${L.colOff[c]}`));
      else if (mode >= 2) S.push(`a=${arr(2 + c, mode, L.colOff[c])};if(a+4<=${MEM1_SIZE})${rdc("mem", "a")}else ${white}`);
      else S.push(white);
    }
    // coordenadas de textura
    for (let t = 0; t < 8; t++) {
      const T = L.tex[t], k = TEX + t * 2;
      // Sin esta coordenada: (0,0); en el formato compacto con una escritura de 64 bits (b es par)
      const zero = raw ? `vd[(b>>1)+${k >> 1}]=0;` : `va[b+${k}]=va[b+${k + 1}]=0;`;
      if (!T.mode) { S.push(zero); continue; }
      const cs = COMP_SIZE[T.fmt], ts = sc(T.scale);
      if (T.mode === 1) S.push(`va[b+${k}]=${rd("m", `o+${T.off}`, T.fmt)}${ts};va[b+${k + 1}]=${T.cnt === 2 ? rd("m", `o+${T.off + cs}`, T.fmt) + ts : "0"};`);
      else S.push(`a=${arr(4 + t, T.mode, T.off)};if(a+${cs * T.cnt}<=${MEM1_SIZE}){va[b+${k}]=${rd("mem", "a", T.fmt)}${ts};` +
        (T.cnt === 2 ? `va[b+${k + 1}]=${rd("mem", `a+${cs}`, T.fmt)}${ts};` : `va[b+${k + 1}]=0;`) + `}else ${zero}`);
    }
    // índices de matriz
    if (!constIdx) {
      S.push(`${by(PM)}=${L.pmidx >= 0 ? `m[o+${L.pmidx}]` : "(mA&0x3F)"};`);
      for (let t = 0; t < 8; t++) S.push(`${by(PM + 1 + t)}=${L.tmidx[t] >= 0 ? `m[o+${L.tmidx[t]}]` : (t < 4 ? `(mA>>>${6 + t * 6})&0x3F` : `(mB>>>${(t - 4) * 6})&0x3F`)};`);
    }
    // Decodifica `cnt` vértices seguidos (o += tamaño del vértice, b += paso en el destino) en una sola llamada
    const H = ["const cp=g.cp,mA=cp[0x30],mB=cp[0x40];"];
    if (constIdx) H.push("const w0=(mA&63)|((mA>>>6)&63)<<8|((mA>>>12)&63)<<16|((mA>>>18)&63)<<24," +
      "w1=((mA>>>24)&63)|(mB&63)<<8|((mB>>>6)&63)<<16|((mB>>>12)&63)<<24," +
      `w2=((mB>>>18)&63)|${(L.nrmMode ? 1 << 8 : 0) | (L.colMode[0] ? 1 << 16 : 0) | (L.colMode[1] ? 1 << 24 : 0)};`);
    for (const n of used) H.push(`const aB${n}=cp[${0xA0 + n}]&0x01FFFFFF,aS${n}=cp[${0xB0 + n}]&0xFFFF;`);
    const body = H.join("\n") + `\nfor(let k=0;k<cnt;k++,o+=${L.size},b+=st){\n` + S.join("\n") + "\n}";
    try { return new Function("g", "m", "o", "va", "mem", "b", "cnt", "st", "ub", "uw", "vd", "md", "dv", body + "\n//# sourceURL=gx-vertex-decoder.js"); }
    catch (e) { console.warn("GX: decodificador de vértices", e); return null; }
  }

  arrayAddr(n, idx) { return ((this.cp[0xA0 + n] & 0x01FFFFFF) + idx * (this.cp[0xB0 + n] & 0xFFFF)) >>> 0; }

  /* Lee los atributos crudos de un vértice en this._va:
   * 0-2 posición, 3-5 normal, 6-9 color0, 10-13 color1, 14-29 (s,t)×8, 30 índice de matriz de posición,
   * 31-38 índices de matriz de textura, 39 hay normal, 40 hay color0, 41 hay color1 */
  decodeVertex(m, o, L) {
    const va = this._va, mem = this.bus.mem8;
    va[0] = va[1] = va[2] = 0;
    if (L.posMode === 1) {
      const cs = COMP_SIZE[L.posFmt], p = o + L.posOff;
      va[0] = rdComp(m, p, L.posFmt) * L.posScale; va[1] = rdComp(m, p + cs, L.posFmt) * L.posScale;
      if (L.posCnt === 3) va[2] = rdComp(m, p + cs * 2, L.posFmt) * L.posScale;
    } else if (L.posMode >= 2) {
      const idx = L.posMode === 2 ? m[o + L.posOff] : rdU16(m, o + L.posOff);
      const a = this.arrayAddr(0, idx), cs = COMP_SIZE[L.posFmt];
      if (a + cs * 3 <= MEM1_SIZE) {
        va[0] = rdComp(mem, a, L.posFmt) * L.posScale; va[1] = rdComp(mem, a + cs, L.posFmt) * L.posScale;
        if (L.posCnt === 3) va[2] = rdComp(mem, a + cs * 2, L.posFmt) * L.posScale;
      }
    }
    va[39] = 0;
    if (L.nrmMode) {
      const cs = COMP_SIZE[L.nrmFmt];
      let src = m, p = o + L.nrmOff;
      if (L.nrmMode >= 2) { const idx = L.nrmMode === 2 ? m[p] : rdU16(m, p); src = mem; p = this.arrayAddr(1, idx); }
      if (p + cs * 3 <= src.length) {
        va[3] = rdComp(src, p, L.nrmFmt) * L.nrmScale; va[4] = rdComp(src, p + cs, L.nrmFmt) * L.nrmScale; va[5] = rdComp(src, p + cs * 2, L.nrmFmt) * L.nrmScale;
        va[39] = 1;
      }
    }
    for (let c = 0; c < 2; c++) {
      const k = 6 + c * 4, mode = L.colMode[c];
      va[40 + c] = mode ? 1 : 0;
      if (mode === 1) rdColorTo(m, o + L.colOff[c], L.colFmt[c], va, k);
      else if (mode >= 2) {
        const idx = mode === 2 ? m[o + L.colOff[c]] : rdU16(m, o + L.colOff[c]), a = this.arrayAddr(2 + c, idx);
        if (a + 4 <= MEM1_SIZE) rdColorTo(mem, a, L.colFmt[c], va, k); else va[k] = va[k + 1] = va[k + 2] = va[k + 3] = 255;
      } else va[k] = va[k + 1] = va[k + 2] = va[k + 3] = 255;
    }
    for (let t = 0; t < 8; t++) {
      const T = L.tex[t], k = 14 + t * 2;
      va[k] = va[k + 1] = 0;
      if (!T.mode) continue;
      const cs = COMP_SIZE[T.fmt];
      let src = m, p = o + T.off;
      if (T.mode >= 2) { const idx = T.mode === 2 ? m[p] : rdU16(m, p); src = mem; p = this.arrayAddr(4 + t, idx); }
      if (p + cs * T.cnt > src.length) continue;
      va[k] = rdComp(src, p, T.fmt) * T.scale;
      if (T.cnt === 2) va[k + 1] = rdComp(src, p + cs, T.fmt) * T.scale;
    }
    const mA = this.cp[0x30], mB = this.cp[0x40];
    va[30] = L.pmidx >= 0 ? m[o + L.pmidx] : (mA & 0x3F);
    for (let t = 0; t < 8; t++) {
      va[31 + t] = L.tmidx[t] >= 0 ? m[o + L.tmidx[t]] : (t < 4 ? (mA >>> (6 + t * 6)) & 0x3F : (mB >>> ((t - 4) * 6)) & 0x3F);
    }
  }

  /* Transforma el vértice decodificado: posición, proyección, canales de color (iluminación) y texgen. */
  transformVertex(V, base) {
    const va = this._va, xf = this.xfF, xr = this.xf;
    const x = va[0], y = va[1], z = va[2], pm = va[30];
    const b = Math.min(pm, 63) * 4;
    const vx = xf[b] * x + xf[b + 1] * y + xf[b + 2] * z + xf[b + 3];
    const vy = xf[b + 4] * x + xf[b + 5] * y + xf[b + 6] * z + xf[b + 7];
    const vz = xf[b + 8] * x + xf[b + 9] * y + xf[b + 10] * z + xf[b + 11];
    const P = 0x1020;
    let cx, cy, cz, w;
    if (xr[0x1026] === 1) { cx = xf[P] * vx + xf[P + 1]; cy = xf[P + 2] * vy + xf[P + 3]; cz = xf[P + 4] * vz + xf[P + 5]; w = 1; }
    else { cx = xf[P] * vx + xf[P + 1] * vz; cy = xf[P + 2] * vy + xf[P + 3] * vz; cz = xf[P + 4] * vz + xf[P + 5]; w = -vz; }
    V[base + V_CLIP] = cx; V[base + V_CLIP + 1] = cy; V[base + V_CLIP + 2] = cz; V[base + V_CLIP + 3] = w;
    this.projectVertex(V, base);

    // Normal en espacio de vista (para iluminación)
    let nx = 0, ny = 0, nz = 0;
    const hasN = va[39] === 1;
    const st = this.drawState;
    if (hasN && st.anyLighting) {
      const n = 0x400 + (pm & 31) * 3;
      nx = xf[n] * va[3] + xf[n + 1] * va[4] + xf[n + 2] * va[5];
      ny = xf[n + 3] * va[3] + xf[n + 4] * va[4] + xf[n + 5] * va[5];
      nz = xf[n + 6] * va[3] + xf[n + 7] * va[4] + xf[n + 8] * va[5];
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (l > 0) { nx /= l; ny /= l; nz /= l; }
    }
    // Canales de color
    for (let ch = 0; ch < 2; ch++) {
      const k = base + 4 + ch * 4;
      if (ch >= st.numColorChans) { V[k] = V[k + 1] = V[k + 2] = V[k + 3] = 0; continue; }
      this.lightChannel(xr[0x100E + ch], xr[0x100C + ch], xr[0x100A + ch], va, 6 + ch * 4, vx, vy, vz, nx, ny, nz, hasN, V, k, false);
      this.lightChannel(xr[0x1010 + ch], xr[0x100C + ch], xr[0x100A + ch], va, 6 + ch * 4, vx, vy, vz, nx, ny, nz, hasN, V, k, true);
    }
    // Generación de coordenadas de textura
    const nt = st.numTexGens, dual = xr[0x1012] & 1;
    for (let i = 0; i < nt; i++) {
      const info = xr[0x1040 + i], proj = (info >>> 1) & 1, ab11 = !((info >>> 2) & 1), type = (info >>> 4) & 7, row = (info >>> 7) & 31;
      const o = base + V_TEX + i * 3;
      let s = 0, t = 0, q = 1;
      if (type === 0) {
        let a = 0, bb = 0, c = 1;
        if (row === 0) { a = x; bb = y; c = z; }
        else if (row === 1) { a = va[3]; bb = va[4]; c = va[5]; }
        else if (row >= 5 && row <= 12) { a = va[14 + (row - 5) * 2]; bb = va[15 + (row - 5) * 2]; c = 1; }
        if (ab11) c = 1;
        const mtx = Math.min(va[31 + i], 63) * 4;
        s = xf[mtx] * a + xf[mtx + 1] * bb + xf[mtx + 2] * c + xf[mtx + 3];
        t = xf[mtx + 4] * a + xf[mtx + 5] * bb + xf[mtx + 6] * c + xf[mtx + 7];
        if (proj) q = xf[mtx + 8] * a + xf[mtx + 9] * bb + xf[mtx + 10] * c + xf[mtx + 11];
      } else if (type === 1) {                                     // emboss: copia de otra coordenada
        const src = base + V_TEX + ((info >>> 12) & 7) * 3;
        s = V[src]; t = V[src + 1]; q = V[src + 2] || 1;
      } else {                                                     // color0/color1 → (r, g)
        const c = base + 4 + (type === 3 ? 4 : 0);
        s = V[c] / 255; t = V[c + 1] / 255;
      }
      if (dual && type === 0) {
        const post = xr[0x1050 + i];
        if ((post >>> 8) & 1) { const l = Math.sqrt(s * s + t * t + q * q) || 1; s /= l; t /= l; q /= l; }
        const pmx = 0x500 + (post & 63) * 4;
        const s2 = xf[pmx] * s + xf[pmx + 1] * t + xf[pmx + 2] * q + xf[pmx + 3];
        const t2 = xf[pmx + 4] * s + xf[pmx + 5] * t + xf[pmx + 6] * q + xf[pmx + 7];
        const q2 = xf[pmx + 8] * s + xf[pmx + 9] * t + xf[pmx + 10] * q + xf[pmx + 11];
        s = s2; t = t2; q = proj ? q2 : 1;
      }
      V[o] = s; V[o + 1] = t; V[o + 2] = q;
    }
  }

  /* Viewport: coordenadas de clip → pantalla (EFB) y profundidad de 24 bits. */
  projectVertex(V, base) {
    const xf = this.xfF, w = V[base + V_CLIP + 3], iw = w !== 0 ? 1 / w : 0;
    V[base] = xf[0x101D] - 342 - this.scOffX + V[base + V_CLIP] * iw * xf[0x101A];
    V[base + 1] = xf[0x101E] - 342 - this.scOffY + V[base + V_CLIP + 1] * iw * xf[0x101B];
    V[base + 2] = xf[0x101F] + V[base + V_CLIP + 2] * iw * xf[0x101C];
    V[base + 3] = iw;
  }

  /* Un canal de color (RGB o alfa) con material, ambiente y luces difusas/spot. */
  lightChannel(ctrl, matReg, ambReg, va, vk, vx, vy, vz, nx, ny, nz, hasN, V, k, alpha) {
    const c0 = alpha ? 3 : 0, c1 = alpha ? 4 : 3, matV = ctrl & 1;
    if (!(ctrl & 2)) { for (let i = c0; i < c1; i++) V[k + i] = matV ? va[vk + i] : (matReg >>> (24 - i * 8)) & 255; return; }
    const lit = this._lit, ambV = ctrl & 0x40;
    for (let i = c0; i < c1; i++) lit[i] = ambV ? va[vk + i] : (ambReg >>> (24 - i * 8)) & 255;
    // Atenuación (bits 9-10): 1 = especular, 3 = foco, 0/2 = ninguna
    const mask = ((ctrl >>> 2) & 15) | (((ctrl >>> 11) & 15) << 4), diffFn = (ctrl >>> 7) & 3, attnFn = (ctrl >>> 9) & 3;
    const xf = this.xfF, xr = this.xf;
    for (let li = 0; li < 8; li++) {
      if (!(mask & (1 << li))) continue;
      const L = 0x600 + li * 16, col = xr[L + 3];
      let lx = xf[L + 10] - vx, ly = xf[L + 11] - vy, lz = xf[L + 12] - vz;
      const dist2 = lx * lx + ly * ly + lz * lz, dist = Math.sqrt(dist2) || 1;
      lx /= dist; ly /= dist; lz /= dist;
      let attn = 1;
      if (attnFn === 3) {                                             // foco: ángulo y distancia
        const cs = Math.max(0, lx * xf[L + 13] + ly * xf[L + 14] + lz * xf[L + 15]);
        const ca = Math.max(0, xf[L + 4] + xf[L + 5] * cs + xf[L + 6] * cs * cs);
        const da = xf[L + 7] + xf[L + 8] * dist + xf[L + 9] * dist2;
        attn = da > 0 ? ca / da : 0;
      } else if (attnFn === 1) {                                      // especular: vector medio en "dirección"
        const nd = hasN ? nx * lx + ny * ly + nz * lz : 1;
        const ndh = nd >= 0 ? Math.max(0, hasN ? nx * xf[L + 13] + ny * xf[L + 14] + nz * xf[L + 15] : 1) : 0;
        // K solo se normaliza si hay función difusa; el SDK pone "None" en las luces especulares
        // (GXInitLightShininess: K = (s/2, 0, 1-s/2)) y normalizar multiplicaba el brillo por |K|
        const k0 = xf[L + 7], k1 = xf[L + 8], k2 = xf[L + 9], kl = diffFn ? (Math.sqrt(k0 * k0 + k1 * k1 + k2 * k2) || 1) : 1;
        const ca = Math.max(0, xf[L + 4] + xf[L + 5] * ndh + xf[L + 6] * ndh * ndh);
        const da = (k0 + k1 * ndh + k2 * ndh * ndh) / kl;
        attn = da > 0 ? ca / da : 0;
      }
      let diff = 1;
      if (diffFn && hasN) { const d = nx * lx + ny * ly + nz * lz; diff = diffFn === 2 ? Math.max(0, d) : d; }
      const f = diff * attn;
      for (let i = c0; i < c1; i++) lit[i] += f * ((col >>> (24 - i * 8)) & 255);
    }
    for (let i = c0; i < c1; i++) {
      const m = matV ? va[vk + i] : (matReg >>> (24 - i * 8)) & 255, l = lit[i];
      V[k + i] = m * (l < 0 ? 0 : l > 255 ? 255 : l) / 255;
    }
  }


  /* ---------------- Estado de dibujo (TEV, texturas, PE) ---------------- */
  /* ¿Los registros son los mismos con los que se calculó drawState? (se cambiaron y volvieron a su valor sin dibujar) */
  sameDrawRegs() {
    if (!this.snapOk || this.snapFrame !== this.frameNo || this.snapTexGen !== this.texGen) return false;
    const bp = this.bp, a = this.bpSnap, xf = this.xf, b = this.xfSnap, L = BP_DRAW_LIST, X = XF_DRAW_LIST;
    for (let i = 0; i < L.length; i++) { const r = L[i]; if (bp[r] !== a[r]) return false; }
    for (let i = 0; i < X.length; i++) if (xf[X[i]] !== b[i]) return false;
    return true;
  }
  prepareDrawState() {
    this.stateDirty = false;
    if (this.sameDrawRegs()) return;
    const bp = this.bp;
    const { stages, coordProj, swaps, pe, key, maps, numTexGens, numColorChans, anyLighting } = this.tevConfig();
    const hw = this.useHw ? this.hw : null, soft = !hw || this.renderMode === "compare";
    let raster = null;
    if (soft) {
      raster = this.rasterCache.get(key);
      if (raster === undefined) {
        if (this.rasterCache.size > 4000) this.rasterCache.clear();
        raster = this.compileRaster(stages, coordProj, swaps, pe);
        this.rasterCache.set(key, raster);
      }
    }
    if (hw) hw.flush();
    for (let i = 0; i < maps.length; i++) this.bindTexture(maps[i]);
    // Scissor (con el desplazamiento de 342 del hardware) y su offset
    const sc0 = bp[0x20], sc1 = bp[0x21], off = bp[0x59];
    this.scOffX = off ? (off & 0x3FF) * 2 - 342 : 0; this.scOffY = off ? ((off >>> 10) & 0x3FF) * 2 - 342 : 0;
    let sx0 = 0, sy0 = 0, sx1 = this.efbW - 1, sy1 = this.efbH - 1;
    if (sc0 || sc1) {
      sx0 = Math.max(0, ((sc0 >>> 12) & 0x7FF) - 342 - this.scOffX); sy0 = Math.max(0, (sc0 & 0x7FF) - 342 - this.scOffY);
      sx1 = Math.min(this.efbW - 1, ((sc1 >>> 12) & 0x7FF) - 342 - this.scOffX); sy1 = Math.min(this.efbH - 1, (sc1 & 0x7FF) - 342 - this.scOffY);
    }
    const S = { efb: this.efb32, zb: this.zbuf, W: this.efbW, R: this.tevReg, K: this.konst, tex: this.texUnits, T: this._tmpT,
      x0: sx0, y0: sy0, x1: sx1, y1: sy1, pixels: 0 };
    let hwOk = false;
    if (hw) {
      const blend = pe.blend, zEn = pe.zmode & 1;
      const writes = ((blend >>> 3) & 1) || ((blend >>> 4) & 1) || (zEn && ((pe.zmode >>> 4) & 1));
      hwOk = !!writes && hw.setState(key, stages, coordProj, swaps, pe, this.texUnits, S, this.tevReg, this.konst,
        this.gpuVertices && this.renderMode === "gpu", (bp[0x00] >>> 14) & 3, this.scOffX, this.scOffY);
      if (hwOk && pe.ind) hw.cur.IM = this.indMatrices();
      if (hwOk && pe.fog) hw.cur.fog = this.fogParams();
    }
    this.drawState = {
      raster, hwOk, hwRaw: hwOk && hw.cur.raw, drawable: hw ? hwOk : !!raster, numTexGens, numColorChans, anyLighting, cull: (bp[0x00] >>> 14) & 3, S
    };
    // Con un dibujo saltado (shader aún compilándose) no se guarda la foto: hay que volver a intentarlo
    this.snapOk = !hw || hwOk;
    if (this.snapOk) {
      this.bpSnap.set(bp); this.snapFrame = this.frameNo; this.snapTexGen = this.texGen;
      for (let i = 0; i < XF_DRAW_LIST.length; i++) this.xfSnap[i] = this.xf[XF_DRAW_LIST[i]];
    }
  }

  /* Configuración del TEV, la prueba alfa, la mezcla y la niebla a partir de los registros. Descifrarla y formar su clave
   * costaba más que el propio dibujo; se guarda por el valor de los registros de los que depende (se comparan todos: la
   * suma solo elige la entrada). */
  tevConfig() {
    const bp = this.bp, xr = this.xf, r = this.cfgRegs, ns = ((bp[0x00] >>> 10) & 15) + 1;
    let n = 0;
    r[n++] = bp[0x00] & 0x73C00;                                                // etapas TEV e indirectas
    r[n++] = bp[0xF3]; r[n++] = bp[0x40]; r[n++] = bp[0x41]; r[n++] = bp[0x42]; r[n++] = bp[0x43];
    r[n++] = bp[0xF1] & 0xF00000; r[n++] = bp[0xE8] & 0x400; r[n++] = bp[0x25]; r[n++] = bp[0x26]; r[n++] = bp[0x27];
    r[n++] = xr[0x1009]; r[n++] = xr[0x103F];
    r[n++] = (xr[0x100E] | xr[0x1010]) & 2; r[n++] = (xr[0x100F] | xr[0x1011]) & 2;
    let proj = 0;
    for (let c = 0; c < 8; c++) { proj |= ((xr[0x1040 + c] >>> 1) & 1) << c; r[n++] = bp[0xF6 + c]; }
    r[n++] = proj;
    for (let s = 0; s < ns; s++) { r[n++] = bp[0xC0 + s * 2]; r[n++] = bp[0xC1 + s * 2]; r[n++] = bp[0x10 + s]; if (!(s & 1)) r[n++] = bp[0x28 + (s >> 1)]; }
    let h = n;
    for (let i = 0; i < n; i++) { h = Math.imul(h ^ r[i], 0x01000193); h ^= h >>> 15; }
    const e = this.cfgCache.get(h);
    if (e !== undefined && e.regs.length === n) {
      let i = 0; const q = e.regs;
      while (i < n && q[i] === r[i]) i++;
      if (i === n) return e.cfg;
    }
    if (this.cfgCache.size > 4000) this.cfgCache.clear();
    const cfg = this.decodeTevConfig();
    this.cfgCache.set(h, { regs: r.slice(0, n), cfg });
    return cfg;
  }
  decodeTevConfig() {
    const bp = this.bp, xr = this.xf;
    const nStages = ((bp[0x00] >>> 10) & 15) + 1;
    const numTexGens = xr[0x103F] & 15, numColorChans = Math.min(2, xr[0x1009] & 3);
    const stages = [], usedMaps = new Set(), usedCoords = new Set();
    let usesC = [false, false];
    for (let s = 0; s < nStages; s++) {
      const tref = (bp[0x28 + (s >> 1)] >>> ((s & 1) * 12)) & 0xFFF;
      const ksel = bp[0xF6 + (s >> 1)];
      const st = {
        cenv: bp[0xC0 + s * 2], aenv: bp[0xC1 + s * 2],
        map: tref & 7, coord: (tref >>> 3) & 7, texEn: (tref >>> 6) & 1, chan: (tref >>> 7) & 7,
        kc: (ksel >>> (4 + (s & 1) * 10)) & 31, ka: (ksel >>> (9 + (s & 1) * 10)) & 31
      };
      const cIn = [(st.cenv >>> 12) & 15, (st.cenv >>> 8) & 15, (st.cenv >>> 4) & 15, st.cenv & 15];
      const aIn = [(st.aenv >>> 13) & 7, (st.aenv >>> 10) & 7, (st.aenv >>> 7) & 7, (st.aenv >>> 4) & 7];
      st.usesTex = st.texEn && (cIn.some(v => v === 8 || v === 9) || aIn.includes(4));
      st.usesRas = cIn.some(v => v === 10 || v === 11) || aIn.includes(5);
      if (st.usesTex) { usedMaps.add(st.map); usedCoords.add(st.coord); }
      if (st.usesRas && st.chan < 2) usesC[st.chan] = true;
      stages.push(st);
    }
    const coordProj = [];
    for (const c of usedCoords) coordProj[c] = c < numTexGens ? (xr[0x1040 + c] >>> 1) & 1 : 0;
    let anyLighting = false;
    for (let ch = 0; ch < numColorChans; ch++) if ((xr[0x100E + ch] | xr[0x1010 + ch]) & 2) anyLighting = true;
    const swaps = [];
    for (let t = 0; t < 4; t++) {
      const a = bp[0xF6 + t * 2], b2 = bp[0xF7 + t * 2];
      swaps.push([a & 3, (a >>> 2) & 3, b2 & 3, (b2 >>> 2) & 3]);
    }
    const pe = {
      alpha: bp[0xF3] & 0xFFFFFF, zmode: bp[0x40] & 0x1F, blend: bp[0x41] & 0xFFFF, dstAlpha: bp[0x42] & 0x1FF,
      pixFmt: bp[0x43] & 7, zEarly: (bp[0x43] >>> 6) & 1
    };
    // Niebla (BP 0xF1 bits 21-23): 2 lineal, 4 exp, 5 exp², 6 exp inversa, 7 exp² inversa; bit 20 = ortográfica.
    // El tipo y la proyección cambian el shader; los parámetros van como uniforms (fogParams).
    const fogSel = (bp[0xF1] >>> 21) & 7;
    // Bit 4: ajuste de rango (BP 0xE8 bit 10), que espesa la niebla hacia los lados de la pantalla.
    if (fogSel >= 2 && fogSel !== 3) pe.fog = fogSel | (((bp[0xF1] >>> 20) & 1) << 3) | (((bp[0xE8] >>> 10) & 1) << 4);
    // Texturas indirectas (agua, calor, distorsión): solo en la GPU. GENMODE[16:18] = etapas indirectas;
    // RAS1_IREF (0x27) = textura y coordenada de cada una; RAS1_SS0/1 (0x25/0x26) = escala de sus coordenadas;
    // IND_CMD (0x10+etapa) = cómo desplaza cada etapa TEV sus coordenadas.
    const nInd = (bp[0x00] >>> 16) & 7;
    let anyInd = false;
    const indCmd = stages.map((st, s) => { const c = bp[0x10 + s] & 0x1FFFFF; if (c && st.usesTex) anyInd = true; return st.usesTex ? c : 0; });
    if (anyInd || stages.some(st => st.usesRas && (st.chan === 5 || st.chan === 6))) {
      const iref = bp[0x27], ind = { n: nInd, st: [], cmd: indCmd };
      for (let i = 0; i < nInd && i < 4; i++) {
        const ssr = bp[0x25 + (i >> 1)] >>> ((i & 1) * 8), map = (iref >>> (i * 6)) & 7, coord = (iref >>> (i * 6 + 3)) & 7;
        ind.st.push({ map, coord, ss: ssr & 15, ts: (ssr >>> 4) & 15 });
        usedMaps.add(map); usedCoords.add(coord);
        if (coordProj[coord] === undefined) coordProj[coord] = coord < numTexGens ? (xr[0x1040 + coord] >>> 1) & 1 : 0;
      }
      pe.ind = ind;
    }
    const key = JSON.stringify([stages.map(s => [s.cenv, s.aenv, s.usesTex ? s.map : -1, s.usesTex ? s.coord : -1, s.usesRas ? s.chan : -1, s.kc, s.ka]),
      coordProj, swaps, pe]);
    return { stages, coordProj, swaps, pe, key, maps: [...usedMaps], numTexGens, numColorChans, anyLighting };
  }

  /* Parámetros de la niebla → [A, B, C, R, G, B] para fog = A / (B − z) − C (perspectiva) o A·z − C (ortográfica),
   * con z la profundidad de pantalla en [0, 1). Los registros guardan A y C como flotantes de 20 bits (signo, exponente
   * de 8 bits, mantisa de 11) y B como mantisa de 24 bits (BP 0xEF) con exponente aparte (BP 0xF0); A va dividido por
   * 2^exponente de B. */
  fogParams() {
    const bp = this.bp, H = GX_F32;
    const f20 = v => { H.u32[0] = ((((v >>> 19) & 1) << 31) | (((v >>> 11) & 0xFF) << 23) | ((v & 0x7FF) << 12)) >>> 0; return H.f32[0]; };
    const bs = bp[0xF0] & 0x1F, a = f20(bp[0xEE] & 0xFFFFF), c = f20(bp[0xF1] & 0xFFFFF);
    const A = a * Math.pow(2, bs), B = ((bp[0xEF] & 0xFFFFFF) / 8388608) * Math.pow(2, bs - 1), col = bp[0xF2];
    const out = [A, B, c, (col >>> 16) & 255, (col >>> 8) & 255, col & 255];
    // Ajuste de rango (BP 0xE8-0xED). La niebla del GX depende de la Z de pantalla, que es la distancia al plano de la
    // cámara y no al ojo: en los lados de la imagen los objetos están más lejos de lo que dice su Z. El hardware
    // multiplica la Z del ojo por r(x) = sqrt((x − centro)² + k²) / k, que muestrea en 10 valores (u4.8, 256 = 1,0)
    // para la mitad de la pantalla (la función es simétrica), cada 32 píxeles, e interpola entre ellos.
    // BP 0xE8: bits 0-9 = centro en X (con el desplazamiento de 342 de la pantalla), bit 10 = activo.
    // BP 0xE9-0xED: dos muestras de 12 bits por registro (la par en los bits 0-11, la impar en los 12-23).
    const rg = bp[0xE8];
    if ((rg >>> 10) & 1) {
      out.push(rg & 0x3FF);
      for (let i = 0; i < 10; i++) out.push(((bp[0xE9 + (i >> 1)] >>> ((i & 1) * 12)) & 0xFFF) / 256);
    }
    return out;
  }

  /* Matrices indirectas (BP 0x06-0x0E) → 3 × [fila0 (3), fila1 (3)] ya escaladas, y 3 escalas para las dinámicas.
   * Cada elemento es un entero con signo de 11 bits (1024 = 1,0); la escala es 2^(s-17), con s repartido en 3 registros. */
  indMatrices() {
    const bp = this.bp, out = new Float32Array(21), sx = v => ((v << 21) >> 21) / 1024;
    for (let m = 0; m < 3; m++) {
      const a = bp[0x06 + m * 3], b = bp[0x07 + m * 3], c = bp[0x08 + m * 3];
      const sc = Math.pow(2, (((a >>> 22) & 3) | (((b >>> 22) & 3) << 2) | (((c >>> 22) & 3) << 4)) - 17);
      const ma = sx(a & 0x7FF), mb = sx((a >>> 11) & 0x7FF), mc = sx(b & 0x7FF), md = sx((b >>> 11) & 0x7FF), me = sx(c & 0x7FF), mf = sx((c >>> 11) & 0x7FF);
      out.set([ma * sc, mc * sc, me * sc, mb * sc, md * sc, mf * sc], m * 6);
      out[18 + m] = sc;
    }
    return out;
  }

  /* Prepara la unidad de textura `map` (decodifica o reutiliza la caché). */
  bindTexture(map) {
    const bp = this.bp, hiB = map >= 4, i = map & 3;
    const mode0 = bp[(hiB ? 0xA0 : 0x80) + i], img0 = bp[(hiB ? 0xA8 : 0x88) + i], img3 = bp[(hiB ? 0xB4 : 0x94) + i], tl = bp[(hiB ? 0xB8 : 0x98) + i];
    const w = (img0 & 0x3FF) + 1, h = ((img0 >>> 10) & 0x3FF) + 1, fmt = (img0 >>> 20) & 15;
    const addr = ((img3 & 0xFFFFFF) << 5) & 0x01FFFFFF;
    const isCi = fmt === 8 || fmt === 9 || fmt === 10;
    const tlutOff = (tl & 0x3FF) << 9, tlutFmt = (tl >>> 10) & 3;
    const unit = this.texUnits[map], mode1 = bp[(hiB ? 0xA4 : 0x84) + i];
    // Misma textura que la última vez en esta unidad, en el mismo frame y sin copias ni paletas nuevas: ya está puesta
    const mm = unit.memo || (unit.memo = { a: -1, b: -1, c: -1, d: -1, e: -1, frame: -1, gen: -1 });
    if (mm.a === mode0 && mm.b === img0 && mm.c === img3 && mm.d === tl && mm.e === mode1 && mm.frame === this.frameNo && mm.gen === this.texGen) return;
    mm.a = mode0; mm.b = img0; mm.c = img3; mm.d = tl; mm.e = mode1; mm.frame = this.frameNo; mm.gen = this.texGen;
    unit.ws = mode0 & 3; unit.wt = (mode0 >>> 2) & 3; unit.lin = (mode0 >>> 4) & 1; unit.gpuTex = null;
    // Filtro de reducción (TEX_MODE0[5:7]) y rango de LOD (TEX_MODE1, en 1/16): con mipmaps, los niveles
    // siguen al nivel 0 en memoria. Sin ellos, el ruido fino (p. ej. el mar de Sunshine) parpadea en blanco a lo lejos.
    const minF = (mode0 >>> 5) & 7;
    unit.minF = minF; unit.minLod = (mode1 & 0xFF) / 16; unit.maxLod = ((mode1 >>> 8) & 0xFF) / 16;
    // Sesgo de LOD (TEX_MODE0[9:16], con signo, en 1/32): los juegos lo usan para que una textura lejana no se vea
    // borrosa (negativo) o para suavizar el ruido (positivo). Solo cuenta con mipmaps.
    unit.lodBias = (((mode0 >>> 9) & 0xFF) << 24 >> 24) / 32;
    let nLev = 1;
    if ((minF & 3) !== 0 && minF !== 3 && minF !== 7 && unit.maxLod > 0) {
      nLev = Math.min(11, Math.floor(unit.maxLod) + 1);
      while (nLev > 1 && ((w >>> (nLev - 1)) < 1 && (h >>> (nLev - 1)) < 1)) nLev--;
    }
    unit.levels = null;
    if (this.hw !== null && this.hw.copies.size) {
      const c = this.hw.copies.get(addr);
      if (c) {
        const m = this.bus.mem8, sigOk = ((m[addr] << 24 | m[addr + 1] << 16 | m[addr + 2] << 8 | m[addr + 3]) >>> 0) === c.sig;
        if (!sigOk) this.hw.dropCopy(addr);                                // la CPU la sobrescribió
        else if (fmt === c.layout && w === c.w && h === c.h && this.renderMode === "gpu") {
          c.used = this.hw.frame;
          unit.w = w; unit.h = h; unit.gpuTex = c.tex; unit.mw = unit.mh = -1; return;
        } else if (fmt === c.layout && w === c.w && h < c.h && this.renderMode === "gpu") {
          // Mismo ancho y formato pero menos filas: son las primeras filas de la copia (los bloques van por filas)
          c.used = this.hw.frame;
          unit.w = w; unit.h = h; unit.gpuTex = this.hw.cropCopy(c, w, h); unit.mw = unit.mh = -1; return;
        } else this.materializeCopy(addr, c);                             // otro formato/tamaño: a la RAM
      }
    }
    const size0 = texDataSize(w, h, fmt);
    if (!size0 || addr + size0 > MEM1_SIZE) { unit.w = unit.h = 1; unit.mw = unit.mh = 0; unit.data = new Uint32Array([0xFFFFFFFF]); return; }
    let size = size0;
    for (let l = 1; l < nLev; l++) size += texDataSize(Math.max(1, w >>> l), Math.max(1, h >>> l), fmt);
    if (addr + size > MEM1_SIZE) { nLev = 1; size = size0; }
    // La paleta entra en la clave por su contenido: un juego puede cargar otra en la misma TMEM a mitad de frame
    const key = addr + ":" + w + ":" + h + ":" + fmt + ":" + nLev + (isCi ? ":" + tlutFmt + ":" + this.tlutHash(tlutOff, fmt === 8 ? 32 : fmt === 9 ? 512 : 32768) : "");
    let e = this.texCache.get(key);
    if (!e || e.frame !== this.frameNo) {
      const hash = this.hashRange(this.bus.mem32, addr >>> 2, (addr + size + 3) >>> 2);
      if (!e || e.hash !== hash) {
        const tlut = isCi ? { mem: this.tmem, off: tlutOff, fmt: tlutFmt } : null, mem = this.bus.mem8;
        if (!e) {
          if (this.texCacheBytes > 192 * 1024 * 1024 || this.texCache.size > 4096) this.trimTextures();
          e = { addr, size, hash: 0, frame: 0, data: null, levels: null, ver: 0, bytes: 0 };
          this.texCache.set(key, e);
        }
        // Textura animada (vídeos, agua): se decodifica sobre su mismo búfer y la GPU actualiza la suya (`ver`), en vez de
        // crear las dos en cada frame. El lote pendiente ya se pintó en prepareDrawState.
        e.hash = hash; e.ver++;
        e.data = decodeGxTexture(mem, addr, w, h, fmt, tlut, e.data);
        let bytes = e.data.length * 4;
        if (nLev > 1 && this.hw !== null) {
          // Los mipmaps solo los usa la GPU (el software sigue con el nivel 0)
          const lv = e.levels || (e.levels = [{ w, h, data: e.data }]);
          let a = addr + size0;
          for (let l = 1; l < nLev; l++) {
            const lw = Math.max(1, w >>> l), lh = Math.max(1, h >>> l), old = lv[l];
            lv[l] = { w: lw, h: lh, data: decodeGxTexture(mem, a, lw, lh, fmt, tlut, old && old.data) };
            bytes += lw * lh * 4; a += texDataSize(lw, lh, fmt);
          }
        }
        this.texCacheBytes += bytes - e.bytes; e.bytes = bytes;
      }
      e.frame = this.frameNo;
    }
    unit.ver = e.ver;
    unit.w = w; unit.h = h; unit.data = e.data; unit.levels = e.levels;
    // Repetición con tamaño potencia de 2: el ajuste de coordenadas es un simple AND
    unit.mw = (unit.ws === 1 && (w & (w - 1)) === 0) ? w - 1 : -1;
    unit.mh = (unit.wt === 1 && (h & (h - 1)) === 0) ? h - 1 : -1;
  }
  /* Suma de comprobación de una textura en RAM (se mira una vez por frame, por si la CPU la cambió). Cuatro cadenas
   * independientes: el procesador las calcula a la vez, y el desplazamiento reparte también los bits altos. */
  hashRange(m32, a, b) {
    const P = 0x01000193;
    let h0 = 0x811C9DC5 | 0, h1 = 0x2F0B4C47, h2 = 0x5BD1E995, h3 = 0x1B873593, i = a;
    for (const e = b - 3; i < e; i += 4) {
      h0 = Math.imul(h0 ^ m32[i], P); h0 ^= h0 >>> 15;
      h1 = Math.imul(h1 ^ m32[i + 1], P); h1 ^= h1 >>> 15;
      h2 = Math.imul(h2 ^ m32[i + 2], P); h2 ^= h2 >>> 15;
      h3 = Math.imul(h3 ^ m32[i + 3], P); h3 ^= h3 >>> 15;
    }
    for (; i < b; i++) { h0 = Math.imul(h0 ^ m32[i], P); h0 ^= h0 >>> 15; }
    h0 = Math.imul(h0 ^ h1, P); h0 = Math.imul(h0 ^ (h0 >>> 13) ^ h2, P); h0 = Math.imul(h0 ^ (h0 >>> 13) ^ h3, P);
    return (h0 ^ (h0 >>> 16)) >>> 0;
  }
  /* Suma de una paleta de la TMEM; se guarda hasta la siguiente carga de paleta. */
  tlutHash(off, len) {
    if (this.tlutHashGen !== this.tmemGen) { this.tlutHashes.clear(); this.tlutHashGen = this.tmemGen; }
    const k = off * 65536 + len;
    let h = this.tlutHashes.get(k);
    if (h === undefined) {
      const m = this.tmem, e = Math.min(m.length, off + len);
      h = 0x811C9DC5 | 0;
      for (let i = off; i < e; i++) { h = Math.imul(h ^ m[i], 0x01000193); h ^= h >>> 15; }
      this.tlutHashes.set(k, h);
    }
    return h;
  }
  /* Caché llena: fuera las que llevan más tiempo sin usarse. Vaciarla entera obligaba a decodificar y subir toda la
   * escena en un solo frame. Si con las de este frame ya no cabe, entonces sí se vacía. */
  trimTextures() {
    for (const age of [120, 10, 1]) {
      for (const [k, e] of this.texCache) if (this.frameNo - e.frame >= age) { this.texCache.delete(k); this.texCacheBytes -= e.bytes; }
      if (this.texCacheBytes < 144 * 1024 * 1024 && this.texCache.size < 3072) return;
    }
    this.texCache.clear(); this.texCacheBytes = 0;
  }
  invalidateTextures(addr, len) {
    this.texGen++;
    for (const [k, e] of this.texCache) if (e.addr < addr + len && addr < e.addr + e.size) { this.texCache.delete(k); this.texCacheBytes -= e.bytes; }
  }

  /* Genera la función que rasteriza un triángulo con esta configuración de TEV/PE.
   * Firma: (S, V, ia, ib, ic) con ia..ic = índices en V de vértices ya orientados (área > 0). */
  compileRaster(stages, coordProj, swaps, pe) {
    const L = [];
    const usedCoords = Object.keys(coordProj).map(Number);
    const usesChan = [false, false];
    for (const s of stages) if (s.usesRas && s.chan < 2) usesChan[s.chan] = true;
    const needPersp = usedCoords.length > 0 || usesChan[0] || usesChan[1];

    const zEn = pe.zmode & 1, zFn = (pe.zmode >>> 1) & 7, zUpd = (pe.zmode >>> 4) & 1;
    const aRef0 = pe.alpha & 255, aRef1 = (pe.alpha >>> 8) & 255, aC0 = (pe.alpha >>> 16) & 7, aC1 = (pe.alpha >>> 19) & 7, aLogic = (pe.alpha >>> 22) & 3;
    const cmp = (fn, a, b) => ["false", `${a}<${b}`, `${a}===${b}`, `${a}<=${b}`, `${a}>${b}`, `${a}!==${b}`, `${a}>=${b}`, "true"][fn];
    let alphaExpr = null;
    {
      const e0 = cmp(aC0, "fA", aRef0), e1 = cmp(aC1, "fA", aRef1);
      const always = (aLogic === 0 && aC0 === 7 && aC1 === 7) || (aLogic === 1 && (aC0 === 7 || aC1 === 7));
      if (!always) alphaExpr = aLogic === 0 ? `(${e0})&&(${e1})` : aLogic === 1 ? `(${e0})||(${e1})` : aLogic === 2 ? `(${e0})!==(${e1})` : `(${e0})===(${e1})`;
    }
    const earlyZ = zEn && (pe.zEarly || !alphaExpr);
    const zTest = zEn ? cmp(zFn, "z", "zb[i]") : "true";

    const blend = pe.blend, blendEn = blend & 1, logicEn = (blend >>> 1) & 1, colUpd = (blend >>> 3) & 1, alpUpd = (blend >>> 4) & 1;
    const dFac = (blend >>> 5) & 7, sFac = (blend >>> 8) & 7, sub = (blend >>> 11) & 1, logicOp = (blend >>> 12) & 15;
    const hasDstAlpha = pe.pixFmt === 1;
    if (!colUpd && !alpUpd && !(zEn && zUpd)) return null;          // no escribe nada

    // ---- prólogo ----
    L.push("const efb=S.efb,zb=S.zb,W=S.W,R=S.R,K=S.K,T=S.T,TX=S.tex;");
    L.push("const x0=V[ia],y0=V[ia+1],x1=V[ib],y1=V[ib+1],x2=V[ic],y2=V[ic+1];");
    L.push("const z0=V[ia+2],z1=V[ib+2],z2=V[ic+2];");
    if (needPersp) L.push("const w0=V[ia+3],w1=V[ib+3],w2=V[ic+3];");
    L.push("const area=(x1-x0)*(y2-y0)-(x2-x0)*(y1-y0); if(!(area>0))return 0; const inv=1/area;");
    L.push("let minX=Math.floor(Math.min(x0,x1,x2)),maxX=Math.ceil(Math.max(x0,x1,x2)),minY=Math.floor(Math.min(y0,y1,y2)),maxY=Math.ceil(Math.max(y0,y1,y2));");
    L.push("if(minX<S.x0)minX=S.x0; if(maxX>S.x1)maxX=S.x1; if(minY<S.y0)minY=S.y0; if(maxY>S.y1)maxY=S.y1; if(minX>maxX||minY>maxY)return 0;");
    L.push("const A0=-(y2-y1),B0=x2-x1,A1=-(y0-y2),B1=x0-x2,A2=-(y1-y0),B2=x1-x0;");
    // Regla superior-izquierda: en una arista compartida solo uno de los dos triángulos pinta los píxeles exactos
    L.push("const t0=(A0>0||(A0===0&&B0>0))?0:1e-7,t1=(A1>0||(A1===0&&B1>0))?0:1e-7,t2=(A2>0||(A2===0&&B2>0))?0:1e-7;");
    L.push("const px0=minX+0.5,py0=minY+0.5;");
    L.push("let e0r=B0*(py0-y1)+A0*(px0-x1)-t0,e1r=B1*(py0-y2)+A1*(px0-x2)-t1,e2r=B2*(py0-y0)+A2*(px0-x0)-t2;");
    const attrs = [];
    for (let ch = 0; ch < 2; ch++) if (usesChan[ch]) for (const [n, o] of [["r", 0], ["g", 1], ["b", 2], ["a", 3]]) {
      const k = 4 + ch * 4 + o;
      L.push(`const C${ch}${n}0=V[ia+${k}]*w0,C${ch}${n}1=V[ib+${k}]*w1,C${ch}${n}2=V[ic+${k}]*w2;`);
      attrs.push(`let ch${ch}${n}=((b0*C${ch}${n}0+b1*C${ch}${n}1+b2*C${ch}${n}2)*qs+0.5)|0; if(ch${ch}${n}>255)ch${ch}${n}=255; else if(ch${ch}${n}<0)ch${ch}${n}=0;`);
    }
    for (const c of usedCoords) {
      const k = V_TEX + c * 3;
      for (const [n, o] of [["s", 0], ["t", 1]].concat(coordProj[c] ? [["q", 2]] : [])) {
        L.push(`const U${c}${n}0=V[ia+${k + o}]*w0,U${c}${n}1=V[ib+${k + o}]*w1,U${c}${n}2=V[ic+${k + o}]*w2;`);
        attrs.push(`let tc${c}${n}=(b0*U${c}${n}0+b1*U${c}${n}1+b2*U${c}${n}2)*qs;`);
      }
      if (coordProj[c]) attrs.push(`if(tc${c}q!==0){tc${c}s/=tc${c}q;tc${c}t/=tc${c}q;}`);
    }
    L.push("let n=0;");
    L.push("for(let y=minY;y<=maxY;y++,e0r+=B0,e1r+=B1,e2r+=B2){");
    // Tramo de la fila que puede estar dentro del triángulo (con un píxel de margen; el test por píxel decide)
    L.push("let xs=0,xe=maxX-minX;");
    for (const k of [0, 1, 2]) {
      L.push(`if(A${k}>0){const q=Math.ceil(-e${k}r/A${k})-1;if(q>xs)xs=q;}else if(A${k}<0){const q=Math.floor(e${k}r/-A${k})+1;if(q<xe)xe=q;}else if(e${k}r<0)continue;`);
    }
    L.push("if(xs>xe)continue;");
    L.push("let e0=e0r+A0*xs,e1=e1r+A1*xs,e2=e2r+A2*xs,i=y*W+minX+xs;");
    L.push("for(let x=minX+xs,xm=minX+xe;x<=xm;x++,i++,e0+=A0,e1+=A1,e2+=A2){");
    L.push("if(e0<0||e1<0||e2<0)continue;");
    L.push("const b0=e0*inv,b1=e1*inv,b2=e2*inv;");
    if (zEn) {
      L.push("let z=(b0*z0+b1*z1+b2*z2)|0; if(z<0)z=0; else if(z>16777215)z=16777215;");
      // Z temprana (BP 0x43 bit 6): la prueba y la escritura de Z van antes del TEV, así que un píxel que luego
      // descarta la prueba alfa ya ha escrito su Z (las hojas y rejas recortadas con alfa tapan lo de detrás).
      if (earlyZ) L.push(`if(!(${zTest}))continue;` + (zUpd ? "zb[i]=z;" : ""));
    }
    if (needPersp) L.push("const qs=1/(b0*w0+b1*w1+b2*w2);");
    L.push(...attrs);
    // Registros del TEV (valores programados por la CPU al inicio de cada píxel)
    L.push("let pR=R[0],pG=R[1],pB=R[2],pA=R[3],r0R=R[4],r0G=R[5],r0B=R[6],r0A=R[7],r1R=R[8],r1G=R[9],r1B=R[10],r1A=R[11],r2R=R[12],r2G=R[13],r2B=R[14],r2A=R[15];");
    L.push("let tR=255,tG=255,tB=255,tA=255,aR=0,aG=0,aB=0,aA=0,kR=0,kG=0,kB=0,kA=0;");

    const KCONST = [255, 223, 191, 159, 128, 96, 64, 32];
    const kSel = (sel, comp) => {                     // comp 0..3 = R,G,B,A
      if (sel < 8) return String(KCONST[sel]);
      if (sel >= 12 && sel <= 15) return `K[${(sel - 12) * 4 + comp}]`;
      if (sel >= 16) return `K[${((sel - 16) & 3) * 4 + ((sel - 16) >> 2)}]`;
      return "0";
    };
    const RGBA = ["R", "G", "B", "A"];
    const REG = ["p", "r0", "r1", "r2"];
    const cIn = (sel, c) => {
      switch (sel) {
        case 0: return "p" + c; case 1: return "pA"; case 2: return "r0" + c; case 3: return "r0A";
        case 4: return "r1" + c; case 5: return "r1A"; case 6: return "r2" + c; case 7: return "r2A";
        case 8: return "t" + c; case 9: return "tA"; case 10: return "a" + c; case 11: return "aA";
        case 12: return "255"; case 13: return "128"; case 14: return "k" + c; default: return "0";
      }
    };
    const aIn = sel => ["pA", "r0A", "r1A", "r2A", "tA", "aA", "kA", "0"][sel];
    const BIAS = ["", "+128", "-128", ""];
    const scaleExpr = (e, sc) => sc === 1 ? `((${e})<<1)` : sc === 2 ? `((${e})<<2)` : sc === 3 ? `((${e})>>1)` : `(${e})`;
    const clampExpr = (v, cl) => cl ? `${v}=${v}<0?0:(${v}>255?255:${v});` : `${v}=${v}<-1024?-1024:(${v}>1023?1023:${v});`;

    let lastDest = 0;
    stages.forEach((st, si) => {
      L.push(`/* etapa ${si} */`);
      if (st.usesTex) {
        const sw = swaps[(st.aenv >>> 2) & 3];
        L.push(`gxSample(TX[${st.map}],tc${st.coord}s,tc${st.coord}t,T);tR=T[${sw[0]}];tG=T[${sw[1]}];tB=T[${sw[2]}];tA=T[${sw[3]}];`);
      }
      if (st.usesRas) {
        if (st.chan < 2) {
          const sw = swaps[st.aenv & 3], src = ["ch" + st.chan + "r", "ch" + st.chan + "g", "ch" + st.chan + "b", "ch" + st.chan + "a"];
          L.push(`aR=${src[sw[0]]};aG=${src[sw[1]]};aB=${src[sw[2]]};aA=${src[sw[3]]};`);
        } else L.push("aR=aG=aB=aA=0;");
      }
      L.push(`kR=${kSel(st.kc, 0)};kG=${kSel(st.kc, 1)};kB=${kSel(st.kc, 2)};kA=${kSel(st.ka, 3)};`);
      // --- color ---
      const ce = st.cenv, cd = ce & 15, cc = (ce >>> 4) & 15, cb = (ce >>> 8) & 15, ca = (ce >>> 12) & 15;
      const cBias = (ce >>> 16) & 3, cOp = (ce >>> 18) & 1, cClamp = (ce >>> 19) & 1, cScale = (ce >>> 20) & 3, cDest = (ce >>> 22) & 3;
      const ae = st.aenv, ad = (ae >>> 4) & 7, ac = (ae >>> 7) & 7, ab = (ae >>> 10) & 7, aa = (ae >>> 13) & 7;
      const aBias = (ae >>> 16) & 3, aOp = (ae >>> 18) & 1, aClamp = (ae >>> 19) & 1, aScale = (ae >>> 20) & 3, aDest = (ae >>> 22) & 3;
      L.push("{");
      if (cBias !== 3) {
        for (const c of ["R", "G", "B"]) {
          L.push(`const c${c}=(${cIn(cc, c)})&255,cc${c}=c${c}+(c${c}>>7);`);
          L.push(`let v${c}=${scaleExpr(`(${cIn(cd, c)})${cOp ? "-" : "+"}(((${cIn(ca, c)})&255)*(256-cc${c})+((${cIn(cb, c)})&255)*cc${c}>>8)${BIAS[cBias]}`, cScale)};`);
          L.push(clampExpr("v" + c, cClamp));
        }
      } else {
        const mode = (cScale << 1) | cOp;
        const a = c => `((${cIn(ca, c)})&255)`, b = c => `((${cIn(cb, c)})&255)`;
        const pack = f => mode < 2 ? f("R") : mode < 4 ? `(${f("G")}<<8|${f("R")})` : `(${f("B")}<<16|${f("G")}<<8|${f("R")})`;
        for (const c of ["R", "G", "B"]) {
          let cond;
          if (mode >= 6) cond = mode === 6 ? `${a(c)}>${b(c)}` : `${a(c)}===${b(c)}`;
          else cond = (mode & 1) ? `${pack(a)}===${pack(b)}` : `${pack(a)}>${pack(b)}`;
          L.push(`let v${c}=(${cIn(cd, c)})+((${cond})?((${cIn(cc, c)})&255):0);`);
          L.push(clampExpr("v" + c, cClamp));
        }
      }
      // --- alfa ---
      if (aBias !== 3) {
        L.push(`const cA=(${aIn(ac)})&255,ccA=cA+(cA>>7);`);
        L.push(`let vA=${scaleExpr(`(${aIn(ad)})${aOp ? "-" : "+"}(((${aIn(aa)})&255)*(256-ccA)+((${aIn(ab)})&255)*ccA>>8)${BIAS[aBias]}`, aScale)};`);
      } else {
        const cond = (aOp ? "===" : ">");
        L.push(`let vA=(${aIn(ad)})+((((${aIn(aa)})&255)${cond}((${aIn(ab)})&255))?((${aIn(ac)})&255):0);`);
      }
      L.push(clampExpr("vA", aClamp));
      L.push(`${REG[cDest]}R=vR;${REG[cDest]}G=vG;${REG[cDest]}B=vB;${REG[aDest]}A=vA;`);
      L.push("}");
      lastDest = [cDest, aDest];
    });
    const [fc, fa] = lastDest;
    L.push(`let fR=${REG[fc]}R,fG=${REG[fc]}G,fB=${REG[fc]}B,fA=${REG[fa]}A;`);
    for (const c of RGBA) L.push(`if(f${c}<0)f${c}=0;else if(f${c}>255)f${c}=255;`);
    if (alphaExpr) L.push(`if(!(${alphaExpr}))continue;`);
    if (zEn && !earlyZ) L.push(`if(!(${zTest}))continue;`);
    if (zEn && zUpd && !earlyZ) L.push("zb[i]=z;");
    if (colUpd || alpUpd) {
      L.push("const d=efb[i];");
      if (blendEn || sub) {
        L.push(`const dR=d&255,dG=(d>>>8)&255,dB=(d>>>16)&255,dA=${hasDstAlpha ? "d>>>24" : "255"};`);
        if (sub) {
          for (const c of RGBA) L.push(`f${c}=d${c}-f${c}; if(f${c}<0)f${c}=0;`);
        } else {
          // factor fuente: 0 cero, 1 uno, 2 color destino, 3 1-color destino, 4 alfa fuente, 5 1-alfa fuente, 6 alfa destino, 7 1-alfa destino
          const sF = c => ["0", "255", "d" + c, "(255-d" + c + ")", "fA", "(255-fA)", "dA", "(255-dA)"][sFac];
          const dF = c => ["0", "255", "f" + c, "(255-f" + c + ")", "fA", "(255-fA)", "dA", "(255-dA)"][dFac];
          L.push("const sA_=fA;");
          for (const c of ["R", "G", "B", "A"]) {
            const sf = sF(c).replace(/fA/g, "sA_"), df = dF(c).replace(/fA/g, "sA_");
            L.push(`let o${c}=(f${c}*${sf}+d${c}*${df}+127)/255|0; if(o${c}>255)o${c}=255;`);
          }
          for (const c of RGBA) L.push(`f${c}=o${c};`);
        }
      } else if (logicEn) {
        if (logicOp === 0) L.push("fR=fG=fB=fA=0;");
        else if (logicOp === 5) L.push("continue;");
        else if (logicOp === 15) L.push("fR=fG=fB=fA=255;");
        else if (logicOp === 12) L.push("fR=255-fR;fG=255-fG;fB=255-fB;fA=255-fA;");
      }
      if (pe.dstAlpha & 0x100) L.push(`fA=${pe.dstAlpha & 255};`);
      if (!hasDstAlpha) L.push("fA=255;");
      const rgb = colUpd ? "(fB<<16)|(fG<<8)|fR" : "(d&0xFFFFFF)";
      const alp = alpUpd ? "(fA<<24)" : "(d&0xFF000000)";
      L.push(`efb[i]=(${alp}|${rgb})>>>0;`);
    }
    L.push("n++;");
    L.push("}");
    L.push("}");
    L.push("return n;");
    try {
      return new Function("S", "V", "ia", "ib", "ic", L.join("\n") + "\n//# sourceURL=gx-soft-raster.js");
    } catch (e) {
      console.error("GX: error al compilar el rasterizador", e, L.join("\n"));
      return null;
    }
  }

  /* ---------------- Primitivas ---------------- */
  drawPrimitive(prim, m, start, count, L) {
    this.gxPrimCount++; this.gxDrawCount += count;
    if (prim >= 5) { this.drawLinesPoints(prim, m, start, count, L); return; }
    if (count < 3) return;
    if (this.xf[0x101A] === 0 && this.xf[0x101B] === 0) return; // sin viewport configurado todavía
    if (this.stateDirty || !this.drawState) this.prepareDrawState();
    const st = this.drawState;
    if (!st.drawable || st.cull === 3) { this.trisTotal += count; return; }
    const need = (count + 64) * VS;
    if (!this._V || this._V.length < need) this._V = new Float64Array(Math.max(need, 4096 * VS));
    if (st.hwRaw) {
      // Vértices transformados en la GPU: solo se decodifican los atributos al lote
      const hw = this.hw, base = hw.reserveRaw(count), vb = hw.rawVerts, mem = this.bus.mem8;
      if (L.decodeRaw === undefined) L.decodeRaw = L.decode ? this.compileDecoder(L, true) : null;
      const dec = L.decodeRaw;
      // DataView del buffer de comandos (mem8 o el gather pipe; se guarda el último) y de MEM1 para el decodificador
      if (m !== this._cvSrc) { this._cvSrc = m; this._cv = m === mem ? this.bus.dv : new DataView(m.buffer, m.byteOffset, m.byteLength); }
      if (dec !== null && start + count * L.size <= m.length) dec(this, m, start, vb, mem, base * RAW_FLOATS, count, RAW_FLOATS, hw.rawBytes, hw.rawWords, hw.rawPairs, this._cv, this.bus.dv);
      else for (let i = 0; i < count; i++) { this.decodeVertex(m, start + i * L.size, L); packRawVertex(this._va, vb, hw.rawBytes, (base + i) * RAW_FLOATS); }
      hw.pushIndices(prim, base, count);
      const nt = prim <= 1 ? (count >> 2) * 2 : prim === 2 ? (count / 3) | 0 : count - 2;
      this.trisTotal += nt; this.trisThisFrame += nt;
      return;
    }
    const V = this._V, dec = L.decode || null, va = this._va, mem = this.bus.mem8;
    for (let i = 0; i < count; i++) {
      if (dec !== null) dec(this, m, start + i * L.size, va, mem, 0, 1, 0); else this.decodeVertex(m, start + i * L.size, L);
      this.transformVertex(V, i * VS);
    }
    this._vTop = count;                                // vértices extra del recorte van después
    const tri = (a, b, c) => this.emitTri(a * VS, b * VS, c * VS);
    if (prim === 0 || prim === 1) { for (let i = 0; i + 3 < count; i += 4) { tri(i, i + 1, i + 2); tri(i, i + 2, i + 3); } }
    else if (prim === 2) { for (let i = 0; i + 2 < count; i += 3) tri(i, i + 1, i + 2); }
    else if (prim === 3) { for (let i = 0; i + 2 < count; i++) (i & 1) ? tri(i + 1, i, i + 2) : tri(i, i + 1, i + 2); }
    else if (prim === 4) { for (let i = 1; i + 1 < count; i++) tri(0, i, i + 1); }
  }

  /* Líneas (5), tira de líneas (6) y puntos (7). El rasterizador del GX no tiene primitivas finas: el hardware las
   * convierte en cuadriláteros en pantalla. El grosor sale de SU_LPSIZE (BP 0x22): bits 0-7 = ancho de línea y bits
   * 8-15 = tamaño del punto, los dos en sextos de píxel. Una línea se ensancha en perpendicular a su eje mayor (en Y
   * si es más horizontal que vertical, en X si no), así que sus extremos quedan rectos; un punto es un cuadrado
   * centrado. Los vértices se transforman en la CPU porque el desplazamiento es en coordenadas de pantalla. */
  drawLinesPoints(prim, m, start, count, L) {
    if (this.xf[0x101A] === 0 && this.xf[0x101B] === 0) return;
    if (prim === 7 ? count < 1 : count < 2) return;
    if (this.stateDirty || !this.drawState) this.prepareDrawState();
    const st = this.drawState;
    if (!st.drawable) return;
    const lp = this.bp[0x22], size = (prim === 7 ? (lp >>> 8) & 255 : lp & 255) / 6;
    if (!(size > 0)) return;
    const hw = st.hwOk ? this.hw : null;
    // Con los vértices en la GPU el lote se cambia un momento al programa con vértices ya transformados
    if (hw !== null && st.hwRaw && !hw.setRaw(false)) { if (!st.raster) return; }
    const need = (count * 5 + 64) * VS;
    if (!this._V || this._V.length < need) this._V = new Float64Array(Math.max(need, 4096 * VS));
    const V = this._V, dec = L.decode || null, va = this._va, mem = this.bus.mem8;
    for (let i = 0; i < count; i++) {
      if (dec !== null) dec(this, m, start + i * L.size, va, mem, 0, 1, 0); else this.decodeVertex(m, start + i * L.size, L);
      this.transformVertex(V, i * VS);
    }
    this._vTop = count;
    const inside = o => V[o + V_CLIP + 3] > 1e-6 && V[o + V_CLIP + 2] + V[o + V_CLIP + 3] >= 0;
    const h = size / 2, cull = st.cull;
    st.cull = 0;                                       // la eliminación de caras solo afecta a los triángulos
    const corner = (src, dx, dy) => {
      const n = this.newClipVertex();
      for (let j = 0; j < VS; j++) V[n + j] = V[src + j];
      V[n] += dx; V[n + 1] += dy;
      return n;
    };
    const quad = (a, b, c, d) => {
      this.trisTotal += 2;
      if (this.skipRaster) return;
      if (this.trisThisFrame >= this.triBudget) { this.trisDropped += 2; return; }
      this.rasterTri(a, b, c); this.rasterTri(a, c, d);
    };
    // Una primitiva que cruza el plano cercano se descarta entera (recortarla perdería el ensanchado en pantalla)
    if (prim === 7) {
      for (let i = 0; i < count; i++) {
        const o = i * VS;
        if (!inside(o)) continue;
        quad(corner(o, -h, -h), corner(o, h, -h), corner(o, h, h), corner(o, -h, h));
      }
    } else {
      const step = prim === 5 ? 2 : 1;
      for (let i = 0; i + 1 < count; i += step) {
        const a = i * VS, b = (i + 1) * VS;
        if (!inside(a) || !inside(b)) continue;
        const dx = V[b] - V[a], dy = V[b + 1] - V[a + 1];
        const ox = Math.abs(dx) >= Math.abs(dy) ? 0 : h, oy = ox ? 0 : h;
        quad(corner(a, -ox, -oy), corner(b, -ox, -oy), corner(b, ox, oy), corner(a, ox, oy));
      }
    }
    st.cull = cull;
    if (hw !== null && st.hwRaw) hw.setRaw(true);
  }

  /* Recorte contra el plano cercano (z >= -w) y w > 0, luego rasterizado. */
  emitTri(a, b, c) {
    this.trisTotal++;
    if (this.skipRaster) return;                                 // frameskip: este frame no se pinta
    if (this.trisThisFrame >= this.triBudget) { this.trisDropped++; return; }
    const V = this._V, inside = o => V[o + V_CLIP + 3] > 1e-6 && V[o + V_CLIP + 2] + V[o + V_CLIP + 3] >= 0;
    const ia = inside(a), ib = inside(b), ic = inside(c);
    if (ia && ib && ic) { this.rasterTri(a, b, c); return; }
    if (!ia && !ib && !ic) return;
    let poly = [a, b, c];
    for (const plane of [0, 1]) {
      const d = o => plane === 0 ? V[o + V_CLIP + 3] - 1e-6 : V[o + V_CLIP + 2] + V[o + V_CLIP + 3];
      const out = [];
      for (let k = 0; k < poly.length; k++) {
        const p = poly[k], q = poly[(k + 1) % poly.length], dp = d(p), dq = d(q);
        if (dp >= 0) out.push(p);
        if ((dp >= 0) !== (dq >= 0)) {
          const t = dp / (dp - dq), n = this.newClipVertex();
          for (let j = 0; j < VS; j++) V[n + j] = V[p + j] + (V[q + j] - V[p + j]) * t;
          this.projectVertex(V, n);
          out.push(n);
        }
      }
      poly = out;
      if (poly.length < 3) return;
    }
    for (let k = 1; k + 1 < poly.length; k++) this.rasterTri(poly[0], poly[k], poly[k + 1]);
  }
  newClipVertex() {
    const o = this._vTop++ * VS;
    if (o + VS > this._V.length) { const n = new Float64Array(this._V.length * 2); n.set(this._V); this._V = n; }
    return o;
  }

  rasterTri(a, b, c) {
    const V = this._V, st = this.drawState;
    const area = (V[b] - V[a]) * (V[c + 1] - V[a + 1]) - (V[c] - V[a]) * (V[b + 1] - V[a + 1]);
    if (!(Math.abs(area) > 1e-9)) return;
    // Cara frontal = sentido horario en pantalla (área > 0 con y hacia abajo). cull 1 = traseras, 2 = frontales
    if ((st.cull === 1 && area < 0) || (st.cull === 2 && area > 0)) return;
    this.trisThisFrame++;
    if (st.hwOk) { if (area > 0) this.hw.pushTri(V, a, b, c); else this.hw.pushTri(V, a, c, b); }
    if (st.raster) { if (area > 0) st.raster(st.S, V, a, b, c); else st.raster(st.S, V, a, c, b); }
  }

  /* ---------------- Copias del EFB (BP 0x52) ---------------- */
  efbCopy(val) {
    this.stateDirty = true; this.texGen++;               // las texturas de la GPU pueden cambiar
    const tl = this.bp[0x49], wh = this.bp[0x4A];
    const sx = tl & 0x3FF, sy = (tl >>> 10) & 0x3FF;
    const w = Math.min(this.efbW - sx, (wh & 0x3FF) + 1), h = Math.min(this.efbH - sy, ((wh >>> 10) & 0x3FF) + 1);
    const dst = ((this.bp[0x4B] & 0x00FFFFFF) << 5) & 0x01FFFFFF, stride = (this.bp[0x4D] & 0x3FF) * 32;
    if (w > 0 && h > 0 && this.useHw && !this.skipRaster) {
      if (this.renderMode === "gpu" && (val & (1 << 14))) {
        // Copia al XFB: se queda en la GPU; en la RAM solo se escribe una firma para detectar si la CPU lo pisa
        const yScale = (val & (1 << 10)) && (this.bp[0x4E] & 0x1FF) ? 256 / (this.bp[0x4E] & 0x1FF) : 1;
        const lines = Math.min(576, Math.max(1, Math.floor(1 + (h - 1) * yScale)));
        if (dst > 0 && dst + 8 <= MEM1_SIZE) {
          const x = this.hw.copyToXfb(dst, sx, sy, w, h, lines);
          const m = this.bus.mem8, sig = (0x43570000 | (++this.xfbSig & 0xFFFF)) >>> 0;
          x.sig = sig; m[dst] = 0x43; m[dst + 1] = 0x57; m[dst + 2] = (sig >>> 8) & 255; m[dst + 3] = sig & 255;
          this.lastCopyAddr = dst; this.copiesSinceShow++; this.xfbGen.set(dst, this.efbCopies + 1);
          this.xfbInfo = { addr: dst, w: w & ~1, h: lines, stride: (this.bp[0x4D] & 0x3FF) * 32 || w * 2, gpu: true };
        }
        this.trisThisFrame = 0; this.hw.endFrame();
        if ((this.frameNo & 63) === 0) this.dropStaleCopies();
        this.efbCopies++; this.frameNo++; this.stateDirty = true;
        if ((val & (1 << 11))) this.clearEfb(sx, sy, w, h);
        return;
      }
      // Copias diminutas (≤ 32×32 px de origen): van también a la RAM. Algunos juegos no las usan como textura sino
      // que la CPU lee los píxeles (p. ej. la Z alrededor del sol para medir cuánto se ve) y, si se quedaran solo en
      // la GPU, la CPU leería la firma y basura. Leer pocas filas cuesta poco.
      const tiny = w * h <= 1024;
      if (this.renderMode === "gpu" && !tiny && this.copyEfbToGpuTexture(val, dst, sx, sy, w, h, stride)) {
        if ((val & (1 << 11))) this.clearEfb(sx, sy, w, h);
        return;
      }
      if (this.renderMode === "gpu") {
        // Copia a textura: lee de la GPU solo las filas que copia
        this.hw.readColor(this.efb, sy, h);
        if ((this.bp[0x43] & 7) !== 1) { const e = this.efb32; for (let i = sy * this.efbW, n = (sy + h) * this.efbW; i < n; i++) e[i] |= 0xFF000000; }
        if (!(val & (1 << 14)) && (this.bp[0x43] & 7) === 3) this.hw.readDepth(this.zbuf, sy, h);
      } else if (val & (1 << 14)) this.compareFrame(sx, sy, w, h);
    }
    if (w > 0 && h > 0) {
      if (val & (1 << 14)) {                       // copia al XFB (frame terminado)
        const yScale = (val & (1 << 10)) && (this.bp[0x4E] & 0x1FF) ? 256 / (this.bp[0x4E] & 0x1FF) : 1;
        const lines = Math.min(576, Math.max(1, Math.floor(1 + (h - 1) * yScale)));
        const rowStride = stride || w * 2;
        // En un frame saltado el EFB todavía tiene el último frame pintado: se copia ese.
        if (dst > 0) {
          this.copyEfbToXfb(dst, sx, sy, w, h, lines, yScale, rowStride);
          this.lastCopyAddr = dst; this.copiesSinceShow++; this.xfbGen.set(dst, this.efbCopies + 1);
          this.xfbInfo = { addr: dst, w: w & ~1, h: lines, stride: rowStride };
        }
        this.trisThisFrame = 0;
        if (this.hw !== null) this.hw.endFrame();
        this.efbCopies++; this.frameNo++; this.stateDirty = true;
        this.skipRaster = this.skipEvery > 0 && this.renderMode !== "gpu" && (this.efbCopies % (this.skipEvery + 1)) !== 0;
      } else if (dst > 0) {                         // copia a textura (sombras, reflejos, efectos…)
        // También en frames saltados: si el juego alterna dos texturas de copia (agua, reflejos), saltarla
        // dejaría una de ellas sin escribir nunca y se vería ruido de memoria sin inicializar.
        this.copyEfbToTexture(val, dst, sx, sy, w, h, stride);
      }
    }
    if ((val & (1 << 11)) && !this.skipRaster) this.clearEfb(sx, sy, w, h);
  }

  /* ---------------- Acceso de la CPU al EFB (0x08000000) ----------------
   * La CPU puede leer y escribir píxeles sueltos del EFB por una ventana de memoria física:
   *   dirección = 0x08000000 | tipo << 22 | y << 12 | x << 2   (tipo 0 = color, 1 = Z)
   * El color se lee como 0xAARRGGBB (sin alfa en el formato RGB8 → 0xFF) y la Z como el entero de 24 bits.
   * Sunshine lo usa para saber si el sol está tapado: lee la Z donde cae el sol y, si es la del fondo, pinta el
   * deslumbramiento y los destellos de la lente. Antes la ventana devolvía 0 y el juego no podía decidirlo bien.
   * En la GPU, leer un píxel obliga a esperarla; por eso se leen 16 filas enteras una vez y se reutilizan mientras no
   * se dibuje ni se borre nada (el juego suele mirar varios píxeles cercanos seguidos). */
  efbPeek(p) {
    const x = (p >>> 2) & 0x3FF, y = (p >>> 12) & 0x3FF, isZ = ((p >>> 22) & 3) === 1;
    if (x >= this.efbW || y >= this.efbH) return 0;
    const i = y * this.efbW + x;
    if (this.renderMode === "gpu" && this.hw) {
      const hw = this.hw;
      if (hw.nv > 0 || hw.ni > 0) hw.flush();
      const gen = hw.draws * 4096 + this.efbWrites, rows = isZ ? this.peekZRows : this.peekCRows;
      if (rows[y] !== gen) {
        // 16 filas de una vez: esperar a la GPU cuesta mucho más que los datos, y se miran píxeles de filas vecinas
        const y0 = y & ~15, h = Math.min(16, this.efbH - y0);
        if (isZ) hw.readDepth(this.zbuf, y0, h); else hw.readColor(this.efb, y0, h);
        rows.fill(gen, y0, y0 + h);
      }
    }
    this.efbPeeks++;
    if (isZ) return Math.max(0, Math.min(ZMAX, this.zbuf[i] | 0));
    const c = this.efb32[i], hasA = (this.bp[0x43] & 7) === 1;
    return ((hasA ? (c >>> 24) : 0xFF) << 24 | (c & 255) << 16 | (c & 0xFF00) | ((c >>> 16) & 255)) >>> 0;
  }
  /* Escritura de un píxel (color 0xAARRGGBB o Z de 24 bits) por la misma ventana. */
  efbPoke(p, v) {
    const x = (p >>> 2) & 0x3FF, y = (p >>> 12) & 0x3FF, isZ = ((p >>> 22) & 3) === 1;
    if (x >= this.efbW || y >= this.efbH) return;
    const i = y * this.efbW + x;
    this.efbWrites++;
    if (isZ) {
      const z = v & 0xFFFFFF;
      if (this.useHw) this.hw.clear(x, y, 1, 1, 0, 0, 1, 0, z);
      this.zbuf[i] = z;
    } else {
      const rgba = ((v >>> 16) & 255 | (v & 0xFF00) | (v & 255) << 16 | (v >>> 24) << 24) >>> 0;
      if (this.useHw) this.hw.clear(x, y, 1, 1, 1, 1, 0, rgba, 0);
      this.efb32[i] = rgba;
    }
  }

  clearEfb(sx, sy, w, h) {
    this.efbWrites++;
    const blend = this.bp[0x41], colUpd = (blend >>> 3) & 1, alpUpd = (blend >>> 4) & 1, zUpd = (this.bp[0x40] >>> 4) & 1;
    if (this.useHw) {
      this.hw.clear(sx, sy, Math.min(w, this.efbW - sx), Math.min(h, this.efbH - sy), colUpd, alpUpd, zUpd, this.clearColor, this.clearZ);
      if (this.renderMode === "gpu") return;
    }
    const W = this.efbW, e = this.efb32, zb = this.zbuf, z = this.clearZ;
    const mask = ((colUpd ? 0x00FFFFFF : 0) | (alpUpd ? 0xFF000000 : 0)) >>> 0, c = this.clearColor & mask;
    for (let y = sy; y < Math.min(this.efbH, sy + h); y++) {
      const i0 = y * W + sx, i1 = i0 + Math.min(w, W - sx);
      if (mask === 0xFFFFFFFF) e.fill(c, i0, i1);
      else if (mask) for (let i = i0; i < i1; i++) e[i] = ((e[i] & ~mask) | c) >>> 0;
      if (zUpd) zb.fill(z, i0, i1);
    }
  }

  copyEfbToXfb(dst, sx, sy, w, h, lines, yScale, stride) {
    const m = this.bus.mem8, e = this.efb, W = this.efbW;
    if (!m) return;
    lines = Math.min(lines, Math.floor((MEM1_SIZE - dst) / stride));
    for (let y = 0; y < lines; y++) {
      const srcY = sy + Math.min(h - 1, Math.floor(y / yScale));
      const row = (srcY * W + sx) * 4, d0 = dst + y * stride;
      for (let x = 0; x + 1 < w; x += 2) {
        const i0 = row + x * 4, i1 = i0 + 4;
        const r0 = e[i0], g0 = e[i0 + 1], b0 = e[i0 + 2], r1 = e[i1], g1 = e[i1 + 1], b1 = e[i1 + 2];
        // BT.601 en enteros (rango limitado 16-235 / 16-240)
        const Y0 = ((66 * r0 + 129 * g0 + 25 * b0 + 128) >> 8) + 16;
        const Y1 = ((66 * r1 + 129 * g1 + 25 * b1 + 128) >> 8) + 16;
        const ra = (r0 + r1) >> 1, ga = (g0 + g1) >> 1, ba = (b0 + b1) >> 1;
        const U = ((-38 * ra - 74 * ga + 112 * ba + 128) >> 8) + 128;
        const V = ((112 * ra - 94 * ga - 18 * ba + 128) >> 8) + 128;
        const d = d0 + x * 2;
        m[d] = Y0; m[d + 1] = U; m[d + 2] = Y1; m[d + 3] = V;
      }
    }
    this.bus.notifyRange(dst, lines * stride);
  }

  /* Copia EFB→textura que se queda en la GPU (ver GxHardware.copyToTexture). En la RAM solo se escribe
   * una firma en los 4 primeros bytes; bindTexture la reconoce y usa la textura de la GPU. */
  copyEfbToGpuTexture(val, dst, sx, sy, w, h, stride) {
    const fmt = ((val >>> 4) & 7) | (((val >>> 3) & 1) << 3), intensity = (val >>> 15) & 1, half = (val >>> 9) & 1;
    const layout = EFB_COPY_LAYOUT[fmt], pix = this.bp[0x43] & 7, isZ = pix === 3;
    if (layout === undefined || dst + 4 > MEM1_SIZE) return false;
    const ow = half ? w >> 1 : w, oh = half ? h >> 1 : h;
    const e = this.hw.copyToTexture(dst, sx, sy, ow, oh, half, isZ, pix === 1, fmt, intensity && !isZ, layout);
    if (!e) return false;
    const [bw, bh, bsz] = TEX_BLOCK[layout];
    e.stride = stride; e.len = Math.min(MEM1_SIZE - dst, (stride > 0 ? stride : Math.ceil(ow / bw) * bsz) * Math.ceil(oh / bh));
    const m = this.bus.mem8, sig = (0xC0 << 24 | (++this.xfbSig & 0xFFFFFF)) >>> 0;
    e.sig = sig; m[dst] = sig >>> 24; m[dst + 1] = (sig >>> 16) & 255; m[dst + 2] = (sig >>> 8) & 255; m[dst + 3] = sig & 255;
    this.texCopies++;
    this.invalidateTextures(dst, e.len); this.bus.notifyRange(dst, e.len);
    return true;
  }
  /* Escribe en la RAM una copia que se había quedado en la GPU. */
  materializeCopy(dst, e) {
    const px = this.hw.readCopy(e), w = e.w;
    this.hw.dropCopy(dst);
    encodeGxTexture(this.bus.mem8, dst, e.w, e.h, e.layout, false, e.stride, (x, y) => px[y * w + x]);
    this.invalidateTextures(dst, e.len); this.bus.notifyRange(dst, e.len);
  }
  /* Las copias que el juego ya pisó en la RAM no se volverán a usar: se liberan. Antes solo se borraban si el juego
   * leía justo esa dirección, y con direcciones que cambian (cada zona del juego) la memoria de vídeo crecía sin fin. */
  dropStaleCopies() {
    const m = this.bus.mem8;
    for (const [a, c] of this.hw.copies)
      if (((m[a] << 24 | m[a + 1] << 16 | m[a + 2] << 8 | m[a + 3]) >>> 0) !== c.sig) this.hw.dropCopy(a);
  }

  copyEfbToTexture(val, dst, sx, sy, w, h, stride) {
    const fmt = ((val >>> 4) & 7) | (((val >>> 3) & 1) << 3), intensity = (val >>> 15) & 1, half = (val >>> 9) & 1;
    const isZ = (this.bp[0x43] & 7) === 3;
    const e = this.efb32, zb = this.zbuf, W = this.efbW;
    const px = isZ
      ? (x, y) => { const z = zb[y * W + x] | 0; return ((255 << 24) | ((z & 255) << 16) | (((z >>> 8) & 255) << 8) | ((z >>> 16) & 255)) >>> 0; }
      : (x, y) => e[y * W + x];
    let src, ow = w, oh = h;
    if (half) {
      ow = w >> 1; oh = h >> 1;
      src = (x, y) => {
        const X = sx + x * 2, Y = sy + y * 2, a = px(X, Y), b = px(X + 1, Y), c = px(X, Y + 1), d = px(X + 1, Y + 1);
        let out = 0;
        for (let s = 0; s < 32; s += 8) out |= ((((a >>> s) & 255) + ((b >>> s) & 255) + ((c >>> s) & 255) + ((d >>> s) & 255) + 2) >> 2) << s;
        return out >>> 0;
      };
    } else src = (x, y) => px(sx + x, sy + y);
    if (ow <= 0 || oh <= 0) return;
    const len = encodeGxTexture(this.bus.mem8, dst, ow, oh, fmt, intensity && !isZ, stride, src);
    this.texCopies++;
    if (len > 0) { this.invalidateTextures(dst, len); this.bus.notifyRange(dst, len); }
  }

  /* ---------------- Presentación ---------------- */
  /* Sube el XFB activo a la GPU y lo dibuja. Si no hubo copias nuevas, solo re-sube cada pocos
   * frames (por si el juego escribe el XFB con la CPU, p. ej. vídeos). */
  /* Modo comparación: imagen de la GPU frente a la del software en el rectángulo copiado al XFB. */
  compareFrame(sx, sy, w, h) {
    const c = this.cmp, a = c.buf, b = this.efb, W = this.efbW;
    this.hw.readColor(a, sy, h);
    let bad = 0;
    for (let y = sy; y < sy + h; y++) for (let x = sx, i = (y * W + sx) * 4; x < sx + w; x++, i += 4) {
      if (Math.abs(a[i] - b[i]) > 12 || Math.abs(a[i + 1] - b[i + 1]) > 12 || Math.abs(a[i + 2] - b[i + 2]) > 12) bad++;
    }
    c.frames++; c.last = bad / (w * h); if (c.last > c.worst) { c.worst = c.last; c.worstFrame = this.efbCopies; }
    if (c.last > 0.01) c.bad++;
    this.hw.uploadColor(this.efb);                                   // la GPU sigue desde la imagen buena
  }

  /* El lienzo se dibuja a la resolución real de la pantalla (tamaño CSS × devicePixelRatio): antes era de
   * 640×480 y el navegador lo ampliaba, borroso. */
  fitCanvas() {
    const c = this.canvas;
    if (!c || typeof c.clientWidth !== "number") return;
    // Leer clientWidth obliga al navegador a recalcular el diseño si algo de la página cambió (las estadísticas
    // cambian cada segundo): solo se lee cuando el ResizeObserver avisa de un cambio de tamaño (o de zoom).
    if (this._fitObs === undefined) {
      this._fitDirty = true;
      this._fitObs = typeof ResizeObserver === "function" ? new ResizeObserver(() => { this._fitDirty = true; }) : null;
      // En píxeles de dispositivo: avisa también si cambia devicePixelRatio (otra pantalla, zoom) sin cambiar el
      // tamaño CSS. Firefox no conoce esa caja: ahí la normal.
      if (this._fitObs) try { this._fitObs.observe(c, { box: "device-pixel-content-box" }); } catch (e) { this._fitObs.observe(c); }
    }
    if (this._fitObs && !this._fitDirty) return;
    this._fitDirty = false;
    const dpr = (typeof devicePixelRatio === "number" && devicePixelRatio > 0) ? devicePixelRatio : 1;
    const w = Math.min(3840, Math.round(c.clientWidth * dpr)), h = Math.min(2160, Math.round(c.clientHeight * dpr));
    if (w >= 64 && h >= 48 && (w !== c.width || h !== c.height)) { c.width = w; c.height = h; }
  }
  /* Resolución interna del renderizador de la GPU (1 = nativa 640×528 … 4). Devuelve la aplicada. */
  setResScale(k) {
    if (this.glLost) { this.lostScale = k; return k; }
    return this.hw ? this.hw.setScale(k) : 1;
  }

  /* ¿El lienzo ya muestra este XFB? Un juego a 30 fps en un monitor de 60-144 Hz repite cada imagen varias veces: si no
   * se dibuja en el lienzo, el navegador conserva la anterior y se ahorra pintarla y componerla otra vez. Se redibuja de
   * todos modos cada 15 refrescos, si cambia el tamaño y cuando lo pide una captura (forcePresent). */
  samePicture(xfb) {
    const s = this.shown, c = this.canvas;
    if (!s || this.forcePresent || this.renderMode !== "gpu") { this.forcePresent = false; return false; }
    const m = this.bus.mem8, a = s.a;
    return s.xfb === xfb && s.w === c.width && s.h === c.height && s.near === this.pixelated && ++s.n < 15 &&
      this.hw.xfbs.has(a) && this.hw.xfbs.get(a).sig === s.sig &&
      m[a] === 0x43 && m[a + 1] === 0x57 && ((m[a + 2] << 8) | m[a + 3]) === (s.sig & 0xFFFF);
  }

  renderFrame(isRunning) {
    const gl = this.gl;
    if (!gl || !this.shadersOk || this.glLost) return false;
    const xfb = this.getActiveXfbPhys();
    this.fitCanvas();
    if (this.hw !== null) {
      this.hw.flush();
      if (this.samePicture(xfb)) { gl.flush(); return true; }
      this.hw.restoreDefault();
    }
    this.shown = null;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    // XFB que se quedó en la GPU (y la CPU no lo ha sobrescrito): se dibuja directamente
    if (xfb > 0 && this.hw !== null && this.renderMode === "gpu" && this.rgbProg) {
      // (el VI puede apuntar a la segunda línea del mismo XFB en modo entrelazado)
      let x = this.hw.xfbs.get(xfb), a = xfb;
      if (!x) for (const [k, v] of this.hw.xfbs) if (xfb > k && xfb - k <= 2 * 1440) { x = v; a = k; break; }
      const m = this.bus.mem8;
      if (x && m[a] === 0x43 && m[a + 1] === 0x57 && ((m[a + 2] << 8) | m[a + 3]) === (x.sig & 0xFFFF)) {
        gl.useProgram(this.rgbProg);
        const S = x.S || 1;
        gl.uniform2f(this.uSizeRgb, x.w * S, x.h * S); gl.uniform2f(this.uTexSzRgb, x.tw || 720, x.th || 576);
        gl.uniform2f(this.uRatioRgb, x.w * S / this.canvas.width, x.h * S / this.canvas.height); gl.uniform1i(this.uNearRgb, this.pixelated ? 1 : 0);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, x.tex);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        this.shown = { xfb, a, sig: x.sig, w: this.canvas.width, h: this.canvas.height, near: this.pixelated, n: 0 };
        this.copiesSinceShow = 0;
        this.modeLabel = "GPU " + hex32(xfb) + " " + x.w + "×" + x.h + " • " + this.trisTotal + " tri";
        return true;
      }
    }
    if (xfb > 0 && this.bus.mem8) {
      const g = this.xfbGeometry(xfb);
      const texels = Math.min(this.texW, g.w >> 1), rows = Math.min(this.texH, g.h), rowTexels = g.stride >> 2;
      this.framesSinceUpload++;
      if (this.copiesSinceShow > 0 || this.framesSinceUpload >= 4) {
        const need = (rows - 1) * g.stride + texels * 4;
        if (xfb + need <= MEM1_SIZE && texels > 0 && rows > 0) {
          gl.bindTexture(gl.TEXTURE_2D, this.xfbTex);
          gl.pixelStorei(gl.UNPACK_ROW_LENGTH, rowTexels);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, texels, rows, gl.RGBA, gl.UNSIGNED_BYTE, this.bus.mem8.subarray(xfb, xfb + need));
          gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        }
        this.copiesSinceShow = 0; this.framesSinceUpload = 0;
      }
      gl.useProgram(this.xfbProg);
      gl.uniform2f(this.uSize, texels * 2, rows);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.xfbTex);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      this.modeLabel = "XFB " + hex32(xfb) + " " + (texels * 2) + "×" + rows + " • " + this.trisTotal + " tri";
      return true;
    }
    gl.clearColor(0.04, 0.05, 0.09, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.modeLabel = isRunning ? "Arrancando… (sin XFB todavía)" : "WebGL2 640×480 (Listo)";
    return false;
  }
}

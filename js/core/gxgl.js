/* WasmCube — renderizador del EFB por GPU (WebGL2).
 *
 * La transformación de vértices, la iluminación y el recorte siguen en la CPU (gpu.js); aquí solo se
 * pintan los triángulos ya proyectados. Cada configuración de TEV/prueba alfa se traduce a un fragment
 * shader GLSL con aritmética entera (las mismas fórmulas que el rasterizador por software), y la mezcla,
 * la prueba Z, el scissor y las máscaras de escritura se hacen con el estado fijo de WebGL.
 *
 * El EFB es un framebuffer de 640×528 con tres adjuntos: color RGBA8, profundidad de 24 bits y una copia
 * de la Z como entero (R32UI) para poder leerla en las copias de profundidad a textura. Las filas del
 * framebuffer coinciden con las del EFB (y = 0 arriba), así la lectura no necesita voltear la imagen.
 *
 * Los triángulos se acumulan en un lote mientras el estado no cambia; gpu.js llama a flush() antes de
 * tocar cualquier registro BP (TEV, mezcla, texturas…) y antes de leer o borrar el EFB. */
"use strict";

const HW_FLOATS = 36;                 // floats por vértice: x,y,z,1/w, color0, color1, (s,t,q)×8 (= V[0..35])
const HW_ZMAX = 16777215;
// Ajuste de rango de la niebla (ver fogParams en gpu.js): ze *= r(|x − centro|), interpolando las 10 muestras
const FOG_RANGE_GLSL = "if(uFogR.x>0.0){float d=abs(gl_FragCoord.x-uFogR.y)*uFogR.z;int ri=min(int(d),9);" +
  "float rr=ri<9?mix(uFogK[ri],uFogK[ri+1],d-float(ri)):uFogK[9];ze*=rr;}";
const RAW_MAX = 65536;
// Factores de mezcla del GX → GL (6 y 7 = alfa del destino, dependen de si el EFB tiene alfa)
const BLEND_SRC = [0, 1, 0x0306, 0x0307, 0x0302, 0x0303];   // ZERO ONE DST_COLOR ONE_MINUS_DST_COLOR SRC_ALPHA ONE_MINUS_SRC_ALPHA
const BLEND_DST = [0, 1, 0x0300, 0x0301, 0x0302, 0x0303];   // ZERO ONE SRC_COLOR ONE_MINUS_SRC_COLOR SRC_ALPHA ONE_MINUS_SRC_ALPHA
/* ¿Mismos valores? (para no repetir uniforms) */
function sameInts(a, b) {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
/* Copia de `b` para comparar la próxima vez; reutiliza `a` si es del mismo tamaño (se llama cientos de veces por frame) */
function keepInts(a, b) {
  if (!a || a.length !== b.length) return b.slice();
  for (let i = 0; i < a.length; i++) a[i] = b[i];
  return a;
}

class GxHardware {
  constructor(gl, W, H) {
    this.gl = gl; this.W = W; this.H = H; this.S = 1;     // S = resolución interna (EFB de W·S × H·S)
    this.parallel = gl.getExtension("KHR_parallel_shader_compile");
    this.ok = false; this.error = "";
    this.progs = new Map(); this.samplers = new Map(); this.texByData = new Map();
    this.verts = new Float32Array(HW_FLOATS * 3 * 8192); this.nv = 0;
    this.rawVerts = new Float32Array(RAW_FLOATS * RAW_MAX); this.rawBytes = new Uint8ClampedArray(this.rawVerts.buffer);
    this.rawWords = new Uint32Array(this.rawVerts.buffer); this.rawPairs = new Float64Array(this.rawVerts.buffer); this.rawIdx = new Uint32Array(RAW_MAX * 3); this.nr = 0; this.ni = 0;
    this.xfWords = null; this.xfF32 = null; this.mtxVer = 0; this.xrVer = 0; this.xfDirty = 0x1FFFF; this.rawOk = false; this.multi = false;
    this.cur = null; this.draws = 0; this.frame = 0; this.xfbs = new Map(); this.copies = new Map();
    // Shader universal del TEV (?uber=0 vuelve a un programa por configuración) y caché de texturas por unidad
    this.useUber = typeof location === "undefined" || new URLSearchParams(location.search).get("uber") !== "0";
    this.uberCache = new Map(); this.unitTex = new Array(8).fill(null); this.unitSmp = new Array(8).fill(undefined);
    try { this.init(); this.ok = true; } catch (e) { this.error = String(e && e.message || e); console.warn("GX GPU no disponible:", e); }
  }

  /* Texturas del EFB (color, Z entera y profundidad) al tamaño de la resolución interna. */
  makeEfb() {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    const gl = this.gl, W = this.W * this.S, H = this.H * this.S;
    const mkTex = (ifmt, fmt, type) => {
      const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, W, H, 0, fmt, type, null);
      return t;
    };
    this.colorTex = mkTex(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    this.zTex = mkTex(gl.R32UI, gl.RED_INTEGER, gl.UNSIGNED_INT);
    this.depthRb = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, this.depthRb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, W, H);
    this.fbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.colorTex, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, this.zTex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.depthRb);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error("framebuffer incompleto 0x" + status.toString(16));
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.disable(gl.SCISSOR_TEST); gl.colorMask(true, true, true, true); gl.depthMask(true);
    gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 1]); gl.clearBufferuiv(gl.COLOR, 1, [HW_ZMAX, 0, 0, 0]);
    gl.clearBufferfv(gl.DEPTH, 0, [1]);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.invalidateUnits();
  }

  /* Cambia la resolución interna (1 = nativa 640×528). Lo que había en el EFB se conserva escalado; los XFB
   * de la GPU se rehacen en la siguiente copia. Devuelve la escala aplicada. */
  setScale(k) {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    k = Math.max(1, Math.min(4, k | 0));
    const gl = this.gl, max = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) | 0;
    while (k > 1 && (this.W * k > max || this.H * k > max)) k--;
    if (k === this.S || !this.ok) return this.S;
    this.flush(); this.gsOk = false;
    const old = { c: this.colorTex, z: this.zTex, d: this.depthRb, f: this.fbo, S: this.S };
    this.S = k;
    // Sin memoria de vídeo para esa resolución: se queda la que había (antes el error impedía hasta abrir la página)
    try { this.makeEfb(); }
    catch (e) {
      console.warn("GX GPU: sin memoria para la resolución " + k + "×:", e);
      gl.deleteTexture(this.colorTex); gl.deleteTexture(this.zTex); gl.deleteRenderbuffer(this.depthRb); gl.deleteFramebuffer(this.fbo);
      this.colorTex = old.c; this.zTex = old.z; this.depthRb = old.d; this.fbo = old.f; this.S = old.S;
      this.restoreDefault();
      return this.S;
    }
    // Copia escalada del contenido anterior (color y Z), para que el cambio en marcha no deje un frame negro
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, old.f); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.fbo);
    gl.readBuffer(gl.COLOR_ATTACHMENT0); gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.NONE]);
    gl.blitFramebuffer(0, 0, this.W * old.S, this.H * old.S, 0, 0, this.W * k, this.H * k, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.readBuffer(gl.COLOR_ATTACHMENT1); gl.drawBuffers([gl.NONE, gl.COLOR_ATTACHMENT1]);
    gl.blitFramebuffer(0, 0, this.W * old.S, this.H * old.S, 0, 0, this.W * k, this.H * k, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.blitFramebuffer(0, 0, this.W * old.S, this.H * old.S, 0, 0, this.W * k, this.H * k, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo); gl.readBuffer(gl.COLOR_ATTACHMENT0); gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.deleteTexture(old.c); gl.deleteTexture(old.z); gl.deleteRenderbuffer(old.d); gl.deleteFramebuffer(old.f);
    for (const x of this.xfbs.values()) { gl.deleteTexture(x.tex); gl.deleteFramebuffer(x.fbo); }
    this.xfbs.clear();
    this.restoreDefault();
    return k;
  }

  /* Framebuffers a resolución nativa (640×528) para leer el EFB a la RAM o subirlo desde ella con S > 1. */
  native() {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    if (this.nat) return this.nat;
    const gl = this.gl, W = this.W, H = this.H, n = {};
    const mk = (ifmt, fmt, type) => {
      const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, W, H, 0, fmt, type, null);
      const f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      return { t, f };
    };
    const c = mk(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE), z = mk(gl.R32UI, gl.RED_INTEGER, gl.UNSIGNED_INT);
    n.cTex = c.t; n.cFbo = c.f; n.zTex = z.t; n.zFbo = z.f;
    gl.bindTexture(gl.TEXTURE_2D, null); this.invalidateUnits();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    return (this.nat = n);
  }
  /* Baja las filas [y0, y0+h) del EFB escalado al framebuffer nativo indicado (adjunto 0 = color, 1 = Z). */
  downsample(att, y0, h) {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    const gl = this.gl, S = this.S, n = this.native();
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.fbo); gl.readBuffer(att ? gl.COLOR_ATTACHMENT1 : gl.COLOR_ATTACHMENT0);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, att ? n.zFbo : n.cFbo);
    gl.blitFramebuffer(0, y0 * S, this.W * S, (y0 + h) * S, 0, y0, this.W, y0 + h, gl.COLOR_BUFFER_BIT, att ? gl.NEAREST : gl.LINEAR);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.fbo); gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, att ? n.zFbo : n.cFbo);
  }

  init() {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    const gl = this.gl;
    this.makeEfb();

    this.vbo = gl.createBuffer(); this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao); gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    const st = HW_FLOATS * 4;
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, st, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, st, 16);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, st, 32);
    for (let i = 0; i < 8; i++) { gl.enableVertexAttribArray(3 + i); gl.vertexAttribPointer(3 + i, 3, gl.FLOAT, false, st, 48 + i * 12); }
    gl.bindVertexArray(null);

    // Geometría cruda + memoria XF (matrices, luces, registros) como textura entera para el vertex shader
    this.rawVbo = gl.createBuffer(); this.ibo = gl.createBuffer(); this.rawVao = gl.createVertexArray();
    gl.bindVertexArray(this.rawVao); gl.bindBuffer(gl.ARRAY_BUFFER, this.rawVbo); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    // Formato compacto (gpu.js, RAW_FLOATS): los bytes llegan al shader como flotantes 0-255, igual que antes
    const ra = (loc, n, off) => { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, n, gl.FLOAT, false, RAW_BYTES, off * 4); };
    const rb = (loc, n, off) => { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, n, gl.UNSIGNED_BYTE, false, RAW_BYTES, off); };
    ra(0, 3, 0); ra(1, 3, 3); rb(2, 4, RAW_COL); rb(3, 4, RAW_COL + 4);
    for (let t = 0; t < 8; t++) ra(4 + t, 2, 6 + t * 2);
    rb(12, 1, RAW_PM); rb(13, 4, RAW_PM + 1); rb(14, 4, RAW_PM + 5); rb(15, 3, RAW_FLAGS);
    gl.bindVertexArray(null);
    this.xfBound = false; this.xfTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.xfTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, 64, 17, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, null);

    this.white = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.white);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.restoreDefault();

    // Prueba de compilación: si el driver rechaza los shaders, se usa el software
    const test = this.program([{ cenv: 0x8fff0, aenv: 0x8ffc0, usesTex: false, usesRas: false, kc: 0, ka: 0, map: 0, coord: 0, chan: 0 }], [], [[0, 1, 2, 3], [0, 1, 2, 3], [0, 1, 2, 3], [0, 1, 2, 3]],
      { alpha: 0x3F0000, zmode: 0, blend: 0x18, dstAlpha: 0, pixFmt: 0, zEarly: 0 }, "test", false, true);
    if (!test) throw new Error("no compila el shader de prueba: " + this.error);
    // Transformación de vértices en la GPU (si el driver no la acepta, se queda en la CPU)
    this.rawVs = this.compile(gl.VERTEX_SHADER, GxHardware.rawVertexSource());
    if (this.rawVs) this.rawOk = !!this.program([{ cenv: 0x8fff0, aenv: 0x8ffc0, usesTex: false, usesRas: false, kc: 0, ka: 0, map: 0, coord: 0, chan: 0 }], [], [[0, 1, 2, 3], [0, 1, 2, 3], [0, 1, 2, 3], [0, 1, 2, 3]],
      { alpha: 0x3F0000, zmode: 0, blend: 0x18, dstAlpha: 0, pixFmt: 0, zEarly: 0 }, "test", true, true);
    else console.warn("GX GPU: vértices en la CPU:", this.error);
    // El shader universal se compila ya, en segundo plano: suele estar listo antes de que el juego dibuje
    if (this.useUber) {
      this.uberSrc = GxHardware.uberSource();
      if (this.rawOk) this.program(null, null, null, null, "#uber", true, false, this.uberSrc);
      this.program(null, null, null, null, "#uber", false, false, this.uberSrc);
    }
    // El de las copias EFB → textura también, para que el primer efecto que lo use no espere al compilador
    this.cpLink = this.linkCopyProgram();
  }

  /* ---------------- Shaders ---------------- */
  static vertexSource() {
    let s = "#version 300 es\nprecision highp float;\n";
    s += "layout(location=0) in vec4 aP;layout(location=1) in vec4 aC0;layout(location=2) in vec4 aC1;\n";
    for (let i = 0; i < 8; i++) s += `layout(location=${3 + i}) in vec3 aT${i};out vec3 vT${i};\n`;
    s += "out vec4 vC0;out vec4 vC1;out float vZw;out float vIw;uniform vec2 uHalf;\n";
    s += "void main(){float w=1.0/aP.w;gl_Position=vec4((aP.x/uHalf.x-1.0)*w,(aP.y/uHalf.y-1.0)*w,0.0,w);vZw=aP.z*w;vIw=w;vC0=aC0;vC1=aC1;";
    for (let i = 0; i < 8; i++) s += `vT${i}=aT${i};`;
    return s + "}";
  }

  /* Vertex shader completo de XF: matriz de posición, proyección, viewport, normales, iluminación de los dos
   * canales y generación de coordenadas de textura (las mismas fórmulas que transformVertex/lightChannel de
   * gpu.js). Lee la memoria XF de una textura RGBA32UI (palabra `a` = texel (a>>2)&63, fila a>>8) y los registros
   * (0x1000-0x105F) del uniform uXR. */
  static rawVertexSource() {
    let s = `#version 300 es
precision highp float;precision highp int;precision highp usampler2D;
layout(location=0) in vec3 aPos;layout(location=1) in vec3 aNrm;layout(location=2) in vec4 aC0;layout(location=3) in vec4 aC1;
`;
    for (let t = 0; t < 8; t++) s += `layout(location=${4 + t}) in vec2 aT${t};out vec3 vT${t};\n`;
    s += `layout(location=12) in float aPm;layout(location=13) in vec4 aTmA;layout(location=14) in vec4 aTmB;layout(location=15) in vec3 aFl;
uniform usampler2D uXF;uniform uvec4 uXR[24];uniform vec2 uHalf;uniform vec2 uScOff;uniform vec4 uPM[66];uniform vec3 uNM[34];
out vec4 vC0;out vec4 vC1;out float vZw;out float vIw;
uint X(int a){uvec4 t=texelFetch(uXF,ivec2((a>>2)&63,a>>8),0);int c=a&3;return c==0?t.x:(c==1?t.y:(c==2?t.z:t.w));}
float F(int a){return uintBitsToFloat(X(a));}
// Registros 0x1000-0x105F (viewport, proyección, canales, materiales, coordenadas): cambian casi en cada objeto
uint Y(int a){uvec4 t=uXR[a>>2];int c=a&3;return c==0?t.x:(c==1?t.y:(c==2?t.z:t.w));}
float G(int a){return uintBitsToFloat(Y(a));}
vec4 R4(int a){return uintBitsToFloat(texelFetch(uXF,ivec2((a>>2)&63,a>>8),0));}
vec4 UC(uint r){return vec4(float((r>>24)&255u),float((r>>16)&255u),float((r>>8)&255u),float(r&255u));}
vec4 lit(uint ctrl,uint matR,uint ambR,vec4 vcol,vec3 p,vec3 n,bool hasN){
  vec4 mat=(ctrl&1u)!=0u?vcol:UC(matR);
  if((ctrl&2u)==0u)return mat;
  vec4 l=(ctrl&0x40u)!=0u?vcol:UC(ambR);
  uint mask=((ctrl>>2)&15u)|(((ctrl>>11)&15u)<<4),dfn=(ctrl>>7)&3u,afn=(ctrl>>9)&3u;
  for(int li=0;li<8;li++){
    if((mask&(1u<<uint(li)))==0u)continue;
    int L=0x600+li*16;
    vec3 lv=vec3(F(L+10),F(L+11),F(L+12))-p;
    float d2=dot(lv,lv),dist=sqrt(d2);if(dist==0.0)dist=1.0;
    lv/=dist;
    vec3 A=vec3(F(L+4),F(L+5),F(L+6)),K=vec3(F(L+7),F(L+8),F(L+9)),D=vec3(F(L+13),F(L+14),F(L+15));
    float attn=1.0;
    if(afn==3u){float cs=max(0.0,dot(lv,D));float ca=max(0.0,A.x+A.y*cs+A.z*cs*cs);float da=K.x+K.y*dist+K.z*d2;attn=da>0.0?ca/da:0.0;}
    else if(afn==1u){float nd=hasN?dot(n,lv):1.0;float ndh=nd>=0.0?max(0.0,hasN?dot(n,D):1.0):0.0;float kl=dfn!=0u?length(K):1.0;if(kl==0.0)kl=1.0;
      float ca=max(0.0,A.x+A.y*ndh+A.z*ndh*ndh);float da=(K.x+K.y*ndh+K.z*ndh*ndh)/kl;attn=da>0.0?ca/da:0.0;}
    float diff=1.0;
    if(dfn!=0u&&hasN){float dd=dot(n,lv);diff=dfn==2u?max(0.0,dd):dd;}
    l+=diff*attn*UC(X(L+3));
  }
  return mat*clamp(l,0.0,255.0)/255.0;
}
void main(){
  int pm=int(aPm+0.5),b=min(pm,63)*4;
  vec4 P=vec4(aPos,1.0);
  int bi=b>>2;float vx=dot(uPM[bi],P),vy=dot(uPM[bi+1],P),vz=dot(uPM[bi+2],P);
  float cx,cy,cz,w;
  if(Y(0x26)==1u){cx=G(0x20)*vx+G(0x21);cy=G(0x22)*vy+G(0x23);cz=G(0x24)*vz+G(0x25);w=1.0;}
  else{cx=G(0x20)*vx+G(0x21)*vz;cy=G(0x22)*vy+G(0x23)*vz;cz=G(0x24)*vz+G(0x25);w=-vz;}
  float ox=G(0x1D)-342.0-uScOff.x,oy=G(0x1E)-342.0-uScOff.y;
  gl_Position=vec4((ox*w+cx*G(0x1A))/uHalf.x-w,(oy*w+cy*G(0x1B))/uHalf.y-w,0.5*(cz-w),w);
  vZw=G(0x1F)*w+cz*G(0x1C);vIw=w;
  bool hasN=aFl.x>0.5;vec3 n=vec3(0.0);
  if(hasN){int nb=pm&31;
    n=vec3(dot(uNM[nb],aNrm),dot(uNM[nb+1],aNrm),dot(uNM[nb+2],aNrm));
    float ln=length(n);if(ln>0.0)n/=ln;}
  int nch=int(min(2u,Y(0x09)&3u));vec3 vp=vec3(vx,vy,vz);
  vC0=vec4(0.0);vC1=vec4(0.0);
  if(nch>0)vC0=vec4(lit(Y(0x0E),Y(0x0C),Y(0x0A),aC0,vp,n,hasN).rgb,lit(Y(0x10),Y(0x0C),Y(0x0A),aC0,vp,n,hasN).a);
  if(nch>1)vC1=vec4(lit(Y(0x0F),Y(0x0D),Y(0x0B),aC1,vp,n,hasN).rgb,lit(Y(0x11),Y(0x0D),Y(0x0B),aC1,vp,n,hasN).a);
  vec2 TS[8]=vec2[8](aT0,aT1,aT2,aT3,aT4,aT5,aT6,aT7);
  float TM[8]=float[8](aTmA.x,aTmA.y,aTmA.z,aTmA.w,aTmB.x,aTmB.y,aTmB.z,aTmB.w);
  vec3 T[8];for(int i=0;i<8;i++)T[i]=vec3(0.0,0.0,1.0);
  int nt=int(Y(0x3F)&15u);bool dual=(Y(0x12)&1u)!=0u;
  for(int i=0;i<8;i++){
    if(i>=nt)break;
    uint info=Y(0x40+i);bool proj=((info>>1)&1u)!=0u,ab11=((info>>2)&1u)==0u;uint type=(info>>4)&7u,row=(info>>7)&31u;
    float s=0.0,t=0.0,q=1.0;
    if(type==0u){
      vec3 src=vec3(0.0,0.0,1.0);
      if(row==0u)src=aPos;else if(row==1u)src=aNrm;else if(row>=5u&&row<=12u)src=vec3(TS[row-5u],1.0);
      if(ab11)src.z=1.0;
      int mt=int(min(TM[i],63.0))*4;vec4 S4=vec4(src,1.0);
      int mi=mt>>2;s=dot(uPM[mi],S4);t=dot(uPM[mi+1],S4);if(proj)q=dot(uPM[mi+2],S4);
    }else if(type==1u){vec3 e=T[(info>>12)&7u];s=e.x;t=e.y;q=e.z!=0.0?e.z:1.0;}
    else{vec4 c=type==3u?vC1:vC0;s=c.r/255.0;t=c.g/255.0;}
    if(dual&&type==0u){
      uint post=Y(0x50+i);
      if(((post>>8)&1u)!=0u){float l=length(vec3(s,t,q));if(l==0.0)l=1.0;s/=l;t/=l;q/=l;}
      int pmx=0x500+int(post&63u)*4;vec4 S4=vec4(s,t,q,1.0);
      float s2=dot(R4(pmx),S4),t2=dot(R4(pmx+4),S4),q2=dot(R4(pmx+8),S4);
      s=s2;t=t2;q=proj?q2:1.0;
    }
    T[i]=vec3(s,t,q);
  }
`;
    for (let i = 0; i < 8; i++) s += `  vT${i}=T[${i}];\n`;
    return s + "}";
  }

  /* Traduce la configuración de TEV + prueba alfa a GLSL (mismas fórmulas enteras que compileRaster). */
  static fragmentSource(stages, coordProj, swaps, pe) {
    const L = ["#version 300 es", "precision highp float;precision highp int;precision highp usampler2D;"];
    const usedCoords = new Set(), usedMaps = new Set(), usesChan = [false, false];
    for (const s of stages) {
      if (s.usesTex) { usedCoords.add(s.coord); usedMaps.add(s.map); }
      if (s.usesRas && s.chan < 2) usesChan[s.chan] = true;
    }
    const ind = pe.ind || null;
    if (ind) for (const t of ind.st) { usedCoords.add(t.coord); usedMaps.add(t.map); }
    L.push("in vec4 vC0;in vec4 vC1;in float vZw;in float vIw;");
    for (const c of usedCoords) L.push(`in vec3 vT${c};`);
    for (const m of usedMaps) L.push(`uniform highp sampler2D uS${m};`);
    L.push("uniform int R[16];uniform int K[16];uniform float uConstA;uniform int uZPre;uniform float uLB[8];");
    if (pe.fog) L.push("uniform vec3 uFog;uniform vec3 uFogC;uniform vec3 uFogR;uniform float uFogK[10];");
    if (ind) L.push("uniform float uIM[21];");
    L.push("layout(location=0) out vec4 oC;layout(location=1) out uint oZ;");
    L.push("void main(){");
    for (let ch = 0; ch < 2; ch++) if (usesChan[ch]) {
      L.push(`ivec4 CH${ch}=clamp(ivec4(vC${ch}+0.5),0,255);int ch${ch}r=CH${ch}.x,ch${ch}g=CH${ch}.y,ch${ch}b=CH${ch}.z,ch${ch}a=CH${ch}.w;`);
    }
    for (const c of usedCoords) {
      L.push(`vec2 tc${c}=vT${c}.xy;`);
      if (coordProj[c]) L.push(`if(vT${c}.z!=0.0)tc${c}/=vT${c}.z;`);
    }
    L.push("int pR=R[0],pG=R[1],pB=R[2],pA=R[3],r0R=R[4],r0G=R[5],r0B=R[6],r0A=R[7],r1R=R[8],r1G=R[9],r1B=R[10],r1A=R[11],r2R=R[12],r2G=R[13],r2B=R[14],r2A=R[15];");
    L.push("int tR=255,tG=255,tB=255,tA=255,aR=0,aG=0,aB=0,aA=0,kR=0,kG=0,kB=0,kA=0;");
    if (ind) {
      // Búsquedas indirectas: s = alfa, t = azul, u = verde de la textura (coordenadas divididas por 2^escala)
      ind.st.forEach((t, i) => L.push(`ivec3 I${i}=ivec4(texture(uS${t.map},tc${t.coord}/vec2(${1 << t.ss}.0,${1 << t.ts}.0),uLB[${t.map}])*255.0+0.5).abg;`));
      L.push("vec2 prevUV=vec2(0.0),tci=vec2(0.0);int bumpA=0;");
    }

    const KCONST = [255, 223, 191, 159, 128, 96, 64, 32];
    const kSel = (sel, comp) => {
      if (sel < 8) return String(KCONST[sel]);
      if (sel >= 12 && sel <= 15) return `K[${(sel - 12) * 4 + comp}]`;
      if (sel >= 16) return `K[${((sel - 16) & 3) * 4 + ((sel - 16) >> 2)}]`;
      return "0";
    };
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
    const clampExpr = (v, cl) => cl ? `${v}=clamp(${v},0,255);` : `${v}=clamp(${v},-1024,1023);`;

    let lastDest = [0, 0];
    stages.forEach((st, si) => {
      L.push(`/* etapa ${si} */`);
      if (st.usesTex) {
        const sw = swaps[(st.aenv >>> 2) & 3];
        const cmd = ind ? ind.cmd[si] : 0;
        let tc = `tc${st.coord}`;
        if (cmd) {
          // Etapa con coordenadas indirectas, en téxeles: envolver la coordenada normal, sumar la anterior
          // (si se pide) y el desplazamiento de la matriz.
          const bt = cmd & 3, fmt = (cmd >>> 2) & 3, bias = (cmd >>> 4) & 7, bs = (cmd >>> 7) & 3, mid = (cmd >>> 9) & 15;
          const sw2 = (cmd >>> 13) & 7, tw = (cmd >>> 16) & 7, addPrev = (cmd >>> 20) & 1;
          const WRAP = [0, 256, 128, 64, 32, 16, -1, 0];
          L.push(`{vec2 sz=vec2(textureSize(uS${st.map},0));vec2 uv=tc${st.coord}*sz;`);
          const wrap = (c, w) => WRAP[w] === 0 ? "" : WRAP[w] < 0 ? `uv.${c}=0.0;` : `uv.${c}=mod(uv.${c},${WRAP[w]}.0);`;
          L.push(wrap("x", sw2) + wrap("y", tw));
          if (addPrev) L.push("uv+=prevUV;");
          if (bt < ind.st.length) {
            const mask = [255, 31, 15, 7][fmt], bOff = fmt === 0 ? -128 : 1;
            L.push(`ivec3 ic=I${bt}&${mask};`);
            if (bs) L.push(`bumpA=I${bt}[${bs - 1}]&${[0xF8, 0xE0, 0xF0, 0xF8][fmt]};`);
            const bv = [bias & 1 ? bOff : 0, bias & 2 ? bOff : 0, bias & 4 ? bOff : 0];
            if (bias) L.push(`ic+=ivec3(${bv.join(",")});`);
            L.push("vec3 c=vec3(ic);");
            if (mid >= 1 && mid <= 3) { const o = (mid - 1) * 6; L.push(`uv+=vec2(uIM[${o}]*c.x+uIM[${o + 1}]*c.y+uIM[${o + 2}]*c.z,uIM[${o + 3}]*c.x+uIM[${o + 4}]*c.y+uIM[${o + 5}]*c.z);`); }
            else if (mid >= 5 && mid <= 7) L.push(`uv+=tc${st.coord}*sz*c.x/256.0*uIM[${18 + mid - 5}];`);
            else if (mid >= 9 && mid <= 11) L.push(`uv+=tc${st.coord}*sz*c.y/256.0*uIM[${18 + mid - 9}];`);
          }
          L.push(`prevUV=uv;tci=uv/sz;}`);
          tc = "tci";
        }
        L.push(`{ivec4 T=ivec4(texture(uS${st.map},${tc},uLB[${st.map}])*255.0+0.5);tR=T[${sw[0]}];tG=T[${sw[1]}];tB=T[${sw[2]}];tA=T[${sw[3]}];}`);
      }
      if (st.usesRas) {
        if (st.chan < 2) {
          const sw = swaps[st.aenv & 3], src = ["r", "g", "b", "a"].map(n => "ch" + st.chan + n);
          L.push(`aR=${src[sw[0]]};aG=${src[sw[1]]};aB=${src[sw[2]]};aA=${src[sw[3]]};`);
        } else if (ind && (st.chan === 5 || st.chan === 6)) {
          // Alfa de relieve (bump alpha) de la última búsqueda indirecta; la versión normalizada rellena los bits bajos
          L.push(st.chan === 5 ? "aR=aG=aB=aA=bumpA;" : "aR=aG=aB=aA=bumpA|(bumpA>>5);");
        } else L.push("aR=aG=aB=aA=0;");
      }
      L.push(`kR=${kSel(st.kc, 0)};kG=${kSel(st.kc, 1)};kB=${kSel(st.kc, 2)};kA=${kSel(st.ka, 3)};`);
      const ce = st.cenv, cd = ce & 15, cc = (ce >>> 4) & 15, cb = (ce >>> 8) & 15, ca = (ce >>> 12) & 15;
      const cBias = (ce >>> 16) & 3, cOp = (ce >>> 18) & 1, cClamp = (ce >>> 19) & 1, cScale = (ce >>> 20) & 3, cDest = (ce >>> 22) & 3;
      const ae = st.aenv, ad = (ae >>> 4) & 7, ac = (ae >>> 7) & 7, ab = (ae >>> 10) & 7, aa = (ae >>> 13) & 7;
      const aBias = (ae >>> 16) & 3, aOp = (ae >>> 18) & 1, aClamp = (ae >>> 19) & 1, aScale = (ae >>> 20) & 3, aDest = (ae >>> 22) & 3;
      L.push("{");
      if (cBias !== 3) {
        for (const c of ["R", "G", "B"]) {
          L.push(`int c${c}=(${cIn(cc, c)})&255;int cc${c}=c${c}+(c${c}>>7);`);
          L.push(`int v${c}=${scaleExpr(`(${cIn(cd, c)})${cOp ? "-" : "+"}(((${cIn(ca, c)})&255)*(256-cc${c})+((${cIn(cb, c)})&255)*cc${c}>>8)${BIAS[cBias]}`, cScale)};`);
          L.push(clampExpr("v" + c, cClamp));
        }
      } else {
        const mode = (cScale << 1) | cOp;
        const a = c => `((${cIn(ca, c)})&255)`, b = c => `((${cIn(cb, c)})&255)`;
        const pack = f => mode < 2 ? f("R") : mode < 4 ? `(${f("G")}<<8|${f("R")})` : `(${f("B")}<<16|${f("G")}<<8|${f("R")})`;
        for (const c of ["R", "G", "B"]) {
          let cond;
          if (mode >= 6) cond = mode === 6 ? `${a(c)}>${b(c)}` : `${a(c)}==${b(c)}`;
          else cond = (mode & 1) ? `${pack(a)}==${pack(b)}` : `${pack(a)}>${pack(b)}`;
          L.push(`int v${c}=(${cIn(cd, c)})+((${cond})?((${cIn(cc, c)})&255):0);`);
          L.push(clampExpr("v" + c, cClamp));
        }
      }
      if (aBias !== 3) {
        L.push(`int cA=(${aIn(ac)})&255;int ccA=cA+(cA>>7);`);
        L.push(`int vA=${scaleExpr(`(${aIn(ad)})${aOp ? "-" : "+"}(((${aIn(aa)})&255)*(256-ccA)+((${aIn(ab)})&255)*ccA>>8)${BIAS[aBias]}`, aScale)};`);
      } else {
        const cond = aOp ? "==" : ">";
        L.push(`int vA=(${aIn(ad)})+((((${aIn(aa)})&255)${cond}((${aIn(ab)})&255))?((${aIn(ac)})&255):0);`);
      }
      L.push(clampExpr("vA", aClamp));
      L.push(`${REG[cDest]}R=vR;${REG[cDest]}G=vG;${REG[cDest]}B=vB;${REG[aDest]}A=vA;`);
      L.push("}");
      lastDest = [cDest, aDest];
    });
    const [fc, fa] = lastDest;
    L.push(`int fR=clamp(${REG[fc]}R,0,255),fG=clamp(${REG[fc]}G,0,255),fB=clamp(${REG[fc]}B,0,255),fA=clamp(${REG[fa]}A,0,255);`);

    // Prueba alfa
    const aRef0 = pe.alpha & 255, aRef1 = (pe.alpha >>> 8) & 255, aC0 = (pe.alpha >>> 16) & 7, aC1 = (pe.alpha >>> 19) & 7, aLogic = (pe.alpha >>> 22) & 3;
    const cmp = (fn, a, b) => ["false", `${a}<${b}`, `${a}==${b}`, `${a}<=${b}`, `${a}>${b}`, `${a}!=${b}`, `${a}>=${b}`, "true"][fn];
    const always = (aLogic === 0 && aC0 === 7 && aC1 === 7) || (aLogic === 1 && (aC0 === 7 || aC1 === 7));
    if (!always) {
      const e0 = cmp(aC0, "fA", aRef0), e1 = cmp(aC1, "fA", aRef1);
      const ex = aLogic === 0 ? `(${e0})&&(${e1})` : aLogic === 1 ? `(${e0})||(${e1})` : aLogic === 2 ? `(${e0})!=(${e1})` : `(${e0})==(${e1})`;
      L.push(`if(!(${ex})&&uZPre==0)discard;`);
    }
    // Profundidad lineal en pantalla (como el hardware), truncada a 24 bits
    L.push("float zl=floor(vZw/vIw);zl=clamp(zl,0.0,16777215.0);gl_FragDepth=zl/16777215.0;oZ=uint(zl);");
    // Niebla: factor desde la profundidad de pantalla y mezcla con el color de niebla (8 bits, como el hardware)
    if (pe.fog) {
      const type = pe.fog & 7, ortho = (pe.fog >>> 3) & 1;
      L.push("float zs=zl/16777216.0;");
      L.push(ortho ? "float ze=uFog.x*zs;" : "float den=uFog.y-zs;float ze=abs(den)>1e-9?uFog.x/den:1e9;");
      if (pe.fog & 16) L.push(FOG_RANGE_GLSL);
      L.push("float ff=clamp(ze-uFog.z,0.0,1.0);");
      if (type === 4) L.push("ff=1.0-exp2(-8.0*ff);");
      else if (type === 5) L.push("ff=1.0-exp2(-8.0*ff*ff);");
      else if (type === 6) L.push("ff=exp2(-8.0*(1.0-ff));");
      else if (type === 7) L.push("ff=exp2(-8.0*(1.0-ff)*(1.0-ff));");
      L.push("int fi=int(ff*256.0+0.5);ivec3 fc=ivec3(uFogC);");
      L.push("fR=(fR*(256-fi)+fc.x*fi)>>8;fG=(fG*(256-fi)+fc.y*fi)>>8;fB=(fB*(256-fi)+fc.z*fi)>>8;");
    }

    const blend = pe.blend, blendEn = blend & 1, logicEn = (blend >>> 1) & 1, sub = (blend >>> 11) & 1, logicOp = (blend >>> 12) & 15;
    if (!blendEn && !sub && logicEn) {
      if (logicOp === 0) L.push("fR=fG=fB=fA=0;");
      else if (logicOp === 15) L.push("fR=fG=fB=fA=255;");
      else if (logicOp === 12) L.push("fR=255-fR;fG=255-fG;fB=255-fB;fA=255-fA;");
    }
    if ((pe.dstAlpha & 0x100) && !blendEn && !sub) L.push(`fA=${pe.dstAlpha & 255};`);
    L.push("oC=vec4(fR,fG,fB,fA)/255.0;if(uConstA>=0.0)oC.a=uConstA;");
    L.push("}");
    return L.join("\n");
  }

  /* Shader "universal" del TEV: una sola versión que interpreta la configuración (etapas, entradas, swaps,
   * prueba alfa, niebla…) desde uniforms en vez de generar un programa por configuración. Enlazar cada
   * programa nuevo con el vertex shader de XF cuesta 0,3-1 s en ANGLE/D3D11 y congelaba el juego cada vez
   * que aparecía un efecto; así solo se compila una vez (y el navegador lo guarda en su caché de disco).
   * Las fórmulas son las mismas, entero a entero, que las de fragmentSource. Las etapas con texturas
   * indirectas siguen usando el programa especializado. */
  static uberSource() {
    let s = `#version 300 es
precision highp float;precision highp int;
in vec4 vC0;in vec4 vC1;in float vZw;in float vIw;
`;
    for (let c = 0; c < 8; c++) s += `in vec3 vT${c};uniform highp sampler2D uS${c};\n`;
    s += `uniform int R[16];uniform int K[16];uniform float uConstA;uniform int uZPre;uniform float uLB[8];uniform vec3 uFogR;uniform float uFogK[10];uniform vec3 uFog;uniform vec3 uFogC;
uniform highp uvec4 uSt[16];uniform ivec4 uSw[6];   // 0-3 swaps, 4 prueba alfa/mezcla/alfa de destino/niebla, 5 etapas y proyección
#define uPE uSw[4]
#define uN uSw[5].x
#define uProj uSw[5].y
layout(location=0) out vec4 oC;layout(location=1) out uint oZ;
ivec4 G0,G1,G2,G3;ivec4 TX;ivec4 RS;ivec4 KK;
// Sin arrays con índice variable (en gráficas integradas van a memoria lenta): selección con ternarios
ivec4 GR(int i){return i<2?(i==0?G0:G1):(i==2?G2:G3);}
int cmpI(ivec4 v,int i){return i<2?(i==0?v.x:v.y):(i==2?v.z:v.w);}
ivec4 swz(ivec4 v,ivec4 sw){return ivec4(cmpI(v,sw.x),cmpI(v,sw.y),cmpI(v,sw.z),cmpI(v,sw.w));}
vec3 VT(int c){return c<4?(c<2?(c==0?vT0:vT1):(c==2?vT2:vT3)):(c<6?(c==4?vT4:vT5):(c==6?vT6:vT7));}
vec2 TCo(int c){vec3 v=VT(c);vec2 t=v.xy;if(((uProj>>c)&1)!=0&&v.z!=0.0)t/=v.z;return t;}
ivec4 smp(int m,vec2 t,vec2 dx,vec2 dy){
  vec4 c;float lb=exp2(uLB[m]);dx*=lb;dy*=lb;
  if(m<4){if(m<2){if(m==0)c=textureGrad(uS0,t,dx,dy);else c=textureGrad(uS1,t,dx,dy);}else{if(m==2)c=textureGrad(uS2,t,dx,dy);else c=textureGrad(uS3,t,dx,dy);}}
  else{if(m<6){if(m==4)c=textureGrad(uS4,t,dx,dy);else c=textureGrad(uS5,t,dx,dy);}else{if(m==6)c=textureGrad(uS6,t,dx,dy);else c=textureGrad(uS7,t,dx,dy);}}
  return ivec4(c*255.0+0.5);}
int ksel(int sel,int comp){
  if(sel<8)return (255*(8-sel)+4)>>3;
  if(sel>=12&&sel<=15)return K[(sel-12)*4+comp];
  if(sel>=16)return K[((sel-16)&3)*4+((sel-16)>>2)];
  return 0;}
ivec3 cin(int s){
  if(s<8){ivec4 r=GR(s>>1);return (s&1)==1?ivec3(r.a):r.rgb;}
  if(s<12){ivec4 r=s<10?TX:RS;return (s&1)==1?ivec3(r.a):r.rgb;}
  if(s==12)return ivec3(255);if(s==13)return ivec3(128);if(s==14)return KK.rgb;return ivec3(0);}
int ain(int s){
  if(s<4)return GR(s).a;if(s==4)return TX.a;if(s==5)return RS.a;if(s==6)return KK.a;return 0;}
int scl(int v,int sc){return sc==1?v<<1:(sc==2?v<<2:(sc==3?v>>1:v));}
ivec3 scl3(ivec3 v,int sc){return sc==1?v<<1:(sc==2?v<<2:(sc==3?v>>1:v));}
int pk(ivec3 a,int mode){return mode<2?a.r:(mode<4?((a.g<<8)|a.r):((a.b<<16)|(a.g<<8)|a.r));}
bool acmp(int fn,int a,int b){
  if(fn==0)return false;if(fn==1)return a<b;if(fn==2)return a==b;if(fn==3)return a<=b;
  if(fn==4)return a>b;if(fn==5)return a!=b;if(fn==6)return a>=b;return true;}
void main(){
  ivec4 CH0=clamp(ivec4(vC0+0.5),0,255),CH1=clamp(ivec4(vC1+0.5),0,255);
  // Derivadas de las 8 coordenadas fuera de cualquier rama (textureGrad dentro del bucle)
  vec2 t0=TCo(0),t1=TCo(1),t2=TCo(2),t3=TCo(3),t4=TCo(4),t5=TCo(5),t6=TCo(6),t7=TCo(7);
  vec2 x0=dFdx(t0),x1=dFdx(t1),x2=dFdx(t2),x3=dFdx(t3),x4=dFdx(t4),x5=dFdx(t5),x6=dFdx(t6),x7=dFdx(t7);
  vec2 y0=dFdy(t0),y1=dFdy(t1),y2=dFdy(t2),y3=dFdy(t3),y4=dFdy(t4),y5=dFdy(t5),y6=dFdy(t6),y7=dFdy(t7);
  G0=ivec4(R[0],R[1],R[2],R[3]);G1=ivec4(R[4],R[5],R[6],R[7]);G2=ivec4(R[8],R[9],R[10],R[11]);G3=ivec4(R[12],R[13],R[14],R[15]);
  TX=ivec4(255);RS=ivec4(0);KK=ivec4(0);
  int lastC=0,lastA=0;
  for(int s=0;s<16;s++){
    if(s>=uN)break;
    uvec4 S=uSt[s];int ce=int(S.x),ae=int(S.y),inf=int(S.z);
    if(((inf>>6)&1)!=0){
      int m=inf&7,c=(inf>>3)&7;
      vec2 tc=c<4?(c<2?(c==0?t0:t1):(c==2?t2:t3)):(c<6?(c==4?t4:t5):(c==6?t6:t7));
      vec2 dx=c<4?(c<2?(c==0?x0:x1):(c==2?x2:x3)):(c<6?(c==4?x4:x5):(c==6?x6:x7));
      vec2 dy=c<4?(c<2?(c==0?y0:y1):(c==2?y2:y3)):(c<6?(c==4?y4:y5):(c==6?y6:y7));
      TX=swz(smp(m,tc,dx,dy),uSw[(ae>>2)&3]);
    }
    if(((inf>>10)&1)!=0){int ch=(inf>>7)&7;RS=ch<2?swz(ch==0?CH0:CH1,uSw[ae&3]):ivec4(0);}
    int kc=(inf>>11)&31,ka=(inf>>16)&31;
    KK=ivec4(ksel(kc,0),ksel(kc,1),ksel(kc,2),ksel(ka,3));
    int cBias=(ce>>16)&3,cOp=(ce>>18)&1,cCl=(ce>>19)&1,cSc=(ce>>20)&3,cDst=(ce>>22)&3;
    ivec3 D=cin(ce&15),C3=cin((ce>>4)&15),B=cin((ce>>8)&15),A=cin((ce>>12)&15);
    ivec3 v;
    if(cBias!=3){
      ivec3 c8=C3&255,c9=c8+(c8>>7);ivec3 l=((A&255)*(256-c9)+(B&255)*c9)>>8;
      v=cOp==1?D-l:D+l;if(cBias==1)v+=128;else if(cBias==2)v-=128;v=scl3(v,cSc);
    }else{
      int mode=(cSc<<1)|cOp;ivec3 a8=A&255,b8=B&255;bvec3 cond;
      if(mode>=6)cond=mode==6?greaterThan(a8,b8):equal(a8,b8);
      else{int pa=pk(a8,mode),pb=pk(b8,mode);bool k=(mode&1)==1?pa==pb:pa>pb;cond=bvec3(k);}
      v=D+ivec3(cond)*(C3&255);
    }
    v=cCl==1?clamp(v,0,255):clamp(v,-1024,1023);
    int aBias=(ae>>16)&3,aOp=(ae>>18)&1,aCl=(ae>>19)&1,aSc=(ae>>20)&3,aDst=(ae>>22)&3;
    int ad=ain((ae>>4)&7),ac=ain((ae>>7)&7),ab=ain((ae>>10)&7),aa=ain((ae>>13)&7);
    int va;
    if(aBias!=3){
      int c8=ac&255,c9=c8+(c8>>7);int l=((aa&255)*(256-c9)+(ab&255)*c9)>>8;
      va=aOp==1?ad-l:ad+l;if(aBias==1)va+=128;else if(aBias==2)va-=128;va=scl(va,aSc);
    }else{
      bool k=aOp==1?(aa&255)==(ab&255):(aa&255)>(ab&255);va=ad+(k?(ac&255):0);
    }
    va=aCl==1?clamp(va,0,255):clamp(va,-1024,1023);
    if(cDst==0)G0.rgb=v;else if(cDst==1)G1.rgb=v;else if(cDst==2)G2.rgb=v;else G3.rgb=v;
    if(aDst==0)G0.a=va;else if(aDst==1)G1.a=va;else if(aDst==2)G2.a=va;else G3.a=va;
    lastC=cDst;lastA=aDst;
  }
  ivec3 f=clamp(GR(lastC).rgb,0,255);int fA=clamp(GR(lastA).a,0,255);
  int al=uPE.x;int aRef0=al&255,aRef1=(al>>8)&255,aC0=(al>>16)&7,aC1=(al>>19)&7,aLog=(al>>22)&3;
  bool e0=acmp(aC0,fA,aRef0),e1=acmp(aC1,fA,aRef1);
  bool pass=aLog==0?(e0&&e1):(aLog==1?(e0||e1):(aLog==2?(e0!=e1):(e0==e1)));
  if(!pass&&uZPre==0)discard;
  float zl=floor(vZw/vIw);zl=clamp(zl,0.0,16777215.0);gl_FragDepth=zl/16777215.0;oZ=uint(zl);
  int fog=uPE.w;
  if(fog!=0){
    int type=fog&7;float zs=zl/16777216.0;float ze;
    if(((fog>>3)&1)!=0)ze=uFog.x*zs;else{float den=uFog.y-zs;ze=abs(den)>1e-9?uFog.x/den:1e9;}
    if(((fog>>4)&1)!=0){${FOG_RANGE_GLSL}}
    float ff=clamp(ze-uFog.z,0.0,1.0);
    if(type==4)ff=1.0-exp2(-8.0*ff);else if(type==5)ff=1.0-exp2(-8.0*ff*ff);
    else if(type==6)ff=exp2(-8.0*(1.0-ff));else if(type==7)ff=exp2(-8.0*(1.0-ff)*(1.0-ff));
    int fi=int(ff*256.0+0.5);ivec3 fc=ivec3(uFogC);
    f=(f*(256-fi)+fc*fi)>>8;
  }
  int bl=uPE.y;bool blendEn=(bl&1)!=0,sub=((bl>>11)&1)!=0,logicEn=((bl>>1)&1)!=0;int lop=(bl>>12)&15;
  if(!blendEn&&!sub&&logicEn){
    if(lop==0){f=ivec3(0);fA=0;}else if(lop==15){f=ivec3(255);fA=255;}else if(lop==12){f=255-f;fA=255-fA;}
  }
  int dA=uPE.z;if((dA&0x100)!=0&&!blendEn&&!sub)fA=dA&255;
  oC=vec4(vec3(f),float(fA))/255.0;if(uConstA>=0.0)oC.a=uConstA;
}`;
    return s;
  }

  /* Uniforms del shader universal para una configuración (se guardan por clave). */
  uberUniforms(key, stages, coordProj, swaps, pe) {
    let U = this.uberCache.get(key);
    if (U) return U;
    const st = new Uint32Array(64), sw = new Int32Array(24);
    stages.forEach((t, i) => {
      st[i * 4] = t.cenv >>> 0; st[i * 4 + 1] = t.aenv >>> 0;
      st[i * 4 + 2] = (t.map & 7) | ((t.coord & 7) << 3) | ((t.usesTex ? 1 : 0) << 6) | ((t.chan & 7) << 7) |
        ((t.usesRas ? 1 : 0) << 10) | ((t.kc & 31) << 11) | ((t.ka & 31) << 16);
    });
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) sw[i * 4 + j] = swaps[i][j];
    let proj = 0;
    for (let c = 0; c < 8; c++) if (coordProj[c]) proj |= 1 << c;
    const maps = [];
    for (const t of stages) if (t.usesTex && !maps.includes(t.map)) maps.push(t.map);
    sw[16] = pe.alpha | 0; sw[17] = pe.blend | 0; sw[18] = pe.dstAlpha | 0; sw[19] = pe.fog | 0; sw[20] = stages.length; sw[21] = proj;
    U = { st, sw, n: stages.length, maps };
    if (this.uberCache.size > 4000) this.uberCache.clear();
    this.uberCache.set(key, U);
    return U;
  }

  compile(type, src) {
    const gl = this.gl, sh = gl.createShader(type);
    gl.shaderSource(sh, src); gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) { this.error = gl.getShaderInfoLog(sh) || "error"; gl.deleteShader(sh); return null; }
    return sh;
  }

  /* Programa (con caché) para una configuración. Devuelve null si no compila. */
  program(stages, coordProj, swaps, pe, key, raw, sync, src) {
    key = (raw ? "R" : "P") + key;
    let p = this.progs.get(key);
    if (p !== undefined) return p && p.pending ? this.finishProgram(key, p) : p;
    const gl = this.gl;
    if (!this.vs) this.vs = this.compile(gl.VERTEX_SHADER, GxHardware.vertexSource());
    const vs = raw ? this.rawVs : this.vs;
    if (!vs) { this.progs.set(key, null); return null; }
    if (this.progs.size > 2000) { for (const q of this.progs.values()) if (q) gl.deleteProgram(q.prog); this.progs.clear(); }
    // Enlazar un programa con el vertex shader grande cuesta 200-400 ms en ANGLE/D3D11. Con
    // KHR_parallel_shader_compile se compila en segundo plano: mientras tanto esos dibujos se saltan
    // (unos pocos frames) en vez de congelar el juego.
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, src || GxHardware.fragmentSource(stages, coordProj, swaps, pe)); gl.compileShader(fs);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    p = { pending: true, prog, fs, raw: !!raw };
    this.progs.set(key, p);
    if (sync || !this.parallel) return this.finishProgram(key, p, true);
    this.pendingPrograms = (this.pendingPrograms || 0) + 1;
    return null;
  }
  /* Termina un programa pendiente si ya está listo (o a la fuerza con `force`); null mientras no lo esté. */
  finishProgram(key, p, force) {
    const gl = this.gl;
    if (!force && !gl.getProgramParameter(p.prog, this.parallel.COMPLETION_STATUS_KHR)) return null;
    this.gsOk = false;                                  // enlaza el programa para sus uniforms: flush() lo vuelve a poner
    if (!force) this.pendingPrograms--;
    const prog = p.prog;
    let out = null;
    if (gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      out = { prog, uR: gl.getUniformLocation(prog, "R"), uK: gl.getUniformLocation(prog, "K"), uHalf: gl.getUniformLocation(prog, "uHalf"), uConstA: gl.getUniformLocation(prog, "uConstA"), uZPre: gl.getUniformLocation(prog, "uZPre"), lZP: 0, uLB: gl.getUniformLocation(prog, "uLB"), lLB: null, uS: [], uFog: gl.getUniformLocation(prog, "uFog"), uFogC: gl.getUniformLocation(prog, "uFogC"), uFogR: gl.getUniformLocation(prog, "uFogR"), uFogK: gl.getUniformLocation(prog, "uFogK"),
        raw: p.raw, uScOff: gl.getUniformLocation(prog, "uScOff"), uXF: gl.getUniformLocation(prog, "uXF"), uPM: gl.getUniformLocation(prog, "uPM"), uNM: gl.getUniformLocation(prog, "uNM"), mtxVer: -1, uIM: gl.getUniformLocation(prog, "uIM"),
        uSt: gl.getUniformLocation(prog, "uSt"), uSw: gl.getUniformLocation(prog, "uSw"), uXR: gl.getUniformLocation(prog, "uXR"), xrVer: -1, uberU: null };
      gl.useProgram(prog);
      if (out.uXF) gl.uniform1i(out.uXF, 8);
      for (let m = 0; m < 8; m++) { const loc = gl.getUniformLocation(prog, "uS" + m); if (loc) { gl.uniform1i(loc, m); out.uS.push(m); } }
    } else {
      this.error = gl.getShaderInfoLog(p.fs) || gl.getProgramInfoLog(prog) || "link";
      gl.deleteProgram(prog);
      console.warn("GX GPU: shader rechazado", this.error);
    }
    gl.deleteShader(p.fs);
    this.progs.set(key, out);
    return out;
  }

  /* ---------------- Estado de dibujo ---------------- */
  /* Fija el estado del próximo lote (el anterior ya se vació). `units` = texUnits de gpu.js. */
  setState(key, stages, coordProj, swaps, pe, units, sc, R, K, raw, cull, scOffX, scOffY) {
    let prog = null, U = null;
    if (this.useUber && !pe.ind) {
      prog = this.program(null, null, null, null, "#uber", raw && this.rawOk, false, this.uberSrc || (this.uberSrc = GxHardware.uberSource()));
      if (prog) U = this.uberUniforms(key, stages, coordProj, swaps, pe);
    }
    if (!prog) prog = this.program(stages, coordProj, swaps, pe, key, raw && this.rawOk);
    // Texturas indirectas con su shader aún compilándose en segundo plano (o que no enlazó): se dibuja ya con el
    // shader universal, sin el desplazamiento indirecto, en vez de saltar el dibujo. Antes esos objetos desaparecían
    // varios frames cada vez que salía una configuración nueva (en RE4, los asientos de cuero del coche y la chaqueta
    // de Leon, que usan relieve por textura indirecta, "aparecían y desaparecían").
    if (!prog && pe.ind && this.useUber) {
      prog = this.program(null, null, null, null, "#uber", raw && this.rawOk, false, this.uberSrc || (this.uberSrc = GxHardware.uberSource()));
      if (prog) U = this.uberUniforms(key, stages, coordProj, swaps, pe);
    }
    this.multi = false;
    if (!prog) { this.cur = null; return false; }
    const blend = pe.blend, hasDstAlpha = pe.pixFmt === 1;
    const zEn = pe.zmode & 1, zUpd = zEn && ((pe.zmode >>> 4) & 1);
    const logicNoop = !(blend & 1) && !((blend >>> 11) & 1) && ((blend >>> 1) & 1) && ((blend >>> 12) & 15) === 5;
    const colUpd = !logicNoop && ((blend >>> 3) & 1), alpUpd = !logicNoop && ((blend >>> 4) & 1) && hasDstAlpha;
    const tex = [];
    if (U) for (const m of U.maps) tex.push(m, units[m]);
    else for (const m of prog.uS) tex.push(m, units[m]);
    // Alfa de destino constante con mezcla: el hardware la escribe después de mezclar → segunda pasada solo de alfa
    const constA = (pe.dstAlpha & 0x100) && alpUpd && ((blend & 1) || ((blend >>> 11) & 1)) ? (pe.dstAlpha & 255) / 255 : -1;
    // Z temprana (BP 0x43 bit 6) con prueba alfa: el hardware escribe la Z antes del TEV, también en los píxeles que
    // la prueba alfa descarta. En GL el descarte impide escribir la Z, así que se pinta primero solo la Z (sin
    // descartar) y luego el color con la prueba de Z en "igual".
    const al = pe.alpha, aC0 = (al >>> 16) & 7, aC1 = (al >>> 19) & 7, aLog = (al >>> 22) & 3;
    const alphaAlways = (aLog === 0 && aC0 === 7 && aC1 === 7) || (aLog === 1 && (aC0 === 7 || aC1 === 7));
    const zPre = !!(zUpd && pe.zEarly && !alphaAlways);
    this.multi = zPre || constA >= 0;
    this.cur = { prog, pe, hasDstAlpha, constA, zPre, zEn, zUpd, colUpd, alpUpd, tex, sc: { x0: sc.x0, y0: sc.y0, x1: sc.x1, y1: sc.y1 }, R, K,
      raw: prog.raw, cull: cull | 0, scOffX: scOffX | 0, scOffY: scOffY | 0, U, args: [key, stages, coordProj, swaps, pe] };
    return true;
  }

  /* Cambia el lote actual entre vértices crudos (transformados en la GPU) y ya transformados en la CPU, con el mismo
   * TEV. Las líneas y los puntos se ensanchan en pantalla y llegan transformados aunque el resto vaya crudo.
   * Devuelve false si el programa no está listo (aún se compila en segundo plano). */
  setRaw(raw) {
    const c = this.cur;
    if (!c) return false;
    raw = !!raw && this.rawOk;
    if (c.raw === raw) return true;
    const a = c.args;
    const prog = c.U ? this.program(null, null, null, null, "#uber", raw, false, this.uberSrc || (this.uberSrc = GxHardware.uberSource()))
      : this.program(a[1], a[2], a[3], a[4], a[0], raw);
    if (!prog) return false;
    this.flush();
    c.prog = prog; c.raw = prog.raw;
    return true;
  }

  /* Reserva `count` vértices crudos en el lote; devuelve el índice del primero. */
  reserveRaw(count) {
    if (this.nr + count > RAW_MAX || this.ni + count * 3 > this.rawIdx.length) this.flush();
    const b = this.nr; this.nr += count;
    return b;
  }
  /* Índices de triángulos para una primitiva GX (0/1 quads, 2 triángulos, 3 tira, 4 abanico). */
  pushIndices(prim, b, count) {
    const I = this.rawIdx; let k = this.ni;
    if (prim <= 1) { for (let i = 0; i + 3 < count; i += 4) { I[k++] = b + i; I[k++] = b + i + 1; I[k++] = b + i + 2; I[k++] = b + i; I[k++] = b + i + 2; I[k++] = b + i + 3; } }
    else if (prim === 2) { for (let i = 0; i + 2 < count; i += 3) { I[k++] = b + i; I[k++] = b + i + 1; I[k++] = b + i + 2; } }
    else if (prim === 3) { for (let i = 0; i + 2 < count; i++) { if (i & 1) { I[k++] = b + i + 1; I[k++] = b + i; } else { I[k++] = b + i; I[k++] = b + i + 1; } I[k++] = b + i + 2; } }
    else if (prim === 4) { for (let i = 1; i + 1 < count; i++) { I[k++] = b; I[k++] = b + i; I[k++] = b + i + 1; } }
    this.ni = k;
  }
  /* Sube las filas de la memoria XF que cambiaron (cada fila = 256 palabras). */
  syncXf() {
    if (!this.xfDirty || !this.xfWords) return;
    const gl = this.gl, d = this.xfDirty;
    this.xfDirty = 0;
    if (d & 0x11) this.mtxVer++;                       // filas 0x000 (matrices) y 0x400 (normales): uniforms
    if (d & 0x10000) this.xrVer++;                     // fila 0x1000 (registros): uniform uXR
    if (!this.xfF32 || this.xfF32.buffer !== this.xfWords.buffer)
      this.xfF32 = new Float32Array(this.xfWords.buffer, this.xfWords.byteOffset, this.xfWords.length);
    // Las filas 0x000 (matrices), 0x400 (normales) y 0x1000 (registros) el shader solo las lee como uniforms: no se suben a la textura
    // (eran casi todas las ~770 subidas por campo de RE4). Las demás, en tramos de filas seguidas.
    const t = d & 0xFFEE;
    if (!t) return;
    gl.activeTexture(gl.TEXTURE8); gl.bindTexture(gl.TEXTURE_2D, this.xfTex);
    for (let r = 0; r < 17; r++) if (t & (1 << r)) {
      let e = r; while (e + 1 < 17 && (t & (1 << (e + 1)))) e++;
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r, 64, e - r + 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, this.xfWords, r * 256);
      r = e;
    }
    gl.activeTexture(gl.TEXTURE0);
  }

  pushTri(V, a, b, c) {
    if (!this.cur) return;
    if ((this.nv + 3) * HW_FLOATS > this.verts.length) this.flush();
    const out = this.verts, o = this.nv * HW_FLOATS;
    out.set(V.subarray(a, a + HW_FLOATS), o); out.set(V.subarray(b, b + HW_FLOATS), o + HW_FLOATS); out.set(V.subarray(c, c + HW_FLOATS), o + 2 * HW_FLOATS);
    this.nv += 3;
  }

  glTexture(unit) {
    if (unit.gpuTex) return unit.gpuTex;
    const gl = this.gl, data = unit.data;
    if (!data || unit.w * unit.h !== data.length) return this.white;
    const lv = unit.levels, nl = lv ? lv.length : 1;
    let e = this.texByData.get(data);
    if (e && e.nl !== nl) { gl.deleteTexture(e.t); this.invalidateUnits(); this.texByData.delete(data); e = undefined; }
    if (!e || e.ver !== unit.ver) {
      const nueva = !e;
      this.invalidateUnits();
      if (nueva) {
        e = { t: gl.createTexture(), bytes: 0, used: this.frame, nl, ver: 0 };
        gl.bindTexture(gl.TEXTURE_2D, e.t);
        // Tamaño y niveles fijos: el driver reserva una vez y las texturas animadas solo cambian el contenido
        gl.texStorage2D(gl.TEXTURE_2D, nl, gl.RGBA8, unit.w, unit.h);
        this.texByData.set(data, e);
      } else gl.bindTexture(gl.TEXTURE_2D, e.t);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      e.bytes = 0; e.ver = unit.ver;
      for (let l = 0; l < nl; l++) {
        const L = l === 0 ? { w: unit.w, h: unit.h, data } : lv[l];
        gl.texSubImage2D(gl.TEXTURE_2D, l, 0, 0, L.w, L.h, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(L.data.buffer, L.data.byteOffset, L.data.length * 4));
        e.bytes += L.data.length * 4;
      }
    }
    e.used = this.frame;
    return e.t;
  }

  /* Sampler para la unidad: repetición, filtro de ampliación (bit 4), de reducción (bits 5-7) y rango de LOD. */
  samplerFor(u) {
    const mip = !u.gpuTex && u.levels && u.levels.length > 1;
    const minF = u.minF | 0;
    return this.sampler(u.ws, u.wt, u.lin, mip ? minF : (minF >= 4 ? 4 : 0), mip ? u.minLod : 0, mip ? u.maxLod : 0);
  }
  sampler(ws, wt, lin, minF = lin ? 4 : 0, minLod = 0, maxLod = 0) {
    const key = ws | (wt << 2) | (lin << 4) | (minF << 5) | (Math.round(minLod * 16) << 8) | (Math.round(maxLod * 16) << 16);
    let s = this.samplers.get(key);
    if (!s) {
      const gl = this.gl, wrap = m => m === 1 ? gl.REPEAT : m === 2 ? gl.MIRRORED_REPEAT : gl.CLAMP_TO_EDGE;
      s = gl.createSampler();
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, wrap(ws)); gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, wrap(wt));
      const MIN = { 0: gl.NEAREST, 1: gl.NEAREST_MIPMAP_NEAREST, 2: gl.NEAREST_MIPMAP_LINEAR, 4: gl.LINEAR, 5: gl.LINEAR_MIPMAP_NEAREST, 6: gl.LINEAR_MIPMAP_LINEAR };
      gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, MIN[minF] || gl.NEAREST);
      gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, lin ? gl.LINEAR : gl.NEAREST);
      if (maxLod > 0) { gl.samplerParameterf(s, gl.TEXTURE_MIN_LOD, minLod); gl.samplerParameterf(s, gl.TEXTURE_MAX_LOD, maxLod); }
      this.samplers.set(key, s);
    }
    return s;
  }

  bindEfb() {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.W * this.S, this.H * this.S);
  }
  /* Cambios de estado de flush() con la caché de this.gs (ver flush) */
  glDepthFunc(f) { const gs = this.gs; if (gs.zf !== f) { this.gl.depthFunc(f); gs.zf = f; } }
  glDepthMask(on) { const gs = this.gs; if (gs.zm !== on) { this.gl.depthMask(on); gs.zm = on; } }
  glColorMask(rgb, a) {
    const gs = this.gs, k = (rgb ? 1 : 0) | (a ? 2 : 0);
    if (gs.cm !== k) { this.gl.colorMask(rgb, rgb, rgb, a); gs.cm = k; }
  }
  glDrawBuffers(col, z) {
    const gs = this.gs, k = (col ? 1 : 0) | (z ? 2 : 0);
    if (gs.db !== k) { const gl = this.gl; gl.drawBuffers([col ? gl.COLOR_ATTACHMENT0 : gl.NONE, z ? gl.COLOR_ATTACHMENT1 : gl.NONE]); gs.db = k; }
  }
  /* eq = 0: sin mezcla */
  glBlend(eq, src, dst) {
    const gs = this.gs, gl = this.gl;
    if (!eq) { if (gs.bOn !== false) { gl.disable(gl.BLEND); gs.bOn = false; } return; }
    if (gs.bOn !== true) { gl.enable(gl.BLEND); gs.bOn = true; }
    if (gs.bEq !== eq) { gl.blendEquation(eq); gs.bEq = eq; }
    if (gs.bS !== src || gs.bD !== dst) { gl.blendFunc(src, dst); gs.bS = src; gs.bD = dst; }
  }

  /* Pinta el lote acumulado con el estado actual. */
  flush() {
    const cur = this.cur, raw = cur !== null && cur.raw, n = raw ? this.ni : this.nv, nr = this.nr;
    this.nv = 0; this.nr = 0; this.ni = 0;
    if (!n || !cur) return;
    const gl = this.gl, pe = cur.pe, p = cur.prog;
    // Estado de GL ya puesto por el flush anterior (RE4 hace ~440 dibujos por campo y antes eran ~29 llamadas a
    // WebGL por dibujo, cada una con su coste fijo en el navegador). Solo se llama a GL si el valor cambia; cualquier
    // otro método que toque el estado pone gsOk = false y aquí se vuelve a poner todo.
    if (!this.gsOk) { this.gs = { unit: 0 }; this.gsOk = true; }
    const gs = this.gs, S = this.S, vw = this.W * S, vh = this.H * S;
    if (gs.fbo !== this.fbo || gs.vw !== vw || gs.vh !== vh) { this.bindEfb(); gs.fbo = this.fbo; gs.vw = vw; gs.vh = vh; }
    if (gs.prog !== p.prog) { gl.useProgram(p.prog); gs.prog = p.prog; }
    // Uniforms: viven en cada programa, así que se recuerdan en él (no los cambia nadie más)
    if (!sameInts(p.lR, cur.R)) { gl.uniform1iv(p.uR, cur.R); p.lR = keepInts(p.lR, cur.R); }
    if (!sameInts(p.lK, cur.K)) { gl.uniform1iv(p.uK, cur.K); p.lK = keepInts(p.lK, cur.K); }
    if (p.lHw !== this.W || p.lHh !== this.H) { gl.uniform2f(p.uHalf, this.W / 2, this.H / 2); p.lHw = this.W; p.lHh = this.H; }
    if (p.uIM && cur.IM && !sameInts(p.lIM, cur.IM)) { gl.uniform1fv(p.uIM, cur.IM); p.lIM = keepInts(p.lIM, cur.IM); }
    if (p.uFog && cur.fog) {
      // El centro del ajuste de rango pasa a píxeles de gl_FragCoord (EFB a escala S); el paso entre muestras, 32·S
      const f = cur.fog, fr = f.length > 6 ? [1, (f[6] - 342 - cur.scOffX) * S, 1 / (32 * S)] : [0, 0, 0];
      if (!sameInts(p.lFog, f) || !sameInts(p.lFogR, fr)) {
        gl.uniform3f(p.uFog, f[0], f[1], f[2]); gl.uniform3f(p.uFogC, f[3], f[4], f[5]);
        if (p.uFogR) gl.uniform3f(p.uFogR, fr[0], fr[1], fr[2]);
        if (p.uFogK && f.length > 6) gl.uniform1fv(p.uFogK, f.slice(7, 17));
        p.lFog = Array.from(f); p.lFogR = fr;
      }
    }
    const U = cur.U;
    if (U && p.uberU !== U) {
      // Configuración del TEV para el shader universal (solo cuando cambia)
      p.uberU = U;
      gl.uniform4uiv(p.uSt, U.st, 0, U.n * 4); gl.uniform4iv(p.uSw, U.sw);
    }
    const ut = this.unitTex, ts = this.flushTex || (this.flushTex = []);
    // Primero se crean/suben todas las texturas y después se enlazan: subir una textura nueva la enlaza en la unidad
    // activa (la de la textura anterior de este bucle) y la pisaría. Los vídeos THP crean Y, U y V nuevas cada frame:
    // con un solo bucle U salía con los datos de V y V con los de Y (colores cambiados en todas las cinemáticas).
    for (let i = 0; i < cur.tex.length; i += 2) ts[i >> 1] = this.glTexture(cur.tex[i + 1]);
    for (let i = 0; i < cur.tex.length; i += 2) {
      const m = cur.tex[i], u = cur.tex[i + 1], t = ts[i >> 1], smp = this.samplerFor(u);
      if (ut[m] !== t) { if (gs.unit !== m) { gl.activeTexture(gl.TEXTURE0 + m); gs.unit = m; } gl.bindTexture(gl.TEXTURE_2D, t); ut[m] = t; }
      if (this.unitSmp[m] !== smp) { gl.bindSampler(m, smp); this.unitSmp[m] = smp; }
    }
    if (U) {
      // El shader universal declara las 8 unidades. En las que no usa esta configuración vale cualquier textura de color
      // normal, como la del dibujo anterior; solo si no se sabe qué hay (null: pudo quedar la Z entera de una copia o el
      // propio EFB) se pone la blanca. Ponerla siempre era un tercio de las llamadas a WebGL.
      for (let m = 0; m < 8; m++) if (ut[m] === null) {
        if (gs.unit !== m) { gl.activeTexture(gl.TEXTURE0 + m); gs.unit = m; }
        gl.bindTexture(gl.TEXTURE_2D, this.white); ut[m] = this.white;
        if (this.unitSmp[m] !== null) { gl.bindSampler(m, null); this.unitSmp[m] = null; }
      }
    }
    if (gs.unit !== 0) { gl.activeTexture(gl.TEXTURE0); gs.unit = 0; }   // el resto del código cuenta con la unidad 0
    if (p.uLB) {
      // Sesgo de LOD por unidad (solo con mipmaps: sin ellos no cambia nada y así no se sube por cada dibujo)
      const lb = this.flushLB || (this.flushLB = new Float32Array(8));
      lb.fill(0);
      for (let i = 0; i < cur.tex.length; i += 2) { const u = cur.tex[i + 1]; if (!u.gpuTex && u.levels && u.levels.length > 1) lb[cur.tex[i]] = u.lodBias || 0; }
      if (!sameInts(p.lLB, lb)) { gl.uniform1fv(p.uLB, lb); p.lLB = keepInts(p.lLB, lb); }
    }
    // Scissor
    const sc = cur.sc, sx = sc.x0 * S, sy = sc.y0 * S, sw = Math.max(0, sc.x1 - sc.x0 + 1) * S, sh = Math.max(0, sc.y1 - sc.y0 + 1) * S;
    if (gs.scOn !== true) { gl.enable(gl.SCISSOR_TEST); gs.scOn = true; }
    if (gs.sx !== sx || gs.sy !== sy || gs.sw !== sw || gs.sh !== sh) { gl.scissor(sx, sy, sw, sh); gs.sx = sx; gs.sy = sy; gs.sw = sw; gs.sh = sh; }
    // Profundidad
    if (cur.zEn) {
      if (gs.zOn !== true) { gl.enable(gl.DEPTH_TEST); gs.zOn = true; }
      this.glDepthFunc(gl.NEVER + ((pe.zmode >>> 1) & 7)); this.glDepthMask(!!cur.zUpd);
    } else if (gs.zOn !== false) { gl.disable(gl.DEPTH_TEST); gs.zOn = false; }
    // Destinos: color (si escribe color o alfa) y la copia entera de la Z (si actualiza Z)
    this.glDrawBuffers(cur.colUpd || cur.alpUpd, cur.zUpd);
    // (con el color desactivado la máscara se deja abierta: también afecta al adjunto de la Z)
    if (cur.colUpd || cur.alpUpd) this.glColorMask(!!cur.colUpd, !!cur.alpUpd); else this.glColorMask(true, true);
    // Mezcla
    const blend = pe.blend, blendEn = blend & 1, sub = (blend >>> 11) & 1;
    if (sub) this.glBlend(gl.FUNC_REVERSE_SUBTRACT, gl.ONE, gl.ONE);
    else if (blendEn) {
      const dA1 = cur.hasDstAlpha ? gl.DST_ALPHA : gl.ONE, dA0 = cur.hasDstAlpha ? gl.ONE_MINUS_DST_ALPHA : gl.ZERO;
      const sf = (blend >>> 8) & 7, df = (blend >>> 5) & 7;
      this.glBlend(gl.FUNC_ADD, sf === 6 ? dA1 : sf === 7 ? dA0 : BLEND_SRC[sf], df === 6 ? dA1 : df === 7 ? dA0 : BLEND_DST[df]);
    } else this.glBlend(0, 0, 0);

    if (raw) {
      this.syncXf();
      if (!this.xfBound) {                               // la unidad 8 es solo de la memoria XF: se enlaza una vez
        gl.activeTexture(gl.TEXTURE8); gl.bindTexture(gl.TEXTURE_2D, this.xfTex); gl.bindSampler(8, null); gl.activeTexture(gl.TEXTURE0);
        this.xfBound = true;
      }
      if (p.lSx !== cur.scOffX || p.lSy !== cur.scOffY) { gl.uniform2f(p.uScOff, cur.scOffX, cur.scOffY); p.lSx = cur.scOffX; p.lSy = cur.scOffY; }
      if (p.xrVer !== this.xrVer) { p.xrVer = this.xrVer; if (p.uXR) gl.uniform4uiv(p.uXR, this.xfWords, 0x1000, 96); }
      if (p.mtxVer !== this.mtxVer) {
        // Matrices de posición/textura y normales como uniforms: se indexan por vértice, y leerlas de la textura XF
        // con un índice por vértice fallaba en gráficas Intel (modelos con varias matrices salían en "rayos")
        p.mtxVer = this.mtxVer;
        if (p.uPM) gl.uniform4fv(p.uPM, this.xfF32.subarray(0, 264));
        if (p.uNM) gl.uniform3fv(p.uNM, this.xfF32.subarray(0x400, 0x400 + 102));
      }
      // Caras: frontal = área > 0 en coordenadas del EFB = antihorario en las de ventana (y del EFB = y de ventana)
      if (cur.cull === 1 || cur.cull === 2) {
        if (gs.cull !== true) { gl.enable(gl.CULL_FACE); gl.frontFace(gl.CCW); gs.cull = true; }
        const face = cur.cull === 1 ? gl.BACK : gl.FRONT;
        if (gs.face !== face) { gl.cullFace(face); gs.face = face; }
      } else if (gs.cull !== false) { gl.disable(gl.CULL_FACE); gs.cull = false; }
      if (gs.vao !== this.rawVao) { gl.bindVertexArray(this.rawVao); gs.vao = this.rawVao; }
      if (gs.vbo !== this.rawVbo) { gl.bindBuffer(gl.ARRAY_BUFFER, this.rawVbo); gs.vbo = this.rawVbo; }
      gl.bufferData(gl.ARRAY_BUFFER, this.rawVerts.subarray(0, nr * RAW_FLOATS), gl.STREAM_DRAW);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.rawIdx.subarray(0, n), gl.STREAM_DRAW);
    } else {
      if (gs.cull !== false) { gl.disable(gl.CULL_FACE); gs.cull = false; }
      if (gs.vao !== this.vao) { gl.bindVertexArray(this.vao); gs.vao = this.vao; }
      if (gs.vbo !== this.vbo) { gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo); gs.vbo = this.vbo; }
      gl.bufferData(gl.ARRAY_BUFFER, this.verts.subarray(0, n * HW_FLOATS), gl.STREAM_DRAW);
    }
    if (p.lCA !== -1) { gl.uniform1f(p.uConstA, -1); p.lCA = -1; }
    const col = cur.colUpd || cur.alpUpd;
    if (cur.zPre) {
      // Primera pasada de la Z temprana: solo el adjunto de la Z entera y la profundidad, sin prueba alfa
      gl.uniform1i(p.uZPre, 1); p.lZP = 1;
      if (col) { this.glDrawBuffers(false, true); this.glColorMask(true, true); }
      this.drawBatch(raw, n);
      if (col) {
        gl.uniform1i(p.uZPre, 0); p.lZP = 0;
        this.glDrawBuffers(true, false); this.glColorMask(!!cur.colUpd, !!cur.alpUpd);
        this.glDepthFunc(gl.EQUAL); this.glDepthMask(false);
      }
    } else if (p.lZP !== 0) { gl.uniform1i(p.uZPre, 0); p.lZP = 0; }
    if (cur.constA >= 0) this.glColorMask(!!cur.colUpd, false);
    if (!cur.zPre || col) this.drawBatch(raw, n);
    if (cur.constA >= 0) {
      // Misma geometría y prueba alfa; solo escribe la alfa constante donde pintó la primera pasada
      gl.uniform1f(p.uConstA, cur.constA); p.lCA = cur.constA;
      this.glColorMask(false, true); this.glBlend(0, 0, 0); this.glDepthMask(false);
      this.glDrawBuffers(true, false);
      if (cur.zEn && cur.zUpd) this.glDepthFunc(gl.EQUAL);
      this.drawBatch(raw, n);
    }
    this.draws++;
    if (this.onFlush) this.onFlush(cur, n);                // depuración (modo comparación por dibujo)
  }

  drawBatch(raw, n) {
    const gl = this.gl;
    if (raw) gl.drawElements(gl.TRIANGLES, n, gl.UNSIGNED_INT, 0); else gl.drawArrays(gl.TRIANGLES, 0, n);
  }

  /* Borrado de un rectángulo del EFB (copia con "clear"). */
  clear(sx, sy, w, h, color, alpha, z, rgba, zval) {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    this.flush(); this.gsOk = false;
    const gl = this.gl;
    this.bindEfb();
    gl.enable(gl.SCISSOR_TEST); gl.scissor(sx * this.S, sy * this.S, w * this.S, h * this.S);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    if (color || alpha) {
      gl.colorMask(!!color, !!color, !!color, !!alpha);
      gl.clearBufferfv(gl.COLOR, 0, [(rgba & 255) / 255, ((rgba >>> 8) & 255) / 255, ((rgba >>> 16) & 255) / 255, (rgba >>> 24) / 255]);
    }
    gl.colorMask(true, true, true, true);
    if (z) {
      gl.depthMask(true);
      gl.clearBufferfv(gl.DEPTH, 0, [zval / HW_ZMAX]);
      gl.clearBufferuiv(gl.COLOR, 1, [zval, 0, 0, 0]);
    }
  }

  /* Lee las filas [y0, y0+h) del EFB a `efb8` (RGBA, 640 de ancho). */
  readColor(efb8, y0, h) {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    this.flush(); this.gsOk = false;
    const gl = this.gl;
    if (this.S > 1) this.downsample(0, y0, h);
    else { gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo); gl.readBuffer(gl.COLOR_ATTACHMENT0); }
    gl.readPixels(0, y0, this.W, h, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(efb8.buffer, efb8.byteOffset + y0 * this.W * 4, this.W * h * 4));
    if (this.S > 1) gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
  }
  readDepth(zbuf, y0, h) {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    this.flush(); this.gsOk = false;
    const gl = this.gl, need = this.W * h * 4;
    const tmp = this.depthTmp && this.depthTmp.length === need ? this.depthTmp : (this.depthTmp = new Uint32Array(need));
    if (this.S > 1) this.downsample(1, y0, h);
    else { gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo); gl.readBuffer(gl.COLOR_ATTACHMENT1); }
    gl.readPixels(0, y0, this.W, h, gl.RGBA_INTEGER, gl.UNSIGNED_INT, tmp);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    for (let i = 0, o = y0 * this.W; i < this.W * h; i++) zbuf[o + i] = tmp[i * 4];
  }
  /* Sube el EFB de la CPU (al cambiar de renderizador o en el modo de comparación). */
  uploadColor(efb8) {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    this.flush(); this.gsOk = false;
    const gl = this.gl;
    this.invalidateUnits();
    if (this.S > 1) {
      const n = this.native();
      gl.bindTexture(gl.TEXTURE_2D, n.cTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.W, this.H, gl.RGBA, gl.UNSIGNED_BYTE, efb8);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.disable(gl.SCISSOR_TEST); gl.colorMask(true, true, true, true);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, n.cFbo); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.fbo);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.NONE]);
      gl.blitFramebuffer(0, 0, this.W, this.H, 0, 0, this.W * this.S, this.H * this.S, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo); gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      return;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.W, this.H, gl.RGBA, gl.UNSIGNED_BYTE, efb8);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  /* Copia EFB→XFB sin pasar por la CPU: el rectángulo (con el escalado vertical) va a una textura
   * propia de esa dirección del XFB, que la presentación dibuja directamente. */
  copyToXfb(addr, sx, sy, w, h, lines) {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    this.flush(); this.gsOk = false;
    const gl = this.gl;
    let x = this.xfbs.get(addr);
    const S = this.S;
    if (!x) {
      if (this.xfbs.size >= 4) { const [k, old] = this.xfbs.entries().next().value; gl.deleteTexture(old.tex); gl.deleteFramebuffer(old.fbo); this.xfbs.delete(k); }
      x = { tex: gl.createTexture(), fbo: gl.createFramebuffer(), w: 0, h: 0, sig: 0 };
      this.invalidateUnits();
      gl.bindTexture(gl.TEXTURE_2D, x.tex);
      // Filtro lineal: la presentación reduce o amplía esta imagen al tamaño real de la pantalla
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 720 * S, 576 * S, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      x.S = S; x.tw = 720 * S; x.th = 576 * S;
      gl.bindFramebuffer(gl.FRAMEBUFFER, x.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, x.tex, 0);
      this.xfbs.set(addr, x);
    }
    x.w = Math.min(720, w); x.h = Math.min(576, lines);
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.fbo); gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, x.fbo); gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.blitFramebuffer(sx * S, sy * S, (sx + w) * S, (sy + h) * S, 0, 0, x.w * S, x.h * S, gl.COLOR_BUFFER_BIT, lines !== h ? gl.LINEAR : gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    return x;
  }

  /* ---------------- Copias EFB → textura en la GPU ----------------
   * La copia se convierte en un shader al resultado exacto de decodificar lo que el hardware escribiría
   * (cuantización del formato, intensidad, canal elegido, media 2×2) y se queda en una textura de la GPU.
   * gpu.js la usa directamente si el juego la lee con el mismo formato y tamaño; si no, la "materializa"
   * en la RAM (lectura + codificación) y sigue el camino normal. */
  linkCopyProgram() {
    const gl = this.gl;
    const vs = "#version 300 es\nconst vec2 P[4]=vec2[](vec2(-1,-1),vec2(1,-1),vec2(-1,1),vec2(1,1));void main(){gl_Position=vec4(P[gl_VertexID],0.0,1.0);}";
    const fs = `#version 300 es
precision highp float;precision highp int;precision highp usampler2D;
uniform highp sampler2D uC;uniform usampler2D uZ;uniform ivec2 uOrg;uniform int uHalf,uZsrc,uAlpha,uFmt,uInt,uLayout,uSc;
out vec4 o;
ivec4 px(ivec2 q){
  ivec2 p=q*uSc+(uSc>>1);
  if(uZsrc==1){uint z=texelFetch(uZ,p,0).r;return ivec4(int((z>>16)&255u),int((z>>8)&255u),int(z&255u),255);}
  ivec4 c=ivec4(texelFetch(uC,p,0)*255.0+0.5);if(uAlpha==0)c.a=255;return c;}
void main(){
  ivec2 q=ivec2(gl_FragCoord.xy);ivec4 c;
  if(uHalf==1){ivec2 b=uOrg+q*2;c=(px(b)+px(b+ivec2(1,0))+px(b+ivec2(0,1))+px(b+ivec2(1,1))+2)>>2;}
  else c=px(uOrg+q);
  int lum=min(255,((66*c.r+129*c.g+25*c.b+128)>>8)+16);
  int ch1=uFmt==7?c.a:(uFmt==9||uFmt==12)?c.g:uFmt==10?c.b:(uInt==1?lum:c.r);
  int ch2=uFmt==11?c.g:uFmt==12?c.b:c.a;
  ivec4 r;
  if(uLayout==0){int v=(ch1>>4)*17;r=ivec4(v);}
  else if(uLayout==1){r=ivec4(ch1);}
  else if(uLayout==2){int i=(ch1>>4)*17;r=ivec4(i,i,i,(c.a>>4)*17);}
  else if(uLayout==3){int a=uFmt==3?c.a:ch2;r=ivec4(ch1,ch1,ch1,a);}
  else if(uLayout==4){ivec3 v=c.rgb>>ivec3(3,2,3);r=ivec4((v.r<<3)|(v.r>>2),(v.g<<2)|(v.g>>4),(v.b<<3)|(v.b>>2),255);}
  else if(uLayout==5){
    if(c.a>=224){ivec3 v=c.rgb>>3;r=ivec4((v<<3)|(v>>2),255);}
    else{int a=c.a>>5;r=ivec4((c.rgb>>4)*17,(a<<5)|(a<<2)|(a>>1));}}
  else r=c;
  o=vec4(r)/255.0;}`;
    const mk = (type, src) => { const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh); return sh; };
    const v = mk(gl.VERTEX_SHADER, vs), f = mk(gl.FRAGMENT_SHADER, fs), prog = gl.createProgram();
    gl.attachShader(prog, v); gl.attachShader(prog, f); gl.linkProgram(prog);          // sin preguntar aún: preguntar espera
    return { prog, v, f };
  }
  /* Programa de las copias, enlazado en segundo plano desde init(); null si no compila. */
  copyProgram() {
    if (this.cpProg !== undefined) return this.cpProg;
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    const gl = this.gl, { prog, v, f } = this.cpLink, ok = gl.getProgramParameter(prog, gl.LINK_STATUS);
    if (!ok) console.warn("GX GPU: shader de copias", gl.getShaderInfoLog(f) || gl.getProgramInfoLog(prog));
    gl.deleteShader(v); gl.deleteShader(f); this.cpLink = null;
    if (!ok) { gl.deleteProgram(prog); return (this.cpProg = null); }
    const u = {}; for (const n of ["uC", "uZ", "uOrg", "uHalf", "uZsrc", "uAlpha", "uFmt", "uInt", "uLayout", "uSc"]) u[n] = gl.getUniformLocation(prog, n);
    gl.useProgram(prog); gl.uniform1i(u.uC, 0); gl.uniform1i(u.uZ, 1);
    return (this.cpProg = { prog, u });
  }

  /* Copia a la textura de `dst` (ow×oh ya escalada). Devuelve la entrada o null si no se pudo. */
  copyToTexture(dst, sx, sy, ow, oh, half, isZ, hasAlpha, copyFmt, intensity, layout) {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    const cp = this.copyProgram();
    if (!cp || ow <= 0 || oh <= 0 || ow > 1024 || oh > 1024) return null;
    this.flush(); this.gsOk = false;
    const gl = this.gl;
    let e = this.copies.get(dst);
    if (e && (e.w !== ow || e.h !== oh)) { gl.deleteTexture(e.tex); gl.deleteFramebuffer(e.fbo); this.copies.delete(dst); e = null; }
    if (!e) {
      e = { tex: gl.createTexture(), fbo: gl.createFramebuffer(), w: ow, h: oh, layout, sig: 0, used: this.frame };
      this.invalidateUnits();
      gl.bindTexture(gl.TEXTURE_2D, e.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, ow, oh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, e.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, e.tex, 0);
      this.copies.set(dst, e);
    }
    e.layout = layout; e.used = this.frame; e.gen = (e.gen | 0) + 1;
    gl.bindFramebuffer(gl.FRAMEBUFFER, e.fbo); gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.viewport(0, 0, ow, oh);
    gl.disable(gl.SCISSOR_TEST); gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST); gl.colorMask(true, true, true, true);
    gl.useProgram(cp.prog);
    const u = cp.u;
    gl.uniform2i(u.uOrg, sx, sy); gl.uniform1i(u.uHalf, half ? 1 : 0); gl.uniform1i(u.uZsrc, isZ ? 1 : 0);
    gl.uniform1i(u.uAlpha, hasAlpha ? 1 : 0); gl.uniform1i(u.uFmt, copyFmt); gl.uniform1i(u.uInt, intensity ? 1 : 0); gl.uniform1i(u.uLayout, layout); gl.uniform1i(u.uSc, this.S);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.colorTex); gl.bindSampler(0, null);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.zTex); gl.bindSampler(1, null);
    this.invalidateUnits();
    gl.bindVertexArray(null);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.activeTexture(gl.TEXTURE0);
    this.bindEfb();
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    return e;
  }

  /* Lee una copia pendiente como Uint32 RGBA (para escribirla en la RAM cuando hace falta). */
  readCopy(e) {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    const gl = this.gl, out = new Uint32Array(e.w * e.h);
    this.flush(); this.gsOk = false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, e.fbo); gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.readPixels(0, 0, e.w, e.h, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(out.buffer));
    this.bindEfb();
    return out;
  }
  dropCopy(dst) {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    const e = this.copies.get(dst);
    if (e) {
      this.invalidateUnits();
      this.gl.deleteTexture(e.tex); this.gl.deleteFramebuffer(e.fbo); this.copies.delete(dst);
      if (e.crops) for (const c of e.crops.values()) { this.gl.deleteTexture(c.tex); this.gl.deleteFramebuffer(c.fbo); }
    }
  }
  /* Las primeras `h` filas de una copia como textura propia (el juego la lee con menos alto que el copiado, p. ej.
   * RE4 copia 256×196 y la usa como 256×168). Se recorta en la GPU: leerla a la RAM costaba un readPixels por frame. */
  cropCopy(e, w, h) {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    const gl = this.gl, k = w * 2048 + h;
    if (!e.crops) e.crops = new Map();
    let c = e.crops.get(k);
    if (!c) {
      c = { tex: gl.createTexture(), fbo: gl.createFramebuffer(), gen: -1 };
      this.invalidateUnits();
      gl.bindTexture(gl.TEXTURE_2D, c.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, c.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, c.tex, 0);
      e.crops.set(k, c);
      c.gen = -1;
      this.bindEfb();
    }
    if (c.gen !== e.gen) {
      this.flush(); this.gsOk = false;
      gl.disable(gl.SCISSOR_TEST); gl.colorMask(true, true, true, true);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, e.fbo); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, c.fbo);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      c.gen = e.gen;
      this.bindEfb();
    }
    return c.tex;
  }

  /* Fin de frame del juego: libera texturas que no se usan desde hace tiempo. */
  endFrame() {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    this.frame++;
    if ((this.frame & 63) !== 0) return;
    const gl = this.gl;
    let any = false;
    for (const [k, e] of this.texByData) if (this.frame - e.used > 120) { gl.deleteTexture(e.t); this.texByData.delete(k); any = true; }
    if (any) this.invalidateUnits();
  }

  /* Olvida qué textura/sampler hay en cada unidad (tras enlazar texturas fuera de flush). */
  invalidateUnits() { if (this.unitTex) { this.unitTex.fill(null); this.unitSmp.fill(undefined); } }

  /* Deja WebGL como lo espera la presentación del XFB. */
  restoreDefault() {
    this.gsOk = false;                                  // toca el estado de GL: flush() lo vuelve a poner
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.CULL_FACE);
    gl.colorMask(true, true, true, true); gl.depthMask(true);
    for (let i = 0; i < 8; i++) gl.bindSampler(i, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(null);
    this.invalidateUnits();
  }
}

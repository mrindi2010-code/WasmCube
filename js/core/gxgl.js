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
const RAW_FLOATS = 44;                // vértice "crudo" (transformado en la GPU): los atributos decodificados = _va[0..41]
const RAW_MAX = 65536;

class GxHardware {
  constructor(gl, W, H) {
    this.gl = gl; this.W = W; this.H = H;
    this.parallel = gl.getExtension("KHR_parallel_shader_compile");
    this.ok = false; this.error = "";
    this.progs = new Map(); this.samplers = new Map(); this.texByData = new Map();
    this.verts = new Float32Array(HW_FLOATS * 3 * 8192); this.nv = 0;
    this.rawVerts = new Float32Array(RAW_FLOATS * RAW_MAX); this.rawIdx = new Uint32Array(RAW_MAX * 3); this.nr = 0; this.ni = 0;
    this.xfWords = null; this.xfF32 = null; this.mtxVer = 0; this.xfDirty = 0x1FFFF; this.rawOk = false; this.rawStride = RAW_FLOATS;
    this.cur = null; this.draws = 0; this.frame = 0; this.xfbs = new Map(); this.copies = new Map();
    try { this.init(); this.ok = true; } catch (e) { this.error = String(e && e.message || e); console.warn("GX GPU no disponible:", e); }
  }

  init() {
    const gl = this.gl, W = this.W, H = this.H;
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
    gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 1]); gl.clearBufferuiv(gl.COLOR, 1, [HW_ZMAX, 0, 0, 0]);
    gl.clearBufferfv(gl.DEPTH, 0, [1]);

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
    const rs = RAW_FLOATS * 4, ra = (loc, n, off) => { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, n, gl.FLOAT, false, rs, off * 4); };
    ra(0, 3, 0); ra(1, 3, 3); ra(2, 4, 6); ra(3, 4, 10);
    for (let t = 0; t < 8; t++) ra(4 + t, 2, 14 + t * 2);
    ra(12, 1, 30); ra(13, 4, 31); ra(14, 4, 35); ra(15, 3, 39);
    gl.bindVertexArray(null);
    this.xfTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.xfTex);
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
   * gpu.js). Lee la memoria XF de una textura RGBA32UI (palabra `a` = texel (a>>2)&63, fila a>>8). */
  static rawVertexSource() {
    let s = `#version 300 es
precision highp float;precision highp int;precision highp usampler2D;
layout(location=0) in vec3 aPos;layout(location=1) in vec3 aNrm;layout(location=2) in vec4 aC0;layout(location=3) in vec4 aC1;
`;
    for (let t = 0; t < 8; t++) s += `layout(location=${4 + t}) in vec2 aT${t};out vec3 vT${t};\n`;
    s += `layout(location=12) in float aPm;layout(location=13) in vec4 aTmA;layout(location=14) in vec4 aTmB;layout(location=15) in vec3 aFl;
uniform usampler2D uXF;uniform vec2 uHalf;uniform vec2 uScOff;uniform vec4 uPM[66];uniform vec3 uNM[34];
out vec4 vC0;out vec4 vC1;out float vZw;out float vIw;
uint X(int a){uvec4 t=texelFetch(uXF,ivec2((a>>2)&63,a>>8),0);int c=a&3;return c==0?t.x:(c==1?t.y:(c==2?t.z:t.w));}
float F(int a){return uintBitsToFloat(X(a));}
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
  if(X(0x1026)==1u){cx=F(0x1020)*vx+F(0x1021);cy=F(0x1022)*vy+F(0x1023);cz=F(0x1024)*vz+F(0x1025);w=1.0;}
  else{cx=F(0x1020)*vx+F(0x1021)*vz;cy=F(0x1022)*vy+F(0x1023)*vz;cz=F(0x1024)*vz+F(0x1025);w=-vz;}
  float ox=F(0x101D)-342.0-uScOff.x,oy=F(0x101E)-342.0-uScOff.y;
  gl_Position=vec4((ox*w+cx*F(0x101A))/uHalf.x-w,(oy*w+cy*F(0x101B))/uHalf.y-w,0.5*(cz-w),w);
  vZw=F(0x101F)*w+cz*F(0x101C);vIw=w;
  bool hasN=aFl.x>0.5;vec3 n=vec3(0.0);
  if(hasN){int nb=pm&31;
    n=vec3(dot(uNM[nb],aNrm),dot(uNM[nb+1],aNrm),dot(uNM[nb+2],aNrm));
    float ln=length(n);if(ln>0.0)n/=ln;}
  int nch=int(min(2u,X(0x1009)&3u));vec3 vp=vec3(vx,vy,vz);
  vC0=vec4(0.0);vC1=vec4(0.0);
  if(nch>0)vC0=vec4(lit(X(0x100E),X(0x100C),X(0x100A),aC0,vp,n,hasN).rgb,lit(X(0x1010),X(0x100C),X(0x100A),aC0,vp,n,hasN).a);
  if(nch>1)vC1=vec4(lit(X(0x100F),X(0x100D),X(0x100B),aC1,vp,n,hasN).rgb,lit(X(0x1011),X(0x100D),X(0x100B),aC1,vp,n,hasN).a);
  vec2 TS[8]=vec2[8](aT0,aT1,aT2,aT3,aT4,aT5,aT6,aT7);
  float TM[8]=float[8](aTmA.x,aTmA.y,aTmA.z,aTmA.w,aTmB.x,aTmB.y,aTmB.z,aTmB.w);
  vec3 T[8];for(int i=0;i<8;i++)T[i]=vec3(0.0,0.0,1.0);
  int nt=int(X(0x103F)&15u);bool dual=(X(0x1012)&1u)!=0u;
  for(int i=0;i<8;i++){
    if(i>=nt)break;
    uint info=X(0x1040+i);bool proj=((info>>1)&1u)!=0u,ab11=((info>>2)&1u)==0u;uint type=(info>>4)&7u,row=(info>>7)&31u;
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
      uint post=X(0x1050+i);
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
    L.push("uniform int R[16];uniform int K[16];uniform float uConstA;");
    if (pe.fog) L.push("uniform vec3 uFog;uniform vec3 uFogC;");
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
      ind.st.forEach((t, i) => L.push(`ivec3 I${i}=ivec4(texture(uS${t.map},tc${t.coord}/vec2(${1 << t.ss}.0,${1 << t.ts}.0))*255.0+0.5).abg;`));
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
        L.push(`{ivec4 T=ivec4(texture(uS${st.map},${tc})*255.0+0.5);tR=T[${sw[0]}];tG=T[${sw[1]}];tB=T[${sw[2]}];tA=T[${sw[3]}];}`);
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
      L.push(`if(!(${ex}))discard;`);
    }
    // Profundidad lineal en pantalla (como el hardware), truncada a 24 bits
    L.push("float zl=floor(vZw/vIw);zl=clamp(zl,0.0,16777215.0);gl_FragDepth=zl/16777215.0;oZ=uint(zl);");
    // Niebla: factor desde la profundidad de pantalla y mezcla con el color de niebla (8 bits, como el hardware)
    if (pe.fog) {
      const type = pe.fog & 7, ortho = (pe.fog >>> 3) & 1;
      L.push("float zs=zl/16777216.0;");
      L.push(ortho ? "float ze=uFog.x*zs;" : "float den=uFog.y-zs;float ze=abs(den)>1e-9?uFog.x/den:1e9;");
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

  compile(type, src) {
    const gl = this.gl, sh = gl.createShader(type);
    gl.shaderSource(sh, src); gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) { this.error = gl.getShaderInfoLog(sh) || "error"; gl.deleteShader(sh); return null; }
    return sh;
  }

  /* Programa (con caché) para una configuración. Devuelve null si no compila. */
  program(stages, coordProj, swaps, pe, key, raw, sync) {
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
    gl.shaderSource(fs, GxHardware.fragmentSource(stages, coordProj, swaps, pe)); gl.compileShader(fs);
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
    if (!force) this.pendingPrograms--;
    const prog = p.prog;
    let out = null;
    if (gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      out = { prog, uR: gl.getUniformLocation(prog, "R"), uK: gl.getUniformLocation(prog, "K"), uHalf: gl.getUniformLocation(prog, "uHalf"), uConstA: gl.getUniformLocation(prog, "uConstA"), uS: [], uFog: gl.getUniformLocation(prog, "uFog"), uFogC: gl.getUniformLocation(prog, "uFogC"),
        raw: p.raw, uScOff: gl.getUniformLocation(prog, "uScOff"), uXF: gl.getUniformLocation(prog, "uXF"), uPM: gl.getUniformLocation(prog, "uPM"), uNM: gl.getUniformLocation(prog, "uNM"), mtxVer: -1, uIM: gl.getUniformLocation(prog, "uIM") };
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
    const prog = this.program(stages, coordProj, swaps, pe, key, raw && this.rawOk);
    if (!prog) { this.cur = null; return false; }
    const blend = pe.blend, hasDstAlpha = pe.pixFmt === 1;
    const zEn = pe.zmode & 1, zUpd = zEn && ((pe.zmode >>> 4) & 1);
    const logicNoop = !(blend & 1) && !((blend >>> 11) & 1) && ((blend >>> 1) & 1) && ((blend >>> 12) & 15) === 5;
    const colUpd = !logicNoop && ((blend >>> 3) & 1), alpUpd = !logicNoop && ((blend >>> 4) & 1) && hasDstAlpha;
    const tex = [];
    for (const m of prog.uS) tex.push(m, units[m]);
    // Alfa de destino constante con mezcla: el hardware la escribe después de mezclar → segunda pasada solo de alfa
    const constA = (pe.dstAlpha & 0x100) && alpUpd && ((blend & 1) || ((blend >>> 11) & 1)) ? (pe.dstAlpha & 255) / 255 : -1;
    this.cur = { prog, pe, hasDstAlpha, constA, zEn, zUpd, colUpd, alpUpd, tex, sc: { x0: sc.x0, y0: sc.y0, x1: sc.x1, y1: sc.y1 }, R, K,
      raw: prog.raw, cull: cull | 0, scOffX: scOffX | 0, scOffY: scOffY | 0 };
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
    if (!this.xfF32 || this.xfF32.buffer !== this.xfWords.buffer)
      this.xfF32 = new Float32Array(this.xfWords.buffer, this.xfWords.byteOffset, this.xfWords.length);
    gl.activeTexture(gl.TEXTURE8); gl.bindTexture(gl.TEXTURE_2D, this.xfTex);
    for (let r = 0; r < 17; r++) if (d & (1 << r)) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r, 64, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, this.xfWords, r * 256);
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
    if (!e || e.nl !== nl) {
      if (e) gl.deleteTexture(e.t);
      const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      let bytes = 0;
      for (let l = 0; l < nl; l++) {
        const L = l === 0 ? { w: unit.w, h: unit.h, data } : lv[l];
        gl.texImage2D(gl.TEXTURE_2D, l, gl.RGBA8, L.w, L.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(L.data.buffer, L.data.byteOffset, L.data.length * 4));
        bytes += L.data.length * 4;
      }
      // Sin esto una textura con menos niveles que la cadena completa estaría "incompleta" con filtro de mipmap
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, nl - 1);
      e = { t, bytes, used: this.frame, nl };
      this.texByData.set(data, e);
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
    gl.viewport(0, 0, this.W, this.H);
  }

  /* Pinta el lote acumulado con el estado actual. */
  flush() {
    const cur = this.cur, raw = cur !== null && cur.raw, n = raw ? this.ni : this.nv, nr = this.nr;
    this.nv = 0; this.nr = 0; this.ni = 0;
    if (!n || !cur) return;
    const gl = this.gl, pe = cur.pe, p = cur.prog;
    this.bindEfb();
    gl.useProgram(p.prog);
    gl.uniform1iv(p.uR, cur.R); gl.uniform1iv(p.uK, cur.K); gl.uniform2f(p.uHalf, this.W / 2, this.H / 2);
    if (p.uIM && cur.IM) gl.uniform1fv(p.uIM, cur.IM);
    if (p.uFog && cur.fog) { const f = cur.fog; gl.uniform3f(p.uFog, f[0], f[1], f[2]); gl.uniform3f(p.uFogC, f[3], f[4], f[5]); }
    for (let i = 0; i < cur.tex.length; i += 2) {
      const m = cur.tex[i], u = cur.tex[i + 1];
      gl.activeTexture(gl.TEXTURE0 + m); gl.bindTexture(gl.TEXTURE_2D, this.glTexture(u));
      gl.bindSampler(m, this.samplerFor(u));
    }
    // Scissor
    const sc = cur.sc;
    gl.enable(gl.SCISSOR_TEST); gl.scissor(sc.x0, sc.y0, Math.max(0, sc.x1 - sc.x0 + 1), Math.max(0, sc.y1 - sc.y0 + 1));
    // Profundidad
    if (cur.zEn) { gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.NEVER + ((pe.zmode >>> 1) & 7)); gl.depthMask(!!cur.zUpd); }
    else gl.disable(gl.DEPTH_TEST);
    // Destinos: color (si escribe color o alfa) y la copia entera de la Z (si actualiza Z)
    gl.drawBuffers([(cur.colUpd || cur.alpUpd) ? gl.COLOR_ATTACHMENT0 : gl.NONE, cur.zUpd ? gl.COLOR_ATTACHMENT1 : gl.NONE]);
    // (con el color desactivado la máscara se deja abierta: también afecta al adjunto de la Z)
    if (cur.colUpd || cur.alpUpd) gl.colorMask(!!cur.colUpd, !!cur.colUpd, !!cur.colUpd, !!cur.alpUpd);
    else gl.colorMask(true, true, true, true);
    // Mezcla
    const blend = pe.blend, blendEn = blend & 1, sub = (blend >>> 11) & 1;
    if (sub) {
      gl.enable(gl.BLEND); gl.blendEquation(gl.FUNC_REVERSE_SUBTRACT); gl.blendFunc(gl.ONE, gl.ONE);
    } else if (blendEn) {
      const dA1 = cur.hasDstAlpha ? gl.DST_ALPHA : gl.ONE, dA0 = cur.hasDstAlpha ? gl.ONE_MINUS_DST_ALPHA : gl.ZERO;
      const S = [gl.ZERO, gl.ONE, gl.DST_COLOR, gl.ONE_MINUS_DST_COLOR, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, dA1, dA0];
      const D = [gl.ZERO, gl.ONE, gl.SRC_COLOR, gl.ONE_MINUS_SRC_COLOR, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, dA1, dA0];
      gl.enable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(S[(blend >>> 8) & 7], D[(blend >>> 5) & 7]);
    } else gl.disable(gl.BLEND);

    let draw;
    if (raw) {
      this.syncXf();
      gl.activeTexture(gl.TEXTURE8); gl.bindTexture(gl.TEXTURE_2D, this.xfTex); gl.bindSampler(8, null); gl.activeTexture(gl.TEXTURE0);
      gl.uniform2f(p.uScOff, cur.scOffX, cur.scOffY);
      if (p.mtxVer !== this.mtxVer) {
        // Matrices de posición/textura y normales como uniforms: se indexan por vértice, y leerlas de la textura XF
        // con un índice por vértice fallaba en gráficas Intel (modelos con varias matrices salían en "rayos")
        p.mtxVer = this.mtxVer;
        if (p.uPM) gl.uniform4fv(p.uPM, this.xfF32.subarray(0, 264));
        if (p.uNM) gl.uniform3fv(p.uNM, this.xfF32.subarray(0x400, 0x400 + 102));
      }
      // Caras: frontal = área > 0 en coordenadas del EFB = antihorario en las de ventana (y del EFB = y de ventana)
      if (cur.cull === 1 || cur.cull === 2) { gl.enable(gl.CULL_FACE); gl.frontFace(gl.CCW); gl.cullFace(cur.cull === 1 ? gl.BACK : gl.FRONT); }
      else gl.disable(gl.CULL_FACE);
      gl.bindVertexArray(this.rawVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.rawVbo);
      gl.bufferData(gl.ARRAY_BUFFER, this.rawVerts.subarray(0, nr * RAW_FLOATS), gl.STREAM_DRAW);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.rawIdx.subarray(0, n), gl.STREAM_DRAW);
      draw = () => gl.drawElements(gl.TRIANGLES, n, gl.UNSIGNED_INT, 0);
    } else {
      gl.disable(gl.CULL_FACE);
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      gl.bufferData(gl.ARRAY_BUFFER, this.verts.subarray(0, n * HW_FLOATS), gl.STREAM_DRAW);
      draw = () => gl.drawArrays(gl.TRIANGLES, 0, n);
    }
    gl.uniform1f(p.uConstA, -1);
    if (cur.constA >= 0) gl.colorMask(!!cur.colUpd, !!cur.colUpd, !!cur.colUpd, false);
    draw();
    if (cur.constA >= 0) {
      // Misma geometría y prueba alfa; solo escribe la alfa constante donde pintó la primera pasada
      gl.uniform1f(p.uConstA, cur.constA);
      gl.colorMask(false, false, false, true); gl.disable(gl.BLEND); gl.depthMask(false);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.NONE]);
      if (cur.zEn && cur.zUpd) gl.depthFunc(gl.EQUAL);
      draw();
    }
    this.draws++;
    if (this.onFlush) this.onFlush(cur, n);                // depuración (modo comparación por dibujo)
  }

  /* Borrado de un rectángulo del EFB (copia con "clear"). */
  clear(sx, sy, w, h, color, alpha, z, rgba, zval) {
    this.flush();
    const gl = this.gl;
    this.bindEfb();
    gl.enable(gl.SCISSOR_TEST); gl.scissor(sx, sy, w, h);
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
    this.flush();
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.readPixels(0, y0, this.W, h, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(efb8.buffer, efb8.byteOffset + y0 * this.W * 4, this.W * h * 4));
  }
  readDepth(zbuf, y0, h) {
    this.flush();
    const gl = this.gl, tmp = new Uint32Array(this.W * h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.readBuffer(gl.COLOR_ATTACHMENT1);
    gl.readPixels(0, y0, this.W, h, gl.RGBA_INTEGER, gl.UNSIGNED_INT, tmp);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    for (let i = 0, o = y0 * this.W; i < this.W * h; i++) zbuf[o + i] = tmp[i * 4];
  }
  /* Sube el EFB de la CPU (al cambiar de renderizador o en el modo de comparación). */
  uploadColor(efb8) {
    this.flush();
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.W, this.H, gl.RGBA, gl.UNSIGNED_BYTE, efb8);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  /* Copia EFB→XFB sin pasar por la CPU: el rectángulo (con el escalado vertical) va a una textura
   * propia de esa dirección del XFB, que la presentación dibuja directamente. */
  copyToXfb(addr, sx, sy, w, h, lines) {
    this.flush();
    const gl = this.gl;
    let x = this.xfbs.get(addr);
    if (!x) {
      if (this.xfbs.size >= 4) { const [k, old] = this.xfbs.entries().next().value; gl.deleteTexture(old.tex); gl.deleteFramebuffer(old.fbo); this.xfbs.delete(k); }
      x = { tex: gl.createTexture(), fbo: gl.createFramebuffer(), w: 0, h: 0, sig: 0 };
      gl.bindTexture(gl.TEXTURE_2D, x.tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 720, 576, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, x.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, x.tex, 0);
      this.xfbs.set(addr, x);
    }
    x.w = Math.min(720, w); x.h = Math.min(576, lines);
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.fbo); gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, x.fbo); gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.blitFramebuffer(sx, sy, sx + w, sy + h, 0, 0, x.w, x.h, gl.COLOR_BUFFER_BIT, lines !== h ? gl.LINEAR : gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    return x;
  }

  /* ---------------- Copias EFB → textura en la GPU ----------------
   * La copia se convierte en un shader al resultado exacto de decodificar lo que el hardware escribiría
   * (cuantización del formato, intensidad, canal elegido, media 2×2) y se queda en una textura de la GPU.
   * gpu.js la usa directamente si el juego la lee con el mismo formato y tamaño; si no, la "materializa"
   * en la RAM (lectura + codificación) y sigue el camino normal. */
  copyProgram() {
    if (this.cpProg !== undefined) return this.cpProg;
    const gl = this.gl;
    const vs = "#version 300 es\nconst vec2 P[4]=vec2[](vec2(-1,-1),vec2(1,-1),vec2(-1,1),vec2(1,1));void main(){gl_Position=vec4(P[gl_VertexID],0.0,1.0);}";
    const fs = `#version 300 es
precision highp float;precision highp int;precision highp usampler2D;
uniform highp sampler2D uC;uniform usampler2D uZ;uniform ivec2 uOrg;uniform int uHalf,uZsrc,uAlpha,uFmt,uInt,uLayout;
out vec4 o;
ivec4 px(ivec2 p){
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
    const p = this.cpProg = (() => {
      const v = this.compile(gl.VERTEX_SHADER, vs), f = v && this.compile(gl.FRAGMENT_SHADER, fs);
      if (!f) { console.warn("GX GPU: shader de copias", this.error); return null; }
      const prog = gl.createProgram(); gl.attachShader(prog, v); gl.attachShader(prog, f); gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
      const u = {}; for (const n of ["uC", "uZ", "uOrg", "uHalf", "uZsrc", "uAlpha", "uFmt", "uInt", "uLayout"]) u[n] = gl.getUniformLocation(prog, n);
      gl.useProgram(prog); gl.uniform1i(u.uC, 0); gl.uniform1i(u.uZ, 1);
      return { prog, u };
    })();
    return p;
  }

  /* Copia a la textura de `dst` (ow×oh ya escalada). Devuelve la entrada o null si no se pudo. */
  copyToTexture(dst, sx, sy, ow, oh, half, isZ, hasAlpha, copyFmt, intensity, layout) {
    const cp = this.copyProgram();
    if (!cp || ow <= 0 || oh <= 0 || ow > 1024 || oh > 1024) return null;
    this.flush();
    const gl = this.gl;
    let e = this.copies.get(dst);
    if (e && (e.w !== ow || e.h !== oh)) { gl.deleteTexture(e.tex); gl.deleteFramebuffer(e.fbo); this.copies.delete(dst); e = null; }
    if (!e) {
      e = { tex: gl.createTexture(), fbo: gl.createFramebuffer(), w: ow, h: oh, layout, sig: 0, used: this.frame };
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
    gl.uniform1i(u.uAlpha, hasAlpha ? 1 : 0); gl.uniform1i(u.uFmt, copyFmt); gl.uniform1i(u.uInt, intensity ? 1 : 0); gl.uniform1i(u.uLayout, layout);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.colorTex); gl.bindSampler(0, null);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.zTex); gl.bindSampler(1, null);
    gl.bindVertexArray(null);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.activeTexture(gl.TEXTURE0);
    this.bindEfb();
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    return e;
  }

  /* Lee una copia pendiente como Uint32 RGBA (para escribirla en la RAM cuando hace falta). */
  readCopy(e) {
    const gl = this.gl, out = new Uint32Array(e.w * e.h);
    this.flush();
    gl.bindFramebuffer(gl.FRAMEBUFFER, e.fbo); gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.readPixels(0, 0, e.w, e.h, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(out.buffer));
    this.bindEfb();
    return out;
  }
  dropCopy(dst) {
    const e = this.copies.get(dst);
    if (e) {
      this.gl.deleteTexture(e.tex); this.gl.deleteFramebuffer(e.fbo); this.copies.delete(dst);
      if (e.crops) for (const c of e.crops.values()) { this.gl.deleteTexture(c.tex); this.gl.deleteFramebuffer(c.fbo); }
    }
  }
  /* Las primeras `h` filas de una copia como textura propia (el juego la lee con menos alto que el copiado, p. ej.
   * RE4 copia 256×196 y la usa como 256×168). Se recorta en la GPU: leerla a la RAM costaba un readPixels por frame. */
  cropCopy(e, w, h) {
    const gl = this.gl, k = w * 2048 + h;
    if (!e.crops) e.crops = new Map();
    let c = e.crops.get(k);
    if (!c) {
      c = { tex: gl.createTexture(), fbo: gl.createFramebuffer(), gen: -1 };
      gl.bindTexture(gl.TEXTURE_2D, c.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, c.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, c.tex, 0);
      e.crops.set(k, c);
      c.gen = -1;
      this.bindEfb();
    }
    if (c.gen !== e.gen) {
      this.flush();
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
    this.frame++;
    if ((this.frame & 63) !== 0) return;
    const gl = this.gl;
    for (const [k, e] of this.texByData) if (this.frame - e.used > 120) { gl.deleteTexture(e.t); this.texByData.delete(k); }
  }

  /* Deja WebGL como lo espera la presentación del XFB. */
  restoreDefault() {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.CULL_FACE);
    gl.colorMask(true, true, true, true); gl.depthMask(true);
    for (let i = 0; i < 8; i++) gl.bindSampler(i, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(null);
  }
}

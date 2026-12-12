/* WasmCube — recompilador dinámico (JIT) de bloques PowerPC a JavaScript.
 *
 * Cada bloque básico que se ejecuta varias veces se traduce a una función JS especializada: los registros,
 * inmediatos y máscaras quedan como constantes y desaparece el `switch` del intérprete por instrucción.
 * V8/SpiderMonkey compilan después esa función a código máquina. La semántica es exactamente la de
 * GekkoCPU.execDecoded: las instrucciones que aquí no se traducen (raras o con efectos complejos) llaman
 * al intérprete para esa instrucción concreta, así que el resultado es idéntico instrucción a instrucción.
 *
 * Contrato: fn(cpu) ejecuta el bloque completo, deja cpu.pc en la siguiente instrucción y devuelve cuántas
 * instrucciones ejecutó (siempre el bloque entero salvo que el intérprete detenga la CPU). */
"use strict";

const JIT_HOT_THRESHOLD = 3;   // ejecuciones interpretadas antes de compilar un bloque
const JIT_LOOP_LIMIT = 256;    // instrucciones máximas en un bucle encadenado antes de volver a mirar interrupciones
const JIT_H = (() => {
  const f32 = new Float32Array(1), f64 = new Float64Array(1);
  return { f32, u32: new Uint32Array(f32.buffer), f64, u64: new Uint32Array(f64.buffer), dq: GQR_DEQUANT, qn: GQR_QUANT };
})();

function jitCompileBlock(cpu, insns) {
  const n = insns.length;
  const src = [];
  const SZ = MEM1_SIZE, PS = PAGE_SHIFT;
  // Instrucción no traducida: la ejecuta el intérprete (si es un salto, termina el bloque)
  const fb = k => { src.push(`c.execDecoded(D[${k}]);` + (insns[k].isTerm ? `return ${k + 1};` : `if(c.halted)return ${k + 1};`)); };
  const cr0 = r => `c.updateCR0(g[${r}]);`;
  // Comparación en coma flotante (fcmpu/fcmpo/ps_cmp*): NaN → "unordered"
  const fcmp = (crfd, a, b) => {
    const sh = (7 - (crfd >>> 2)) * 4;
    return `{const A=${a},B=${b},C=(A!==A||B!==B)?1:(A<B?8:(A>B?4:2));c.cr=((c.cr&${~(0xF << sh)})|(C<<${sh}))>>>0;}`;
  };
  // fctiw(z): entero saturado en la palabra baja, 0x43300000 en la alta (igual que el intérprete)
  const fcti = rd => `x=(x!==x)?-2147483648:(x>2147483647?2147483647:(x<-2147483648?-2147483648:x));H.u64[1]=0x43300000;H.u64[0]=x>>>0;f[${rd}]=H.f64[0];`;
  const base = d => (d.ra === 0 ? "0" : `g[${d.ra}]`);
  const cmp = (d, a, b) => {
    const sh = (7 - (d.rd >>> 2)) * 4;
    return `{const A=${a},B=${b};c.cr=((c.cr&${~(0xF << sh)})|(((A<B?8:(A>B?4:2))|(c.xer>>>31))<<${sh}))>>>0;}`;
  };
  // Lectura de 32 bits big-endian con camino rápido en MEM1 (alineada)
  // Los caminos rápidos usan dv (DataView de MEM1, big-endian): V8 los deja en una carga o escritura y un bswap.
  // Mismos bits que el intérprete (que convierte los flotantes con otro DataView) y que el camino lento.
  const ld32 = (dst) => `p=(ea-0x80000000)>>>0;if(p<${SZ}&&(p&3)===0)${dst}=dv.getUint32(p);else ${dst}=b.read32(ea);`;
  const st32 = (val) => `p=(ea-0x80000000)>>>0;if(p<${SZ}&&(p&3)===0){dv.setUint32(p,${val});if(p===0x500)b.bootActivity.vectorsSet=true;if(cp[p>>>${PS}])b.codeWrite(p);}else b.write32(ea,${val});`;
  const ldF32 = (dst) => `p=(ea-0x80000000)>>>0;if(p<${SZ}&&(p&3)===0)${dst}=dv.getFloat32(p);else ${dst}=c.readF32Mem(ea);`;

  // Los bloques con relleno de ceros dependen de la heurística de recuperación del intérprete: no se compilan
  for (const d of insns) if (d.raw === 0) return null;
  // Para bucles sobre sí mismos: el bloque sigue siendo válido si nadie ha escrito en sus páginas de código
  const start = insns[0].pc >>> 0, bus = cpu.bus;
  const pg0 = ((start & 0x1FFFFFFF) >>> PS) % PAGE_COUNT, pg1 = ((insns[n - 1].pc & 0x1FFFFFFF) >>> PS) % PAGE_COUNT;
  const genOk = `b.pageGen[${pg0}]===${bus.pageGen[pg0]}&&b.pageGen[${pg1}]===${bus.pageGen[pg1]}`;
  // Saltos dentro del propio bloque (superbloques): b/bc sin enlace a una instrucción del bloque. Con destinos
  // intermedios el cuerpo es un switch dentro del bucle: el salto pone ip y vuelve a entrar sin salir de la función.
  // e0 = índice donde empezó el tramo actual, para que la cuenta de instrucciones ejecutadas sea exacta.
  const idxOf = new Map(insns.map((d, i) => [d.pc >>> 0, i]));
  const brT = d => d.aa ? (d.branchImm >>> 0) : ((d.pc + d.branchImm) >>> 0);
  const cacheLoop = [], inner = new Set();
  for (let k = 0; k < n; k++) {
    const d = insns[k];
    if ((d.kind !== OP.BC && d.kind !== OP.B) || d.lk) continue;
    const t = brT(d), j = idxOf.get(t);
    if (d.kind === OP.BC) {
      const shortBack = !d.aa && d.branchImm < 0 && d.branchImm >= -64;
      cacheLoop[k] = shortBack && (d.rd & 0x16) === 0x10 && cpu.isCodeAddr(t) && cpu.analyzeCacheLoop(d, t);
    }
    if (j !== undefined && j > 0 && !cacheLoop[k] && cpu.isCodeAddr(t)) inner.add(j);
  }
  const useSwitch = inner.size > 0;
  let jumps = false;                                 // ¿hay algún salto interno? (si no, sin bucle ni contador)
  const jumpTo = (k, j, t) => (jumps = true, `cnt+=${k + 1}-e0;e0=${j};ip=${j};`) +
    (j <= k ? `if(cnt<${JIT_LOOP_LIMIT}&&${genOk})continue;c.pc=${t};return(cnt);` : "continue;");
  for (let k = 0; k < n; k++) {
    const d = insns[k];
    const rd = d.rd, ra = d.ra, rb = d.rb;
    if (useSwitch && (k === 0 || inner.has(k))) src.push(`case ${k}:`);
    switch (d.kind) {
      case OP.NOP: break;
      case OP.ADDI: src.push(`g[${rd}]=(${base(d)}+${d.simm})>>>0;`); break;
      case OP.ADDIS: src.push(`g[${rd}]=(${base(d)}+${d.simm << 16})>>>0;`); break;
      case OP.ADD: src.push(`g[${rd}]=(g[${ra}]+g[${rb}])>>>0;` + (d.rc ? cr0(rd) : "")); break;
      case OP.SUBF: src.push(`g[${rd}]=(g[${rb}]-g[${ra}])>>>0;` + (d.rc ? cr0(rd) : "")); break;
      case OP.NEG: src.push(`g[${rd}]=(-(g[${ra}]|0))>>>0;` + (d.rc ? cr0(rd) : "")); break;
      case OP.MULLI: src.push(`g[${rd}]=Math.imul(g[${ra}]|0,${d.simm})>>>0;`); break;
      case OP.MULLW: src.push(`g[${rd}]=Math.imul(g[${ra}]|0,g[${rb}]|0)>>>0;` + (d.rc ? cr0(rd) : "")); break;
      case OP.ADDIC: case OP.ADDIC_RC:
        src.push(`s=g[${ra}]+${d.simm >>> 0};c.setCA(s>0xFFFFFFFF);g[${rd}]=s>>>0;` + (d.kind === OP.ADDIC_RC ? cr0(rd) : "")); break;
      case OP.ADDC: src.push(`s=g[${ra}]+g[${rb}];c.setCA(s>0xFFFFFFFF);g[${rd}]=s>>>0;` + (d.rc ? cr0(rd) : "")); break;
      case OP.ADDE: src.push(`s=g[${ra}]+g[${rb}]+((c.xer>>>29)&1);c.setCA(s>0xFFFFFFFF);g[${rd}]=s>>>0;` + (d.rc ? cr0(rd) : "")); break;
      case OP.ADDZE: src.push(`s=g[${ra}]+((c.xer>>>29)&1);c.setCA(s>0xFFFFFFFF);g[${rd}]=s>>>0;` + (d.rc ? cr0(rd) : "")); break;
      case OP.SUBFC: src.push(`s=((~g[${ra}])>>>0)+g[${rb}]+1;c.setCA(s>0xFFFFFFFF);g[${rd}]=s>>>0;` + (d.rc ? cr0(rd) : "")); break;
      case OP.SUBFE: src.push(`s=((~g[${ra}])>>>0)+g[${rb}]+((c.xer>>>29)&1);c.setCA(s>0xFFFFFFFF);g[${rd}]=s>>>0;` + (d.rc ? cr0(rd) : "")); break;
      case OP.SUBFZE: src.push(`s=((~g[${ra}])>>>0)+((c.xer>>>29)&1);c.setCA(s>0xFFFFFFFF);g[${rd}]=s>>>0;` + (d.rc ? cr0(rd) : "")); break;
      case OP.SUBFIC: src.push(`s=((~g[${ra}])>>>0)+${d.simm >>> 0}+1;c.setCA(s>0xFFFFFFFF);g[${rd}]=s>>>0;`); break;
      case OP.DIVW: src.push(`g[${rd}]=(g[${rb}]|0)?((((g[${ra}]|0)/(g[${rb}]|0))|0)>>>0):0;` + (d.rc ? cr0(rd) : "")); break;
      case OP.DIVWU: src.push(`g[${rd}]=g[${rb}]?((g[${ra}]/g[${rb}])>>>0):0;` + (d.rc ? cr0(rd) : "")); break;
      case OP.MULHW: src.push(`g[${rd}]=mulhs32(g[${ra}]|0,g[${rb}]|0);` + (d.rc ? cr0(rd) : "")); break;
      case OP.MULHWU: src.push(`g[${rd}]=mulhu32(g[${ra}],g[${rb}]);` + (d.rc ? cr0(rd) : "")); break;
      case OP.ORI: src.push(`g[${ra}]=(g[${rd}]|${d.uimm})>>>0;`); break;
      case OP.ORIS: src.push(`g[${ra}]=(g[${rd}]|${d.uimm << 16})>>>0;`); break;
      case OP.XORI: src.push(`g[${ra}]=(g[${rd}]^${d.uimm})>>>0;`); break;
      case OP.XORIS: src.push(`g[${ra}]=(g[${rd}]^${d.uimm << 16})>>>0;`); break;
      case OP.ANDI: src.push(`g[${ra}]=(g[${rd}]&${d.uimm})>>>0;` + cr0(ra)); break;
      case OP.ANDIS: src.push(`g[${ra}]=(g[${rd}]&${d.uimm << 16})>>>0;` + cr0(ra)); break;
      case OP.OR: src.push(`g[${ra}]=(g[${rd}]|g[${rb}])>>>0;` + (d.rc ? cr0(ra) : "")); break;
      case OP.ORC: src.push(`g[${ra}]=(g[${rd}]|~g[${rb}])>>>0;` + (d.rc ? cr0(ra) : "")); break;
      case OP.XOR: src.push(`g[${ra}]=(g[${rd}]^g[${rb}])>>>0;` + (d.rc ? cr0(ra) : "")); break;
      case OP.AND: src.push(`g[${ra}]=(g[${rd}]&g[${rb}])>>>0;` + (d.rc ? cr0(ra) : "")); break;
      case OP.ANDC: src.push(`g[${ra}]=(g[${rd}]&~g[${rb}])>>>0;` + (d.rc ? cr0(ra) : "")); break;
      case OP.NAND: src.push(`g[${ra}]=(~(g[${rd}]&g[${rb}]))>>>0;` + (d.rc ? cr0(ra) : "")); break;
      case OP.NOR: src.push(`g[${ra}]=(~(g[${rd}]|g[${rb}]))>>>0;` + (d.rc ? cr0(ra) : "")); break;
      case OP.EQV: src.push(`g[${ra}]=(~(g[${rd}]^g[${rb}]))>>>0;` + (d.rc ? cr0(ra) : "")); break;
      case OP.EXTSB: src.push(`g[${ra}]=((g[${rd}]<<24)>>24)>>>0;` + (d.rc ? cr0(ra) : "")); break;
      case OP.EXTSH: src.push(`g[${ra}]=((g[${rd}]<<16)>>16)>>>0;` + (d.rc ? cr0(ra) : "")); break;
      case OP.CNTLZW: src.push(`g[${ra}]=Math.clz32(g[${rd}]);` + (d.rc ? cr0(ra) : "")); break;
      case OP.SLW: src.push(`s=g[${rb}]&0x3F;g[${ra}]=s<32?(g[${rd}]<<s)>>>0:0;` + (d.rc ? cr0(ra) : "")); break;
      case OP.SRW: src.push(`s=g[${rb}]&0x3F;g[${ra}]=s<32?(g[${rd}]>>>s):0;` + (d.rc ? cr0(ra) : "")); break;
      case OP.SRAWI: {
        const sh = rb, m = sh > 0 ? ((1 << sh) - 1) | 0 : 0;
        src.push(`{const sv=g[${rd}]|0;g[${ra}]=(sv>>${sh})>>>0;c.setCA(sv<0&&(sv&${m})!==0);}` + (d.rc ? cr0(ra) : ""));
        break;
      }
      case OP.RLWINM: {
        const sh = rb, rot = sh === 0 ? `g[${rd}]` : `((g[${rd}]<<${sh})|(g[${rd}]>>>${32 - sh}))`;
        src.push(`g[${ra}]=(${rot}&${d.mask | 0})>>>0;` + (d.rc ? cr0(ra) : ""));
        break;
      }
      case OP.RLWIMI: {
        const sh = rb, rot = sh === 0 ? `g[${rd}]` : `((g[${rd}]<<${sh})|(g[${rd}]>>>${32 - sh}))`;
        src.push(`g[${ra}]=((${rot}&${d.mask | 0})|(g[${ra}]&${~d.mask}))>>>0;` + (d.rc ? cr0(ra) : ""));
        break;
      }
      case OP.SRAW:
        src.push(`{const s2=g[${rb}]&0x3F,sv=g[${rd}]|0;const lost=s2>=32?(sv!==0):(s2>0&&(sv&((1<<s2)-1))!==0);` +
          `g[${ra}]=s2<32?(sv>>s2)>>>0:(sv<0?0xFFFFFFFF:0);c.setCA(sv<0&&lost);}` + (d.rc ? cr0(ra) : ""));
        break;
      case OP.CR_OP: {
        const A = `((c.cr>>>${31 - ra})&1)`, B = `((c.cr>>>${31 - rb})&1)`, x = d.xo;
        const e = { 257: `${A}&${B}`, 449: `${A}|${B}`, 193: `${A}^${B}`, 289: `(${A}===${B})?1:0`, 33: `(~(${A}|${B}))&1`,
          225: `(~(${A}&${B}))&1`, 129: `${A}&(~${B}&1)`, 417: `${A}|(~${B}&1)` }[x];
        const bit = (1 << (31 - rd)) >>> 0;
        if (e) src.push(`c.cr=(${e})?((c.cr|${bit})>>>0):((c.cr&${~bit})>>>0);`);
        else src.push(`c.cr=(c.cr&${~bit})>>>0;`);
        break;
      }
      case OP.MCRF: {
        const sh = (7 - (rd >>> 2)) * 4;
        src.push(`c.cr=((c.cr&${~(0xF << sh)})|(((c.cr>>>${(7 - (ra >>> 2)) * 4})&0xF)<<${sh}))>>>0;`);
        break;
      }
      case OP.MFMSR: src.push(`g[${rd}]=c.msr;`); break;
      case OP.LMW: case OP.STMW: {
        const st = d.kind === OP.STMW;
        src.push(`ea=(${base(d)}+${d.simm})>>>0;for(let r=${rd};r<32;r++,ea=(ea+4)>>>0){` + (st ? st32("g[r]") : ld32("g[r]")) + "}");
        break;
      }
      case OP.CMPWI: src.push(cmp(d, `g[${ra}]|0`, `${d.simm}`)); break;
      case OP.CMPW: src.push(cmp(d, `g[${ra}]|0`, `g[${rb}]|0`)); break;
      case OP.CMPLWI: src.push(cmp(d, `g[${ra}]`, `${d.uimm}`)); break;
      case OP.CMPLW: src.push(cmp(d, `g[${ra}]`, `g[${rb}]`)); break;
      case OP.MFCR: src.push(`g[${rd}]=c.cr;`); break;
      case OP.MFSPR: {
        const spr = ra | (rb << 5);
        if (spr === 8) src.push(`g[${rd}]=c.lr;`); else if (spr === 9) src.push(`g[${rd}]=c.ctr;`);
        else if (spr === 1) src.push(`g[${rd}]=c.xer;`);
        else if (spr >= 912 && spr <= 919) src.push(`g[${rd}]=c.gqr[${spr - 912}];`);
        else if (spr >= 272 && spr <= 275) src.push(`g[${rd}]=c.sprg[${spr - 272}];`);
        else if (spr === 26) src.push(`g[${rd}]=c.srr0;`); else if (spr === 27) src.push(`g[${rd}]=c.srr1;`);
        else if (spr === 920) src.push(`g[${rd}]=c.hid2;`);
        else fb(k);
        break;
      }
      case OP.MTSPR: {
        const spr = ra | (rb << 5);
        if (spr === 8) src.push(`c.lr=g[${rd}];`); else if (spr === 9) src.push(`c.ctr=g[${rd}];`);
        else if (spr === 1) src.push(`c.xer=g[${rd}];`);
        else if (spr >= 912 && spr <= 919) src.push(`c.gqr[${spr - 912}]=g[${rd}];`);
        else if (spr >= 272 && spr <= 275) src.push(`c.sprg[${spr - 272}]=g[${rd}];`);
        else if (spr === 26) src.push(`c.srr0=g[${rd}];`); else if (spr === 27) src.push(`c.srr1=g[${rd}];`);
        else fb(k);
        break;
      }

      /* ---- cargas / almacenamientos enteros ---- */
      case OP.LWZ: src.push(`ea=(${base(d)}+${d.simm})>>>0;` + ld32(`g[${rd}]`)); break;
      case OP.LWZX: src.push(`ea=(${base(d)}+g[${rb}])>>>0;` + ld32(`g[${rd}]`)); break;
      case OP.LWZU: src.push(`ea=(g[${ra}]+${d.simm})>>>0;` + ld32(`g[${rd}]`) + `g[${ra}]=ea;`); break;
      case OP.LBZ: case OP.LBZX: case OP.LBZU: {
        const off = d.kind === OP.LBZX ? `g[${rb}]` : `${d.simm}`, bb = d.kind === OP.LBZU ? `g[${ra}]` : base(d);
        src.push(`ea=(${bb}+${off})>>>0;p=(ea-0x80000000)>>>0;g[${rd}]=p<${SZ}?m8[p]:b.read8(ea);` + (d.kind === OP.LBZU ? `g[${ra}]=ea;` : ""));
        break;
      }
      case OP.LHZ: case OP.LHZX: case OP.LHZU: case OP.LHA: case OP.LHAX: case OP.LHAU: {
        const x = d.kind === OP.LHZX || d.kind === OP.LHAX, u = d.kind === OP.LHZU || d.kind === OP.LHAU;
        const sx = d.kind === OP.LHA || d.kind === OP.LHAX || d.kind === OP.LHAU;
        const off = x ? `g[${rb}]` : `${d.simm}`, bb = u ? `g[${ra}]` : base(d);
        src.push(`ea=(${bb}+${off})>>>0;p=(ea-0x80000000)>>>0;v=p<${SZ - 1}?dv.getUint16(p):b.read16(ea);` +
          (sx ? `g[${rd}]=((v<<16)>>16)>>>0;` : `g[${rd}]=v;`) + (u ? `g[${ra}]=ea;` : ""));
        break;
      }
      case OP.STW: src.push(`ea=(${base(d)}+${d.simm})>>>0;` + st32(`g[${rd}]`)); break;
      case OP.STWX: src.push(`ea=(${base(d)}+g[${rb}])>>>0;` + st32(`g[${rd}]`)); break;
      case OP.STWU: src.push(`ea=(g[${ra}]+${d.simm})>>>0;` + st32(`g[${rd}]`) + `g[${ra}]=ea;`); break;
      case OP.STB: case OP.STBX: case OP.STBU: {
        const off = d.kind === OP.STBX ? `g[${rb}]` : `${d.simm}`, bb = d.kind === OP.STBU ? `g[${ra}]` : base(d);
        src.push(`ea=(${bb}+${off})>>>0;p=(ea-0x80000000)>>>0;if(p<${SZ}){m8[p]=g[${rd}]&0xFF;if(cp[p>>>${PS}])b.codeWrite(p);}else b.write8(ea,g[${rd}]);` +
          (d.kind === OP.STBU ? `g[${ra}]=ea;` : ""));
        break;
      }
      case OP.STH: case OP.STHX: case OP.STHU: {
        const off = d.kind === OP.STHX ? `g[${rb}]` : `${d.simm}`, bb = d.kind === OP.STHU ? `g[${ra}]` : base(d);
        src.push(`ea=(${bb}+${off})>>>0;p=(ea-0x80000000)>>>0;if(p<${SZ - 1}){dv.setUint16(p,g[${rd}]);if(cp[p>>>${PS}])b.codeWrite(p);}else b.write16(ea,g[${rd}]);` +
          (d.kind === OP.STHU ? `g[${ra}]=ea;` : ""));
        break;
      }

      /* ---- coma flotante: memoria ---- */
      case OP.LFS: case OP.LFSX: case OP.LFSU: {
        const off = d.kind === OP.LFSX ? `g[${rb}]` : `${d.simm}`, bb = d.kind === OP.LFSU ? `g[${ra}]` : base(d);
        src.push(`ea=(${bb}+${off})>>>0;` + ldF32("x") + `f[${rd}]=q[${rd}]=x;` + (d.kind === OP.LFSU ? `g[${ra}]=ea;` : ""));
        break;
      }
      case OP.LFD: case OP.LFDX: case OP.LFDU: {
        const off = d.kind === OP.LFDX ? `g[${rb}]` : `${d.simm}`, bb = d.kind === OP.LFDU ? `g[${ra}]` : base(d);
        src.push(`ea=(${bb}+${off})>>>0;p=(ea-0x80000000)>>>0;if(p<${SZ - 7}&&(p&3)===0)f[${rd}]=dv.getFloat64(p);else f[${rd}]=c.readF64Mem(ea);` +
          (d.kind === OP.LFDU ? `g[${ra}]=ea;` : ""));
        break;
      }
      case OP.STFS: case OP.STFSX: case OP.STFSU: {
        const off = d.kind === OP.STFSX ? `g[${rb}]` : `${d.simm}`, bb = d.kind === OP.STFSU ? `g[${ra}]` : base(d);
        src.push(`ea=(${bb}+${off})>>>0;p=(ea-0x80000000)>>>0;if(p<${SZ}&&(p&3)===0){dv.setFloat32(p,f[${rd}]);if(p===0x500)b.bootActivity.vectorsSet=true;if(cp[p>>>${PS}])b.codeWrite(p);}` +
          `else{H.f32[0]=f[${rd}];b.write32(ea,H.u32[0]);}` + (d.kind === OP.STFSU ? `g[${ra}]=ea;` : ""));
        break;
      }
      case OP.STFD: case OP.STFDX: case OP.STFDU: {
        const off = d.kind === OP.STFDX ? `g[${rb}]` : `${d.simm}`, bb = d.kind === OP.STFDU ? `g[${ra}]` : base(d);
        src.push(`ea=(${bb}+${off})>>>0;p=(ea-0x80000000)>>>0;if(p<${SZ - 7}&&(p&3)===0){dv.setFloat64(p,f[${rd}]);if(cp[p>>>${PS}])b.codeWrite(p);if(cp[(p+4)>>>${PS}])b.codeWrite(p+4);}else c.writeF64Mem(ea,f[${rd}]);` +
          (d.kind === OP.STFDU ? `g[${ra}]=ea;` : ""));
        break;
      }
      case OP.PSQ_L: case OP.PSQ_LU: {
        const u = d.kind === OP.PSQ_LU, w = (d.raw >>> 15) & 1, i = (d.raw >>> 12) & 7, off = (d.raw << 20) >> 20;
        const bb = (!u && ra === 0) ? "0" : `g[${ra}]`;
        // Caminos rápidos: float alineado en MEM1 (lectura de 32 bits) y, por bytes, el resto de tipos válidos en MEM1
        // o en la caché bloqueada (0xE0000000, la usa RE4 como memoria rápida); lo demás, por psqLoad
        const qv = (k, expr) => `${k}=Math.fround((${expr})*x);`;
        const fb = o => `(M[p+${o}]<<24|M[p+${o + 1}]<<16|M[p+${o + 2}]<<8|M[p+${o + 3}])`;
        src.push(`ea=(${bb}+${off})>>>0;p=(ea-0x80000000)>>>0;t=c.gqr[${i}];s=(t>>>16)&7;if(s===0&&p<${SZ - 7}&&(p&3)===0){f[${rd}]=dv.getFloat32(p);` +
          (w ? `q[${rd}]=1;` : `q[${rd}]=dv.getFloat32(p+4);`) +
          `}else{if(p<${SZ - 7})M=m8;else if(((ea&0xFFFFC000)>>>0)===0xE0000000&&(ea&0x3FFF)<=0x3FF8){M=L8;p=ea&0x3FFF;}else M=null;` +
          `if(M!==null&&s===0){H.u32[0]=${fb(0)};f[${rd}]=H.f32[0];` + (w ? `q[${rd}]=1;` : `H.u32[0]=${fb(4)};q[${rd}]=H.f32[0];`) + `}` +
          `else if(M!==null&&s>=4){x=H.dq[(t>>>24)&0x3F];` +
          `if(s===7){${qv(`f[${rd}]`, "((M[p]<<8|M[p+1])<<16)>>16")}` + (w ? `q[${rd}]=1;` : qv(`q[${rd}]`, "((M[p+2]<<8|M[p+3])<<16)>>16")) + `}` +
          `else if(s===5){${qv(`f[${rd}]`, "M[p]<<8|M[p+1]")}` + (w ? `q[${rd}]=1;` : qv(`q[${rd}]`, "M[p+2]<<8|M[p+3]")) + `}` +
          `else if(s===4){${qv(`f[${rd}]`, "M[p]")}` + (w ? `q[${rd}]=1;` : qv(`q[${rd}]`, "M[p+1]")) + `}` +
          `else{${qv(`f[${rd}]`, "(M[p]<<24)>>24")}` + (w ? `q[${rd}]=1;` : qv(`q[${rd}]`, "(M[p+1]<<24)>>24")) + `}` +
          `}else c.psqLoad(${rd},ea,${w},${i});}` + (u ? `g[${ra}]=ea;` : ""));
        break;
      }
      case OP.PSQ_ST: case OP.PSQ_STU: {
        const u = d.kind === OP.PSQ_STU, w = (d.raw >>> 15) & 1, i = (d.raw >>> 12) & 7, off = (d.raw << 20) >> 20;
        const bb = (!u && ra === 0) ? "0" : `g[${ra}]`;
        // Cuantizados (u8/u16/s8/s16) en MEM1 o en la caché bloqueada, en línea: los bucles de vértices de RE4
        // guardan normales en s8 y cada store eran 3-5 llamadas (psqStore → psqWrite → bus.write8/16).
        // Mismo resultado que psqWrite: truncar, saturar y escribir en big-endian; en la caché bloqueada los de 16 bits
        // sin alinear, como la memoria (igual que bus.write16).
        const qs = (X, o) => `v=Math.trunc(${X}*x);if(v!==v)v=0;` +
          `if(s===4){v=v<0?0:v>255?255:v;if(M===m8){m8[p+${o}]=v;if(cp[(p+${o})>>>${PS}])b.codeWrite(p+${o});}else L8[(ea+${o})&0x3FFF]=v;}` +
          `else if(s===6){v=(v<-128?-128:v>127?127:v)&255;if(M===m8){m8[p+${o}]=v;if(cp[(p+${o})>>>${PS}])b.codeWrite(p+${o});}else L8[(ea+${o})&0x3FFF]=v;}` +
          `else{v=s===5?(v<0?0:v>65535?65535:v):((v<-32768?-32768:v>32767?32767:v)&65535);` +
          `if(M===m8){m8[p+${2 * o}]=v>>>8;m8[p+${2 * o + 1}]=v&255;if(cp[(p+${2 * o})>>>${PS}])b.codeWrite(p+${2 * o});}` +
          `else{const l=(ea+${2 * o})&0x3FFF;L8[l]=v>>>8;L8[(l+1)&0x3FFF]=v&255;}}`;
        // (o = 1 es el segundo elemento: un byte más allá en u8/s8 y dos en u16/s16)
        const qsBoth = (r, w1) => qs(`f[${r}]`, 0) + (w1 ? "" : qs(`q[${r}]`, 1));
        src.push(`ea=(${bb}+${off})>>>0;p=(ea-0x80000000)>>>0;t=c.gqr[${i}];s=t&7;if(s<4&&p<${SZ - 7}&&(p&3)===0){dv.setFloat32(p,f[${rd}]);` +
          (w ? "" : `dv.setFloat32(p+4,q[${rd}]);`) +
          `if(cp[p>>>${PS}])b.codeWrite(p);if(cp[(p+4)>>>${PS}])b.codeWrite(p+4);}` +
          `else if(s>=4&&(p<${SZ - 7}||(((ea&0xFFFFC000)>>>0)===0xE0000000&&(ea&0x3FFF)<=0x3FFC))){M=p<${SZ - 7}?m8:L8;x=H.qn[(t>>>8)&0x3F];` +
          qsBoth(rd, w) + `}else c.psqStore(${rd},ea,${w},${i});` + (u ? `g[${ra}]=ea;` : ""));
        break;
      }

      /* ---- coma flotante: aritmética ---- */
      case OP.FPU_S: {
        const x5 = d.xo & 0x1F, A = `f[${ra}]`, B = `f[${rb}]`, C = `f[${d.mb}]`;
        const e = { 21: `${A}+${B}`, 20: `${A}-${B}`, 25: `${A}*${C}`, 18: `${A}/${B}`, 24: `1/${B}`, 22: `Math.sqrt(${B})`,
          29: `${A}*${C}+${B}`, 28: `${A}*${C}-${B}`, 31: `-(${A}*${C}+${B})`, 30: `-(${A}*${C}-${B})` }[x5];
        if (e) src.push(`f[${rd}]=q[${rd}]=Math.fround(${e});`);
        break;   // otros xo: el intérprete tampoco hace nada
      }
      case OP.FPU_D: {
        const xo = d.xo, x5 = xo & 0x1F, A = `f[${ra}]`, B = `f[${rb}]`, C = `f[${d.mb}]`;
        if (xo === 72) src.push(`f[${rd}]=${B};`);
        else if (xo === 40) src.push(`f[${rd}]=-${B};`);
        else if (xo === 264) src.push(`f[${rd}]=Math.abs(${B});`);
        else if (xo === 136) src.push(`f[${rd}]=-Math.abs(${B});`);
        else if (xo === 12) src.push(`f[${rd}]=q[${rd}]=Math.fround(${B});`);
        else if (xo === 0 || xo === 32) src.push(fcmp(d.rd, A, B));
        else if (xo === 15) src.push(`x=${B};x=Math.trunc(x);` + fcti(rd));
        else if (xo === 14) src.push(`t=${B};x=Math.round(t);if(Math.abs(t%1)===0.5&&(x%2)!==0)x-=1;` + fcti(rd));
        else if (xo === 583 || xo === 711) fb(k);
        else {
          const e = { 21: `${A}+${B}`, 20: `${A}-${B}`, 25: `${A}*${C}`, 18: `${A}/${B}`, 22: `Math.sqrt(${B})`, 26: `1/Math.sqrt(${B})`,
            29: `${A}*${C}+${B}`, 28: `${A}*${C}-${B}`, 31: `-(${A}*${C}+${B})`, 30: `-(${A}*${C}-${B})`, 23: `(${A}>=0)?${C}:${B}` }[x5];
          if (e) src.push(`f[${rd}]=${e};`);
        }
        break;
      }
      case OP.PS: {
        const r = d.raw, x6 = (r >>> 1) & 0x3F, x5 = (r >>> 1) & 0x1F, x10 = d.xo, C = d.mb;
        if (x6 === 6 || x6 === 7 || x6 === 38 || x6 === 39) { fb(k); break; }
        const a0 = `f[${ra}]`, a1 = `q[${ra}]`, b0 = `f[${rb}]`, b1 = `q[${rb}]`, c0 = `f[${C}]`, c1 = `q[${C}]`;
        const two = {
          18: [`${a0}/${b0}`, `${a1}/${b1}`], 20: [`${a0}-${b0}`, `${a1}-${b1}`], 21: [`${a0}+${b0}`, `${a1}+${b1}`],
          23: [`${a0}>=0?${c0}:${b0}`, `${a1}>=0?${c1}:${b1}`], 24: [`1/${b0}`, `1/${b1}`], 25: [`${a0}*${c0}`, `${a1}*${c1}`],
          26: [`1/Math.sqrt(${b0})`, `1/Math.sqrt(${b1})`], 28: [`${a0}*${c0}-${b0}`, `${a1}*${c1}-${b1}`],
          29: [`${a0}*${c0}+${b0}`, `${a1}*${c1}+${b1}`], 30: [`-(${a0}*${c0}-${b0})`, `-(${a1}*${c1}-${b1})`],
          31: [`-(${a0}*${c0}+${b0})`, `-(${a1}*${c1}+${b1})`], 10: [`${a0}+${b1}`, `${c1}`], 11: [`${c0}`, `${a0}+${b1}`],
          12: [`${a0}*${c0}`, `${a1}*${c0}`], 13: [`${a0}*${c1}`, `${a1}*${c1}`], 14: [`${a0}*${c0}+${b0}`, `${a1}*${c0}+${b1}`],
          15: [`${a0}*${c1}+${b0}`, `${a1}*${c1}+${b1}`]
        }[x5];
        // Todas las entradas se leen antes de escribir (rd puede coincidir con un operando)
        if (two) { src.push(`{const r0=${two[0]},r1=${two[1]};f[${rd}]=Math.fround(r0);q[${rd}]=Math.fround(r1);}`); break; }
        const mv = { 40: [`-${b0}`, `-${b1}`], 72: [b0, b1], 136: [`-Math.abs(${b0})`, `-Math.abs(${b1})`], 264: [`Math.abs(${b0})`, `Math.abs(${b1})`],
          528: [a0, b0], 560: [a0, b1], 592: [a1, b0], 624: [a1, b1] }[x10];
        if (mv) { src.push(`{const r0=${mv[0]},r1=${mv[1]};f[${rd}]=r0;q[${rd}]=r1;}`); break; }
        if (x10 === 0 || x10 === 32) { src.push(fcmp(rd, a0, b0)); break; }
        if (x10 === 64 || x10 === 96) { src.push(fcmp(rd, a1, b1)); break; }
        fb(k);
        break;
      }

      /* ---- saltos (siempre al final del bloque) ---- */
      case OP.B: {
        const t = d.aa ? (d.branchImm >>> 0) : ((d.pc + d.branchImm) >>> 0);
        if (!cpu.isCodeAddr(t)) { fb(k); break; }
        const j = idxOf.get(t);
        if (!d.lk && j !== undefined && (j === 0 || useSwitch)) { d._jin = true; src.push(jumpTo(k, j, t)); break; }
        src.push((d.lk ? `c.lr=${(d.pc + 4) >>> 0};` : "") + `c.pc=${t};return ${k + 1};`);
        break;
      }
      case OP.BC: {
        const bo = rd, bi = ra, t = d.aa ? (d.branchImm >>> 0) : ((d.pc + d.branchImm) >>> 0), fall = (d.pc + 4) >>> 0;
        if (!cpu.isCodeAddr(t)) { fb(k); break; }
        const shortBack = !d.aa && d.branchImm < 0 && d.branchImm >= -64;
        let s = "";
        // bdnz corto con muchas vueltas: el intérprete puede saltarse bucles de caché enteros
        if (cacheLoop[k]) s += `if(c.ctr>64){c.execDecoded(D[${k}]);return ${k + 1};}`;
        if (d.lk) s += `c.lr=${fall};`;
        const conds = [];
        if ((bo & 4) === 0) { s += `c.ctr=(c.ctr-1)>>>0;`; conds.push((bo & 2) ? `c.ctr===0` : `c.ctr!==0`); }
        if ((bo & 16) === 0) conds.push(`((c.cr>>>${31 - bi})&1)===${(bo >>> 3) & 1}`);
        const cond = conds.length ? conds.join("&&") : "true";
        const idle = (shortBack && t < d.pc) ? `c.analyzeIdleLoop(D[${k}],${t})` : "";
        const j = idxOf.get(t);
        if (!d.lk && j !== undefined && !cacheLoop[k] && (j === 0 || useSwitch)) {
          // Salto dentro del bloque (bucle o atajo hacia delante): sin volver al despachador
          d._jin = true;
          s += `if(${cond}){` + (idle && j <= k ? `if(${idle}){c.idleHit=true;c.pc=${t};return ${k + 1};}` : "") + jumpTo(k, j, t) + "}";
          if (k === n - 1) s += `c.pc=${fall};return ${n};`;
        } else if (k < n - 1) {
          // Salida intermedia de un superbloque: si se toma, sale; si no, sigue de largo
          s += `if(${cond}){c.pc=${t};` + (idle ? `if(${idle})c.idleHit=true;` : "") + `return ${k + 1};}`;
        } else {
          const taken = `c.pc=${t};` + (idle ? `if(${idle})c.idleHit=true;` : "");
          s += `if(${cond}){${taken}}else c.pc=${fall};return ${k + 1};`;
        }
        src.push(s);
        break;
      }
      case OP.BCLR: case OP.BCCTR: {
        const bo = rd, bi = ra, fall = (d.pc + 4) >>> 0, reg = d.kind === OP.BCLR ? "c.lr" : "c.ctr";
        // Destino inválido: que lo resuelva el intérprete (recuperación de saltos basura)
        let s = `t=(${reg}&~3)>>>0;if(!c.isCodeAddr(t)){c.execDecoded(D[${k}]);return ${k + 1};}`;
        if (d.lk) s += `c.lr=${fall};`;
        const conds = [];
        if ((bo & 4) === 0) { s += `c.ctr=(c.ctr-1)>>>0;`; conds.push((bo & 2) ? `c.ctr===0` : `c.ctr!==0`); }
        if ((bo & 16) === 0) conds.push(`((c.cr>>>${31 - bi})&1)===${(bo >>> 3) & 1}`);
        const cond = conds.length ? conds.join("&&") : "true";
        if (k < n - 1) s += `if(${cond}){c.pc=t;return ${k + 1};}`;       // salida intermedia del superbloque
        else s += `c.pc=(${cond})?t:${fall};return ${k + 1};`;
        src.push(s);
        break;
      }
      default:
        fb(k);
    }
  }
  const last = insns[n - 1];
  src.push(`c.pc=${(last.pc + 4) >>> 0};return ${n};`);
  const body =
    // Entre paréntesis: V8 compila la función de una vez en vez de pre-analizarla y volver a analizarla en la primera llamada
    // Los registros y las vistas de memoria se capturan una vez, al compilar: nunca se sustituyen (la CPU y el bus
    // los crean al construirse y los estados guardados los rellenan en su sitio). Así cada llamada se ahorra ocho
    // lecturas de propiedades y V8 puede tratarlos como constantes del bloque.
    `return (function blk_${insns[0].pc.toString(16)}(c){` +
    `let v=0,ea=0,p=0,s=0,t=0,x=0,M=null;` +
    (jumps || useSwitch ? "let cnt=0,ip=0,e0=0;for(;;){" + (useSwitch ? "switch(ip){" : "") +
      src.join("\n").replace(/return /g, "return cnt-e0+") + (useSwitch ? "}" : "") + "}" : src.join("\n")) + "});";
  try {
    return new Function("D", "H", "mulhs32", "mulhu32", "g", "f", "q", "b", "m8", "L8", "cp", "dv", body + "\n//# sourceURL=jit-blocks.js")(
      insns, JIT_H, mulhs32, mulhu32, cpu.gpr, cpu.fpr, cpu.ps1, bus, bus.mem8, bus.lc8, bus.codePage, bus.dv);
  } catch (e) {
    cpu.jitErrors = (cpu.jitErrors || 0) + 1;
    return null;
  }
}

// Memory Card: formato y flash ID de la SRAM contra el algoritmo del SDK (VerifyID + sumas).  node tests/memcard.test.js
const fs=require("fs"),path=require("path"),vm=require("vm");
const root=path.join(__dirname,"..");const ctx=vm.createContext({console,TextDecoder,TextEncoder,WebAssembly,Math,BigInt,Date,performance,setTimeout});
for (const f of ["constants.js","exi.js"]) vm.runInContext(fs.readFileSync(path.join(root,"js/core",f),"utf8"),ctx);
const r=c=>vm.runInContext(c,ctx);
r(`globalThis.d=new Uint8Array(MC_SIZE).fill(0xFF); mcFormat(d,0); globalThis.ipl=new ExiIpl(0); ipl.setCardFlashId(0, mcFlashIdFor(d));`);
const d=r("d"), sram=r("ipl.sram");
const g16=o=>(d[o]<<8)|d[o+1];
function ck(off,len){let s=0,i=0;for(let k=off;k<off+len;k+=2){const w=(d[k]<<8)|d[k+1];s=(s+w)&0xFFFF;i=(i+(~w&0xFFFF))&0xFFFF;}if(s==0xFFFF)s=0;if(i==0xFFFF)i=0;return[s,i];}
let ok=true;const t=(n,c)=>{if(!c){ok=false;console.log("FALLO",n);}};
let [s,i]=ck(0,0x1FC);t("hdr",g16(0x1FC)==s&&g16(0x1FE)==i);
for(const b of[1,2]){[s,i]=ck(b*0x2000,0x1FFC);t("dir"+b,g16(b*0x2000+0x1FFC)==s&&g16(b*0x2000+0x1FFE)==i);t("dircode",g16(b*0x2000+0x1FFA)==b-1);}
for(const b of[3,4]){const o=b*0x2000;[s,i]=ck(o+4,0x1FFC);t("fat"+b,g16(o)==s&&g16(o+2)==i);t("free",g16(o+6)==251);t("last",g16(o+8)==4);}
t("size",g16(0x22)==16);t("enc",g16(0x24)==0);
// VerifyID del SDK con la SRAM resultante
let rand=0n;for(let k=0;k<8;k++)rand=(rand<<8n)|BigInt(d[12+k]);const M=(1n<<64n)-1n;
for(let k=0;k<12;k++){rand=((rand*1103515245n+12345n)&M)>>16n;t("serial"+k,d[k]==((sram[0x14+k]+Number(rand&0xFFn))&0xFF));rand=(((rand*1103515245n+12345n)&M)>>16n)&0x7FFFn;}
// tarjeta "de otra consola": flash ID distinto → la SRAM se ajusta
r(`for(let k=0;k<12;k++) d[k]=(d[k]+k*7+3)&255; ipl.setCardFlashId(0, mcFlashIdFor(d));`);
rand=0n;for(let k=0;k<8;k++)rand=(rand<<8n)|BigInt(d[12+k]);
for(let k=0;k<12;k++){rand=((rand*1103515245n+12345n)&M)>>16n;t("otra"+k,d[k]==((sram[0x14+k]+Number(rand&0xFFn))&0xFF));rand=(((rand*1103515245n+12345n)&M)>>16n)&0x7FFFn;}
// sumas de la SRAM
let cs=0;for(let k=0;k<12;k++)cs=(cs+sram[0x14+k])&255;t("sramck",sram[0x3A]==(cs^0xFF));
console.log(ok?"Memory Card OK":"Memory Card con fallos"); if(!ok) process.exit(1);

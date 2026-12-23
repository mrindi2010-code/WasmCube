// ISO mínima inventada (sin código de ningún juego) para probar la carga de principio a fin: cabecera, un DOL con un bucle
// infinito que cuenta en r3 y una lista de archivos vacía. La usan stability.test.js y las comprobaciones en el navegador.
"use strict";
function miniIso(gameId = "GTSE", size = 0x10000) {
  const b = new Uint8Array(size), dv = new DataView(b.buffer);
  for (let i = 0; i < 4; i++) b[i] = gameId.charCodeAt(i);
  b[4] = 0x30; b[5] = 0x31;
  dv.setUint32(0x1C, 0xC2339F3D);
  for (let i = 0; i < 4; i++) b[0x20 + i] = "MINI".charCodeAt(i);
  dv.setUint32(0x420, 0x3000); dv.setUint32(0x424, 0x4000); dv.setUint32(0x428, 0x20); dv.setUint32(0x42C, 0x20);
  // DOL: una sección de código en 0x80003100
  dv.setUint32(0x3000, 0x100); dv.setUint32(0x3048, 0x80003100); dv.setUint32(0x3090, 0x20); dv.setUint32(0x30E0, 0x80003100);
  dv.setUint32(0x3100, 0x38630001);           // addi r3, r3, 1
  dv.setUint32(0x3104, 0x4BFFFFFC);           // b -4
  b[0x4000] = 1; dv.setUint32(0x4008, 1);     // FST: solo la raíz
  return b;
}
if (typeof module !== "undefined") module.exports = { miniIso };

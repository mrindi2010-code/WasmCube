/* WasmCube — constantes de hardware GameCube y utilidades compartidas.
 * Scripts clásicos (no ES modules) a propósito: Chrome/Brave bloquean
 * `type="module"` cuando la página se abre con file://, y el launcher
 * tiene que funcionar con doble clic sin servidor. */
"use strict";

const WASMCUBE_VERSION = "1.3.0";
const GC_MAGIC_WORD = 0xC2339F3D, WII_MAGIC_WORD = 0x5D1C9EA3;
const BOOT_HEADER_SIZE = 0x0440, BI2_OFFSET = 0x0440, BI2_FULL_SIZE = 0x2000;
const APPLOADER_OFFSET = 0x2440, DOL_HEADER_SIZE = 0x0100;
const MEM1_BASE = 0x80000000, MEM1_SIZE = 24 * 1024 * 1024, ARAM_SIZE = 16 * 1024 * 1024;
const MEM1_END = MEM1_BASE + MEM1_SIZE, STREAM_CHUNK_SIZE = 64 * 1024, MC_SIZE = 2 * 1024 * 1024;
const PAGE_SHIFT = 12, PAGE_COUNT = MEM1_SIZE >>> PAGE_SHIFT;

/* Zona de estado compartida con el JIT a WebAssembly (js/core/wasmjit.js), en la misma WebAssembly.Memory que MEM1,
 * ARAM y la caché bloqueada. El código Wasm no puede leer arrays de JS: los registros de la CPU, las páginas con código,
 * sus generaciones y la tabla de bloques enlazables viven aquí, y la CPU y el bus usan vistas de estos bytes. */
const WJ_STATE = MEM1_SIZE + ARAM_SIZE + 0x4000;           // justo después de la caché bloqueada (16 KB)
const WJ_GPR = WJ_STATE, WJ_FPR = WJ_STATE + 0x100, WJ_PS1 = WJ_STATE + 0x200, WJ_GQR = WJ_STATE + 0x300;
const WJ_WORDS = WJ_STATE + 0x340;                          // cr, xer, lr, ctr, pc, msr (u32)
const WJ_DEQ = WJ_STATE + 0x400, WJ_QNT = WJ_STATE + 0x600; // escalas de los GQR (f64 × 64)
const WJ_CODEPAGE = WJ_STATE + 0x1000, WJ_PAGEGEN = WJ_STATE + 0x3000;
const WJ_SLOTS = 0x10000, WJ_TAGS = WJ_STATE + 0xA000;      // PC del bloque Wasm de cada ranura (0 = vacía)
const WJ_MEM_PAGES = 656, WJ_MEM_MAX = 800;                 // páginas de 64 KB de la memoria (fija: nunca crece)

/* Gekko: 486 MHz; el time base avanza a bus/4 = 40.5 MHz → 1 tick cada 12 ciclos.
 * Asumimos ~1 instrucción por ciclo. */
const CPU_CLOCK_HZ = 486000000, TB_DIVIDER = 12;
const AI_DMA_IDLE = Number.MAX_SAFE_INTEGER;   // bus.aiDmaAt cuando el DMA de audio está parado
const ARAM_DMA_CYCLES_PER_BYTE = 6;              // DMA de ARAM: ~81 MB/s frente a la CPU a 486 MHz
// DMA de DVD con los datos ya leídos del archivo: ~48 MB/s (la unidad real va a 2-3 MB/s, pero aquí solo importa
// que el fin llegue un poco después de pedirla, como en el hardware) y nunca antes de ~100 µs
const DI_DMA_CYCLES_PER_BYTE = 10;
const DI_DMA_MIN_CYCLES = 48600;

const HOST_RAM_GB = (typeof navigator !== "undefined" && navigator.deviceMemory) || 4;
const HOST_CORES = (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 2;
const HOST_DISCRETE_GPU = (() => {
  try {
    const gl = document.createElement("canvas").getContext("webgl2"), ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
    const r = gl ? String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : "";
    if (gl) { const lose = gl.getExtension("WEBGL_lose_context"); if (lose) lose.loseContext(); }
    return /nvidia|geforce|rtx|gtx|radeon rx|radeon pro|arc a\d/i.test(r);
  } catch { return false; }
})();
/* Brave (y otros navegadores con anti-huellas) cambian al azar núcleos, RAM y a veces el nombre de la GPU en cada
 * carga: si se usaran para elegir el perfil, el rendimiento cambiaría de una sesión a otra sin motivo. */
const HOST_FARBLED = typeof navigator !== "undefined" && !!navigator.brave;
const HOST_MOBILE = typeof navigator !== "undefined" && /CrOS|Android|iPhone|iPad|Mobile/i.test(navigator.userAgent || "");
const BLOCK_CACHE_MASK = (HOST_MOBILE || (!HOST_FARBLED && HOST_RAM_GB < 8)) ? 0x3FFFF : 0xFFFFF;

const REGION_CODES = {
  "E": { name: "NTSC-U (EE.UU.)", encoding: "windows-1252", tvMode: 0 },
  "J": { name: "NTSC-J (Japón)", encoding: "shift-jis", tvMode: 0 },
  "P": { name: "PAL (Europa)", encoding: "windows-1252", tvMode: 1 },
  "D": { name: "PAL (Alemania)", encoding: "windows-1252", tvMode: 1 },
  "F": { name: "PAL (Francia)", encoding: "windows-1252", tvMode: 1 },
  "S": { name: "PAL (España)", encoding: "windows-1252", tvMode: 1 },
  "I": { name: "PAL (Italia)", encoding: "windows-1252", tvMode: 1 },
  "K": { name: "NTSC-K (Corea)", encoding: "shift-jis", tvMode: 0 }
};
const MAKER_CODES = { "01": "Nintendo", "08": "Capcom", "41": "Ubisoft", "52": "Activision", "69": "Electronic Arts", "8P": "Sega", "A4": "Konami", "AF": "Namco" };

/* Bits de PI_INTSR (0x0C003000) */
const PI_INT = { DI: 1 << 2, SI: 1 << 3, EXI: 1 << 4, AI: 1 << 5, DSP: 1 << 6, VI: 1 << 8, PE_TOKEN: 1 << 9, PE_FINISH: 1 << 10, RSWST: 1 << 16 };

/* DSP_CSR (0x0C00500A, índice 5 en regs.dsp) */
const DSP_CSR = 0x0A >> 1;
const DSPCSR = { RES: 0x0001, PIINT: 0x0002, HALT: 0x0004, AIDINT: 0x0008, AIDINTMSK: 0x0010, ARINT: 0x0020, ARINTMSK: 0x0040,
                 DSPINT: 0x0080, DSPINTMSK: 0x0100, DMABUSY: 0x0200 };
/* Mails del DSP → CPU y CPU → DSP (protocolo de tareas del SDK) */
const DSP_MAIL = { INIT: 0xDCD10000, RESUME: 0xDCD10001, YIELD: 0xDCD10002, DONE: 0xDCD10003, SYNC: 0xDCD10004, FRAME_END: 0xDCD10005 };

/* Bits de DI_SR (0x0C006000), orden LSB→MSB: BRK, DEINTMASK, DEINT, TCINTMASK, TCINT, BRKINTMASK, BRKINT */
const DISR = { BRK: 0x01, DEINTMASK: 0x02, DEINT: 0x04, TCINTMASK: 0x08, TCINT: 0x10, BRKINTMASK: 0x20, BRKINT: 0x40 };

function hex32(val) { return "0x" + (val >>> 0).toString(16).toUpperCase().padStart(8, "0"); }
function formatBytes(b) {
  if (!b) return "0 B";
  const u = ["B", "KB", "MB", "GB"], i = Math.min(3, Math.floor(Math.log(b) / Math.log(1024)));
  return (b / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 2) + " " + u[i];
}
function decodeCString(u8, off, maxLen, enc = "windows-1252") {
  let end = off; const lim = Math.min(u8.length, off + maxLen);
  while (end < lim && u8[end] !== 0) end++;
  try { return new TextDecoder(enc, { fatal: false }).decode(u8.subarray(off, end)).trim(); }
  catch { return new TextDecoder("utf-8", { fatal: false }).decode(u8.subarray(off, end)).trim(); }
}
function escapeHtml(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function bswap32(v) { return (((v & 0xFF) << 24) | ((v & 0xFF00) << 8) | ((v >>> 8) & 0xFF00) | (v >>> 24)) >>> 0; }

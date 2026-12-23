/* WasmCube — persistencia: Memory Card (IndexedDB), ajustes (localStorage)
 * y carpeta de guardado opcional (File System Access API). */
"use strict";

const IDB_NAME = "CubeWasmSaves", IDB_VERSION = 3;

/* Una sola conexión para toda la sesión. Antes cada lectura o escritura abría otra y ninguna se cerraba: se acumulaban
 * y podían bloquear la actualización de la base en otra pestaña. Si el navegador la cierra, la siguiente llamada la reabre. */
let cubeDb = null;
function openCubeDb() {
  if (cubeDb) return cubeDb;
  const p = new Promise(res => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("cards")) db.createObjectStore("cards");
        if (!db.objectStoreNames.contains("handles")) db.createObjectStore("handles");
        if (!db.objectStoreNames.contains("states")) db.createObjectStore("states");
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); if (cubeDb === p) cubeDb = null; };
        db.onclose = () => { if (cubeDb === p) cubeDb = null; };
        res(db);
      };
      req.onerror = () => res(null);
      req.onblocked = () => res(null);
    } catch { res(null); }
  });
  cubeDb = p;
  p.then(db => { if (!db && cubeDb === p) cubeDb = null; });      // no se pudo abrir: se reintenta la próxima vez
  return p;
}

function idbGet(store, key) {
  return openCubeDb().then(db => new Promise(res => {
    if (!db) return res(undefined);
    try {
      const req = db.transaction(store, "readonly").objectStore(store).get(key);
      req.onsuccess = () => res(req.result); req.onerror = () => res(undefined);
    } catch { res(undefined); }
  }));
}

function idbPut(store, key, value) { return idbPutAll(store, [[key, value]]); }

/* Escribe varias claves en una sola transacción (o todas o ninguna) → true si quedaron guardadas. Con el disco lleno
 * el navegador solo avisa con "abort": sin atenderlo, la promesa no terminaba nunca. */
function idbPutAll(store, pairs) {
  return openCubeDb().then(db => new Promise(res => {
    if (!db) return res(false);
    try {
      const tx = db.transaction(store, "readwrite"), os = tx.objectStore(store);
      tx.oncomplete = () => res(true); tx.onerror = tx.onabort = () => res(false);
      for (const [k, v] of pairs) os.put(v, k);
    } catch { cubeDb = null; res(false); }
  }));
}

/* Una Memory Card por juego (clave "MC_A_<ID de juego>"). Junto a los bytes se guarda la hora de la última
 * escritura para saber, al arrancar, si la copia del navegador o la de la carpeta es la más reciente. */
function mcNormalize(buf) {
  if (MC_VALID_SIZES.includes(buf.length)) return buf.slice();
  const d = new Uint8Array(MC_SIZE).fill(0xFF);                  // tamaño raro (p. ej. .gci o recorte): se rellena a 2 MB
  d.set(buf.subarray(0, Math.min(buf.length, MC_SIZE)));
  return d;
}

class MemoryCardStore {
  constructor() { this.data = new Uint8Array(MC_SIZE).fill(0xFF); this.gameKey = "MC_A_DEFAULT"; this.time = 0; this.formatted = false; }
  async loadForGame(gameId) {
    // La clave cambia a la vez que los datos, después de leer: si no, un guardado que cayera en medio escribiría la
    // tarjeta del juego anterior con la clave del nuevo.
    const key = "MC_A_" + gameId;
    const saved = await idbGet("cards", key), time = (await idbGet("cards", key + ":time")) || 0;
    this.gameKey = key; this.time = time;
    this.data = saved instanceof Uint8Array && saved.length >= 5 * MC_BLOCK ? mcNormalize(saved) : new Uint8Array(MC_SIZE).fill(0xFF);
    if (!(saved instanceof Uint8Array)) this.time = 0;
  }
  /* Una tarjeta en blanco se formatea antes de que el juego la vea (como Dolphin), para que no pida formatear. */
  ensureFormatted(encode = 0) {
    this.formatted = false;
    if (mcIsBlank(this.data)) { mcFormat(this.data, encode); this.formatted = true; }
    return this.formatted;
  }
  touch() { this.time = Date.now(); }
  save() { return idbPutAll("cards", [[this.gameKey, this.data], [this.gameKey + ":time", this.time]]); }
  /* Reemplaza la tarjeta. Devuelve los bytes nuevos: si cambia el tamaño, el bus tiene que volver a conectarla. */
  importBytes(buf, time) {
    this.data = mcNormalize(buf);
    this.time = time || Date.now();
    return this.save();
  }
}

const SETTINGS_KEY = "CubeWasmSettings_v2";
const DEFAULT_SETTINGS = { perfPreset: "auto", frameSkip: "auto", scale: "fit", renderer: "gpu", viIrq: true, showHud: true, triCap: 0,
  sound: true, volume: 80, muted: false, audioLatency: "normal", controls: null, resScale: "auto", pal60: true,
  theme: "indigo", crt: "off" };

function loadSettings() {
  try { return Object.assign({}, DEFAULT_SETTINGS, JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}")); }
  catch { return Object.assign({}, DEFAULT_SETTINGS); }
}
function saveSettings(patch) {
  const s = Object.assign(loadSettings(), patch || {});
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch { /* modo privado */ }
  return s;
}

/* Carpeta de saves elegida por el usuario. El handle se guarda en IndexedDB
 * para no tener que elegirla de nuevo; el permiso se vuelve a pedir con un clic. */
const SaveFolder = {
  handle: null,
  supported() { return typeof window !== "undefined" && typeof window.showDirectoryPicker === "function"; },
  async restore() {
    const h = await idbGet("handles", "saveDir");
    if (h && typeof h.queryPermission === "function") this.handle = h;
    return this.handle;
  },
  async pick() {
    this.handle = await window.showDirectoryPicker({ id: "cubewasm-saves", mode: "readwrite" });
    await idbPut("handles", "saveDir", this.handle);
    return this.handle;
  },
  /* interactive=false: solo consulta el permiso (los temporizadores no pueden mostrar el aviso del navegador). */
  async ensurePermission(interactive = true) {
    if (!this.handle) return false;
    try {
      if (await this.handle.queryPermission({ mode: "readwrite" }) === "granted") return true;
      return interactive && await this.handle.requestPermission({ mode: "readwrite" }) === "granted";
    } catch { return false; }
  },
  async gameDir(gameId, interactive) {
    if (!gameId || !(await this.ensurePermission(interactive))) return null;
    try { return await this.handle.getDirectoryHandle(gameId, { create: true }); } catch { return null; }
  },
  /* Estructura: <carpeta elegida>/<ID de juego>/card_A.raw (una subcarpeta por juego). */
  async writeCard(gameId, data, interactive = false) {
    const dir = await this.gameDir(gameId, interactive); if (!dir) return false;
    try {
      const w = await (await dir.getFileHandle("card_A.raw", { create: true })).createWritable();
      await w.write(data); await w.close(); return true;
    } catch { return false; }
  },
  /** → { data, time }, { denied: true } si no hay permiso, o null si la carpeta no tiene tarjeta de este juego */
  async readCard(gameId, interactive = true) {
    const dir = await this.gameDir(gameId, interactive); if (!dir) return { denied: true };
    try {
      const f = await (await dir.getFileHandle("card_A.raw")).getFile();
      return { data: new Uint8Array(await f.arrayBuffer()), time: f.lastModified || 0 };
    } catch { return null; }
  }
};

/* Juegos recientes (lista en IndexedDB, almacén "handles"). Si el navegador da un FileSystemFileHandle (al abrir con
 * el selector moderno o al soltar el archivo) se guarda con la entrada y el juego se vuelve a abrir con un clic; si
 * no (Brave sin la API, por ejemplo), la entrada sirve de recordatorio y abre el selector de archivos. */
const RecentGames = {
  MAX: 8,
  async list() { const l = await idbGet("handles", "recentGames"); return Array.isArray(l) ? l : []; },
  async add(entry) {
    const l = await this.list(), old = l.find(e => e.id === entry.id);
    if (old && !entry.handle && old.handle) entry.handle = old.handle;     // no perder el handle de una apertura anterior
    const out = [entry].concat(l.filter(e => e.id !== entry.id)).slice(0, this.MAX);
    await idbPut("handles", "recentGames", out);
    return out;
  },
  async remove(id) { const out = (await this.list()).filter(e => e.id !== id); await idbPut("handles", "recentGames", out); return out; },
  async clear() { await idbPut("handles", "recentGames", []); return []; }
};

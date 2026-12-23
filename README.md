# WasmCube — Emulador de GameCube en el navegador

**Versión 1.3.0.** WasmCube es un emulador de GameCube escrito desde cero en JavaScript y WebGL2. Funciona en
**Chrome, Brave o Edge** sin instalar nada y sin servidor, también en Chromebook. Las imágenes de disco nunca
salen de tu equipo.

## Uso rápido

1. Descarga `build/WasmCube-1.3.0.html`: es el emulador completo en un solo archivo.
2. Ábrelo con doble clic.
3. Arrastra una imagen `.iso` / `.gcm` **sin comprimir** (RVZ/GCZ/WIA/CISO no: conviértelas antes a ISO).
4. Pulsa **▶ Jugar**. El perfil de rendimiento se elige solo; puedes cambiarlo en **Ajustes rápidos**, a la derecha.

Los juegos que abras quedan en **Recientes**: en Chrome y Edge se vuelven a abrir con un clic. Arriba a la derecha
eliges el tema de color (Índigo, Especia, Jade, Neón o Plata) y en **Pantalla** puedes poner líneas de TV o un
efecto de televisor CRT.

Controles por defecto: stick WASD/flechas · C-stick IJKL · A=Z · B=X · X=C · Y=V · Start=Enter · L/R=Q/E ·
Z=Espacio · cruceta TFGH. Los mandos USB/Bluetooth se detectan solos; uno de Xbox (o compatible) viene ya
asignado: A→A, X→B, B→X, Y→Y, RB/LB→Z, Menú→Start, LT/RT→L/R analógicos, sticks y cruceta. Todo se puede
cambiar en **🎮 Controles** (dos teclas y dos entradas del mando por botón, y la zona muerta de los sticks).

El panel **Rendimiento** (y su versión pequeña sobre la imagen, F7) muestra la velocidad de los últimos 2 minutos,
**VPS** (campos de vídeo por segundo: 60, o 50 en PAL, es la velocidad real de la
consola = 100 %) y **FPS del juego** (imágenes nuevas por segundo; RE4 y Sunshine dibujan 30 en una GameCube real).
**Resolución** (junto a la pantalla) dibuja el juego a 2×, 3× o 4× para quitar los bordes dentados; "Auto" usa 2× con gráfica dedicada y la nativa con la integrada.
Los juegos europeos que lo admiten (p. ej. Sunshine) arrancan en modo 60 Hz.

El volumen está junto a la pantalla; en **Avanzado → Sonido** se puede apagar el sonido (algunos juegos van algo
más rápido) y elegir el margen de audio.

Atajos: **F1** ayuda · **F2** guardar estado · **F3** pausa · **F4** cargar estado · **F7** rendimiento en pantalla ·
**F9** captura PNG · **Alt+Intro** o doble clic en la imagen = pantalla completa.

Para desarrollar, abre `index.html` (usa los archivos de `css/` y `js/` sin empaquetar).

## Compilar el archivo único

```
node build/build.mjs
```

Genera `build/WasmCube-<versión>.html` con el CSS y todos los scripts en línea. La versión sale de
`WASMCUBE_VERSION` en `js/core/constants.js`.

## Estado

| Parte | Estado |
|---|---|
| CPU Gekko | Enteros, FPU, paired singles, excepciones (incluida "FPU no disponible"), decrementador, DMA de la caché bloqueada. Recompilador JIT a JavaScript con superbloques, más intérprete de referencia. |
| Vídeo | GX en la GPU con WebGL2: texturas (todos los formatos), TEV, iluminación, texgen, alpha test, Z, mezcla, niebla, texturas indirectas y copias EFB→textura/XFB. Un shader universal del TEV evita los tirones al compilar shaders. Resolución interna de 1× a 4× con suavizado al presentar. VI a 50 o 60 Hz según lo que programe el juego (PAL60). Faltan líneas y puntos. |
| Audio | DMA de audio temporizado y AudioWorklet. HLE de los dos microcódigos del DSP más usados: AX (p. ej. Resident Evil 4) y JAudio (p. ej. Super Mario Sunshine), con ADPCM/AFC y PCM. DMA a 32 o 48 kHz según el juego; si la emulación va lenta el audio se estira sin cambiar de tono; volumen, silencio y margen ajustables. Falta la reverberación. |
| Memory Card (EXI) | Una tarjeta por juego en la ranura A. Se crea ya formateada y acepta tarjetas .raw de otros emuladores (59 a 2043 bloques). Se guarda en IndexedDB y, si eliges carpeta, en `<carpeta>/<ID de juego>/card_A.raw`. |
| Estados guardados | RAM, ARAM, CPU, GX y periféricos; se pueden exportar e importar (.cwss). |
| DVD, ARAM, PI/VI/PE/SI | Emulados con interrupciones; mando en el puerto 1. |

No incluye BIOS (IPL) ni ningún archivo de Nintendo: hace falta tu propia copia del juego.

## Estructura

```
index.html            launcher (solo marcado)
css/launcher.css      estilos
js/core/              núcleo del emulador, independiente de la interfaz
  constants.js        constantes de hardware, versión y utilidades
  storage.js          Memory Card (IndexedDB), ajustes, carpeta de guardado
  disc.js             lector ISO por streaming con caché + parsers (boot.bin, DOL, FST, banner)
  bus.js              MEM1/ARAM/LC en WebAssembly.Memory + MMIO (PI, VI, PE, DSP, DI, SI, EXI, AI)
  cpu.js, jit.js      CPU Gekko: intérprete y recompilador dinámico
  dsp.js, audio.js    HLE del DSP (AX y JAudio) y salida de sonido
  texture.js          texturas GX y copias EFB
  gpu.js, gxgl.js     GX: FIFO, display lists, vértices, XF, TEV y renderizador WebGL2
  exi.js              Memory Card e IPL (RTC/SRAM)
  input.js            teclado + Gamepad API, controles reasignables
  savestate.js        estados guardados
  emulator.js         controlador (carga, arranque, bucle, presets) — sin DOM
js/ui/launcher.js     interfaz: conecta el HTML con CubeEmulator
js/ui/perfviz.js      gráficos de rendimiento (HUD y panel)
build/                build.mjs y el archivo único generado
native/               stubs C++ para un futuro núcleo Wasm (build_wasm.sh, requiere Emscripten)
tests/                pruebas en Node (npm test = tests/run-all.js): core, gpu, jit, vtx, input, audio, memcard, savestate, stability, launcher.smoke
```

Se usan scripts clásicos (no `type="module"`) a propósito: Chrome y Brave bloquean los módulos ES cuando la
página se abre desde `file://`.

## Licencia

MIT. El código está escrito desde cero a partir de la documentación pública del hardware y de observar cómo
se comportan los juegos; no contiene código de otros emuladores.

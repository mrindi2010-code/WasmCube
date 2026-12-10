# CubeWasm — Emulador de GameCube en el navegador

Funciona abriendo `index.html` con doble clic en **Chrome, Brave o Edge**, sin servidor ni instalación,
también en Chromebook. Las imágenes de disco nunca salen del equipo.

## Uso

1. Abre `index.html`.
2. Arrastra una imagen `.iso` / `.gcm` **sin comprimir** (RVZ/GCZ/WIA/CISO no; conviértelas con Dolphin).
3. Pulsa **▶ Jugar**. El perfil de rendimiento se elige solo; puedes cambiarlo debajo de la pantalla.

Controles: stick WASD/flechas · C-stick IJKL · A=Z · B=X · X=C · Y=V · Start=Enter · L/R=Q/E · Z=Espacio ·
cruceta TFGH. Los mandos USB/Bluetooth (Gamepad API) se detectan solos. Doble clic en la imagen = pantalla completa.

## Estructura

```
index.html            launcher (solo marcado)
css/launcher.css      estilos
js/core/              núcleo del emulador, independiente de la interfaz
  constants.js        constantes de hardware y utilidades
  storage.js          Memory Card (IndexedDB), ajustes, carpeta de guardado
  disc.js             lector ISO por streaming con caché + parsers (boot.bin, DOL, FST, banner)
  bus.js              MEM1/ARAM/LC en WebAssembly.Memory + MMIO (PI, VI, PE, DSP, DI, SI, EXI, AI)
  cpu.js              intérprete Gekko con caché de bloques, FPU y paired singles
  texture.js          decodificación de texturas GX (I4…CMPR, paletas) y codificación de copias EFB
  gpu.js              GX: FIFO, display lists, vértices, XF, TEV, rasterizador, EFB→XFB, WebGL2
  exi.js              dispositivos EXI: Memory Card (protocolo de la tarjeta) e IPL (RTC/SRAM)
  input.js            teclado + Gamepad API
  emulator.js         controlador (carga, arranque, bucle, presets) — sin DOM
js/ui/launcher.js     interfaz: conecta el HTML con CubeEmulator
native/               stubs C++ para un futuro núcleo Wasm (build_wasm.sh, requiere Emscripten)
tests/                pruebas en Node: node tests/core.test.js · gpu.test.js · memcard.test.js · launcher.smoke.js
```

Se usan scripts clásicos (no `type="module"`) a propósito: Chrome y Brave bloquean los módulos ES
cuando la página se abre desde `file://`.

## Estado real

| Parte | Estado |
|---|---|
| CPU Gekko | Enteros, FPU, paired singles, excepciones, decrementador, DMA de la caché bloqueada. Intérprete (sin JIT) con salto de bucles de espera. |
| DVD, ARAM, PI/VI/PE/SI | Emulados con interrupciones; retrazado VI según tiempo emulado. Mando en el puerto 1. |
| Vídeo | Rasterizador por software con texturas (todos los formatos), TEV, iluminación, texgen, alpha test, Z, mezcla y copias EFB→textura/XFB. |
| Audio | No implementado. |
| Memory Card (EXI) | Una tarjeta por juego en la ranura A (lectura, borrado, escritura). Se crea ya formateada y la SRAM recibe su flash ID, así que el juego no pide formatear; acepta tarjetas .raw de Dolphin (59 a 2043 bloques). Se guarda en IndexedDB y, si eliges carpeta, en `<carpeta>/<ID de juego>/card_A.raw` (gana la copia más reciente). Sin BIOS (IPL). |

Velocidad medida del intérprete: ~130 MIPS en un PC de sobremesa. Una GameCube real ejecuta ~486 MIPS,
así que incluso en un PC potente la emulación va a una fracción de la velocidad real; en un Chromebook
modesto, bastante menos. La interfaz muestra la velocidad real como «% de una GameCube».

## Lo que falta para que los juegos comerciales sean jugables

1. Recompilador dinámico (PowerPC → JavaScript/WebAssembly) para multiplicar la velocidad de la CPU.
2. GX por GPU: llevar el TEV y la EFB a WebGL2 en lugar del rasterizador por software (más velocidad).
3. DSP/audio (HLE de AX).

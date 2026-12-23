# WasmCube: guía para trabajar en el repositorio

Emulador de GameCube para el navegador, en JavaScript y WebGL2. Se distribuye como un único HTML que funciona
con doble clic (`file://`). Licencia MIT.

## Reglas del proyecto
- **Sala limpia (clean room).** Escribe el código a partir de documentación del hardware y de observar los
  juegos. No copies ni traduzcas código GPL (Dolphin y otros), ni escribas comentarios del tipo "como en
  Dolphin".
- **Nunca subas ISOs.** Tampoco estados guardados (`.cwss`) ni tarjetas (`.raw`). La carpeta `ISO/` está en
  `.gitignore`.
- **Usa scripts clásicos, sin módulos ES.** Chrome y Brave bloquean `import` en `file://`. Cada archivo usa
  globales y empieza con `"use strict"`. No hay dependencias ni bundler.
- **Comenta en español** y explica el porqué del hardware.

## Comandos
- `npm test` (equivale a `node tests/run-all.js`): pruebas sin navegador (CPU, JIT, GX, vértices, sonido, mandos,
  Memory Card, estados guardados, estabilidad).
- `npm run build` (equivale a `node build/build.mjs`): genera `build/WasmCube-<versión>.html`. Cada versión
  sustituye al HTML de la anterior.
- `node tests/run-iso.js "<iso>" <segundos>`: arranca una ISO en Node, solo con el rasterizador por software.
  Variables útiles: `PNG`, `PNGEVERY`, `EFBPNG`, `HOOK`, `EVAL`.
- Para la GPU real, sirve el repositorio con `python -m http.server 8765` y abre
  `index.html?iso=ISO/<archivo>`. El emulador queda en `window.cubeEmu`.

## Parámetros de URL para depurar
| Parámetro | Efecto |
| --- | --- |
| `?gx=soft\|gpu\|compare` | Renderizador |
| `?vtx=cpu` | Vértices transformados en la CPU |
| `?uber=0` | Un shader por configuración del TEV, sin el shader universal |
| `?res=1..4` | Resolución interna |
| `?audio=0` | Sin sonido |
| `?speed=max` | Sin limitador |
| `?jit=wasm\|mix` | JIT a WebAssembly: todo, o solo los bloques con bucles (experimental) |

## Mapa del código (`js/core/`)
- **`bus.js`**
  - Memoria: MEM1, ARAM y caché bloqueada.
  - Todo el MMIO: PI, VI, PE, CP, DSP, DI, SI, EXI y AI.
  - Eventos temporizados (`checkEvents`).
  - La frecuencia de campo sale de la temporización que programa el juego en el VI (`updateViTiming`): 50 o 60 Hz.
- **`cpu.js` y `jit.js`**: el Gekko.
  - `cpu.js` es el intérprete y `jit.js` traduce bloques PowerPC a funciones JS.
  - Toda instrucción nueva va en los dos archivos. `tests/jit.test.js` comprueba que dan el mismo resultado.
- **`gpu.js`**: el GX.
  - FIFO, display lists, XF, BP y decodificadores de vértices compilados.
  - Rasterizador por software y copias EFB (las de ≤ 32×32 px van también a la RAM, porque la CPU puede leerlas).
  - Acceso de la CPU al EFB por `0x08000000` (`efbPeek`/`efbPoke`): Sunshine lo usa para saber si el sol está tapado.
  - Contador de frames presentados (`onField`).
- **`gxgl.js`**: el renderizador WebGL2.
  - El EFB es un framebuffer a resolución interna `S` (de 1 a 4).
  - Vertex shader de XF en la GPU.
  - Shader universal del TEV (`uberSource`), además de shaders especializados para las etapas con texturas indirectas.
  - Las copias EFB→XFB y EFB→textura se quedan en la GPU.
- **`texture.js`**: decodificación de texturas.
- **`dsp.js`**: HLE de los ucodes AX y JAudio, incluida la mezcla de voces.
- **`audio.js`**: AudioWorklet con estiramiento WSOLA, que mantiene el tono cuando la emulación va lenta.
- **`disc.js`**: lectura de la ISO por bloques, con caché, tramos de 1 MB y lectura anticipada. `peek` devuelve
  al momento lo que ya está en caché, y así el DMA del DI no espera al navegador.
- **`exi.js`**: Memory Card e IPL (RTC y SRAM; el modo EuRGB60/PAL60 es el bit 6 del byte 0x11).
- **`emulator.js`**: el controlador. Contiene el bucle principal, el limitador de velocidad y las estadísticas
  (VPS = campos de vídeo por segundo; 100 % equivale a 60, o 50 en PAL).
- **`savestate.js`**, **`storage.js`** e **`input.js`**: estados guardados, ajustes y mandos.
- **`report.js`**: grabador de reportes de diagnóstico (Avanzado → Grabar reporte, o F8). Al empezar envuelve métodos de
  la CPU, el bus, el GX, el audio y el emulador (en el prototipo, con comprobación de instancia, para no cambiar la forma
  de los objetos que capturan los bloques del JIT) y lo deshace al parar. Descarga un `.json` con una fila por frame,
  una foto por segundo, eventos y un perfil del PC. `tests/report.test.js` comprueba que todo queda como estaba.
- **`js/ui/launcher.js`**: la interfaz, que solo habla con `CubeEmulator`. Temas por `data-theme` en `<html>`
  (solo variables CSS), juegos recientes (`RecentGames` en `storage.js`), avisos (`toast`) y atajos F1-F9.
- **`js/ui/perfviz.js`**: HUD y panel de rendimiento en SVG (historial de 2 minutos). Colores fijos `--viz-*`,
  independientes del tema; el estado siempre lleva su palabra además del color.

## Invariantes que es fácil romper
- **El reloj del núcleo cuenta instrucciones** (`cpu.totalInsns`, a 486 MHz), no tiempo real. Dentro del núcleo
  no se usa `Date.now()` ni `performance.now()`.
- **Toda escritura en MEM1 que no pase por `bus.write*`** (DMA, por ejemplo) debe llamar a `bus.notifyRange`, para
  que el JIT invalide los bloques afectados.
- **No sustituyas `cpu.gpr`, `cpu.fpr`, `cpu.ps1` ni las vistas de memoria del bus** (`mem8`, `mem32`, `dv`, `lc8`,
  `codePage`): los bloques del JIT las capturan al compilarse. Rellénalas en su sitio (`.set`, `.fill`).
- **No cambies las claves internas de almacenamiento** (`CubeWasmSaves`, `CubeWasmSettings_v2`): guardan las
  partidas de los usuarios.
- **Mantén iguales el shader universal y el generado.** `uberSource` y `fragmentSource` tienen que dar
  exactamente el mismo resultado. Si cambias uno, cambia el otro.
- **Los estados guardados no llevan lo asíncrono** (lecturas del DVD en curso, la GPU). Al cargar, una lectura
  pendiente (`di_cr` con TSTART) se relanza: si no, el juego espera para siempre.
- **El formato de vértice de la GPU (`RAW_FLOATS` en `gpu.js`) lo comparten el decodificador generado,
  `packRawVertex` y el VAO de `gxgl.js`.** Si cambias uno, cambia los tres; `tests/vtx.test.js` los compara bit a bit.
- **`flush()` de `gxgl.js` cachea el estado de GL (`this.gs`).** Todo método nuevo que toque el estado de GL (fuera de
  `flush`) debe poner `this.gsOk = false` al empezar y después de cada `this.flush()` interno. La unidad de textura
  8 es solo de la memoria XF.
- **La GPU se puede perder en cualquier momento** (`webglcontextlost`). `rebuildGl()` de `gpu.js` crea de nuevo todo lo
  de WebGL: un recurso nuevo debe nacer en `initShaders` o en el constructor de `GxHardware`, o no volverá.
- **Cargar, reiniciar y los estados pasan por `_exclusive`** (`emulator.js`), de uno en uno. No llames a `loadIso`,
  `reset`, `saveState` o `loadState` desde dentro de otra de ellas: se esperarían para siempre. Usa las versiones con `_`.
- **`idbPut` devuelve `false` si no se guardó** (disco lleno, modo privado). Compruébalo antes de decir "guardado".
- **`writeBp` y `writeXfBlock` se saltan las escrituras repetidas.** Si `prepareDrawState` pasa a depender de un registro
  nuevo, añádelo a `BP_DRAW` o `XF_DRAW_LIST` (`gpu.js`) y, si cambia la configuración del TEV, a la clave de `tevConfig`.
  Lo que cambie texturas sin pasar por registros debe subir `texGen`. `tests/gxstate.test.js` compara los triángulos y su
  estado con los de rehacerlo todo en cada comando.
- **Prueba también desde `file://`.** Ahí el AudioWorklet no carga desde `blob:`, por eso existe el respaldo `data:`.

## Estado y pendientes (versión 1.3.0)
- En gameplay, RE4 va al 77-82 % y las cinemáticas al 100 %. El cuello de botella es la CPU emulada (el JIT a JS):
  en Brave, ~30 % del tiempo está en los bloques y ~20 % en despacharlos (una llamada cada 7-9 instrucciones).
  Seguir saltos b/bl para alargar los bloques se midió y no mejora (duplica código y V8 tarda más en optimizarlo);
  copiar dentro solo las funciones hoja cortas tampoco (1.2.5: −20 % de despachos, pero un 3-5 % más lento).
  Un JIT a WebAssembly se prototipó (ver docs/PLAN.md, 1.2.4): en Node gana ~18 % de CPU, en Brave nada.
- Mide la velocidad con el portátil cargando de verdad (`Win32_Battery.BatteryStatus` = 2): con batería la CPU baja
  a ~45 % y las cifras no sirven.
- Faltan:
  - el desplazamiento de coordenadas de textura en líneas y puntos (SU_SSIZE bits 18-19);
  - la niebla en el rasterizador por software;
  - la reverb de JAudio.
- Por comprobar en la plaza Delfino de Sunshine (hace falta un `.cwss` allí): Mario "bajo el suelo" y el suelo
  sobreexpuesto. La 1.2.8 corrige la Z temprana, que es una de las causas posibles.
- Por comprobar: el ruido blanco en el mar del menú de Sunshine. Seguramente era el bucle mal leído de las voces de
  JAudio (corregido en la 1.2.7): la onda que más ruido metía suena en el aeropuerto, en la pintura y en otras escenas.
  Falta verlo en el propio menú.

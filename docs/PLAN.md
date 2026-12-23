# WasmCube: estado y plan de acción

Repositorio público `mrindi2010-code/WasmCube`, rama `main`. Versión 1.2.4 (archivo único: `npm run build`; pruebas: `npm test`).
Licencia MIT: no copiar código GPL (Dolphin); escribir a partir de la documentación del hardware.

## Estado actual (diciembre de 2026)

- CPU: intérprete y JIT de bloques a JavaScript (`js/core/jit.js`), con caché por página e invalidación.
- Gráficos: renderizador por GPU con WebGL2 (`js/core/gxgl.js`), activo por defecto. Incluye:
  - TEV → GLSL y transformación e iluminación de vértices en la GPU.
  - Copias al XFB y de EFB a textura que se quedan en la GPU.
  - Renderizador por software como referencia (`?gx=soft`) y modo de comparación (`?gx=compare`).
- Estados guardados: F2 / F4, exportar e importar `.cwss` (`js/core/savestate.js`). Llevan dentro la Memory Card: al cargar uno, la tarjeta vuelve a como estaba. Si la tarjeta actual tenía partidas más nuevas, se descarga una copia `.raw`.
- Memory Card: se crea ya formateada y con el flash ID en la SRAM. Probada con RE4: crea su archivo de datos y, al recargar, lo encuentra.
- Mandos y teclado reasignables (ventana **🎮 Controles**, `settings.controls`); el mando de Xbox viene asignado con LT/RT analógicos.
- Sonido configurable: sí/no, volumen, silencio y margen de audio (`settings.sound/volume/muted/audioLatency`). El DMA de audio
  respeta AICR bit 6 (32 o 48 kHz) y el AudioWorklet remuestrea a esa frecuencia.
  1.1.1: abierto con doble clic (`file://`) Chrome/Brave rechazan el worklet desde `blob:` y no sonaba nada; ahora se
  carga desde `data:` y, si tampoco, se usa ScriptProcessor. Avanzado → Sonido muestra qué salida se usa.
  1.1.2: con la emulación por debajo del 100 % el audio ya no baja de tono (antes se reproducía más despacio: voces
  lentas, jingles graves). Ahora se estira sin cambiar el tono (WSOLA, ventanas de 40 ms) desde ~25 % de velocidad.
- 1.2.0:
  - **Shader universal del TEV** (`GxHardware.uberSource`): un solo programa interpreta la configuración desde uniforms.
    Enlazar cada programa nuevo con el vertex shader de XF costaba 0,3-1 s en ANGLE/D3D11 y congelaba el juego cada vez
    que aparecía un efecto (RE4 con la caché de shaders vacía: 110 programas, ~25 s perdidos al llegar al pueblo; ahora 12).
    Píxel a píxel igual que los shaders especializados (250 configuraciones aleatorias). `?uber=0` vuelve al modo anterior.
  - **Resolución interna** 1×-4× (EFB escalado en la GPU; lecturas a la RAM bajan a 640×528) y lienzo a la resolución
    real de la pantalla con supermuestreo al reducir.
  - **Limitador**: el crédito se limita a ~1,5 frames (antes "recuperaba" hasta 50 ms y marcaba 106-110 %).
    Estadísticas: VPS (campos por segundo, 60 = 100 %) y FPS = imágenes distintas mostradas por campo (antes contaba copias al XFB).
  - **PAL60**: la SRAM anuncia EuRGB60 y la frecuencia de campo sale de la temporización del VI que programa el juego
    (525 medias líneas = 60 Hz, 625 = 50 Hz). Sunshine EUR pregunta "60Hz mode?" y va a 30 fps / 60 VPS. VCT de PAL a 625×864.
- 1.2.1:
  - **Colores de los vídeos THP** (Sunshine, RE4): las texturas Y/U/V nuevas de cada frame se subían enlazándose en la
    unidad de la textura anterior y U salía con los datos de V (rojo→azul, mar amarillo). Regresión de la caché de
    enlaces por unidad de la 1.2.0: ahora se suben todas antes de enlazar.
  - **Pantalla negra infinita tras los vídeos de Sunshine**: el token del PE y el draw done saltaban juntos (la FIFO se
    procesa a ráfagas) y el manejador del token (PE_CTRL |= 4) borraba el FINISH pendiente; GXWaitDrawDone esperaba
    para siempre. La FIFO espera a que la CPU confirme la interrupción del PE anterior (`pePending`).
- 1.2.2:
  - **Sonido de las cinemáticas de RE4** (voces, música y efectos de la escena del coche): el DMA de ARAM terminaba en
    el acto y la librería ARQ llamaba a su callback dentro de ARQPostRequest, antes de que el reproductor de streams
    marcara la petición como pendiente; el stream se quedaba parado para siempre. Ahora el DMA tarda (6 ciclos por
    byte, bit 0x200 de DSP_CSR mientras dura) y ARINT llega como evento temporizado (`arDmaAt`).
  - **Chasquidos**: AX aplica las rampas de volumen de cada voz (vDeltaL/R) muestra a muestra y JAudio interpola la
    ganancia de cada voz a lo largo del frame en vez de saltar de golpe.
  - **Asientos y chaqueta de Leon que aparecían y desaparecían (RE4)**: los dibujos con texturas indirectas cuyo shader
    aún se compilaba se saltaban; ahora se dibujan con el shader universal mientras tanto.
  - **Sunshine al 2-10 % en escenas con voces**: escribir en la página 0 (vectores de excepción junto a globales del
    SO) invalidaba todo el código de la página en cada cambio de hilo. La invalidación ya mira líneas de 32 bytes
    con código (`codeLine`, `bus.codeWrite`).
  - **Excepción "FPU no disponible" precisa**: salta en la primera instrucción de coma flotante del bloque (SRR0 = esa
    instrucción) y no al inicio; si antes el bloque cambiaba de hilo, los registros FP iban al hilo equivocado.
  - **JIT**: cada bloque captura al compilarse los registros y las vistas de memoria en vez de leerlos en cada llamada
    (Sunshine, aeropuerto: ~78 % → ~87 % en Brave sin ventana). Seguir los saltos b/bl dentro de un bloque
    (bloques más largos) se probó y resultó igual o más lento en V8: duplica el código de las funciones llamadas.
- 1.2.3:
  - **Pantalla negra infinita al cargar un estado (RE4)**: los estados no guardan la lectura del DVD que estaba en
    curso; al cargar se descartaba y el juego esperaba para siempre (DI_CR con TSTART a 1) y acababa en "An error has
    occurred". Ahora la lectura se relanza al cargar.
  - **Cargas del DVD a 3 VPS (RE4 tras la cinemática del coche)**: cada lectura de la ISO es asíncrona y cuesta
    20-30 ms en el navegador; la CPU paraba hasta el frame siguiente por cada una. La ISO se lee en tramos de 1 MB con
    lectura anticipada de los siguientes; si el bloque ya está en caché (`peek`), el DMA del DI termina como evento
    temporizado (`diDmaAt`, ~48 MB/s) sin salir del bucle. Si hay que esperar, la CPU sigue en el mismo frame en cuanto
    llegan los datos (`onDiDone`).
  - **Mezclador automático de JAudio**: 0x50 es el panorama y 0x52 el volumen (estaban al revés). En Sunshine los
    efectos sonaban cargados a la derecha y, al decir Mario "Super Mario Sunshine!" en el logo, un soplido que el
    juego deja a volumen 0 sonaba como ruido por la izquierda.
  - **Zumbido y chasquido cuando la emulación se atasca** (al empezar una cinemática): al quedarse sin datos el
    WSOLA repetía la última ventana tres veces a todo volumen y cortaba en seco. Ahora baja a 2/3, 1/3 y 0, y entra
    con un fundido al volver.
  - **Vértices compactos para la GPU**: 112 bytes por vértice en vez de 176 (colores, índices de matriz y banderas en
    bytes; constantes en escrituras de 32 y 64 bits). RE4 manda ~100 000 vértices por campo: el decodificador pasa de
    ~35 a ~25 ns por vértice y bufferData sube un 36 % menos de datos.
- 1.2.4:
  - **Menos llamadas a WebGL**: `flush()` recuerda el estado que dejó (programa, scissor, profundidad, máscaras,
    mezcla, caras, VAO) y los uniforms de cada programa, y solo llama a GL si algo cambia. La memoria XF ya no sube
    las filas de matrices (0x000 y 0x400), que el shader lee como uniforms, y las demás van en tramos de filas
    seguidas. RE4 en juego: de ~12 800 a ~5 800 llamadas por campo (subidas de la XF: de ~770 a ~320), y el proceso
    de la GPU del navegador trabaja la mitad. Con todo lo de esta versión, medido enchufado (tres rondas alternas
    contra la 1.2.3): RE4 en juego ≈67 → ≈71 %, Sunshine en el aeropuerto ≈96 → ≈98 % (casi en el limitador).
  - **`psq_st` cuantizados en línea** en el JIT (u8/u16/s8/s16 en MEM1 y en la caché bloqueada): el bucle de
    vértices más caliente de RE4 guarda normales en s8 y cada store eran 3-5 llamadas.
  - **Caché bloqueada sin alinear**: los accesos de 16 y 32 bits a 0xE0000000 se alineaban (no así en el JIT); ahora
    leen y escriben los bytes que tocan, como la memoria normal. `tests/jit.test.js` pone a veces un registro base
    en la caché bloqueada y compara también su contenido.
  - **JIT a WebAssembly (prototipo, no integrado)**: con un emisor de Wasm propio, un despachador en Wasm y la
    memoria y los registros en un `WebAssembly.Memory`, en Node la CPU emulada baja un ~18 %. En Brave no gana nada
    (RE4 en juego 70 → 68 %), y el bloque en Wasm cuesta lo mismo por instrucción que en JS: lo que se gana es solo
    despacho.
- 1.2.5:
  - **Funciones hoja copiadas dentro del bloque (medido, descartado)**: un `bl` a una función de hasta 24
    instrucciones sin llamadas y terminada en `blr` se copiaba dentro del bloque, que seguía tras la vuelta (con
    LR comprobado y las páginas de la función vigiladas para invalidar). En RE4 jugando quita un 18-24 % de los
    pasos por el despachador, pero en Node RE4 va un 3-5 % más lento: cada copia recibe solo una parte de las
    llamadas, V8 la optimiza más tarde y peor que la función única, y hay más código que traducir.
  - **Memoria del JIT con un `DataView` big-endian** (`bus.dv`): `lwz`/`stw`, `lhz`/`sth`, `lfs`/`stfs`,
    `lfd`/`stfd` y la parte float de `psq_l`/`psq_st` usan `getUint32`/`getFloat32`/… en vez de girar los bytes a
    mano y pasar los flotantes por un array auxiliar. Mismos bits (comprobado también con NaN). En una prueba
    aislada cada acceso es 1,6-2,6 veces más rápido. En Brave, cargando, tres rondas alternas contra la 1.2.4: RE4
    en juego ≈72 → ≈76 %, Sunshine en el aeropuerto ≈97 → ≈99,6 % (en el limitador). En Node apenas se nota:
    allí pesan más la transformación de vértices y el rasterizador por software.
- 1.2.6:
  - **Decodificadores de vértices con `DataView`**: en el formato compacto (el de la GPU) los índices de 16 bits y
    los componentes u16/s16/float se leen con `getUint16`/`getInt16`/`getFloat32` (los float antes eran una
    llamada a `rdComp`), y los colores RGBA8/RGB8 de MEM1 con una sola lectura little-endian de 32 bits. RE4
    decodifica ~4,9 millones de vértices por segundo (~10 por llamada, casi todos con posición s16, normal s8,
    color RGBA8 y una coordenada s16, todo indexado). `tests/vtx.test.js` sigue comparándolos bit a bit con
    `packRawVertex`.
  - **`fitCanvas` sin forzar el diseño**: leía `clientWidth` en cada frame; ahora solo cuando un `ResizeObserver`
    (en píxeles de dispositivo, para notar también los cambios de `devicePixelRatio`) avisa.
  - Medido en Brave, cargando, tres rondas alternas contra la 1.2.5: RE4 en juego ≈77 → ≈80 %; Sunshine sigue en
    el limitador (≈99-100 %).
- 1.2.8:
  - **Líneas y puntos** (primitivas 0xA8, 0xB0 y 0xB8): antes no se dibujaban. Se ensanchan en pantalla como en el
    hardware, con el grosor de SU_LPSIZE (BP 0x22, en sextos de píxel): una línea en perpendicular a su eje mayor y un
    punto como un cuadrado centrado. Sus vértices se transforman en la CPU; con los vértices en la GPU el lote cambia
    un momento al programa de vértices ya transformados (`GxHardware.setRaw`).
  - **Z temprana** (BP 0x43 bit 6): la prueba y la escritura de Z van antes del TEV, así que los píxeles que descarta
    la prueba alfa también escriben su Z. En la GPU, primero una pasada solo de Z (sin descartar) y luego el color con
    la Z en "igual". El software escribía la Z después de la prueba alfa.
  - **Ajuste de rango de la niebla** (BP 0xE8-0xED): la Z del ojo se multiplica por r(x), 10 muestras u4.8 cada
    32 píxeles desde el centro, interpoladas. Espesa la niebla hacia los lados de la pantalla.
  - **Sesgo de LOD** de las texturas con mipmaps (TEX_MODE0 bits 9-16) en la GPU.
  - Pruebas: `tests/gpu.test.js` comprueba líneas, puntos, la Z temprana y los registros del ajuste de rango. La GPU se
    comprobó en Chromium sin ventana (SwiftShader) con el shader universal y con el generado.
- 1.3.x (gráficos): menos trabajo por dibujo y menos tirones, con la misma imagen.
  - **Texturas**: decodificadores con un bucle por formato y tablas de 65536 colores (256×256 en Node: RGB565 7,7 → 0,5 ms,
    I8 4,3 → 0,3 ms; CMPR y CI casi igual). Las animadas (vídeos THP, agua) reutilizan su búfer y su textura de WebGL
    (`texStorage2D` + `texSubImage2D`): antes cada frame de vídeo creaba tres y las viejas esperaban 120 frames en memoria.
    Con la caché llena (192 MB) salen las menos usadas en vez de vaciarla entera.
  - **Estado**: las escrituras de BP y XF que no cambian nada ya no cortan el lote ni rehacen el estado, y las
    configuraciones del TEV se guardan por el valor de sus registros (antes, un `JSON.stringify` por dibujo).
  - **WebGL**: los registros XF (0x1000-0x105F) van en un uniform en vez de subir una fila de textura por material, y las
    unidades de textura que no usa el TEV ya no se cambian a la blanca. En una escena sintética de 400 dibujos: 9475 →
    6688 llamadas por frame. Falta medirlo en juegos reales.
  - **Presentación**: si el XFB no ha cambiado no se vuelve a pintar el lienzo (`samePicture`).
  - **Paletas**: dos paletas cargadas en la misma TMEM en un frame salían con los colores de la primera.
  - La imagen se comparó con la versión anterior en Chromium (SwiftShader), color y Z bit a bit: shader universal y
    generado, vértices en CPU y GPU, indirectas, líneas, copias, alfa de destino y resolución 2×.
- 1.3.0 (interfaz):
  - **Nueva estética**: pantalla dentro de un marco con LEDs (encendido y lector de disco) y la barra de mandos debajo;
    columna lateral con el disco, recientes, rendimiento y ajustes. Logo de cubo en CSS 3D, fondo con mosaico
    isométrico y cinco temas de color (`data-theme`, solo variables CSS).
  - **Panel de rendimiento** (`js/ui/perfviz.js`): cuatro indicadores con minigráfico (velocidad con su estado en
    texto, VPS, FPS del juego y MIPS) y la velocidad de los últimos 2 minutos con cruz, etiqueta y vista en tabla. El
    HUD de la imagen pasa a ser una tarjeta con la velocidad y su línea de los últimos 60 s.
  - **Juegos recientes** con su banner; con el selector moderno o al soltar el archivo se guarda el
    `FileSystemFileHandle` y se reabren con un clic.
  - **Capturas PNG** (F9, `CubeEmulator.screenshot`: se copia el canvas justo después de dibujar, porque no se
    conserva el búfer), atajos F1/F3/F7 y Alt+Intro, avisos flotantes, cursor oculto al jugar y efecto CRT opcional.
- 1.2.7:
  - **Bucles de las voces de JAudio**: en el bloque de la voz, 0x110 es el inicio del bucle, 0x114 el fin y 0x11C el
    total de muestras (los tres campos de la ficha WSYS de la onda; el tamaño en bytes de la ficha llega justo hasta el
    fin del bucle y lo que sigue en la ARAM es otra onda). Se tomaba 0x114 como inicio y el total como fin: las voces
    con bucle de Sunshine reproducían datos ajenos como AFC (ráfagas de ruido a toda escala, recortes) o se quedaban
    en un zumbido de ~30 muestras al final de la pista en vez de volver al principio. En 10 s del aeropuerto, la
    energía por encima de 8 kHz baja de 4-11 % a 0-0,7 %, sin recortes ni saltos (antes 7 recortes y decenas de
    saltos). `tests/audio.test.js` lo comprueba con ruido en la ARAM detrás del fin del bucle.
- Vídeos THP.
- Velocidad (Brave sin ventana, mismo portátil con la RTX 3050 y con la Intel UHD integrada):
  - Sunshine, aeropuerto: 95-103 % en las dos gráficas.
  - RE4, en juego (pueblo): 60-70 % con la RTX y 45-72 % con la Intel, tras unos segundos de calentar el JIT.
- RE4: llega al juego. El DSP (HLE de AX) avanza las voces para que el juego vea que el audio corre, y la FIFO
  redirigida de `GXBeginDisplayList` va a la RAM (antes se iba a la GPU y la lista quedaba vacía: cuelgue al "Retry").

- Sonido que se corta (Sunshine, 1.3.x): la mezcla del DSP es correcta (grabada en Node con `tests/audio-capture.js`:
  sin recortes, sin saltos y ningún bloque cambia mientras suena). Los cortes venían de la salida: con 80 ms de margen,
  un atasco del hilo principal de ~100 ms vaciaba la cola, y como el limitador no recupera el tiempo perdido la cola
  quedaba baja y el siguiente atasco la agotaba. Ahora el margen normal es 120 ms, el estirado empieza con la cola al
  80 %, y si la cola baja del 75 % el limitador deja correr la emulación hasta un 30 % por delante hasta rellenarla.
  El panel de métricas muestra la cola, el % estirado y las veces sin datos.

## Pendiente, por prioridad

### 1. Errores de imagen (Sunshine)
- **Mario "bajo el suelo" y suelo de la plaza Delfino sobreexpuesto.** Hace falta un `.cwss` del usuario en la plaza.
  1. Cargarlo con `?gx=compare` (compara la GPU con el software).
  2. Si los dos fallan igual, el problema está en los datos (TEV o iluminación), no en el dibujo.
  3. Revisar la prueba Z temprana (`zEarly`, BP 0x43) y el bit de escritura de Z. También el orden de las pasadas de sombra (Sunshine dibuja la sombra de Mario con volúmenes y alfa de destino).
- **Ruido blanco en el mar del menú.**
  - Pasa igual con GPU y con software.
  - Revisar la escala, el sesgo y el recorte (clamp) de la alfa del TEV entre etapas: el alfa de la etapa 1 llega a 510 y se envuelve con `&255`.
  - Revisar también `ras` con la alfa del canal cuando la iluminación está apagada.
- **Texturas indirectas:** implementadas en la GPU (`gxgl.js`), sin probar todavía en una escena que las use; el software no las tiene.
- Hecho: mipmaps en la GPU (niveles reales de la memoria), que quitan la "nieve" del mar del menú.
- Hecho: el especular ya no normaliza K cuando la función difusa es "None" (antes salía hasta 10 veces más brillante).
- Hecho: los "rayos" en gaviotas y Mario con gráficas Intel. Las matrices por vértice se leían de una textura y el
  driver de Intel lo hacía mal; ahora van como uniforms y la GPU transforma los vértices en todas las gráficas.
- Hecho: **niebla** en la GPU (BP 0xEE-0xF2: lineal, exp, exp², inversas; perspectiva y ortográfica). Comprobada en el pueblo de RE4. Ajuste de rango (BP 0xE8-0xED) en la 1.2.8.
- **Mipmaps / LOD:** el software solo usa el nivel 0. Hecho en la 1.2.8: el sesgo de LOD en la GPU.
- Hecho en la 1.2.8: **líneas y puntos** y la **Z temprana**. Falta el desplazamiento de coordenadas de textura de
  líneas y puntos (SU_SSIZE bits 18-19).

### 2. Rendimiento
- La CPU emulada ya es lo más caro (`runTimeBudget` con más del 20 % del perfil).
  - Hecho: limitador a velocidad real (`?speed=max` lo quita) y shaders enlazados en segundo plano (`KHR_parallel_shader_compile`). Los tirones al cambiar de escena venían de ahí: unos 250 ms por shader.
  - Hecho: el despachador encadena los bloques ya compilados sin pasar por la recuperación de PC ni la compilación.
    Tabla de funciones por ranura que borra `bus.invalidatePage`, y el reloj se adelanta una vez por cadena.
  - Hecho: en monitores de 120-144 Hz la CPU se trocea como a 60 Hz (rodajas de ~5 ms gastaban mucho en cada frame).
  - Hecho: Brave falsea núcleos y RAM al azar; ya no se usan para elegir el perfil ni la caché de bloques.
  - Hecho: superbloques en el JIT. Un salto condicional sin enlace ya no corta el bloque, y los saltos a una
    instrucción del propio bloque (bucles con varias salidas, atajos) se resuelven dentro de la función.
  - Hecho: el despachador mira el reloj 8 veces menos (performance.now era ~10 % del tiempo).
  - Hecho: más instrucciones en el JIT (fcmpu/fcmpo, fctiw(z), ps_cmp, sraw, operaciones de CR, mcrf, mfmsr,
    lmw/stmw, mfspr/mtspr de GQR/SPRG/SRR/HID2) y lectura rápida de psq_l cuantizado.
  - Hecho: RE4 copia el EFB a 256×196 y lo lee como 256×168; ahora se recorta en la GPU en vez de leerlo a la CPU
    cada frame (era el 13 % del tiempo).
  - Hecho (1.1.0): los decodificadores de vértices procesan el lote entero en un bucle con las bases de los arrays
    fuera (RE4 empuja ~2,2 M vértices/s), y psq_l rápido también desde la caché bloqueada y con tipos cuantizados.
  - Siguiente paso de vértices: un formato compacto en vez de 176 bytes por vértice (`bufferData` ~6,5 % y el
    decodificador ~12 % del perfil de RE4 en juego).
  - Perfil de RE4 en juego (1.2.0, RTX 3050): bloques del JIT + despachador ~45 %, decodificar vértices ~12 %,
    llamadas WebGL ~15 %. Para el 100 % en juego (30 fps) hace falta ~1,6× más: el siguiente gran paso es un JIT a
    WebAssembly (registros en locales, sin pasar por objetos JS) o reducir instrucciones por bloque.
  - Los "12-18 fps" en partida: Sunshine PAL va a 25 fps reales como máximo y RE4 a 30; además, tras cargar
    un estado el JIT tarda unos segundos en calentar. Con los cambios: Sunshine ~100 % estable (24-26 fps).
  - JIT: enlace directo dentro del código compilado, quitar comprobaciones por instrucción y registrar las variables locales de los registros.
  - Revisar `bus.checkEvents` y la temporización.
  - JIT a Wasm integrado (opcional): `?jit=wasm` (todo) o `?jit=mix` (solo bloques con bucles). Registros en locales,
    enlace directo entre bloques del mismo lote (`return_call`), bucles internos como `loop` de Wasm y un único
    despachador que importa la tabla. En Chromium sin ventana: bucle psq +45 % (wasm) / +26 % (mix); árbol de 63
    funciones −20 % (wasm) / igual (mix, no pasa nada a Wasm). Falta medir RE4 enchufado antes de activarlo por defecto.
- WebGL: menos cambios de estado y de `bufferData` por lote; agrupar dibujos con el mismo programa.
- Probar `cpuShare` más alto (0,92) en el perfil "PC potente".
- Estados guardados: guardar también la EFB de la GPU para que el primer frame tras cargar no salga vacío.

### 3. Audio
- Sonido (activo por defecto; `?audio=0` lo quita). Juegos con AX (RE4) y con JAudio (Sunshine):
  - Hecho: el DMA de audio (AI) es un evento temporizado: AIDINT al terminar cada bloque (5 ms con AX) en vez de una
    vez por campo, y la CPU no se salta ese evento al saltar bucles ociosos.
  - Hecho: mezclador AX (dsp.js): ADPCM del DSP, PCM16 y PCM8 desde la ARAM, remuestreo lineal con el ratio de la PB,
    envolvente y volúmenes L/R; escribe la salida en el búfer del comando 0x000E y el DMA la manda al AudioWorklet
    (js/core/audio.js). Si la emulación va lenta, el audio baja de tono en vez de cortarse.
  - Hecho: excepción "FPU no disponible" (0x800) y MSR[FP] apagado al entrar en excepciones. El sistema de GameCube
    guarda los registros FP de cada hilo de forma perezosa en esa excepción; sin ella todos los hilos compartían los
    registros FP y una interrupción a mitad de un cálculo lo estropeaba. En RE4 eso daba infinitos (cosf con el
    argumento sin reducir) y un hilo girando en `while (a >= π) a -= 2π`: la mitad de velocidad, y con el audio a su
    ritmo real pasaba en segundos. También acorta el negro de "Retry" de ~15 s a ~5 s.
  - Hecho: HLE de JAudio (ucode "familia Zelda", deducido trazando el buzón y la RAM de Sunshine). Lotes: 0x01
    preparación (nº de voces, tabla de voces de 0x180 bytes, tabla de coeficientes AFC del juego…), 0x02 búferes de
    salida L/R del bloque (7 frames), y cada frame de 80 muestras llega como un lote de cuenta 0 + 2 palabras
    (máscaras 0x80…0xFF) que se contesta con DSP_SYNC + 0xF355FF00. El mezclador decodifica AFC (9 y 5 bytes) y
    PCM8/16 desde la ARAM con bucle, paso de remuestreo y volúmenes por búfer (o volumen + ángulo).
  - Estados de Sunshine guardados antes de esto no tienen sonido (el driver se quedó esperando otra respuesta):
    hay que arrancar el juego de cero y guardar de nuevo.
  - Pendiente (JAudio): reverberación real (los envíos 0x0DC0/0x0E20 se suman en seco), rampas de volumen,
    otros formatos (sintetizados), y confirmar los campos de la voz con más juegos (Zelda WW, Pikmin).
  - Pendiente: envíos AUX (reverb), surround, actualizaciones de parámetros a mitad de frame (AXPBUPDATE).

### 4. Compatibilidad y calidad
- RE4: al elegir "Retry" hay ~5 s en negro y un tirón de ~2 s al aparecer la escena (probablemente shaders). Alguna vez
  se quedaba esperando el "draw done" del PE; puede que fuera el mismo fallo de la FPU: vigilar.
- Sunshine: el cuadro negro sobre la cabeza de Mario ya no aparece (Intel y RTX, escena y partida).
- Pruebas: ampliar `tests/` con estados guardados de escenas conocidas para comparar imágenes en CI.

## Cómo probar
- Servidor: `python -m http.server 8765` en la raíz.
- Abrir `index.html?iso=ISO/<archivo>.iso&gx=gpu|soft|compare` (y `&vtx=cpu` para transformar en la CPU).
- Pruebas: `npm test` (todas). GitHub Actions (`.github/workflows/ci.yml`) ejecuta las pruebas y el build en cada push y pull request, y falla si el HTML de `build/` no está regenerado.
- Sin ventana: `tests/run-iso.js` prepara la tarjeta igual que la app (formateada y con el flash ID). `CARD=<ruta.raw>` la carga y la guarda al terminar.

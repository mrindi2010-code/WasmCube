# CubeWasm — Emulador Nintendo GameCube (WebGL2 + Wasm)

## Cómo usar (navegador Chromium)

1. Abre `index.html` en Chrome, Brave, Edge o Chromium.
2. Arrastra un ISO/GCM de GameCube o usa "Cargar .ISO / .GCM".
3. Pulsa ▶ PLAY.

Funciona en laptop, Chromebook (Dell 3100, etc.) y cualquier dispositivo con Chromium.

## Qué incluye esta versión

- CPU Gekko (intérprete JS)
- MEM1 24 MB + ARAM 16 MB
- DI (DVD) DMA, VI, PE tokens
- EFB simulado + clear + copy EFB→XFB YUY2
- Fallback XFB cuando VI está programado
- FIFO GX parcial (clear/copy/token/finish + vértices)

## Archivos C++ (opcional / futuro core Wasm)

Los `.cpp` / `.hpp` son stubs del núcleo. El emulador real corre en el JS de `index.html`.
Para compilar el stub Wasm (requiere Emscripten):

```bash
./build_wasm.sh
```

## Lo que todavía falta

- GX completo (XF, TEV, texturas, raster real)
- Audio DSP HLE + AI → Web Audio
- Timing e interrupciones más precisos
- Paired-singles / FPU completo
- Memory Card EXI mínimo

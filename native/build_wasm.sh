#!/usr/bin/env bash
emcc -O3 -msimd128 -std=c++17 \
  gc_bus.cpp gekko_cpu.cpp flipper_gx.cpp \
  -sALLOW_MEMORY_GROWTH=1 \
  -sINITIAL_MEMORY=46137344 \
  -sMAXIMUM_MEMORY=67108864 \
  -o cubewasm_core.js

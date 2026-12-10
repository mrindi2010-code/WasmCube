#include "gc_bus.hpp"
namespace gc {
MemoryBus::MemoryBus() { reset(); }
void MemoryBus::reset() {
  mem1_.fill(0); aram_.fill(0); lc_.fill(0); gx_wgp_.fill(0);
  gx_wgp_pos_ = 0; regs_ = HardwareRegs{};
}
uint8_t MemoryBus::read8(uint32_t a) {
  uint32_t p = a & 0x1FFFFFFFu;
  return p < MEM1_SIZE ? mem1_[p] : 0;
}
uint16_t MemoryBus::read16(uint32_t a) {
  uint32_t p = a & 0x1FFFFFFFu;
  if (p + 1 < MEM1_SIZE) { uint16_t r; std::memcpy(&r, &mem1_[p], 2); return bswap16(r); }
  return 0;
}
uint32_t MemoryBus::read32(uint32_t a) {
  uint32_t p = a & 0x1FFFFFFFu;
  if (p + 3 < MEM1_SIZE) { uint32_t r; std::memcpy(&r, &mem1_[p], 4); return bswap32(r); }
  if ((p & 0xFFFF0000u) == 0x0C002000u) {
    uint32_t idx = (p & 0xFF) >> 1;
    if (idx < regs_.vi.size()) return regs_.vi[idx];
  }
  return 0;
}
void MemoryBus::write8(uint32_t a, uint8_t v) {
  uint32_t p = a & 0x1FFFFFFFu;
  if (p < MEM1_SIZE) mem1_[p] = v;
}
void MemoryBus::write16(uint32_t a, uint16_t v) {
  uint32_t p = a & 0x1FFFFFFFu;
  if (p + 1 < MEM1_SIZE) { uint16_t b = bswap16(v); std::memcpy(&mem1_[p], &b, 2); }
  else if ((p & 0xFFFF0000u) == 0x0C002000u) {
    uint32_t idx = (p & 0xFF) >> 1;
    if (idx < regs_.vi.size()) regs_.vi[idx] = v;
  }
}
void MemoryBus::write32(uint32_t a, uint32_t v) {
  uint32_t p = a & 0x1FFFFFFFu;
  if (p + 3 < MEM1_SIZE) { uint32_t b = bswap32(v); std::memcpy(&mem1_[p], &b, 4); }
  else if (p == 0x0C008000u && gx_wgp_pos_ + 4 <= GX_WGP_SIZE) {
    uint32_t b = bswap32(v); std::memcpy(&gx_wgp_[gx_wgp_pos_], &b, 4); gx_wgp_pos_ += 4;
  } else if ((p & 0xFFFF0000u) == 0x0C002000u) {
    write16(a, v >> 16); write16(a + 2, v & 0xFFFF);
  }
}
}

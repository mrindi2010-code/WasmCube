#pragma once
#include <array>
#include <cstdint>
#include <cstring>
namespace gc {
constexpr uint32_t MEM1_SIZE = 24 * 1024 * 1024;
constexpr uint32_t ARAM_SIZE = 16 * 1024 * 1024;
constexpr uint32_t LC_SIZE   = 16 * 1024;
constexpr uint32_t GX_WGP_SIZE = 512 * 1024;
inline uint16_t bswap16(uint16_t v) { return __builtin_bswap16(v); }
inline uint32_t bswap32(uint32_t v) { return __builtin_bswap32(v); }
struct HardwareRegs {
  std::array<uint16_t, 64> cp{};
  std::array<uint16_t, 32> pe{};
  std::array<uint16_t, 32> dsp{};
  std::array<uint16_t, 128> vi{};
  std::array<uint16_t, 32> mi{};
  uint32_t pi_intsr = 0, pi_intmr = 0;
  uint32_t di_sr = 0, di_mar = 0, di_length = 0, di_cr = 0;
};
class MemoryBus {
public:
  MemoryBus();
  void reset();
  uint8_t  read8 (uint32_t a);
  uint16_t read16(uint32_t a);
  uint32_t read32(uint32_t a);
  void write8 (uint32_t a, uint8_t  v);
  void write16(uint32_t a, uint16_t v);
  void write32(uint32_t a, uint32_t v);
  uint8_t* mem1_ptr()   { return mem1_.data(); }
  uint8_t* gx_wgp_ptr() { return gx_wgp_.data(); }
  uint32_t gx_wgp_count() const { return gx_wgp_pos_; }
  void gx_wgp_reset() { gx_wgp_pos_ = 0; }
  const HardwareRegs& regs() const { return regs_; }
  HardwareRegs& regs_mut() { return regs_; }
private:
  std::array<uint8_t, MEM1_SIZE>   mem1_{};
  std::array<uint8_t, ARAM_SIZE>   aram_{};
  std::array<uint8_t, LC_SIZE>     lc_{};
  std::array<uint8_t, GX_WGP_SIZE> gx_wgp_{};
  uint32_t gx_wgp_pos_ = 0;
  HardwareRegs regs_{};
};
}

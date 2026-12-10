#pragma once
#include "gc_bus.hpp"
#include <array>
#include <vector>
namespace gc {
struct GxVertex { float x=0,y=0,z=0,r=1,g=1,b=1,a=1; };
class FlipperGX {
public:
  explicit FlipperGX(MemoryBus& bus);
  void reset();
  void process_wgp_fifo();
  uint32_t get_active_xfb_phys() const;
  void clear_efb(float r, float g, float b, float a);
  void copy_efb_to_xfb(uint32_t xfb_phys);
private:
  MemoryBus& bus_;
  std::array<uint32_t, 8> vcd_lo_{};
  std::vector<GxVertex> vertices_;
  std::array<uint8_t, 640 * 528 * 4> efb_{};
  float clear_r_ = 0, clear_g_ = 0, clear_b_ = 0, clear_a_ = 1;
};
}

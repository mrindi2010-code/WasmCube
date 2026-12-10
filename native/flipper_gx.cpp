#include "flipper_gx.hpp"
namespace gc {
FlipperGX::FlipperGX(MemoryBus& bus) : bus_(bus) { reset(); }
void FlipperGX::reset() {
  vcd_lo_.fill(0); vertices_.clear(); efb_.fill(0);
  clear_r_ = clear_g_ = clear_b_ = 0; clear_a_ = 1;
}
uint32_t FlipperGX::get_active_xfb_phys() const {
  uint32_t hi = bus_.regs().vi[0x1C >> 1];
  uint32_t lo = bus_.regs().vi[0x1E >> 1];
  uint32_t a = ((hi & 0x0FFFu) << 16) | lo;
  if (hi & 0x1000u) a <<= 5;
  a &= 0x01FFFFFFu;
  return (a > 0 && a + 640 * 480 * 2 <= MEM1_SIZE) ? a : 0;
}
void FlipperGX::clear_efb(float r, float g, float b, float a) {
  clear_r_ = r; clear_g_ = g; clear_b_ = b; clear_a_ = a;
  uint8_t R = uint8_t(r * 255), G = uint8_t(g * 255), B = uint8_t(b * 255), A = uint8_t(a * 255);
  for (size_t i = 0; i < efb_.size(); i += 4) { efb_[i]=R; efb_[i+1]=G; efb_[i+2]=B; efb_[i+3]=A; }
}
void FlipperGX::copy_efb_to_xfb(uint32_t xfb_phys) {
  if (xfb_phys == 0 || xfb_phys + 640 * 480 * 2 > MEM1_SIZE) return;
  uint8_t* m = bus_.mem1_ptr();
  for (int y = 0; y < 480; ++y) {
    for (int x = 0; x < 640; x += 2) {
      size_t i0 = (size_t)(y * 640 + x) * 4;
      float r0 = efb_[i0]/255.f, g0 = efb_[i0+1]/255.f, b0 = efb_[i0+2]/255.f;
      int Y0 = int(0.299f*r0 + 0.587f*g0 + 0.114f*b0);
      int U  = int(-0.169f*r0 - 0.331f*g0 + 0.500f*b0 + 128);
      int V  = int( 0.500f*r0 - 0.419f*g0 - 0.081f*b0 + 128);
      Y0 = Y0 < 16 ? 16 : (Y0 > 235 ? 235 : Y0);
      U  = U  < 16 ? 16 : (U  > 240 ? 240 : U);
      V  = V  < 16 ? 16 : (V  > 240 ? 240 : V);
      int Y1 = Y0;
      if (x + 1 < 640) {
        size_t i1 = (size_t)(y * 640 + x + 1) * 4;
        float r1 = efb_[i1]/255.f, g1 = efb_[i1+1]/255.f, b1 = efb_[i1+2]/255.f;
        Y1 = int(0.299f*r1 + 0.587f*g1 + 0.114f*b1);
        Y1 = Y1 < 16 ? 16 : (Y1 > 235 ? 235 : Y1);
      }
      size_t d = xfb_phys + (size_t)(y * 640 + x) * 2;
      m[d] = uint8_t(Y0); m[d+1] = uint8_t(U); m[d+2] = uint8_t(Y1); m[d+3] = uint8_t(V);
    }
  }
}
void FlipperGX::process_wgp_fifo() { bus_.gx_wgp_reset(); }
}

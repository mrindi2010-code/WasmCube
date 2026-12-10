#pragma once
#include "gc_bus.hpp"
#include <array>
#include <string>
#include <unordered_map>
#include <vector>
namespace gc {
struct DecodedInsn {
  uint32_t pc=0, raw=0;
  uint8_t op=0, rd=0, ra=0, rb=0;
  uint16_t xo=0;
  int32_t simm=0;
  bool rc=false, lk=false, aa=false;
};
struct BasicBlock {
  uint32_t start_pc=0;
  std::vector<DecodedInsn> insns;
};
class GekkoCPU {
public:
  explicit GekkoCPU(MemoryBus& bus);
  void reset(uint32_t ep);
  uint32_t step_block();
  uint32_t step_instruction();
  std::array<uint32_t, 32> gpr{};
  std::array<double, 32> fpr{};
  uint32_t pc=0, npc=0, lr=0, ctr=0, cr=0, xer=0, msr=0x2030u;
  uint64_t tb=0, total_insns=0;
  bool halted=false;
  std::string halt_reason;
private:
  MemoryBus& bus_;
  std::unordered_map<uint32_t, BasicBlock> cache_;
  DecodedInsn decode(uint32_t addr, uint32_t raw);
  void exec(const DecodedInsn& i);
};
}

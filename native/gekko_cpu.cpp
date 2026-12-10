#include "gekko_cpu.hpp"
namespace gc {
GekkoCPU::GekkoCPU(MemoryBus& bus) : bus_(bus) { reset(0x80000000u); }
void GekkoCPU::reset(uint32_t ep) {
  gpr.fill(0); fpr.fill(0); gpr[1]=0x817FE000u;
  pc=ep; npc=ep+4; lr=ctr=cr=xer=0; msr=0x2030u;
  tb=total_insns=0; halted=false; halt_reason.clear(); cache_.clear();
}
DecodedInsn GekkoCPU::decode(uint32_t addr, uint32_t raw) {
  DecodedInsn d; d.pc=addr; d.raw=raw;
  d.op=raw>>26; d.rd=(raw>>21)&31; d.ra=(raw>>16)&31; d.rb=(raw>>11)&31;
  d.xo=(raw>>1)&0x3FF; d.simm=int16_t(raw&0xFFFF);
  d.rc=raw&1; d.lk=raw&1; d.aa=(raw>>1)&1;
  return d;
}
void GekkoCPU::exec(const DecodedInsn& i) {
  total_insns++; pc=npc; npc+=4;
}
uint32_t GekkoCPU::step_instruction() {
  if (halted) return pc;
  exec(decode(pc, bus_.read32(pc)));
  return pc;
}
uint32_t GekkoCPU::step_block() {
  if (halted) return pc;
  for (int n=0; n<32 && !halted; n++) step_instruction();
  return pc;
}
}

// docs/specs/05-emitter.md §4–§7 — lowering of iterators and for-in property-name lists.
// An opcode family of lowerInstruction (src/emit/lower.ts): returns UNHANDLED
// when the opcode is not its own, so the dispatcher tries the next family.
import type { Instruction } from "../disasm/decode.ts";
import type { Stmt } from "./ast.ts";
import { assign, bin, call, id, lit, member, num, UNDEF } from "./ast.ts";
import { SCRATCH } from "./names.ts";
import type { LoweringContext } from "./lower-core.ts";
import { prop, R, RG, setReg, V, UNHANDLED } from "./lower-core.ts";
import type { BlockPlan } from "./lower-plan.ts";

export function lowerIteration(f: LoweringContext, insn: Instruction, _index: number, _plan: BlockPlan, out: Stmt[]): void | typeof UNHANDLED {
  const name = insn.name;
  // --- iteration ------------------------------------------------------------
  switch (name) {
    case "IteratorBegin": {
      f.useHelper("__hbc_iterBegin");
      f.needScratch();
      out.push(assign(id(SCRATCH), call(id("__hbc_iterBegin"), [RG(insn, 1)])));
      setReg(out, V(insn, 0), member(id(SCRATCH), num(0), true));
      // The VM writes operand 1 (source/next) first and the iterator last
      // ("in case it is the same register"); from HBC 98 hermesc emits
      // `IteratorBegin rN, rN` when the next method is dead (`var [] = it`),
      // so the iterator must be what survives. Fixture 1155.
      if (V(insn, 1) !== V(insn, 0)) setReg(out, V(insn, 1), member(id(SCRATCH), num(1), true));
      return;
    }
    case "IteratorNext": {
      f.useHelper("__hbc_iterNext");
      f.needScratch();
      out.push(assign(id(SCRATCH), call(id("__hbc_iterNext"), [RG(insn, 1), RG(insn, 2)])));
      setReg(out, V(insn, 0), member(id(SCRATCH), num(0), true));
      // If dst == iterator, keep the value (operand 0), as the HBC 99 VM does:
      // caseIteratorNext (Interpreter-slowpaths.cpp, vendored src-99) writes
      // the iterator/index (O2) first and the value (O1) last on every path,
      // "in case it is the same register as O2REG". The src-94/src-96 VMs
      // wrote the value first and the index second on the array path, so
      // there the index would survive. No hermesc we ship (v96/v98/v99, -O,
      // -O0, -Og over ~24 destructure/for-of/spread shapes) emits this alias:
      // the iterator stays live for the IteratorClose check or the loop back
      // edge. The aliases it does emit are dst == source/next (operand 2), which
      // the SCRATCH call already reads before any write. So this guard is
      // defensive; it follows the newest VM.
      if (V(insn, 1) !== V(insn, 0)) setReg(out, V(insn, 1), member(id(SCRATCH), num(1), true));
      return;
    }
    case "IteratorClose":
      f.useHelper("__hbc_iterClose");
      out.push({ k: "expr", expr: call(id("__hbc_iterClose"), [RG(insn, 0), lit(V(insn, 1) !== 0 ? "true" : "false")]) });
      return;
    case "GetPNameList": {
      f.useHelper("__hbc_pnames");
      setReg(out, V(insn, 0), call(id("__hbc_pnames"), [RG(insn, 1)]));
      setReg(out, V(insn, 2), num(0));
      setReg(out, V(insn, 3), { k: "cond", test: bin("===", R(V(insn, 0)), UNDEF), then: num(0), else: prop(R(V(insn, 0)), "length") });
      return;
    }
    case "GetNextPName": {
      f.useHelper("__hbc_nextPName");
      f.needScratch();
      out.push(assign(id(SCRATCH), call(id("__hbc_nextPName"), [RG(insn, 1), RG(insn, 2), RG(insn, 3)])));
      setReg(out, V(insn, 0), member(id(SCRATCH), num(0), true));
      setReg(out, V(insn, 3), member(id(SCRATCH), num(1), true));
      return;
    }
  }
  return UNHANDLED;
}

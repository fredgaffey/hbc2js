// docs/specs/05-emitter.md §4–§7 — lowering of object and array literals, buffers, CreateRegExp.
// An opcode family of lowerInstruction (src/emit/lower.ts): returns UNHANDLED
// when the opcode is not its own, so the dispatcher tries the next family.
import type { Instruction } from "../disasm/decode.ts";
import type { Stmt } from "./ast.ts";
import { assign, call, id, newObjectParent, num } from "./ast.ts";
import { arrayFromBuffer, objectFromBuffers, objectKeys, regExpExpr } from "./literals.ts";
import type { LoweringContext } from "./lower-core.ts";
import { failAt, prop, R, RG, setReg, V, UNHANDLED } from "./lower-core.ts";
import { regWrittenOnlyBy } from "./lower-regs.ts";
import type { BlockPlan } from "./lower-plan.ts";

export function lowerObjects(f: LoweringContext, insn: Instruction, index: number, plan: BlockPlan, out: Stmt[]): void | typeof UNHANDLED {
  const name = insn.name;
  // --- objects and arrays ---------------------------------------------------
  switch (name) {
    case "NewObject":
      return setReg(out, V(insn, 0), { k: "object", props: [] });
    case "NewObjectWithParent": {
      const p = RG(insn, 1);
      // A function parent is an object too (fnparent-1214, constructs/1043).
      return setReg(out, V(insn, 0), call(prop(id("Object"), "create"), [newObjectParent(p)]));
    }
    case "NewArray":
    case "NewFastArray":
      // `fromNewArray`: an intrinsic allocation, not a construct call on
      // `globalThis.Array` (docs/specs/passes/27-iife-reconstruct.md 9.1 F1).
      return setReg(out, V(insn, 0), { k: "new", callee: id("Array"), args: [num(V(insn, 1))], fromNewArray: true });
    case "NewArrayWithBuffer":
    case "NewArrayWithBufferLong": {
      const sizeHint = V(insn, 1);
      const count = V(insn, 2);
      const array = arrayFromBuffer(f.mod, V(insn, 3), count);
      setReg(out, V(insn, 0), array);
      if (sizeHint > count) out.push(assign(prop(R(V(insn, 0)), "length"), num(sizeHint)));
      return;
    }
    case "NewObjectWithBuffer":
    case "NewObjectWithBufferLong": {
      if (insn.operands.length === 5) {
        // v<=96: (dest, sizeHint, numProps, keyBufferIdx, valueBufferIdx)
        const keys = objectKeys(f.mod, V(insn, 3), V(insn, 2), f.fn.index, insn.offset);
        return setReg(out, V(insn, 0), objectFromBuffers(f.mod, keys, V(insn, 4), f.fn.index, insn.offset));
      }
      // v>=97: (dest, shapeTableIdx, valueBufferOffset)
      const shape = f.mod.shapes[V(insn, 1)];
      if (shape === undefined) return failAt(f, insn, `shape index ${V(insn, 1)} out of range`);
      const keys = objectKeys(f.mod, shape.keyBufferOffset, shape.numProps, f.fn.index, insn.offset);
      return setReg(out, V(insn, 0), objectFromBuffers(f.mod, keys, V(insn, 2), f.fn.index, insn.offset));
    }
    case "NewObjectWithBufferAndParent": {
      const shape = f.mod.shapes[V(insn, 2)];
      if (shape === undefined) return failAt(f, insn, `shape index ${V(insn, 2)} out of range`);
      const keys = objectKeys(f.mod, shape.keyBufferOffset, shape.numProps, f.fn.index, insn.offset);
      const literalObj = objectFromBuffers(f.mod, keys, V(insn, 3), f.fn.index, insn.offset);
      // The literal with the parent as a plain `__proto__:` entry: the keys
      // are defines, as the VM's are. `Object.assign(Object.create(p), ...)`
      // was a [[Set]] per key, running the parent's setters (an own
      // "__proto__" key: adversarial-1110, constructs/351; any key the parent
      // has a setter or getter-only accessor for: hunt5-1214, constructs/1040)
      // and throwing on a primitive parent the VM maps to Object.prototype.
      // A class constructor's field-seeded allocation (parent read as
      // `<x>.prototype`) keeps the Object.assign spelling ctor-this rewrites
      // into `this` + fields (spec 26 section 6).
      const ctorSeed = regWrittenOnlyBy(f, plan, index, V(insn, 1), (ins) => ins.name.startsWith("GetById") && f.mod.strings.get(V(ins, ins.operands.length - 1)) === "prototype");
      if (literalObj.k === "object" && (!ctorSeed || keys.includes("__proto__"))) {
        return setReg(out, V(insn, 0), { k: "object", props: [{ key: "__proto__", computed: false, value: RG(insn, 1) }, ...literalObj.props] });
      }
      return setReg(out, V(insn, 0), call(prop(id("Object"), "assign"), [call(prop(id("Object"), "create"), [RG(insn, 1)]), literalObj]));
    }
    case "CreateRegExp":
      return setReg(out, V(insn, 0), regExpExpr(f.mod, V(insn, 1), V(insn, 2)));
  }
  return UNHANDLED;
}

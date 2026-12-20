// docs/specs/05-emitter.md §4–§7 — lowering of calls, construction and the `new` triple.
// An opcode family of lowerInstruction (src/emit/lower.ts): returns UNHANDLED
// when the opcode is not its own, so the dispatcher tries the next family.
import type { Instruction } from "../disasm/decode.ts";
import { writtenRegisters } from "../cfg/reg-effects.ts";
import type { Expr, Stmt } from "./ast.ts";
import { assign, bin, call, id, isObjectTest, UNDEF } from "./ast.ts";
import { resolveBuiltin } from "./builtins.ts";
import { fnName, SCRATCH } from "./names.ts";
import type { LoweringContext } from "./lower-core.ts";
import { applyCall, GETBYID, prop, R, RG, setReg, V, UNHANDLED } from "./lower-core.ts";
import type { BlockPlan } from "./lower-plan.ts";
import { CALL_N } from "./lower-plan.ts";

/** Registers holding the arguments of a frame-based call, `arg[0]` = `this`. */

export function frameArgs(f: LoweringContext, argCount: number): Expr[] {
  const out: Expr[] = [];
  for (let i = 0; i < argCount; i++) out.push(R(f.argBase - i));
  return out;
}

/**
 * A bare `Construct` whose frame `this` is the optimiser's own allocation:
 * `GetById rP, callee, "prototype"; NewObjectWithParent rT, rP; Mov…` into the
 * `this` slot, all in this block, the stand-in read by nothing but those `Mov`s
 * and the callee unchanged since its prototype was read. Returns the registers
 * that hold the stand-in at the `Construct` (the `this` slot first), else null.
 */
function prebuiltThisAliases(f: LoweringContext, ins: readonly Instruction[], index: number, calleeReg: number): number[] | null {
  const writtenSince = new Set<number>();
  const chain = new Set<number>();
  const holders: number[] = [];
  let want = f.argBase;
  let proto: number | null = null;
  for (let j = index - 1; j >= 0; j--) {
    const c = ins[j]!;
    const w = writtenRegisters(c);
    if (proto !== null) {
      if (w.includes(proto)) {
        if (!GETBYID.test(c.name) || c.name.startsWith("Try") || V(c, 0) !== proto || V(c, 1) !== calleeReg) return null;
        if (writtenSince.has(calleeReg) || f.mod.strings.get(V(c, 3)) !== "prototype") return null;
        return holders;
      }
      if (c.operands.some((o, k) => o.role === "reg" && k > 0 && chain.has(o.value))) return null;
      for (const r of w) writtenSince.add(r);
      continue;
    }
    if (w.includes(want)) {
      if (!writtenSince.has(want)) holders.push(want);
      chain.add(want);
      if ((c.name === "Mov" || c.name === "MovLong") && V(c, 0) === want) {
        want = V(c, 1);
      } else if (c.name === "NewObjectWithParent" && V(c, 0) === want) {
        proto = V(c, 1);
      } else {
        return null;
      }
      for (const r of w) writtenSince.add(r);
      continue;
    }
    // The stand-in must not escape before the constructor runs on it.
    if (c.operands.some((o, k) => o.role === "reg" && k > 0 && (chain.has(o.value) || o.value === want))) return null;
    for (const r of w) writtenSince.add(r);
  }
  return null;
}

export function lowerNewSite(f: LoweringContext, insn: Instruction, index: number, plan: BlockPlan, out: Stmt[]): void | typeof UNHANDLED {
  const newSite = plan.newSites.get(index);
  if (newSite !== undefined) {
    const args = frameArgs(f, newSite.argCount).slice(1);
    if (newSite.newTargetReg !== null) {
      out.push(assign(R(V(insn, 0)), call(prop(id("Reflect"), "construct"), [R(newSite.calleeReg), { k: "array", elements: args }, R(newSite.newTargetReg)])));
      return;
    }
    out.push(assign(R(V(insn, 0)), { k: "new", callee: R(newSite.calleeReg), args }));
    return;
  }
  return UNHANDLED;
}

export function lowerCalls(f: LoweringContext, insn: Instruction, index: number, plan: BlockPlan, out: Stmt[]): void | typeof UNHANDLED {
  const name = insn.name;
  // --- calls ----------------------------------------------------------------
  if (CALL_N.has(name)) {
    const dst = V(insn, 0);
    const args: Expr[] = [];
    for (let i = 2; i < insn.operands.length; i++) args.push(RG(insn, i));
    const fast = plan.methodCalls.get(index);
    if (fast !== undefined) {
      const method = f.mod.strings.get(Number(fast.name));
      return setReg(out, dst, call(prop(R(fast.objReg), method), args.slice(1)));
    }
    const general = applyCall(RG(insn, 1), args);
    return setReg(out, dst, plan.unfusedReads.has(index) && general.k === "call" ? { ...general, methodRead: true } : general);
  }
  switch (name) {
    case "Call":
    case "CallLong": {
      const args = frameArgs(f, V(insn, 2));
      return setReg(out, V(insn, 0), applyCall(RG(insn, 1), args));
    }
    case "CallDirect":
    case "CallDirectLongIndex": {
      const args = frameArgs(f, V(insn, 1));
      return setReg(out, V(insn, 0), applyCall(id(fnName(V(insn, 2))), args));
    }
    case "Construct":
    case "ConstructLong": {
      // A bare `Construct` outside a recognised triple: hermesc does not emit
      // one today, but hand-written or obfuscated bytecode might (§7.5).
      const args = frameArgs(f, V(insn, 2)).slice(1);
      const prebuilt = prebuiltThisAliases(f, plan.instructions, index, V(insn, 1));
      if (prebuilt !== null) {
        // v98's optimiser allocates `this` itself (`NewObjectWithParent` of
        // the known callee's prototype) and, having proved the constructor
        // returns no object, keeps that register with no `SelectObject`.
        // `Construct` runs the callee ON that object, so `Reflect.construct`
        // (a fresh allocation) would leave the caller an empty object --
        // export-boot L4 B2, React's FiberRootNode (fixture
        // 410-construct-prebuilt-this). `new` is the same object here: it
        // allocates from the same prototype and, the constructor returning no
        // object, yields it; every register still holding the stand-in takes it.
        const [first, ...rest] = prebuilt;
        out.push(assign(R(first!), { k: "new", callee: RG(insn, 1), args }));
        for (const r of rest) out.push(assign(R(r), R(first!)));
        if (!prebuilt.includes(V(insn, 0))) out.push(assign(R(V(insn, 0)), UNDEF));
        return;
      }
      return setReg(out, V(insn, 0), call(prop(id("Reflect"), "construct"), [RG(insn, 1), { k: "array", elements: args }]));
    }
    case "CallWithNewTarget":
    case "CallWithNewTargetLong": {
      const argCount = V(insn, 3);
      const args = frameArgs(f, argCount).slice(1);
      return setReg(out, V(insn, 0), call(prop(id("Reflect"), "construct"), [RG(insn, 1), { k: "array", elements: args }, RG(insn, 2)]));
    }
    case "CallBuiltin":
    case "CallBuiltinLong": {
      const number = V(insn, 1);
      const def = f.builtins.builtins[number];
      const argCount = V(insn, 2);
      // arg[0] is the `this` slot, which the VM overwrites with `undefined`
      // before entering a builtin, so the real arguments start at arg[1].
      const args = frameArgs(f, argCount).slice(1);
      if (def?.name === "exponentiationOperator") return setReg(out, V(insn, 0), bin("**", args[0]!, args[1]!));
      const target = resolveBuiltin(def, number, f.fn.index, insn.offset);
      if (target.helper !== null) f.useHelper(target.helper);
      // Two intrinsics operate on the *caller's* arguments, which a helper
      // cannot reach on its own, so the emitter passes them explicitly.
      if (def?.name === "copyRestArgs" || def?.name === "applyArguments") return setReg(out, V(insn, 0), call(target.callee, [f.argsExpr, ...args]));
      return setReg(out, V(insn, 0), call(target.callee, args));
    }
    case "GetBuiltinClosure": {
      const number = V(insn, 1);
      const def = f.builtins.builtins[number];
      const target = resolveBuiltin(def, number, f.fn.index, insn.offset);
      if (target.helper !== null) f.useHelper(target.helper);
      return setReg(out, V(insn, 0), target.callee);
    }
    case "DirectEval":
      return setReg(out, V(insn, 0), call(id("eval"), [RG(insn, 1)]));
  }

  // --- the `new` triple -----------------------------------------------------
  if (name === "SelectObject") {
    const resultReg = plan.selectObjects.get(index);
    if (resultReg !== undefined) return setReg(out, V(insn, 0), R(resultReg));
    // Unpaired (a `Construct` whose triple straddles a boundary this pass could
    // not close). §7.5 makes this loud; it is lowered rather than skipped,
    // because `SelectObject` has an exact JS form —
    // "Arg1 = isObject(Arg3) ? Arg3 : Arg2" -- the Type-is-Object test, never
    // `instanceof Object` (false for a null-prototype object; fixture 1200).
    f.diagnostic({ severity: "warn", code: "W_UNPAIRED_NEW", message: `SelectObject at offset ${insn.offset} is not part of a recognised \`new\` triple; lowering it directly`, context: { functionIndex: f.fn.index, offset: insn.offset } });
    const result = RG(insn, 2);
    return setReg(out, V(insn, 0), { k: "cond", test: isObjectTest(result), then: result, else: RG(insn, 1) });
  }
  if (name === "CreateThisForSuper") {
    // "Some closures are responsible for making their own `this`, so in these
    // cases this instruction will simply return undefined." A derived
    // constructor's `this` comes from the super call, so outside a recognised
    // triple that is exactly the case — measured on 33-class-inheritance-super
    // v99 function #7 (`class Puppy extends Dog {}`'s implicit constructor,
    // which forwards through `applyArguments`).
    return setReg(out, V(insn, 0), UNDEF);
  }
  if (name === "CreateThis" || name === "CreateThisForNew") {
    f.diagnostic({ severity: "warn", code: "W_UNPAIRED_NEW", message: `${name} at offset ${insn.offset} is not part of a recognised \`new\` triple; lowering it directly`, context: { functionIndex: f.fn.index, offset: insn.offset } });
    // OrdinaryCreateFromConstructor: allocate from the constructor's prototype,
    // falling back to Object.prototype when it is not an object.
    // The object test is Type-is-Object, never `instanceof Object` (fixture
    // 1200). CreateThis's operand is already the prototype register
    // (`isObjectTest`). CreateThisForNew reads `<closure>.prototype` once, as
    // the VM does: `Object(__t = r.prototype) === __t ? __t : Object.prototype`
    // (`Object(p) === p` is Type-is-Object). Not observable today -- hermesc
    // emits the unpaired form only for an inlined `new` of a closure whose
    // `prototype` is a non-configurable data property -- but a Proxy or
    // accessor `prototype` would see one read, not three.
    let test: Expr;
    let proto: Expr;
    if (name === "CreateThis") {
      proto = RG(insn, 1);
      test = isObjectTest(proto);
    } else {
      f.needScratch();
      proto = id(SCRATCH);
      test = bin("===", call(id("Object"), [{ k: "assign", target: id(SCRATCH), value: prop(RG(insn, 1), "prototype") }]), proto);
    }
    return setReg(out, V(insn, 0), call(prop(id("Object"), "create"), [{ k: "cond", test, then: proto, else: prop(id("Object"), "prototype") }]));
  }
  return UNHANDLED;
}

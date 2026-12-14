// docs/specs/05-emitter.md §4–§7 — per-instruction lowering.
//
// EM-05: every opcode encountered has a lowering; an unknown one is
// E_EMIT_UNSUPPORTED naming it. An instruction is never silently skipped.
import type { Instruction } from "../disasm/decode.ts";
import { isEnvCreate } from "../cfg/env-graph.ts";
import { writtenRegisters } from "../cfg/reg-effects.ts";
import type { Expr, Stmt } from "./ast.ts";
import { assign, bin, call, envId, id, isObjectTest, lit, member, num, un, UNDEF } from "./ast.ts";
import { resolveBuiltin } from "./builtins.ts";
import { EXC_VALUE, envSlot, envViewHandle, fnName, GEN_DONE, GEN_IS_RETURN, GEN_SENT, GEN_STATE, quote, SCRATCH } from "./names.ts";
import type { LoweringContext } from "./lower-core.ts";
import { applyCall, argsSource, coerceThis, defineProperty, failAt, GETBYID, hasOwn, isTreeTerminator, NO_OP, prop, R, RG, setReg, V, UNHANDLED } from "./lower-core.ts";
import type { BlockPlan } from "./lower-plan.ts";
import { CALL_N } from "./lower-plan.ts";
import { lowerValues } from "./lower-values.ts";
import { lowerProps } from "./lower-props.ts";
import { lowerObjects } from "./lower-objects.ts";

// Public names of the base layer, re-exported so callers outside emit/ (and
// tests) keep importing them from lower.ts.
export type { LoweringTables, LoweringContext } from "./lower-core.ts";
export { prop } from "./lower-core.ts";
export type { RegWriterIndex } from "./lower-regs.ts";
export { buildRegWriterIndex, regWrittenOnlyByIndexed } from "./lower-regs.ts";
export type { NewSite, BlockPlan } from "./lower-plan.ts";
export { planBlock } from "./lower-plan.ts";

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

// ---------------------------------------------------------------------------

/**
 * The operand index that holds a nested function id, per closure-creating
 * opcode — the same operands the `CreateClosure`/`CreateGenerator`/class cases
 * below read. Exported so `emit/index.ts` can find, without duplicating the
 * table, *where* in a function a nested closure is created: a closure that
 * captures a loop-local environment is emitted inline at exactly that site, so
 * the site is an access to that environment's slot declarations.
 */
const CLOSURE_FN_OPERAND: ReadonlyMap<string, number> = new Map([
  ["CreateClosure", 2],
  ["CreateClosureLongIndex", 2],
  ["CreateGeneratorClosure", 2],
  ["CreateGeneratorClosureLongIndex", 2],
  ["CreateAsyncClosure", 2],
  ["CreateAsyncClosureLongIndex", 2],
  ["CreateGenerator", 2],
  ["CreateGeneratorLongIndex", 2],
  ["CreateBaseClass", 3],
  ["CreateBaseClassLongIndex", 3],
  ["CreateDerivedClass", 4],
  ["CreateDerivedClassLongIndex", 4],
]);

/** The nested function this instruction creates a closure/class for, if any. */
/** A class constructor at its `Create*Class` site: the function expression
 *  when spec 27 section 12 inlines it (a site that runs more than once per
 *  activation must make a fresh constructor each time, fixture 1080), else
 *  the hoisted declaration's name. */
function classCtorExpr(f: LoweringContext, fnId: number, offset: number): Expr {
  const inline = f.inlineClosure(fnId);
  if (inline !== undefined && inline.k === "func") return { k: "func", name: inline.name, params: inline.params, body: inline.body };
  return id(f.closureName(fnId, offset));
}

export function closureFunctionId(insn: Instruction): number | undefined {
  const i = CLOSURE_FN_OPERAND.get(insn.name);
  if (i === undefined) return undefined;
  return insn.operands[i]?.value;
}

const STORE_ENV_VALUE: ReadonlySet<string> = new Set(["StoreToEnvironment", "StoreToEnvironmentL", "StoreNPToEnvironment", "StoreNPToEnvironmentL"]);
const envHandleMovedCache = new WeakMap<readonly Instruction[], ReadonlySet<number>>();
/** Offsets of environment creates whose handle register is read as a *value*
 *  (the stored operand of a Store*ToEnvironment, or the source of a Mov) before
 *  anything else writes that register, scanning forward in instruction order.
 *  The generator spill sits right after its create; a register merely reused
 *  later for ordinary values does not qualify. */
function envHandleMovedAsValue(ins: readonly Instruction[]): ReadonlySet<number> {
  let s = envHandleMovedCache.get(ins);
  if (s !== undefined) return s;
  const moved = new Set<number>();
  for (let i = 0; i < ins.length; i++) {
    const c = ins[i]!;
    if (!isEnvCreate(c.name)) continue;
    const r = c.operands[0]?.value;
    if (r === undefined) continue;
    for (let j = i + 1; j < ins.length; j++) {
      const x = ins[j]!;
      const src = STORE_ENV_VALUE.has(x.name) ? x.operands[2] : x.name === "Mov" || x.name === "MovLong" ? x.operands[1] : undefined;
      if (src !== undefined && src.role === "reg" && src.value === r) { moved.add(c.offset); break; }
      if (writtenRegisters(x).includes(r)) break;
    }
  }
  envHandleMovedCache.set(ins, (s = moved));
  return s;
}

/** S6: a copy's remap target that is read through a runtime view. */
function viewReadExpr(f: LoweringContext, env: number): Expr | undefined {
  const v = f.envViewRead(env);
  if (v === undefined) return undefined;
  if (v.levels === 0) return id(envViewHandle(v.handle));
  f.useHelper("__hbc_env_up");
  return call(id("__hbc_env_up"), [id(envViewHandle(v.handle)), num(v.levels)]);
}
function unresolvedEnvMarker(f: LoweringContext, insn: Instruction, kind: "load" | "store", slot: number): Expr {
  f.useHelper("__hbc_unresolved_env");
  return call(id("__hbc_unresolved_env"), [lit(JSON.stringify(kind)), num(f.fn.index), num(insn.offset), num(slot)]);
}

export function lowerInstruction(f: LoweringContext, insn: Instruction, index: number, plan: BlockPlan, out: Stmt[]): void {
  const name = insn.name;
  if (plan.consumed.has(index)) return;
  if (NO_OP.has(name)) return;
  if (isTreeTerminator(insn)) return;
  if (isEnvCreate(name)) {
    // §6: a lexical environment has no runtime object. The one thing that *is*
    // emitted is the slot declaration for an environment created inside a loop:
    // there each execution needs its own binding (Hermes allocates a fresh
    // record per iteration), and a `let` in the loop body's own block scope is
    // exactly that. A declaration at the top of the function would make every
    // iteration's closures share one variable — measured on
    // 17-closure-loop-var v99, where the IIFE-captured `var i` prints 2,2,2
    // instead of 0,1,2.
    const slots = f.loopLocalSlotsAt(insn.offset);
    if (slots !== undefined && slots.length > 0) out.push({ k: "decl", kind: "let", names: [...slots] });
    // Sweep 2026-11-29 (`:copy` env spill, fixture 504): a generator body spills
    // a scope's environment handle into its state environment
    // (`CreateTopLevelEnvironment r9, 2; StoreToEnvironment r1, 1, r9`). The
    // handle has no runtime value (every access through it, including after the
    // reload, is resolved statically), but leaving the register unwritten made
    // the spill read an unwritten `r9`. Written `undefined`, as GetEnvironment's
    // handle is, and only where the handle is moved or stored as a value.
    if (envHandleMovedAsValue(f.fn.instructions).has(insn.offset)) out.push(assign(R(V(insn, 0)), UNDEF));
    // S6: an environment created over a closure-environment view keeps the
    // view for the per-site copies that read the environments above it.
    const vp = f.envViewOp(insn);
    if (vp?.k === "view-parent") out.push(assign(id(envViewHandle(vp.node)), RG(insn, 1)));
    return;
  }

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

  if (lowerValues(f, insn, index, plan, out) !== UNHANDLED) return;
  if (lowerProps(f, insn, index, plan, out) !== UNHANDLED) return;
  if (lowerObjects(f, insn, index, plan, out) !== UNHANDLED) return;

  // --- environment ----------------------------------------------------------
  // `resolveEnv` returns null only under `--lenient-env` (review M4-H2); the
  // default is still spec 03 §6.4's R3 refusal. The marker throws when reached,
  // so an unknown environment can never be read as `undefined`.
  /** S6: a copy's remap target that is read through a runtime view. */
  switch (name) {
    case "LoadFromEnvironment":
    case "LoadFromEnvironmentL": {
      const view = f.envViewOp(insn);
      if (view !== undefined) {
        f.useHelper("__hbc_env_load");
        return setReg(out, V(insn, 0), call(id("__hbc_env_load"), [RG(insn, 1), num(V(insn, 2))]));
      }
      const env = f.resolveEnv(insn);
      const through = env === null ? undefined : viewReadExpr(f, env);
      if (through !== undefined) {
        f.useHelper("__hbc_env_load");
        return setReg(out, V(insn, 0), call(id("__hbc_env_load"), [through, num(V(insn, 2))]));
      }
      return setReg(out, V(insn, 0), env === null ? unresolvedEnvMarker(f, insn, "load", V(insn, 2)) : envId(envSlot(env, V(insn, 2))));
    }
    case "StoreToEnvironment":
    case "StoreToEnvironmentL":
    case "StoreNPToEnvironment":
    case "StoreNPToEnvironmentL": {
      // `StoreNPToEnvironment` is `StoreToEnvironment`: the NP is a GC
      // write-barrier hint, and emitting anything different is a bug.
      if (f.paramSlotStores.has(insn.offset)) return; // spec 27 section 13: the parameter is the slot
      if (f.envViewOp(insn) !== undefined) {
        f.useHelper("__hbc_env_store");
        out.push({ k: "expr", expr: call(id("__hbc_env_store"), [RG(insn, 0), num(V(insn, 1)), RG(insn, 2)]) });
        return;
      }
      const env = f.resolveEnv(insn);
      const through = env === null ? undefined : viewReadExpr(f, env);
      if (through !== undefined) {
        f.useHelper("__hbc_env_store");
        out.push({ k: "expr", expr: call(id("__hbc_env_store"), [through, num(V(insn, 1)), RG(insn, 2)]) });
        return;
      }
      if (env === null) out.push({ k: "expr", expr: unresolvedEnvMarker(f, insn, "store", V(insn, 1)) });
      else out.push(assign(envId(envSlot(env, V(insn, 1))), RG(insn, 2)));
      return;
    }
    case "GetEnvironment":
    case "GetParentEnvironment":
    case "GetClosureEnvironment": {
      // §6.2 closure environment views: the handle is a runtime object.
      const view = f.envViewOp(insn);
      if (view?.k === "self-env") return setReg(out, V(insn, 0), id(`_c${f.fn.index}`));
      if (view?.k === "closure-env") {
        f.useHelper("__hbc_closure_env");
        return setReg(out, V(insn, 0), call(id("__hbc_closure_env"), [RG(insn, 1)]));
      }
      if (view?.k === "up") {
        f.useHelper("__hbc_env_up");
        return setReg(out, V(insn, 0), call(id("__hbc_env_up"), [RG(insn, 1), num(view.levels)]));
      }
      // An environment handle has no runtime representation: every access
      // through it was resolved statically by spec 03 §6. The register is still
      // written so nothing reads an undeclared name.
      return setReg(out, V(insn, 0), UNDEF);
    }
  }

// --- closures and generators ---------------------------------------------
  switch (name) {
    case "CreateClosure":
    case "CreateClosureLongIndex":
    case "CreateGeneratorClosure":
    case "CreateGeneratorClosureLongIndex":
    case "CreateAsyncClosure":
    case "CreateAsyncClosureLongIndex": {
      // §7.2.1: a generator/async *closure* is an ordinary closure. The shim
      // goes on `CreateGenerator`, at both eras.
      const inline = f.inlineClosure(V(insn, 2));
      if (inline !== undefined && inline.k === "func") {
        // Captures a loop-local environment, so the closure has to be created
        // *here* to see this iteration's bindings rather than being hoisted to
        // the top of the enclosing function.
        const fnExpr: Expr = { k: "func", name: inline.name, params: inline.params, body: inline.body };
        const boundInline = f.closureEnvView(V(insn, 2), insn.offset);
        // G2 closure factory created at its site: call the factory expression.
        if (f.closureFactory(V(insn, 2))) return setReg(out, V(insn, 0), call(fnExpr, [boundInline ?? lit("null")]));
        if (boundInline === undefined) return setReg(out, V(insn, 0), fnExpr);
        f.useHelper("__hbc_bind_env");
        return setReg(out, V(insn, 0), call(id("__hbc_bind_env"), [fnExpr, boundInline]));
      }
      const bound = f.closureEnvView(V(insn, 2), insn.offset);
      // G2 closure factory: a fresh function over a view of this site's environment.
      if (f.closureFactory(V(insn, 2))) return setReg(out, V(insn, 0), call(id(`_mk${V(insn, 2)}`), [bound ?? lit("null")]));
      if (bound !== undefined) {
        f.useHelper("__hbc_bind_env");
        return setReg(out, V(insn, 0), call(id("__hbc_bind_env"), [id(f.closureName(V(insn, 2), insn.offset)), bound]));
      }
      return setReg(out, V(insn, 0), id(f.closureName(V(insn, 2), insn.offset)));
    }
    case "CreateGenerator":
    case "CreateGeneratorLongIndex": {
      const inner = V(insn, 2);
      if (f.version >= 97) {
        f.useHelper("__hbc_makeGeneratorLowered");
        return setReg(out, V(insn, 0), call(id("__hbc_makeGeneratorLowered"), [id(f.closureName(inner, insn.offset))]));
      }
      f.useHelper("__hbc_makeGenerator");
      return setReg(out, V(insn, 0), call(id("__hbc_makeGenerator"), [id(f.closureName(inner, insn.offset)), f.thisExpr, f.argsExpr]));
    }
    case "CreateBaseClass":
    case "CreateBaseClassLongIndex": {
      // F24-3: hermesc's interpreter writes the prototype object to op1 first
      // and the constructor to op0 *last* ("Write the result last in case it
      // is the same register as the prototype", Interpreter-slowpaths.cpp),
      // so whenever a class has no instance members and the register
      // allocator aliases op0 == op1, the register ends up holding the
      // constructor, not the prototype. Mirror that: only materialise the
      // prototype into its own binding when it is a genuinely separate
      // register; when aliased, leave the register holding the constructor
      // and let any use of the aliased register read the constructor,
      // matching the VM. See docs/BUGS.md (class-ctor-proto-alias) and
      // docs/specs/passes/24-class-recover.md section 1.4/6.6.
      const fnId = V(insn, 3);
      const ctorReg = V(insn, 0);
      const protoReg = V(insn, 1);
      setReg(out, ctorReg, classCtorExpr(f, fnId, insn.offset));
      if (protoReg !== ctorReg) setReg(out, protoReg, prop(R(ctorReg), "prototype"));
      return;
    }
    case "CreateDerivedClass":
    case "CreateDerivedClassLongIndex": {
      // Same aliasing hazard as CreateBaseClass above (F24-3): op0 (ctor) and
      // op1 (prototype) can be the same register. The real prototype object
      // still needs `Object.setPrototypeOf` applied to it -- that is a side
      // effect on the object itself, independent of which register holds it
      // -- so when aliased, address it via `<ctor>.prototype` (read lazily,
      // right before the register gets overwritten with the constructor)
      // instead of through a dedicated binding that would never be observed.
      const fnId = V(insn, 4);
      const superReg = RG(insn, 3);
      const ctorReg = V(insn, 0);
      const protoReg = V(insn, 1);
      const aliased = protoReg === ctorReg;
      const closure = classCtorExpr(f, fnId, insn.offset);
      const superClobbered = V(insn, 3) === ctorReg || V(insn, 3) === protoReg;
      if (superClobbered && closure.k !== "ident") {
        // An inline constructor (created at its site, spec 27 section 12)
        // must be evaluated once: hold it in the ctor register first. The
        // superclass operand is read into a temporary before that write.
        const sup = `__hbc_super${insn.offset}`;
        out.push({ k: "decl", kind: "let", names: [sup] });
        out.push({ k: "expr", expr: { k: "assign", target: id(sup), value: superReg } });
        setReg(out, ctorReg, closure);
        out.push({ k: "expr", expr: call(prop(id("Object"), "setPrototypeOf"), [R(ctorReg), id(sup)]) });
        out.push({
          k: "expr",
          expr: call(prop(id("Object"), "setPrototypeOf"), [prop(R(ctorReg), "prototype"), { k: "cond", test: bin("===", id(sup), lit("null")), then: lit("null"), else: prop(id(sup), "prototype") }]),
        });
        if (!aliased) setReg(out, protoReg, prop(R(ctorReg), "prototype"));
        return;
      }
      if (superClobbered) {
        // The superclass operand is also a destination
        // (`CreateDerivedClass r4, r3, r2, r4, 3`, fixture 89): the VM reads
        // it before writing either result, so both links are made here,
        // through the closure's own binding, before any register is
        // written. `class-recover` recognises this pre-head pair
        // (docs/specs/passes/24-class-recover.md section 8).
        out.push({ k: "expr", expr: call(prop(id("Object"), "setPrototypeOf"), [closure, superReg]) });
        out.push({
          k: "expr",
          expr: call(prop(id("Object"), "setPrototypeOf"), [prop(closure, "prototype"), { k: "cond", test: bin("===", superReg, lit("null")), then: lit("null"), else: prop(superReg, "prototype") }]),
        });
        setReg(out, ctorReg, closure);
        if (!aliased) setReg(out, protoReg, prop(R(ctorReg), "prototype"));
        return;
      }
      setReg(out, ctorReg, closure);
      out.push({ k: "expr", expr: call(prop(id("Object"), "setPrototypeOf"), [R(ctorReg), superReg]) });
      if (!aliased) setReg(out, protoReg, prop(R(ctorReg), "prototype"));
      const protoTarget = aliased ? prop(R(ctorReg), "prototype") : R(protoReg);
      out.push({
        k: "expr",
        expr: call(prop(id("Object"), "setPrototypeOf"), [protoTarget, { k: "cond", test: bin("===", superReg, lit("null")), then: lit("null"), else: prop(superReg, "prototype") }]),
      });
      return;
    }
  }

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

  // --- arguments ------------------------------------------------------------
  switch (name) {
    case "ReifyArguments":
    case "ReifyArgumentsLoose":
    case "ReifyArgumentsStrict":
      f.useHelper("__hbc_arguments");
      return setReg(out, V(insn, 0), call(id("__hbc_arguments"), [f.argsExpr]));
    case "GetArgumentsLength":
      return setReg(out, V(insn, 0), prop(argsSource(f, insn, 1), "length"));
    case "GetArgumentsPropByVal":
    case "GetArgumentsPropByValLoose":
    case "GetArgumentsPropByValStrict":
      return setReg(out, V(insn, 0), member(argsSource(f, insn, 2), RG(insn, 1), true));
  }

  // --- this, globals, misc --------------------------------------------------
  switch (name) {
    case "LoadParam":
    case "LoadParamLong":
      return setReg(out, V(insn, 0), f.paramExpr(V(insn, 1)));
    case "LoadThisNS":
      // `hermesc` compiles a bare `this` in a NON-strict function to exactly
      // this opcode, because the sloppy-mode call protocol has already done the
      // coercion the opcode describes: ES2024 10.2.1.2 OrdinaryCallBindThis maps
      // null/undefined to the global object and boxes a primitive receiver
      // before the body runs. So inside a sloppy function `this` and the
      // explicit ternary denote the same value, and `this` is the form that
      // round-trips back through hermesc (docs/BUGS.md, 2026-09-01 "LoadThisNS
      // lowering"). Two cases keep the explicit coercion: a strict function,
      // where the call protocol leaves `this` uncoerced, and an opcode-era
      // generator body, whose `thisExpr` is the captured `__this` variable
      // rather than the body's own receiver.
      if (!f.fn.header.flags.strictMode && f.thisExpr.k === "this") return setReg(out, V(insn, 0), f.thisExpr);
      return setReg(out, V(insn, 0), coerceThis(f.thisExpr));
    case "CoerceThisNS":
      return setReg(out, V(insn, 0), coerceThis(RG(insn, 1)));
    case "GetGlobalObject":
      return setReg(out, V(insn, 0), id("globalThis"));
    case "GetNewTarget":
      return setReg(out, V(insn, 0), f.newTargetExpr);
    case "DeclareGlobalVar": {
      const text = f.mod.strings.get(V(insn, 0));
      // `var` semantics: create the binding if it is not already there, rather
      // than clobbering a value a previous declaration already stored.
      // `__proto__` is the one name whose plain store does not create an own
      // property: it runs the inherited Object.prototype setter (replacing the
      // global object's prototype), so declare it with defineProperty
      // (constructs/1230).
      const declare: Stmt =
        text === "__proto__"
          ? defineProperty(id("globalThis"), lit(quote(text)), [{ key: "value", value: UNDEF }, { key: "writable", value: lit("true") }], true)
          : assign(prop(id("globalThis"), text), UNDEF);
      out.push({
        k: "if",
        test: un("!", hasOwn(id("globalThis"), lit(quote(text)))),
        then: [declare],
        else: [],
      });
      return;
    }
    case "ThrowIfHasRestrictedGlobalProperty": {
      const text = f.mod.strings.get(V(insn, 0));
      out.push({
        k: "if",
        test: bin("in", lit(quote(text)), id("globalThis")),
        then: [{ k: "throw", arg: { k: "new", callee: id("SyntaxError"), args: [lit(quote(`Cannot declare global property '${text}'`))] } }],
        else: [],
      });
      return;
    }
    case "Catch":
      // The exception value travels through the emitter's per-function `__exc`,
      // so a handler shared by several regions still sees the right value.
      return setReg(out, V(insn, 0), id(EXC_VALUE));
    case "ThrowIfEmpty": {
      f.useHelper("__hbc_empty");
      out.push({
        k: "if",
        test: bin("===", RG(insn, 1), id("__hbc_empty")),
        then: [{ k: "throw", arg: { k: "new", callee: id("ReferenceError"), args: [lit('"accessing an uninitialized variable"')] } }],
        else: [],
      });
      return setReg(out, V(insn, 0), RG(insn, 1));
    }
    case "ThrowIfUndefined": {
      out.push({
        k: "if",
        test: bin("===", RG(insn, 1), UNDEF),
        then: [{ k: "throw", arg: { k: "new", callee: id("ReferenceError"), args: [lit('"accessing an uninitialized variable"')] } }],
        else: [],
      });
      return setReg(out, V(insn, 0), RG(insn, 1));
    }
    case "ThrowIfThisInitialized": {
      f.useHelper("__hbc_empty");
      out.push({
        k: "if",
        test: bin("!==", RG(insn, 0), id("__hbc_empty")),
        then: [{ k: "throw", arg: { k: "new", callee: id("ReferenceError"), args: [lit('"super() called twice"')] } }],
        else: [],
      });
      return;
    }
  }

  // --- v<=96 generator protocol (§7.2.1) ------------------------------------
  switch (name) {
    case "SaveGenerator":
    case "SaveGeneratorLong": {
      const state = f.suspendStateFor(insn.offset);
      out.push(assign(id(GEN_STATE), num(state)));
      return;
    }
    case "ResumeGenerator": {
      setReg(out, V(insn, 0), id(GEN_SENT));
      setReg(out, V(insn, 1), id(GEN_IS_RETURN));
      // The VM implements `.throw()` by raising at the saved pc; reproducing
      // that here is what makes the exception unwind through the body's own
      // handlers (§7.2.1).
      out.push({ k: "if", test: id("__isThrow"), then: [{ k: "throw", arg: id(GEN_SENT) }], else: [] });
      return;
    }
    case "CompleteGenerator":
      out.push(assign(id(GEN_DONE), lit("true")));
      return;
  }

  return failAt(f, insn, `no lowering for opcode ${name}`);
}

/** The `argumentsReified` rule (`LoweringContext.argumentsReified`): the
 *  function materialises its `arguments` object somewhere. One definition for
 *  production (function.ts) and the lowerAsm fake. */
export function argumentsReifiedIn(instructions: readonly Instruction[]): boolean {
  return instructions.some((i) => i.name.startsWith("ReifyArguments"));
}

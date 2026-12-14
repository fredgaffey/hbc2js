// docs/specs/05-emitter.md §4–§7 — per-instruction lowering.
//
// EM-05: every opcode encountered has a lowering; an unknown one is
// E_EMIT_UNSUPPORTED naming it. An instruction is never silently skipped.
import type { Instruction } from "../disasm/decode.ts";
import { isEnvCreate } from "../cfg/env-graph.ts";
import { writtenRegisters } from "../cfg/reg-effects.ts";
import type { Expr, Stmt } from "./ast.ts";
import { assign, bin, call, envId, id, isObjectTest, lit, member, newObjectParent, num, un, UNDEF } from "./ast.ts";
import { resolveBuiltin } from "./builtins.ts";
import { arrayFromBuffer, bigIntLiteral, objectFromBuffers, objectKeys, regExpExpr, stringLiteral } from "./literals.ts";
import { EXC_VALUE, envSlot, envViewHandle, fnName, GEN_DONE, GEN_IS_RETURN, GEN_SENT, GEN_STATE, quote, SCRATCH } from "./names.ts";
import { typeOfIsExpr } from "./typeofis.ts";
import type { LoweringContext } from "./lower-core.ts";
import { applyCall, argsSource, coerceThis, defineProperty, DELBYID, failAt, GETBYID, hasOwn, isTreeTerminator, NO_OP, prop, PUTBYID, R, RG, setReg, V } from "./lower-core.ts";
import { isFreshArrayReg, isFreshObjectReg, isLiteralUndefinedReg, isStaticPlainKeyReg, PARENT_LITERAL_OBJECT, regMayBeWrittenBy, regWrittenOnlyBy } from "./lower-regs.ts";
import type { BlockPlan } from "./lower-plan.ts";
import { CALL_N, slotLiveAfter } from "./lower-plan.ts";

// Public names of the base layer, re-exported so callers outside emit/ (and
// tests) keep importing them from lower.ts.
export type { LoweringTables, LoweringContext } from "./lower-core.ts";
export { prop } from "./lower-core.ts";
export type { RegWriterIndex } from "./lower-regs.ts";
export { buildRegWriterIndex, regWrittenOnlyByIndexed } from "./lower-regs.ts";
export type { NewSite, BlockPlan } from "./lower-plan.ts";
export { planBlock } from "./lower-plan.ts";

const BINARY: Readonly<Record<string, Parameters<typeof bin>[0]>> = {
  Add: "+",
  AddN: "+",
  AddS: "+",
  Sub: "-",
  SubN: "-",
  Mul: "*",
  MulN: "*",
  Div: "/",
  DivN: "/",
  Mod: "%",
  BitAnd: "&",
  BitOr: "|",
  BitXor: "^",
  LShift: "<<",
  RShift: ">>",
  URshift: ">>>",
  Eq: "==",
  Neq: "!=",
  StrictEq: "===",
  StrictNeq: "!==",
  Less: "<",
  LessEq: "<=",
  Greater: ">",
  GreaterEq: ">=",
  InstanceOf: "instanceof",
  IsIn: "in",
};

const UNARY: Readonly<Record<string, Parameters<typeof un>[0]>> = {
  Not: "!",
  Negate: "-",
  BitNot: "~",
  TypeOf: "typeof ",
};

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

/** Whether `reg` holds the global object at block instruction `index`: its
 *  last write earlier in the block is `GetGlobalObject`, or (no write in the
 *  block) every write of it function-wide is. */
function readsGlobalObject(f: LoweringContext, plan: BlockPlan, index: number, reg: number): boolean {
  return regWrittenOnlyBy(f, plan, index, reg, isGetGlobalObject);
}
const isGetGlobalObject = (ins: Instruction): boolean => ins.name === "GetGlobalObject";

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

  // --- constants -----------------------------------------------------------
  switch (name) {
    case "LoadConstUndefined":
      return setReg(out, V(insn, 0), UNDEF);
    case "LoadConstNull":
      return setReg(out, V(insn, 0), lit("null"));
    case "LoadConstTrue":
      return setReg(out, V(insn, 0), lit("true"));
    case "LoadConstFalse":
      return setReg(out, V(insn, 0), lit("false"));
    case "LoadConstZero":
      return setReg(out, V(insn, 0), num(0));
    case "LoadConstUInt8":
    case "LoadConstInt":
      return setReg(out, V(insn, 0), num(V(insn, 1)));
    case "LoadConstDouble":
      return setReg(out, V(insn, 0), num(V(insn, 1)));
    case "LoadConstString":
    case "LoadConstStringLongIndex":
      return setReg(out, V(insn, 0), stringLiteral(f.mod, V(insn, 1)));
    case "LoadConstBigInt":
    case "LoadConstBigIntLongIndex":
      return setReg(out, V(insn, 0), bigIntLiteral(f.mod, V(insn, 1), f.fn.index, insn.offset));
    case "LoadConstEmpty":
      // The VM's "empty" sentinel, the value a TDZ binding holds before its
      // initialiser runs. It is only ever compared by `ThrowIfEmpty`; giving it
      // a distinguishable value is what lets that check keep its meaning
      // instead of collapsing into `undefined` (§8: emit no TDZ that the
      // bytecode does not have, but do not erase one it does).
      f.useHelper("__hbc_empty");
      return setReg(out, V(insn, 0), id("__hbc_empty"));
    case "Mov":
    case "MovLong": {
      const at = plan.thisSlotMovs.get(index);
      if (at !== undefined && !slotLiveAfter(f, plan.blockId, at + 1, V(insn, 0))) return;
      return setReg(out, V(insn, 0), RG(insn, 1));
    }
  }

  // --- arithmetic, comparison, logic ---------------------------------------
  const binOp = BINARY[name];
  if (binOp !== undefined) return setReg(out, V(insn, 0), bin(binOp, RG(insn, 1), RG(insn, 2)));
  const unOp = UNARY[name];
  if (unOp !== undefined) return setReg(out, V(insn, 0), un(unOp, RG(insn, 1)));

  switch (name) {
    case "Inc":
    case "Dec": {
      // "JS increment, skips number check": ToNumeric then ±1, so a BigInt
      // operand must stay a BigInt rather than being coerced by unary `+`.
      // The tree keeps that expansion (every pass reads it as an ordinary
      // conditional); the `incdec` mark lets the printer render it as
      // prefix `++`/`--` on the destination, the form hermesc compiles back
      // to this one opcode (incdec-1213, docs/specs/05-emitter.md).
      const s = RG(insn, 1);
      const op = name === "Inc" ? "+" : "-";
      const isBig = bin("===", un("typeof ", s), lit('"bigint"'));
      return setReg(out, V(insn, 0), { k: "cond", test: isBig, then: bin(op, s, lit("1n")), else: bin(op, un("+", s), num(1)), incdec: name === "Inc" ? "++" : "--" });
    }
    case "ToNumber":
      return setReg(out, V(insn, 0), un("+", RG(insn, 1)));
    case "ToNumeric": {
      const s = RG(insn, 1);
      return setReg(out, V(insn, 0), { k: "cond", test: bin("===", un("typeof ", s), lit('"bigint"')), then: s, else: un("+", s) });
    }
    case "ToInt32":
      return setReg(out, V(insn, 0), bin("|", RG(insn, 1), num(0)));
    case "ToUint32":
      return setReg(out, V(insn, 0), bin(">>>", RG(insn, 1), num(0)));
    case "AddEmptyString":
      return setReg(out, V(insn, 0), bin("+", lit('""'), RG(insn, 1)));
    case "ToPropertyKey": {
      const s = RG(insn, 1);
      return setReg(out, V(insn, 0), { k: "cond", test: bin("===", un("typeof ", s), lit('"symbol"')), then: s, else: call(id("String"), [s]) });
    }
    case "TypeOfIs":
      // The mask is a `TypeOfIsTypes` bitset; `Typeof.h` is vendored per pin, so
      // every bit decodes (review M4-H2). A pin without the header still
      // refuses.
      return setReg(out, V(insn, 0), typeOfIsExpr(RG(insn, 1), V(insn, 2), f.typeOfIsTable, { opcode: insn.name, functionIndex: f.fn.index, offset: insn.offset, section: "emit/lower" }));
  }

  // --- properties ----------------------------------------------------------
  if (GETBYID.test(name)) {
    const dst = V(insn, 0);
    const obj = RG(insn, 1);
    const text = f.mod.strings.get(V(insn, 3));
    if (text === "HermesInternal" && (name.startsWith("Try") || readsGlobalObject(f, plan, index, V(insn, 1)))) {
      // A Hermes *host* object, not a program value: `hermesc` lowers template
      // literals to unconditional `HermesInternal.concat(...)` calls with no
      // fallback (43-template-literals v94 offset 0x1c), so decompiled output
      // that reads `globalThis.HermesInternal` cannot run anywhere but Hermes.
      // The prelude supplies the shim instead of touching the global object,
      // which would show up in the equivalence checker's `globals` record.
      // Only a read off the global object (a `TryGetById`, hermesc's global
      // variable read, or a register holding `GetGlobalObject`) is the host
      // object: any other
      // receiver's `HermesInternal` is an ordinary property (export-boot apps,
      // Expensify: `RN_GLOBAL_OBJ.HermesInternal.enablePromiseRejectionTracker`
      // read the shim, which has none; construct 450).
      f.useHelper("__hbc_HermesInternal");
      return setReg(out, dst, id("__hbc_HermesInternal"));
    }
    if (name.startsWith("Try")) {
      // "Get an object property by string table index, **or throw if not
      // found**" — the global-variable read. Reproduced faithfully, with
      // Hermes's own message rather than Node's.
      out.push({
        k: "if",
        test: un("!", bin("in", lit(quote(text)), obj)),
        then: [{ k: "throw", arg: { k: "new", callee: id("ReferenceError"), args: [lit(quote(`Property '${text}' doesn't exist`))] } }],
        else: [],
      });
    }
    return setReg(out, dst, prop(obj, text));
  }
  if (PUTBYID.test(name)) {
    const text = f.mod.strings.get(V(insn, 3));
    if (name.startsWith("Try")) {
      // `TryPutById`: hermesc's strict-mode write of an undeclared global
      // (`x = v` with no `x` binding) -- store, or throw a ReferenceError if
      // the property does not exist. The same guard as `TryGetById`'s, at
      // the store (the value is already evaluated); a plain `G.x = v` would
      // create the global instead (huntf-1214, fixture 1191).
      out.push({
        k: "if",
        test: un("!", bin("in", lit(quote(text)), RG(insn, 0))),
        then: [{ k: "throw", arg: { k: "new", callee: id("ReferenceError"), args: [lit(quote(`Property '${text}' doesn't exist`))] } }],
        else: [],
      });
    }
    out.push(assign(prop(RG(insn, 0), text), RG(insn, 1)));
    return;
  }
  if (DELBYID.test(name)) {
    return setReg(out, V(insn, 0), un("delete ", prop(RG(insn, 1), f.mod.strings.get(V(insn, 2)))));
  }

  switch (name) {
    case "GetByVal":
      return setReg(out, V(insn, 0), member(RG(insn, 1), RG(insn, 2), true));
    case "GetByIndex":
      return setReg(out, V(insn, 0), member(RG(insn, 1), num(V(insn, 2)), true));
    case "PutByVal":
    case "PutByValLoose":
    case "PutByValStrict":
      out.push(assign(member(RG(insn, 0), RG(insn, 1), true), RG(insn, 2)));
      return;
    case "DelByVal":
    case "DelByValLoose":
    case "DelByValStrict":
      return setReg(out, V(insn, 0), un("delete ", member(RG(insn, 1), RG(insn, 2), true)));
    case "GetByIdWithReceiverLong":
      return setReg(out, V(insn, 0), call(prop(id("Reflect"), "get"), [RG(insn, 1), lit(quote(f.mod.strings.get(V(insn, 4)))), RG(insn, 3)]));
    case "GetByValWithReceiver":
      return setReg(out, V(insn, 0), call(prop(id("Reflect"), "get"), [RG(insn, 1), RG(insn, 2), RG(insn, 3)]));
    case "PutByValWithReceiver":
      out.push({ k: "expr", expr: call(prop(id("Reflect"), "set"), [RG(insn, 0), RG(insn, 1), RG(insn, 2), RG(insn, 3)]) });
      return;
    case "PutNewOwnById":
    case "PutNewOwnByIdLong":
    case "PutNewOwnByIdShort":
    case "DefineOwnById":
    case "DefineOwnByIdLong": {
      const key = f.mod.strings.get(V(insn, insn.operands.length - 1));
      // A define, not a [[Set]]: `o.__proto__ = v` would run the
      // Object.prototype setter (a `__proto__() {}` method or a computed
      // `["__proto__"]` key), and on a `{__proto__: P, a: v}` literal `o.a = v`
      // would run P's setter `a` or throw on a getter-only `a` (hunt5-1214,
      // constructs/1040 and 1041). An all-true defineProperty the
      // object-literal pass can fold back into a key.
      if (key === "__proto__" || regMayBeWrittenBy(f, plan, index, V(insn, 0), (ins) => PARENT_LITERAL_OBJECT.has(ins.name))) {
        out.push(defineProperty(RG(insn, 0), lit(quote(key)), [{ key: "value", value: RG(insn, 1) }, { key: "writable", value: lit("true") }], true));
        return;
      }
      out.push(assign(prop(RG(insn, 0), key), RG(insn, 1)));
      return;
    }
    case "PutNewOwnNEById":
    case "PutNewOwnNEByIdLong":
      // Writable, like the VM's non-enumerable new own property (fixture 396).
      out.push(defineProperty(RG(insn, 0), lit(quote(f.mod.strings.get(V(insn, 2)))), [{ key: "value", value: RG(insn, 1) }, { key: "writable", value: lit("true") }], false));
      return;
    case "PutOwnByIndex":
    case "PutOwnByIndexL":
    case "DefineOwnByIndex":
    case "DefineOwnByIndexL":
    case "DefineOwnInDenseArray":
    case "DefineOwnInDenseArrayL":
      out.push(assign(member(RG(insn, 0), num(V(insn, 2)), true), RG(insn, 1)));
      return;
    case "PutOwnByVal":
    case "DefineOwnByVal": {
      const enumerable = V(insn, 3) !== 0;
      // `o[k] = v` is a [[Set]]; PutOwnByVal is a define. The two agree only
      // when the key is statically known not to be "__proto__" (the
      // Object.prototype.__proto__ setter) AND the object is a fresh
      // `NewObject`/`NewObjectWithBuffer` (no parent whose setters a [[Set]]
      // would run), or the object is a fresh array literal (spread tail). Anything else -- a dynamic key, a static "__proto__"
      // key, or a `NewObjectWithParent` object -- is an all-true
      // Object.defineProperty, which the object-literal pass folds back into
      // a computed `{[k]: v}` key whenever the store belongs to a literal
      // being built (adversarial-1110, constructs/351 and 770).
      if (enumerable && (isFreshArrayReg(f, plan, index, V(insn, 0)) || (isStaticPlainKeyReg(f, plan, index, V(insn, 2)) && isFreshObjectReg(f, plan, index, V(insn, 0))))) {
        out.push(assign(member(RG(insn, 0), RG(insn, 2), true), RG(insn, 1)));
        return;
      }
      if (enumerable) {
        out.push(defineProperty(RG(insn, 0), RG(insn, 2), [{ key: "value", value: RG(insn, 1) }, { key: "writable", value: lit("true") }], true));
        return;
      }
      // The VM defines with getDefaultNewPropertyFlags() minus enumerable:
      // writable and configurable stay true (a class method can be
      // re-assigned; export-boot L4, fixture 396).
      out.push(defineProperty(RG(insn, 0), RG(insn, 2), [{ key: "value", value: RG(insn, 1) }, { key: "writable", value: lit("true") }], false));
      return;
    }
    case "PutOwnGetterSetterByVal":
    case "DefineOwnGetterSetterByVal": {
      const enumerable = V(insn, 4) !== 0;
      // The VM (`caseDefineOwnGetterSetterByVal`) sets only the half whose
      // operand is not `undefined` and leaves the other half of an existing
      // accessor alone. Static Hermes (v98/v99) relies on that: a class
      // `get v(){}` / `set v(x){}` pair is two instructions, each with the
      // other half a literal-`undefined` register (58-class-accessor-pair-split
      // fn#0: `LoadConstUndefined r1; … r5, r4, r3, r1; … r5, r4, r1, r3`).
      // A full `{get, set}` descriptor each time would make the second clobber
      // the first, so a half that is statically a literal `undefined` is left
      // out of the descriptor — `Object.defineProperty` without that key keeps
      // the existing half, exactly the VM's semantics (docs/BUGS.md,
      // CONSOLIDATION 26). Object-literal pairs merge into one instruction at
      // every version, so both halves stay defined there.
      const entries: { key: string; value: Expr }[] = [];
      if (!isLiteralUndefinedReg(f, plan, index, V(insn, 2))) entries.push({ key: "get", value: RG(insn, 2) });
      if (!isLiteralUndefinedReg(f, plan, index, V(insn, 3))) entries.push({ key: "set", value: RG(insn, 3) });
      out.push(defineProperty(RG(insn, 0), RG(insn, 1), entries, enumerable));
      return;
    }
    case "PutOwnBySlotIdx":
    case "PutOwnBySlotIdxLong": {
      const key = f.shapeKeyFor(V(insn, 0), V(insn, 2), insn.offset);
      out.push(assign(prop(RG(insn, 0), key), RG(insn, 1)));
      return;
    }
    case "GetOwnBySlotIdx":
    case "GetOwnBySlotIdxLong":
      return setReg(out, V(insn, 0), prop(RG(insn, 1), f.shapeKeyFor(V(insn, 1), V(insn, 2), insn.offset)));
    case "LoadParentNoTraps":
    case "TypedLoadParent":
      return setReg(out, V(insn, 0), call(prop(id("Object"), "getPrototypeOf"), [RG(insn, 1)]));
    case "TypedStoreParent":
      out.push({ k: "expr", expr: call(prop(id("Object"), "setPrototypeOf"), [RG(insn, 1), RG(insn, 0)]) });
      return;
  }

  // --- private names (class private fields) --------------------------------
  switch (name) {
    // privwm-1213 (docs/BUGS.md 2026-11-10 review-1110 iife/private): a
    // private name is one WeakMap (`__hbc_privName`), not a symbol-keyed
    // property, so a Proxy's traps never run, a non-extensible object still
    // gets stamped and reflection never lists it -- the VM's behaviour
    // (spec 24 section 1.7). `private-fields` folds these helper calls back
    // to `#x` syntax wherever it can.
    case "CreatePrivateName":
      f.useHelper("__hbc_privName");
      return setReg(out, V(insn, 0), call(id("__hbc_privName"), [stringLiteral(f.mod, V(insn, 1))]));
    case "AddOwnPrivateBySym":
      // The vendored doc comment reads "Arg1[Arg2] = Arg3", but the bytecode
      // says otherwise: 35-class-private-fields v99 function #1 emits
      // `LoadConstUndefined r0; AddOwnPrivateBySym r1, r0, r3` with r3 holding
      // the private name loaded from the environment and r0 the initial value.
      // The order is (object, value, symbol), matching its Put/Get siblings.
      f.useHelper("__hbc_privAdd");
      out.push({ k: "expr", expr: call(id("__hbc_privAdd"), [RG(insn, 0), RG(insn, 2), RG(insn, 1)]) });
      return;
    case "PutOwnPrivateBySym":
      // "Arg1[Arg4] = Arg2" (Arg3 is a cache index). Throws when the object
      // lacks the field or is a primitive (review-1110, fixture 342).
      f.useHelper("__hbc_privSet");
      out.push({ k: "expr", expr: call(id("__hbc_privSet"), [RG(insn, 0), RG(insn, 3), RG(insn, 1)]) });
      return;
    case "GetOwnPrivateBySym":
      // "Arg1 = Arg2[Arg4]" (Arg3 is a cache index). Throws when absent or
      // on a primitive base (review-1110, fixture 342).
      f.useHelper("__hbc_privGet");
      return setReg(out, V(insn, 0), call(id("__hbc_privGet"), [RG(insn, 1), RG(insn, 3)]));
    case "PrivateIsIn":
      // A non-object right operand throws a TypeError ("right operand of
      // 'in' is not an object", Hermes `Interpreter::casePrivateIsIn`;
      // review-1109-2, fixture 201); otherwise a plain brand test.
      f.useHelper("__hbc_privIn");
      return setReg(out, V(insn, 0), call(id("__hbc_privIn"), [RG(insn, 2), RG(insn, 1)]));
  }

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

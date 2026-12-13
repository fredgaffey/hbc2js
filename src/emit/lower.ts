// docs/specs/05-emitter.md §4–§7 — per-instruction lowering.
//
// EM-05: every opcode encountered has a lowering; an unknown one is
// E_EMIT_UNSUPPORTED naming it. An instruction is never silently skipped.
import { ErrorCode, Hbc2jsError } from "../errors.ts";
import type { Instruction, Operand } from "../disasm/decode.ts";
import type { BasicBlock, EnvViewOp, FunctionCfg } from "../cfg/types.ts";
import type { Diagnostic } from "../errors.ts";
import type { HbcModule } from "../parse/types.ts";
import type { BuiltinTable, TypeOfIsTable } from "../tables/types.ts";
import { isEnvCreate } from "../cfg/env-graph.ts";
import { writtenRegisters } from "../cfg/reg-effects.ts";
import type { Expr, Stmt } from "./ast.ts";
import { assign, bin, call, envId, id, isObjectTest, lit, member, newObjectParent, num, un, UNDEF } from "./ast.ts";
import { resolveBuiltin } from "./builtins.ts";
import { arrayFromBuffer, bigIntLiteral, objectFromBuffers, objectKeys, regExpExpr, stringLiteral } from "./literals.ts";
import type { LiteralTables } from "./literals.ts";
import { EXC_VALUE, envSlot, envViewHandle, fnName, GEN_DONE, GEN_IS_RETURN, GEN_SENT, GEN_STATE, isSafePropertyName, quote, reg, SCRATCH } from "./names.ts";
import { typeOfIsExpr } from "./typeofis.ts";

/** The module tables lowering reads: the literal tables (src/emit/literals.ts)
 *  plus the shape table. */
export type LoweringTables = LiteralTables & Pick<HbcModule, "shapes">;

/**
 * Everything `lowerInstruction` and its private helpers read about the function
 * being lowered (docs/specs/05-emitter.md §4). Closed on purpose: no module
 * analysis, no env graph, only the answers function.ts precomputes from them.
 * `FunctionEmitter` (function.ts) is the production implementation; the
 * `lowerAsm` test harness (tests/support/lower-asm.ts) is the other one.
 * Lowering writes only to its `out` array and the three effects below.
 */
export interface LoweringContext {
  // --- identity, read by errors and literal diagnostics
  readonly fn: {
    readonly index: number;
    /** The whole function, for register-writer facts (`regWrittenOnlyBy`,
     *  `isLiteralUndefinedReg`, `readsGlobalObject`, `envHandleMovedAsValue`). */
    readonly instructions: readonly Instruction[];
    readonly header: { readonly flags: { readonly strictMode: boolean } };
  };
  readonly version: number;
  readonly mod: LoweringTables;
  readonly builtins: BuiltinTable;
  /** `slotLiveAfter` only. */
  readonly cfg: Pick<FunctionCfg, "blocks" | "exceptionSuccs">;
  /** The module's `TypeOfIs` mask table, looked up once per function. */
  readonly typeOfIsTable: TypeOfIsTable | null;
  // --- frame
  readonly argBase: number;
  readonly thisExpr: Expr;
  readonly argsExpr: Expr;
  readonly newTargetExpr: Expr;
  /** True when the function contains a `ReifyArguments*` (docs/BUGS.md
   *  `arity/arguments-aliasing`). */
  readonly argumentsReified: boolean;
  /** Spec 27 section 13: offsets of the entry `StoreToEnvironment`s a
   *  slot-named parameter replaces (lowered to nothing). */
  readonly paramSlotStores: ReadonlySet<number>;
  paramExpr(index: number): Expr;
  // --- effects (the only writes lowering makes outside `out`)
  useHelper(name: string): void;
  needScratch(): void;
  diagnostic(d: Diagnostic): void;
  // --- answers function.ts precomputes from the env graph
  /** The env node an environment access resolves to, or `null` under
   *  `--lenient-env` when spec 03 §6 could not resolve it (strict aborts). */
  resolveEnv(insn: Instruction): number | null;
  /** Spec 03 §6.2 closure environment view lowering for this site, if any. */
  envViewOp(insn: Instruction): EnvViewOp | undefined;
  /** S6: a resolved (remapped) env that is read through a runtime view. */
  envViewRead(env: number): { readonly handle: number; readonly levels: number } | undefined;
  /** The `__hbc_env_view(...)` expression to bind on the closure of
   *  `functionIndex` created at `offset`, when some reader needs it. */
  closureEnvView(functionIndex: number, offset: number): Expr | undefined;
  /** G2 closure factory (spec 05 §6): created as `_mk<f>(view)`. */
  closureFactory(functionIndex: number): boolean;
  /** The binding name a `Create*Closure`/`Create*Class` at `offset` must use for
   *  function `functionIndex`: `_fn<n>` normally, `_fn<n>__c<i>` for a
   *  per-creation-context copy. */
  closureName(functionIndex: number, offset: number): string;
  /** The env node created at `offset`, when its slots are declared inline. */
  loopLocalSlotsAt(offset: number): readonly string[] | undefined;
  /** The function body to inline at a `CreateClosure` of `functionIndex`. */
  inlineClosure(functionIndex: number): Stmt | undefined;
  shapeKeyFor(register: number, slot: number, offset: number): string;
  suspendStateFor(offset: number): number;
}

const R = (n: number): Expr => id(reg(n));

function opnd(insn: Instruction, i: number): Operand {
  const o = insn.operands[i];
  if (o === undefined) throw new Hbc2jsError(ErrorCode.E_INTERNAL, `${insn.name}: missing operand ${i}`, { offset: insn.offset, section: "emit/lower" });
  return o;
}
const V = (insn: Instruction, i: number): number => opnd(insn, i).value;
const RG = (insn: Instruction, i: number): Expr => R(V(insn, i));

/** Property access: `o.name` when the text is a safe identifier, else `o["…"]`. */
export function prop(obj: Expr, name: string): Expr {
  return isSafePropertyName(name) ? member(obj, lit(name), false) : member(obj, lit(quote(name)), true);
}

/**
 * The object a lazy `GetArguments*` read must go through. Operand
 * `lazyOperand` is the function's lazy-arguments register: `undefined` until a
 * `ReifyArguments*` materialises the object into it, the object itself after.
 * A function that never reifies can only ever read the frame, so it keeps the
 * plain `arguments` form; one that does routes through `__hbc_argsLive` so a
 * write made through the reified object is visible to the later lazy reads,
 * exactly as the real VM does (docs/BUGS.md `arity/arguments-aliasing`,
 * fixture 69-arguments-reify-readback).
 */
function argsSource(f: LoweringContext, insn: Instruction, lazyOperand: number): Expr {
  if (!f.argumentsReified) return f.argsExpr;
  f.useHelper("__hbc_argsLive");
  return call(id("__hbc_argsLive"), [RG(insn, lazyOperand), f.argsExpr]);
}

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

/** Opcodes with no observable effect: caches, profiling, debugger hooks. */
const NO_OP: ReadonlySet<string> = new Set(["CacheNewObject", "ProfilePoint", "Debugger", "AsyncBreakCheck", "StartGenerator", "Unreachable"]);

/**
 * Handled by the structurer's tree, never by the per-instruction path: the
 * condition of a conditional jump becomes the `if` node's test, a switch's
 * scrutinee becomes the `switch` node's discriminant, and `Ret`/`Throw` become
 * the `return`/`throw` leaves. `SaveGenerator` decodes as a conditional jump
 * (one Addr operand) but is a real instruction with a real lowering, so it is
 * excluded here.
 */
function isTreeTerminator(insn: Instruction): boolean {
  if (insn.name === "SaveGenerator" || insn.name === "SaveGeneratorLong") return false;
  switch (insn.kind) {
    case "jump":
    case "condJump":
    case "switch":
    case "return":
    case "throw":
    case "unreachable":
      return true;
    default:
      return false;
  }
}

const GETBYID = /^(Try)?GetById(Short|Long)?$/;
const PUTBYID = /^(Try)?PutById(Loose|Strict)?(Long)?$/;
const DELBYID = /^DelById(Loose|Strict)?(Long)?$/;

export interface NewSite {
  /** Index in the block of the `SelectObject` that completes the triple. */
  readonly at: number;
  readonly dst: number;
  readonly calleeReg: number;
  readonly argCount: number;
  /** `CallWithNewTarget`'s new.target register — the `super(…)` shape (v>=98). */
  readonly newTargetReg: number | null;
}

export interface BlockPlan {
  /** Instruction indices consumed by a multi-instruction pattern (§7.5, §7.4). */
  readonly consumed: ReadonlySet<number>;
  /** Index of the `Construct` -> the `new` it stands for. */
  readonly newSites: ReadonlyMap<number, NewSite>;
  /** Index of a recognised `SelectObject` -> the register holding the result. */
  readonly selectObjects: ReadonlyMap<number, number>;
  /** Index of a `Call*` -> the method-call fast path it should use. */
  readonly methodCalls: ReadonlyMap<number, { readonly objReg: number; readonly name: string }>;
  /** Index of a `Call*` whose method read stays a statement because an
   *  observable instruction sits in between (§7.4 evaluation order). */
  readonly unfusedReads: ReadonlySet<number>;
  /** The block's own instructions, so a lowering can look back within the
   *  block (`isLiteralUndefinedReg`). */
  readonly instructions: readonly Instruction[];
  /** Index of a `Mov <this-slot>, rT` whose `rT` is a folded `CreateThis*`
   *  of a `new` site in this block -> that site's `Construct` index. The `new`
   *  expression stands for the slot, so the copy (of a never-written `rT`)
   *  prints nowhere when the slot is dead after the `Construct`. */
  readonly thisSlotMovs: ReadonlyMap<number, number>;
  readonly blockId: number;
}

const CREATE_THIS = new Set(["CreateThis", "CreateThisForNew", "CreateThisForSuper"]);
const CONSTRUCT = new Set(["Construct", "ConstructLong"]);
// `super(…)` in a derived constructor is the same triple with
// `CreateThisForSuper` + `CallWithNewTarget` in place of `CreateThis` +
// `Construct` (measured on 33-class-inheritance-super v99, functions #0 and #4).
const CONSTRUCT_WITH_NEW_TARGET = new Set(["CallWithNewTarget", "CallWithNewTargetLong"]);
const CALL_N = new Set(["Call1", "Call2", "Call3", "Call4"]);
// Instructions that neither read nor write state a getter could observe or
// change: registers, constants, environments being created, fresh allocations.
const FRAME_LOCAL = /^(Mov|MovLong|LoadConst\w*|LoadParam|LoadParamLong|GetGlobalObject|GetEnvironment|GetParentEnvironment|GetClosureEnvironment|Create(Function|Inner)?Environment\w*|CreateClosure\w*|CreateGeneratorClosure\w*|CreateAsyncClosure\w*|GetNewTarget|GetArgumentsLength|ReifyArguments\w*|CreateRegExp|GetBuiltinClosure)$/;
// Closure-variable reads run no code; like global-object property reads below
// they are treated as unobservable (modelled assumption, spec 05 section 7.4:
// a getter on the method that writes a binding read in between is not tracked).
const BINDING_READ = /^LoadFromEnvironment\w*$/;
// A fresh object, and own-property definitions on it before it escapes.
const FRESH_OBJECT = /^(NewObject|NewObjectWithBuffer\w*|NewArray|NewArrayWithBuffer\w*|NewFastArray)$/;
const FRESH_OBJECT_INIT = /^(PutOwnBySlotIdx\w*|PutNewOwnById\w*|PutNewOwnNEById\w*|PutOwnByIndex\w*|DefineOwnInDenseArray\w*)$/;

/**
 * §7.5 — recognise the `new` triple, and §7.4's method-call fast path, before
 * lowering anything. Both are multi-instruction patterns: `CreateThis` and
 * `SelectObject` have no JS expression form on their own, so §4's
 * one-instruction-one-statement model does not apply to them.
 */
export function planBlock(block: BasicBlock, functionInstructions: readonly Instruction[], argBase: number, strings: { get(index: number): string }): BlockPlan {
  const consumed = new Set<number>();
  const thisSlotMovs = new Map<number, number>();
  const newSites = new Map<number, NewSite>();
  const selectObjects = new Map<number, number>();
  const methodCalls = new Map<number, { objReg: number; name: string }>();
  const unfusedReads = new Set<number>();
  // A register every write of which, function-wide, is `GetGlobalObject`
  // (Hermes hoists the global object into one register at entry).
  const globalOnlyMemo = new Map<number, boolean>();
  const globalOnly = (r: number): boolean => {
    let v = globalOnlyMemo.get(r);
    if (v === undefined) {
      v = false;
      for (const c of functionInstructions) {
        if (!writtenRegisters(c).includes(r)) continue;
        if (c.name !== "GetGlobalObject") {
          v = false;
          break;
        }
        v = true;
      }
      globalOnlyMemo.set(r, v);
    }
    return v;
  };
  const ins = block.instructions;

  // The `new` triple is matched over the *whole function*, not one block: in
  // large bundles the `CreateThis` and its `Construct` are routinely separated by
  // a branch (measured on rn-template-0.72/index.android.hbc, where a per-block
  // matcher leaves a bare `CreateThis` at offset 66). Indices below are into the
  // function's instruction list and mapped back to block-local ones at the end.
  const fnIndexOf = new Map<number, number>();
  for (const [i, insn] of functionInstructions.entries()) fnIndexOf.set(insn.offset, i);
  const localIndexOf = new Map<number, number>();
  for (const [i, insn] of ins.entries()) localIndexOf.set(insn.offset, i);
  const all = functionInstructions;

  for (let i = 0; i < all.length; i++) {
    const sel = all[i]!;
    if (sel.name !== "SelectObject") continue;
    const dst = V(sel, 0);
    const thisReg = V(sel, 1);
    const resultReg = V(sel, 2);
    let constructIdx = -1;
    for (let j = i - 1; j >= 0; j--) {
      const c = all[j]!;
      if ((CONSTRUCT.has(c.name) || CONSTRUCT_WITH_NEW_TARGET.has(c.name)) && V(c, 0) === resultReg) {
        constructIdx = j;
        break;
      }
    }
    if (constructIdx < 0) continue;
    const construct = all[constructIdx]!;
    const calleeReg = V(construct, 1);
    const newTargetReg = CONSTRUCT_WITH_NEW_TARGET.has(construct.name) ? V(construct, 2) : null;
    let createIdx = -1;
    for (let j = constructIdx - 1; j >= 0; j--) {
      const c = all[j]!;
      if (!CREATE_THIS.has(c.name)) continue;
      if (V(c, 0) !== thisReg) continue;
      const closureOperand = c.name === "CreateThis" ? V(c, 2) : V(c, 1);
      if (closureOperand !== calleeReg) continue;
      createIdx = j;
      break;
    }
    if (createIdx < 0) continue;
    const localCreate = localIndexOf.get(all[createIdx]!.offset);
    const localConstruct = localIndexOf.get(construct.offset);
    const localSelect = localIndexOf.get(sel.offset);
    if (localCreate !== undefined) consumed.add(localCreate);
    // rtres-1213 (fixture 760): `CreateThis` takes `callee.prototype` from a
    // `GetById rP, callee, "prototype"` hermesc emits immediately before it;
    // the `new` re-reads it itself, so printing the read too made the
    // recompile (and a Proxy's `get` trap) see it twice. Fold it into the
    // `new` when it is that adjacent read in this block, nothing but
    // frame-local work separates `CreateThis` from the `Construct` (so the
    // read keeps its place relative to every observable step), and `rP` is
    // dead after `CreateThis` (overwritten before any read).
    if (localCreate !== undefined && localConstruct !== undefined && all[createIdx]!.name === "CreateThis" && createIdx > 0) {
      const get = all[createIdx - 1]!;
      const protoReg = V(all[createIdx]!, 1);
      const localGet = localIndexOf.get(get.offset);
      if (localGet !== undefined && GETBYID.test(get.name) && !get.name.startsWith("Try") && V(get, 0) === protoReg && V(get, 1) === calleeReg && strings.get(V(get, 3)) === "prototype" && protoReg !== calleeReg) {
        let quiet = true;
        let dead = V(all[createIdx]!, 0) === protoReg;
        for (let j = createIdx + 1; j <= constructIdx && quiet; j++) {
          const c = all[j]!;
          if (j < constructIdx && !(FRAME_LOCAL.test(c.name) || BINDING_READ.test(c.name))) quiet = false;
          if (j < constructIdx && writtenRegisters(c).includes(calleeReg)) quiet = false;
          if (!dead) {
            const w = writtenRegisters(c);
            if (c.operands.some((o, k) => o.role === "reg" && o.value === protoReg && !(k === 0 && w.includes(protoReg)))) quiet = false;
            else if (w.includes(protoReg)) dead = true;
          }
        }
        if (quiet && dead) consumed.add(localGet);
      }
    }
    // The `new` is emitted at the *Construct*, not at the SelectObject: the two
    // are not always adjacent, and an instruction between them can overwrite the
    // callee register (07-for-of-iterable v99 emits `NewArray r2, 0` between
    // `Construct …, r2, 2` and its `SelectObject`). `SelectObject` then reduces
    // to a move, because `new` always yields an object.
    if (localConstruct !== undefined) newSites.set(localConstruct, { at: localConstruct, dst, calleeReg, argCount: V(construct, construct.operands.length - 1), newTargetReg });
    if (localSelect !== undefined) selectObjects.set(localSelect, V(construct, 0));
    // Sweep 2026-11-29 `:copy` this: the last write of the this-slot before
    // the `Construct`, when it is `Mov <slot>, thisReg` in the same block and
    // nothing else reads the slot in between.
    if (localConstruct !== undefined && V(construct, construct.operands.length - 1) > 0) {
      for (let j = localConstruct - 1; j >= 0; j--) {
        const c = ins[j]!;
        if (c.operands.some((o, k) => o.role === "reg" && o.value === argBase && (k > 0 || !writtenRegisters(c).includes(argBase)))) break;
        if (!writtenRegisters(c).includes(argBase)) continue;
        if ((c.name === "Mov" || c.name === "MovLong") && V(c, 1) === thisReg && fnIndexOf.get(c.offset)! > createIdx) thisSlotMovs.set(j, localConstruct);
        break;
      }
    }
  }

  // §7.4 — `GetById rF, rO, …, "m"` followed by `CallN rD, rF, rO, …` is
  // `rO.m(…)`. The property read is elided, so the match is only taken when
  // nothing between the two touches `rF` or `rO` and nothing after the call
  // reads `rF` before overwriting it — then the elision provably drops no value.
  // Everything else goes through `Reflect.apply`, never `.bind` (PRIOR-ART §1.2
  // defect 4, EM-04).
  //
  // Worth the care: V8 derives a TypeError's text from the *call shape*, so
  // `rO.m(…)` reports "log.push is not a function" exactly as the original source
  // does, where `Reflect.apply(rF, rO, […])` reports "Function.prototype.apply
  // was called on undefined". The equivalence checker compares error messages.
  for (let i = 1; i < ins.length; i++) {
    const callInsn = ins[i]!;
    if (!CALL_N.has(callInsn.name)) continue;
    const calleeReg = V(callInsn, 1);
    const thisReg = V(callInsn, 2);
    let getIdx = -1;
    for (let j = i - 1; j >= 0; j--) {
      const c = ins[j]!;
      if (GETBYID.test(c.name) && !c.name.startsWith("Try") && V(c, 0) === calleeReg && V(c, 1) === thisReg) {
        getIdx = j;
        break;
      }
      // Anything that writes either register, or reads the callee register,
      // between the two ends the search.
      const written = writtenRegisters(c);
      if (written.includes(calleeReg) || written.includes(thisReg)) break;
      if (c.operands.some((o, k) => o.role === "reg" && o.value === calleeReg && k > 0)) break;
    }
    if (getIdx < 0 || consumed.has(getIdx)) continue;
    // Evaluation order (docs/BUGS.md 2026-11-09 "method read moved past an
    // intervening getter"): the fused `rO.m(…)` reads `.m` at the call, so
    // every instruction between the read and the call must be unobservable to
    // it. Otherwise the read stays a statement and the call a `methodRead`
    // `Reflect.apply(rF, rO, […])`, which call-shape R3e fuses on the final
    // statement shape by moving the intervening work into the first argument,
    // after the read, in order.
    //
    // Unobservable: frame-local instructions (FRAME_LOCAL), a fresh object or
    // array and its own-property initialisation before it escapes, and reads
    // of the global object's properties. The last is a modelled assumption: a
    // getter on the method's receiver that redefines a global binding read
    // between the two is not tracked (spec 05 section 7.4).
    let observable = false;
    const fresh = new Set<number>();
    const globals = new Set<number>();
    for (let j = 0; j < getIdx; j++) {
      const c = ins[j]!;
      for (const w of writtenRegisters(c)) globals.delete(w);
      if (c.name === "GetGlobalObject") globals.add(V(c, 0));
    }
    for (let j = getIdx + 1; j < i && !observable; j++) {
      const c = ins[j]!;
      const ok =
        FRAME_LOCAL.test(c.name) ||
        BINDING_READ.test(c.name) ||
        FRESH_OBJECT.test(c.name) ||
        (FRESH_OBJECT_INIT.test(c.name) && fresh.has(V(c, 0))) ||
        (GETBYID.test(c.name) && (globals.has(V(c, 1)) || globalOnly(V(c, 1))));
      if (!ok) {
        observable = true;
        break;
      }
      const isFresh = FRESH_OBJECT.test(c.name);
      for (const w of writtenRegisters(c)) {
        fresh.delete(w);
        globals.delete(w);
      }
      if (isFresh) fresh.add(V(c, 0));
      if (c.name === "GetGlobalObject") globals.add(V(c, 0));
    }
    let readLater = false;
    for (let j = i + 1; j < ins.length; j++) {
      const later = ins[j]!;
      if (writtenRegisters(later).includes(calleeReg)) break;
      if (later.operands.some((o, k) => o.role === "reg" && o.value === calleeReg && k > 0)) {
        readLater = true;
        break;
      }
    }
    if (readLater) continue;
    if (observable) {
      unfusedReads.add(i);
      continue;
    }
    consumed.add(getIdx);
    // The property *name* is a string id; the string table is only available at
    // lowering time, so the id travels through and is resolved there.
    methodCalls.set(i, { objReg: thisReg, name: String(V(ins[getIdx]!, 3)) });
  }

  void fnIndexOf;
  return { consumed, newSites, methodCalls, unfusedReads, selectObjects, instructions: ins, thisSlotMovs, blockId: block.id };
}

/** Registers holding the arguments of a frame-based call, `arg[0]` = `this`. */
/** Forward liveness of register `r` from instruction `from` of block `b`,
 *  conservative (unknown -> live): a read before a write on some path, where
 *  a `Call`/`Construct` reads its `argc` frame slots, `CallN` only its own
 *  operands, and any other call opcode counts as reading every register. */
function slotLiveAfter(f: LoweringContext, b: number, from: number, r: number): boolean {
  const seen = new Set<string>();
  const walk = (blk: number, at: number): boolean => {
    const key = `${blk}:${at}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const bb = f.cfg.blocks[blk];
    if (bb === undefined) return true;
    for (let i = at; i < bb.instructions.length; i++) {
      const insn = bb.instructions[i]!;
      if (CALL_N.has(insn.name)) {
        // explicit operands only; falls through to the operand scan below
      } else if (insn.name === "Call" || insn.name === "CallLong" || CONSTRUCT.has(insn.name)) {
        const argc = V(insn, insn.operands.length - 1);
        if (r <= f.argBase && r > f.argBase - argc) return true;
      } else if (/^(Call|Construct)/.test(insn.name)) {
        return true;
      }
      const w = writtenRegisters(insn);
      if (insn.operands.some((o, k) => o.role === "reg" && o.value === r && (k > 0 || !w.includes(r)))) return true;
      if (w.includes(r)) return false;
    }
    const succs = [...bb.succs.map((e) => e.to), ...(f.cfg.exceptionSuccs.get(blk) ?? [])];
    return succs.some((s2) => walk(s2, 0));
  };
  return walk(b, from);
}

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

// Per-instruction helpers of `lowerInstruction`, hoisted to module level so
// lowering allocates no closures per instruction.
function failAt(f: LoweringContext, insn: Instruction, msg: string): never {
  throw new Hbc2jsError(ErrorCode.E_EMIT_UNSUPPORTED, msg, { functionIndex: f.fn.index, offset: insn.offset, section: "emit/lower" });
}
function setReg(out: Stmt[], dst: number, value: Expr): void {
  out.push(assign(R(dst), value));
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

/**
 * True when register `r`, read by the instruction at `index` of the block
 * `plan` describes, statically holds a literal `undefined`: either the nearest
 * preceding write to `r` in this block is a `LoadConstUndefined`, or (no write
 * in the block before `index`) every write to `r` anywhere in the function is
 * one — hermesc hoists a shared `LoadConstUndefined` into the entry block and
 * reuses that register. Anything else answers false (the pre-fix full
 * descriptor half is then emitted); never a guess.
 */
function isLiteralUndefinedReg(f: LoweringContext, plan: BlockPlan, index: number, r: number): boolean {
  return regWrittenOnlyBy(f, plan, index, r, isLoadConstUndefined) || noDefinedWriterReaches(f, plan.instructions[index]!.offset, r);
}

/** True when every definition of `r` that reaches the instruction at
 *  `offset` is a `LoadConstUndefined` (or none: registers start `undefined`),
 *  walking backwards over normal and exceptional predecessors; a block entered
 *  through an exception edge may have thrown after any of its writes, so all
 *  of them count. Catches the `undefined` register hermesc loads once and
 *  reuses for something else after its last use, which the writer-only test
 *  above refuses (1132-class-accessor-undefined-reg-reused). */
function noDefinedWriterReaches(f: LoweringContext, offset: number, r: number): boolean {
  const blocks = f.cfg.blocks;
  const use = blocks.find((b) => b.start <= offset && offset < b.end);
  if (use === undefined) return false;
  const excPreds = new Map<number, number[]>();
  for (const [from, tos] of f.cfg.exceptionSuccs) for (const to of tos) excPreds.set(to, [...(excPreds.get(to) ?? []), from]);
  // scan one block's writes of `r` backwards from `limit` (exclusive); 1 = an
  // undefined load kills the path, 0 = no write, -1 = a defined write reaches
  const scan = (insns: readonly Instruction[], limit: number, lastOnly: boolean): number => {
    for (let i = limit - 1; i >= 0; i--) {
      if (!writtenRegisters(insns[i]!).includes(r)) continue;
      if (!isLoadConstUndefined(insns[i]!)) return -1;
      if (lastOnly) return 1;
    }
    return 0;
  };
  const first = scan(use.instructions, use.instructions.findIndex((i) => i.offset === offset), true);
  if (first !== 0) return first === 1;
  const seen = new Set<number>();
  const work: { id: number; exc: boolean }[] = [...use.preds.map((id) => ({ id, exc: false })), ...(excPreds.get(use.id) ?? []).map((id) => ({ id, exc: true }))];
  while (work.length > 0) {
    const { id, exc } = work.pop()!;
    const key = id * 2 + (exc ? 1 : 0);
    if (seen.has(key)) continue;
    seen.add(key);
    const b = blocks[id];
    if (b === undefined) return false;
    const got = scan(b.instructions, b.instructions.length, !exc);
    if (got === -1) return false;
    if (got === 1 && !exc) continue;
    for (const p of b.preds) work.push({ id: p, exc: false });
    for (const p of excPreds.get(id) ?? []) work.push({ id: p, exc: true });
  }
  return true;
}
const isLoadConstUndefined = (ins: Instruction): boolean => ins.name === "LoadConstUndefined";

/** Per-function register-writer index: for each register, the instructions
 *  that write it and their positions, in function order, plus each
 *  instruction's position (so a query neither rescans the function nor the
 *  block, and allocates nothing). */
export interface RegWriterIndex {
  readonly instructions: readonly Instruction[];
  readonly writersOf: ReadonlyMap<number, readonly Instruction[]>;
  readonly writerPosOf: ReadonlyMap<number, readonly number[]>;
  readonly posOf: ReadonlyMap<Instruction, number>;
}
export function buildRegWriterIndex(ins: readonly Instruction[]): RegWriterIndex {
  const writersOf = new Map<number, Instruction[]>();
  const writerPosOf = new Map<number, number[]>();
  const posOf = new Map<Instruction, number>();
  for (let p = 0; p < ins.length; p++) {
    const c = ins[p]!;
    posOf.set(c, p);
    for (const r of writtenRegisters(c)) {
      const list = writersOf.get(r);
      if (list === undefined) {
        writersOf.set(r, [c]);
        writerPosOf.set(r, [p]);
      } else {
        list.push(c);
        writerPosOf.get(r)!.push(p);
      }
    }
  }
  return { instructions: ins, writersOf, writerPosOf, posOf };
}
// Keyed by the emitter (one per emitted function) rather than by the
// instruction array: an identity-keyed cache on `fn.instructions` would
// silently stop hitting if a decoder ever handed out a fresh array per access,
// while `f` is the object every `lowerInstruction` call of a function shares.
const regWriterCache = new WeakMap<LoweringContext, RegWriterIndex>();
function regWriterIndex(f: LoweringContext): RegWriterIndex {
  let ix = regWriterCache.get(f);
  if (ix === undefined) regWriterCache.set(f, (ix = buildRegWriterIndex(f.fn.instructions)));
  return ix;
}

/**
 * True when every value register `r` can hold at the instruction at `index`
 * was written by an instruction satisfying `pred`: the nearest preceding
 * in-block write, or (no in-block write) every write in the function.
 */
function regWrittenOnlyBy(f: LoweringContext, plan: BlockPlan, index: number, r: number, pred: (ins: Instruction) => boolean): boolean {
  return regWrittenOnlyByIndexed(regWriterIndex(f), plan.instructions, index, r, pred);
}
/** `regWrittenOnlyBy` over an explicit index and block (exported for tests).
 *  A CFG block is a contiguous run of the function's instructions, so the
 *  nearest in-block write is the last writer of `r` positioned in
 *  `[blockStart, blockStart + index)`; a block that is not such a run (never
 *  expected) falls back to the plain backward scan. */
export function regWrittenOnlyByIndexed(ix: RegWriterIndex, block: readonly Instruction[], index: number, r: number, pred: (ins: Instruction) => boolean): boolean {
  const start = index > 0 ? ix.posOf.get(block[0]!) : undefined;
  if (index > 0 && (start === undefined || ix.instructions[start + index - 1] !== block[index - 1])) {
    for (let i = index - 1; i >= 0; i--) {
      const prev = block[i]!;
      if (writtenRegisters(prev).includes(r)) return pred(prev);
    }
  } else if (start !== undefined) {
    const pos = ix.writerPosOf.get(r);
    if (pos !== undefined) {
      // last writer position < start + index
      let lo = 0;
      let hi = pos.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (pos[mid]! < start + index) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0 && pos[lo - 1]! >= start) return pred(ix.writersOf.get(r)![lo - 1]!);
    }
  }
  const writers = ix.writersOf.get(r);
  if (writers === undefined) return false;
  for (const w of writers) if (!pred(w)) return false;
  return true;
}

const NUMERIC_CONST = new Set(["LoadConstZero", "LoadConstUInt8", "LoadConstInt", "LoadConstDouble"]);
/** A key register statically holding a number or a string other than "__proto__". */
function isStaticPlainKeyReg(f: LoweringContext, plan: BlockPlan, index: number, r: number): boolean {
  return regWrittenOnlyBy(f, plan, index, r, (ins) => NUMERIC_CONST.has(ins.name) || ((ins.name === "LoadConstString" || ins.name === "LoadConstStringLongIndex") && f.mod.strings.get(V(ins, 1)) !== "__proto__"));
}
const PARENT_LITERAL_OBJECT = new Set(["NewObjectWithParent", "NewObjectWithBufferAndParent"]);
/** Some write of `r` reaching `index` may be by an instruction `pred` accepts. */
function regMayBeWrittenBy(f: LoweringContext, plan: BlockPlan, index: number, r: number, pred: (ins: Instruction) => boolean): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const prev = plan.instructions[i]!;
    if (writtenRegisters(prev).includes(r)) return pred(prev);
  }
  return f.fn.instructions.some((ins) => writtenRegisters(ins).includes(r) && pred(ins));
}
const FRESH_LITERAL_OBJECT = new Set(["NewObject", "NewObjectWithBuffer", "NewObjectWithBufferLong"]);
// Hermes emits PutOwnByVal onto an array only for an array literal's spread
// tail, always with an integer index key; Array.prototype has no setters.
const FRESH_LITERAL_ARRAY = new Set(["NewArray", "NewFastArray", "NewArrayWithBuffer", "NewArrayWithBufferLong"]);
/** An object register statically holding a fresh array literal. */
function isFreshArrayReg(f: LoweringContext, plan: BlockPlan, index: number, r: number): boolean {
  return regWrittenOnlyBy(f, plan, index, r, (ins) => FRESH_LITERAL_ARRAY.has(ins.name));
}
/** An object register statically holding a fresh Object.prototype-parented literal object. */
function isFreshObjectReg(f: LoweringContext, plan: BlockPlan, index: number, r: number): boolean {
  return regWrittenOnlyBy(f, plan, index, r, (ins) => FRESH_LITERAL_OBJECT.has(ins.name));
}

function hasOwn(obj: Expr, key: Expr): Expr {
  return call(member(prop(prop(id("Object"), "prototype"), "hasOwnProperty"), lit("call"), false), [obj, key]);
}

function coerceThis(v: Expr): Expr {
  // "Primitives are boxed, null/undefined produce the global object."
  return { k: "cond", test: { k: "logical", op: "||", left: bin("===", v, lit("null")), right: bin("===", v, UNDEF) }, then: id("globalThis"), else: call(id("Object"), [v]) };
}

/** §7.4 — `Reflect.apply`, never `.bind` (PRIOR-ART §1.2 defect 4, EM-04). */
function applyCall(callee: Expr, args: readonly Expr[]): Expr {
  return call(prop(id("Reflect"), "apply"), [callee, args[0] ?? UNDEF, { k: "array", elements: args.slice(1) }]);
}

function defineProperty(obj: Expr, key: Expr, entries: readonly { key: string; value: Expr }[], enumerable: boolean, configurable = true): Stmt {
  const props = entries.map((e) => ({ key: e.key, computed: false, value: e.value }));
  props.push({ key: "enumerable", computed: false, value: lit(enumerable ? "true" : "false") });
  props.push({ key: "configurable", computed: false, value: lit(configurable ? "true" : "false") });
  return { k: "expr", expr: call(prop(id("Object"), "defineProperty"), [obj, key, { k: "object", props }]) };
}

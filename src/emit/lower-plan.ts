// docs/specs/05-emitter.md §7.4–§7.5 — per-block lowering plan (the `new`
// triple, method-call fusion) and frame-slot liveness used by call lowering.
import type { Instruction } from "../disasm/decode.ts";
import type { BasicBlock } from "../cfg/types.ts";
import { writtenRegisters } from "../cfg/reg-effects.ts";
import type { LoweringContext } from "./lower-core.ts";
import { GETBYID, V } from "./lower-core.ts";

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

export const CREATE_THIS = new Set(["CreateThis", "CreateThisForNew", "CreateThisForSuper"]);
export const CONSTRUCT = new Set(["Construct", "ConstructLong"]);
// `super(…)` in a derived constructor is the same triple with
// `CreateThisForSuper` + `CallWithNewTarget` in place of `CreateThis` +
// `Construct` (measured on 33-class-inheritance-super v99, functions #0 and #4).
export const CONSTRUCT_WITH_NEW_TARGET = new Set(["CallWithNewTarget", "CallWithNewTargetLong"]);
export const CALL_N = new Set(["Call1", "Call2", "Call3", "Call4"]);
// Instructions that neither read nor write state a getter could observe or
// change: registers, constants, environments being created, fresh allocations.
export const FRAME_LOCAL = /^(Mov|MovLong|LoadConst\w*|LoadParam|LoadParamLong|GetGlobalObject|GetEnvironment|GetParentEnvironment|GetClosureEnvironment|Create(Function|Inner)?Environment\w*|CreateClosure\w*|CreateGeneratorClosure\w*|CreateAsyncClosure\w*|GetNewTarget|GetArgumentsLength|ReifyArguments\w*|CreateRegExp|GetBuiltinClosure)$/;
// Closure-variable reads run no code; like global-object property reads below
// they are treated as unobservable (modelled assumption, spec 05 section 7.4:
// a getter on the method that writes a binding read in between is not tracked).
export const BINDING_READ = /^LoadFromEnvironment\w*$/;
// A fresh object, and own-property definitions on it before it escapes.
export const FRESH_OBJECT = /^(NewObject|NewObjectWithBuffer\w*|NewArray|NewArrayWithBuffer\w*|NewFastArray)$/;
export const FRESH_OBJECT_INIT = /^(PutOwnBySlotIdx\w*|PutNewOwnById\w*|PutNewOwnNEById\w*|PutOwnByIndex\w*|DefineOwnInDenseArray\w*)$/;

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

  // rtres-1213 fold (fixture 760), shared by both pairings below.
  const foldPrototypeRead = (createIdx: number, constructIdx: number, calleeReg: number): void => {
    if (localIndexOf.has(all[createIdx]!.offset) && localIndexOf.has(all[constructIdx]!.offset) && all[createIdx]!.name === "CreateThis" && createIdx > 0) {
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
  };

  const pairedConstructs = new Set<number>();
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
    pairedConstructs.add(constructIdx);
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
    foldPrototypeRead(createIdx, constructIdx, calleeReg);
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

  // A discarded `new F()` (`new F();` as a statement): hermesc drops the pure
  // `SelectObject` but keeps the effectful `CreateThis[ForNew]`, written
  // straight into the outgoing this-slot (`argBase`), so the loop above has no
  // SelectObject to key on. The `Construct` already prints `new F()`; the
  // CreateThis is folded into it under the same pairing rule as above (its
  // closure operand is the Construct's callee), and only when nothing but the
  // Construct can see the allocation: the CreateThis writes the this-slot
  // itself, nothing reads that register explicitly between the two, and
  // nothing in between rewrites the callee. Lowered alone it printed a second
  // `F.prototype` read the source never makes (fixtures 1310, 1501).
  for (let k = 0; k < all.length; k++) {
    const construct = all[k]!;
    if (!CONSTRUCT.has(construct.name) || pairedConstructs.has(k)) continue;
    const calleeReg = V(construct, 1);
    let createIdx = -1;
    for (let j = k - 1; j >= 0; j--) {
      const c = all[j]!;
      if (CREATE_THIS.has(c.name)) {
        const closureOperand = c.name === "CreateThis" ? V(c, 2) : V(c, 1);
        if (c.name !== "CreateThisForSuper" && V(c, 0) === argBase && closureOperand === calleeReg) createIdx = j;
        break;
      }
      if (CONSTRUCT.has(c.name) || CONSTRUCT_WITH_NEW_TARGET.has(c.name)) break;
      if (writtenRegisters(c).includes(calleeReg) || writtenRegisters(c).includes(argBase)) break;
      if (c.operands.some((o) => o.role === "reg" && o.value === argBase)) break;
    }
    if (createIdx < 0) continue;
    const localCreate = localIndexOf.get(all[createIdx]!.offset);
    if (localCreate !== undefined) consumed.add(localCreate);
    foldPrototypeRead(createIdx, k, calleeReg);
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

/** Forward liveness of register `r` from instruction `from` of block `b`,
 *  conservative (unknown -> live): a read before a write on some path, where
 *  a `Call`/`Construct` reads its `argc` frame slots, `CallN` only its own
 *  operands, and any other call opcode counts as reading every register. */
export function slotLiveAfter(f: LoweringContext, b: number, from: number, r: number): boolean {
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

// docs/specs/05-emitter.md §7 — static register facts for lowering: which
// instruction kinds can have written a register at a given point.
import type { Instruction } from "../disasm/decode.ts";
import { writtenRegisters } from "../cfg/reg-effects.ts";
import type { LoweringContext } from "./lower-core.ts";
import { V } from "./lower-core.ts";
import type { BlockPlan } from "./lower-plan.ts";

/**
 * True when register `r`, read by the instruction at `index` of the block
 * `plan` describes, statically holds a literal `undefined`: either the nearest
 * preceding write to `r` in this block is a `LoadConstUndefined`, or (no write
 * in the block before `index`) every write to `r` anywhere in the function is
 * one — hermesc hoists a shared `LoadConstUndefined` into the entry block and
 * reuses that register. Anything else answers false (the pre-fix full
 * descriptor half is then emitted); never a guess.
 */
export function isLiteralUndefinedReg(f: LoweringContext, plan: BlockPlan, index: number, r: number): boolean {
  return regWrittenOnlyBy(f, plan, index, r, isLoadConstUndefined) || noDefinedWriterReaches(f, plan.instructions[index]!.offset, r);
}

/** True when every definition of `r` that reaches the instruction at
 *  `offset` is a `LoadConstUndefined` (or none: registers start `undefined`),
 *  walking backwards over normal and exceptional predecessors; a block entered
 *  through an exception edge may have thrown after any of its writes, so all
 *  of them count. Catches the `undefined` register hermesc loads once and
 *  reuses for something else after its last use, which the writer-only test
 *  above refuses (1132-class-accessor-undefined-reg-reused). */
export function noDefinedWriterReaches(f: LoweringContext, offset: number, r: number): boolean {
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
export const isLoadConstUndefined = (ins: Instruction): boolean => ins.name === "LoadConstUndefined";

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
export const regWriterCache = new WeakMap<LoweringContext, RegWriterIndex>();
export function regWriterIndex(f: LoweringContext): RegWriterIndex {
  let ix = regWriterCache.get(f);
  if (ix === undefined) regWriterCache.set(f, (ix = buildRegWriterIndex(f.fn.instructions)));
  return ix;
}

/**
 * True when every value register `r` can hold at the instruction at `index`
 * was written by an instruction satisfying `pred`: the nearest preceding
 * in-block write, or (no in-block write) every write in the function.
 */
export function regWrittenOnlyBy(f: LoweringContext, plan: BlockPlan, index: number, r: number, pred: (ins: Instruction) => boolean): boolean {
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

export const NUMERIC_CONST = new Set(["LoadConstZero", "LoadConstUInt8", "LoadConstInt", "LoadConstDouble"]);
/** A key register statically holding a number or a string other than "__proto__". */
export function isStaticPlainKeyReg(f: LoweringContext, plan: BlockPlan, index: number, r: number): boolean {
  return regWrittenOnlyBy(f, plan, index, r, (ins) => NUMERIC_CONST.has(ins.name) || ((ins.name === "LoadConstString" || ins.name === "LoadConstStringLongIndex") && f.mod.strings.get(V(ins, 1)) !== "__proto__"));
}
export const PARENT_LITERAL_OBJECT = new Set(["NewObjectWithParent", "NewObjectWithBufferAndParent"]);
/** Some write of `r` reaching `index` may be by an instruction `pred` accepts. */
export function regMayBeWrittenBy(f: LoweringContext, plan: BlockPlan, index: number, r: number, pred: (ins: Instruction) => boolean): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const prev = plan.instructions[i]!;
    if (writtenRegisters(prev).includes(r)) return pred(prev);
  }
  return f.fn.instructions.some((ins) => writtenRegisters(ins).includes(r) && pred(ins));
}
export const FRESH_LITERAL_OBJECT = new Set(["NewObject", "NewObjectWithBuffer", "NewObjectWithBufferLong"]);
// Hermes emits PutOwnByVal onto an array only for an array literal's spread
// tail, always with an integer index key; Array.prototype has no setters.
export const FRESH_LITERAL_ARRAY = new Set(["NewArray", "NewFastArray", "NewArrayWithBuffer", "NewArrayWithBufferLong"]);
/** An object register statically holding a fresh array literal. */
export function isFreshArrayReg(f: LoweringContext, plan: BlockPlan, index: number, r: number): boolean {
  return regWrittenOnlyBy(f, plan, index, r, (ins) => FRESH_LITERAL_ARRAY.has(ins.name));
}
/** An object register statically holding a fresh Object.prototype-parented literal object. */
export function isFreshObjectReg(f: LoweringContext, plan: BlockPlan, index: number, r: number): boolean {
  return regWrittenOnlyBy(f, plan, index, r, (ins) => FRESH_LITERAL_OBJECT.has(ins.name));
}

/** Whether `reg` holds the global object at block instruction `index`: its
 *  last write earlier in the block is `GetGlobalObject`, or (no write in the
 *  block) every write of it function-wide is. */
export function readsGlobalObject(f: LoweringContext, plan: BlockPlan, index: number, reg: number): boolean {
  return regWrittenOnlyBy(f, plan, index, reg, isGetGlobalObject);
}
const isGetGlobalObject = (ins: Instruction): boolean => ins.name === "GetGlobalObject";

// src/analysis/this-free.ts -- module-level proof that an environment slot
// only ever holds closures whose bytecode never reads `this` (or
// `undefined`/empty), docs/specs/passes/04-call-shape.md section 4, R3j.
//
// Nothing here is a pass: the framework hands the result to stage B as
// `ModuleView.thisFreeSlot` (src/passes/tree.ts), which `call-shape` reads to
// fold hermesc's junk-receiver `Reflect.apply(_eN_k, 0, [a...])` into
// `_eN_k(a...)`. Every refusal below is conservative: a slot whose stores
// are not all visible, or whose stored value is anything but a this-free
// closure (or `undefined`/empty, which throws the same `TypeError` from both
// call forms), is not in the set.
import type { ModuleAnalysis } from "../cfg/types.ts";
import type { DecodedFunction, Instruction } from "../disasm/decode.ts";
import { writtenRegisters } from "../cfg/reg-effects.ts";

const CLOSURE = /^CreateClosure(LongIndex)?$/;
const ENV_STORE = /^Store(NP)?ToEnvironment(L)?$/;
/** Opcodes through which a function observes its own receiver. `LoadParam 0`
 *  is the strict-mode receiver; an arrow's lexical `this` is its parent's
 *  `LoadParam 0`/`LoadThisNS` stored into an env, never the arrow's own. */
const READS_THIS = /^(LoadThisNS|CoerceThisNS|DirectEval)$/;

/** Bytecode never reads its own `this`. */
export function isThisFree(fn: DecodedFunction): boolean {
  for (const ins of fn.instructions) {
    if (READS_THIS.test(ins.name)) return false;
    if ((ins.name === "LoadParam" || ins.name === "LoadParamLong") && ins.operands[1]?.value === 0) return false;
  }
  return true;
}

/** `${env}:${slot}` of every env slot proved to hold only this-free closures
 *  (or `undefined`/empty). Empty when any function fails to decode (its
 *  stores would be invisible). */
export function thisFreeSlots(analysis: ModuleAnalysis): ReadonlySet<string> {
  const out = new Set<string>();
  const mod = analysis.module;
  const fns: DecodedFunction[] = [];
  try {
    for (let f = 0; f < mod.functions.length; f++) fns.push(analysis.decoded(f));
  } catch {
    return out;
  }
  const g = analysis.envGraph;

  // (1) Stores the env graph could not attribute to one environment.
  const badSlotIndex = new Set<number>();
  for (const u of g.unresolved) if (u.kind === "store") badSlotIndex.add(u.slot);
  for (const s of g.slots) for (const a of s.accesses) if (a.kind === "store" && a.env === null) badSlotIndex.add(a.slot);
  // A function created over more than one environment (closure copies, or
  // W_AMBIGUOUS_CLOSURE_ENV) has its accesses recorded against one chain
  // only; every environment on any of its creation chains is unreliable.
  const badEnv = new Set<number>();
  for (const sites of g.closureCreationSites.values()) {
    const envs = new Set(sites.values());
    if (envs.size <= 1) continue;
    for (let e of envs) {
      while (e !== null && e !== undefined && !badEnv.has(e)) {
        badEnv.add(e);
        e = g.nodes[e]?.parent ?? null;
      }
    }
  }

  const thisFree = new Map<number, boolean>();
  const freeFn = (f: number): boolean => {
    let v = thisFree.get(f);
    if (v === undefined) thisFree.set(f, (v = fns[f] !== undefined && isThisFree(fns[f]!)));
    return v;
  };
  const insAt = new Map<number, Map<number, Instruction>>();
  const at = (f: number, offset: number): Instruction | undefined => {
    let m = insAt.get(f);
    if (m === undefined) insAt.set(f, (m = new Map(fns[f]!.instructions.map((i) => [i.offset, i]))));
    return m.get(offset);
  };
  const writeOk = (ins: Instruction): boolean => {
    if (ins.name === "LoadConstUndefined" || ins.name === "LoadConstEmpty") return true;
    const target = CLOSURE.test(ins.name) ? ins.operands.find((o) => o.role === "function")?.value : undefined;
    return target !== undefined && freeFn(target);
  };
  /** The write of `reg` that reaches the store at `offset` from inside its
   *  own basic block (straight-line: an exception leaves the block, so the
   *  store sees the block's last earlier write), or `undefined` when the
   *  block has none before it (or the CFG is unavailable). */
  const localWrite = (f: number, offset: number, reg: number): Instruction | null | undefined => {
    let blocks: readonly { readonly instructions: readonly Instruction[] }[];
    try {
      blocks = analysis.cfg(f).blocks;
    } catch {
      return undefined;
    }
    for (const b of blocks) {
      const i = b.instructions.findIndex((x) => x.offset === offset);
      if (i < 0) continue;
      for (let j = i - 1; j >= 0; j--) if (writtenRegisters(b.instructions[j]!).includes(reg)) return b.instructions[j]!;
      return undefined;
    }
    return undefined;
  };
  const regOk = new Map<string, boolean>();
  // (2) The stored value: the write reaching the store inside its block, else
  // every write of `reg` anywhere in `f` is a this-free closure or
  // `undefined`/empty (a register never written is `undefined`).
  const storedOk = (f: number, reg: number): boolean => {
    const key = `${f}:${reg}`;
    let v = regOk.get(key);
    if (v !== undefined) return v;
    v = true;
    for (const ins of fns[f]!.instructions) {
      if (!writtenRegisters(ins).includes(reg) || writeOk(ins)) continue;
      v = false;
      break;
    }
    regOk.set(key, v);
    return v;
  };

  for (const s of g.slots) {
    if (badEnv.has(s.env) || badSlotIndex.has(s.slot)) continue;
    let stores = 0;
    let ok = true;
    for (const a of s.accesses) {
      if (a.kind !== "store") continue;
      const ins = fns[a.functionIndex] === undefined ? undefined : at(a.functionIndex, a.offset);
      const reg = ins?.operands[2]?.value;
      const local = ins !== undefined && reg !== undefined ? localWrite(a.functionIndex, a.offset, reg) : undefined;
      const valueOk = local !== undefined && local !== null ? writeOk(local) : reg !== undefined && storedOk(a.functionIndex, reg);
      if (ins === undefined || !ENV_STORE.test(ins.name) || reg === undefined || !valueOk) {
        ok = false;
        break;
      }
      stores++;
    }
    if (ok && stores > 0) out.add(`${s.env}:${s.slot}`);
  }
  return out;
}

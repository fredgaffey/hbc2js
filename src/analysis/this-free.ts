// src/analysis/this-free.ts -- module-level proof that an environment slot
// only ever holds closures whose bytecode never reads `this` (or
// `undefined`/empty), docs/specs/passes/04-call-shape.md section 4, R3j.
//
// Nothing here is a pass: the framework hands the result to stage B as
// `ModuleView.thisFreeSlot` (src/passes/tree.ts), which `call-shape` reads to
// fold hermesc's junk-receiver `Reflect.apply(_eN_k, 0, [a...])` into
// `_eN_k(a...)` (R3j) and `Reflect.apply(rN, 0, [a...])` after
// `rN = _eN_k` into `rN(a...)` (R3l). Every refusal below is conservative: a slot whose stores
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
    // Scoped analysis (fn-fast-1214): only the family -- every closure a
    // family function stores was created in the family.
    for (let f = 0; f < mod.functions.length; f++) {
      if (analysis.scope !== undefined && !analysis.scope.has(f)) fns.length = f + 1;
      else fns.push(analysis.decoded(f));
    }
  } catch {
    return out;
  }
  const g = analysis.envGraph;

  // (1) Stores the env graph could not attribute to one environment.
  const badSlotIndex = new Set<number>();
  for (const u of g.unresolved) if (u.kind === "store") badSlotIndex.add(u.slot);
  for (const s of g.slots) for (const a of s.accesses) if (a.kind === "store" && a.env === null) badSlotIndex.add(a.slot);
  // A function created over more than one environment without per-site
  // copies (W_AMBIGUOUS_CLOSURE_ENV, or a G2 factory) has its accesses
  // recorded against one chain only and no remap says where else they land:
  // every environment on any of its creation chains is unreliable.
  const badEnv = new Set<number>();
  for (const [f, sites] of g.closureCreationSites) {
    const envs = new Set(sites.values());
    if (envs.size <= 1 || (g.closureCopies.has(f) && !g.closureFactories.has(f))) continue;
    for (let e of envs) {
      while (e !== null && e !== undefined && !badEnv.has(e)) {
        badEnv.add(e);
        e = g.nodes[e]?.parent ?? null;
      }
    }
  }
  // A per-site copy's subtree has its accesses recorded against copy 0's
  // chain and is emitted once per copy with each name rewritten through a
  // composition of `ClosureCopy.envRemap`s (src/emit/index.ts
  // `composeRemap`): every name a recorded access can take in any copy is
  // reachable from the recorded env over the union of all remap edges. A
  // store is counted against every such environment (an over-approximation:
  // more stores only refuse more slots).
  const remapEdges = new Map<number, Set<number>>();
  for (const copies of g.closureCopies.values()) {
    for (const c of copies) {
      for (const [from, to] of c.envRemap) {
        let l = remapEdges.get(from);
        if (l === undefined) remapEdges.set(from, (l = new Set()));
        l.add(to);
      }
    }
  }
  const reachCache = new Map<number, readonly number[]>();
  const reach = (e: number): readonly number[] => {
    let v = reachCache.get(e);
    if (v !== undefined) return v;
    const seen = new Set<number>([e]);
    const stack = [e];
    while (stack.length > 0) for (const n of remapEdges.get(stack.pop()!) ?? []) if (!seen.has(n)) (seen.add(n), stack.push(n));
    reachCache.set(e, (v = [...seen]));
    return v;
  };

  const thisFree = new Map<number, boolean>();
  const freeFn = (f: number): boolean => {
    let v = thisFree.get(f);
    if (v === undefined) {
      // A scoped analysis skipped `f` above when it is outside the family
      // (e.g. a closure the global function creates); read it on demand.
      let body = fns[f];
      if (body === undefined && analysis.scope !== undefined && f >= 0 && f < mod.functions.length) {
        try {
          body = analysis.decoded(f);
        } catch {
          body = undefined;
        }
      }
      thisFree.set(f, (v = body !== undefined && isThisFree(body)));
    }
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

  // (3) Every store, checked once, then attributed to every environment it
  // can name. A slot is proved when it has at least one store, all of them
  // pass, none of the environments involved is unreliable, and no view
  // write (`envViewStores`, not in `accesses`) targets it.
  const storeOk = (a: { readonly functionIndex: number; readonly offset: number }): boolean => {
    const ins = fns[a.functionIndex] === undefined ? undefined : at(a.functionIndex, a.offset);
    const reg = ins?.operands[2]?.value;
    if (ins === undefined || !ENV_STORE.test(ins.name) || reg === undefined) return false;
    const local = localWrite(a.functionIndex, a.offset, reg);
    return local !== undefined && local !== null ? writeOk(local) : storedOk(a.functionIndex, reg);
  };
  const verdict = new Map<string, boolean>();
  for (const s of g.slots) {
    for (const a of s.accesses) {
      if (a.kind !== "store") continue;
      const ok = !badEnv.has(s.env) && storeOk(a);
      for (const e of reach(s.env)) {
        const key = `${e}:${s.slot}`;
        verdict.set(key, (verdict.get(key) ?? true) && ok && !badEnv.has(e) && !badSlotIndex.has(s.slot) && !g.envViewStores.has(key));
      }
    }
  }
  for (const [key, ok] of verdict) if (ok) out.add(key);
  return out;
}

// docs/specs/passes/38-closure-naming.md section 3: the module-level half of
// `closure-naming`. An env slot `_e<env>_<slot>` is a CANDIDATE for a
// readable name when the whole module agrees on what it holds: exactly one
// store anywhere, made by the environment's own owner function, of a value
// the owner created in the same basic block with `Create*Closure` over a
// function whose bytecode name is a plain identifier. Everything the AST of
// a single function cannot see is settled here (other functions' stores,
// unresolved accesses, per-site copies, factories, view writes); the
// owner-frame AST half (store position, the declaration, hygiene across every
// nested body) is `src/passes/closure-naming/match.ts`.
import type { ModuleAnalysis } from "../cfg/types.ts";
import type { DecodedFunction, Instruction } from "../disasm/decode.ts";
import { writtenRegisters } from "../cfg/reg-effects.ts";

const CLOSURE = /^Create(Generator|Async)?Closure(LongIndex)?$/;
const ENV_STORE = /^Store(NP)?ToEnvironment(L)?$/;
const IDENT = /^[A-Za-z_$][\w$]*$/;
/** Names the emitter itself mints: never a recovered source name. */
const EMITTER = /^(_fn\d+|_e\d+_\d+|_mk\d+|_c\d+|r\d+(_\d+)?|a\d+|v\d+|__.*|_exc\d+|L\d+|__state\d+)$/;

export interface ClosureSlotCandidate {
  /** The emitted slot name, `_e<env>_<slot>`. */
  readonly slotName: string;
  /** The stored closure's bytecode name. */
  readonly name: string;
}

export interface ClosureSlotCensus {
  /** Candidates keyed by the env's owner function index. */
  readonly byOwner: ReadonlyMap<number, readonly ClosureSlotCandidate[]>;
  /** Every slot (`env:slot`) and the number of distinct functions accessing it. */
  readonly functionsPerSlot: ReadonlyMap<string, number>;
}

/** Computed once per module (`ModuleView.closureSlotNames`). Empty when any
 *  function fails to decode: its accesses would be invisible. */
export function closureSlotCensus(analysis: ModuleAnalysis): ClosureSlotCensus {
  const byOwner = new Map<number, ClosureSlotCandidate[]>();
  const functionsPerSlot = new Map<string, number>();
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
    return { byOwner, functionsPerSlot };
  }
  const g = analysis.envGraph;
  const badSlotIndex = new Set<number>();
  for (const u of g.unresolved) badSlotIndex.add(u.slot);
  // Any env a per-site copy or a factory can rename into or out of, and any
  // env on the chain of a function created over more than one env.
  const badEnv = new Set<number>();
  const taint = (e: number | null | undefined): void => {
    while (e !== null && e !== undefined && !badEnv.has(e)) {
      badEnv.add(e);
      e = g.nodes[e]?.parent ?? null;
    }
  };
  for (const copies of g.closureCopies.values()) for (const c of copies) for (const [from, to] of c.envRemap) (taint(from), taint(to));
  for (const [f, sites] of g.closureCreationSites) {
    const envs = new Set(sites.values());
    if (envs.size > 1 || g.closureFactories.has(f)) for (const e of envs) taint(e);
  }
  for (const f of g.closureFactories) taint(g.closureEnvOf.get(f));

  const blockOf = (f: number, offset: number): readonly Instruction[] | undefined => {
    try {
      for (const b of analysis.cfg(f).blocks) if (b.instructions.some((x) => x.offset === offset)) return b.instructions;
    } catch {
      return undefined;
    }
    return undefined;
  };
  for (const s of g.slots) {
    const key = `${s.env}:${s.slot}`;
    functionsPerSlot.set(key, new Set(s.accesses.map((a) => a.functionIndex)).size);
    if (s.strategy !== "lexical" || badEnv.has(s.env) || badSlotIndex.has(s.slot) || g.envViewStores.has(key)) continue;
    if (s.accesses.some((a) => a.env === null)) continue;
    const stores = s.accesses.filter((a) => a.kind === "store");
    const owner = g.nodes[s.env]?.ownerFunction;
    if (stores.length !== 1 || owner === undefined || stores[0]!.functionIndex !== owner) continue;
    const block = blockOf(owner, stores[0]!.offset);
    if (block === undefined) continue;
    const at = block.findIndex((x) => x.offset === stores[0]!.offset);
    const ins = block[at]!;
    const reg = ins.operands[2]?.value;
    if (!ENV_STORE.test(ins.name) || reg === undefined) continue;
    let def: Instruction | undefined;
    for (let j = at - 1; j >= 0 && def === undefined; j--) if (writtenRegisters(block[j]!).includes(reg)) def = block[j]!;
    if (def === undefined || !CLOSURE.test(def.name)) continue;
    const target = def.operands.find((o) => o.role === "function")?.value;
    const name = target === undefined ? "" : (mod.functions[target]?.name ?? "");
    if (!IDENT.test(name) || EMITTER.test(name)) continue;
    let list = byOwner.get(owner);
    if (list === undefined) byOwner.set(owner, (list = []));
    list.push({ slotName: `_e${s.env}_${s.slot}`, name });
  }
  // Two slots of one owner claiming one name: neither is that name's binding.
  for (const [owner, list] of byOwner) {
    const counts = new Map<string, number>();
    for (const c of list) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
    const kept = list.filter((c) => counts.get(c.name) === 1);
    if (kept.length === 0) byOwner.delete(owner);
    else byOwner.set(owner, kept);
  }
  return { byOwner, functionsPerSlot };
}

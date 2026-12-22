// Pure tree helpers shared by the stage-A passes. Nothing here mutates.
//
// This is *framework*, not a pass: D12a's import boundary (a pass may reach
// only `src/passes/**` and `src/structure`'s public IR) is enforced on
// `src/passes/<name>/**`, and this file exists so a pass never has to reach
// past it. In particular the first-test proof below borrows the emitter's own
// `conditionFor`, so a pass can never disagree with the printer about a
// condition's polarity.
import { closureSlotCensus } from "../analysis/closure-slots.ts";
import type { ClosureSlotCandidate } from "../analysis/closure-slots.ts";
import { conditionFor } from "../emit/conds.ts";
import type { Expr } from "../emit/ast.ts";
import type { Instruction } from "../disasm/decode.ts";
import type { BlockId } from "../cfg/types.ts";
import type { ModuleAnalysis } from "../cfg/types.ts";
import { hasDestOperand0, writtenRegisters } from "../cfg/reg-effects.ts";
import { children } from "../structure/ir.ts";
import type { LabelId, Stmt, StructuredFunction } from "../structure/ir.ts";
import { postOrder } from "./driver.ts";
import { getBuiltinTable } from "../tables/registry.ts";
import { argSlotBase } from "../emit/semantics.ts";
import { babelAsyncSlots } from "../analysis/babel-async.ts";
import { thisFreeSlots } from "../analysis/this-free.ts";
import { templateIdCensus } from "../analysis/template-ids.ts";
import type { TemplateIdCensus } from "../analysis/template-ids.ts";
import { passTimingNow, recordPassTime } from "./timing.ts";
import type { PassContext } from "./types.ts";

export type { BlockId } from "../cfg/types.ts";
export type { Instruction } from "../disasm/decode.ts";
export { hasDestOperand0, writtenRegisters } from "../cfg/reg-effects.ts";
export type { FunctionCfg } from "../cfg/types.ts";
/** The function index a `Create*Closure` instruction creates (closure-inline, spec 32). */
export { closureFunctionId } from "../emit/lower.ts";

/**
 * F6 (spec `docs/specs/passes/01-framework-fixes.md`): a read-only,
 * whole-module view built once per module by `src/passes/index.ts` and handed
 * to every pass as `ctx.module`. Framework, so it may reach into `src/cfg`
 * (`ModuleAnalysis`) even though a pass itself never may — by convention only
 * the naming rungs and `jsx-recover` read it; nothing in batch 1 does.
 */
export interface ModuleView {
  readonly functionCount: number;
  /** `""` when the function is anonymous. */
  functionName(index: number): string;
  isGlobalFunction(index: number): boolean;
  envSlotAccesses(env: number, slot: number): readonly { readonly functionIndex: number; readonly offset: number }[];
  /**
   * `src/deps`' confirmed-package verdict for this module, when the caller
   * computed one (it is a separate, opt-in analysis — `hbc2js deps`, not the
   * decompile pipeline this ladder runs under); `null` otherwise, which is
   * what every `ctx.module` is in batch 1.
   */
  depsVerdict(): readonly { readonly module: number; readonly package: string; readonly confidence: number }[] | null;
  /**
   * docs/specs/passes/34-babel-async-helper.md: `true` when env slot
   * (`env`, `slot`) -- `_e<env>_<slot>` in emitted text -- is proved to hold
   * `interopRequireDefault(require(<Babel's asyncToGenerator module>))`, so
   * its `.default` is Babel's async driver. Computed on first call, once per
   * module (`src/analysis/babel-async.ts`).
   */
  babelAsyncSlot?(env: number, slot: number): boolean;
  /**
   * docs/specs/passes/04-call-shape.md section 4, R3j: `true` when every
   * value ever stored into env slot (`env`, `slot`) is a closure whose
   * bytecode never reads `this` (or `undefined`/empty), with every store
   * visible. Computed on first call, once per module
   * (`src/analysis/this-free.ts`).
   */
  thisFreeSlot?(env: number, slot: number): boolean;
  /**
   * docs/specs/passes/38-closure-naming.md section 3: the env slots owned by
   * function `owner` that hold exactly one named closure, stored once by the
   * owner (`src/analysis/closure-slots.ts`). Computed on first call, once per
   * module.
   */
  closureSlotNames?(owner: number): readonly ClosureSlotCandidate[];
  /**
   * docs/specs/passes/03-global-access.md section 9: `true` when the
   * module's global code executes `DeclareGlobalVar name`. Computed on first
   * call, once per module.
   */
  globalVarDeclared?(name: string): boolean;
  /**
   * Same section: the bytecode names of function `index` and of every
   * function that (transitively) creates it (env-graph closure creation
   * sites), plus the bytecode names of every function one of those creates
   * -- names the emitter or `fn-naming` may print as a binding function or
   * class name in a scope around a read.
   */
  enclosingFunctionNames?(index: number): ReadonlySet<string>;
  /**
   * docs/specs/passes/14-template-literal.md section 4, T2 guard 5: how many
   * `getTemplateObject` sites in the whole module use tagged-template id
   * `id`; `Infinity` when some site's id is unknown
   * (`src/analysis/template-ids.ts`). Computed on first call, once per module.
   */
  templateIdSites?(id: number): number;
}

/** Builds `ctx.module` from the same `ModuleAnalysis` the pass pipeline already has in hand. */
/** The whole-bundle facts a module view computes on demand, kept per
 *  analysis (export-perf-1215): each one decodes every function, and a fresh
 *  view is built per pass hook -- per export module -- so holding them on the
 *  view made the export render phase modules x functions (a 72k-function
 *  bundle sat 35+ minutes in it). They depend on the analysis alone. */
interface ModuleFacts {
  babel?: ReadonlySet<string>;
  thisFree?: ReadonlySet<string>;
  closureSlots?: ReturnType<typeof closureSlotCensus>;
  templateIds?: TemplateIdCensus;
  globalVars?: ReadonlySet<string>;
  /** creator function index -> the functions it creates (closure creation sites). */
  created?: Map<number, number[]>;
  /** bytecode function name -> how many functions carry it. */
  nameCount?: Map<string, number>;
  /** `env:slot` -> the first `envGraph.slots` entry for it (what `find` returned). */
  slotIndex?: Map<string, ModuleAnalysis["envGraph"]["slots"][number]>;
}
const MODULE_FACTS = new WeakMap<ModuleAnalysis, ModuleFacts>();

export function buildModuleView(analysis: ModuleAnalysis): ModuleView {
  const mod = analysis.module;
  let facts = MODULE_FACTS.get(analysis);
  if (facts === undefined) MODULE_FACTS.set(analysis, (facts = {}));
  const f = facts;
  return {
    globalVarDeclared(name: string): boolean {
      if (f.globalVars === undefined) {
        const out = new Set<string>();
        try {
          for (const ins of analysis.decoded(mod.header.globalCodeIndex).instructions) {
            if (ins.name === "DeclareGlobalVar") out.add(mod.strings.get(ins.operands[0]!.value));
          }
        } catch {
          out.clear();
        }
        f.globalVars = out;
      }
      return f.globalVars.has(name);
    },
    enclosingFunctionNames(index: number): ReadonlySet<string> {
      const names = new Set<string>();
      const seen = new Set<number>();
      const todo = [index];
      while (todo.length > 0) {
        const fi = todo.pop()!;
        if (seen.has(fi)) continue;
        seen.add(fi);
        const n = mod.functions[fi]?.name;
        if (n !== undefined && n !== "") names.add(n);
        for (const key of analysis.envGraph.closureCreationSites.get(fi)?.keys() ?? []) todo.push(Number(key.split(":")[0]));
      }
      // gvr-fix-1221: a function created by any function on the chain may
      // be bound in that function's scope (`fn-naming`'s `function plain`),
      // unless another function shares its bytecode name (fn-naming's
      // duplicate-name rule then never binds it).
      if (f.nameCount === undefined) {
        f.nameCount = new Map();
        for (const fn of mod.functions) if (fn.name !== "") f.nameCount.set(fn.name, (f.nameCount.get(fn.name) ?? 0) + 1);
      }
      if (f.created === undefined) {
        f.created = new Map();
        for (const [g, sites] of analysis.envGraph.closureCreationSites) {
          for (const key of sites.keys()) {
            const c = Number(key.split(":")[0]);
            let list = f.created.get(c);
            if (list === undefined) f.created.set(c, (list = []));
            list.push(g);
          }
        }
      }
      for (const fi of seen) {
        for (const g of f.created.get(fi) ?? []) {
          const n = mod.functions[g]?.name;
          if (n !== undefined && n !== "" && f.nameCount.get(n) === 1) names.add(n);
        }
      }
      return names;
    },
    functionCount: mod.functions.length,
    functionName(index: number): string {
      return mod.functions[index]?.name ?? "";
    },
    isGlobalFunction(index: number): boolean {
      return index === mod.header.globalCodeIndex;
    },
    envSlotAccesses(env: number, slot: number): readonly { readonly functionIndex: number; readonly offset: number }[] {
      if (f.slotIndex === undefined) {
        f.slotIndex = new Map();
        for (const x of analysis.envGraph.slots) {
          const key = `${x.env}:${x.slot}`;
          if (!f.slotIndex.has(key)) f.slotIndex.set(key, x);
        }
      }
      const s = f.slotIndex.get(`${env}:${slot}`);
      return s === undefined ? [] : s.accesses.map((a) => ({ functionIndex: a.functionIndex, offset: a.offset }));
    },
    depsVerdict(): null {
      return null;
    },
    babelAsyncSlot(env: number, slot: number): boolean {
      if (f.babel === undefined) {
        const t0 = passTimingNow();
        f.babel = babelAsyncSlots(analysis);
        recordPassTime("analysis:babel-async", t0);
      }
      return f.babel.has(`${env}:${slot}`);
    },
    thisFreeSlot(env: number, slot: number): boolean {
      if (f.thisFree === undefined) {
        const t0 = passTimingNow();
        f.thisFree = thisFreeSlots(analysis);
        recordPassTime("analysis:this-free", t0);
      }
      return f.thisFree.has(`${env}:${slot}`);
    },
    closureSlotNames(owner: number): readonly ClosureSlotCandidate[] {
      if (f.closureSlots === undefined) {
        const t0 = passTimingNow();
        f.closureSlots = closureSlotCensus(analysis);
        recordPassTime("analysis:closure-slots", t0);
      }
      return f.closureSlots.byOwner.get(owner) ?? [];
    },
    templateIdSites(id: number): number {
      if (f.templateIds === undefined) {
        const t0 = passTimingNow();
        f.templateIds = templateIdCensus(analysis);
        recordPassTime("analysis:template-ids", t0);
      }
      return f.templateIds.incomplete ? Infinity : (f.templateIds.counts.get(id) ?? 0);
    },
  };
}

/** F4: `s.k === "seq" ? s.body : [s]` — the one-or-many view of a statement
 *  list every loop-shaped matcher/rewriter needs. Both shipped rungs
 *  private-defined this; this is the third copy, so it moved here. */
export function items(s: Stmt): readonly Stmt[] {
  return s.k === "seq" ? s.body : [s];
}

/** `s` is exactly `break label` / `continue label`. Replaces the private
 *  `isJump(s, "break"|"continue", label)` both shipped rungs had. */
export function isBreakTo(s: Stmt, label: LabelId): boolean {
  return s.k === "break" && s.label === label;
}
export function isContinueTo(s: Stmt, label: LabelId): boolean {
  return s.k === "continue" && s.label === label;
}

export interface LabelUse {
  readonly breaks: number;
  readonly continues: number;
}

/** How many `break L` / `continue L` occur anywhere under `node`. */
export function usesOf(node: Stmt, label: LabelId): LabelUse {
  let breaks = 0;
  let continues = 0;
  for (const n of postOrder(node)) {
    if (n.k === "break" && n.label === label) breaks++;
    else if (n.k === "continue" && n.label === label) continues++;
  }
  return { breaks, continues };
}

/** Every CFG block referenced under `node`, in tree order, with repeats. */
export function blocksOf(node: Stmt): BlockId[] {
  const out: BlockId[] = [];
  for (const n of postOrder(node)) {
    if (n.k === "block" || n.k === "if" || n.k === "return" || n.k === "throw" || n.k === "switch" || n.k === "try") out.push(n.cfgBlock);
  }
  return out;
}

/**
 * The blocks of `region` (a site and any sibling it folds in) that `root`
 * also prints *outside* every subtree in `region` (hunt1b-1214). Non-empty
 * only when the structurer duplicated a block (`fn.duplicatedBlocks`:
 * irreducible flow, in practice a v84-v96 generator resume jumping into a
 * loop): the outside copy runs raw and reads whatever registers the site's
 * rewrite hides or re-shapes, so a stage-A driver refuses such a site.
 */
export function blocksPrintedOutside(root: Stmt, region: readonly Stmt[]): BlockId[] {
  const mine = new Set<BlockId>();
  for (const r of region) for (const b of blocksOf(r)) mine.add(b);
  if (mine.size === 0) return [];
  const skip = new Set<Stmt>(region);
  const out = new Set<BlockId>();
  const stack: Stmt[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (skip.has(n)) continue;
    if ((n.k === "block" || n.k === "if" || n.k === "return" || n.k === "throw" || n.k === "switch" || n.k === "try") && mine.has(n.cfgBlock)) out.add(n.cfgBlock);
    stack.push(...children(n));
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * `blocksOf` as a multiset (ladder §4.1): the CF-preserving `check` class
 * (`label-clean` and, later, `finally-dedup`/`switch-raise`/`if-chain`/
 * `try-shape`) asserts `blocksMultiset(before)` equals `blocksMultiset(after)`
 * — no `block`/`if`/`return`/`throw`/`switch`/`try` leaf is added, removed or
 * duplicated by a rewrite that only deletes label wrappers and jumps.
 */
export function blocksMultiset(node: Stmt): Map<BlockId, number> {
  const out = new Map<BlockId, number>();
  for (const b of blocksOf(node)) out.set(b, (out.get(b) ?? 0) + 1);
  return out;
}

/**
 * Conservative "can control fall off the end of this statement". `true` is the
 * safe answer; a pass that needs `false` gets it only for shapes that plainly
 * cannot complete normally (a jump, or a seq/if/labeled/loop built from them).
 */
export function completesNormally(node: Stmt): boolean {
  switch (node.k) {
    case "break":
    case "continue":
    case "return":
    case "throw":
    case "unreachable":
      return false;
    case "seq":
      return node.body.every(completesNormally);
    case "if":
      return completesNormally(node.then) || completesNormally(node.else);
    case "labeled":
      return completesNormally(node.body) || usesOf(node.body, node.label).breaks > 0;
    case "loop":
      return usesOf(node.body, node.label).breaks > 0;
    default:
      return true;
  }
}

/** The straight-line body of a CFG block (never a synthetic try-head). */
export function instructionsOf(fn: StructuredFunction, block: BlockId): readonly Instruction[] | null {
  const aug = fn.graph.blocks[block];
  if (aug === undefined || aug.block === null) return null;
  return aug.block.instructions;
}

export function sameShape(a: Stmt, b: Stmt): boolean {
  const ca = children(a);
  const cb = children(b);
  if (a.k !== b.k || ca.length !== cb.length) return false;
  return ca.every((c, i) => sameShape(c, cb[i]!));
}

/**
 * Registers a fused compare reads, i.e. the loop test's inputs. Only the
 * register-to-register jump family (`JLess r, r` …) and the one-register
 * `JmpTrue`/`JmpFalse` are accepted; anything else (builtin/typeof tests) is
 * not a loop condition a pass should reason about.
 */
export function condInputs(last: Instruction): number[] | null {
  if (!/^J(mpTrue|mpFalse|Less|Greater|NotLess|NotGreater|Equal|NotEqual|StrictEqual|StrictNotEqual)/.test(last.name)) return null;
  return last.operands.filter((o) => o.role === "reg").map((o) => o.value);
}

const NUMERIC_CONST: Readonly<Record<string, (insn: Instruction) => number | boolean | undefined>> = {
  LoadConstZero: () => 0,
  LoadConstUInt8: (i) => i.operands[1]!.value,
  LoadConstInt: (i) => i.operands[1]!.value,
  LoadConstDouble: (i) => i.operands[1]!.value,
  LoadConstTrue: () => true,
  LoadConstFalse: () => false,
};

/**
 * The value a register holds when control enters a loop, if it is knowable
 * from (a) the block that falls into the loop — its last write wins — or
 * (b) a register written exactly once in the whole function, by a numeric
 * constant load in the entry block (then every read after the prologue sees
 * that value). `Mov` chains resolve through the same rules. `undefined` when
 * unknown; the caller then refuses.
 */
export function valueAtLoopEntry(fn: StructuredFunction, pred: BlockId, register: number, depth = 0): number | boolean | undefined {
  if (depth > 8) return undefined;
  const insns = instructionsOf(fn, pred);
  if (insns === null) return undefined;
  for (let i = insns.length - 1; i >= 0; i--) {
    const insn = insns[i]!;
    if (!writtenRegisters(insn).includes(register)) continue;
    const c = NUMERIC_CONST[insn.name];
    if (c !== undefined) return c(insn);
    if (insn.name === "Mov" && insn.operands[1]?.role === "reg") {
      // The source's value is whatever it held just before this Mov: rescan
      // this block up to `i`, then fall back to the single-def rule.
      const src = insn.operands[1].value;
      for (let j = i - 1; j >= 0; j--) {
        const w = insns[j]!;
        if (!writtenRegisters(w).includes(src)) continue;
        const cc = NUMERIC_CONST[w.name];
        return cc === undefined ? undefined : cc(w);
      }
      return singleDefConstant(fn, src);
    }
    return undefined;
  }
  return singleDefConstant(fn, register);
}

function singleDefConstant(fn: StructuredFunction, register: number): number | boolean | undefined {
  const cfg = fn.graph.cfg;
  let def: Instruction | null = null;
  let defBlock = -1;
  for (const b of cfg.blocks) {
    for (const insn of b.instructions) {
      if (!writtenRegisters(insn).includes(register)) continue;
      if (def !== null) return undefined;
      def = insn;
      defBlock = b.id;
    }
  }
  if (def === null || defBlock !== cfg.entry) return undefined;
  // Parameters and `this` live in registers too; a register the entry block
  // writes once could still have been read earlier in that block as an
  // incoming value. Only constants count, and only if nothing reads the
  // register before the write.
  const entry = cfg.blocks[cfg.entry]!;
  for (const insn of entry.instructions) {
    if (insn === def) break;
    if (insn.operands.some((o) => o.role === "reg" && o.value === register)) return undefined;
  }
  const c = NUMERIC_CONST[def.name];
  return c === undefined ? undefined : c(def);
}

/**
 * Does the loop test hold on the *first* arrival, given `pred` is the block
 * that falls into the loop? A rotated `while`/`for` loses its pre-test to
 * constant folding exactly when it does; `do { B } while (c)` is then also
 * `while (c) { B }`, which is what lets for-header promote it. Provable only
 * when every register the test reads has a known value at loop entry
 * (`valueAtLoopEntry`); anything else answers `false` and the loop stays a
 * `do … while`.
 *
 * `negate` has the `LoopForm` meaning: the printed test is `!c` when set, so
 * the answer is the truth of the *printed* test, not of the taken edge.
 */
export function firstTestHolds(fn: StructuredFunction, pred: BlockId, cond: BlockId, negate: boolean, functionIndex: number): boolean {
  const insns = instructionsOf(fn, cond);
  if (insns === null || insns.length === 0) return false;
  const last = insns[insns.length - 1]!;
  const inputs = condInputs(last);
  if (inputs === null) return false;
  const env = new Map<string, number | boolean>();
  for (const r of inputs) {
    const v = valueAtLoopEntry(fn, pred, r);
    if (v === undefined) return false;
    env.set(String(r), v);
  }
  const regs = inputs.map((r): Expr => ({ k: "ident", name: String(r) }));
  let taken: boolean | number | undefined;
  try {
    taken = evaluate(conditionFor(last, regs, {}, functionIndex), env);
  } catch {
    return false; // an unresolvable condition (e.g. JmpBuiltinIs) is not a proof
  }
  if (taken === undefined) return false;
  return negate ? !taken : Boolean(taken);
}

/** Constant-folds the small expression shapes `conditionFor` builds for a compare. */
function evaluate(e: Expr, env: ReadonlyMap<string, number | boolean>): boolean | number | undefined {
  switch (e.k) {
    case "ident":
      return env.get(e.name);
    case "lit": {
      if (e.text === "true") return true;
      if (e.text === "false") return false;
      const n = Number(e.text);
      return Number.isNaN(n) ? undefined : n;
    }
    case "unary": {
      const v = evaluate(e.arg, env);
      return e.op === "!" && v !== undefined ? !v : undefined;
    }
    case "bin": {
      const l = evaluate(e.left, env);
      const r = evaluate(e.right, env);
      if (l === undefined || r === undefined) return undefined;
      switch (e.op) {
        case "<": return l < r;
        case "<=": return l <= r;
        case ">": return l > r;
        case ">=": return l >= r;
        case "==": return l == r; // eslint-disable-line eqeqeq
        case "!=": return l != r; // eslint-disable-line eqeqeq
        case "===": return l === r;
        case "!==": return l !== r;
        default: return undefined;
      }
    }
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// F22-3 (docs/specs/passes/22-try-shape-try-clean.md §3.1): a small whitelist
// of opcodes the MIT Hermes `BytecodeList.def` documents as unable to raise a
// JS exception. Everything else — every arithmetic/comparison opcode
// (`valueOf`/`Symbol.toPrimitive` can throw) and every property access — can
// throw. Used by `try-shape` to prove a range guard is dead: refuse
// generously, this list only ever grows by measurement, never by guessing.
const NEVER_THROWS: ReadonlySet<string> = new Set([
  "Mov",
  "MovLong",
  "LoadParam",
  "LoadParamLong",
  "LoadThisNS",
  "Jmp",
  "JmpLong",
  "JmpTrue",
  "JmpTrueLong",
  "JmpFalse",
  "JmpFalseLong",
  "JmpUndefined",
  "JmpUndefinedLong",
  "Ret",
  "Catch",
  "Unreachable",
]);

/** `false` only for the whitelist above (plus every `LoadConst*` variant);
 *  `true` for everything else. */
export function canThrow(insn: Instruction): boolean {
  if (insn.name.startsWith("LoadConst")) return false;
  return !NEVER_THROWS.has(insn.name);
}

/**
 * The statement immediately preceding `node` in its parent's `seq`, or
 * `null` when `node` is not inside a flat statement list (its parent is an
 * `if`/`labeled`/`loop` arm holding it directly) or is the first item.
 * Ladder §4.1: hoisted from the `parentOf` dance `for-header/match.ts` and
 * `for-header/check.ts` both open-coded.
 */
export function precedingSibling(ctx: PassContext, node: Stmt): Stmt | null {
  const at = ctx.parentOf?.(node);
  if (at === undefined || at === null) return null;
  const parent = at.parent as Stmt;
  if (parent.k !== "seq") return null;
  return parent.body[at.index - 1] ?? null;
}

/** Register operands `insn` reads (as opposed to merely writes). Operand 0 is
 *  a pure destination unless `hasDestOperand0` says otherwise (write-only
 *  opcodes with no destination, or read-only-op0 opcodes); every other `reg`
 *  operand is a read. Deliberately conservative — an operand that is really
 *  "write only" but not operand 0 is still counted as a read here, which only
 *  ever pushes `registerLiveAfter` toward `true` (its own safe direction). */
function readRegisters(insn: Instruction): number[] {
  const out: number[] = [];
  const destOnly = hasDestOperand0(insn) ? insn.operands[0]!.value : undefined;
  for (const [i, op] of insn.operands.entries()) {
    if (op.role !== "reg") continue;
    if (i === 0 && op.value === destOnly) continue;
    if (!out.includes(op.value)) out.push(op.value);
  }
  return out;
}

/**
 * Conservative forward liveness (ladder §4.1): is `reg` read on some path
 * starting at instruction `index` of `block` (inclusive) before it is
 * (re)written? Walks the CFG forward from `(block, index)`; a write to `reg`
 * with no prior read on that path kills it; a read anywhere before such a
 * write makes the register live. Cycles and unresolved paths answer `true`
 * (unknown -> live -> the caller refuses the site), per the spec's
 * "conservative = refuse" rule.
 */
export function registerLiveAfter(fn: StructuredFunction, block: BlockId, index: number, register: number): boolean {
  const cfg = fn.graph.cfg;
  const visited = new Set<string>();
  const walk = (b: BlockId, from: number): boolean => {
    const key = `${b}:${from}`;
    // A revisited (block, from) pair contributes no new read: the query is
    // "does *some* forward path reach a read of `register` before a write of
    // it", and the in-progress visit of this pair already scanned its own
    // instructions and is exploring its own successors. Answering `true` here
    // (as this did until 2026-09-05) made every register spuriously live
    // whenever *any* loop was reachable downstream — which is every loop's own
    // exit block — and refused sound `for-of` sites at v84/v94
    // (docs/BUGS.md `for-of-break-handler-shape`).
    if (visited.has(key)) return false;
    visited.add(key);
    const bb = cfg.blocks[b];
    if (bb === undefined) return true;
    for (let i = from; i < bb.instructions.length; i++) {
      const insn = bb.instructions[i]!;
      if (readRegisters(insn).includes(register)) return true;
      if (writtenRegisters(insn).includes(register)) return false; // killed on this path
    }
    const succs = [...bb.succs.map((e) => e.to), ...(cfg.exceptionSuccs.get(b) ?? [])];
    if (succs.length === 0) return false; // falls off the end of the function: dead
    return succs.some((s) => walk(s, 0));
  };
  return walk(block, index);
}

// docs/specs/passes/29-yield-loop.md section 3 -- spec 25's F25-4
// `restructureSegments` and the statement-list path helpers it shares with the
// generator rungs. Framework, re-exported here because D12a lets a pass reach
// `../tree.ts` and nothing else.
export { segLists, mapSegLists, restructureSegments } from "./restructure.ts";
export type { Restructure } from "./restructure.ts";

// docs/specs/passes/25-yield-async-recovery.md section 3 + 29-yield-loop.md
// section 3 -- the generator-shape analysis both generator rungs share.
export { makeCheck, makeMatch, recover, rewriteGeneratorGroup } from "./generator-shape.ts";
export type { RecoverOptions, Recovered, Recovery, Refusal, Refused, YieldSite } from "./generator-shape.ts";

/** The builtin's name for `CallBuiltin`/`JmpBuiltinIs` operand `n` in this
 *  module's builtin table, or `null` (no table / out of range). */
export function builtinNameFor(ctx: PassContext, n: number): string | null {
  const id = ctx.analysis.module.layout.builtinTable;
  if (id === undefined) return null;
  return getBuiltinTable(id).builtins[n]?.name ?? null;
}

/** `src/emit/semantics.ts`'s `argSlotBase` for the function `ctx` is on: the
 *  register holding `arg[0]` (`this`) of a long-form `Call`. */
export function argSlotBaseFor(ctx: PassContext): number {
  const frameSize = ctx.analysis.module.functions[ctx.functionIndex]!.header.frameSize;
  return argSlotBase(ctx.hbcVersion, frameSize);
}

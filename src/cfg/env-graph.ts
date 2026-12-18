// docs/specs/03-cfg.md §3.5, §6 — the environment / closure graph.
//
// This is risk R3. hermes-dec emits `_closure1_slot1` identifiers that are never
// declared; the output throws ReferenceError before semantics are in question.
// The rule here (§6.4) is that an unresolved (env, slot) is a hard error, never
// a dangling name.
//
// The analysis is a whole-module fixed point over three interdependent facts:
//   closureEnvOf(f)      which environment function f's closure captured,
//   EnvNode.parent       the static parent of each created environment,
//   slotHoldsEnv(e,s)    a slot whose only stored values are environments
//                        (v>=97 stores an inner environment into an outer slot
//                         and reads it back — see the v99 dump of
//                         23-generator-basic function #3, offsets 0x14e/0x8b).
// Each round runs the §6.2 register tracker per function; the rounds stop when
// nothing new is learned. Every step only ever *adds* knowledge, so it converges.
import { ErrorCode, Hbc2jsError } from "../errors.ts";
import type { Diagnostic } from "../errors.ts";
import type { DecodedFunction, Instruction } from "../disasm/decode.ts";
import type { HbcModule } from "../parse/types.ts";
import { writtenRegisters } from "./reg-effects.ts";
import { siteKey } from "./types.ts";
import type { EnvViewOp } from "./types.ts";
import type { BlockId, ClosureCopy, EnvAccess, EnvGraph, EnvNode, EnvNodeId, EnvSlot, FunctionCfg } from "./types.ts";

// ---------------------------------------------------------------------------
// Opcode groups (§6.1)
// ---------------------------------------------------------------------------

const CLOSURE_CREATE_OPS: ReadonlySet<string> = new Set([
  "CreateClosure",
  "CreateClosureLongIndex",
  "CreateGeneratorClosure",
  "CreateGeneratorClosureLongIndex",
  "CreateAsyncClosure",
  "CreateAsyncClosureLongIndex",
  "CreateGenerator",
  "CreateGeneratorLongIndex",
]);
const CLASS_CREATE_OPS: ReadonlySet<string> = new Set(["CreateBaseClass", "CreateBaseClassLongIndex", "CreateDerivedClass", "CreateDerivedClassLongIndex"]);
const LOAD_ENV_OPS: ReadonlySet<string> = new Set(["LoadFromEnvironment", "LoadFromEnvironmentL"]);
const STORE_ENV_OPS: ReadonlySet<string> = new Set(["StoreToEnvironment", "StoreToEnvironmentL", "StoreNPToEnvironment", "StoreNPToEnvironmentL"]);

/** True when this instruction creates an environment record. */
export function isEnvCreate(name: string): boolean {
  return name === "CreateEnvironment" || name === "CreateInnerEnvironment" || name === "CreateFunctionEnvironment" || name === "CreateTopLevelEnvironment";
}

// ---------------------------------------------------------------------------
// §6.2 lattice
// ---------------------------------------------------------------------------

// "none" is the *undefined* environment operand. Hermes >= v96 compiles a
// function that captures nothing to `LoadConstUndefined rE; CreateClosure rD,
// rE, fn` — `rE` is not an unknown environment, it is the definite statement
// that this closure has no environment at all (probe: `nocap` in
// tests/fixtures/constructs/61-closure-no-capture, v99 `[@30] LoadConstUndefined
// 1; [@32] CreateClosure 3, 1, 3`). Treating it as UNKNOWN made every such
// function an orphan, and — worse — left its own `selfEnv` unknown, so its
// `CreateFunctionEnvironment` had no parent and every closure *it* created
// cascaded into an orphan too (docs/BUGS.md 2026-09-04, cause b: 2,254 + 1,755
// on react-navigation-example).
type EnvValue =
  | { readonly t: "env"; readonly node: EnvNodeId }
  | { readonly t: "closure"; readonly fn: number; readonly env: EnvNodeId | null; readonly fromSlot?: boolean; readonly opaque?: boolean }
  // The captured environment of closure `fn`, `level` parents up, reached via
  // GetClosureEnvironment on a closure whose environment is not lexically
  // visible here: lowered through a runtime view (§6.2 closure environment views).
  | { readonly t: "view"; readonly fn: number; readonly node: EnvNodeId; readonly level: number }
  | { readonly t: "none" }
  // `GetParentEnvironment k` of a function whose own environment is not known
  // (G2): opaque like `unknown`, except that an environment created with it as
  // parent records a parent formula (resolveParentFormulas).
  | { readonly t: "selfUp"; readonly k: number }
  // A primitive constant (LoadConst* other than undefined): never a closure, so
  // a slot store of it cannot be what a later GetClosureEnvironment reads.
  | { readonly t: "prim" }
  | { readonly t: "unknown" };

const UNKNOWN: EnvValue = { t: "unknown" };
const NO_ENV: EnvValue = { t: "none" };
const PRIM: EnvValue = { t: "prim" };

function sameValue(a: EnvValue, b: EnvValue): boolean {
  if (a.t !== b.t) return false;
  if (a.t === "env" && b.t === "env") return a.node === b.node;
  if (a.t === "closure" && b.t === "closure") return a.fn === b.fn && a.env === b.env && a.opaque === b.opaque;
  if (a.t === "view" && b.t === "view") return a.fn === b.fn && a.node === b.node && a.level === b.level;
  if (a.t === "selfUp" && b.t === "selfUp") return a.k === b.k;
  return true;
}

type State = Map<number, EnvValue>;

function mergeState(into: State, from: State): boolean {
  let changed = false;
  for (const [reg, v] of from) {
    const cur = into.get(reg);
    if (cur === undefined) {
      into.set(reg, v);
      changed = true;
    } else if (!sameValue(cur, v) && cur.t !== "unknown") {
      into.set(reg, UNKNOWN);
      changed = true;
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------

interface NodeDraft {
  readonly id: EnvNodeId;
  readonly ownerFunction: number;
  readonly createOffset: number;
  readonly createOpcode: string;
  parent: EnvNodeId | null | undefined; // undefined = not yet known
  size: number;
  readonly closures: Set<number>;
}

export interface EnvGraphInput {
  readonly module: HbcModule;
  decode(i: number): DecodedFunction;
  cfg(i: number): FunctionCfg;
  /** Function indices that decode successfully. */
  readonly functionIndices: readonly number[];
  /** Scoped analysis (fn-fast-1214): the env-creating instructions of the
   *  functions OUTSIDE `functionIndices`, from a transient pre-scan. Pass A
   *  then numbers env nodes over every function in index order -- the outside
   *  ones as inert placeholders -- so node ids (and `_e<env>_<slot>` names)
   *  equal the whole-module graph's. */
  readonly envCreatesOutside?: ReadonlyMap<number, readonly EnvCreateSite[]>;
}

export interface EnvCreateSite {
  readonly offset: number;
  readonly opcode: string;
  readonly size: number;
}

/** The env-creating instructions of `fn`, in order, with their sizes. */
export function envCreateSites(fn: DecodedFunction): EnvCreateSite[] {
  const out: EnvCreateSite[] = [];
  for (const insn of fn.instructions) {
    if (!isEnvCreate(insn.name)) continue;
    // v<=96: the size lives in the *function header*, not the instruction.
    const size = insn.name === "CreateEnvironment" && insn.operands.length === 1 ? (fn.header.environmentSize ?? 0) : insn.operands[insn.operands.length - 1]!.value;
    out.push({ offset: insn.offset, opcode: insn.name, size });
  }
  return out;
}

const MAX_ROUNDS = 12;

/** Blocks reachable from the entry over normal *and* exception edges. */
export function reachableBlocks(cfg: FunctionCfg): Set<BlockId> {
  const seen = new Set<BlockId>([cfg.entry]);
  const stack: BlockId[] = [cfg.entry];
  while (stack.length > 0) {
    const b = stack.pop()!;
    for (const e of cfg.blocks[b]!.succs) if (!seen.has(e.to)) (seen.add(e.to), stack.push(e.to));
    for (const h of cfg.exceptionSuccs.get(b) ?? []) if (!seen.has(h)) (seen.add(h), stack.push(h));
  }
  return seen;
}

export function buildEnvGraph(input: EnvGraphInput): EnvGraph {
  const mod = input.module;
  const diagnostics: Diagnostic[] = [];

  // ---- Pass A: enumerate env nodes ------------------------------------------
  const drafts: NodeDraft[] = [];
  const nodeAt = new Map<string, EnvNodeId>(); // "fn:offset" -> id
  const outside = input.envCreatesOutside;
  const passAOrder: readonly number[] = outside === undefined ? input.functionIndices : [...new Set([...input.functionIndices, ...outside.keys()])].sort((a, b) => a - b);
  for (const f of passAOrder) {
    const sites = outside?.get(f) ?? envCreateSites(input.decode(f));
    for (const site of sites) {
      const id = drafts.length;
      drafts.push({ id, ownerFunction: f, createOffset: site.offset, createOpcode: site.opcode, parent: undefined, size: site.size, closures: new Set() });
      nodeAt.set(siteKey(f, site.offset), id);
    }
  }

  // ---- Fixed point ----------------------------------------------------------
  const closureEnvOf = new Map<number, EnvNodeId | null>();
  /** Functions every one of whose creation sites passed an *undefined*
   *  environment operand: they capture nothing. Kept apart from `closureEnvOf`
   *  so the fixed point stays monotone — a later site that supplies a real
   *  environment simply wins, and a site that supplies a different real
   *  environment still conflicts through `closureEnvOf`. */
  const noEnvClosures = new Set<number>();
  const closureEnvConflict = new Set<number>();
  /** functionIndex -> siteKey(creator, offset) -> env captured there. */
  const closureCreationSites = new Map<number, Map<string, EnvNodeId | null>>();
  const noteSite = (fnId: number, key: string, env: EnvNodeId | null): void => {
    let sites = closureCreationSites.get(fnId);
    if (sites === undefined) {
      sites = new Map();
      closureCreationSites.set(fnId, sites);
    }
    sites.set(key, env);
  };
  closureEnvOf.set(mod.header.globalCodeIndex, null);

  // (env,slot) -> the environment it holds, or "conflict".
  const slotEnv = new Map<string, EnvNodeId | "conflict">();
  // (env,slot) -> the closure it holds (function + captured environment), or
  // "conflict". Only consulted by `GetClosureEnvironment`: hermesc (v>=98)
  // inlines a call to a closure it knows is the only value of a captured
  // variable, loads that closure back out of the slot and reads the callee's
  // captures through its environment (export-boot L4, construct 400).
  // `${function}:${env}` pairs a function reaches only through a slot-held
  // closure's environment (and that environment's ancestors). The visibility
  // check that made the load resolve already proved these lexically visible.
  const viaSlotClosure = new Set<string>();
  const envViewOps = new Map<string, EnvViewOp>();
  // §6.2 "polymorphic parent": node -> k when the node was created with
  // `CreateEnvironment d, rP` and rP held `GetParentEnvironment k` of a function
  // whose own environment was not (yet) known. Resolved after the fixed point
  // from every creation context of the creating function (resolveParentFormulas).
  const parentFormula = new Map<EnvNodeId, number>();
  // siteKey -> function created there with an environment the tracker could not
  // name. Such a function has a creation context nobody can enumerate, so its
  // nodes' parent formulas never resolve.
  const unknownSites = new Map<string, number>();
  // G2 closure factories: function -> the creation environment its body's
  // captured-environment reads are collected against (never one it creates).
  const factorySelf = new Map<number, EnvNodeId>();
  const closureEnvExposed = new Map<number, Map<number, Set<number>>>();
  const envViewStores = new Set<string>();
  const expose = (fnId: number, level: number, slot: number): void => {
    let byLevel = closureEnvExposed.get(fnId);
    if (byLevel === undefined) closureEnvExposed.set(fnId, (byLevel = new Map()));
    let slots = byLevel.get(level);
    if (slots === undefined) byLevel.set(level, (slots = new Set()));
    slots.add(slot);
  };
  // S6 (sweep 2026-11-24): an environment created by `CreateEnvironment d, rV`
  // where rV is a closure-environment view (hermesc v98 inlined a call to a
  // closure whose captured scope is not lexically visible). The node has no
  // static parent, but at runtime its parent is the closure's captured
  // environment: node -> that view. Per-site copies of functions created over
  // such a node read the view's environments through the runtime view.
  const viewParentOf = new Map<EnvNodeId, { readonly fn: number; readonly node: EnvNodeId; readonly level: number; readonly site: string }>();
  const slotClosure = new Map<string, { readonly fn: number; readonly env: EnvNodeId } | "conflict">();
  // Change tracking for the fixed point (spec 29 §12). Every fact a
  // function's run reads from the shared state is a key -- `f:<fn>` (its
  // captured environment: closureEnvOf / closureEnvConflict / noEnvClosures /
  // factorySelf), `p:<node>` (a node's parent), `s:<env>:<slot>` (slotEnv /
  // slotClosure) -- and every change to one stamps it with a clock. A run
  // whose every read is older than its previous run's start would read the
  // same values, redo only writes already in place, and learn nothing, so the
  // round skips it: the rounds' sequence of changes is exactly the full
  // rounds' (`HBC2JS_ENVGRAPH_FULL_ROUNDS=1` runs every function every round,
  // for checking that).
  let clock = 0;
  const lastChanged = new Map<string, number>();
  let reads: Set<string> | null = null;
  const rd = (k: string): void => {
    if (reads !== null) reads.add(k);
  };
  const bump = (k: string): void => {
    lastChanged.set(k, ++clock);
  };
  /** Is the closure environment `cap` visible wherever the holder `of` is?
   *  True when `cap` is `of` or a static ancestor of it, or when `of`'s chain
   *  passes through an environment created by the same function as `cap` (the
   *  inlined-helper case: hermesc gives an inlined callee's environment the
   *  caller's function environment as parent, a sibling of the block scope the
   *  argument closure captured). Either way the scope that declares `cap`'s
   *  slots encloses every function that can reach `of`. */
  const capturedVisibleFrom = (cap: EnvNodeId, of: EnvNodeId): boolean => {
    const capOwner = drafts[cap]!.ownerFunction;
    const seen = new Set<EnvNodeId>();
    let cur: EnvNodeId | null | undefined = of;
    while (cur !== null && cur !== undefined && !seen.has(cur)) {
      if (cur === cap || drafts[cur]!.ownerFunction === capOwner) return true;
      seen.add(cur);
      rd(`p:${cur}`);
      cur = drafts[cur]!.parent;
    }
    return false;
  };

  const walkUp = (start: EnvNodeId | null | undefined, levels: number): EnvValue => {
    let cur: EnvNodeId | null | undefined = start;
    for (let i = 0; i < levels; i++) {
      if (cur === null || cur === undefined) return UNKNOWN;
      rd(`p:${cur}`);
      const next: EnvNodeId | null | undefined = drafts[cur]!.parent;
      cur = next;
    }
    return cur === null || cur === undefined ? UNKNOWN : { t: "env", node: cur };
  };

  interface RoundOut {
    readonly accesses: EnvAccess[];
    readonly resolvedAt: Map<string, EnvNodeId>;
  }

  // A function whose own CFG cannot be built (an internal invariant, a block
  // budget) is opaque to the walk: it learns nothing and creates no closures
  // here. `emitModule` turns it into a throwing stub (EM-01 isolation), so one
  // broken function never aborts the module or the export.
  const opaque = new Set<number>();
  const runFunction = (f: number, collect: RoundOut | null): boolean => {
    if (opaque.has(f)) return false;
    let cfg: FunctionCfg;
    try {
      cfg = input.cfg(f);
    } catch (e) {
      if (!(e instanceof Hbc2jsError)) throw e;
      opaque.add(f);
      diagnostics.push({ severity: "warn", code: "W_FUNCTION_ISOLATED", message: `function ${f}'s CFG could not be built (${e.code}: ${e.message}); skipped by the environment walk`, context: { functionIndex: f } });
      return false;
    }
    rd(`f:${f}`);
    const selfEnv = factorySelf.get(f) ?? (closureEnvOf.has(f) ? closureEnvOf.get(f)! : noEnvClosures.has(f) ? null : undefined);
    let learned = false;
    let state: State = new Map();

    const get = (reg: number): EnvValue => state.get(reg) ?? UNKNOWN;
    const set = (reg: number, v: EnvValue): void => {
      state.set(reg, v);
    };
    const clobber = (insn: Instruction): void => {
      for (const r of writtenRegisters(insn)) set(r, UNKNOWN);
    };

    const noteClosure = (fnId: number, env: EnvNodeId): void => {
      drafts[env]!.closures.add(fnId);
      rd(`f:${fnId}`);
      const known = closureEnvOf.get(fnId);
      if (!closureEnvOf.has(fnId)) {
        closureEnvOf.set(fnId, env);
        bump(`f:${fnId}`);
        learned = true;
      } else if (known !== env && !closureEnvConflict.has(fnId)) {
        closureEnvConflict.add(fnId);
        bump(`f:${fnId}`);
        learned = true;
      }
    };

    const noteNoEnvClosure = (fnId: number): void => {
      rd(`f:${fnId}`);
      if (noEnvClosures.has(fnId)) return;
      noEnvClosures.add(fnId);
      bump(`f:${fnId}`);
      learned = true;
    };

    const applyTransfer = (insn: Instruction, collect: RoundOut | null): void => {
      const name = insn.name;
      if (isEnvCreate(name)) {
        const nodeId = nodeAt.get(siteKey(f, insn.offset))!;
        const draft = drafts[nodeId]!;
        rd(`p:${nodeId}`);
        let parent: EnvNodeId | null | undefined;
        if (name === "CreateTopLevelEnvironment") parent = null;
        else if (name === "CreateFunctionEnvironment") parent = selfEnv;
        else if (name === "CreateEnvironment" && insn.operands.length === 1) parent = selfEnv;
        else {
          const pv = get(insn.operands[1]!.value);
          parent = pv.t === "env" ? pv.node : pv.t === "none" ? null : undefined;
          if (pv.t === "selfUp" && draft.parent === undefined) parentFormula.set(nodeId, pv.k);
          // A G2 factory's own `_c<f>` view (fn === f) is not a closure view.
          if (pv.t === "view" && pv.fn !== f) {
            viewParentOf.set(nodeId, { fn: pv.fn, node: pv.node, level: pv.level, site: siteKey(f, insn.offset) });
            // The view is read at runtime (`__hbc_closure_env`), so every
            // creation site of the closure must bind one, even with no slots.
            if (collect !== null) {
              let byLevel = closureEnvExposed.get(pv.fn);
              if (byLevel === undefined) closureEnvExposed.set(pv.fn, (byLevel = new Map()));
              if (!byLevel.has(pv.level)) byLevel.set(pv.level, new Set());
            }
          }
        }
        if (parent !== undefined && draft.parent === undefined) {
          draft.parent = parent;
          bump(`p:${nodeId}`);
          learned = true;
        }
        set(insn.operands[0]!.value, { t: "env", node: nodeId });
        return;
      }
      if (name === "GetEnvironment") {
        if (insn.operands.length === 2) {
          // v<=96: (dst, levels), counted from the closure's own environment.
          const fe = factorySelf.get(f);
          if (fe !== undefined && insn.operands[1]!.value === 0) {
            set(insn.operands[0]!.value, { t: "view", fn: f, node: fe, level: 0 });
            if (collect !== null) envViewOps.set(siteKey(f, insn.offset), { k: "self-env" });
            return;
          }
          set(insn.operands[0]!.value, walkUp(selfEnv, insn.operands[1]!.value));
        } else {
          const start = get(insn.operands[1]!.value);
          const levels = insn.operands[2]!.value;
          if (start.t === "view") {
            const up = walkUp(start.node, levels);
            if (up.t === "env") {
              set(insn.operands[0]!.value, { t: "view", fn: start.fn, node: up.node, level: start.level + levels });
              if (collect !== null) envViewOps.set(siteKey(f, insn.offset), { k: "up", levels });
            } else set(insn.operands[0]!.value, UNKNOWN);
            return;
          }
          set(insn.operands[0]!.value, start.t === "env" ? walkUp(start.node, levels) : start.t === "selfUp" ? { t: "selfUp", k: start.k + levels } : UNKNOWN);
        }
        return;
      }
      if (name === "GetParentEnvironment") {
        const fe = factorySelf.get(f);
        if (fe !== undefined && insn.operands[1]!.value === 0) {
          set(insn.operands[0]!.value, { t: "view", fn: f, node: fe, level: 0 });
          if (collect !== null) envViewOps.set(siteKey(f, insn.offset), { k: "self-env" });
          return;
        }
        const v = walkUp(selfEnv, insn.operands[1]!.value);
        set(insn.operands[0]!.value, v);
        if (v.t === "unknown") set(insn.operands[0]!.value, { t: "selfUp", k: insn.operands[1]!.value });
        return;
      }
      if (name === "GetClosureEnvironment") {
        const c = get(insn.operands[1]!.value);
        if (c.t === "closure" && c.env !== null && c.opaque === true) {
          set(insn.operands[0]!.value, { t: "view", fn: c.fn, node: c.env, level: 0 });
          if (collect !== null) envViewOps.set(siteKey(f, insn.offset), { k: "closure-env" });
          return;
        }
        set(insn.operands[0]!.value, c.t === "closure" && c.env !== null ? { t: "env", node: c.env } : UNKNOWN);
        if (c.t === "closure" && c.env !== null && c.fromSlot === true) {
          const seen = new Set<EnvNodeId>();
          for (let e: EnvNodeId | null | undefined = c.env; e !== null && e !== undefined && !seen.has(e); e = drafts[e]!.parent) {
            seen.add(e);
            rd(`p:${e}`);
            viaSlotClosure.add(`${f}:${e}`);
          }
        }
        return;
      }
      if (name === "LoadConstUndefined") {
        set(insn.operands[0]!.value, NO_ENV);
        return;
      }
      if (name.startsWith("LoadConst")) {
        set(insn.operands[0]!.value, PRIM);
        return;
      }
      if (name === "Mov" || name === "MovLong") {
        set(insn.operands[0]!.value, get(insn.operands[1]!.value));
        return;
      }
      if (CLOSURE_CREATE_OPS.has(name)) {
        const ev = get(insn.operands[1]!.value);
        const env = ev.t === "env" ? ev.node : null;
        const fnId = insn.operands.find((o) => o.role === "function")!.value;
        if (env !== null) noteClosure(fnId, env);
        else if (ev.t === "none") noteNoEnvClosure(fnId);
        if (env !== null || ev.t === "none") {
          noteSite(fnId, siteKey(f, insn.offset), env);
          unknownSites.delete(siteKey(f, insn.offset));
        } else unknownSites.set(siteKey(f, insn.offset), fnId);
        set(insn.operands[0]!.value, { t: "closure", fn: fnId, env });
        return;
      }
      if (CLASS_CREATE_OPS.has(name)) {
        // (closureOut, homeObjectOut, env, [superClass], functionId)
        const ev = get(insn.operands[2]!.value);
        const env = ev.t === "env" ? ev.node : null;
        const fnId = insn.operands[insn.operands.length - 1]!.value;
        if (env !== null) noteClosure(fnId, env);
        else if (ev.t === "none") noteNoEnvClosure(fnId);
        if (env !== null || ev.t === "none") {
          noteSite(fnId, siteKey(f, insn.offset), env);
          unknownSites.delete(siteKey(f, insn.offset));
        } else unknownSites.set(siteKey(f, insn.offset), fnId);
        clobber(insn);
        set(insn.operands[0]!.value, { t: "closure", fn: fnId, env });
        return;
      }
      if (LOAD_ENV_OPS.has(name)) {
        const ev = get(insn.operands[1]!.value);
        const slot = insn.operands[2]!.value;
        if (ev.t === "view") {
          if (collect !== null) {
            envViewOps.set(siteKey(f, insn.offset), { k: "load", slot });
            expose(ev.fn, ev.level, slot);
          }
          if (slot + 1 > drafts[ev.node]!.size) drafts[ev.node]!.size = slot + 1;
          set(insn.operands[0]!.value, UNKNOWN);
          return;
        }
        const env = ev.t === "env" ? ev.node : null;
        if (collect !== null) {
          collect.accesses.push({
            functionIndex: f,
            offset: insn.offset,
            kind: "load",
            slot,
            env,
            ...(env === null ? { unresolvedReason: "reg-not-tracked" as const } : {}),
          });
          if (env !== null) collect.resolvedAt.set(siteKey(f, insn.offset), env);
        }
        if (env !== null) {
          rd(`s:${env}:${slot}`);
          const held = slotEnv.get(`${env}:${slot}`);
          const heldClosure = slotClosure.get(`${env}:${slot}`);
          if (held !== undefined && held !== "conflict") set(insn.operands[0]!.value, { t: "env", node: held });
          else if (heldClosure !== undefined && heldClosure !== "conflict" && capturedVisibleFrom(heldClosure.env, env)) {
            // Every store of this slot is the same closure over the same static
            // environment, and that environment is visible where the holder is,
            // so `GetClosureEnvironment` on the loaded value names it exactly.
            set(insn.operands[0]!.value, { t: "closure", fn: heldClosure.fn, env: heldClosure.env, fromSlot: true });
          } else if (heldClosure !== undefined && heldClosure !== "conflict") {
            // Same closure every time, but its environment is not visible
            // here: GetClosureEnvironment on it goes through a runtime view.
            set(insn.operands[0]!.value, { t: "closure", fn: heldClosure.fn, env: heldClosure.env, opaque: true });
          } else set(insn.operands[0]!.value, UNKNOWN);
        } else {
          set(insn.operands[0]!.value, UNKNOWN);
        }
        return;
      }
      if (STORE_ENV_OPS.has(name)) {
        const ev = get(insn.operands[0]!.value);
        const slot = insn.operands[1]!.value;
        if (ev.t === "view") {
          if (collect !== null) {
            envViewOps.set(siteKey(f, insn.offset), { k: "store", slot });
            envViewStores.add(`${ev.node}:${slot}`);
            expose(ev.fn, ev.level, slot);
          }
          if (slot + 1 > drafts[ev.node]!.size) drafts[ev.node]!.size = slot + 1;
          return;
        }
        const env = ev.t === "env" ? ev.node : null;
        if (collect !== null) {
          collect.accesses.push({
            functionIndex: f,
            offset: insn.offset,
            kind: "store",
            slot,
            env,
            ...(env === null ? { unresolvedReason: "reg-not-tracked" as const } : {}),
          });
          if (env !== null) collect.resolvedAt.set(siteKey(f, insn.offset), env);
        }
        if (env !== null) {
          const val = get(insn.operands[2]!.value);
          const key = `${env}:${slot}`;
          rd(`s:${key}`);
          const cur = slotEnv.get(key);
          if (val.t === "env") {
            if (cur === undefined) {
              slotEnv.set(key, val.node);
              bump(`s:${key}`);
              learned = true;
            } else if (cur !== val.node && cur !== "conflict") {
              slotEnv.set(key, "conflict");
              bump(`s:${key}`);
              learned = true;
            }
          } else if (cur !== undefined && cur !== "conflict") {
            slotEnv.set(key, "conflict");
            bump(`s:${key}`);
            learned = true;
          }
          const curC = slotClosure.get(key);
          if (val.t === "closure" && val.env !== null) {
            if (curC === undefined) {
              slotClosure.set(key, { fn: val.fn, env: val.env });
              bump(`s:${key}`);
              learned = true;
            } else if (curC !== "conflict" && (curC.fn !== val.fn || curC.env !== val.env)) {
              slotClosure.set(key, "conflict");
              bump(`s:${key}`);
              learned = true;
            }
          } else if (curC !== "conflict" && val.t !== "none" && val.t !== "prim") {
            // undefined / a primitive is not a closure: GetClosureEnvironment
            // only runs on the value once it is known to be a function (the
            // optional-call guard hermesc emits), so such a store never names
            // a different environment (construct 430-slot-closure-or-undefined).
            slotClosure.set(key, "conflict");
            bump(`s:${key}`);
            learned = true;
          }
          const d = drafts[env]!;
          if (slot + 1 > d.size) d.size = slot + 1;
        }
        return;
      }
      clobber(insn);
    };

    // Virtual predecessors: a v<=96 generator resumes with the register frame the
    // matching SaveGenerator saved, so a resume block's entry state is the save
    // site's exit state. Without this every access in a resume block is unknown.
    const virtualPreds = new Map<BlockId, BlockId[]>();
    for (const sp of cfg.generator.suspendPoints) {
      const saveBlock = cfg.blocks.find((b) => b.start >= 0 && sp.saveOffset >= b.start && sp.saveOffset < b.end);
      if (saveBlock === undefined) continue;
      const list = virtualPreds.get(sp.resumeBlock);
      if (list === undefined) virtualPreds.set(sp.resumeBlock, [saveBlock.id]);
      else list.push(saveBlock.id);
    }

    // An exception can be raised at any instruction boundary inside a protected
    // range, so a handler block's entry state is the meet of the states at every
    // such boundary. Handler blocks have no *normal* predecessor (CFG-03), so
    // without this their entry state is empty and every environment access in a
    // catch block reports unresolved.
    const throwSuccs = cfg.exceptionSuccs;

    const entryState: State[] = cfg.blocks.map(() => new Map());
    const exitState: State[] = cfg.blocks.map(() => new Map());
    const inWorklist = new Uint8Array(cfg.blocks.length);
    const worklist: BlockId[] = [];
    const push = (b: BlockId): void => {
      if (inWorklist[b] === 1) return;
      inWorklist[b] = 1;
      worklist.push(b);
    };
    for (const b of cfg.rpo) push(b);

    let guard = 0;
    const budget = cfg.blocks.length * 8 + 64;
    // FIFO by a moving head: `shift()` is O(length), quadratic on a
    // function with tens of thousands of blocks. Same pop order.
    let head = 0;
    while (head < worklist.length) {
      if (++guard > budget) break; // §6.2: cap and bail rather than spin
      const id = worklist[head++]!;
      inWorklist[id] = 0;
      const block = cfg.blocks[id]!;
      state = new Map(entryState[id]!);
      const handlers = throwSuccs.get(id) ?? [];
      for (const h of handlers) if (mergeState(entryState[h]!, state)) push(h);
      for (const insn of block.instructions) {
        applyTransfer(insn, null);
        for (const h of handlers) if (mergeState(entryState[h]!, state)) push(h);
      }

      const before = exitState[id]!;
      let changed = before.size !== state.size;
      if (!changed) {
        for (const [k, v] of state) {
          const old = before.get(k);
          if (old === undefined || !sameValue(old, v)) {
            changed = true;
            break;
          }
        }
      }
      if (!changed && guard > cfg.blocks.length) continue;
      exitState[id] = state;
      for (const e of block.succs) {
        if (mergeState(entryState[e.to]!, state)) push(e.to);
      }
      for (const [target, sources] of virtualPreds) {
        if (!sources.includes(id)) continue;
        if (mergeState(entryState[target]!, state)) push(target);
      }
    }

    // Collection happens only after the dataflow has converged. Recording an
    // access on every visit would freeze the *first*, least-informed answer —
    // and for a v<=96 generator's resume block the first visit happens before
    // the SaveGenerator site has propagated anything, so every access there
    // would be reported unresolved.
    if (collect !== null) {
      const reachable = reachableBlocks(cfg);
      for (const block of cfg.blocks) {
        // Unreachable blocks (dead tails after a Ret) have no meaningful entry
        // state; recording their accesses would report spurious unresolved sites
        // for code that never runs. The emitter does not emit them either.
        if (!reachable.has(block.id)) continue;
        state = new Map(entryState[block.id]!);
        for (const insn of block.instructions) applyTransfer(insn, collect);
      }
    }
    return learned;
  };

  /**
   * §6.2 "polymorphic parent" (G2). A function created from several contexts
   * that creates `CreateEnvironment d, (GetParentEnvironment k)` gets a node
   * whose parent is "k levels above whichever environment this activation
   * captured". When the function (directly or through others) creates itself,
   * no single run of the tracker can name that: its own environment is one of
   * the nodes being resolved. The set of possible parents is the least fixed
   * point of P(N) = U_{X in sites(owner N)} up(X, k), with known parents
   * fixed; every runtime instance of N comes from a finite creation chain
   * starting outside the cycle, so the least fixed point is exact. A singleton
   * becomes the node's parent. Refused (left unknown) when the owner has a
   * creation site whose environment is unknown or none, or any walk reaches a
   * node with neither a parent nor a formula, or runs off the root.
   */
  function resolveParentFormulas(): boolean {
    const pending = [...parentFormula].filter(([n]) => drafts[n]!.parent === undefined);
    if (pending.length === 0) return false;
    const unknownCreated = new Set(unknownSites.values());
    const TOP = -1;
    const P = new Map<EnvNodeId, Set<EnvNodeId>>(pending.map(([n]) => [n, new Set<EnvNodeId>()]));
    const up = (x: EnvNodeId, j: number, out: Set<EnvNodeId>): void => {
      if (j === 0) {
        out.add(x);
        return;
      }
      const par = drafts[x]!.parent;
      if (par === null) out.add(TOP);
      else if (par !== undefined) up(par, j - 1, out);
      else {
        const ps = P.get(x);
        if (ps === undefined) out.add(TOP);
        else for (const y of ps) if (y === TOP) out.add(TOP);
        else up(y, j - 1, out);
      }
    };
    for (let changed = true, guard = 0; changed && guard < 64; guard++) {
      changed = false;
      for (const [n, k] of pending) {
        const owner = drafts[n]!.ownerFunction;
        const ps = P.get(n)!;
        const before = ps.size;
        const sites = closureCreationSites.get(owner);
        if (sites === undefined || unknownCreated.has(owner) || noEnvClosures.has(owner)) ps.add(TOP);
        else for (const x of new Set(sites.values())) if (x === null) ps.add(TOP);
        else up(x, k, ps);
        if (ps.size !== before) changed = true;
      }
    }
    let any = false;
    for (const [n] of pending) {
      const ps = P.get(n)!;
      if (ps.size !== 1 || ps.has(TOP)) continue;
      drafts[n]!.parent = [...ps][0]!;
      bump(`p:${n}`);
      parentFormula.delete(n);
      any = true;
    }
    return any;
  }

  const fullRounds = process.env.HBC2JS_ENVGRAPH_FULL_ROUNDS === "1";
  const lastRunStart = new Map<number, number>();
  const readsOf = new Map<number, readonly string[]>();
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let learned = false;
    for (const f of input.functionIndices) {
      if (!fullRounds) {
        const start = lastRunStart.get(f);
        const keys = readsOf.get(f);
        if (start !== undefined && keys !== undefined && keys.every((k) => (lastChanged.get(k) ?? 0) <= start)) continue;
        lastRunStart.set(f, clock);
        reads = new Set();
      }
      if (runFunction(f, null)) learned = true;
      if (reads !== null) {
        readsOf.set(f, [...reads]);
        reads = null;
      }
    }
    if (!learned && resolveParentFormulas()) learned = true;
    if (!learned) break;
  }

  // ---- Final round: collect accesses ---------------------------------------
  const collected: RoundOut = { accesses: [], resolvedAt: new Map() };
  for (const f of input.functionIndices) runFunction(f, collected);

  // A function whose every creation site passed an *undefined* environment is
  // not an orphan: its environment is known to be none. A function created both
  // with a real environment and with none is genuinely ambiguous — binding it to
  // the real one would be a silent mis-binding on the other path — so it joins
  // the W_AMBIGUOUS_CLOSURE_ENV set and stays unhosted.
  for (const f of noEnvClosures) {
    if (!closureEnvOf.has(f)) closureEnvOf.set(f, null);
    else if (closureEnvOf.get(f) !== null) closureEnvConflict.add(f);
  }

  // ---- Per-creation-context copies (report 2026-09-05 §4) -------------------
  // A function created with two different environments has two lexical
  // identities, not an unknowable one. When every site resolved to a real
  // environment and every site's chain is rooted and the same length, the
  // function is emitted once per environment (`src/emit/index.ts`) with its
  // env-slot names rewritten through a positional remap of copy 0's chain.
  // Anything else — a site with the *undefined* environment operand, an
  // unrooted chain, chains of different length — has no such rewrite and stays
  // `W_AMBIGUOUS_CLOSURE_ENV` with today's behaviour.
  const closureCopies = new Map<number, readonly ClosureCopy[]>();
  const conflictResolved = new Set<number>();
  // S6: synthetic env ids a copy's remap sends view-read environments to.
  const envViewReads = new Map<number, { readonly handle: EnvNodeId; readonly levels: number }>();
  const viewReadIds = new Map<string, number>();
  const viewHandles = new Set<EnvNodeId>();
  {
    /** Leaf-first chain up to the root, or `null` when it is not rooted. */
    const chainOf = (leaf: EnvNodeId): EnvNodeId[] | null => {
      const out: EnvNodeId[] = [];
      const seen = new Set<EnvNodeId>();
      let cur: EnvNodeId | null | undefined = leaf;
      while (cur !== null && cur !== undefined) {
        if (seen.has(cur)) return null; // cyclic chain: not a lexical identity
        seen.add(cur);
        out.push(cur);
        cur = drafts[cur]!.parent;
      }
      return cur === null ? out : null; // `undefined` parent = unknown, not root
    };

    // Accesses were collected with `selfEnv = closureEnvOf(f)`, i.e. against
    // copy 0's chain, so this is "which of copy 0's environments does the body
    // actually name".
    const envsUsedBy = new Map<number, Set<EnvNodeId>>();
    for (const a of collected.accesses) {
      if (a.env === null) continue;
      const s = envsUsedBy.get(a.functionIndex);
      if (s === undefined) envsUsedBy.set(a.functionIndex, new Set([a.env]));
      else s.add(a.env);
    }
    const childrenOf = new Map<number, number[]>();
    for (const [g, env] of closureEnvOf) {
      if (env === null || g === mod.header.globalCodeIndex) continue;
      const owner = drafts[env]!.ownerFunction;
      const list = childrenOf.get(owner);
      if (list === undefined) childrenOf.set(owner, [g]);
      else list.push(g);
    }
    /** The functions whose bodies hold a `Create*Closure` for a given function,
     *  from `closureCreationSites`' `siteKey(creator, offset)` keys. */
    const creatorsOf = new Map<number, number[]>();
    for (const [g, sites] of closureCreationSites) {
      const cs = new Set<number>();
      for (const key of sites.keys()) {
        const c = Number(key.slice(0, key.indexOf(":")));
        if (Number.isInteger(c)) cs.add(c);
      }
      if (cs.size > 0) creatorsOf.set(g, [...cs]);
    }

    const lexicalSubtree = (root: number): Set<number> => {
      const out = new Set<number>();
      const addOwned = (n: number): void => {
        const stack = [n];
        while (stack.length > 0) {
          const m = stack.pop()!;
          if (out.has(m)) continue;
          out.add(m);
          for (const c of childrenOf.get(m) ?? []) stack.push(c);
        }
      };
      addOwned(root);
      for (;;) {
        let grew = false;
        for (const [c, cs] of creatorsOf) {
          if (out.has(c) || c === mod.header.globalCodeIndex) continue;
          // At least one site inside, every site inside (a self-creating site
          // does not count against it), or the child is shared with a site
          // outside `f` and stays where it is.
          if (!cs.some((x) => out.has(x)) || !cs.every((x) => out.has(x) || x === c)) continue;
          addOwned(c);
          grew = true;
        }
        if (!grew) break;
      }
      return out;
    };

    /** Like `chainOf`, but a node with no static parent that was created over a
     *  closure-environment view continues at the view's environment. `boundary`
     *  is the index of the first chain element reached through the view. */
    const chainViaView = (leaf: EnvNodeId): { chain: EnvNodeId[]; boundary: number; view: { fn: number; level: number } | null } | null => {
      const out: EnvNodeId[] = [];
      const seen = new Set<EnvNodeId>();
      let boundary = -1;
      let view: { fn: number; level: number } | null = null;
      let cur: EnvNodeId | null | undefined = leaf;
      while (cur !== null && cur !== undefined) {
        if (seen.has(cur)) return null;
        seen.add(cur);
        out.push(cur);
        const p: EnvNodeId | null | undefined = drafts[cur]!.parent;
        const vp: { fn: number; level: number; node: EnvNodeId } | undefined = p === null || p === undefined ? viewParentOf.get(cur) : undefined;
        if (vp !== undefined && view === null) {
          view = { fn: vp.fn, level: vp.level };
          boundary = out.length;
          cur = vp.node;
          continue;
        }
        cur = p;
      }
      return cur === null || view !== null ? { chain: out, boundary: view === null ? out.length : boundary, view } : null;
    };
    let accessesByFn: Map<number, EnvAccess[]> | null = null;

    for (const f of [...closureEnvConflict].sort((a, b) => a - b)) {
      const sites = closureCreationSites.get(f);
      const env0 = closureEnvOf.get(f);
      if (sites === undefined || env0 === undefined || env0 === null) continue;
      const byEnv = new Map<EnvNodeId, string[]>();
      let hasNone = false;
      for (const [key, env] of sites) {
        if (env === null) {
          hasNone = true;
          break;
        }
        const l = byEnv.get(env);
        if (l === undefined) byEnv.set(env, [key]);
        else l.push(key);
      }
      // "created with a real environment here and with none there" has no remap:
      // there is no chain to align against.
      if (hasNone || byEnv.size < 2 || !byEnv.has(env0)) continue;
      const chain0 = chainOf(env0);
      if (chain0 === null) continue;
      const order: EnvNodeId[] = [env0, ...[...byEnv.keys()].filter((e) => e !== env0).sort((a, b) => a - b)];
      const chains: EnvNodeId[][] = [];
      const views: ({ boundary: number; fn: number; level: number } | null)[] = [];
      for (const e of order) {
        const cv = e === env0 ? { chain: chain0, boundary: chain0.length, view: null } : chainViaView(e);
        if (cv === null || cv.chain.length !== chain0.length || (cv.view !== null && cv.boundary < 1)) {
          chains.length = 0;
          break;
        }
        chains.push(cv.chain);
        views.push(cv.view === null ? null : { boundary: cv.boundary, fn: cv.view.fn, level: cv.view.level });
      }
      if (chains.length === 0) continue; // unequal or unrooted: stays ambiguous
      const differing = new Set<EnvNodeId>();
      for (let k = 0; k < chain0.length; k++) {
        for (let i = 1; i < chains.length; i++) if (chains[i]![k] !== chain0[k] || (views[i] !== null && k >= views[i]!.boundary)) differing.add(chain0[k]!);
      }
      conflictResolved.add(f);

      // Report §3's `namesAgreeAcrossSites` join. Nothing in the lexical subtree
      // names an environment the sites disagree about, so every copy would be
      // the same text: emit one body, in its (now unambiguous) lexical home.
      let touches = false;
      for (const g of lexicalSubtree(f)) {
        for (const e of envsUsedBy.get(g) ?? []) {
          if (differing.has(e)) {
            touches = true;
            break;
          }
        }
        if (touches) break;
      }
      if (!touches) continue;

      const copies: ClosureCopy[] = [];
      for (let i = 0; i < order.length; i++) {
        const remap = new Map<EnvNodeId, EnvNodeId>();
        const v = views[i]!;
        if (v !== null) {
          // Environments above the view boundary are not lexically visible at
          // this site: the copy reads them through the runtime view the
          // creating function captured into `_v<handle>` (S6), and every
          // creation site of the viewed closure exposes the slots read.
          const handle = chains[i]![v.boundary - 1]!;
          viewHandles.add(handle);
          if (accessesByFn === null) {
            accessesByFn = new Map();
            for (const a of collected.accesses) {
              const l = accessesByFn.get(a.functionIndex);
              if (l === undefined) accessesByFn.set(a.functionIndex, [a]);
              else l.push(a);
            }
          }
          const subtree = lexicalSubtree(f);
          for (let k = v.boundary; k < chain0.length; k++) {
            const levels = k - v.boundary;
            const key = `${handle}:${levels}`;
            let synth = viewReadIds.get(key);
            if (synth === undefined) {
              synth = drafts.length + viewReadIds.size;
              viewReadIds.set(key, synth);
              envViewReads.set(synth, { handle, levels });
            }
            remap.set(chain0[k]!, synth);
            for (const g of subtree) {
              for (const a of accessesByFn.get(g) ?? []) {
                if (a.env !== chain0[k]) continue;
                expose(v.fn, v.level + levels, a.slot);
                if (a.kind === "store") envViewStores.add(`${chains[i]![k]}:${a.slot}`);
              }
            }
          }
        }
        for (let k = 0; k < (v === null ? chain0.length : v.boundary); k++) {
          const from = chain0[k]!;
          const to = chains[i]![k]!;
          if (from === to) continue;
          remap.set(from, to);
          // The copy names `_e<to>_<slot>` for every slot copy 0 names of
          // `from`; the declaration comes from the node's own size, so the
          // target must be at least as large as the source.
          if (drafts[to]!.size < drafts[from]!.size) drafts[to]!.size = drafts[from]!.size;
        }
        copies.push({ index: i, env: order[i]!, sites: [...byEnv.get(order[i]!)!].sort(), envRemap: remap });
      }
      closureCopies.set(f, copies);
    }
  }

  for (const h of viewHandles) envViewOps.set(viewParentOf.get(h)!.site, { k: "view-parent", node: h });

  // ---- G2: self-created closures become factories (spec 03 §6.2) ---------
  // A copied function that (with others) creates itself has unboundedly many
  // live instances of the environments it creates, and one of its creation
  // environments is one it creates: no `_e<env>_<slot>` name can tell the
  // captured instance from the fresh one, so per-context copies collide. When
  // every creation context differs only in the captured environment itself
  // (the parents agree), the body is emitted once as a factory over a view of
  // that environment instead, hosted where the shared parents are visible.
  {
    const chainOf = (leaf: EnvNodeId): EnvNodeId[] | null => {
      const out: EnvNodeId[] = [];
      for (let cur: EnvNodeId | null | undefined = leaf; cur !== null; cur = drafts[cur]!.parent) {
        if (cur === undefined || out.includes(cur)) return null;
        out.push(cur);
      }
      return out;
    };
    const copied = new Set(closureCopies.keys());
    const succ = new Map<number, Set<number>>();
    for (const g of copied) {
      for (const key of closureCreationSites.get(g)?.keys() ?? []) {
        const c = Number(key.slice(0, key.indexOf(":")));
        if (!copied.has(c)) continue;
        let set = succ.get(c);
        if (set === undefined) succ.set(c, (set = new Set()));
        set.add(g);
      }
    }
    /** `g` is `f` or lexically nested in it: following captured
     *  environments' owners from `g` outward reaches `f`. An environment
     *  owned by such a `g` has a fresh instance per instance of `f`, so a copy
     *  of `f` over it would be hosted inside `f`'s own body. Mere creation is
     *  not nesting: react-navigation fn 11444 creates sibling 11442 over their
     *  shared outer environment, and 11442 creates 11444 over an environment
     *  it owns -- that copy is hosted in 11442, outside 11444, and is fine. */
    const lexicallyWithin = (g: number, f: number): boolean => {
      const seen = new Set<number>();
      for (let cur: number | undefined = g; cur !== undefined && !seen.has(cur); ) {
        if (cur === f) return true;
        seen.add(cur);
        const env = closureEnvOf.get(cur);
        cur = env === undefined || env === null ? undefined : drafts[env]!.ownerFunction;
      }
      return false;
    };
    // Tarjan's SCC over the copied functions' "creates" relation.
    const index = new Map<number, number>();
    const low = new Map<number, number>();
    const onStack = new Set<number>();
    const stack: number[] = [];
    const comps: number[][] = [];
    let counter = 0;
    const visit = (v: number): void => {
      index.set(v, counter);
      low.set(v, counter++);
      stack.push(v);
      onStack.add(v);
      for (const w of succ.get(v) ?? []) {
        if (!index.has(w)) {
          visit(w);
          low.set(v, Math.min(low.get(v)!, low.get(w)!));
        } else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
      }
      if (low.get(v) === index.get(v)) {
        const comp: number[] = [];
        for (;;) {
          const w = stack.pop()!;
          onStack.delete(w);
          comp.push(w);
          if (w === v) break;
        }
        comps.push(comp);
      }
    };
    for (const v of [...copied].sort((a, b) => a - b)) if (!index.has(v)) visit(v);
    const chosen = new Map<number, { env0: EnvNodeId; parent: EnvNodeId }>();
    for (const comp of comps) {
      if (comp.length === 1 && !(succ.get(comp[0]!)?.has(comp[0]!) ?? false)) continue;
      // Only where copies are impossible: some member captures an environment
      // it creates itself (the captured and the fresh instance share a name).
      // Other recursion groups keep spec 05 §6's per-instance copies.
      if (!comp.some((f) => closureCopies.get(f)!.some((c) => drafts[c.env]!.ownerFunction === f))) continue;
      const picks = new Map<number, { env0: EnvNodeId; parent: EnvNodeId }>();
      for (const f of comp) {
        const envs = closureCopies.get(f)!.map((c) => c.env);
        const chains = envs.map(chainOf);
        const c0 = chains[0];
        if (c0 === null || c0 === undefined || c0.length < 2) break;
        if (!chains.every((c) => c !== null && c.length === c0.length && c.every((e, k) => k === 0 || e === c0[k]))) break;
        const env0 = envs.find((e) => drafts[e]!.ownerFunction !== f);
        if (env0 === undefined) break;
        picks.set(f, { env0, parent: c0[1]! });
      }
      if (picks.size !== comp.length) continue;
      for (const [f, pk] of picks) chosen.set(f, pk);
    }
    // The same collision one hop removed (corpus a03, zustand's inlined
    // `toThenable`): `f` creates `then` inside its own body, and `then`
    // creates `f` over an environment `then` owns, so that copy would nest
    // inside itself. Only lexical nesting triggers this (see lexicallyWithin).
    // Same "parents agree" condition, and the shared parent must lie outside
    // `f` (else the factory would be hosted inside itself).
    for (const f of [...copied].sort((x, y) => x - y)) {
      if (chosen.has(f)) continue;
      const copies = closureCopies.get(f)!;
      if (!copies.some((c) => drafts[c.env]!.ownerFunction !== f && lexicallyWithin(drafts[c.env]!.ownerFunction, f))) continue;
      const envs = copies.map((c) => c.env);
      const chains = envs.map(chainOf);
      const c0 = chains[0];
      if (c0 === null || c0 === undefined || c0.length < 2) continue;
      if (!chains.every((c) => c !== null && c.length === c0.length && c.every((e, k) => k === 0 || e === c0[k]))) continue;
      const env0 = envs.find((e) => !lexicallyWithin(drafts[e]!.ownerFunction, f));
      if (env0 === undefined || lexicallyWithin(drafts[c0[1]!]!.ownerFunction, f)) continue;
      chosen.set(f, { env0, parent: c0[1]! });
    }
    // A copied function with a creation environment owned by a factory would be
    // a copy hosted inside a factory body (and its `.name` a copy name): it
    // becomes a factory too, under the same "parents agree" condition.
    for (let grew = chosen.size > 0; grew; ) {
      grew = false;
      for (const f of [...copied].sort((x, y) => x - y)) {
        if (chosen.has(f)) continue;
        const envs = closureCopies.get(f)!.map((c) => c.env);
        if (!envs.some((e) => chosen.has(drafts[e]!.ownerFunction))) continue;
        const chains = envs.map(chainOf);
        const c0 = chains[0];
        if (c0 === null || c0 === undefined || c0.length < 2) continue;
        if (!chains.every((c) => c !== null && c.length === c0.length && c.every((e, k) => k === 0 || e === c0[k]))) continue;
        const env0 = envs.find((e) => drafts[e]!.ownerFunction !== f);
        if (env0 === undefined) continue;
        chosen.set(f, { env0, parent: c0[1]! });
        grew = true;
      }
    }
    if (chosen.size > 0) {
      for (const [f, { env0, parent }] of chosen) {
        closureCopies.delete(f);
        factorySelf.set(f, env0);
        closureEnvOf.set(f, parent);
      }
      // Re-collect the factories' bodies: captured-environment reads become
      // view operations against the factory parameter.
      for (let i = collected.accesses.length - 1; i >= 0; i--) if (factorySelf.has(collected.accesses[i]!.functionIndex)) collected.accesses.splice(i, 1);
      for (const key of [...collected.resolvedAt.keys()]) if (factorySelf.has(Number(key.slice(0, key.indexOf(":"))))) collected.resolvedAt.delete(key);
      for (const f of [...factorySelf.keys()].sort((a, b) => a - b)) runFunction(f, collected);
    }
  }

  for (const f of closureEnvConflict) {
    if (conflictResolved.has(f)) continue;
    diagnostics.push({
      severity: "warn",
      code: "W_AMBIGUOUS_CLOSURE_ENV",
      message: `function ${f} is created with more than one environment; treating it as an orphan`,
      context: { functionIndex: f },
    });
    closureEnvOf.set(f, null);
  }

  // ---- Nodes, slots, classification ----------------------------------------
  const nodes: EnvNode[] = drafts.map((d) => ({
    id: d.id,
    ownerFunction: d.ownerFunction,
    createOffset: d.createOffset,
    createOpcode: d.createOpcode,
    parent: d.parent ?? null,
    size: d.size,
    closures: [...d.closures].sort((a, b) => a - b),
  }));

  const envsCreatedIn = new Map<number, EnvNodeId[]>();
  for (const n of nodes) {
    const list = envsCreatedIn.get(n.ownerFunction);
    if (list === undefined) envsCreatedIn.set(n.ownerFunction, [n.id]);
    else list.push(n.id);
  }

  /** Environments visible where function `f`'s body is emitted (§6.3). */
  const visibleCache = new Map<number, Set<EnvNodeId>>();
  const visibleIn = (f: number): Set<EnvNodeId> => {
    const cached = visibleCache.get(f);
    if (cached !== undefined) return cached;
    const out = new Set<EnvNodeId>(envsCreatedIn.get(f) ?? []);
    visibleCache.set(f, out); // set before walking: guards against a cyclic chain
    let e: EnvNodeId | null = closureEnvOf.get(f) ?? null;
    const seen = new Set<EnvNodeId>();
    while (e !== null && !seen.has(e)) {
      seen.add(e);
      out.add(e);
      e = nodes[e]!.parent;
    }
    return out;
  };

  const slotMap = new Map<string, { accesses: EnvAccess[]; readers: Set<number>; writers: Set<number> }>();
  for (const a of collected.accesses) {
    if (a.env === null) continue;
    const key = `${a.env}:${a.slot}`;
    let rec = slotMap.get(key);
    if (rec === undefined) {
      rec = { accesses: [], readers: new Set(), writers: new Set() };
      slotMap.set(key, rec);
    }
    rec.accesses.push(a);
    (a.kind === "load" ? rec.readers : rec.writers).add(a.functionIndex);
  }

  const slots: EnvSlot[] = [];
  const slotIndex = new Map<string, number>();
  for (const [key, rec] of [...slotMap.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const [envText, slotText] = key.split(":");
    const env = Number(envText);
    const slot = Number(slotText);
    let lexical = true;
    for (const f of [...rec.readers, ...rec.writers]) {
      if (!visibleIn(f).has(env) && !viaSlotClosure.has(`${f}:${env}`)) {
        lexical = false;
        break;
      }
    }
    slotIndex.set(key, slots.length);
    slots.push({ env, slot, accesses: rec.accesses, readers: rec.readers, writers: rec.writers, strategy: lexical ? "lexical" : "materialised" });
    const d = nodes[env];
    if (d !== undefined && slot + 1 > d.size) {
      diagnostics.push({
        severity: "warn",
        code: "W_ENV_SLOT_OOB",
        message: `env ${env} slot ${slot} is beyond its declared size ${d.size}`,
        context: { functionIndex: d.ownerFunction, offset: d.createOffset },
      });
    }
  }

  const unresolved = collected.accesses.filter((a) => a.env === null);

  return {
    nodes,
    slots,
    slot(env: EnvNodeId, slot: number): EnvSlot | undefined {
      const i = slotIndex.get(`${env}:${slot}`);
      return i === undefined ? undefined : slots[i];
    },
    closureEnvOf,
    closureCreationSites,
    closureCopies,
    envsCreatedIn,
    resolvedAt: collected.resolvedAt,
    envInSlot: new Map([...slotEnv].filter((e): e is [string, EnvNodeId] => e[1] !== "conflict")),
    unresolved,
    envViewOps,
    closureEnvExposed,
    envViewStores,
    envViewReads,
    envViewHandles: viewHandles,
    closureFactories: new Set(factorySelf.keys()),
    diagnostics,
  };
}

/** §6.4 — the R3 rule, applied by the caller when `strictEnv`. */
export function assertResolved(graph: EnvGraph): void {
  if (graph.unresolved.length === 0) return;
  const a = graph.unresolved[0]!;
  throw new Hbc2jsError(
    ErrorCode.E_ENV_UNRESOLVED,
    `${graph.unresolved.length} environment access(es) could not be resolved statically; first: function ${a.functionIndex} offset ${a.offset} (${a.kind} slot ${a.slot}, ${a.unresolvedReason ?? "unknown"})`,
    { functionIndex: a.functionIndex, offset: a.offset, section: "cfg/env-graph" },
  );
}

/** `EnvGraph` minus its `slot()` accessor: structured-clone / `v8.serialize`
 *  safe (Maps, Sets, arrays, plain objects), for handing one computed graph
 *  to worker threads instead of each rebuilding it (export's render pool). */
export type EnvGraphTransfer = Omit<EnvGraph, "slot">;

export function envGraphToTransfer(graph: EnvGraph): EnvGraphTransfer {
  const { slot: _slot, ...rest } = graph;
  return rest;
}

/** Inverse of `envGraphToTransfer`: re-attaches `slot()` over the same
 *  `${env}:${slot}` index `buildEnvGraph` uses (slots are unique per key). */
export function envGraphFromTransfer(t: EnvGraphTransfer): EnvGraph {
  const slotIndex = new Map<string, number>();
  t.slots.forEach((s, i) => slotIndex.set(`${s.env}:${s.slot}`, i));
  return {
    ...t,
    slot(env: EnvNodeId, slot: number): EnvSlot | undefined {
      const i = slotIndex.get(`${env}:${slot}`);
      return i === undefined ? undefined : t.slots[i];
    },
  };
}

// docs/specs/03-cfg.md §3 — CFG, exception-region and environment-graph types.
// Every interface is fully readonly (spec 00 §5 "Immutability").
import type { Diagnostic } from "../errors.ts";
import type { Instruction, SwitchTable } from "../disasm/decode.ts";
import type { HbcModule } from "../parse/types.ts";

// ---------------------------------------------------------------------------
// §3.1 Blocks and edges
// ---------------------------------------------------------------------------

export type BlockId = number; // dense, 0-based; the ENTRY is cfg.entry, not always 0

export type EdgeKind =
  | "fallthrough" // straight-line continuation
  | "jump" // unconditional Jmp/JmpLong
  | "branch-taken" // conditional jump, condition holds
  | "branch-not-taken" // conditional jump, fallthrough
  | "switch-case" // one jump-table entry
  | "switch-default"; // the switch's default target

export interface Edge {
  readonly from: BlockId;
  readonly to: BlockId;
  readonly kind: EdgeKind;
  /** switch-case only: the integer case value, or the case-label string id. */
  readonly caseValue?: number;
  /** switch-case only: true when caseValue indexes the string table. */
  readonly caseIsString?: boolean;
}

export type BlockTerminator =
  | { readonly kind: "fallthrough" }
  | { readonly kind: "jump" }
  | { readonly kind: "branch" }
  | { readonly kind: "switch"; readonly table: SwitchTable; readonly synthetic?: true }
  | { readonly kind: "return" }
  | { readonly kind: "throw" }
  | { readonly kind: "unreachable" };

export interface BasicBlock {
  readonly id: BlockId;
  /** Function-relative offset, inclusive. `-1` for the §4.5 synthetic block. */
  readonly start: number;
  /** Function-relative offset, exclusive. `-1` for the §4.5 synthetic block. */
  readonly end: number;
  readonly instructions: readonly Instruction[];
  readonly terminator: BlockTerminator;
  /** NORMAL edges only — never exception edges (CFG-03). */
  readonly succs: readonly Edge[];
  readonly preds: readonly BlockId[];
  readonly isHandlerEntry: boolean;
  readonly catchRegister?: number;
}

// ---------------------------------------------------------------------------
// §3.2 Function CFG
// ---------------------------------------------------------------------------

export interface DominatorTree {
  readonly idom: readonly (BlockId | null)[];
  readonly children: readonly (readonly BlockId[])[];
  dominates(a: BlockId, b: BlockId): boolean;
  readonly preorder: readonly BlockId[];
  readonly backEdges: readonly (readonly [BlockId, BlockId])[];
}

// ---------------------------------------------------------------------------
// §3.3 Exception regions
// ---------------------------------------------------------------------------

export interface ExceptionRegion {
  readonly index: number; // position in `regions` (spec 03 §5 step 3 order: outermost first)
  readonly startPc: number;
  readonly endPc: number; // EXCLUSIVE
  readonly handlerBlock: BlockId;
  readonly catchRegister: number;
  readonly bodyBlocks: ReadonlySet<BlockId>;
  readonly parent: number | null;
  readonly children: readonly number[];
  readonly sharesHandlerWith: readonly number[];
}

// ---------------------------------------------------------------------------
// §3.4 Generators and async
// ---------------------------------------------------------------------------

export type FunctionKind = "normal" | "generator" | "async" | "async-generator";
export type GeneratorEra = "none" | "opcode" | "lowered";

export interface FunctionKindInfo {
  readonly functionIndex: number;
  readonly kind: FunctionKind;
  readonly era: GeneratorEra;
  readonly evidence: readonly ("header" | "creation-site" | "body")[];
  readonly innerFunctionIndex: number | null;
  readonly trampolineFunctionIndex: number | null;
  readonly shimRequired: boolean;
}

export interface SuspendPoint {
  /** 1-based resume state. State 0 is the function's real entry. */
  readonly state: number;
  readonly saveOffset: number;
  readonly resumeBlock: BlockId;
  readonly canonical: boolean;
  readonly retRegister: number | null;
}

export interface GeneratorShape {
  readonly info: FunctionKindInfo;
  readonly resumeDispatch: BlockId | null;
  readonly suspendPoints: readonly SuspendPoint[];
  readonly generatorOps: readonly { readonly offset: number; readonly name: string }[];
}

export interface FunctionCfg {
  readonly functionIndex: number;
  readonly blocks: readonly BasicBlock[]; // index === BlockId
  readonly entry: BlockId;
  readonly exits: readonly BlockId[];
  readonly byOffset: ReadonlyMap<number, BlockId>;
  readonly exceptionSuccs: ReadonlyMap<BlockId, readonly BlockId[]>;
  readonly regions: readonly ExceptionRegion[];
  readonly switchTables: readonly SwitchTable[];
  readonly dom: DominatorTree;
  readonly rpo: readonly BlockId[];
  readonly reducible: boolean;
  readonly generator: GeneratorShape;
  readonly frameSize: number;
  readonly paramCount: number;
  readonly diagnostics: readonly Diagnostic[];
}

// ---------------------------------------------------------------------------
// §3.5 Environment / closure graph
// ---------------------------------------------------------------------------

export type EnvNodeId = number;

export interface EnvNode {
  readonly id: EnvNodeId;
  readonly ownerFunction: number;
  readonly createOffset: number;
  readonly createOpcode: string;
  readonly parent: EnvNodeId | null;
  readonly size: number;
  readonly closures: readonly number[];
}

export type EnvAccessKind = "load" | "store";

export interface EnvAccess {
  readonly functionIndex: number;
  readonly offset: number;
  readonly kind: EnvAccessKind;
  readonly slot: number;
  readonly env: EnvNodeId | null;
  readonly unresolvedReason?: "dynamic-closure-env" | "unknown-depth" | "reg-not-tracked";
}

export interface EnvSlot {
  readonly env: EnvNodeId;
  readonly slot: number;
  readonly accesses: readonly EnvAccess[];
  readonly readers: ReadonlySet<number>;
  readonly writers: ReadonlySet<number>;
  readonly strategy: "lexical" | "materialised";
}

/**
 * One creation context of a function created with more than one environment
 * (a removed report §4). `envRemap` rewrites
 * copy 0's environment chain into this copy's, positionally: for the aligned
 * majority that is the single substitution `leaf0 -> leafI`, and for an
 * equal-length unaligned chain it is the whole chain node for node. Every
 * `_e<env>_<slot>` name the copy's lexical subtree emits goes through it.
 */
export interface ClosureCopy {
  /** 0-based; copy 0 captures `closureEnvOf(f)` and keeps the plain `_fn<f>` name. */
  readonly index: number;
  readonly env: EnvNodeId;
  /** `siteKey(creatingFunction, offset)` of every site that captured `env`. */
  readonly sites: readonly string[];
  /** copy 0's env node -> this copy's, for the whole captured chain. */
  readonly envRemap: ReadonlyMap<EnvNodeId, EnvNodeId>;
}

export interface EnvGraph {
  readonly nodes: readonly EnvNode[];
  readonly slots: readonly EnvSlot[];
  slot(env: EnvNodeId, slot: number): EnvSlot | undefined;
  readonly closureEnvOf: ReadonlyMap<number, EnvNodeId | null>;
  /**
   * Every `Create*Closure` site that made a closure over this function index,
   * keyed by `siteKey(creatingFunction, offset)`, mapped to the environment the
   * site captured (`null` = the undefined environment operand: captures
   * nothing). A function with more than one distinct value here is
   * `W_AMBIGUOUS_CLOSURE_ENV` — its `_e<env>_<slot>` names cannot be right for
   * every site at once (docs/BUGS.md 2026-09-04 cause (a)).
   */
  readonly closureCreationSites: ReadonlyMap<number, ReadonlyMap<string, EnvNodeId | null>>;
  /**
   * Per-creation-context bodies (a removed report
   * §4). A function whose `closureCreationSites` hold more than one *distinct*
   * environment has one lexical identity per environment, so it is emitted once
   * per environment instead of once. Present only when every site resolved to a
   * real environment and every site's chain is rooted and of the same length;
   * otherwise the function stays `W_AMBIGUOUS_CLOSURE_ENV` and this map has no
   * entry for it. Copy 0 always captures `closureEnvOf(f)`, which is the chain
   * every recorded `EnvAccess` of the subtree was resolved against.
   */
  readonly closureCopies: ReadonlyMap<number, readonly ClosureCopy[]>;
  readonly envsCreatedIn: ReadonlyMap<number, readonly EnvNodeId[]>;
  /** (functionIndex, offset) -> the resolved env for that access site. */
  readonly resolvedAt: ReadonlyMap<string, EnvNodeId>;
  /**
   * `"<env>:<slot>"` -> the environment that slot holds, when every store to it
   * stores the same one. This is how a v>=97 generator body's inner environment
   * is found: it is created inside the body but stored into a slot of the
   * *wrapper's* environment and read back on the next resume, so its lifetime is
   * the wrapper's, not the body call's (spec 05 §6 "Function nesting").
   */
  readonly envInSlot: ReadonlyMap<string, EnvNodeId>;
  readonly unresolved: readonly EnvAccess[];
  /**
   * Spec 03 §6.2 "closure environment views": siteKey -> how the emitter must
   * lower an environment instruction whose environment is a *closure's*
   * captured environment that is not lexically visible at the reader (hermesc
   * inlined a call to that closure somewhere outside its scope). Such sites are
   * not in `accesses`/`resolvedAt`: they go through a runtime view object the
   * closure carries (`__hbc_bind_env` at every creation site).
   */
  readonly envViewOps: ReadonlyMap<string, EnvViewOp>;
  /** functionIndex -> chain level (0 = captured env) -> slots read or written
   *  through a view; every creation site of the function binds a view exposing them. */
  readonly closureEnvExposed: ReadonlyMap<number, ReadonlyMap<number, ReadonlySet<number>>>;
  /** `${node}:${slot}` of every environment slot written through a view
   *  (`envViewOps` store). Such writes are not in `accesses`/`EnvSlot.accesses`,
   *  so any "this slot has exactly one store" reasoning must consult this too. */
  readonly envViewStores: ReadonlySet<string>;
  /** S6: synthetic env id (>= nodes.length, only ever a `ClosureCopy.envRemap`
   *  target) -> the environment `levels` above the runtime view held in
   *  `_v<handle>`; accesses go through `__hbc_env_load`/`__hbc_env_store`. */
  readonly envViewReads: ReadonlyMap<number, { readonly handle: EnvNodeId; readonly levels: number }>;
  /** S6: env nodes created over a closure-environment view whose view some
   *  copy reads; the creating function keeps the view in `_v<node>`. */
  readonly envViewHandles: ReadonlySet<EnvNodeId>;
  /** G2 (spec 03 §6.2 "self-created closures"): functions emitted as a
   *  factory `_mk<f>(_c<f>)` hosted where their shared parent chain is visible;
   *  every creation site passes a view of the captured environment. */
  readonly closureFactories: ReadonlySet<number>;
  readonly diagnostics: readonly Diagnostic[];
}

export type EnvViewOp =
  | { readonly k: "closure-env" }
  // S6: `CreateEnvironment d, rV` over a closure-environment view whose view a
  // per-site copy reads: the creator saves rV in `_v<node>`.
  | { readonly k: "view-parent"; readonly node: EnvNodeId }
  // G2 closure factory (spec 03 §6.2 "self-created closures"): the function's
  // own captured environment, i.e. the factory parameter `_c<fn>`.
  | { readonly k: "self-env" }
  | { readonly k: "up"; readonly levels: number }
  | { readonly k: "load"; readonly slot: number }
  | { readonly k: "store"; readonly slot: number };

/** Key for `EnvGraph.resolvedAt`. */
export function siteKey(functionIndex: number, offset: number): string {
  return `${functionIndex}:${offset}`;
}

// ---------------------------------------------------------------------------
// §2 Public API shapes
// ---------------------------------------------------------------------------

export interface AnalysisOptions {
  /** Fail instead of falling back to a materialised environment object. Default true. */
  readonly strictEnv?: boolean;
  /** Cap on blocks per function before we refuse (obfuscated input; §8). */
  readonly maxBlocks?: number;
  /** Run the CFG invariant checks (CFG-01..19). Default true. */
  readonly checkInvariants?: boolean;
  /** Testing hook: skip §4.5's resume dispatcher so CFG-05 can be shown to fire. */
  readonly disableResumeDispatch?: boolean;
  /** Scoped analysis (`decompile --fn N`, fn-fast-1214): analyse only N's
   *  family -- the connected component of the "creates/names function"
   *  relation (the global function's own edges excluded) that holds N, plus
   *  the global function -- instead of the whole bundle. Every function is
   *  decoded once, transiently, to find those edges; only the family's
   *  decodes and CFGs are kept, and the env graph runs over the family only.
   *  Ignored (whole analysis) when N is the global function or out of range. */
  readonly scopeTo?: number;
  /** Called once a scoped analysis knows its family's size (before any CFG
   *  is built): the CLI's one-line size estimate. */
  readonly onScope?: (info: { readonly family: number; readonly total: number }) => void;
  /** Scoped analysis: a store for the whole-bundle scan (family edges, env
   *  creation sites, function kinds), so a later run on the same bundle skips
   *  it (src/cache/bundle-index.ts). `load` returns undefined on a miss;
   *  `save` is called once with a freshly computed scan. */
  readonly scanStore?: {
    load(functionCount: number): import("./index.ts").ScopeScan | undefined;
    save(scan: import("./index.ts").ScopeScan): void;
  };
}

export interface ModuleAnalysis {
  readonly module: HbcModule;
  readonly envGraph: EnvGraph;
  readonly kinds: readonly FunctionKindInfo[];
  cfg(functionIndex: number): FunctionCfg;
  decoded(functionIndex: number): import("../disasm/decode.ts").DecodedFunction;
  readonly options: Required<Pick<AnalysisOptions, "strictEnv" | "maxBlocks" | "checkInvariants">>;
  readonly diagnostics: readonly Diagnostic[];
  /** Drops the memoized per-function decodes and CFGs (rebuilt on demand,
   *  identically). For a long-lived analysis that renders one module at a
   *  time (export's render workers) or is done with its whole-bundle pass
   *  (export's main thread before the render pool), so memory tracks the
   *  module in hand instead of every function ever touched. Optional: only
   *  `analyseModule`'s own analyses have it. */
  releaseCaches?(): void;
  /** Set for a scoped analysis (`AnalysisOptions.scopeTo`): the functions it
   *  covers. Whole-module consumers (emit layout, return-annotation call
   *  sites) iterate only these. Undefined = every function. */
  readonly scope?: ReadonlySet<number>;
  /** How many CFGs this analysis has built so far (a deterministic cost
   *  metric for tests). Only `analyseModule`'s own analyses have it. */
  builtCfgCount?(): number;
  /** Scoped analysis only: a scoped analysis of `fn`'s family in the same
   *  module, reusing this one's whole-bundle scan (a census that must read a
   *  function outside this family -- babel-async's helper module -- uses it). */
  rescope?(fn: number): ModuleAnalysis;
}

// docs/specs/05-emitter.md §2, §6, §9, §10 — module emission.
import { capturedOrigins } from "./captured-origin.ts";
import { ErrorCode, Hbc2jsError } from "../errors.ts";
import type { Diagnostic } from "../errors.ts";
import type { ClosureCopy, FunctionCfg, ModuleAnalysis } from "../cfg/types.ts";
import { structure } from "../structure/index.ts";
import type { StructureOptions, StructuredFunction } from "../structure/index.ts";
import { getBuiltinTable } from "../tables/registry.ts";
import { helperPrelude } from "../runtime/helpers.ts";
import type { Expr, Param, Stmt } from "./ast.ts";
import { hasOwnDefine, id, lit, p } from "./ast.ts";
import { emitFunction, envDeclaringFunction } from "./function.ts";
import { demoteShadowedDefines } from "./own-define-demote.ts";
import { closureFunctionId, type LoweringContext } from "./lower.ts";
import { joinNoCaptureHosts, resolveOrphanHosts, withExtraDeclarations } from "./placement.ts";
import { settleLoopLocalDecls } from "./loop-env-scope.ts";
import { envSlot, envViewHandle, fnName, quote } from "./names.ts";
import { checkBindings, checkLabels, collectUnbound, collectUnboundLabels, unboundMessage } from "./scope-check.ts";
import { printProgram } from "./print.ts";
import { progressTick } from "../util/progress.ts";
import { findGlobalCallSites, formatReturnAnnotation, isAsyncFunction } from "./return-annotate.ts";

export * from "./ast.ts";
export { printProgram } from "./print.ts";

export interface EmitOptions {
  /** Emit `"use strict"` per function when FunctionFlags.strictMode. Default true. */
  readonly strictDirectives?: boolean;
  /** Include `// fn#N @0x…` provenance comments. Default true. */
  readonly provenanceComments?: boolean;
  readonly helpers?: "inline" | "import";
  /** Spec 03 §6.4's R3 rule. Default true; false is `--lenient-env`. */
  readonly strictEnv?: boolean;
  readonly indent?: string;
  /** D20 `--jsx`: print `jsx` nodes as JSX instead of lowering them back to
   *  their element-creation call (`src/emit/print.ts` `PrintOptions.jsx`). */
  readonly jsx?: boolean;
  readonly moduleName?: string;
  readonly structure?: StructureOptions;
  /**
   * Spec 07's pass pipeline, run on every function's tree IR between the
   * structurer and emission. src/passes/index.ts `passHook` builds it; absent
   * (the M4 baseline) nothing runs.
   */
  readonly passes?: (fn: StructuredFunction, cfg: FunctionCfg) => { readonly fn: StructuredFunction; readonly diagnostics: readonly Diagnostic[] };
  /**
   * F1's stage-B pipeline, run on the JS AST `emitFunction` just produced —
   * `emitOne` calls it right after `emitFunction(...)` returns and before the
   * parent splices the result in (innermost-function-first, `cfg` in hand),
   * and before `checkBindings` so EM-01 still double-guards every rename.
   * `src/passes/index.ts`'s `astPassHook` builds it; absent, nothing runs.
   */
  readonly astPasses?: (fn: Stmt, cfg: FunctionCfg) => { readonly fn: Stmt; readonly diagnostics: readonly Diagnostic[] };
  /** Test seam: each emitted function's production `LoweringContext`
   *  (spec 05 §4 sentinel, tests/gate/emit/lower-asm.test.ts). */
  readonly onLoweringContext?: (functionIndex: number, f: LoweringContext) => void;
  readonly onlyFunction?: number;
  /** tool-ux-r4 F3: with `onlyFunction`, leave the runtime helper prelude
   *  out of the text (a comment names the helpers used instead). The CLI's
   *  `decompile --fn` sets it; export renders never do. */
  readonly omitPrelude?: boolean;
  /** tool-ux-r4 F7: with `onlyFunction`, add a header line naming what each
   *  captured `_eN_M` holds when known (src/emit/captured-origin.ts). Set by
   *  the CLI's `decompile --fn`; export renders never do. */
  readonly resolveCaptures?: boolean;
  readonly returnAnnotations?: boolean;
  /** Function-granularity parallel rendering of one scoped module (spec 29
   *  §12, `src/export/render-pool.ts`), with `onlyFunction`. See
   *  `SubtreeOptions`. */
  readonly subtrees?: SubtreeOptions;
}

/** The exact inputs of one nested function's emission inside a scoped
 *  render: the function, its copy context, and the set of functions being
 *  emitted around it (`active`, insertion order kept). Everything else it
 *  reads is the analysis, read-only. */
export interface SubtreeJob {
  readonly index: number;
  readonly path: string;
  readonly remap: readonly (readonly [number, number])[] | null;
  readonly name: string | null;
  readonly hosted: readonly string[] | null;
  readonly active: readonly number[];
}

/** One nested function's emitted subtree plus every side effect its
 *  emission had on the render's shared state, in order, so splicing it in
 *  leaves that state exactly as emitting it in place would have. */
export interface SubtreeResult {
  readonly key: string;
  readonly stmt: Stmt;
  readonly helpers: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
  readonly stubbed: number;
  readonly instances: readonly string[];
  readonly emitted: readonly number[];
  readonly pendingDeleted: readonly string[];
  readonly activeAfter: readonly number[];
}

export interface SubtreeOptions {
  /** Probe: walk the render's nesting without emitting. A nested function
   *  for which `descend` is true is entered (its own decompile runs, its
   *  children are visited); every other one is recorded as a job and not
   *  emitted. The render then stops; `emitModule` returns `subtreeJobs`. */
  readonly descend?: (index: number) => boolean;
  /** Emit exactly this one job and return its `SubtreeResult`. */
  readonly root?: SubtreeJob;
  /** Assembly: a nested emission whose inputs match a result's key (and
   *  whose instances were not emitted yet) splices the result in instead
   *  of emitting. Anything else is emitted in place, so a miss only costs
   *  time. */
  readonly results?: ReadonlyMap<string, SubtreeResult>;
  /** Counts spliced results and misses (for tracing). */
  readonly stats?: { hits: number; misses: number };
}

/** `SubtreeJob`'s identity: two emissions with equal keys are the same
 *  computation. */
export function subtreeKey(job: SubtreeJob): string {
  return JSON.stringify([job.index, job.path, job.remap, job.name, job.hosted, job.active]);
}

class ProbeStop extends Error {}

export interface LineMapEntry {
  readonly line: number;
  readonly functionIndex: number;
  readonly offset: number;
}

export interface EmitResult {
  readonly code: string;
  readonly helpersUsed: readonly string[];
  readonly lineMap: readonly LineMapEntry[];
  readonly diagnostics: readonly Diagnostic[];
  readonly stubbedFunctions: number;
  /** `subtrees.descend` (probe): the nested emissions left to jobs. */
  readonly subtreeJobs?: readonly SubtreeJob[];
  /** `subtrees.root`: that job's result. */
  readonly subtree?: SubtreeResult;
}

function stubFor(analysis: ModuleAnalysis, index: number, err: Hbc2jsError): Stmt {
  const decoded = analysis.decoded(index);
  // Best-effort arity: mirrors `emitFunction`'s `namedParams` computation
  // for the common (non-rest-param) case without needing the builtin table
  // lookup that distinguishes a trailing `copyRestArgs`; a stub's `.length`
  // can therefore be off by one for a variadic function, which is harmless
  // since the stub only ever throws.
  const namedParams = Math.max(0, decoded.header.paramCount - 1);
  const params: Param[] = [];
  for (let i = 1; i <= namedParams; i++) params.push(p(`a${i}`));

  const offset = err.context.offset;
  const message = `hbc2js: could not decompile fn#${index} — ${err.code}${offset !== undefined ? ` at offset ${offset}` : ""}`;
  const body: Stmt[] = [{ k: "comment", text: `fn#${index} ${quote(decoded.name)} -- ISOLATED FAILURE\n${err.message}` }];
  const MAX_DISASM_LINES = 40;
  if (decoded.instructions.length > 0) {
    const shown = decoded.instructions.slice(0, MAX_DISASM_LINES).map((i) => `${i.offset}: ${i.name}`);
    if (decoded.instructions.length > MAX_DISASM_LINES) shown.push(`… ${decoded.instructions.length - MAX_DISASM_LINES} more instruction(s)`);
    body.push({ k: "comment", text: `raw disassembly:\n${shown.join("\n")}` });
  }
  body.push({ k: "throw", arg: { k: "new", callee: id("Error"), args: [lit(quote(message))] } });
  return { k: "func", name: fnName(index), params, body };
}

/** Arrows-as-arrows (design arrows-as-arrows.md 3.3): one countable
 *  `W_ARROW_DEMOTED` per arrow-marked function the printer kept as
 *  `function` (its printed body names its own frame, or a `const` there would
 *  run before its leading run or redeclare a name). */
function arrowDemoted(diagnostics: Diagnostic[]): (name: string | null, reason: string) => void {
  const seen = new Set<string>();
  return (name, reason) => {
    const key = `${name ?? ""}\u0000${reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push({ severity: "info", code: "W_ARROW_DEMOTED", message: `${name ?? "(anonymous)"}: non-constructible function printed as \`function\` (${reason})`, context: { section: "emit/print", reason } });
  };
}

/**
 * Replace the body of every named function *statement* in `program` whose name
 * is a key of `targets` with a comment + `throw`, in place. Returns the names
 * actually found. Used only by the EM-01 isolation path above; a stub body
 * declares nothing and reads nothing but `Error`, so it can never itself fail
 * the scope check.
 */
function stubFunctionsByName(program: readonly Stmt[], targets: ReadonlyMap<string, readonly string[]>): Set<string> {
  const found = new Set<string>();
  const walk = (body: readonly Stmt[]): void => {
    for (const s of body) {
      switch (s.k) {
        case "func": {
          const reasons = targets.get(s.name);
          if (reasons !== undefined) {
            found.add(s.name);
            delete (s as { arrow?: true }).arrow; // an EM-01 stub is never an arrow
            (s as unknown as { body: readonly Stmt[] }).body = [
              { k: "comment", text: `${s.name} -- ISOLATED FAILURE (E_UNBOUND_IDENT)\n${reasons.join("\n")}` },
              { k: "throw", arg: { k: "new", callee: id("Error"), args: [lit(quote(`hbc2js: could not decompile ${s.name} -- E_UNBOUND_IDENT`))] } },
            ];
            continue; // its own nested functions went with the body
          }
          walk(s.body);
          continue;
        }
        case "iife":
          walk(s.body);
          continue;
        case "if":
          walk(s.then);
          walk(s.else);
          continue;
        case "while":
        case "do-while":
        case "for":
        case "labeled":
          walk(s.body);
          continue;
        case "try":
          walk(s.block);
          walk(s.handler);
          continue;
        case "switch":
          for (const c of s.cases) walk(c.body);
          continue;
        default:
          continue;
      }
    }
  };
  walk(program);
  return found;
}

/** Normal successors plus the handler blocks an exception raised in `block`
 *  can reach. review-1110 iife: a retry loop whose only back edge runs through
 *  a `catch` (`for (;;) { try { fs.push(function () {}); mayThrow(); break; }
 *  catch (e) {} }`) has no cycle in the normal graph, yet its closure site runs
 *  once per retry. */
function succsWithExceptional(cfg: import("../cfg/types.ts").FunctionCfg, block: number): number[] {
  return [...cfg.blocks[block]!.succs.map((e) => e.to), ...(cfg.exceptionSuccs.get(block) ?? [])];
}

/** True when `block` lies on a cycle of the normal + exceptional graph. */
function inCycle(cfg: import("../cfg/types.ts").FunctionCfg, block: number): boolean {
  const seen = new Set<number>();
  const stack = [...succsWithExceptional(cfg, block)];
  while (stack.length > 0) {
    const b = stack.pop()!;
    if (b === block) return true;
    if (seen.has(b)) continue;
    seen.add(b);
    stack.push(...succsWithExceptional(cfg, b));
  }
  return false;
}

/** True when `to` is reachable from `from` along normal or exceptional edges. */
function reaches(cfg: import("../cfg/types.ts").FunctionCfg, from: number, to: number): boolean {
  const seen = new Set<number>();
  const stack = [...succsWithExceptional(cfg, from)];
  while (stack.length > 0) {
    const b = stack.pop()!;
    if (b === to) return true;
    if (seen.has(b)) continue;
    seen.add(b);
    stack.push(...succsWithExceptional(cfg, b));
  }
  return false;
}

const CREATE_CLOSURE_OPS: ReadonlySet<string> = new Set([
  "CreateClosure", "CreateClosureLongIndex",
  "CreateGeneratorClosure", "CreateGeneratorClosureLongIndex",
  "CreateAsyncClosure", "CreateAsyncClosureLongIndex",
]);

// Class constructors are fresh objects per execution of their site exactly
// like closures; lower.ts emits an inlined one as a function expression at the
// `Create*Class` site (hunt8-1214, fixture 1080).
const CREATE_CLASS_OPS: ReadonlySet<string> = new Set([
  "CreateBaseClass", "CreateBaseClassLongIndex",
  "CreateDerivedClass", "CreateDerivedClassLongIndex",
]);

/** The layout's helper functions, over its final `parentOf` (they only
 *  read it), so a layout rebuilt from transferred data (`presetEmitLayout`)
 *  gets the same functions. */
function layoutFunctions(parentOf: ReadonlyMap<number, number | null>) {
  const isAncestor = (candidate: number, of: number): boolean => {
    let cur: number | null = of;
    const seen = new Set<number>();
    while (cur !== null && !seen.has(cur)) {
      if (cur === candidate) return true;
      seen.add(cur);
      cur = parentOf.get(cur) ?? null;
    }
    return false;
  };
  /** Ancestor-or-self chain of `f`, self first and outermost last; cycle-safe. */
  const chainUp = (f: number): number[] => {
    const out: number[] = [];
    const seen = new Set<number>();
    let cur: number | null = f;
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      out.push(cur);
      cur = parentOf.get(cur) ?? null;
    }
    return out;
  };
  const copyNameOf = (fn: number, copy: number): string => (copy === 0 ? fnName(fn) : `${fnName(fn)}__c${copy}`);
  /** `outer ∘ inner`: a copy nested inside another copy's subtree. */
  const composeRemap = (outer: ReadonlyMap<number, number> | undefined, inner: ReadonlyMap<number, number>): ReadonlyMap<number, number> => {
    if (outer === undefined) return inner;
    const out = new Map<number, number>(outer);
    for (const [from, to] of inner) out.set(from, outer.get(to) ?? to);
    return out;
  };
  return { isAncestor, chainUp, copyNameOf, composeRemap };
}

/** The whole-bundle closure-placement layout `emitModule` derives from the
 *  env graph before emitting anything. It depends only on `analysis` (never
 *  on `EmitOptions`), so it is computed once per analysis and shared by every
 *  call -- a scoped (`onlyFunction`) render per module (export, spec 29 §4)
 *  used to recompute it per module, quadratic in the bundle. Nothing below
 *  mutates it after construction. */
function buildEmitLayout(analysis: ModuleAnalysis) {
  const mod = analysis.module;
  const diagnostics: Diagnostic[] = [];
  const envGraph = analysis.envGraph;
  const globalIndex = mod.header.globalCodeIndex;

  // §6 "Function nesting": `_fn<n>` is emitted inside the function that owns its
  // `closureEnvOf` environment, so JS closure capture does the work and no
  // environment object exists at runtime. A function with no known creation site
  // is emitted at top level with a comment (W_ORPHAN_FUNCTION).
  const parentOf = new Map<number, number | null>();
  // A scoped analysis (fn-fast-1214) covers only the target's family; every
  // other function is simply absent from the layout (never an orphan).
  const scope = analysis.scope;
  for (let i = 0; i < mod.functions.length; i++) {
    if (scope !== undefined && !scope.has(i)) continue;
    if (i === globalIndex) {
      parentOf.set(i, null);
      continue;
    }
    const env = envGraph.closureEnvOf.get(i);
    if (env === undefined || env === null) {
      parentOf.set(i, null);
      continue;
    }
    parentOf.set(i, envGraph.nodes[env]!.ownerFunction);
  }
  const { isAncestor, chainUp, copyNameOf, composeRemap } = layoutFunctions(parentOf);

  // F24-5 (docs/BUGS.md `class-recover-orphan-methods`) — a
  // function that captures NOTHING is not an orphan. `closureEnvOf(f) === null`
  // is the env graph *stating* that every `Create*Closure`/`CreateBaseClass`
  // site for `f` passed an undefined environment operand (src/cfg/env-graph.ts,
  // the `none` lattice value); it is a known answer, not a missing one, and it
  // is exactly what Hermes emits for a non-capturing nested function from v96
  // on — including a class method or constructor. Such a function used to be
  // emitted at MODULE level under `// orphan: no closure creation site was
  // found`, which is simply false: the creation site is right there, in a known
  // function. Because the body captures nothing it is scope-independent, so any
  // host is semantically valid; when every site is in ONE function that function
  // is the host, and the declaration is hoisted to the top of it (`emitOne`'s
  // `hoisted` list), so it precedes every use. Functions with sites in several
  // functions, or with no site at all, stay orphans and keep the 2026-09-04
  // orphan-host costing below (`resolveOrphanHosts`).
  let noCaptureHosted = 0;
  for (let f = 0; f < mod.functions.length; f++) {
    if (f === globalIndex) continue;
    if (envGraph.closureEnvOf.get(f) !== null) continue; // unknown, or a real environment
    if ((parentOf.get(f) ?? null) !== null) continue;
    if (envGraph.closureCopies.has(f)) continue; // the copy machinery owns its own placement
    const sites = envGraph.closureCreationSites.get(f);
    if (sites === undefined || sites.size === 0) continue;
    const creators = new Set([...sites.keys()].map((k) => Number(k.slice(0, k.indexOf(":")))));
    if (creators.size !== 1) continue;
    const host = [...creators][0]!;
    // A site inside `f`'s own subtree cannot host `f`: that is a cycle, and the
    // declaration would not be visible to whatever reaches the subtree.
    if (host === f || isAncestor(f, host)) continue;
    parentOf.set(f, host);
    noCaptureHosted++;
  }

  // The body names nothing the sites disagree about — that is exactly the
  // precondition of the join — so it is correct at any host all the sites can
  // see. The lowest common ancestor of the creating functions is the deepest
  // such host, and it is never above the declarer of an environment the body
  // does name: every site's chain contains those shared environments, so their
  // owners are ancestors of every site and therefore of the LCA too.
  {
    const moves: [number, number | null][] = [];
    for (const [f, sites] of envGraph.closureCreationSites) {
      if (f === globalIndex || envGraph.closureCopies.has(f)) continue;
      const home = parentOf.get(f) ?? null;
      if (home === null) continue; // an orphan: the cost rule below owns it
      if (new Set(sites.values()).size < 2) continue;
      // Sites inside `f` itself see the declaration wherever it goes.
      const creators = [...new Set([...sites.keys()].map((k) => Number(k.slice(0, k.indexOf(":")))))].filter((c) => c !== f && !isAncestor(f, c));
      if (creators.length === 0 || creators.every((c) => isAncestor(home, c))) continue;
      let common = chainUp(creators[0]!);
      for (const c of creators.slice(1)) {
        const up = new Set(chainUp(c));
        common = common.filter((x) => up.has(x));
      }
      moves.push([f, common[0] ?? null]);
    }
    for (const [f, host] of moves) {
      parentOf.set(f, host);
      diagnostics.push({
        severity: "info",
        code: "W_JOINED_REHOSTED",
        message: `function ${f} is created at sites in several functions over environments its body cannot tell apart; emitting it in ${host === null ? "module scope" : `fn#${host}`}, the lowest common ancestor of those sites`,
        context: { functionIndex: f },
      });
    }

    // Report §5 leftover 7, "the child that stays behind". Moving `f` leaves
    // behind any function `g` that `f` creates over an environment `f` merely
    // CAPTURED: `g`'s own `closureEnvOf` points at an ancestor's environment,
    // so `parentOf` keeps `g` beside `f`'s OLD home and the moved body's
    // `_fn<g>` is unbound (`_fn14790` in fn#13056, `_fn15473` in fn#15251,
    // `_fn15478` in fn#15275 on react-navigation). The narrow rule: a `g`
    // whose creation sites are ALL inside the travelling set (`f`, then
    // transitively the children that join it) moves with it, to the lowest
    // common ancestor of those sites. That is legal for exactly the reason
    // hosting `f` at its own LCA is — `g` is inside `f`'s lexical subtree, so
    // the join precondition (`namesAgreeAcrossSites`) says `g` names only
    // environments every site of `f` shares, whose owners are ancestors of
    // every site and hence of the LCA. Deliberately narrow: reparenting EVERY
    // function whose sites lie in a moved subtree was measured worse (report
    // §5, "reparent inwards": 79 -> 86 isolated), because a function with
    // sites outside the subtree too loses the ones outside.
    if (moves.length > 0) {
      // The guard. `namesAgreeAcrossSites` decides "nothing in the subtree
      // names an environment the sites disagree about" over a subtree built
      // from `closureEnvOf` — which is precisely the relation that leaves this
      // child behind, so the child's own reads were never counted. Measured on
      // react-navigation: all three real children (`_fn14790`, `_fn15473`,
      // `_fn15478`) read a slot of the environment their creator captured
      // *at one particular site* (`_e3141_0`, `_e4472_0/1`, `_e4490_0`), so
      // moving them unconditionally trades 3 unbound `_fn<n>` for 4 unbound
      // `_e<env>_<slot>` (22 -> 23). A child therefore only travels when every
      // environment it reads is declared at or above its new host; the ones
      // that are genuinely per-site need duplication (leftover 7, per-instance
      // `parentOf`), not placement.
      const envsUsedByFn = new Map<number, Set<number>>();
      for (const slot of envGraph.slots) {
        for (const access of slot.accesses) {
          if (access.env === null) continue;
          const set = envsUsedByFn.get(access.functionIndex);
          if (set === undefined) envsUsedByFn.set(access.functionIndex, new Set([access.env]));
          else set.add(access.env);
        }
      }
      const declaringFunction = envDeclaringFunction(envGraph, isAncestor);
      const visibleFrom = (g: number, host: number | null): boolean => {
        for (const e of envsUsedByFn.get(g) ?? []) {
          const d = declaringFunction.get(e);
          if (d === undefined) return false;
          if (host === null || (d !== host && !isAncestor(d, host))) return false;
        }
        return true;
      };
      const creatorsOf = new Map<number, number[]>();
      const createdBy = new Map<number, number[]>();
      for (const [g, sites] of envGraph.closureCreationSites) {
        const creators = [...new Set([...sites.keys()].map((k) => Number(k.slice(0, k.indexOf(":")))))];
        creatorsOf.set(g, creators);
        for (const c of creators) {
          const list = createdBy.get(c);
          if (list === undefined) createdBy.set(c, [g]);
          else list.push(g);
        }
      }
      for (const [f] of moves) {
        const travelling = new Set([f]);
        const queue = [f];
        while (queue.length > 0) {
          const site = queue.shift()!;
          for (const g of createdBy.get(site) ?? []) {
            if (travelling.has(g) || g === globalIndex || envGraph.closureCopies.has(g)) continue;
            const creators = creatorsOf.get(g) ?? [];
            if (creators.length === 0 || !creators.every((c) => travelling.has(c))) continue;
            const home = parentOf.get(g) ?? null;
            // Already inside the moved subtree: it travels for free, but its
            // own children still have to be considered, hence the queue push.
            if (home !== null && chainUp(home).includes(f)) {
              travelling.add(g);
              queue.push(g);
              continue;
            }
            let common = chainUp(creators[0]!);
            for (const c of creators.slice(1)) {
              const up = new Set(chainUp(c));
              common = common.filter((x) => up.has(x));
            }
            const host = common[0] ?? null;
            if (host === home || !visibleFrom(g, host)) continue;
            travelling.add(g);
            queue.push(g);
            parentOf.set(g, host);
            diagnostics.push({
              severity: "info",
              code: "W_JOINED_CHILD_MOVED",
              message: `function ${g} is created only inside fn#${f}, which moved to the lowest common ancestor of its own creation sites; emitting it in ${host === null ? "module scope" : `fn#${host}`} so it travels with its creator instead of staying at ${home === null ? "module scope" : `fn#${home}`}`,
              context: { functionIndex: g },
            });
          }
        }
      }
    }
  }

  // Spec 27 section 11 (round-trip bucket `tree:unmatched-closure`): a
  // function whose every creation site is in ONE function `C`, strictly below
  // the owner `H` of its closure environment, is emitted inside `C`, not
  // beside `C` in `H`. `C` owns no environment the body names (the env graph
  // put the body's environment at `H`), so every `_e<env>_<slot>` the body
  // reads is declared at `H` or above and resolves the same from inside `C`;
  // a declaration hoisted to the top of `C` is visible at every site in `C`.
  // Without this, hermesc compiles the declaration as `H`'s closure: one
  // instance per `H` call instead of one per `C` call, and `C` creates none.
  // Several creators keep `H`; several environments at the sites are the LCA
  // rule's. Runs AFTER the joined/LCA moves above, so `isAncestor(home, host)`
  // sees where the creator finally sits (a creator moved above `H` keeps the
  // leftover-7 rule's placement for its children).
  for (const [f, sites] of envGraph.closureCreationSites) {
    if (f === globalIndex || envGraph.closureCopies.has(f)) continue;
    const home = parentOf.get(f) ?? null;
    if (home === null || sites.size === 0) continue;
    if (new Set(sites.values()).size > 1) continue;
    const creators = new Set([...sites.keys()].map((k) => Number(k.slice(0, k.indexOf(":")))));
    if (creators.size !== 1) continue;
    const host = [...creators][0]!;
    if (host === home || host === f || isAncestor(f, host) || !isAncestor(home, host)) continue;
    parentOf.set(f, host);
  }

  // Fixture 1804. The same non-capturing function created at sites in SEVERAL
  // functions -- hermesc inlines a class constructor into its single `new C()`
  // caller, so every field-initialiser closure is created both in `C` and in
  // the caller -- used to stay a module-level orphan: ONE `function _fn2(){}`
  // shared by every site, so `.name` was `_fn2` instead of the field key and
  // `new C().f === new C().f`. It captures nothing, so any host every site can
  // see is valid: host it at the lowest common ancestor of its creators, and
  // `perCreatorInline` below then makes it a function expression at each site
  // (a fresh object per execution, named as the single-site form is). This
  // runs AFTER every pass above that moves a function (the joined/LCA moves,
  // the leftover-7 travel, section 11): the LCA is a separate function, not a
  // creator, so it would not follow a creator moved later and that creator's
  // site would read an unbound `_fn<n>` (review-fix1804 F1). It runs before
  // `resolveOrphanHosts`, which only ever sees what is still an orphan.
  const noCaptureJoined = joinNoCaptureHosts({
    functionCount: mod.functions.length,
    globalIndex,
    parentOf,
    capturesNothing: (f) => envGraph.closureEnvOf.get(f) === null,
    hasCopies: (f) => envGraph.closureCopies.has(f),
    creationSites: (f) => envGraph.closureCreationSites.get(f)?.keys(),
  });
  noCaptureHosted += noCaptureJoined.size;
  if (noCaptureHosted > 0) {
    diagnostics.push({
      severity: "info",
      code: "W_NO_CAPTURE_HOSTED",
      message: `${noCaptureHosted} function(s) capture no environment and are created at sites in exactly one function (emitted inside it) or in several (emitted at their lowest common ancestor, then inlined at each site), rather than at module level`,
      context: {},
    });
  }

  // §6 "Function nesting" (placement, docs/BUGS.md 2026-09-04): an orphan used
  // to be emitted at MODULE level, outside the global function, where nothing
  // any function body declares is in scope — so every `_e<env>_<slot>` its body
  // reads was unbound (481 of them on react-navigation-example). `resolveOrphanHosts`
  // moves each orphan into the function that leaves the fewest names unbound;
  // module level is always in the running, so this can only ever bind more.
  {
    const envsUsedIn = new Map<number, Set<number>>();
    for (const slot of envGraph.slots) {
      for (const access of slot.accesses) {
        if (access.env === null) continue;
        const set = envsUsedIn.get(access.functionIndex);
        if (set === undefined) envsUsedIn.set(access.functionIndex, new Set([access.env]));
        else set.add(access.env);
      }
    }
    let anyOrphanUsesEnv = false;
    for (const [child, parent] of parentOf) {
      if (parent !== null || child === globalIndex) continue;
      if ((envsUsedIn.get(child)?.size ?? 0) > 0) anyOrphanUsesEnv = true;
    }
    if (anyOrphanUsesEnv) {
      // The `_fn<n>` half of the cost needs the creation sites the env graph
      // could not resolve, which only the instruction stream has.
      const creationSitesOf = new Map<number, Set<number>>();
      for (let i = 0; i < mod.functions.length; i++) {
        if (scope !== undefined && !scope.has(i)) continue;
        let cfg;
        try {
          cfg = analysis.cfg(i);
        } catch {
          continue;
        }
        for (const b of cfg.blocks) {
          for (const insn of b.instructions) {
            const child = closureFunctionId(insn);
            if (child === undefined) continue;
            const set = creationSitesOf.get(child);
            if (set === undefined) creationSitesOf.set(child, new Set([i]));
            else set.add(i);
          }
        }
      }
      const placements = resolveOrphanHosts({
        functionCount: mod.functions.length,
        globalIndex,
        parentOf,
        envsUsedIn,
        declaringFunction: envDeclaringFunction(envGraph, isAncestor),
        creationSitesOf,
      });
      for (const pl of placements) {
        parentOf.set(pl.orphan, pl.host);
        diagnostics.push({
          severity: "info",
          code: "W_ORPHAN_HOSTED",
          message: `function ${pl.orphan} has no resolved closure creation environment; emitting it inside fn#${pl.host}, which declares the environment slots it reads (${pl.unboundAtModule} name(s) would be unbound at module level, ${pl.unboundAtHost} here)`,
          context: { functionIndex: pl.orphan },
        });
      }
    }
  }

  /** siteKey(creator, offset) -> the `_fn…` name that site must emit. */
  const closureNameAt = new Map<string, string>();
  /** siteKey -> the copy that site creates, for both the name and the remap. */
  const copyAt = new Map<string, ClosureCopy>();
  /** host function -> the extra copies (i>0) emitted inside it. */
  const extraCopies = new Map<number, { fn: number; copy: ClosureCopy }[]>();
  for (const [fn, copies] of envGraph.closureCopies) {
    for (const copy of copies) {
      for (const site of copy.sites) {
        closureNameAt.set(site, copyNameOf(fn, copy.index));
        copyAt.set(site, copy);
      }
      if (copy.index === 0) continue;
      const host = envGraph.nodes[copy.env]!.ownerFunction;
      const list = extraCopies.get(host);
      if (list === undefined) extraCopies.set(host, [{ fn, copy }]);
      else list.push({ fn, copy });
    }
  }
  for (const list of extraCopies.values()) list.sort((a, b) => a.fn - b.fn || a.copy.index - b.copy.index);

  // Report §5 item 1 — the creation-site-only children. `closureCreationSites`
  // is keyed by the function *created*; inverting it gives, per creating
  // function, every closure its body makes and the `siteKey` that makes it.
  // A child whose `closureEnvOf` environment is owned by an ANCESTOR (it was
  // created inside `f` over an environment `f` itself captured) is placed by
  // `parentOf` beside copy 0, where no other copy of `f` can see it; the loop
  // in `emitBody` gives it one instance per copy instead.
  const createdIn = new Map<number, { readonly fn: number; readonly key: string }[]>();
  for (const [fn, sites] of envGraph.closureCreationSites) {
    for (const key of sites.keys()) {
      const creator = Number(key.slice(0, key.indexOf(":")));
      if (!Number.isInteger(creator)) continue;
      const list = createdIn.get(creator);
      if (list === undefined) createdIn.set(creator, [{ fn, key }]);
      else list.push({ fn, key });
    }
  }
  for (const l of createdIn.values()) l.sort((a, b) => a.fn - b.fn || (a.key < b.key ? -1 : 1));

  // Report §5 "Landing item 2" — recursion GROUPS. Two duplicated functions are
  // in the same group when each reaches the other through creation sites
  // (Tarjan's SCCs over the "creates" relation restricted to duplicated
  // functions; a function that creates itself is a group of one). react-navigation's
  // `_fn12406`/`_fn12407` create each other AND themselves over an environment
  // one of them owns, so the copy captured there is hosted *inside the group*:
  // hosting it once, beside copy 0, leaves it invisible to every other instance
  // of the group. `emitBody` hosts such a copy inside every instance instead.
  const recursionGroupOf = new Map<number, number>();
  {
    const members = [...envGraph.closureCopies.keys()].sort((a, b) => a - b);
    const duplicated = new Set(members);
    const edgesOf = new Map<number, number[]>();
    for (const f of members) {
      const out = new Set<number>();
      for (const site of createdIn.get(f) ?? []) if (duplicated.has(site.fn)) out.add(site.fn);
      edgesOf.set(f, [...out].sort((a, b) => a - b));
    }
    const idx = new Map<number, number>();
    const low = new Map<number, number>();
    const onStack = new Set<number>();
    const stack: number[] = [];
    let counter = 0;
    let nextGroup = 0;
    // Iterative Tarjan: the recursion depth of the recursive form is the
    // creation-site chain, which on a large bundle is thousands deep.
    const run = (root: number): void => {
      const work: { v: number; i: number }[] = [{ v: root, i: 0 }];
      idx.set(root, counter), low.set(root, counter), counter++, stack.push(root), onStack.add(root);
      while (work.length > 0) {
        const frame = work[work.length - 1]!;
        const succs = edgesOf.get(frame.v) ?? [];
        if (frame.i < succs.length) {
          const w = succs[frame.i++]!;
          if (!idx.has(w)) {
            idx.set(w, counter), low.set(w, counter), counter++, stack.push(w), onStack.add(w);
            work.push({ v: w, i: 0 });
          } else if (onStack.has(w)) low.set(frame.v, Math.min(low.get(frame.v)!, idx.get(w)!));
          continue;
        }
        work.pop();
        if (work.length > 0) {
          const parent = work[work.length - 1]!.v;
          low.set(parent, Math.min(low.get(parent)!, low.get(frame.v)!));
        }
        if (low.get(frame.v) === idx.get(frame.v)) {
          const scc: number[] = [];
          for (;;) {
            const w = stack.pop()!;
            onStack.delete(w);
            scc.push(w);
            if (w === frame.v) break;
          }
          // A one-member SCC is a group only when the member creates itself.
          if (scc.length > 1 || (edgesOf.get(frame.v) ?? []).includes(frame.v)) {
            const g = nextGroup++;
            for (const m of scc) recursionGroupOf.set(m, g);
          }
        }
      }
    };
    for (const f of members) if (!idx.has(f)) run(f);
  }


  // Break any cycle (never observed, but a cycle would be an infinite emission).
  for (const [child] of parentOf) {
    const seen = new Set<number>([child]);
    let cur = parentOf.get(child) ?? null;
    while (cur !== null) {
      if (seen.has(cur)) {
        diagnostics.push({ severity: "warn", code: "W_CLOSURE_CYCLE", message: `function ${child}'s lexical parent chain is cyclic; emitting it at top level`, context: { functionIndex: child } });
        parentOf.set(child, null);
        break;
      }
      seen.add(cur);
      cur = parentOf.get(cur) ?? null;
    }
  }

  const childrenOf = new Map<number, number[]>();
  for (const [child, parent] of parentOf) {
    if (parent === null || child === globalIndex) continue;
    const list = childrenOf.get(parent);
    if (list === undefined) childrenOf.set(parent, [child]);
    else list.push(child);
  }
  for (const l of childrenOf.values()) l.sort((a, b) => a - b);

  const declaringFunction = envDeclaringFunction(envGraph, isAncestor);

  // §6 note: an environment created *inside a loop* is a fresh record per
  // iteration, so its slots cannot be one function-top `let`. Such an env gets
  // its declaration at the `Create*Environment` instruction (a `let` in the loop
  // body's own block scope), and every closure created with it is emitted as a
  // function *expression* at its `CreateClosure` site so it captures that
  // iteration's bindings. The fallback stays available: if any access to the
  // slot happens in a different block, the ordinary hoisted form is used, since
  // the inline declaration would not be in scope there.
  const loopLocal = new Map<number, Map<number, string[]>>(); // fn -> createOffset -> slot names
  const inlineFunctions = new Set<number>();
  for (const node of envGraph.nodes) {
    const owner = node.ownerFunction;
    if (scope !== undefined && !scope.has(owner)) continue; // a scoped analysis's inert placeholder node
    if ((declaringFunction.get(node.id) ?? owner) !== owner) continue;
    let cfg;
    try {
      cfg = analysis.cfg(owner);
    } catch {
      continue;
    }
    const createBlock = cfg.blocks.find((b) => b.start >= 0 && node.createOffset >= b.start && node.createOffset < b.end);
    if (createBlock === undefined) continue;
    if (!inCycle(cfg, createBlock.id)) continue;
    const inCreateBlock = (offset: number): boolean => offset >= createBlock.start && offset < createBlock.end;
    const accesses = envGraph.slots.filter((s) => s.env === node.id).flatMap((s) => s.accesses);
    // A closure that captures a loop-local env is emitted *inline at its
    // CreateClosure site* (lower.ts), and its body reads the `_e<env>_<slot>`
    // names — so that site is an access to this declaration exactly as a
    // Load/StoreToEnvironment is, even though the env graph books it under the
    // child function. The structurer routinely puts the create block and the
    // CreateClosure block in sibling labelled blocks of one loop body
    // (`L3: { let _e2326_0; … } … L7: { r32 = function _fn13735 () { … _e2326_0 … }; }`),
    // where a `let` emitted in the first is not in scope in the second:
    // E_UNBOUND_IDENT on react-navigation-example `_e2326_0` (BUGS 2026-09-04).
    // A closure whose creation site is not found at all is treated the same
    // way — the inline form would be unreachable — so the hoisted fallback,
    // which is always in scope, is used instead.
    const closureSites = new Map<number, number[]>();
    for (const b of cfg.blocks) {
      for (const insn of b.instructions) {
        const child = closureFunctionId(insn);
        if (child === undefined || !node.closures.includes(child)) continue;
        const list = closureSites.get(child);
        if (list === undefined) closureSites.set(child, [insn.offset]);
        else list.push(insn.offset);
      }
    }
    // An access outside the create block is still this iteration's binding
    // when the create block DOMINATES it (every path from the entry passes the
    // Create*Environment first). The declaration is emitted at the create
    // site and then settled (`settleLoopLocalDecls`) up to the innermost
    // statement list that encloses every reference without leaving the loop
    // body, so a later block of the same iteration still sees it. Requiring
    // the create block itself kept the slot function-wide whenever the body
    // wrote it after a branch -- `for (let c ...) { fs.push(() => c); if (c
    // === 3) c++; }` lowered by Babel to `_loop(c)` and inlined by hermesc
    // v98/v99: every closure shared one `c` (torture hbc99 "per-iteration let
    // closure capture, loop var mutated in body").
    const avoiding = new Set<number>();
    {
      const stack = createBlock.id === cfg.entry ? [] : [cfg.entry];
      while (stack.length > 0) {
        const b = stack.pop()!;
        if (b === createBlock.id || avoiding.has(b)) continue;
        avoiding.add(b);
        stack.push(...succsWithExceptional(cfg, b));
      }
    }
    const dominated = (offset: number): boolean => {
      if (inCreateBlock(offset)) return true;
      const b = cfg.blocks.find((x) => x.start >= 0 && offset >= x.start && offset < x.end);
      return b !== undefined && !avoiding.has(b.id);
    };
    // A child with no CreateClosure in the owner can still be a GRANDCHILD:
    // created inside another closure of this same environment, over that
    // closure's own closure environment (`function () { return function ()
    // { ... }; }` with nothing captured at the middle level). It is emitted
    // nested in that creator, which is itself inline at a dominated site, so
    // it sees the per-iteration binding exactly as its creator does. Before
    // this every such environment was kept function-wide and all iterations
    // shared the last one's slots (fixture 1220). Accepted only when every
    // creator is another closure of this node that is itself accepted.
    const direct = new Set(node.closures.filter((child) => {
      const sites = closureSites.get(child);
      return sites !== undefined && sites.length > 0 && sites.every((o) => dominated(o));
    }));
    const accepted = new Set(direct);
    for (let grew = true; grew; ) {
      grew = false;
      for (const child of node.closures) {
        if (accepted.has(child) || (closureSites.get(child)?.length ?? 0) > 0) continue;
        const creators = [...(envGraph.closureCreationSites.get(child)?.keys() ?? [])].map((k) => Number(k.slice(0, k.indexOf(":"))));
        if (creators.length > 0 && creators.every((c) => c !== child && c !== owner && accepted.has(c))) {
          accepted.add(child);
          grew = true;
        }
      }
    }
    const closuresOutside = node.closures.some((child) => !accepted.has(child));
    const outside = closuresOutside || accesses.some((a) => a.functionIndex === owner && !dominated(a.offset));
    if (outside) {
      diagnostics.push({
        severity: "warn",
        code: "W_LOOP_LOCAL_ENV",
        message: `environment ${node.id} is created inside a loop but accessed outside its creating block; it keeps one binding per activation`,
        context: { functionIndex: owner, offset: node.createOffset },
      });
      continue;
    }
    let maxSlot = node.size - 1;
    for (const s of envGraph.slots) if (s.env === node.id && s.slot > maxSlot) maxSlot = s.slot;
    const names: string[] = [];
    for (let i = 0; i <= maxSlot; i++) names.push(`_e${node.id}_${i}`);
    const perFn = loopLocal.get(owner) ?? new Map<number, string[]>();
    perFn.set(node.createOffset, names);
    loopLocal.set(owner, perFn);
    for (const child of node.closures) inlineFunctions.add(child);
  }

  // Spec 27 §12 (review-1109-1): a `CreateClosure` that can execute more than
  // once per activation of its host makes a fresh function object every time,
  // but a hoisted declaration is ONE object per activation, so every
  // iteration of `for (...) fs.push(function () {...})` got the same function
  // (VM `fs[0] !== fs[1]` is true; ours was false). Such a closure is emitted
  // as a function expression at its creation site instead — the same
  // `inlineFunctions` route the loop-local environments above use. The
  // hoisted declaration stays only when every site is in the host, none lies
  // on a cycle, and no site reaches another (at most one execution per
  // activation); creating it earlier (at entry) is unobservable because
  // closure creation runs no user code and the synthetic `_fn<n>` name is
  // read only at the creation sites themselves.
  for (const [host, kids] of childrenOf) {
    let cfg: FunctionCfg;
    try {
      cfg = analysis.cfg(host);
    } catch {
      continue;
    }
    const localSites = new Map<number, { block: number; offset: number; plain: boolean }[]>();
    for (const b of cfg.blocks) {
      for (const insn of b.instructions) {
        const child = closureFunctionId(insn);
        if (child === undefined) continue;
        const entry = { block: b.id, offset: insn.offset, plain: CREATE_CLOSURE_OPS.has(insn.name) || CREATE_CLASS_OPS.has(insn.name) };
        const list = localSites.get(child);
        if (list === undefined) localSites.set(child, [entry]);
        else list.push(entry);
      }
    }
    for (const child of kids) {
      if (inlineFunctions.has(child) || envGraph.closureCopies.has(child)) continue;
      const here = localSites.get(child);
      if (here === undefined || here.length === 0 || !here.every((s) => s.plain)) continue;
      const all = envGraph.closureCreationSites.get(child);
      if (all !== undefined && [...all.keys()].some((k) => Number(k.slice(0, k.indexOf(":"))) !== host)) continue;
      // review-1110 iife: a lowered generator body (pre-v97) is emitted as a
      // step function the factory calls once per `next()`, so a site reachable
      // from a resume point runs once per resumption, not once per activation
      // (`while (true) yield function () {}` yields distinct objects).
      const resumes = cfg.generator.suspendPoints.map((p) => p.resumeBlock);
      const repeats =
        here.some((s) => resumes.some((r) => r === s.block || reaches(cfg, r, s.block))) ||
        here.some((s) => inCycle(cfg, s.block)) ||
        here.some((a, i) => here.some((b, j) => i !== j && (a.block === b.block ? a.offset < b.offset : reaches(cfg, a.block, b.block))));
      if (!repeats) continue;
      inlineFunctions.add(child);
    }
  }

  // Spec 27 §12, fix-closure-identity-2: a closure whose creation sites lie in
  // TWO OR MORE functions (hermesc inlined its creator `wrap` into both `a`
  // and `b`) has no single creator, so section 11 leaves it one declaration
  // at its home `h` -- one object per activation of `h`, while every
  // execution of every site makes a new one in the VM (`a() !== a()`). Such a
  // function is emitted as a function expression at every site instead: one
  // instance per creator, inlined there. The copies are the SAME function
  // index under the same remap, so they read the very environment bindings
  // the declaration did (declared at `h` or above, all ancestors of every
  // creator; the functions in between declare only their own `_e<id>_<slot>`
  // names -- section 11's argument), and share every captured variable.
  // Refused (the declaration stays) unless every site is a plain
  // `Create*Closure` in a function at or below `h`, outside the closure's own
  // subtree, and neither the closure nor any creator has creation-context
  // copies (the "closure copies" machinery owns those).
  const perCreatorInline = new Map<number, number[]>();
  const perCreatorFns = new Set<number>();
  const demoted: [number, number][] = [];
  for (const [host, kids] of childrenOf) {
    for (const child of kids) {
      if (inlineFunctions.has(child) || envGraph.closureCopies.has(child)) continue;
      const all = envGraph.closureCreationSites.get(child);
      if (all === undefined) continue;
      const creators = new Set([...all.keys()].map((k) => Number(k.slice(0, k.indexOf(":")))));
      if (creators.size < 2) continue;
      const ok = [...creators].every((c) => {
        if (!Number.isInteger(c) || c === child || !isAncestor(host, c) || isAncestor(child, c) || envGraph.closureCopies.has(c)) return false;
        let ccfg: FunctionCfg;
        try {
          ccfg = analysis.cfg(c);
        } catch {
          return false;
        }
        // A joined non-capturing class constructor (fixture 1804's `h =
        // class {}`) is inlined too: `classCtorExpr` takes the inline form.
        return ccfg.blocks.every((b) => b.instructions.every((insn) => closureFunctionId(insn) !== child || CREATE_CLOSURE_OPS.has(insn.name) || (noCaptureJoined.has(child) && CREATE_CLASS_OPS.has(insn.name))));
      });
      if (!ok) {
        // review-fix1804 F1, belt and braces: a joined non-capturing function
        // the per-creator rule refuses would stay ONE declaration at the LCA,
        // and any creator outside that subtree would read it unbound. Send it
        // back to the orphan rule (module scope: in scope everywhere, and the
        // body names no environment).
        if (noCaptureJoined.has(child)) demoted.push([host, child]);
        continue;
      }
      perCreatorFns.add(child);
      for (const c of creators) {
        const list = perCreatorInline.get(c);
        if (list === undefined) perCreatorInline.set(c, [child]);
        else list.push(child);
      }
    }
  }

  for (const [host, child] of demoted) {
    parentOf.set(child, null);
    const kids = childrenOf.get(host);
    if (kids !== undefined) kids.splice(kids.indexOf(child), 1);
  }
  const ownedSlotsByFn = new Map<number, string[]>();
  {
    // `ownedEnvSlots(envGraph, f, declaringFunction)` for every f at once (same
    // node order, same names), instead of an O(nodes x slots) scan per function.
    const maxSlotOf = new Map<number, number>();
    for (const s of envGraph.slots) if (s.slot > (maxSlotOf.get(s.env) ?? -Infinity)) maxSlotOf.set(s.env, s.slot);
    for (const node of envGraph.nodes) {
      const f = declaringFunction.get(node.id) ?? node.ownerFunction;
      const maxSlot = Math.max(node.size - 1, maxSlotOf.get(node.id) ?? -Infinity);
      let list = ownedSlotsByFn.get(f);
      if (list === undefined) ownedSlotsByFn.set(f, (list = []));
      for (let i = 0; i <= maxSlot; i++) list.push(envSlot(node.id, i));
      if (envGraph.envViewHandles.has(node.id)) list.push(envViewHandle(node.id));
    }
  }
  return { parentOf, isAncestor, chainUp, copyNameOf, closureNameAt, copyAt, extraCopies, createdIn, recursionGroupOf, composeRemap, childrenOf, declaringFunction, loopLocal, inlineFunctions, perCreatorInline, perCreatorFns, ownedSlotsByFn, diagnostics: diagnostics as readonly Diagnostic[] };
}

type EmitLayout = ReturnType<typeof buildEmitLayout>;
const EMIT_LAYOUT = new WeakMap<ModuleAnalysis, EmitLayout>();
/** The plain-data part of an analysis's emit layout (no functions), for
 *  `v8.serialize` -- serialize it TOGETHER with the env graph so the
 *  `ClosureCopy` objects it shares with `envGraph.closureCopies` stay shared. */
export type EmitLayoutTransfer = Omit<EmitLayout, "isAncestor" | "chainUp" | "copyNameOf" | "composeRemap">;

export function emitLayoutTransfer(analysis: ModuleAnalysis): EmitLayoutTransfer {
  const { isAncestor: _a, chainUp: _c, copyNameOf: _n, composeRemap: _r, ...data } = emitLayoutFor(analysis);
  return data;
}

/** Installs a transferred layout (computed by another thread for the same
 *  module) as `analysis`'s layout, so `emitModule` never builds it -- building
 *  it reads the CFG of every environment-owning function, which a render
 *  worker would otherwise pay for (time and memory) on top of its own share. */
export function presetEmitLayout(analysis: ModuleAnalysis, data: EmitLayoutTransfer): void {
  EMIT_LAYOUT.set(analysis, { ...data, ...layoutFunctions(data.parentOf) });
}

function emitLayoutFor(analysis: ModuleAnalysis): EmitLayout {
  let layout = EMIT_LAYOUT.get(analysis);
  if (layout === undefined) EMIT_LAYOUT.set(analysis, (layout = buildEmitLayout(analysis)));
  return layout;
}

/** Each function's bytecode size plus that of every function the emit
 *  layout nests inside it: a cost estimate for `subtrees` splitting. */
export function nestedBytecodeSizes(analysis: ModuleAnalysis): Map<number, number> {
  const { childrenOf } = emitLayoutFor(analysis);
  const fns = analysis.module.functions;
  const out = new Map<number, number>();
  const sizeOf = (root: number): number => {
    const known = out.get(root);
    if (known !== undefined) return known;
    // Iterative post-order: nesting can be deeper than the JS stack.
    const stack: [number, boolean][] = [[root, false]];
    while (stack.length > 0) {
      const [f, done] = stack.pop()!;
      if (out.has(f)) continue;
      const kids = childrenOf.get(f) ?? [];
      if (done) {
        let n = fns[f]?.header.bytecodeSizeInBytes ?? 0;
        for (const k of kids) n += out.get(k) ?? 0;
        out.set(f, n);
        continue;
      }
      stack.push([f, true]);
      for (const k of kids) if (!out.has(k)) stack.push([k, false]);
    }
    return out.get(root)!;
  };
  for (let i = 0; i < fns.length; i++) sizeOf(i);
  return out;
}

export function emitModule(analysis: ModuleAnalysis, opts: EmitOptions = {}): EmitResult {
  const mod = analysis.module;
  const provenanceComments = opts.provenanceComments ?? true;
  // Spec 03 §6.4's R3 rule, restated at emit time. Default strict; the CLI's
  // `--lenient-env` turns each unresolvable access into a loud marker instead
  // of refusing the module (review M4-H2).
  const strictEnv = opts.strictEnv ?? true;
  const indent = opts.indent ?? "  ";
  const diagnostics: Diagnostic[] = [];
  const envGraph = analysis.envGraph;
  const globalIndex = mod.header.globalCodeIndex;

  const builtinId = mod.layout.builtinTable;
  if (builtinId === undefined) {
    throw new Hbc2jsError(ErrorCode.E_UNSUPPORTED_VERSION, `no builtin table for bytecode version ${mod.header.version}`, { section: "emit" });
  }
  const builtins = getBuiltinTable(builtinId);

  const layout = emitLayoutFor(analysis);
  const { parentOf, isAncestor, chainUp, copyNameOf, closureNameAt, copyAt, extraCopies, createdIn, recursionGroupOf, composeRemap, childrenOf, loopLocal, inlineFunctions, perCreatorInline, perCreatorFns, ownedSlotsByFn } = layout;
  for (const d of layout.diagnostics) diagnostics.push(d);

  const usedHelpers = new Set<string>();
  /** Function nodes `emitOne` already searched for a surviving own define. */
  const ownDefineScanned = new WeakSet<object>();
  const useHelper = (name: string): void => {
    usedHelpers.add(name);
  };


  /** True when a copy hosted in `host` must be emitted INLINE at its creation
   *  site rather than hoisted: it captured an environment `host` declares
   *  inside a loop body's block (report §5 "Landing item 3"). */
  const inlinableCopy = (host: number, fn: number, copy: ClosureCopy): boolean => {
    const node = envGraph.nodes[copy.env];
    if (node === undefined || node.ownerFunction !== host) return false;
    if (!(loopLocal.get(host)?.has(node.createOffset) ?? false)) return false;
    const creatorOf = (key: string): number => Number(key.slice(0, key.indexOf(":")));
    if (copy.sites.length === 0 || !copy.sites.every((k) => creatorOf(k) === host)) return false;
    const mine = new Set(copy.sites);
    return (createdIn.get(host) ?? []).every((s) => s.fn !== fn || mine.has(s.key));
  };

  const emitted = new Set<number>();
  /** One key per *instance*: a copy's subtree is emitted once per copy. */
  const emittedInstances = new Set<string>();
  const pendingCopies = new Set<string>();
  for (const [fn, copies] of envGraph.closureCopies) for (const c of copies) if (c.index > 0) pendingCopies.add(`${fn}#${c.index}`);
  let stubbedFunctions = 0;
  interface CopyCtx {
    /** Distinguishes the instances of one function index; "" is the original. */
    readonly path: string;
    readonly remap: ReadonlyMap<number, number> | undefined;
    /** The name of THIS instance only. It must never reach a child: a copy's
     *  children keep their own `_fn<n>` names (see `childCtx`). */
    readonly name?: string;
    /** The `_fn<n>__c<i>` names an ENCLOSING instance already hoisted for this
     *  instance's recursion group (report §5 "Landing item 2"). A group copy in
     *  here is in scope already and is not emitted again; for the copy that
     *  hosts itself the set contains its own name, which is what terminates
     *  the recursion — that self-reference is bound by its own declaration. */
    readonly hosted?: ReadonlySet<string>;
  }
  const ROOT_CTX: CopyCtx = { path: "", remap: undefined };
  const active = new Set<number>();
  const emitOne = (index: number, ctx: CopyCtx = ROOT_CTX): Stmt => {
    const instance = `${ctx.path}/${index}`;
    if (emittedInstances.has(instance)) {
      throw new Hbc2jsError(ErrorCode.E_INTERNAL, `function ${index} emitted twice`, { functionIndex: index, section: "emit" });
    }
    emittedInstances.add(instance);
    emitted.add(index);
    progressTick("emitting", emitted.size, mod.functions.length);
    active.add(index);
    try {
      return emitBody(index, ctx);
    } finally {
      active.delete(index);
    }
  };
  const sub = opts.subtrees;
  const probeJobs: SubtreeJob[] = [];
  const jobOf = (index: number, ctx: CopyCtx): SubtreeJob => ({
    index,
    path: ctx.path,
    remap: ctx.remap === undefined ? null : [...ctx.remap],
    name: ctx.name ?? null,
    hosted: ctx.hosted === undefined ? null : [...ctx.hosted],
    active: [...active],
  });
  /** Every nested emission (never the render's own target) goes through
   *  here: the probe records or descends, the assembly splices results. */
  const emitChild = (index: number, ctx: CopyCtx): Stmt => {
    if (sub === undefined) return emitOne(index, ctx);
    if (sub.descend !== undefined) {
      if (!sub.descend(index)) {
        probeJobs.push(jobOf(index, ctx));
        return { k: "comment", text: "probe" };
      }
      try {
        return emitOne(index, ctx);
      } catch (e) {
        if (e instanceof ProbeStop) return { k: "comment", text: "probe" };
        throw e;
      }
    }
    if (sub.results !== undefined) {
      const r = sub.results.get(subtreeKey(jobOf(index, ctx)));
      if (r !== undefined && !r.instances.some((i) => emittedInstances.has(i))) {
        for (const i of r.instances) emittedInstances.add(i);
        for (const f of r.emitted) emitted.add(f);
        for (const k of r.pendingDeleted) pendingCopies.delete(k);
        for (const h of r.helpers) usedHelpers.add(h);
        for (const d of r.diagnostics) diagnostics.push(d);
        stubbedFunctions += r.stubbed;
        active.clear();
        for (const a of r.activeAfter) active.add(a);
        if (sub.stats !== undefined) sub.stats.hits++;
        return r.stmt;
      }
      if (sub.stats !== undefined) sub.stats.misses++;
    }
    return emitOne(index, ctx);
  };
  const emitBody = (index: number, ctx: CopyCtx): Stmt => {
    let cfg: FunctionCfg | undefined;
    // Per-function isolation (docs/BUGS.md integration/E_EMIT_UNSUPPORTED):
    // any `Hbc2jsError` here — cfg build, structure, a pass, `emitFunction`,
    // an AST pass — is this ONE function's problem. Catching it here, at the
    // single point every function's decompile/emit funnels through (shared by
    // `decompile()` and `--split`'s `emitModule` call alike), means it cannot
    // abort the rest of the module: substitute a throwing stub and continue.
    try {
      cfg = analysis.cfg(index);
      let structured = structure(cfg, opts.structure);
      for (const d of structured.diagnostics) diagnostics.push(d);
      if (opts.passes !== undefined) {
        const passed = opts.passes(structured, cfg);
        structured = passed.fn;
        for (const d of passed.diagnostics) diagnostics.push(d);
      }
      // `name` renames the *instance*, not its subtree: passing `ctx` itself to
      // a child emitted `function _fn<f>__c<i>()` for the child too, so every
      // reference to the child inside the copy stayed `_fn<child>` and was
      // unbound (and, worse, shadowed the copy's own name inside its body).
      // The extra creation-context copies whose captured environment this
      // function owns, chosen BEFORE anything is emitted because the children
      // below are hoisted into the same body and must see them.
      const inherited = new Set<string>(ctx.hosted ?? []);
      if (ctx.name !== undefined) inherited.add(ctx.name);
      const extrasHere: { readonly fn: number; readonly copy: ClosureCopy; readonly name: string }[] = [];
      for (const extra of extraCopies.get(index) ?? []) {
        const name = copyNameOf(extra.fn, extra.copy.index);
        const group = recursionGroupOf.get(index);
        const sameGroup = extra.fn === index || (group !== undefined && group === recursionGroupOf.get(extra.fn));
        if (sameGroup) {
          // Report §5 "Landing item 2": a copy whose host is a member of its
          // own recursion group is hosted inside EVERY instance of that host,
          // not once beside copy 0 — the other instances (and the group's other
          // members' instances) reference it too and copy 0's body is not in
          // their scope. `inherited` stops it: once the name is in scope the
          // reference resolves, and the copy that would nest inside itself
          // finds its own declaration.
          if (inherited.has(name)) continue;
        } else if (active.has(extra.fn)) continue;
        extrasHere.push({ fn: extra.fn, copy: extra.copy, name });
      }
      const hosted: ReadonlySet<string> = new Set([...inherited, ...extrasHere.map((e) => e.name)]);
      // `name` renames the *instance*, not its subtree: passing `ctx` itself to
      // a child emitted `function _fn<f>__c<i>()` for the child too (below).
      const childCtx: CopyCtx = { path: ctx.path, remap: ctx.remap, hosted };
      const kids = childrenOf.get(index) ?? [];
      const hoisted: Stmt[] = [];
      const inlined = new Map<number, Stmt>();
      for (const child of kids) {
        if (perCreatorFns.has(child)) continue; // emitted in each creator, below
        const body = emitChild(child, childCtx);
        if (inlineFunctions.has(child) && body.k === "func") inlined.set(child, body);
        else hoisted.push(body);
      }
      // fix-closure-identity-2: this function's own instance of a closure
      // several functions create (see `perCreatorInline`).
      for (const g of perCreatorInline.get(index) ?? []) {
        const body = emitChild(g, { ...childCtx, path: `${ctx.path}/${index}m` });
        if (body.k === "func") inlined.set(g, body);
        else hoisted.push(body);
      }
      // They travel with their whole lexical subtree, under the composed
      // remap, and are hoisted like any other child.
      for (const extra of extrasHere) {
        pendingCopies.delete(`${extra.fn}#${extra.copy.index}`);
        const body = emitChild(extra.fn, {
          path: `${ctx.path}/${index}c${extra.fn}_${extra.copy.index}`,
          remap: composeRemap(ctx.remap, extra.copy.envRemap),
          name: extra.name,
          hosted,
        });
        // Report §5 "Landing item 3". A copy is hoisted to the top of its host
        // — but when the environment it captured is LOOP-LOCAL, that
        // environment's `let` lives in the loop body's own block (see
        // `loopLocal` above), where a hoisted declaration cannot see it:
        // react-navigation's `_fn10396__c1` / `_fn10397__c1` read `_e2192_0`
        // and were isolated for E_UNBOUND_IDENT. Copy 0's closures already take
        // the inline form at their `Create*Closure` site for exactly this
        // reason (`inlineFunctions`); a copy has to as well. Only when every
        // recorded site of this function index inside this body is a site of
        // THIS copy, since `inlineClosure` is keyed by function index — if some
        // other site here made a different copy, inlining would bind it to the
        // wrong body, and the hoisted form (wrong scope, isolated, visible) is
        // the safer failure.
        if (inlinableCopy(index, extra.fn, extra.copy) && !inlined.has(extra.fn)) inlined.set(extra.fn, body);
        else hoisted.push(body);
      }
      // Report §5 item 1: per-copy travel. Placement is a property of the
      // INSTANCE being emitted, not of the function index. A closure `g`
      // created inside this body over an environment this function *captured*
      // has `closureEnvOf(g)` pointing at an ancestor's environment, so
      // `parentOf` hosts it beside copy 0 and every other copy references a
      // `_fn<g>` it cannot see. Inside a copy (`ctx.path !== ""`) `g` therefore
      // gets its own instance here, under the name its creation site emits and
      // under this instance's remap, shadowing the copy-0 one. Copy 0 itself is
      // untouched, so every non-duplicated site keeps the binding it has today
      // — that is exactly what the reverted "reparent the function index
      // inward" attempt (report §5) got wrong.
      if (ctx.path !== "") {
        // Seeded with the copies hoisted just above: travelling one again at
        // the same level is a pure duplicate declaration, not a shadow.
        const travelled = new Set<string>(extrasHere.map((e) => e.name));
        for (const site of createdIn.get(index) ?? []) {
          const g = site.fn;
          if (g === index || active.has(g)) continue;
          if (perCreatorFns.has(g)) continue; // inlined at this site already
          const home = parentOf.get(g) ?? null;
          if (home === null) continue; // module level: in scope from everywhere
          if (isAncestor(index, home)) continue; // already emitted in this subtree
          if (isAncestor(g, index)) continue; // travelling it would re-emit this body
          const name = closureNameAt.get(site.key) ?? fnName(g);
          if (travelled.has(name)) continue;
          travelled.add(name);
          const copy = copyAt.get(site.key);
          const isExtra = copy !== undefined && copy.index > 0;
          if (isExtra) pendingCopies.delete(`${g}#${copy.index}`);
          hoisted.push(
            emitChild(g, {
              path: `${ctx.path}/${index}t${g}_${copy?.index ?? 0}`,
              remap: isExtra ? composeRemap(ctx.remap, copy.envRemap) : ctx.remap,
              hosted,
              ...(name !== fnName(g) ? { name } : {}),
            }),
          );
        }
      }
      // Probe: this function's nested emissions are all visited; its own
      // emission is not wanted.
      if (sub?.descend !== undefined) throw new ProbeStop();
      let returnAnnotation: string | undefined;
      if (opts.returnAnnotations !== false) {
        const isAsync = isAsyncFunction(analysis, index);
        const callSites = isAsync ? findGlobalCallSites(analysis, index) : [];
        returnAnnotation = formatReturnAnnotation(cfg, isAsync, callSites);
      }
      let ownDefines = false;
      let out = emitFunction({
        analysis,
        envGraph,
        structured,
        cfg,
        fn: analysis.decoded(index),
        builtins,
        children: hoisted,
        inlineChildren: inlined,
        loopLocalEnvSlots: loopLocal.get(index) ?? new Map(),
        ownedEnvSlots: (ownedSlotsByFn.get(index) ?? []).filter((name) => ![...(loopLocal.get(index)?.values() ?? [])].some((names) => names.includes(name))),
        useHelper,
        noteOwnDefine: () => {
          ownDefines = true;
        },
        diagnostic: (d) => diagnostics.push(d),
        provenanceComments,
        ...(returnAnnotation !== undefined ? { returnAnnotation } : {}),
        strictEnv,
        ...(ctx.name !== undefined ? { emitName: ctx.name } : {}),
        ...(ctx.remap !== undefined ? { envRemap: ctx.remap } : {}),
        closureNameAt,
        ...(opts.onLoweringContext !== undefined ? { onLoweringContext: (f: LoweringContext) => opts.onLoweringContext!(index, f) } : {}),
      });
      const loopGroups = [...(loopLocal.get(index)?.values() ?? [])];
      if (loopGroups.length > 0 && out.k === "func") {
        const settled = settleLoopLocalDecls(out.body, loopGroups);
        if (settled.body !== out.body) out = { ...out, body: settled.body };
        for (const g of settled.widened) {
          diagnostics.push({ severity: "warn", code: "W_LOOP_LOCAL_ENV", message: `environment slots ${g.join(", ")} are created inside a loop but read where no per-iteration binding reaches; declared function-wide`, context: { functionIndex: index } });
        }
      }
      if (opts.astPasses !== undefined) {
        const passed = opts.astPasses(out, cfg);
        out = passed.fn;
        for (const d of passed.diagnostics) diagnostics.push(d);
      }
      // findings row 18: an own define the literal passes left unfolded
      // prints as `__hbc_defineOwn(...)`; only then is the helper emitted.
      // A define onto a key the fresh literal already owns as a data property
      // is a plain store (own-define-demote.ts): keep the readable `o.k = v`.
      if (ownDefines) out = demoteShadowedDefines(out, ownDefineScanned);
      if (ownDefines && hasOwnDefine(out, ownDefineScanned)) useHelper("__hbc_defineOwn");
      ownDefineScanned.add(out);
      // G2 closure factory (spec 05 §6): one body, a fresh function per
      // creation, its captured environment passed in as a view.
      if (envGraph.closureFactories.has(index)) {
        return { k: "func", name: `_mk${index}`, params: [{ name: `_c${index}` }], body: [{ k: "return", arg: { ...out } as Expr }] } as Stmt;
      }
      return out;
    } catch (e) {
      if (!(e instanceof Hbc2jsError)) throw e;
      if (e.code === ErrorCode.E_ENV_UNRESOLVED) throw e;
      stubbedFunctions++;
      const stub = stubFor(analysis, index, e);
      if (ctx.name !== undefined) (stub as { name: string }).name = ctx.name;
      diagnostics.push({
        severity: "warn",
        code: "W_FUNCTION_STUBBED",
        message: `fn#${index} could not be decompiled (${e.code}); emitted a throwing stub instead of aborting the module`,
        context: { functionIndex: index, section: "emit", ...(e.context.offset !== undefined ? { offset: e.context.offset } : {}) },
      });
      // `cfg` may not have been assigned (the failure could be the cfg build
      // itself). When it was, still run the caller's AST-pass hook on the
      // stub — `--split`'s hook is how a function's body reaches its output
      // file at all (src/split/index.ts's `decompileAllBodies`), so skipping
      // it would silently fall back to that path's own generic "not
      // emitted" placeholder instead of this more informative stub. Never
      // let the hook itself take the whole run down over a stub.
      if (opts.astPasses !== undefined && cfg !== undefined) {
        try {
          const passed = opts.astPasses(stub, cfg);
          for (const d of passed.diagnostics) diagnostics.push(d);
          return passed.fn;
        } catch {
          return stub;
        }
      }
      return stub;
    }
  };

  // Scoped single-function render. Reconstruct the exact `hosted` set the
  // target's PRIMARY (copy-0) emission receives when the whole module is
  // rendered — accumulated down its ancestor chain from the `extraCopies` each
  // ancestor hosts — without emitting any sibling, so this is O(chain depth).
  // With that context, `emitOne(target)` reproduces the target's slice
  // byte-for-byte (its children hoisted/inlined identically); the ancestors
  // stay `active` so an ancestor-hosted copy is not re-emitted inside the
  // subtree, exactly as in the full render.
  if (opts.onlyFunction !== undefined) {
    const target = opts.onlyFunction;
    if (!Number.isInteger(target) || target < 0 || target >= mod.functions.length) {
      throw new Hbc2jsError(ErrorCode.E_USAGE, `scoped render: no such function ${target} (module has ${mod.functions.length} functions)`, { section: "emit" });
    }
    const chain = chainUp(target).reverse(); // outermost … target
    let hosted: ReadonlySet<string> = new Set<string>();
    for (const a of chain) {
      if (a === target) break;
      active.add(a);
      const inherited = new Set<string>(hosted);
      const extras: string[] = [];
      for (const extra of extraCopies.get(a) ?? []) {
        const name = copyNameOf(extra.fn, extra.copy.index);
        const group = recursionGroupOf.get(a);
        const sameGroup = extra.fn === a || (group !== undefined && group === recursionGroupOf.get(extra.fn));
        if (sameGroup) {
          if (inherited.has(name)) continue;
        } else if (active.has(extra.fn)) continue;
        extras.push(name);
      }
      hosted = new Set<string>([...inherited, ...extras]);
    }
    if (sub?.root !== undefined) {
      const root = sub.root;
      active.clear();
      for (const a of root.active) active.add(a);
      const pendingBefore = new Set(pendingCopies);
      const diagnosticsBefore = diagnostics.length;
      const stmt = emitOne(root.index, {
        path: root.path,
        remap: root.remap === null ? undefined : new Map(root.remap),
        ...(root.name !== null ? { name: root.name } : {}),
        ...(root.hosted !== null ? { hosted: new Set(root.hosted) } : {}),
      });
      const subtree: SubtreeResult = {
        key: subtreeKey(root),
        stmt,
        helpers: [...usedHelpers],
        diagnostics: diagnostics.slice(diagnosticsBefore),
        stubbed: stubbedFunctions,
        instances: [...emittedInstances],
        emitted: [...emitted],
        pendingDeleted: [...pendingBefore].filter((k) => !pendingCopies.has(k)),
        activeAfter: [...active],
      };
      return { code: "", helpersUsed: [], lineMap: [], diagnostics, stubbedFunctions, subtree };
    }
    if (sub?.descend !== undefined) {
      try {
        emitOne(target, { path: "", remap: undefined, hosted });
      } catch (e) {
        if (!(e instanceof ProbeStop)) throw e;
      }
      return { code: "", helpersUsed: [], lineMap: [], diagnostics, stubbedFunctions, subtreeJobs: probeJobs };
    }
    let node = emitOne(target, { path: "", remap: undefined, hosted });
    // docs/BUGS.md 2026-11-24 `export:orphan-multisite-closure-not-emitted`.
    // A function with no single creation site (an orphan, or a capture-free
    // function hosted at the lowest common ancestor of its sites) lives
    // OUTSIDE this subtree, yet the subtree may name it. The whole-file render
    // declares it at module level; a scoped render (one export module file)
    // must carry its own declaration or the file throws ReferenceError at
    // eval. Only scope-independent functions qualify -- no environment
    // (`closureEnvOf === null`) or no known creation site at all, which the
    // full render also emits at module level -- so a copy per module is the
    // same program. Placed after the target's declaration prologue
    // (`withExtraDeclarations`: environment slots are numbered in textual
    // order), transitively, in function-index order so the text is stable.
    if (node.k === "func") {
      const pullable = new Map<string, number>();
      for (let f = 0; f < mod.functions.length; f++) {
        if (f === globalIndex || f === target || isAncestor(f, target) || isAncestor(target, f)) continue;
        if (analysis.scope !== undefined && !analysis.scope.has(f)) continue;
        if (envGraph.closureCopies.has(f)) continue;
        const env = envGraph.closureEnvOf.get(f);
        if (env === null || ((env === undefined) && parentOf.get(f) === null)) pullable.set(fnName(f), f);
      }
      const extras: Extract<Stmt, { k: "func" }>[] = [];
      const pulled = new Set<number>();
      for (;;) {
        const probe: Stmt[] = [node, ...extras];
        const want = [...new Set(collectUnbound(probe, helperPrelude(usedHelpers).names, target).map((u) => u.name))]
          .map((n) => pullable.get(n))
          .filter((f): f is number => f !== undefined && !pulled.has(f) && !emitted.has(f))
          .sort((a, b) => a - b);
        if (want.length === 0) break;
        for (const f of want) {
          pulled.add(f);
          const extra = emitOne(f);
          if (extra.k === "func") extras.push(extra);
        }
      }
      if (extras.length > 0) node = { ...node, body: withExtraDeclarations(node.body, extras) };
    }
    const prelude = helperPrelude(usedHelpers);
    const scoped: Stmt[] = [
      { k: "comment", text: `hbc2js scoped render — function ${target} of ${opts.moduleName ?? "input.hbc"}` },
      { k: "comment", text: `HBC version ${mod.header.version}, layout ${mod.layout.layoutClass}; nested closures are placed as in the full-module render.` },
    ];
    // Name the captures, or say there are none: a module factory (the export
    // tree's case) captures nothing, and an unconditional "appear free" line
    // misled a bench agent (2026-11-24) into reporting declared `_eN_M`
    // parameters as undeclared.
    const captured = [...new Set(collectUnbound([node], prelude.names, target).map((u) => u.name))];
    if (captured.length > 0) {
      scoped.push({ k: "comment", text: `identifiers captured from enclosing functions are declared by parents not shown here and appear free: ${captured.join(", ")}.` });
      if (opts.resolveCaptures === true) {
        const origins = capturedOrigins(analysis, captured);
        if (origins.size > 0) scoped.push({ k: "comment", text: `captured values (from each slot's single store): ${[...origins].map(([n, v]) => `${n} = ${v}`).join("; ")}` });
      }
    }
    if (prelude.code.length > 0 && opts.omitPrelude === true) {
      scoped.push({ k: "comment", text: `runtime helpers used (definitions omitted; pass --with-prelude to include them): ${prelude.names.join(", ")}` });
    } else if (prelude.code.length > 0) scoped.push({ k: "raw", text: prelude.code });
    scoped.push(node);
    const code = printProgram(scoped, { indent, jsx: opts.jsx === true, onArrowDemoted: arrowDemoted(diagnostics) });
    return { code, helpersUsed: prelude.names, lineMap: [], diagnostics, stubbedFunctions };
  }

  const globalFn = emitOne(globalIndex);
  const orphans: Stmt[] = [];
  for (let i = 0; i < mod.functions.length; i++) {
    if (emitted.has(i)) continue;
    if (parentOf.get(i) !== null) continue;
    orphans.push({ k: "comment", text: `orphan: no closure creation site was found for fn#${i}` });
    orphans.push(emitOne(i));
  }
  for (const [fn, copies] of envGraph.closureCopies) {
    for (const c of copies) {
      if (c.index === 0 || !pendingCopies.has(`${fn}#${c.index}`)) continue;
      pendingCopies.delete(`${fn}#${c.index}`);
      diagnostics.push({
        severity: "warn",
        code: "W_ORPHAN_FUNCTION",
        message: `copy ${c.index} of function ${fn} could not be emitted inside fn#${envGraph.nodes[c.env]!.ownerFunction}, which owns the environment it captures; emitting it at module level`,
        context: { functionIndex: fn },
      });
      orphans.push(emitOne(fn, { path: `/module_c${fn}_${c.index}`, remap: c.envRemap, name: copyNameOf(fn, c.index) }));
    }
  }
  for (let i = 0; i < mod.functions.length; i++) {
    if (emitted.has(i)) continue;
    diagnostics.push({ severity: "warn", code: "W_UNEMITTED_FUNCTION", message: `function ${i} was never emitted (its lexical parent was not reachable)`, context: { functionIndex: i } });
    orphans.push(emitOne(i));
  }

  const prelude = helperPrelude(usedHelpers);
  const inner: Stmt[] = [];
  if (prelude.code.length > 0) inner.push({ k: "raw", text: prelude.code });
  inner.push(...orphans);
  inner.push(globalFn);
  // The global function runs with `this` bound to the global object, exactly as
  // the VM invokes it. `.call` is not `.bind`: no function is allocated per call
  // and callee identity is untouched (EM-04).
  // `return` so the wrapper's completion value is the global function's own
  // return value: the trace records a program's result, and discarding it would
  // report `undefined` where the original yields (say) a Promise.
  inner.push({ k: "return", arg: { k: "call", callee: { k: "member", obj: id(`_fn${globalIndex}`), prop: lit("call"), computed: false }, args: [id("globalThis")] } });

  const program: Stmt[] = [
    { k: "comment", text: `hbc2js -- decompiled from ${opts.moduleName ?? "input.hbc"}` },
    { k: "comment", text: `HBC version ${mod.header.version}, layout ${mod.layout.layoutClass}, opcode table ${mod.layout.opcodeTable ?? "?"}` },
    { k: "iife", body: inner },
  ];

  const unbound = collectUnbound(program, prelude.names, globalIndex);
  const badLabels = collectUnboundLabels(program);
  if (unbound.length > 0 || badLabels.length > 0) {
    const targets = new Map<string, string[]>(); // function name -> reasons
    for (const u of badLabels) {
      const fn = u.path.length > 1 ? u.path[u.path.length - 1]! : undefined;
      if (fn === undefined) throw new Hbc2jsError(ErrorCode.E_INTERNAL, u.message, { section: "emit/scope-check" });
      const list = targets.get(fn);
      if (list === undefined) targets.set(fn, [u.message]);
      else list.push(u.message);
    }
    for (const u of unbound) {
      const fn = u.path.length > 1 ? u.path[u.path.length - 1]! : undefined;
      if (fn === undefined) {
        // Module scope itself: nothing smaller to isolate. Fail as before.
        throw new Hbc2jsError(ErrorCode.E_UNBOUND_IDENT, unboundMessage(u), { section: "emit/scope-check" });
      }
      const list = targets.get(fn);
      if (list === undefined) targets.set(fn, [unboundMessage(u)]);
      else list.push(unboundMessage(u));
    }
    const stubbedNames = stubFunctionsByName(program, targets);
    for (const [name, reasons] of targets) {
      if (!stubbedNames.has(name)) continue;
      stubbedFunctions++;
      diagnostics.push({
        severity: "warn",
        code: "W_UNBOUND_ISOLATED",
        message: `function ${name} referenced an identifier or label no enclosing scope declares; its body was replaced with a throwing stub (${reasons.join("; ")})`,
        context: { section: "emit/scope-check" },
      });
    }
  }
  checkBindings(program, prelude.names, globalIndex);
  checkLabels(program);

  const code = printProgram(program, { indent, jsx: opts.jsx === true, onArrowDemoted: arrowDemoted(diagnostics) });
  return { code, helpersUsed: prelude.names, lineMap: [], diagnostics, stubbedFunctions };
}

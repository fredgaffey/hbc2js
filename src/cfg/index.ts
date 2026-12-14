// docs/specs/03-cfg.md §2 — public API. `analyseModule` is the M4 entry point:
// it owns the memoised per-function CFG cache and the two whole-module analyses
// (environment graph, generator classification), because both are inherently
// cross-function (§1).
import { ErrorCode, Hbc2jsError } from "../errors.ts";
import type { Diagnostic } from "../errors.ts";
import { decodeFunction } from "../disasm/decode.ts";
import type { DecodedFunction } from "../disasm/decode.ts";
import type { HbcModule } from "../parse/types.ts";
import { buildBlocks, computeLeaders, computePreds } from "./blocks.ts";
import { computeDominators } from "./dom.ts";
import { carveRegions } from "./exceptions.ts";
import { addResumeDispatch, classifyFunctions, findGeneratorOps, findSuspendPoints } from "./generators.ts";
import { assertResolved, buildEnvGraph, envCreateSites } from "./env-graph.ts";
import type { EnvCreateSite } from "./env-graph.ts";
import { checkCfgInvariants } from "./invariants.ts";
import { progressTick } from "../util/progress.ts";
import type { AnalysisOptions, BasicBlock, BlockId, EnvGraph, FunctionCfg, FunctionKindInfo, GeneratorShape, ModuleAnalysis } from "./types.ts";

export * from "./types.ts";
export { classifyFunctions } from "./generators.ts";
export { buildEnvGraph } from "./env-graph.ts";
export { checkCfgInvariants } from "./invariants.ts";
export { writtenRegisters } from "./reg-effects.ts";

const DEFAULT_MAX_BLOCKS = 200_000;

export interface BuildCfgContext {
  readonly kind: FunctionKindInfo;
  readonly maxBlocks: number;
  readonly checkInvariants: boolean;
  readonly disableResumeDispatch: boolean;
}

/** §4 — one function's CFG. */
export function buildCfg(fn: DecodedFunction, ctx: BuildCfgContext): FunctionCfg {
  const f = fn.index;
  const size = fn.header.bytecodeSizeInBytes;
  const diagnostics: Diagnostic[] = [...fn.diagnostics];

  const leaders = computeLeaders(fn.instructions, fn.handlers, size, fn.byOffset);
  if (leaders.length > ctx.maxBlocks) {
    throw new Hbc2jsError(ErrorCode.E_TOO_COMPLEX, `function ${f} has ${leaders.length} basic blocks, above maxBlocks=${ctx.maxBlocks}`, { functionIndex: f, section: "cfg" });
  }

  const { blocks, byOffset } = buildBlocks(fn.instructions, leaders, size, f, fn.handlers);

  const carved = carveRegions(fn.handlers, blocks, byOffset, size, f);
  diagnostics.push(...carved.diagnostics);

  // §3.4 / §4.5 — generator shape and the synthetic resume dispatcher.
  const isOpcodeGenBody = ctx.kind.era === "opcode" && fn.instructions[0]?.name === "StartGenerator";
  const suspendPoints = isOpcodeGenBody ? findSuspendPoints(fn, byOffset) : [];
  let entry: BlockId = blocks.length > 0 ? 0 : 0;
  let resumeDispatch: BlockId | null = null;
  if (isOpcodeGenBody && suspendPoints.length > 0 && !ctx.disableResumeDispatch) {
    resumeDispatch = addResumeDispatch(blocks, 0, suspendPoints);
    entry = resumeDispatch;
  }

  computePreds(blocks);

  const { rpo, dom, reducible } = computeDominators(blocks, entry, f);

  const exits: BlockId[] = blocks.filter((b) => b.terminator.kind === "return" || b.terminator.kind === "throw" || b.terminator.kind === "unreachable").map((b) => b.id);

  const generator: GeneratorShape = {
    info: ctx.kind,
    resumeDispatch,
    suspendPoints,
    generatorOps: isOpcodeGenBody || ctx.kind.era === "opcode" ? findGeneratorOps(fn) : [],
  };

  const cfg: FunctionCfg = {
    functionIndex: f,
    blocks,
    entry,
    exits,
    byOffset,
    exceptionSuccs: carved.exceptionSuccs,
    regions: carved.regions,
    switchTables: fn.switchTables,
    dom,
    rpo,
    reducible,
    generator,
    frameSize: fn.header.frameSize,
    paramCount: fn.header.paramCount,
    diagnostics,
  };

  if (ctx.checkInvariants) diagnostics.push(...checkCfgInvariants(cfg, fn));
  return cfg;
}

export interface AnalysisPreset {
  readonly envGraph?: EnvGraph;
  /** Drop the eager whole-module decode once `kinds` is classified, keeping
   *  only what `cfg`/`decoded` are later asked for (re-decoded on demand,
   *  then cached as usual). Decoded functions are most of an analysis's
   *  memory, so a render worker that only touches part of the bundle, with
   *  `envGraph` preset, saves most of it. Only meaningful with `envGraph`:
   *  building the env graph decodes everything anyway. */
  readonly releaseDecoded?: boolean;
  /** Scoped analysis: the whole-bundle scan another scoped analysis of the
   *  same module already did (`ModuleAnalysis.rescope`), so it is not redone. */
  readonly scan?: ScopeScan;
}

/** The transient whole-bundle pass a scoped analysis starts with. */
export interface ScopeScan {
  readonly family: FunctionFamilies;
  readonly envCreates: ReadonlyMap<number, readonly EnvCreateSite[]>;
  readonly kinds: readonly FunctionKindInfo[];
}

/** Testing hook: `HBC2JS_INJECT_CFG_FAILURE=<fn>[,<fn>...]` makes those
 *  functions' CFG builds throw E_INTERNAL, so the isolation of one broken
 *  function (env walk, emit, export) can be gated without a real bug. Read
 *  per analysis, so render worker threads (same process env) see it too. */
function injectedCfgFailures(): ReadonlySet<number> {
  const raw = process.env["HBC2JS_INJECT_CFG_FAILURE"];
  if (raw === undefined || raw === "") return new Set();
  return new Set(raw.split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n)));
}

/** `preset.envGraph`: an env graph already built for this same module and
 *  options elsewhere (another thread; see `envGraphFromTransfer`), used
 *  instead of re-running `buildEnvGraph` -- the diagnostics and the strict
 *  check are applied exactly as for a freshly built one. */
export function analyseModule(mod: HbcModule, opts: AnalysisOptions = {}, preset?: AnalysisPreset): ModuleAnalysis {
  const strictEnv = opts.strictEnv ?? true;
  const maxBlocks = opts.maxBlocks ?? DEFAULT_MAX_BLOCKS;
  const checkInvariants = opts.checkInvariants ?? true;
  const disableResumeDispatch = opts.disableResumeDispatch ?? false;
  const diagnostics: Diagnostic[] = [];

  const decodeCache = new Map<number, DecodedFunction>();
  let scope: ReadonlySet<number> | undefined;
  const decoded = (i: number): DecodedFunction => {
    const hit = decodeCache.get(i);
    if (hit !== undefined) return hit;
    const fn = decodeFunction(mod, i);
    // Scoped analysis: a function outside the family (a whole-bundle census
    // such as babel-async's registration scan reading it) is decoded on
    // demand and not kept, so memory tracks the family, not the bundle.
    if (scope === undefined || scope.has(i)) decodeCache.set(i, fn);
    return fn;
  };

  const indices: number[] = [];
  let kinds: readonly FunctionKindInfo[];
  let envOutside: ReadonlyMap<number, readonly EnvCreateSite[]> | undefined;
  let scan: ScopeScan | undefined;
  const scopeTo = opts.scopeTo;
  if (scopeTo !== undefined && Number.isInteger(scopeTo) && scopeTo >= 0 && scopeTo < mod.functions.length && scopeTo !== mod.header.globalCodeIndex) {
    // fn-fast-1214: one transient pass over every function (decode, note its
    // function-operand edges, drop it), then keep only the target's family.
    // A scan stored by an earlier run on this same bundle (the on-disk
    // bundle index, src/cache/bundle-index.ts) stands in for the pass.
    const stored = preset?.scan ?? opts.scanStore?.load(mod.functions.length);
    const family = stored?.family ?? new FunctionFamilies(mod.functions.length);
    const envCreates = new Map<number, readonly EnvCreateSite[]>(stored?.envCreates);
    const globalIndex = mod.header.globalCodeIndex;
    kinds = stored?.kinds ?? classifyFunctions(
      mod,
      (i) => decodeCache.get(i) ?? decodeFunction(mod, i),
      (i, fn) => {
        progressTick("scanning", i + 1, mod.functions.length);
        const sites = envCreateSites(fn);
        if (sites.length > 0) envCreates.set(i, sites);
        if (i === globalIndex) return;
        for (const insn of fn.instructions) {
          const classAt = CLASS_FN_OPERAND.get(insn.name);
          for (let k = 0; k < insn.operands.length; k++) {
            const o = insn.operands[k]!;
            if ((o.role === "function" || k === classAt) && o.value !== globalIndex && o.value < mod.functions.length) family.union(i, o.value);
          }
        }
      },
    );
    scan = { family, envCreates: new Map(envCreates), kinds };
    if (stored === undefined) opts.scanStore?.save(scan);
    const members = family.membersOf(scopeTo);
    members.add(globalIndex);
    scope = members;
    opts.onScope?.({ family: members.size, total: mod.functions.length });
    for (const m of members) envCreates.delete(m);
    envOutside = envCreates;
    for (const i of [...members].sort((a, b) => a - b)) {
      decoded(i);
      indices.push(i);
    }
  } else {
    for (let i = 0; i < mod.functions.length; i++) {
      decoded(i);
      indices.push(i);
      progressTick("decoding", i + 1, mod.functions.length);
    }
    kinds = classifyFunctions(mod, decoded);
  }
  if (preset?.releaseDecoded === true && preset.envGraph !== undefined) decodeCache.clear();

  const cfgCache = new Map<number, FunctionCfg>();
  let cfgBuilt = 0;
  const injected = injectedCfgFailures();
  const cfg = (i: number): FunctionCfg => {
    const hit = cfgCache.get(i);
    if (hit !== undefined) return hit;
    if (injected.has(i)) throw new Hbc2jsError(ErrorCode.E_INTERNAL, `CFG-INJECTED: failure injected for function ${i} (HBC2JS_INJECT_CFG_FAILURE)`, { functionIndex: i, section: "cfg" });
    const built = buildCfg(decoded(i), { kind: kinds[i]!, maxBlocks, checkInvariants, disableResumeDispatch });
    cfgBuilt++;
    cfgCache.set(i, built);
    return built;
  };

  let envGraph: EnvGraph | null = null;
  const graph = (): EnvGraph => {
    if (envGraph === null) {
      envGraph = preset?.envGraph ?? buildEnvGraph({ module: mod, decode: decoded, cfg, functionIndices: indices, ...(envOutside !== undefined ? { envCreatesOutside: envOutside } : {}) });
      diagnostics.push(...envGraph.diagnostics);
      if (strictEnv) assertResolved(envGraph);
      // CFG-16 — every function reachable via closures has a closureEnvOf entry.
      for (const i of indices) {
        if (i === mod.header.globalCodeIndex) continue;
        if (!envGraph.closureEnvOf.has(i)) {
          diagnostics.push({ severity: "warn", code: "W_ORPHAN_FUNCTION", message: `function ${i} has no known closure creation site`, context: { functionIndex: i } });
        }
      }
    }
    return envGraph;
  };

  return {
    module: mod,
    get envGraph(): EnvGraph {
      return graph();
    },
    kinds,
    cfg,
    decoded,
    ...(scope !== undefined ? { scope } : {}),
    builtCfgCount: (): number => cfgBuilt,
    ...(scan !== undefined ? { rescope: (fn: number): ModuleAnalysis => {
            const { onScope: _quiet, ...rest } = opts;
            return analyseModule(mod, { ...rest, scopeTo: fn }, { scan: scan! });
          } } : {}),
    options: { strictEnv, maxBlocks, checkInvariants },
    diagnostics,
    releaseCaches(): void {
      if (envGraph === null) graph(); // building the env graph needs every decode; never drop them before it
      decodeCache.clear();
      cfgCache.clear();
    },
  };
}

/** Class-creating ops carry their constructor's function index as a plain
 *  immediate (no "function" operand role); its position, as in
 *  src/emit/lower.ts `CLOSURE_FN_OPERAND`. */
const CLASS_FN_OPERAND: ReadonlyMap<string, number> = new Map([
  ["CreateBaseClass", 3],
  ["CreateBaseClassLongIndex", 3],
  ["CreateDerivedClass", 4],
  ["CreateDerivedClassLongIndex", 4],
]);

/** Union-find over function indices (scoped analysis's family relation). */
export class FunctionFamilies {
  private readonly parent: Int32Array;
  constructor(n: number, parent?: Int32Array) {
    if (parent !== undefined) {
      this.parent = parent;
      return;
    }
    this.parent = new Int32Array(n);
    for (let i = 0; i < n; i++) this.parent[i] = i;
  }
  /** Each function's family root (a copy): what the bundle index stores. */
  roots(): Int32Array {
    const out = new Int32Array(this.parent.length);
    for (let i = 0; i < out.length; i++) out[i] = this.find(i);
    return out;
  }
  find(i: number): number {
    const p = this.parent;
    while (p[i] !== i) {
      p[i] = p[p[i]!]!;
      i = p[i]!;
    }
    return i;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[ra] = rb;
  }
  membersOf(i: number): Set<number> {
    const root = this.find(i);
    const out = new Set<number>();
    for (let j = 0; j < this.parent.length; j++) if (this.find(j) === root) out.add(j);
    return out;
  }
}

/** All blocks of `cfg`, ordered for deterministic output. */
export function blocksInRpo(cfg: FunctionCfg): readonly BasicBlock[] {
  return cfg.rpo.map((id) => cfg.blocks[id]!);
}

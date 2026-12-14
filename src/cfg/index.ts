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
import { assertResolved, buildEnvGraph } from "./env-graph.ts";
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
  const decoded = (i: number): DecodedFunction => {
    const hit = decodeCache.get(i);
    if (hit !== undefined) return hit;
    const fn = decodeFunction(mod, i);
    decodeCache.set(i, fn);
    return fn;
  };

  const indices: number[] = [];
  for (let i = 0; i < mod.functions.length; i++) {
    try {
      decoded(i);
      indices.push(i);
      progressTick("decoding", i + 1, mod.functions.length);
    } catch (e) {
      if (e instanceof Hbc2jsError) throw e;
      throw e;
    }
  }

  const kinds = classifyFunctions(mod, decoded);
  if (preset?.releaseDecoded === true && preset.envGraph !== undefined) decodeCache.clear();

  const cfgCache = new Map<number, FunctionCfg>();
  const injected = injectedCfgFailures();
  const cfg = (i: number): FunctionCfg => {
    const hit = cfgCache.get(i);
    if (hit !== undefined) return hit;
    if (injected.has(i)) throw new Hbc2jsError(ErrorCode.E_INTERNAL, `CFG-INJECTED: failure injected for function ${i} (HBC2JS_INJECT_CFG_FAILURE)`, { functionIndex: i, section: "cfg" });
    const built = buildCfg(decoded(i), { kind: kinds[i]!, maxBlocks, checkInvariants, disableResumeDispatch });
    cfgCache.set(i, built);
    return built;
  };

  let envGraph: EnvGraph | null = null;
  const graph = (): EnvGraph => {
    if (envGraph === null) {
      envGraph = preset?.envGraph ?? buildEnvGraph({ module: mod, decode: decoded, cfg, functionIndices: indices });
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
    options: { strictEnv, maxBlocks, checkInvariants },
    diagnostics,
    releaseCaches(): void {
      if (envGraph === null) graph(); // building the env graph needs every decode; never drop them before it
      decodeCache.clear();
      cfgCache.clear();
    },
  };
}

/** All blocks of `cfg`, ordered for deterministic output. */
export function blocksInRpo(cfg: FunctionCfg): readonly BasicBlock[] {
  return cfg.rpo.map((id) => cfg.blocks[id]!);
}

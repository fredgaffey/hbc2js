// docs/specs/05-emitter.md §3, §4, §6, §9 — one function's shell and body.
import { ErrorCode, Hbc2jsError } from "../errors.ts";
import type { Diagnostic } from "../errors.ts";
import type { DecodedFunction, Instruction } from "../disasm/decode.ts";
import type { BlockId, EnvGraph, EnvViewOp, FunctionCfg, ModuleAnalysis } from "../cfg/types.ts";
import { siteKey } from "../cfg/types.ts";
import type { HbcModule } from "../parse/types.ts";
import type { BuiltinTable, TypeOfIsTable } from "../tables/types.ts";
import { typeOfIsTableFor } from "./typeofis.ts";
import type { IterForm, LabelId, Stmt as IrStmt, StructuredFunction, SwitchArm, WhileForm } from "../structure/ir.ts";
import type { Expr, Param, Stmt } from "./ast.ts";
import { assign, bin, call, id, lit, num, p, un, UNDEF } from "./ast.ts";
import { conditionFor, isConditionalJump } from "./conds.ts";
import { resolveBuiltin } from "./builtins.ts";
import { lowerInstruction, planBlock, prop } from "./lower.ts";
import { originOfInsn, stampFrom, withOrigin, type Origin } from "./origin.ts";
import { EXC_VALUE, envSlot, envViewHandle, excName, fnName, GEN_DONE, GEN_STATE, labelName, PC_VAR, quote, reg, SCRATCH, stateVar } from "./names.ts";
import { writtenRegisters } from "../cfg/reg-effects.ts";
import { argSlotBase } from "./semantics.ts";
import { resolveShapes } from "./shapes.ts";
import { reconstructIifes } from "./iife-reconstruct.ts";
import { guardedTry } from "./try-ladder.ts";

export interface FunctionEmitter {
  readonly analysis: ModuleAnalysis;
  readonly mod: HbcModule;
  readonly fn: DecodedFunction;
  readonly cfg: FunctionCfg;
  readonly version: number;
  readonly argBase: number;
  readonly builtins: BuiltinTable;
  readonly thisExpr: Expr;
  readonly argsExpr: Expr;
  /** True when the function contains a `ReifyArguments*`, i.e. its lazy-arguments
   *  register can hold a materialised object that later `GetArguments*` reads
   *  must go through rather than the host `arguments` (docs/BUGS.md
   *  `arity/arguments-aliasing`). */
  readonly argumentsReified: boolean;
  readonly newTargetExpr: Expr;
  useHelper(name: string): void;
  needScratch(): void;
  /** The env node an environment access resolves to, or `null` under
   *  `--lenient-env` when spec 03 §6 could not resolve it (strict aborts). */
  resolveEnv(insn: Instruction): number | null;
  /** Spec 03 §6.2 closure environment view lowering for this site, if any. */
  envViewOp(insn: Instruction): EnvViewOp | undefined;
  /** S6: a resolved (remapped) env that is read through a runtime view. */
  envViewRead(env: number): { readonly handle: number; readonly levels: number } | undefined;
  /** The `__hbc_env_view(...)` expression to bind on the closure of
   *  `functionIndex` created at `offset`, when some reader needs it. */
  closureEnvView(functionIndex: number, offset: number): Expr | undefined;
  /** G2 closure factory (spec 05 §6): created as `_mk<f>(view)`. */
  closureFactory(functionIndex: number): boolean;
  /** The binding name a `Create*Closure`/`Create*Class` at `offset` must use for
   *  function `functionIndex`: `_fn<n>` normally, `_fn<n>__c<i>` when that
   *  function has per-creation-context copies and this site captured copy i's
   *  environment (report 2026-09-05 §4). */
  closureName(functionIndex: number, offset: number): string;
  /** The env node created at `offset`, when its slots are declared inline. */
  loopLocalSlotsAt(offset: number): readonly string[] | undefined;
  /** The function body to inline at a `CreateClosure` of `functionIndex`. */
  inlineClosure(functionIndex: number): Stmt | undefined;
  shapeKeyFor(register: number, slot: number, offset: number): string;
  suspendStateFor(offset: number): number;
  diagnostic(d: Diagnostic): void;
  paramExpr(index: number): Expr;
  /** Spec 27 section 13: offsets of the entry `StoreToEnvironment`s a
   *  slot-named parameter replaces (lowered to nothing). */
  readonly paramSlotStores: ReadonlySet<number>;
  /** The module's `TypeOfIs` mask table (per opcode-table pin), looked up
   *  once per function rather than per lowered instruction. */
  readonly typeOfIsTable: TypeOfIsTable | null;
}

export interface EmitFunctionInput {
  readonly analysis: ModuleAnalysis;
  readonly envGraph: EnvGraph;
  readonly structured: StructuredFunction;
  readonly cfg: FunctionCfg;
  readonly fn: DecodedFunction;
  readonly builtins: BuiltinTable;
  readonly children: readonly Stmt[];
  /** Children emitted *at their creation site* rather than hoisted (§6 note). */
  readonly inlineChildren: ReadonlyMap<number, Stmt>;
  readonly ownedEnvSlots: readonly string[];
  /** Env nodes whose slots are declared at the `Create*Environment` instruction. */
  readonly loopLocalEnvSlots: ReadonlyMap<number, readonly string[]>;
  readonly useHelper: (name: string) => void;
  readonly diagnostic: (d: Diagnostic) => void;
  readonly provenanceComments: boolean;
  /** Spec 03 §6.4's R3 rule. False = `--lenient-env`: an unresolvable access
   *  becomes a loud `__hbc_unresolved_env(...)` marker instead of aborting. */
  readonly strictEnv: boolean;
  /** The name this body is emitted under. Defaults to `_fn<index>`; a
   *  per-creation-context copy i>0 passes `_fn<index>__c<i>` (report §4). */
  readonly emitName?: string;
  /** Rewrites every resolved environment node before it becomes an
   *  `_e<env>_<slot>` name: copy 0's chain -> this copy's (report §4). */
  readonly envRemap?: ReadonlyMap<number, number>;
  /** `siteKey(thisFunction, offset)` -> the `_fn…` name that site must emit. */
  readonly closureNameAt?: ReadonlyMap<string, string>;
  readonly returnAnnotation?: string;
}

/** Blocks whose bytes lie outside `region.bodyBlocks` but inside its try body. */
interface TryPlan {
  readonly needsPc: boolean;
  /** region index -> the region's inclusive block-id range. */
  readonly guard: ReadonlyMap<number, readonly [number, number]>;
}

function planTries(structured: StructuredFunction): TryPlan {
  const guard = new Map<BlockId, [number, number]>();
  let needsPc = false;
  const stack: IrStmt[] = [structured.root];
  const bodyBlocksOf = (node: IrStmt): Set<BlockId> => {
    const out = new Set<BlockId>();
    const s: IrStmt[] = [node];
    while (s.length > 0) {
      const n = s.pop()!;
      if (n.k === "block" || n.k === "return" || n.k === "throw") out.add(n.cfgBlock);
      if (n.k === "if" || n.k === "switch" || n.k === "try") out.add(n.cfgBlock);
      s.push(...childrenOf(n));
    }
    return out;
  };
  while (stack.length > 0) {
    const n = stack.pop()!;
    // F22-2 (docs/specs/passes/22-try-shape-try-clean.md §3.1): try-shape has
    // already proven this region's guard is always true when the handler
    // runs. Contribute no `guard` entry and do not set `needsPc` for it —
    // exactly as if this region had no over-reach at all.
    // spec 30 section 3.2: a folded `try`/`finally` prints no `catch` clause,
    // so there is no clause for a `__pc` range guard to sit in.
    if (n.k === "try" && n.finalizer === undefined && n.shape?.guard !== "redundant") {
      const region = structured.graph.cfg.regions[n.region]!;
      const inBody = bodyBlocksOf(n.body);
      // A `cfgBlock: -1` try is §4.4's dispatch nest, whose extent is the whole
      // function by construction — there the guard is not an optimisation, it is
      // what selects the right handler.
      let over = n.cfgBlock < 0;
      for (const b of inBody) {
        if (structured.graph.blocks[b]?.block === null) continue; // synthetic try-head
        if (!region.bodyBlocks.has(b)) {
          over = true;
          break;
        }
      }
      const ids = [...region.bodyBlocks];
      if (over && ids.length > 0) {
        needsPc = true;
        guard.set(n.region, [Math.min(...ids), Math.max(...ids)]);
      }
    }
    stack.push(...childrenOf(n));
  }
  return { needsPc, guard };
}

function childrenOf(node: IrStmt): readonly IrStmt[] {
  switch (node.k) {
    case "seq":
      return node.body;
    case "labeled":
    case "loop":
      return [node.body];
    case "if":
      return [node.then, node.else];
    case "switch":
      return [...node.cases.map((c) => c.body), node.default];
    case "try":
      return [node.body, node.handler];
    default:
      return [];
  }
}

export function emitFunction(input: EmitFunctionInput): Stmt {
  const { analysis, envGraph, structured, cfg, fn, builtins } = input;
  const mod = analysis.module;
  const version = mod.header.version;
  const header = fn.header;
  const frameSize = header.frameSize;
  const paramCount = header.paramCount;
  const isGlobal = fn.index === mod.header.globalCodeIndex;

  // A v<=96 generator/async *body* becomes a frame factory returning a `step`
  // closure (src/runtime/helpers.ts, §7.2.1): the VM saves and restores the whole
  // register frame across a suspend, so the frame must outlive one call.
  // Keyed on the *opcodes*, not on `suspendPoints.length`: a v<=96 generator
  // with no reachable `yield` still runs through the resume protocol and still
  // needs the frame factory (found on rn-template-0.72, where such a body
  // referenced `__sent` from an ordinary function shell).
  const isOpcodeGeneratorBody = fn.instructions.some((i) => i.name === "StartGenerator" || i.name === "ResumeGenerator" || i.name === "CompleteGenerator" || i.name === "SaveGenerator" || i.name === "SaveGeneratorLong");

  const usedHelpers = new Set<string>();
  let needScratch = false;
  // Object-literal shapes for `Put`/`GetOwnBySlotIdx`, resolved once over the
  // CFG (`src/emit/shapes.ts`) rather than tracked in emission order.
  const shapeAt = resolveShapes(mod, fn, cfg);

  // `Function.prototype.length` is observable, and a rest parameter does not
  // count towards it: `function variadicSum(...nums)` has `paramCount = 2` in
  // the header but `length === 0` in JS. `copyRestArgs` in the body is exactly
  // the marker for "the last declared parameter is a rest element"
  // (40-spread-array, 42-rest-params, 44-tagged-templates all trip on this).
  // v<=96 counts the rest element in `paramCount`, v>=97 does not (measured on
  // 44-tagged-templates: `html(strings, ...values)` is `params=3` at v94 and
  // `params=2` at v99, and JS reports `length === 1` for both).
  // But v<=96 counts header parameters only up to the first default (or
  // destructuring default): in `function f(a, b = 1, ...c)` neither `b` nor the
  // rest element is in `paramCount` (2), so subtracting a rest slot would drop
  // `a`. `copyRestArgs`'s argument is the rest element's index, i.e. the number
  // of parameters before it, loaded by the constant just before the call; the
  // JS `length` is the smaller of that and the header count
  // (1130-fn-length-default-before-rest).
  const restCallAt = version <= 96 ? fn.instructions.findIndex((i) => (i.name === "CallBuiltin" || i.name === "CallBuiltinLong") && builtins.builtins[i.operands[1]!.value]?.name === "copyRestArgs") : -1;
  const hasRestParam = restCallAt >= 0;
  const restIndexInsn = hasRestParam ? fn.instructions[restCallAt - 1] : undefined;
  const restIndex = restIndexInsn === undefined ? undefined : restIndexInsn.name === "LoadConstZero" ? 0 : restIndexInsn.name === "LoadConstUInt8" || restIndexInsn.name === "LoadConstInt" ? restIndexInsn.operands[1]!.value : undefined;
  const namedParams = Math.max(0, restIndex !== undefined ? Math.min(paramCount - 1, restIndex) : paramCount - (hasRestParam ? 2 : 1));
  // Spec 27 section 13 (roundtrip-paramenv, `diff:StoreToEnvironment/LoadParam`):
  // a captured parameter IS its environment slot -- hermesc stores it there at
  // entry, right after its LoadParam. When that entry store is the slot's only
  // write anywhere, slot and parameter hold the same value for the whole
  // activation, so the parameter is named by the slot (`function f(a1, _e3_0)`)
  // and the store and the `let` disappear; any other read of the parameter
  // reads the slot, which is the same value. Only a straight entry prefix of
  // pure instructions is scanned, so nothing can observe the slot before it.
  const paramSlot = new Map<number, string>();
  const paramSlotStores = new Set<number>();
  // A function that creates more than one environment may be spec 27's
  // fixture-79 case (no own scope; offset 0 is an inlined IIFE's): leave it to
  // the IIFE reconstruction rather than bind an inlined callee's slot here.
  if (!isOpcodeGeneratorBody && input.envRemap === undefined && (input.envGraph.envsCreatedIn.get(fn.index)?.length ?? 0) === 1) {
    // v<=96 opens the function's own scope with `CreateEnvironment` at offset 0.
    const own = ownEnvOf(input.envGraph, fn.index) ?? input.envGraph.nodes.find((e) => e.ownerFunction === fn.index && e.createOffset === 0 && e.createOpcode === "CreateEnvironment")?.id;
    const owned = new Set(input.ownedEnvSlots);
    const entryBlock = cfg.blocks[cfg.entry];
    if (own !== undefined && entryBlock !== undefined) {
      const paramIn = new Map<number, number>();
      for (const insn of entryBlock.instructions) {
        const n = insn.name;
        const op = (i: number): number => insn.operands[i]!.value;
        if (n === "LoadParam" || n === "LoadParamLong") {
          if (op(1) >= 1 && op(1) <= namedParams) paramIn.set(op(0), op(1));
          else paramIn.delete(op(0));
        } else if (n === "Mov" || n === "MovLong") {
          const from = paramIn.get(op(1));
          if (from === undefined) paramIn.delete(op(0));
          else paramIn.set(op(0), from);
        } else if (n.startsWith("LoadConst") || ((n === "CreateFunctionEnvironment" || n === "CreateEnvironment") && insn.offset === 0)) {
          paramIn.delete(op(0));
        } else if (/^Store(NP)?ToEnvironmentL?$/.test(n)) {
          const index = paramIn.get(op(2));
          const name = envSlot(own, op(1));
          if (
            index !== undefined &&
            !paramSlot.has(index) &&
            input.envGraph.resolvedAt.get(siteKey(fn.index, insn.offset)) === own &&
            owned.has(name) &&
            paramSlotFoldAllowed(input.envGraph, fn.index, own, op(1), insn.offset)
          ) {
            paramSlot.set(index, name);
            paramSlotStores.add(insn.offset);
          }
        } else {
          break;
        }
      }
    }
  }
  const paramSlotNames = new Set(paramSlot.values());
  const declaredEnvSlots = input.ownedEnvSlots.filter((name) => !paramSlotNames.has(name));
  const params: Param[] = [];
  for (let i = 1; i <= namedParams; i++) params.push(p(paramSlot.get(i) ?? `a${i}`));

  const thisExpr: Expr = isOpcodeGeneratorBody ? id("__this") : { k: "this" };
  const argsExpr: Expr = isOpcodeGeneratorBody ? id("__args") : { k: "argumentsObject" };
  const argumentsReified = fn.instructions.some((i) => i.name.startsWith("ReifyArguments"));

  const tryPlan = planTries(structured);

  // F9 (spec `docs/specs/passes/01-framework-fixes.md`): a loop annotated
  // `hideLabel` has had every break/continue that used to name it rewritten
  // unlabelled by `06-label-clean`, so the label itself prints as nothing.
  // Nothing sets `hideLabel` in batch 1, so `hiddenLabels` is always empty
  // today and every call below behaves exactly like the old `labelName`.
  const hiddenLabels = new Set<LabelId>();
  {
    const stack: IrStmt[] = [structured.root];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (n.k === "loop" && n.hideLabel === true) hiddenLabels.add(n.label);
      stack.push(...childrenOf(n));
    }
  }
  const labelOf = (id: LabelId): string | null => (hiddenLabels.has(id) ? null : labelName(id));

  let typeOfIsTableMemo: TypeOfIsTable | null | undefined;
  const f: FunctionEmitter = {
    analysis,
    mod,
    fn,
    cfg,
    version,
    argBase: argSlotBase(version, frameSize),
    builtins,
    thisExpr,
    argsExpr,
    argumentsReified,
    paramSlotStores,
    get typeOfIsTable(): TypeOfIsTable | null {
      if (typeOfIsTableMemo === undefined) typeOfIsTableMemo = typeOfIsTableFor(mod);
      return typeOfIsTableMemo;
    },
    newTargetExpr: lit("new.target"),
    useHelper(name: string): void {
      usedHelpers.add(name);
      input.useHelper(name);
    },
    needScratch(): void {
      needScratch = true;
    },
    resolveEnv(insn: Instruction): number | null {
      const env = envGraph.resolvedAt.get(siteKey(fn.index, insn.offset));
      if (env === undefined) {
        if (input.strictEnv) {
          throw new Hbc2jsError(ErrorCode.E_ENV_UNRESOLVED, `${insn.name} at offset ${insn.offset} has no statically resolved environment`, { functionIndex: fn.index, offset: insn.offset, section: "emit" });
        }
        input.diagnostic({ severity: "warn", code: "W_ENV_UNRESOLVED", message: `${insn.name} at offset ${insn.offset} has no statically resolved environment; emitted as a __hbc_unresolved_env marker (--lenient-env)`, context: { functionIndex: fn.index, offset: insn.offset, section: "emit" } });
        return null;
      }
      return input.envRemap?.get(env) ?? env;
    },
    envViewOp(insn: Instruction): EnvViewOp | undefined {
      return envGraph.envViewOps.get(siteKey(fn.index, insn.offset));
    },
    envViewRead(env: number): { readonly handle: number; readonly levels: number } | undefined {
      return envGraph.envViewReads.get(env);
    },
    closureEnvView(functionIndex: number, offset: number): Expr | undefined {
      const exposed = envGraph.closureEnvExposed.get(functionIndex);
      if (exposed === undefined) return undefined;
      const captured = envGraph.closureCreationSites.get(functionIndex)?.get(siteKey(fn.index, offset));
      if (captured === undefined || captured === null) return undefined;
      const chain: number[] = [];
      const maxLevel = Math.max(...exposed.keys());
      for (let e: number | null = captured; chain.length <= maxLevel; e = envGraph.nodes[e]!.parent) {
        if (e === null) return undefined;
        chain.push(e);
      }
      let view: Expr = lit("null");
      for (let level = maxLevel; level >= 0; level--) {
        const node = input.envRemap?.get(chain[level]!) ?? chain[level]!;
        const args: Expr[] = [view];
        // S6: inside a per-site copy an environment may itself be read through a view.
        const through = envGraph.envViewReads.get(node);
        let handle: Expr | undefined;
        if (through !== undefined) {
          handle = id(envViewHandle(through.handle));
          if (through.levels > 0) {
            usedHelpers.add("__hbc_env_up");
            input.useHelper("__hbc_env_up");
            handle = call(id("__hbc_env_up"), [handle, num(through.levels)]);
          }
          for (const h of ["__hbc_env_load", "__hbc_env_store"]) {
            usedHelpers.add(h);
            input.useHelper(h);
          }
        }
        for (const slot of [...(exposed.get(level) ?? [])].sort((a, b) => a - b)) {
          const name = envSlot(node, slot);
          const read: Expr = handle !== undefined ? call(id("__hbc_env_load"), [handle, num(slot)]) : id(name);
          const write: Expr = handle !== undefined ? call(id("__hbc_env_store"), [handle, num(slot), id("v")]) : { k: "assign", target: id(name), value: id("v") };
          args.push(
            num(slot),
            { k: "func", name: null, params: [], body: [{ k: "return", arg: read }] },
            { k: "func", name: null, params: [{ name: "v" }], body: [{ k: "expr", expr: write }] },
          );
        }
        view = call(id("__hbc_env_view"), args);
      }
      usedHelpers.add("__hbc_env_view");
      input.useHelper("__hbc_env_view");
      return view;
    },
    closureFactory(functionIndex: number): boolean {
      return envGraph.closureFactories.has(functionIndex);
    },
    closureName(functionIndex: number, offset: number): string {
      return input.closureNameAt?.get(siteKey(fn.index, offset)) ?? fnName(functionIndex);
    },
    loopLocalSlotsAt(offset: number): readonly string[] | undefined {
      return input.loopLocalEnvSlots.get(offset);
    },
    inlineClosure(functionIndex: number): Stmt | undefined {
      return input.inlineChildren.get(functionIndex);
    },
    shapeKeyFor(register: number, slot: number, offset: number): string {
      const keys = shapeAt.get(offset);
      if (keys === undefined) {
        throw new Hbc2jsError(ErrorCode.E_EMIT_UNSUPPORTED, `slot ${slot} of r${register} has no known object shape at offset ${offset} (no NewObjectWithBuffer for r${register} dominates it, or the paths reaching it disagree)`, { functionIndex: fn.index, offset, section: "emit" });
      }
      const key = keys[slot];
      if (key === undefined) {
        throw new Hbc2jsError(ErrorCode.E_EMIT_UNSUPPORTED, `slot ${slot} of r${register} is out of range for its ${keys.length}-property object shape at offset ${offset}`, { functionIndex: fn.index, offset, section: "emit" });
      }
      return key;
    },
    diagnostic(d: Diagnostic): void {
      input.diagnostic(d);
    },
    suspendStateFor(offset: number): number {
      const sp = cfg.generator.suspendPoints.find((s) => s.saveOffset === offset);
      if (sp === undefined) {
        throw new Hbc2jsError(ErrorCode.E_INTERNAL, `SaveGenerator at offset ${offset} has no suspend point`, { functionIndex: fn.index, offset, section: "emit" });
      }
      return sp.state;
    },
    paramExpr(index: number): Expr {
      if (index === 0) return thisExpr;
      if (index <= namedParams) return id(paramSlot.get(index) ?? `a${index}`);
      return { k: "member", obj: argsExpr, prop: num(index - 1), computed: true };
    },
  };

  // --- block lowering -------------------------------------------------------
  /**
   * `range` (spec 07 loop-cond/for-header) lowers only instructions
   * [from, to) — a loop head's init/step slices. The block prelude (pc, provenance)
   * belongs to the first slice only.
   */
  /** spec 30: instruction indices of a block that print nowhere because they
   *  are a suppressed copy of a `finally` body (or, on the handler-side
   *  block, the `Catch` and the compiler's rethrow that bracket it). Keyed by
   *  block because a copy can sit in a `block`, a `return` or a `throw` leaf. */
  const finallySkips = new Map<BlockId, Set<number>>();
  /** spec 30: leaves whose own `return`/`throw` statement is not printed --
   *  case B, where the finalizer's transfer overrides the copy site's. */
  const dropExitTransfer = new Set<BlockId>();

  const lowerBlock = (blockId: BlockId, range?: { readonly from?: number; readonly to?: number; readonly skip?: ReadonlySet<number> }): Stmt[] => {
    const out: Stmt[] = [];
    // `cfgBlock: -1` is §4.4's dispatch switch, which stands for no CFG block.
    if (blockId < 0) return out;
    const aug = structured.graph.blocks[blockId]!;
    if (aug.block === null) return out; // synthetic try-head owns no bytes
    const from = range?.from ?? 0;
    const to = range?.to ?? aug.block.instructions.length;
    if (from === 0 && tryPlan.needsPc) out.push(assign(id(PC_VAR), num(blockId)));
    if (from === 0 && input.provenanceComments && aug.block.start >= 0) out.push({ k: "comment", text: `@0x${aug.block.start.toString(16)}` });
    const plan = planBlock(aug.block, fn.instructions, f.argBase, f.mod.strings);
    const folded = finallySkips.get(blockId);
    const deadClose = deadIterCloses.get(blockId);
    for (const [i, insn] of aug.block.instructions.entries()) {
      if (i < from || i >= to || range?.skip?.has(i) === true || folded?.has(i) === true || deadClose?.has(i) === true) continue;
      const before = out.length;
      lowerInstruction(f, insn, i, plan, out);
      // §16: every statement this instruction produced points back at it.
      stampFrom(out, before, originOfInsn(fn.index, insn));
    }
    return out;
  };

  /**
   * §16: the origin of the instruction that ends `blockId` — the conditional
   * jump behind an `if`/loop test, the `Ret`/`Throw`, the `Switch`. `undefined`
   * for a synthetic block that owns no bytes, and — the point of `ok` —
   * whenever the terminator is not the opcode the statement claims to stand
   * for. A generator's resume dispatcher, an irreducible-loop rewrite or a
   * structurer-split block can leave a `return` sitting after a `JmpTrue`; that
   * instruction did not produce the `return` line, so the honest answer is no
   * row at all rather than a plausible-looking wrong one.
   */
  const terminatorOrigin = (blockId: BlockId, ok: (name: string) => boolean): Origin | undefined => {
    if (blockId < 0) return undefined;
    const block = structured.graph.blocks[blockId]?.block;
    const last = block?.instructions[block.instructions.length - 1];
    return last === undefined || !ok(last.name) ? undefined : originOfInsn(fn.index, last);
  };
  const isRet = (n: string): boolean => n.startsWith("Ret");
  const isThrow = (n: string): boolean => n.startsWith("Throw");
  const isSwitch = (n: string): boolean => n.startsWith("Switch");

  const conditionOf = (blockId: BlockId): Expr => {
    const block = structured.graph.blocks[blockId]!.block!;
    const last = block.instructions[block.instructions.length - 1]!;
    const regs = last.operands.filter((o) => o.role === "reg").map((o) => id(reg(o.value)) as Expr);
    const extra: { builtin?: Expr; typeOfIsMask?: number; typeOfIsTable?: TypeOfIsTable | null } = {};
    if (last.name.startsWith("JmpBuiltinIs")) {
      const number = last.operands[1]!.value;
      const target = resolveBuiltin(builtins.builtins[number], number, fn.index, last.offset);
      if (target.helper !== null) f.useHelper(target.helper);
      extra.builtin = target.callee;
    }
    if (last.name === "JmpTypeOfIs") {
      extra.typeOfIsMask = last.operands[2]!.value;
      extra.typeOfIsTable = f.typeOfIsTable;
    }
    return conditionFor(last, regs, extra, fn.index);
  };

  const returnValueOf = (blockId: BlockId): Expr => {
    const block = structured.graph.blocks[blockId]!.block!;
    const last = block.instructions[block.instructions.length - 1];
    if (last === undefined || last.name !== "Ret") return UNDEF;
    return id(reg(last.operands[0]!.value));
  };

  const throwValueOf = (blockId: BlockId): Expr => {
    const block = structured.graph.blocks[blockId]!.block!;
    const last = block.instructions[block.instructions.length - 1]!;
    return id(reg(last.operands[0]!.value));
  };

  const scrutineeOf = (node: IrStmt & { k: "switch" }): Expr => {
    if (node.scrutinee.t === "dispatch") return id(stateVar(node.scrutinee.variable.id));
    if (node.scrutinee.t === "generator-state") return id(GEN_STATE);
    const block = structured.graph.blocks[node.cfgBlock]!.block!;
    const last = block.instructions[block.instructions.length - 1]!;
    return id(reg(last.operands[0]!.value));
  };

  const armTest = (arm: SwitchArm): Expr => (arm.isString ? lit(quote(mod.strings.get(arm.value))) : num(arm.value));

  // --- tree -> statements (§4) ---------------------------------------------
  // Loop-form state (spec 07): a `for` head's init comes from the block that
  // precedes the loop, its step from a block inside the body; both are printed
  // once, in the head, and trimmed where they would otherwise appear.
  const trims = new Map<BlockId, number>();
  /** spec 21 for-of: a block's leading N instructions are the header's own
   *  per-iteration `Mov <binding>, v` (§2.2) — resolved into the loop's own
   *  `left` already, printed nowhere. */
  const fromTrims = new Map<BlockId, number>();
  let pendingInit: Expr | null = null;
  /** spec 21 for-of: handler blocks whose enclosing `try` prints as its body alone (the handler is the compiler's synthesized `IteratorClose`/`Throw` cleanup). */
  const dropTryHandlers = new Set<BlockId>();
  /** spec 21 for-of: individual instructions of a block that print nowhere —
   *  the setup block's `IteratorBegin`, which v96/v98/v99 do *not* schedule
   *  last (`IteratorBegin r4,r6 ; LoadConstUInt8 r5,30`), so a `trims` range
   *  cannot express it without swallowing the constant load beside it. */
  const dropInsns = new Map<BlockId, Set<number>>();
  /** Sweep 2026-11-29 `:copy` iter: a native `for...of` folds its
   *  `IteratorBegin`/`IteratorNext`, so when those are the only writes of the
   *  iteration-state register, every other `IteratorClose` on it (the one
   *  before an early `return`) prints `__hbc_iterClose(rN)` of a never-written
   *  register: a no-op, as the native loop closes the iterator itself. Those
   *  closes, and the dead `Mov`s that alias the state for them, print nowhere.
   *  Consulted by every lowered block, `return`/`throw` leaves included. */
  const deadIterCloses = new Map<BlockId, Set<number>>();
  /** spec 21 for-of, merge-point cleanup shape (docs/BUGS.md
   *  `for-of-break-handler-shape`): `IterForm.mergeLabel` — the `labeled`
   *  wrapper both synthesized `try`s `break` to instead of naming the cleanup
   *  block as their own handler. The wrapper prints as its body alone and
   *  every `try` whose handler is that `break` prints as *its* body alone. */
  const dropLabels = new Set<number>();

  /** Narrows `LoopForm` for the "loop" case below (a plain `.kind` comparison
   *  chain does not reliably narrow a two-branch discriminated union across
   *  two separate `if`s in this function's control flow). */
  const isIterForm = (f: IterForm | WhileForm): f is IterForm => f.kind === "for-in" || f.kind === "for-of";

  /** The one CFG block `s` reduces to (`seq` of one, or a bare leaf), else `null`. */
  const soleBlockOf = (s: IrStmt): BlockId | null => {
    const it = s.k === "seq" ? s.body : [s];
    if (it.length !== 1) return null;
    const only = it[0]!;
    return "cfgBlock" in only ? (only as { cfgBlock: BlockId }).cfgBlock : null;
  };

  /** All plain expression statements, or null. */
  const asExprs = (stmts: readonly Stmt[]): Expr | null => {
    const exprs: Expr[] = [];
    for (const s of stmts) {
      if (s.k === "comment") continue;
      if (s.k !== "expr") return null;
      exprs.push(s.expr);
    }
    if (exprs.length === 0) return null;
    return exprs.length === 1 ? exprs[0]! : { k: "seq", exprs };
  };

  /**
   * spec 07 loop-cond / for-header. The annotated `if` (the loop test) is
   * dropped from the body and printed as the loop condition; the `continue`
   * / `break` it guarded are implied by the loop form. Returns false — and
   * prints nothing — when the tree is not the shape the annotation promises,
   * in which case the caller prints the plain `while (true)`.
   */
  const lowerFormedLoop = (node: IrStmt & { k: "loop" }, form: WhileForm, init: Expr | null, out: Stmt[]): boolean => {
    const items = node.body.k === "seq" ? node.body.body : [node.body];
    const gi = items.findIndex((s) => s.k === "if" && s.cfgBlock === form.cond);
    if (gi < 1 || items[gi - 1]!.k !== "block" || (items[gi - 1] as IrStmt & { k: "block" }).cfgBlock !== form.cond) return false;
    const guard = items[gi] as IrStmt & { k: "if" };
    const isHead = form.at === "head" && gi === 1;
    const isTail = form.at === "tail" && gi === items.length - 1;
    if (!isHead && !isTail) return false;
    const test = form.negate ? un("!", conditionOf(form.cond)) : conditionOf(form.cond);
    const label = labelOf(node.label);
    const body: Stmt[] = [];
    let update: Expr | null = null;
    const step = form.step;
    const stepInsns = step === undefined ? undefined : structured.graph.blocks[step.cfgBlock]?.block?.instructions.length;
    if (step !== undefined && stepInsns !== undefined) trims.set(step.cfgBlock, step.from);
    if (isHead) {
      // Only the jump may live in the head block: anything else has nowhere to go.
      if (lowerBlock(form.cond).some((s) => s.k !== "comment")) {
        if (step !== undefined) trims.delete(step.cfgBlock);
        return false;
      }
      lowerTree(form.negate ? guard.else : guard.then, body);
      lowerItems(items.slice(2), body);
    } else {
      lowerItems(items.slice(0, gi - 1), body);
      body.push(...(step !== undefined && step.cfgBlock === form.cond ? lowerBlock(form.cond, { to: step.from }) : lowerBlock(form.cond)));
    }
    if (step !== undefined && stepInsns !== undefined) {
      trims.delete(step.cfgBlock);
      const end = step.cfgBlock === form.cond ? stepInsns - 1 : stepInsns;
      const stmts = lowerBlock(step.cfgBlock, { from: step.from, to: end });
      update = asExprs(stmts);
      if (update === null) body.push(...stmts);
    }
    const loopOrigin = terminatorOrigin(form.cond, isConditionalJump);
    if (form.kind === "do-while") out.push(withOrigin({ k: "do-while", label, test, body } as Stmt, loopOrigin));
    else if (init !== null || update !== null) out.push(withOrigin({ k: "for", label, init, test, update, body } as Stmt, loopOrigin));
    else out.push(withOrigin({ k: "while", label, test, body } as Stmt, loopOrigin));
    return true;
  };

  /** `const`: written by nothing else and evidently not reassigned. `let`
   *  otherwise — spec 21 §5 (the "not live after the loop" / "not captured"
   *  refinements to `let` live in the matcher's refusal table for v1: a site
   *  that would need either is refused before this ever runs).
   *
   *  `null` (plain assignment to the register) in a v<=96 generator frame
   *  factory when the register is written elsewhere (fixture 1150): there the
   *  registers are declared in the factory and the loop lives in the `step`
   *  closure, so a `let rN` in the loop head shadows the factory's `rN` for
   *  the whole closure under Hermes's default no-block-scoping compile (HBC
   *  84): every earlier `rN = …` in `step` then hit the `let`'s TDZ. A
   *  register is never captured by a closure, and the bytecode itself
   *  overwrites it with each key, so assigning the shared register is the
   *  faithful lowering. */
  const bindingDecl = (binding: number): "const" | "let" | null => {
    for (const b of structured.graph.cfg.blocks) {
      for (const insn of b.instructions) {
        if (insn.name === "GetNextPName" || insn.name === "IteratorNext") continue;
        if (writtenRegisters(insn).includes(binding)) return isOpcodeGeneratorBody ? null : "let";
      }
    }
    return "const";
  };

  /** Rewrites `break <label>` (the structurer's internal exit target for a
   *  source-level `break` inside a for-of/for-in body, spec 21 §2.2) into a
   *  bare `break` — correct because, once printed, the loop this rung forms
   *  is the *immediately* enclosing loop of every such break. */
  const unlabelBreaks = (list: readonly Stmt[], label: string): Stmt[] =>
    list.map((s): Stmt => {
      if (s.k === "break" && s.label === label) return { ...s, label: null };
      switch (s.k) {
        case "if":
          return { ...s, then: unlabelBreaks(s.then, label), else: unlabelBreaks(s.else, label) };
        case "while":
        case "do-while":
        case "for":
        case "for-in":
        case "for-of":
        case "labeled":
          return { ...s, body: unlabelBreaks(s.body, label) } as Stmt;
        case "try":
          return { ...s, block: unlabelBreaks(s.block, label), handler: unlabelBreaks(s.handler, label) };
        case "switch":
          return { ...s, cases: s.cases.map((c) => ({ ...c, body: unlabelBreaks(c.body, label) })) };
        default:
          return s;
      }
    });

  /**
   * spec 21 §3 item 3: `for (const|let <name> in|of <src>) { … }`. Annotation
   * only — the tree still holds the header block/guard, the setup, and (for
   * for-of) the try/handler this prints without. Refuses (returns `false`,
   * so the caller prints the plain `while (true)`) the instant `cond`/`iter`
   * is not exactly where the annotation declares — nothing is ever dropped
   * on the strength of an annotation the emitter cannot re-find.
   */
  const lowerIterLoop = (node: IrStmt & { k: "loop" }, form: IterForm, out: Stmt[]): boolean => {
    const items = node.body.k === "seq" ? node.body.body : [node.body];
    // for-of, with a source `break`: the structurer wraps the header in a
    // `labeled` block so the exhaustion exit (this guard) and a source
    // `break` share a target distinct from the loop's own `continue`.
    let headerItems = items;
    let wrapperLabel: string | null = null;
    const first = items[0];
    if (first !== undefined && first.k === "labeled") {
      const inner = first.body.k === "seq" ? first.body.body : [first.body];
      if (inner.length === 2 && inner[0]!.k === "block" && inner[0]!.cfgBlock === form.cond) {
        headerItems = inner;
        wrapperLabel = labelOf(first.label);
      }
    }
    if (headerItems.length < 2 || headerItems[0]!.k !== "block" || headerItems[0]!.cfgBlock !== form.cond) return false;
    const guard = headerItems[1];
    if (guard === undefined || guard.k !== "if" || guard.cfgBlock !== form.cond) return false;
    // Unlike `WhileForm`'s head test, the header block here is never printed
    // at all — `GetNextPName`/`IteratorNext` is enumerator plumbing implied
    // by the `for...in`/`for...of` syntax, not a side effect that has to be
    // proven absent (contrast `lowerFormedLoop`'s "only the jump may live in
    // the head block" check just above, which is about a *value* test).

    if (form.kind === "for-of") {
      const handlerBlock = form.close[form.close.length - 1];
      if (handlerBlock !== undefined) dropTryHandlers.add(handlerBlock);
      for (const c of form.close.slice(0, -1)) trims.set(c, 0);
      if (form.mergeLabel !== undefined) dropLabels.add(form.mergeLabel);
      if (handlerBlock !== undefined) markDeadIterCloses(form, handlerBlock);
    }

    // The Ramsey structurer sinks the loop's *exit* continuation inside it
    // (spec 21 sec1/sec2): whichever of `guard.then`/`guard.else` is not the
    // loop's own per-iteration body is everything that runs after the loop
    // in the original program, and -- annotation-only, nothing moved in the
    // tree -- printing it there is this call's job, not the guard's. Wrapped
    // case (a source `break` shares the exit with the exhaustion test, spec
    // 21 sec2.2): the exit is trivial (`break <wrapperLabel>` inside the
    // guard) and the real continuation is whatever in `items` follows the
    // labeled header wrapper.
    let body: Stmt[] = [];
    const exit: IrStmt[] = [];
    // for-in header prefix (spec 21 §4.1 P3): phi `Mov`s ahead of
    // `GetNextPName` run before every key fetch, so they print first in the
    // body and once more on the exhaustion path, right after the loop.
    const headLen = structured.graph.blocks[form.cond]?.block?.instructions.length ?? 0;
    const prefix = form.kind === "for-in" && headLen > 2 ? lowerBlock(form.cond, { to: headLen - 2 }) : [];
    if (prefix.length > 0 && wrapperLabel !== null) return false; // no exhaustion-only spot to re-run it
    if (wrapperLabel === null) {
      body.push(...prefix);
      lowerTree(form.negate ? guard.else : guard.then, body);
      exit.push(form.negate ? guard.then : guard.else, ...items.slice(2));
    } else {
      lowerTree(form.negate ? guard.else : guard.then, body);
      body = unlabelBreaks(body, wrapperLabel);
      exit.push(...items.slice(1));
    }

    const decl = bindingDecl(form.binding);
    const stmt = { k: form.kind, label: labelOf(node.label), decl, left: id(reg(form.binding)), right: id(reg(form.source)), body } as Stmt;
    out.push(withOrigin(stmt, terminatorOrigin(form.cond, isConditionalJump)));
    if (wrapperLabel === null) out.push(...prefix);
    lowerItems(exit, out);
    return true;
  };

  /** `s` reduced to its one statement (a one-item `seq` unwrapped), else `undefined`. */
  const soleOf = (s: IrStmt): IrStmt | undefined => {
    const it = s.k === "seq" ? s.body : [s];
    return it.length === 1 ? it[0] : undefined;
  };
  /** The for-in loop an `if` guard holds as one whole arm, when the guard is that loop's setup block. */
  const nestedForInOf = (node: IrStmt): (IrStmt & { k: "loop" }) | undefined => {
    if (node.k !== "if") return undefined;
    for (const arm of [node.then, node.else]) {
      const sole = soleOf(arm);
      if (sole?.k === "loop" && sole.form?.kind === "for-in" && sole.form.setup === node.cfgBlock) return sole;
    }
    return undefined;
  };
  /** Nested for-in guards whose structurer leaf `block bS` `lowerItems` skipped (fixture 1150). */
  const setupLeafSkipped = new Set<IrStmt>();
  /** A statement list; a block followed by a `for`-form loop hands its init slice to the loop. */
  const lowerItems = (list: readonly IrStmt[], out: Stmt[]): void => {
    // spec 21 §3 item 3: `form.setup`'s trailing `GetPNameList`/`IteratorBegin`
    // is suppressed when the setup block is a flat preceding sibling of the
    // loop it feeds (for-of, always; for-in, only in the flatter of its two
    // measured shapes — the usual nested one is handled in the `if` case
    // below). Computed as a pre-pass: the setup block is processed *before*
    // the loop is reached, so its trim has to be known ahead of time.
    const skip = new Set<number>();
    for (const [i, it] of list.entries()) {
      if (it.k !== "loop" || it.form === undefined) continue;
      const form = it.form;
      if (form.kind !== "for-in" && form.kind !== "for-of") continue;
      const prev = list[i - 1];
      if (form.kind === "for-of" && prev?.k === "block" && prev.cfgBlock === form.setup) {
        const at = setupTrimPoint(form.setup, "for-of");
        if (at !== null) dropInsns.set(form.setup, new Set([at]));
      } else if (form.kind === "for-in") {
        const guardStmt = list[i - 1];
        const blockStmt = list[i - 2];
        if (guardStmt?.k === "if" && blockStmt?.k === "block" && guardStmt.cfgBlock === form.setup && blockStmt.cfgBlock === form.setup) {
          const to = setupTrimPoint(form.setup, "for-in");
          if (to !== null) {
            trims.set(form.setup, to);
            skip.add(i - 1);
          }
        }
      }
    }
    // The nested for-in shape (gen4-1214, fixture 1150): `block bS; if bS
    // { break } else { loop }` — the structurer's leaf `block bS` precedes the
    // guard that holds the loop, and the `if` case below prints the trimmed
    // setup itself. Printing the leaf too ran the setup (object literal and
    // its calls) twice. The leaf is skipped here; the `if` case prints the
    // whole block if the loop then fails to lower as a `for…in`.
    for (const [i, it] of list.entries()) {
      const prev = list[i - 1];
      if (it.k === "if" && prev?.k === "block" && prev.cfgBlock === it.cfgBlock && nestedForInOf(it) !== undefined) {
        skip.add(i - 1);
        setupLeafSkipped.add(it);
      }
    }
    for (const [i, c] of list.entries()) {
      if (skip.has(i)) continue;
      const next = list[i + 1];
      const nextForm = next?.k === "loop" ? next.form : undefined;
      const init = nextForm !== undefined && (nextForm.kind === "while" || nextForm.kind === "do-while") ? nextForm.init : undefined;
      if (c.k === "block" && init !== undefined && init.cfgBlock === c.cfgBlock) {
        const head = asExprs(lowerBlock(c.cfgBlock, { from: init.from }));
        if (head !== null) {
          out.push(...lowerBlock(c.cfgBlock, { to: init.from }));
          pendingInit = head;
          continue;
        }
      }
      lowerTree(c, out);
    }
  };

  /** The instruction index a `for-in`/`for-of` setup block should be trimmed
   *  to — everything from there on (the `GetPNameList`/`IteratorBegin` and,
   *  for `for-in`, the `JmpUndefined` beside it) is enumerator plumbing with
   *  no JS value, and is dropped rather than printed. `null` when the block
   *  does not end the way the annotation says (fallback: print it whole). */
  const setupTrimPoint = (block: BlockId, kind: "for-in" | "for-of"): number | null => {
    const insns = structured.graph.blocks[block]?.block?.instructions;
    if (insns === undefined || insns.length === 0) return null;
    if (kind === "for-of") {
      const at = insns.findLastIndex((i) => i.name === "IteratorBegin");
      return at < 0 ? null : at;
    }
    return insns.length >= 2 && insns[insns.length - 2]!.name === "GetPNameList" ? insns.length - 2 : null;
  };

  const markDeadIterCloses = (form: IterForm, handlerBlock: BlockId): void => {
    const insnsOf = (b: BlockId): readonly Instruction[] => structured.graph.blocks[b]?.block?.instructions ?? [];
    const isMov = (x: Instruction): boolean => x.name === "Mov" || x.name === "MovLong";
    // The close's operand, resolved through the block's own leading `Mov`s
    // (v99 spells it `Mov r0, state ; IteratorClose r0, 0`).
    const stateOf = (insns: readonly Instruction[], ci: number): { reg: number; movs: number[] } => {
      const alias = new Map<number, { reg: number; movs: number[] }>();
      for (const [i, x] of insns.slice(0, ci).entries()) {
        if (!isMov(x)) continue;
        const d = x.operands[0]!.value;
        const src = x.operands[1]!.value;
        const via = alias.get(src);
        alias.set(d, via === undefined ? { reg: src, movs: [i] } : { reg: via.reg, movs: [...via.movs, i] });
      }
      const raw = insns[ci]!.operands[0]!.value;
      return alias.get(raw) ?? { reg: raw, movs: [] };
    };
    const hi = insnsOf(handlerBlock);
    const hci = hi.findIndex((x) => x.name === "IteratorClose");
    if (hci < 0) return;
    const state = stateOf(hi, hci).reg;
    const folded = new Set([...insnsOf(form.setup), ...insnsOf(form.cond)].filter((x) => x.name === "IteratorBegin" || x.name === "IteratorNext"));
    if (fn.instructions.some((x) => writtenRegisters(x).includes(state) && !folded.has(x))) return;
    for (const [bid, aug] of structured.graph.blocks.entries()) {
      const insns = aug?.block?.instructions;
      if (insns === undefined || bid === handlerBlock) continue;
      for (const [ci, x] of insns.entries()) {
        if (x.name !== "IteratorClose" || x.operands[1]?.value !== 0) continue;
        const r = stateOf(insns, ci);
        if (r.reg !== state) continue;
        const skip = deadIterCloses.get(bid) ?? new Set<number>();
        skip.add(ci);
        // A `Mov` aliasing the state for this close goes too when its
        // destination is dead: overwritten, or the frame ends, before any read.
        for (const m of r.movs) {
          const d = insns[m]!.operands[0]!.value;
          let dead = false;
          for (let j = m + 1; j < insns.length; j++) {
            const y = insns[j]!;
            if (j === ci) continue;
            if (y.operands.some((o, k) => o.role === "reg" && o.value === d && (k > 0 || !writtenRegisters(y).includes(d)))) break;
            if (writtenRegisters(y).includes(d) && (isMov(y) || /^LoadConst/.test(y.name))) { dead = true; break; }
            if (y.name === "Ret" || y.name === "Throw") { dead = true; break; }
            if (!isMov(y) && !/^LoadConst/.test(y.name)) break;
          }
          if (dead) skip.add(m);
        }
        deadIterCloses.set(bid, skip);
      }
    }
  };

  const lowerTree = (node: IrStmt, out: Stmt[]): void => {
    switch (node.k) {
      case "block": {
        const to = trims.get(node.cfgBlock);
        const from = fromTrims.get(node.cfgBlock);
        const skip = dropInsns.get(node.cfgBlock);
        const range = to === undefined && from === undefined && skip === undefined ? undefined : { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }), ...(skip === undefined ? {} : { skip }) };
        out.push(...lowerBlock(node.cfgBlock, range));
        return;
      }
      case "seq":
        lowerItems(node.body, out);
        return;
      case "labeled": {
        // spec 21 for-of: a merge-point cleanup wrapper. Every `break` to it
        // belonged to a synthesized `try` whose handler this rung is deleting,
        // so the wrapper has no remaining use and prints as its body alone.
        if (dropLabels.has(node.label)) {
          lowerTree(node.body, out);
          return;
        }
        const body: Stmt[] = [];
        lowerTree(node.body, body);
        out.push({ k: "labeled", label: labelName(node.label), body });
        return;
      }
      case "loop": {
        const init = pendingInit;
        pendingInit = null;
        const form = node.form;
        if (form !== undefined && isIterForm(form) && lowerIterLoop(node, form, out)) return;
        if (form !== undefined && !isIterForm(form) && lowerFormedLoop(node, form, init, out)) return;
        // review M5-pass-1 F3: `lowerItems` already trimmed the preceding block
        // to `{ to: init.from }` on the assumption the loop would print as a
        // `for`. On this false path it did not, so the tail slice `init` was
        // captured but never emitted anywhere — print it here, in the same spot
        // it held in the original block, or it silently disappears.
        if (init !== null) out.push({ k: "expr", expr: init });
        const body: Stmt[] = [];
        lowerTree(node.body, body);
        out.push({ k: "while", label: labelOf(node.label), body });
        return;
      }
      case "if": {
        // spec 04 section 10 (R3g): `fcall-diamond` proved the other arm is the
        // same call, so only this one prints, and the test with it.
        if (node.keepOnly !== undefined) {
          lowerTree(node[node.keepOnly], out);
          return;
        }
        // spec 21 §3 item 3 / for-in's §2.1 shape: the Ramsey structurer
        // usually sinks a for-in loop into one arm of the "still enumerable"
        // guard, fusing "block bS; if bS {...}" into this one node. When that
        // guard is exactly `form.setup` for the loop it holds, print the
        // trimmed setup block, the for-in statement itself, and then the
        // other arm (the outer exit, `break L0` in every measured shape) —
        // never the `if` around it.
        const iterLoop = nestedForInOf(node);
        const leafSkipped = setupLeafSkipped.has(node);
        if (iterLoop !== undefined) {
          const to = setupTrimPoint(node.cfgBlock, "for-in");
          if (to !== null) {
            const pre = lowerBlock(node.cfgBlock, { to });
            const loopOut: Stmt[] = [];
            if (lowerIterLoop(iterLoop as IrStmt & { k: "loop" }, iterLoop.form as IterForm, loopOut)) {
              out.push(...pre, ...loopOut);
              lowerTree(iterLoop === soleOf(node.then) ? node.else : node.then, out);
              return;
            }
            if (!leafSkipped) out.push(...pre);
          }
        }
        if (leafSkipped) out.push(...lowerBlock(node.cfgBlock));
        const then: Stmt[] = [];
        const els: Stmt[] = [];
        lowerTree(node.then, then);
        lowerTree(node.else, els);
        // spec 09 F11: carry if-chain's `elseIf` annotation through to the AST
        // (only when set, so the `--passes=none` AST is byte-identical).
        out.push(withOrigin({ k: "if", test: conditionOf(node.cfgBlock), then, else: els, ...(node.elseIf === true ? { elseIf: true } : {}) } as Stmt, terminatorOrigin(node.cfgBlock, isConditionalJump)));
        return;
      }
      case "break":
        out.push({ k: "break", label: labelOf(node.label) });
        return;
      case "continue":
        out.push({ k: "continue", label: labelOf(node.label) });
        return;
      case "return":
        out.push(...lowerBlock(node.cfgBlock));
        // spec 30 case B: this exit's transfer *is* the finalizer's, printed
        // once inside `finally { }`.
        if (dropExitTransfer.has(node.cfgBlock)) return;
        out.push(withOrigin({ k: "return", arg: isOpcodeGeneratorBody ? { k: "array", elements: [returnValueOf(node.cfgBlock), id(GEN_DONE)] } : returnValueOf(node.cfgBlock) } as Stmt, terminatorOrigin(node.cfgBlock, isRet)));
        return;
      case "throw":
        // spec 21 for-of, merge-point shape: the shared `Catch rX ;
        // IteratorClose state, 1 ; Throw rX` cleanup sits as a *sibling* of
        // the wrapper rather than as either `try`'s own handler. It is the
        // same statement `dropTryHandlers` deletes in the ordinary shape.
        if (dropTryHandlers.has(node.cfgBlock)) return;
        out.push(...lowerBlock(node.cfgBlock));
        // spec 30 case A: the compiler's `Throw <catchRegister>` rethrow at the
        // end of the handler-side finalizer copy, implied by JS `finally`.
        if (dropExitTransfer.has(node.cfgBlock)) return;
        out.push(withOrigin({ k: "throw", arg: throwValueOf(node.cfgBlock) } as Stmt, terminatorOrigin(node.cfgBlock, isThrow)));
        return;
      case "unreachable":
        // EM-08: never an empty statement. The Hermes opcode traps, and a silent
        // fallthrough would change behaviour.
        out.push({ k: "throw", arg: { k: "new", callee: id("Error"), args: [lit('"hbc2js: unreachable"')] } });
        return;
      case "setState":
        out.push(assign(id(stateVar(node.variable.id)), num(node.value)));
        return;
      case "switch": {
        out.push(...lowerBlock(node.cfgBlock));
        const cases = node.cases.map((arm) => {
          const body: Stmt[] = [];
          lowerTree(arm.body, body);
          // F12 (spec 10 §5): an arm `switch-raise` marked as falling through
          // keeps falling — no appended `break;`. Unset everywhere under
          // `--passes=none`, so the baseline stays byte-identical (PL-05).
          if (arm.fallThrough !== true) body.push({ k: "break", label: null });
          return { test: armTest(arm), body };
        });
        const dflt: Stmt[] = [];
        lowerTree(node.default, dflt);
        dflt.push({ k: "break", label: null });
        out.push(withOrigin({ k: "switch", disc: scrutineeOf(node), cases: [...cases, { test: null, body: dflt }] } as Stmt, terminatorOrigin(node.cfgBlock, isSwitch)));
        return;
      }
      case "try": {
        // spec 30 section 3.2: `finally-dedup` proved this region's handler is
        // one of k copies of a source `finally` body. Print the handler-side
        // copy once as `finally { ... }`, suppress the other copies where they
        // sit, and print no `catch` clause at all -- the synthesized handler
        // *is* the finalizer.
        const fin = node.finalizer;
        if (fin !== undefined) {
          for (const c of fin.copies) {
            const skip = new Set<number>();
            for (let i = c.from; i < c.to; i++) if (c.retained?.includes(i) !== true) skip.add(i);
            finallySkips.set(c.cfgBlock, skip);
            if (!fin.handlerIsRethrowOnly) dropExitTransfer.add(c.cfgBlock);
          }
          const hlen = structured.graph.blocks[fin.source.cfgBlock]?.block?.instructions.length ?? 0;
          const hskip = new Set<number>();
          for (let i = 0; i < fin.source.from; i++) hskip.add(i);
          for (let i = fin.source.to; i < hlen; i++) hskip.add(i);
          finallySkips.set(fin.source.cfgBlock, hskip);
          if (fin.handlerIsRethrowOnly) dropExitTransfer.add(fin.source.cfgBlock);
          const foldedBlock: Stmt[] = [];
          lowerTree(node.body, foldedBlock);
          const finalizer: Stmt[] = [];
          lowerTree(node.handler, finalizer);
          out.push({ k: "try", block: foldedBlock, param: null, handler: [], hasCatch: false, finalizer });
          return;
        }
        // spec 21 §3 item 3: a for-of's synthesized cleanup try — its handler
        // is exactly the abrupt `IteratorClose` block `lowerIterLoop` already
        // recorded — prints as its body alone, no `try`/`catch` at all.
        const handlerBlock = soleBlockOf(node.handler);
        if (handlerBlock !== null && dropTryHandlers.has(handlerBlock)) {
          lowerTree(node.body, out);
          return;
        }
        if (node.handler.k === "break" && dropLabels.has(node.handler.label)) {
          lowerTree(node.body, out);
          return;
        }
        const block: Stmt[] = [];
        lowerTree(node.body, block);
        const handler: Stmt[] = [];
        const excParam = excName(node.region);
        const range = tryPlan.guard.get(node.region);
        if (range !== undefined) {
          // The try's lexical extent is wider than the region's byte range
          // (src/structure/augment.ts explains why it has to be). Rethrow unless
          // the block that actually threw was inside the region, which makes the
          // over-reach unobservable.
          handler.push({
            k: "if",
            test: un("!", { k: "logical", op: "&&", left: bin(">=", id(PC_VAR), num(range[0])), right: bin("<=", id(PC_VAR), num(range[1])) }),
            then: [{ k: "throw", arg: id(excParam) }],
            else: [],
          });
        }
        // F22-2: a guard's `throw _excN` reads the binding regardless of
        // `shape.bindsExc`, so a guarded handler always keeps it. Otherwise
        // try-shape's `bindsExc: false` means no instruction in the handler
        // reads `catchRegister`, so neither the copy nor the surface binding
        // is needed.
        const needsBinding = range !== undefined || node.shape?.bindsExc !== false;
        if (needsBinding) handler.push(assign(id(EXC_VALUE), id(excParam)));
        lowerTree(node.handler, handler);
        // Sweep 2026-11-26 (:copy): without the binding the exception is dead
        // (try-shape proved `catchRegister` unread in and after the handler), so
        // the `Catch rX` lowering `rX = __exc` is a dead copy of a never-written
        // `__exc`; drop it rather than print an unwritten read.
        if (!needsBinding) {
          const i = handler.findIndex((s) => s.k === "expr" && s.expr.k === "assign" && s.expr.value.k === "ident" && s.expr.value.name === EXC_VALUE);
          if (i >= 0) handler.splice(i, 1);
        }
        if (range !== undefined) {
          // A deep nest of guarded regions prints as one try (src/emit/try-ladder.ts).
          out.push(guardedTry(block, excParam, { k: "logical", op: "&&", left: bin(">=", id(PC_VAR), num(range[0])), right: bin("<=", id(PC_VAR), num(range[1])) }, handler.slice(1)));
          return;
        }
        out.push({ k: "try", block, param: needsBinding ? excParam : null, handler });
        return;
      }
    }
  };

  const body: Stmt[] = [];
  lowerTree(structured.root, body);

  // --- shell (§9) -----------------------------------------------------------
  const prologue: Stmt[] = [];
  if (header.flags.strictMode) prologue.push({ k: "directive", text: "use strict" });
  if (isOpcodeGeneratorBody) {
    prologue.push({ k: "init", kind: "var", name: "__this", value: { k: "this" } });
    prologue.push({ k: "init", kind: "var", name: "__args", value: { k: "argumentsObject" } });
  }
  const registers: string[] = [];
  for (let i = 0; i < frameSize; i++) registers.push(reg(i));
  if (registers.length > 0) prologue.push({ k: "decl", kind: "let", names: registers });
  if (declaredEnvSlots.length > 0) prologue.push({ k: "decl", kind: "let", names: [...declaredEnvSlots] });
  if (needScratch) prologue.push({ k: "decl", kind: "let", names: [SCRATCH] });
  if (cfg.regions.length > 0) prologue.push({ k: "decl", kind: "let", names: [EXC_VALUE] });
  if (tryPlan.needsPc) prologue.push({ k: "init", kind: "let", name: PC_VAR, value: num(-1) });
  for (const v of structured.dispatchVars) prologue.push({ k: "init", kind: "let", name: stateVar(v.id), value: num(-1) });
  if (isOpcodeGeneratorBody) {
    prologue.push({ k: "init", kind: "let", name: GEN_STATE, value: num(0) });
    prologue.push({ k: "init", kind: "let", name: GEN_DONE, value: lit("false") });
  }
  prologue.push(...input.children);

  const name = input.emitName ?? fnName(fn.index);
  // EM-07: the whole file is pure ASCII, comments included — a function name
  // can legitimately contain any code unit.
  const label: Stmt = { k: "comment", text: `fn#${fn.index} ${quote(fn.name)}${isGlobal ? " (global)" : ""}` };
  // H3: an independently gated second header line, never merged into the
  // provenance comment above (that one is off by `provenanceComments`; this
  // one is off by default until a caller opts in via `returnAnnotation`).
  const headerStmts: Stmt[] = input.returnAnnotation !== undefined ? [label, { k: "comment", text: input.returnAnnotation }] : [label];

  if (isOpcodeGeneratorBody) {
    // `sameFrame: true` (docs/BUGS.md `E_UNBOUND_IDENT` `r3`/`r15` family):
    // this closure is not a separate Hermes function — it is `_fn${fn.index}`
    // itself, re-entered on every resume — so it shares `prologue`'s register
    // decl rather than owning its own. `src/passes/ast.ts`'s `countUses` must
    // never treat it as a register-frame boundary.
    return { k: "func", name, params, body: [...headerStmts, ...prologue, { k: "return", arg: { k: "func", name: null, params: [p("__sent"), p("__isReturn"), p("__isThrow")], body, sameFrame: true } }] };
  }
  const iifeInput = {
    header: [...headerStmts, ...prologue],
    body,
    ownedEnvSlots: declaredEnvSlots,
    envParent: envParentMap(input.envGraph),
    movableChild: (childName: string) => movableChild(input.envGraph, fn.index, childName),
  };
  // Spec 27 section 10: an environment created at offset 0 is the function's
  // own scope -- unless the function has none and starts with an inlined
  // callee (fixture 79). Both readings are guard-checked and so sound; take
  // the own-scope reading only when it reconstructs strictly more wrappers.
  let rebuilt = reconstructIifes(iifeInput);
  const ownEnv = ownEnvOf(input.envGraph, fn.index);
  if (ownEnv !== undefined && declaredEnvSlots.length > 0) {
    const asOwn = reconstructIifes({ ...iifeInput, ownEnv });
    if (asOwn.wrapped.length > rebuilt.wrapped.length) rebuilt = asOwn;
  }
  // One summary line per function, like F24-5's `W_NO_CAPTURE_HOSTED`: spec 27
  // wrapping (or refusing to wrap) is a placement statement, not a problem, and
  // it exists so the counts stay observable on a large bundle.
  if (rebuilt.wrapped.length > 0) {
    input.diagnostic({ severity: "info", code: "W_IIFE_RECONSTRUCTED", message: `fn#${fn.index}: reconstructed ${rebuilt.wrapped.length} inlined IIFE(s) (spec 27)`, context: { functionIndex: fn.index, count: rebuilt.wrapped.length } });
  }
  if (rebuilt.refusals.length > 0) {
    const byReason = new Map<string, number>();
    for (const r of rebuilt.refusals) {
      const key = r.detail === undefined ? r.reason : `${r.reason} [${r.detail}]`;
      byReason.set(key, (byReason.get(key) ?? 0) + 1);
    }
    const reasons = [...byReason.entries()].sort((a, b) => b[1] - a[1]).map(([reason, count]) => `${reason} x${count}`).join(", ");
    input.diagnostic({ severity: "info", code: "W_IIFE_REFUSED", message: `fn#${fn.index}: left ${rebuilt.refusals.length} sibling environment(s) flat (spec 27): ${reasons}`, context: { functionIndex: fn.index, count: rebuilt.refusals.length, reason: reasons } });
  }
  return { k: "func", name, params, body: rebuilt.stmts };
}

/**
 * Spec 27: only a function created exactly once, here, by a `Create*Closure`
 * of this body may travel into a reconstructed IIFE. Anything else is HOSTED
 * (an orphan, or a per-creation-context copy) and is named from another
 * function, which the wrapper would hide.
 */
function movableChild(envGraph: EnvGraph, functionIndex: number, childName: string): boolean {
  const m = /^_fn(\d+)$/.exec(childName);
  if (m === null) return false;
  const child = Number(m[1]);
  const sites = envGraph.closureCreationSites.get(child);
  if (sites === undefined || sites.size !== 1) return false;
  for (const key of sites.keys()) if (key.slice(0, key.indexOf(":")) !== String(functionIndex)) return false;
  return true;
}

/**
 * Spec 27 section 10: the environment `functionIndex` creates for itself --
 * hermesc emits a function's own `CreateFunctionEnvironment` as its first
 * instruction, and an inlined callee's later, where the call was. Undefined
 * when the function has no own environment (every one it owns is inlined).
 */
function ownEnvOf(envGraph: EnvGraph, functionIndex: number): number | undefined {
  for (const node of envGraph.nodes) {
    if (node.ownerFunction === functionIndex && node.createOffset === 0 && node.createOpcode === "CreateFunctionEnvironment") return node.id;
  }
  return undefined;
}

/** env id -> parent env id, for spec 27's "parent of a sibling" guard. */
const ENV_PARENT = new WeakMap<EnvGraph, Map<number, number | null>>();
function envParentMap(envGraph: EnvGraph): Map<number, number | null> {
  // Computed once per env graph, not once per emitted function (read-only).
  const cached = ENV_PARENT.get(envGraph);
  if (cached !== undefined) return cached;
  const out = new Map<number, number | null>();
  for (const node of envGraph.nodes) out.set(node.id, node.parent);
  ENV_PARENT.set(envGraph, out);
  return out;
}

/**
 * Which function declares each environment's slot variables.
 *
 * Normally that is the function whose body ran the `Create*Environment` — but
 * an environment whose *reference* is stored into a slot of another environment
 * outlives the call that created it, and must be declared where that longer-lived
 * environment lives. This is not a nicety: a v>=97 lowered generator body creates
 * its locals' environment on the first resume and stores it into the wrapper's
 * environment (`23-generator-basic` v99 function #3, `CreateTopLevelEnvironment
 * r8, 1` / `StoreToEnvironment r1, 0, r8`). Declaring those slots in the body
 * would reset them on every `.next()`, which is exactly the "generator forgets
 * its state after one iteration" failure.
 */
export function envDeclaringFunction(envGraph: EnvGraph, isAncestor: (candidate: number, of: number) => boolean): Map<number, number> {
  const holderOf = new Map<number, number>(); // env -> the env whose slot holds it
  for (const [key, env] of envGraph.envInSlot) {
    const holder = Number(key.slice(0, key.indexOf(":")));
    if (!holderOf.has(env)) holderOf.set(env, holder);
  }
  const out = new Map<number, number>();
  for (const node of envGraph.nodes) {
    let target = node.ownerFunction;
    let cur = node.id;
    const seen = new Set<number>([cur]);
    for (;;) {
      const holder = holderOf.get(cur);
      if (holder === undefined || seen.has(holder)) break;
      seen.add(holder);
      cur = holder;
      const owner = envGraph.nodes[cur]!.ownerFunction;
      // Only ever hoist *outwards*. A slot in a more deeply nested environment
      // can hold a reference to an outer one (an ordinary parent pointer), and
      // following that would move the declaration somewhere the accessors
      // cannot see it — E_UNBOUND_IDENT.
      if (!isAncestor(owner, node.ownerFunction)) break;
      target = owner;
    }
    out.set(node.id, target);
  }
  return out;
}

/** Env slot variable names declared in `functionIndex`. */
export function ownedEnvSlots(envGraph: EnvGraph, functionIndex: number, declaringFunction: ReadonlyMap<number, number>): string[] {
  const out: string[] = [];
  for (const node of envGraph.nodes) {
    if ((declaringFunction.get(node.id) ?? node.ownerFunction) !== functionIndex) continue;
    let maxSlot = node.size - 1;
    for (const s of envGraph.slots) if (s.env === node.id && s.slot > maxSlot) maxSlot = s.slot;
    for (let i = 0; i <= maxSlot; i++) out.push(envSlot(node.id, i));
  }
  return out;
}

/** Unused, but kept so the module's public surface matches spec 05 §2. */
export const _unusedHelpers = { call, prop };

/**
 * Spec 27 section 13 paramenv fold precondition: the entry store at
 * `(fnIndex, storeOffset)` is the ONLY write to `(own, slot)` anywhere, so the
 * parameter can be named by the slot. Writes through a closure environment view
 * (spec 03 section 6.2) are not in the slot's `accesses`; one of those makes the
 * slot diverge from the parameter, so it refuses the fold.
 */
export function paramSlotFoldAllowed(graph: Pick<EnvGraph, "slot" | "envViewStores">, fnIndex: number, own: number, slot: number, storeOffset: number): boolean {
  const s = graph.slot(own, slot);
  if (s === undefined || s.strategy !== "lexical") return false;
  if (graph.envViewStores.has(`${own}:${slot}`)) return false;
  const stores = s.accesses.filter((a) => a.kind === "store");
  return stores.length === 1 && stores[0]!.functionIndex === fnIndex && stores[0]!.offset === storeOffset;
}

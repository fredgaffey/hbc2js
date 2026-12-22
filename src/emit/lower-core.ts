// docs/specs/05-emitter.md §4–§7 — lowering base layer: the LoweringContext
// seam, operand/register accessors, opcode sets shared by every family, and
// the expression builders lowering emits through. Imports no other lower*.ts.
import { ErrorCode, Hbc2jsError } from "../errors.ts";
import type { Instruction, Operand } from "../disasm/decode.ts";
import type { EnvViewOp, FunctionCfg } from "../cfg/types.ts";
import type { Diagnostic } from "../errors.ts";
import type { HbcModule } from "../parse/types.ts";
import type { BuiltinTable, TypeOfIsTable } from "../tables/types.ts";
import type { Expr, Stmt } from "./ast.ts";
import { assign, bin, call, id, lit, member, UNDEF } from "./ast.ts";
import type { LiteralTables } from "./literals.ts";
import { isSafePropertyName, quote, reg } from "./names.ts";

/** The module tables lowering reads: the literal tables (src/emit/literals.ts)
 *  plus the shape table. */
export type LoweringTables = LiteralTables & Pick<HbcModule, "shapes">;

/**
 * Everything `lowerInstruction` and its private helpers read about the function
 * being lowered (docs/specs/05-emitter.md §4). Closed on purpose: no module
 * analysis, no env graph, only the answers function.ts precomputes from them.
 * `FunctionEmitter` (function.ts) is the production implementation; the
 * `lowerAsm` test harness (tests/support/lower-asm.ts) is the other one.
 * Lowering writes only to its `out` array and the three effects below.
 */
export interface LoweringContext {
  // --- identity, read by errors and literal diagnostics
  readonly fn: {
    readonly index: number;
    /** The whole function, for register-writer facts (`regWrittenOnlyBy`,
     *  `isLiteralUndefinedReg`, `readsGlobalObject`, `envHandleMovedAsValue`). */
    readonly instructions: readonly Instruction[];
    readonly header: { readonly flags: { readonly strictMode: boolean } };
  };
  readonly version: number;
  readonly mod: LoweringTables;
  readonly builtins: BuiltinTable;
  /** `slotLiveAfter` only. */
  readonly cfg: Pick<FunctionCfg, "blocks" | "exceptionSuccs">;
  /** The module's `TypeOfIs` mask table, looked up once per function. */
  readonly typeOfIsTable: TypeOfIsTable | null;
  // --- frame
  readonly argBase: number;
  readonly thisExpr: Expr;
  readonly argsExpr: Expr;
  readonly newTargetExpr: Expr;
  /** True when the function contains a `ReifyArguments*` (docs/BUGS.md
   *  `arity/arguments-aliasing`). */
  readonly argumentsReified: boolean;
  /** Spec 27 section 13: offsets of the entry `StoreToEnvironment`s a
   *  slot-named parameter replaces (lowered to nothing). */
  readonly paramSlotStores: ReadonlySet<number>;
  paramExpr(index: number): Expr;
  // --- effects (the only writes lowering makes outside `out`)
  useHelper(name: string): void;
  /** A `defineAssign` own define was lowered (findings row 18): `emitOne`
   *  then checks whether one survives the passes and needs `__hbc_defineOwn`. */
  noteOwnDefine?(): void;
  needScratch(): void;
  diagnostic(d: Diagnostic): void;
  // --- answers function.ts precomputes from the env graph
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
   *  function `functionIndex`: `_fn<n>` normally, `_fn<n>__c<i>` for a
   *  per-creation-context copy. */
  closureName(functionIndex: number, offset: number): string;
  /** The env node created at `offset`, when its slots are declared inline. */
  loopLocalSlotsAt(offset: number): readonly string[] | undefined;
  /** The function body to inline at a `CreateClosure` of `functionIndex`. */
  inlineClosure(functionIndex: number): Stmt | undefined;
  shapeKeyFor(register: number, slot: number, offset: number): string;
  suspendStateFor(offset: number): number;
}

export const R = (n: number): Expr => id(reg(n));

export function opnd(insn: Instruction, i: number): Operand {
  const o = insn.operands[i];
  if (o === undefined) throw new Hbc2jsError(ErrorCode.E_INTERNAL, `${insn.name}: missing operand ${i}`, { offset: insn.offset, section: "emit/lower" });
  return o;
}
export const V = (insn: Instruction, i: number): number => opnd(insn, i).value;
export const RG = (insn: Instruction, i: number): Expr => R(V(insn, i));

/** Property access: `o.name` when the text is a safe identifier, else `o["…"]`. */
export function prop(obj: Expr, name: string): Expr {
  return isSafePropertyName(name) ? member(obj, lit(name), false) : member(obj, lit(quote(name)), true);
}

/**
 * The object a lazy `GetArguments*` read must go through. Operand
 * `lazyOperand` is the function's lazy-arguments register: `undefined` until a
 * `ReifyArguments*` materialises the object into it, the object itself after.
 * A function that never reifies can only ever read the frame, so it keeps the
 * plain `arguments` form; one that does routes through `__hbc_argsLive` so a
 * write made through the reified object is visible to the later lazy reads,
 * exactly as the real VM does (docs/BUGS.md `arity/arguments-aliasing`,
 * fixture 69-arguments-reify-readback).
 */
export function argsSource(f: LoweringContext, insn: Instruction, lazyOperand: number): Expr {
  if (!f.argumentsReified) return f.argsExpr;
  f.useHelper("__hbc_argsLive");
  return call(id("__hbc_argsLive"), [RG(insn, lazyOperand), f.argsExpr]);
}

/** Opcodes with no observable effect: caches, profiling, debugger hooks. */
export const NO_OP: ReadonlySet<string> = new Set(["CacheNewObject", "ProfilePoint", "Debugger", "AsyncBreakCheck", "StartGenerator", "Unreachable"]);

/**
 * Handled by the structurer's tree, never by the per-instruction path: the
 * condition of a conditional jump becomes the `if` node's test, a switch's
 * scrutinee becomes the `switch` node's discriminant, and `Ret`/`Throw` become
 * the `return`/`throw` leaves. `SaveGenerator` decodes as a conditional jump
 * (one Addr operand) but is a real instruction with a real lowering, so it is
 * excluded here.
 */
export function isTreeTerminator(insn: Instruction): boolean {
  if (insn.name === "SaveGenerator" || insn.name === "SaveGeneratorLong") return false;
  switch (insn.kind) {
    case "jump":
    case "condJump":
    case "switch":
    case "return":
    case "throw":
    case "unreachable":
      return true;
    default:
      return false;
  }
}

export const GETBYID = /^(Try)?GetById(Short|Long)?$/;
export const PUTBYID = /^(Try)?PutById(Loose|Strict)?(Long)?$/;
export const DELBYID = /^DelById(Loose|Strict)?(Long)?$/;

// What an opcode family (lower-values.ts, lower-props.ts, …) returns for an
// opcode that is not its own: lowerInstruction then tries the next family.
export const UNHANDLED: unique symbol = Symbol("unhandled");

// Per-instruction helpers of `lowerInstruction`, hoisted to module level so
// lowering allocates no closures per instruction.
export function failAt(f: LoweringContext, insn: Instruction, msg: string): never {
  throw new Hbc2jsError(ErrorCode.E_EMIT_UNSUPPORTED, msg, { functionIndex: f.fn.index, offset: insn.offset, section: "emit/lower" });
}
export function setReg(out: Stmt[], dst: number, value: Expr): void {
  out.push(assign(R(dst), value));
}

export function coerceThis(v: Expr): Expr {
  // "Primitives are boxed, null/undefined produce the global object."
  return { k: "cond", test: { k: "logical", op: "||", left: bin("===", v, lit("null")), right: bin("===", v, UNDEF) }, then: id("globalThis"), else: call(id("Object"), [v]) };
}

/** §7.4 — `Reflect.apply`, never `.bind` (PRIOR-ART §1.2 defect 4, EM-04). */
export function applyCall(callee: Expr, args: readonly Expr[]): Expr {
  return call(prop(id("Reflect"), "apply"), [callee, args[0] ?? UNDEF, { k: "array", elements: args.slice(1) }]);
}

export function defineProperty(obj: Expr, key: Expr, entries: readonly { key: string; value: Expr }[], enumerable: boolean, configurable = true): Stmt {
  const props = entries.map((e) => ({ key: e.key, computed: false, value: e.value }));
  props.push({ key: "enumerable", computed: false, value: lit(enumerable ? "true" : "false") });
  props.push({ key: "configurable", computed: false, value: lit(configurable ? "true" : "false") });
  return { k: "expr", expr: call(prop(id("Object"), "defineProperty"), [obj, key, { k: "object", props }]) };
}

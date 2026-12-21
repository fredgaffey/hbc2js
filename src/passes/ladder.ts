// src/passes/ladder.ts: THE pass ladder (docs/specs/07-pass-ladder.md §2.3,
// docs/specs/passes/00-LADDER.md). Order = run order. One entry per rung.
// Moving an entry is an ordering decision: say why in `why` and in the commit.
//
// A pass object (`src/passes/<rung>/index.ts`) says only what the rung does;
// where it runs (position, after/before, version gate, opt-in, rerun) is said
// only here. registry.ts derives REGISTRY from LADDER.
//
// Rules not written per entry:
// - every stage-B rung runs after `expr-rebuild` (PL-11; injected by
//   `enabledPasses`);
// - stage A before stage B (checked by `stageA`/`stageB`, below);
// - D23: every stage-B structure-recovery rung (`expr-rebuild` ...
//   `label-clean-late`, incl. `jsx-recover`) runs before every renaming rung
//   (`fn-naming`, `reg-split`, `var-naming`), so a renaming rung sees the final
//   shape and a structure rung sees registers with their bytecode identity.
//
// Adding a rung: its directory + one entry here + `UPDATE_PASS_ORDER=1` for
// tests/gate/passes/pass-order.expected + a 00-LADDER.md bullet.
import type { LayoutClass } from "../parse/types.ts";
import type { Stmt } from "../structure/ir.ts";
import type { Stmt as AstStmt } from "../emit/ast.ts";
import type { Pass, Stage, VersionGate } from "./types.ts";
import { argumentsForm } from "./arguments-form/index.ts";
import { arrayLiteral } from "./array-literal/index.ts";
import { asyncRecovery } from "./async-recovery/index.ts";
import { babelAsync } from "./babel-async/index.ts";
import { callShape } from "./call-shape/index.ts";
import { classRecover } from "./class-recover/index.ts";
import { closureInline } from "./closure-inline/index.ts";
import { closureNaming } from "./closure-naming/index.ts";
import { ctorThis } from "./ctor-this/index.ts";
import { defaultParams } from "./default-params/index.ts";
import { destructure } from "./destructure/index.ts";
import { exprRebuild } from "./expr-rebuild/index.ts";
import { fcallDiamond } from "./fcall-diamond/index.ts";
import { finallyDedup } from "./finally-dedup/index.ts";
import { fnNaming } from "./fn-naming/index.ts";
import { forHeader } from "./for-header/index.ts";
import { forIn } from "./for-in/index.ts";
import { forOf } from "./for-of/index.ts";
import { globalAccess } from "./global-access/index.ts";
import { globalthisDeadStore } from "./globalthis-dead-store/index.ts";
import { hermesInternalDeadStore } from "./hermes-internal-dead-store/index.ts";
import { ifChain } from "./if-chain/index.ts";
import { globalVarRead } from "./global-var-read/index.ts";
import { singleUseInline } from "./single-use-inline/index.ts";
import { inlineNew } from "./inline-new/index.ts";
import { jsxRecover } from "./jsx-recover/index.ts";
import { labelClean } from "./label-clean/index.ts";
import { labelCleanLate } from "./label-clean-late/index.ts";
import { literalForms } from "./literal-forms/index.ts";
import { loopCond } from "./loop-cond/index.ts";
import { methodRead } from "./method-read/index.ts";
import { objectLiteral } from "./object-literal/index.ts";
import { objectLiteralArg } from "./object-literal-arg/index.ts";
import { optionalChain } from "./optional-chain/index.ts";
import { privateFields } from "./private-fields/index.ts";
import { publicFields } from "./public-fields/index.ts";
import { regSplit } from "./reg-split/index.ts";
import { spreadRest } from "./spread-rest/index.ts";
import { superCall } from "./super-call/index.ts";
import { switchChain } from "./switch-chain/index.ts";
import { switchRaise } from "./switch-raise/index.ts";
import { templateLiteral } from "./template-literal/index.ts";
import { tryClean } from "./try-clean/index.ts";
import { tryShape } from "./try-shape/index.ts";
import { tryTail } from "./try-tail/index.ts";
import { valueJoin } from "./value-join/index.ts";
import { varNaming } from "./var-naming/index.ts";
import { webDeadStore } from "./web-dead-store/index.ts";
import { yieldLoop } from "./yield-loop/index.ts";
import { yieldRecovery } from "./yield-recovery/index.ts";

export interface Rung<P extends Pass = Pass> {
  /** name, stage, targets, catalogue, match/rewrite/check, behaviour flags. */
  readonly pass: P;
  /** One line, mandatory: why the rung sits here. */
  readonly why: string;
  /** Where the rung is specified, e.g. "passes/17 §10". */
  readonly spec: string;
  readonly after?: readonly string[];
  readonly before?: readonly string[];
  /** The (version, layout) cells the rung has been measured against (F7). */
  readonly gate?: VersionGate;
  /** D20: registered but not in the default pipeline (`--jsx`). */
  readonly optIn?: true;
  /** D12a: set by `rerun()` only. */
  readonly rerunOf?: string;
}

/** A rung as written in a stage block: the pass type pins the stage's tree. */
type RungIn<P extends Pass> = Omit<Rung<P>, "rerunOf" | "pass"> & { readonly pass: P };

function block(stage: Stage, rungs: readonly Rung[]): readonly Rung[] {
  for (const r of rungs) if (r.pass.stage !== stage) throw new Error(`ladder.ts: "${r.pass.name}" (stage ${r.pass.stage}) is written in the stage-${stage} block`);
  return rungs;
}

/** Stage A: rungs over the structurer's tree IR (`Pass<Stmt>`). */
export function stageA(rungs: readonly RungIn<Pass<Stmt>>[]): readonly Rung[] {
  return block("A", rungs as readonly Rung[]);
}

/** Stage B: rungs over the JS AST (`Pass<readonly AstStmt[]>`). */
export function stageB(rungs: readonly (RungIn<Pass<readonly AstStmt[]>> | Rung)[]): readonly Rung[] {
  return block("B", rungs as readonly Rung[]);
}

/** D12a late rerun: the base rung's own match/rewrite/check under a new name.
 *  The only way to write a rerun, so the identity always holds. */
export function rerun(base: Pass<readonly AstStmt[]>, extra: Omit<Rung, "pass" | "rerunOf" | "optIn" | "gate"> & { readonly name: string; readonly targets: readonly string[] }): Rung {
  const { name, targets, ...meta } = extra;
  return { ...meta, pass: { ...(base as Pass), name, targets }, rerunOf: base.name };
}

/** Does `gate` admit (hbcVersion, layoutClass)? No gate admits everything. */
export function gateAllows(gate: VersionGate | undefined, hbcVersion: number, layoutClass: LayoutClass): boolean {
  if (gate === undefined) return true;
  if (gate.minHbc !== undefined && hbcVersion < gate.minHbc) return false;
  if (gate.maxHbc !== undefined && hbcVersion > gate.maxHbc) return false;
  if (gate.layouts !== undefined && !gate.layouts.includes(layoutClass)) return false;
  return true;
}

/** One-token rendering: `hbc>=98/E`, `hbc<=96`, `hbc>=97`. */
export function formatGate(gate: VersionGate): string {
  const range = [gate.minHbc !== undefined ? `hbc>=${gate.minHbc}` : "", gate.maxHbc !== undefined ? `hbc<=${gate.maxHbc}` : ""].filter((s) => s !== "").join(",");
  return `${range === "" ? "hbc" : range}${gate.layouts !== undefined ? `/${gate.layouts.join("|")}` : ""}`;
}

const V98_LAYOUT_E: VersionGate = { minHbc: 98, layouts: ["E"] };
const NAMING = ["fn-naming", "reg-split", "var-naming"];

export const LADDER: readonly Rung[] = [
  ...stageA([
    { pass: finallyDedup, spec: "passes/30, 00-LADDER §4.2", before: ["loop-cond"], why: "fixture 16's duplicated finalizer sits in a loop whose tail guard loop-cond would otherwise claim first" },
    { pass: fcallDiamond, spec: "passes/04 §10 R3g", after: ["finally-dedup"], before: ["loop-cond", "if-chain", "label-clean"], gate: { minHbc: 97 }, why: "collapses the v97+ f.call diamond before any structure rung sees its if" },
    { pass: loopCond, spec: "07-pass-ladder §2", why: "forms loops first: every later stage-A rung keys on a formed loop" },
    { pass: forHeader, spec: "07-pass-ladder §2", after: ["loop-cond"], why: "needs the while loop loop-cond formed" },
    { pass: forIn, spec: "passes/21", after: ["loop-cond", "for-header"], before: ["if-chain", "label-clean"], why: "annotates a formed loop; must see the else-spine before if-chain flattens it" },
    { pass: forOf, spec: "passes/21", after: ["loop-cond", "for-header"], before: ["if-chain", "label-clean"], why: "annotates a formed loop; must see the else-spine before if-chain flattens it" },
    { pass: switchRaise, spec: "passes/10 §7", after: ["loop-cond", "for-header"], why: "a compare chain in an unformed loop looks like a dispatcher; before if-chain so S2 sees the else-spine" },
    { pass: ifChain, spec: "passes/09 §7", after: ["loop-cond", "for-header"], why: "a guard if in an unformed loop is the loop's test; flattening its else first hides loop-cond's shape" },
    { pass: tryTail, spec: "passes/22 §8", after: ["finally-dedup"], before: ["try-shape"], why: "moves a try's trailing statements out before try-shape reads the protected region" },
    { pass: tryShape, spec: "passes/22 §7", after: ["finally-dedup"], before: ["label-clean"], why: "needs the deduplicated finalizer; before label-clean, which sees the final stage-A tree" },
    { pass: labelClean, spec: "passes/06 §7", after: ["loop-cond", "for-header", "if-chain", "switch-raise"], why: "last of stage A: every other stage-A rung removes label uses" },
  ]),
  ...stageB([
    { pass: exprRebuild, spec: "07-pass-ladder PL-11", why: "first of stage B: no syntactic matcher sees through one instruction per statement" },
    { pass: globalAccess, spec: "passes/03 §7", after: ["expr-rebuild"], why: "needs the member read expr-rebuild inlined into its consumer; before call-shape" },
    { pass: globalthisDeadStore, spec: "passes/03", after: ["expr-rebuild", "global-access"], before: NAMING, why: "the deadness it acts on exists only once global-access rewrote the reads" },
    { pass: callShape, spec: "passes/04 §7", after: ["expr-rebuild", "global-access"], why: "needs folded argument arrays and global-access's callee names" },
    { pass: defaultParams, spec: "passes/15 §7", after: ["expr-rebuild", "global-access", "call-shape"], why: "needs the folded guards and real callees" },
    { pass: destructure, spec: "passes/16 §7", after: ["expr-rebuild", "global-access", "call-shape", "default-params"], before: ["var-naming"], why: "owns destructuring defaults after default-params took the parameter ones" },
    { pass: spreadRest, spec: "passes/17 §7", after: ["expr-rebuild", "global-access", "call-shape", "destructure"], before: ["var-naming"], why: "a rest element is destructure's pattern tail; spec 16 §7 ownership" },
    { pass: templateLiteral, spec: "passes/14 §7", after: ["expr-rebuild", "global-access"], before: ["var-naming"], why: "deletes the template-object register, which must never have been named" },
    { pass: hermesInternalDeadStore, spec: "passes/14", after: ["expr-rebuild", "global-access", "template-literal"], before: NAMING, why: "the HermesInternal read is dead only once template-literal consumed it" },
    { pass: optionalChain, spec: "passes/18 §7", after: ["expr-rebuild", "global-access", "call-shape"], before: ["var-naming"], why: "needs real callees; its temps must not be named first" },
    { pass: objectLiteral, spec: "passes/20 §7", after: ["expr-rebuild", "global-access", "call-shape"], before: ["jsx-recover", "var-naming"], why: "jsx-recover and class-recover key on the object node it builds" },
    { pass: arrayLiteral, spec: "passes/31", after: ["expr-rebuild", "global-access", "call-shape"], before: ["jsx-recover", "var-naming"], why: "array analogue of object-literal, right after it for the same reason" },
    { pass: valueJoin, spec: "passes/33", after: ["expr-rebuild", "global-access", "call-shape", "default-params", "destructure", "optional-chain", "array-literal"], before: ["var-naming"], why: "||/&&/?: joins, after every narrower labelled-block idiom claimed its sites" },
    { pass: yieldRecovery, spec: "passes/25 §1.7", after: ["expr-rebuild", "global-access", "call-shape"], before: NAMING, why: "acyclic generator state machine, on folded expressions, before renaming" },
    { pass: yieldLoop, spec: "passes/29", after: ["expr-rebuild", "global-access", "call-shape", "yield-recovery"], before: ["async-recovery", ...NAMING], gate: { maxHbc: 96 }, why: "cyclic form of yield-recovery; async-recovery's R-A4 asks whether the generator was recovered" },
    { pass: babelAsync, spec: "passes/34", after: ["expr-rebuild", "global-access", "call-shape", "yield-recovery", "yield-loop"], before: ["async-recovery", ...NAMING], why: "Babel asyncToGenerator once the wrapped generator is a function*, before the native-driver rung" },
    { pass: asyncRecovery, spec: "passes/25", after: ["expr-rebuild", "global-access", "call-shape", "yield-recovery"], before: NAMING, why: "wraps a generator the yield rungs already recovered" },
    { pass: switchChain, spec: "passes/10 S2", after: ["expr-rebuild", "value-join", "yield-recovery", "yield-loop", "async-recovery"], before: NAMING, why: "compare-chain switch on the AST, after the generator rungs, before every renaming rung" },
    { pass: argumentsForm, spec: "passes/23 §2", after: ["expr-rebuild", "spread-rest"], before: NAMING, why: "surface rung on emitter output; needs spread-rest's folded arguments" },
    { pass: literalForms, spec: "passes/23 §2", after: ["expr-rebuild"], before: NAMING, why: "surface rung after every shape-changing rung, before renaming" },
    { pass: tryClean, spec: "passes/22 §7", after: ["expr-rebuild"], before: NAMING, why: "surface rung after every shape-changing rung, before renaming" },
    { pass: classRecover, spec: "passes/24 §2", after: ["expr-rebuild", "global-access", "call-shape", "object-literal"], before: NAMING, gate: V98_LAYOUT_E, why: "its descriptor argument must already be an object node; needs bytecode register identity (D23)" },
    rerun(spreadRest, {
      name: "spread-rest-class",
      targets: ["810-class-rest-params"],
      spec: "passes/17 §10",
      after: ["class-recover"],
      before: ["super-call", "ctor-this", "var-naming"],
      why: "S3 on class methods needs the class node to prove \"use strict\" redundant",
    }),
    { pass: superCall, spec: "passes/28", after: ["class-recover"], before: ["ctor-this", "private-fields", ...NAMING], gate: V98_LAYOUT_E, why: "reads the class node and the _eD_S store; ctor-this refuses a derived class outright" },
    { pass: ctorThis, spec: "passes/26", after: ["class-recover"], before: ["private-fields", ...NAMING], gate: V98_LAYOUT_E, why: "private-fields' install shape is only recognisable once the constructor's target is this" },
    { pass: inlineNew, spec: "passes/24 §9", after: ["class-recover", "super-call", "ctor-this"], before: ["private-fields", ...NAMING], gate: V98_LAYOUT_E, why: "rebuilds an inlined new C(...) against the constructor just recovered; unblocks R-PF1" },
    { pass: privateFields, spec: "docs/BUGS.md 2026-09-01 class private fields", after: ["class-recover", "ctor-this"], before: NAMING, gate: V98_LAYOUT_E, why: "needs the class node and the same register identity" },
    { pass: globalVarRead, spec: "passes/03 §9", after: ["global-access", "call-shape", "private-fields"], before: ["public-fields", "method-read", ...NAMING], why: "a declared global's GetById read becomes the bare name, after call-shape (plain callees); public-fields L3 needs initialisers free of constructor locals such as rG = globalThis" },
    { pass: singleUseInline, spec: "passes/24 §14", after: ["call-shape", "inline-new", "private-fields", "global-var-read"], before: ["public-fields", "method-read", "jsx-recover", "object-literal-arg", ...NAMING], gate: V98_LAYOUT_E, why: "a constructor register read once is folded into its read so public-fields L3 sees the value" },
    { pass: publicFields, spec: "passes/24 §13", after: ["ctor-this", "inline-new", "private-fields", "single-use-inline"], before: ["method-read", ...NAMING], gate: V98_LAYOUT_E, why: "turns the seeded Object.defineProperties(this, ...) ctor-this left back into public field declarations; after private-fields (it prepends #x members) and inline-new (it reads the seed statement)" },
    { pass: methodRead, spec: "passes/05 §7.4", after: ["object-literal", "array-literal", "private-fields"], before: ["jsx-recover", "object-literal-arg", ...NAMING], why: "re-fuses a method call once the work in between is folded into literals" },
    { pass: jsxRecover, spec: "passes/08 §7-8", after: ["expr-rebuild", "global-access", "call-shape", "default-params", "destructure", "spread-rest", "template-literal", "optional-chain"], optIn: true, why: "recognises a call shape, so last of the structure block (D23); opt-in (--jsx, D20)" },
    { pass: objectLiteralArg, spec: "passes/20 §9", after: ["object-literal", "array-literal", "private-fields", "jsx-recover"], before: NAMING, why: "inlines a literal into its call after every rung that reads the rN = {...} statement as evidence" },
    { pass: labelCleanLate, spec: "passes/06 §9", after: ["optional-chain", "destructure", "switch-chain", "babel-async", "array-literal", "try-clean", "jsx-recover", "object-literal-arg"], before: ["fn-naming", "closure-inline", "reg-split", "var-naming"], why: "last structure rung: every rung above may delete a label use" },
    { pass: fnNaming, spec: "passes/05 §7", after: ["expr-rebuild", "global-access", "jsx-recover"], why: "opens the renaming block; needs global-access's free names" },
    { pass: closureInline, spec: "passes/32", after: ["expr-rebuild", "object-literal", "class-recover", "super-call", "ctor-this", "inline-new", "private-fields", "fn-naming"], before: ["reg-split", "var-naming"], why: "after every rung that looks for a hoisted declaration and after fn-naming (the moved function keeps its name)" },
    { pass: regSplit, spec: "passes/19 §7", after: ["expr-rebuild", "call-shape", "global-access", "fn-naming", "template-literal", "default-params", "destructure", "spread-rest", "optional-chain", "jsx-recover"], before: ["var-naming"], why: "splits live ranges on the final shape, before var-naming names each web" },
    rerun(callShape, {
      name: "call-shape-late",
      targets: ["660-call-shape-late"],
      spec: "passes/04 §4 R3k",
      after: ["call-shape", "reg-split"],
      before: ["web-dead-store", "var-naming"],
      why: "the undefined-receiver census needs one live range per name",
    }),
    { pass: webDeadStore, spec: "passes/35", after: ["expr-rebuild", "template-literal", "hermes-internal-dead-store", "reg-split"], before: ["var-naming"], why: "once every register web has its own name, an effect-free store to an unread one is dead" },
    { pass: closureNaming, spec: "passes/38, 00-LADDER §5.4", after: ["fn-naming", "web-dead-store"], before: ["var-naming"], why: "after every rung that reads _eD_S spellings, before var-naming" },
    { pass: varNaming, spec: "passes/07 §8", after: ["expr-rebuild", "call-shape", "fn-naming"], why: "names the final tree with fn-naming's names in its collision set" },
  ]),
];

/** Pass directories deliberately not in the ladder (code kept, planned). */
export const UNREGISTERED: readonly { readonly dir: string; readonly why: string }[] = [
  { dir: "string-array-decode", why: "decoder core + matcher only (spec 36 §4); registered once catalogue row R20 is confirmed (spec 36 §8, PL-06)" },
  { dir: "gen-lowered", why: "spec 37: pure analysis + straight-line rebuild only; becomes a stage-B rung in its landing commit" },
];

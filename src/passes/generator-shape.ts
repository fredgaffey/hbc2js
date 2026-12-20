// docs/specs/passes/25-yield-async-recovery.md section 3 + docs/specs/passes/
// 29-yield-loop.md section 3 -- the GENERATOR-SHAPE analysis, shared by the two
// generator rungs `yield-recovery` (acyclic, `loops: false`) and `yield-loop`
// (cyclic, `loops: true`).
//
// It is FRAMEWORK, not a pass: D12a requires one directory per registered rung
// AND forbids one rung directory from importing another, so the one analysis
// the two rungs must agree on lives here and is reached through `../tree.ts`.
// Duplicating it per rung is exactly the drift D12a exists to prevent.
// docs/specs/passes/25-yield-async-recovery.md §3 — the shared analysis both
// `match` and `check` run. Pure: it reads a stub `k:"func"` statement and
// either returns the recovered `function*` body or one of §4's named refusals.
//
// The anchor is `func.sameFrame` (`src/emit/ast.ts`), the emitter's own marker
// for "the generator/async resume-dispatcher closure `emit/function.ts` returns
// from an `isOpcodeGeneratorBody` function" — set by the emitter and by nothing
// else, so a hand-written `switch (__state)` state machine in the source can
// never reach this code (R-Y1). Spec §2's F25-2 (a per-opcode `Origin` variant
// carrying the suspend/resume map) is NOT implemented: `sameFrame` plus the
// exact shim shape below is the provenance this rung uses. The consequence is
// recorded in the spec's landed note and in docs/BUGS.md.
import type { Expr, Param, Stmt } from "./ast.ts";
import { identUses, isPure, isPureStmt, isRegisterName, mapStmts, walk } from "./ast.ts";
import { checkOneStatementRewrite } from "./scoped-check.ts";
import { segLists, mapSegLists, restructureSegments } from "./restructure.ts";
import type { CheckResult, Match, PassContext } from "./types.ts";

/** §4: every refusal is a distinct counted `abandoned` reason. */
export type Refusal =
  | "no-generator-site"
  | "no-provenance"
  | "shim-shape"
  | "state-not-injective"
  | "forced-return-body"
  | "cyclic-dispatch"
  | "delegated-yield"
  | "region-mismatch"
  | "this-args-escape"
  | "sent-value-aliased"
  | "loop-shape";

/** `loops: true` is the `yield-loop` rung (docs/specs/passes/29-yield-loop.md):
 *  it accepts the cyclic dispatcher -- the inverted forced-return test, a pure
 *  entry lead ahead of the first `ResumeGenerator`, an arm threaded out of its
 *  labelled block -- and closes the back edge with `restructureSegments`.
 *  `loops: false` is spec 25's acyclic `yield-recovery`, unchanged. */
export interface RecoverOptions {
  readonly loops: boolean;
}
const ACYCLIC: RecoverOptions = { loops: false };

export interface Recovered {
  readonly ok: true;
  /** Fixture 1501: a v<=96 refused group kept a generator by the shim shell;
   *  `refusal` is the full recovery's reason, still reported. */
  readonly shellOf?: true;
  readonly refusal?: Refused;
  /** The recovered `function*` declaration, ready to replace the stub. */
  readonly fn: Stmt & { readonly k: "func" };
  /** How many suspend sites became a `yield` (the metric §5 asks for). */
  readonly yields: number;
  /** How many back edges `restructureSegments` turned into loops (0 for the
   *  acyclic form; spec 29 section 5's metric). */
  readonly loops: number;
}
export interface Refused {
  readonly ok: false;
  readonly reason: Refusal;
  readonly detail: string;
}
export type Recovery = Recovered | Refused;

const no = (reason: Refusal, detail: string): Refused => ({ ok: false, reason, detail });

type FuncStmt = Stmt & { readonly k: "func" };
type FuncExpr = Expr & { readonly k: "func" };

const PROTOCOL_PARAMS = ["__sent", "__isReturn", "__isThrow"] as const;
const RESIDUE = ["__state", "__done", "__sent", "__isReturn", "__isThrow", "__this", "__args"] as const;

const isIdent = (e: Expr, name: string): boolean => e.k === "ident" && e.name === name;
const isLit = (e: Expr, text: string): boolean => e.k === "lit" && e.text === text;

/** `<target> = <value>` as a statement. */
function asAssign(s: Stmt): { readonly target: Expr; readonly value: Expr } | null {
  return s.k === "expr" && s.expr.k === "assign" ? { target: s.expr.target, value: s.expr.value } : null;
}
/** `__pc = <n>;` — the emitted try-region program counter. Carried through
 *  every rewrite verbatim: the `catch` filters on its value (`28-async-await-error`). */
function isPcStore(s: Stmt): boolean {
  const a = asAssign(s);
  return a !== null && isIdent(a.target, "__pc") && a.value.k === "lit";
}
/** `return [<value>, __done];` — the suspend/completion tuple (§1.2). */
function tupleReturn(s: Stmt): Expr | null {
  if (s.k !== "return" || s.arg === null || s.arg.k !== "array" || s.arg.elements.length !== 2) return null;
  if (!isIdent(s.arg.elements[1]!, "__done")) return null;
  return s.arg.elements[0]!;
}

// ---------------------------------------------------------------------------
// Path keys: where in the step closure's statement tree a list sits. Two lists
// with the same key are inside exactly the same labels, loops, `try` blocks and
// branches, which is the R-Y5/R-Y7 precondition for inlining one into the other.
// ---------------------------------------------------------------------------

/** Path helpers now live in `../restructure.ts` (F25-4) so `yield-loop` and
 *  this rung agree on what a segment boundary is. */
const children = segLists;

/** Rebuild `s` with each child list replaced by `f(list, key)`. */
function mapChildren(s: Stmt, key: string, f: (list: readonly Stmt[], key: string) => readonly Stmt[]): Stmt {
  return mapSegLists(s, (list, seg) => f(list, key === "" ? seg : `${key}/${seg}`));
}

// ---------------------------------------------------------------------------
// The dispatcher (spec 03 §4.5's synthetic `B_dispatch` block, printed).
// ---------------------------------------------------------------------------

interface Dispatcher {
  readonly stmt: Stmt & { readonly k: "labeled" };
  readonly key: string;
  /** `__pc` stores the emitter put inside the dispatcher's own labelled block,
   *  ahead of the `switch` (`28-async-await-error`). They run on every resume,
   *  including the entry, so they stay exactly where the block was. */
  readonly lead: readonly Stmt[];
  readonly arms: ReadonlyMap<number, readonly Stmt[]>;
  /** Catch parameters of the `try`s whose block encloses the dispatcher,
   *  outermost first: one per `try-block` segment of `key` (spec 29 section 9). */
  readonly tries: readonly string[];
}

/** The catch parameter that names a `try` in a `tries` chain ("" when none). */
const tryName = (s: Stmt): string => (s.k === "try" ? s.param ?? "" : "");
const tryBlockChild = (s: Stmt, seg: string): boolean => s.k === "try" && seg.endsWith("try-block");

function findDispatcher(list: readonly Stmt[], key: string, out: Dispatcher[], tries: readonly string[] = []): void {
  for (const s of list) {
    if (s.k === "labeled" && s.body.length >= 1 && s.body.slice(0, -1).every((x) => isPcStore(x) || x.k === "comment") && s.body[s.body.length - 1]!.k === "switch") {
      const sw = s.body[s.body.length - 1]! as Stmt & { readonly k: "switch" };
      const lead = s.body.slice(0, -1);
      if (isIdent(sw.disc, "__state")) {
        const arms = new Map<number, readonly Stmt[]>();
        let shaped = true;
        for (const c of sw.cases) {
          const isFallOut = c.body.length >= 1 && c.body[0]!.k === "break" && c.body[0]!.label === s.label;
          if (c.test === null || (c.test.k === "lit" && c.test.text === "0")) {
            if (!isFallOut) shaped = false;
            continue;
          }
          if (c.test.k !== "lit" || !/^[0-9]+$/.test(c.test.text)) {
            shaped = false;
            continue;
          }
          if (arms.has(Number(c.test.text))) shaped = false;
          arms.set(Number(c.test.text), c.body);
        }
        if (shaped) out.push({ stmt: s, key, lead, arms, tries });
      }
    }
    for (const c of children(s)) findDispatcher(c.list, key === "" ? c.seg : `${key}/${c.seg}`, out, tryBlockChild(s, c.seg) ? [...tries, tryName(s)] : tries);
  }
}

/** shim-1130 (fixture 341's `g`): `Lo: { Li: { <pc>* switch (__state) {...} } T1 } T0`
 *  where `case 0` breaks `Lo`, not `Li` -- the entry segment is `T0` and `T1`
 *  is a loop segment reached only through `break Li` from the arms. When
 *  the switch, `T1` and `T0` all cannot complete normally and `T1` never names
 *  `Lo`, every jump lands on the same code in
 *  `Li: { Lo: { <pc>* switch } T0 } T1`, which is the dispatcher shape
 *  `findDispatcher` already reads (case 0 breaks the dispatcher's own block).
 *  Applied only at the step closure's top level; anything else is returned
 *  unchanged. Children are carried by reference. */
function swapEntryLabels(list: readonly Stmt[]): readonly Stmt[] {
  const at = list.findIndex((s) => s.k === "labeled");
  if (at < 0) return list;
  const outer = list[at]! as Stmt & { readonly k: "labeled" };
  const inner = outer.body[0];
  if (inner === undefined || inner.k !== "labeled") return list;
  const sw = inner.body[inner.body.length - 1];
  if (sw === undefined || sw.k !== "switch" || !isIdent(sw.disc, "__state") || !inner.body.slice(0, -1).every((x) => isPcStore(x) || x.k === "comment")) return list;
  const entryCases = sw.cases.filter((c) => c.test === null || (c.test.k === "lit" && c.test.text === "0"));
  if (entryCases.length === 0 || !entryCases.every((c) => c.body[0]?.k === "break" && c.body[0].label === outer.label)) return list;
  if (!sw.cases.some((c) => c.test === null) || !sw.cases.every((c) => !completes(c.body))) return list;
  const t1 = outer.body.slice(1);
  const t0 = list.slice(at + 1);
  if (completes(t1) || completes(t0)) return list;
  let namesOuter = false;
  walk(t1, { stmt: (x) => { if ((x.k === "break" || x.k === "continue") && x.label === outer.label) namesOuter = true; } });
  if (namesOuter) return list;
  const swapped = { ...inner, body: [{ ...outer, body: inner.body } as Stmt, ...t0] } as Stmt;
  return [...list.slice(0, at), swapped, ...t1];
}

/** Can control fall off the end of `list`? Conservative: only a list whose
 *  reachable tail (before any unlabelled `break`) ends in a `return`, `throw`,
 *  labelled `break`/`continue`, or an `if` whose both arms cannot complete, is
 *  answered `false`. */
function completes(list: readonly Stmt[]): boolean {
  for (const s of list) {
    if (s.k === "return" || s.k === "throw") return false;
    if ((s.k === "break" || s.k === "continue") && s.label !== null) return false;
    if (s.k === "break" || s.k === "continue") return true;
    if (s.k === "if" && !completes(s.then) && !completes(s.else)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// The resume prologue (§1.2), shared by the entry segment and every arm.
// ---------------------------------------------------------------------------

interface Prologue {
  readonly sentReg: string;
  readonly retReg: string;
  /** `__pc` stores that preceded the prologue; carried through verbatim. */
  readonly lead: readonly Stmt[];
  /** The `else` arm: the code that actually continues from this resume. */
  readonly cont: readonly Stmt[];
  /** yield3-1130 (spec 25 section 12): what the forced-return arm runs before its
   *  `__done = true; return [<sent>, __done];` -- an enclosing `finally` body
   *  or for-of iterator close Hermes duplicated into it -- preceded by the
   *  pure prologue lead. Empty when the arm is the empty completion. */
  readonly cleanup: readonly Stmt[];
}

/** Spec 29 R-YL4: at the ENTRY segment only, Hermes may put pure register
 *  initialisers ahead of the first `ResumeGenerator` (`26-infinite-generator-take`'s
 *  `r3 = 1`, `23-generator-basic`'s `counter`'s `r3 = a1`). They run before the
 *  first resume can throw, and being pure writes to dead registers they are
 *  unobservable if a `.throw()` arrives first, so they may stay where they are. */
function isPureEntryLead(s: Stmt): boolean {
  // yield-1130: the emitter's sloppy-mode `this` coercion (rn-template's
  // PermissionsAndroid and Linking generators). `Object(this)` on the frame's
  // own receiver runs no user code -- a wrapper for a primitive, the object
  // itself otherwise -- so it is as unobservable as any pure register write.
  const a = s.k === "expr" ? asAssign(s) : null;
  if (a !== null && a.target.k === "ident" && isRegisterName(a.target.name) && isThisCoercion(a.value)) return true;
  if (!isPureStmt(s)) return false;
  if (s.k === "expr" && !(s.expr.k === "assign" && s.expr.target.k === "ident" && isRegisterName(s.expr.target.name))) return false;
  // It must not be part of the resume prologue itself: `<reg> = __sent` is a
  // pure register write too, and swallowing it would hide the protocol.
  let protocol = false;
  walk([s], { expr: (e) => { if (e.k === "ident" && (RESIDUE as readonly string[]).includes(e.name)) protocol = true; } });
  return !protocol;
}

/** `this === null || this === undefined ? globalThis : Object(this)`, exactly
 *  as the emitter prints `LoadThisNS` (either test order). */
function isThisCoercion(e: Expr): boolean {
  if (e.k !== "cond" || e.else.k !== "call" || e.else.args.length !== 1 || e.else.args[0]!.k !== "this") return false;
  if (!isIdent(e.else.callee, "Object") || !isIdent(e.then, "globalThis")) return false;
  const t = e.test;
  if (t.k !== "logical" || t.op !== "||") return false;
  const nullish = (x: Expr, lit: string): boolean => x.k === "bin" && x.op === "===" && x.left.k === "this" && isLit(x.right, lit);
  return (nullish(t.left, "null") && nullish(t.right, "undefined")) || (nullish(t.left, "undefined") && nullish(t.right, "null"));
}

/** yield-1130 (R-Y9): how a statement list, entered at its top, treats the
 *  forced-return register `reg`. "def" -- every path that falls through it
 *  writes `reg` (with a value not reading it) before anything reads `reg`;
 *  "bad" -- some path may read the old value; "clean" -- neither. A
 *  conditional write is not a definition, and neither is a write that a
 *  `break`/`continue` ahead of it can skip: the statements after the list are
 *  then scanned as if `reg` were still undefined. Control that leaves the
 *  continuation altogether (a `return`/`throw`, or a jump past its end) is not
 *  followed, exactly as falling off its end is not (spec 25 section 10). */
type RegScan = "def" | "bad" | "clean";
function hasJump(s: Stmt): boolean {
  let j = false;
  walk([s], { stmt: (t) => { if (t.k === "break" || t.k === "continue") j = true; } });
  return j;
}
function scanList(list: readonly Stmt[], reg: string): RegScan {
  let leaky = false;
  for (const s of list) {
    const r = scanStmt(s, reg);
    if (r === "bad") return "bad";
    // Reads after a definition some jump skipped are on the defined path; the
    // skipping path resumes after this list, where the caller keeps scanning.
    if (r === "def") return leaky ? "clean" : "def";
    if (hasJump(s)) leaky = true;
  }
  return "clean";
}
function scanStmt(s: Stmt, reg: string): RegScan {
  const a = s.k === "expr" ? asAssign(s) : null;
  if (a !== null && isIdent(a.target, reg)) {
    const v = identUses([{ k: "expr", expr: a.value }], reg);
    return v.reads === 0 && v.nested === 0 ? "def" : "bad";
  }
  // A destructuring swap opens the continuation with a labelled block whose
  // straight-line prefix redefines `reg` (26's fibonacci, fixture 530).
  if (s.k === "labeled") return scanList(s.body, reg);
  // Both arms define it, or one of them may read it.
  if (s.k === "if" && identUses([{ k: "expr", expr: s.test }], reg).reads === 0) {
    const t = scanList(s.then, reg);
    const e = scanList(s.else, reg);
    if (t === "bad" || e === "bad") return "bad";
    return t === "def" && e === "def" ? "def" : "clean";
  }
  // A `try` defines `reg` when its block does and, should the block throw
  // before the write, its handler does too (fixture 531's `tryWrite`). The
  // handler is scanned as entered with `reg` still undefined.
  if (s.k === "try" && (s.finalizer ?? []).length === 0) {
    const blk = scanList(s.block, reg);
    const hnd = scanList(s.handler, reg);
    if (blk === "bad" || hnd === "bad") return "bad";
    return blk === "def" && hnd === "def" ? "def" : "clean";
  }
  const u = identUses([s], reg);
  return u.reads > 0 || u.nested > 0 ? "bad" : "clean";
}

/** R-Y9's obligation on one resumption's continuation (exported for the unit
 *  test): no path from the forced-return test may read `<retReg>` -- the
 *  `__isReturn` value the deleted test consumed -- before redefining it. */
export function retRegPrivate(cont: readonly Stmt[], retReg: string): boolean {
  return scanList(cont, retReg) !== "bad";
}

function stripPrologue(list: readonly Stmt[], opts: RecoverOptions, entry = false): Prologue | Refused {
  const lead: Stmt[] = [];
  let i = 0;
  while (i < list.length && (isPcStore(list[i]!) || list[i]!.k === "comment" || (entry && opts.loops && isPureEntryLead(list[i]!)))) lead.push(list[i++]!);
  const a0 = i < list.length ? asAssign(list[i]!) : null;
  if (a0 === null || a0.target.k !== "ident" || !isIdent(a0.value, "__sent")) return no("shim-shape", "resume prologue does not open with `<reg> = __sent`");
  const sentReg = a0.target.name;
  i++;
  const a1 = i < list.length ? asAssign(list[i]!) : null;
  if (a1 === null || a1.target.k !== "ident" || !isIdent(a1.value, "__isReturn")) return no("shim-shape", "resume prologue has no `<reg> = __isReturn`");
  const retReg = a1.target.name;
  i++;
  const thr = list[i];
  if (thr === undefined || thr.k !== "if" || !isIdent(thr.test, "__isThrow") || thr.else.length !== 0 || thr.then.length !== 1 || thr.then[0]!.k !== "throw" || !isIdent((thr.then[0]! as Stmt & { readonly k: "throw" }).arg, "__sent")) {
    return no("shim-shape", "resume prologue has no `if (__isThrow) throw __sent;`");
  }
  i++;
  // Spec 29 R-YL5: at v84/v96 Hermes copies a register between the throw check
  // and the forced-return test (`26-infinite-generator-take`'s `r3 = r5`) --
  // the loop's own phi copy. It is a pure write to a dead-on-completion
  // register, so a native `.return(v)` skipping it is unobservable; it is
  // carried over verbatim, in its original position, right after the `yield`.
  const interlude: Stmt[] = [];
  while (opts.loops && i < list.length && (isPcStore(list[i]!) || list[i]!.k === "comment" || isPureEntryLead(list[i]!))) interlude.push(list[i++]!);
  const guard = list[i];
  if (guard === undefined || guard.k !== "if") return no("shim-shape", "resume prologue has no forced-return test");
  // The cyclic dispatcher spells the same test the other way round --
  // `if (!<retReg>) { <continues> } else { <forced return> }` -- because the
  // continuation is a `break` out of the dispatcher (spec 29 section 1.2).
  let forcedArm: readonly Stmt[];
  let contArm: readonly Stmt[];
  if (isIdent(guard.test, retReg)) {
    forcedArm = guard.then;
    contArm = guard.else;
  } else if (opts.loops && guard.test.k === "unary" && guard.test.op === "!" && isIdent(guard.test.arg, retReg)) {
    forcedArm = guard.else;
    contArm = guard.then;
  } else {
    return no("shim-shape", "resume prologue has no forced-return test");
  }
  // A trailing unlabelled `break` is the `case` arm's own terminator.
  let end = i + 1;
  while (end < list.length && list[end]!.k === "break" && (list[end]! as Stmt & { readonly k: "break" }).label === null) end++;
  if (end !== list.length) {
    // BUGS export-boot L1 (fixture 395): when the forced-return arm ends in a
    // `return` and has no `else`, the emitter prints the continuation AFTER
    // the `if` rather than in an `else` -- the zero-yield generator's only
    // segment is always this shape. `if (r) { ...; return } rest` is
    // `if (r) { ...; return } else { rest }`, so the rest is the continuation.
    const last = forcedArm.filter((s) => !isPcStore(s) && s.k !== "comment").at(-1);
    if (contArm.length !== 0 || last === undefined || last.k !== "return") return no("shim-shape", "the forced-return test is not the last statement of its segment");
    let stop = list.length;
    while (stop > i + 1 && list[stop - 1]!.k === "break" && (list[stop - 1]! as Stmt & { readonly k: "break" }).label === null) stop--;
    contArm = list.slice(i + 1, stop);
  }
  // R-Y4: the forced-return arm must be exactly the empty completion, modulo
  // `__pc` stores. `24-generator-return-throw`'s g1 duplicates its `finally`
  // body in here (§1.3) and a native `.return(v)` would not run it.
  const forced = forcedArm.filter((s) => !isPcStore(s) && s.k !== "comment");
  const n = forced.length;
  const ok = n >= 2 && (() => {
    const a = asAssign(forced[n - 2]!);
    return a !== null && isIdent(a.target, "__done") && isLit(a.value, "true") && isIdent(tupleReturn(forced[n - 1]!) ?? { k: "lit", text: "" }, sentReg);
  })();
  // A cleanup that ends in its own `throw` (a `finally` that throws) never
  // reaches the completion; the whole arm is the cleanup.
  const throws = n >= 1 && forced[n - 1]!.k === "throw";
  if (!ok && !throws) return no("forced-return-body", "a forced-return arm does not end in `__done = true; return [<sent>, __done];` (R-Y4)");
  // yield3-1130 (spec 25 section 12): a non-empty prefix is cleanup the source's
  // `finally` / for-of close runs on a return completion at this suspend site.
  // It becomes a `finally` guarded to the return completion only (threadList),
  // which is sound when it cannot transfer control, never touches `<sentReg>`
  // (the native return value is captured at the `yield`, the original returns
  // the register after the cleanup ran) and never reads `<retReg>`.
  const cleanupBody = !ok ? [...forcedArm] : n > 2 ? forcedArm.slice(0, forcedArm.indexOf(forced[n - 2]!)) : [];
  if (cleanupBody.length > 0 && (entry || !cleanupInlinable(cleanupBody, sentReg, retReg))) return no("forced-return-body", "a forced-return arm runs cleanup that is not a straight-line, sent-register-free statement list (R-Y4)");
  // R-Y9: the two protocol registers must be private to the prologue. Hermes
  // *reuses* `<retReg>` as an ordinary scratch register straight after the
  // test (`r2 = "b"` in §1.1's arm 1), so the obligation that is actually
  // checkable — and the one deleting the test needs — is that the
  // continuation never *reads* `<retReg>` before redefining it.
  if (sentReg === retReg) return no("sent-value-aliased", "the sent and forced-return registers are the same register (R-Y9)");
  if (!retRegPrivate([...interlude, ...contArm], retReg)) return no("sent-value-aliased", "the forced-return register is read before it is redefined on every path (R-Y9)");
  return { sentReg, retReg, lead: [...lead, ...interlude], cont: contArm, cleanup: cleanupBody.length > 0 ? [...lead, ...interlude, ...cleanupBody] : [] };
}

/** Section 11's obligation on a forced-return arm's cleanup (exported for the
 *  unit test): no statement that transfers control (`return`, `break`,
 *  `continue`, a label, a nested function, a `yield`/`await`), no mention of
 *  the sent-value register, and no read of the forced-return register. A
 *  `throw` is allowed: it leaves the `finally` exactly as it left the arm. */
export function cleanupInlinable(cleanup: readonly Stmt[], sentReg: string, retReg: string): boolean {
  let ok = true;
  walk(cleanup, {
    stmt: (s) => { if (s.k === "return" || s.k === "break" || s.k === "continue" || s.k === "labeled" || s.k === "func") ok = false; },
    expr: (e) => { if (e.k === "yield" || e.k === "await" || e.k === "func" || (e.k === "ident" && (e.name === sentReg || e.name.startsWith("__returning") || e.name.startsWith("__thrown")))) ok = false; },
  });
  return ok && retRegPrivate(cleanup, retReg);
}

// ---------------------------------------------------------------------------
// Threading (§3.3): the entry segment, with every suspend site replaced by
// `<sentReg> = yield <value>;` followed by the arm it resumes into.
// ---------------------------------------------------------------------------

interface Threader {
  readonly opts: RecoverOptions;
  readonly dispatchKey: string;
  readonly arms: ReadonlyMap<number, readonly Stmt[]>;
  /** Spec 29 section 9: the dispatcher's enclosing `try`s and lead, and every
   *  `try` of the step closure by catch parameter (null when two share one). */
  readonly dispatchTries: readonly string[];
  readonly dispatchLead: readonly Stmt[];
  readonly tryByName: ReadonlyMap<string, Stmt> | null;
  readonly used: Set<number>;
  yields: number;
  failure: Refused | null;
}

/** yield-1130: is `site` the dispatcher's position `disp` followed only by
 *  `if-then`/`if-else` segments -- no loop, switch case, `try` region or
 *  (in the acyclic form) label in between? */
function isBranchExtension(site: string, disp: string): boolean {
  const rest = disp === "" ? site : site.startsWith(`${disp}/`) ? site.slice(disp.length + 1) : null;
  return rest !== null && rest !== "" && rest.split("/").every((seg) => seg === "if-then" || seg === "if-else");
}

/** Can no path through `list` complete normally? Conservative: the last
 *  statement must be a `return`/`throw`/labelled jump, or an `if`/`try` (no
 *  `finally`) whose every arm is itself abrupt. */
function endsAbruptly(list: readonly Stmt[]): boolean {
  const last = list.filter((s) => s.k !== "comment").at(-1);
  if (last === undefined) return false;
  switch (last.k) {
    case "return":
    case "throw":
      return true;
    case "break":
    case "continue":
      return last.label !== null;
    case "if":
      return endsAbruptly(last.then) && endsAbruptly(last.else);
    case "try":
      return (last.finalizer ?? []).length === 0 && endsAbruptly(last.block) && endsAbruptly(last.handler);
    default:
      return false;
  }
}

/** Does `list` hold an unlabelled `break`/`continue` that is not bound by a
 *  loop or `switch` of its own? (Nested functions are not child lists.) */
function hasBareJump(list: readonly Stmt[]): boolean {
  for (const s of list) {
    if ((s.k === "break" || s.k === "continue") && s.label === null) return true;
    if (s.k === "while" || s.k === "do-while" || s.k === "for" || s.k === "for-in" || s.k === "for-of" || s.k === "switch") continue;
    for (const c of segLists(s)) if (hasBareJump(c.list)) return true;
  }
  return false;
}

/** yield-1130 (exported for the unit test): may an arm's continuation be
 *  inlined into an if/else arm below the dispatcher? */
export function branchArmInlinable(cont: readonly Stmt[]): boolean {
  return endsAbruptly(cont) && !hasBareJump(cont);
}

/** `__pc >= a && __pc <= b` / `__pc === a` and `||` of them, as intervals. */
function pcIntervals(e: Expr): [number, number][] | null {
  const int = (x: Expr): number | null => (x.k === "lit" && /^-?[0-9]+$/.test(x.text) ? Number(x.text) : null);
  const pcCmp = (x: Expr, op: string): number | null => (x.k === "bin" && x.op === op && isIdent(x.left, "__pc") ? int(x.right) : null);
  if (e.k === "logical" && e.op === "||") {
    const l = pcIntervals(e.left);
    const r = pcIntervals(e.right);
    return l === null || r === null ? null : [...l, ...r];
  }
  if (e.k === "logical" && e.op === "&&") {
    const a = pcCmp(e.left, ">=");
    const b = pcCmp(e.right, "<=");
    return a === null || b === null ? null : [[a, b]];
  }
  const v = pcCmp(e, "===");
  return v === null ? null : [[v, v]];
}

/** Spec 29 section 9 (exported for the unit test): is the `__pc`-guarded
 *  region `region` transparent for code that runs `lead` and then `arm`?
 *  True only when its handler opens with `if (!(<G>)) throw <param>;`, it has
 *  no `finally`, `__pc` is set by a literal store before anything in the arm
 *  can throw, the arm mentions `__pc` only in literal stores, and no stored
 *  value satisfies `<G>` -- so every exception from the arm that reaches the
 *  handler is rethrown unchanged. A nested function's `__pc` is its own
 *  (every emitted function declares one), so its stores only widen the set. */
export function regionTransparent(region: Stmt, arm: readonly Stmt[], lead: readonly Stmt[]): boolean {
  if (region.k !== "try" || region.param === null || (region.finalizer ?? []).length > 0) return false;
  const g = region.handler[0];
  if (g === undefined || g.k !== "if" || g.else.length !== 0 || g.then.length !== 1 || g.test.k !== "unary" || g.test.op !== "!") return false;
  const rethrow = g.then[0]!;
  if (rethrow.k !== "throw" || !isIdent(rethrow.arg, region.param)) return false;
  const intervals = pcIntervals(g.test.arg);
  if (intervals === null) return false;
  const values: number[] = [];
  const store = (x: Stmt): boolean => {
    if (!isPcStore(x)) return false;
    const v = asAssign(x)!.value;
    if (v.k !== "lit" || !/^-?[0-9]+$/.test(v.text)) return false;
    values.push(Number(v.text));
    return true;
  };
  if (!lead.every((x) => x.k === "comment" || store(x))) return false;
  const first = arm.find((x) => x.k !== "comment");
  const leadSets = values.length > 0;
  let stores = 0;
  let mentions = 0;
  let bad = false;
  walk(arm, {
    stmt: (x) => { if (isPcStore(x)) { if (store(x)) stores++; else bad = true; } },
    expr: (e) => { if (isIdent(e, "__pc")) mentions++; },
  });
  if (bad || stores !== mentions) return false;
  if (!leadSets && (first === undefined || !isPcStore(first))) return false;
  return values.every((v) => intervals.every(([a, b]) => v < a || v > b));
}

/** Spec 29 section 9: the dispatcher's key with the `try-block` segments of
 *  the regions the site is not in removed, or null when the site is in a
 *  region the dispatcher is not, the chains do not line up, or a dropped region
 *  is not transparent for the arm. */
function dropTransparentRegions(t: Threader, siteTries: readonly string[], arm: readonly Stmt[]): string | null {
  if (t.tryByName === null || siteTries.includes("") || t.dispatchTries.includes("")) return null;
  const segs = t.dispatchKey.split("/");
  if (segs.filter((x) => x === "try-block").length !== t.dispatchTries.length) return null;
  let j = 0;
  for (const p of t.dispatchTries) if (j < siteTries.length && siteTries[j] === p) j++;
  if (j !== siteTries.length) return null;
  const kept = new Set(siteTries);
  let n = 0;
  const out: string[] = [];
  for (const seg of segs) {
    if (seg !== "try-block") { out.push(seg); continue; }
    const p = t.dispatchTries[n++]!;
    if (kept.has(p)) { out.push(seg); continue; }
    const region = t.tryByName.get(p);
    if (region === undefined || !regionTransparent(region, arm, t.dispatchLead)) return null;
  }
  return out.join("/");
}

function threadList(list: readonly Stmt[], key: string, t: Threader, tries: readonly string[] = []): readonly Stmt[] {
  const out: Stmt[] = [];
  for (let i = 0; i < list.length; i++) {
    const s = list[i]!;
    const a = asAssign(s);
    const next = i + 1 < list.length ? tupleReturn(list[i + 1]!) : null;
    // Completion (§1.2): `__done = true; return [<value>, __done];`
    if (a !== null && isIdent(a.target, "__done") && isLit(a.value, "true") && next !== null) {
      out.push({ k: "return", arg: isLit(next, "undefined") ? null : next });
      i++;
      continue;
    }
    // Suspend (§1.2): `__state = k; return [<value>, __done];`
    if (a !== null && isIdent(a.target, "__state") && a.value.k === "lit" && next !== null) {
      const state = Number(a.value.text);
      const arm = t.arms.get(state);
      if (arm === undefined) {
        t.failure ??= no("state-not-injective", `suspend site writes __state = ${state}, which no dispatcher arm reads (R-Y3)`);
        return list;
      }
      if (t.used.has(state)) {
        t.failure ??= no("state-not-injective", `__state = ${state} is written at more than one suspend site (R-Y3)`);
        return list;
      }
      let branchTail = false;
      let droppedRegion = false;
      // R-Y5/R-Y7: the arm may only be inlined where it sits inside exactly
      // the same labels, loops, branches and `try` regions it already did.
      if (key !== t.dispatchKey) {
        // `yield-loop` (spec 29): a difference in `labeled:` segments alone is
        // the back edge itself, and `restructureSegments` repairs the `break`s
        // it strands. Any other difference -- a `try` region, a loop, a switch
        // case, a branch arm -- would move code into or out of a handler's
        // reach or rebind a bare `break`, and is refused as before.
        const bare = (k: string): string => k.split("/").filter((seg) => !seg.startsWith("labeled:")).join("/");
        const sk = t.opts.loops ? bare(key) : key;
        let dk = t.opts.loops ? bare(t.dispatchKey) : t.dispatchKey;
        // Spec 29 section 9: a `__pc`-guarded region the dispatcher is in and
        // the site is not, whose guard rejects every `__pc` the arm can hold.
        if (t.opts.loops && sk !== dk && !isBranchExtension(sk, dk) && tries.length < t.dispatchTries.length) {
          const reduced = dropTransparentRegions(t, tries, arm);
          if (reduced !== null && (bare(reduced) === sk || isBranchExtension(sk, bare(reduced)))) {
            dk = bare(reduced);
            droppedRegion = true;
          }
        }
        branchTail = sk !== dk && isBranchExtension(sk, dk);
        if (sk !== dk && !branchTail) {
          const region = key.includes("try-") !== t.dispatchKey.includes("try-");
          t.failure ??= no(region ? "region-mismatch" : "cyclic-dispatch", `a suspend site at "${key}" resumes into an arm at "${t.dispatchKey}": inlining it would move code across a label or region boundary`);
          return list;
        }
      }
      if (i + 2 !== list.length) {
        t.failure ??= no("shim-shape", "a suspend site is not the tail of its statement list");
        return list;
      }
      t.used.add(state);
      const pro = stripPrologue(arm, t.opts);
      if ("ok" in pro) {
        t.failure ??= pro;
        return list;
      }
      // yield-1130: a suspend site in an if/else arm nested below the
      // dispatcher's position. The arm's code now runs inside that branch, so
      // it must not be able to fall out of it (it would continue after the
      // `if` instead of after the dispatcher's `switch`) or use a bare
      // `break`/`continue` (which bound to the `switch` itself).
      if (droppedRegion && !branchArmInlinable(pro.cont)) {
        t.failure ??= no("cyclic-dispatch", `a suspend site at "${key}" resumes into an arm inside a guarded region it is not in, and the arm can complete normally or uses a bare break/continue`);
        return list;
      }
      if (branchTail && !branchArmInlinable(pro.cont)) {
        t.failure ??= no("cyclic-dispatch", `a suspend site at "${key}" sits in a branch below its arm at "${t.dispatchKey}", and the arm can complete normally or uses a bare break/continue`);
        return list;
      }
      t.yields++;
      const sent: Expr = { k: "yield", arg: next, delegate: false };
      const resume: Stmt = { k: "expr", expr: { k: "assign", target: { k: "ident", name: pro.sentReg }, value: sent } };
      if (pro.cleanup.length === 0) {
        out.push(resume);
      } else {
        // Section 11: `.return(v)` at this `yield` runs the cleanup, `.next`
        // and `.throw` do not -- exactly the forced-return arm's protocol.
        const flag = `__returning${t.yields}`;
        const thrown = `__thrown${t.yields}`;
        const setFlag = (v: string): Stmt => ({ k: "expr", expr: { k: "assign", target: { k: "ident", name: flag }, value: { k: "lit", text: v } } });
        out.push({ k: "init", kind: "let", name: flag, value: { k: "lit", text: "true" } });
        out.push({
          k: "try",
          block: [resume, setFlag("false")],
          param: thrown,
          handler: [setFlag("false"), { k: "throw", arg: { k: "ident", name: thrown } }],
          finalizer: [{ k: "if", test: { k: "ident", name: flag }, then: pro.cleanup, else: [] }],
        });
      }
      out.push(...pro.lead, ...threadList(pro.cont, key, t, tries));
      return out;
    }
    out.push(mapChildren(s, key, (child, childKey) => threadList(child, childKey, t, tryBlockChild(s, childKey) ? [...tries, tryName(s)] : tries)));
  }
  return out;
}

/** Remove the dispatcher block, strip the entry segment's own prologue and
 *  splice the entry back in exactly where the dispatcher stood. */
function openEntry(list: readonly Stmt[], d: Dispatcher, t: Threader): readonly Stmt[] | Refused {
  const at = list.indexOf(d.stmt);
  if (at >= 0) {
    const pro = stripPrologue(list.slice(at + 1), t.opts, true);
    if ("ok" in pro) return pro;
    return [...list.slice(0, at), ...d.lead, ...pro.lead, ...pro.cont];
  }
  let failed: Refused | null = null;
  const mapped = list.map((s) =>
    mapChildren(s, "", (child) => {
      const r = openEntry(child, d, t);
      if (Array.isArray(r)) return r as readonly Stmt[];
      if (!Array.isArray(r) && "ok" in (r as Refused)) failed ??= r as Refused;
      return child;
    }),
  );
  return failed ?? mapped;
}

// ---------------------------------------------------------------------------
// §3.1's site: the stub, the factory it declares and the step closure.
// ---------------------------------------------------------------------------

/** A `"use strict"` directive travels with the comments (rn-template module
 *  87, BUGS export-boot L1): the stub's own directive is kept at the top of the
 *  recovered `function*`, and the factory's copy (the same source function,
 *  so the same strictness) is dropped with the factory. */
const isComment = (s: Stmt): boolean => s.k === "comment" || s.k === "directive";

/** `<reg> = __hbc_makeGenerator(<factory>, this, arguments);` (R-Y2/R-Y8). */
function shimCall(e: Expr, factory: string): boolean {
  if (e.k !== "call" || !isIdent(e.callee, "__hbc_makeGenerator") || e.args.length !== 3) return false;
  return isIdent(e.args[0]!, factory) && e.args[1]!.k === "this" && e.args[2]!.k === "argumentsObject";
}

interface Group {
  readonly factory: FuncStmt;
  readonly step: FuncExpr;
  /** The factory's own prelude, minus the shim bookkeeping (F25-5). */
  readonly prelude: readonly Stmt[];
}

/** §3.1(1)+(2): is `stub`'s body exactly a generator group? */
function group(stub: FuncStmt): Group | Refused {
  // Fast path (P-1, `tests/gate/passes/pipeline-speed.test.ts`): `match` calls
  // this for every `func` statement in the module, and almost none of them
  // declare exactly one nested function. Answer those without allocating.
  let nested = 0;
  for (const s of stub.body) if (s.k === "func" && ++nested > 1) break;
  if (nested !== 1) return no("no-generator-site", "the stub declares no single factory");
  const body = stub.body.filter((s) => !isComment(s));
  const factories = body.filter((s): s is FuncStmt => s.k === "func");
  if (factories.length !== 1) return no("no-generator-site", "the stub declares no single factory");
  const factory = factories[0]!;
  const rest = body.filter((s) => s !== factory);
  // `let rN…;` (the stub's own register decl) + the shim call + its return.
  const decls = rest.filter((s) => s.k === "decl");
  const tail = rest.filter((s) => s.k !== "decl");
  if (tail.length === 2) {
    const a = asAssign(tail[0]!);
    if (a === null || a.target.k !== "ident" || !shimCall(a.value, factory.name)) return no("no-generator-site", "the stub does not call __hbc_makeGenerator(<factory>, this, arguments)");
    if (tail[1]!.k !== "return" || !isIdent(tail[1]!.arg ?? { k: "lit", text: "" }, a.target.name)) return no("shim-shape", "the stub does not return the shim's result");
  } else if (tail.length === 1) {
    if (tail[0]!.k !== "return" || tail[0]!.arg === null || !shimCall(tail[0]!.arg, factory.name)) return no("no-generator-site", "the stub does not return __hbc_makeGenerator(<factory>, this, arguments)");
  } else {
    // shim-1130: R-Y2 only when the shim call is actually here. An ordinary
    // function that declares one nested function and does anything else with
    // it (rn-template: 380 sites) holds no generator group at all -- R-Y0,
    // silent, as async-recovery's R-A0 (spec 25 section 13).
    const callsShim = tail.some((s) => {
      const a = asAssign(s);
      return (a !== null && shimCall(a.value, factory.name)) || (s.k === "return" && s.arg !== null && shimCall(s.arg, factory.name));
    });
    if (!callsShim) return no("no-generator-site", "the stub does not call __hbc_makeGenerator(<factory>, this, arguments)");
    return no("shim-shape", "the stub body holds statements that are not part of the generator group");
  }
  if (decls.length > 1) return no("shim-shape", "the stub declares more than one register list");
  // The factory: bookkeeping inits, then `return <step closure>`.
  const fb = factory.body.filter((s) => !isComment(s));
  const ret = fb[fb.length - 1];
  if (ret === undefined || ret.k !== "return" || ret.arg === null || ret.arg.k !== "func") return no("shim-shape", "the factory does not return a step closure");
  const step = ret.arg;
  if (step.sameFrame !== true) return no("no-provenance", "the returned closure is not the emitter's `sameFrame` resume dispatcher (R-Y1)");
  if (step.params.length !== 3 || !step.params.every((p, i) => p.name === PROTOCOL_PARAMS[i])) return no("no-provenance", "the step closure's parameters are not (__sent, __isReturn, __isThrow)");
  const prelude: Stmt[] = [];
  let sawState = false;
  let sawDone = false;
  for (const s of factory.body.slice(0, factory.body.length - 1)) {
    if (s.k === "init" && s.name === "__state") {
      if (!isLit(s.value, "0")) return no("shim-shape", "__state is not initialised to 0");
      sawState = true;
      continue;
    }
    if (s.k === "init" && s.name === "__done") {
      if (!isLit(s.value, "false")) return no("shim-shape", "__done is not initialised to false");
      sawDone = true;
      continue;
    }
    // F25-5: the shim's `this`/`arguments` capture disappears with the group.
    if (s.k === "init" && s.name === "__this" && s.value.k === "this") continue;
    if (s.k === "init" && s.name === "__args" && s.value.k === "argumentsObject") continue;
    if (s.k === "directive") continue;
    if (s.k === "comment" || s.k === "decl" || (s.k === "init" && (s.name === "__pc" || s.name === "__exc"))) {
      prelude.push(s);
      continue;
    }
    return no("shim-shape", "the factory body holds a statement that is not shim bookkeeping");
  }
  if (!sawState || !sawDone) return no("shim-shape", "the factory does not declare both __state and __done");
  return { factory, step, prelude };
}

/**
 * §3.1-§3.3. `stub` is the `k:"func"` statement the whole generator group
 * lives in; the result is the `function*` that replaces it, or the named
 * refusal that says why it cannot be replaced.
 */
export function recover(stub: FuncStmt, opts: RecoverOptions = ACYCLIC): Recovery {
  if (stub.generator === true || stub.async === true) return no("no-generator-site", "already recovered");
  const shell = loweredShell(stub, false);
  if (shell !== null) return shell;
  const full = recoverFull(stub, opts);
  // Fixture 1501: the last rung to try a v<=96 group (`yield-loop`, the
  // `loops: true` instance) keeps a refused group a generator function.
  if (full.ok || !opts.loops) return full;
  const shim = loweredShell(stub, true);
  return shim === null ? full : { ...shim, refusal: full };
}

function recoverFull(stub: FuncStmt, opts: RecoverOptions): Recovery {
  const g = group(stub);
  if ("ok" in g) return g;
  // R-Y6: `yield*` is lowered through a module-level mutable flag (§1.5).
  let delegated = false;
  walk(g.step.body, { expr: (e) => { if (isIdent(e, "__hbc_b_generatorSetDelegated")) delegated = true; } });
  if (delegated) return no("delegated-yield", "the group delegates through __hbc_b_generatorSetDelegated (R-Y6)");
  // F25-5: the recovered `function*` IS the stub, so its own `this`/`arguments`
  // are the ones the shim was handed.
  const step = swapEntryLabels(substituteFrame(g.step.body));
  const found: Dispatcher[] = [];
  findDispatcher(step, "", found);
  if (found.length > 1) return no("shim-shape", "more than one __state dispatcher in one step closure");
  let tryByName: Map<string, Stmt> | null = new Map();
  walk(step, { stmt: (x) => { if (x.k === "try" && x.param !== null && tryByName !== null) { if (tryByName.has(x.param)) tryByName = null; else tryByName.set(x.param, x); } } });
  const t: Threader = { opts, dispatchKey: found[0]?.key ?? "", arms: found[0]?.arms ?? new Map(), dispatchTries: found[0]?.tries ?? [], dispatchLead: found[0]?.lead ?? [], tryByName, used: new Set(), yields: 0, failure: null };
  let entry: readonly Stmt[];
  if (found.length === 1) {
    const opened = openEntry(step, found[0]!, t);
    if (!Array.isArray(opened)) return opened as Refused;
    entry = opened as readonly Stmt[];
  } else {
    // A generator with no `yield` at all: the step closure is one segment.
    const pro = stripPrologue(step, opts, true);
    if ("ok" in pro) return pro;
    entry = [...pro.lead, ...pro.cont];
  }
  let threaded = threadList(entry, "", t);
  if (t.failure !== null) return t.failure;
  // F25-4 / spec 29: close the back edges the threading stranded. In the
  // acyclic form there are none and `restructureSegments` is the identity.
  const structured = restructureSegments(threaded);
  if (!structured.ok) return no("loop-shape", structured.reason);
  threaded = structured.body;
  for (const state of t.arms.keys()) if (!t.used.has(state)) return no("state-not-injective", `dispatcher arm ${state} is never resumed into (R-Y3)`);
  // §3.4 obligation 5: no protocol identifier may survive.
  let residue: string | null = null;
  walk(threaded, { expr: (e) => { if (e.k === "ident" && (RESIDUE as readonly string[]).includes(e.name)) residue ??= e.name; } });
  if (residue !== null) return no(residue === "__this" || residue === "__args" ? "this-args-escape" : "shim-shape", `\`${residue}\` survives the rewrite`);
  const params: readonly Param[] = g.factory.params.length > 0 ? g.factory.params : stub.params;
  if (g.factory.params.length > 0 && (g.factory.params.length !== stub.params.length || g.factory.params.some((p, i) => p.name !== stub.params[i]?.name))) {
    return no("shim-shape", "the factory's parameters are not the stub's own");
  }
  const comments = stub.body.filter(isComment);
  return { ok: true, yields: t.yields, loops: structured.loops, fn: { k: "func", name: stub.name, params, generator: true, body: [...comments, ...g.prelude, ...threaded] } };
}

/** BUGS export-boot L1 (fixture 395): a v>=97 generator stub is
 *  `<pure prologue>; return __hbc_makeGeneratorLowered(<body>);`. `gen-lowered`
 *  (catalogue row 18) does not exist yet, so the lowered state machine stays,
 *  but the stub itself must still BE a generator function: its prototype chain
 *  (`GeneratorFunction`), `new` throwing, and the call returning a real
 *  generator object are all observable (RN's `hasNativeConstructor(function*
 *  () {}, "GeneratorFunction")`). The shell is `function* stub() { <prologue>;
 *  return yield* __hbc_makeGeneratorLowered(<body>); }`: `yield*` forwards
 *  next/throw/return to the lowered object and passes its result objects
 *  through, and the native wrapper's own suspended-start and completed states
 *  answer exactly as the lowered body would. The prologue now runs at the first
 *  `next()` instead of at the call, so it must be unobservable: only pure
 *  register/environment stores and closure declarations. A stub with an
 *  observable prologue (a default parameter's call) returns null and stays a
 *  plain function. */
function loweredShell(stub: FuncStmt, allowShim: boolean): Recovered | null {
  let body = stub.body;
  const last = body[body.length - 1];
  if (last === undefined || last.k !== "return" || last.arg === null) return null;
  let call = last.arg;
  let held: string | null = null;
  // `rN = <driver>(...); return rN;` -- the driver call held in a register.
  const prev = body[body.length - 2];
  if (call.k === "ident" && prev !== undefined && prev.k === "expr" && prev.expr.k === "assign" && prev.expr.target.k === "ident" && prev.expr.target.name === call.name && isRegisterName(call.name)) {
    held = call.name;
    const rest = body.slice(0, -2);
    let other = false;
    // Nested functions own a separate register file (r0 restarts per function).
    walk(rest.filter((x) => x.k !== "func"), { expr: (e) => { if (e.k === "ident" && e.name === held) other = true; } });
    if (other) return null;
    call = prev.expr.value;
    body = [...rest, { k: "return", arg: call }];
  }
  if (call.k !== "call" || call.callee.k !== "ident" || call.args[0]?.k !== "ident") return null;
  // v>=97: `__hbc_makeGeneratorLowered(<body>)`. v<=96 (fixture 1501): a
  // refused group's `__hbc_makeGenerator(<factory>, this, arguments)` -- the
  // factory runs only shim bookkeeping before returning its step closure, so
  // calling it at the first `next()` instead of at the call is unobservable,
  // and inside the `function*` `this`/`arguments` are the stub's own.
  const lowered = call.callee.name === "__hbc_makeGeneratorLowered" && call.args.length === 1;
  const shim = call.callee.name === "__hbc_makeGenerator" && allowShim && call.args.length === 3 && call.args[1]!.k === "this" && isOwnArgs(call.args[2]!) && factoryIsBookkeeping(body, call.args[0]!.k === "ident" ? call.args[0]!.name : "");
  if (!lowered && !shim) return null;
  for (const s of body.slice(0, -1)) {
    if (s.k === "func" || s.k === "directive" || isPureStmt(s)) continue;
    if (s.k === "init" && isPure(s.value)) continue;
    return null;
  }
  // The held form keeps its register store: `rN = <driver>(...); return yield* rN;`.
  const ret: Stmt = { k: "return", arg: { k: "yield", delegate: true, arg: held === null ? call : { k: "ident", name: held } } };
  return { ok: true, yields: 0, loops: 0, fn: { k: "func", name: stub.name, params: stub.params, generator: true, body: [...(held === null ? body : stub.body).slice(0, -1), ret] }, ...(shim ? { shellOf: true as const } : {}) };
}

/** `function* f() { ...; return yield* __hbc_makeGenerator(...); }`. */
function isShimShell(f: FuncStmt): boolean {
  const last = f.body[f.body.length - 1];
  if (f.generator !== true || last === undefined || last.k !== "return" || last.arg === null || last.arg.k !== "yield" || !last.arg.delegate) return false;
  const isShim = (c: Expr | null): boolean => c !== null && c.k === "call" && c.callee.k === "ident" && c.callee.name === "__hbc_makeGenerator";
  if (isShim(last.arg.arg)) return true;
  const prev = f.body[f.body.length - 2];
  return prev !== undefined && prev.k === "expr" && prev.expr.k === "assign" && isShim(prev.expr.value);
}

/** `arguments`, or `arguments-form`'s `__hbc_arguments(arguments)` copy. */
function isOwnArgs(e: Expr): boolean {
  if (e.k === "argumentsObject") return true;
  return e.k === "call" && e.callee.k === "ident" && e.callee.name === "__hbc_arguments" && e.args.length === 1 && e.args[0]!.k === "argumentsObject";
}

/** The v<=96 factory `name` declared in `body` runs nothing observable before
 *  it returns its step closure: `group`'s own shim-shape test. */
function factoryIsBookkeeping(body: readonly Stmt[], name: string): boolean {
  const decl = body.find((s): s is FuncStmt => s.k === "func" && s.name === name);
  if (decl === undefined) return false;
  const g = group({ ...decl, body: [decl, { k: "return", arg: { k: "call", callee: { k: "ident", name: "__hbc_makeGenerator" }, args: [{ k: "ident", name }, { k: "this" }, { k: "argumentsObject" }] } }] } as unknown as FuncStmt);
  return !("ok" in g);
}

/** F25-5: `__this` -> `this`, `__args` -> `arguments`. Legal only because the
 *  recovered `function*` is the very function the stub was. */
function substituteFrame(body: readonly Stmt[]): readonly Stmt[] {
  return mapStmts(body, (s) => s, (e) => (isIdent(e, "__this") ? { k: "this" } : isIdent(e, "__args") ? { k: "argumentsObject" } : e));
}

// ---------------------------------------------------------------------------
// The shared site (spec 25 section 3.1), writer (3.3) and checker (3.4). Only
// `RecoverOptions.loops` distinguishes the two rungs.
// ---------------------------------------------------------------------------

export interface YieldSite {
  /** Index of the stub `k:"func"` statement in the site list. */
  readonly index: number;
  readonly recovered: Recovered;
}

/** F1: the site is the statement list that declares the stub, because the whole
 *  group (the stub, the factory it declares, and the `sameFrame` step closure
 *  that factory returns) is visible from there and nowhere else. */
export function makeMatch(opts: RecoverOptions): (list: readonly Stmt[], ctx: PassContext) => Match<readonly Stmt[], YieldSite> | null {
  return (list, ctx) => {
    // PL-08 fixed point: a body with no generator group is answered without
    // consulting the context at all.
    if (ctx.fnBody === undefined || list !== ctx.fnBody) return null;
    for (let i = 0; i < list.length; i++) {
      const s = list[i]!;
      if (s.k !== "func") continue;
      const r = recover(s, opts);
      // A shim shell still reports why the full recovery refused (fixture 1501).
      if (r.ok && r.refusal !== undefined) ctx.refuse?.(s, r.refusal.reason);
      if (!r.ok) {
        ctx.refuse?.(s, r.reason); // section 4/5: a counted refusal, never a wrong rewrite.
        continue;
      }
      return { root: list, nodes: [[list[i]!]], data: { index: i, recovered: r }, at: { functionIndex: ctx.functionIndex, offset: 0 } };
    }
    return null;
  };
}

/** Section 3.3 -- the group collapses to one `function*` statement at the
 *  stub's position. Every surviving sub-expression is carried over by
 *  reference, never rebuilt, so `check` can compare by re-derivation. */
export function rewriteGeneratorGroup(m: Match<readonly Stmt[], YieldSite>): readonly Stmt[] {
  const { index, recovered } = m.data;
  return [...m.root.slice(0, index), recovered.fn, ...m.root.slice(index + 1)];
}

// Section 3.4 -- the generator-shape checker. Neither rung can use
// `00-LADDER.md` section 4.3's CF-preserving obligation (stage A only) or the
// expression-only one (both delete call effects), so the obligation is stated
// here.
//
// Obligation 6, protocol identity, is the soundness argument and is stated
// rather than computed: `__hbc_makeGenerator`'s `resume(sent, isReturn,
// isThrow)` is called by `next(v)` as `(v, false, false)`, by `return(v)` as
// `(v, true, false)` and by `throw(e)` as `(e, false, true)`, which is exactly
// what a native `function*` does at a `yield`. R-Y4 exists because the third of
// those -- "return completes at the yield, running enclosing finalizers" -- is
// not satisfiable while a finalizer body is duplicated into the forced-return
// arm.
const asList = (x: unknown): readonly Stmt[] => (Array.isArray(x) ? (x as readonly Stmt[]) : [x as Stmt]);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function makeCheck(opts: RecoverOptions): (before: readonly Stmt[] | Stmt, after: readonly Stmt[] | Stmt) => CheckResult {
  return (before, after) => {
    const b = asList(before);
    const a = asList(after);
    if (a.length !== b.length) return { ok: false, reason: "the rewrite changed the length of the statement list" };
    const changed = b.map((s, i) => (s === a[i] ? -1 : i)).filter((i) => i >= 0);
    if (changed.length !== 1) return { ok: false, reason: `the rewrite touched ${changed.length} statements; a generator group owns exactly one` };
    const i = changed[0]!;
    const stub = b[i]!;
    const got = a[i]!;
    // Obligation 5: re-derive the group from `before` by section 3.1's rule
    // alone and require the very same result. An edit outside the declared
    // group, a mis-threaded arm, a mis-placed back edge or a reordered
    // suspension all fail here, because the yield sequence is a function of the
    // suspend order and of nothing else.
    if (stub.k !== "func") return { ok: false, reason: "the replaced statement is not a function declaration, so no suspend/yield order can be re-derived from it" };
    const redone = recover(stub, opts);
    if (!redone.ok) return { ok: false, reason: `no generator group to re-derive the yield order from (${redone.reason}: ${redone.detail}); the suspend order of \`before\` cannot be reproduced` };
    if (!same(redone.fn, got)) return { ok: false, reason: "the rewritten function is not the one sections 3.1/3.3 derive from `before`: the suspend-to-yield order does not match" };
    // Obligation 5, second half: no protocol identifier survives, and the
    // result is real JavaScript.
    let residue: string | null = null;
    // A v<=96 shell (fixture 1501) keeps the shim's factory as a nested
    // declaration; the protocol names live there, legitimately.
    const scanned: readonly Stmt[] = got.k === "func" && isShimShell(got) ? got.body.filter((x) => x.k !== "func") : [got];
    walk(scanned, { expr: (e) => { if (e.k === "ident" && (RESIDUE as readonly string[]).includes(e.name)) residue ??= e.name; } });
    if (residue !== null) return { ok: false, reason: `\`${residue}\` survives in the recovered generator` };
    // `parses(a)` and no free name of `a` missing from `b`, in time linear in
    // the replaced statement (spec 29 section 12, "Scoped rewrite checks").
    return checkOneStatementRewrite(b, a, i);
  };
}

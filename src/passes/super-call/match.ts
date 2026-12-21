// super-call matcher -- docs/specs/passes/28-super-call.md, readability row R14.
//
// Hermes lowers a DERIVED constructor's `super(...)` as a four-instruction
// shape (measured on 33-class-inheritance-super v98 function #4 "Dog"):
//
//     GetNewTarget         r3
//     LoadFromEnvironment  r0, <the class's own binding slot>
//     LoadParentNoTraps    r2, r0          ; superclass = getPrototypeOf(Dog)
//     CreateThisForSuper   r1, r2, r3, 0   ; the TDZ stand-in (empty)
//     Mov                  r5, r1          ; the call frame's `this` slot
//     CallWithNewTarget    r0, r2, r3, 2
//     SelectObject         r0, r1, r0
//     LoadConstEmpty       r1
//     ThrowIfThisInitialized r1            ; "super() called twice"
//
// `src/emit/lower.ts` lowers that faithfully, so a recovered derived `class`
// currently reads
//
//     constructor(a1, a2) {
//       let r0, r1, r2, r3, r4, r5;
//       r3 = new.target;
//       r0 = _e0_1;                       // the class's own binding
//       r2 = Object.getPrototypeOf(r0);   // its [[Prototype]] == the superclass
//       r4 = a1;
//       r5 = r1;                          // the still-empty stand-in
//       r0 = Reflect.construct(r2, [r4], r3);
//       r0 = r0;                          // SelectObject, a move
//       r1 = __hbc_empty;
//       if (r1 !== __hbc_empty) { throw new ReferenceError("super() called twice"); }
//       r1 = a2;
//       r0.breed = r1;
//       return r0;
//     }
//
// `Reflect.construct(Object.getPrototypeOf(C), args, new.target)` where `C` is
// the class the constructor belongs to is *exactly* what the SuperCall runtime
// semantics do (ES2024 13.3.7.1: GetSuperConstructor is
// `activeFunction.[[GetPrototypeOf]]()`, then Construct(func, argList,
// newTarget)), so rewriting it to `super(args)` and calling the result `this`
// is an identity -- provided the four things this matcher proves: the argument
// of `getPrototypeOf` really is this class's own binding (R-SC1), there is
// exactly one super site and it dominates the rest of the body (R-SC2/R-SC3),
// the stand-in is never rewritten afterwards and never mentioned in a nested
// frame (R-SC4/R-SC5), and the arguments are an array literal, at the site or
// materialised just before an applyWithNewTarget spread site (R-SC7, spec 28
// section 11).
import type { Expr, Param, Pattern, Stmt } from "../ast.ts";
import { deadCallStores, identUses, mapStmts, stmtLists, walk, propParts, exprChildren } from "../ast.ts";
import type { Match, PassContext } from "../types.ts";

export type ClassExpr = Extract<Expr, { k: "class" }>;

export interface SuperCallGroup {
  /** Display name of every class whose constructor this rung rewrote. */
  readonly folded: readonly string[];
}

export interface SuperRefusal {
  readonly code: string;
  readonly reason: string;
}

/** Every recovered `class` node in `stmts`, in tree order. */
export function classesIn(stmts: readonly Stmt[]): readonly ClassExpr[] {
  const found: ClassExpr[] = [];
  walk(stmts, { expr: (e) => { if (e.k === "class") found.push(e); } });
  return found;
}

/** The class's own `constructor` member, exactly as `class-recover` installs it. */
export function ctorMember(cls: ClassExpr): Extract<Expr, { k: "func" }> | null {
  const m = cls.members.find((m) => m.kind === "method" && !m.static && m.key.k === "ident" && m.key.name === "constructor");
  return m !== undefined && m.value !== null && m.value.k === "func" ? m.value : null;
}

const THIS: Expr = { k: "this" };
const ENV_SLOT = /^_e\d+_\d+$/;

/** `super` prints as a bare keyword; the emitter AST has no node for it, and a
 *  `lit` is exactly how `new.target` is already carried (`src/emit/function.ts`). */
export const SUPER: Expr = { k: "lit", text: "super" };

function isIdentNamed(e: Expr, name: string): boolean {
  return e.k === "ident" && e.name === name;
}

/** A statement storing into one named variable, in either spelling the emitter
 *  uses (`k:"init"` the first time, `k:"expr"` + `assign` after). */
function simpleStore(s: Stmt): { readonly name: string; readonly value: Expr } | null {
  if (s.k === "init") return { name: s.name, value: s.value };
  if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident") return { name: s.expr.target.name, value: s.expr.value };
  return null;
}

/** `Object.<name>(...)` -- the emitter's own spelling. */
function isObjectCall(e: Expr, name: string, arity: number): e is Extract<Expr, { k: "call" }> {
  if (e.k !== "call" || e.args.length !== arity) return false;
  const c = e.callee;
  return c.k === "member" && !c.computed && c.obj.k === "ident" && c.obj.name === "Object" && c.prop.k === "lit" && c.prop.text === name;
}

/** `Object.defineProperty(<obj>, "<key>", {...})` as a statement -- the
 *  emitter's spelling of a non-fresh DefineOwnById (a class field install). */
function defineInstall(s: Stmt): { readonly obj: Expr; readonly key: string; readonly descriptor: Expr } | null {
  if (s.k !== "expr" || !isObjectCall(s.expr, "defineProperty", 3)) return null;
  const [obj, key, descriptor] = s.expr.args as readonly Expr[];
  if (key!.k !== "lit" || !/^".*"$/.test(key!.text) || descriptor!.k !== "object") return null;
  return { obj: obj!, key: key!.text, descriptor: descriptor! };
}

/** `Reflect.construct(callee, argsArray, newTarget)` -- `CallWithNewTarget`'s
 *  lowering, byte for byte (`src/emit/lower.ts`). */
function reflectConstruct(e: Expr): { readonly callee: Expr; readonly args: Expr; readonly newTarget: Expr } | null {
  if (e.k !== "call" || e.args.length !== 3) return null;
  const c = e.callee;
  if (c.k !== "member" || c.computed || c.obj.k !== "ident" || c.obj.name !== "Reflect") return null;
  if (c.prop.k !== "lit" || c.prop.text !== "construct") return null;
  return { callee: e.args[0]!, args: e.args[1]!, newTarget: e.args[2]! };
}

/** `__hbc_b_applyWithNewTarget(callee, argsArray, thisArg, newTarget)` --
 *  hermesc's lowering of a SPREAD super call (`super(...x)`), which goes
 *  through `HermesBuiltin.applyWithNewTarget` instead of `CallWithNewTarget`
 *  (`src/emit/lower.ts`). On the construct path it is exactly
 *  `Reflect.construct(callee, argsArray, newTarget)`. Spec 28 section 11. */
export const APPLY_WITH_NEW_TARGET = "__hbc_b_applyWithNewTarget";
const ARRAY_SPREAD = "__hbc_b_arraySpread";
function applyWithNewTarget(e: Expr): { readonly callee: Expr; readonly args: Expr; readonly thisArg: Expr; readonly newTarget: Expr } | null {
  if (e.k !== "call" || e.args.length !== 4 || !isIdentNamed(e.callee, APPLY_WITH_NEW_TARGET)) return null;
  return { callee: e.args[0]!, args: e.args[1]!, thisArg: e.args[2]!, newTarget: e.args[3]! };
}

/** A super site of either lowering: `Reflect.construct` (a plain argument
 *  list) or `applyWithNewTarget` (a spread one). */
function superSite(e: Expr): { readonly callee: Expr; readonly args: Expr; readonly newTarget: Expr; readonly thisArg?: Expr } | null {
  return reflectConstruct(e) ?? applyWithNewTarget(e);
}

/** A value the rebuilt super call's argument evaluation may be moved past:
 *  it reads no property and calls nothing but the class's own
 *  `Object.getPrototypeOf` (a class is never a Proxy -- section 3). */
function isMovablePast(e: Expr): boolean {
  return e.k === "ident" || e.k === "lit" || e.k === "argumentsObject" || isObjectCall(e, "getPrototypeOf", 1) && e.args[0]!.k === "ident";
}

/**
 * The spread super call's argument array, rebuilt as one argument list.
 * hermesc materialises it before the call in one of two shapes:
 *   A = [e1, ..., ...x];                       (one literal)
 *   A = [e1..en]; [t =] arraySpread(A, x, n);  (literal, then ONE spread run)
 * optionally followed by register moves `B = A` into the call frame. Every
 * array register is read only by the next step, the statements in between
 * are only moves the moved evaluation cannot observe, and none of them
 * writes a name the moved expressions read. Returns the argument list and
 * the statement indices it consumed, or a refusal reason. Spec 28 section 11.
 */
function spreadArgs(body: readonly Stmt[], at: number, argsRef: Expr): { readonly args: readonly Expr[]; readonly consumed: readonly number[] } | string {
  if (argsRef.k === "array") return { args: argsRef.elements, consumed: [] };
  if (argsRef.k !== "ident") return "the super arguments are neither an array literal nor a register holding one";
  const consumed: number[] = [];
  const chain: string[] = [];
  let name = argsRef.name;
  let bound = at;
  let lit: Extract<Expr, { k: "array" }> | null = null;
  let litAt = -1;
  for (let hop = 0; hop < 4 && lit === null; hop++) {
    let found = -1;
    for (let i = bound - 1; i >= 0; i--) {
      const st = simpleStore(body[i]!);
      if (st !== null && st.name === name) { found = i; break; }
    }
    if (found < 0) return `the super argument register ${name} has no preceding store`;
    chain.push(name);
    consumed.push(found);
    const v = simpleStore(body[found]!)!.value;
    if (v.k === "array") { lit = v; litAt = found; break; }
    if (v.k !== "ident") return `the super argument register ${name} does not hold an array literal`;
    name = v.name;
    bound = found;
  }
  if (lit === null) return "the super argument array is more than four moves away";
  const arrName = chain[chain.length - 1]!;
  // At most one `arraySpread(A, x, n)` run, appending to a spread-free literal of length n.
  let extra: Expr | null = null;
  for (let i = litAt + 1; i < at; i++) {
    const s = body[i]!;
    const st = simpleStore(s);
    const call = s.k === "expr" && s.expr.k === "call" ? s.expr : st !== null && st.value.k === "call" ? st.value : null;
    if (call === null || !isIdentNamed(call.callee, ARRAY_SPREAD) || call.args.length !== 3 || !isIdentNamed(call.args[0]!, arrName)) continue;
    if (extra !== null) return "the super argument array is built by more than one arraySpread run";
    if (lit.elements.some((x) => x.k === "spread")) return "the super argument array mixes a literal spread with an arraySpread run";
    const n = deref(body, i, call.args[2]!);
    if (n === null || n.k !== "lit" || n.text !== String(lit.elements.length)) return "the arraySpread run does not append at the literal's own length";
    if (st !== null && (identUses(body, st.name).reads > 0 || identUses(body, st.name).writes !== 1 || mentionedInNestedFunction(body, st.name))) return `the arraySpread run's result ${st.name} is read`;
    extra = call.args[1]!;
    consumed.push(i);
  }
  const args: Expr[] = [...lit.elements, ...(extra !== null ? [{ k: "spread", arg: extra } as Expr] : [])];
  // Each array register is written once and read exactly by the next step.
  for (let c = 0; c < chain.length; c++) {
    const u = identUses(body, chain[c]!);
    const expectedReads = 1 + (c === chain.length - 1 && extra !== null ? 1 : 0);
    if (u.writes !== 1 || u.reads !== expectedReads || mentionedInNestedFunction(body, chain[c]!)) return `the super argument register ${chain[c]} is used elsewhere`;
  }
  // Each build step's evaluation moves down to the call: nothing after it
  // may observe it or change a name it reads (a statement before the
  // arraySpread run is only passed by the literal's own elements).
  const moved: Stmt[] = lit.elements.map((a) => ({ k: "expr", expr: a }));
  for (let i = litAt + 1; i < at; i++) {
    if (consumed.includes(i)) {
      if (extra !== null && !chain.includes(simpleStore(body[i]!)?.name ?? "")) moved.push({ k: "expr", expr: extra });
      continue;
    }
    if (moved.length === 0) continue;
    const st = simpleStore(body[i]!);
    if (st === null || !isMovablePast(st.value)) return "a statement between the super argument array and the call could observe the moved evaluation";
    if (identUses(moved, st.name).reads > 0) return `a statement between the super argument array and the call writes ${st.name}, which the arguments read`;
  }
  return { args, consumed };
}

/** The last top-level store to `name` strictly before `upto`, or null. */
function lastStoreBefore(body: readonly Stmt[], upto: number, name: string): Expr | null {
  for (let i = upto - 1; i >= 0; i--) {
    const st = simpleStore(body[i]!);
    if (st !== null && st.name === name) return st.value;
  }
  return null;
}

/** `e` itself, or -- when `e` is a bare identifier -- the value its last
 *  preceding top-level store put there. One hop only: the emitter never
 *  chains more than one move per operand in this shape, and a longer chain is
 *  a shape this rung has not measured. */
function deref(body: readonly Stmt[], upto: number, e: Expr): Expr | null {
  if (e.k !== "ident") return e;
  return lastStoreBefore(body, upto, e.name);
}

/** The index of the top-level store that produced `e` (a bare identifier),
 *  or `upto` when `e` is not an identifier or has no preceding store. Used to
 *  bound the *next* dereference hop, so a register that is overwritten by the
 *  very store being followed is never resolved against itself. */
function calleeStoreAt(body: readonly Stmt[], upto: number, e: Expr): number {
  if (e.k !== "ident") return upto;
  for (let i = upto - 1; i >= 0; i--) {
    const st = simpleStore(body[i]!);
    if (st !== null && st.name === e.name) return i;
  }
  return upto;
}

/** `deref`, chased through the emitter's register-to-register moves: the
 *  forward's operands reach the call through up to a few `Mov`s
 *  (`r5 = r2; r3 = r1; applyArguments(arguments, r5, r4, r3)`). Each hop
 *  resolves against the stores that precede the hop it came from, never a
 *  later one, so a register reused after its move is never followed. Stops at
 *  an identifier with no preceding store (an env slot, a parameter) and
 *  returns it. */
function derefChain(body: readonly Stmt[], upto: number, e: Expr): Expr {
  let cur = e;
  let bound = upto;
  for (let hop = 0; hop < 4 && cur.k === "ident"; hop++) {
    let found = -1;
    for (let i = bound - 1; i >= 0; i--) {
      const st = simpleStore(body[i]!);
      if (st !== null && st.name === (cur as { name: string }).name) { found = i; break; }
    }
    if (found < 0) return cur;
    cur = simpleStore(body[found]!)!.value;
    bound = found;
  }
  return cur;
}

/** True when `name` appears as an identifier inside ANY nested `func` body
 *  reachable from `body` -- there it is a different frame's local, and this
 *  rung's frame-blind substitution would be a silent miscompile (R-SC5). */
function mentionedInNestedFunction(body: readonly Stmt[], name: string): boolean {
  let found = false;
  const scanFunc = (fnBody: readonly Stmt[]): void => {
    walk(fnBody, { expr: (n) => { if (isIdentNamed(n, name)) found = true; } });
  };
  walk(body, {
    stmt: (s) => { if (s.k === "func") scanFunc(s.body); },
    expr: (e) => { if (e.k === "func") scanFunc(e.body); },
  });
  return found;
}

/** Every write to `name` anywhere in `stmts`, nested frames included: `init`,
 *  plain assignment, a destructuring-pattern binding at any depth, and a
 *  for-in/for-of left side. Used on the WHOLE module body to prove an env slot
 *  holds one value for ever, so a missed write form is a miscompile (R-SC1). */
function writesAnywhere(stmts: readonly Stmt[], name: string): number {
  let n = 0;
  const pattern = (p: Pattern): void => {
    if (p.k === "pid") { if (p.name === name) n++; return; }
    const els = p.k === "parr" ? p.elements : p.props.map((x) => x.value);
    for (const el of els) if (el.k !== "hole") pattern(el.target);
  };
  walk(stmts, {
    stmt: (s) => {
      if (s.k === "init" && s.name === name) n++;
      if ((s.k === "for-in" || s.k === "for-of") && s.left.k === "ident" && s.left.name === name) n++;
    },
    expr: (e) => {
      if (e.k === "assign" && e.target.k === "ident" && e.target.name === name) n++;
      if (e.k === "destructure") pattern(e.pattern);
    },
  });
  return n;
}

/** A value whose evaluation provably cannot run user code (so it cannot
 *  construct the class between the class expression and the env-slot store). */
function isInertValue(e: Expr): boolean {
  if (e.k === "ident" || e.k === "lit" || e.k === "this") return true;
  if (e.k === "member" && !e.computed && e.prop.k === "lit") return e.obj.k === "ident" || e.obj.k === "lit";
  return false;
}

/**
 * The env-slot names that provably hold `cls` for the whole life of the
 * module: a store `X = <cls>` followed, in the same statement list and with
 * nothing between them that can run user code or overwrite `X`, by
 * `_eD_S = X`, where `_eD_S` is written exactly once anywhere. That is the
 * evidence R-SC1 needs -- the constructor reads the slot from an enclosing
 * frame, so the proof cannot be local to the constructor.
 */
export function classBindingSlots(module: readonly Stmt[], cls: ClassExpr): ReadonlySet<string> {
  const out = new Set<string>();
  for (const list of stmtLists(module)) {
    for (let i = 0; i < list.length; i++) {
      const st = simpleStore(list[i]!);
      if (st === null || st.value !== cls) continue;
      const holder = st.name;
      for (let j = i + 1; j < list.length; j++) {
        const s2 = simpleStore(list[j]!);
        if (s2 === null) break;
        if (s2.value.k === "ident" && s2.value.name === holder) {
          if (ENV_SLOT.test(s2.name) && writesAnywhere(module, s2.name) === 1) out.add(s2.name);
          continue;
        }
        if (s2.name === holder) break;
        if (!isInertValue(s2.value)) break;
      }
    }
  }
  return out;
}

/** `T = __hbc_empty;` immediately followed by
 *  `if (T !== __hbc_empty) { throw new ReferenceError("super() called twice"); }`
 *  -- `LoadConstEmpty` + `ThrowIfThisInitialized`, which hermesc leaves behind
 *  after its own optimiser has proved the branch dead. */
function isSuperTwiceGuard(store: Stmt, guard: Stmt | undefined): string | null {
  const st = simpleStore(store);
  if (st === null || !isIdentNamed(st.value, "__hbc_empty")) return null;
  const test = superTwiceTest(guard);
  if (test === null || !isIdentNamed(test.left, st.name)) return null;
  return st.name;
}

/** The guard's `X !== __hbc_empty` test, when `guard` is the
 *  `if (...) { throw new ReferenceError("super() called twice"); }` shape. */
function superTwiceTest(guard: Stmt | undefined): Extract<Expr, { k: "bin" }> | null {
  if (guard === undefined || guard.k !== "if") return null;
  if (guard.else.length !== 0 || guard.then.length !== 1) return null;
  const thrown = guard.then[0]!;
  if (thrown.k !== "throw" || thrown.arg.k !== "new") return null;
  if (!isIdentNamed(thrown.arg.callee, "ReferenceError")) return null;
  if (thrown.arg.args.length !== 1 || thrown.arg.args[0]!.k !== "lit" || thrown.arg.args[0]!.text !== '"super() called twice"') return null;
  const test = guard.test;
  if (test.k !== "bin" || test.op !== "!==") return null;
  if (!isIdentNamed(test.right, "__hbc_empty")) return null;
  return test;
}

/** The same guard after `expr-rebuild` R1a folded its pure `T = __hbc_empty`
 *  store into the one read: `if (__hbc_empty !== __hbc_empty) { throw ... }`
 *  -- a sentinel compared with itself, never true (fix-jsx-read-order
 *  regression, derived-ctor 88). */
function isFoldedSuperTwiceGuard(guard: Stmt | undefined): boolean {
  const test = superTwiceTest(guard);
  return test !== null && isIdentNamed(test.left, "__hbc_empty");
}

/** The emitter's own spelling of the `applyArguments` intrinsic
 *  (`src/emit/builtins.ts` INTRINSIC_HELPERS). A forward spelled any other way
 *  is not this emitter's output, so the rung never claims it (R-SC0). */
export const APPLY_ARGUMENTS = "__hbc_b_applyArguments";

/** The rest parameter the rebuilt implicit constructor declares. Section 9 of
 *  the spec: the body it lands in contains no other name, so this binding can
 *  shadow nothing that is read. */
const FORWARD_PARAM = "args";

/**
 * `arguments` occurrences that can only be *this* frame's own -- frame-aware,
 * spec section 9.5: a bare `argumentsObject` read counts only while still in
 * this frame or a `sameFrame` (generator-resume) closure transparent to it
 * (`src/emit/ast.ts`'s `func.sameFrame` doc, the same distinction
 * `countUses` makes for register/name uses, `src/passes/ast.ts`), because a
 * non-arrow nested `function` always reifies its own `arguments` there --
 * a separate frame, never this one's. An `ident{name:"arguments"}` read, by
 * contrast, counts everywhere however deep: that shape is never a nested
 * function's own (which always reads its own `argumentsObject`, never a
 * plain identifier for it) -- it is only how a nested *arrow* surfaces a
 * lexical read of an enclosing frame's `arguments`, the same two shapes
 * `arguments-form/match.ts`'s own recognition already treats as equivalent.
 */
function argumentsUses(stmts: readonly Stmt[]): number {
  let n = 0;
  const visitExpr = (e: Expr, ownFrame: boolean): void => {
    switch (e.k) {
      case "argumentsObject":
        if (ownFrame) n++;
        return;
      case "ident":
        if (e.name === "arguments") n++;
        return;
      case "assign":
        visitExpr(e.target, ownFrame);
        visitExpr(e.value, ownFrame);
        return;
      case "member":
        visitExpr(e.obj, ownFrame);
        if (e.computed) visitExpr(e.prop, ownFrame);
        return;
      case "call":
      case "new":
        visitExpr(e.callee, ownFrame);
        e.args.forEach((a) => visitExpr(a, ownFrame));
        return;
      case "bin":
      case "logical":
        visitExpr(e.left, ownFrame);
        visitExpr(e.right, ownFrame);
        return;
      case "unary":
        visitExpr(e.arg, ownFrame);
        return;
      case "cond":
        visitExpr(e.test, ownFrame);
        visitExpr(e.then, ownFrame);
        visitExpr(e.else, ownFrame);
        return;
      case "array":
        e.elements.forEach((x) => visitExpr(x, ownFrame));
        return;
      case "object":
        e.props.forEach((p) => propParts(p).forEach((q) => visitExpr(q, ownFrame)));
        return;
      case "spread":
      case "seq":
        (e.k === "spread" ? [e.arg] : e.exprs).forEach((x) => visitExpr(x, ownFrame));
        return;
      case "template":
        e.exprs.forEach((x) => visitExpr(x, ownFrame));
        return;
      case "tagged":
        visitExpr(e.tag, ownFrame);
        visitExpr(e.quasi, ownFrame);
        return;
      case "func": {
        // `sameFrame` (the generator-resume closure): transparent, same
        // frame -- everything else is a genuine separate Hermes function,
        // which owns its own `arguments` if it uses one at all, so this
        // traversal still visits it (an arrow nested inside it can still
        // capture *this* frame's `arguments` as a plain identifier) but
        // never again as `ownFrame`.
        const stillOwn = e.sameFrame === true && ownFrame;
        for (const param of e.params) if (param.init !== undefined) visitExpr(param.init, stillOwn);
        visitStmts(e.body, stillOwn);
        return;
      }
      default:
        exprChildren(e).forEach((x) => visitExpr(x, ownFrame)); // walkaudit-1130: every other kind (class, jsx, destructure, template, optional chain, ...) through the canonical child list (a computed class key or a pattern default can read `arguments`); nothing for lit, this
        return;
    }
  };
  const visitStmts = (list: readonly Stmt[], ownFrame: boolean): void => {
    for (const s of list) {
      switch (s.k) {
        case "expr":
          visitExpr(s.expr, ownFrame);
          break;
        case "init":
          visitExpr(s.value, ownFrame);
          break;
        case "if":
          visitExpr(s.test, ownFrame);
          visitStmts(s.then, ownFrame);
          visitStmts(s.else, ownFrame);
          break;
        case "while":
          if (s.test !== undefined) visitExpr(s.test, ownFrame);
          visitStmts(s.body, ownFrame);
          break;
        case "do-while":
          visitExpr(s.test, ownFrame);
          visitStmts(s.body, ownFrame);
          break;
        case "for":
          if (s.init !== null) visitExpr(s.init, ownFrame);
          visitExpr(s.test, ownFrame);
          if (s.update !== null) visitExpr(s.update, ownFrame);
          visitStmts(s.body, ownFrame);
          break;
        case "for-in":
        case "for-of":
          if (s.left.k !== "ident") visitExpr(s.left, ownFrame);
          visitExpr(s.right, ownFrame);
          visitStmts(s.body, ownFrame);
          break;
        case "labeled":
          visitStmts(s.body, ownFrame);
          break;
        case "return":
          if (s.arg !== null) visitExpr(s.arg, ownFrame);
          break;
        case "throw":
          visitExpr(s.arg, ownFrame);
          break;
        case "try":
          visitStmts(s.block, ownFrame);
          visitStmts(s.handler, ownFrame);
          break;
        case "switch":
          visitExpr(s.disc, ownFrame);
          for (const c of s.cases) {
            if (c.test !== null) visitExpr(c.test, ownFrame);
            visitStmts(c.body, ownFrame);
          }
          break;
        case "classdecl":
          visitExpr(s.value, ownFrame);
          break;
        case "func":
          // A hoisted declaration (section 9.4): never `sameFrame` (that
          // marker is only ever set on the `Expr` form the generator
          // recovery returns), so always a separate frame from here on.
          for (const param of s.params) if (param.init !== undefined) visitExpr(param.init, false);
          visitStmts(s.body, false);
          break;
        case "iife":
          visitStmts(s.body, ownFrame);
          break;
        default:
          break; // decl, break, continue, directive, comment, raw
      }
    }
  };
  visitStmts(stmts, true);
  return n;
}

/**
 * The implicit/forwarding derived constructor (spec 28 section 9): hermesc
 * compiles a derived class with NO constructor of its own -- and an explicit
 * `constructor(...a) { super(...a); }`, which it lowers identically -- to
 *
 *     return __hbc_b_applyArguments(arguments, Object.getPrototypeOf(_eD_S), undefined, new.target);
 *
 * The helper (`src/runtime/helpers.ts`) is
 * `Reflect.construct(fn, slice(callerArgs), newTarget)` whenever `newTarget`
 * is not undefined, which is every construct call -- and a class constructor
 * cannot be reached any other way (13.3 throws before the body runs). That is
 * ES2024 15.7.14 step 14's default derived constructor byte for byte, so the
 * rewrite to `constructor(...args) { super(...args); }` is an identity given
 * what this function proves: the forwarded target is this class's own
 * `Object.getPrototypeOf(<binding>)` (the section 4 evidence, unchanged), the
 * new.target is the frame's own literal, the `arguments` object is the one the
 * forward consumes and is read nowhere else, and the constructor declares no
 * parameters of its own.
 *
 * Section 9.5's residue: some constructors (136 of 147 on
 * react-navigation-example-0.85.3) end `r0 = __hbc_b_applyArguments(...);
 * return r0;` -- a store, then `return <ident>` -- rather than `return
 * __hbc_b_applyArguments(...)` directly. That is still the same identity
 * (returning a value bound one statement earlier is not observable), so this
 * matcher dereferences a `return <ident>` back through exactly ONE
 * immediately-preceding `<ident> = <call>` store, mirroring `derefChain`'s own
 * conservatism about a register reused after its move: the store must sit
 * directly before the `return` (no statement between them -- there is nothing
 * to "search past" the way `derefChain` searches for a store, because a
 * reused register would make the return read the *later* value, not the
 * call's result), and the ident must have no other read or write anywhere in
 * the body (register scope: never followed into a nested closure, same as
 * every other check here). Once dereferenced, the call found this way goes
 * through every check below exactly as `return call(...)` would; the store
 * statement itself is simply never added to `head`; it is consumed by the
 * forward the same way the direct shape's `return` statement is.
 */
function foldForwardBody(module: readonly Stmt[], cls: ClassExpr, body: readonly Stmt[], params: readonly Param[]): { readonly body: readonly Stmt[]; readonly params: readonly Param[] } | SuperRefusal {
  // Shape: the forward is the constructor's LAST statement (or the statement
  // immediately before a `return <ident>` that only echoes it -- see above),
  // and everything before it is inert -- the `// fn#N` provenance comment
  // (kept), the "use strict" directive (DROPPED: the rebuilt constructor has
  // a non-simple parameter list and ES2024 15.2.1 forbids a directive
  // prologue there; a no-op, since a class body is strict code already,
  // ES2024 15.7), a hoisted `function` declaration this frame merely hosts
  // (kept -- a declaration runs no user code and is legal before `super()`),
  // a register `let` (kept only if something still reads it), and the
  // operand moves the forward itself consumed (deleted, exactly as the main
  // path deletes its own). Anything else is refused rather than guessed at.
  const last = body[body.length - 1];
  if (last === undefined || last.k !== "return" || last.arg === null || (last.arg.k !== "call" && last.arg.k !== "ident")) {
    return { code: "R-SC9", reason: "the applyArguments forward is not the constructor's last statement" };
  }
  let call: Extract<Expr, { k: "call" }>;
  let at: number;
  // Section 9.7's residue: the real shape on react-navigation is
  // `name = applyArguments(...)` [= super(...args)] followed by several more
  // statements that read `name` before `return name;` -- either a field
  // install (`name.<prop> = <expr>;`, an ordinary class field) or a capture
  // of the receiver into an env slot (`_eD_S = name;`) so a nested closure
  // can read it (an arrow class field: `handle = () => this.x`, which the
  // emitter compiles by capturing the receiver into the frame's own env slot
  // *before* creating the closure, since the closure is created before
  // `super()` ever runs). `receiverAliases` records every name this matcher
  // has proved holds the receiver -- `name` itself, plus every env slot
  // proved to hold it by exactly one store, so a later install may target
  // either. Only `name` itself is ever substituted for `this` below: an
  // aliased env slot needs no substitution at all, because the nested
  // closure that reads it keeps working unchanged once the capture
  // statement's own right-hand side reads `this` instead of `name`.
  const receiverAliases = new Set<string>();
  let tail: readonly Stmt[] = [];
  let receiverName: string | null = null;
  if (last.arg.k === "call") {
    call = last.arg;
    at = body.length - 1;
  } else {
    const name = last.arg.name;
    receiverName = name;
    receiverAliases.add(name);
    let storeIdx = -1;
    for (let i = body.length - 2; i >= 0; i--) {
      const st = simpleStore(body[i]!);
      if (st !== null && st.name === name) { storeIdx = i; break; }
    }
    if (storeIdx < 0) {
      return { code: "R-SC9", reason: "the constructor returns an identifier not stored anywhere in its body" };
    }
    const found: Stmt[] = [];
    for (let i = storeIdx + 1; i < body.length - 1; i++) {
      const st = body[i]!;
      const alias = simpleStore(st);
      if (alias !== null && alias.value.k === "ident" && receiverAliases.has(alias.value.name) && ENV_SLOT.test(alias.name) && identUses(body, alias.name).writes === 1) {
        receiverAliases.add(alias.name);
        found.push(st);
        continue;
      }
      // Anything else that still reads the receiver -- a bare call passing
      // it as an argument, for instance -- is the same "used elsewhere"
      // refusal `identUses`'s reads-count check gave before this section
      // existed, just detected structurally now that a run of accepted
      // statements can sit between the store and the return.
      const usedElsewhereReason = (): SuperRefusal | null => {
        let reads = false;
        walk([st], { expr: (e) => { if (e.k === "ident" && receiverAliases.has(e.name)) reads = true; } });
        return reads ? { code: "R-SC9", reason: `the forwarding constructor stores its result in ${name}, which is used elsewhere in the body` } : null;
      };
      // A class field is a define, not a [[Set]] (huntq-1214, constructs/1280):
      // the emitter spells the install `Object.defineProperty(name, "<key>",
      // {value: <expr>, ...})`. Same contract as the store spelling below --
      // a literal key on the receiver (or an alias), a descriptor that never
      // reads the forward's own register. Unlike the store spelling, the
      // value is inline, so an arrow field's closure sits INSIDE the
      // descriptor and reads the env-slot alias the capture statement above
      // assigned (`return _eD_S.x`): that read is the point of the capture
      // and survives the rewrite unchanged, so only `name` itself counts.
      const define = defineInstall(st);
      if (define !== null && define.obj.k === "ident" && receiverAliases.has(define.obj.name)) {
        let readsReceiver = false;
        walk([{ k: "expr", expr: define.descriptor }], { expr: (e) => { if (e.k === "ident" && e.name === name) readsReceiver = true; } });
        if (readsReceiver) return { code: "R-SC9", reason: `a field define after the forward (${define.obj.name}.${define.key}) reads the receiver itself` };
        found.push(st);
        continue;
      }
      if (st.k !== "expr" || st.expr.k !== "assign") return usedElsewhereReason() ?? { code: "R-SC9", reason: "the forwarding constructor runs a statement after the forward that is neither a field install nor a receiver capture" };
      const t = st.expr.target;
      if (t.k !== "member" || t.obj.k !== "ident" || !receiverAliases.has(t.obj.name)) {
        return usedElsewhereReason() ?? { code: "R-SC9", reason: "the forwarding constructor runs a statement after the forward that is neither a field install nor a receiver capture" };
      }
      if (t.computed || t.prop.k !== "lit") {
        return { code: "R-SC9", reason: `a field install after the forward writes a computed key on ${t.obj.name}` };
      }
      let readsReceiver = false;
      walk([{ k: "expr", expr: st.expr.value }], { expr: (e) => { if (e.k === "ident" && receiverAliases.has(e.name)) readsReceiver = true; } });
      if (readsReceiver) return { code: "R-SC9", reason: `a field install after the forward (${t.obj.name}.${t.prop.text}) reads the receiver itself` };
      found.push(st);
    }
    tail = found;
    const store = simpleStore(body[storeIdx]!)!;
    if (identUses(body, name).writes !== 1 || mentionedInNestedFunction(body, name)) {
      return { code: "R-SC9", reason: `the forwarding constructor stores its result in ${name}, which is used elsewhere in the body` };
    }
    if (store.value.k !== "call") {
      return { code: "R-SC9", reason: `the statement stored into ${name} before the return is not the applyArguments forward` };
    }
    call = store.value;
    at = storeIdx;
  }
  if (!isIdentNamed(call.callee, APPLY_ARGUMENTS)) return { code: "R-SC9", reason: "the constructor's last statement is not the applyArguments forward" };
  if (params.length > 0) return { code: "R-SC9", reason: `the forwarding constructor declares ${params.length} parameter(s) of its own` };
  if (argumentsUses(body) !== 1) return { code: "R-SC9", reason: "`arguments` is read somewhere other than the forward itself" };
  let head: readonly Stmt[] = [];
  for (let i = 0; i < at; i++) {
    const st = body[i]!;
    if (st.k === "comment" || st.k === "func" || st.k === "decl") { head = [...head, st]; continue; }
    if (st.k === "directive") {
      if (st.text !== "use strict") return { code: "R-SC9", reason: `the forwarding constructor carries the directive "${st.text}", which the rebuilt non-simple parameter list cannot keep` };
      continue;
    }
    const store = simpleStore(st);
    if (store === null || (!isInertValue(store.value) && !isObjectCall(store.value, "getPrototypeOf", 1))) return { code: "R-SC9", reason: "the forwarding constructor runs a statement the forward did not consume" };
    head = [...head, st];
  }

  if (call.args.length !== 4) return { code: "R-SC8", reason: `the applyArguments forward takes ${call.args.length} arguments, not the measured 4` };
  const [callerArgs, target, thisArg, newTarget] = call.args as readonly Expr[];
  if (callerArgs!.k !== "argumentsObject") return { code: "R-SC8", reason: "the forwarded argument list is not the constructor's own arguments object" };
  const ta = derefChain(body, at, thisArg!);
  if (ta.k !== "lit" || ta.text !== "undefined") return { code: "R-SC8", reason: "the forward passes a receiver, so it is not the construct path" };
  const nt = derefChain(body, at, newTarget!);
  if (nt.k !== "lit" || nt.text !== "new.target") return { code: "R-SC8", reason: "the new.target argument is not the constructor's own new.target" };
  const callee = derefChain(body, at, target!);
  if (!isObjectCall(callee, "getPrototypeOf", 1)) return { code: "R-SC8", reason: "the forwarded target is not Object.getPrototypeOf(<class>)" };
  const bindingRef = callee.args[0]!;
  const binding = bindingRef.k === "ident" && ENV_SLOT.test(bindingRef.name) ? bindingRef : derefChain(body, at, bindingRef);
  if (binding.k !== "ident") return { code: "R-SC8", reason: "the forwarded target is not a single binding this rung can resolve" };
  if (!classBindingSlots(module, cls).has(binding.name)) return { code: "R-SC8", reason: `the forwarded target reads ${binding.name}, which is not provably this class's own binding` };

  // The operand moves are dead once the forward is a `super(...)`. Deleted one
  // at a time, in reverse, and only when nothing that survives -- a later head
  // statement, a nested closure -- still reads the target. A store that cannot
  // be deleted is a store this rung does not understand: refuse rather than
  // leave it (R-SC9).
  for (let i = head.length - 1; i >= 0; i--) {
    const st = simpleStore(head[i]!);
    if (st === null) continue;
    const rest = head.slice(i + 1);
    if (identUses(rest, st.name).reads > 0 || identUses(tail, st.name).reads > 0 || mentionedInNestedFunction(rest, st.name)) {
      return { code: "R-SC9", reason: `the forwarding constructor's store to ${st.name} is still read after the forward is rebuilt` };
    }
    head = [...head.slice(0, i), ...rest];
  }
  // Register declarations nothing reads any more go with them -- checked
  // across head AND tail together (section 9.7): an env slot the tail
  // captures the receiver into (`_eD_S = name;`) is declared in head but
  // only written in tail, so a head-only scan would see zero uses and drop
  // a declaration the tail statement below still needs.
  const declLive = (n: string): boolean => identUses(head, n).reads + identUses(head, n).writes + identUses(tail, n).reads + identUses(tail, n).writes > 0;
  head = head.filter((st) => st.k !== "decl" || st.names.some(declLive));

  // Section 9.7: every accepted tail statement is kept verbatim -- a field
  // install already reads the receiver only through `name`/an alias (proved
  // above), and a receiver-capture statement's right-hand side is exactly
  // `name`, so substituting `name` for `this` there (and nowhere else --
  // an aliased env slot is never itself substituted, see above) is the only
  // rewrite the tail needs.
  const substituted = receiverName === null ? tail : mapStmts(tail, (s) => s, (e) => (e.k === "ident" && e.name === receiverName ? THIS : e));

  // The rest parameter must shadow nothing a surviving statement reads,
  // the tail included -- a field's own value can already read the class's
  // rest parameter (`this.y = args.length`), which is fine (same binding);
  // anything else with that name must be renamed.
  const tailSoFar = [...head, ...substituted];
  let param = FORWARD_PARAM;
  for (let n = 2; identUses(tailSoFar, param).reads + identUses(tailSoFar, param).writes > 0; n++) param = `${FORWARD_PARAM}${n}`;

  const spread: Expr = { k: "spread", arg: { k: "ident", name: param } };
  const superStmt: Stmt = { k: "expr", expr: { k: "call", callee: SUPER, args: [spread] } };
  return { body: [...head, superStmt, ...substituted], params: [{ name: param, rest: true }] };
}

/** Rewrites one derived-class constructor body, or explains why not. Pure. */
export function foldSuperBody(module: readonly Stmt[], cls: ClassExpr, body: readonly Stmt[], params: readonly Param[] = []): { readonly body: readonly Stmt[]; readonly params?: readonly Param[] } | SuperRefusal {
  if (cls.superClass === null) return { code: "R-SC0", reason: "base class: there is no super() to rebuild" };

  // One super site, and it must be a top-level store in the constructor's own
  // frame. Anything else -- a second Reflect.construct (conditional super), one
  // buried in a loop/try/closure -- is refused rather than guessed at.
  // An `applyWithNewTarget` call counts only when its new.target operand is
  // the frame's own (a `new.target` literal or a register stored from one):
  // a `new F(...x)` inside the constructor is the same helper with F as the
  // new.target, and is not a super site.
  const ntRegs = new Set<string>();
  for (const st of body) { const v = simpleStore(st); if (v !== null && v.value.k === "lit" && v.value.text === "new.target") ntRegs.add(v.name); }
  const isOwnNt = (e: Expr): boolean => (e.k === "lit" && e.text === "new.target") || (e.k === "ident" && ntRegs.has(e.name));
  let sites = 0;
  walk(body, { expr: (e) => { if (reflectConstruct(e) !== null) sites++; else { const a = applyWithNewTarget(e); if (a !== null && isOwnNt(a.newTarget)) sites++; } } });
  let forwards = false;
  walk(body, { expr: (e) => { if (e.k === "call" && isIdentNamed(e.callee, APPLY_ARGUMENTS)) forwards = true; } });
  if (forwards) return foldForwardBody(module, cls, body, params);
  if (sites === 0) return { code: "R-SC0", reason: "constructor contains no Reflect.construct super site" };
  if (sites > 1) return { code: "R-SC2", reason: `constructor has ${sites} Reflect.construct sites, so no single super() call dominates the body` };

  let at = -1;
  for (let i = 0; i < body.length; i++) {
    const st = simpleStore(body[i]!);
    if (st !== null && (reflectConstruct(st.value) !== null || (applyWithNewTarget(st.value) !== null && isOwnNt(applyWithNewTarget(st.value)!.newTarget)))) { at = i; break; }
  }
  if (at < 0) return { code: "R-SC3", reason: "the super site is not a top-level store in the constructor's own frame (closure, loop or try)" };
  const site = superSite(simpleStore(body[at]!)!.value)!;
  if (site.thisArg !== undefined) {
    const ta = deref(body, at, site.thisArg);
    if (ta === null || ta.k !== "lit" || ta.text !== "undefined") return { code: "R-SC1", reason: "the spread super call passes a receiver, so it is not the construct path" };
  }

  // new.target: the third argument must provably be the constructor's own.
  const nt = deref(body, at, site.newTarget);
  if (nt === null || nt.k !== "lit" || nt.text !== "new.target") return { code: "R-SC1", reason: "the new.target argument is not the constructor's own new.target" };

  // The callee must be `Object.getPrototypeOf(<this class's own binding>)`.
  const callee = deref(body, at, site.callee);
  if (callee === null || !isObjectCall(callee, "getPrototypeOf", 1)) return { code: "R-SC1", reason: "the super constructor is not Object.getPrototypeOf(<class>)" };
  const bindingRef = callee.args[0]!;
  // Resolve the binding against the stores preceding the store the callee
  // itself came from, never the super site: hermesc reuses one register for
  // both the class load and the getPrototypeOf result whenever the
  // constructor is short of registers (`r2 = _e0_1; r2 =
  // Object.getPrototypeOf(r2)`, which is what a private-field install in a
  // derived constructor produces), and searching back from the site would
  // find that self-overwriting store again and answer "a call, not a
  // binding". This is `derefChain`'s own rule -- each hop resolves against
  // the stores that precede the hop it came from -- applied to the one hop
  // `deref` makes here. Spec 28 section 10.
  const binding = bindingRef.k === "ident" && ENV_SLOT.test(bindingRef.name) ? bindingRef : deref(body, calleeStoreAt(body, at, site.callee), bindingRef);
  if (binding === null || binding.k !== "ident") return { code: "R-SC1", reason: "the getPrototypeOf argument is not a single binding this rung can resolve" };
  if (!classBindingSlots(module, cls).has(binding.name)) return { code: "R-SC1", reason: `the superclass expression reads ${binding.name}, which is not provably this class's own binding` };

  // The argument list: an array literal at the site, or (the spread
  // lowering) one materialised before it -- section 11. Any other shape keeps
  // its lowering (R-SC7).
  const built = spreadArgs(body, at, site.args);
  if (typeof built === "string") return { code: "R-SC7", reason: built };
  const args = built.args;
  const buildStmts = new Set(built.consumed);

  // The stand-in: the register the construct writes, plus the `SelectObject`
  // move that immediately follows it when the two use different registers.
  const dest = simpleStore(body[at]!)!.name;
  const standins = new Set<string>([dest]);
  const consumed = new Set<number>([at]);
  const next = at + 1 < body.length ? simpleStore(body[at + 1]!) : null;
  if (next !== null && isIdentNamed(next.value, dest)) { standins.add(next.name); consumed.add(at + 1); }

  // Delete the dead "super() called twice" guard, and its `T = <empty>` store
  // when nothing can read `T` before the next write to it.
  let guardName: string | null = null;
  // A dead store that is also `T`'s own declaration (`let T = __hbc_empty;`)
  // leaves a bare `let T;` behind when `T` is still mentioned after it:
  // deleting it outright left the next `T = ...` undeclared, a ReferenceError
  // in a (strict) class body (rt-fcall4, fixture 110's FocusManager).
  const replaced = new Map<number, Stmt>();
  for (let i = at + 1; i + 1 < body.length; i++) {
    if (isFoldedSuperTwiceGuard(body[i])) {
      consumed.add(i);
      break;
    }
    const name = isSuperTwiceGuard(body[i]!, body[i + 1]);
    if (name === null) continue;
    consumed.add(i + 1);
    const rest = body.slice(i + 2);
    const after = simpleStore(rest[0] ?? { k: "comment", text: "" });
    const deadStore = (after !== null && after.name === name && identUses([{ k: "expr", expr: after.value }], name).reads === 0)
      || (identUses(rest, name).reads + identUses(rest, name).writes === 0 && !mentionedInNestedFunction(rest, name));
    if (deadStore) {
      const decl = body[i]!;
      const stillNamed = identUses(rest, name).reads + identUses(rest, name).writes > 0 || mentionedInNestedFunction(rest, name);
      if (decl.k === "init" && stillNamed) replaced.set(i, { k: "decl", kind: decl.kind, names: [name], ...(decl.origin !== undefined ? { origin: decl.origin } : {}) });
      else consumed.add(i);
    }
    guardName = name;
    break;
  }
  void guardName;

  const tailStmts = body.map((s, i) => replaced.get(i) ?? s).filter((_s, i) => i > at && !consumed.has(i));
  for (const name of standins) {
    if (mentionedInNestedFunction(body, name)) return { code: "R-SC5", reason: `the stand-in register ${name} also occurs inside a nested closure, where it is a different frame's local` };
    // A store whose value is a call and whose very next statement is an
    // unconditional `throw` can never be read: it is the brand-check noise
    // hermesc emits in a private-field constructor (`r2 =
    // __hbc_b_throwTypeError("Cannot initialize private field twice.");
    // throw ...;`). `ctor-this` already discounts exactly these for R-CT3
    // (spec 26 section 5 item 3) and the writer below demotes each to its
    // bare call, so the substituted body stays legal JS. Spec 28 section 10.
    if (identUses(tailStmts, name).writes - deadCallStores(tailStmts, name) > 0) return { code: "R-SC4", reason: `the stand-in register ${name} is written again after the super call` };
  }

  const superStmt: Stmt = { k: "expr", expr: { k: "call", callee: SUPER, args: [...args] } };
  // The operand stores the super call consumed are dead once it is a `super(...)`:
  // `rN = new.target`, `rN = <the class binding slot>`, `rM = Object.getPrototypeOf(rN)`
  // and the `Mov` into the call frame's `this` slot. Each one is deleted only
  // when its value provably cannot run user code AND its target has no
  // surviving read anywhere -- head, super arguments or tail. The
  // `getPrototypeOf` store qualifies only when it is the very store this site
  // read (a class is never a Proxy, so that one call has no trap to fire).
  const calleeName = site.callee.k === "ident" ? site.callee.name : null;
  let head = body.slice(0, at).filter((_s, i) => !buildStmts.has(i));
  for (let i = head.length - 1; i >= 0; i--) {
    const st = simpleStore(head[i]!);
    // An environment slot is read by the enclosing function or a sibling
    // closure, never by this body: a store to it is user state, not a
    // consumed operand (hunt2b-1214, fixture 1060).
    if (st === null || ENV_SLOT.test(st.name)) continue;
    const isConsumedGetProto = calleeName !== null && st.name === calleeName && isObjectCall(st.value, "getPrototypeOf", 1);
    if (!isInertValue(st.value) && !isConsumedGetProto) continue;
    if (identUses(head.slice(i + 1), st.name).reads > 0) continue;
    if (args.some((a) => identUses([{ k: "expr", expr: a }], st.name).reads > 0)) continue;
    if (identUses(tailStmts, st.name).reads > 0) continue;
    if (mentionedInNestedFunction(body, st.name)) continue;
    head = [...head.slice(0, i), ...head.slice(i + 1)];
  }
  // `mapStmts` is post-order, so a surviving dead store reads as
  // `this = f(...)` (or is still the `init` that declared the stand-in) by the
  // time this sees it; both are demoted to the bare call, the same way
  // `ctor-this`'s writer does it. The guard above proved there is no *live*
  // store left to confuse with one.
  const demote = (s: Stmt): Stmt => {
    if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "this") return { ...s, expr: s.expr.value };
    if (s.k === "init" && standins.has(s.name)) return { k: "expr", expr: s.value, ...(s.origin !== undefined ? { origin: s.origin } : {}) };
    if (s.k === "decl") return { ...s, names: s.names.filter((n) => !standins.has(n) || identUses(body.slice(0, at), n).reads + identUses(body.slice(0, at), n).writes > 0) };
    return s;
  };
  const tail = mapStmts(tailStmts, demote, (e) => (e.k === "ident" && standins.has(e.name) ? THIS : e))
    .filter((s) => !(s.k === "decl" && s.names.length === 0));
  // A derived constructor that falls off its end yields its `this` binding, and
  // the super() above dominates the end, so a trailing `return this;` is noise.
  const last = tail[tail.length - 1];
  const trimmed = last !== undefined && last.k === "return" && last.arg !== null && last.arg.k === "this" ? tail.slice(0, -1) : tail;
  return { body: [...head, superStmt, ...trimmed] };
}

export function foldAll(before: readonly Stmt[], onRefusal?: (cls: ClassExpr, r: SuperRefusal) => void): { readonly after: readonly Stmt[]; readonly folded: readonly string[] } {
  const replacements = new Map<Expr, Expr>();
  const folded: string[] = [];
  for (const cls of classesIn(before)) {
    const ctor = ctorMember(cls);
    if (ctor === null) continue;
    const outcome = foldSuperBody(before, cls, ctor.body, ctor.params);
    if ("code" in outcome) {
      if (outcome.code !== "R-SC0") onRefusal?.(cls, outcome);
      continue;
    }
    const members = cls.members.map((m) => (m.value === ctor ? { ...m, value: { ...ctor, params: outcome.params ?? ctor.params, body: outcome.body } } : m));
    replacements.set(cls, { ...cls, members });
    folded.push(cls.name ?? "<anonymous>");
  }
  if (replacements.size === 0) return { after: before, folded: [] };
  return { after: mapStmts(before, (s) => s, (e) => replacements.get(e) ?? e), folded };
}

export function match(before: readonly Stmt[], ctx: PassContext): Match<readonly Stmt[], SuperCallGroup> | null {
  const { folded } = foldAll(before, (_cls, r) => ctx.refuse?.(before, `${r.code}: ${r.reason}`));
  if (folded.length === 0) return null;
  return { root: before, nodes: [before], data: { folded }, at: { functionIndex: ctx.functionIndex, offset: 0 } };
}

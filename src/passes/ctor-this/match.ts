// ctor-this matcher -- docs/specs/passes/26-ctor-this.md, readability row R12.
//
// A Hermes base-class constructor allocates its own receiver: the body opens
// with `GetNewTarget` + `GetById "prototype"` + `NewObjectWithParent`, keeps
// the allocated object in a register, and returns it. `src/emit/lower.ts`
// lowers that faithfully (`NewObjectWithParent` -> `Object.create(p === null
// ? null : typeof p === "object" || typeof p === "function" ? p :
// Object.prototype)`), so a recovered
// `class` currently reads
//
//     constructor(a1) {
//       let r1 = new.target.prototype;
//       r1 = Object.create(r1 === null ? null : typeof r1 === "object" || typeof r1 === "function" ? r1 : Object.prototype);
//       r1.x = a1;
//       return r1;
//     }
//
// For a BASE class that register is, by definition, the value the language
// itself binds to `this` on entry: [[Construct]] runs
// OrdinaryCreateFromConstructor(newTarget, "%Object.prototype%") before the
// body, which is exactly `Object.create(new.target.prototype)`, and an
// explicit `return <that object>` from a base constructor is what `new`
// yields anyway. So the whole stand-in can be replaced by the real `this`
// with no observable change -- and doing so is what lets `private-fields`
// fold `AddOwnPrivateBySym` back into a real `#name` declaration, since a
// native private field can only ever brand the object the class's own
// [[Construct]] created (docs/BUGS.md 2026-09-01 "class private fields").
//
// Refusals (spec 26 section 6): a derived class (`superClass !== null`) --
// its `this` comes from `super()`, never from an allocation of its own, so
// there is nothing here to prove (R-CT1); the `Object.assign(Object.create(
// new.target.prototype), {...})` seeded form 32-class-basic compiles to,
// which folds a field-initialiser buffer into the allocation (R-CT2); a
// register that is written anywhere else in the frame, or returned from only
// some paths (R-CT3/R-CT4); and a stand-in register mentioned inside a nested
// closure, where the same register NUMBER is a different frame's local and
// substituting `this` would be a silent miscompile (R-CT5).
import type { Expr, Stmt } from "../ast.ts";
import { deadCallStores, identUses, mapStmts, stmtLists, walk } from "../ast.ts";
import type { Match, PassContext } from "../types.ts";
import { isNewObjectParentOf } from "../ast.ts";

export interface CtorThisGroup {
  /** Display name of every class whose constructor this rung rewrote, in
   *  tree order (`"<anonymous>"` for a class expression with no name). */
  readonly folded: readonly string[];
}

export type ClassExpr = Extract<Expr, { k: "class" }>;

const THIS: Expr = { k: "this" };

function isIdentNamed(e: Expr, name: string): boolean {
  return e.k === "ident" && e.name === name;
}

/** A statement storing into one named variable, in either spelling the
 *  emitter uses (`k:"init"` the first time, `k:"expr"` + `assign` after). */
function simpleStore(s: Stmt): { readonly name: string; readonly value: Expr } | null {
  if (s.k === "init") return { name: s.name, value: s.value };
  if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident") return { name: s.expr.target.name, value: s.expr.value };
  return null;
}

/** `new.target.prototype` -- `new.target` is a `lit` node (`src/emit/function.ts`
 *  `newTargetExpr`), so this is a non-computed member on that literal. */
function isNewTargetPrototype(e: Expr): boolean {
  if (e.k !== "member" || e.computed) return false;
  return e.obj.k === "lit" && e.obj.text === "new.target" && e.prop.k === "lit" && e.prop.text === "prototype";
}

/** `Object.create(<reg> === null ? null : typeof <reg> === "object" ||
 *  typeof <reg> === "function" ? <reg> : Object.prototype)` --
 *  `NewObjectWithParent`'s lowering, byte for byte (the shared
 *  `newObjectParent` of `src/emit/ast.ts`). */
function isNewObjectWithParent(e: Expr, reg: string): boolean {
  if (e.k !== "call" || e.args.length !== 1) return false;
  const callee = e.callee;
  if (callee.k !== "member" || callee.computed || callee.obj.k !== "ident" || callee.obj.name !== "Object") return false;
  if (callee.prop.k !== "lit" || callee.prop.text !== "create") return false;
  return isNewObjectParentOf(e.args[0]!, (x) => isIdentNamed(x, reg));
}

/** The SEEDED allocation (spec 26 section 6, R-CT2 until 2026-09-05):
 *  `{__proto__: new.target.prototype, ...}`, which is how lower prints the
 *  `NewObjectWithBufferAndParent` hermesc emits for a base class that has
 *  public field initialisers -- the field buffer is folded into the
 *  allocation itself (32-class-basic). Was `Object.assign(Object.create(
 *  new.target.prototype), {...})` until hunt9-1214 (constructs/1045): a
 *  [[Set]] per key, where the VM defines them. Returns the seed object
 *  literal (the entries after `__proto__:`), or null when this is not that
 *  shape (a spread, a computed key or a second, own "__proto__" key keeps
 *  the refusal). */
function seededAllocation(e: Expr, protoReg?: string): Expr | null {
  if (e.k !== "object" || e.props.length === 0) return null;
  const [head, ...rest] = e.props;
  if (!("key" in head!) || head.computed || head.key !== "__proto__") return null;
  if (!(protoReg === undefined ? isNewTargetPrototype(head.value) : isIdentNamed(head.value, protoReg))) return null;
  for (const p of rest) if (!("key" in p) || p.computed || p.key === "__proto__" || p.key === '"__proto__"') return null;
  return { k: "object", props: rest };
}

/** The class's own `constructor` member, exactly as `class-recover` installs
 *  it (and as `private-fields` finds it). */
export function ctorMember(cls: ClassExpr): Extract<Expr, { k: "func" }> | null {
  const m = cls.members.find((m) => m.kind === "method" && !m.static && m.key.k === "ident" && m.key.name === "constructor");
  return m !== undefined && m.value !== null && m.value.k === "func" ? m.value : null;
}

/** True when `reg` appears as an identifier inside ANY nested `func` body
 *  reachable from `body`. A register name never denotes the same binding
 *  across a function boundary (`IdentUses.nested`'s doc comment: Hermes
 *  restarts `r0` per function), so such an occurrence is a *different*
 *  variable that `mapStmts`'s frame-blind substitution would rewrite to
 *  `this` anyway -- R-CT5 refuses instead. */
function mentionedInNestedFunction(body: readonly Stmt[], reg: string): boolean {
  let found = false;
  const scanFunc = (fnBody: readonly Stmt[]): void => {
    walk(fnBody, { expr: (n) => { if (isIdentNamed(n, reg)) found = true; } });
  };
  walk(body, {
    stmt: (s) => { if (s.k === "func") scanFunc(s.body); },
    expr: (e) => { if (e.k === "func") scanFunc(e.body); },
  });
  return found;
}

/** True when `name` is declared by this body itself -- a bare `let a, b;`
 *  prologue or the `k:"init"` spelling -- rather than inherited from an
 *  enclosing scope. `stmtLists` stops at a `func` boundary, so a nested
 *  closure's own declaration of the same name never counts. */
function declaredInBody(body: readonly Stmt[], name: string): boolean {
  for (const list of stmtLists(body)) {
    for (const s of list) {
      if (s.k === "decl" && s.names.includes(name)) return true;
      if (s.k === "init" && s.name === name) return true;
    }
  }
  return false;
}

/** Every `return` in the constructor's OWN frame: `stmtLists` stops at a
 *  `func` boundary, so a nested closure's returns are never counted. */
function frameReturns(body: readonly Stmt[]): readonly Extract<Stmt, { k: "return" }>[] {
  const out: Extract<Stmt, { k: "return" }>[] = [];
  for (const list of stmtLists(body)) for (const s of list) if (s.k === "return") out.push(s);
  return out;
}

export interface CtorRefusal {
  readonly code: string;
  readonly reason: string;
}

/** Rewrites one base-class constructor body, or explains why not. Pure. */
export function foldCtorBody(cls: ClassExpr, body: readonly Stmt[], objectBound = false): { readonly body: readonly Stmt[] } | CtorRefusal {
  if (cls.superClass !== null) return { code: "R-CT1", reason: "derived class: `this` comes from super(), not from an allocation this rung can prove" };

  // The stand-in must be the first executable statement (pair): everything
  // before it may only be a comment, a directive or a bare declaration.
  let at = 0;
  while (at < body.length && (body[at]!.k === "comment" || body[at]!.k === "directive" || body[at]!.k === "decl")) at++;
  const first = at < body.length ? simpleStore(body[at]!) : null;
  if (first === null) return { code: "R-CT0", reason: "constructor does not open with the new.target.prototype stand-in" };
  // Two spellings of the same allocation. PLAIN: `rP = new.target.prototype;
  // rO = Object.create(rP === null ? ...)` -- one register at v98, two at v99.
  // SEEDED: `rO = Object.assign(Object.create(new.target.prototype), {...})`,
  // the field-initialiser form; a single statement, one register.
  let seed = seededAllocation(first.value);
  let reg: string;
  let protoReg: string;
  let span: number;
  if (seed !== null) {
    reg = first.name;
    protoReg = first.name;
    span = 1;
    // The seed literal is evaluated BEFORE the assignment to `reg`, so a read
    // of `reg` inside it would see the pre-allocation value; substituting
    // `this` there would not be an identity substitution.
    if (identUses([{ k: "expr", expr: seed }], reg).reads > 0) return { code: "R-CT2", reason: "the seed literal reads the stand-in register it is about to become" };
  } else if (isNewTargetPrototype(first.value)) {
    protoReg = first.name;
    const second = at + 1 < body.length ? simpleStore(body[at + 1]!) : null;
    // SEEDED-SPLIT: `rP = new.target.prototype; rO = Object.assign(Object.
    // create(rP), {...})` -- the seeded form with its prototype read left a
    // statement of its own, because folding it into the call would move it
    // after the `Object`/`.assign`/`.create` reads (spec 02 R1a
    // evaluation-order rule, fix-jsx-read-order). Same allocation, same fold.
    const splitSeed = second === null ? null : seededAllocation(second.value, protoReg);
    if (second !== null && splitSeed !== null) {
      seed = splitSeed;
      if (identUses([{ k: "expr", expr: splitSeed }], second.name).reads > 0 || identUses([{ k: "expr", expr: splitSeed }], protoReg).reads > 0) return { code: "R-CT2", reason: "the seed literal reads the stand-in register it is about to become" };
    } else if (second === null || !isNewObjectWithParent(second.value, protoReg)) return { code: "R-CT0", reason: "constructor does not open with the new.target.prototype stand-in" };
    reg = second.name;
    span = 2;
  } else {
    if (first.value.k === "object" && first.value.props[0] !== undefined && "key" in first.value.props[0] && first.value.props[0].key === "__proto__" && isNewTargetPrototype(first.value.props[0].value)) return { code: "R-CT2", reason: "constructor allocates its receiver in a seeded form ({__proto__: new.target.prototype, ...}) this rung does not fold yet" };
    return { code: "R-CT0", reason: "constructor does not open with the new.target.prototype stand-in" };
  }
  // R-CT6: the seeded fold prints a call through the global `Object`; where
  // the site binds that name itself the call would reach the local instead.
  if (seed !== null && objectBound) return { code: "R-CT6", reason: "the site binds the name `Object`, which the seeded fold's `Object.defineProperties` would resolve to" };
  // Both holders must be the constructor's OWN locals. A register name is
  // the usual spelling, but not the guaranteed one: `var-naming` runs on a
  // constructor's own function long before `class-recover` moves its body
  // into the class node, so by the time this rung sees it the pair may
  // already read `prototype`/`create`/`assign`. What matters is not the
  // spelling but that the name is declared in this body -- substituting
  // `this` for a name that lives in an enclosing scope would rewrite
  // someone else's variable.
  if (!declaredInBody(body, reg) || !declaredInBody(body, protoReg)) return { code: "R-CT0", reason: "the stand-in holder is not declared in the constructor body" };

  // Exactly two writes in this frame: the two statements above. `identUses`
  // counts an `init` and an `assign` target alike and never follows a
  // register into a nested frame, so a third write anywhere -- including one
  // buried inside an expression -- refuses here.
  const uses = identUses(body, reg);
  const dead = deadCallStores(body, reg);
  const allocWrites = span === 1 ? 1 : protoReg === reg ? 2 : 1;
  if (uses.writes !== allocWrites + dead) return { code: "R-CT3", reason: `the stand-in register is written ${uses.writes} times, not exactly the ${allocWrites} the allocation needs (plus ${dead} provably dead store(s))` };
  if (mentionedInNestedFunction(body, reg)) return { code: "R-CT5", reason: "the stand-in register name also occurs inside a nested closure, where it is a different frame's local" };

  const returns = frameReturns(body);
  if (returns.length === 0) return { code: "R-CT4", reason: "constructor never returns the stand-in" };
  for (const r of returns) if (r.arg === null || !isIdentNamed(r.arg, reg)) return { code: "R-CT4", reason: "some return does not return the stand-in" };

  // The seeded form's entries are DEFINES on the object it seeds, which IS
  // `this`: `Object.defineProperties(this, Object.getOwnPropertyDescriptors(
  // {...}))`, one statement in place of one. Never `Object.assign(this, ...)`
  // -- a [[Set]] per key runs an inherited setter of a field's name and
  // throws on a getter-only one (hunt9-1214, constructs/1045).
  const objCall = (name: string, args: readonly Expr[]): Expr => ({ k: "call", callee: { k: "member", obj: { k: "ident", name: "Object" }, prop: { k: "lit", text: name }, computed: false }, args });
  const seededReplacement: Stmt = { k: "expr", expr: objCall("defineProperties", [THIS, objCall("getOwnPropertyDescriptors", [seed ?? THIS])]) };
  const kept = seed !== null && span === 1 ? body.map((s, i) => (i === at ? seededReplacement : s)) : seed !== null ? body.flatMap((s, i) => (i === at ? [] : i === at + 1 ? [seededReplacement] : [s])) : body.filter((_s, i) => i !== at && i !== at + 1);
  // The prototype temporary, when it is a register of its own, must die with
  // the allocation: anything still reading or writing it after the two
  // statements go is a use this rung has not accounted for.
  if (protoReg !== reg && span === 2) {
    const p = identUses(kept, protoReg);
    if (p.reads + p.writes > 0) return { code: "R-CT3", reason: "the prototype temporary outlives the allocation" };
  }
  // `mapStmts` is post-order, so by the time `fs` sees a statement its own
  // expressions have already had `reg` substituted: a surviving dead store
  // reads as `this = f(...)` (or is still the `init` that declared `reg`),
  // and both are demoted to the bare call. Nothing else can produce a
  // `this` assignment target, and the guard above proved there is no
  // *live* store left to confuse with one.
  const demote = (s: Stmt): Stmt => {
    if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "this") return { ...s, expr: s.expr.value };
    if (s.k === "init" && s.name === reg) return { k: "expr", expr: s.value, ...(s.origin !== undefined ? { origin: s.origin } : {}) };
    if (s.k === "decl") return { ...s, names: s.names.filter((n) => n !== reg && n !== protoReg) };
    return s;
  };
  const substituted = mapStmts(kept, demote, (e) => (isIdentNamed(e, reg) ? THIS : e)).filter((s) => !(s.k === "decl" && s.names.length === 0));
  // A base constructor that falls off its end yields `this`, so a trailing
  // `return this;` is pure noise. Only the tail one goes: an earlier return
  // is a real early exit.
  const last = substituted[substituted.length - 1];
  const out = last !== undefined && last.k === "return" && last.arg !== null && last.arg.k === "this" ? substituted.slice(0, -1) : substituted;
  return { body: out };
}

/** Every recovered `class` node in `before`, in tree order. */
export function classesIn(before: readonly Stmt[]): readonly ClassExpr[] {
  const found: ClassExpr[] = [];
  walk(before, { expr: (e) => { if (e.k === "class") found.push(e); } });
  return found;
}

/** True when `name` is bound anywhere in `stmts`, nested functions and
 *  classes included: a declaration, a function or class name, a parameter,
 *  a catch parameter or an assignment target. Conservative on purpose (an
 *  inner binding that does not enclose the class still counts). */
export function bindsName(stmts: readonly Stmt[], name: string): boolean {
  let found = false;
  const params = (ps: readonly { readonly name: string }[]): void => { if (ps.some((p) => p.name === name)) found = true; };
  walk(stmts, {
    stmt: (t) => {
      if (t.k === "decl" && t.names.includes(name)) found = true;
      else if (t.k === "init" && t.name === name) found = true;
      else if (t.k === "func") { if (t.name === name) found = true; params(t.params); }
      else if (t.k === "try" && t.param === name) found = true;
    },
    expr: (e) => {
      if (e.k === "assign" && e.target.k === "ident" && e.target.name === name) found = true;
      else if (e.k === "func") { if (e.name === name) found = true; params(e.params); }
      else if (e.k === "class" && e.name === name) found = true;
    },
  });
  return found;
}

export interface CtorScope {
  /** The whole function the site is in (`ctx.fnBody`), when known. */
  readonly fnBody?: readonly Stmt[];
  /** Its parameter names (`ctx.fnParams`). */
  readonly boundNames?: readonly string[];
}

export function foldAll(before: readonly Stmt[], onRefusal?: (cls: ClassExpr, r: CtorRefusal) => void, scope?: CtorScope): { readonly after: readonly Stmt[]; readonly folded: readonly string[] } {
  const objectBound = (scope?.boundNames ?? []).includes("Object") || bindsName(before, "Object") || (scope?.fnBody !== undefined && bindsName(scope.fnBody, "Object"));
  const replacements = new Map<Expr, Expr>();
  const folded: string[] = [];
  for (const cls of classesIn(before)) {
    const ctor = ctorMember(cls);
    if (ctor === null) continue;
    const outcome = foldCtorBody(cls, ctor.body, objectBound);
    if ("code" in outcome) {
      if (outcome.code !== "R-CT0") onRefusal?.(cls, outcome);
      continue;
    }
    const members = cls.members.map((m) => (m.value === ctor ? { ...m, value: { ...ctor, body: outcome.body } } : m));
    replacements.set(cls, { ...cls, members });
    folded.push(cls.name ?? "<anonymous>");
  }
  if (replacements.size === 0) return { after: before, folded: [] };
  return { after: mapStmts(before, (s) => s, (e) => replacements.get(e) ?? e), folded };
}

export function scopeOf(ctx: PassContext): CtorScope {
  return { ...(ctx.fnBody !== undefined ? { fnBody: ctx.fnBody } : {}), ...(ctx.fnParams !== undefined ? { boundNames: ctx.fnParams.names } : {}) };
}

export function match(before: readonly Stmt[], ctx: PassContext): Match<readonly Stmt[], CtorThisGroup> | null {
  const { folded } = foldAll(before, (_cls, r) => ctx.refuse?.(before, `${r.code}: ${r.reason}`), scopeOf(ctx));
  if (folded.length === 0) return null;
  return { root: before, nodes: [before], data: { folded }, at: { functionIndex: ctx.functionIndex, offset: 0 } };
}

// P-1 F3 (docs/PERF-TESTS.md, "Parse-guard body stubs"): the stage-B parse
// guard (`parses`, ./ast.ts) prints the whole function it checks, nested
// function bodies included, and on a module factory that is megabytes per
// call. A nested body whose verdict the guard already holds under the exact
// same verdict context is replaced by its directive prologue before the
// print; the parse verdict is unchanged (proof: the F3 design note, sections
// 2-6). The verdict context, the memo key, is:
//   - the body's statement-list identity (lists are immutable),
//   - its params' list identity (param/body early errors),
//   - the strictness the body inherits (the wrapper's or any enclosing
//     function's prologue), exact: an unknowable prologue disables the walk,
//   - its own generator/async flags, and func vs iife.
// Never stubbed and never recorded: anything lexically inside a class
// (private names and `super` cross function boundaries), and anything at all
// when the tree holds text the printer does not generate (a `raw` statement,
// a `comment` with a line terminator `split("\n")` misses, a member comment
// holding `*/`): such text could pair tokens across a body's braces.
import type { Expr, Param, Stmt } from "../emit/ast.ts";
import { mapExprChildren } from "./ast.ts";

type FuncLike = Extract<Expr, { k: "func" }> | Extract<Stmt, { k: "func" }> | Extract<Stmt, { k: "iife" }>;

interface Key {
  readonly params: readonly Param[] | null; // null: an iife
  readonly strict: boolean;
  readonly generator: boolean;
  readonly async: boolean;
}

const okBodies = new WeakMap<readonly Stmt[], Key[]>();
const stubNodes = new WeakMap<FuncLike, FuncLike>();
const prologues = new WeakMap<readonly Stmt[], Prologue>();
const safeLists = new WeakMap<readonly Stmt[], boolean>();

interface Prologue {
  /** `null`: the prologue cannot be read exactly (opaque text in it). */
  readonly strict: boolean | null;
  /** The directive entries, in order: the stub body. */
  readonly kept: readonly Stmt[];
}

// One string-literal token, no line continuation, no raw line terminator.
const STRING_TOKEN = /^(?:"(?:[^"\\\n\r\u2028\u2029]|\\[^\n\r\u2028\u2029])*"|'(?:[^'\\\n\r\u2028\u2029]|\\[^\n\r\u2028\u2029])*')$/;
// The inside of print.ts's `"${text}"` directive line, as one string token.
const DIRECTIVE_TEXT = /^(?:[^"\\\n\r\u2028\u2029]|\\[^\n\r\u2028\u2029])*$/;

const safeComment = (text: string): boolean => !/[\r\u2028\u2029]/.test(text);

/** The directive prologue as print.ts prints it: leading `directive` stmts
 *  and bare string-`lit` expression stmts (print.ts prints those unparenthesised
 *  as `"…";`, so they ARE directives), with `comment` lines (whitespace to the
 *  parser) skipped. A directive is `use strict` iff its raw text is exactly
 *  that between matching quotes; an escaped spelling is not. */
function prologueOf(body: readonly Stmt[]): Prologue {
  const hit = prologues.get(body);
  if (hit !== undefined) return hit;
  let strict: boolean | null = false;
  const kept: Stmt[] = [];
  for (const s of body) {
    if (s.k === "comment") {
      if (safeComment(s.text)) continue;
      strict = null;
      break;
    }
    if (s.k === "directive") {
      if (!DIRECTIVE_TEXT.test(s.text)) {
        strict = null;
        break;
      }
      if (s.text === "use strict") strict = true;
      kept.push(s);
      continue;
    }
    if (s.k === "expr" && s.expr.k === "lit" && (s.expr.text.startsWith('"') || s.expr.text.startsWith("'"))) {
      if (!STRING_TOKEN.test(s.expr.text)) {
        strict = null;
        break;
      }
      if (s.expr.text.slice(1, -1) === "use strict") strict = strict === null ? null : true;
      kept.push(s);
      continue;
    }
    if (s.k === "raw") strict = null;
    break;
  }
  const p: Prologue = { strict, kept };
  prologues.set(body, p);
  return p;
}

/** `true` when `body`'s directive prologue makes it strict, `false` when it
 *  provably does not, `null` when it cannot be read exactly. */
export function prologueStrict(body: readonly Stmt[]): boolean | null {
  return prologueOf(body).strict;
}

// ---------------------------------------------------------------------------
// Shallow statement mapping (the children `stubKnown`/`recordVerified` need).
// `func`/`iife`/`classdecl` are the callers' own cases and never reach it.
// ---------------------------------------------------------------------------

function mapStmtShallow(s: Stmt, fx: (e: Expr) => Expr, fl: (l: readonly Stmt[]) => readonly Stmt[]): Stmt {
  switch (s.k) {
    case "expr": {
      const expr = fx(s.expr);
      return expr === s.expr ? s : { ...s, expr };
    }
    case "init": {
      const value = fx(s.value);
      return value === s.value ? s : { ...s, value };
    }
    case "if": {
      const test = fx(s.test), then = fl(s.then), els = fl(s.else);
      return test === s.test && then === s.then && els === s.else ? s : { ...s, test, then, else: els };
    }
    case "while": {
      const test = s.test === undefined ? undefined : fx(s.test);
      const body = fl(s.body);
      return test === s.test && body === s.body ? s : { ...s, ...(test === undefined ? {} : { test }), body };
    }
    case "do-while": {
      const test = fx(s.test), body = fl(s.body);
      return test === s.test && body === s.body ? s : { ...s, test, body };
    }
    case "for": {
      const init = s.init === null ? null : fx(s.init);
      const test = fx(s.test);
      const update = s.update === null ? null : fx(s.update);
      const body = fl(s.body);
      return init === s.init && test === s.test && update === s.update && body === s.body ? s : { ...s, init, test, update, body };
    }
    case "for-in":
    case "for-of": {
      const left = fx(s.left), right = fx(s.right), body = fl(s.body);
      return left === s.left && right === s.right && body === s.body ? s : { ...s, left, right, body };
    }
    case "labeled": {
      const body = fl(s.body);
      return body === s.body ? s : { ...s, body };
    }
    case "return": {
      const arg = s.arg === null ? null : fx(s.arg);
      return arg === s.arg ? s : { ...s, arg };
    }
    case "throw": {
      const arg = fx(s.arg);
      return arg === s.arg ? s : { ...s, arg };
    }
    case "try": {
      const block = fl(s.block), handler = fl(s.handler);
      const finalizer = s.finalizer === undefined ? undefined : fl(s.finalizer);
      return block === s.block && handler === s.handler && finalizer === s.finalizer ? s : { ...s, block, handler, ...(finalizer === undefined ? {} : { finalizer }) };
    }
    case "switch": {
      const disc = fx(s.disc);
      let changed = disc !== s.disc;
      const cases = s.cases.map((c) => {
        const test = c.test === null ? null : fx(c.test);
        const body = fl(c.body);
        if (test === c.test && body === c.body) return c;
        changed = true;
        return { ...c, test, body };
      });
      return changed ? { ...s, disc, cases } : s;
    }
    default:
      return s; // decl, break, continue, directive, comment, raw (+ the callers' func/iife/classdecl)
  }
}

const mapList = (list: readonly Stmt[], f: (s: Stmt) => Stmt): readonly Stmt[] => {
  let out: Stmt[] | null = null;
  for (let i = 0; i < list.length; i++) {
    const s = list[i]!;
    const t = f(s);
    if (t !== s && out === null) out = list.slice(0, i);
    if (out !== null) out.push(t);
  }
  return out ?? list;
};

// ---------------------------------------------------------------------------
// Safety: is every byte of the printed tree printer-generated token text?
// ---------------------------------------------------------------------------

function listSafe(list: readonly Stmt[]): boolean {
  const hit = safeLists.get(list);
  if (hit !== undefined) return hit;
  let ok = true;
  for (const s of list) {
    if (!stmtSafe(s)) {
      ok = false;
      break;
    }
  }
  safeLists.set(list, ok);
  return ok;
}

function stmtSafe(s: Stmt): boolean {
  switch (s.k) {
    case "raw":
      return false;
    case "comment":
      return safeComment(s.text);
    case "func":
      return paramsSafe(s.params) && listSafe(s.body);
    case "iife":
      return listSafe(s.body);
    case "classdecl":
      return exprSafe(s.value);
  }
  let ok = true;
  mapStmtShallow(
    s,
    (e) => {
      if (ok && !exprSafe(e)) ok = false;
      return e;
    },
    (l) => {
      if (ok && !listSafe(l)) ok = false;
      return l;
    },
  );
  return ok;
}

function paramsSafe(params: readonly Param[]): boolean {
  for (const p of params) if (p.init !== undefined && !exprSafe(p.init)) return false;
  return true;
}

function exprSafe(e: Expr): boolean {
  switch (e.k) {
    case "func":
      return paramsSafe(e.params) && listSafe(e.body);
    case "class":
      if (e.superClass !== null && !exprSafe(e.superClass)) return false;
      for (const m of e.members) {
        if (!exprSafe(m.key)) return false;
        if (m.value !== null && !exprSafe(m.value)) return false;
      }
      return true;
    case "member":
      if (e.comment !== undefined && e.comment.includes("*/")) return false;
      break;
  }
  let ok = true;
  mapExprChildren(e, (x) => {
    if (ok && !exprSafe(x)) ok = false;
    return x;
  });
  return ok;
}

// ---------------------------------------------------------------------------
// The memo of verified bodies.
// ---------------------------------------------------------------------------

function keyOf(f: FuncLike, strict: boolean): Key {
  return f.k === "iife"
    ? { params: null, strict, generator: false, async: false }
    : { params: f.params, strict, generator: f.generator === true, async: f.async === true };
}

function known(f: FuncLike, strict: boolean): boolean {
  const keys = okBodies.get(f.body);
  if (keys === undefined) return false;
  const k = keyOf(f, strict);
  return keys.some((x) => x.params === k.params && x.strict === k.strict && x.generator === k.generator && x.async === k.async);
}

function stubOf<F extends FuncLike>(f: F): F {
  let s = stubNodes.get(f);
  if (s === undefined) {
    s = { ...f, body: prologueOf(f.body).kept } as FuncLike;
    stubNodes.set(f, s);
  }
  return s as F;
}

/** Identity-preserving copy of `stmts` with every nested function whose
 *  body is verified under its exact context replaced by its stub; `stmts`
 *  itself when nothing is replaced or the tree is not provably safe. */
export function stubKnown(stmts: readonly Stmt[]): readonly Stmt[] {
  const strict = prologueOf(stmts).strict;
  if (strict === null || !listSafe(stmts)) return stmts;
  return stubList(stmts, strict);
}

const stubList = (list: readonly Stmt[], strict: boolean): readonly Stmt[] => mapList(list, (s) => stubStmt(s, strict));

function stubStmt(s: Stmt, strict: boolean): Stmt {
  if (s.k === "func" || s.k === "iife") return stubFn(s, strict);
  if (s.k === "classdecl") return s;
  return mapStmtShallow(s, (e) => stubExpr(e, strict), (l) => stubList(l, strict));
}

function stubExpr(e: Expr, strict: boolean): Expr {
  if (e.k === "func") return stubFn(e, strict);
  if (e.k === "class") return e;
  return mapExprChildren(e, (x) => stubExpr(x, strict));
}

function stubFn<F extends FuncLike>(f: F, strict: boolean): F {
  if (known(f, strict)) {
    stubSubstitutions++;
    return stubOf(f);
  }
  const own = prologueOf(f.body).strict;
  if (own === null) return f;
  const body = stubList(f.body, strict || own);
  return body === f.body ? f : { ...f, body };
}

/** After `stmts` parsed OK: record every nested function body (outside
 *  classes, with a readable prologue) under its exact verdict context. */
export function recordVerified(stmts: readonly Stmt[]): void {
  const strict = prologueOf(stmts).strict;
  if (strict === null || !listSafe(stmts)) return;
  recList(stmts, strict);
}

function recList(list: readonly Stmt[], strict: boolean): void {
  for (const s of list) recStmt(s, strict);
}

function recStmt(s: Stmt, strict: boolean): void {
  if (s.k === "func" || s.k === "iife") return recFn(s, strict);
  if (s.k === "classdecl") return;
  mapStmtShallow(
    s,
    (e) => {
      recExpr(e, strict);
      return e;
    },
    (l) => {
      recList(l, strict);
      return l;
    },
  );
}

function recExpr(e: Expr, strict: boolean): void {
  if (e.k === "func") return recFn(e, strict);
  if (e.k === "class") return;
  mapExprChildren(e, (x) => {
    recExpr(x, strict);
    return x;
  });
}

function recFn(f: FuncLike, strict: boolean): void {
  if (known(f, strict)) return;
  const own = prologueOf(f.body).strict;
  if (own === null) return;
  recList(f.body, strict || own);
  const keys = okBodies.get(f.body);
  if (keys === undefined) okBodies.set(f.body, [keyOf(f, strict)]);
  else keys.push(keyOf(f, strict));
}

let stubSubstitutions = 0;
/** Counted work: stub substitutions made so far (one per stubbed function per guard print). */
export function _stubSubstitutionsForTests(): number {
  return stubSubstitutions;
}

export function _okBodiesHasForTests(body: readonly Stmt[]): boolean {
  return okBodies.has(body);
}

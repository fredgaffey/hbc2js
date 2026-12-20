// single-use-inline matcher -- design single-use-register-inliner (spec 24
// section 14). A register store `rX = E` whose value is read exactly once, by
// a later statement of the same list, is folded into that read when moving
// `E` there cannot be observed (conditions C1-C5 below). v1 runs on class
// constructor bodies only (the function `class-recover` raised), from inside
// the enclosing function: a constructor is first processed as its own
// function, before any class node exists.
//
// Correctness first: every refusal leaves the statements exactly as they
// were. The rung only moves `E` later, past statements that provably cannot
// observe or change it, into a read that is the first observable thing its
// statement evaluates.
import type { Expr, Stmt } from "../ast.ts";
import { firstReadOrder, identUses, isPure, isRegisterName, mapStmts, originOf, regDeadAfter, regThrowLive, walk } from "../ast.ts";
import { withOrigin } from "../../emit/origin.ts";
import type { Match, PassContext } from "../types.ts";

type ClassExpr = Extract<Expr, { k: "class" }>;
type FuncExpr = Extract<Expr, { k: "func" }>;

export interface SingleUseGroup {
  /** Display name of every class whose constructor this rung changed. */
  readonly folded: readonly string[];
}

/** A site: `list[i]` stores `reg`, read once by `list[j]`. */
export interface Site {
  readonly i: number;
  readonly j: number;
  readonly reg: string;
  readonly value: Expr;
  /** `list[j]` is `reg = V` (the value dies at its own overwrite, C1 b). */
  readonly overwrite: boolean;
}

export interface Refusal {
  readonly code: string;
}

/** A constructor local no closure can see: a register or a name the body
 *  declares at its top level (the constructor ran var-naming / reg-split as
 *  its own function first, so `r2` may already be `X`), never mentioned in
 *  a nested function. A getter or call can neither read nor write it. */
export function isLocal(fnBody: readonly Stmt[], name: string): boolean {
  if (!fnBody.some((s) => (s.k === "decl" && s.names.includes(name)) || (s.k === "init" && s.name === name))) return false;
  return identUses(fnBody, name).nested === 0;
}

/** The local store at `s`: `let/var rX = E` or plain `rX = E`. */
export function defOf(s: Stmt, fnBody: readonly Stmt[]): { readonly reg: string; readonly value: Expr; readonly kind: "let" | "const" | "var" | null } | null {
  if (s.k === "init") return isLocal(fnBody, s.name) ? { reg: s.name, value: s.value, kind: s.kind } : null;
  if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.global !== true && s.expr.target.env !== true && isLocal(fnBody, s.expr.target.name)) return { reg: s.expr.target.name, value: s.expr.value, kind: null };
  return null;
}

const mentions = (stmts: readonly Stmt[], name: string): number => {
  const u = identUses(stmts, name);
  return u.reads + u.writes + u.nested;
};

/** Identifier names `e` reads and the ones it assigns (any depth, nested
 *  functions included: a closure created by `E` runs later, but naming its
 *  free variables here keeps the test conservative). */
function namesOf(e: Expr): { readonly reads: ReadonlySet<string>; readonly writes: ReadonlySet<string>; readonly global: boolean; readonly env: boolean } {
  const reads = new Set<string>();
  const writes = new Set<string>();
  let global = false;
  let env = false;
  walk([{ k: "expr", expr: e }], {
    expr: (x) => {
      if (x.k === "ident") {
        reads.add(x.name);
        if (x.global === true) global = true;
        if (x.env === true) env = true;
      } else if (x.k === "assign" && x.target.k === "ident") writes.add(x.target.name);
      else if (x.k === "cond" && x.incdec !== undefined && x.test.k === "ident") writes.add(x.test.name);
    },
  });
  return { reads, writes, global, env };
}

/** C2's "commutable store": `rY = P` / `let rY = P` with `P` built only from
 *  literals, `undefined` and uncaptured locals. It cannot throw (a register read is
 *  never in its TDZ here: `declaredBefore`), call user code or read state a
 *  getter or call in `E` could change. */
function commutableStore(s: Stmt, fnBody: readonly Stmt[], list: readonly Stmt[], at: number): string | null {
  const d = defOf(s, fnBody);
  if (d === null) return null;
  return inertValue(d.value, fnBody, list, at) ? d.reg : null;
}

/** A value that can neither throw nor observe anything: a literal,
 *  `undefined`, or a register declared by an earlier statement of `list`. */
export function inertValue(e: Expr, fnBody: readonly Stmt[], list: readonly Stmt[], at: number): boolean {
  if (e.k === "lit") return !e.text.startsWith("`");
  if (e.k !== "ident" || e.global === true || e.env === true) return false;
  if (e.name === "undefined") return true;
  return isLocal(fnBody, e.name) && declaredBefore(list, at, e.name);
}

function declaredBefore(list: readonly Stmt[], at: number, name: string): boolean {
  for (let k = 0; k < at; k++) {
    const s = list[k]!;
    if ((s.k === "decl" && s.names.includes(name)) || (s.k === "init" && s.name === name)) return true;
  }
  return false;
}

/** The expression of `s` the read must sit in (never a loop, a branch body
 *  or a nested function), or null when `s` is no allowed use site. */
function useExpr(s: Stmt): Expr | null {
  switch (s.k) {
    case "expr":
      return s.expr;
    case "init":
      return s.value;
    case "return":
      return s.arg;
    case "throw":
      return s.arg;
    case "if":
      return s.test;
    case "switch":
      return s.disc;
    default:
      return null;
  }
}

/** How the one read of `reg` in `e` is used: the parent decides whether the
 *  replacement needs the `(0, E)` this-free callee (C4), and refuses typeof /
 *  delete operands (C3), a `Reflect.apply` consumer (method-read's site) and
 *  a flagged method-read call. */
type ReadContext = "callee" | "new-callee" | "plain" | "typeof-delete" | "method-read-site";

function readContext(e: Expr, reg: string): ReadContext | null {
  let found: ReadContext | null = null;
  const isReg = (x: Expr): boolean => x.k === "ident" && x.name === reg;
  walk([{ k: "expr", expr: e }], {
    expr: (x) => {
      if (found !== null) return;
      if (x.k === "call") {
        if (isReg(x.callee)) found = x.methodRead === true ? "method-read-site" : "callee";
        else if (x.callee.k === "member" && x.callee.obj.k === "ident" && x.callee.obj.name === "Reflect" && x.args.some(isReg)) found = "method-read-site";
      } else if (x.k === "tagged" && isReg(x.tag)) found = "callee";
      else if (x.k === "optcall" && isReg(x.callee)) found = "callee";
      else if (x.k === "new" && isReg(x.callee)) found = "new-callee";
      else if (x.k === "unary" && (x.op === "typeof " || x.op === "delete ") && isReg(x.arg)) found = "typeof-delete";
    },
  });
  return found ?? "plain";
}

const isMemberForm = (e: Expr): boolean => e.k === "member" || e.k === "optmember";

/** `e`'s member / call spine contains an optional link (`a?.b`, `a?.b()`,
 *  `f?.()`): `e` printed as a chain base would extend the short-circuit. */
export function hasOptionalSpine(e: Expr): boolean {
  for (let x: Expr = e; ; ) {
    if (x.k === "optmember" || x.k === "optcall") return true;
    if (x.k === "member") x = x.obj;
    else if (x.k === "call") x = x.callee;
    else return false;
  }
}

/** The read of `reg` in `e` is a chain base once replaced: a member object,
 *  or a call / tag / `new` callee that is not `(0, E)`-wrapped (`wrapped`:
 *  the value is a member form, which replaceRead wraps as a call/tag callee). */
function inChainBase(e: Expr, reg: string, wrapped: boolean): boolean {
  let found = false;
  const isReg = (x: Expr): boolean => x.k === "ident" && x.name === reg;
  walk([{ k: "expr", expr: e }], {
    expr: (x) => {
      if (found) return;
      if ((x.k === "member" || x.k === "optmember") && isReg(x.obj)) found = true;
      else if ((x.k === "call" || x.k === "optcall") && isReg(x.callee)) found = !wrapped;
      else if (x.k === "tagged" && isReg(x.tag)) found = !wrapped;
      else if (x.k === "new" && isReg(x.callee)) found = true;
    },
  });
  return found;
}

/** Classifies the store at `list[i]` (C1-C5). `fnBody` is the constructor
 *  body (`list` must be identity-reachable from it). Null = not a site at
 *  all (no register store, or a value nothing reads); a refusal names the
 *  failed condition. */
export function classifySite(fnBody: readonly Stmt[], list: readonly Stmt[], i: number): Site | Refusal | null {
  const d = defOf(list[i]!, fnBody);
  if (d === null) return null;
  const reg = d.reg;
  let j = i + 1;
  while (j < list.length && mentions([list[j]!], reg) === 0) j++;
  if (j >= list.length) return null;
  // C1: one value, one read, proven on every edge.
  if (identUses(fnBody, reg).nested !== 0) return { code: "captured" };
  const E = d.value;
  const en = namesOf(E);
  if (en.reads.has(reg) || en.writes.has(reg)) return { code: "self-read" };
  if (E.k === "func" || E.k === "class") return { code: "definition" }; // NamedEvaluation and fn-naming read the store
  const use = list[j]!;
  const ue = useExpr(use);
  if (ue === null) return { code: "use-under-control-flow" };
  // The read must be in the statement's own expression (an `if`/`switch`
  // body or a `for` header never qualifies).
  const own: Stmt = { k: "expr", expr: ue };
  if (mentions([use], reg) !== mentions([own], reg)) return { code: "use-under-control-flow" };
  const u = identUses([own], reg);
  if (u.reads !== 1) return { code: "two-reads" };
  const overwrite = use.k === "expr" && use.expr.k === "assign" && use.expr.target.k === "ident" && use.expr.target.name === reg;
  if (u.writes !== (overwrite ? 1 : 0)) return { code: "write-at-use" };
  if (d.kind === "const" && mentions(fnBody, reg) !== 2) return { code: "const" };
  const ctxKind = readContext(ue, reg);
  if (ctxKind === "typeof-delete") return { code: "typeof-delete" };
  if (ctxKind === "method-read-site") return { code: "method-read-site" };
  if (ctxKind === "new-callee" && E.k !== "ident" && E.k !== "member") return { code: "callee-form" };
  // B3: `rX = eval; rX(s)` is an indirect eval; `eval(s)` would be direct.
  if (ctxKind === "callee" && E.k === "ident" && E.name === "eval") return { code: "eval-callee" };
  // B2: `a?.b` moved into `rX.c` would read `a?.b.c` (one longer chain).
  if (hasOptionalSpine(E) && inChainBase(ue, reg, isMemberForm(E))) return { code: "optional-chain-base" };
  if (ctxKind === "callee" && !(E.k === "ident" || E.k === "call" || E.k === "new" || isMemberForm(E))) return { code: "callee-form" };
  // C2 inside `list[j]`: nothing observable before the read, the read not
  // conditional; nothing `list[j]` writes before the read is read by `E`.
  const names: string[] = [];
  if (firstReadOrder(ue, reg, names) !== "found") return { code: "impure-move" };
  const pure = isPure(E) && !en.global;
  if (!pure && names.some((n) => !isLocal(fnBody, n))) return { code: "env-slot-order" };
  const ujWrites = namesOf(ue).writes;
  for (const w of ujWrites) if (w !== reg && en.reads.has(w)) return { code: "write-at-use" };
  // C2 / C3 across the crossed statements.
  const crossed = list.slice(i + 1, j);
  for (let k = 0; k < crossed.length; k++) {
    const s = crossed[k]!;
    if (s.k === "comment" || s.k === "directive") continue;
    if (s.k === "decl") {
      if (s.names.some((n) => en.reads.has(n) || en.writes.has(n))) return { code: "impure-cross" };
      continue;
    }
    // Both paths cross inert stores only (B4): a pure `E` may still run
    // user `valueOf` / `toString` (`a + 1`), and so may a merely pure
    // crossed value, which would swap the two conversions.
    if (commutableStore(s, fnBody, list, i + 1 + k) === null) return { code: "impure-cross" };
    const t = defOf(s, fnBody);
    if (t === null || t.reg === reg) return { code: "impure-cross" };
    if (en.reads.has(t.reg) || en.writes.has(t.reg)) return { code: "impure-cross" };
    if (namesOf(t.value).reads.has(reg)) return { code: "crossed-mention" };
    if (regThrowLive(fnBody, list, t.reg)) return { code: "crossed-throw-live" };
  }
  // C1 deadness: (b) the use overwrites the register, or (a) the all-edges
  // proof; never the exception-only half alone (N13).
  if (!overwrite && !regDeadAfter(fnBody, list, j, reg)) return { code: "live-after" };
  // The liveness module tracks register names only (it answers "dead" for
  // any other name): a var-named local must have no other read or write in
  // the whole body (constructs 810 / 871 at v98).
  if (!isRegisterName(reg)) {
    const all = identUses(fnBody, reg);
    if (all.reads !== 1 || all.writes !== (overwrite ? 2 : 1)) return { code: "live-after" };
  }
  if (regThrowLive(fnBody, list, reg)) return { code: "throw-live" };
  return { i, j, reg, value: E, overwrite };
}

/** `e` with its one read of `reg` replaced by `value` (`(0, value)` when the
 *  read is a call / tag callee and `value` is a member read, C4). */
function replaceRead(e: Expr, reg: string, value: Expr): Expr {
  // `mapStmts` is post-order: the read is already `value` (by identity: a
  // node of `list[i]` never occurs in `list[j]`) when its parent is visited.
  const callee = isMemberForm(value) ? ({ k: "seq", exprs: [{ k: "lit", text: "0" }, value] } as Expr) : value;
  const out = mapStmts([{ k: "expr", expr: e }], (s) => s, (x) => {
    if ((x.k === "call" || x.k === "optcall") && x.callee === value) return { ...x, callee };
    if (x.k === "tagged" && x.tag === value) return { ...x, tag: callee };
    if (x.k === "ident" && x.name === reg) return value;
    return x;
  });
  return (out[0] as Extract<Stmt, { k: "expr" }>).expr;
}

function withUse(s: Stmt, e: Expr): Stmt {
  switch (s.k) {
    case "expr":
      return { ...s, expr: e };
    case "init":
      return { ...s, value: e };
    case "return":
      return { ...s, arg: e };
    case "throw":
      return { ...s, arg: e };
    case "if":
      return { ...s, test: e };
    case "switch":
      return { ...s, disc: e };
    default:
      throw new Error(`single-use-inline: no use expression in ${s.k}`);
  }
}

/** Applies one site to `list` (the constructor body). Unchanged statements
 *  keep their identity (ctor-this's seed is recognised by it). */
export function applySite(list: readonly Stmt[], site: Site): readonly Stmt[] {
  const def = list[site.i]!;
  const d = defOf(def, list)!;
  const use = list[site.j]!;
  // B1: at an overwrite `rX = f(rX)` only the value is substituted; the
  // target stays `rX` (mapping every `rX` would also rewrite the target).
  const ue = useExpr(use)!;
  const ne = site.overwrite && ue.k === "assign" ? { ...ue, value: replaceRead(ue.value, site.reg, site.value) } : replaceRead(ue, site.reg, site.value);
  let newUse = withUse(use, ne);
  let newDef: Stmt | null = null;
  if (d.kind !== null) {
    if (site.overwrite && ne.k === "assign") {
      // `let rX = E; ...; rX = f(rX)` -> `let rX = f(E)` at the use.
      newUse = withOrigin({ k: "init", kind: d.kind, name: site.reg, value: ne.value }, originOf(use));
    } else if (mentions(list, site.reg) > 2 || site.overwrite) {
      newDef = withOrigin({ k: "decl", kind: d.kind, names: [site.reg] }, originOf(def));
    }
  }
  let out = list.flatMap((s, k): Stmt[] => (k === site.i ? (newDef === null ? [] : [newDef]) : k === site.j ? [newUse] : [s]));
  // A plain store gone: drop the register from a `let rX;` nothing else names.
  if (d.kind === null) {
    const rest = out.filter((s) => !(s.k === "decl" && s.names.includes(site.reg)));
    if (mentions(rest, site.reg) === 0) {
      out = out.flatMap((s): Stmt[] => {
        if (s.k !== "decl" || !s.names.includes(site.reg)) return [s];
        const names = s.names.filter((n) => n !== site.reg);
        return names.length === 0 ? [] : [{ ...s, names }];
      });
    }
  }
  return out;
}

/** Every site of one constructor body, to a fixpoint, first site first. */
export function foldBody(body: readonly Stmt[], onRefusal?: (r: Refusal) => void): readonly Stmt[] {
  let cur = body;
  for (let guard = 0; guard < 4 * body.length + 4; guard++) {
    let next: readonly Stmt[] | null = null;
    for (let i = 0; i < cur.length && next === null; i++) {
      const r = classifySite(cur, cur, i);
      if (r === null) continue;
      if ("code" in r) { onRefusal?.(r); continue; }
      next = applySite(cur, r);
    }
    if (next === null) return cur;
    cur = next;
  }
  return cur;
}

const ctorMember = (cls: ClassExpr): FuncExpr | null => {
  const m = cls.members.find((x) => x.kind === "method" && !x.static && x.key.k === "ident" && x.key.name === "constructor");
  return m !== undefined && m.value !== null && m.value.k === "func" ? m.value : null;
};

export interface FoldedPair {
  readonly before: ClassExpr;
  readonly after: ClassExpr;
}

/** Folds every class constructor in `before`, innermost first (`mapStmts`
 *  is post-order). */
export function foldAll(before: readonly Stmt[], onRefusal?: (r: Refusal) => void): { readonly after: readonly Stmt[]; readonly folded: readonly string[]; readonly pairs: readonly FoldedPair[] } {
  const folded: string[] = [];
  const pairs: FoldedPair[] = [];
  const after = mapStmts(before, (s) => s, (e) => {
    if (e.k !== "class") return e;
    const ctor = ctorMember(e);
    if (ctor === null) return e;
    const body = foldBody(ctor.body, onRefusal);
    if (body === ctor.body) return e;
    const out: ClassExpr = { ...e, members: e.members.map((m) => (m.value === ctor ? { ...m, value: { ...ctor, body } } : m)) };
    folded.push(e.name ?? "<anonymous>");
    pairs.push({ before: e, after: out });
    return out;
  });
  if (folded.length === 0) return { after: before, folded: [], pairs: [] };
  return { after, folded, pairs };
}

export function match(before: readonly Stmt[], ctx: PassContext): Match<readonly Stmt[], SingleUseGroup> | null {
  const { folded } = foldAll(before, (r) => ctx.refuse?.(before, `SU-${r.code}`));
  if (folded.length === 0) return null;
  return { root: before, nodes: [before], data: { folded }, at: { functionIndex: ctx.functionIndex, offset: 0 } };
}

export function rewrite(m: Match<readonly Stmt[], SingleUseGroup>): readonly Stmt[] {
  return foldAll(m.nodes[0]!).after;
}

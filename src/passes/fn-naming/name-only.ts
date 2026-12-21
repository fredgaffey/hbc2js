// fn-naming, name-only rewrite class — docs/specs/passes/05-fn-naming.md
// section 4a (fix-closure-identity-2, `captures-free-name` residual).
//
// When the bytecode name `raw` of `_fnN` cannot become a binding (the body
// reads another binding of `raw`, e.g. the global `JSON`), the function still
// gets `.name === raw` without introducing one: the function becomes the
// anonymous value of an object-literal property keyed `raw`, read back at
// once. ES NamedEvaluation (PropertyDefinition `raw: AssignmentExpression`,
// SetFunctionName) gives it `.name` `raw` with the attributes Hermes uses for
// every function name (non-writable, non-enumerable, configurable), and no
// scope gains a binding.
//
//   expression  `function _fnN(p) {...}`          -> `{ raw: function (p) {...} }.raw`
//   declaration `function _fnN(p) {...}` (root)   -> `var _fnN = { raw: function (p) {...} }.raw;`
//
// A declaration keeps its `_fnN` binding (only `.name` changes) and moves to
// the end of the root list's leading run of `func`/`comment`/`directive`
// statements (or stays, if already inside it): nothing executes before it,
// so the `var` is initialised before any statement could read it, exactly
// as the hoisted declaration was. Pure AST functions; `nameOnlyCheck` is the
// class's checker obligation.
import type { Expr, Stmt } from "../ast.ts";
import { collapseAnonWrappers, freeNames, identUses, mapStmts, nameOnlyExpr, printProgram, unwrapNameOnly, walk } from "../ast.ts";
import { FN_RE } from "./match.ts";

/** One name-only site: `_fnN` (`from`) gets `.name` `raw`. */
export interface NameOnlySite {
  readonly from: string;
  readonly raw: string;
}

export type NameOnlyRefusal =
  | "unsafe-identifier"
  | "proto-key"
  | "emitter-name-class"
  | "not-a-function"
  | "self-reference";

/** A property key that NamedEvaluation turns into `.name` verbatim: any
 *  string -- an IdentifierName bare (reserved words included: `{ default: f
 *  }.default` is valid ES5), anything else quoted (`{ "a-b": f }["a-b"]`,
 *  huntm-1214) -- never `__proto__` (a `__proto__: v` literal property sets
 *  the prototype instead of defining a property), never a Hermes internal
 *  name (`?anon_0_...`, a generator's inner function: not source-visible,
 *  and other rungs match that function by its `_fnN` shape). An emitter
 *  name class (`r0`, `L2`, `_e1_0`, `__x`, ...) is fine: `nameOnlyExpr`
 *  quotes it, so it prints only inside string literals (hunto-1214) --
 *  except `_fnN`, which stays refused: `src/split/index.ts`
 *  `scanFnIdentifiers` scans the printed text for `_fn\d+` outside
 *  comments but not outside strings, and would pull function N into the
 *  module file. */
export function nameOnlyKeyOk(raw: string): NameOnlyRefusal | null {
  // `""` is accepted (fix1090-1214): `nameOnlyExpr` prints it as the comma
  // form `(0, function () {...})`, which keeps `.name` "".
  if (raw.startsWith("?")) return "unsafe-identifier";
  if (raw === "__proto__") return "proto-key";
  if (FN_RE.test(raw)) return "emitter-name-class";
  return null;
}

// nameOnlyExpr / unwrapNameOnly live in the framework (../ast.ts): closure-inline
// also reads the name-only shape, and a rung may import only the framework (D12a).
export { collapseAnonWrappers, nameOnlyExpr, unwrapNameOnly } from "../ast.ts";

const isPreamble = (s: Stmt): boolean => s.k === "func" || s.k === "comment" || s.k === "directive";

/** Why `site` cannot be rewritten name-only in the root list `root`, or
 *  `null` when it can. A declaration (`func` statement in `root`) may be
 *  referenced anywhere; an expression may not be referenced at all (its
 *  only binding, its own name, is what the rewrite removes). */
export function nameOnlyRefusal(root: readonly Stmt[], site: NameOnlySite): NameOnlyRefusal | null {
  if (!FN_RE.test(site.from)) return "not-a-function";
  const key = nameOnlyKeyOk(site.raw);
  if (key !== null) return key;
  const declaration = root.some((s) => s.k === "func" && s.name === site.from);
  if (declaration) return null;
  let found = false;
  walk(root, { expr: (e) => { if (e.k === "func" && e.name === site.from && e.sameFrame !== true) found = true; } });
  if (!found) return "not-a-function";
  const u = identUses(root, site.from);
  if (u.reads + u.writes + u.nested > 0) return "self-reference";
  return null;
}

/** Applies every site at once. Sites must have passed `nameOnlyRefusal`. */
export function nameOnlyRewrite(root: readonly Stmt[], sites: readonly NameOnlySite[]): readonly Stmt[] {
  const raws = new Map(sites.map((s) => [s.from, s.raw]));
  const mapped = mapStmts(
    root,
    (s) => s,
    (e) => {
      if (e.k !== "func" || e.name === null || e.sameFrame === true) return e;
      const raw = raws.get(e.name);
      return raw === undefined ? e : nameOnlyExpr(raw, e);
    },
  );
  // Root-level declarations: `var _fnN = { raw: function ... }.raw;` placed
  // at the end of the leading preamble run (computed without them).
  const moved: Stmt[] = [];
  const rest: Stmt[] = [];
  for (const s of mapped) {
    const raw = s.k === "func" ? raws.get(s.name) : undefined;
    if (s.k !== "func" || raw === undefined) {
      rest.push(s);
      continue;
    }
    const fn: Expr & { readonly k: "func" } = { k: "func", name: null, params: s.params, body: s.body, ...(s.generator ? { generator: true as const } : {}), ...(s.async ? { async: true as const } : {}), ...(s.classCtor === true ? { classCtor: true as const } : {}) };
    moved.push({ k: "init", kind: "var", name: s.name, value: nameOnlyExpr(raw, fn) });
  }
  let at = 0;
  while (at < rest.length && isPreamble(rest[at]!)) at++;
  const out = moved.length === 0 ? mapped : [...rest.slice(0, at), ...moved, ...rest.slice(at)];
  // An empty-name wrapper where no context names it reads as the bare
  // function (fix1090-1214): `arr.push(function () {...})`.
  return sites.some((s) => s.raw === "") ? collapseAnonWrappers(out) : out;
}

/** Undoes the class on `after`: every `{ raw: function ... }.raw` whose
 *  `raw` is claimed by a site becomes `function from(...)` again, and every
 *  root `var from = <that>` becomes the `func` statement. Returns the
 *  restored list and the restored declarations, or `null` on a shape the
 *  class never produces. */
function undo(after: readonly Stmt[], sites: readonly NameOnlySite[], declared: ReadonlySet<string>): readonly Stmt[] | null {
  const byRaw = new Map<string, string>();
  // Empty-name expression sites are not undone (several share the raw ""):
  // `nameOnlyCheck` applies them forwards to `before` instead.
  for (const s of sites) if (!declared.has(s.from) && s.raw !== "") byRaw.set(s.raw, s.from);
  const back = mapStmts(
    after,
    (s) => s,
    (e) => {
      const w = unwrapNameOnly(e);
      if (w === null) return e;
      const from = byRaw.get(w.raw);
      return from === undefined ? e : { ...w.fn, name: from };
    },
  );
  const out: Stmt[] = [];
  for (const s of back) {
    if (s.k === "init" && s.kind === "var" && declared.has(s.name)) {
      const w = unwrapNameOnly(s.value);
      const site = sites.find((x) => x.from === s.name);
      if (w === null || site === undefined || w.raw !== site.raw) return null;
      out.push({ k: "func", name: s.name, params: w.fn.params, body: w.fn.body, ...(w.fn.generator ? { generator: true as const } : {}), ...(w.fn.async ? { async: true as const } : {}), ...(w.fn.classCtor === true ? { classCtor: true as const } : {}) });
    } else out.push(s);
  }
  return out;
}

/** The class's checker obligation, from `before`/`after`/`sites` alone:
 *  1. every site passes `nameOnlyRefusal` on `before` (re-derived, not
 *     trusted), and no two sites share a `from`;
 *  2. `freeNames(after)` equals `freeNames(before)`: no binding is added or
 *     removed anywhere (the defining property of name-only), and no `from`
 *     of an expression survives in `after`;
 *  3. in `after`, every root `var from` of a declaration site follows only
 *     `func`/`comment`/`directive`/other such `var`s (so it is initialised
 *     before anything runs);
 *  4. undoing the class on `after` (wrapper -> named function, `var` ->
 *     declaration) prints byte-identically to `before`, up to the position
 *     of the restored root declarations (hoisted, so position-free). */
export function nameOnlyCheck(before: readonly Stmt[], after: readonly Stmt[], sites: readonly NameOnlySite[]): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (sites.length === 0) return { ok: false, reason: "name-only: no sites" };
  const froms = new Set<string>();
  for (const s of sites) {
    if (froms.has(s.from)) return { ok: false, reason: "name-only: two sites share a function" };
    froms.add(s.from);
    const r = nameOnlyRefusal(before, s);
    if (r !== null) return { ok: false, reason: `name-only: ${r}` };
  }
  const declared = new Set(sites.filter((s) => before.some((x) => x.k === "func" && x.name === s.from)).map((s) => s.from));

  const fb = freeNames(before);
  const fa = freeNames(after);
  if (fa.size !== fb.size || [...fb].some((n) => !fa.has(n))) return { ok: false, reason: "name-only: the rewrite changed the free-name set" };
  let survives = false;
  walk(after, { expr: (e) => { if (e.k === "func" && e.name !== null && froms.has(e.name) && !declared.has(e.name)) survives = true; } });
  if (survives) return { ok: false, reason: "name-only: a rewritten expression still carries its _fnN name" };

  for (let i = 0; i < after.length; i++) {
    const s = after[i]!;
    if (s.k !== "init" || !declared.has(s.name)) continue;
    for (let j = 0; j < i; j++) {
      const p = after[j]!;
      if (!isPreamble(p) && !(p.k === "init" && declared.has(p.name))) return { ok: false, reason: "name-only: a declaration's var runs after other statements" };
    }
  }
  if (after.some((s) => s.k === "func" && declared.has(s.name))) return { ok: false, reason: "name-only: a declaration site was not rewritten" };

  const restored0 = undo(after, sites, declared);
  if (restored0 === null) return { ok: false, reason: "name-only: unexpected shape" };
  // Empty-name expression sites (fix1090-1214): wrap them forwards in
  // `before`, then compare both sides with every unnamed-context wrapper
  // collapsed (`collapseAnonWrappers` changes no behaviour, `.name`
  // included), so the writer's collapse is matched whichever it chose.
  const anonExpr = new Set(sites.filter((x) => x.raw === "" && !declared.has(x.from)).map((x) => x.from));
  const anyAnon = sites.some((x) => x.raw === "");
  const forwards = anonExpr.size === 0 ? before : mapStmts(before, (s) => s, (e) => (e.k === "func" && e.name !== null && e.sameFrame !== true && anonExpr.has(e.name) ? nameOnlyExpr("", e) : e));
  const before2 = anyAnon ? collapseAnonWrappers(forwards) : before;
  const restored = anyAnon ? collapseAnonWrappers(restored0) : restored0;
  const decls = (list: readonly Stmt[]): string => printProgram(list.filter((s) => s.k === "func" && declared.has(s.name)).sort((a, b) => ((a as { name: string }).name < (b as { name: string }).name ? -1 : 1)));
  const others = (list: readonly Stmt[]): string => printProgram(list.filter((s) => !(s.k === "func" && declared.has(s.name))));
  if (decls(restored) !== decls(before2) || others(restored) !== others(before2)) {
    return { ok: false, reason: "name-only: undoing the rewrite does not reproduce the original source" };
  }
  return { ok: true };
}

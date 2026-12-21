// Moved verbatim from ./global-access/match.ts (gvr-fix-1221): the shadowing test
// `global-access` and `global-var-read` share; rungs import it via ../ast.ts (D12a).
import type { Stmt } from "../emit/ast.ts";
import { isRegisterName } from "./ast-uses.ts";
import { walk } from "./ast-walk.ts";

// Synthetic-name patterns `src/emit/names.ts` produces (a rung may not import
// it — D12a — so these are copied, same convention `isSafeIdentifier` above
// already follows): `_e<env>_<slot>` (env slots), `_fn<n>` (top-level function
// bindings), `a<n>` (named parameters, `src/emit/function.ts:168`), and every
// `__`-prefixed scratch/protocol name (`__pc`, `__exc`, `__t`, `__state*`,
// `__hbc*`, …). A register name is covered by `isRegisterName` already.
const ENV_SLOT_RE = /^_e\d+_\d+$/;
const FN_NAME_RE = /^_fn\d+$/;
const PARAM_RE = /^a[1-9]\d*$/;

function looksSynthetic(name: string): boolean {
  return isRegisterName(name) || ENV_SLOT_RE.test(name) || FN_NAME_RE.test(name) || PARAM_RE.test(name) || name.startsWith("__");
}

// `classifySite` calls `isShadowed` once
// per candidate guard `list[i]` in a `match`/driver iteration, and every one
// of those calls used to re-walk the *entire* function body from scratch
// just to answer one membership test (measured: 16.1 s of a 81.7 s whole-
// file decompile on the held-out release fixture, `src/passes/ast.ts`'s
// `walkExpr`/`walkStmts` driven almost entirely by this one call site).
//
// Memoised on `stmts`' own identity, exactly like `registerUsesMemo` in
// `src/passes/ast.ts` (see that WeakMap's doc comment for the fuller
// argument). Sound for the same reason: stage-B statement lists are never
// mutated in place, only replaced wholesale by `spliceList` /
// every rung's `rewrite` -- an edit that changes what's declared in `stmts`
// produces a *new* array object, it never rewrites the members of the old
// one. So a `Set` cached under a given `readonly Stmt[]` identity can never
// go stale: by the time a declaration inside that list changes, `stmts`
// itself (this exact array reference) is no longer reachable as anyone's
// `fnBody`/`list` -- the driver iteration that made the edit is already
// holding the new array. There is no code path in this codebase that
// splices, pushes to, or otherwise mutates a `Stmt[]` that is currently
// installed as `ctx.fnBody` or a pass's `list`; every rewrite path
// (`src/passes/ast.ts`'s `spliceList`, and each pass's own `rewrite.ts`)
// only ever builds and returns a fresh array. Grepping this tree for a
// `.push(`/`.splice(`/index assignment on a `Stmt[]` variable that already
// escaped into a pass's `list`/`fnBody` turns up none; if one is ever added,
// this cache would need either dropping or an explicit invalidation call at
// that mutation site, exactly as `noteRegisterUsesSplice` exists for
// `registerUsesMemo`'s own edited-in-place carry-forward case (which is a
// *derive the new entry from the old one* path, not an in-place mutation of
// the old array).
const declaredNamesMemo = new WeakMap<readonly Stmt[], Set<string>>();

/** Names bound anywhere in `stmts` by `decl`/`init`/a `func`'s own name or
 *  parameters, or a `catch` binding — mirrors `freeNames`'s internal `bound`
 *  computation (not itself exported by `ast.ts`, so copied here). Memoised
 *  by list identity (see `declaredNamesMemo` above); exported so a test can
 *  pin the memoisation as a counted (not wall-clock) invariant, the same
 *  way `classifySite`/`recognizeGuard` are exported for their own unit
 *  tests. */
export function declaredNames(stmts: readonly Stmt[]): Set<string> {
  const cached = declaredNamesMemo.get(stmts);
  if (cached !== undefined) return cached;
  const bound = new Set<string>();
  walk(stmts, {
    expr: (e) => {
      if (e.k === "func") {
        if (e.name !== null) bound.add(e.name);
        for (const param of e.params) bound.add(param.name);
      }
    },
    stmt: (s) => {
      if (s.k === "decl") for (const n of s.names) bound.add(n);
      else if (s.k === "init") bound.add(s.name);
      else if (s.k === "try") { if (s.param !== null) bound.add(s.param); }
      else if (s.k === "func") {
        bound.add(s.name);
        for (const param of s.params) bound.add(param.name);
      }
    },
  });
  declaredNamesMemo.set(stmts, bound);
  return bound;
}

/** §4.2: would introducing `name` as a bare identifier collide with
 *  something already meaningful here? When in doubt, `true` (refuse). */
export function isShadowed(name: string, fnBody: readonly Stmt[]): boolean {
  return looksSynthetic(name) || declaredNames(fnBody).has(name);
}

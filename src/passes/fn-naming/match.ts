// fn-naming matcher — docs/LOWERING-CATALOGUE.md row R4,
// docs/specs/passes/05-fn-naming.md §4.
//
// Site = the function-body root list only (`match` returns `null` unless
// `list === ctx.fnBody`): `_fnN` is declared by a `func` statement in that
// list and its scope is the whole body, so a per-sublist site could not see
// every use. `classifyAll` computes every `_fnN` candidate's verdict in one
// pass (condition 6 — "no other `_fnM` in this list would claim the same
// `raw`" — is inherently cross-candidate) and is exported so `check.ts` can
// re-derive the same verdict from `before` alone, and so unit tests can
// assert the exact refuse reason without going through the driver — the same
// split `global-access/match.ts` uses.
//
// One match carries **every** qualifying rename in the list (§4 "batched"),
// not just the first: the verdicts are independent of one another (a
// rename only ever adds a `to` that no other candidate could have claimed —
// two candidates wanting the same `raw` are both `duplicate-name`), so
// renaming them one per driver iteration produced exactly the same output at
// O(K²·B) cost — K candidates re-classified, each with a whole-body walk,
// after every one of K splices. On a large bundle's global function (K≈440
// module factories over a 6 MB body) that was hours, and the reason the M5
// pipeline was ~250x slower than the baseline. The
// batched match is O(B): the body-wide sets are computed once per
// classification.
import type { Stmt } from "../ast.ts";
import { EMITTED_INTRINSIC_NAMES, identUsesMany, isSafeIdentifier, walk } from "../ast.ts";
import type { ModuleView } from "../tree.ts";
import type { Match, PassContext } from "../types.ts";
import type { NameOnlySite } from "./name-only.ts";
import { nameOnlyRefusal } from "./name-only.ts";

/** One `_fnN` → `to` rename. */
export interface FnNamingRename {
  /** Index of the `func` statement in the site's own list. */
  readonly stmtIndex: number;
  /** Function-table index `N` (`fnName(N) === from`). */
  readonly n: number;
  readonly from: string;
  readonly to: string;
}

/** The site's data: every qualifying rename in the root list, in statement
 *  order (never empty — `match` returns `null` instead). */
export interface FnNamingSite {
  readonly renames: readonly FnNamingRename[];
  /** Spec 05 section 4a: `captures-free-name` candidates that get `.name`
   *  without a binding (`name-only.ts`). Disjoint from `renames`, except
   *  that an anonymous (raw "") declaration site may also carry its binding
   *  rename there (section 4b). */
  readonly nameOnly: readonly NameOnlySite[];
}

export type FnNamingMatch = Match<readonly Stmt[], FnNamingSite>;

export type RefuseReason =
  | "global-function"
  | "anonymous"
  | "unsafe-identifier"
  | "reserved-word"
  | "emitter-name-class"
  | "captures-free-name"
  | "already-declared"
  | "duplicate-name";

export type ClassifyResult = { readonly ok: true; readonly site: FnNamingRename } | { readonly ok: false; readonly reason: RefuseReason };

const FN_RE = /^_fn(\d+)$/;

// §4 condition 3 — the emitter-generated name classes a recovered name must
// never be able to collide with (copied, not imported — D12a; the same
// convention `global-access/match.ts`'s `looksSynthetic` and
// `src/emit/names.ts` itself already follow).
// F15 (docs/specs/passes/19-reg-split.md §3.1): `r\d+(_\d+)?` so a heuristic
// name can never collide with a `reg-split` web variable either.
const EMITTER_NAME_CLASS_RE = /^(_fn\d+|_e\d+_\d+|r\d+(_\d+)?|__.*|_exc\d+|L\d+|__state\d+)$/;

// The syntactic half of `isSafeIdentifier` (`src/passes/ast.ts`), copied so
// this rung can tell "not a valid identifier at all" (`unsafe-identifier`)
// apart from a reserved word that is otherwise perfectly valid syntax
// (`reserved-word`) — `isSafeIdentifier` alone only reports the conjunction.
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

// hunt3-1214 (fixture 1020): names the emitter prints as bare identifiers for
// literal values (`{k:"lit", text:"undefined"}`), so `freeNames` never sees
// the body's read of them. Binding a function under one of these makes that
// read resolve to the function; they are always `captures-free-name`, which
// routes them to the name-only class (section 4a) instead.
const LITERAL_GLOBAL_NAMES: ReadonlySet<string> = new Set(["NaN", "Infinity", ...EMITTED_INTRINSIC_NAMES]);

// ---------------------------------------------------------------------------
// §4 condition 5 — names already declared anywhere in the function.
// ---------------------------------------------------------------------------

// This is one of three sibling
// copies of `global-access/match.ts`'s `declaredNames`, memoised there.
// Verified for this file: `declaredNames` is a pure function of `stmts` alone -- no
// `ctx.applied`, module-level counter or overlay state is consulted -- so
// `declaredNamesMemo`'s argument in `src/passes/global-access/match.ts`
// carries over unchanged: stage-B statement lists are only ever replaced
// wholesale (never mutated in place), so a `WeakMap` keyed on list identity
// can never observe a stale entry. (Grepped `rewrite.ts`/`check.ts` for
// `.push`/`.splice`/index-assignment on a live `Stmt[]` -- none touch a live
// body.)
//
// This file already has its own per-call memo (`BodyFacts.declared`
// below, `??=` on a private field) so within one `classifyAll` call every
// candidate shares one walk -- the P-1 fix already landed here. What this
// WeakMap adds is memoising *across* the separate `BodyFacts` instances that
// `match` (via `classifyAll`) and `check.ts` each construct fresh on the
// same `fnBody` identity for the one site this pass fires on per function:
// without it, `declaredNames(fnBody)` still ran twice per function (once
// per `BodyFacts` instance), not once per candidate.
const declaredNamesMemo = new WeakMap<readonly Stmt[], Set<string>>();

/** Names bound anywhere reachable from `stmts` — `decl`/`init` names, a
 *  `func`'s own name and parameters (root-level or nested), and a `catch`
 *  binding. Mirrors `global-access/match.ts`'s private `declaredNames`
 *  (copied, not shared — each rung owns its own little helpers, D12a). */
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

// ---------------------------------------------------------------------------
// §4 conditions 4-5, scope-exact (fix-closure-identity-2, refused names).
// ---------------------------------------------------------------------------

/** One function scope of the body: the root list, a `func` (expression or
 *  statement) or an `iife`. */
interface Scope {
  readonly parent: number;
  /** Names bound for the WHOLE scope: parameters, a function expression's own
   *  name, and the `decl`/`init`/`func`/`classdecl` statements directly in
   *  its body's top-level list (params only, when a parameter has a default:
   *  a default cannot see the body's own declarations). The only names that
   *  may *resolve* an occurrence (condition 4). */
  readonly top: Set<string>;
  /** Every name declared anywhere in the scope outside its nested scopes
   *  (block `let`s, `catch` params, `for-in`/`for-of` left identifiers and
   *  class names included): the over-approximation condition 5 refuses on. */
  readonly all: Set<string>;
}

/** The body's function scopes and, per identifier, the scopes it occurs
 *  directly in. Built in one walk, memoised per body (immutable lists). */
export interface ScopeIndex {
  readonly scopes: readonly Scope[];
  readonly uses: ReadonlyMap<string, readonly number[]>;
  /** Scope ids of the function expressions carrying each name. */
  readonly exprScopes: ReadonlyMap<string, readonly number[]>;
  /** Scope ids declaring a `func` statement of each name (integrate-1218:
   *  the binder of a declaration nested in an emitter `iife`). */
  readonly declScopes: ReadonlyMap<string, readonly number[]>;
}

const scopeIndexMemo = new WeakMap<readonly Stmt[], ScopeIndex>();

function topNames(list: readonly Stmt[], into: Set<string>): void {
  for (const s of list) {
    if (s.k === "decl") for (const n of s.names) into.add(n);
    else if (s.k === "init" || s.k === "func" || s.k === "classdecl") into.add(s.name);
  }
}

export function scopeIndex(fnBody: readonly Stmt[]): ScopeIndex {
  const cached = scopeIndexMemo.get(fnBody);
  if (cached !== undefined) return cached;
  const rootTop = new Set<string>();
  topNames(fnBody, rootTop);
  const scopes: Scope[] = [{ parent: -1, top: rootTop, all: new Set(rootTop) }];
  const uses = new Map<string, number[]>();
  const exprScopes = new Map<string, number[]>();
  const declScopes = new Map<string, number[]>();
  const stack: number[] = [0];
  const cur = (): number => stack[stack.length - 1]!;
  const open = (params: readonly { readonly name: string; readonly init?: unknown }[], ownName: string | null, body: readonly Stmt[]): number => {
    const top = new Set<string>();
    for (const p of params) top.add(p.name);
    if (ownName !== null) top.add(ownName);
    if (!params.some((p) => p.init !== undefined)) topNames(body, top);
    const all = new Set(top);
    topNames(body, all);
    scopes.push({ parent: cur(), top, all });
    stack.push(scopes.length - 1);
    return scopes.length - 1;
  };
  walk(fnBody, {
    expr: (e) => {
      if (e.k === "ident") {
        const id = cur();
        const at = uses.get(e.name);
        if (at === undefined) uses.set(e.name, [id]);
        else if (at[at.length - 1] !== id) at.push(id);
      } else if (e.k === "class") {
        if (e.name !== null) scopes[cur()]!.all.add(e.name);
      } else if (e.k === "func") {
        const id = open(e.params, e.name, e.body);
        if (e.name !== null) {
          const at = exprScopes.get(e.name);
          if (at === undefined) exprScopes.set(e.name, [id]);
          else at.push(id);
        }
      }
    },
    stmt: (s) => {
      const all = scopes[cur()]!.all;
      if (s.k === "decl") for (const n of s.names) all.add(n);
      else if (s.k === "init" || s.k === "classdecl") all.add(s.name);
      else if (s.k === "try") { if (s.param !== null) all.add(s.param); }
      else if ((s.k === "for-in" || s.k === "for-of") && s.left.k === "ident") all.add(s.left.name);
      else if (s.k === "func") {
        all.add(s.name);
        const at = declScopes.get(s.name);
        if (at === undefined) declScopes.set(s.name, [cur()]);
        else at.push(cur());
        open(s.params, null, s.body);
      } else if (s.k === "iife") open([], null, s.body);
    },
    leave: () => {
      stack.pop();
    },
  });
  const index: ScopeIndex = { scopes, uses, exprScopes, declScopes };
  scopeIndexMemo.set(fnBody, index);
  return index;
}

/** Conditions 4-5 for renaming every occurrence of `from` to `to`, where
 *  `from` is bound by a root-level `func` statement (`declaration`) or by the
 *  function expressions carrying it. Scope-exact, where the old rule refused
 *  `to` if it was declared ANYWHERE in the body:
 *  - `to` is not declared in a binding scope itself (`already-declared`);
 *  - every occurrence of `to` under a binding scope resolves to a
 *    whole-scope binding strictly inside it, so the new binding captures no
 *    existing reference (`captures-free-name`);
 *  - no scope between an occurrence of `from` and its binding scope declares
 *    `to` at all, so no renamed reference is captured by an inner binding
 *    (`already-declared`). An occurrence of `from` outside every binding
 *    scope would be renamed without being bound: refused too. */
export function renameHygiene(index: ScopeIndex, from: string, to: string, declaration: boolean | "wrapped"): "captures-free-name" | "already-declared" | null {
  const binders = new Set(declaration === "wrapped" ? index.declScopes.get(from) ?? [] : declaration ? [0] : index.exprScopes.get(from) ?? []);
  if (binders.size === 0) return "already-declared";
  for (const b of binders) if (index.scopes[b]!.all.has(to)) return "already-declared";
  for (const s of index.uses.get(to) ?? []) {
    let resolved = false;
    for (let t = s; t !== -1; t = index.scopes[t]!.parent) {
      if (binders.has(t)) {
        if (!resolved) return "captures-free-name";
        break;
      }
      if (index.scopes[t]!.top.has(to)) resolved = true;
    }
  }
  for (const s of index.uses.get(from) ?? []) {
    let bound = false;
    for (let t = s; t !== -1; t = index.scopes[t]!.parent) {
      if (binders.has(t)) { bound = true; break; }
      if (index.scopes[t]!.all.has(to)) return "already-declared";
    }
    if (!bound) return "captures-free-name";
  }
  return null;
}

/** The body-wide facts every candidate's verdict is read against, each
 *  computed at most once per classification and only when some candidate
 *  gets far enough to need it (a body whose candidates are all refused by
 *  name alone never pays for a walk). This is the whole of the P-1 fix on
 *  the matcher side: before, every one of these was recomputed per
 *  candidate, per driver iteration. */
class BodyFacts {
  readonly #fnBody: readonly Stmt[];
  #keys: Map<string, string[]> | undefined;
  constructor(fnBody: readonly Stmt[]) {
    this.#fnBody = fnBody;
  }
  scopes(): ScopeIndex {
    return scopeIndex(this.#fnBody);
  }
  /** Section 4b: the keys of every `X.key = from` member write
   *  (`computed: false`) anywhere in the function, grouped by the `_fnN`
   *  they assign, one walk. */
  keys(from: string): readonly string[] {
    if (this.#keys === undefined) {
      this.#keys = new Map();
      const keys = this.#keys;
      walk(this.#fnBody, {
        expr: (e) => {
          if (e.k !== "assign") return;
          const { target, value } = e;
          if (target.k !== "member" || target.computed || target.prop.k !== "lit" || value.k !== "ident" || !FN_RE.test(value.name)) return;
          const bucket = keys.get(value.name);
          if (bucket === undefined) keys.set(value.name, [target.prop.text]);
          else bucket.push(target.prop.text);
        },
      });
    }
    return this.#keys.get(from) ?? [];
  }
  /** `identUses(fnBody, name)` for each of `names`, one walk. */
  reads(names: readonly string[]): ReadonlyMap<string, { readonly reads: number; readonly writes: number; readonly nested: number }> {
    return identUsesMany(this.#fnBody, names);
  }
}

/** Section 4b: the binding name for anonymous `_fnN` (a root-level
 *  declaration routed to the name-only class with raw ""), from R4b's
 *  evidence -- the key of its one `X.key = _fnN` write, when that write is
 *  the binding's only use anywhere in the function (nested closures and its
 *  own body included, so no self-reference is renamed) -- or `null`. The
 *  rename touches the binding only; the value keeps its `(0, ...)` wrapper,
 *  so `.name` stays "". Subject to the same conditions 3-5 as a rename. */
function bindingName(facts: BodyFacts, from: string, uses: { readonly reads: number; readonly writes: number; readonly nested: number } | undefined): string | null {
  const keys = facts.keys(from);
  if (keys.length !== 1 || uses === undefined || uses.reads + uses.writes + uses.nested !== 1) return null;
  const key = keys[0]!;
  if (!IDENT_RE.test(key) || !isSafeIdentifier(key) || EMITTER_NAME_CLASS_RE.test(key) || LITERAL_GLOBAL_NAMES.has(key)) return null;
  return renameHygiene(facts.scopes(), from, key, true) === null ? key : null;
}

/** §4 condition 2: the evidence name for function-table index `n`, `""`
 *  for an anonymous function. R4b (a name taken from the one `X.key = _fnN`
 *  assignment site) is gone (fix1090-1214): the key is not the runtime
 *  `.name`, which Hermes records as "" there, so binding it changed
 *  observable behaviour. An anonymous function now goes to the name-only
 *  class with `raw` "" (section 4a), printed `(0, function () {...})`. */
function evidenceName(module: ModuleView, n: number): string {
  return module.functionName(n);
}

/** §4 conditions 2 (minus condition 6, which is cross-candidate) for one
 *  `_fnN` candidate. */
function classifyOne(facts: BodyFacts, module: ModuleView, n: number, declaration: boolean | "wrapped"): { readonly raw: string | null; readonly reason: RefuseReason | null } {
  if (module.isGlobalFunction(n)) return { raw: null, reason: "global-function" };
  const raw = evidenceName(module, n);
  if (raw === "") return { raw, reason: "anonymous" };
  // Both keep `raw`: the name-only class (section 4a) gives `.name` through
  // a property key, which may be a reserved word or a quoted string.
  if (!IDENT_RE.test(raw)) return { raw, reason: "unsafe-identifier" };
  if (!isSafeIdentifier(raw)) return { raw, reason: "reserved-word" };
  // Keeps `raw` too (hunto-1214): the name-only class quotes an emitter-class
  // key (`{"r0": f}["r0"]`); `nameOnlyKeyOk` still refuses `_fnN`.
  if (EMITTER_NAME_CLASS_RE.test(raw)) return { raw, reason: "emitter-name-class" };
  if (LITERAL_GLOBAL_NAMES.has(raw)) return { raw, reason: "captures-free-name" };
  const hygiene = renameHygiene(facts.scopes(), `_fn${n}`, raw, declaration);
  // `captures-free-name` keeps `raw`: the name-only class (section 4a) may
  // still give the function its `.name` without binding it.
  if (hygiene !== null) return { raw: hygiene === "captures-free-name" ? raw : null, reason: hygiene };
  return { raw, reason: null };
}

interface CandidateResult {
  readonly stmtIndex: number;
  readonly n: number;
  readonly result: ClassifyResult;
  /** Set when the refusal is `captures-free-name`, `unsafe-identifier`,
   *  `reserved-word` (huntm-1214) or `emitter-name-class` (hunto-1214) and the name-only class
   *  (spec 05 section 4a) accepts the candidate instead. */
  readonly nameOnly?: NameOnlySite;
  /** Section 4b: the binding rename of an anonymous name-only declaration. */
  readonly binding?: FnNamingRename;
}

/** Every `_fnN`-named `func` statement directly in `list`, classified —
 *  condition 6 (duplicate `raw` across candidates) applied last, since it can
 *  only be decided once every other candidate's verdict is known. */
/** The `func` statements declared directly in the body of an emitter `iife`
 *  statement of `list` (through nested `iife`s only), in tree order. */
export function wrappedDecls(list: readonly Stmt[]): Extract<Stmt, { k: "func" }>[] {
  const out: Extract<Stmt, { k: "func" }>[] = [];
  const visit = (stmts: readonly Stmt[], inside: boolean): void => {
    for (const s of stmts) {
      if (s.k === "iife") visit(s.body, true);
      else if (inside && s.k === "func") out.push(s);
    }
  };
  visit(list, false);
  return out;
}

function classifyAll(list: readonly Stmt[], fnBody: readonly Stmt[], module: ModuleView): readonly CandidateResult[] {
  const candidates: { stmtIndex: number; n: number; declaration: boolean }[] = [];
  list.forEach((s, stmtIndex) => {
    if (s.k !== "func") return;
    const m = FN_RE.exec(s.name);
    if (m !== null) candidates.push({ stmtIndex, n: Number(m[1]), declaration: true });
  });
  // integrate-1218 (fixture 1852): a declaration inside an emitter `iife`
  // statement (the env wrapper `(function () {...})()`, nested any depth of
  // `iife`s deep in this list) is scoped to that wrapper's body, which is part
  // of `fnBody` -- so the binding rename is sound under the same conditions
  // 4-5 (computed over the whole `fnBody`) as a function expression's. Only
  // the binding rename is taken: the name-only class's declaration form moves
  // the statement within the ROOT list (section 4a) and is not routed here.
  const wrapped = new Set<number>();
  list.forEach((s, stmtIndex) => {
    for (const d of wrappedDecls([s])) {
      const m = FN_RE.exec(d.name);
      if (m !== null && !wrapped.has(Number(m[1]))) { wrapped.add(Number(m[1])); candidates.push({ stmtIndex, n: Number(m[1]), declaration: false }); }
    }
  });
  // fix-closure-identity-2 (spec 27 section 12): a closure that can be created
  // twice per activation is emitted as a named function EXPRESSION
  // `function _fnN() {...}` at each creation site, at any depth. Its name is
  // its `.name`, so it is a candidate too, once per `N` however many sites
  // carry it. Renaming the expression's own name is sound under the same
  // conditions 4-5 as a declaration: the new name binds only inside the
  // expression's body, and conditions 4-5 (computed over the whole
  // `fnBody`, which contains the expression) guarantee no reference in it
  // resolves to another binding of that name.
  const seen = new Set(candidates.map((c) => c.n));
  list.forEach((s, stmtIndex) => {
    walk([s], {
      expr: (e) => {
        if (e.k !== "func" || e.name === null) return;
        const m = FN_RE.exec(e.name);
        if (m === null) return;
        const n = Number(m[1]);
        if (seen.has(n)) return;
        seen.add(n);
        candidates.push({ stmtIndex, n, declaration: false });
      },
    });
  });
  const facts = new BodyFacts(fnBody);
  const raw = candidates.map((c) => {
    const r = classifyOne(facts, module, c.n, wrapped.has(c.n) ? "wrapped" : c.declaration);
    return { stmtIndex: c.stmtIndex, n: c.n, raw: r.raw, reason: r.reason, declaration: c.declaration };
  });
  const counts = new Map<string, number>();
  for (const c of raw) {
    if (c.reason === null && c.raw !== null) counts.set(c.raw, (counts.get(c.raw) ?? 0) + 1);
  }
  const results = raw.map((c): CandidateResult => {
    if (wrapped.has(c.n)) {
      // Binding rename only (see `collectWrapped` above).
      if (c.reason === null && c.raw !== null && (counts.get(c.raw) ?? 0) === 1) return { stmtIndex: c.stmtIndex, n: c.n, result: { ok: true, site: { stmtIndex: c.stmtIndex, n: c.n, from: `_fn${c.n}`, to: c.raw } } };
      return { stmtIndex: c.stmtIndex, n: c.n, result: { ok: false, reason: c.reason ?? "duplicate-name" } };
    }
    if (c.reason === null && c.raw !== null && (counts.get(c.raw) ?? 0) > 1) {
      // Section 4a also takes `duplicate-name`: two functions may share a
      // `.name` when neither binds it (fixture 931: two `probe` members).
      const site: NameOnlySite = { from: `_fn${c.n}`, raw: c.raw };
      return { stmtIndex: c.stmtIndex, n: c.n, result: { ok: false, reason: "duplicate-name" }, ...(nameOnlyRefusal(list, site) === null ? { nameOnly: site } : {}) };
    }
    if ((c.reason === "anonymous" || c.reason === "captures-free-name" || c.reason === "unsafe-identifier" || c.reason === "reserved-word" || c.reason === "emitter-name-class") && c.raw !== null) {
      // Section 4a: route to the name-only class when it accepts the site.
      const site: NameOnlySite = { from: `_fn${c.n}`, raw: c.raw };
      if (nameOnlyRefusal(list, site) === null) return { stmtIndex: c.stmtIndex, n: c.n, result: { ok: false, reason: c.reason }, nameOnly: site };
    }
    if (c.reason !== null) return { stmtIndex: c.stmtIndex, n: c.n, result: { ok: false, reason: c.reason } };
    return { stmtIndex: c.stmtIndex, n: c.n, result: { ok: true, site: { stmtIndex: c.stmtIndex, n: c.n, from: `_fn${c.n}`, to: c.raw! } } };
  });
  // Section 4b: binding names for the anonymous declarations the name-only
  // class took. A name two bindings (or a binding and a rename) would share
  // is refused for all of them (condition 6).
  const anon = results.filter((r, i) => raw[i]!.declaration && r.nameOnly !== undefined && r.nameOnly.raw === "");
  if (anon.length === 0) return results;
  const uses = facts.reads(anon.map((r) => `_fn${r.n}`));
  const binding = new Map<CandidateResult, string>();
  const taken = new Map<string, number>();
  for (const r of results) if (r.result.ok) taken.set(r.result.site.to, (taken.get(r.result.site.to) ?? 0) + 1);
  for (const r of anon) {
    const to = bindingName(facts, `_fn${r.n}`, uses.get(`_fn${r.n}`));
    if (to === null) continue;
    binding.set(r, to);
    taken.set(to, (taken.get(to) ?? 0) + 1);
  }
  return results.map((r) => {
    const to = binding.get(r);
    if (to === undefined || taken.get(to) !== 1) return r;
    return { ...r, binding: { stmtIndex: r.stmtIndex, n: r.n, from: `_fn${r.n}`, to } };
  });
}

/** Re-derives the full §4 verdict for the `_fnN` candidate at `list[stmtIndex]`
 *  — the same classification `match` uses internally, exported so `check.ts`
 *  can recompute it from `before` alone and so unit tests can assert an exact
 *  refuse reason without going through the driver. */
export function classifySite(list: readonly Stmt[], fnBody: readonly Stmt[], module: ModuleView, stmtIndex: number): ClassifyResult {
  const found = classifyAll(list, fnBody, module).find((c) => c.stmtIndex === stmtIndex);
  return found?.result ?? { ok: false, reason: "anonymous" };
}

export function match(list: readonly Stmt[], ctx: PassContext): FnNamingMatch | null {
  if (list !== ctx.fnBody || ctx.module === undefined) return null;
  const renames: FnNamingRename[] = [];
  const nameOnly: NameOnlySite[] = [];
  let first = Infinity;
  for (const c of classifyAll(list, ctx.fnBody, ctx.module)) {
    if (c.result.ok) renames.push(c.result.site);
    else if (c.nameOnly !== undefined) {
      nameOnly.push(c.nameOnly);
      if (c.binding !== undefined) renames.push(c.binding);
    } else continue;
    first = Math.min(first, c.stmtIndex);
  }
  if (renames.length === 0 && nameOnly.length === 0) return null;
  return { root: list, nodes: [list], data: { renames, nameOnly }, at: { functionIndex: ctx.functionIndex, offset: first } };
}

/** The name-only sites (spec 05 section 4a) `match` would route for the root
 *  list `list`, recomputed from `list` alone -- `check.ts` uses it to rebuild
 *  the class's half of the rewrite instead of trusting the match. */
export function nameOnlySites(list: readonly Stmt[], fnBody: readonly Stmt[], module: ModuleView): readonly NameOnlySite[] {
  return classifyAll(list, fnBody, module).flatMap((c) => (c.nameOnly === undefined ? [] : [c.nameOnly]));
}

export { EMITTER_NAME_CLASS_RE, FN_RE, IDENT_RE, LITERAL_GLOBAL_NAMES };

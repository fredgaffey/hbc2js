// closure-naming matcher -- docs/specs/passes/38-closure-naming.md section 3.
//
// Runs on the env OWNER's whole body. Stage B is bottom-up (src/emit/index.ts
// emits a function's children before running its passes), so the owner's
// body already contains every nested closure's final text: every function
// that can touch the slot is under this one list, and the rename is applied
// to all of them in one rewrite -- the one place a per-slot choice can be
// made once and applied everywhere. The module-level half (one store, made
// by the owner, of a named closure; no copies/factories/unresolved
// accesses) is `ModuleView.closureSlotNames` (src/analysis/closure-slots.ts).
import type { Expr, Stmt } from "../ast.ts";
import { isSafeIdentifier, walk, walkFrame } from "../ast.ts";

// hunt3-1214 (fixture 1021): names R-CN6's AST walk cannot see in a nested
// function -- `arguments` is bound implicitly in every non-arrow function
// (printed from an `argumentsObject` node), and `undefined` / `NaN` /
// `Infinity` print from `lit` nodes -- so a slot renamed to one of them is
// silently shadowed (or shadows the literal) in inner closures.
const IMPLICIT_NAMES: ReadonlySet<string> = new Set(["arguments", "undefined", "NaN", "Infinity"]);
import type { Match, PassContext } from "../types.ts";


export interface ClosureRename {
  readonly slotName: string;
  readonly name: string;
  /** Top-level index of the statement holding the `slot = name;` store (the
   *  store itself, or the labeled/`try` block it sits under). */
  readonly storeIndex: number;
  /** The store statement itself (object identity), deleted by the rewrite. */
  readonly store: Stmt;
  /** v3 (spec 38 section 7): the closure is a function expression at its
   *  site (clospos-1213), not a hoisted declaration. The store becomes
   *  `NAME = function [NAME](...) {...};` and `alias` (the
   *  `let fn = function NAME...` register copy, if any) is deleted. */
  readonly expr?: { readonly fn: Expr & { readonly k: "func" }; readonly alias: Stmt | null; readonly aliasName: string | null; readonly hoisted?: Stmt };
}
export interface ClosureNamingSite {
  readonly renames: readonly ClosureRename[];
}
export type ClosureNamingMatch = Match<readonly Stmt[], ClosureNamingSite>;

export type RefuseReason = "no-store" | "alias-store" | "no-declaration" | "no-slot-decl" | "read-before-store" | "abrupt-before-store" | "owner-binding" | "nested-occurrence" | "unsafe-name";

/** `slot = V;` -> V; `slot = function N(...) {...};` (v3) -> the FUNC marker. */
const FUNC = "\u0000func";
const isStoreOf = (s: Stmt, slot: string): string | null =>
  s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === slot
    ? s.expr.value.k === "ident" ? s.expr.value.name : s.expr.value.k === "func" && s.expr.value.name !== null ? FUNC : null
    : null;

/** Does any string value under `body` equal `n`, skipping the objects in
 *  `skip` and `skipDeclName` inside `decl` statements? A `raw` node counts
 *  (it can hide any name). */
function mentions(body: readonly Stmt[], n: string, skip: ReadonlySet<object>, skipDeclName: string | null = null): boolean {
  // Per top-level statement: the memoised `namesIn` set is a superset of what
  // the exact scan below can hit (same string/raw tests, no skipping), so a
  // statement whose set has neither `n` nor RAW is skipped without a walk.
  // Scanning the whole body per candidate was O(candidates x body) (perffix-1214).
  for (const s of body) {
    if (skip.has(s)) continue;
    const names = ownNames(s);
    if (!names.has(n) && !names.has(RAW)) continue;
    if (mentionsIn(s, n, skip, skipDeclName)) return true;
  }
  return false;
}
function mentionsIn(node: Stmt, n: string, skip: ReadonlySet<object>, skipDeclName: string | null): boolean {
  let hit = false;
  JSON.stringify(node, (k, v: unknown) => {
    if (hit || (typeof v === "object" && v !== null && skip.has(v))) return undefined;
    if (typeof v === "object" && v !== null && (v as { k?: string }).k === "decl" && skipDeclName !== null) {
      const d = v as { names: readonly string[] };
      return { ...d, names: d.names.filter((x) => x !== skipDeclName) };
    }
    if ((typeof v === "string" && k !== "text" && v === n) || (k === "k" && v === "raw")) hit = true;
    return v;
  });
  return hit;
}

/** Does function `f` read or write identifier `name` (params' defaults
 *  included)? Exact, unlike `namesIn`: a node kind or object key equal to
 *  `name` does not count (fixture 970: a closure named `k`, the AST's kind
 *  key). An opaque `raw` statement counts, conservatively. */
export function identIn(f: Expr & { k: "func" }, name: string): boolean {
  let hit = false;
  walk([{ k: "expr", expr: f } as Stmt], {
    expr: (e) => void (e.k === "ident" && e.name === name && (hit = true)),
    stmt: (t) => void (t.k === "raw" && (hit = true)),
  });
  return hit;
}

/** v3 expression shape: the store's value is `function NAME`, directly or
 *  through `let V = function NAME...;` earlier in the store's list, V read
 *  nowhere else. Returns the function and the alias statement, or a reason. */
function exprForm(body: readonly Stmt[], at: StoreLevel, store: Stmt, stored: string, name: string, params: readonly string[]): NonNullable<ClosureRename["expr"]> | RefuseReason {
  let fn: Expr & { k: "func" };
  let alias: Stmt | null = null;
  if (stored === FUNC) {
    const v = (store as Stmt & { k: "expr" }).expr as Expr & { k: "assign" };
    fn = v.value as Expr & { k: "func" };
  } else {
    if (SLOT_NAME.test(stored)) return "alias-store";
    // `let V = function N...;` or, before var-naming folds it, `V = function N...;`.
    const valueOf = (x: Stmt): Expr | null =>
      x.k === "init" && x.name === stored ? x.value : x.k === "expr" && x.expr.k === "assign" && x.expr.target.k === "ident" && x.expr.target.name === stored ? x.expr.value : null;
    alias = at.list.slice(0, at.index).find((x) => valueOf(x)?.k === "func") ?? null;
    const value = alias === null ? null : valueOf(alias);
    if (alias === null || value === null || value.k !== "func") return "alias-store";
    fn = value;
    if (mentions(body, stored, new Set<object>([alias, store]), stored)) return "alias-store";
  }
  if (fn.name !== name) return "alias-store";
  if (params.includes(name) || mentions(body, name, new Set<object>([fn]))) return "nested-occurrence";
  return { fn, alias, aliasName: alias === null ? null : stored };
}

/** One level of the path from the owner's top-level list down to the store:
 *  the list, the index in it, and (below the top) the labeled/`try` statement
 *  whose once-run block that list is. */
export interface StoreLevel {
  readonly list: readonly Stmt[];
  readonly index: number;
}
/** The store's path: top-level, or under a chain of labeled blocks and `try`
 *  blocks (each runs at most once per owner call, from its start). A store
 *  under any other statement (`if`, a loop, a handler) is not found. */
export function findStore(list: readonly Stmt[], slot: string): StoreLevel[] | null {
  for (let i = 0; i < list.length; i++) {
    const s = list[i]!;
    if (isStoreOf(s, slot) !== null) return [{ list, index: i }];
    const inner = s.k === "labeled" ? s.body : s.k === "try" ? s.block : null;
    if (inner === null) continue;
    const below = findStore(inner, slot);
    if (below !== null) return [{ list, index: i }, ...below];
  }
  return null;
}

const RAW = "\u0000raw";
const memo = new WeakMap<object, ReadonlySet<string>>();
/** Every string value under `node` except `text` fields (a literal's source
 *  text, a comment), memoised per node identity: an identifier is always a
 *  whole string value (`name`, `names[i]`, `param`, a pattern's `name`), so
 *  "N occurs nowhere" is `!has(N)` -- conservative (an object key or a node
 *  kind equal to N also refuses). A `raw` node hides its identifiers and
 *  adds the RAW marker, which refuses every name. */
function namesIn(...nodes: readonly unknown[]): ReadonlySet<string> {
  // One node: the memoised set itself. Two nodes (a function's params and
  // body, the only multi-node use): the union, memoised per identity pair --
  // copying it on every query was the closure-naming hotspot.
  if (nodes.length === 1) return ownNames(nodes[0]);
  const [a, b] = nodes;
  const keyed = nodes.length === 2 && typeof a === "object" && a !== null && typeof b === "object" && b !== null;
  if (keyed) { const hit = pairMemo.get(a)?.get(b); if (hit !== undefined) return hit; }
  const out = new Set<string>();
  for (const node of nodes) for (const n of ownNames(node)) out.add(n);
  if (keyed) { let inner = pairMemo.get(a); if (inner === undefined) pairMemo.set(a, (inner = new WeakMap())); inner.set(b, out); }
  return out;
}
const pairMemo = new WeakMap<object, WeakMap<object, ReadonlySet<string>>>();
/** `namesIn` of one node without the copy (the memoised set itself). */
function ownNames(node: unknown): ReadonlySet<string> {
  const hit = typeof node === "object" && node !== null ? memo.get(node) : undefined;
  if (hit !== undefined) return hit;
  const own = new Set<string>();
  JSON.stringify(node, (k, v: unknown) => {
    if (typeof v === "string" && k !== "text") own.add(v);
    if (k === "k" && v === "raw") own.add(RAW);
    return v;
  });
  if (typeof node === "object" && node !== null) memo.set(node, own);
  return own;
}

/** The names through which code can read `slot`: the slot itself plus every
 *  owner-frame function declaration (at any block depth) whose text mentions
 *  the slot or another such name, to a fixpoint. A closure created by a
 *  function expression is caught at its creation site instead (its text
 *  holds the slot or a reader name). */
export function slotReaders(body: readonly Stmt[], slot: string): Set<string> {
  const funcs: { name: string; names: ReadonlySet<string> }[] = [];
  walkFrame(body, { stmt: (s) => { if (s.k === "func") funcs.push({ name: s.name, names: namesIn(s.params, s.body) }); } });
  const readers = new Set([slot]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const f of funcs) {
      if (readers.has(f.name)) continue;
      if (f.names.has(RAW) || [...readers].some((r) => f.names.has(r))) (readers.add(f.name), (grew = true));
    }
  }
  return readers;
}

/** Can running `s` read the slot (directly, or by creating, passing, storing
 *  or calling a closure that reads it)? Declarations without a value only
 *  bind; a function declaration only defines (its uses are what count). */
function touches(s: Stmt, readers: ReadonlySet<string>): boolean {
  if (s.k === "comment" || s.k === "decl" || s.k === "directive" || s.k === "func") return false;
  const names = namesIn(s);
  return names.has(RAW) || [...readers].some((r) => names.has(r));
}

const SLOT_NAME = /^_e\d+_\d+$/;
/** `local = reader;` / `let local = reader;` with `local` an owner-frame
 *  variable that is not an env slot: no other function can see it, so the
 *  copy is not an escape -- `local` just joins the readers. */
function localAlias(s: Stmt, readers: ReadonlySet<string>, locals: ReadonlySet<string>): string | null {
  const [target, value] = s.k === "init" ? [s.name, s.value] : s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" ? [s.expr.target.name, s.expr.value] : [null, null];
  return target !== null && value?.k === "ident" && readers.has(value.name) && locals.has(target) ? target : null;
}

/** `slot = V;` where V is a frame-local defined exactly once in the whole
 *  owner frame, by `let V = N;` / `V = N;` earlier in the store's own list
 *  (the register alias Hermes stores through): V holds N at the store. */
export function aliasOf(body: readonly Stmt[], at: StoreLevel, v: string, name: string): boolean {
  if (SLOT_NAME.test(v)) return false;
  let defs = 0;
  let local = false;
  walkFrame(body, {
    stmt: (s) => {
      if (s.k === "decl" && s.names.includes(v)) local = true;
      if (s.k === "init" && s.name === v) (local = true, defs++);
      if ((s.k === "for-in" || s.k === "for-of") && s.left.k === "ident" && s.left.name === v) defs += 2;
    },
    expr: (e) => { if (e.k === "assign" && e.target.k === "ident" && e.target.name === v) defs++; },
  });
  if (!local || defs !== 1) return false;
  return at.list.slice(0, at.index).some((s) =>
    s.k === "init" ? s.name === v && s.value.k === "ident" && s.value.name === name
      : s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === v && s.expr.value.k === "ident" && s.expr.value.name === name);
}

const STRAIGHT = new Set(["expr", "init", "decl", "comment", "directive", "func"]);
/** Can `stmts`, run in order from a state where `readers` may hold a slot
 *  reader, read the slot? Flow-sensitive only on straight-line code: a
 *  frame-local overwritten with a non-reader value stops being a reader
 *  (`r0 = __exc` in a handler reuses the register that held the alias), but
 *  only until the first compound statement, after which a break could skip
 *  a later overwrite. */
function runsReader(stmts: readonly Stmt[], start: ReadonlySet<string>, locals: ReadonlySet<string>): boolean {
  const readers = new Set(start);
  let straight = true;
  for (const s of stmts) {
    if (!STRAIGHT.has(s.k)) straight = false;
    const alias = localAlias(s, readers, locals);
    if (alias !== null) { readers.add(alias); continue; }
    const target = s.k === "init" ? s.name : s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" ? s.expr.target.name : null;
    const value = s.k === "init" ? s.value : s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" ? s.expr.value : null;
    if (target !== null && value !== null && locals.has(target)) {
      const names = namesIn(value);
      if (names.has(RAW) || [...readers].some((r) => names.has(r))) return true;
      if (straight) readers.delete(target);
      continue;
    }
    if (touches(s, readers)) return true;
  }
  return false;
}

/** The escape rule (spec 38 section 5) on the store's path. */
export function escapes(body: readonly Stmt[], path: readonly StoreLevel[], slot: string): RefuseReason | null {
  const locals = new Set<string>();
  walkFrame(body, { stmt: (s) => { if (s.k === "decl") s.names.forEach((n) => locals.add(n)); else if (s.k === "init") locals.add(s.name); } });
  for (const n of [...locals]) if (SLOT_NAME.test(n)) locals.delete(n);
  const readers = slotReaders(body, slot);
  for (const { list, index } of path) {
    for (let i = 0; i < index; i++) {
      const alias = localAlias(list[i]!, readers, locals);
      if (alias !== null) readers.add(alias);
      else if (touches(list[i]!, readers)) return "read-before-store";
    }
  }
  for (let k = 0; k + 1 < path.length; k++) {
    const container = path[k]!.list[path[k]!.index]!;
    if (container.k === "labeled") {
      // A `break L` anywhere before the store skips it; code after the block
      // would then see `undefined` where the rename gives the function.
      let brk = false;
      for (let j = k + 1; j < path.length; j++) walkFrame(path[j]!.list.slice(0, path[j]!.index), { stmt: (s) => { if (s.k === "break" && s.label === container.label) brk = true; } });
      if (brk) return "abrupt-before-store";
    } else if (container.k === "try") {
      // A throw before the store runs the handler, the finalizer and (if
      // caught) everything after the try with the slot still unwritten.
      const after = [...container.handler, ...(container.finalizer ?? [])];
      for (let j = k; j >= 0; j--) after.push(...path[j]!.list.slice(path[j]!.index + 1));
      if (runsReader(after, readers, locals)) return "abrupt-before-store";
    }
  }
  return null;
}

/** Every candidate's verdict on `body`, in candidate order. */
export function classify(body: readonly Stmt[], ctx: PassContext): readonly ({ readonly ok: true; readonly rename: ClosureRename } | { readonly ok: false; readonly reason: RefuseReason; readonly slotName: string })[] {
  const candidates = ctx.module?.closureSlotNames?.(ctx.functionIndex) ?? [];
  if (candidates.length === 0) return [];
  const topFuncs = new Map<string, number>();
  for (const s of body) if (s.k === "func") topFuncs.set(s.name, (topFuncs.get(s.name) ?? 0) + 1);
  // Lazily: owner-frame bindings/assignments and the text of every
  // outermost nested function (printed once, shared by all candidates).
  let frame: { readonly bound: Map<string, number>; readonly assigned: Map<string, number>; readonly nested: { readonly decl: string | null; readonly names: ReadonlySet<string> }[] } | undefined;
  const frameFacts = (): NonNullable<typeof frame> => {
    if (frame !== undefined) return frame;
    const bound = new Map<string, number>();
    const bind = (n: string): void => void bound.set(n, (bound.get(n) ?? 0) + 1);
    const assigned = new Map<string, number>();
    const assign = (n: string): void => void assigned.set(n, (assigned.get(n) ?? 0) + 1);
    const nested: { decl: string | null; names: ReadonlySet<string> }[] = [];
    const nestedFunc = (f: { readonly name: string | null; readonly params: readonly { readonly name: string }[]; readonly body: readonly Stmt[] }, decl: boolean): void => {
      const names = new Set(namesIn(f.params, f.body));
      if (!decl && f.name !== null) names.add(f.name);
      nested.push({ decl: decl ? f.name : null, names });
    };
    for (const p of ctx.fnParams?.names ?? []) bind(p);
    walkFrame(body, {
      stmt: (s) => {
        if (s.k === "decl") s.names.forEach(bind);
        else if (s.k === "init" || s.k === "classdecl") bind(s.name);
        else if (s.k === "try" && s.param !== null) bind(s.param);
        else if (s.k === "func") (bind(s.name), nestedFunc(s, true));
        else if ((s.k === "for-in" || s.k === "for-of") && s.left.k === "ident") assign(s.left.name);
      },
      expr: (e) => {
        if (e.k === "assign" && e.target.k === "ident") assign(e.target.name);
        else if (e.k === "func") nestedFunc(e, false);
        else if (e.k === "class") nested.push({ decl: null, names: namesIn(e) });
      },
    });
    return (frame = { bound, assigned, nested });
  };
  return candidates.map((c) => {
    const fail = (reason: RefuseReason) => ({ ok: false as const, reason, slotName: c.slotName });
    if (!isSafeIdentifier(c.name) || IMPLICIT_NAMES.has(c.name)) return fail("unsafe-name");
    const path = findStore(body, c.slotName);
    const last = path?.[path.length - 1];
    const store = last?.list[last.index];
    const stored = store === undefined ? null : isStoreOf(store, c.slotName);
    if (path === null || last === undefined || store === undefined || stored === null) return fail("no-store");
    const storeIndex = path[0]!.index;
    if (topFuncs.get(c.name) !== 1) {
      // v3: no hoisted declaration; the closure may be an expression at the store.
      const form = stored === c.name ? "no-declaration" : exprForm(body, last, store, stored, c.name, ctx.fnParams?.names ?? []);
      if (typeof form === "string") return fail(form === "alias-store" && stored !== FUNC && aliasOf(body, last, stored, c.name) ? "no-declaration" : form);
      // A function that reads both its own name and the slot: keeping the
      // inner name rebinds the renamed slot reads to it, dropping it rebinds
      // the own-name reads to the slot; either changes the recompile.
      if (identIn(form.fn, c.name) && identIn(form.fn, c.slotName)) return fail("nested-occurrence");
      if (!body.some((s) => s.k === "decl" && s.names.includes(c.slotName))) return fail("no-slot-decl");
      const escape = escapes(body, path, c.slotName);
      if (escape !== null) return fail(escape);
      return { ok: true as const, rename: { slotName: c.slotName, name: c.name, storeIndex, store, expr: form } };
    }
    if (stored === FUNC || (stored !== c.name && !aliasOf(body, last, stored, c.name))) return fail("alias-store");
    if (!body.some((s) => s.k === "decl" && s.names.includes(c.slotName))) return fail("no-slot-decl");
    const escape = escapes(body, path, c.slotName);
    if (escape !== null) return fail(escape);
    const f = frameFacts();
    // The name's only owner-frame binding is its function declaration, and
    // nothing ever assigns it (otherwise the binding and the slot could differ).
    if (f.bound.get(c.name) !== 1 || f.assigned.has(c.name) || f.assigned.get(c.slotName) !== 1) return fail("owner-binding");
    // No nested body mentions the name at all: no inner binding can capture
    // the renamed reads, and no inner free read changes meaning.
    if (f.nested.some((n) => n.names.has(c.name) || n.names.has(RAW))) return fail("nested-occurrence");
    // Slot-order obligation (spec 38 section 7): hermesc gives a hoisted
    // `function NAME` the LAST environment slot and creates it in the
    // prologue, so folding the slot into the declaration reorders the
    // recompiled environment. Move the declaration to the store instead:
    // `let NAME` stays at the slot's place, `NAME = function ...` at its site.
    const decl = body.find((s) => s.k === "func" && s.name === c.name)!;
    let alias: Stmt | null = null;
    if (stored !== c.name) {
      alias = last.list.slice(0, last.index).find((s) =>
        (s.k === "init" && s.name === stored && s.value.k === "ident" && s.value.name === c.name) ||
        (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident" && s.expr.target.name === stored && s.expr.value.k === "ident" && s.expr.value.name === c.name)) ?? null;
      if (alias === null || mentions(body, stored, new Set<object>([alias, store]), stored)) return fail("alias-store");
    }
    if (mentions(body, c.name, new Set<object>([decl, store, ...(alias === null ? [] : [alias])]))) return fail("owner-binding");
    const fn = decl as unknown as Expr & { k: "func" };
    return { ok: true as const, rename: { slotName: c.slotName, name: c.name, storeIndex, store, expr: { fn, alias, aliasName: alias === null ? null : stored, hoisted: decl } } };
  });
}

export function match(list: readonly Stmt[], ctx: PassContext): ClosureNamingMatch | null {
  if (list !== ctx.fnBody || ctx.module?.closureSlotNames === undefined) return null;
  const renames: ClosureRename[] = [];
  for (const r of classify(list, ctx)) {
    if (r.ok) renames.push(r.rename);
    else if (r.reason !== "no-store") ctx.refuse?.(list, `closure-naming:${r.reason}`);
  }
  if (renames.length === 0) return null;
  return { root: list, nodes: [list], data: { renames }, at: { functionIndex: ctx.functionIndex, offset: renames[0]!.storeIndex } };
}

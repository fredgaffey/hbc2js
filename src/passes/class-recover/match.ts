// class-recover matcher -- docs/specs/passes/24-class-recover.md sections 3.1
// and 4, catalogue row 20. Stage B, provenance-driven: a site exists only
// where `classSiteAt` reports a real `CreateBaseClass`/`CreateDerivedClass`
// behind the statement (F24-2). Shape alone cannot separate a class from an
// ES5-transpiled one (spec 24 sections 1.5 and 1.8), so shape is never asked
// first.
import type { ClassMember, Expr, Stmt } from "../ast.ts";
import { classSiteAt, freeNames, isPure, originOf, walk } from "../ast.ts";
import type { ClassSite } from "../ast.ts";
import type { Match, PassContext } from "../types.ts";
import { isPrototypeReadResidue } from "./residue.ts";

/** A constructor name kept through `nameAs` (fixture 1975): non-empty, not
 *  an identifier (those become `className`), not a Hermes internal name
 *  (`?anon_...`, not source-visible) and not `__proto__` (a `__proto__:`
 *  literal property sets the prototype instead of naming the value). */
export function nameAsOk(raw: string): boolean {
  return raw.length > 0 && !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(raw) && !raw.startsWith("?") && raw !== "__proto__";
}

/** What the writer needs, and what the checker re-derives (section 3.1). */
export interface ClassGroup {
  readonly site: ClassSite;
  /** The class name, from the constructor's function-table entry (F24-4). */
  readonly className: string | null;
  /** With `className` null: the constructor's non-empty, non-identifier
   *  NamedEvaluation name (`"a-b"`, fixture 1975), printed through the
   *  class node's `nameAs` so `.name` survives. */
  readonly nameAs?: string;
  /** The register the class value is bound to (the head statement's target). */
  readonly ctorName: string;
  readonly superClass: Expr | null;
  /** Members in install order -- the order the instructions ran in. */
  readonly members: readonly ClassMember[];
  /** Index of the head statement, whose value the writer replaces. */
  readonly headIndex: number;
  /** Indices of the statements the writer deletes (never the head). */
  readonly deleted: readonly number[];
  /** Names of the `func` declarations moved into the class body. */
  readonly movedNames: readonly string[];
  /** F1 (section 3.1): `[]` when the group sits in the function body itself;
   *  otherwise the indices of the labelled blocks leading to its list. Then
   *  every index above is into `viewOf(root, path).list`, not into `root`. */
  readonly path: readonly number[];
}

/** Section 4's refusal families, one counted reason each. */
export type Refusal =
  | "no-class-site"
  | "no-function-meta"
  | "group-interrupted"
  | "unresolved-key"
  | "method-escapes"
  | "private-members"
  | "enumerable-member"
  | "ctor-not-in-body"
  | "method-not-in-body"
  | "no-members"
  | "class-name-captures";

const REFUSED_ONCE = new WeakMap<object, Set<string>>();

/** Report a refusal exactly once per (function, offset, reason): `match` runs
 *  again after every accepted site, and a site it refuses is re-examined each
 *  time. `PassContext.diagnostic` is the only histogram a rung that refuses in
 *  `match` (rather than in `check`) can reach. */
function refuse(ctx: PassContext, offset: number, reason: Refusal): null {
  const key = (ctx.cfg ?? ctx) as object;
  let seen = REFUSED_ONCE.get(key);
  if (seen === undefined) {
    seen = new Set<string>();
    REFUSED_ONCE.set(key, seen);
  }
  const id = `${ctx.functionIndex}@${offset}:${reason}`;
  if (seen.has(id)) return null;
  seen.add(id);
  ctx.diagnostic?.({ severity: "info", code: "W_PASS_ABANDONED", message: `pass class-recover left fn#${ctx.functionIndex} @${offset} as is: ${reason}`, context: { functionIndex: ctx.functionIndex, offset } });
  return null;
}

/** Does `name` occur as an identifier anywhere inside a class with this
 *  heritage and these members -- method and accessor bodies (nested
 *  functions and classes included), field initialisers, computed keys and
 *  the `extends` expression? Every one of them is in the class scope, where a
 *  named class binds its own name. Exported for the checker. */
export function classMentions(superClass: Expr | null, members: readonly ClassMember[], name: string): boolean {
  let hit = false;
  const cls: Expr = { k: "class", name: null, superClass, members };
  walk([{ k: "expr", expr: cls }], { expr: (e) => { if (e.k === "ident" && e.name === name) hit = true; } });
  return hit;
}

const identName = (e: Expr): string | null => (e.k === "ident" ? e.name : null);

/** `Object.<name>(...)` with the emitter's own spelling (`prop()` in
 *  `src/emit/lower.ts` builds a non-computed member with a `lit` property). */
function objectCall(e: Expr, name: string): readonly Expr[] | null {
  if (e.k !== "call" || e.callee.k !== "member" || e.callee.computed) return null;
  if (identName(e.callee.obj) !== "Object") return null;
  const p = e.callee.prop;
  if (p.k !== "lit" || p.text !== name) return null;
  return e.args;
}

/** `<expr>.prototype`, non-computed. */
function prototypeOf(e: Expr): Expr | null {
  if (e.k !== "member" || e.computed) return null;
  return e.prop.k === "lit" && e.prop.text === "prototype" ? e.obj : null;
}

/** A statement of the form `<ident> = <expr>`. */
function simpleStore(s: Stmt): { readonly name: string; readonly value: Expr } | null {
  if (s.k !== "expr" || s.expr.k !== "assign") return null;
  const name = identName(s.expr.target);
  return name === null ? null : { name, value: s.expr.value };
}

interface Descriptor {
  readonly kind: "method" | "get" | "set";
  readonly fn: Expr;
  readonly enumerable: boolean;
}

function readDescriptor(e: Expr): Descriptor | null {
  if (e.k !== "object") return null;
  let kind: Descriptor["kind"] | null = null;
  let fn: Expr | null = null;
  let enumerable = true;
  let writable = false;
  let seen = 0;
  for (const p of e.props) {
    if ("k" in p) return null; // a spread in the descriptor: not the emitter's shape
    if (p.computed) return null;
    if (p.key === "value" || p.key === "get" || p.key === "set") {
      if (kind !== null) return null; // a `{get, set}` pair in ONE descriptor is the object-literal shape (section 1.5)
      kind = p.key === "value" ? "method" : p.key;
      fn = p.value;
      seen++;
      continue;
    }
    if (p.key === "enumerable") {
      enumerable = p.value.k === "lit" && p.value.text === "true";
      seen++;
      continue;
    }
    if (p.key === "configurable") {
      if (!(p.value.k === "lit" && p.value.text === "true")) return null;
      seen++;
      continue;
    }
    // A data member is defined writable, like the VM's own define
    // (export-boot L4, fixture 396). A private install is also
    // `configurable: false`, which the branch above refuses (R-C6).
    if (p.key === "writable") {
      if (!(p.value.k === "lit" && p.value.text === "true")) return null;
      writable = true;
      seen++;
      continue;
    }
    return null; // anything else: an instance install, not a class-body member (R-C6)
  }
  if (writable && kind !== "method") return null;
  return kind === null || fn === null || seen !== e.props.length ? null : { kind, fn, enumerable };
}

export function match(list: readonly Stmt[], ctx: PassContext): Match<readonly Stmt[], ClassGroup> | null {
  if (ctx.fnBody === undefined || list !== ctx.fnBody) return null; // F1: one site per function body
  if (ctx.cfg === undefined) return null;
  for (const path of labelledPaths(list, [])) {
    const view = viewOf(list, path);
    // Spec 24 section 11: the class-creation instruction writes two registers,
    // so two stores carry its origin -- the constructor binding (`rN = _fnK`,
    // the head) and the `rM = rN.prototype` store after it. Only the FIRST
    // store stamped with a site is its head. Read as a head, the prototype
    // store is a phantom: once the real head is `class`, the next fixed-point
    // round met it and refused `group-interrupted` (derived: no link pair
    // left) or `no-members` (base) for a class already recovered.
    const sitesSeen = new Set<number>();
    for (let i = view.nDecls; i < view.list.length; i++) {
      const head = simpleStore(view.list[i]!);
      if (head === null) continue;
      const origin = originOf(view.list[i]!);
      if (origin === undefined || origin.fn !== ctx.functionIndex) continue;
      if (sitesSeen.has(origin.start)) continue; // not the site's head: R-C0, silent
      sitesSeen.add(origin.start);
      if (head.value.k === "class") continue; // PL-08 fixed point: already recovered
      const site = classSiteAt(ctx.cfg, origin.start);
      if (site === null) continue;
      const m = buildGroup(view.list, i, head.name, site, ctx, list, path);
      if (m !== null) return { root: list, nodes: [list], data: m, at: { functionIndex: ctx.functionIndex, offset: site.offset } };
    }
  }
  return null; // R-C0 no-class-site: nothing read, nothing reported
}

/**
 * F1 (section 3.1): the function body itself, then the body of every labelled
 * block that sits, through labelled blocks only, directly in it (the
 * structurer opens `L0: { ... }` around the class definitions when a later
 * `break` skips to an inlined constructor's brand-check throw). Such a list is
 * entered at most once per activation and runs in order until a `break`
 * leaves it -- the guarantee the function body gives -- and a group is simple
 * statements, so no `break` sits inside one. The rewrite is an assignment
 * (`C = class C {...}`), not a declaration, so no binding moves into the
 * block's scope.
 */
function labelledPaths(list: readonly Stmt[], prefix: readonly number[]): (readonly number[])[] {
  const out: (readonly number[])[] = [prefix];
  list.forEach((s, i) => {
    if (s.k === "labeled") out.push(...labelledPaths(s.body, [...prefix, i]));
  });
  return out;
}

/** The statement list a group at `path` is walked over: for a nested list,
 *  the function body's `func` declarations (hoisted: bound before any
 *  statement of the frame runs, so placing them first is their real order)
 *  followed by the labelled block's body. `nDecls` declarations lead it. */
export function viewOf(root: readonly Stmt[], path: readonly number[]): { readonly list: readonly Stmt[]; readonly nDecls: number; readonly declAt: readonly number[] } {
  if (path.length === 0) return { list: root, nDecls: 0, declAt: [] };
  const declAt: number[] = [];
  root.forEach((s, i) => {
    if (s.k === "func") declAt.push(i);
  });
  return { list: [...declAt.map((i) => root[i]!), ...innerAt(root, path)], nDecls: declAt.length, declAt };
}

function innerAt(root: readonly Stmt[], path: readonly number[]): readonly Stmt[] {
  let cur = root;
  for (const i of path) cur = (cur[i] as Extract<Stmt, { k: "labeled" }>).body;
  return cur;
}

function replaceAt(list: readonly Stmt[], path: readonly number[], inner: readonly Stmt[]): readonly Stmt[] {
  if (path.length === 0) return inner;
  const [i, ...rest] = path;
  const node = list[i!] as Extract<Stmt, { k: "labeled" }>;
  return list.map((s, j) => (j === i ? { ...node, body: replaceAt(node.body, rest, inner) } : s));
}

/** Section 3.1's group walk. Returns `null` (after counting a refusal) for
 *  every family of section 4. */
function buildGroup(list: readonly Stmt[], headIndex: number, ctorName: string, site: ClassSite, ctx: PassContext, root: readonly Stmt[], path: readonly number[]): ClassGroup | null {
  const off = site.offset;
  const meta = ctx.functionMeta?.(site.ctorFnIdx) ?? null;
  if (meta === null || meta.role !== "ctor") return refuse(ctx, off, "no-function-meta"); // R-C2

  const ctorAliases = new Set<string>([ctorName]);
  const protoAliases = new Set<string>();
  const regValues = new Map<string, Expr>();
  const members: ClassMember[] = [];
  const deleted: number[] = [];
  const movedNames: string[] = [];
  let superClass: Expr | null = null;
  let sawCtorLink = false;
  let sawProtoLink = false;

  /** The single reaching definition of a register inside the group, if it is
   *  one (R-C4: more than one, or none, is a refusal at the use site). */
  const resolve = (e: Expr): Expr | null => {
    const name = identName(e);
    if (name === null) return e;
    return regValues.get(name) ?? e;
  };

  const declarationIndex = new Map<string, number>();
  for (let j = 0; j < list.length; j++) {
    const s = list[j]!;
    if (s.k === "func") declarationIndex.set(s.name, j);
  }

  // R-C4's "single reaching definition": v99 hoists a repeated method-name
  // string into a register *before* the class-creation site and reuses it
  // across several classes (spec 24 section 1.2's `r9`/`r8`), so the reaching
  // definitions of the statements ahead of the head are part of the picture.
  // Any statement that is not a plain top-level store can have written a
  // register out of sight (a loop body, a branch, a handler), so it clears the
  // map rather than being reasoned about.
  for (let j = 0; j < headIndex; j++) {
    const s = list[j]!;
    if (s.k === "comment" || s.k === "directive" || s.k === "decl" || s.k === "func") continue;
    const store = s.k === "expr" ? simpleStore(s) : null;
    if (store === null) {
      if (s.k !== "expr") regValues.clear();
      continue;
    }
    if (isPure(store.value)) regValues.set(store.name, store.value);
    else regValues.delete(store.name);
  }

  // Spec 24 section 8: when hermesc gives `CreateDerivedClass` the same register as
  // destination and superclass, the emitter makes both links BEFORE the head,
  // through the closure's own binding (`Object.setPrototypeOf(_fnN, r4);
  // Object.setPrototypeOf(_fnN.prototype, r4 === null ? null : r4.prototype);
  // r4 = _fnN;`). Only that exact pair, stamped with this site's own origin,
  // immediately before the head: the superclass expression is then read at
  // the head (`r4 = class extends r4 {...}` reads r4 before assigning it), and
  // nothing between the two positions writes a register.
  if (site.derived && headIndex >= 2) {
    const headValue = simpleStore(list[headIndex]!)?.value;
    const closureName = headValue === undefined ? null : identName(headValue);
    const a = list[headIndex - 2]!;
    const b = list[headIndex - 1]!;
    const linkA = a.k === "expr" ? objectCall(a.expr, "setPrototypeOf") : null;
    const linkB = b.k === "expr" ? objectCall(b.expr, "setPrototypeOf") : null;
    const sameSite = (x: Stmt): boolean => {
      const o = originOf(x);
      return o !== undefined && o.fn === ctx.functionIndex && o.start === site.offset;
    };
    if (
      closureName !== null && linkA !== null && linkA.length === 2 && linkB !== null && linkB.length === 2 &&
      sameSite(a) && sameSite(b) && identName(linkA[0]!) === closureName &&
      isAliasedPrototype(linkB[0]!, new Set([closureName])) &&
      linkB[1]!.k === "cond" && linkB[1]!.test.k === "bin" && JSON.stringify(linkB[1]!.test.left) === JSON.stringify(linkA[1]) &&
      isPure(linkA[1]!) && !mentions(linkA[1]!, new Set([closureName]))
    ) {
      superClass = linkA[1]!;
      sawCtorLink = true;
      sawProtoLink = true;
      deleted.push(headIndex - 2, headIndex - 1);
    }
  }

  for (let j = headIndex + 1; j < list.length; j++) {
    const s = list[j]!;
    const store = simpleStore(s);
    if (store !== null) {
      const base = prototypeOf(store.value);
      const baseName = base === null ? null : identName(base);
      if (baseName !== null && ctorAliases.has(baseName)) {
        // `rN = <ctor>.prototype`: kept, not deleted -- a later statement may
        // still read it (fixture 33 stores it into an environment slot).
        protoAliases.add(store.name);
        ctorAliases.delete(store.name);
        continue;
      }
      const valueName = identName(store.value);
      if (valueName !== null && protoAliases.has(valueName)) {
        protoAliases.add(store.name);
        ctorAliases.delete(store.name);
        continue;
      }
      if (valueName !== null && ctorAliases.has(valueName)) break; // a copy of the class value escapes the group (section 3.1 item 4)
      if (!isPure(store.value)) break;
      if (mentions(store.value, ctorAliases) || mentions(store.value, protoAliases)) return refuse(ctx, off, "group-interrupted"); // R-C3
      ctorAliases.delete(store.name);
      protoAliases.delete(store.name);
      regValues.set(store.name, store.value);
      continue;
    }
    if (s.k !== "expr") break;
    // Spec 24 section 12(a): `<ctor>.prototype;`, the dead read the emitter
    // keeps when the class-creation instruction shares one register for both
    // destinations. It runs no code, so the group absorbs (deletes) it.
    if (isPrototypeReadResidue(s, ctorAliases)) {
      deleted.push(j);
      continue;
    }

    const setProto = objectCall(s.expr, "setPrototypeOf");
    if (setProto !== null && setProto.length === 2) {
      const targetName = identName(setProto[0]!);
      if (!sawCtorLink && targetName !== null && ctorAliases.has(targetName)) {
        if (!site.derived) return refuse(ctx, off, "group-interrupted");
        superClass = setProto[1]!;
        sawCtorLink = true;
        deleted.push(j);
        continue;
      }
      const protoTarget = targetName !== null && protoAliases.has(targetName) ? true : isAliasedPrototype(setProto[0]!, ctorAliases);
      if (sawCtorLink && !sawProtoLink && protoTarget) {
        sawProtoLink = true;
        deleted.push(j);
        continue;
      }
      break;
    }

    const args = objectCall(s.expr, "defineProperty");
    if (args === null || args.length !== 3) break;
    const targetName = identName(args[0]!);
    const isStatic = targetName !== null && ctorAliases.has(targetName);
    // `<ctor>.prototype` written in place (no alias register): the prototype
    // the class-creation instruction produced, same as an alias (section 10).
    const onProto = (targetName !== null && protoAliases.has(targetName)) || isAliasedPrototype(args[0]!, ctorAliases);
    if (!isStatic && !onProto) break; // R-C1 no-provenance: not our object at all
    const descriptor = readDescriptor(args[2]!);
    if (descriptor === null) return refuse(ctx, off, "private-members"); // R-C6: an instance/`writable` install
    if (descriptor.enumerable) return refuse(ctx, off, "enumerable-member"); // R-C7
    const key = resolve(args[1]!);
    if (key === null || key.k !== "lit") return refuse(ctx, off, "unresolved-key"); // R-C4
    const fnRef = resolve(descriptor.fn);
    if (fnRef === null) return refuse(ctx, off, "unresolved-key");
    const fnName = identName(fnRef);
    if (fnName === null) return refuse(ctx, off, "unresolved-key");
    const declAt = declarationIndex.get(fnName);
    if (declAt === undefined) return refuse(ctx, off, "method-not-in-body"); // R-C11 (F24-5)
    const decl = list[declAt] as Extract<Stmt, { k: "func" }>;
    members.push({ kind: descriptor.kind, static: isStatic, computed: false, key, value: { k: "func", name: null, params: decl.params, body: decl.body } });
    movedNames.push(fnName);
    deleted.push(j, declAt);
    // The register store that fed the descriptor exists only to feed it.
    const feedIndex = storeFeeding(list, headIndex, j, descriptor.fn, fnName);
    if (feedIndex !== null) deleted.push(feedIndex);
    continue;
  }

  if (site.derived && !(sawCtorLink && sawProtoLink)) return refuse(ctx, off, "group-interrupted");
  // Spec 24 sections 10 and 12(b): a class with a constructor and nothing
  // else is still a class: the site's provenance (F24-2) and the
  // constructor's `ctor` role (R-C2), not a member count, separate it from an
  // ES5 look-alike. `no-members` stays defined but nothing produces it since
  // private-fields picks the owner class of each private name (section 12(c)).

  // The constructor's own body must be reachable in this statement list, or
  // the class would silently lose it (F24-5).
  const ctorRef = identName(headValue(list[headIndex]!));
  if (ctorRef === null) return refuse(ctx, off, "group-interrupted");
  const ctorDeclAt = declarationIndex.get(ctorRef);
  if (ctorDeclAt === undefined) return refuse(ctx, off, "ctor-not-in-body"); // R-C12 (F24-5)
  const ctorDecl = list[ctorDeclAt] as Extract<Stmt, { k: "func" }>;
  const all: ClassMember[] = [{ kind: "method", static: false, computed: false, key: { k: "ident", name: "constructor" }, value: { k: "func", name: null, params: ctorDecl.params, body: ctorDecl.body } }, ...members];
  deleted.push(ctorDeclAt);
  movedNames.push(ctorRef);

  const group: ClassGroup = {
    site,
    className: meta.name.length > 0 && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(meta.name) ? meta.name : null,
    ...(nameAsOk(meta.name) ? { nameAs: meta.name } : {}),
    ctorName,
    superClass,
    members: all,
    headIndex,
    deleted: [...new Set(deleted)].sort((a, b) => a - b),
    movedNames,
    path,
  };

  // R-C13 (findings row 13): the printed class name is a binding visible in
  // every member, the heritage and every computed key. Before this rung no
  // such binding exists, so ANY identifier of that name inside the class
  // resolves outside it today (a folded host/program global, an emitter
  // helper such as `Object`) and naming the class would capture it.
  if (group.className !== null && classMentions(group.superClass, all, group.className)) return refuse(ctx, off, "class-name-captures");

  // R-C5: a moved declaration referenced anywhere else stays a declaration,
  // which this rung cannot express -- so the whole group is refused.
  const after = buildAfter(root, group);
  const free = freeNames(after);
  for (const name of movedNames) if (free.has(name)) return refuse(ctx, off, "method-escapes");
  return group;
}

function headValue(s: Stmt): Expr {
  const store = simpleStore(s);
  return store === null ? { k: "lit", text: "undefined" } : store.value;
}

/** The `rN = <fnName>` store between the head and the install that consumed
 *  it, when the descriptor read the closure through a register. */
function storeFeeding(list: readonly Stmt[], from: number, to: number, descriptorFn: Expr, fnName: string): number | null {
  const via = descriptorFn.k === "ident" ? descriptorFn.name : null;
  if (via === null || via === fnName) return null;
  for (let j = to - 1; j > from; j--) {
    const store = simpleStore(list[j]!);
    if (store !== null && store.name === via) return store.value.k === "ident" && store.value.name === fnName ? j : null;
  }
  return null;
}

/** The aliased-register form of section 1.4: with `dst_ctor === dst_prototype`
 *  the emitter addresses the prototype as `<ctor>.prototype`. */
function isAliasedPrototype(e: Expr, ctorAliases: ReadonlySet<string>): boolean {
  const base = prototypeOf(e);
  const name = base === null ? null : identName(base);
  return name !== null && ctorAliases.has(name);
}

function mentions(e: Expr, names: ReadonlySet<string>): boolean {
  if (names.size === 0) return false;
  let found = false;
  const visit = (x: Expr): void => {
    if (found) return;
    if (x.k === "ident" && names.has(x.name)) found = true;
    else if (x.k === "member") {
      visit(x.obj);
      visit(x.prop);
    } else if (x.k === "call" || x.k === "new") {
      visit(x.callee);
      x.args.forEach(visit);
    } else if (x.k === "bin" || x.k === "logical") {
      visit(x.left);
      visit(x.right);
    } else if (x.k === "unary") visit(x.arg);
    else if (x.k === "cond") {
      visit(x.test);
      visit(x.then);
      visit(x.else);
    }
  };
  visit(e);
  return found;
}

/**
 * The writer, shared with the checker so "rebuild the group from `after`"
 * (section 3.4 item 1) compares two products of the same function. Every
 * surviving sub-expression is carried over `===`-identical.
 */
export function buildAfter(root: readonly Stmt[], g: ClassGroup): readonly Stmt[] {
  if (g.path.length === 0) return buildAfterList(root, g);
  // F1 nested: the view is the hoisted declarations then the block's body;
  // deleted declarations leave the function body, the rest of the view's
  // rewrite is the block's new body.
  const view = viewOf(root, g.path);
  const goneDecls = new Set(g.deleted.filter((i) => i < view.nDecls).map((i) => view.declAt[i]!));
  const inner = buildAfterList(innerAt(root, g.path), { ...g, headIndex: g.headIndex - view.nDecls, deleted: g.deleted.filter((i) => i >= view.nDecls).map((i) => i - view.nDecls) });
  return replaceAt(root.filter((_, i) => !goneDecls.has(i)), g.path.map((p, d) => (d === 0 ? p - [...goneDecls].filter((i) => i < p).length : p)), inner);
}

/** The rewritten view (section 3.4's effect obligation is stated over it). */
export function viewAfter(root: readonly Stmt[], g: ClassGroup): readonly Stmt[] {
  return buildAfterList(viewOf(root, g.path).list, g);
}

function buildAfterList(list: readonly Stmt[], g: ClassGroup): readonly Stmt[] {
  const drop = new Set(g.deleted);
  const cls: Expr = { k: "class", name: g.className, superClass: g.superClass, members: g.members, ...(g.className === null && g.nameAs !== undefined ? { nameAs: g.nameAs } : {}) };
  const out: Stmt[] = [];
  for (let i = 0; i < list.length; i++) {
    if (drop.has(i)) continue;
    if (i !== g.headIndex) {
      out.push(list[i]!);
      continue;
    }
    const s = list[i]! as Extract<Stmt, { k: "expr" }>;
    out.push({ ...s, expr: { k: "assign", target: { k: "ident", name: g.ctorName }, value: cls } });
  }
  return out;
}

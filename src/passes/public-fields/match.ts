// public-fields matcher -- docs/specs/passes/24-class-recover.md section 13
// (design: parked-followups Item 1).
//
// hermesc compiles a base class's public field declarations into the
// constructor's `NewObjectWithBufferAndParent`: every field key is defined,
// in declaration order, on the freshly allocated receiver, with a constant
// initialiser's value or a placeholder that a later own-store overwrites.
// `ctor-this` prints that allocation as
//
//     Object.defineProperties(this, Object.getOwnPropertyDescriptors({a: 1, b: null}));
//
// which is exactly what declarations `a = 1; b = null;` do before a base
// constructor body (OrdinaryCreateFromConstructor, then
// CreateDataPropertyOrThrow per field in order). This rung turns the seed
// back into field declarations, and lifts the placeholder stores that open
// the constructor into the fields' initialisers when that cannot be observed
// (rules L2-L5 below). Correctness first: anything unproven stays in the
// constructor, where it already runs in the right order.
import type { Expr, Stmt } from "../ast.ts";
import { closedInitialiser, exprChildren, identUses, isRegisterName, mapStmts, opcodeAt, originOf, seededDefineOf, walk } from "../ast.ts";
import type { Match, PassContext } from "../types.ts";

export interface PublicFieldsGroup {
  /** Display name of every class whose seed this rung lifted, in tree order. */
  readonly folded: readonly string[];
}

type ClassExpr = Extract<Expr, { k: "class" }>;
type FuncExpr = Extract<Expr, { k: "func" }>;
type ClassMember = ClassExpr["members"][number];

/** What the rung needs from outside the tree: the opcode a statement came
 *  from (L2) and a bytecode function's name (L5). Pure functions of the
 *  module, so the checker re-derives with the same answers. */
export interface LiftEnv {
  opcodeOf(s: Stmt): string | null;
  functionName(index: number): string | null;
}

export function envOf(ctx: PassContext): LiftEnv {
  return {
    opcodeOf: (s) => {
      const o = originOf(s);
      if (o === undefined) return null;
      try {
        return opcodeAt(ctx.analysis.cfg(o.fn), o.start);
      } catch {
        return null;
      }
    },
    functionName: (n) => (ctx.module === undefined || n < 0 || n >= ctx.module.functionCount ? null : ctx.module.functionName(n)),
  };
}

export interface PfRefusal {
  readonly code: string;
  readonly reason: string;
}

/** Normalised property key of a printed object-literal key or member-key
 *  literal: a quoted string is its value, a number its canonical string. */
export function keyName(text: string): string | null {
  if (text.startsWith('"')) {
    try {
      const v: unknown = JSON.parse(text);
      return typeof v === "string" ? v : null;
    } catch {
      return null;
    }
  }
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(text)) return text;
  if (/^(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(text)) return String(Number(text));
  return null;
}

/** M5: a buffer constant or placeholder as `objectFromBuffers` prints it. */
function isSeedValue(e: Expr): boolean {
  if (e.k === "ident") return e.name === "undefined";
  if (e.k !== "lit") return false;
  const t = e.text;
  if (t === "null" || t === "true" || t === "false" || t === "undefined") return true;
  if (t.startsWith('"')) return keyName(t) !== null;
  return /^-?(Infinity|NaN|[0-9][0-9a-fA-FxXoObBn._]*([eE][+-]?[0-9]+)?)$/.test(t);
}

const isUndefined = (e: Expr): boolean => (e.k === "ident" || e.k === "lit") && (e.k === "ident" ? e.name : e.text) === "undefined";

function ctorMember(cls: ClassExpr): FuncExpr | null {
  const m = cls.members.find((x) => x.kind === "method" && !x.static && x.key.k === "ident" && x.key.name === "constructor");
  return m !== undefined && m.value !== null && m.value.k === "func" ? m.value : null;
}

/** L2's candidate store: `this.k = e` / `this["k"] = e`. */
function candidateStore(s: Stmt): { readonly key: string; readonly value: Expr } | null {
  if (s.k !== "expr" || s.expr.k !== "assign") return null;
  const t = s.expr.target;
  if (t.k !== "member" || t.obj.k !== "this" || t.prop.k !== "lit") return null;
  const key = t.computed ? (t.prop.text.startsWith('"') ? keyName(t.prop.text) : null) : t.prop.text;
  return key === null ? null : { key, value: s.expr.value };
}

/** A plain store into one named variable (`let rN = e` or `rN = e`). */
function registerStore(s: Stmt): { readonly name: string; readonly value: Expr; readonly declared: boolean } | null {
  if (s.k === "init") return { name: s.name, value: s.value, declared: true };
  if (s.k === "expr" && s.expr.k === "assign" && s.expr.target.k === "ident") return { name: s.expr.target.name, value: s.expr.value, declared: false };
  return null;
}

/** An inert register store between the seed and the lifted stores: `rN = v`
 *  / `let rN = v` with `v` a literal, `undefined`, an unmarked `globalThis`,
 *  `this` (a base class: PF-D) or a register declared earlier in the body
 *  (never in its TDZ). It cannot throw or run code, and a lifted initialiser
 *  is closed over constructor locals (L3), so it cannot read `rN`: running
 *  the store after the initialisers instead of before is unobservable. */
export function inertRegisterStore(s: Stmt, body: readonly Stmt[], at: number): boolean {
  const r = registerStore(s);
  if (r === null || !isRegisterName(r.name)) return false;
  const v = r.value;
  if (v.k === "this") return true;
  if (v.k === "lit") return !v.text.startsWith("`");
  if (v.k !== "ident" || v.global === true || v.env === true) return false;
  if (v.name === "undefined" || v.name === "globalThis") return true;
  return isRegisterName(v.name) && body.slice(0, at).some((t) => (t.k === "decl" && t.names.includes(v.name)) || (t.k === "init" && t.name === v.name));
}

/** L2: hermesc's own-key store opcodes (defines, or a slot write); never a
 *  `PutById` [[Set]] the user wrote, nor a non-enumerable define. */
export function isOwnStoreOpcode(op: string | null): boolean {
  if (op === null || op.includes("NE")) return false;
  return op.startsWith("PutOwnBySlotIdx") || op.startsWith("PutOwnById") || op.startsWith("DefineOwnById") || op.startsWith("PutNewOwnById");
}

/** L4: no `this` that the initialiser itself would evaluate. A nested `func`
 *  (never an arrow here: an arrow capturing `this` is an env-slot store and
 *  ends the prefix before this is asked) binds its own. */
//
// GUARD (review F7): this is sound only because no arrow node reaches this
// rung -- every `func` here is a non-arrow function with its own `this`. Any
// rung that recovers arrows (an arrows-as-arrows emitter or rung) must run
// AFTER public-fields, or this must descend into arrows. Pinned by
// tests/gate/passes/public-fields.test.ts ("review F7").
export function reachesThis(e: Expr): boolean {
  if (e.k === "this") return true;
  if (e.k === "func") return false;
  return exprChildren(e).some(reachesThis);
}

function hasDirectEval(e: Expr): boolean {
  let found = false;
  walk([{ k: "expr", expr: e }], { expr: (x) => { if (x.k === "call" && x.callee.k === "ident" && x.callee.name === "eval") found = true; } });
  return found;
}

/** The bytecode function index from the emitter's leading `fn#N "name"`
 *  provenance comment, or null when the body carries none. */
function fnIndexOf(body: readonly Stmt[]): number | null {
  for (const s of body) {
    if (s.k !== "comment") break;
    const m = /^fn#(\d+) /.exec(s.text);
    if (m !== null) return Number(m[1]);
  }
  return null;
}

/** L5: a field initialiser NAMES an anonymous function or class definition
 *  after its key (NamedEvaluation); `this.k = function () {}` does not. Lift
 *  one only when the closure's own bytecode name already is the key. */
function namingSafe(e: Expr, key: string, env: LiftEnv): boolean {
  let body: readonly Stmt[] | null = null;
  if (e.k === "func" && (e.name === null || e.name === "")) body = e.body;
  else if (e.k === "class" && e.name === null) body = ctorMember(e)?.body ?? null;
  else return true; // not an anonymous definition: NamedEvaluation does not apply
  if (body === null) return false;
  const n = fnIndexOf(body);
  return n !== null && env.functionName(n) === key;
}

/** L3 + L4 (+ no direct eval), the obligations the checker re-proves on
 *  every new initialiser on its own. */
export function initialiserSafe(e: Expr, ctorBody: readonly Stmt[], params: readonly string[]): boolean {
  return closedInitialiser(e, ctorBody, params) && !reachesThis(e) && !hasDirectEval(e);
}

function keyExpr(propKey: string, name: string): Expr {
  // A numeric key keeps its printed form (`0 = 2;`); every other key is its
  // string literal, which the class printer renders bare when it is an
  // identifier.
  return { k: "lit", text: /^[0-9]/.test(propKey) ? propKey : JSON.stringify(name) };
}

/** Lifts one class's seed, or explains why not; null = silently not a site. */
export function foldClass(cls: ClassExpr, env: LiftEnv): { readonly cls: ClassExpr } | PfRefusal | null {
  if (cls.superClass !== null) return null; // PF-D
  const ctor = ctorMember(cls);
  if (ctor === null) return null; // PF-0
  const body = ctor.body;
  let at = 0;
  while (at < body.length && (body[at]!.k === "comment" || body[at]!.k === "directive" || body[at]!.k === "decl")) at++;
  const seed = at < body.length ? seededDefineOf(body[at]!) : null;
  if (seed === null) return null; // PF-0

  const entries: { readonly propKey: string; readonly name: string; readonly value: Expr }[] = [];
  for (const p of seed.props) {
    if (!("key" in p) || p.computed) return { code: "PF-V", reason: "the seed has a spread or computed entry" };
    const name = keyName(p.key);
    if (name === null) return { code: "PF-V", reason: `the seed key ${p.key} is not a plain key` };
    if (name === "constructor" || name === "__proto__") return { code: "PF-K", reason: `a field cannot be named ${name}` };
    if (entries.some((x) => x.name === name)) return { code: "PF-V", reason: `the seed defines ${name} twice` };
    if (!isSeedValue(p.value)) return { code: "PF-V", reason: `the seed value of ${name} is not a buffer constant` };
    entries.push({ propKey: p.key, name, value: p.value });
  }
  const order = new Map(entries.map((x, i) => [x.name, i]));
  for (const m of cls.members) {
    if (m.kind !== "field" || m.static) continue;
    if (m.value !== null) return { code: "PF-M", reason: "the class already has an initialised instance field" };
    // Review F4: an identifier-keyed field names its key as much as a literal one.
    const name = m.computed ? null : m.key.k === "lit" ? keyName(m.key.text) : m.key.k === "ident" ? m.key.name : null;
    if (m.computed || (name !== null && order.has(name))) return { code: "PF-M", reason: "an instance field member conflicts with a seed key" };
  }

  const params = ctor.params.map((p) => p.name);
  const lifted = new Map<string, Expr>();
  const dropped = new Set<number>([at]);
  const undeclare = new Set<string>();
  let last = -1;
  for (let i = at + 1; i < body.length; ) {
    const s = body[i]!;
    if (s.k === "comment" || s.k === "decl") { i++; continue; }
    // `rN = e; this.k = rN;` -- the value through one register (L3).
    const reg = registerStore(s);
    const pairStore = reg !== null && i + 1 < body.length ? candidateStore(body[i + 1]!) : null;
    const viaReg = reg !== null && pairStore !== null && pairStore.value.k === "ident" && pairStore.value.name === reg.name;
    if (!viaReg && inertRegisterStore(s, body, i)) { i++; continue; }
    const storeStmt = viaReg ? body[i + 1]! : s;
    const store = viaReg ? pairStore : candidateStore(s);
    if (store === null) break;
    const idx = order.get(store.key);
    if (idx === undefined || idx <= last) break;
    if (!isOwnStoreOpcode(env.opcodeOf(storeStmt))) break;
    let value = store.value;
    if (viaReg) {
      const u = identUses(body, reg!.name);
      if (u.reads !== 1 || u.writes !== 1 || u.nested !== 0) break;
      if (!reg!.declared && !body.some((t) => t.k === "decl" && t.names.includes(reg!.name))) break;
      value = reg!.value;
    }
    if (!initialiserSafe(value, body, params)) break;
    if (!namingSafe(value, store.key, env)) break;
    lifted.set(store.key, value);
    dropped.add(i);
    if (viaReg) {
      dropped.add(i + 1);
      if (!reg!.declared) undeclare.add(reg!.name);
    }
    last = idx;
    i += viaReg ? 2 : 1;
  }

  const newBody = body.flatMap((s, j): Stmt[] => {
    if (dropped.has(j)) return [];
    if (s.k === "decl" && s.names.some((n) => undeclare.has(n))) {
      const names = s.names.filter((n) => !undeclare.has(n));
      return names.length === 0 ? [] : [{ ...s, names }];
    }
    return [s];
  });
  const fields: ClassMember[] = entries.map((x) => {
    const v = lifted.get(x.name) ?? x.value;
    return { kind: "field", static: false, computed: false, key: keyExpr(x.propKey, x.name), value: lifted.has(x.name) || !isUndefined(v) ? v : null };
  });
  // Writer step 4: an empty, parameterless constructor is the implicit one.
  const empty = newBody.every((s) => s.k === "comment" || s.k === "directive");
  const rest = cls.members.flatMap((m): ClassMember[] => (m.value !== ctor ? [m] : empty && ctor.params.length === 0 ? [] : [{ ...m, value: { ...ctor, body: newBody } }]));
  return { cls: { ...cls, members: [...fields, ...rest] } };
}

/** One folded class: the node the fold read (inner classes already folded)
 *  and the node it wrote. The checker re-proves its obligations per pair. */
export interface FoldedPair {
  readonly before: ClassExpr;
  readonly after: ClassExpr;
}

/** Folds every seeded class, innermost first: `mapStmts` is post-order and
 *  hands the callback each class with its nested classes (in method bodies,
 *  the constructor or initialisers) already rebuilt, so the outer fold reads
 *  the rebuilt node instead of missing an identity-keyed replacement
 *  (review of public-fields-1214, F3). */
export function foldAll(before: readonly Stmt[], env: LiftEnv, onRefusal?: (cls: ClassExpr, r: PfRefusal) => void): { readonly after: readonly Stmt[]; readonly folded: readonly string[]; readonly pairs: readonly FoldedPair[] } {
  const folded: string[] = [];
  const pairs: FoldedPair[] = [];
  const after = mapStmts(before, (s) => s, (e) => {
    if (e.k !== "class") return e;
    const out = foldClass(e, env);
    if (out === null) return e;
    if ("code" in out) { onRefusal?.(e, out); return e; }
    folded.push(e.name ?? "<anonymous>");
    pairs.push({ before: e, after: out.cls });
    return out.cls;
  });
  if (folded.length === 0) return { after: before, folded: [], pairs: [] };
  return { after, folded, pairs };
}

export function match(before: readonly Stmt[], ctx: PassContext): Match<readonly Stmt[], PublicFieldsGroup> | null {
  const { folded } = foldAll(before, envOf(ctx), (_cls, r) => ctx.refuse?.(before, `${r.code}: ${r.reason}`));
  if (folded.length === 0) return null;
  return { root: before, nodes: [before], data: { folded }, at: { functionIndex: ctx.functionIndex, offset: 0 } };
}

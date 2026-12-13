// string-array-decode matcher (docs/specs/passes/36-string-array-decode.md §4).
//
// Pure: stage-B statements of a whole module -> the `StringArrayFamily` the
// decoder core resolves, plus the accessor call sites, or a refusal. Nothing
// is executed. The matcher works on VALUES, not on statement layout, because
// the layout differs by version (spec 36 §4): at v99 the rotation prelude is
// its own `while (true) try { while (true) { ... } } catch` function called as
// `_fnN(globalThis.<arrayFn>, <target>)`; at v94 hermesc inlines it into the
// global function, which the decompiler prints as a `__state0` switch state
// machine inside one `try`. In both, every operand is a register loaded from
// a literal earlier in the function, and the accessor/array function reach
// their users through `globalThis.<name>`, env slots (`_eN_M`) and plain
// register copies.
//
// So each function is evaluated symbolically in source order (flat: a
// register's value is its last assignment in source order), with env slots,
// `globalThis` properties and the parameters of once-called local functions
// shared across functions; three rounds settle reads that precede their
// writes in tree order. Structural roles (array function, accessor) are fixed
// first; the symbolic pass then finds the check `if (<check> === <target>)`,
// the rotations (`arr.push(arr.shift())`, plain or via `Reflect.apply`), the
// call sites, and every escape.
import type { Expr, Stmt } from "../ast.ts";
import { exprChildren } from "../ast.ts";
import { OBF_BASE64_ALPHABET } from "./decoders.ts";
import type { CheckExpr, DecodeSite, Encoding, StringArrayFamily } from "./decoders.ts";

type Call = Expr & { readonly k: "call" };

export interface MatchedSite extends DecodeSite {
  readonly call: Call;
}

export type MatchRefusal =
  /** `parseInt` or `Reflect` declared/assigned anywhere in the module. */
  | "builtin-shadowed"
  /** No function returning a cached literal array of string constants. */
  | "no-array-fn"
  /** No function with the offset subtraction, cache, and base64 decoder. */
  | "no-accessor"
  /** The accessor never reads the array function. */
  | "accessor-shape"
  /** More than one array function / accessor / check. */
  | "ambiguous"
  /** Accessor or array function stored, passed, returned or reassigned;
   *  the array touched outside the accessor and the prelude. */
  | "escape"
  /** Rotations without a recognisable check, outside the check's function,
   *  without both the else- and the catch-rotation, or with a non-numeric target. */
  | "rotation-shape";

export type MatchResult =
  | {
      readonly ok: true;
      readonly family: StringArrayFamily;
      /** Accessor calls with literal (after copy propagation) arguments,
       *  excluding the check's own terms, in source order. */
      readonly sites: readonly MatchedSite[];
      /** Accessor calls whose arguments are not constants: left alone. */
      readonly unresolved: readonly Call[];
    }
  | { readonly ok: false; readonly reason: MatchRefusal };

interface FnLike {
  readonly params: readonly { readonly name: string }[];
  readonly body: readonly Stmt[];
}

type Role = "array" | "accessor" | "other";

type Sym =
  | { readonly k: "unknown" }
  | { readonly k: "undef" }
  | { readonly k: "global" }
  | { readonly k: "reflect" }
  | { readonly k: "parseInt" }
  | { readonly k: "num"; readonly v: number }
  | { readonly k: "str"; readonly v: string }
  | { readonly k: "fn"; readonly node: FnLike; readonly role: Role }
  | { readonly k: "array" }
  | { readonly k: "push" }
  | { readonly k: "shift" }
  | { readonly k: "shifted" }
  | { readonly k: "term"; readonly call: Call; readonly index: number; readonly key: string | undefined }
  | { readonly k: "check"; readonly e: CheckExpr };

const UNKNOWN: Sym = { k: "unknown" };
const SLOT = /^_e\d+_\d+$/;

// ---------------------------------------------------------------- literals

/** Numeric value of a literal's source text, or null. */
export function litNumber(text: string): number | null {
  if (!/^[-+]?(\d|\.\d)/.test(text)) return null;
  const neg = text.startsWith("-");
  const n = Number(neg || text.startsWith("+") ? text.slice(1) : text);
  return Number.isNaN(n) ? null : neg ? -n : n;
}

/** String value of a quoted literal's source text, or null. */
export function litString(t: string): string | null {
  const q = t[0];
  if ((q !== '"' && q !== "'") || t.length < 2 || t[t.length - 1] !== q) return null;
  let out = "";
  for (let i = 1; i < t.length - 1; i++) {
    const c = t[i]!;
    if (c !== "\\") {
      out += c;
      continue;
    }
    const n = t[++i]!;
    const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };
    if (n in simple) out += simple[n];
    else if (n === "x") {
      out += String.fromCharCode(parseInt(t.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (n === "u" && t[i + 1] === "{") {
      const e = t.indexOf("}", i);
      out += String.fromCodePoint(parseInt(t.slice(i + 2, e), 16));
      i = e;
    } else if (n === "u") {
      out += String.fromCharCode(parseInt(t.slice(i + 1, i + 5), 16));
      i += 4;
    } else if (n !== "\n") out += n;
  }
  return out;
}

// ---------------------------------------------------------------- tree walks

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyNode = { readonly k: string } & Record<string, any>;

/** Every `k`-node under `root`; nested `func` nodes are reported but, when
 *  `own`, not entered. */
function nodes(root: unknown, own: boolean, out: AnyNode[] = [], top = true): AnyNode[] {
  if (Array.isArray(root)) {
    for (const x of root) nodes(x, own, out, false);
    return out;
  }
  if (root === null || typeof root !== "object") return out;
  const n = root as AnyNode;
  if (typeof n.k === "string") {
    out.push(n);
    if (own && !top && n.k === "func") return out;
  }
  for (const v of Object.values(n)) if (v !== null && typeof v === "object") nodes(v, own, out, false);
  return out;
}

const funcsIn = (root: unknown): FnLike[] => nodes(root, false).filter((n) => n.k === "func") as unknown as FnLike[];

// ---------------------------------------------------------------- roles

interface ArrayFamily {
  readonly outer: FnLike;
  readonly inner: FnLike;
  readonly array: readonly string[];
}

/** §4(a): a function that stores one array literal in a binding and declares
 *  a nested function whose whole body returns that binding. */
function arrayRole(f: FnLike): ArrayFamily | "non-literal" | null {
  const own = nodes(f.body, true);
  for (const g of f.body) {
    if (g.k !== "func") continue;
    const body = g.body.filter((s) => s.k !== "comment");
    if (body.length !== 1 || body[0]!.k !== "return" || body[0]!.arg?.k !== "ident") continue;
    const name = body[0]!.arg.name;
    for (const n of own) {
      const value = n.k === "init" && n.name === name ? n.value : n.k === "assign" && n.target.k === "ident" && n.target.name === name ? n.value : null;
      if (value?.k !== "array") continue;
      const strs = (value.elements as Expr[]).map((e) => (e.k === "lit" ? litString(e.text) : null));
      if (strs.some((s) => s === null)) return "non-literal";
      return { outer: f, inner: g, array: strs as string[] };
    }
  }
  return null;
}

interface AccessorShape {
  readonly node: FnLike;
  readonly offset: number;
  readonly encoding: Encoding;
}

/** §4(c): `p0 - OFFSET`, an empty cache object and a `[0]` head read in its
 *  own body; a nested decoder holding the base64 alphabet and
 *  `decodeURIComponent`; rc4 when the RC4 key-schedule size 256 appears
 *  anywhere under the accessor. */
function accessorRole(f: FnLike): AccessorShape | null {
  const p0 = f.params[0]?.name;
  if (p0 === undefined || f.params.length < 2) return null;
  const own = nodes(f.body, true);
  const offsets = new Set<number>();
  for (const n of own) {
    if (n.k === "bin" && n.op === "-" && n.left.k === "ident" && n.left.name === p0 && n.right.k === "lit") {
      const v = litNumber(n.right.text);
      if (v !== null && Number.isInteger(v)) offsets.add(v);
    }
  }
  if (offsets.size !== 1) return null;
  if (!own.some((n) => n.k === "object" && n.props.length === 0)) return null;
  if (!own.some((n) => n.k === "member" && n.computed && n.prop.k === "lit" && litNumber(n.prop.text) === 0)) return null;
  for (const d of own) {
    if (d.k !== "func") continue;
    const sub = nodes(d.body, false);
    const alpha = sub.some((n) => n.k === "lit" && litString(n.text) === OBF_BASE64_ALPHABET);
    const uri = sub.some((n) => n.k === "ident" && n.name === "decodeURIComponent");
    if (!alpha || !uri) continue;
    // v94 splits base64 and RC4 into two sibling closures; v99 inlines one.
    const rc4 = nodes(f.body, false).some((n) => n.k === "lit" && litNumber(n.text) === 256);
    return { node: f, offset: [...offsets][0]!, encoding: rc4 ? "rc4" : "base64" };
  }
  return null;
}

function shadowsBuiltin(root: readonly Stmt[]): boolean {
  const bad = (name: string): boolean => name === "parseInt" || name === "Reflect";
  for (const n of nodes(root, false)) {
    if (n.k === "decl" && (n.names as string[]).some(bad)) return true;
    if ((n.k === "init" || n.k === "func" || n.k === "classdecl") && typeof n.name === "string" && bad(n.name)) return true;
    if (n.k === "func" && (n.params as { name: string }[]).some((q) => bad(q.name))) return true;
    if (n.k === "try" && typeof n.param === "string" && bad(n.param)) return true;
    if (n.k === "assign" && n.target.k === "ident" && bad(n.target.name)) return true;
    if (n.k === "assign" && n.target.k === "member" && !n.target.computed && n.target.prop.k === "ident" && bad(n.target.prop.name) && n.target.obj.k === "ident" && n.target.obj.name === "globalThis") return true;
  }
  return false;
}

// ---------------------------------------------------------------- symbolic pass

function same(a: Sym, b: Sym): boolean {
  if (a.k !== b.k) return false;
  switch (a.k) {
    case "num":
    case "str":
      return a.v === (b as typeof a).v;
    case "fn":
      return a.role === "other" ? a.node === (b as typeof a).node : a.role === (b as typeof a).role;
    case "term":
      return a.call === (b as typeof a).call;
    case "check":
      return JSON.stringify(a.e) === JSON.stringify((b as typeof a).e);
    default:
      return true;
  }
}

function endsAbruptly(body: readonly Stmt[]): boolean {
  const last = body.filter((x) => x.k !== "comment").at(-1);
  return last !== undefined && (last.k === "return" || last.k === "throw" || last.k === "break" || last.k === "continue");
}

const isRoleFn = (s: Sym): boolean => s.k === "fn" && s.role !== "other";
const toCheck = (s: Sym): CheckExpr | null => (s.k === "num" ? { kind: "num", value: s.v } : s.k === "check" ? s.e : null);

interface Shared {
  readonly globals: Map<string, Sym>;
  readonly slots: Map<string, Sym>;
  readonly params: Map<FnLike, Sym[]>;
  readonly conflicted: Set<unknown>;
}
const emptyShared = (): Shared => ({ globals: new Map(), slots: new Map(), params: new Map(), conflicted: new Set() });

interface Frame {
  readonly node: FnLike;
  readonly locals: Map<string, Sym>;
  readonly decls: readonly ReadonlyMap<string, FnLike>[];
  readonly exempt: Role | null;
}

interface Candidate {
  readonly fn: FnLike;
  readonly check: CheckExpr;
  readonly target: Sym;
}

class Pass {
  readonly cur: Shared = emptyShared();
  readonly sites: { call: Call; index: number; key: string | undefined; fn: FnLike }[] = [];
  readonly unresolved: Call[] = [];
  readonly checkCalls = new Set<Call>();
  readonly candidates: Candidate[] = [];
  readonly rotations = new Map<FnLike, number>();
  readonly hasCatch = new Set<FnLike>();
  /** Functions (outside the role bodies) where the array value appears, and
   *  whether anything but `.push`/`.shift` was done with it there. */
  readonly arrayUses = new Map<FnLike, boolean>();
  escape = false;
  accessorReadsArray = false;

  readonly prev: Shared;
  readonly roles: Map<FnLike, Role>;
  constructor(prev: Shared, roles: Map<FnLike, Role>) {
    this.prev = prev;
    this.roles = roles;
  }

  private put(map: Map<string, Sym>, key: string, v: Sym, tag: string): void {
    const id = `${tag}:${key}`;
    const old = map.get(key);
    if (this.cur.conflicted.has(id)) return;
    if (old !== undefined && !same(old, v)) {
      if (isRoleFn(old) || isRoleFn(v)) this.escape = true;
      this.cur.conflicted.add(id);
      map.set(key, UNKNOWN);
      return;
    }
    map.set(key, v);
  }

  private readShared(tag: "globals" | "slots", key: string): Sym {
    return this.cur[tag].get(key) ?? this.prev[tag].get(key) ?? UNKNOWN;
  }

  runFunction(node: FnLike, parentDecls: readonly ReadonlyMap<string, FnLike>[], exempt: Role | null): void {
    const decls = new Map<string, FnLike>();
    for (const n of nodes(node.body, true)) if (n.k === "func" && typeof n.name === "string" && Array.isArray(n.body) && n.body !== node.body) decls.set(n.name, n as unknown as FnLike);
    const role = this.roles.get(node);
    const frame: Frame = { node, locals: new Map(), decls: [decls, ...parentDecls], exempt: exempt ?? (role !== undefined && role !== "other" ? role : null) };
    const nested: FnLike[] = [];
    this.stmts(node.body, frame, nested);
    for (const f of nested) this.runFunction(f, frame.decls, frame.exempt);
  }

  private stmts(list: readonly Stmt[], fr: Frame, nested: FnLike[]): void {
    for (const s of list) this.stmt(s, fr, nested);
  }

  private stmt(s: Stmt, fr: Frame, nested: FnLike[]): void {
    switch (s.k) {
      case "expr":
        this.expr(s.expr, fr, nested, false);
        return;
      case "init":
        fr.locals.set(s.name, this.expr(s.value, fr, nested, true));
        return;
      case "if": {
        const t = s.test;
        if (t.k === "bin" && (t.op === "===" || t.op === "==")) {
          const l = this.expr(t.left, fr, nested, false);
          const r = this.expr(t.right, fr, nested, false);
          const [c, n] = l.k === "check" ? [l, r] : r.k === "check" ? [r, l] : [null, null];
          if (c !== null && c.k === "check") this.candidates.push({ fn: fr.node, check: c.e, target: n! });
        } else this.expr(t, fr, nested, false);
        // Branches run on copies; a branch that ends in return/throw/
        // break/continue does not flow on, so its register writes are
        // dropped (14-nested-try-catch v94: `r4 = <accessor>` inside an
        // `if (...) { ...; throw r0; }`, then `r4` is the exception after
        // it). Fall-through branches merge: disagreeing registers go unknown.
        const pre = new Map(fr.locals);
        const branch = (body: readonly Stmt[]): Map<string, Sym> | null => {
          fr.locals.clear();
          for (const [k, v] of pre) fr.locals.set(k, v);
          this.stmts(body, fr, nested);
          return endsAbruptly(body) ? null : new Map(fr.locals);
        };
        const a = branch(s.then);
        const b = branch(s.else);
        fr.locals.clear();
        const outs = [a, b].filter((x): x is Map<string, Sym> => x !== null);
        if (outs.length === 0) for (const [k, v] of pre) fr.locals.set(k, v);
        else
          for (const k of new Set(outs.flatMap((m) => [...m.keys()]))) {
            const vs = outs.map((m) => m.get(k) ?? UNKNOWN);
            fr.locals.set(k, vs.every((v) => same(v, vs[0]!)) ? vs[0]! : UNKNOWN);
          }
        return;
      }
      case "while":
      case "do-while":
        if (s.test !== undefined) this.expr(s.test, fr, nested, false);
        this.stmts(s.body, fr, nested);
        return;
      case "for":
        for (const e of [s.init, s.test, s.update]) if (e !== null) this.expr(e, fr, nested, false);
        this.stmts(s.body, fr, nested);
        return;
      case "for-in":
      case "for-of":
        this.expr(s.left, fr, nested, false);
        this.expr(s.right, fr, nested, false);
        this.stmts(s.body, fr, nested);
        return;
      case "labeled":
        this.stmts(s.body, fr, nested);
        return;
      case "return":
      case "throw":
        if (s.arg !== null) this.expr(s.arg, fr, nested, false);
        return;
      case "try":
        if (s.hasCatch !== false) this.hasCatch.add(fr.node);
        this.stmts(s.block, fr, nested);
        this.stmts(s.handler, fr, nested);
        if (s.finalizer !== undefined) this.stmts(s.finalizer, fr, nested);
        return;
      case "switch":
        this.expr(s.disc, fr, nested, false);
        for (const c of s.cases) {
          if (c.test !== null) this.expr(c.test, fr, nested, false);
          this.stmts(c.body, fr, nested);
        }
        return;
      case "func":
        nested.push(s);
        return;
      case "iife":
        nested.push({ params: [], body: s.body });
        return;
      default:
        for (const n of nodes(s, true)) if (n.k === "func" && n !== s) nested.push(n as unknown as FnLike);
        return;
    }
  }

  /** Report a role function / the array value in a position it may not be. */
  private use(v: Sym, fr: Frame, allowFn: boolean): Sym {
    if (fr.exempt !== null) return v;
    if (!allowFn && isRoleFn(v)) this.escape = true;
    if (v.k === "array" && !this.arrayUses.has(fr.node)) this.arrayUses.set(fr.node, false);
    return v;
  }

  private ident(name: string, fr: Frame): Sym {
    if (SLOT.test(name)) return this.readShared("slots", name);
    const local = fr.locals.get(name);
    if (local !== undefined) return local;
    const pi = fr.node.params.findIndex((q) => q.name === name);
    if (pi >= 0) return this.prev.params.get(fr.node)?.[pi] ?? UNKNOWN;
    for (const d of fr.decls) {
      const f = d.get(name);
      if (f !== undefined) return { k: "fn", node: f, role: this.roles.get(f) ?? "other" };
    }
    if (name === "globalThis") return { k: "global" };
    if (name === "parseInt") return { k: "parseInt" };
    if (name === "Reflect") return { k: "reflect" };
    if (name === "undefined") return { k: "undef" };
    return UNKNOWN;
  }

  private propName(m: Expr & { k: "member" }): string | null {
    if (!m.computed) return m.prop.k === "ident" ? m.prop.name : null;
    return m.prop.k === "lit" ? litString(m.prop.text) : null;
  }

  private assign(target: Expr, v: Sym, fr: Frame, nested: FnLike[]): void {
    if (target.k === "ident") {
      // An `undefined` store is the hoisting/TDZ initialiser the emitter
      // prints before the real one (05-for-in-object v99: `_e0_0 = r3` with
      // r3 undefined, then `_e0_0 = <accessor>`); it is not a second value.
      if (SLOT.test(target.name)) {
        if (v.k !== "undef") this.put(this.cur.slots, target.name, v, "slot");
      }
      else fr.locals.set(target.name, v);
      return;
    }
    if (target.k === "member") {
      const obj = this.expr(target.obj, fr, nested, false);
      const name = this.propName(target);
      if (target.computed) this.expr(target.prop, fr, nested, false);
      if (obj.k === "global" && name !== null) {
        if (v.k !== "undef") this.put(this.cur.globals, name, v, "global");
        return;
      }
      if (obj.k === "array" && fr.exempt === null) this.arrayUses.set(fr.node, true);
      this.use(v, fr, false);
      return;
    }
    this.expr(target, fr, nested, false);
    this.use(v, fr, false);
  }

  private call(callee: Sym, args: readonly Expr[], node: Call, fr: Frame, nested: FnLike[]): Sym {
    const passTo = callee.k === "fn" && callee.role === "other";
    const a = args.map((e) => this.use(this.expr(e, fr, nested, passTo), fr, passTo));
    if (callee.k === "fn" && callee.role === "array") {
      if (fr.exempt === "accessor") this.accessorReadsArray = true;
      return this.use({ k: "array" }, fr, true);
    }
    if (callee.k === "fn" && callee.role === "accessor") {
      if (fr.exempt !== null) return UNKNOWN;
      const [i, key] = a;
      if (i?.k === "num" && Number.isInteger(i.v) && (key === undefined || key.k === "str")) {
        const k = key?.k === "str" ? key.v : undefined;
        this.sites.push({ call: node, index: i.v, key: k, fn: fr.node });
        return { k: "term", call: node, index: i.v, key: k };
      }
      this.unresolved.push(node);
      return UNKNOWN;
    }
    if (callee.k === "fn" && callee.role === "other") {
      const prev = this.cur.params.get(callee.node);
      if (prev === undefined) this.cur.params.set(callee.node, a);
      else
        a.forEach((v, i) => {
          if (prev[i] !== undefined && !same(prev[i]!, v)) {
            if (isRoleFn(prev[i]!) || isRoleFn(v)) this.escape = true;
            prev[i] = UNKNOWN;
          }
        });
      return UNKNOWN;
    }
    if (callee.k === "parseInt" && a.length === 1 && a[0]!.k === "term") {
      const t = a[0]!;
      this.checkCalls.add(t.call);
      return { k: "check", e: t.key === undefined ? { kind: "parseInt", index: t.index } : { kind: "parseInt", index: t.index, key: t.key } };
    }
    if (callee.k === "shift" && a.length === 0) return { k: "shifted" };
    if (callee.k === "push") {
      if (a.length === 1 && a[0]!.k === "shifted") this.rotations.set(fr.node, (this.rotations.get(fr.node) ?? 0) + 1);
      else if (fr.exempt === null) this.arrayUses.set(fr.node, true);
      return UNKNOWN;
    }
    return UNKNOWN;
  }

  expr(e: Expr, fr: Frame, nested: FnLike[], allowFn: boolean): Sym {
    switch (e.k) {
      case "ident":
        return this.use(this.ident(e.name, fr), fr, allowFn);
      case "lit": {
        const n = litNumber(e.text);
        if (n !== null) return { k: "num", v: n };
        const s = litString(e.text);
        return s !== null ? { k: "str", v: s } : UNKNOWN;
      }
      case "seq": {
        let v: Sym = UNKNOWN;
        e.exprs.forEach((x, i) => (v = this.expr(x, fr, nested, i === e.exprs.length - 1 && allowFn)));
        return v;
      }
      case "assign": {
        const v = this.expr(e.value, fr, nested, true);
        this.assign(e.target, v, fr, nested);
        return v;
      }
      case "member": {
        const obj = this.expr(e.obj, fr, nested, fr.exempt !== null);
        if (e.computed) this.expr(e.prop, fr, nested, false);
        const name = this.propName(e);
        if (obj.k === "global" && name !== null) return this.use(this.readShared("globals", name), fr, allowFn);
        if (obj.k === "reflect" && name === "apply") return { k: "reflect" };
        if (obj.k === "array") {
          if (name === "push") return { k: "push" };
          if (name === "shift") return { k: "shift" };
          if (fr.exempt === null) this.arrayUses.set(fr.node, true);
        }
        return UNKNOWN;
      }
      case "call": {
        if (e.callee.k === "member") {
          const c = e.callee;
          const recv = c.obj.k === "ident" && c.obj.name === "Reflect" && this.propName(c) === "apply";
          const list = e.args[2];
          if (recv && e.args.length === 3 && list?.k === "array") {
            const f = this.expr(e.args[0]!, fr, nested, true);
            this.use(this.expr(e.args[1]!, fr, nested, false), fr, false);
            return this.call(f, list.elements, e, fr, nested);
          }
        }
        return this.call(this.expr(e.callee, fr, nested, true), e.args, e, fr, nested);
      }
      case "unary": {
        const v = this.expr(e.arg, fr, nested, false);
        if (e.op !== "-") return UNKNOWN;
        if (v.k === "num") return { k: "num", v: -v.v };
        if (v.k === "check") return { k: "check", e: { kind: "neg", e: v.e } };
        return UNKNOWN;
      }
      case "bin": {
        const l = this.expr(e.left, fr, nested, false);
        const r = this.expr(e.right, fr, nested, false);
        if (e.op !== "+" && e.op !== "-" && e.op !== "*" && e.op !== "/") return UNKNOWN;
        if (l.k === "num" && r.k === "num") {
          const v = e.op === "+" ? l.v + r.v : e.op === "-" ? l.v - r.v : e.op === "*" ? l.v * r.v : l.v / r.v;
          return { k: "num", v };
        }
        const lc = toCheck(l);
        const rc = toCheck(r);
        return lc !== null && rc !== null ? { k: "check", e: { kind: "bin", op: e.op, l: lc, r: rc } } : UNKNOWN;
      }
      case "func":
        nested.push(e);
        return { k: "fn", node: e, role: this.roles.get(e) ?? "other" };
      default:
        for (const c of exprChildren(e)) this.use(this.expr(c, fr, nested, false), fr, false);
        return UNKNOWN;
    }
  }
}

// ---------------------------------------------------------------- entry

/** Spec 36 §4: recognise one whitelisted string-array family in a module's
 *  stage-B statements, or refuse. */
export function matchStringArray(stmts: readonly Stmt[]): MatchResult {
  if (shadowsBuiltin(stmts)) return { ok: false, reason: "builtin-shadowed" };
  const funcs = funcsIn(stmts);
  const roles = new Map<FnLike, Role>();
  const arrays: ArrayFamily[] = [];
  for (const f of funcs) {
    const a = arrayRole(f);
    if (a === null || a === "non-literal") continue;
    if (arrays.some((x) => x.inner === f)) continue;
    arrays.push(a);
  }
  // The inner function is itself never an outer one (its body is one return).
  if (arrays.length === 0) return { ok: false, reason: "no-array-fn" };
  if (arrays.length > 1) return { ok: false, reason: "ambiguous" };
  const fam = arrays[0]!;
  roles.set(fam.outer, "array");
  roles.set(fam.inner, "array");
  const accessors = funcs.map(accessorRole).filter((a): a is AccessorShape => a !== null);
  if (accessors.length === 0) return { ok: false, reason: "no-accessor" };
  if (accessors.length > 1) return { ok: false, reason: "ambiguous" };
  const acc = accessors[0]!;
  roles.set(acc.node, "accessor");

  const root: FnLike = { params: [], body: stmts };
  let prev = emptyShared();
  let pass!: Pass;
  for (let round = 0; round < 3; round++) {
    pass = new Pass(prev, roles);
    pass.runFunction(root, [], null);
    prev = pass.cur;
  }
  if (pass.escape) return { ok: false, reason: "escape" };
  if (!pass.accessorReadsArray) return { ok: false, reason: "accessor-shape" };

  let rotation: StringArrayFamily["rotation"];
  const totalRot = [...pass.rotations.values()].reduce((x, y) => x + y, 0);
  if (pass.candidates.length > 1) return { ok: false, reason: "ambiguous" };
  if (pass.candidates.length === 1) {
    const c = pass.candidates[0]!;
    if (c.target.k !== "num") return { ok: false, reason: "rotation-shape" };
    if ((pass.rotations.get(c.fn) ?? 0) < 2 || totalRot !== pass.rotations.get(c.fn) || !pass.hasCatch.has(c.fn)) return { ok: false, reason: "rotation-shape" };
    for (const [fn, other] of pass.arrayUses) if (fn !== c.fn || other) return { ok: false, reason: "escape" };
    rotation = { check: c.check, target: c.target.v };
  } else {
    if (totalRot > 0) return { ok: false, reason: "rotation-shape" };
    if (pass.arrayUses.size > 0) return { ok: false, reason: "escape" };
  }

  const sites = pass.sites.filter((s) => !pass.checkCalls.has(s.call)).map((s): MatchedSite => (s.key === undefined ? { call: s.call, index: s.index } : { call: s.call, index: s.index, key: s.key }));
  const family: StringArrayFamily = { array: fam.array, offset: acc.offset, encoding: acc.encoding, ...(rotation === undefined ? {} : { rotation }) };
  return { ok: true, family, sites, unresolved: pass.unresolved };
}

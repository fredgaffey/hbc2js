// Spec 37 §12.7 E2-AI truth expansion: mechanical ground truth for the misleading rate M.
//
// A decompiled vendored function is paired with its Flow-annotated source definition
// inside the RN source file that its module maps to (deps-truth module id -> source path,
// checked by function-name agreement). Pairing is by the name Hermes gives the function
// (the createClass key for `value`/`get`/`set`) and arity, and must be unique in that file.
// Each Flow parameter type is then resolved to runtime kinds (number / string / boolean /
// function / array / object / TOP) through local aliases, imports, re-exports and a small
// table of React's library types; anything else is unresolved (null = unmeasurable).
// No model is involved anywhere.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse } from "@babel/parser";
import { judge, type Kind, type Verdict } from "./type-kinds.ts";

// Babel's flow AST, accessed structurally (the experiment only reads a few fields).
type N = { readonly type: string; readonly [k: string]: unknown };
const isNode = (x: unknown): x is N => typeof x === "object" && x !== null && typeof (x as { type?: unknown }).type === "string";
const child = (n: N, k: string): N | null => { const v = n[k]; return isNode(v) ? v : null; };
const kids = (n: N, k: string): N[] => { const v = n[k]; return Array.isArray(v) ? v.filter(isNode) : []; };
const str = (n: N | null, k: string): string | null => { const v = n?.[k]; return typeof v === "string" ? v : null; };

export interface FlowFn {
  readonly file: string;
  readonly name: string;
  /** parameters before any rest element */
  readonly arity: number;
  /** parameters before the first default or rest */
  readonly leading: number;
  /** the parameter's Flow type node (null: unannotated) */
  readonly types: readonly (N | null)[];
  /** type parameters in scope (function's and enclosing classes') */
  readonly scope: ReadonlySet<string>;
}

function parseFlow(text: string): N | null {
  try {
    return parse(text, { sourceType: "module", errorRecovery: true, allowReturnOutsideFunction: true, plugins: ["jsx", ["flow", { all: true, enums: true }]] }) as unknown as N;
  } catch {
    return null;
  }
}

const keyName = (k: N | null): string | null => (k === null ? null : k.type === "Identifier" ? str(k, "name") : k.type === "StringLiteral" ? str(k, "value") : null);
const FN = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const METHOD = new Set(["ClassMethod", "ClassPrivateMethod", "ObjectMethod"]);

function paramType(p: N): N | null {
  const target = p.type === "AssignmentPattern" ? child(p, "left") : p;
  const ann = target ? child(target, "typeAnnotation") : null;
  return ann ? child(ann, "typeAnnotation") : null;
}

/** Every function in a Flow source file, under the name Hermes would give it. */
export function flowFunctions(file: string, text: string): FlowFn[] {
  const out: FlowFn[] = [];
  const root = parseFlow(text);
  if (root === null) return out;
  const typeParams = (n: N): string[] => { const d = child(n, "typeParameters"); return d ? kids(d, "params").map((p) => str(p, "name") ?? "").filter(Boolean) : []; };
  const record = (fn: N, name: string | null, scope: ReadonlySet<string>): void => {
    if (!name) return;
    const params = kids(fn, "params");
    const plain = params.filter((p) => p.type !== "RestElement");
    let leading = params.findIndex((p) => p.type === "AssignmentPattern" || p.type === "RestElement");
    if (leading < 0) leading = params.length;
    out.push({ file, name, arity: plain.length, leading, types: plain.map(paramType), scope: new Set([...scope, ...typeParams(fn)]) });
  };
  const walk = (n: N, scope: ReadonlySet<string>, hint: string | null, cls: string | null): void => {
    let inner = scope;
    if (FN.has(n.type)) { record(n, str(child(n, "id"), "name") ?? hint, scope); inner = new Set([...scope, ...typeParams(n)]); }
    else if (METHOD.has(n.type)) { record(n, n.kind === "constructor" ? cls : keyName(child(n, "key")), scope); inner = new Set([...scope, ...typeParams(n)]); }
    else if (n.type === "ClassDeclaration" || n.type === "ClassExpression") { cls = str(child(n, "id"), "name") ?? hint; inner = new Set([...scope, ...typeParams(n)]); }
    for (const k of Object.keys(n)) {
      if (k === "loc" || k === "leadingComments" || k === "trailingComments" || k === "innerComments") continue;
      let h: string | null = null;
      if (n.type === "VariableDeclarator" && k === "init") h = str(child(n, "id"), "name");
      else if ((n.type === "ObjectProperty" || n.type === "ClassProperty") && k === "value") h = keyName(child(n, "key"));
      else if (n.type === "AssignmentExpression" && k === "right") { const l = child(n, "left"); h = l === null ? null : l.type === "MemberExpression" ? keyName(child(l, "property")) : str(l, "name"); }
      const v = n[k];
      for (const c of Array.isArray(v) ? v : [v]) if (isNode(c)) walk(c, inner, h, cls);
    }
  };
  walk(root, new Set(), null, null);
  return out;
}

/** The unique source function with this name and arity (all params, or those before defaults/rest). */
export function pair(fns: readonly FlowFn[], name: string, arity: number): FlowFn | null {
  const c = fns.filter((f) => f.name === name && (f.arity === arity || f.leading === arity));
  return c.length === 1 ? (c[0] as FlowFn) : null;
}

/** Hermes names createClass methods after the property (`value`/`get`/`set`); the key is the real name. */
export function effectiveName(text: string, start: number, name: string): string {
  if (name !== "value" && name !== "get" && name !== "set") return name;
  const m = /\{\s*key:\s*(["'])([^"'\n]+)\1\s*,\s*(?:value|get|set):\s*$/.exec(text.slice(Math.max(0, start - 300), start));
  return m ? (m[2] as string) : name;
}

/**
 * Share of the decompiled module's function names (Hermes `// fn#N "name"` labels and createClass
 * keys, 3+ chars, not `value`/`get`/`set`) that occur as identifiers in the source. Names survive
 * minification for methods and properties, so this is the stronger module-identity signal.
 */
export function nameAgreement(decompiled: string, source: string): number | null {
  const names = new Set<string>();
  for (const m of decompiled.matchAll(/\/\/ fn#\d+ "([A-Za-z_$][\w$]{2,})"/g)) names.add(m[1] as string);
  for (const m of decompiled.matchAll(/\{key: "([A-Za-z_$][\w$]{2,})", (?:value|get|set):/g)) names.add(m[1] as string);
  for (const n of ["value", "get", "set"]) names.delete(n);
  if (names.size === 0) return null;
  const has = (n: string): boolean => new RegExp(`(^|[^\\w$])${n.replace(/\$/g, "\\$")}($|[^\\w$])`).test(source);
  return [...names].filter(has).length / names.size;
}

type Kinds = Set<Kind>;
const K = (...k: Kind[]): Kinds => new Set(k);
const REACT: Record<string, Kind[]> = {
  Node: ["array", "boolean", "number", "object", "string"],
  Element: ["object"], MixedElement: ["object"], Portal: ["object"], ElementRef: ["object"], ElementConfig: ["object"], ElementProps: ["object"], Context: ["object"],
  ComponentType: ["function", "object"], AbstractComponent: ["function", "object"], Ref: ["function", "object"], RefSetter: ["function", "object"],
  ElementType: ["function", "object", "string"], Key: ["number", "string"],
};
const OBJECTS = new Set(["Object", "$Diff", "$Rest", "Promise", "Error", "Date", "RegExp", "Map", "Set", "WeakMap", "WeakSet", "$ReadOnlyMap", "$ReadOnlySet", "ArrayBuffer", "Uint8Array"]);
const TOPS = new Set(["$FlowFixMe", "$FlowFixMeProps", "$FlowFixMeState", "$FlowIssue"]);

type Decl = { t: "alias"; node: N; params: string[] } | { t: "object" } | { t: "import"; from: string; name: string } | { t: "typeof" } | { t: "ns"; from: string };
interface FileInfo { readonly decls: Map<string, Decl>; readonly reexports: Map<string, { from: string; name: string }> }

export class FlowResolver {
  private readonly cache = new Map<string, FileInfo>();
  private readonly root: string;
  private readonly read: (path: string) => string | null;
  constructor(root: string, read: (path: string) => string | null = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } }) {
    this.root = root;
    this.read = read;
  }

  /** Runtime kinds of parameter i of fn (null: no annotation or unresolvable). */
  kindsOf(fn: FlowFn, i: number): Kinds | null {
    const t = fn.types[i];
    return t ? this.kinds(t, fn.file, fn.scope, 0) : null;
  }

  private spec(from: string, spec: string): string | null {
    if (spec === "react") return "react";
    const base = spec.startsWith(".") ? resolve(dirname(from), spec) : join(this.root, "node_modules", spec);
    for (const c of [`${base}.js.flow`, `${base}.android.js`, `${base}.js`, base, join(base, "index.js")]) if (this.read(c) !== null) return c;
    return null;
  }

  private info(file: string): FileInfo {
    const hit = this.cache.get(file);
    if (hit) return hit;
    const info: FileInfo = { decls: new Map(), reexports: new Map() };
    this.cache.set(file, info);
    const ast = parseFlow(this.read(file) ?? "");
    const body = ast ? kids(child(ast, "program") ?? ast, "body") : [];
    const declare = (d: N, def = false): void => {
      const name = def ? "default" : str(child(d, "id"), "name");
      if (!name) return;
      const params = (() => { const p = child(d, "typeParameters"); return p ? kids(p, "params").map((x) => str(x, "name") ?? "") : []; })();
      if (d.type === "TypeAlias" || d.type === "DeclareTypeAlias") { const r = child(d, "right"); if (r) info.decls.set(name, { t: "alias", node: r, params }); }
      else if (d.type === "OpaqueType" || d.type === "DeclareOpaqueType") { const r = child(d, "impltype") ?? child(d, "supertype"); if (r) info.decls.set(name, { t: "alias", node: r, params }); }
      else if (["InterfaceDeclaration", "DeclareInterface", "DeclareClass", "ClassDeclaration"].includes(d.type)) info.decls.set(name, { t: "object" });
    };
    for (const s of body) {
      if (s.type === "ImportDeclaration") {
        const from = str(child(s, "source"), "value") ?? "";
        for (const sp of kids(s, "specifiers")) {
          const local = str(child(sp, "local"), "name");
          if (!local) continue;
          const kind = str(sp, "importKind") ?? str(s, "importKind");
          if (kind === "typeof") info.decls.set(local, { t: "typeof" });
          else if (sp.type === "ImportNamespaceSpecifier" || (sp.type === "ImportDefaultSpecifier" && from === "react")) info.decls.set(local, { t: "ns", from });
          else info.decls.set(local, { t: "import", from, name: sp.type === "ImportDefaultSpecifier" ? "default" : keyName(child(sp, "imported")) ?? local });
        }
      } else if (s.type === "ExportNamedDeclaration") {
        const d = child(s, "declaration");
        if (d) declare(d);
        const from = str(child(s, "source"), "value");
        if (from) for (const sp of kids(s, "specifiers")) { const ex = keyName(child(sp, "exported")); if (ex) info.reexports.set(ex, { from, name: keyName(child(sp, "local")) ?? ex }); }
      } else if (s.type === "ExportDefaultDeclaration") {
        const d = child(s, "declaration");
        if (d && (d.type === "ClassDeclaration" || d.type === "ClassExpression")) info.decls.set("default", { t: "object" });
      } else declare(s);
    }
    return info;
  }

  private named(file: string, name: string, args: readonly N[], scope: ReadonlySet<string>, depth: number): Kinds | null {
    if (depth > 24) return null;
    if (file === "react") { const r = REACT[name]; return r ? K(...r) : null; }
    const info = this.info(file);
    const d = info.decls.get(name);
    if (d === undefined) {
      const re = info.reexports.get(name);
      const to = re ? this.spec(file, re.from) : null;
      return re && to ? this.named(to, re.name, args, new Set(), depth + 1) : null;
    }
    if (d.t === "object") return K("object");
    if (d.t === "alias") return this.kinds(d.node, file, new Set(d.params), depth + 1);
    if (d.t === "import") { const to = this.spec(file, d.from); return to ? this.named(to, d.name, args, new Set(), depth + 1) : null; }
    void scope;
    return null;
  }

  private kinds(n: N, file: string, scope: ReadonlySet<string>, depth: number): Kinds | null {
    if (depth > 24) return null;
    const sub = (x: N | null): Kinds | null => (x ? this.kinds(x, file, scope, depth + 1) : null);
    switch (n.type) {
      case "AnyTypeAnnotation": case "MixedTypeAnnotation": case "ExistsTypeAnnotation": return K("TOP");
      case "NumberTypeAnnotation": case "NumberLiteralTypeAnnotation": return K("number");
      case "StringTypeAnnotation": case "StringLiteralTypeAnnotation": return K("string");
      case "BooleanTypeAnnotation": case "BooleanLiteralTypeAnnotation": return K("boolean");
      case "BigIntTypeAnnotation": case "BigIntLiteralTypeAnnotation": return K("bigint");
      case "SymbolTypeAnnotation": return K("symbol");
      case "VoidTypeAnnotation": case "NullLiteralTypeAnnotation": return K();
      case "NullableTypeAnnotation": return sub(child(n, "typeAnnotation"));
      case "ObjectTypeAnnotation": case "InterfaceTypeAnnotation": return K("object");
      case "FunctionTypeAnnotation": return K("function");
      case "ArrayTypeAnnotation": case "TupleTypeAnnotation": return K("array");
      case "UnionTypeAnnotation": {
        const all = K();
        for (const m of kids(n, "types")) { const k = sub(m); if (k === null) return null; for (const x of k) all.add(x); }
        return all;
      }
      case "IntersectionTypeAnnotation": {
        let acc: Kinds | null = null;
        for (const m of kids(n, "types")) { const k = sub(m); if (k === null) return null; if (k.has("TOP")) continue; acc = acc === null ? k : new Set([...acc].filter((x) => k.has(x))); }
        return acc === null ? K("TOP") : acc.size ? acc : null;
      }
      case "GenericTypeAnnotation": {
        const id = child(n, "id");
        const tp = child(n, "typeParameters");
        const args = tp ? kids(tp, "params") : [];
        if (id?.type === "QualifiedTypeIdentifier") {
          const q = str(child(id, "qualification"), "name");
          const last = str(child(id, "id"), "name");
          const d = q ? this.info(file).decls.get(q) : undefined;
          if (!last || d?.t !== "ns") return null;
          const to = this.spec(file, d.from);
          return to ? this.named(to, last, args, scope, depth + 1) : null;
        }
        const name = str(id, "name");
        if (!name) return null;
        if (scope.has(name)) return K("TOP");
        if (name === "Array" || name === "$ReadOnlyArray" || name === "ReadonlyArray") return K("array");
        if (name === "$ReadOnly" || name === "$Exact" || name === "$Shape" || name === "Partial") return sub(args[0] ?? null);
        if (name === "Function" || name === "Class") return K("function");
        if (name === "$Keys") return K("string");
        if (OBJECTS.has(name)) return K("object");
        if (TOPS.has(name)) return K("TOP");
        if (name.startsWith("$")) return null;
        return this.named(file, name, args, scope, depth + 1);
      }
      default: return null;
    }
  }
}

const SHOW: Record<Kind, string> = { number: "number", string: "string", boolean: "boolean", bigint: "bigint", symbol: "symbol", function: "Function", array: "any[]", object: "object", TOP: "mixed" };
/** A kind set as a type string that type-kinds.ts reads back to the same kinds. */
export function kindString(k: ReadonlySet<Kind>): string {
  if (k.has("TOP")) return "mixed";
  return k.size === 0 ? "void" : [...k].map((x) => SHOW[x]).sort().join("|");
}

/** Judge an AI type against parameter i of a paired source function. */
export function truthFor(r: FlowResolver, fn: FlowFn, i: number, ai: string): { src: string | null; verdict: Verdict } {
  const k = r.kindsOf(fn, i);
  if (k === null) return { src: null, verdict: "unmeasurable" };
  const src = kindString(k);
  return { src, verdict: judge(ai, src).verdict };
}

function binomCdf(k: number, n: number, p: number): number {
  if (p <= 0) return 1;
  if (p >= 1) return k >= n ? 1 : 0;
  let s = 0;
  let logC = 0;
  for (let i = 0; i <= k; i++) {
    if (i > 0) logC += Math.log(n - i + 1) - Math.log(i);
    s += Math.exp(logC + i * Math.log(p) + (n - i) * Math.log1p(-p));
  }
  return s;
}

/** Exact (Clopper-Pearson) one-sided upper confidence bound for k failures in n at level 1-alpha. */
export function cpUpper(k: number, n: number, alpha = 0.05): number {
  if (k >= n) return 1;
  let lo = 0;
  let hi = 1;
  for (let it = 0; it < 200; it++) { const mid = (lo + hi) / 2; if (binomCdf(k, n, mid) > alpha) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}

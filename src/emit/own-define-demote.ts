/**
 * findings row 18 follow-up (putown-define-1221): an own define (`define`
 * flag, printed as `__hbc_defineOwn(o, k, v)`) whose key the fresh object
 * literal ALREADY has as an own data property is exactly a [[Set]]: the own,
 * writable data property shadows any accessor on the prototype chain, so
 * `o.k = v` runs no code and leaves the same property. Hermes emits this shape
 * for every literal whose value is not a buffer constant (a placeholder `null`
 * in the literal, then `PutOwnBySlotIdx`/`PutNewOwnById`), so the demotion
 * keeps the readable `o.k = v` there.
 *
 * Sound only while nothing else can reach the object between the literal and
 * the store, so the window is: the literal's binding `x` (an `init`, or an
 * `x = {…}` statement) is not mentioned inside any nested function, class or
 * IIFE of the function that owns the list (no closure can see it), and every
 * statement up to the store is an `expr`/`init`/`decl` that does not mention
 * `x` (or `eval`, or carry raw text). A store to `x` itself keeps the window
 * open: a define adds its key to the known own data keys, a plain `x.k = v`
 * is allowed only for a known key. A literal key `__proto__` is never known.
 */
import type { Expr, Stmt } from "./ast.ts";

const BOUNDARY = new Set(["func", "class", "classdecl", "iife"]);

/** Every string value under `v` (field `origin` skipped) into `acc`. */
function strings(v: unknown, acc: Set<string>): void {
  if (typeof v === "string") {
    acc.add(v);
    return;
  }
  if (v === null || typeof v !== "object") return;
  if (Array.isArray(v)) {
    for (const x of v) strings(x, acc);
    return;
  }
  for (const key in v) if (key !== "origin") strings((v as Record<string, unknown>)[key], acc);
}

/** Strings inside boundary nodes strictly below `v`. */
function nestedStrings(v: unknown, root: boolean, acc: Set<string>): void {
  if (v === null || typeof v !== "object") return;
  if (Array.isArray(v)) {
    for (const x of v) nestedStrings(x, false, acc);
    return;
  }
  const n = v as { readonly k?: unknown };
  if (!root && typeof n.k === "string" && BOUNDARY.has(n.k)) {
    strings(v, acc);
    return;
  }
  for (const key in v) if (key !== "origin") nestedStrings((v as Record<string, unknown>)[key], false, acc);
}

/** True when `v` mentions `name`, `eval`, or holds raw text. */
function blocks(v: unknown, name: string): boolean {
  if (typeof v === "string") return v === name || v === "eval";
  if (v === null || typeof v !== "object") return false;
  if (Array.isArray(v)) return v.some((x) => blocks(x, name));
  if ((v as { readonly k?: unknown }).k === "raw") return true;
  for (const key in v) if (key !== "origin" && blocks((v as Record<string, unknown>)[key], name)) return true;
  return false;
}

/** A property key as its string value, or null when not a plain name/string literal. */
export function keyString(text: string): string | null {
  let k: string | null = null;
  if (/^[A-Za-z_$][\w$]*$/.test(text)) k = text;
  else if (/^"(?:[^"\\]|\\.)*"$/.test(text)) {
    try {
      k = JSON.parse(text) as string;
    } catch {
      k = null;
    }
  }
  return k === "__proto__" ? null : k;
}

function literalKeys(e: Expr): Set<string> | null {
  if (e.k !== "object") return null;
  const keys = new Set<string>();
  for (const p of e.props) {
    if ("k" in p) continue; // a spread defines data properties, never one we rely on
    const text = !p.computed ? p.key : p.keyExpr === undefined ? p.key : p.keyExpr.k === "lit" ? p.keyExpr.text : null;
    const k = text === null ? null : keyString(text);
    if (k !== null) keys.add(k);
  }
  return keys;
}

function literalBinding(s: Stmt): { readonly name: string; readonly keys: Set<string> } | null {
  if (s.k === "init") {
    const keys = literalKeys(s.value);
    return keys === null ? null : { name: s.name, keys };
  }
  if (s.k === "expr" && s.expr.k === "assign" && s.expr.define !== true && s.expr.target.k === "ident") {
    const keys = literalKeys(s.expr.value);
    return keys === null ? null : { name: s.expr.target.name, keys };
  }
  return null;
}

/** A store `x.k = v` / `x["k"] = v` (either flavour) with a static key. */
function storeTo(s: Stmt, name: string): { readonly key: string; readonly define: boolean } | null {
  if (s.k !== "expr" || s.expr.k !== "assign") return null;
  const t = s.expr.target;
  if (t.k !== "member" || t.obj.k !== "ident" || t.obj.name !== name || t.prop.k !== "lit") return null;
  const key = keyString(t.prop.text);
  if (key === null || t.computed !== !/^[A-Za-z_$]/.test(t.prop.text)) return null;
  if (blocks(s.expr.value, name)) return null;
  return { key, define: s.expr.define === true };
}

function scanList(list: readonly Stmt[], captured: ReadonlySet<string>): readonly Stmt[] {
  let out: Stmt[] | null = null;
  for (let i = 0; i < list.length; i++) {
    const b = literalBinding(list[i]!);
    if (b === null || captured.has(b.name)) continue;
    for (let j = i + 1; j < list.length; j++) {
      const s = (out ?? list)[j]!;
      const st = storeTo(s, b.name);
      if (st !== null) {
        if (st.define && b.keys.has(st.key) && s.k === "expr" && s.expr.k === "assign") {
          out ??= [...list];
          out[j] = { ...s, expr: { k: "assign", target: s.expr.target, value: s.expr.value } };
        } else if (st.define) b.keys.add(st.key);
        else if (!b.keys.has(st.key)) break;
        continue;
      }
      if ((s.k === "expr" || s.k === "init" || s.k === "decl") && !blocks(s, b.name)) continue;
      break;
    }
  }
  return out ?? list;
}

function mapNode(v: unknown, root: boolean, captured: ReadonlySet<string>, skip: WeakSet<object>): unknown {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) {
    let changed = false;
    const mapped = v.map((x) => {
      const y = mapNode(x, false, captured, skip);
      if (y !== x) changed = true;
      return y;
    });
    const base = changed ? mapped : v;
    const looksLikeStmts = base.length > 1 && base.every((x) => x !== null && typeof x === "object" && typeof (x as { k?: unknown }).k === "string");
    return looksLikeStmts ? scanList(base as Stmt[], captured) : base;
  }
  const n = v as Record<string, unknown> & { readonly k?: unknown };
  if (!root && typeof n.k === "string" && BOUNDARY.has(n.k)) {
    if (skip.has(n)) return n;
    return demoteShadowedDefines(n, skip);
  }
  let copy: Record<string, unknown> | null = null;
  for (const key in n) {
    if (key === "origin") continue;
    const y = mapNode(n[key], false, captured, skip);
    if (y !== n[key]) (copy ??= { ...n })[key] = y;
  }
  return copy ?? n;
}

/** `fn` with every provably shadowed own define demoted to a plain store.
 *  Nodes in `skip` (functions already processed) are left as they are. */
export function demoteShadowedDefines<T>(fn: T, skip: WeakSet<object> = new WeakSet()): T {
  const captured = new Set<string>();
  nestedStrings(fn, true, captured);
  return mapNode(fn, true, captured, skip) as T;
}

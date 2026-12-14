// Spec 37 §4.4 misleading-rate judge (E2-AI experiment): compares an AI-proposed
// TypeScript type with a source-declared (Flow) type at a coarse "kind" level.
//
// kinds() maps a type to the runtime kinds its values can have: number, string,
// boolean, bigint, symbol, function, array, object, or TOP (any/mixed). null and
// void are dropped (tsc runs non-strict, so they inhabit every type). A named type
// we cannot resolve (`Props`, `ColorValue`) makes the type unmeasurable (null).
//
// judge(): ok = the AI type is a supertype of the source type (kind-wise);
// narrow = not a supertype but overlapping; wrong = disjoint (spec §4.4: "not a
// supertype of the source type, and not inhabited by it").

export type Kind = "number" | "string" | "boolean" | "bigint" | "symbol" | "function" | "array" | "object" | "TOP";
export type Verdict = "ok" | "narrow" | "wrong" | "unmeasurable";

function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    if ("([{<".includes(c)) depth++;
    else if (")]}".includes(c) || (c === ">" && s[i - 1] !== "=")) depth--;
    if (c === sep && depth === 0) { out.push(cur); cur = ""; } else cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter((x) => x !== "");
}

function wrapped(t: string): boolean {
  if (!t.startsWith("(") || !t.endsWith(")")) return false;
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "(") depth++;
    else if (t[i] === ")") { depth--; if (depth === 0 && i < t.length - 1) return false; }
  }
  return true;
}

function hasTopArrow(t: string): boolean {
  let depth = 0;
  for (let i = 0; i < t.length - 1; i++) {
    const c = t[i] as string;
    if ("([{<".includes(c)) depth++;
    else if (")]}".includes(c) || (c === ">" && t[i - 1] !== "=")) depth--;
    else if (c === "=" && t[i + 1] === ">" && depth === 0) return true;
  }
  return false;
}

const PRIM = new Set(["number", "string", "boolean", "bigint", "symbol"]);
const OBJECTISH = /^(Object|object|\$ReadOnly|Promise|Error|Date|RegExp|Map|Set|WeakMap|WeakSet)\b/;
const ARRAYISH = /^(Array|\$ReadOnlyArray|ReadonlyArray)\s*</;

export function kinds(type: string): Set<Kind> | null {
  let t = type.trim();
  while (t.startsWith("?")) t = t.slice(1).trim();
  if (wrapped(t)) return kinds(t.slice(1, -1));
  const members = splitTop(t, "|");
  if (members.length > 1) {
    const all = new Set<Kind>();
    for (const m of members) { const k = kinds(m); if (k === null) return null; for (const x of k) all.add(x); }
    return all;
  }
  const out = new Set<Kind>();
  if (t === "") return null;
  if (/^(any|mixed|unknown|\*)$/.test(t)) out.add("TOP");
  else if (/^(void|null|undefined)$/.test(t)) return out;
  else if (PRIM.has(t)) out.add(t as Kind);
  else if (/^-?\d/.test(t)) out.add("number");
  else if (/^['"`]/.test(t)) out.add("string");
  else if (t === "true" || t === "false") out.add("boolean");
  else if (t === "Function" || hasTopArrow(t)) out.add("function");
  else if (t.endsWith("[]") || ARRAYISH.test(t)) out.add("array");
  else if (t.startsWith("{") || OBJECTISH.test(t)) out.add("object");
  else return null;
  return out;
}

export function judge(ai: string, src: string): { readonly verdict: Verdict } {
  const a = kinds(ai);
  const s = kinds(src);
  if (a === null || s === null || s.size === 0 || a.size === 0) return { verdict: "unmeasurable" };
  if (a.has("TOP")) return { verdict: "ok" };
  if (s.has("TOP")) return { verdict: "narrow" };
  const missing = [...s].filter((k) => !a.has(k));
  if (missing.length === 0) return { verdict: "ok" };
  return { verdict: [...s].some((k) => a.has(k)) ? "narrow" : "wrong" };
}

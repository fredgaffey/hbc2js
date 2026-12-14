// Moved verbatim from ./ast.ts (split slice A3, docs design split-ast-match-lower §3a); rungs import it via ../ast.ts (D12a).
import type { Expr } from "../emit/ast.ts";

// ---------------------------------------------------------------------------
// Helper-call recognition, by name, never by position.
// ---------------------------------------------------------------------------

/** `e` is `name(...)` — a call to one of `src/runtime/helpers.ts`'s
 *  `__hbc_*` prelude functions, recognised by the callee's *name*, never by
 *  its position in an expression (a rewrite may have moved it anywhere). */
export function isHelperCall(e: Expr, name: string): e is Expr & { readonly k: "call" } {
  return e.k === "call" && e.callee.k === "ident" && e.callee.name === name;
}

// ---------------------------------------------------------------------------
// Safe identifiers — copied from `src/emit/names.ts` (rungs may not import it).
// ---------------------------------------------------------------------------

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "let",
  "static",
  "implements",
  "interface",
  "package",
  "private",
  "protected",
  "public",
  "await",
]);

/** A rung may introduce `name` as a plain identifier only if this holds. */
export function isSafeIdentifier(name: string): boolean {
  return IDENT_RE.test(name) && !RESERVED.has(name);
}

// ---- fn-naming name-only shape (spec 05 section 4a), shared by fn-naming and closure-inline ----

/** An ASCII IdentifierName: printable as a bare key and after a dot. */
const NAME_ONLY_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** The emitter's own name classes (copy of fn-naming's
 *  `EMITTER_NAME_CLASS_RE`, D12a): a name-only key spelling one is quoted
 *  (`{"r0": f}["r0"]`, hunto-1214), so it never prints in an identifier
 *  position a text scanner or a later rename could read as the emitter's
 *  own register, label, env slot or scratch name. */
const NAME_ONLY_EMITTER_RE = /^(_fn\d+|_e\d+_\d+|r\d+(_\d+)?|__.*|_exc\d+|L\d+|__state\d+)$/;

/** Printed bare (`{ raw: f }.raw`) rather than quoted. */
const nameOnlyBare = (raw: string): boolean => NAME_ONLY_IDENT_RE.test(raw) && !NAME_ONLY_EMITTER_RE.test(raw);

/** A double-quoted pure-ASCII literal for `s`: `\\\\`, `\\"`, and `\\uNNNN`
 *  for every other code unit outside 0x20-0x7e, lone surrogates included
 *  (`src/emit/names.ts` `quote` is not importable from a rung). */
function nameOnlyQuote(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x5c) out += "\\\\";
    else if (c === 0x22) out += '\\"';
    else if (c < 0x20 || c >= 0x7f) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += s[i];
  }
  return out + '"';
}

/** Inverse of `nameOnlyQuote` (only its own escapes), else `null`. */
function nameOnlyUnquote(text: string): string | null {
  if (!/^"(?:[^"\\]|\\["\\]|\\u[0-9a-f]{4})*"$/.test(text)) return null;
  return text.slice(1, -1).replace(/\\(["\\]|u[0-9a-f]{4})/g, (_m, g: string) => (g.length === 1 ? g : String.fromCharCode(parseInt(g.slice(1), 16))));
}

/** `{ raw: <fn> }.raw`; a `raw` that is not an ASCII IdentifierName
 *  (`a-b`, `01`, a lone surrogate) or spells an emitter name class (`r0`,
 *  `L2`, `_e1_0`, `__x`) is quoted: `{ "a-b": <fn> }["a-b"]`.
 *  NamedEvaluation gives `.name` the key's string value either way. */
export function nameOnlyExpr(raw: string, fn: Expr & { readonly k: "func" }): Expr {
  const bare = nameOnlyBare(raw);
  const text = bare ? raw : nameOnlyQuote(raw);
  return {
    k: "member",
    obj: { k: "object", props: [{ key: text, computed: false, value: { ...fn, name: null } }] },
    prop: { k: "lit", text },
    computed: !bare,
  };
}

/** The `func` a `{ raw: function () {...} }.raw` (or quoted
 *  `{ "r": function () {...} }["r"]`) node wraps, else `null`. */
export function unwrapNameOnly(e: Expr): { readonly raw: string; readonly fn: Expr & { readonly k: "func" } } | null {
  if (e.k !== "member" || e.prop.k !== "lit" || e.obj.k !== "object") return null;
  const props = e.obj.props;
  if (props.length !== 1) return null;
  const p = props[0]!;
  if ("k" in p || p.computed || p.key !== e.prop.text) return null;
  if (p.value.k !== "func" || p.value.name !== null || p.value.sameFrame === true) return null;
  if (!e.computed) return NAME_ONLY_IDENT_RE.test(p.key) ? { raw: p.key, fn: p.value } : null;
  const raw = nameOnlyUnquote(p.key);
  if (raw === null || nameOnlyBare(raw) || nameOnlyQuote(raw) !== p.key) return null;
  return { raw, fn: p.value };
}

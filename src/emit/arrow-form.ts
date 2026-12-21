// src/emit/arrow-form.ts -- arrows-as-arrows (design arrows-as-arrows.md,
// landing 1). A Hermes function prints as an arrow when the bytecode says it
// is one in every observable way: hermesc marked it non-constructible
// (`prohibitInvoke === "construct"`, A1), it is an ordinary function created by
// a plain `CreateClosure` (A2, A6), and it never reads its own receiver,
// `arguments` or `new.target` (A3-A5). Printing such a function as `function`
// gave it a `.prototype` and let `new f()` succeed where the original threw.
//
// Two halves:
//   - `arrowEligible`: the bytecode facts, decided once per function by
//     `emit/function.ts`, which marks the `func` node `arrow: true`.
//   - `arrowDemotion` / `arrowListDemotions`: the printer's own guard. An
//     `arrow` node still prints as `function` (counted as `W_ARROW_DEMOTED`)
//     when its printed body names its own frame (`this`, `arguments`,
//     `new.target`, `super`, its own name), or when a statement-level arrow
//     (`const N = (...) => {...};`) is not in its body's leading run of inert
//     statements or shares its name with another binding of that scope.
import type { ModuleAnalysis } from "../cfg/types.ts";
import type { DecodedFunction } from "../disasm/decode.ts";
import { isThisFree } from "../analysis/this-free.ts";
import type { Expr, Stmt } from "./ast.ts";
import { closureFunctionId } from "./lower-closures.ts";

type Func = Extract<Expr, { k: "func" }> | Extract<Stmt, { k: "func" }>;

/** Opcodes through which a function observes its own `arguments` (A4) or
 *  `new.target` (A5). */
const OWN_FRAME = /^(ReifyArguments\w*|GetArgumentsLength|GetArgumentsPropByVal\w*|CreateArguments\w*|GetNewTarget)$/;
const PLAIN_CLOSURE = /^CreateClosure(LongIndex)?$/;

/** function index -> every opcode that creates it, or `null` when some
 *  function failed to decode (its creation sites are invisible). */
const SITES = new WeakMap<ModuleAnalysis, ReadonlyMap<number, ReadonlySet<string>> | null>();
function creationOpcodes(analysis: ModuleAnalysis): ReadonlyMap<number, ReadonlySet<string>> | null {
  if (SITES.has(analysis)) return SITES.get(analysis)!;
  let out: Map<number, Set<string>> | null = new Map();
  for (let i = 0; i < analysis.module.functions.length && out !== null; i++) {
    let fn: DecodedFunction;
    try {
      fn = analysis.decoded(i);
    } catch {
      out = null;
      break;
    }
    for (const ins of fn.instructions) {
      const target = closureFunctionId(ins);
      if (target === undefined) continue;
      let set = out.get(target);
      if (set === undefined) out.set(target, (set = new Set()));
      set.add(ins.name);
    }
  }
  SITES.set(analysis, out);
  return out;
}

const UNTRUSTED = new WeakMap<ModuleAnalysis, ReadonlySet<number>>();
function untrustedHeaders(analysis: ModuleAnalysis): ReadonlySet<number> {
  let out = UNTRUSTED.get(analysis);
  if (out === undefined) {
    const s = new Set<number>();
    for (const d of analysis.module.diagnostics) {
      if (d.code !== "W_UNEXPECTED_INFO_FLAGS") continue;
      const i = (d.context as { functionIndex?: unknown } | undefined)?.functionIndex;
      if (typeof i === "number") s.add(i);
    }
    UNTRUSTED.set(analysis, (out = s));
  }
  return out;
}

/** A1-A6 of the design's detection table. */
export function arrowEligible(analysis: ModuleAnalysis, fn: DecodedFunction): boolean {
  const flags = fn.header.flags;
  if (flags.prohibitInvoke !== "construct") return false; // A1
  if (flags.kindKnown && flags.kind !== "Normal") return false; // A2 (v97+)
  if (fn.index === analysis.module.header.globalCodeIndex) return false;
  if (untrustedHeaders(analysis).has(fn.index)) return false;
  // A2 (every version) and A6: only ever created by a plain `CreateClosure`
  // -- never a generator/async closure, never a class constructor.
  const sites = creationOpcodes(analysis);
  if (sites === null) return false;
  const ops = sites.get(fn.index);
  if (ops === undefined || ops.size === 0) return false;
  for (const op of ops) if (!PLAIN_CLOSURE.test(op)) return false;
  if (!isThisFree(fn)) return false; // A3
  for (const ins of fn.instructions) if (OWN_FRAME.test(ins.name)) return false; // A4, A5
  return true;
}

export const FN_PLACEHOLDER = /^_fn\d+$/;

/** Generic pre-order visit of every AST object below `root` (arrays and
 *  plain objects), not descending into a `func` that is not an arrow: that
 *  one rebinds `this`/`arguments`/`new.target`. */
function visitFrame(root: unknown, visit: (node: { readonly k?: unknown } & Record<string, unknown>) => boolean): boolean {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const n = stack.pop();
    if (n === null || typeof n !== "object") continue;
    if (Array.isArray(n)) {
      for (const x of n) stack.push(x);
      continue;
    }
    const o = n as { readonly k?: unknown } & Record<string, unknown>;
    if (o !== root && o.k === "func" && o["arrow"] !== true) continue;
    if (o !== root && (o.k === "class" || o.k === "iife")) continue; // own `this`/`arguments`/`super` frame
    if (visit(o)) return true;
    for (const key of Object.keys(o)) {
      if (key === "origin") continue;
      const v = o[key];
      if (v !== null && typeof v === "object") stack.push(v);
    }
  }
  return false;
}

const DEMOTED = new WeakMap<object, string | null>();

/** Why this arrow-marked `func` must print as `function`, judged on its own
 *  printed body; `null` when the arrow form is faithful. Memoised per node. */
export function arrowDemotion(fn: Func): string | null {
  if (fn.arrow !== true) return "not-arrow";
  const hit = DEMOTED.get(fn);
  if (hit !== undefined) return hit;
  let reason: string | null = null;
  if (fn.generator === true || fn.async === true || ("sameFrame" in fn && fn.sameFrame === true)) reason = "generator-or-async";
  else {
    const self = fn.name;
    visitFrame(fn.body, (o) => {
      if (o.k === "this") reason = "own-this";
      else if (o.k === "argumentsObject") reason = "own-arguments";
      else if (o.k === "ident" && o["name"] === "arguments") reason = "own-arguments";
      else if (o.k === "ident" && self !== null && o["name"] === self) reason = "own-name";
      else if (o.k === "lit" && typeof o["text"] === "string" && (o["text"].startsWith("new.target") || /^super\b/.test(o["text"]))) reason = "own-new-target-or-super";
      else if (o.k === "raw") reason = "opaque";
      return reason !== null;
    });
    if (reason === null) {
      for (const p of fn.params) {
        if (visitFrame(p, (o) => o.k === "this" || o.k === "argumentsObject" || (o.k === "ident" && (o["name"] === "arguments" || o["name"] === self)))) {
          reason = "own-frame-in-params";
          break;
        }
      }
    }
  }
  DEMOTED.set(fn, reason);
  return reason;
}

/** A statement nothing before which can run user code (the design's 3.3
 *  "leading run"): declarations, comments, directives, the helper prelude
 *  and fn-naming's `var _fnN = { raw: function... }.raw`. */
function inert(s: Stmt): boolean {
  // `raw` is the helper prelude only (index.ts); a future executable `raw`
  // would have to stop the leading run here.
  switch (s.k) {
    case "comment":
    case "directive":
    case "func":
    case "decl":
    case "raw":
      return true;
    case "init":
      // integrate-2: fix1090's `var _fnN = (0, function () {})` (anonymous
      // `.name` "") only creates a closure, like the name-only form below.
      if (s.value.k === "seq" && s.value.exprs.length === 2 && s.value.exprs[0]!.k === "lit" && s.value.exprs[0]!.text === "0" && s.value.exprs[1]!.k === "func") return true;
      return s.value.k === "func" || (s.value.k === "member" && s.value.obj.k === "object" && s.value.obj.props.every((p) => !("k" in p) && !p.computed && p.value.k === "func"));
    default:
      return false;
  }
}

/** Every name a statement list binds in its own scope (function-scoped
 *  `var`s hoist out of nested blocks, so those are collected too). */
function scopeNames(list: readonly Stmt[]): Map<string, number> {
  const out = new Map<string, number>();
  const add = (n: string): void => void out.set(n, (out.get(n) ?? 0) + 1);
  for (const s of list) {
    if (s.k === "func" || s.k === "init" || s.k === "classdecl") add(s.name);
    else if (s.k === "decl") for (const n of s.names) add(n);
  }
  // `var` in nested blocks of the same function scope.
  visitFrame(list, (o) => {
    if (o.k === "func") return false;
    if ((o.k === "init" || o.k === "decl") && o["kind"] === "var" && !list.includes(o as unknown as Stmt)) {
      if (o.k === "init" && typeof o["name"] === "string") add(o["name"]);
      if (o.k === "decl" && Array.isArray(o["names"])) for (const n of o["names"] as string[]) add(n);
    }
    return false;
  });
  return out;
}

/** Every name written anywhere under `root` (nested functions included):
 *  assignment targets, destructuring targets, for-in/of left sides. */
function writtenNames(root: unknown): Set<string> {
  const out = new Set<string>();
  const targets = (t: unknown): void => {
    const stack: unknown[] = [t];
    while (stack.length > 0) {
      const n = stack.pop();
      if (n === null || typeof n !== "object") continue;
      if (Array.isArray(n)) {
        stack.push(...n);
        continue;
      }
      const o = n as Record<string, unknown>;
      if ((o["k"] === "ident" || o["k"] === "pid") && typeof o["name"] === "string") out.add(o["name"]);
      if (o["k"] === "member" || o["k"] === "index") continue;
      for (const key of Object.keys(o)) if (key !== "origin" && typeof o[key] === "object") stack.push(o[key]);
    }
  };
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const n = stack.pop();
    if (n === null || typeof n !== "object") continue;
    if (Array.isArray(n)) {
      stack.push(...n);
      continue;
    }
    const o = n as Record<string, unknown>;
    if (o["k"] === "assign") targets(o["target"]);
    else if (o["k"] === "destructure") targets(o["pattern"]);
    else if (o["k"] === "for-in" || o["k"] === "for-of") targets(o["left"]);
    for (const key of Object.keys(o)) if (key !== "origin" && typeof o[key] === "object") stack.push(o[key]);
  }
  return out;
}

/** Statement-level arrow `func`s of `list` that must print as `function`,
 *  with the reason. `params` are the enclosing function's parameter names
 *  (a `const` may not redeclare one). */
export function arrowListDemotions(list: readonly Stmt[], params: readonly string[] = [], inSwitchCase = false): Map<Stmt, string> {
  const out = new Map<Stmt, string>();
  if (!list.some((s) => s.k === "func" && s.arrow === true)) return out;
  let names: Map<string, number> | undefined;
  let written: Set<string> | undefined;
  let leading = true;
  for (const s of list) {
    if (s.k === "func" && s.arrow === true) {
      const own = arrowDemotion(s);
      if (own !== null) out.set(s, own);
      else if (inSwitchCase) out.set(s, "switch-case");
      else if (!leading) out.set(s, "after-executable-statement");
      else {
        names ??= scopeNames(list);
        written ??= writtenNames(list);
        if (written.has(s.name)) out.set(s, "name-written");
        else if ((names.get(s.name) ?? 0) > 1 || params.includes(s.name) || s.name === "arguments") out.set(s, "name-collision");
      }
    }
    if (!inert(s)) leading = false;
  }
  return out;
}

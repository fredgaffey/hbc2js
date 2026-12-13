// spread-rest S3 candidates — docs/specs/passes/17-spread-rest.md §4 S3 and
// §10. Every function node one statement *owns*: the statement itself when it
// is a `function` declaration, else every `func` expression reachable through
// the statement's own expressions — call arguments, object-literal values,
// assignment right-hand sides, and the method values of a `class` node.
// Never descends into a `func`'s body (that frame's own lists are separate
// sites) nor into a child statement list (`if`/loop/`try` bodies are visited
// by the driver as lists of their own). The enumeration order is fixed, so a
// candidate's ordinal identifies it in both `before` and `after` (the rewrite
// changes a candidate's params and body, never how many candidates there are).
import type { Expr, Param, Stmt } from "../ast.ts";
import { mapExprChildren } from "../ast.ts";

export type FuncNode = { readonly name: string | null; readonly params: readonly Param[]; readonly body: readonly Stmt[] };

/** `where`: "decl" (a `function` statement), "expr" (a `func` expression
 *  outside any class), "method" (a class `method` member's value — a
 *  constructor, method or static method; class code is always strict), or
 *  "accessor" (a `get`/`set` value: a getter has no params and a setter
 *  exactly one, so neither can take a rest parameter). */
export type FuncWhere = "decl" | "expr" | "method" | "accessor";

type Visit = (f: FuncNode, where: FuncWhere) => FuncNode;

function mapE(e: Expr, visit: Visit): Expr {
  if (e.k === "func") {
    const out = visit(e, "expr");
    return out === e ? e : { ...e, params: out.params, body: out.body };
  }
  if (e.k === "class") {
    const superClass = e.superClass === null ? null : mapE(e.superClass, visit);
    let changed = superClass !== e.superClass;
    const members = e.members.map((m) => {
      const key = m.computed ? mapE(m.key, visit) : m.key;
      let value = m.value;
      if (value !== null && value.k === "func" && m.kind !== "field") {
        const out = visit(value, m.kind === "method" ? "method" : "accessor");
        if (out !== value) value = { ...value, params: out.params, body: out.body };
      } else if (value !== null) value = mapE(value, visit);
      if (key === m.key && value === m.value) return m;
      changed = true;
      return { ...m, key, value };
    });
    return changed ? { ...e, superClass, members } : e;
  }
  return mapExprChildren(e, (c) => mapE(c, visit));
}

/** Map `visit` over every candidate `s` owns, in the fixed order; returns
 *  `s` itself when `visit` changed nothing. */
export function mapOwnedFuncs(s: Stmt, visit: Visit): Stmt {
  const m = (e: Expr): Expr => mapE(e, visit);
  switch (s.k) {
    case "func": {
      const out = visit(s, "decl");
      return out === s ? s : { ...s, params: out.params, body: out.body };
    }
    case "expr": {
      const expr = m(s.expr);
      return expr === s.expr ? s : { ...s, expr };
    }
    case "init": {
      const value = m(s.value);
      return value === s.value ? s : { ...s, value };
    }
    case "return": {
      if (s.arg === null) return s;
      const arg = m(s.arg);
      return arg === s.arg ? s : { ...s, arg };
    }
    case "throw": {
      const arg = m(s.arg);
      return arg === s.arg ? s : { ...s, arg };
    }
    case "classdecl": {
      const value = m(s.value);
      return value === s.value ? s : { ...s, value };
    }
    case "if": {
      const test = m(s.test);
      return test === s.test ? s : { ...s, test };
    }
    default:
      return s; // loop/switch heads and everything else: no candidate claimed
  }
}

export interface OwnedFunc {
  readonly f: FuncNode;
  readonly where: FuncWhere;
}

export function ownedFuncs(s: Stmt): readonly OwnedFunc[] {
  const out: OwnedFunc[] = [];
  mapOwnedFuncs(s, (f, where) => {
    out.push({ f, where });
    return f;
  });
  return out;
}

/** Replace the `ordinal`-th candidate of `s` with `next`'s params and body. */
export function replaceOwnedFunc(s: Stmt, ordinal: number, next: FuncNode): Stmt {
  let i = 0;
  return mapOwnedFuncs(s, (f) => (i++ === ordinal ? next : f));
}

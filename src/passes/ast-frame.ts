// Moved verbatim from ./ast.ts (split slice A3, docs design split-ast-match-lower §3a); rungs import it via ../ast.ts (D12a).
import type { Expr, Stmt } from "../emit/ast.ts";
import { propParts } from "./ast-children.ts";

// Moved from var-naming/frame.ts (shared with closure-naming).
export interface FrameVisitor {
  readonly stmt?: (s: Stmt) => void;
  readonly expr?: (e: Expr) => void;
}

/** Pre-order traversal of every statement/expression reachable from `stmts`,
 *  stopping at any nested `func` (statement or expression) without
 *  recursing into its body — a register found there is a different frame's
 *  own local that happens to share a number, never this frame's binding. */
export function walkFrame(stmts: readonly Stmt[], visit: FrameVisitor): void {
  const walkExpr = (e: Expr): void => {
    visit.expr?.(e);
    switch (e.k) {
      case "member":
        walkExpr(e.obj);
        if (e.computed) walkExpr(e.prop);
        return;
      case "call":
      case "new":
        walkExpr(e.callee);
        e.args.forEach(walkExpr);
        return;
      case "bin":
      case "logical":
        walkExpr(e.left);
        walkExpr(e.right);
        return;
      case "unary":
        walkExpr(e.arg);
        return;
      case "assign":
        walkExpr(e.target);
        walkExpr(e.value);
        return;
      case "cond":
        walkExpr(e.test);
        walkExpr(e.then);
        walkExpr(e.else);
        return;
      case "array":
        e.elements.forEach(walkExpr);
        return;
      case "object":
        e.props.forEach((p) => propParts(p).forEach((q) => walkExpr(q)));
        return;
      case "class": // F24-1: superclass + computed keys run in this frame; member bodies do not
        if (e.superClass !== null) walkExpr(e.superClass);
        for (const m of e.members) if (m.computed) walkExpr(m.key);
        return;
      case "optmember": // F18 (bench 2026-11-24: an `r?.x` read was invisible here)
        walkExpr(e.obj);
        if (e.computed) walkExpr(e.prop);
        return;
      case "optcall": // F18
        walkExpr(e.callee);
        for (const a of e.args) walkExpr(a);
        return;
      case "template": // F14
        for (const x of e.exprs) walkExpr(x);
        return;
      case "tagged": // F14
        walkExpr(e.tag);
        walkExpr(e.quasi);
        return;
      case "spread": // F17
        walkExpr(e.arg);
        return;
      case "await": // F25-1
        walkExpr(e.arg);
        return;
      case "yield":
        if (e.arg !== null) walkExpr(e.arg);
        return;
      case "seq":
        e.exprs.forEach(walkExpr);
        return;
      default:
        return; // ident, lit, this, argumentsObject, func (separate frame)
    }
  };
  const walkStmts = (list: readonly Stmt[]): void => {
    for (const s of list) {
      visit.stmt?.(s);
      switch (s.k) {
        case "expr":
          walkExpr(s.expr);
          break;
        case "init":
          walkExpr(s.value);
          break;
        case "if":
          walkExpr(s.test);
          walkStmts(s.then);
          walkStmts(s.else);
          break;
        case "while":
          if (s.test !== undefined) walkExpr(s.test);
          walkStmts(s.body);
          break;
        case "do-while":
          walkExpr(s.test);
          walkStmts(s.body);
          break;
        case "for":
          if (s.init !== null) walkExpr(s.init);
          walkExpr(s.test);
          if (s.update !== null) walkExpr(s.update);
          walkStmts(s.body);
          break;
        case "for-in":
        case "for-of":
          walkExpr(s.left);
          walkExpr(s.right);
          walkStmts(s.body);
          break;
        case "classdecl": // F24-1
          walkExpr(s.value);
          break;
        case "labeled":
          walkStmts(s.body);
          break;
        case "return":
          if (s.arg !== null) walkExpr(s.arg);
          break;
        case "throw":
          walkExpr(s.arg);
          break;
        case "try":
          walkStmts(s.block);
          walkStmts(s.handler);
          break;
        case "switch":
          walkExpr(s.disc);
          for (const c of s.cases) {
            if (c.test !== null) walkExpr(c.test);
            walkStmts(c.body);
          }
          break;
        case "iife":
          walkStmts(s.body);
          break;
        default:
          break; // decl, func (separate frame), break, continue, directive, comment, raw
      }
    }
  };
  walkStmts(stmts);
}

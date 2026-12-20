// Test support: parse a small JS excerpt (typically a slice of hbc2js's own
// decompiled output) back into the emitter's Stmt/Expr node set
// (src/emit/ast.ts), so a pure stage-B analysis can be unit-tested on a real
// shape without running the pipeline. Covers the subset the emitter prints;
// anything else throws, so a test never silently analyses a lossy tree.
// Shared by the gen-lowered (spec 37) and string-array-decode (spec 36)
// suites: the union of the node types both need. A bare nested block is
// flattened into its list; literal `text` is the source spelling
// (`extra.raw`), as the emitter stores it.
import { parse } from "@babel/parser";
import type { BinaryOp, Expr, ObjectProp, Param, Stmt, SwitchCase } from "../../src/emit/ast.ts";

type N = { readonly type: string; readonly [k: string]: any };

let undefinedAsLit = true;

const fail = (n: N): never => {
  throw new Error(`js-to-stmts: unsupported node ${n.type} at line ${n.loc?.start?.line}`);
};

/** `undefinedAsLit` (default true, gen-lowered's reading): the identifier
 *  `undefined` becomes `{ k: "lit", text: "undefined" }` as the emitter prints
 *  it. The string-array-decode matcher suite passes false and sees a plain
 *  identifier (its escape scan treats the lit form as an unknown value). */
export function jsToStmts(src: string, opts: { readonly undefinedAsLit?: boolean } = {}): Stmt[] {
  undefinedAsLit = opts.undefinedAsLit ?? true;
  const file = parse(src, { sourceType: "script", allowReturnOutsideFunction: true }) as unknown as N;
  return (file.program.body as N[]).flatMap(stmt);
}

function block(n: N): Stmt[] {
  return n.type === "BlockStatement" ? (n.body as N[]).flatMap(stmt) : stmt(n);
}

function params(ps: N[]): Param[] {
  return ps.map((p) => (p.type === "Identifier" ? { name: p.name } : p.type === "RestElement" ? { name: p.argument.name, rest: true } : fail(p)));
}

function stmt(n: N): Stmt[] {
  switch (n.type) {
    case "ExpressionStatement":
      return [{ k: "expr", expr: expr(n.expression) }];
    case "VariableDeclaration": {
      const kind = n.kind as "let" | "const" | "var";
      const ds = n.declarations as N[];
      if (ds.every((d) => d.init === null)) return [{ k: "decl", kind, names: ds.map((d) => d.id.name) }];
      return ds.map((d): Stmt => (d.init === null ? { k: "decl", kind, names: [d.id.name] } : { k: "init", kind, name: d.id.name, value: expr(d.init) }));
    }
    case "IfStatement":
      return [{ k: "if", test: expr(n.test), then: block(n.consequent), else: n.alternate ? block(n.alternate) : [] }];
    case "WhileStatement": {
      const t = expr(n.test);
      return [t.k === "lit" && t.text === "true" ? { k: "while", label: null, body: block(n.body) } : { k: "while", label: null, test: t, body: block(n.body) }];
    }
    case "DoWhileStatement":
      return [{ k: "do-while", label: null, test: expr(n.test), body: block(n.body) }];
    case "ForInStatement":
    case "ForOfStatement": {
      const decl = n.left.type === "VariableDeclaration" ? (n.left.kind as "let" | "const" | "var") : null;
      const left = decl === null ? expr(n.left) : expr(n.left.declarations[0].id);
      return [{ k: n.type === "ForInStatement" ? "for-in" : "for-of", label: null, decl, left, right: expr(n.right), body: block(n.body) }];
    }
    case "ForStatement":
      if (n.init !== null && n.init.type === "VariableDeclaration") return fail(n.init);
      return [{ k: "for", label: null, init: n.init === null ? null : expr(n.init), test: n.test === null ? { k: "lit", text: "true" } : expr(n.test), update: n.update === null ? null : expr(n.update), body: block(n.body) }];
    case "LabeledStatement": {
      const inner = n.body as N;
      if (inner.type === "BlockStatement") return [{ k: "labeled", label: n.label.name, body: block(inner) }];
      const [s] = stmt(inner);
      if (s && (s.k === "while" || s.k === "do-while" || s.k === "for" || s.k === "for-in" || s.k === "for-of")) return [{ ...s, label: n.label.name }];
      return [{ k: "labeled", label: n.label.name, body: block(inner) }];
    }
    case "BlockStatement":
      return block(n);
    case "BreakStatement":
      return [{ k: "break", label: n.label?.name ?? null }];
    case "ContinueStatement":
      return [{ k: "continue", label: n.label?.name ?? null }];
    case "ReturnStatement":
      return [{ k: "return", arg: n.argument ? expr(n.argument) : null }];
    case "ThrowStatement":
      return [{ k: "throw", arg: expr(n.argument) }];
    case "TryStatement": {
      const base = { block: block(n.block), param: n.handler?.param?.name ?? null, handler: n.handler ? block(n.handler.body) : [] };
      const fin = n.finalizer ? { finalizer: block(n.finalizer) } : {};
      return [{ k: "try", ...base, ...(n.handler ? {} : { hasCatch: false as const }), ...fin }];
    }
    case "SwitchStatement":
      return [{ k: "switch", disc: expr(n.discriminant), cases: (n.cases as N[]).map((c): SwitchCase => ({ test: c.test ? expr(c.test) : null, body: (c.consequent as N[]).flatMap(stmt) })) }];
    case "FunctionDeclaration":
      return [{ k: "func", name: n.id.name, params: params(n.params), body: block(n.body), ...(n.generator ? { generator: true as const } : {}), ...(n.async ? { async: true as const } : {}) }];
    case "EmptyStatement":
      return [];
    default:
      return fail(n);
  }
}

const UNARY: Record<string, Extract<Expr, { k: "unary" }>["op"]> = { "!": "!", "-": "-", "+": "+", "~": "~", typeof: "typeof ", void: "void ", delete: "delete " };

function key(p: N): { key: string; computed: boolean; keyExpr?: Expr } {
  if (p.computed) {
    const e = expr(p.key);
    return { key: e.k === "lit" ? e.text : "?", computed: true, keyExpr: e };
  }
  return { key: p.key.type === "Identifier" ? p.key.name : (p.key.extra?.raw ?? String(p.key.value)), computed: false };
}

function expr(n: N): Expr {
  switch (n.type) {
    case "Identifier":
      if (undefinedAsLit && n.name === "undefined") return { k: "lit", text: "undefined" };
      if (n.name === "arguments") return { k: "argumentsObject" };
      return { k: "ident", name: n.name };
    case "NumericLiteral":
    case "StringLiteral":
    case "BigIntLiteral":
      return { k: "lit", text: n.extra?.raw ?? JSON.stringify(n.value) };
    case "BooleanLiteral":
      return { k: "lit", text: String(n.value) };
    case "NullLiteral":
      return { k: "lit", text: "null" };
    case "ThisExpression":
      return { k: "this" };
    case "MemberExpression":
      return { k: "member", obj: expr(n.object), prop: n.computed ? expr(n.property) : { k: "ident", name: n.property.name }, computed: n.computed };
    case "CallExpression":
      return { k: "call", callee: expr(n.callee), args: (n.arguments as N[]).map(expr) };
    case "NewExpression":
      return { k: "new", callee: expr(n.callee), args: (n.arguments as N[]).map(expr) };
    case "BinaryExpression":
      return { k: "bin", op: n.operator as BinaryOp, left: expr(n.left), right: expr(n.right) };
    case "LogicalExpression":
      return { k: "logical", op: n.operator, left: expr(n.left), right: expr(n.right) };
    case "UnaryExpression":
      return { k: "unary", op: UNARY[n.operator as string] ?? fail(n), arg: expr(n.argument) };
    case "AssignmentExpression": {
      const target = expr(n.left);
      if (n.operator === "=") return { k: "assign", target, value: expr(n.right) };
      return { k: "assign", target, value: { k: "bin", op: (n.operator as string).slice(0, -1) as BinaryOp, left: target, right: expr(n.right) } };
    }
    case "UpdateExpression":
      return { k: "assign", target: expr(n.argument), value: { k: "bin", op: n.operator === "++" ? "+" : "-", left: expr(n.argument), right: { k: "lit", text: "1" } } };
    case "ConditionalExpression":
      return { k: "cond", test: expr(n.test), then: expr(n.consequent), else: expr(n.alternate) };
    case "SequenceExpression":
      return { k: "seq", exprs: (n.expressions as N[]).map(expr) };
    case "ArrayExpression":
      return { k: "array", elements: (n.elements as N[]).map((e) => (e.type === "SpreadElement" ? { k: "spread", arg: expr(e.argument) } : expr(e))) };
    case "ObjectExpression":
      return {
        k: "object",
        props: (n.properties as N[]).map((p) => (p.type === "SpreadElement" ? { k: "spreadProp" as const, arg: expr(p.argument) } : p.type === "ObjectProperty" ? ({ ...key(p), value: expr(p.value) } as ObjectProp) : fail(p))),
      };
    case "SpreadElement":
      return { k: "spread", arg: expr(n.argument) };
    case "AwaitExpression":
      return { k: "await", arg: expr(n.argument) };
    case "YieldExpression":
      return { k: "yield", arg: n.argument ? expr(n.argument) : null, delegate: n.delegate };
    case "FunctionExpression":
      return { k: "func", name: n.id?.name ?? null, params: params(n.params), body: block(n.body), ...(n.generator ? { generator: true as const } : {}) };
    case "ParenthesizedExpression":
      return expr(n.expression);
    default:
      return fail(n);
  }
}

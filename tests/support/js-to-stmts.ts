// Test-only: parse decompiled JS text back into the stage-B AST subset
// (`src/emit/ast.ts`) so pure stage-B matchers can be unit-tested on saved or
// freshly decompiled text. Covers what the decompiler prints for ordinary
// functions (no classes, generators, templates, destructuring); anything else
// throws so a test never silently matches a lossy conversion. Literal `text`
// is the source spelling (`extra.raw`), as the emitter stores it.
import type { Expr, Stmt } from "../../src/emit/ast.ts";
import { parseJs } from "../../src/util/js-ast.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type N = any;

function raw(n: N): string {
  return n.extra?.raw ?? JSON.stringify(n.value);
}

function expr(n: N): Expr {
  switch (n.type) {
    case "Identifier":
      return { k: "ident", name: n.name };
    case "NumericLiteral":
    case "StringLiteral":
    case "BigIntLiteral":
      return { k: "lit", text: raw(n) };
    case "BooleanLiteral":
      return { k: "lit", text: String(n.value) };
    case "NullLiteral":
      return { k: "lit", text: "null" };
    case "ThisExpression":
      return { k: "this" };
    case "MemberExpression":
      return { k: "member", obj: expr(n.object), prop: expr(n.property), computed: n.computed };
    case "CallExpression":
      return { k: "call", callee: expr(n.callee), args: n.arguments.map(expr) };
    case "NewExpression":
      return { k: "new", callee: expr(n.callee), args: n.arguments.map(expr) };
    case "BinaryExpression":
      return { k: "bin", op: n.operator, left: expr(n.left), right: expr(n.right) };
    case "LogicalExpression":
      return { k: "logical", op: n.operator, left: expr(n.left), right: expr(n.right) };
    case "UnaryExpression":
      return { k: "unary", op: ["typeof", "void", "delete"].includes(n.operator) ? `${n.operator} ` : n.operator, arg: expr(n.argument) };
    case "AssignmentExpression":
      if (n.operator !== "=") return { k: "assign", target: expr(n.left), value: { k: "bin", op: n.operator.slice(0, -1), left: expr(n.left), right: expr(n.right) } };
      return { k: "assign", target: expr(n.left), value: expr(n.right) };
    case "UpdateExpression":
      return { k: "assign", target: expr(n.argument), value: { k: "bin", op: n.operator[0], left: expr(n.argument), right: { k: "lit", text: "1" } } };
    case "ConditionalExpression":
      return { k: "cond", test: expr(n.test), then: expr(n.consequent), else: expr(n.alternate) };
    case "SequenceExpression":
      return { k: "seq", exprs: n.expressions.map(expr) };
    case "ArrayExpression":
      return { k: "array", elements: n.elements.map(expr) };
    case "ObjectExpression":
      return {
        k: "object",
        props: n.properties.map((pr: N) => {
          if (pr.type === "ObjectMethod" || pr.type === "SpreadElement") throw new Error(`js-to-stmts: unsupported ${pr.type}`);
          const key = pr.computed ? raw(pr.key) : pr.key.type === "Identifier" ? pr.key.name : raw(pr.key);
          return { key, computed: pr.computed, value: expr(pr.value) };
        }),
      };
    case "FunctionExpression":
      return { k: "func", name: n.id?.name ?? null, params: n.params.map((q: N) => ({ name: q.name })), body: block(n.body) };
    case "ParenthesizedExpression":
      return expr(n.expression);
    default:
      throw new Error(`js-to-stmts: unsupported expression ${n.type}`);
  }
}

function block(n: N): Stmt[] {
  return n.type === "BlockStatement" ? n.body.flatMap(stmt) : stmt(n);
}

function stmt(n: N): Stmt[] {
  switch (n.type) {
    case "ExpressionStatement":
      return [{ k: "expr", expr: expr(n.expression) }];
    case "VariableDeclaration": {
      const kind = n.kind as "let" | "const" | "var";
      if (n.declarations.every((d: N) => d.init === null)) return [{ k: "decl", kind, names: n.declarations.map((d: N) => d.id.name) }];
      return n.declarations.map((d: N): Stmt => (d.init === null ? { k: "decl", kind, names: [d.id.name] } : { k: "init", kind, name: d.id.name, value: expr(d.init) }));
    }
    case "FunctionDeclaration":
      return [{ k: "func", name: n.id.name, params: n.params.map((q: N) => ({ name: q.name })), body: block(n.body) }];
    case "ReturnStatement":
      return [{ k: "return", arg: n.argument === null ? null : expr(n.argument) }];
    case "ThrowStatement":
      return [{ k: "throw", arg: expr(n.argument) }];
    case "IfStatement":
      return [{ k: "if", test: expr(n.test), then: block(n.consequent), else: n.alternate === null ? [] : block(n.alternate) }];
    case "WhileStatement":
      return [{ k: "while", label: null, test: expr(n.test), body: block(n.body) }];
    case "DoWhileStatement":
      return [{ k: "do-while", label: null, test: expr(n.test), body: block(n.body) }];
    case "ForInStatement":
    case "ForOfStatement": {
      const decl = n.left.type === "VariableDeclaration" ? n.left.kind : null;
      const left = decl === null ? expr(n.left) : expr(n.left.declarations[0].id);
      return [{ k: n.type === "ForInStatement" ? "for-in" : "for-of", label: null, decl, left, right: expr(n.right), body: block(n.body) }];
    }
    case "ForStatement":
      return [{ k: "for", label: null, init: n.init === null ? null : n.init.type === "VariableDeclaration" ? (() => { throw new Error("js-to-stmts: for-let unsupported"); })() : expr(n.init), test: n.test === null ? { k: "lit", text: "true" } : expr(n.test), update: n.update === null ? null : expr(n.update), body: block(n.body) }];
    case "LabeledStatement":
      return [{ k: "labeled", label: n.label.name, body: block(n.body) }];
    case "BreakStatement":
      return [{ k: "break", label: n.label?.name ?? null }];
    case "ContinueStatement":
      return [{ k: "continue", label: n.label?.name ?? null }];
    case "BlockStatement":
      return [{ k: "labeled", label: "__block", body: block(n) }];
    case "EmptyStatement":
      return [];
    case "TryStatement":
      return [
        {
          k: "try",
          block: block(n.block),
          param: n.handler?.param?.name ?? null,
          handler: n.handler === null ? [] : block(n.handler.body),
          ...(n.handler === null ? { hasCatch: false as const } : {}),
          ...(n.finalizer === null ? {} : { finalizer: block(n.finalizer) }),
        },
      ];
    case "SwitchStatement":
      return [{ k: "switch", disc: expr(n.discriminant), cases: n.cases.map((c: N) => ({ test: c.test === null ? null : expr(c.test), body: c.consequent.flatMap(stmt) })) }];
    default:
      throw new Error(`js-to-stmts: unsupported statement ${n.type}`);
  }
}

/** Decompiled JS text -> stage-B statements (program body). */
export async function jsToStmts(code: string): Promise<Stmt[]> {
  const ast = (await parseJs(code)) as N;
  const prog = ast.type === "File" ? ast.program : ast;
  return prog.body.flatMap(stmt);
}

// Function sites + the coverage map for the coverage splicer (crawler build plan T08; spec-ui-crawler §5.4).
//
// One pass over the @babel/parser AST of the original source finds every function (declarations,
// expressions, arrows, object/class methods, getters, setters, constructors, private methods; async and
// generator variants), in source order, and records where its counter goes. Ids are 0..n-1 by start
// offset. `metroModuleId` is the numeric second argument of the nearest enclosing `__d(factory, id, ...)`
// call (the factory itself included). Offsets are UTF-16 code units of the original text.
import { parse } from "@babel/parser";
import type { CoverageFn } from "../schema.ts";

export type FnKind = "function" | "arrow" | "method" | "getter" | "setter" | "constructor";

export interface FnSite {
  id: number;
  kind: FnKind;
  async: boolean;
  generator: boolean;
  /** an arrow whose body is an expression: wrapped as `(__hbcCov(N), <expr>)` */
  expressionBody: boolean;
  start: number;
  end: number;
  name: string | null;
  metroModuleId: number | null;
  /** original offset of the counter statement (block bodies) or of the opening `(` (expression bodies) */
  insertAt: number;
  /** block bodies: a `;` is needed first (after a directive without a semicolon) */
  needsSemicolon: boolean;
  /** expression bodies: original offset of the closing `)` */
  closeAt: number | null;
}

type Node = { type: string; start: number; end: number; [k: string]: unknown };
const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && typeof (v as Node).type === "string";
const SKIP = new Set(["loc", "range", "extra", "leadingComments", "trailingComments", "innerComments", "comments", "tokens"]);
const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);

export function parseSource(source: string): Node {
  return parse(source, {
    sourceType: "unambiguous", allowReturnOutsideFunction: true, attachComment: false, errorRecovery: false,
  }) as unknown as Node;
}

function keyName(key: unknown, computed: unknown): string | null {
  if (computed === true || !isNode(key)) return null;
  if (key.type === "Identifier") return key["name"] as string;
  if (key.type === "StringLiteral") return key["value"] as string;
  if (key.type === "NumericLiteral") return String(key["value"]);
  if (key.type === "PrivateName" && isNode(key["id"])) return `#${key["id"]["name"] as string}`;
  return null;
}

function metroId(n: Node): number | null {
  if (n.type !== "CallExpression") return null;
  const c = n["callee"];
  const isD = isNode(c) && ((c.type === "Identifier" && c["name"] === "__d")
    || (c.type === "MemberExpression" && c["computed"] !== true && isNode(c["property"]) && c["property"]["name"] === "__d"));
  const args = n["arguments"] as unknown[];
  const id = args[1];
  return isD && isNode(id) && id.type === "NumericLiteral" ? (id["value"] as number) : null;
}

/** Name for an anonymous function from where it sits (`var x = ...`, `x: ...`, `a.x = ...`, `x = ...` field). */
function hintFor(parent: Node, child: Node, hints: WeakMap<Node, string | null>): void {
  switch (parent.type) {
    case "VariableDeclarator":
      if (parent["init"] === child && isNode(parent["id"]) && parent["id"].type === "Identifier") hints.set(child, parent["id"]["name"] as string);
      break;
    case "ObjectProperty": case "ClassProperty": case "ClassPrivateProperty":
      if (parent["value"] === child) hints.set(child, keyName(parent["key"], parent["computed"]));
      break;
    case "AssignmentExpression": case "AssignmentPattern": {
      const l = parent[parent.type === "AssignmentExpression" ? "left" : "left"];
      if (parent["right"] !== child || !isNode(l)) break;
      if (l.type === "Identifier") hints.set(child, l["name"] as string);
      else if (l.type === "MemberExpression") hints.set(child, keyName(l["property"], l["computed"]));
      break;
    }
  }
}

export function collectFunctions(source: string, ast: Node = parseSource(source)): FnSite[] {
  const sites: Omit<FnSite, "id">[] = [];
  const hints = new WeakMap<Node, string | null>();
  // explicit stack: decompiled bundles nest deeply enough to overflow a recursive walk
  const stack: [Node, number | null][] = [[ast, null]];
  while (stack.length > 0) {
    const [n, outerMod] = stack.pop()!;
    if (FUNCTION_TYPES.has(n.type)) sites.push(site(source, n, outerMod, hints));
    const mod = metroId(n);
    const kids: [Node, number | null][] = [];
    for (const k of Object.keys(n)) {
      if (SKIP.has(k)) continue;
      const v = n[k];
      const vs = Array.isArray(v) ? v : [v];
      for (const c of vs) {
        if (!isNode(c)) continue;
        hintFor(n, c, hints);
        kids.push([c, mod !== null && k === "arguments" ? mod : outerMod]);
      }
    }
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  sites.sort((a, b) => a.start - b.start || b.end - a.end);
  return sites.map((s, id) => ({ id, ...s }));
}

function site(source: string, n: Node, metroModuleId: number | null, hints: WeakMap<Node, string | null>): Omit<FnSite, "id"> {
  const body = n["body"] as Node;
  const method = n.type === "ObjectMethod" || n.type === "ClassMethod" || n.type === "ClassPrivateMethod";
  const mk = n["kind"];
  const kind: FnKind = !method ? (n.type === "ArrowFunctionExpression" ? "arrow" : "function")
    : mk === "get" ? "getter" : mk === "set" ? "setter" : mk === "constructor" ? "constructor" : "method";
  const id = n["id"];
  const name = method ? keyName(n["key"], n["computed"])
    : isNode(id) ? (id["name"] as string) : (hints.get(n) ?? null);
  const common = { kind, async: n["async"] === true, generator: n["generator"] === true, start: n.start, end: n.end, name, metroModuleId };
  if (body.type !== "BlockStatement") {
    return { ...common, expressionBody: true, insertAt: body.start, needsSemicolon: false, closeAt: body.end };
  }
  // after the directive prologue, so "use strict" stays a directive
  const dirs = body["directives"] as Node[];
  const last = dirs.length > 0 ? dirs[dirs.length - 1]! : null;
  const insertAt = last ? last.end : body.start + 1;
  return { ...common, expressionBody: false, insertAt, needsSemicolon: last !== null && source[last.end - 1] !== ";", closeAt: null };
}

export function toCoverageMap(sites: readonly FnSite[]): CoverageFn[] {
  return sites.map((s) => ({ id: s.id, start: s.start, end: s.end, name: s.name, metroModuleId: s.metroModuleId, hbcFunctionId: null }));
}

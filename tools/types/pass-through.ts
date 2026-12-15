// Spec 37 §12.7.1 follow-up: the pass-through rule for AI parameter types.
//
// All four wrong AI types in the E2-AI truth set were parameters that the function only forwards
// to another call: there is no use the static gate could contradict, and the model guesses. The
// rule: a parameter whose every use, directly or through plain copies (`r4 = a1`, `const r = a1`,
// also captured by closures), is being an argument of a call or `new` is *pass-through*, and its
// proposed type is replaced by `any`. Any other use (property access, operator, test, return,
// callee, spread, object literal, element index) is a read and keeps the type. Unused parameters
// are not pass-through.
import ts from "typescript";

type Fn = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;
const isFn = (n: ts.Node): n is Fn => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
const paramNames = (f: ts.SignatureDeclarationBase): string[] => f.parameters.flatMap((p) => (ts.isIdentifier(p.name) ? [p.name.text] : []));

type Use = "pass" | "read" | "none";

function classify(id: ts.Identifier, tracked: ReadonlySet<string>): Use {
  const p = id.parent;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return "none";
  if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name === id) return "none";
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p)) && p.name === id) return "none";
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    if (p.left === id) return "none";
    if (p.right === id && ts.isIdentifier(p.left) && tracked.has(p.left.text)) return "none";
  }
  if (ts.isVariableDeclaration(p) && p.initializer === id && ts.isIdentifier(p.name) && tracked.has(p.name.text)) return "none";
  if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.some((a) => a === id)) return "pass";
  return "read";
}

/** Walk the identifiers of fn's body that refer to names in `tracked` (respecting parameter shadowing). */
function eachRef(fn: Fn, tracked: ReadonlySet<string>, visit: (id: ts.Identifier) => void): void {
  const walk = (n: ts.Node, hidden: ReadonlySet<string>): void => {
    if (ts.isIdentifier(n)) { if (tracked.has(n.text) && !hidden.has(n.text)) visit(n); return; }
    let h = hidden;
    if (n !== fn && isFn(n)) { const own = paramNames(n).filter((x) => tracked.has(x)); if (own.length) h = new Set([...hidden, ...own]); }
    ts.forEachChild(n, (c) => walk(c, h));
  };
  walk(fn, new Set()); // whole function: parameter default initializers can read too
}

function passThroughOf(fn: Fn, param: string): boolean {
  const tracked = new Set([param]);
  for (let grown = true; grown;) {
    grown = false;
    eachRef(fn, tracked, (id) => {
      const p = id.parent;
      let target: ts.Node | null = null;
      if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === id) target = p.left;
      else if (ts.isVariableDeclaration(p) && p.initializer === id) target = p.name;
      if (target && ts.isIdentifier(target) && !tracked.has(target.text)) { tracked.add(target.text); grown = true; }
    });
  }
  let pass = 0;
  let read = 0;
  eachRef(fn, tracked, (id) => { const u = classify(id, tracked); if (u === "pass") pass++; else if (u === "read") read++; });
  return pass > 0 && read === 0;
}

function fnAt(text: string, start: number): Fn | null {
  const sf = ts.createSourceFile("f.js", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let hit: Fn | null = null;
  const walk = (n: ts.Node): void => { if (hit) return; if (isFn(n) && n.getStart(sf) === start) { hit = n; return; } ts.forEachChild(n, walk); };
  walk(sf);
  return hit;
}

/** Names of the pass-through parameters of the function that starts at `start` in `text`. */
export function passThroughAt(text: string, start: number): Set<string> {
  const fn = fnAt(text, start);
  return new Set(fn ? paramNames(fn).filter((p) => passThroughOf(fn, p)) : []);
}

/** The proposal with every pass-through parameter's type removed (i.e. left `any`). */
export function applyPassThrough(text: string, start: number, types: Readonly<Record<string, string>>): Record<string, string> {
  const pt = passThroughAt(text, start);
  return Object.fromEntries(Object.entries(types).filter(([p]) => !pt.has(p)));
}

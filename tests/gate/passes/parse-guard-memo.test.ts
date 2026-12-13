// parseguard-1214: the stage-B whole-function parse guard (`parses`,
// src/passes/ast.ts) prints its wrapper through `printParseCheckSource`
// (src/emit/print.ts), which reuses each statement's printed lines by
// (statement identity, depth) across calls. That is a pure speed-up: the text
// handed to `vm.Script` must be byte-identical to a fresh `printProgram` of the
// same wrapper, so every accept/refuse verdict is the one the unmemoised guard
// gave. These cases splice deliberately unparseable (and parseable) rewrites
// into a body whose untouched statements are shared with an already-checked
// body — exactly the driver's shape — and compare against the reference.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { parses } from "../../../src/passes/ast.ts";
import { printParseCheckSource, printProgram } from "../../../src/emit/print.ts";

const id = (name: string): Expr => ({ k: "ident", name });
const call = (name: string, ...args: Expr[]): Stmt => ({ k: "expr", expr: { k: "call", callee: id(name), args } as unknown as Expr });
const wrap = (body: readonly Stmt[]): Stmt[] => [{ k: "func", name: "_hbc2js_parses_check", params: [], body }];

function refSource(stmts: readonly Stmt[]): string {
  return printProgram(wrap(stmts));
}
function refParses(stmts: readonly Stmt[]): boolean {
  try {
    new vm.Script(refSource(stmts));
    return true;
  } catch {
    return false;
  }
}

const declX: Stmt = { k: "decl", kind: "let", names: ["x"] };
const inner: Stmt = { k: "while", label: "L1", test: id("c"), body: [call("f"), { k: "break", label: "L1" }] };
const fnExpr: Stmt = {
  k: "expr",
  expr: { k: "func", name: null, params: [], body: [{ k: "decl", kind: "const", names: ["y"] }, { k: "return", arg: id("y") }] } as unknown as Expr,
};
const loop: Stmt = { k: "while", label: "L0", body: [inner, { k: "if", test: id("d"), then: [{ k: "continue", label: "L0" }], else: [] }, fnExpr] };
const base: readonly Stmt[] = [declX, loop, call("g"), { k: "return", arg: null }];

/** Replace `base[i]` (or a statement nested in `loop`) — untouched siblings keep identity. */
function variants(): Array<{ name: string; body: readonly Stmt[] }> {
  const withLoopBody = (body: readonly Stmt[]): Stmt => ({ ...(loop as Extract<Stmt, { k: "while" }>), body });
  return [
    { name: "duplicate let in the same list (non-local error)", body: [declX, loop, declX, { k: "return", arg: null }] },
    { name: "break to a label that no longer encloses it", body: [declX, withLoopBody([{ k: "break", label: "L9" }, fnExpr]), call("g")] },
    { name: "continue outside any loop", body: [declX, { k: "continue", label: null }, loop] },
    { name: "labeled continue to a non-loop label", body: [{ k: "labeled", label: "B", body: [loop, { k: "continue", label: "B" }] }] },
    { name: "loop label removed, inner break L0 remains", body: [declX, { ...(loop as Extract<Stmt, { k: "while" }>), label: null }, call("g")] },
    { name: "same statement object at a different depth", body: [declX, { k: "labeled", label: "M", body: [loop, inner] }] },
    { name: "duplicate label nesting", body: [declX, { k: "labeled", label: "L0", body: [loop] }] },
    { name: "valid: sibling call swapped", body: [declX, loop, call("h"), { k: "return", arg: null }] },
    { name: "valid: loop body trimmed", body: [declX, withLoopBody([inner]), call("g")] },
    { name: "use strict then a with-free octal-free body", body: [{ k: "directive", text: '"use strict"' }, ...base] },
  ];
}

test("parseguard-1214: memoised guard source is byte-identical to printProgram and verdicts match", () => {
  assert.equal(printParseCheckSource(base), refSource(base));
  assert.equal(parses(base), refParses(base));
  let refused = 0;
  for (const v of variants()) {
    // Twice: the second call is a full memo hit for every statement.
    for (let i = 0; i < 2; i++) assert.equal(printParseCheckSource(v.body), refSource(v.body), v.name);
    const want = refParses(v.body);
    if (!want) refused++;
    assert.equal(parses(v.body), want, v.name);
  }
  assert.ok(refused >= 5, `expected the deliberately unparseable rewrites to be refused (${refused})`);
});

test("parseguard-1214: memo does not leak into hooked or jsx printing", () => {
  // Warm the memo, then a hooked print must still report its marks.
  printParseCheckSource(base);
  const ranges: string[] = [];
  const named: Stmt = { k: "func", name: "_fn1", params: [], body: [loop] };
  printParseCheckSource([named]);
  printProgram([named], { indent: "  ", onFunctionRange: (n) => ranges.push(n) });
  assert.deepEqual(ranges, ["_fn1"]);
});

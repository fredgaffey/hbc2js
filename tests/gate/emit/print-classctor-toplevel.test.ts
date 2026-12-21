// integrate-1218: `printProgram` printed a top-level class-constructor
// declaration from whatever `classCtorDeclSafe` the PREVIOUS print left
// behind (it never ran the list through `printBody`). fn-naming's check
// prints `before` and the re-applied rename and compares them, so the same
// tree printed `var C = class {...}` once and `function C() {...}` the next
// time; the check refused the global-code rename and fixture 1804 at v98/v99
// printed `_fn2 _fn3 _fn4 _fn5` instead of `f g h own`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { printProgram } from "../../../src/emit/print.ts";
import type { Stmt } from "../../../src/emit/ast.ts";

const ctor: Stmt = { k: "func", name: "C", params: [], body: [], classCtor: true };
const decl: Stmt = { k: "decl", kind: "let", names: ["r0"] };
const call: Stmt = { k: "expr", expr: { k: "call", callee: { k: "ident", name: "f" }, args: [] } } as unknown as Stmt;

test("printProgram: a top-level class ctor after declarations only prints as `var C = class`, whatever was printed before", () => {
  printProgram([call, ctor]);
  const a = printProgram([decl, ctor]);
  printProgram([decl, ctor]);
  const b = printProgram([decl, ctor]);
  assert.match(a, /^var C = class \{/m);
  assert.equal(a, b);
});

test("printProgram: a top-level class ctor after a statement that runs code stays a function declaration", () => {
  printProgram([decl, ctor]);
  assert.match(printProgram([call, ctor]), /^function C\(\)/m);
});

test("printProgram: the flag does not leak into the caller's print state", () => {
  const nested: Stmt = { k: "func", name: "outer", params: [], body: [call, ctor] };
  const first = printProgram([decl, ctor]);
  printProgram([nested]);
  assert.equal(printProgram([decl, ctor]), first);
});

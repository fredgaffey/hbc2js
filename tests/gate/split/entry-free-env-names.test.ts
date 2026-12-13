// tests/gate/split/entry-free-env-names.test.ts — jsonscan-1213 audit (text
// scans deciding soundness facts; sibling of the closure-naming `k` bug).
//
// The webpack entry closure `__hbc_wpEntry` binds every parent-environment
// name (`_e<env>_<slot>`) the closure reads but does not declare. That set was
// computed by regex over the printed text: `[(,]\s*_eN_M` counted as a
// declaration (meant for a parameter list), so a free slot passed as a call
// argument -- `_e1_0.r(_e1_3)`, webpack's `__webpack_require__.r(exports)` --
// lost its binding and the entry threw a ReferenceError; and a string literal
// spelling an env name gained a binding it never reads. The set is now the
// AST's free identifiers.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { entryFreeEnvNames } from "../../../src/split/index.ts";

const id = (name: string): Expr => ({ k: "ident", name });
const call = (callee: Expr, args: Expr[]): Expr => ({ k: "call", callee, args });

test("entryFreeEnvNames: a free env slot passed as an argument is still free; a string literal is not a read", () => {
  const entry = {
    k: "func",
    name: "entry",
    params: [{ name: "_e1_9" }],
    body: [
      { k: "decl", kind: "let", names: ["_e2_0"] },
      { k: "expr", expr: call({ k: "member", obj: id("_e1_0"), prop: { k: "lit", text: "r" }, computed: false } as Expr, [id("_e1_3"), id("_e1_9"), id("_e2_0")]) },
      { k: "expr", expr: call(id("log"), [{ k: "lit", text: "\"_e1_7\"" } as Expr]) },
      { k: "return", arg: call(id("_e1_0"), [{ k: "lit", text: "5" } as Expr]) },
    ],
  } as unknown as Stmt;
  assert.deepEqual(entryFreeEnvNames([entry]), ["_e1_0", "_e1_3"]);
});

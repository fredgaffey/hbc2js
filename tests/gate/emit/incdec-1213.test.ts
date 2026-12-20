// incdec-1213 (docs/e2e/ROUNDTRIP-RESIDUAL-1213.md cause A): the `Inc`/`Dec`
// lowering's marked ToNumeric-then-±1 conditional prints as prefix `++`/`--`
// on the destination binding, the form hermesc compiles back to the one
// opcode. Unit tests of the printer rule plus the fixture-920 lowering.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lowerAsm } from "../../support/lower-asm.ts";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import { printProgram } from "../../../src/emit/print.ts";
import { bin, id, lit, num, un, type Expr, type Stmt } from "../../../src/emit/ast.ts";

const incdec = (x: string, op: "++" | "--", mark = true): Expr => {
  const s = op === "++" ? "+" : "-";
  return { k: "cond", test: bin("===", un("typeof ", id(x)), lit('"bigint"')), then: bin(s, id(x), lit("1n")), else: bin(s, un("+", id(x)), num(1)), ...(mark ? { incdec: op } : {}) };
};
const exprStmt = (e: Expr): Stmt => ({ k: "expr", expr: e });
const asg = (t: Expr, v: Expr): Expr => ({ k: "assign", target: t, value: v });
const print = (body: readonly Stmt[]): string => printProgram(body).trim();

test("incdec-1213: `x = inc(x)` prints `++x`; a copy prints `t = x; ++t`", () => {
  assert.equal(print([exprStmt(asg(id("x"), incdec("x", "++")))]), "++x;");
  assert.equal(print([exprStmt(asg(id("t"), incdec("x", "--")))]), "t = x; --t;");
});

test("incdec-1213: a let/var init prints `let t = x; ++t`; const and self-init keep the expansion", () => {
  assert.equal(print([{ k: "init", kind: "let", name: "t", value: incdec("x", "++") }]), "let t = x; ++t;");
  assert.equal(print([{ k: "init", kind: "var", name: "t", value: incdec("x", "--") }]), "var t = x; --t;");
  assert.match(print([{ k: "init", kind: "const", name: "t", value: incdec("x", "++") }]), /^const t = typeof x === "bigint"/);
  assert.match(print([{ k: "init", kind: "let", name: "x", value: incdec("x", "++") }]), /^let x = typeof x === "bigint"/);
});

test("incdec-1213: nested in an expression (a for update) it is `++i` or `(t = x, ++t)`", () => {
  const f: Stmt = { k: "for", label: null, init: null, test: bin("<", id("i"), num(3)), update: asg(id("i"), incdec("i", "++")), body: [] };
  assert.match(print([f]), /^for \(; i < 3; \+\+i\) \{/);
  assert.equal(print([exprStmt({ k: "call", callee: id("f"), args: [asg(id("t"), incdec("x", "++"))] })]), "f((t = x, ++t));");
});

test("incdec-1213: unmarked, member-target or rewritten conditionals print as before", () => {
  assert.match(print([exprStmt(asg(id("x"), incdec("x", "++", false)))]), /^x = typeof x === "bigint"/);
  assert.match(print([exprStmt(asg({ k: "member", obj: id("o"), prop: lit("p"), computed: false } as Expr, incdec("x", "++")))]), /= typeof x/);
  const bent: Expr = { ...(incdec("x", "++") as Extract<Expr, { k: "cond" }>), else: bin("+", un("+", id("y")), num(1)) };
  assert.match(print([exprStmt(asg(id("x"), bent))]), /^x = typeof x/);
});

test("incdec-1213: `t = x; ++t` equals the expansion for numbers, strings, BigInts, undefined", () => {
  for (const v of [1, -0, "4", "a", 1n, 10n, undefined, null, true]) {
    for (const op of ["++", "--"] as const) {
      const s = op === "++" ? "+" : "-";
      const want = new Function("x", `return typeof x === "bigint" ? x ${s} 1n : +x ${s} 1;`)(v);
      const got = new Function("x", `let t = x; ${op}t; return t;`)(v);
      assert.ok(Object.is(got, want), `${op} ${String(v)}`);
    }
  }
});

test("incdec-1213: fixture 920 decompiles Inc/Dec to `++`/`--`, no typeof-bigint guard on a binding", () => {
  for (const v of [94, 96, 98, 99]) {
    const b = new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", "920-inc-bigint-guard", `v${v}.hbc`)));
    const out = decompile(b, { moduleName: "920", resolveV98Ambiguity: true }).code;
    // A result folded into a larger expression (v98 inlines `bump` into the
    // caller's argument list) has no binding to `++` and keeps the expansion.
    assert.doesNotMatch(out, /(?:let|var|^\s*)\s*\w+ = typeof \w+ === "bigint"/m, `v${v}: ${out}`);
    assert.match(out, /\+\+\w+;/);
    assert.match(out, /--\w+;/);
  }
});

// land2-1213 gate (env-slot-order 71-env-slot-captured-index v94/v96): a copy
// `t = x; ++t` stores `t` twice. For a register that is free, but an env slot
// gets two StoreToEnvironment (the slot-order sequence changes) and a global
// gets two PutById (a setter runs twice). Those targets keep the expansion;
// `++x` on the slot itself is still one load, one Inc, one store.
test("land2-1213: an env-slot or global target of a copy keeps the expansion, never `t = x; ++t`", () => {
  const env: Expr = { k: "ident", name: "_e1_1", env: true };
  const glob: Expr = { k: "ident", name: "g", global: true };
  assert.match(print([exprStmt(asg(env, incdec("x", "++")))]), /^_e1_1 = typeof x === "bigint"/);
  assert.match(print([exprStmt(asg(glob, incdec("x", "--")))]), /^g = typeof x === "bigint"/);
  assert.match(print([exprStmt({ k: "call", callee: id("f"), args: [asg(env, incdec("x", "++"))] })]), /^f\(_e1_1 = typeof x/);
  assert.equal(print([exprStmt(asg(env, incdec("_e1_1", "++")))]), "++_e1_1;");
});

// LS3 (tests/support/lower-asm.ts): the same lowering through the seam, one
// opcode, no fixture. The fixture-920 test above stays as the whole-module
// witness (it also covers the v98 fold that keeps the expansion).
test("incdec-1213 (lowerAsm): Inc/Dec lower to the marked conditional that prints as `++`/`--`", () => {
  assert.equal(lowerAsm({ asm: ["Inc r0, r0"] }).js, "++r0;");
  assert.equal(lowerAsm({ asm: ["Dec r0, r0"] }).js, "--r0;");
  assert.equal(lowerAsm({ asm: ["Inc r1, r0"] }).js, "r1 = r0; ++r1;");
  assert.equal(lowerAsm({ version: 94, asm: ["Dec r1, r0"] }).js, "r1 = r0; --r1;");
});

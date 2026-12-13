// huntf-1214: expr-rebuild folded an impure `rI = arraySpread(T, it, 0)` into
// the LAST operand of `arraySpread(T, _e1_0, rI)`, after an env-slot read
// (`_e1_0`, a captured variable) that the original evaluates after the call.
// The call runs user code (an iterator) that can reassign the captured
// variable, so the moved read saw the old value. A binding read ahead of the
// folded read may be skipped over only when it is a register (no call can
// write one). Fixture 1190.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { repoRoot } from "../../support/paths.ts";
import { decompile } from "../../../src/decompile.ts";
import type { Expr, Stmt } from "../../../src/passes/ast.ts";
import { classifySite } from "../../../src/passes/expr-rebuild/match.ts";

const id = (name: string): Expr => ({ k: "ident", name });
const lit = (text: string): Expr => ({ k: "lit", text });
const call = (callee: string, ...args: Expr[]): Expr => ({ k: "call", callee: id(callee), args });
const assign = (t: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(t), value } } as Stmt);

test("huntf-1214: an impure value never moves past an env-slot read into a later operand", () => {
  // r5 = spread(r3, r2, 0); r0 = spread(r3, _e1_0, r5); use(r0)
  const value = call("__hbc_b_arraySpread", id("r3"), id("r2"), lit("0"));
  const list: Stmt[] = [assign("r5", value), assign("r0", call("__hbc_b_arraySpread", id("r3"), id("_e1_0"), id("r5"))), { k: "expr", expr: call("use", id("r0")) } as Stmt];
  const v = classifySite(list, list, 0, "r5", value);
  assert.deepEqual(v, { ok: false, reason: "env-slot-before-impure" });
  // A register read ahead of the folded read is still fine.
  const list2: Stmt[] = [assign("r5", value), assign("r0", call("__hbc_b_arraySpread", id("r3"), id("r6"), id("r5"))), { k: "expr", expr: call("use", id("r0")) } as Stmt];
  assert.equal(classifySite(list2, list2, 0, "r5", value).ok, true);
});

test("huntf-1214: fixture 1190 decompiles to code with the source's output at every version", () => {
  const dir = join(repoRoot(), "tests/fixtures/constructs/1190-spread-env-read-after-iterator");
  const expected = readFileSync(join(dir, "expected.txt"), "utf8");
  for (const v of [84, 94, 96, 98, 99]) {
    const { code } = decompile(readFileSync(join(dir, `v${v}.hbc`)), { resolveV98Ambiguity: true, moduleName: "1190" });
    const lines: string[] = [];
    runInNewContext(code, { print: (...a: unknown[]) => lines.push(a.map(String).join(" ")), Object, Symbol, Array, Reflect, TypeError });
    assert.equal(lines.join("\n") + "\n", expected, `v${v}`);
  }
});

test("review land14 C: the env-slot refusal is its own W_PASS_REFUSED reason on fixture 1190", () => {
  const dir = join(repoRoot(), "tests/fixtures/constructs/1190-spread-env-read-after-iterator");
  const hits = [84, 94, 96, 98, 99].map((v) => decompile(readFileSync(join(dir, `v${v}.hbc`)), { resolveV98Ambiguity: true, moduleName: "1190" }).diagnostics.filter((d) => d.code === "W_PASS_REFUSED" && (d.context as { reason?: string } | undefined)?.reason === "env-slot-before-impure").length);
  assert.ok(hits.some((n) => n > 0), `per version: ${hits.join(",")}`);
});

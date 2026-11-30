// fuzz2-1130 (app fuzzer, noReturn shape, HBC 94 -> fixture 690): in a loop,
// `try { r0 = mix(r0, a()); r0 = mix(r0, b()); } catch (e) { ... }` and the
// read of `r0` comes AFTER the handler -- in the statements following the
// try (structured form) or in the state-machine `case` the handler
// dispatches to with `__state = 3; continue L0;`. expr-rebuild folded the
// first store into the second because the handler itself read nothing, so
// when `b()` threw the first mix was lost. Both `exceptionLiveRegisters`
// (shared with the matcher) and the checker's own walk must see a read in
// the handler's continuation.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { applyAstPasses, exceptionLiveRegisters } from "../../../src/passes/ast.ts";
import { exprRebuild } from "../../../src/passes/expr-rebuild/index.ts";
import { check, readAfterEnclosingHandler } from "../../../src/passes/expr-rebuild/check.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import { printProgram } from "../../../src/emit/print.ts";

const assign = (name: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(name), value } });
const call = (callee: string, ...args: Expr[]): Expr => ({ k: "call", callee: id(callee), args });
const ret = (e: Expr): Stmt => ({ k: "return", arg: e });

const baseCtx: Omit<PassContext, "applied" | "structured" | "parentOf" | "fnBody"> = {
  analysis: null as unknown as PassContext["analysis"],
  functionIndex: 0,
  cfg: { generator: { info: { era: "none", kind: "normal" } } } as unknown as PassContext["cfg"],
  hbcVersion: 94,
  layoutClass: "hbc94" as PassContext["layoutClass"],
  diagnostic: () => {},
};

// r10 = mix(r0, a()); r0 = r10; r0 = mix(r0, b());
const block = (): Stmt[] => [assign("r10", call("mix", id("r0"), call("a"))), assign("r0", id("r10")), assign("r0", call("mix", id("r0"), call("b")))];

const shapes: Record<string, (b: Stmt[]) => Stmt[]> = {
  structured: (b) => [
    assign("r0", lit("1")),
    { k: "while", label: null, body: [{ k: "try", block: b, param: "e", handler: [] }, assign("r0", call("use", id("r0")))] },
  ],
  "state-machine": (b) => [
    assign("r0", lit("1")),
    assign("s", lit("1")),
    { k: "while", label: "L0", body: [{
      k: "try",
      block: [{ k: "switch", disc: id("s"), cases: [
        { test: lit("1"), body: [{ k: "labeled", label: "B", body: b }, assign("s", lit("3")), { k: "continue", label: "L0" }] },
        { test: lit("3"), body: [ret(call("use", id("r0")))] },
      ] } as Stmt],
      param: "_exc0",
      handler: [assign("s", lit("3")), { k: "continue", label: "L0" }],
    }] },
  ],
};

for (const [name, mk] of Object.entries(shapes)) {
  test(`expr-rebuild (${name}): a store read after the catch survives a later redefinition`, () => {
    const r = applyAstPasses(mk(block()), [exprRebuild], baseCtx);
    const out = printProgram(r.body);
    assert.match(out, /r0 = (r10|mix\(r0, a\(\)\));/, `the write of r0 before b() must stay:\n${out}`);
  });

  test(`expr-rebuild (${name}): exceptionLiveRegisters includes reads after the handler`, () => {
    const b = block();
    assert.ok(exceptionLiveRegisters(mk(b), b).has("r0"));
  });

  test(`expr-rebuild check (${name}): its own walk rejects deleting the store`, () => {
    const b = block();
    const fnBody = mk(b);
    assert.equal(readAfterEnclosingHandler(fnBody, b, "r0"), true);
    const after = [b[0]!, assign("r0", call("mix", id("r10"), call("b")))];
    const res = check(b, after, { ...baseCtx, applied: [], fnBody } as PassContext);
    assert.equal(res.ok, false, "the checker accepted removing an exception-live store");
  });
}

test("expr-rebuild check: a handler that returns does not make later reads live", () => {
  const b = block();
  const fnBody: Stmt[] = [{ k: "try", block: b, param: "e", handler: [ret(lit("0"))] }, ret(id("r0"))];
  assert.equal(readAfterEnclosingHandler(fnBody, b, "r0"), false);
});

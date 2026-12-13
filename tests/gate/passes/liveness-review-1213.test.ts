// liveness-review-1213 (design reviews liveness-A L2 / liveness-B L2+L3,
// fixture 980): a catch handler that can `break`/`continue` out before its
// own top-level store of a register does not kill that register for the code
// the jump reaches, and a handler whose LAST statement throws can still reach
// the continuation through a nested `continue`. `exceptionLiveRegisters`
// (matcher side) and expr-rebuild's `readAfterEnclosingHandler` (checker
// side) both credited the kill / the abrupt end, so expr-rebuild folded a
// try-block `Mov` the break edge reads (HBC 98/99, fixture 980 `brk`).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { id, lit } from "../../../src/emit/ast.ts";
import { applyAstPasses, exceptionLiveRegisters, handlerEndsAbruptly } from "../../../src/passes/ast.ts";
import { exprRebuild } from "../../../src/passes/expr-rebuild/index.ts";
import { check, readAfterEnclosingHandler } from "../../../src/passes/expr-rebuild/check.ts";
import type { PassContext } from "../../../src/passes/types.ts";
import { printProgram } from "../../../src/emit/print.ts";

const assign = (name: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(name), value } });
const call = (callee: string, ...args: Expr[]): Expr => ({ k: "call", callee: id(callee), args });
const ret = (e: Expr): Stmt => ({ k: "return", arg: e });
const brk = (label: string): Stmt => ({ k: "break", label }) as Stmt;
const cont = (label: string): Stmt => ({ k: "continue", label }) as Stmt;

const baseCtx: Omit<PassContext, "applied" | "structured" | "parentOf" | "fnBody"> = {
  analysis: null as unknown as PassContext["analysis"],
  functionIndex: 0,
  cfg: { generator: { info: { era: "none", kind: "normal" } } } as unknown as PassContext["cfg"],
  hbcVersion: 99,
  layoutClass: "hbc99" as PassContext["layoutClass"],
  diagnostic: () => {},
};

// r11 = mix(r0, a()); r0 = r11; r0 = mix(r11, b());  (fixture 980 brk, v99)
const block = (): Stmt[] => [assign("r11", call("mix", id("r0"), call("a"))), assign("r0", id("r11")), assign("r0", call("mix", id("r11"), call("b")))];

const shapes: Record<string, (b: Stmt[]) => Stmt[]> = {
  // catch (e) { if (c) break L1; r0 = 0; }   ... after L1: return r0
  "break before the handler store": (b) => [
    assign("r0", lit("1")),
    { k: "while", label: "L1", body: [
      { k: "try", block: b, param: "e", handler: [{ k: "if", test: call("c"), then: [brk("L1")], else: [] }, assign("r0", lit("0"))] },
      assign("r0", call("tick", id("r0"))),
    ] },
    ret(id("r0")),
  ],
  // catch (e) { if (c) { continue L1; } throw e; }   ... after L1: return r0
  "nested continue, last statement throws": (b) => [
    assign("r0", lit("1")),
    { k: "while", label: "L1", test: call("more", id("r0")), body: [
      { k: "try", block: b, param: "e", handler: [{ k: "if", test: call("c"), then: [cont("L1")], else: [] }, { k: "throw", arg: id("e") } as Stmt] },
      assign("r0", call("tick", id("r0"))),
    ] },
    ret(id("r0")),
  ],
};

for (const [name, mk] of Object.entries(shapes)) {
  test(`liveness-review-1213 (${name}): exceptionLiveRegisters sees the read the jump reaches`, () => {
    const b = block();
    assert.ok(exceptionLiveRegisters(mk(b), b).has("r0"));
  });

  test(`liveness-review-1213 (${name}): the checker's own walk sees it too`, () => {
    const b = block();
    const fnBody = mk(b);
    assert.equal(readAfterEnclosingHandler(fnBody, b, "r0"), true);
    const after = [b[0]!, assign("r0", call("mix", id("r11"), call("b")))];
    const res = check(b, after, { ...baseCtx, applied: [], fnBody } as PassContext);
    assert.equal(res.ok, false, "the checker accepted removing an exception-live store");
  });

  test(`liveness-review-1213 (${name}): expr-rebuild keeps the store`, () => {
    const out = printProgram(applyAstPasses(mk(block()), [exprRebuild], baseCtx).body);
    assert.match(out, /r0 = (r11|mix\(r0, a\(\)\));/, `the write of r0 before b() must stay:\n${out}`);
  });
}

test("liveness-review-1213: handlerEndsAbruptly needs every exit to leave the frame", () => {
  assert.equal(handlerEndsAbruptly([assign("r0", lit("0")), { k: "throw", arg: id("e") } as Stmt]), true);
  assert.equal(handlerEndsAbruptly([{ k: "if", test: call("c"), then: [cont("L1")], else: [] }, { k: "throw", arg: id("e") } as Stmt]), false);
  // A break that stays inside the handler (its own loop) is not an exit.
  assert.equal(handlerEndsAbruptly([{ k: "while", label: null, body: [{ k: "break", label: null } as Stmt] }, ret(lit("0"))]), true);
});

test("liveness-review-1213: a handler store before any jump still kills (no new liveness)", () => {
  const b = block();
  const fnBody: Stmt[] = [
    { k: "while", label: "L1", body: [
      { k: "try", block: b, param: "e", handler: [assign("r0", lit("0")), { k: "if", test: call("c"), then: [brk("L1")], else: [] }] },
    ] },
    ret(id("r0")),
  ];
  assert.equal(exceptionLiveRegisters(fnBody, b).has("r0"), false);
  assert.equal(readAfterEnclosingHandler(fnBody, b, "r0"), false);
});

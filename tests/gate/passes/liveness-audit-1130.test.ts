// liveaudit-1130: the "first write in pre-order is a kill" family (#37732,
// expr-rebuild exception-live). Hand-built ASTs for each dead-value helper
// that was found to treat a conditional / nested / exception-skipped write as
// a kill: conditional overwrite then read, a loop body that may run zero
// times, a `try` block that may throw before the overwrite, one switch case.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Expr, Stmt } from "../../../src/emit/ast.ts";
import { droppedExceptionLiveWrite, exceptionLiveDeletion, liveOnEntry, newlyLiveOnEntry } from "../../../src/passes/ast.ts";
import { analyze } from "../../../src/passes/globalthis-dead-store/analysis.ts";
import { check as gtCheck } from "../../../src/passes/globalthis-dead-store/check.ts";
import { tempDeadAfter } from "../../../src/passes/optional-chain/match.ts";
import { match as spreadMatch } from "../../../src/passes/spread-rest/match.ts";
import { deadAfter as methodReadDeadAfter } from "../../../src/passes/method-read/match.ts";
import { deadAfterUse } from "../../../src/passes/object-literal-arg/match.ts";
import type { PassContext } from "../../../src/passes/types.ts";

const id = (name: string): Expr => ({ k: "ident", name });
const lit = (text: string): Expr => ({ k: "lit", text });
const call = (callee: string, args: readonly Expr[]): Expr => ({ k: "call", callee: id(callee), args });
const asg = (target: string, value: Expr): Stmt => ({ k: "expr", expr: { k: "assign", target: id(target), value } });
const ex = (e: Expr): Stmt => ({ k: "expr", expr: e });
const ret = (arg: Expr): Stmt => ({ k: "return", arg });
const ifs = (test: Expr, then: readonly Stmt[]): Stmt => ({ k: "if", test, then, else: [] });
const tryc = (block: readonly Stmt[], handler: readonly Stmt[]): Stmt => ({ k: "try", block, param: "e", handler });
const ctxOf = (fnBody: readonly Stmt[]): PassContext => ({ functionIndex: 0, fnBody, applied: [], diagnostic: () => {}, analysis: {}, cfg: {}, hbcVersion: 94, layoutClass: "C" }) as unknown as PassContext;

// The four shapes, each with `r2`'s old value still read on some path.
const shapes: ReadonlyArray<readonly [string, readonly Stmt[]]> = [
  ["conditional overwrite", [ifs(id("c"), [asg("r2", lit("9"))]), ret(id("r2"))]],
  ["loop body that may run zero times", [{ k: "while", test: id("c"), body: [asg("r2", lit("9"))], label: null } as Stmt, ret(id("r2"))]],
  ["try block that may throw first", [tryc([ex(call("f", [])), asg("r2", lit("9"))], []), ret(id("r2"))]],
  ["one switch case", [{ k: "switch", disc: id("c"), cases: [{ test: lit("1"), body: [asg("r2", lit("9")), { k: "break", label: null }] }], label: null } as Stmt, ret(id("r2"))]],
];

test("liveaudit-1130: liveOnEntry keeps r2 live across every nested overwrite shape", () => {
  for (const [name, tail] of shapes) assert.ok(liveOnEntry(tail).has("r2"), name);
});

// spread-rest `siteDeletesLiveRegister`'s deadAfter took ANY write (even one
// in an if arm) as a kill: the S1 site's `r2 = 1` staging store was deleted
// while `return f(r9, r2)` still reads it when `c` is false.
function spreadSite(tail: readonly Stmt[]): readonly Stmt[] {
  return [
    asg("r3", { k: "array", elements: [lit("1"), lit("2")] }),
    asg("r9", { k: "array", elements: [lit("0")] }),
    asg("r2", lit("1")),
    asg("r1", call("__hbc_b_arraySpread", [id("r9"), id("r3"), id("r2")])),
    ...tail.slice(0, -1),
    ret(call("f", [id("r9"), id("r2")])),
  ];
}
test("liveaudit-1130: spread-rest refuses to delete a staging register a nested overwrite does not kill", () => {
  const plain = spreadSite([asg("r2", lit("9")), ret(id("r2"))]);
  assert.notEqual(spreadMatch(plain, ctxOf(plain)), null, "control: an unconditional overwrite kills r2");
  for (const [name, tail] of shapes) {
    const body = spreadSite(tail);
    assert.equal(spreadMatch(body, ctxOf(body)), null, name);
  }
});

// isDeadLocally (globalthis/hermes-internal dead stores) took a plain
// overwrite inside a try block as a kill although `f()` may throw first and
// the handler returns the old value.
const tryBody = (): readonly Stmt[] => [tryc([asg("r0", id("globalThis")), ex(call("f", [])), asg("r0", lit("1")), ex(call("g", [id("r0")]))], [ret(id("r0"))])];
test("liveaudit-1130: dead-store analysis keeps a store the try handler can read", () => {
  assert.equal(analyze(tryBody()).deadStores.size, 0);
});
test("liveaudit-1130: globalthis-dead-store check rejects deleting a handler-live store", () => {
  const before = tryBody();
  const t = before[0] as Extract<Stmt, { k: "try" }>;
  const after: readonly Stmt[] = [{ ...t, block: t.block.slice(1) }];
  assert.equal(gtCheck(before, after, ctxOf(before)).ok, false);
});

// optional-chain tempDeadAfter: same exception edge.
test("liveaudit-1130: optional-chain tempDeadAfter sees the handler read", () => {
  const block: Stmt[] = [ex(call("f", [])), asg("r4", lit("1")), ex(call("g", [id("r4")]))];
  const body: readonly Stmt[] = [tryc(block, [ret(id("r4"))])];
  assert.equal(tempDeadAfter(body, block, 0, "r4"), false);
});

// The checkers' independent obligations (they rescan with the fixed matcher,
// so these are tested directly against a wrong deletion).
test("liveaudit-1130: exceptionLiveDeletion flags a deleted handler-live store", () => {
  const body = tryBody();
  const store = (body[0] as Extract<Stmt, { k: "try" }>).block[0]!;
  assert.equal(exceptionLiveDeletion(body, new Map([[store, "r0"]])), "r0");
  const plain: readonly Stmt[] = [asg("r0", id("globalThis")), ex(call("f", [])), asg("r0", lit("1")), ret(id("r0"))];
  assert.equal(exceptionLiveDeletion(plain, new Map([[plain[0]!, "r0"]])), null);
});
test("liveaudit-1130: newlyLiveOnEntry flags a deletion behind a nested overwrite, not a dead one", () => {
  for (const [name, tail] of shapes) {
    const before: readonly Stmt[] = [asg("r2", lit("1")), ...tail];
    assert.equal(newlyLiveOnEntry(before, tail), "r2", name);
  }
  const dead: readonly Stmt[] = [asg("r2", lit("1")), asg("r2", lit("9")), ret(id("r2"))];
  assert.equal(newlyLiveOnEntry(dead, dead.slice(1)), null);
});

// method-read's deadAfter and object-literal-arg's D-a (rewrittenLater) took
// a later straight-line overwrite inside a try block as a kill.
test("liveaudit-1130: method-read deadAfter and object-literal-arg D-a see the handler read", () => {
  // r5 = o; f(r5); g(); r5 = 1; ... catch { return r5 }
  const block: Stmt[] = [asg("r5", id("o")), ex(call("f", [id("r5")])), ex(call("g", [])), asg("r5", lit("1")), ex(call("h", [id("r5")]))];
  const body: readonly Stmt[] = [tryc(block, [ret(id("r5"))])];
  assert.equal(methodReadDeadAfter(block, body, 0, 1, "r5", null), false, "method-read");
  assert.equal(deadAfterUse(block, body, 0, "r5"), false, "object-literal-arg");
  // control: the same block at top level is dead after the use
  assert.equal(methodReadDeadAfter(block, block, 0, 1, "r5", null), true, "method-read control");
  assert.equal(deadAfterUse(block, block, 0, "r5"), true, "object-literal-arg control");
});

test("liveaudit-1130: droppedExceptionLiveWrite flags a folded-away handler-live write", () => {
  const block: Stmt[] = [asg("r5", id("o")), ex(call("f", [id("r5")])), asg("r5", lit("1"))];
  const body: readonly Stmt[] = [tryc(block, [ret(id("r5"))])];
  const folded: readonly Stmt[] = [ex(call("f", [id("o")])), asg("r5", lit("1"))];
  assert.equal(droppedExceptionLiveWrite(body, block, folded), "r5");
  assert.equal(droppedExceptionLiveWrite(block, block, folded), null, "no try: nothing exception-live");
});

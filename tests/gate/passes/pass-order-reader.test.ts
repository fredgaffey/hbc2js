// Unit tests for the pass-order.expected reader (tests/support/pass-order.ts):
// format validation and the one-line mismatch messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { describeOrderMismatch, parsePassOrder } from "../../support/pass-order.ts";

const OK = "# c\nA a\nA b\nB c opt-in\nB d rerun-of=a\n\nunregistered z\n";

test("pass-order reader: parses stage, name, opt-in, rerun-of, unregistered and CRLF", () => {
  const f = parsePassOrder(OK.replace(/\n/g, "\r\n"));
  assert.deepEqual(f.passes.map((p) => [p.stage, p.name, p.optIn, p.rerunOf, p.line]), [["A", "a", false, undefined, 2], ["A", "b", false, undefined, 3], ["B", "c", true, undefined, 4], ["B", "d", false, "a", 5]]);
  assert.deepEqual([...f.unregistered], ["z"]);
});

test("pass-order reader: rejects duplicates, bad stage, A after B, bad flag, unknown or later rerun-of", () => {
  assert.throws(() => parsePassOrder("A a\nB a\n"), /:2: "a" already listed at line 1/);
  assert.throws(() => parsePassOrder("C a\n"), /:1: stage must be A or B/);
  assert.throws(() => parsePassOrder("B a\nA b\n"), /:2: stage-A pass "b" after a stage-B pass/);
  assert.throws(() => parsePassOrder("A a fast\n"), /:1: unknown or repeated flag "fast"/);
  assert.throws(() => parsePassOrder("A a opt-in opt-in\n"), /unknown or repeated flag "opt-in"/);
  assert.throws(() => parsePassOrder("A a rerun-of=nope\n"), /rerun-of=nope: no earlier pass line/);
  assert.throws(() => parsePassOrder("A a rerun-of=b\nA b\n"), /rerun-of=b: no earlier pass line/);
  assert.throws(() => parsePassOrder("A\n"), /expected "<stage> <name>"/);
  assert.throws(() => parsePassOrder("unregistered x y\n"), /takes one directory name/);
});

test("pass-order reader: mismatch names the one line to add, remove, change or move", () => {
  const exp = parsePassOrder("A a\nB b\nB c\nB d\n").passes;
  assert.equal(describeOrderMismatch(["A a", "B b", "B c", "B d"], exp), undefined);
  assert.match(describeOrderMismatch(["A a", "B b", "B new", "B c", "B d"], exp)!, /registry has "B new" between "B b" and "B c"; add that line to .* \(after "B b"\)/);
  assert.match(describeOrderMismatch(["A a", "B b", "B d"], exp)!, /:3 lists "B c" but the registry has no such pass; remove that line/);
  assert.match(describeOrderMismatch(["A a", "B b opt-in", "B c", "B d"], exp)!, /registry has "B b opt-in" but .*:2 says "B b"; change that line/);
  assert.match(describeOrderMismatch(["A a", "B c", "B b", "B d"], exp)!, /registry has "B c" between "A a" and "B b", but .*:3 has it between "B b" and "B d"; move that line \(after "A a"\)/);
});

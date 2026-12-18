// T-budget-2 fixture: every test() call shape keeps working under the preload's timeout injection.
import { test, describe, it } from "node:test";
test("has a baseline", () => {});
test("name opts fn", { concurrency: 1 }, () => {});
test({ concurrency: 1 }, function optsThenNamedFn() {});
test(function onlyNamedFn() {});
test("explicit timeout", { timeout: 12345 }, () => {});
test("skipped", { skip: "reason" }, () => { throw new Error("must not run"); });
test.todo("todo shape");
describe("a suite", () => { it("leaf", () => {}); });
test("done callback", (t, done) => { setImmediate(done); });

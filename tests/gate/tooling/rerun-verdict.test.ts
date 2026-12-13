// spec-test-speed §3.6.1 T-rerun-1: the classifier that decides which failures the runner may
// rerun. Only structured timeout classes are eligible; message text and titles never count.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../../support/paths.ts";

type Outcome = { file: string; path: string[]; status: string; failureType?: string | null; errorCode?: string | null; codes?: string[]; message?: string | null; durationMs?: number | null };
type Group = { file: string; title: string; eligible: boolean; classes: string[] };
const mod = (await import(pathToFileURL(join(repoRoot(), "tools", "test", "rerun-verdict.mjs")).href)) as {
  classify(o: Outcome[], r?: { file: string; path: string[] }[]): Group[];
  planRerun(g: Group[], o?: { max?: number; mode?: string }): { toRerun: Group[]; overloaded: boolean };
  rerunPassed(g: Group, o: Outcome[]): boolean;
  exactTitlePattern(t: string): string;
};

const F = "/r/tests/gate/x.test.ts";
const fail = (path: string[], failureType: string, extra: Partial<Outcome> = {}): Outcome => ({ file: F, path, status: "fail", failureType, codes: [], ...extra });
const one = (outcomes: Outcome[], records: { file: string; path: string[] }[] = []): Group => {
  const g = mod.classify(outcomes, records);
  assert.equal(g.length, 1, JSON.stringify(g));
  return g[0]!;
};

const eligible: [string, Outcome[], { file: string; path: string[] }[]][] = [
  ["testTimeoutFailure", [fail(["t"], "testTimeoutFailure")], []],
  ["cancelledByParent under a timed-out parent", [fail(["t", "s"], "cancelledByParent"), fail(["t", "s", "g"], "cancelledByParent"), fail(["t"], "testTimeoutFailure")], []],
  ["ERR_HBC2JS_CHILD_TIMEOUT directly", [fail(["t"], "testCodeFailure", { errorCode: "ERR_HBC2JS_CHILD_TIMEOUT", codes: ["ERR_HBC2JS_CHILD_TIMEOUT", "ETIMEDOUT"] })], []],
  ["ERR_HBC2JS_CHILD_TIMEOUT as a nested cause", [fail(["t"], "testCodeFailure", { errorCode: "ERR_WRAPPED", codes: ["ERR_WRAPPED", "ERR_OTHER", "ERR_HBC2JS_CHILD_TIMEOUT"] })], []],
  ["ENOENT plus a matching child-timeout record", [fail(["t", "sub"], "testCodeFailure", { errorCode: "ENOENT", codes: ["ENOENT"] }), fail(["t"], "subtestsFailed")], [{ file: F, path: ["t", "sub"] }]],
  ["ERR_HBC2JS_BUDGET", [fail(["t"], "testCodeFailure", { errorCode: "ERR_HBC2JS_BUDGET", codes: ["ERR_HBC2JS_BUDGET"] })], []],
];
for (const [name, outcomes, records] of eligible) {
  test(`T-rerun-1 eligible: ${name}`, () => {
    const g = one(outcomes, records);
    assert.equal(g.eligible, true, JSON.stringify(g));
    assert.equal(g.title, "t");
  });
}

const real: [string, Outcome[], { file: string; path: string[] }[]][] = [
  ["AssertionError", [fail(["t"], "testCodeFailure", { errorCode: "ERR_ASSERTION", codes: ["ERR_ASSERTION"] })], []],
  ["ENOENT with no record", [fail(["t"], "testCodeFailure", { errorCode: "ENOENT", codes: ["ENOENT"] })], []],
  ["a record for a different test path", [fail(["t"], "testCodeFailure", { errorCode: "ENOENT", codes: ["ENOENT"] })], [{ file: F, path: ["other"] }]],
  ["a record for the same path in a different file", [fail(["t"], "testCodeFailure", { errorCode: "ENOENT", codes: ["ENOENT"] })], [{ file: "/r/tests/gate/y.test.ts", path: ["t"] }]],
  ["a sibling subtest's record", [fail(["t", "a"], "testCodeFailure", { errorCode: "ERR_ASSERTION", codes: ["ERR_ASSERTION"] }), fail(["t"], "subtestsFailed")], [{ file: F, path: ["t", "b"] }]],
  ["cancelledByParent under an assertion failure", [fail(["t", "s"], "cancelledByParent"), fail(["t"], "testCodeFailure", { errorCode: "ERR_ASSERTION", codes: ["ERR_ASSERTION"] })], []],
  ["hookFailure (even with a record)", [fail(["t"], "hookFailure")], [{ file: F, path: ["t"] }]],
  ["uncaught exception", [fail(["t"], "uncaughtException")], []],
  ["a file process killed by signal", [fail([F], "testCodeFailure", { errorCode: "ERR_TEST_FAILURE", message: "test failed" })], []],
  ["a message containing 'timeout' with no code", [fail(["t"], "testCodeFailure", { message: "perf budget timeout exceeded: ETIMEDOUT" })], []],
  ["one eligible and one assertion leaf", [fail(["t", "a"], "testTimeoutFailure"), fail(["t", "b"], "testCodeFailure", { errorCode: "ERR_ASSERTION", codes: ["ERR_ASSERTION"] }), fail(["t"], "subtestsFailed")], []],
  ["a timed-out parent that also failed itself (non-leaf counts)", [fail(["t", "a"], "testTimeoutFailure"), fail(["t"], "testCodeFailure", { errorCode: "ERR_ASSERTION", codes: ["ERR_ASSERTION"] })], []],
  ["e2e-smoke child timeout (only runner-timeout is eligible there)", [{ ...fail(["t"], "testCodeFailure", { codes: ["ERR_HBC2JS_CHILD_TIMEOUT"] }), file: "/r/tests/gate/ui/e2e-smoke.test.ts" }], []],
];
for (const [name, outcomes, records] of real) {
  test(`T-rerun-1 real: ${name}`, () => {
    assert.equal(one(outcomes, records).eligible, false);
  });
}

test("T-rerun-1: a perf-budget title is not a class", () => {
  const g = one([fail(["perf budget: decompile under 2 s"], "testCodeFailure", { errorCode: "ERR_ASSERTION", codes: ["ERR_ASSERTION"] })]);
  assert.equal(g.eligible, false);
});

test("T-rerun-1: e2e-smoke runner timeout stays eligible; passes and skips are not failures", () => {
  const e2e = "/r/tests/gate/ui/e2e-smoke.test.ts";
  const g = mod.classify([{ file: e2e, path: ["boot"], status: "fail", failureType: "testTimeoutFailure", codes: [] }, { file: F, path: ["ok"], status: "pass" }, { file: F, path: ["sk"], status: "skip" }]);
  assert.deepEqual(g.map((x) => [x.title, x.eligible]), [["boot", true]]);
});

test("planRerun: more than max eligible reruns none (machine overloaded); off reruns none", () => {
  const groups = Array.from({ length: 6 }, (_, i) => one([fail([`t${i}`], "testTimeoutFailure")]));
  assert.deepEqual(mod.planRerun(groups, { max: 5 }), { toRerun: [], overloaded: true, eligible: 6 });
  assert.equal(mod.planRerun(groups.slice(0, 5), { max: 5 }).toRerun.length, 5);
  assert.equal(mod.planRerun(groups.slice(0, 1), { max: 5, mode: "off" }).toRerun.length, 0);
});

test("rerunPassed: only the exact top-level {file, path} passing counts", () => {
  const g = one([fail(["t"], "testTimeoutFailure")]);
  assert.equal(mod.rerunPassed(g, []), false); // ran nothing
  assert.equal(mod.rerunPassed(g, [{ file: F, path: ["t", "sub"], status: "pass" }]), false);
  assert.equal(mod.rerunPassed(g, [{ file: F, path: ["t"], status: "fail", failureType: "testTimeoutFailure" }]), false);
  assert.equal(mod.rerunPassed(g, [{ file: F, path: ["t"], status: "skip" }]), false);
  assert.equal(mod.rerunPassed(g, [{ file: "/r/other.test.ts", path: ["t"], status: "pass" }]), false);
  assert.equal(mod.rerunPassed(g, [{ file: F, path: ["t"], status: "pass" }]), true);
});

test("exactTitlePattern escapes regex metacharacters", () => {
  const p = mod.exactTitlePattern("spec 29 §5.3: a (b) [c] *d* x/y $1");
  assert.ok(new RegExp(p).test("spec 29 §5.3: a (b) [c] *d* x/y $1"));
  assert.ok(!new RegExp(p).test("spec 29 §5.3: a (b) [c] *d* x/y $1 more"));
});

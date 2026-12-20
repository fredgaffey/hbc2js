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
  loadEvidence(samples: { busyCores?: number | null; loadavg?: number[] }[], cores: number): { loaded: boolean; signal: string; peak: number | null; cores: number };
  slotsBusyCores(text: string, mtimeMs: number, now: number, maxAgeMs?: number): number | null;
  readVerdict(text: string): { outcomes: Outcome[]; end: { counts: Record<string, number> } | null; bad: number };
  verdictProblem(v: { outcomes: Outcome[]; end: { counts: Record<string, number> } | null; bad: number }, exitStatus: number | null): string | null;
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
  ["a parent's own failure with a record only on a descendant (no reverse-prefix match)", [fail(["t"], "testCodeFailure", { errorCode: "ENOENT", codes: ["ENOENT"] })], [{ file: F, path: ["t", "sub"] }]],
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

const pass = (path: string[], file = F): Outcome => ({ file, path, status: "pass" });
const skip = (path: string[]): Outcome => ({ file: F, path, status: "skip" });

test("rerunPassed: duplicate top-level titles (a loop) need every match to pass and the same match count", () => {
  // first run: dup #1 timed out, dup #2 passed
  const g = one([fail(["dup"], "testTimeoutFailure"), pass(["dup"])]);
  assert.equal(mod.rerunPassed(g, [fail(["dup"], "testTimeoutFailure"), pass(["dup"])]), false); // #1 failed again
  assert.equal(mod.rerunPassed(g, [pass(["dup"]), fail(["dup"], "testCodeFailure", { errorCode: "ERR_ASSERTION" })]), false);
  assert.equal(mod.rerunPassed(g, [pass(["dup"])]), false); // one match where the first run had two
  assert.equal(mod.rerunPassed(g, [pass(["dup"]), pass(["dup"])]), true);
});

test("rerunPassed: every originally failing leaf must run and pass; a skipped leaf is not a pass", () => {
  const g = one([fail(["t", "leaf"], "testTimeoutFailure"), fail(["t"], "subtestsFailed")]);
  assert.equal(mod.rerunPassed(g, [skip(["t", "leaf"]), pass(["t"])]), false);
  assert.equal(mod.rerunPassed(g, [pass(["t"])]), false); // leaf never ran
  assert.equal(mod.rerunPassed(g, [pass(["t", "leaf"]), pass(["t"])]), true);
});

test("classify: a failure with no file is never eligible", () => {
  const g = mod.classify([{ ...fail(["t"], "testTimeoutFailure"), file: null as unknown as string }]);
  assert.equal(g[0]!.eligible, false);
});

test("readVerdict / verdictProblem: the outcomes file is read fail-closed", () => {
  const row = (o: Outcome) => JSON.stringify(o);
  const end = (rows: number, fail: number) => JSON.stringify({ end: true, counts: { rows, fail } });
  const good = [row(fail(["t"], "testTimeoutFailure")), row(pass(["u"])), end(2, 1)].join("\n") + "\n";
  const v = mod.readVerdict(good);
  assert.equal(v.outcomes.length, 2);
  assert.equal(v.bad, 0);
  assert.equal(mod.verdictProblem(v, 1), null);
  // a torn line is a problem whatever the exit status
  const torn = mod.readVerdict(good.replace(row(pass(["u"])), row(pass(["u"])).slice(0, 12)));
  assert.equal(torn.bad, 1);
  assert.match(mod.verdictProblem(torn, 0) ?? "", /unparseable/);
  // non-zero exit: the end line is required and its counts must match the rows read
  assert.match(mod.verdictProblem(mod.readVerdict(row(fail(["t"], "testTimeoutFailure"))), 1) ?? "", /no end line/);
  assert.match(mod.verdictProblem(mod.readVerdict([row(fail(["t"], "testTimeoutFailure")), end(3, 2)].join("\n")), 1) ?? "", /count/);
  // exit 0 without an end line: nothing to launder
  assert.equal(mod.verdictProblem(mod.readVerdict(row(pass(["u"]))), 0), null);
});

test("outcome reporter: a failing todo is 'todo-fail' (node exits 0 for it); a final end line carries the counts", async () => {
  const rep = (await import(pathToFileURL(join(repoRoot(), "tools", "test", "outcome-reporter.mjs")).href)) as { default(src: AsyncIterable<unknown>): AsyncIterable<string> };
  async function* events() {
    const file = F;
    yield { type: "test:start", data: { file, nesting: 0, name: "td" } };
    yield { type: "test:fail", data: { file, nesting: 0, name: "td", todo: true, details: { duration_ms: 1, error: { failureType: "testCodeFailure", cause: { code: "ERR_ASSERTION", message: "x" } } } } };
    yield { type: "test:start", data: { file, nesting: 0, name: "bad" } };
    yield { type: "test:fail", data: { file, nesting: 0, name: "bad", details: { duration_ms: 1, error: { failureType: "testTimeoutFailure" } } } };
    yield { type: "test:start", data: { file, nesting: 0, name: "ok" } };
    yield { type: "test:pass", data: { file, nesting: 0, name: "ok", details: { duration_ms: 1 } } };
  }
  let text = "";
  for await (const chunk of rep.default(events())) text += chunk;
  const v = mod.readVerdict(text);
  assert.deepEqual(v.outcomes.map((o) => o.status), ["todo-fail", "fail", "pass"]);
  assert.deepEqual(v.end?.counts, { rows: 3, fail: 1, todoFail: 1, pass: 1, skip: 0 });
  assert.equal(mod.verdictProblem(v, 1), null);
  assert.equal(mod.classify(v.outcomes).length, 1);
});

test("loadEvidence: busy-cores (slots.json) when sampled, else max(load1, load5), against the core count", () => {
  assert.deepEqual(mod.loadEvidence([{ busyCores: 4, loadavg: [50, 50, 50] }, { busyCores: 12, loadavg: [1, 1, 1] }], 10), { loaded: true, signal: "busy-cores", peak: 12, cores: 10 });
  assert.equal(mod.loadEvidence([{ busyCores: 9.9, loadavg: [80, 80, 80] }], 10).loaded, false); // busy-cores wins over loadavg
  assert.deepEqual(mod.loadEvidence([{ busyCores: null, loadavg: [3, 11, 40] }], 10), { loaded: true, signal: "loadavg", peak: 11, cores: 10 });
  assert.equal(mod.loadEvidence([{ loadavg: [3, 9, 40] }], 10).loaded, false); // load15 is too old to count
  assert.equal(mod.loadEvidence([], 10).loaded, false);
});

test("slotsBusyCores: a fresh slots.json gives busy_cores; stale, missing or malformed gives null", () => {
  const now = 1_000_000_000;
  assert.equal(mod.slotsBusyCores(JSON.stringify({ busy_cores: 8.2 }), now - 60_000, now), 8.2);
  assert.equal(mod.slotsBusyCores(JSON.stringify({ busy_cores: 8.2 }), now - 11 * 60_000, now), null);
  assert.equal(mod.slotsBusyCores("{", now, now), null);
  assert.equal(mod.slotsBusyCores(JSON.stringify({ load1: 3 }), now, now), null);
});

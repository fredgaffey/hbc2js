// spec-test-speed §3.6.1 T-rerun-2..8: tools/run-tests.mjs reruns timeout-only failures serially
// after the main run, marks a test load-flaky only when the rerun shows it passing, and never
// reruns anything else. Fixtures (not *.test.ts, so outside every gate glob) live in fixtures/rerun.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";

const root = repoRoot();
const fx = (n: string) => join("tests", "gate", "tooling", "fixtures", "rerun", `${n}.mjs`);
type Failure = { file: string; title: string; verdict: string; classes: string[]; attempts: unknown[] };
type Report = { summary: { real: number; loadFlaky: number }; exitStatus: number; overloaded: boolean; rerun: { ran: string[] }; failures: Failure[] };
type Run = { status: number | null; out: string; report: Report };

const cache = new Map<string, Run>();
// Load evidence comes from a fresh slots.json busy-cores sample: these fixtures pin it so the verdict
// does not depend on the machine's real load (finding 5: no load evidence -> rerun-passed-unexplained).
const slotsDir = mkdtempSync(join(tmpdir(), "hbc2js-slots-"));
const slots = (busy: number) => {
  const f = join(slotsDir, `slots-${busy}.json`);
  writeFileSync(f, JSON.stringify({ busy_cores: busy }));
  return f;
};
after(() => rmSync(slotsDir, { recursive: true, force: true }));
function run(key: string, files: string[], env: Record<string, string> = {}): Run {
  const hit = cache.get(key);
  if (hit) return hit;
  const state = mkdtempSync(join(tmpdir(), "hbc2js-rerun-"));
  // The inner node --test must not think it is nested inside this test file.
  const base = { ...process.env };
  delete base["NODE_TEST_CONTEXT"];
  try {
    const r = spawnSync(process.execPath, [join(root, "tools", "run-tests.mjs"), ...files], {
      cwd: root, encoding: "utf8", timeout: 120_000,
      env: { ...base, HBC2JS_STATE_DIR: state, HBC2JS_ADMIT: "off", HBC2JS_RERUN: "", HBC2JS_RERUN_MAX: "", HBC2JS_RUN_DIR: "", HBC2JS_SLOTS_FILE: slots(1e6), ...env },
    });
    const out = `${r.stdout}${r.stderr}`;
    const m = /^report: (.+\.json)$/m.exec(out);
    assert.ok(m, out.slice(-3000));
    const report = JSON.parse(readFileSync(m[1]!, "utf8")) as Report;
    const res = { status: r.status, out, report };
    cache.set(key, res);
    return res;
  } finally { rmSync(state, { recursive: true, force: true }); }
}
const failure = (r: Run, title: string) => {
  const f = r.report.failures.find((x) => x.title === title);
  assert.ok(f, `${title} not in ${JSON.stringify(r.report.failures.map((x) => x.title))}`);
  return f;
};
const flakyRun = () => run("flaky", [fx("timeout-then-pass"), fx("swallowed"), fx("todo-fail"), fx("subtests-pattern"), fx("named-fn")], { HBC2JS_SYNC_CHILD_TIMEOUT_MS: "500" });
const realRun = () => run("real", [fx("timeout-always"), fx("assert-then-pass"), fx("renamed"), fx("timeout-then-assert"), fx("dup-titles"), fx("skipped-leaf")]);

test("T-rerun-2: a timeout that passes on the rerun is load-flaky; exit 0; final block and report", () => {
  const r = flakyRun();
  assert.equal(r.status, 0, r.out.slice(-3000));
  assert.match(r.out, /^run-tests: REAL FAILURES 0 · load-flaky 5 · perf-skipped-under-load 0 · admission waited 0 s · ŝ max [\d.]+ \(calib (?:seeded|unseeded)\) · top RSS \d+ MB .+$/m);
  assert.match(r.out, /^ {2}load-flaky: tests\/gate\/tooling\/fixtures\/rerun\/timeout-then-pass\.mjs › slow once \(runner-timeout; [\d.]+ s → rerun [\d.]+ s; run ŝ max [\d.]+\)$/m);
  assert.equal(failure(r, "slow once").verdict, "load-flaky");
  assert.equal(failure(r, "slow once").attempts.length, 2);
  assert.deepEqual([r.report.summary.real, r.report.summary.loadFlaky, r.report.exitStatus], [0, 5, 0]);
});

test("T-rerun-8: an injected child timeout swallowed before an ENOENT is child-timeout-swallowed", () => {
  const f = failure(flakyRun(), "swallowed child timeout");
  assert.deepEqual(f.classes, ["child-timeout-swallowed"]);
  assert.equal(f.verdict, "load-flaky");
});

test("T-rerun-3: a timeout that times out again is real; exit non-zero", () => {
  const r = realRun();
  assert.notEqual(r.status, 0);
  assert.equal(failure(r, "slow forever").verdict, "real");
  assert.ok(r.report.rerun.ran.includes("slow forever"));
});

test("T-rerun-4: an assertion failure is never rerun, even one that would pass", () => {
  const r = realRun();
  const f = failure(r, "flaky assertion mentioning timeout");
  assert.equal(f.verdict, "real");
  assert.equal(f.attempts.length, 1);
  assert.ok(!r.report.rerun.ran.includes("flaky assertion mentioning timeout"));
});

test("T-rerun-5: a rerun whose pattern matches nothing counts as real", () => {
  const r = realRun();
  assert.ok(r.report.rerun.ran.includes("renamed a"));
  assert.equal(failure(r, "renamed a").verdict, "real");
});

test("T-rerun-7: a timeout that fails an assertion on the rerun is real", () => {
  const r = realRun();
  assert.equal(failure(r, "timeout then assert").verdict, "real");
  assert.match(r.out, /^run-tests: REAL FAILURES 6 · load-flaky 0 /m);
});

test("T-rerun-6: more eligible failures than HBC2JS_RERUN_MAX: none rerun, all real, overloaded", () => {
  const r = run("six", [fx("six-timeouts")], { HBC2JS_RERUN_MAX: "5" });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /machine overloaded: 6 timeout failures, not rerun/);
  assert.equal(r.report.overloaded, true);
  assert.deepEqual(r.report.rerun.ran, []);
  assert.equal(r.report.summary.real, 6);
});

test("HBC2JS_RERUN=off: the verdict is printed but nothing is rerun", () => {
  const r = run("off", [fx("timeout-then-pass")], { HBC2JS_RERUN: "off" });
  assert.notEqual(r.status, 0);
  assert.deepEqual(r.report.rerun.ran, []);
  assert.equal(failure(r, "slow once").verdict, "real");
});

test("a failing {todo} test is not a failure: exit 0", () => {
  const r = flakyRun();
  assert.equal(r.status, 0, r.out.slice(-3000));
  assert.ok(!r.report.failures.some((f) => f.title.startsWith("todo")), JSON.stringify(r.report.failures));
});

test("subtests under a matching --test-name-pattern run again on the rerun (test and describe)", () => {
  const r = flakyRun();
  assert.equal(failure(r, "parent of slow subtest").verdict, "load-flaky");
  assert.equal(failure(r, "suite of slow leaf").verdict, "load-flaky");
});

test("a function-name title survives the preload's body wrapper", () => {
  assert.equal(failure(flakyRun(), "namedSlowOnce").verdict, "load-flaky");
});

test("duplicate titles from a loop: a passing twin does not launder the one that times out again", () => {
  const r = realRun();
  assert.ok(r.report.rerun.ran.includes("dup in loop"));
  assert.equal(failure(r, "dup in loop").verdict, "real");
});

test("a failing subtest skipped on the rerun is not a pass", () => {
  const r = realRun();
  assert.ok(r.report.rerun.ran.includes("parent with skipped leaf"));
  assert.equal(failure(r, "parent with skipped leaf").verdict, "real");
});

test("a rerun that passes with no load evidence is rerun-passed-unexplained and counts as real", () => {
  const r = run("lowload", [fx("timeout-then-pass")], { HBC2JS_SLOTS_FILE: slots(0) });
  assert.notEqual(r.status, 0);
  const f = failure(r, "slow once");
  assert.equal(f.verdict, "rerun-passed-unexplained");
  assert.equal(r.report.summary.real, 1);
  assert.match(r.out, /^ {2}real: tests\/gate\/tooling\/fixtures\/rerun\/timeout-then-pass\.mjs › slow once \(runner-timeout; rerun passed, no load evidence: busy-cores 0 <= \d+ cores\)$/m);
});

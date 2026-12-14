// spec-test-speed §3.6.3 (L3) end-to-end: two concurrent `node tools/run-tests.mjs` sharing one state dir
// with HBC2JS_POOL_TOTAL=2 never have more than 2 live test workers between them (sampled from the token
// dir every 50 ms and from the fixtures' own process lifetimes), the `// @test-pool heavy` fixture runs
// in its own heavy part, and the run that could not get tokens waited (logged in the report), not failed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";

const root = repoRoot();
const fx = ["a", "b", "c", "heavy"].map((n) => join("tests", "gate", "tooling", "fixtures", "pool", `${n}.mjs`));
type Report = { exitStatus: number; slowdown: { baselinesUpdated: boolean; max: number | null }; summary: { real: number; poolWaitedS: number };
  pools: { config: { on: boolean; total: number }; waitedS: number; parts: Array<{ kind: string; file: string | null; tokens: number }> } };

function runner(state: string, probe: string): Promise<{ status: number | null; out: string }> {
  const base: Record<string, string | undefined> = { ...process.env };
  delete base["NODE_TEST_CONTEXT"];
  const slots = join(state, "slots.json");
  writeFileSync(slots, JSON.stringify({ busy_cores: 0 }));
  return new Promise((res) => {
    const c = spawn(process.execPath, [join(root, "tools", "run-tests.mjs"), ...fx], {
      cwd: root, stdio: ["ignore", "pipe", "pipe"],
      env: { ...base, HBC2JS_STATE_DIR: state, HBC2JS_ADMIT: "off", HBC2JS_RERUN: "off", HBC2JS_RUN_DIR: "", HBC2JS_SLOTS_FILE: slots,
        HBC2JS_POOL: "", HBC2JS_POOL_DIR: "", HBC2JS_POOL_TOTAL: "2", HBC2JS_POOL_HEAVY: "", HBC2JS_POOL_POLL_MS: "100", HBC2JS_POOL_PROBE: probe,
        HBC2JS_CALIB_QUIET: "1e9", HBC2JS_LOAD_ACCEPTANCE: "", HBC2JS_TEST_BUDGETS: "" },
    });
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    c.stderr.on("data", (d) => { out += d; });
    const kill = setTimeout(() => c.kill("SIGKILL"), 150_000);
    c.on("exit", (status) => { clearTimeout(kill); res({ status, out }); });
  });
}

test("L3: two concurrent runners with HBC2JS_POOL_TOTAL=2 never exceed 2 live workers; the loser waits", { timeout: 180_000 }, async (t) => {
  const state = mkdtempSync(join(tmpdir(), "hbc2js-pool-e2e-"));
  try {
    const probe = join(state, "probe.jsonl");
    const pool = join(state, "pool");
    let maxTokens = 0;
    const sampler = setInterval(() => {
      try { maxTokens = Math.max(maxTokens, readdirSync(pool).filter((n) => /^t\d+$/.test(n)).length); } catch { /* not yet */ }
    }, 50);
    const runs = await Promise.all([runner(state, probe), runner(state, probe)]);
    clearInterval(sampler);
    for (const r of runs) assert.equal(r.status, 0, r.out.slice(-3000));
    const reports = runs.map((r) => {
      const m = /^report: (.+\.json)$/m.exec(r.out);
      assert.ok(m, r.out.slice(-3000));
      return JSON.parse(readFileSync(m[1]!, "utf8")) as Report;
    });
    // Process lifetimes of every test worker (4 files x 2 runs): at most 2 overlap at any instant.
    const rows = readFileSync(probe, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { file: string; start: number; end: number });
    assert.equal(rows.length, 8);
    const edges = rows.flatMap((r) => [[r.start, 1], [r.end, -1]] as Array<[number, number]>).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    let live = 0, maxLive = 0;
    for (const [, d] of edges) { live += d; maxLive = Math.max(maxLive, live); }
    assert.ok(maxLive <= 2, `max live workers ${maxLive}`);
    assert.ok(maxTokens >= 1 && maxTokens <= 2, `max tokens held ${maxTokens}`);
    for (const rep of reports) {
      assert.equal(rep.pools.config.on, true);
      assert.equal(rep.pools.config.total, 2);
      const heavy = rep.pools.parts.filter((p) => p.kind === "heavy");
      assert.equal(heavy.length, 1);
      assert.match(heavy[0]!.file ?? "", /heavy\.mjs$/);
      assert.ok(rep.pools.parts.filter((p) => p.kind === "light").every((p) => p.tokens >= 1 && p.tokens <= 2));
    }
    // Regression (found while adding the heavy parts): the L2 baseline update read `readOutcomes(dir)`
    // (an object) as if it were the outcome rows, so no per-test baseline was ever written. With a seeded
    // calibration (HBC2JS_CALIB_QUIET) a run with ŝ <= 2 must record its passing tests, heavy part included.
    // The machine-independent check is budgets.test.ts "passedTopTests"; this one depends on ŝ.
    const updated = reports.filter((rep) => rep.slowdown.baselinesUpdated);
    if (updated.length === 0) t.diagnostic(`baseline check not exercised: no run qualified for a baseline update (ŝ max ${reports.map((r) => r.slowdown.max).join(", ")}: memory pressure)`);
    else {
      const bdir = join(state, "baselines");
      const keys = readdirSync(bdir).flatMap((f) => Object.keys((JSON.parse(readFileSync(join(bdir, f), "utf8")) as { tests: object }).tests));
      for (const n of ["a", "b", "c", "heavy"]) assert.ok(keys.some((k) => k.endsWith(`pool fixture ${n}`)), `baseline for fixture ${n}: ${keys.join(" | ")}`);
    }
    assert.ok(reports.some((rep) => rep.summary.poolWaitedS > 0), "one runner had to wait for tokens");
    assert.ok(runs.some((r) => /^pool: waiting/m.test(r.out)), "the wait is logged");
    assert.equal(readdirSync(pool).filter((n) => /^[th]\d+$/.test(n)).length, 0, "every token released");
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test("a runner gives its test processes HBC2JS_POOL=off (nested runners must not wait on their parent's token)", { timeout: 120_000 }, async () => {
  const state = mkdtempSync(join(tmpdir(), "hbc2js-pool-env-"));
  try {
    const probe = join(state, "probe.jsonl");
    const saved = fx.slice();
    fx.splice(0, fx.length, join("tests", "gate", "tooling", "fixtures", "pool", "env.mjs"));
    let r;
    try { r = await runner(state, probe); } finally { fx.splice(0, fx.length, ...saved); }
    assert.equal(r.status, 0, r.out.slice(-3000));
    const rows = readFileSync(probe, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { pool: string | null });
    assert.deepEqual(rows, [{ pool: "off" }]);
  } finally { rmSync(state, { recursive: true, force: true }); }
});

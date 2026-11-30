// Regression: a gate stage must never hang. A child that spawns a grandchild holding the
// stdio pipes (the e2e ui-server shape) and sleeps forever is killed, tree and all, at the limit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error untyped .mjs helper
import { runGuarded } from "../../tools/test/run-guarded.mjs";

type R = { status: number; timedOut: boolean; stdout: string };
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("runGuarded kills a hanging child AND its grandchild at the timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  try {
    const pidFile = join(dir, "gc.pid");
    const script = join(dir, "hang.mjs");
    writeFileSync(script, `import {spawn} from "node:child_process";import {writeFileSync} from "node:fs";
const gc = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {stdio:"inherit"});
writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid)); setInterval(()=>{},1000);`);
    const t0 = Date.now();
    const r = (await runGuarded(process.execPath, [script], { timeoutMs: 1500, capture: true })) as R;
    assert.equal(r.timedOut, true);
    assert.equal(r.status, 124);
    assert.ok(Date.now() - t0 < 15_000);
    const gc = Number(readFileSync(pidFile, "utf8"));
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(alive(gc), false, "grandchild must be dead");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("runGuarded passes through exit status and output when nothing hangs", async () => {
  const r = (await runGuarded(process.execPath, ["-e", "console.log('hi');process.exit(3)"], { timeoutMs: 20_000, capture: true })) as R;
  assert.equal(r.status, 3);
  assert.equal(r.timedOut, false);
  assert.match(r.stdout, /hi/);
});

test("run-tests.mjs watchdog fails a hung stage loudly", () => {
  const r = spawnSync(process.execPath, ["tools/run-tests.mjs", "tests/gate/__does_not_exist__.test.ts"], {
    encoding: "utf8", env: { ...process.env, HBC2JS_GATE_STAGE_TIMEOUT_MS: "1" },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /HUNG|exceeded/);
});

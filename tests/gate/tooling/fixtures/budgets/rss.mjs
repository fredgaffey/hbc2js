// T-mem-4 fixture: run by tests/gate/tooling/budgets.test.ts under tools/test/preload.mjs.
import { test } from "node:test";
import { spawnSync } from "node:child_process";
let keep = null;
test("allocates 300 MB in-process", () => { keep = Buffer.alloc(300 * 1024 * 1024, 1); });
test("spawns a node child that touches 200 MB", () => {
  const r = spawnSync(process.execPath, ["-e", "const b = Buffer.alloc(200 * 1024 * 1024, 1); if (b[7] !== 1) process.exit(3);"], { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`child exited ${r.status}`);
});
test("idle", () => { if (keep === null) throw new Error("order"); });

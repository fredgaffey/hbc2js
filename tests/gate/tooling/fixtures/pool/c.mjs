// L3 end-to-end fixture (pool-runner.test.ts): holds a worker for ~1.2 s and records its process lifetime.
import { test } from "node:test";
import { appendFileSync } from "node:fs";
test("pool fixture c", async () => {
  await new Promise((r) => setTimeout(r, 1200));
  const probe = process.env.HBC2JS_POOL_PROBE;
  if (probe) appendFileSync(probe, JSON.stringify({ pid: process.pid, file: "c", start: Math.round(performance.timeOrigin), end: Date.now() }) + "\n");
});

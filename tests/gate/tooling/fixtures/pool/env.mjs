// L3 end-to-end fixture (pool-runner.test.ts): records the HBC2JS_POOL a nested test process sees.
import { test } from "node:test";
import { appendFileSync } from "node:fs";
test("pool fixture env", () => {
  const probe = process.env.HBC2JS_POOL_PROBE;
  if (probe) appendFileSync(probe, JSON.stringify({ pool: process.env.HBC2JS_POOL ?? null }) + "\n");
});

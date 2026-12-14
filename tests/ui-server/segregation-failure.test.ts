// Stubbed-empty sweep L2: a segregate-worker failure was cached as `null`,
// the same value as "not a split artifact" (the route then answers 404 "no
// module files"), for the server's lifetime. It must settle to a distinct
// error result, and the next request must retry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { segregation, type SegregationCtx } from "../../src/ui-server/segregation.ts";
import type { McpResources } from "../../src/mcp/resources.ts";

const dir = mkdtempSync(join(tmpdir(), "hbc2js-seg-fail-"));
writeFileSync(join(dir, "module_0.js"), "// m0\n");
test.after(() => rmSync(dir, { recursive: true, force: true }));

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

test("segregation: a failing worker settles to an error result (not null), and the next request retries", async () => {
  let calls = 0;
  let fail = true;
  const resources = { depsReport: () => Promise.resolve(null) } as unknown as McpResources;
  const ctx: SegregationCtx = {
    artifactDir: dir,
    resources,
    segregateWorker: () => {
      calls += 1;
      return fail ? Promise.reject(new Error("worker exploded")) : Promise.resolve({ modules: [], counts: { screens: 0, navigation: 0, src: 0, node_modules: 0, unclassified: 0 }, depsApplied: false });
    },
  };
  assert.equal(segregation(ctx)?.computing, true);
  await settle();
  const failed = segregation(ctx);
  assert.notEqual(failed, null, "a worker failure must not read as 'no module files'");
  assert.equal(failed?.error, "worker exploded");
  assert.equal(failed?.depsApplied, true, "settled: the UI poll loop must stop");
  assert.equal(calls, 1);

  fail = false;
  assert.equal(segregation(ctx)?.computing, true, "the request after a failure retries");
  await settle();
  const ok = segregation(ctx);
  assert.equal(ok?.error, undefined);
  assert.notEqual(ok?.computing, true);
  assert.ok(calls >= 2);
});

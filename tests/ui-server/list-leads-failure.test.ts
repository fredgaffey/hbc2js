// A leads-worker failure must not be cached as "this artifact has no leads"
// (stubbed-empty sweep H2): the settled answer carries `error`, and a later
// request retries instead of serving the failure for the server's lifetime.
import { test } from "node:test";
import assert from "node:assert/strict";
import { listLeads } from "../../src/ui-server/list.ts";
import type { McpResources } from "../../src/mcp/resources.ts";

const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

test("listLeads: a failing worker settles to an error result, and the next request retries", async () => {
  const resources = { artifact: {} } as unknown as McpResources;
  let calls = 0;
  const failing = (): Promise<never> => {
    calls += 1;
    return Promise.reject(new Error("worker exploded"));
  };
  const first = listLeads(resources, "/nonexistent", failing);
  assert.equal(first.computing, true);
  await settle();
  const failed = listLeads(resources, "/nonexistent", failing);
  assert.equal(failed.error, "worker exploded", "a failure must be reported, not shown as zero leads");
  assert.notEqual(failed.computing, true);
  assert.equal(calls, 1);

  const ok: ReturnType<McpResources["leads"]> = { groups: [], total: 0, truncated: false };
  const succeeding = (): Promise<ReturnType<McpResources["leads"]>> => {
    calls += 1;
    return Promise.resolve(ok);
  };
  const retry = listLeads(resources, "/nonexistent", succeeding);
  assert.equal(retry.computing, true, "the request after a failure starts a retry");
  await settle();
  assert.equal(calls, 2);
  const settled = listLeads(resources, "/nonexistent", succeeding);
  assert.equal(settled, ok);
  assert.equal(settled.error, undefined);
  assert.equal(calls, 2, "a success stays cached");
});

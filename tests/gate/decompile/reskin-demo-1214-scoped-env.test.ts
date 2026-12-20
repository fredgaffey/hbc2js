// reskin-demo-1214: `decompile --fn N` on a real app was refused with
// E_ENV_UNRESOLVED for an unresolved access in an UNRELATED function. A scoped
// render now skips the module-wide check; emit stays strict for the functions
// it actually renders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../../support/paths.ts";
import { decompile, prepareModule } from "../../../src/decompile.ts";
import { Hbc2jsError, ErrorCode } from "../../../src/errors.ts";

const bytes = new Uint8Array(readFileSync(join(repoRoot(), "tests", "fixtures", "constructs", "22-nested-closures-counters", "v96.hbc")));

test("reskin-demo-1214: a scoped decompile does not apply the module-wide env check", () => {
  assert.equal(prepareModule(bytes, { emit: { onlyFunction: 1 } }).analysis.options.strictEnv, false);
  assert.equal(prepareModule(bytes, {}).analysis.options.strictEnv, true, "a whole-module decompile is still strict");
});

test("reskin-demo-1214: the scoped render is still strict for its own functions", () => {
  const prepared = prepareModule(bytes, { emit: { onlyFunction: 0 } });
  const a = prepared.analysis;
  const [key] = [...a.envGraph.resolvedAt.keys()];
  assert.ok(key !== undefined);
  const owner = Number(key.split(":")[0]);
  const resolvedAt = new Map(a.envGraph.resolvedAt);
  resolvedAt.delete(key);
  const analysis = { ...a, envGraph: { ...a.envGraph, resolvedAt }, cfg: a.cfg, decoded: a.decoded };
  const broken = { ...prepared, analysis };
  assert.throws(
    () => decompile(bytes, { prepared: broken, emit: { onlyFunction: owner } }),
    (e: unknown) => e instanceof Hbc2jsError && e.code === ErrorCode.E_ENV_UNRESOLVED,
  );
});
